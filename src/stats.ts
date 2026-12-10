import type { Address } from "viem";
import { CHAINS } from "./config.js";
import { listFeeVaults, type FeeVault } from "./feeVaults.js";
import type { Integrator } from "./integrators.js";
import { borrowPositions, lendPositions } from "./positions.js";
import { SUI_CHAIN_ID, isSui, isSuiAddress } from "./sui.js";
import { round } from "./util.js";

const sum = (xs: number[]) => round(xs.reduce((a, b) => a + b, 0), 2);

async function perChain<T>(chainIds: number[], fn: (chainId: number) => Promise<T[]>): Promise<{ items: T[]; unavailable: number[] }> {
  const unavailable: number[] = [];
  const res = await Promise.all(
    chainIds.map((id) =>
      fn(id).catch(() => {
        unavailable.push(id);
        return [] as T[];
      }),
    ),
  );
  return { items: res.flat(), unavailable };
}

const allChains = (chainId?: number) => (chainId ? [chainId] : [...Object.keys(CHAINS).map(Number), SUI_CHAIN_ID]);
/** a Sui address only exists on Sui, an EVM address only on EVM chains */
const chainsFor = (user: string, chainId?: number) => allChains(chainId).filter((id) => isSui(id) === isSuiAddress(user));

export async function integratorVaults(integrator: Integrator, chainId?: number) {
  return perChain<FeeVault>(allChains(chainId), (id) => listFeeVaults(id, integrator.owner));
}

/** Everything an integrator needs for a dashboard: deployed, users, yield generated, fees earned. */
export async function integratorStats(integrator: Integrator, chainId?: number) {
  const { items: vaults, unavailable } = await integratorVaults(integrator, chainId);
  return {
    integrator: integrator.name,
    totals: {
      deployedUsd: sum(vaults.map((v) => v.deployed.usd)),
      users: vaults.reduce((a, v) => a + v.users, 0),
      userYieldUsd: sum(vaults.map((v) => v.userYield.usd)),
      feesUsd: sum(vaults.map((v) => v.fees.usd)),
      feesUnclaimedUsd: sum(vaults.map((v) => v.feesUnclaimed.usd)),
    },
    vaults,
    chainsUnavailable: unavailable,
  };
}

/** One end user across chains: what they lent, what they earned, what they borrowed. */
export async function userPortfolio(user: Address, integrator?: Integrator, chainId?: number) {
  const chains = chainsFor(user, chainId);
  const [lend, borrow] = await Promise.all([
    perChain(chains, async (id) => lendPositions(id, user, integrator ? await listFeeVaults(id, integrator.owner) : [])),
    perChain(chains, (id) => borrowPositions(id, user)),
  ]);
  return {
    user,
    totals: {
      lentUsd: sum(lend.items.map((p) => p.balance.usd)),
      earnedUsd: sum(lend.items.map((p) => p.earned?.usd ?? 0)),
      collateralUsd: sum(borrow.items.map((p) => p.collateralBalance.usd)),
      borrowedUsd: sum(borrow.items.map((p) => p.debtBalance.usd)),
    },
    lend: lend.items,
    borrow: borrow.items,
    chainsUnavailable: [...new Set([...lend.unavailable, ...borrow.unavailable])],
  };
}
