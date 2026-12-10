/**
 * Fluid on Sui. Same product, different machinery: Move packages instead of EVM contracts,
 * one programmable transaction instead of a list of calls, objects instead of NFT ids.
 * Everything Sui-specific lives in this file and suiActions.ts; the routes do not change.
 */
import { SuiGraphQLClient } from "@mysten/sui/graphql";
import { ApiError } from "./errors.js";
import type { BorrowMarket, LendMarket } from "./markets.js";
import type { BorrowPosition, LendPosition } from "./positions.js";
import { amt, pct, round, token } from "./util.js";

/** Sui has no EVM chain id. 784 is its SLIP-44 coin type; requests may also say "sui". */
export const SUI_CHAIN_ID = 784;
export const isSui = (chainId: number) => chainId === SUI_CHAIN_ID;
export const isSuiAddress = (a: string) => /^0x[0-9a-fA-F]{64}$/.test(a);

export const SUI_API = process.env.FLUID_SUI_API_URL ?? "https://api.sui.fluid.io";
export const SUI_GRAPHQL = process.env.SUI_GRAPHQL_URL ?? "https://graphql.mainnet.sui.io/graphql";

/**
 * Package and shared-object ids, read from Fluid's own mainnet transactions on 10 Dec 2026.
 * If Fluid upgrades a package, point the matching env var at the new package id.
 */
export const SUI = {
  lendPackage: process.env.SUI_LEND_PACKAGE ?? "0xc63078660d7e3ed001e565b8bd7e2e6eb7313ef809051165cda901621e1db842",
  vaultPackage: process.env.SUI_VAULT_PACKAGE ?? "0x937156ee38d5c0a9e061dedd549867aeee88c478fad7f3213b66ca4f95906743",
  oraclePackage: process.env.SUI_ORACLE_PACKAGE ?? "0x2caaa38d2c1c424d8ec79750c110d2211f2e06d66a9a261204f721175da15bcc",
  lendingRegistry: "0x98307ab7e769b60257f4b12c20e0976fb57bbe898409b568a3044cf94b3f5647",
  liquidityRegistry: "0xddeb96aeff09698e7fdcdefb6923642d0e2da1febcaf656371cf7e55bb339a0a",
  vaultRegistry: "0xe598cc749e0907d6454fdf779611b2efee7fdb2d756ff2706385bfed493bc608",
  oracleRegistry: "0x359f818813a10a4bc3862536dafa6bc2bef0bf3597b090539fd05a89cf8fb368",
  /** Pyth price object each vault's oracle uses as its guard feed, by vault id */
  pythPriceInfo: { "1": "0xe64832d1b4c9a75139a7313aee69da891297d8397fda2863b5bdcc4af0b79758" } as Record<string, string>,
} as const;

let client: SuiGraphQLClient | undefined;
export function suiClient(): SuiGraphQLClient {
  client ??= new SuiGraphQLClient({ url: SUI_GRAPHQL, network: "mainnet" });
  return client;
}

/* ----------------------------- Fluid's Sui data API ----------------------------- */

