/**
 * Sui action builders. Each action is one programmable transaction, laid out the same way
 * Fluid's own app builds it (checked against mainnet transactions).
 */
import { randomUUID } from "node:crypto";
import { Transaction, type TransactionObjectArgument } from "@mysten/sui/transactions";
import { toBase64 } from "@mysten/sui/utils";
import { formatUnits } from "viem";
import { planBorrow, type Action, type BorrowBody, type BorrowKind, type LendBody, type Simulation, type SuiTx } from "./actions.js";
import { ACTION_TTL_SECONDS } from "./config.js";
import { ApiError } from "./errors.js";
import type { Integrator } from "./integrators.js";
import type { BorrowMarket } from "./markets.js";
import { sign, signerAddress } from "./signing.js";
import { SUI, SUI_CHAIN_ID, isSuiAddress, suiBalance, suiBorrowMarkets, suiClient, suiFTokens, suiLendMarkets, suiPosition, suiVaults, type SuiFToken, type SuiVault } from "./sui.js";
import { amt, parseAmount, type Token } from "./util.js";

const fmt = (raw: bigint, t: Token) => `${formatUnits(raw, t.decimals)} ${t.symbol}`;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function suiUser(a: string, field = "user"): string {
  if (!isSuiAddress(a)) throw new ApiError(400, "invalid_request", `${field} must be a Sui address (0x + 64 hex characters) on chain ${SUI_CHAIN_ID}`);
  return a.toLowerCase();
}

function sendFunds(tx: Transaction, type: string, balance: TransactionObjectArgument, to: string) {
  tx.moveCall({ target: "0x2::balance::send_funds", typeArguments: [type], arguments: [balance, tx.pure.address(to)] });
}

async function finalize(
  user: string,
  request: Record<string, unknown>,
  tx: Transaction,
  kind: SuiTx["kind"],
  description: string,
  preview: Record<string, unknown>,
  warnings: string[],
  simulate: boolean,
): Promise<Action> {
  const client = suiClient();
  let kindBytes: Uint8Array;
  try {
    kindBytes = await tx.build({ client, onlyTransactionKind: true });
  } catch (e) {
    const msg = (e as Error).message;
    if (/insufficient balance/i.test(msg)) throw new ApiError(422, "insufficient_balance", msg.split("\n")[0]!);
    throw e;
  }
  // The full transaction needs the user's own SUI for gas. Without it, the integrator sponsors using txKindBytes.
  let fullBytes: Uint8Array | undefined;
  try {
    fullBytes = await tx.build({ client });
  } catch {
    warnings.push("User has no SUI for gas: txBytes is omitted, wrap txKindBytes in a sponsored transaction");
  }

  let simulation: Simulation = { status: "unavailable", error: "skipped" };
  if (simulate) {
    try {
      const res = await client.simulateTransaction({ transaction: fullBytes ?? tx, include: { effects: true, balanceChanges: true, objectTypes: true } });
      const r = res.Transaction ?? res.FailedTransaction;
      if (r?.status.success) {
        const g = r.effects?.gasUsed;
        simulation = { status: "success", gas: g ? [(BigInt(g.computationCost) + BigInt(g.storageCost) - BigInt(g.storageRebate)).toString()] : undefined };
        preview.balanceChanges = (r.balanceChanges ?? []).map((c) => ({ address: c.address, coinType: c.coinType, amount: c.amount }));
        // A new position's object id follows from the exact bytes the user signs, so it is only known for txBytes.
        if (fullBytes && preview.positionId === null) {
          const created = r.effects?.changedObjects.find((o) => o.idOperation === "Created" && r.objectTypes?.[o.objectId]?.endsWith("::position::Position"));
          if (created) preview.positionId = created.objectId;
        }
      } else {
        simulation = { status: "reverted", error: String((r?.status as { error?: { message?: string } | string | null })?.error && JSON.stringify(r!.status.error)).slice(0, 300) };
      }
    } catch (e) {
      simulation = { status: "unavailable", error: (e as Error).message.split("\n")[0] };
    }
  }

  const transactions: SuiTx[] = [
    { step: 1, kind, type: "sui", description, chainId: SUI_CHAIN_ID, from: user, txBytes: fullBytes && toBase64(fullBytes), txKindBytes: toBase64(kindBytes) },
  ];
  const expiresAt = Math.floor(Date.now() / 1000) + ACTION_TTL_SECONDS;
  const signature = await sign({ request, transactions, expiresAt });
  return { id: randomUUID(), request, transactions, preview, warnings, simulation, expiresAt, signer: signerAddress, signature };
}

