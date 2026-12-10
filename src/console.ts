/**
 * Routes behind the integrator console (the web app in /web). The integrator is whoever holds
 * the wallet: its address owns the fee vaults on-chain, so there are no accounts to manage.
 * Every write returns an unsigned transaction for that wallet to sign.
 */
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { encodeDeployData, encodeFunctionData, formatUnits, getAddress, isAddress, parseAbi, parseUnits, type Address, type Hex } from "viem";
import { z } from "zod";
import { erc4626Abi, feeVaultAbi, feeVaultFactoryAbi } from "./abis.js";
import { approvals, balanceOf, finalize, prepareAdmin, type Draft } from "./actions.js";
import { activityOf } from "./activity.js";
import { CHAINS, CONSOLE_LIVE, FLUID_LENDING_FACTORY, registerFactory } from "./config.js";
import { chainConfig, client } from "./chain.js";
import { ApiError } from "./errors.js";
import { encodeCreateVault, factoryIsCurrent, factoryOf, feeVaultAt, listFeeVaults, netRate, type FeeVault } from "./feeVaults.js";
import { keyFor } from "./integrators.js";
import { lendMarkets, resolveLendMarket } from "./markets.js";
import { signerAddress } from "./signing.js";
import { SUI_CHAIN_ID } from "./sui.js";
import { amt, parseAmount } from "./util.js";

const factoryAdminAbi = parseAbi([
  "function owner() view returns (address)",
  "function depositCap(address fToken) view returns (uint256)",
  "function setDepositCap(address fToken, uint256 cap)",
  "function lendingFactory() view returns (address)",
]);
const vaultAdminAbi = parseAbi(["function owner() view returns (address)"]);

const CHAIN_NAMES: Record<number, string> = { 1: "Ethereum", 42161: "Arbitrum", 8453: "Base", 137: "Polygon", 9745: "Plasma" };
const EXPLORERS: Record<number, string> = { 1: "https://etherscan.io" };

const addr = z.string().refine((v) => isAddress(v), "must be an address").transform((v) => getAddress(v));
const chainId = z.coerce.number().int();
const bps = (max: number) => z.number().int().min(0).max(max);
function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const r = schema.safeParse(value);
  if (!r.success) throw new ApiError(400, "invalid_request", `${r.error.issues[0]?.path.join(".")}: ${r.error.issues[0]?.message}`);
  return r.data;
}

async function depositCapOf(chain: number, fToken: Address): Promise<bigint> {
  const factory = chainConfig(chain).feeVaultFactory;
  if (!factory) return 0n;
  return client(chain).readContract({ address: factory, abi: factoryAdminAbi, functionName: "depositCap", args: [fToken] });
}

const vaultOf = feeVaultAt;

export const consoleApi = new Hono();

/** What the console can offer right now. */
consoleApi.get("/config", async (c) => {
  const chains = await Promise.all(
    Object.values(CHAINS).map(async (cfg) => {
      const live = CONSOLE_LIVE[cfg.id] ?? [];
      const ready = !!cfg.feeVaultFactory && (await factoryIsCurrent(cfg.id));
      const markets = await lendMarkets(cfg.id).catch(() => []);
      const seen = new Set<string>();
      const assets = await Promise.all(
        markets
          .filter((m) => !seen.has(m.asset.symbol) && seen.add(m.asset.symbol))
          .map(async (m) => {
            const isLive = ready && live.includes(m.asset.symbol);
            const cap = isLive ? await depositCapOf(cfg.id, m.market).catch(() => 0n) : 0n;
            return { symbol: m.asset.symbol, offered: live.includes(m.asset.symbol), live: isLive, market: m.market, address: m.asset.address, decimals: m.asset.decimals, rate: m.rate.total, totalLent: m.totalLent, depositCap: cap > 0n ? amt(cap, m.asset) : null };
          }),
      );
      assets.sort((a, b) => Number(live.includes(b.symbol)) - Number(live.includes(a.symbol)));
      return { chainId: cfg.id, name: CHAIN_NAMES[cfg.id] ?? cfg.key, offered: live.length > 0, live: ready && live.length > 0, factory: ready ? cfg.feeVaultFactory! : null, explorer: EXPLORERS[cfg.id] ?? null, assets };
    }),
  );
  chains.sort((a, b) => Number(b.offered) - Number(a.offered) || a.chainId - b.chainId);
  // Sui has no fee vaults yet: listed so the console can show what is coming
  const suiSeen = new Set<string>();
  const suiAssets = (await lendMarkets(SUI_CHAIN_ID).catch(() => []))
    .filter((m) => !suiSeen.has(m.asset.symbol) && suiSeen.add(m.asset.symbol))
    .map((m) => ({ symbol: m.asset.symbol, offered: false, live: false, market: m.market, address: m.asset.address, decimals: m.asset.decimals, rate: m.rate.total, totalLent: m.totalLent, depositCap: null }));
  return c.json({ signer: signerAddress, chains: [...chains, { chainId: SUI_CHAIN_ID, name: "Sui", offered: false, live: false, factory: null, explorer: null, assets: suiAssets }] });
});

