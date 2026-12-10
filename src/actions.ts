import { randomUUID } from "node:crypto";
import { decodeErrorResult, decodeFunctionResult, encodeFunctionData, formatUnits, isAddress, maxInt256, parseAbi, type Address, type Hex } from "viem";
import { erc20Abi, erc4626Abi, fTokenNativeAbi, fluidVaultAbi } from "./abis.js";
import { ACTION_TTL_SECONDS } from "./config.js";
import { client } from "./chain.js";
import { ApiError } from "./errors.js";
import { feeVaultAt, feeVaultFor, netRate } from "./feeVaults.js";
import { PUBLIC, type Integrator } from "./integrators.js";
import { resolveBorrowMarket, resolveLendMarket, borrowMarkets, type BorrowMarket } from "./markets.js";
import { rawBorrowPosition, riskMetrics } from "./positions.js";
import { sign, signerAddress } from "./signing.js";
import { isSui } from "./sui.js";
import { suiPrepareBorrow, suiPrepareLendDeposit, suiPrepareLendWithdraw } from "./suiActions.js";
import { amt, isNative, parseAmount, round, type Token } from "./util.js";

export interface Tx {
  step: number;
  kind: "approve" | "lend" | "withdraw" | "borrow" | "fee" | "admin";
  description: string;
  chainId: number;
  from: Address;
  to: Address;
  data: Hex;
  /** native value in wei, decimal string */
  value: string;
  /** suggested gas limit (simulated usage with headroom). Present when the simulation succeeded. */
  gasLimit?: string;
}

/** Sui: the whole action is one programmable transaction. */
export interface SuiTx {
  step: 1;
  kind: Tx["kind"];
  type: "sui";
  description: string;
  chainId: number;
  from: string;
  /** base64 transaction ready for the user's wallet to sign. Absent when the user has no SUI for gas. */
  txBytes?: string;
  /** base64 transaction kind (no sender or gas), for sponsored transactions */
  txKindBytes: string;
}

export interface Simulation {
  /** "success": every transaction ran against current chain state. "reverted": at least one failed
   *  (most often the user does not hold the funds yet). "unavailable": the RPC cannot simulate. */
  status: "success" | "reverted" | "unavailable";
  gas?: string[];
  error?: string;
}

export interface Action {
  id: string;
  /** the request as understood by the API; part of the signed payload */
  request: Record<string, unknown>;
  /** sign and send in order. With a smart wallet, send them as one atomic batch (EIP-5792). */
  transactions: (Tx | SuiTx)[];
  preview: Record<string, unknown>;
  warnings: string[];
  simulation: Simulation;
  /** unix seconds; do not sign after this */
  expiresAt: number;
  signer: Address;
  signature: Hex;
}

export type Draft = Omit<Tx, "step" | "chainId" | "from">;
function evmUser(a: string) {
  if (!isAddress(a)) throw new ApiError(400, "invalid_request", "user must be an EVM address on this chain");
}
const MIN_INT256 = -(maxInt256 + 1n);
const fmt = (raw: bigint, t: Token) => `${formatUnits(raw, t.decimals)} ${t.symbol}`;

export async function approvals(chainId: number, t: Token, owner: Address, spender: Address, needed: bigint, spenderLabel: string): Promise<Draft[]> {
  if (isNative(t.address)) return [];
  const allowance = await client(chainId).readContract({ address: t.address, abi: erc20Abi, functionName: "allowance", args: [owner, spender] });
  if (allowance >= needed) return [];
  const approve = (amount: bigint): Draft => ({
    kind: "approve",
    description: amount === 0n ? `Reset ${t.symbol} allowance (required by USDT)` : `Allow ${spenderLabel} to pull ${fmt(amount, t)}`,
    to: t.address,
    data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, amount] }),
    value: "0",
  });
  // mainnet USDT refuses to change a non-zero allowance
  const needsReset = allowance > 0n && chainId === 1 && t.symbol === "USDT";
  return needsReset ? [approve(0n), approve(needed)] : [approve(needed)];
}

export async function balanceOf(chainId: number, t: Token, owner: Address): Promise<bigint> {
  const c = client(chainId);
  return isNative(t.address)
    ? c.getBalance({ address: owner })
    : c.readContract({ address: t.address, abi: erc20Abi, functionName: "balanceOf", args: [owner] });
}

