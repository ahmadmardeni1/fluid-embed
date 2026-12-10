/**
 * End-to-end checks against a local fork. Same setup as the demo:
 *   npm run fork  |  npm run deploy:fork && npm run start:fork  |  npm run test:e2e
 * Every transaction the API returns is verified, signed, sent to the fork, and the
 * resulting chain state is compared with what the API reports.
 */
import assert from "node:assert/strict";
import { createPublicClient, createTestClient, createWalletClient, encodeAbiParameters, erc20Abi, http, keccak256, pad, parseEther, parseUnits, toHex, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { mainnet } from "viem/chains";
import { FluidEmbed, FluidEmbedError, execute, verifyAction, type Action } from "../sdk/index.js";

const API = process.env.API_URL ?? "http://localhost:8787";
const transport = http(process.env.FORK_RPC_URL ?? "http://127.0.0.1:8545");
const pub = createPublicClient({ chain: mainnet, transport });
const test = createTestClient({ chain: mainnet, transport, mode: "anvil" });

const alice = privateKeyToAccount("0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a"); // anvil #4
const bob = privateKeyToAccount("0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba"); // anvil #5
const integrator = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"); // anvil #1
const treasury = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a"); // anvil #2
const TREASURY: Address = treasury.address;
const wallet = (a: typeof alice) => createWalletClient({ account: a, chain: mainnet, transport });

const USDC: Address = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const USDT: Address = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
const WBTC: Address = "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599";

const fluid = new FluidEmbed({ baseUrl: API, apiKey: "demo-key" });
const bal = (t: Address, a: Address) => pub.readContract({ address: t, abi: erc20Abi, functionName: "balanceOf", args: [a] });
const near = (a: number, b: number, tol: number, msg: string) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);

/** set an ERC-20 balance on the fork by finding the token's balance mapping slot */
async function fund(tokenAddr: Address, to: Address, amount: bigint) {
  for (let slot = 0n; slot < 12n; slot++) {
    const index = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [to, slot]));
    const before = await pub.getStorageAt({ address: tokenAddr, slot: index });
    await test.setStorageAt({ address: tokenAddr, index, value: pad(toHex(amount)) });
    if ((await bal(tokenAddr, to)) === amount) return;
    await test.setStorageAt({ address: tokenAddr, index, value: before ?? pad("0x0") });
  }
  throw new Error(`could not fund ${tokenAddr}`);
}

async function expectError(code: string, fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (e) {
    assert.ok(e instanceof FluidEmbedError, String(e));
    assert.equal(e.code, code, e.message);
    return;
  }
  assert.fail(`expected error ${code}`);
}

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}

const { signer, chains } = await fluid.chains();
assert.ok(chains.find((c) => c.chainId === 1)?.feeVaults, "start the API with `npm run start:fork` after `npm run deploy:fork`");
const lendMarkets = (await fluid.lendMarkets({ chainId: 1 })).markets;
const borrowMarkets = (await fluid.borrowMarkets({ chainId: 1 })).markets;
const market = (sym: string) => lendMarkets.find((m) => m.asset.symbol === sym)!.market as Address;
const vaultOf = (col: string, debt: string) => borrowMarkets.find((m) => m.collateral.symbol === col && m.debt.symbol === debt)!;

async function run(action: Action, who: typeof alice, allowed: Address[], extra: Partial<Parameters<typeof verifyAction>[1]> = {}) {
  await verifyAction(action, { signer, user: who.address, allowedContracts: allowed, ...extra });
  assert.equal(action.simulation.status, "success", `simulation: ${action.simulation.error}`);
  return execute(action, wallet(who), pub);
}

// The anvil test keys are public, and on mainnet these addresses carry EIP-7702 delegations to
// sweeper contracts that forward any ETH they receive. Clear that code on the fork.
for (const a of [alice.address, bob.address, integrator.address, TREASURY]) await test.setCode({ address: a, bytecode: "0x" });

await fund(USDC, alice.address, parseUnits("100000", 6));
await fund(USDC, bob.address, parseUnits("100000", 6));
await fund(USDT, alice.address, parseUnits("100000", 6));
await fund(WBTC, alice.address, parseUnits("1", 8));

