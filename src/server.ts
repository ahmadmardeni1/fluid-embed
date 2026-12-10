import { serve } from "@hono/node-server";
import { app } from "./app.js";
import { startActivityScanner } from "./activity.js";
import { CHAINS, CONSOLE_LIVE } from "./config.js";
import { signerAddress, signerIsEphemeral } from "./signing.js";

const port = Number(process.env.PORT ?? 8787);
// keep vault activity current on every chain that has, or later gets, a fee vault factory
startActivityScanner(Object.keys(CONSOLE_LIVE).map(Number));
// HOST=127.0.0.1 keeps it private behind a reverse proxy
serve({ fetch: app.fetch, port, hostname: process.env.HOST ?? "0.0.0.0" }, () => {
  console.log(`Fluid Embed  console: http://localhost:${port}   API docs: http://localhost:${port}/docs`);
  console.log(`response signer  ${signerAddress}${signerIsEphemeral ? "  (new key each start; set SIGNER_PRIVATE_KEY to pin it)" : ""}`);
  for (const c of Object.values(CHAINS)) {
    console.log(`  ${c.key.padEnd(9)} ${String(c.id).padEnd(6)} rpc ${c.rpcUrl}  fee vaults: ${c.feeVaultFactory ?? "not deployed"}`);
  }
});