/** Adds what only the console knows: the test cap, and fees net of what the fee wallet already took out. */
async function enrich(v: FeeVault) {
  const cap = await depositCapOf(v.chainId, v.market).catch(() => 0n);
  // The chain cannot tell fees from the fee wallet's own yield when that wallet also lends.
  // What it took out counts against fees first, so "ready to collect" drops once fees are collected.
  const history = await activityOf(v.chainId, v.vault).catch(() => null);
  let feesUnclaimed = v.feesUnclaimed;
  if (history && !history.incomplete) {
    const taken = history.events.filter((e) => e.type === "withdraw" && e.user?.toLowerCase() === v.feeRecipient.toLowerCase()).reduce((a, e) => a + BigInt(e.assets ?? "0"), 0n);
    const left = BigInt(v.fees.raw) > taken ? BigInt(v.fees.raw) - taken : 0n;
    if (left < BigInt(v.feesUnclaimed.raw)) feesUnclaimed = amt(left, v.asset);
  }
  return { ...v, feesUnclaimed, depositCap: cap > 0n ? amt(cap, v.asset) : null };
}

const liveChains = () => Object.values(CHAINS).filter((x) => x.feeVaultFactory);

/** Every vault created through the console's factories, largest first. */
consoleApi.get("/vaults", async (c) => {
  const lists = await Promise.all(liveChains().map((x) => listFeeVaults(x.id).catch(() => [])));
  const vaults = await Promise.all(lists.flat().map(enrich));
  vaults.sort((a, b) => b.deployed.usd - a.deployed.usd);
  return c.json({ vaults });
});

consoleApi.get("/owners/:owner/vaults", async (c) => {
  const owner = parse(addr, c.req.param("owner"));
  const lists = await Promise.all(liveChains().map((x) => listFeeVaults(x.id, owner).catch(() => [])));
  return c.json({ owner, vaults: await Promise.all(lists.flat().map(enrich)) });
});

consoleApi.get("/vaults/:vault/activity", async (c) => {
  const vault = parse(addr, c.req.param("vault"));
  const chain = parse(chainId, c.req.query("chainId") ?? 1);
  const v = await vaultOf(chain, vault);
  const { events, scannedTo, incomplete } = await activityOf(chain, vault);
  return c.json({
    vault,
    scannedTo,
    incomplete,
    events: events.map((e) => ({ type: e.type, time: e.time, tx: e.tx, user: e.user ?? null, amount: e.assets ? amt(BigInt(e.assets), v.asset) : null, performanceFeeBps: e.performanceFeeBps, managementFeeBps: e.managementFeeBps, withdrawalFeeBps: e.withdrawalFeeBps })),
  });
});

