import { getAddress, type Address } from "viem";
import { erc4626Abi, feeVaultAbi, vaultPositionsResolverAbi, vaultResolverAbi } from "./abis.js";
import { chainConfig, client } from "./chain.js";
import type { FeeVault } from "./feeVaults.js";
import { borrowMarkets, lendMarkets, type BorrowMarket } from "./markets.js";
import { isSui, suiBorrowPositions, suiLendPositions } from "./sui.js";
import { amt, round, type Amount, type Token } from "./util.js";

export interface LendPosition {
  chainId: number;
  /** "direct" = straight in the Fluid market, "feeVault" = through the integrator's fee vault */
  via: "direct" | "feeVault";
  /** contract holding the position (fToken or fee vault) */
  contract: Address;
  market: Address;
  asset: Token;
  balance: Amount;
  withdrawable: Amount;
  rate: number;
  /** only known for fee vault positions, which track cost basis on-chain */
  principal?: Amount;
  earned?: Amount;
}

export interface BorrowPosition {
  chainId: number;
  /** Fluid position NFT id; pass it to the borrow action endpoints */
  positionId: string;
  market: Address;
  collateral: Token;
  debt: Token;
  collateralBalance: Amount;
  debtBalance: Amount;
  borrowRate: number;
  /** current loan-to-value in % */
  ltv: number;
  maxLtv: number;
  liquidationThreshold: number;
  /** liquidationThreshold / ltv. Below 1 the position can be liquidated. null when there is no debt. */
  healthFactor: number | null;
  /** collateral price (in debt token) at which the position reaches the liquidation threshold */
  liquidationPrice: number | null;
}

const E27 = 10n ** 27n;

export function riskMetrics(m: BorrowMarket, col: bigint, debt: bigint) {
  if (debt === 0n) return { ltv: 0, healthFactor: null, liquidationPrice: null };
  const colInDebt = (col * BigInt(m.oraclePriceRaw)) / E27;
  if (colInDebt === 0n) return { ltv: Infinity, healthFactor: 0, liquidationPrice: null };
  const ltv = Number((debt * 1_000_000n) / colInDebt) / 10_000; // %
  const colHuman = Number(col) / 10 ** m.collateral.decimals;
  const debtHuman = Number(debt) / 10 ** m.debt.decimals;
  return {
    ltv: round(ltv, 2),
    healthFactor: round(m.liquidationThreshold / ltv, 3),
    liquidationPrice: round(debtHuman / (colHuman * (m.liquidationThreshold / 100)), 2),
  };
}

export async function lendPositions(chainId: number, user: Address, feeVaults: FeeVault[] = []): Promise<LendPosition[]> {
  if (isSui(chainId)) return suiLendPositions(user);
  const c = client(chainId);
  const markets = await lendMarkets(chainId);
  const out: LendPosition[] = [];

  const shares = await Promise.all(
    markets.map((m) => c.readContract({ address: m.market, abi: erc4626Abi, functionName: "balanceOf", args: [user] })),
  );
  await Promise.all(
    markets.map(async (m, i) => {
      if (shares[i] === 0n) return;
      const [assets, max] = await Promise.all([
        c.readContract({ address: m.market, abi: erc4626Abi, functionName: "convertToAssets", args: [shares[i]!] }),
        c.readContract({ address: m.market, abi: erc4626Abi, functionName: "maxWithdraw", args: [user] }),
      ]);
      out.push({
        chainId,
        via: "direct",
        contract: m.market,
        market: m.market,
        asset: m.asset,
        balance: amt(assets, m.asset),
        withdrawable: amt(max, m.asset),
        rate: m.rate.total,
      });
    }),
  );

  await Promise.all(
    feeVaults.map(async (v) => {
      const s = await c.readContract({ address: v.vault, abi: feeVaultAbi, functionName: "userStats", args: [user] });
      if (s.shares === 0n && s.earned === 0n) return;
      out.push({
        chainId,
        via: "feeVault",
        contract: v.vault,
        market: v.market,
        asset: v.asset,
        balance: amt(s.assets, v.asset),
        withdrawable: amt(s.withdrawable, v.asset),
        rate: v.netRate,
        principal: amt(s.principal, v.asset),
        earned: amt(s.earned, v.asset),
      });
    }),
  );
  return out;
}

export async function rawBorrowPosition(chainId: number, positionId: bigint) {
  const cfg = chainConfig(chainId);
  const c = client(chainId);
  const [vault, positions] = await Promise.all([
    c.readContract({ address: cfg.vaultResolver, abi: vaultResolverAbi, functionName: "vaultByNftId", args: [positionId] }),
    c.readContract({ address: cfg.vaultPositionsResolver, abi: vaultPositionsResolverAbi, functionName: "getPositionsForNftIds", args: [[positionId]] }),
  ]);
  return { vault: getAddress(vault), ...positions[0]! };
}

export async function borrowPositions(chainId: number, user: Address): Promise<BorrowPosition[]> {
  if (isSui(chainId)) return suiBorrowPositions(user, riskMetrics);
  const cfg = chainConfig(chainId);
  const c = client(chainId);
  const ids = await c.readContract({ address: cfg.vaultResolver, abi: vaultResolverAbi, functionName: "positionsNftIdOfUser", args: [user] });
  if (ids.length === 0) return [];

  const [markets, vaults, positions] = await Promise.all([
    borrowMarkets(chainId),
    Promise.all(ids.map((id) => c.readContract({ address: cfg.vaultResolver, abi: vaultResolverAbi, functionName: "vaultByNftId", args: [id] }))),
    c.readContract({ address: cfg.vaultPositionsResolver, abi: vaultPositionsResolverAbi, functionName: "getPositionsForNftIds", args: [[...ids]] }),
  ]);

  return ids.flatMap((id, i) => {
    const m = markets.find((x) => x.market.toLowerCase() === vaults[i]!.toLowerCase());
    const p = positions[i]!;
    if (!m || (p.supply === 0n && p.borrow === 0n)) return []; // other Fluid products, or closed
    return [
      {
        chainId,
        positionId: id.toString(),
        market: m.market,
        collateral: m.collateral,
        debt: m.debt,
        collateralBalance: amt(p.supply, m.collateral),
        debtBalance: amt(p.borrow, m.debt),
        borrowRate: m.borrowRate,
        maxLtv: m.maxLtv,
        liquidationThreshold: m.liquidationThreshold,
        ...riskMetrics(m, p.supply, p.borrow),
      } satisfies BorrowPosition,
    ];
  });
}