const revertAbi = parseAbi([
  "error Error(string)",
  "error FluidVaultError(uint256 errorId)",
  "error FluidLendingError(uint256 errorId)",
  "error FluidLiquidityError(uint256 errorId)",
  "error FluidSafeTransferError(uint256 errorId)",
]);
/** the Fluid error ids an integrator is most likely to hit */
const REVERT_HINTS: Record<string, string> = {
  "71001": "token transfer from the user failed (balance or allowance too low)",
  "31004": "caller does not own this position",
  "31006": "position would be above the market's max LTV",
  "31027": "debt would be below the market minimum",
  "11003": "withdrawal limit of the liquidity layer reached, try a smaller amount or later",
  "11004": "borrow limit of the liquidity layer reached, try a smaller amount or later",
  "20001": "amount too small",
};

function explainRevert(data: Hex | undefined): string {
  if (!data || data === "0x") return "execution reverted";
  try {
    const e = decodeErrorResult({ abi: revertAbi, data });
    if (e.errorName === "Error") return String(e.args[0]);
    const id = String(e.args[0]);
    return `${e.errorName}(${id})${REVERT_HINTS[id] ? `: ${REVERT_HINTS[id]}` : ""}`;
  } catch {
    return `execution reverted (${data.slice(0, 10)})`;
  }
}

async function simulate(chainId: number, from: Address, drafts: Draft[]): Promise<Simulation & { results?: { data: Hex }[] }> {
  try {
    const { results } = await client(chainId).simulateCalls({
      account: from,
      calls: drafts.map((d) => ({ to: d.to, data: d.data, value: BigInt(d.value) })),
    });
    const failed = results.findIndex((r) => r.status !== "success");
    if (failed >= 0) {
      return { status: "reverted", error: `step ${failed + 1}: ${explainRevert(results[failed]!.data as Hex | undefined)}` };
    }
    return { status: "success", gas: results.map((r) => r.gasUsed.toString()), results: results as { data: Hex }[] };
  } catch (e) {
    return { status: "unavailable", error: (e as Error).message.split("\n")[0] };
  }
}

export async function finalize(
  chainId: number,
  from: Address,
  request: Record<string, unknown>,
  drafts: Draft[],
  preview: Record<string, unknown>,
  warnings: string[],
  opts: { simulate: boolean; onSimulated?: (results: { data: Hex }[]) => void },
): Promise<Action> {
  let simulation: Simulation = { status: "unavailable", error: "skipped" };
  if (opts.simulate) {
    const { results, ...sim } = await simulate(chainId, from, drafts);
    simulation = sim;
    if (results) opts.onSimulated?.(results);
  }
  const transactions: Tx[] = drafts.map((d, i) => ({
    step: i + 1,
    kind: d.kind,
    description: d.description,
    chainId,
    from,
    to: d.to,
    data: d.data,
    value: d.value,
    // Headroom over the simulated usage: Fluid calls are deeply nested (a bare eth_estimateGas comes out too
    // tight), and the block the transaction lands in can take a costlier path, e.g. a fee vault minting fees.
    gasLimit: simulation.gas ? ((BigInt(simulation.gas[i]!) * 3n) / 2n + 100_000n).toString() : undefined,
  }));
  const expiresAt = Math.floor(Date.now() / 1000) + ACTION_TTL_SECONDS;
  const signature = await sign({ request, transactions, expiresAt });
  return { id: randomUUID(), request, transactions, preview, warnings, simulation, expiresAt, signer: signerAddress, signature };
}

/* ------------------------------------------------------------------ */
/*                                LEND                                 */
/* ------------------------------------------------------------------ */

export interface LendBody {
  chainId: number;
  asset: string;
  amount: string;
  user: Address;
  receiver?: Address;
  /** fee vault to lend through. Checked on-chain against the factory. */
  vault?: Address;
  direct?: boolean;
  simulate?: boolean;
}

