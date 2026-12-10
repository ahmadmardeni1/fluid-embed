import { keccak256, stringToBytes, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const key = (process.env.SIGNER_PRIVATE_KEY as Hex | undefined) ?? generatePrivateKey();
const account = privateKeyToAccount(key);

export const signerAddress = account.address;
export const signerIsEphemeral = !process.env.SIGNER_PRIVATE_KEY;

/** Deterministic JSON: keys sorted, no whitespace. The SDK rebuilds the same string to verify. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as object)
      .sort()
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function digest(payload: { request: unknown; transactions: unknown; expiresAt: number }): Hex {
  return keccak256(stringToBytes(canonical({ request: payload.request, transactions: payload.transactions, expiresAt: payload.expiresAt })));
}

export async function sign(payload: { request: unknown; transactions: unknown; expiresAt: number }): Promise<Hex> {
  return account.signMessage({ message: { raw: digest(payload) } });
}
