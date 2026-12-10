import { encodeFunctionData, getAddress, type Address } from "viem";
import { feeVaultAbi, feeVaultFactoryAbi } from "./abis.js";
import { chainConfig, client } from "./chain.js";
import { ApiError } from "./errors.js";
import type { Integrator } from "./integrators.js";
import { lendMarkets, type LendMarket } from "./markets.js";
import { isSui } from "./sui.js";
import { amt, round, type Amount, type Token } from "./util.js";

export interface FeeVault {
  chainId: number;
  vault: Address;
  name: string;
  symbol: string;
  /** the Fluid lending market underneath */
  market: Address;
  asset: Token;
  owner: Address;
  feeRecipient: Address;
  performanceFeeBps: number;
  managementFeeBps: number;
  /** fee on withdrawals, in bps of the amount withdrawn. The fee wallet does not pay it. */
  withdrawalFeeBps: number;
  /** what users of this vault earn after your fees, in % per year */
  netRate: number;
  /** total lent through this vault */
  deployed: Amount;
  /** net amount users put in (deposits minus withdrawn principal) */
  principal: Amount;
  users: number;
  /** yield generated since launch, before fees */
  grossYield: Amount;
  /** yield that went to users since launch */
  userYield: Amount;
  /** all fees charged since launch: on yield (includes not-yet-minted fees) plus on withdrawals */
  fees: Amount;
  /** the part of `fees` that came from withdrawals */
  withdrawalFees: Amount;
  /** fee balance sitting in the vault, withdrawable by the fee recipient at any time */
  feesUnclaimed: Amount;
}

export function netRate(m: LendMarket, performanceFeeBps: number, managementFeeBps: number): number {
  return round(Math.max(0, m.rate.total * (1 - performanceFeeBps / 10_000) - managementFeeBps / 100), 4);
}

export function factoryOf(chainId: number): Address {
  const f = chainConfig(chainId).feeVaultFactory;
  if (!f) {
    throw new ApiError(409, "fee_vaults_not_deployed", `The fee vault factory is not deployed on chain ${chainId} yet. Set FEE_VAULT_FACTORY_${chainId} or run \`npm run deploy:fork\`.`);
  }
  return f;
}

/** Fee vaults on a chain: one owner's, or every vault the factory created when no owner is given. */
export async function listFeeVaults(chainId: number, owner?: Address): Promise<FeeVault[]> {
  if (isSui(chainId)) return []; // fee vaults are EVM contracts; Sui needs its own Move package
  const factory = chainConfig(chainId).feeVaultFactory;
  if (!factory) return [];
  const c = client(chainId);
  let addrs: readonly Address[];
  if (owner) {
    addrs = await c.readContract({ address: factory, abi: feeVaultFactoryAbi, functionName: "vaultsOf", args: [owner] });
  } else {
    const n = Number(await c.readContract({ address: factory, abi: feeVaultFactoryAbi, functionName: "allVaultsLength" }));
    addrs = await Promise.all(Array.from({ length: n }, (_, i) => c.readContract({ address: factory, abi: feeVaultFactoryAbi, functionName: "allVaults", args: [BigInt(i)] })));
  }
  if (addrs.length === 0) return [];

  const [markets, stats, meta] = await Promise.all([
    lendMarkets(chainId),
    Promise.all(
      addrs.map(async (a) => {
        const s = await c.readContract({ address: a, abi: feeVaultAbi, functionName: "vaultStats" });
        // fee shares have no cost basis. If the fee wallet also lends, only what it holds above its own principal is fees.
        const r = await c.readContract({ address: a, abi: feeVaultAbi, functionName: "userStats", args: [s.feeRecipient] });
        // That surplus also holds the wallet's own yield, so never show more than was ever charged in fees.
        const surplus = r.assets > r.principal ? r.assets - r.principal : 0n;
        const minted = s.lifetimeFees - s.pendingFees + s.lifetimeWithdrawalFees;
        return { ...s, feeRecipientAssets: surplus < minted ? surplus : minted };
      }),
    ),
    Promise.all(
      addrs.flatMap((a) => [
        c.readContract({ address: a, abi: feeVaultAbi, functionName: "name" }),
        c.readContract({ address: a, abi: feeVaultAbi, functionName: "symbol" }),
      ]),
    ),
  ]);

  return addrs.flatMap((vault, i) => {
    const s = stats[i]!;
    const m = markets.find((x) => x.market.toLowerCase() === s.fToken.toLowerCase());
    if (!m) return []; // market outside the supported set
    const t = m.asset;
    return [
      {
        chainId,
        vault: getAddress(vault),
        name: meta[i * 2]!,
        symbol: meta[i * 2 + 1]!,
        market: m.market,
        asset: t,
        owner: getAddress(s.owner),
        feeRecipient: getAddress(s.feeRecipient),
        performanceFeeBps: s.performanceFeeBps,
        managementFeeBps: s.managementFeeBps,
        withdrawalFeeBps: s.withdrawalFeeBps,
        netRate: netRate(m, s.performanceFeeBps, s.managementFeeBps),
        deployed: amt(s.totalAssets, t),
        principal: amt(s.totalPrincipal, t),
        users: Number(s.depositors),
        grossYield: amt(s.lifetimeGrossYield, t),
        userYield: amt(s.lifetimeGrossYield - s.lifetimeFees > 0n ? s.lifetimeGrossYield - s.lifetimeFees : 0n, t),
        fees: amt(s.lifetimeFees + s.lifetimeWithdrawalFees, t),
        withdrawalFees: amt(s.lifetimeWithdrawalFees, t),
        feesUnclaimed: amt(s.feeRecipientAssets + s.pendingFees, t),
      } satisfies FeeVault,
    ];
  });
}

