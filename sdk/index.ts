/**
 * Fluid Embed TypeScript client. The API is plain REST, so this file is a convenience:
 * typed calls, the response verifier, and a helper that signs and sends an action.
 */
import { Transaction } from "@mysten/sui/transactions";
import { fromBase64, toHex } from "@mysten/sui/utils";
import {
  decodeFunctionData,
  getAddress,
  keccak256,
  parseAbi,
  recoverMessageAddress,
  stringToBytes,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";

export interface Tx {
  step: number;
  kind: "approve" | "lend" | "withdraw" | "borrow" | "fee" | "admin";
  description: string;
  chainId: number;
  from: Address;
  /** EVM */
  to: Address;
  data: Hex;
  value: string;
  gasLimit?: string;
  /** Sui: the whole action is one programmable transaction */
  type?: "sui";
  /** Sui: base64 transaction for the user's wallet to sign. Absent when the user has no SUI for gas. */
  txBytes?: string;
  /** Sui: base64 transaction kind, to wrap in a sponsored transaction */
  txKindBytes?: string;
}

export interface Action {
  id: string;
  request: Record<string, unknown>;
  transactions: Tx[];
  preview: Record<string, any>;
  warnings: string[];
  simulation: { status: "success" | "reverted" | "unavailable"; gas?: string[]; error?: string };
  expiresAt: number;
  signer: Address;
  signature: Hex;
}

export class FluidEmbedError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Sui has no EVM chain id: Fluid Embed uses 784, its SLIP-44 coin type. */
export const SUI_CHAIN_ID = 784;

/** Fluid's packages on Sui mainnet. A Sui action may only call these and the Sui framework. */
export const FLUID_SUI_PACKAGES = [
  "0xc63078660d7e3ed001e565b8bd7e2e6eb7313ef809051165cda901621e1db842", // lending
  "0x937156ee38d5c0a9e061dedd549867aeee88c478fad7f3213b66ca4f95906743", // vaults
  "0x2caaa38d2c1c424d8ec79750c110d2211f2e06d66a9a261204f721175da15bcc", // oracle
];

type Q = Record<string, string | number | undefined>;

export class FluidEmbed {
  constructor(private opts: { baseUrl: string; apiKey?: string }) {}

  private async call<T>(method: "GET" | "POST", path: string, q?: Q, body?: unknown): Promise<T> {
    const url = new URL(path, this.opts.baseUrl);
    for (const [k, v] of Object.entries(q ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    const res = await fetch(url, {
      method,
      headers: { "content-type": "application/json", ...(this.opts.apiKey ? { "x-api-key": this.opts.apiKey } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json()) as any;
    if (!res.ok) throw new FluidEmbedError(res.status, data?.error?.code ?? "error", data?.error?.message ?? res.statusText);
    return data as T;
  }

  // read
  chains = () => this.call<{ chains: { chainId: number; name: string; feeVaults: boolean }[]; signer: Address }>("GET", "/v1/chains");
  lendMarkets = (q?: { chainId?: number; asset?: string }) => this.call<{ markets: any[] }>("GET", "/v1/lend/markets", q);
  borrowMarkets = (q?: { chainId?: number; collateral?: string; debt?: string }) => this.call<{ markets: any[] }>("GET", "/v1/borrow/markets", q);
  positions = (user: Address, chainId?: number, owner?: Address) => this.call<any>("GET", `/v1/positions/${user}`, { chainId, owner });

  // lend
  lend = (b: { chainId: number; asset: string; amount: string; user: Address; receiver?: Address; vault?: Address; direct?: boolean }) => this.call<Action>("POST", "/v1/lend/deposit", undefined, b);
  withdraw = (b: { chainId: number; asset: string; amount: string; user: Address; receiver?: Address; vault?: Address; direct?: boolean }) => this.call<Action>("POST", "/v1/lend/withdraw", undefined, b);

  // borrow
  openPosition = (b: { chainId: number; user: Address; collateral?: string; debt?: string; market?: string; collateralAmount: string; borrowAmount?: string; maxLtv?: number }) =>
    this.call<Action>("POST", "/v1/borrow/open", undefined, b);
  addCollateral = (b: { chainId: number; user: Address; positionId: string; amount: string }) => this.call<Action>("POST", "/v1/borrow/add-collateral", undefined, b);
  borrow = (b: { chainId: number; user: Address; positionId: string; amount: string; maxLtv?: number }) => this.call<Action>("POST", "/v1/borrow/borrow", undefined, b);
  repay = (b: { chainId: number; user: Address; positionId: string; amount: string }) => this.call<Action>("POST", "/v1/borrow/repay", undefined, b);
  withdrawCollateral = (b: { chainId: number; user: Address; positionId: string; amount: string; maxLtv?: number }) => this.call<Action>("POST", "/v1/borrow/withdraw-collateral", undefined, b);
  closePosition = (b: { chainId: number; user: Address; positionId: string }) => this.call<Action>("POST", "/v1/borrow/close", undefined, b);

  // fees
  // `owner` is the wallet that owns the fee vaults. Leave it out only when the client was given an API key.
  feeVaults = (chainId?: number, owner?: Address) => this.call<{ vaults: any[] }>("GET", "/v1/fee-vaults", { chainId, owner });
  createFeeVault = (b: { chainId: number; owner?: Address; asset: string; performanceFeeBps: number; managementFeeBps?: number; withdrawalFeeBps?: number; name?: string; symbol?: string; feeRecipient?: Address }) =>
    this.call<Action>("POST", "/v1/fee-vaults", undefined, b);
  /** Fees left out stay as they are. */
  setFees = (vault: Address, b: { chainId: number; performanceFeeBps?: number; managementFeeBps?: number; withdrawalFeeBps?: number }) => this.call<Action>("POST", `/v1/fee-vaults/${vault}/fees`, undefined, b);

  // stats
  stats = (chainId?: number, owner?: Address) => this.call<any>("GET", "/v1/stats", { chainId, owner });
  userStats = (user: Address, chainId?: number, owner?: Address) => this.call<any>("GET", `/v1/stats/users/${user}`, { chainId, owner });
}

/* ------------------------------------------------------------------ */
/*                             verification                            */
/* ------------------------------------------------------------------ */

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const abi = parseAbi([
  "function approve(address spender, uint256 amount)",
  "function transfer(address to, uint256 amount)",
  "function deposit(uint256 assets, address receiver)",
  "function depositNative(address receiver)",
  "function withdraw(uint256 assets, address receiver, address owner)",
  "function redeem(uint256 shares, address receiver, address owner)",
  "function withdrawNative(uint256 assets, address receiver, address owner)",
  "function redeemNative(uint256 shares, address receiver, address owner)",
  "function operate(uint256 nftId, int256 newCol, int256 newDebt, address to)",
  "function createVault(address fToken, address owner, address feeRecipient, uint16 performanceFeeBps, uint16 managementFeeBps, uint16 withdrawalFeeBps, string name, string symbol)",
  "function setFees(uint16 performanceFeeBps, uint16 managementFeeBps, uint16 withdrawalFeeBps)",
]);

export interface Expect {
  /** the API's signing address, pinned in your config (GET /v1/chains shows it) */
  signer: Address;
  /** wallet that will sign */
  user: Address;
  /** contracts you allow funds to move through: the markets and fee vaults you list in your product */
  allowedContracts: Address[];
  /** fields of the request you sent that must match what was signed, e.g. { amount: "1000", asset: "USDC" } */
  request?: Record<string, unknown>;
  /** where funds may be sent. Defaults to the user. */
  receiver?: Address;
  /** your fee recipient and the most a fee step may transfer, in base units */
  fee?: { recipient: Address; maxRaw: bigint };
  /** Sui only: packages an action may call. Defaults to FLUID_SUI_PACKAGES. */
  suiPackages?: string[];
}

/** Sui framework calls a Fluid action is built from. Anything else is rejected. */
const SUI_FRAMEWORK = new Set([
  "0x1::option::some", "0x1::option::none", "0x1::option::destroy_some", "0x1::option::destroy_none",
  "0x2::balance::zero", "0x2::balance::split", "0x2::balance::send_funds", "0x2::balance::redeem_funds",
  "0x2::coin::into_balance", "0x2::coin::from_balance", "0x2::coin::send_funds", "0x2::coin::redeem_funds",
  "0x2::transfer::public_transfer",
]);
const short = (pkg: string) => `0x${pkg.replace(/^0x0*/, "") || "0"}`;

function verifySui(tx: Tx, expect: Expect, fail: (why: string) => never) {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const packages = (expect.suiPackages ?? FLUID_SUI_PACKAGES).map((p) => p.toLowerCase());
  const payees = [expect.user, expect.receiver, expect.fee?.recipient].filter(Boolean) as string[];
  if (!tx.txKindBytes) fail("Sui step has no transaction");

  const check = (data: ReturnType<Transaction["getData"]>, label: string) => {
    const pure = (arg: any): Uint8Array | undefined => {
      const input = arg?.$kind === "Input" ? data.inputs[arg.Input] : undefined;
      return input?.$kind === "Pure" ? fromBase64(input.Pure.bytes) : undefined;
    };
    const payee = (arg: any, what: string) => {
      const bytes = pure(arg);
      const to = bytes?.length === 32 ? `0x${toHex(bytes)}` : undefined;
      if (!to || !payees.some((p) => same(p, to))) fail(`${label}: ${what} pays ${to ?? "an address that is not a plain input"}`);
      return to!;
    };
    const feeSplits = new Set<number>();
    for (const [i, c] of data.commands.entries()) {
      if (c.$kind === "SplitCoins" || c.$kind === "MergeCoins") continue; // the user's own coins being prepared
      if (c.$kind === "TransferObjects") {
        payee(c.TransferObjects.address, "an object transfer");
        continue;
      }
      if (c.$kind !== "MoveCall") fail(`${label}: unexpected ${c.$kind} command`);
      const m = (c as any).MoveCall as { package: string; module: string; function: string; arguments: any[] };
      const name = `${short(m.package)}::${m.module}::${m.function}`;
      if (packages.includes(m.package.toLowerCase())) continue;
      if (!SUI_FRAMEWORK.has(name)) fail(`${label}: calls ${name}, which a Fluid action never does`);
      if (m.function === "send_funds" || m.function === "public_transfer") {
        const to = payee(m.arguments[1], name);
        // only the bounded fee split may go to anyone other than the user
        if (!same(to, expect.user) && !(expect.receiver && same(to, expect.receiver))) {
          const src = m.arguments[0];
          const from = src?.$kind === "NestedResult" ? src.NestedResult[0] : src?.$kind === "Result" ? src.Result : -1;
          if (name !== "0x2::balance::send_funds" || !feeSplits.has(from)) fail(`${label}: ${name} sends more than the fee to ${to}`);
        }
      }
      if (name === "0x2::balance::split") {
        const bytes = pure(m.arguments[1]);
        const amount = bytes?.length === 8 ? new DataView(bytes.buffer, bytes.byteOffset, 8).getBigUint64(0, true) : undefined;
        if (!expect.fee || amount === undefined || amount > expect.fee.maxRaw) fail(`${label}: splits off ${amount ?? "an unknown amount"}, above your maximum fee`);
        feeSplits.add(i);
      }
    }
  };

  check(Transaction.fromKind(tx.txKindBytes!).getData(), "txKindBytes");
  if (tx.txBytes) {
    const data = Transaction.from(tx.txBytes).getData();
    if (!data.sender || !same(data.sender, expect.user)) fail(`txBytes is sent from ${data.sender}`);
    if (data.gasData.owner && !same(data.gasData.owner, expect.user)) fail(`txBytes has gas paid by ${data.gasData.owner}`);
    check(data, "txBytes");
    // both encodings must describe the same commands
    if (JSON.stringify(data.commands) !== JSON.stringify(Transaction.fromKind(tx.txKindBytes!).getData().commands)) fail("txBytes and txKindBytes differ");
  }
}

/**
 * Run this in your own backend before showing transactions to the user. It does not call the API.
 * Checks: the response is signed by Fluid and not expired, it answers the request you sent,
 * and every transaction only touches contracts you allow and only pays the user (plus your fee).
 */
export async function verifyAction(action: Action, expect: Expect): Promise<void> {
  const fail = (why: string): never => {
    throw new Error(`Fluid Embed verification failed: ${why}`);
  };
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const allowed = (a: string) => expect.allowedContracts.some((x) => same(x, a));
  const receiver = expect.receiver ?? expect.user;

  if (Date.now() / 1000 > action.expiresAt) fail("response expired");
  const digest = keccak256(stringToBytes(canonical({ request: action.request, transactions: action.transactions, expiresAt: action.expiresAt })));
  const recovered = await recoverMessageAddress({ message: { raw: digest }, signature: action.signature });
  if (!same(recovered, expect.signer)) fail(`signed by ${recovered}, expected ${expect.signer}`);

  for (const [k, v] of Object.entries(expect.request ?? {})) {
    if (canonical(action.request[k]) !== canonical(v)) fail(`request.${k} is ${JSON.stringify(action.request[k])}, expected ${JSON.stringify(v)}`);
  }

  for (const tx of action.transactions) {
    if (!same(tx.from, expect.user)) fail(`step ${tx.step} is sent from ${tx.from}`);
    if (tx.type === "sui") {
      verifySui(tx, expect, fail);
      continue;
    }
    let fn: ReturnType<typeof decodeFunctionData<typeof abi>>;
    try {
      fn = decodeFunctionData({ abi, data: tx.data });
    } catch {
      return fail(`step ${tx.step} calls an unknown function`);
    }
    switch (fn.functionName) {
      case "approve":
        if (!allowed(fn.args[0])) fail(`step ${tx.step} approves ${fn.args[0]}, which is not an allowed contract`);
        break;
      case "transfer":
        if (!expect.fee || !same(fn.args[0], expect.fee.recipient)) fail(`step ${tx.step} transfers tokens to ${fn.args[0]}`);
        if (fn.args[1] > expect.fee!.maxRaw) fail(`step ${tx.step} fee ${fn.args[1]} is above your maximum`);
        break;
      case "createVault":
      case "setFees":
        if (!allowed(tx.to)) fail(`step ${tx.step} calls ${tx.to}, which is not an allowed contract`);
        break;
      default: {
        if (!allowed(tx.to)) fail(`step ${tx.step} calls ${tx.to}, which is not an allowed contract`);
        const to = fn.functionName === "operate" ? fn.args[3] : fn.functionName === "depositNative" ? fn.args[0] : fn.args[1];
        if (!same(to, receiver)) fail(`step ${tx.step} sends funds to ${to}`);
        if (fn.functionName !== "deposit" && fn.functionName !== "depositNative" && fn.functionName !== "operate" && !same(fn.args[2], expect.user)) {
          fail(`step ${tx.step} withdraws from ${fn.args[2]}`);
        }
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/*                              execution                              */
/* ------------------------------------------------------------------ */

/** Sign and send an action's transactions in order with a viem wallet. Returns the tx hashes. */
export async function execute(action: Action, wallet: WalletClient, publicClient: PublicClient): Promise<Hex[]> {
  if (Date.now() / 1000 > action.expiresAt) throw new Error("Action expired, request it again");
  const hashes: Hex[] = [];
  for (const tx of action.transactions) {
    if (tx.type === "sui") throw new Error("execute() sends EVM actions. On Sui, have the user's wallet sign txBytes, or sponsor txKindBytes.");
    const call = { account: wallet.account!, to: getAddress(tx.to), data: tx.data, value: BigInt(tx.value) };
    // Fluid calls are deeply nested: a bare estimate can be too tight, so always leave headroom
    const gas = tx.gasLimit ? BigInt(tx.gasLimit) : ((await publicClient.estimateGas(call)) * 3n) / 2n + 100_000n;
    const hash = await wallet.sendTransaction({ ...call, chain: wallet.chain, gas });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`Step ${tx.step} (${tx.description}) reverted: ${hash}`);
    hashes.push(hash);
  }
  return hashes;
}
