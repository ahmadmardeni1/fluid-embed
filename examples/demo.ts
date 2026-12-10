/**
 * End-to-end walkthrough on a local fork of Ethereum mainnet. Nothing here touches real funds.
 *
 *   terminal 1:  npm run fork
 *   terminal 2:  npm run deploy:fork && npm run start:fork
 *   terminal 3:  npm run demo
 *
 * Three roles, all anvil test accounts:
 *   user        signs the lend / borrow transactions
 *   integrator  owns the fee vault (matches integrators.json)
 *   treasury    receives the integrator's fees
 */
import { createPublicClient, createTestClient, createWalletClient, encodeAbiParameters, formatUnits, http, keccak256, pad, toHex, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { mainnet } from "viem/chains";
import { FluidEmbed, execute, verifyAction, type Action } from "../sdk/index.js";

const API = process.env.API_URL ?? "http://localhost:8787";
const RPC = process.env.FORK_RPC_URL ?? "http://127.0.0.1:8545";
const USDC: Address = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";

// anvil's well-known test keys. Never use them outside a local fork.
const user = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const integrator = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const TREASURY: Address = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

const transport = http(RPC);
const pub = createPublicClient({ chain: mainnet, transport });
const test = createTestClient({ chain: mainnet, transport, mode: "anvil" });
const userWallet = createWalletClient({ account: user, chain: mainnet, transport });
const integratorWallet = createWalletClient({ account: integrator, chain: mainnet, transport });

const fluid = new FluidEmbed({ baseUrl: API, apiKey: "demo-key" });
const step = (n: number, title: string) => console.log(`\n${n}. ${title}`);
const show = (a: Action) => a.transactions.forEach((t) => console.log(`     tx ${t.step}: ${t.description}`));
const usdcOf = async (a: Address) =>
  formatUnits(await pub.readContract({ address: USDC, abi: [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }], functionName: "balanceOf", args: [a] }), 6);

const { chains, signer } = await fluid.chains();
if (!chains.find((c) => c.chainId === 1)?.feeVaults) {
  throw new Error("The API has no fee vault factory for chain 1. Run `npm run deploy:fork`, then `npm run start:fork`.");
}

// The anvil test keys are public, and on mainnet these addresses carry EIP-7702 delegations to
// sweeper contracts that forward any ETH they receive. Clear that code on the fork.
for (const a of [user.address, integrator.address, TREASURY]) await test.setCode({ address: a, bytecode: "0x" });

step(0, "Give the test user 50,000 USDC on the fork");
const balanceSlot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [user.address, 9n]));
await test.setStorageAt({ address: USDC, index: balanceSlot, value: pad(toHex(50_000n * 10n ** 6n)) });
console.log(`   user ${user.address} holds ${await usdcOf(user.address)} USDC`);

step(1, "Read markets");
const { markets: lendMarkets } = await fluid.lendMarkets({ chainId: 1 });
for (const m of lendMarkets) console.log(`   lend ${m.asset.symbol.padEnd(7)} ${String(m.rate.total).padStart(5)}%   $${Math.round(m.totalLent.usd).toLocaleString()} lent`);
const { markets: borrowMarkets } = await fluid.borrowMarkets({ chainId: 1, debt: "USDC" });
for (const m of borrowMarkets) console.log(`   borrow USDC against ${m.collateral.symbol.padEnd(7)} ${String(m.borrowRate).padStart(5)}%   max LTV ${m.maxLtv}%`);
const usdcMarket = lendMarkets.find((m) => m.asset.symbol === "USDC")!;
const ethUsdc = borrowMarkets.find((m) => m.collateral.symbol === "ETH")!;

step(2, "Integrator creates a USDC fee vault: keeps 10% of the yield");
const create = await fluid.createFeeVault({ chainId: 1, asset: "USDC", performanceFeeBps: 1000, name: "Acme USDC Earn", symbol: "acUSDC" });
show(create);
await execute(create, integratorWallet, pub);
const { vaults } = await fluid.feeVaults(1);
const vault = vaults.at(-1);
console.log(`   vault ${vault.vault}  users earn ${vault.netRate}% (market ${usdcMarket.rate.total}%)`);