/** A wallet's balance and position in one vault, for the try-it panel and fee collection. */
consoleApi.get("/vaults/:vault/account/:user", async (c) => {
  const vault = parse(addr, c.req.param("vault"));
  const user = parse(addr, c.req.param("user"));
  const chain = parse(chainId, c.req.query("chainId") ?? 1);
  const v = await vaultOf(chain, vault);
  const cl = client(chain);
  const [wallet, s, maxDeposit] = await Promise.all([
    balanceOf(chain, v.asset, user),
    cl.readContract({ address: vault, abi: feeVaultAbi, functionName: "userStats", args: [user] }),
    cl.readContract({ address: vault, abi: parseAbi(["function maxDeposit(address) view returns (uint256)"]), functionName: "maxDeposit", args: [user] }),
  ]);
  return c.json({ user, wallet: amt(wallet, v.asset), lent: amt(s.assets, v.asset), principal: amt(s.principal, v.asset), earned: amt(s.earned, v.asset), withdrawable: amt(s.withdrawable, v.asset), maxDeposit: amt(maxDeposit > 10n ** 30n ? 10n ** 30n : maxDeposit, v.asset) });
});

consoleApi.post("/vaults", async (c) => {
  const b = parse(
    z.object({ chainId, asset: z.string(), owner: addr, feeRecipient: addr.optional(), performanceFeeBps: bps(5000), managementFeeBps: bps(500).default(0), withdrawalFeeBps: bps(100).default(0), name: z.string().trim().min(1).max(64), symbol: z.string().trim().min(1).max(16) }),
    await c.req.json(),
  );
  const factory = factoryOf(b.chainId);
  const { market } = await resolveLendMarket(b.chainId, b.asset);
  if (!(CONSOLE_LIVE[b.chainId] ?? []).includes(market.asset.symbol)) throw new ApiError(422, "not_live", `${market.asset.symbol} on chain ${b.chainId} is not open in the console yet`);
  const args = { fToken: market.market, owner: b.owner, feeRecipient: b.feeRecipient ?? b.owner, performanceFeeBps: b.performanceFeeBps, managementFeeBps: b.managementFeeBps, withdrawalFeeBps: b.withdrawalFeeBps, name: b.name, symbol: b.symbol };
  const vault = await client(b.chainId).readContract({ address: factory, abi: feeVaultFactoryAbi, functionName: "predictVault", args: [b.owner, market.market] });
  return c.json(
    await prepareAdmin(
      b.chainId,
      b.owner,
      { action: "feeVault.create", chainId: b.chainId, ...args },
      { description: `Create fee vault "${b.name}" on the Fluid ${market.asset.symbol} market`, to: factory, data: encodeCreateVault(args) },
      { vault, ...args, marketRate: market.rate.total, netRate: netRate(market, b.performanceFeeBps, b.managementFeeBps) },
    ),
  );
});

async function ownedVault(chain: number, vault: Address, owner: Address): Promise<FeeVault> {
  const v = await vaultOf(chain, vault);
  if (v.owner !== owner) throw new ApiError(403, "not_vault_owner", `Only the vault owner ${v.owner} can change this vault`);
  return v;
}

consoleApi.post("/vaults/:vault/fees", async (c) => {
  const vault = parse(addr, c.req.param("vault"));
  const body = parse(z.object({ chainId, owner: addr, performanceFeeBps: bps(5000).optional(), managementFeeBps: bps(500).optional(), withdrawalFeeBps: bps(100).optional() }), await c.req.json());
  const v = await ownedVault(body.chainId, vault, body.owner);
  // anything left out stays as it is
  const b = { ...body, performanceFeeBps: body.performanceFeeBps ?? v.performanceFeeBps, managementFeeBps: body.managementFeeBps ?? v.managementFeeBps, withdrawalFeeBps: body.withdrawalFeeBps ?? v.withdrawalFeeBps };
  return c.json(
    await prepareAdmin(
      b.chainId,
      b.owner,
      { action: "feeVault.setFees", chainId: b.chainId, vault, performanceFeeBps: b.performanceFeeBps, managementFeeBps: b.managementFeeBps, withdrawalFeeBps: b.withdrawalFeeBps },
      { description: `Set the fees on ${v.name}: ${b.performanceFeeBps / 100}% of yield, ${b.withdrawalFeeBps / 100}% on withdrawals`, to: vault, data: encodeFunctionData({ abi: feeVaultAbi, functionName: "setFees", args: [b.performanceFeeBps, b.managementFeeBps, b.withdrawalFeeBps] }) },
      { vault, before: { performanceFeeBps: v.performanceFeeBps, managementFeeBps: v.managementFeeBps, withdrawalFeeBps: v.withdrawalFeeBps }, after: { performanceFeeBps: b.performanceFeeBps, managementFeeBps: b.managementFeeBps, withdrawalFeeBps: b.withdrawalFeeBps } },
    ),
  );
});