/** Where a lend goes: the vault named in the request, else the API key's own vault, else the Fluid market itself. */
async function routedVault(integrator: Integrator, b: LendBody, market: { market: Address; asset: Token }) {
  if (b.direct) return undefined;
  if (b.vault) {
    const v = await feeVaultAt(b.chainId, b.vault);
    if (v.market.toLowerCase() !== market.market.toLowerCase()) throw new ApiError(422, "vault_asset_mismatch", `${v.name} takes ${v.asset.symbol}, not ${market.asset.symbol}`);
    return v;
  }
  return integrator === PUBLIC ? undefined : feeVaultFor(b.chainId, integrator, market.market);
}

async function lendTarget(integrator: Integrator, b: LendBody) {
  evmUser(b.user);
  const { market, native } = await resolveLendMarket(b.chainId, b.asset);
  const feeVault = await routedVault(integrator, b, market);
  if (native && feeVault) {
    throw new ApiError(422, "native_not_supported", "Your fee vault takes WETH. Send asset \"WETH\", or pass direct: true to lend ETH straight into the Fluid market.");
  }
  return { market, native, feeVault, target: feeVault?.vault ?? market.market, label: feeVault ? feeVault.name : `Fluid ${market.asset.symbol} market` };
}

export async function prepareLendDeposit(integrator: Integrator, b: LendBody): Promise<Action> {
  if (isSui(b.chainId)) return suiPrepareLendDeposit(integrator, b);
  const { market, native, feeVault, target, label } = await lendTarget(integrator, b);
  const t = market.asset;
  const raw = parseAmount(b.amount, t);
  const receiver = b.receiver ?? b.user;
  const funding: Token = native ? { ...t, address: "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE", symbol: "ETH" } : t;

  const drafts: Draft[] = native
    ? [{ kind: "lend", description: `Lend ${fmt(raw, funding)} in ${label}`, to: target, data: encodeFunctionData({ abi: fTokenNativeAbi, functionName: "depositNative", args: [receiver] }), value: raw.toString() }]
    : [
        ...(await approvals(b.chainId, t, b.user, target, raw, label)),
        { kind: "lend", description: `Lend ${fmt(raw, t)} in ${label}`, to: target, data: encodeFunctionData({ abi: erc4626Abi, functionName: "deposit", args: [raw, receiver] }), value: "0" },
      ];

  const warnings: string[] = [];
  const balance = await balanceOf(b.chainId, funding, b.user);
  if (balance < raw) warnings.push(`User holds ${fmt(balance, funding)}, less than the ${fmt(raw, funding)} to lend`);

  const request = { action: "lend.deposit", integrator: integrator.id, chainId: b.chainId, asset: t.symbol, amount: b.amount, user: b.user, receiver, vault: feeVault?.vault ?? null, direct: !feeVault };
  const preview = {
    via: feeVault ? "feeVault" : "direct",
    contract: target,
    market: market.market,
    lend: amt(raw, t),
    rate: feeVault ? feeVault.netRate : market.rate.total,
    marketRate: market.rate.total,
    fees: feeVault ? { performanceFeeBps: feeVault.performanceFeeBps, managementFeeBps: feeVault.managementFeeBps, withdrawalFeeBps: feeVault.withdrawalFeeBps, recipient: feeVault.feeRecipient } : null,
  };
  return finalize(b.chainId, b.user, request, drafts, preview, warnings, { simulate: b.simulate !== false });
}