/* ------------------------------------------------------------------ */
/*                                LEND                                 */
/* ------------------------------------------------------------------ */

async function lendMarket(asset: string): Promise<{ t: SuiFToken; token: Token; market: Awaited<ReturnType<typeof suiLendMarkets>>[number] }> {
  const [tokens, markets] = await Promise.all([suiFTokens(), suiLendMarkets()]);
  const i = tokens.findIndex((t) => same(t.asset.symbol, asset) || same(t.assetType, asset) || same(t.objectId, asset));
  if (i < 0) throw new ApiError(404, "market_not_found", `No lending market for "${asset}" on Sui. Available: ${tokens.map((t) => t.asset.symbol).join(", ")}`);
  return { t: tokens[i]!, token: markets[i]!.asset, market: markets[i]! };
}

function lendCallArgs(tx: Transaction, t: SuiFToken) {
  return [tx.object(SUI.lendingRegistry), tx.object(t.objectId), tx.object(SUI.liquidityRegistry), tx.object(t.reserveObjectId)];
}

export async function suiPrepareLendDeposit(integrator: Integrator, b: LendBody): Promise<Action> {
  const user = suiUser(b.user);
  const receiver = b.receiver ? suiUser(b.receiver, "receiver") : user;
  const { t, token, market } = await lendMarket(b.asset);
  const raw = parseAmount(b.amount, token);
  const held = await suiBalance(user, t.assetType);
  if (held < raw) throw new ApiError(422, "insufficient_balance", `User holds ${fmt(held, token)}, less than the ${fmt(raw, token)} to lend`);

  const tx = new Transaction();
  tx.setSender(user);
  const [shares] = tx.moveCall({
    target: `${SUI.lendPackage}::user::deposit`,
    typeArguments: [t.assetType],
    arguments: [...lendCallArgs(tx, t), tx.balance({ type: t.assetType, balance: raw }), tx.object.clock()],
  });
  sendFunds(tx, t.fTokenType, shares!, receiver);

  const request = { action: "lend.deposit", integrator: integrator.id, chainId: SUI_CHAIN_ID, asset: token.symbol, amount: b.amount, user, receiver, direct: true };
  const preview = { via: "direct", contract: market.market, market: market.market, lend: amt(raw, token), rate: market.rate.total, marketRate: market.rate.total, fees: null };
  return finalize(user, request, tx, "lend", `Lend ${fmt(raw, token)} in Fluid ${token.symbol} market on Sui`, preview, [], b.simulate !== false);
}