consoleApi.post("/vaults/:vault/fee-recipient", async (c) => {
  const vault = parse(addr, c.req.param("vault"));
  const b = parse(z.object({ chainId, owner: addr, feeRecipient: addr }), await c.req.json());
  const v = await ownedVault(b.chainId, vault, b.owner);
  return c.json(
    await prepareAdmin(
      b.chainId,
      b.owner,
      { action: "feeVault.setFeeRecipient", chainId: b.chainId, vault, feeRecipient: b.feeRecipient },
      { description: `Send ${v.name} fees to ${b.feeRecipient}`, to: vault, data: encodeFunctionData({ abi: feeVaultAbi, functionName: "setFeeRecipient", args: [b.feeRecipient] }) },
      { vault, before: v.feeRecipient, after: b.feeRecipient },
    ),
  );
});

/** Lend into one specific vault. What an integrator's app does for its users, here for trying it out. */
consoleApi.post("/vaults/:vault/deposit", async (c) => {
  const vault = parse(addr, c.req.param("vault"));
  const b = parse(z.object({ chainId, user: addr, amount: z.string() }), await c.req.json());
  const v = await vaultOf(b.chainId, vault);
  const raw = parseAmount(b.amount, v.asset);
  const fmt = `${formatUnits(raw, v.asset.decimals)} ${v.asset.symbol}`;
  const warnings: string[] = [];
  const [held, max] = await Promise.all([
    balanceOf(b.chainId, v.asset, b.user),
    client(b.chainId).readContract({ address: vault, abi: parseAbi(["function maxDeposit(address) view returns (uint256)"]), functionName: "maxDeposit", args: [b.user] }),
  ]);
  if (raw > max) throw new ApiError(422, "deposit_cap", `This vault takes at most ${Math.floor(Number(formatUnits(max, v.asset.decimals)) * 100) / 100} ${v.asset.symbol} more right now (test deposit cap)`);
  if (held < raw) warnings.push(`Wallet holds ${formatUnits(held, v.asset.decimals)} ${v.asset.symbol}, less than ${fmt}`);
  const drafts: Draft[] = [
    ...(await approvals(b.chainId, v.asset, b.user, vault, raw, v.name)),
    { kind: "lend", description: `Lend ${fmt} in ${v.name}`, to: vault, data: encodeFunctionData({ abi: erc4626Abi, functionName: "deposit", args: [raw, b.user] }), value: "0" },
  ];
  return c.json(await finalize(b.chainId, b.user, { action: "lend.deposit", chainId: b.chainId, vault, amount: b.amount, user: b.user }, drafts, { vault, lend: amt(raw, v.asset), rate: v.netRate }, warnings, { simulate: true }));
});