const current = new Map<string, boolean>();
/** False when the registered factory predates the contracts this code talks to (it must be redeployed). */
export async function factoryIsCurrent(chainId: number): Promise<boolean> {
  const factory = chainConfig(chainId).feeVaultFactory;
  if (!factory) return false;
  const known = current.get(factory);
  if (known !== undefined) return known;
  const c = client(chainId);
  try {
    const implementation = await c.readContract({ address: factory, abi: feeVaultFactoryAbi, functionName: "implementation" });
    const ok = await c
      .readContract({ address: implementation, abi: feeVaultAbi, functionName: "MAX_WITHDRAWAL_FEE_BPS" })
      .then(() => true)
      .catch((e: Error) => {
        if (/revert|returned no data|0x/i.test(e.message)) return false;
        throw e;
      });
    current.set(factory, ok);
    return ok;
  } catch {
    return true; // could not tell (RPC trouble): do not lock the console over it
  }
}

/** One fee vault by address. Throws unless the factory on this chain created it. */
export async function feeVaultAt(chainId: number, vault: Address): Promise<FeeVault> {
  const factory = factoryOf(chainId);
  const c = client(chainId);
  const isVault = await c.readContract({ address: factory, abi: feeVaultFactoryAbi, functionName: "isVault", args: [vault] });
  if (!isVault) throw new ApiError(404, "fee_vault_not_found", `${vault} is not a Fluid fee vault on chain ${chainId}`);
  // the on-chain registry lists vaults under the owner they were created for
  const stats = await c.readContract({ address: vault, abi: feeVaultAbi, functionName: "vaultStats" });
  const found = (await listFeeVaults(chainId, getAddress(stats.owner))).find((v) => v.vault === getAddress(vault));
  if (!found) throw new ApiError(404, "fee_vault_not_found", `${vault} cannot be used: it changed owner after creation, or sits on a market that is not supported`);
  return found;
}

/** The integrator's vault for a lending market. If several exist, the newest one is used. */
export async function feeVaultFor(chainId: number, integrator: Integrator, market: Address): Promise<FeeVault | undefined> {
  const vaults = await listFeeVaults(chainId, integrator.owner);
  return vaults.filter((v) => v.market.toLowerCase() === market.toLowerCase()).at(-1);
}

export function encodeCreateVault(args: {
  fToken: Address;
  owner: Address;
  feeRecipient: Address;
  performanceFeeBps: number;
  managementFeeBps: number;
  withdrawalFeeBps: number;
  name: string;
  symbol: string;
}) {
  return encodeFunctionData({
    abi: feeVaultFactoryAbi,
    functionName: "createVault",
    args: [args.fToken, args.owner, args.feeRecipient, args.performanceFeeBps, args.managementFeeBps, args.withdrawalFeeBps, args.name, args.symbol],
  });
}
