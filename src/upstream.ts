import { FLUID_API } from "./config.js";
import { ApiError } from "./errors.js";

/** Thin cached reader over Fluid's own public data API (rates, limits, oracle prices). */
const cache = new Map<string, { at: number; data: unknown }>();
const TTL_MS = 20_000;

async function get<T>(path: string): Promise<T> {
  const hit = cache.get(path);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.data as T;
  let res: Response;
  try {
    res = await fetch(`${FLUID_API}${path}`, { signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    if (hit) return hit.data as T; // serve stale rather than fail
    throw new ApiError(502, "upstream_unavailable", `Fluid data API unreachable: ${(e as Error).message}`);
  }
  if (!res.ok) {
    if (hit) return hit.data as T;
    throw new ApiError(502, "upstream_error", `Fluid data API returned ${res.status} for ${path}`);
  }
  const data = (await res.json()) as T;
  cache.set(path, { at: Date.now(), data });
  return data;
}

export interface UpToken {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  price: string;
}

export interface UpFToken {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  isNativeUnderlying: boolean;
  asset: UpToken;
  totalAssets: string;
  supplyRate: string;
  rewardsRate: string;
  totalRate: string;
  liquiditySupplyData: { withdrawable: string };
}

export interface UpVault {
  id: string;
  type: string;
  address: string;
  supplyToken: { token0: UpToken };
  borrowToken: { token0: UpToken };
  totalSupply: string;
  totalBorrow: string;
  collateralFactor: number;
  liquidationThreshold: number;
  liquidationMaxLimit: number;
  liquidationPenalty: number;
  supplyRate: { vault: { rate: string } };
  borrowRate: { vault: { rate: string } };
  withdrawable: string;
  borrowable: string;
  minimumBorrowing: string;
  oraclePriceOperate: string;
  oraclePriceLiquidate: string;
  liquidityBorrowData?: { token0?: { maxBorrowLimit?: string } };
}

export async function fTokens(chainId: number): Promise<UpFToken[]> {
  const r = await get<{ data: UpFToken[] } | UpFToken[]>(`/v2/lending/${chainId}/tokens`);
  return Array.isArray(r) ? r : r.data;
}

export async function vaults(chainId: number): Promise<UpVault[]> {
  return get<UpVault[]>(`/v2/${chainId}/vaults`);
}