const cache = new Map<string, { at: number; data: unknown }>();
async function get<T>(path: string, ttlMs = 20_000): Promise<T> {
  const hit = cache.get(path);
  if (hit && Date.now() - hit.at < ttlMs) return hit.data as T;
  let res: Response;
  try {
    res = await fetch(`${SUI_API}${path}`, { signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    if (hit) return hit.data as T;
    throw new ApiError(502, "upstream_unavailable", `Fluid Sui API unreachable: ${(e as Error).message}`);
  }
  if (!res.ok) {
    if (hit) return hit.data as T;
    throw new ApiError(502, "upstream_error", `Fluid Sui API returned ${res.status} for ${path}`);
  }
  const data = (await res.json()) as T;
  cache.set(path, { at: Date.now(), data });
  return data;
}

interface SuiTok {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  price: string;
}
export interface SuiFToken {
  objectId: string;
  fTokenType: string;
  symbol: string;
  assetType: string;
  asset: SuiTok;
  totalAssets: string;
  totalSupply: string;
  supplyRate: string;
  rewardsRate: string;
  totalRate: string;
  reserveObjectId: string;
  liquiditySupplyData: { withdrawable: string };
  rewards?: { token: SuiTok; rate: string; type: string }[];
}
export interface SuiVault {
  id: string;
  objectId: string;
  type: number;
  supplyTokenType: string;
  supplyToken: SuiTok;
  borrowTokenType: string;
  borrowToken: SuiTok;
  totalSupply: string;
  totalBorrow: string;
  supplyRate: string;
  borrowRate: string;
  collateralFactor: number;
  liquidationThreshold: number;
  liquidationPenalty: number;
  borrowable: string;
  withdrawable: string;
  minimumBorrowing: string;
  oracle: { objectId: string; operatePrice: string; feeds?: { main?: { source_type?: { adapter_id?: string } } } };
  supplyReserveObjectId: string;
  borrowReserveObjectId: string;
}
export interface SuiPosition {
  positionObjectId?: string;
  objectId?: string;
  vaultObjectId: string;
  ownerCapObjectId: string;
  owner?: string;
  ownerAddress?: string;
  supply: string;
  borrow: string;
}

export const suiFTokens = () => get<SuiFToken[]>("/v1/lending/tokens");
export const suiVaults = async () => (await get<SuiVault[]>("/v1/borrowing/vaults")).filter((v) => v.type === 1);

/* ----------------------------------- markets ----------------------------------- */

export async function suiLendMarkets(): Promise<LendMarket[]> {
  return (await suiFTokens()).map((t) => {
    const asset = token(t.asset);
    // on Sui incentives are paid as separate reward tokens, not folded into the fToken price
    const rewards = (t.rewards ?? []).filter((r) => r.type === "supply").reduce((a, r) => a + pct(r.rate), 0);
    return {
      chainId: SUI_CHAIN_ID,
      market: t.objectId as `0x${string}`,
      symbol: t.symbol,
      asset,
      rate: { base: pct(t.totalRate), rewards: round(rewards, 4), total: round(pct(t.totalRate) + rewards, 4) },
      totalLent: amt(BigInt(t.totalAssets), asset),
      availableLiquidity: amt(BigInt(t.liquiditySupplyData.withdrawable), asset),
      acceptsNative: false,
    };
  });
}

/**
 * Sui quotes the oracle price as debt per collateral in base units scaled by 1e17
 * (checked against the LTV the Fluid Sui API reports for live positions). The rest of the code
 * uses the EVM convention of 1e27, so convert, and refuse to continue if the result disagrees
 * with spot prices: a wrong scale here would mean wrong LTV checks.
 */
function oracleRaw27(v: SuiVault): string {
  const raw27 = BigInt(v.oracle.operatePrice) * 10n ** 10n;
  const human = (Number(raw27) / 1e27) * 10 ** (v.supplyToken.decimals - v.borrowToken.decimals);
  const spot = Number(v.supplyToken.price) / Number(v.borrowToken.price);
  if (!(human > spot * 0.7 && human < spot * 1.3)) {
    throw new ApiError(502, "upstream_error", `Sui vault ${v.id}: oracle price ${human} does not match spot ${spot}`);
  }
  return raw27.toString();
}

export async function suiBorrowMarkets(): Promise<BorrowMarket[]> {
  return (await suiVaults()).map((v) => {
    const collateral = token(v.supplyToken);
    const debt = token(v.borrowToken);
    const raw27 = oracleRaw27(v);
    return {
      chainId: SUI_CHAIN_ID,
      market: v.objectId as `0x${string}`,
      vaultId: Number(v.id),
      collateral,
      debt,
      borrowRate: pct(v.borrowRate),
      collateralRate: pct(v.supplyRate),
      // Sui vault factors are in tenths of a percent (730 = 73%), the penalty in bps
      maxLtv: v.collateralFactor / 10,
      liquidationThreshold: v.liquidationThreshold / 10,
      liquidationPenalty: v.liquidationPenalty / 100,
      availableToBorrow: amt(BigInt(v.borrowable), debt),
      minBorrow: amt(BigInt(v.minimumBorrowing), debt),
      totalCollateral: amt(BigInt(v.totalSupply), collateral),
      totalDebt: amt(BigInt(v.totalBorrow), debt),
      oraclePrice: round((Number(raw27) / 1e27) * 10 ** (collateral.decimals - debt.decimals), 6),
      oraclePriceRaw: raw27,
    };
  });
}

/* ---------------------------------- positions ---------------------------------- */

export async function suiBalance(owner: string, coinType: string): Promise<bigint> {
  const { balance } = await suiClient().getBalance({ owner, coinType });
  return BigInt(balance.balance);
}

export async function suiLendPositions(user: string): Promise<LendPosition[]> {
  const [markets, tokens] = await Promise.all([suiLendMarkets(), suiFTokens()]);
  const out: LendPosition[] = [];
  await Promise.all(
    tokens.map(async (t, i) => {
      const shares = await suiBalance(user, t.fTokenType);
      if (shares === 0n) return;
      const m = markets[i]!;
      const assets = (shares * BigInt(t.totalAssets)) / BigInt(t.totalSupply);
      const withdrawable = BigInt(t.liquiditySupplyData.withdrawable);
      out.push({
        chainId: SUI_CHAIN_ID,
        via: "direct",
        contract: m.market,
        market: m.market,
        asset: m.asset,
        balance: amt(assets, m.asset),
        withdrawable: amt(assets < withdrawable ? assets : withdrawable, m.asset),
        rate: m.rate.total,
      });
    }),
  );
  return out;
}

export async function suiPositionsOf(user: string): Promise<SuiPosition[]> {
  const r = await get<{ data: SuiPosition[] }>(`/v1/borrowing/positions?owner=${user}&perPage=100`, 5_000);
  return r.data;
}

export async function suiPosition(positionId: string): Promise<SuiPosition> {
  try {
    return await get<SuiPosition>(`/v1/borrowing/nfts/${positionId}`, 3_000);
  } catch {
    throw new ApiError(404, "position_not_found", `No Fluid position ${positionId} on Sui`);
  }
}

export async function suiBorrowPositions(user: string, riskMetrics: (m: BorrowMarket, col: bigint, debt: bigint) => { ltv: number; healthFactor: number | null; liquidationPrice: number | null }): Promise<BorrowPosition[]> {
  const [markets, vaults, positions] = await Promise.all([suiBorrowMarkets(), suiVaults(), suiPositionsOf(user)]);
  return positions.flatMap((p) => {
    const i = vaults.findIndex((v) => v.objectId === p.vaultObjectId);
    const supply = BigInt(p.supply);
    const borrow = BigInt(p.borrow);
    if (i < 0 || (supply === 0n && borrow === 0n)) return [];
    const m = markets[i]!;
    return [
      {
        chainId: SUI_CHAIN_ID,
        positionId: p.positionObjectId ?? p.objectId!,
        market: m.market,
        collateral: m.collateral,
        debt: m.debt,
        collateralBalance: amt(supply, m.collateral),
        debtBalance: amt(borrow, m.debt),
        borrowRate: m.borrowRate,
        maxLtv: m.maxLtv,
        liquidationThreshold: m.liquidationThreshold,
        ...riskMetrics(m, supply, borrow),
      },
    ];
  });
}