export async function prepareLendWithdraw(integrator: Integrator, b: LendBody): Promise<Action> {
  if (isSui(b.chainId)) return suiPrepareLendWithdraw(integrator, b);
  const { market, native, feeVault, target, label } = await lendTarget(integrator, b);
  const t = market.asset;
  const c = client(b.chainId);
  const receiver = b.receiver ?? b.user;

  const shares = await c.readContract({ address: target, abi: erc4626Abi, functionName: "balanceOf", args: [b.user] });
  if (shares === 0n) throw new ApiError(422, "no_position", `User has nothing lent in ${label}`);
  const [assets, available] = await Promise.all([
    c.readContract({ address: target, abi: erc4626Abi, functionName: "convertToAssets", args: [shares] }),
    c.readContract({ address: target, abi: erc4626Abi, functionName: "maxWithdraw", args: [b.user] }),
  ]);

  const all = b.amount === "max";
  // a fee vault may charge a withdrawal fee: "max" pays out the position minus that fee
  const exitBps = feeVault && b.user !== feeVault.feeRecipient ? feeVault.withdrawalFeeBps : 0;
  const feeOnAll = exitBps ? (assets * BigInt(exitBps) + BigInt(10_000 + exitBps) - 1n) / BigInt(10_000 + exitBps) : 0n;
  const full = assets - feeOnAll;
  const raw = all ? full : parseAmount(b.amount, t);
  if (raw > full) throw new ApiError(422, "insufficient_balance", `User can withdraw ${fmt(full, t)}${exitBps ? ` after the ${exitBps / 100}% withdrawal fee` : ""}; use amount "max" to withdraw everything`);
  if (raw > available) throw new ApiError(422, "insufficient_liquidity", `Only ${fmt(available, t)} can be withdrawn from this market right now`);
  const exitFee = !exitBps ? 0n : all ? feeOnAll : (raw * BigInt(exitBps) + 9_999n) / 10_000n;

  const abi = native ? fTokenNativeAbi : erc4626Abi;
  const data = all
    ? encodeFunctionData({ abi, functionName: native ? "redeemNative" : "redeem", args: [shares, receiver, b.user] } as never)
    : encodeFunctionData({ abi, functionName: native ? "withdrawNative" : "withdraw", args: [raw, receiver, b.user] } as never);
  const drafts: Draft[] = [{ kind: "withdraw", description: `Withdraw ${all ? "all " : ""}${fmt(raw, t)} from ${label}`, to: target, data, value: "0" }];

  const request = { action: "lend.withdraw", integrator: integrator.id, chainId: b.chainId, asset: t.symbol, amount: b.amount, user: b.user, receiver, vault: feeVault?.vault ?? null, direct: !feeVault };
  const preview = { via: feeVault ? "feeVault" : "direct", contract: target, market: market.market, withdraw: amt(raw, t), fee: amt(exitFee, t), withdrawalFeeBps: exitBps, remaining: amt(assets > raw + exitFee ? assets - raw - exitFee : 0n, t), rate: feeVault ? netRate(market, feeVault.performanceFeeBps, feeVault.managementFeeBps) : market.rate.total };
  return finalize(b.chainId, b.user, request, drafts, preview, [], { simulate: b.simulate !== false });
}

/* ------------------------------------------------------------------ */
/*                               BORROW                                */
/* ------------------------------------------------------------------ */

export type BorrowKind = "open" | "add-collateral" | "borrow" | "repay" | "withdraw-collateral" | "close";

export interface BorrowBody {
  chainId: number;
  user: Address;
  /** open */
  market?: string;
  collateral?: string;
  debt?: string;
  collateralAmount?: string;
  borrowAmount?: string;
  /** everything else */
  positionId?: string;
  amount?: string;
  /** optional tighter LTV cap in %, enforced on top of the market's own limit */
  maxLtv?: number;
  simulate?: boolean;
}