// what the integrator trusts: pinned once, not taken from each response
const allowedContracts: Address[] = [usdcMarket.market, vault.vault, ethUsdc.market];

step(3, "User lends 10,000 USDC through the vault");
const lend = await fluid.lend({ chainId: 1, asset: "USDC", amount: "10000", user: user.address });
await verifyAction(lend, { signer, user: user.address, allowedContracts, request: { asset: "USDC", amount: "10000" } });
console.log(`   response verified (signed by ${signer}), simulation: ${lend.simulation.status}`);
show(lend);
await execute(lend, userWallet, pub);

step(4, "User opens a loan: 2 ETH collateral, borrows 1,000 USDC");
const open = await fluid.openPosition({ chainId: 1, user: user.address, collateral: "ETH", debt: "USDC", collateralAmount: "2", borrowAmount: "1000" });
await verifyAction(open, { signer, user: user.address, allowedContracts, fee: { recipient: TREASURY, maxRaw: 1_000_000n } });
console.log(`   LTV ${open.preview.ltv.after}% (max ${open.preview.ltv.max}%), health ${open.preview.healthFactor}, liquidation if ETH < $${open.preview.liquidationPrice}`);
console.log(`   integrator fee ${open.preview.fee.amount} USDC, user receives ${open.preview.received.amount} USDC, simulation: ${open.simulation.status}`);
show(open);
await execute(open, userWallet, pub);

step(5, "30 days pass");
await test.increaseTime({ seconds: 30 * 24 * 3600 });
await test.mine({ blocks: 1 });

step(6, "Stats");
const stats = await fluid.stats(1);
const v = stats.vaults[0];
console.log(`   integrator: $${stats.totals.deployedUsd.toLocaleString()} deployed, ${stats.totals.users} user(s)`);
console.log(`   yield paid to users ${v.userYield.amount} USDC, fees earned ${v.fees.amount} USDC (of ${v.grossYield.amount} gross)`);
const portfolio = await fluid.userStats(user.address, 1);
const lp = portfolio.lend.find((p: any) => p.via === "feeVault");
const bp = portfolio.borrow[0];
console.log(`   user lend: ${lp.balance.amount} USDC, principal ${lp.principal.amount}, earned ${lp.earned.amount}`);
console.log(`   user loan #${bp.positionId}: ${bp.collateralBalance.amount} ETH collateral, ${bp.debtBalance.amount} USDC debt, LTV ${bp.ltv}%, health ${bp.healthFactor}`);
console.log(`   treasury received ${await usdcOf(TREASURY)} USDC in borrow fees`);

step(7, "User repays and closes the loan");
const close = await fluid.closePosition({ chainId: 1, user: user.address, positionId: bp.positionId });
await verifyAction(close, { signer, user: user.address, allowedContracts });
show(close);
const ethBefore = await pub.getBalance({ address: user.address });
await execute(close, userWallet, pub);
console.log(`   ${formatUnits((await pub.getBalance({ address: user.address })) - ethBefore, 18)} ETH back in the wallet (collateral plus what it earned, minus gas)`);

step(8, "User withdraws everything");
const withdraw = await fluid.withdraw({ chainId: 1, asset: "USDC", amount: "max", user: user.address });
await verifyAction(withdraw, { signer, user: user.address, allowedContracts });
show(withdraw);
await execute(withdraw, userWallet, pub);
console.log(`   user holds ${await usdcOf(user.address)} USDC`);

step(9, "Final numbers");
const end = await fluid.stats(1);
const e = end.vaults[0];
console.log(`   deployed ${e.deployed.amount} USDC, users ${e.users}`);
console.log(`   lifetime: gross yield ${e.grossYield.amount}, to users ${e.userYield.amount}, fees ${e.fees.amount} (unclaimed ${e.feesUnclaimed.amount})`);
const after = await fluid.positions(user.address, 1);
console.log(`   open positions: ${after.lend.filter((p: any) => Number(p.balance.raw) > 0).length} lend, ${after.borrow.length} borrow`);
console.log("\nDone.");
