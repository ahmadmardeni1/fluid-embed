import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { getAddress, type Address } from "viem";
import { DATA_DIR, MAX_BORROW_FEE_BPS } from "./config.js";
import { ApiError } from "./errors.js";

export interface Integrator {
  id: string;
  name: string;
  /** address that owns this integrator's fee vaults (the key in the on-chain registry) */
  owner: Address;
  /** where borrow action fees are paid */
  feeRecipient: Address;
  /** fee on each borrow, in bps of the borrowed amount (0 to disable) */
  borrowFeeBps: number;
  /** Sui address for borrow fees on Sui. Without it no fee is taken there. */
  suiFeeRecipient?: string;
}

const FILE = process.env.INTEGRATORS_FILE ?? "integrators.json";

/** api key -> integrator. A real deployment replaces this file with the developer console's store. */
function load(): Record<string, Integrator> {
  const raw: Record<string, Omit<Integrator, "id">> = existsSync(FILE)
    ? JSON.parse(readFileSync(FILE, "utf8"))
    : {};
  const out: Record<string, Integrator> = {};
  for (const [key, v] of Object.entries(raw)) {
    if (v.borrowFeeBps < 0 || v.borrowFeeBps > MAX_BORROW_FEE_BPS) {
      throw new Error(`integrator ${v.name}: borrowFeeBps must be 0..${MAX_BORROW_FEE_BPS}`);
    }
    out[key] = { id: v.name.toLowerCase().replace(/\W+/g, "-"), ...v, owner: getAddress(v.owner), feeRecipient: getAddress(v.feeRecipient) };
  }
  return out;
}

const integrators = load();

/** Keys the console issues to wallets, kept in DATA_DIR/keys.json. */
const KEYS_FILE = `${DATA_DIR}/keys.json`;
const issued: Record<string, Integrator> = existsSync(KEYS_FILE) ? JSON.parse(readFileSync(KEYS_FILE, "utf8")) : {};

/** The wallet's API key, created on first ask. The wallet is the owner of its fee vaults. */
export function keyFor(owner: Address): string {
  const existing = Object.entries(issued).find(([, i]) => i.owner === owner);
  if (existing) return existing[0];
  const key = `fe_${randomBytes(24).toString("hex")}`;
  issued[key] = { id: owner.toLowerCase(), name: `Integrator ${owner.slice(0, 6)}`, owner, feeRecipient: owner, borrowFeeBps: 0 };
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(KEYS_FILE, JSON.stringify(issued, null, 2) + "\n", { mode: 0o600 });
  return key;
}

export function authenticate(apiKey: string | undefined): Integrator {
  if (!apiKey) throw new ApiError(401, "missing_api_key", "Send your API key in the x-api-key header");
  const i = integrators[apiKey] ?? issued[apiKey];
  if (!i) throw new ApiError(401, "invalid_api_key", "Unknown API key");
  return i;
}

/** A caller with no API key. Lends straight into Fluid unless the request names a fee vault; never charges a borrow fee. */
export const PUBLIC: Integrator = { id: "public", name: "Fluid", owner: "0x0000000000000000000000000000000000000000", feeRecipient: "0x0000000000000000000000000000000000000000", borrowFeeBps: 0 };

/** A caller with no API key that names the wallet owning its fee vaults. Everything it can do is public on-chain. */
export const ownerOnly = (owner: Address): Integrator => ({ id: owner.toLowerCase(), name: `Integrator ${owner.slice(0, 6)}`, owner: getAddress(owner), feeRecipient: getAddress(owner), borrowFeeBps: 0 });

export const hasKey = (apiKey: string | undefined) => !!apiKey && !!(integrators[apiKey] ?? issued[apiKey]);
