import { arbitrum, base, mainnet, plasma, polygon } from "viem/chains";
import type { Address, Chain } from "viem";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

export const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE" as const;

export interface ChainConfig {
  id: number;
  key: string;
  chain: Chain;
  rpcUrl: string;
  /** Fluid VaultResolver: NFT ids owned by a user */
  vaultResolver: Address;
  /** Fluid VaultPositionsResolver: supply / borrow per NFT id */
  vaultPositionsResolver: Address;
  /** FluidFeeVaultFactory, once deployed on this chain */
  feeVaultFactory?: Address;
  /** block the factory was deployed in: where the activity scanner starts */
  factoryDeployBlock?: number;
}

/** Local overrides written by `npm run deploy:fork` (factory address on your fork). */
const DEPLOYMENTS_FILE = process.env.DEPLOYMENTS_FILE ?? "deployments.local.json";
const local: Record<string, { feeVaultFactory?: Address; deployBlock?: number }> = existsSync(DEPLOYMENTS_FILE)
  ? JSON.parse(readFileSync(DEPLOYMENTS_FILE, "utf8"))
  : {};

/** Record a factory deployment and start using it without a restart. */
export function registerFactory(chainId: number, feeVaultFactory: Address, deployBlock: number) {
  local[chainId] = { feeVaultFactory, deployBlock };
  writeFileSync(DEPLOYMENTS_FILE, JSON.stringify(local, null, 2) + "\n");
  const c = CHAINS[chainId];
  if (c) {
    c.feeVaultFactory = feeVaultFactory;
    c.factoryDeployBlock = deployBlock;
  }
}

function chain(
  c: Chain,
  key: string,
  defaultRpc: string,
  vaultResolver: Address,
): ChainConfig {
  return {
    id: c.id,
    key,
    chain: c,
    rpcUrl: process.env[`RPC_URL_${c.id}`] ?? defaultRpc,
    vaultResolver,
    vaultPositionsResolver: "0xaA21a86030EAa16546A759d2d10fd3bF9D053Bc7",
    feeVaultFactory: (process.env[`FEE_VAULT_FACTORY_${c.id}`] as Address | undefined) ?? local[c.id]?.feeVaultFactory,
    factoryDeployBlock: Number(process.env[`FEE_VAULT_FACTORY_BLOCK_${c.id}`] ?? local[c.id]?.deployBlock ?? 0) || undefined,
  };
}

// Addresses from github.com/Instadapp/fluid-contracts-public/deployments/deployments.md
const L2_VAULT_RESOLVER = "0xA5C3E16523eeeDDcC34706b0E6bE88b4c6EA95cC";
export const CHAINS: Record<number, ChainConfig> = Object.fromEntries(
  [
    chain(mainnet, "ethereum", "https://ethereum-rpc.publicnode.com", "0x6943Ed9E53e3713Bf24a92016984254311772F1A"),
    chain(arbitrum, "arbitrum", "https://arb1.arbitrum.io/rpc", L2_VAULT_RESOLVER),
    chain(base, "base", "https://mainnet.base.org", L2_VAULT_RESOLVER),
    chain(polygon, "polygon", "https://polygon-bor-rpc.publicnode.com", L2_VAULT_RESOLVER),
    chain(plasma, "plasma", "https://rpc.plasma.to", L2_VAULT_RESOLVER),
  ].map((c) => [c.id, c]),
);

export const FLUID_LENDING_FACTORY: Address = "0x54B91A0D94cb471F37f949c60F7Fa7935b551D03";
export const FLUID_API = process.env.FLUID_API_URL ?? "https://api.fluid.instadapp.io";

/**
 * Scope of the first release: plain lending of stables and ETH, and plain borrowing of stables
 * against ETH and BTC collateral. No smart collateral / smart debt, no leverage.
 * Matched against the underlying token symbol.
 */
export const EARN_ASSETS = ["USDC", "USDT", "USDT0", "GHO", "USDtb", "sUSDS", "EURC", "WETH", "ETH", "wstETH"];
export const BORROW_COLLATERAL = ["ETH", "WETH", "wstETH", "WBTC", "cbBTC"];
export const BORROW_DEBT = ["USDC", "USDT", "USDT0", "GHO", "USDtb"];

/** How long a prepared action stays valid. */
export const ACTION_TTL_SECONDS = 300;
/** Max borrow action fee an integrator can configure (bps of the borrowed amount). */
export const MAX_BORROW_FEE_BPS = 100;

/** What the console offers today, per chain. Everything else is listed as coming soon. */
export const CONSOLE_LIVE: Record<number, string[]> = { 1: ["USDC", "USDT"] };
/** Where the API keeps what it writes at runtime: issued API keys and scanned vault activity. */
export const DATA_DIR = process.env.DATA_DIR ?? "data";
