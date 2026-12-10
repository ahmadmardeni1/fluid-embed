/**
 * Vault activity for the console: deposits, withdrawals and fee events, read from chain logs.
 * The scanner walks forward from the factory's deployment block and keeps what it finds on disk,
 * so it never has to ask an RPC for old history (public endpoints only serve recent logs).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseAbi, type Address, type Hex } from "viem";
import { DATA_DIR } from "./config.js";
import { chainConfig, client } from "./chain.js";

export interface VaultEvent {
  vault: Address;
  type: "deposit" | "withdraw" | "fees" | "exitFee" | "feesSet" | "created";
  block: number;
  time: number;
  tx: Hex;
  logIndex: number;
  /** depositor or withdrawer */
  user?: Address;
  /** asset units */
  assets?: string;
  /** fees: gross yield the fee was taken on */
  grossYield?: string;
  performanceFeeBps?: number;
  managementFeeBps?: number;
  withdrawalFeeBps?: number;
}

const events = parseAbi([
  "event VaultCreated(address indexed vault, address indexed owner, address indexed fToken, address feeRecipient, uint16 performanceFeeBps, uint16 managementFeeBps, uint16 withdrawalFeeBps)",
  "event Deposit(address indexed sender, address indexed owner, uint256 assets, uint256 shares)",
  "event Withdraw(address indexed sender, address indexed receiver, address indexed owner, uint256 assets, uint256 shares)",
  "event FeesAccrued(uint256 grossYield, uint256 feeAssets, uint256 integratorShares, uint256 protocolShares)",
  "event FeesSet(uint16 performanceFeeBps, uint16 managementFeeBps, uint16 withdrawalFeeBps)",
  "event WithdrawalFeeCharged(address indexed owner, uint256 feeAssets, uint256 integratorShares, uint256 protocolShares)",
]);

interface State {
  factory: Address;
  lastBlock: number;
  vaults: Address[];
  events: VaultEvent[];
  /** set when the RPC could not serve part of the history */
  gapBefore?: number;
}

const CHUNK = 2_000;
const states = new Map<number, State>();
const running = new Map<number, Promise<void>>();
const file = (chainId: number) => `${DATA_DIR}/activity-${chainId}.json`;

function load(chainId: number): State | undefined {
  const cfg = chainConfig(chainId);
  if (!cfg.feeVaultFactory) return undefined;
  let s = states.get(chainId);
  if (!s && existsSync(file(chainId))) s = JSON.parse(readFileSync(file(chainId), "utf8")) as State;
  // a new factory (redeploy, or a fresh local fork) starts a new history
  if (!s || s.factory.toLowerCase() !== cfg.feeVaultFactory.toLowerCase()) {
    s = { factory: cfg.feeVaultFactory, lastBlock: (cfg.factoryDeployBlock ?? 0) - 1, vaults: [], events: [] };
  }
  states.set(chainId, s);
  return s;
}

async function scan(chainId: number): Promise<void> {
  const s = load(chainId);
  if (!s) return;
  const c = client(chainId);
  const latest = Number(await c.getBlockNumber({ cacheTime: 0 }));
  if (s.lastBlock < 0) s.lastBlock = latest - 1; // no deploy block recorded: start from now
  // a local fork that was restarted is behind what we stored: start over
  if (s.lastBlock > latest) Object.assign(s, { lastBlock: (chainConfig(chainId).factoryDeployBlock ?? latest) - 1, vaults: [], events: [], gapBefore: undefined });
  const times = new Map<number, number>();
  const timeOf = async (block: bigint) => {
    const n = Number(block);
    if (!times.has(n)) times.set(n, Number((await c.getBlock({ blockNumber: block })).timestamp));
    return times.get(n)!;
  };

  let changed = false;
  while (s.lastBlock < latest) {
    const fromBlock = BigInt(s.lastBlock + 1);
    const toBlock = BigInt(Math.min(s.lastBlock + CHUNK, latest));
    try {
      // new vaults first, so their own events in the same range are not missed
      const created = await c.getLogs({ address: s.factory, event: events[0], fromBlock, toBlock });
      for (const l of created) {
        s.vaults.push(l.args.vault!);
        s.events.push({ vault: l.args.vault!, type: "created", block: Number(l.blockNumber), time: await timeOf(l.blockNumber), tx: l.transactionHash, logIndex: l.logIndex, user: l.args.owner, performanceFeeBps: l.args.performanceFeeBps, managementFeeBps: l.args.managementFeeBps, withdrawalFeeBps: l.args.withdrawalFeeBps });
      }
      if (s.vaults.length) {
        const logs = await c.getLogs({ address: s.vaults, events: events.slice(1), fromBlock, toBlock });
        for (const l of logs) {
          const base = { vault: l.address, block: Number(l.blockNumber), time: await timeOf(l.blockNumber), tx: l.transactionHash, logIndex: l.logIndex };
          if (l.eventName === "Deposit") s.events.push({ ...base, type: "deposit", user: l.args.owner, assets: l.args.assets!.toString() });
          else if (l.eventName === "Withdraw") s.events.push({ ...base, type: "withdraw", user: l.args.owner, assets: l.args.assets!.toString() });
          else if (l.eventName === "FeesAccrued") s.events.push({ ...base, type: "fees", assets: l.args.feeAssets!.toString(), grossYield: l.args.grossYield!.toString() });
          else if (l.eventName === "WithdrawalFeeCharged") s.events.push({ ...base, type: "exitFee", user: l.args.owner, assets: l.args.feeAssets!.toString() });
          else if (l.eventName === "FeesSet") s.events.push({ ...base, type: "feesSet", performanceFeeBps: l.args.performanceFeeBps, managementFeeBps: l.args.managementFeeBps, withdrawalFeeBps: l.args.withdrawalFeeBps });
        }
      }
      s.lastBlock = Number(toBlock);
      changed = true;
    } catch (e) {
      // the endpoint does not keep logs this old: skip to what it does keep and remember the hole
      if (latest - s.lastBlock > 9_000) {
        s.gapBefore = latest - 9_000;
        s.lastBlock = latest - 9_000;
        changed = true;
        continue;
      }
      console.error(`activity scan failed on chain ${chainId}: ${(e as Error).message.split("\n")[0]}`);
      break;
    }
  }
  if (changed) {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(file(chainId), JSON.stringify(s));
  }
}

/** Bring the scan up to the chain head. Concurrent callers share one run. */
export function refresh(chainId: number): Promise<void> {
  let p = running.get(chainId);
  if (!p) {
    p = scan(chainId).finally(() => running.delete(chainId));
    running.set(chainId, p);
  }
  return p;
}

export async function activityOf(chainId: number, vault: Address): Promise<{ events: VaultEvent[]; scannedTo: number; incomplete: boolean }> {
  await refresh(chainId);
  const s = load(chainId);
  const mine = (s?.events ?? []).filter((e) => e.vault.toLowerCase() === vault.toLowerCase()).sort((a, b) => b.block - a.block || b.logIndex - a.logIndex);
  return { events: mine, scannedTo: s?.lastBlock ?? 0, incomplete: !!s?.gapBefore };
}

/** Keep histories current even when nobody has the console open. */
export function startActivityScanner(chainIds: number[], everyMs = 60_000) {
  const tick = () => chainIds.forEach((id) => refresh(id).catch(() => {}));
  tick();
  setInterval(tick, everyMs).unref();
}
