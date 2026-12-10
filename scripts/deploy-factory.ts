/**
 * Deploys FluidFeeVaultFactory and records its address in deployments.local.json.
 *
 *   local fork (default):  npm run deploy:fork
 *   a real chain:          DEPLOY_RPC_URL=... PRIVATE_KEY=0x... FACTORY_OWNER=0x... tsx scripts/deploy-factory.ts
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, createWalletClient, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { FLUID_LENDING_FACTORY } from "../src/config.js";

const rpc = process.env.DEPLOY_RPC_URL ?? "http://127.0.0.1:8545";
const isLocal = /127\.0\.0\.1|localhost/.test(rpc);
// anvil's first well-known test account; only ever used against a local fork
const ANVIL_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const key = (process.env.PRIVATE_KEY as Hex | undefined) ?? (isLocal ? ANVIL_KEY : undefined);
if (!key) throw new Error("PRIVATE_KEY is required when deploying to a real chain");

const artifactPath = "artifacts/FluidFeeVaultFactory.json";
if (!existsSync(artifactPath)) throw new Error("Contracts not built. Run: npm run build:contracts");
const artifact = JSON.parse(readFileSync(artifactPath, "utf8"));

const account = privateKeyToAccount(key);
const pub = createPublicClient({ transport: http(rpc) });
const wallet = createWalletClient({ account, transport: http(rpc) });
const chainId = await pub.getChainId();
const owner = (process.env.FACTORY_OWNER as Address | undefined) ?? account.address;

const hash = await wallet.deployContract({
  abi: artifact.abi,
  bytecode: artifact.bytecode,
  args: [owner, FLUID_LENDING_FACTORY],
  chain: null,
});
const receipt = await pub.waitForTransactionReceipt({ hash });
if (receipt.status !== "success" || !receipt.contractAddress) throw new Error(`Deployment failed: ${hash}`);

const file = "deployments.local.json";
const all = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
all[chainId] = { feeVaultFactory: receipt.contractAddress, deployBlock: Number(receipt.blockNumber) };
writeFileSync(file, JSON.stringify(all, null, 2) + "\n");

console.log(`FluidFeeVaultFactory deployed on chain ${chainId}: ${receipt.contractAddress}`);
console.log(`owner ${owner}, gas used ${receipt.gasUsed}`);
console.log(`saved to ${file}. Restart the API to pick it up.`);