console.log("verification");
await check("tampered responses are rejected", async () => {
  const a = await fluid.lend({ chainId: 1, asset: "USDC", amount: "100", user: alice.address, direct: true });
  const ok = { signer, user: alice.address, allowedContracts: [market("USDC")] };
  await verifyAction(a, ok);
  const evil = "0x000000000000000000000000000000000000dEaD" as Address;
  await assert.rejects(verifyAction({ ...a, transactions: a.transactions.map((t) => ({ ...t, to: evil })) }, ok), /expected/); // breaks the signature
  await assert.rejects(verifyAction(a, { ...ok, signer: evil }), /signed by/);
  await assert.rejects(verifyAction(a, { ...ok, allowedContracts: [] }), /not an allowed contract/);
  await assert.rejects(verifyAction(a, { ...ok, request: { amount: "1" } }), /request.amount/);
  await assert.rejects(verifyAction(a, { ...ok, user: bob.address }), /sent from/);
  await assert.rejects(verifyAction({ ...a, expiresAt: 1 }, ok), /expired/);
});

console.log("lend, direct");
await check("USDT with a stale allowance resets it first, then lends", async () => {
  await wallet(alice).writeContract({ address: USDT, abi: [{ type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [] }], functionName: "approve", args: [market("USDT"), 5n] });
  const a = await fluid.lend({ chainId: 1, asset: "USDT", amount: "2500", user: alice.address, direct: true });
  assert.deepEqual(a.transactions.map((t) => t.kind), ["approve", "approve", "lend"]);
  await run(a, alice, [market("USDT")]);
  const p = (await fluid.positions(alice.address, 1)).lend.find((x: any) => x.asset.symbol === "USDT");
  near(Number(p.balance.amount), 2500, 0.01, "USDT position");
  assert.equal(p.via, "direct");
});

await check("native ETH in and out", async () => {
  const a = await fluid.lend({ chainId: 1, asset: "ETH", amount: "3", user: alice.address, direct: true });
  assert.equal(a.transactions.length, 1);
  assert.equal(a.transactions[0]!.value, parseEther("3").toString());
  await run(a, alice, [market("WETH")]);
  const before = await pub.getBalance({ address: alice.address });
  const w = await fluid.withdraw({ chainId: 1, asset: "ETH", amount: "max", user: alice.address, direct: true });
  await run(w, alice, [market("WETH")]);
  near(Number((await pub.getBalance({ address: alice.address })) - before) / 1e18, 3, 0.01, "ETH back");
});

await check("withdraw more than the balance is refused", async () => {
  await expectError("insufficient_balance", () => fluid.withdraw({ chainId: 1, asset: "USDT", amount: "999999", user: alice.address, direct: true }));
  await expectError("no_position", () => fluid.withdraw({ chainId: 1, asset: "GHO", amount: "1", user: alice.address, direct: true }));
});

console.log("fee vault");
let feeVault: any;
await check("create vault, two users lend, stats add up", async () => {
  const before = (await fluid.feeVaults(1)).vaults.length;
  const c = await fluid.createFeeVault({ chainId: 1, asset: "USDC", performanceFeeBps: 2000, managementFeeBps: 50, name: "Test USDC", symbol: "tUSDC" });
  const factory = c.transactions[0]!.to;
  await verifyAction(c, { signer, user: integrator.address, allowedContracts: [factory] });
  await execute(c, wallet(integrator), pub);
  const vaults = (await fluid.feeVaults(1)).vaults;
  assert.equal(vaults.length, before + 1);
  feeVault = vaults.at(-1);
  assert.equal(feeVault.vault.toLowerCase(), c.preview.vault.toLowerCase(), "predicted address");
  assert.equal(feeVault.performanceFeeBps, 2000);
  assert.equal(feeVault.managementFeeBps, 50);
  assert.equal(feeVault.feeRecipient, TREASURY);

  const a = await fluid.lend({ chainId: 1, asset: "USDC", amount: "40000", user: alice.address });
  assert.equal(a.preview.via, "feeVault");
  await run(a, alice, [feeVault.vault]);
  await run(await fluid.lend({ chainId: 1, asset: "USDC", amount: "10000", user: bob.address }), bob, [feeVault.vault]);

  const s = (await fluid.stats(1)).vaults.find((v: any) => v.vault === feeVault.vault);
  assert.equal(s.users, 2);
  near(Number(s.deployed.amount), 50000, 0.01, "deployed");
  near(Number(s.principal.amount), 50000, 0.01, "principal");
});

