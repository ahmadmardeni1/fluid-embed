import { getConnInfo } from "@hono/node-server/conninfo";
import { serveStatic } from "@hono/node-server/serve-static";
import { swaggerUI } from "@hono/swagger-ui";
import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import { encodeFunctionData, getAddress, isAddress, type Address } from "viem";
import { feeVaultAbi, feeVaultFactoryAbi } from "./abis.js";
import { prepareAdmin, prepareBorrow, prepareLendDeposit, prepareLendWithdraw, type BorrowBody, type BorrowKind } from "./actions.js";
import { CHAINS } from "./config.js";
import { consoleApi } from "./console.js";
import { client } from "./chain.js";
import { ApiError } from "./errors.js";
import { encodeCreateVault, factoryOf, feeVaultAt, listFeeVaults } from "./feeVaults.js";
import { PUBLIC, authenticate, hasKey, ownerOnly, type Integrator } from "./integrators.js";
import { borrowMarkets, lendMarkets, resolveLendMarket } from "./markets.js";
import { signerAddress } from "./signing.js";
import { integratorStats, integratorVaults, userPortfolio } from "./stats.js";
import { SUI_CHAIN_ID, isSui, isSuiAddress } from "./sui.js";

/* ----------------------------- schemas ----------------------------- */

const Addr = z
  .string()
  .refine((v) => isAddress(v) || isSuiAddress(v), "must be an EVM address, or a Sui address on chain 784")
  .transform((v) => (isSuiAddress(v) ? v.toLowerCase() : getAddress(v)) as Address)
  .openapi({ type: "string", example: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" });
const CHAIN_IDS = [...Object.keys(CHAINS).map(Number), SUI_CHAIN_ID];
const ChainId = z
  .preprocess((v) => (typeof v === "string" && v.toLowerCase() === "sui" ? SUI_CHAIN_ID : v), z.coerce.number().int())
  .openapi({ type: "integer", example: 1, description: `One of ${CHAIN_IDS.join(", ")}. Sui is ${SUI_CHAIN_ID} (or "sui").` });
const DecimalAmount = z.string().regex(/^\d+(\.\d+)?$/, 'decimal string, e.g. "1000.5"').openapi({ example: "1000" });
const AmountOrMax = z.union([DecimalAmount, z.literal("max")]).openapi({ example: "max" });
const Simulate = z.boolean().optional().openapi({ description: "Set false to skip the on-chain simulation (default true)" });

const Token = z.object({ address: z.string(), symbol: z.string(), decimals: z.number(), priceUsd: z.number() }).openapi("Token");
const Amount = z.object({ amount: z.string(), raw: z.string(), usd: z.number() }).openapi("Amount");
const Transaction = z
  .object({
    step: z.number(),
    kind: z.enum(["approve", "lend", "withdraw", "borrow", "fee", "admin"]),
    description: z.string(),
    chainId: z.number(),
    from: z.string(),
    to: z.string().optional().openapi({ description: "EVM only" }),
    data: z.string().optional().openapi({ description: "EVM only" }),
    value: z.string().optional().openapi({ description: "EVM only: native value in wei" }),
    type: z.literal("sui").optional().openapi({ description: "Present on Sui, where the whole action is one programmable transaction" }),
    txBytes: z.string().optional().openapi({ description: "Sui only: base64 transaction for the user's wallet to sign. Absent when the user has no SUI for gas." }),
    txKindBytes: z.string().optional().openapi({ description: "Sui only: base64 transaction kind, to wrap in a sponsored transaction" }),
    gasLimit: z.string().optional().openapi({ description: "Suggested gas limit: simulated usage with headroom. Use it instead of a bare gas estimate. Present when the simulation succeeded." }),
  })
  .openapi("Transaction");
const Action = z
  .object({
    id: z.string(),
    request: z.record(z.string(), z.any()).openapi({ description: "The request as understood by the API. Signed." }),
    transactions: z.array(Transaction).openapi({ description: "Unsigned transactions. The user signs and sends them in order." }),
    preview: z.record(z.string(), z.any()),
    warnings: z.array(z.string()),
    simulation: z.object({ status: z.enum(["success", "reverted", "unavailable"]), gas: z.array(z.string()).optional(), error: z.string().optional() }),
    expiresAt: z.number(),
    signer: z.string(),
    signature: z.string().openapi({ description: "EIP-191 signature over keccak256(canonical JSON of {request, transactions, expiresAt})" }),
  })
  .openapi("Action");
const ErrorBody = z.object({ error: z.object({ code: z.string(), message: z.string() }) }).openapi("Error");

const json = <T extends z.ZodType>(schema: T, description: string) => ({ content: { "application/json": { schema } }, description });
const errors = { 400: json(ErrorBody, "Invalid request"), 429: json(ErrorBody, "Too many requests"), 422: json(ErrorBody, "The action cannot be done (limits, liquidity, LTV)") };
const body = <T extends z.ZodType>(schema: T) => ({ body: { content: { "application/json": { schema } }, required: true } });

const Owner = Addr.optional().openapi({ description: "Wallet that owns the fee vaults." });

/* ------------------------------- app ------------------------------- */

export const app = new OpenAPIHono({
  defaultHook: (result, c) => {
    if (!result.success) {
      const issue = result.error.issues[0];
      return c.json({ error: { code: "invalid_request", message: `${issue?.path.join(".")}: ${issue?.message}` } }, 400);
    }
  },
});

app.onError((err, c) => {
  if (err instanceof ApiError) return c.json({ error: { code: err.code, message: err.message } }, err.status);
  console.error(err);
  return c.json({ error: { code: "internal_error", message: "Something went wrong" } }, 500);
});

/* The API is open, so it is rate limited per address. A valid API key gets ten times the room. */
const PER_MINUTE = Number(process.env.RATE_LIMIT_PER_MIN ?? 240);
const hits = new Map<string, { n: number; reset: number }>();
app.use("/v1/*", async (c, next) => {
  let ip = "unknown";
  try {
    ip = (process.env.TRUST_PROXY ? c.req.header("x-forwarded-for")?.split(",")[0]?.trim() : undefined) ?? getConnInfo(c).remote.address ?? "unknown";
  } catch {
    return next(); // no socket: in-process calls
  }
  if (!process.env.TRUST_PROXY && /^(::1|127\.|::ffff:127\.)/.test(ip)) return next();
  const now = Date.now();
  let h = hits.get(ip);
  if (!h || h.reset < now) hits.set(ip, (h = { n: 0, reset: now + 60_000 }));
  if (hits.size > 50_000) for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
  if (++h.n > (hasKey(c.req.header("x-api-key")) ? PER_MINUTE * 10 : PER_MINUTE)) {
    c.header("retry-after", String(Math.ceil((h.reset - now) / 1000)));
    return c.json({ error: { code: "rate_limited", message: "Too many requests. Retry shortly." } }, 429);
  }
  return next();
});


type Ctx = { req: { header: (n: string) => string | undefined } };
/** Who is calling. A key is optional: without one the caller is public, or acts for the owner wallet it names. */
const integratorOf = (c: Ctx, owner?: Address): Integrator => {
  const key = c.req.header("x-api-key");
  if (key) return authenticate(key);
  return owner ? ownerOnly(owner) : PUBLIC;
};
/** For endpoints about one integrator's vaults: needs a key or an owner address. */
const ownerOf = (c: Ctx, owner?: Address): Integrator => {
  const i = integratorOf(c, owner);
  if (i === PUBLIC) throw new ApiError(400, "owner_required", "Pass owner: the wallet that owns the fee vaults");
  return i;
};

/* ------------------------------- read ------------------------------ */

app.openapi(
  createRoute({
    method: "get",
    path: "/v1/chains",
    tags: ["Read"],
    summary: "Supported chains",
    responses: { 200: json(z.object({ chains: z.array(z.object({ chainId: z.number(), name: z.string(), feeVaults: z.boolean() })), signer: z.string() }), "Chains and the address that signs action responses") },
  }),
  (c) =>
    c.json({
      chains: [
        ...Object.values(CHAINS).map((x) => ({ chainId: x.id, name: x.key, feeVaults: !!x.feeVaultFactory })),
        { chainId: SUI_CHAIN_ID, name: "sui", feeVaults: false },
      ],
      signer: signerAddress,
    }),
);

app.openapi(
  createRoute({
    method: "get",
    path: "/v1/lend/markets",
    tags: ["Read"],
    summary: "Lending markets and rates",
    request: { query: z.object({ chainId: ChainId.optional(), asset: z.string().optional().openapi({ example: "USDC" }) }) },
    responses: {
      200: json(
        z.object({
          markets: z.array(
            z.object({
              chainId: z.number(), market: z.string(), symbol: z.string(), asset: Token,
              rate: z.object({ base: z.number(), rewards: z.number(), total: z.number() }).openapi({ description: "% per year" }),
              totalLent: Amount, availableLiquidity: Amount, acceptsNative: z.boolean(),
            }),
          ),
        }),
        "Markets",
      ),
      ...errors,
    },
  }),
  async (c) => {
    const { chainId, asset } = c.req.valid("query");
    const ids = chainId ? [chainId] : CHAIN_IDS;
    const all = (await Promise.all(ids.map((id) => lendMarkets(id)))).flat();
    const markets = asset ? all.filter((m) => m.asset.symbol.toLowerCase() === asset.toLowerCase()) : all;
    return c.json({ markets }, 200);
  },
);

app.openapi(
  createRoute({
    method: "get",
    path: "/v1/borrow/markets",
    tags: ["Read"],
    summary: "Borrow markets, rates and limits",
    request: { query: z.object({ chainId: ChainId.optional(), collateral: z.string().optional().openapi({ example: "ETH" }), debt: z.string().optional().openapi({ example: "USDC" }) }) },
    responses: {
      200: json(
        z.object({
          markets: z.array(
            z.object({
              chainId: z.number(), market: z.string(), vaultId: z.number(), collateral: Token, debt: Token,
              borrowRate: z.number(), collateralRate: z.number(), maxLtv: z.number(), liquidationThreshold: z.number(), liquidationPenalty: z.number(),
              availableToBorrow: Amount, minBorrow: Amount, totalCollateral: Amount, totalDebt: Amount, oraclePrice: z.number(), oraclePriceRaw: z.string(),
            }),
          ),
        }),
        "Markets",
      ),
      ...errors,
    },
  }),
  async (c) => {
    const { chainId, collateral, debt } = c.req.valid("query");
    const ids = chainId ? [chainId] : CHAIN_IDS;
    let markets = (await Promise.all(ids.map((id) => borrowMarkets(id)))).flat();
    if (collateral) markets = markets.filter((m) => m.collateral.symbol.toLowerCase() === collateral.toLowerCase());
    if (debt) markets = markets.filter((m) => m.debt.symbol.toLowerCase() === debt.toLowerCase());
    return c.json({ markets }, 200);
  },
);

app.openapi(
  createRoute({
    method: "get",
    path: "/v1/positions/{user}",
    tags: ["Read"],
    summary: "A user's lending and borrowing positions",
    description: "Pass `owner` to include positions held through that owner's fee vaults (with principal and earned).",
    request: { params: z.object({ user: Addr }), query: z.object({ chainId: ChainId.optional(), owner: Owner }) },
    responses: { 200: json(z.object({ user: z.string(), totals: z.record(z.string(), z.number()), lend: z.array(z.any()), borrow: z.array(z.any()), chainsUnavailable: z.array(z.number()) }), "Positions"), ...errors },
  }),
  async (c) => {
    const q = c.req.valid("query");
    const who = integratorOf(c, q.owner as Address | undefined);
    return c.json(await userPortfolio(c.req.valid("param").user, who === PUBLIC ? undefined : who, q.chainId), 200);
  },
);

/* ------------------------------ actions ---------------------------- */

const LendRequest = z
  .object({
    chainId: ChainId,
    asset: z.string().openapi({ example: "USDC", description: 'Token symbol or address. "ETH" lends native ETH.' }),
    amount: DecimalAmount,
    user: Addr.openapi({ description: "Wallet that signs the transactions" }),
    receiver: Addr.optional().openapi({ description: "Defaults to user" }),
    vault: Addr.optional().openapi({ description: "Fee vault to lend through. Checked on-chain: it must come from the Fluid fee vault factory and take this asset. Without it the lend goes straight into the Fluid market." }),
    direct: z.boolean().optional().openapi({ description: "Skip the fee vault and lend straight into the Fluid market" }),
    simulate: Simulate,
  })
  .openapi("LendRequest");

app.openapi(
  createRoute({
    method: "post", path: "/v1/lend/deposit", tags: ["Actions"],
    summary: "Lend",
    description: "Goes through your fee vault for the asset when you have one, otherwise straight into the Fluid market.",
    request: { ...body(LendRequest) },
    responses: { 200: json(Action, "Transactions to sign"), ...errors },
  }),
  async (c) => c.json(await prepareLendDeposit(integratorOf(c), c.req.valid("json")), 200),
);

app.openapi(
  createRoute({
    method: "post", path: "/v1/lend/withdraw", tags: ["Actions"],
    summary: "Withdraw",
    request: { ...body(LendRequest.extend({ amount: AmountOrMax }).openapi("WithdrawRequest")) },
    responses: { 200: json(Action, "Transactions to sign"), ...errors },
  }),
  async (c) => c.json(await prepareLendWithdraw(integratorOf(c), c.req.valid("json")), 200),
);

const BorrowBase = { chainId: ChainId, user: Addr, simulate: Simulate };
const MaxLtv = z.number().positive().max(100).optional().openapi({ description: "Your own LTV cap in %, on top of the market limit", example: 70 });

const borrowRoutes: { kind: BorrowKind; summary: string; schema: z.ZodType; description?: string }[] = [
  {
    kind: "open",
    summary: "Open a position: deposit collateral and borrow in one transaction",
    description: "Pick the market with `collateral` + `debt` symbols, or `market` (vault address).",
    schema: z
      .object({
        ...BorrowBase,
        market: z.string().optional(),
        collateral: z.string().optional().openapi({ example: "ETH" }),
        debt: z.string().optional().openapi({ example: "USDC" }),
        collateralAmount: DecimalAmount.openapi({ example: "1" }),
        borrowAmount: DecimalAmount.optional().openapi({ example: "500" }),
        maxLtv: MaxLtv,
      })
      .openapi("OpenPositionRequest"),
  },
  { kind: "add-collateral", summary: "Add collateral", schema: z.object({ ...BorrowBase, positionId: z.string(), amount: DecimalAmount }).openapi("AddCollateralRequest") },
  { kind: "borrow", summary: "Borrow more", schema: z.object({ ...BorrowBase, positionId: z.string(), amount: DecimalAmount, maxLtv: MaxLtv }).openapi("BorrowRequest") },
  { kind: "repay", summary: "Repay", schema: z.object({ ...BorrowBase, positionId: z.string(), amount: AmountOrMax }).openapi("RepayRequest") },
  { kind: "withdraw-collateral", summary: "Withdraw collateral", schema: z.object({ ...BorrowBase, positionId: z.string(), amount: AmountOrMax, maxLtv: MaxLtv }).openapi("WithdrawCollateralRequest") },
  { kind: "close", summary: "Close: repay everything and withdraw all collateral in one transaction", schema: z.object({ ...BorrowBase, positionId: z.string() }).openapi("ClosePositionRequest") },
];

for (const r of borrowRoutes) {
  app.openapi(
    createRoute({
      method: "post", path: `/v1/borrow/${r.kind}`, tags: ["Actions"],
      summary: r.summary, description: r.description,
      request: { ...body(r.schema) },
      responses: { 200: json(Action, "Transactions to sign"), ...errors },
    }),
    async (c) => c.json(await prepareBorrow(integratorOf(c), r.kind, c.req.valid("json" as never) as BorrowBody), 200),
  );
}

/* ----------------------------- fee vaults -------------------------- */

app.openapi(
  createRoute({
    method: "get", path: "/v1/fee-vaults", tags: ["Fees"],
    summary: "Fee vaults of an owner wallet",
    request: { query: z.object({ chainId: ChainId.optional(), owner: Owner }) },
    responses: { 200: json(z.object({ vaults: z.array(z.any()), chainsUnavailable: z.array(z.number()) }), "Fee vaults with live stats"), ...errors },
  }),
  async (c) => {
    const q = c.req.valid("query");
    const { items, unavailable } = await integratorVaults(ownerOf(c, q.owner as Address | undefined), q.chainId);
    return c.json({ vaults: items, chainsUnavailable: unavailable }, 200);
  },
);

app.openapi(
  createRoute({
    method: "post", path: "/v1/fee-vaults", tags: ["Fees"],
    summary: "Create a fee vault for an asset",
    description: "Returns one transaction for the owner wallet to sign. After it lands, pass the vault address in lend requests and the fees accrue on-chain.",
    request: {
      ...body(
        z
          .object({
            chainId: ChainId,
            owner: Owner,
            asset: z.string().openapi({ example: "USDC" }),
            performanceFeeBps: z.number().int().min(0).max(5000).openapi({ example: 1000, description: "Share of the yield you keep. 1000 = 10%. Max 5000." }),
            managementFeeBps: z.number().int().min(0).max(500).default(0).openapi({ example: 0, description: "Yearly fee on assets. 100 = 1%. Max 500." }),
            withdrawalFeeBps: z.number().int().min(0).max(100).default(0).openapi({ example: 0, description: "Fee on each withdrawal, on the amount withdrawn. 50 = 0.5%. Max 100. Your fee wallet does not pay it." }),
            name: z.string().max(64).optional().openapi({ example: "Acme USDC Earn" }),
            symbol: z.string().max(16).optional().openapi({ example: "acUSDC" }),
            feeRecipient: Addr.optional().openapi({ description: "Defaults to your configured fee recipient" }),
          })
          .openapi("CreateFeeVaultRequest"),
      ),
    },
    responses: { 200: json(Action, "Transaction to sign with your owner wallet"), ...errors },
  }),
  async (c) => {
    const b = c.req.valid("json");
    const integrator = ownerOf(c, b.owner as Address | undefined);
    if (isSui(b.chainId)) throw new ApiError(409, "fee_vaults_not_deployed", "Fee vaults are not available on Sui yet: they need a Move package. Lending on Sui goes straight into the Fluid market.");
    const factory = factoryOf(b.chainId);
    const { market } = await resolveLendMarket(b.chainId, b.asset);
    const args = {
      fToken: market.market,
      owner: integrator.owner,
      feeRecipient: b.feeRecipient ?? integrator.feeRecipient,
      performanceFeeBps: b.performanceFeeBps,
      managementFeeBps: b.managementFeeBps,
      withdrawalFeeBps: b.withdrawalFeeBps,
      name: b.name ?? `${integrator.name} ${market.asset.symbol} Earn`,
      symbol: b.symbol ?? `e${market.asset.symbol}`,
    };
    const vault = await client(b.chainId).readContract({ address: factory, abi: feeVaultFactoryAbi, functionName: "predictVault", args: [integrator.owner, market.market] });
    return c.json(
      await prepareAdmin(
        b.chainId,
        integrator.owner,
        { action: "feeVault.create", integrator: integrator.id, chainId: b.chainId, ...args },
        { description: `Create fee vault "${args.name}" on the Fluid ${market.asset.symbol} market`, to: factory, data: encodeCreateVault(args) },
        { vault, ...args, marketRate: market.rate.total },
      ),
      200,
    );
  },
);

app.openapi(
  createRoute({
    method: "post", path: "/v1/fee-vaults/{vault}/fees", tags: ["Fees"],
    summary: "Change a fee vault's fees",
    description: "Yield earned so far is settled at the old rates first.",
    request: {
      params: z.object({ vault: Addr }),
      ...body(
        z
          .object({ chainId: ChainId, performanceFeeBps: z.number().int().min(0).max(5000).optional(), managementFeeBps: z.number().int().min(0).max(500).optional(), withdrawalFeeBps: z.number().int().min(0).max(100).optional() })
          .openapi("SetFeesRequest", { description: "Any fee left out stays as it is." }),
      ),
    },
    responses: { 200: json(Action, "Transaction to sign with your owner wallet"), ...errors },
  }),
  async (c) => {
    const integrator = integratorOf(c);
    const { vault } = c.req.valid("param");
    const b = c.req.valid("json");
    // only the vault's owner wallet can send this transaction, so anyone may ask for it
    const mine = integrator === PUBLIC ? await feeVaultAt(b.chainId, vault as Address) : (await listFeeVaults(b.chainId, integrator.owner)).find((v) => v.vault === vault);
    if (!mine) throw new ApiError(404, "fee_vault_not_found", `${vault} is not one of your fee vaults on chain ${b.chainId}`);
    const next = { performanceFeeBps: b.performanceFeeBps ?? mine.performanceFeeBps, managementFeeBps: b.managementFeeBps ?? mine.managementFeeBps, withdrawalFeeBps: b.withdrawalFeeBps ?? mine.withdrawalFeeBps };
    return c.json(
      await prepareAdmin(
        b.chainId,
        mine.owner,
        { action: "feeVault.setFees", integrator: integrator.id, chainId: b.chainId, vault, ...next },
        { description: `Set fees on ${mine.name}`, to: vault, data: encodeFunctionData({ abi: feeVaultAbi, functionName: "setFees", args: [next.performanceFeeBps, next.managementFeeBps, next.withdrawalFeeBps] }) },
        { vault, before: { performanceFeeBps: mine.performanceFeeBps, managementFeeBps: mine.managementFeeBps, withdrawalFeeBps: mine.withdrawalFeeBps }, after: next },
      ),
      200,
    );
  },
);

/* ------------------------------- stats ----------------------------- */

app.openapi(
  createRoute({
    method: "get", path: "/v1/stats", tags: ["Stats"],
    summary: "An owner's numbers: deployed, users, yield paid, fees earned",
    request: { query: z.object({ chainId: ChainId.optional(), owner: Owner }) },
    responses: {
      200: json(
        z.object({
          integrator: z.string(),
          totals: z.object({ deployedUsd: z.number(), users: z.number(), userYieldUsd: z.number(), feesUsd: z.number(), feesUnclaimedUsd: z.number() }),
          vaults: z.array(z.any()),
          chainsUnavailable: z.array(z.number()),
        }),
        "Stats read live from your fee vaults",
      ),
      ...errors,
    },
  }),
  async (c) => c.json(await integratorStats(ownerOf(c, c.req.valid("query").owner as Address | undefined), c.req.valid("query").chainId), 200),
);

app.openapi(
  createRoute({
    method: "get", path: "/v1/stats/users/{user}", tags: ["Stats"],
    summary: "One user: lent, earned, borrowed, including through the owner's fee vaults",
    request: { params: z.object({ user: Addr }), query: z.object({ chainId: ChainId.optional(), owner: Owner }) },
    responses: { 200: json(z.object({ user: z.string(), totals: z.record(z.string(), z.number()), lend: z.array(z.any()), borrow: z.array(z.any()), chainsUnavailable: z.array(z.number()) }), "User portfolio"), ...errors },
  }),
  async (c) => c.json(await userPortfolio(c.req.valid("param").user, ownerOf(c, c.req.valid("query").owner as Address | undefined), c.req.valid("query").chainId), 200),
);

/* ------------------------------- docs ------------------------------ */

/** Where the API is reachable from outside, e.g. https://example.com/fluid-embed. Only used to tell the docs where to send requests. */
const PUBLIC_URL = (process.env.PUBLIC_URL ?? "").replace(/\/+$/, "");

app.doc("/openapi.json", {
  openapi: "3.0.0",
  info: {
    title: "Fluid Embed API",
    version: "0.2.0",
    description: [
      "Lend and borrow on Fluid from any product.",
      "**No API key.** Every endpoint is open. To lend through a fee vault, pass its address as `vault`; it is checked on-chain against the fee vault factory. Vault and stats endpoints take the `owner` wallet.",
      "**Non-custodial.** The API never holds keys or funds. It returns unsigned transactions for the user's own wallet, simulated first, and signs each response so you can prove where it came from.",
      "**Verify before signing.** Check the response signature against the signer from `GET /v1/chains`, and check that every transaction only touches contracts you expect and only pays the user. The TypeScript SDK does this in `verifyAction`.",
      "Requests are rate limited per address. An optional `x-api-key` header raises the limit and is the only way to take a fee on borrows.",
    ].join("\n\n"),
  },
  ...(PUBLIC_URL ? { servers: [{ url: PUBLIC_URL }] } : {}),
});
// relative, so the docs work at the root and under a path prefix alike
app.get("/docs", swaggerUI({ url: "openapi.json" }));

/* ------------------------------ console ---------------------------- */

app.route("/v1/console", consoleApi);
app.use("/*", serveStatic({ root: "./web" }));