export async function suiPrepareLendWithdraw(integrator: Integrator, b: LendBody): Promise<Action> {
  const user = suiUser(b.user);
  const receiver = b.receiver ? suiUser(b.receiver, "receiver") : user;
  const { t, token, market } = await lendMarket(b.asset);
  const shares = await suiBalance(user, t.fTokenType);
  if (shares === 0n) throw new ApiError(422, "no_position", `User has nothing lent in Fluid ${token.symbol} market on Sui`);
  const assets = (shares * BigInt(t.totalAssets)) / BigInt(t.totalSupply);
  const available = BigInt(t.liquiditySupplyData.withdrawable);

  const all = b.amount === "max";
  const raw = all ? assets : parseAmount(b.amount, token);
  if (raw > assets) throw new ApiError(422, "insufficient_balance", `User has ${fmt(assets, token)} lent; use amount "max" to withdraw everything`);
  if (raw > available) throw new ApiError(422, "insufficient_liquidity", `Only ${fmt(available, token)} can be withdrawn from this market right now`);

  const tx = new Transaction();
  tx.setSender(user);
  const shareBalance = tx.balance({ type: t.fTokenType, balance: shares });
  if (all) {
    const [out] = tx.moveCall({ target: `${SUI.lendPackage}::user::redeem`, typeArguments: [t.assetType], arguments: [...lendCallArgs(tx, t), shareBalance, tx.object.clock()] });
    sendFunds(tx, t.assetType, out!, receiver);
  } else {
    // hand in all shares, the market burns what the amount needs and returns the rest
    const [out, rest] = tx.moveCall({ target: `${SUI.lendPackage}::user::withdraw`, typeArguments: [t.assetType], arguments: [...lendCallArgs(tx, t), tx.pure.u64(raw), shareBalance, tx.object.clock()] });
    sendFunds(tx, t.assetType, out!, receiver);
    sendFunds(tx, t.fTokenType, rest!, user);
  }

  const request = { action: "lend.withdraw", integrator: integrator.id, chainId: SUI_CHAIN_ID, asset: token.symbol, amount: b.amount, user, receiver, direct: true };
  const preview = { via: "direct", contract: market.market, market: market.market, withdraw: amt(raw, token), remaining: amt(assets - raw, token), rate: market.rate.total };
  return finalize(user, request, tx, "withdraw", `Withdraw ${all ? "all " : ""}${fmt(raw, token)} from Fluid ${token.symbol} market on Sui`, preview, [], b.simulate !== false);
}

/* ------------------------------------------------------------------ */
/*                               BORROW                                */
/* ------------------------------------------------------------------ */

async function borrowMarket(q: { market?: string; collateral?: string; debt?: string }, vaultObjectId?: string): Promise<{ v: SuiVault; m: BorrowMarket }> {
  const [vaults, markets] = await Promise.all([suiVaults(), suiBorrowMarkets()]);
  const sym = (t: { symbol: string; address: string }, s: string) => same(t.symbol, s) || same(t.address, s);
  const i = vaultObjectId
    ? vaults.findIndex((v) => same(v.objectId, vaultObjectId))
    : q.market
      ? vaults.findIndex((v) => same(v.objectId, q.market!) || v.id === q.market)
      : q.collateral && q.debt
        ? vaults.findIndex((v) => sym(v.supplyToken, q.collateral!) && sym(v.borrowToken, q.debt!))
        : -2;
  if (i === -2) throw new ApiError(400, "invalid_request", "Pass either `market` or both `collateral` and `debt`");
  if (i < 0) throw new ApiError(404, "market_not_found", `No such borrow market on Sui. Available: ${vaults.map((v) => `${v.supplyToken.symbol}/${v.borrowToken.symbol}`).join(", ")}`);
  return { v: vaults[i]!, m: markets[i]! };
}

