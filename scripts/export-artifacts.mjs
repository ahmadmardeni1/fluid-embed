// Copies the compiled ABI and bytecode the API and scripts need into artifacts/, so a server
// can run without Foundry. Run through `npm run build:contracts`.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
mkdirSync("artifacts", { recursive: true });
for (const name of ["FluidFeeVaultFactory", "FluidFeeVault"]) {
  const a = JSON.parse(readFileSync(`contracts/out/${name}.sol/${name}.json`, "utf8"));
  writeFileSync(`artifacts/${name}.json`, JSON.stringify({ contractName: name, abi: a.abi, bytecode: a.bytecode.object }) + "\n");
  console.log(`artifacts/${name}.json  ${(a.bytecode.object.length - 2) / 2} bytes of creation code`);
}