await check("after 60 days: yield split 80/20 plus management fee, matches chain", async () => {
  await test.increaseTime({ seconds: 60 * 24 * 3600 });
  await test.mine({ blocks: 1 });
  const s = (await fluid.stats(1)).vaults.find((v: any) => v.vault === feeVault.vault);
  const gross = Number(s.grossYield.amount);
  const fees = Number(s.fees.amount);
  assert.ok(gross > 100, `gross yield ${gross}`);
  const expectedFees = gross * 0.2 + 50000 * 0.005 * (60 / 365);
  near(fees, expectedFees, expectedFees * 0.01, "fees");
  near(Number(s.userYield.amount), gross - fees, 0.01, "user yield");

  const pa = (await fluid.userStats(alice.address, 1)).lend.find((x: any) => x.contract === feeVault.vault);
  const pb = (await fluid.userStats(bob.address, 1)).lend.find((x: any) => x.contract === feeVault.vault);
  near(Number(pa.earned.amount) + Number(pb.earned.amount), gross - fees, 0.01, "earned adds up");
  near(Number(pa.earned.amount) / Number(pb.earned.amount), 4, 0.001, "pro rata");
  assert.equal(pa.principal.amount, "40000");
});

await check("partial and full withdrawal pay out principal plus net yield", async () => {
  const before = await bal(USDC, bob.address);
  const earned = Number((await fluid.userStats(bob.address, 1)).lend.find((x: any) => x.contract === feeVault.vault).earned.amount);
  await run(await fluid.withdraw({ chainId: 1, asset: "USDC", amount: "4000", user: bob.address }), bob, [feeVault.vault]);
  await run(await fluid.withdraw({ chainId: 1, asset: "USDC", amount: "max", user: bob.address }), bob, [feeVault.vault]);
  near(Number((await bal(USDC, bob.address)) - before) / 1e6, 10000 + earned, 0.01, "bob got principal + yield");
  const s = (await fluid.stats(1)).vaults.find((v: any) => v.vault === feeVault.vault);
  assert.equal(s.users, 1);
});

await check("integrator changes fees, then cashes out the fees earned", async () => {
  const a = await fluid.setFees(feeVault.vault, { chainId: 1, performanceFeeBps: 1000, managementFeeBps: 0 });
  await verifyAction(a, { signer, user: integrator.address, allowedContracts: [feeVault.vault] });
  await execute(a, wallet(integrator), pub);
  const v = (await fluid.feeVaults(1)).vaults.find((x: any) => x.vault === feeVault.vault);
  assert.equal(v.performanceFeeBps, 1000);
  assert.equal(v.managementFeeBps, 0);
  assert.ok(Number(v.feesUnclaimed.amount) > 0);
  // fees are vault shares owned by the fee recipient; it withdraws them like any lender
  const before = await bal(USDC, TREASURY);
  await run(await fluid.withdraw({ chainId: 1, asset: "USDC", amount: "max", user: TREASURY }), treasury, [feeVault.vault]);
  near(Number((await bal(USDC, TREASURY)) - before) / 1e6, Number(v.feesUnclaimed.amount), 0.01, "fees cashed out");
  const after = (await fluid.feeVaults(1)).vaults.find((x: any) => x.vault === feeVault.vault);
  near(Number(after.feesUnclaimed.amount), 0, 0.01, "nothing left unclaimed");
  near(Number(after.fees.amount), Number(v.fees.amount), 0.01, "lifetime fees are not reduced by the cash-out");
});

console.log("no API key");
await check("without a key: a named vault is checked on-chain and used, otherwise the lend goes straight to Fluid", async () => {
  const open = new FluidEmbed({ baseUrl: API });
  const lend = { chainId: 1, asset: "USDC", amount: "50", user: alice.address };
  const direct = await open.lend(lend);
  assert.equal(direct.request.vault, null);
  assert.equal(direct.transactions.at(-1)!.to.toLowerCase(), market("USDC").toLowerCase(), "no vault named: Fluid market");
  const via = await open.lend({ ...lend, vault: feeVault.vault });
  assert.equal(via.transactions.at(-1)!.to.toLowerCase(), feeVault.vault.toLowerCase(), "named vault is the target");
  await run(via, alice, [feeVault.vault], { request: { vault: feeVault.vault, amount: "50" } });
  await run(await open.withdraw({ ...lend, amount: "50", vault: feeVault.vault }), alice, [feeVault.vault]);
  // an address the factory did not create is refused, so a caller cannot be routed into a look-alike contract
  await expectError("fee_vault_not_found", () => open.lend({ ...lend, vault: market("USDC") }));
  await expectError("vault_asset_mismatch", () => open.lend({ ...lend, asset: "USDT", vault: feeVault.vault }));
  await expectError("invalid_api_key", () => new FluidEmbed({ baseUrl: API, apiKey: "nope" }).lend(lend));
  const mine = await (await fetch(`${API}/v1/fee-vaults?chainId=1&owner=${integrator.address}`)).json();
  assert.ok(mine.vaults.some((v: any) => v.vault === feeVault.vault), "vaults by owner, no key");
  assert.equal((await fetch(`${API}/v1/fee-vaults?chainId=1`)).status, 400, "owner or key is required to list vaults");
});

