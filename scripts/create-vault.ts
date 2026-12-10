/**
 * One command for an integrator to launch a fee vault.
 *
 *   npm run vault:create -- --chain 1 --asset USDC --performance 10
 *   npm run vault:create -- --chain 8453 --asset USDC --performance 15 --management 0.5 --name "Acme USDC Earn" --symbol acUSDC
 *
 * Without --send it writes the unsigned transaction to fee-vault-tx.json, to be signed by the
 * owner wallet in whatever the institution uses (multisig, custody platform, hardware wallet).
 * With --send it signs with OWNER_PRIVATE_KEY and submits through RPC_URL_<chainId>.
 *
 * --performance and --management are percentages: 10 means 10% of yield, 0.5 means 0.5% of assets a year.
 * API_URL (default http://localhost:8787) and API_KEY (default demo-key) select the API and integrator.
 */
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createPublicClient, createWalletClient, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { FluidEmbed, execute, verifyAction } from "../sdk/index.js";
import { CHAINS } from "../src/config.js";

const { values: a } = parseArgs({
  options: {
    chain: { type: "string" },
    asset: { type: "string" },
    performance: { type: "string", default: "0" },
    management: { type: "string", default: "0" },
    withdrawal: { type: "string", default: "0" },
    owner: { type: "string" },
    name: { type: "string" },
    symbol: { type: "string" },
    send: { type: "boolean", default: false },
  },
});
if (!a.chain || !a.asset) {
  console.error("usage: npm run vault:create -- --chain <id> --asset <symbol> --owner <address> --performance <%> [--management <%>] [--withdrawal <%, max 1>] [--name ..] [--symbol ..] [--send]");
  process.exit(1);
}
const chainId = Number(a.chain);
const bps = (pct: string) => Math.round(Number(pct) * 100);

// no API key needed: the owner wallet is named in the request and is the only one that can sign the result
const fluid = new FluidEmbed({ baseUrl: process.env.API_URL ?? "http://localhost:8787", apiKey: process.env.API_KEY });
const owner = (a.owner ?? (process.env.OWNER_PRIVATE_KEY ? privateKeyToAccount(process.env.OWNER_PRIVATE_KEY as Hex).address : undefined)) as Hex | undefined;
if (!owner && !process.env.API_KEY) {
  console.error("Pass --owner <address>: the wallet that will own the vault.");
  process.exit(1);
}
const action = await fluid.createFeeVault({ chainId, owner, asset: a.asset, performanceFeeBps: bps(a.performance!), managementFeeBps: bps(a.management!), withdrawalFeeBps: bps(a.withdrawal!), name: a.name, symbol: a.symbol });
const tx = action.transactions[0]!;
const p = action.preview;

console.log(`${p.name} (${p.symbol}) on chain ${chainId}`);
console.log(`  vault address   ${p.vault}`);
console.log(`  fees            ${p.performanceFeeBps / 100}% of yield, ${p.managementFeeBps / 100}% of assets a year, ${p.withdrawalFeeBps / 100}% on withdrawals`);
console.log(`  fee recipient   ${p.feeRecipient}`);
console.log(`  owner           ${p.owner}`);
console.log(`  market rate     ${p.marketRate}%   simulation: ${action.simulation.status}${action.simulation.error ? ` (${action.simulation.error})` : ""}`);

if (!a.send) {
  writeFileSync("fee-vault-tx.json", JSON.stringify({ chainId, from: tx.from, to: tx.to, data: tx.data, value: tx.value, gasLimit: tx.gasLimit }, null, 2) + "\n");
  console.log(`\nUnsigned transaction written to fee-vault-tx.json. Sign it with the owner wallet ${tx.from}.`);
  console.log("Or rerun with --send and OWNER_PRIVATE_KEY set to sign and submit from here.");
  process.exit(0);
}

const key = process.env.OWNER_PRIVATE_KEY as Hex | undefined;
const cfg = CHAINS[chainId];
if (!key || !cfg) {
  console.error(!key ? "--send needs OWNER_PRIVATE_KEY" : `unknown chain ${chainId}`);
  process.exit(1);
}
const account = privateKeyToAccount(key);
if (account.address.toLowerCase() !== tx.from.toLowerCase()) {
  console.error(`OWNER_PRIVATE_KEY is ${account.address}, but this integrator's owner is ${tx.from}`);
  process.exit(1);
}
const transport = http(cfg.rpcUrl);
const { signer } = await fluid.chains();
await verifyAction(action, { signer, user: account.address, allowedContracts: [tx.to] });
const [hash] = await execute(action, createWalletClient({ account, chain: cfg.chain, transport }), createPublicClient({ chain: cfg.chain, transport }));
console.log(`\nCreated. tx ${hash}`);
console.log(`Lending ${a.asset} through the API now goes into ${p.vault}.`);