/** Withdraw from one vault. Also how a fee recipient collects fees: they are vault shares. */
consoleApi.post("/vaults/:vault/withdraw", async (c) => {
  const vault = parse(addr, c.req.param("vault"));
  const b = parse(z.object({ chainId, user: addr, amount: z.string() }), await c.req.json());
  const v = await vaultOf(b.chainId, vault);
  const cl = client(b.chainId);
  const shares = await cl.readContract({ address: vault, abi: erc4626Abi, functionName: "balanceOf", args: [b.user] });
  if (shares === 0n) throw new ApiError(422, "no_position", `${b.user} has nothing in ${v.name}`);
  const [assets, available] = await Promise.all([
    cl.readContract({ address: vault, abi: erc4626Abi, functionName: "convertToAssets", args: [shares] }),
    cl.readContract({ address: vault, abi: erc4626Abi, functionName: "maxWithdraw", args: [b.user] }),
  ]);
  const all = b.amount === "max";
  // "max" pays out the position minus the withdrawal fee. The fee wallet does not pay one.
  const exitBps = b.user === v.feeRecipient ? 0 : v.withdrawalFeeBps;
  const feeOnAll = exitBps ? (assets * BigInt(exitBps) + BigInt(10_000 + exitBps) - 1n) / BigInt(10_000 + exitBps) : 0n;
  const full = assets - feeOnAll;
  const raw = all ? full : parseAmount(b.amount, v.asset);
  const show = (x: bigint) => `${formatUnits(x, v.asset.decimals)} ${v.asset.symbol}`;
  if (raw > full) throw new ApiError(422, "insufficient_balance", `Only ${show(full)} to withdraw${exitBps ? ` after the ${exitBps / 100}% withdrawal fee` : ""}`);
  if (raw > available) throw new ApiError(422, "insufficient_liquidity", `Only ${show(available)} can be withdrawn right now`);
  const fee = !exitBps ? 0n : all ? feeOnAll : (raw * BigInt(exitBps) + 9_999n) / 10_000n;
  const data = all
    ? encodeFunctionData({ abi: erc4626Abi, functionName: "redeem", args: [shares, b.user, b.user] })
    : encodeFunctionData({ abi: erc4626Abi, functionName: "withdraw", args: [raw, b.user, b.user] });
  const drafts: Draft[] = [{ kind: "withdraw", description: `Withdraw ${all ? "all " : ""}${formatUnits(raw, v.asset.decimals)} ${v.asset.symbol} from ${v.name}`, to: vault, data, value: "0" }];
  return c.json(await finalize(b.chainId, b.user, { action: "lend.withdraw", chainId: b.chainId, vault, amount: b.amount, user: b.user }, drafts, { vault, withdraw: amt(raw, v.asset), fee: amt(fee, v.asset), withdrawalFeeBps: exitBps }, [], { simulate: true }));
});

/** The wallet proves it is the owner by signing a dated message; it gets its API key back. */
consoleApi.post("/keys", async (c) => {
  const b = parse(z.object({ owner: addr, message: z.string().max(300), signature: z.string().regex(/^0x[0-9a-fA-F]+$/) }), await c.req.json());
  const m = /^Fluid Embed: show the API key for (0x[0-9a-fA-F]{40})\nIssued at: (\d+)$/.exec(b.message);
  if (!m || getAddress(m[1]!) !== b.owner) throw new ApiError(400, "invalid_request", "Unexpected message");
  if (Math.abs(Date.now() / 1000 - Number(m[2])) > 600) throw new ApiError(400, "expired", "That signature is too old, try again");
  const ok = await client(1).verifyMessage({ address: b.owner, message: b.message, signature: b.signature as Hex }).catch(() => false);
  if (!ok) throw new ApiError(403, "bad_signature", "The signature does not match this wallet");
  return c.json({ apiKey: keyFor(b.owner) });
});

/* ------------------------------ one-time setup ------------------------------ */

const artifact = () => JSON.parse(readFileSync("artifacts/FluidFeeVaultFactory.json", "utf8")) as { abi: never[]; bytecode: Hex };

consoleApi.get("/setup", async (c) => {
  const chain = parse(chainId, c.req.query("chainId") ?? 1);
  const cfg = chainConfig(chain);
  if (!cfg.feeVaultFactory) return c.json({ chainId: chain, factory: null });
  const cl = client(chain);
  const owner = await cl.readContract({ address: cfg.feeVaultFactory, abi: factoryAdminAbi, functionName: "owner" });
  // contracts from an earlier version: the owner deploys the current ones, nothing else can be done until then
  if (!(await factoryIsCurrent(chain))) return c.json({ chainId: chain, factory: cfg.feeVaultFactory, owner, outdated: true, caps: [] });
  const markets = (await lendMarkets(chain)).filter((m) => (CONSOLE_LIVE[chain] ?? []).includes(m.asset.symbol));
  const caps = await Promise.all(markets.map(async (m) => ({ symbol: m.asset.symbol, cap: amt(await depositCapOf(chain, m.market), m.asset) })));
  return c.json({ chainId: chain, factory: cfg.feeVaultFactory, owner, outdated: false, caps });
});