export async function suiPrepareBorrow(integrator: Integrator, kind: BorrowKind, b: BorrowBody): Promise<Action> {
  const user = suiUser(b.user);
  let v: SuiVault;
  let m: BorrowMarket;
  let col = 0n;
  let debt = 0n;
  let positionId: string | undefined;
  let capId: string | undefined;

  if (kind === "open") {
    ({ v, m } = await borrowMarket(b));
  } else {
    if (!b.positionId || !isSuiAddress(b.positionId)) throw new ApiError(400, "invalid_request", "positionId must be the position's object id on Sui");
    const pos = await suiPosition(b.positionId);
    if (!same(pos.ownerAddress ?? pos.owner ?? "", user)) throw new ApiError(403, "not_position_owner", `Position ${b.positionId} is not owned by ${user}`);
    ({ v, m } = await borrowMarket({}, pos.vaultObjectId));
    positionId = b.positionId;
    capId = pos.ownerCapObjectId;
    col = BigInt(pos.supply);
    debt = BigInt(pos.borrow);
  }

  const { colDelta, debtDelta, maxCol, maxDebt, colAfter, debtAfter, before, after } = planBorrow(kind, b, m, col, debt);
  const colType = v.supplyTokenType;
  const debtType = v.borrowTokenType;
  const vault = `${SUI.vaultPackage}`;
  const capType = `${vault}::position::PositionOwnerCap`;
  const quoteType = `${SUI.oraclePackage}::view::PriceQuote`;

  // Anything that takes value out or adds risk needs the owner's cap and a fresh oracle quote.
  const riskUp = debtDelta > 0n || colDelta < 0n || maxCol;
  const needsCap = kind === "open" || riskUp;

  // Funds going in
  const warnings: string[] = [];
  let repayIn = 0n;
  if (maxDebt) {
    // debt keeps accruing until the transaction lands: hand in a little more, the vault returns what it does not use
    const held = await suiBalance(user, debtType);
    if (held < debt) throw new ApiError(422, "insufficient_balance", `User holds ${fmt(held, m.debt)}, less than the ${fmt(debt, m.debt)} debt`);
    const buffered = debt + debt / 1000n + 1n;
    repayIn = held < buffered ? held : buffered;
  } else if (debtDelta < 0n) {
    // the vault rounds a repayment up by one base unit; hand in one more (as Fluid's app does), any rest comes back
    repayIn = -debtDelta + 1n;
    const held = await suiBalance(user, debtType);
    if (held < repayIn) throw new ApiError(422, "insufficient_balance", `User holds ${fmt(held, m.debt)}, less than the ${fmt(repayIn, m.debt)} to repay`);
  }
  if (colDelta > 0n) {
    const held = await suiBalance(user, colType);
    if (held < colDelta) throw new ApiError(422, "insufficient_balance", `User holds ${fmt(held, m.collateral)}, less than the ${fmt(colDelta, m.collateral)} collateral`);
  }

  const tx = new Transaction();
  tx.setSender(user);
  const zero = (type: string) => tx.moveCall({ target: "0x2::balance::zero", typeArguments: [type] })[0]!;
  const amount = (delta: bigint, max: boolean) =>
    max
      ? tx.moveCall({ target: `${vault}::structs::max` })[0]!
      : delta > 0n
        ? tx.moveCall({ target: `${vault}::structs::positive`, arguments: [tx.pure.u64(delta)] })[0]!
        : delta < 0n
          ? tx.moveCall({ target: `${vault}::structs::negative`, arguments: [tx.pure.u64(-delta)] })[0]!
          : tx.moveCall({ target: `${vault}::structs::none` })[0]!;

  let position: TransactionObjectArgument;
  let cap: TransactionObjectArgument | undefined;
  if (kind === "open") {
    const [p, c] = tx.moveCall({ target: `${vault}::user::init_position`, typeArguments: [colType, debtType], arguments: [tx.object(v.objectId), tx.object(SUI.vaultRegistry)] });
    position = p!;
    cap = c!;
  } else {
    position = tx.object(positionId!);
    if (needsCap) cap = tx.object(capId!);
  }

  const capOpt = cap
    ? tx.moveCall({ target: "0x1::option::some", typeArguments: [capType], arguments: [cap] })[0]!
    : tx.moveCall({ target: "0x1::option::none", typeArguments: [capType] })[0]!;

  let quoteOpt: TransactionObjectArgument;
  if (riskUp) {
    const adapter = v.oracle.feeds?.main?.source_type?.adapter_id;
    const pyth = SUI.pythPriceInfo[v.id];
    if (!adapter || !pyth) throw new ApiError(422, "unsupported_market", `Oracle inputs for Sui vault ${v.id} are not configured`);
    const [quote] = tx.moveCall({
      target: `${SUI.oraclePackage}::view::get_exchange_rate_operate`,
      arguments: [tx.object(SUI.oracleRegistry), tx.object(v.oracle.objectId), tx.object(adapter), tx.object(pyth), tx.object.clock()],
    });
    quoteOpt = tx.moveCall({ target: "0x1::option::some", typeArguments: [quoteType], arguments: [quote!] })[0]!;
  } else {
    quoteOpt = tx.moveCall({ target: "0x1::option::none", typeArguments: [quoteType] })[0]!;
  }

  const colIn = colDelta > 0n ? tx.balance({ type: colType, balance: colDelta }) : zero(colType);
  const debtIn = repayIn > 0n ? tx.balance({ type: debtType, balance: repayIn }) : zero(debtType);

  const [colOut, debtOut, capBack] = tx.moveCall({
    target: `${vault}::user::operate`,
    typeArguments: [colType, debtType],
    arguments: [
      tx.object(SUI.liquidityRegistry),
      tx.object(v.objectId),
      tx.object(SUI.vaultRegistry),
      tx.object(v.supplyReserveObjectId),
      tx.object(v.borrowReserveObjectId),
      position,
      capOpt,
      quoteOpt,
      colIn,
      debtIn,
      amount(colDelta, maxCol),
      amount(maxDebt ? 0n : debtDelta, maxDebt),
      tx.object.clock(),
    ],
  });

  if (cap) {
    const [returned] = tx.moveCall({ target: "0x1::option::destroy_some", typeArguments: [capType], arguments: [capBack!] });
    tx.moveCall({ target: "0x2::transfer::public_transfer", typeArguments: [capType], arguments: [returned!, tx.pure.address(user)] });
  } else {
    tx.moveCall({ target: "0x1::option::destroy_none", typeArguments: [capType], arguments: [capBack!] });
  }
  if (kind === "open") tx.moveCall({ target: `${vault}::position::share`, arguments: [position] });

  // Integrator fee on new borrowing: split off inside the same transaction, so it is atomic on Sui.
  const feeRecipient = integrator.suiFeeRecipient;
  const feeRaw = debtDelta > 0n && feeRecipient ? (debtDelta * BigInt(integrator.borrowFeeBps)) / 10_000n : 0n;
  if (feeRaw > 0n) {
    const [fee] = tx.moveCall({ target: "0x2::balance::split", typeArguments: [debtType], arguments: [debtOut!, tx.pure.u64(feeRaw)] });
    sendFunds(tx, debtType, fee!, feeRecipient!);
  }
  sendFunds(tx, colType, colOut!, user);
  sendFunds(tx, debtType, debtOut!, user);

  const parts = [
    colDelta > 0n && `deposit ${fmt(colDelta, m.collateral)}`,
    debtDelta > 0n && `borrow ${fmt(debtDelta, m.debt)}`,
    maxDebt ? `repay all debt (~${fmt(debt, m.debt)})` : debtDelta < 0n && `repay ${fmt(-debtDelta, m.debt)}`,
    maxCol ? `withdraw all collateral (~${fmt(col, m.collateral)})` : colDelta < 0n && `withdraw ${fmt(-colDelta, m.collateral)}`,
    feeRaw > 0n && `${integrator.name} fee ${fmt(feeRaw, m.debt)}`,
  ].filter(Boolean);
  const description = `${parts.join(", ")} in Fluid ${m.collateral.symbol}/${m.debt.symbol} market on Sui`.replace(/^./, (ch) => ch.toUpperCase());

  const request = {
    action: `borrow.${kind}`,
    integrator: integrator.id,
    chainId: SUI_CHAIN_ID,
    user,
    market: m.market,
    positionId: kind === "open" ? null : positionId,
    collateralAmount: kind === "open" ? b.collateralAmount : undefined,
    borrowAmount: kind === "open" ? (b.borrowAmount ?? "0") : undefined,
    amount: kind === "open" || kind === "close" ? undefined : b.amount,
  };
  const preview: Record<string, unknown> = {
    market: m.market,
    positionId: kind === "open" ? null : positionId,
    collateral: { before: amt(col, m.collateral), after: amt(colAfter, m.collateral) },
    debt: { before: amt(debt, m.debt), after: amt(debtAfter, m.debt) },
    ltv: { before: before.ltv, after: after.ltv, max: m.maxLtv, liquidation: m.liquidationThreshold },
    healthFactor: after.healthFactor,
    liquidationPrice: after.liquidationPrice,
    oraclePrice: m.oraclePrice,
    borrowRate: m.borrowRate,
    fee: feeRaw > 0n ? { ...amt(feeRaw, m.debt), bps: integrator.borrowFeeBps, recipient: feeRecipient } : null,
    received: debtDelta > 0n ? amt(debtDelta - feeRaw, m.debt) : null,
  };
  return finalize(user, request, tx, "borrow", description, preview, warnings, b.simulate !== false);
}
