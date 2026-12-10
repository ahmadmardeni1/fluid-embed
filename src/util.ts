import { formatUnits, getAddress, parseUnits, type Address } from "viem";
import { NATIVE } from "./config.js";
import { ApiError } from "./errors.js";

export interface Token {
  address: Address;
  symbol: string;
  decimals: number;
  priceUsd: number;
}

export interface Amount {
  /** human-readable decimal string */
  amount: string;
  /** base units */
  raw: string;
  usd: number;
}

export const isNative = (a: string) => a.toLowerCase() === NATIVE.toLowerCase();

export function token(t: { address: string; symbol: string; decimals: number; price?: string }): Token {
  // a Sui token is identified by its coin type (0x..::module::NAME), which has no checksum form
  const address = t.address.includes("::") ? (t.address as `0x${string}`) : getAddress(t.address);
  return { address, symbol: t.symbol, decimals: t.decimals, priceUsd: Number(t.price ?? 0) };
}

export function amt(raw: bigint, t: Token): Amount {
  const amount = formatUnits(raw, t.decimals);
  // six decimals, so small positions are not rounded up to the next cent by the time they are shown
  return { amount, raw: raw.toString(), usd: round(Number(amount) * t.priceUsd, 6) };
}

export function parseAmount(value: string, t: Token, field = "amount"): bigint {
  let raw: bigint;
  try {
    raw = parseUnits(value, t.decimals);
  } catch {
    throw new ApiError(400, "invalid_amount", `${field} must be a decimal string like "1000.5"`);
  }
  if (raw <= 0n) throw new ApiError(400, "invalid_amount", `${field} must be greater than zero`);
  return raw;
}

export const round = (n: number, dp: number) => Math.round(n * 10 ** dp) / 10 ** dp;
/** Fluid rates and factors use 1e2 = 1% */
export const pct = (v: string | number) => Number(v) / 100;
