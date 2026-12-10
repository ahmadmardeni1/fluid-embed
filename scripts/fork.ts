/**
 * Starts a local fork of Ethereum mainnet with anvil (installed through npm, nothing else needed).
 * Pins the fork a few blocks behind the tip so load-balanced public RPCs answer consistently.
 *
 *   npm run fork                         public RPC, fine for a quick session
 *   ETH_RPC_URL=https://... npm run fork  your own RPC, needed for long sessions (state stays available)
 */
import { spawn } from "node:child_process";
import { createPublicClient, http } from "viem";

const rpc = process.env.ETH_RPC_URL ?? "https://ethereum-rpc.publicnode.com";
const tip = await createPublicClient({ transport: http(rpc) }).getBlockNumber();
const block = tip - 5n;
console.log(`forking mainnet at block ${block} from ${rpc}`);

// run the anvil that npm installed, through its launcher, so nothing has to be on PATH
const anvil = spawn(process.execPath, ["node_modules/@foundry-rs/anvil/bin.mjs", "--fork-url", rpc, "--fork-block-number", block.toString(), "--chain-id", "1", "--auto-impersonate"], { stdio: "inherit" });
anvil.on("exit", (code) => process.exit(code ?? 0));
process.on("SIGINT", () => anvil.kill("SIGINT"));
process.on("SIGTERM", () => anvil.kill("SIGTERM"));
