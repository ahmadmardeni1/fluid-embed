import { createPublicClient, http, type PublicClient } from "viem";
import { CHAINS, type ChainConfig } from "./config.js";
import { ApiError } from "./errors.js";

const clients = new Map<number, PublicClient>();

export function chainConfig(chainId: number): ChainConfig {
  const c = CHAINS[chainId];
  if (!c) throw new ApiError(400, "unsupported_chain", `Chain ${chainId} is not supported. Supported: ${Object.keys(CHAINS).join(", ")}`);
  return c;
}

export function client(chainId: number): PublicClient {
  let c = clients.get(chainId);
  if (!c) {
    const cfg = chainConfig(chainId);
    c = createPublicClient({ chain: cfg.chain, transport: http(cfg.rpcUrl), batch: { multicall: true } }) as PublicClient;
    clients.set(chainId, c);
  }
  return c;
}