await check("withdrawal fee: capped at 1%, charged on the way out, fee wallet exempt", async () => {
  const open = new FluidEmbed({ baseUrl: API });
  const make = { chainId: 1, owner: bob.address, feeRecipient: TREASURY, asset: "USDT", performanceFeeBps: 1000, name: "Exit USDT", symbol: "xUSDT" };
  await expectError("invalid_request", () => open.createFeeVault({ ...make, withdrawalFeeBps: 101 }));
  const c = await open.createFeeVault({ ...make, withdrawalFeeBps: 50 });
  await verifyAction(c, { signer, user: bob.address, allowedContracts: [c.transactions[0]!.to] });
  await execute(c, wallet(bob), pub);
  const v = (await open.feeVaults(1, bob.address)).vaults.at(-1);
  assert.equal(v.withdrawalFeeBps, 50);
  assert.equal(v.asset.symbol, "USDT");

  const lend = { chainId: 1, asset: "USDT", user: alice.address, vault: v.vault as Address };
  await run(await open.lend({ ...lend, amount: "1000" }), alice, [v.vault]);
  // asks for 400, gets exactly 400, pays 0.5% on top out of the position
  const w = await open.withdraw({ ...lend, amount: "400" });
  near(Number(w.preview.fee.amount), 2, 1e-6, "fee on 400");
  let before = await bal(USDT, alice.address);
  await run(w, alice, [v.vault]);
  assert.equal((await bal(USDT, alice.address)) - before, parseUnits("400", 6));
  await expectError("insufficient_balance", () => open.withdraw({ ...lend, amount: "598" })); // 598 is left, but not after the fee
  // max pays the rest minus the fee
  const m = await open.withdraw({ ...lend, amount: "max" });
  near(Number(m.preview.withdraw.amount), 598 / 1.005, 0.01, "max after fee");
  before = await bal(USDT, alice.address);
  await run(m, alice, [v.vault]);
  near(Number((await bal(USDT, alice.address)) - before) / 1e6, 598 / 1.005, 0.01, "received");

  const after = (await open.feeVaults(1, bob.address)).vaults.at(-1);
  const fees = 2 + 598 - 598 / 1.005;
  near(Number(after.withdrawalFees.amount), fees, 0.01, "withdrawal fees booked");
  near(Number(after.feesUnclaimed.amount), fees, 0.01, "and waiting for the fee wallet");
  near(Number(after.userYield.amount), 0, 0.01, "not counted as yield");
  // the fee wallet collects them without paying a fee itself
  const collect = await open.withdraw({ chainId: 1, asset: "USDT", amount: "max", user: TREASURY, vault: v.vault });
  assert.equal(collect.preview.withdrawalFeeBps, 0);
  before = await bal(USDT, TREASURY);
  await run(collect, treasury, [v.vault]);
  near(Number((await bal(USDT, TREASURY)) - before) / 1e6, fees, 0.01, "collected in full");
  // and the owner can switch the fee off without touching the others
  const off = await open.setFees(v.vault, { chainId: 1, withdrawalFeeBps: 0 });
  await verifyAction(off, { signer, user: bob.address, allowedContracts: [v.vault] });
  await execute(off, wallet(bob), pub);
  const final = (await open.feeVaults(1, bob.address)).vaults.at(-1);
  assert.equal(final.withdrawalFeeBps, 0);
  assert.equal(final.performanceFeeBps, 1000);
});

