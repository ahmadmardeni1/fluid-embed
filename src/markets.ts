import { getAddress, isAddress, type Address } from "viem";
import { BORROW_COLLATERAL, BORROW_DEBT, EARN_ASSETS } from "./config.js";
import { chainConfig } from "./chain.js";
import { ApiError } from "./errors.js";
import { isSui, suiBorrowMarkets, suiLendMarkets } from "./sui.js";
import * as upstream from "./upstream.js";
import { amt, pct, round, token, type Amount, type Token } from "./util.js";

export interface LendMarket {
  chainId: number;
  /** the Fluid fToken */
  market: Address;
  symbol: string;
  asset: Token;
  /** annualized lending rate in %, before any integrator fee */
  rate: { base: number; rewards: number; total: number };
  totalLent: Amount;
  /** what can be withdrawn from this market right now */
  availableLiquidity: Amount;
  /** true when the market also accepts the chain's native coin (ETH) directly */
  acceptsNative: boolean;
}

export interface BorrowMarket {
  chainId: number;
  /** the Fluid vault */
  market: Address;
  vaultId: number;
  collateral: Token;
  debt: Token;
  /** annualized borrow rate in % */
  borrowRate: number;
  /** annualized rate the collateral earns, in % */
  collateralRate: number;
  /** max loan-to-value when borrowing, in % */
  maxLtv: number;
  /** LTV at which the position gets liquidated, in % */
  liquidationThreshold: number;
  liquidationPenalty: number;
  availableToBorrow: Amount;
  minBorrow: Amount;
  totalCollateral: Amount;
  totalDebt: Amount;
  /** oracle price: debt tokens per 1 collateral token */
  oraclePrice: number;
  /** raw 1e27-scaled oracle price in base units, used for LTV maths */
  oraclePriceRaw: string;
}

const lc = (s: string) => s.toLowerCase();
const inList = (list: string[], sym: string) => list.some((s) => lc(s) === lc(sym));

export async function lendMarkets(chainId: number): Promise<LendMarket[]> {
  if (isSui(chainId)) return suiLendMarkets();
  chainConfig(chainId);
  const tokens = await upstream.fTokens(chainId);
  return tokens
    .filter((t) => inList(EARN_ASSETS, t.asset.symbol))
    .map((t) => {
      const asset = token(t.asset);
      return {
        chainId,
        market: getAddress(t.address),
        symbol: t.symbol,
        asset,
        rate: { base: pct(t.supplyRate), rewards: pct(t.rewardsRate), total: pct(t.totalRate) },
        totalLent: amt(BigInt(t.totalAssets), asset),
        availableLiquidity: amt(BigInt(t.liquiditySupplyData.withdrawable), asset),
        acceptsNative: t.isNativeUnderlying,
      };
    });
}

export async function borrowMarkets(chainId: number): Promise<BorrowMarket[]> {
  if (isSui(chainId)) return suiBorrowMarkets();
  chainConfig(chainId);
  const all = await upstream.vaults(chainId);
  return all
    .filter(
      (v) =>
        v.type === "1" &&
        inList(BORROW_COLLATERAL, v.supplyToken.token0.symbol) &&
        inList(BORROW_DEBT, v.borrowToken.token0.symbol),
    )
    .map((v) => {
      const collateral = token(v.supplyToken.token0);
      const debt = token(v.borrowToken.token0);
      const maxBorrowLimit = BigInt(v.liquidityBorrowData?.token0?.maxBorrowLimit ?? "0");
      return {
        m: {
          chainId,
          market: getAddress(v.address),
          vaultId: Number(v.id),
          collateral,
          debt,
          borrowRate: pct(v.borrowRate.vault.rate),
          collateralRate: pct(v.supplyRate.vault.rate),
          maxLtv: pct(v.collateralFactor),
          liquidationThreshold: pct(v.liquidationThreshold),
          liquidationPenalty: pct(v.liquidationPenalty),
          availableToBorrow: amt(BigInt(v.borrowable), debt),
          minBorrow: amt(BigInt(v.minimumBorrowing), debt),
          totalCollateral: amt(BigInt(v.totalSupply), collateral),
          totalDebt: amt(BigInt(v.totalBorrow), debt),
          oraclePrice: round(
            (Number(v.oraclePriceOperate) / 1e27) * 10 ** (collateral.decimals - debt.decimals),
            debt.decimals > 8 ? 8 : debt.decimals,
          ),
          oraclePriceRaw: v.oraclePriceOperate,
        } satisfies BorrowMarket,
        // vaults that Fluid has wound down keep a dust-sized borrow ceiling; hide them
        live: Number(amt(maxBorrowLimit, debt).usd) >= 10_000,
      };
    })
    .filter((x) => x.live)
    .map((x) => x.m)
    .sort((a, b) => b.totalCollateral.usd - a.totalCollateral.usd);
}

/** `asset` can be a symbol ("USDC", "ETH"), the token address, or the fToken address. */
export async function resolveLendMarket(chainId: number, asset: string): Promise<{ market: LendMarket; native: boolean }> {
  const markets = await lendMarkets(chainId);
  const wantsNative = lc(asset) === "eth";
  const found = isAddress(asset)
    ? markets.find((m) => lc(m.market) === lc(asset) || lc(m.asset.address) === lc(asset))
    : markets.find((m) => lc(m.asset.symbol) === lc(asset)) ??
      (wantsNative ? markets.find((m) => m.acceptsNative) : undefined);
  if (!found) {
    throw new ApiError(404, "market_not_found", `No lending market for "${asset}" on chain ${chainId}. Available: ${markets.map((m) => m.asset.symbol).join(", ")}`);
  }
  return { market: found, native: wantsNative && found.acceptsNative };
}

export async function resolveBorrowMarket(
  chainId: number,
  q: { market?: string; collateral?: string; debt?: string },
): Promise<BorrowMarket> {
  const markets = await borrowMarkets(chainId);
  let found: BorrowMarket | undefined;
  if (q.market) {
    found = markets.find((m) => lc(m.market) === lc(q.market!) || String(m.vaultId) === q.market);
  } else if (q.collateral && q.debt) {
    const match = (t: Token, s: string) => lc(t.symbol) === lc(s) || lc(t.address) === lc(s);
    found = markets.find((m) => match(m.collateral, q.collateral!) && match(m.debt, q.debt!));
  } else {
    throw new ApiError(400, "invalid_request", "Pass either `market` or both `collateral` and `debt`");
  }
  if (!found) {
    throw new ApiError(404, "market_not_found", `No borrow market for ${q.market ?? `${q.collateral}/${q.debt}`} on chain ${chainId}. Available: ${markets.map((m) => `${m.collateral.symbol}/${m.debt.symbol}`).join(", ")}`);
  }
  return found;
}