/** What a borrow action does to a position, with every limit checked. Shared by EVM and Sui. */
export function planBorrow(kind: BorrowKind, b: BorrowBody, m: BorrowMarket, col: bigint, debt: bigint) {
  const need = (v: string | undefined, field: string) => {
    if (!v) throw new ApiError(400, "invalid_request", `${field} is required`);
    return v;
  };
  let colDelta = 0n;
  let debtDelta = 0n;
  let maxCol = false;
  let maxDebt = false;
  switch (kind) {
    case "open":
      colDelta = parseAmount(need(b.collateralAmount, "collateralAmount"), m.collateral, "collateralAmount");
      if (b.borrowAmount && Number(b.borrowAmount) !== 0) debtDelta = parseAmount(b.borrowAmount, m.debt, "borrowAmount");
      break;
    case "add-collateral":
      colDelta = parseAmount(need(b.amount, "amount"), m.collateral);
      break;
    case "borrow":
      debtDelta = parseAmount(need(b.amount, "amount"), m.debt);
      break;
    case "repay":
      if (debt === 0n) throw new ApiError(422, "no_debt", "Position has no debt");
      if (need(b.amount, "amount") === "max") maxDebt = true;
      else {
        debtDelta = -parseAmount(b.amount!, m.debt);
        if (-debtDelta >= debt) throw new ApiError(422, "amount_exceeds_debt", `Debt is ${fmt(debt, m.debt)}; use amount "max" to repay in full`);
      }
      break;
    case "withdraw-collateral":
      if (need(b.amount, "amount") === "max") {
        if (debt > 0n) throw new ApiError(422, "debt_outstanding", "Repay the debt first, or use the close action");
        maxCol = true;
      } else {
        colDelta = -parseAmount(b.amount!, m.collateral);
        if (-colDelta > col) throw new ApiError(422, "insufficient_balance", `Position holds ${fmt(col, m.collateral)}`);
      }
      break;
    case "close":
      maxDebt = debt > 0n;
      maxCol = true;
      break;
  }

  const colAfter = maxCol ? 0n : col + colDelta;
  const debtAfter = maxDebt ? 0n : debt + debtDelta;
  const before = riskMetrics(m, col, debt);
  const after = riskMetrics(m, colAfter, debtAfter);

  // Guardrails. The contracts enforce the same limits; failing here gives the integrator a clean error instead of a revert.
  if (debtAfter > 0n) {
    const cap = Math.min(m.maxLtv * 0.998, b.maxLtv ?? Infinity); // Fluid rounds debt up to the next tick, keep a small margin
    if (after.ltv > cap) {
      throw new ApiError(422, "exceeds_max_ltv", `Resulting LTV ${after.ltv}% is above the limit of ${round(cap, 2)}% (market max ${m.maxLtv}%, liquidation at ${m.liquidationThreshold}%)`);
    }
    if (debtAfter < BigInt(m.minBorrow.raw)) throw new ApiError(422, "below_min_borrow", `Debt must be zero or at least ${m.minBorrow.amount} ${m.debt.symbol}`);
  }
  if (debtDelta > 0n && debtDelta > BigInt(m.availableToBorrow.raw)) {
    throw new ApiError(422, "insufficient_liquidity", `Only ${m.availableToBorrow.amount} ${m.debt.symbol} can be borrowed from this market right now`);
  }

  return { colDelta, debtDelta, maxCol, maxDebt, colAfter, debtAfter, before, after };
}