/** The contract-creation transaction for the factory (and with it the vault implementation). */
consoleApi.post("/setup/factory", async (c) => {
  const b = parse(z.object({ chainId, owner: addr }), await c.req.json());
  await replaceable(b.chainId, b.owner);
  const a = artifact();
  return c.json({ chainId: b.chainId, from: b.owner, data: encodeDeployData({ abi: a.abi, bytecode: a.bytecode, args: [b.owner, FLUID_LENDING_FACTORY] } as never) });
});

/** A registered factory can only be replaced by a new one that has the same owner. */
async function replaceable(chain: number, newOwner: Address) {
  const existing = chainConfig(chain).feeVaultFactory;
  if (!existing) return;
  const owner = await client(chain).readContract({ address: existing, abi: factoryAdminAbi, functionName: "owner" });
  if (owner.toLowerCase() !== newOwner.toLowerCase()) throw new ApiError(409, "already_deployed", `A factory is already registered for this chain. Only its owner ${owner} can replace it.`);
}

/** Tell the API which transaction deployed the factory. The first valid one wins; after that only its owner can replace it. */
consoleApi.post("/setup/factory/register", async (c) => {
  const b = parse(z.object({ chainId, txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) }), await c.req.json());
  const cl = client(b.chainId);
  const [tx, receipt] = await Promise.all([cl.getTransaction({ hash: b.txHash as Hex }), cl.getTransactionReceipt({ hash: b.txHash as Hex })]).catch(() => {
    throw new ApiError(404, "tx_not_found", "That transaction is not mined yet");
  });
  // it must be exactly our factory code, pointed at Fluid's real lending factory
  if (receipt.status !== "success" || !receipt.contractAddress || !tx.input.toLowerCase().startsWith(artifact().bytecode.toLowerCase())) {
    throw new ApiError(422, "not_the_factory", "That transaction did not deploy the Fluid fee vault factory");
  }
  const lf = await cl.readContract({ address: receipt.contractAddress, abi: factoryAdminAbi, functionName: "lendingFactory" });
  if (lf.toLowerCase() !== FLUID_LENDING_FACTORY.toLowerCase()) throw new ApiError(422, "not_the_factory", "That factory does not point at Fluid's lending factory");
  await replaceable(b.chainId, await cl.readContract({ address: receipt.contractAddress, abi: factoryAdminAbi, functionName: "owner" }));
  registerFactory(b.chainId, getAddress(receipt.contractAddress), Number(receipt.blockNumber));
  return c.json({ chainId: b.chainId, factory: getAddress(receipt.contractAddress), deployBlock: Number(receipt.blockNumber) });
});

/** Cap how much each vault may hold while the contracts are unaudited. Signed by the factory owner. */
consoleApi.post("/setup/deposit-cap", async (c) => {
  const b = parse(z.object({ chainId, asset: z.string(), cap: z.string().regex(/^\d+(\.\d+)?$/) }), await c.req.json());
  const factory = factoryOf(b.chainId);
  const { market } = await resolveLendMarket(b.chainId, b.asset);
  const owner = await client(b.chainId).readContract({ address: factory, abi: factoryAdminAbi, functionName: "owner" });
  const raw = parseUnits(b.cap, market.asset.decimals);
  return c.json(
    await prepareAdmin(
      b.chainId,
      owner,
      { action: "factory.setDepositCap", chainId: b.chainId, asset: market.asset.symbol, cap: b.cap },
      { description: raw === 0n ? `Remove the ${market.asset.symbol} deposit cap` : `Cap each ${market.asset.symbol} vault at ${b.cap} ${market.asset.symbol}`, to: factory, data: encodeFunctionData({ abi: factoryAdminAbi, functionName: "setDepositCap", args: [market.market, raw] }) },
      { factory, owner, cap: amt(raw, market.asset) },
    ),
  );
});