console.log("borrow");
let positionId = "";
const wbtcUsdc = vaultOf("WBTC", "USDC");
const allowedBorrow = [wbtcUsdc.market as Address];
const fee = { recipient: TREASURY, maxRaw: parseUnits("50", 6) };
await check("open with ERC-20 collateral; predicted position id, fee and balances are right", async () => {
  const usdcBefore = await bal(USDC, alice.address);
  const treasuryBefore = await bal(USDC, TREASURY);
  const a = await fluid.openPosition({ chainId: 1, user: alice.address, collateral: "WBTC", debt: "USDC", collateralAmount: "0.5", borrowAmount: "10000" });
  assert.deepEqual(a.transactions.map((t) => t.kind), ["approve", "borrow", "fee"]);
  await run(a, alice, allowedBorrow, { fee });
  const pos = (await fluid.positions(alice.address, 1)).borrow;
  assert.equal(pos.length, 1);
  positionId = pos[0].positionId;
  assert.equal(a.preview.positionId, positionId, "position id predicted by the simulation");
  assert.equal(Number((await bal(USDC, alice.address)) - usdcBefore), 9990e6, "user nets 10,000 minus the 0.1% fee");
  assert.equal(Number((await bal(USDC, TREASURY)) - treasuryBefore), 10e6, "integrator got 10 USDC");
  near(pos[0].ltv, a.preview.ltv.after, 0.3, "LTV as previewed");
  near(Number(pos[0].debtBalance.amount), 10000, 20, "debt");
});

await check("add collateral, borrow more, partial repay, withdraw collateral", async () => {
  await run(await fluid.addCollateral({ chainId: 1, user: alice.address, positionId, amount: "0.25" }), alice, allowedBorrow);
  await run(await fluid.borrow({ chainId: 1, user: alice.address, positionId, amount: "5000" }), alice, allowedBorrow, { fee });
  await run(await fluid.repay({ chainId: 1, user: alice.address, positionId, amount: "3000" }), alice, allowedBorrow);
  await run(await fluid.withdrawCollateral({ chainId: 1, user: alice.address, positionId, amount: "0.1" }), alice, allowedBorrow);
  const p = (await fluid.positions(alice.address, 1)).borrow[0];
  near(Number(p.collateralBalance.amount), 0.65, 0.001, "collateral");
  near(Number(p.debtBalance.amount), 12000, 30, "debt");
  assert.ok(p.healthFactor > 1);
});

await check("guardrails: LTV, ownership, minimums, own cap", async () => {
  await expectError("exceeds_max_ltv", () => fluid.borrow({ chainId: 1, user: alice.address, positionId, amount: "30000" }));
  await expectError("exceeds_max_ltv", () => fluid.withdrawCollateral({ chainId: 1, user: alice.address, positionId, amount: "0.6" }));
  await expectError("exceeds_max_ltv", () => fluid.borrow({ chainId: 1, user: alice.address, positionId, amount: "1000", maxLtv: 20 }));
  await expectError("not_position_owner", () => fluid.repay({ chainId: 1, user: bob.address, positionId, amount: "100" }));
  await expectError("debt_outstanding", () => fluid.withdrawCollateral({ chainId: 1, user: alice.address, positionId, amount: "max" }));
  await expectError("amount_exceeds_debt", () => fluid.repay({ chainId: 1, user: alice.address, positionId, amount: "999999" }));
  await expectError("market_not_found", () => fluid.openPosition({ chainId: 1, user: alice.address, collateral: "WBTC", debt: "DOGE", collateralAmount: "1" }));
});

await check("repay max, then withdraw all collateral", async () => {
  await run(await fluid.repay({ chainId: 1, user: alice.address, positionId, amount: "max" }), alice, allowedBorrow);
  const mid = (await fluid.positions(alice.address, 1)).borrow[0];
  assert.equal(mid.debtBalance.raw, "0");
  await run(await fluid.withdrawCollateral({ chainId: 1, user: alice.address, positionId, amount: "max" }), alice, allowedBorrow);
  assert.equal((await fluid.positions(alice.address, 1)).borrow.length, 0);
  near(Number(await bal(WBTC, alice.address)) / 1e8, 1, 0.0001, "all WBTC back");
});

await check("open with native ETH and close in one transaction", async () => {
  const ethUsdt = vaultOf("ETH", "USDT");
  const a = await fluid.openPosition({ chainId: 1, user: bob.address, market: ethUsdt.market, collateralAmount: "5", borrowAmount: "2000" });
  await run(a, bob, [ethUsdt.market], { fee });
  const id = (await fluid.positions(bob.address, 1)).borrow[0].positionId;
  const c = await fluid.closePosition({ chainId: 1, user: bob.address, positionId: id });
  assert.equal(c.warnings.length, 1, "bob paid a fee, so he is short of the full debt and gets a warning");
  await fund(USDT, bob.address, parseUnits("5000", 6));
  await run(await fluid.closePosition({ chainId: 1, user: bob.address, positionId: id }), bob, [ethUsdt.market]);
  assert.equal((await fluid.positions(bob.address, 1)).borrow.length, 0);
});

console.log(`\n${passed} checks passed`);