export async function prepareBorrow(integrator: Integrator, kind: BorrowKind, b: BorrowBody): Promise<Action> {
  if (isSui(b.chainId)) return suiPrepareBorrow(integrator, kind, b);
  evmUser(b.user);
  let m: BorrowMarket;
  let nftId = 0n;
  let col = 0n;
  let debt = 0n;

  if (kind === "open") {
    m = await resolveBorrowMarket(b.chainId, b);
  } else {
    if (!b.positionId || !/^\d+$/.test(b.positionId)) throw new ApiError(400, "invalid_request", "positionId is required");
    nftId = BigInt(b.positionId);
    const pos = await rawBorrowPosition(b.chainId, nftId);
    if (pos.owner.toLowerCase() !== b.user.toLowerCase()) throw new ApiError(403, "not_position_owner", `Position ${b.positionId} is not owned by ${b.user}`);
    const found = (await borrowMarkets(b.chainId)).find((x) => x.market.toLowerCase() === pos.vault.toLowerCase());
    if (!found) throw new ApiError(422, "unsupported_market", `Position ${b.positionId} is in a Fluid vault outside the supported set`);
    m = found;
    col = pos.supply;
    debt = pos.borrow;
  }

  const { colDelta, debtDelta, maxCol, maxDebt, colAfter, debtAfter, before, after } = planBorrow(kind, b, m, col, debt);

  const vaultLabel = `Fluid ${m.collateral.symbol}/${m.debt.symbol} market`;
  const drafts: Draft[] = [];
  const warnings: string[] = [];

  if (colDelta > 0n) {
    drafts.push(...(await approvals(b.chainId, m.collateral, b.user, m.market, colDelta, vaultLabel)));
    const bal = await balanceOf(b.chainId, m.collateral, b.user);
    if (bal < colDelta) warnings.push(`User holds ${fmt(bal, m.collateral)}, less than the ${fmt(colDelta, m.collateral)} collateral`);
  }
  const repaying = maxDebt ? debt : debtDelta < 0n ? -debtDelta : 0n;
  if (repaying > 0n) {
    // on a full repay the debt keeps accruing until the transaction lands, so approve a little more
    const allowance = maxDebt ? debt + debt / 1000n + 1n : repaying;
    drafts.push(...(await approvals(b.chainId, m.debt, b.user, m.market, allowance, vaultLabel)));
    const bal = await balanceOf(b.chainId, m.debt, b.user);
    if (bal < repaying) warnings.push(`User holds ${fmt(bal, m.debt)}, less than the ${fmt(repaying, m.debt)} to repay`);
  }

  const parts = [
    colDelta > 0n && `deposit ${fmt(colDelta, m.collateral)}`,
    debtDelta > 0n && `borrow ${fmt(debtDelta, m.debt)}`,
    maxDebt ? `repay all debt (~${fmt(debt, m.debt)})` : debtDelta < 0n && `repay ${fmt(-debtDelta, m.debt)}`,
    maxCol ? `withdraw all collateral (~${fmt(col, m.collateral)})` : colDelta < 0n && `withdraw ${fmt(-colDelta, m.collateral)}`,
  ].filter(Boolean);
  const operateIndex = drafts.length;
  drafts.push({
    kind: "borrow",
    description: `${parts.join(", ")} in ${vaultLabel}`.replace(/^./, (ch) => ch.toUpperCase()),
    to: m.market,
    data: encodeFunctionData({ abi: fluidVaultAbi, functionName: "operate", args: [nftId, maxCol ? MIN_INT256 : colDelta, maxDebt ? MIN_INT256 : debtDelta, b.user] }),
    value: colDelta > 0n && isNative(m.collateral.address) ? colDelta.toString() : "0",
  });

  // Integrator fee on new borrowing, paid in the borrowed token straight to the integrator.
  const feeRaw = debtDelta > 0n ? (debtDelta * BigInt(integrator.borrowFeeBps)) / 10_000n : 0n;
  if (feeRaw > 0n) {
    drafts.push({
      kind: "fee",
      description: `${integrator.name} fee: ${fmt(feeRaw, m.debt)} (${integrator.borrowFeeBps / 100}% of the amount borrowed)`,
      to: m.debt.address,
      data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [integrator.feeRecipient, feeRaw] }),
      value: "0",
    });
  }

  const request = {
    action: `borrow.${kind}`,
    integrator: integrator.id,
    chainId: b.chainId,
    user: b.user,
    market: m.market,
    positionId: kind === "open" ? null : b.positionId,
    collateralAmount: kind === "open" ? b.collateralAmount : undefined,
    borrowAmount: kind === "open" ? (b.borrowAmount ?? "0") : undefined,
    amount: kind === "open" || kind === "close" ? undefined : b.amount,
  };
  const preview: Record<string, unknown> = {
    market: m.market,
    positionId: kind === "open" ? null : b.positionId,
    collateral: { before: amt(col, m.collateral), after: amt(colAfter, m.collateral) },
    debt: { before: amt(debt, m.debt), after: amt(debtAfter, m.debt) },
    ltv: { before: before.ltv, after: after.ltv, max: m.maxLtv, liquidation: m.liquidationThreshold },
    healthFactor: after.healthFactor,
    liquidationPrice: after.liquidationPrice,
    oraclePrice: m.oraclePrice,
    borrowRate: m.borrowRate,
    fee: feeRaw > 0n ? { ...amt(feeRaw, m.debt), bps: integrator.borrowFeeBps, recipient: integrator.feeRecipient } : null,
    received: debtDelta > 0n ? amt(debtDelta - feeRaw, m.debt) : null,
  };

  return finalize(b.chainId, b.user, request, drafts, preview, warnings, {
    simulate: b.simulate !== false,
    onSimulated: (results) => {
      if (kind !== "open") return;
      try {
        const [id] = decodeFunctionResult({ abi: fluidVaultAbi, functionName: "operate", data: results[operateIndex]!.data });
        preview.positionId = id.toString();
      } catch {
        /* preview stays null; read it from /positions after the transaction lands */
      }
    },
  });
}

/* ------------------------------------------------------------------ */
/*                        integrator admin txs                         */
/* ------------------------------------------------------------------ */

export async function prepareAdmin(chainId: number, from: Address, request: Record<string, unknown>, draft: Omit<Draft, "kind" | "value">, preview: Record<string, unknown>): Promise<Action> {
  return finalize(chainId, from, request, [{ ...draft, kind: "admin", value: "0" }], preview, [], { simulate: true });
}
