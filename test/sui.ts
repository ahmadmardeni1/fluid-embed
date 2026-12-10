/**
 * Sui checks against live mainnet. Nothing is signed or sent: every action the API builds is
 * simulated by a Sui node with the real state of real addresses, and the balance changes it
 * reports are compared with what was asked for.
 *
 *   npm start          (in another terminal)
 *   npm run test:sui
 *
 * The addresses are ordinary Fluid users found through Fluid's public Sui API at run time.
 */
import assert from "node:assert/strict";
import { FluidEmbed, FluidEmbedError, verifyAction, type Action } from "../sdk/index.js";

const SUI = 784;
const fluid = new FluidEmbed({ baseUrl: process.env.API_URL ?? "http://localhost:8787", apiKey: "demo-key" });
const { signer } = await fluid.chains();

const [lend] = (await fluid.lendMarkets({ chainId: SUI })).markets;
const [vault] = (await fluid.borrowMarkets({ chainId: SUI })).markets;
assert.ok(lend && vault, "Sui markets");
const USDC = lend.asset.address as string;
const HBTC = vault.collateral.address as string;
const FUSDC_SUFFIX = `::lending_state::FToken<${USDC}>`;

const gql = async (query: string, variables: object) =>
  (await (await fetch("https://graphql.mainnet.sui.io/graphql", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query, variables }) })).json()).data;
async function balance(owner: string, type: string): Promise<bigint> {
  const d = await gql(`query($a:SuiAddress!,$t:String!){ address(address:$a){ balance(coinType:$t){ totalBalance } } }`, { a: owner, t: type });
  return BigInt(d?.address?.balance?.totalBalance ?? 0);
}
const change = (a: Action, user: string, typeEnds: string) =>
  BigInt(a.preview.balanceChanges.find((c: any) => c.address === user && c.coinType.endsWith(typeEnds))?.amount ?? 0);

let passed = 0;
let skipped = 0;
async function check(name: string, fn: () => Promise<void | "skip">) {
  const r = await fn();
  if (r === "skip") skipped++;
  else passed++;
  console.log(`  ${r === "skip" ? "--  (no suitable live address) " : "ok  "}${name}`);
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
async function ok(a: Action, user: string) {
  assert.equal(a.simulation.status, "success", a.simulation.error);
  assert.equal(a.transactions.length, 1);
  // an integrator pins its own fee recipient; here it is whatever the running API is configured with
  const fee = a.preview.fee ? { recipient: a.preview.fee.recipient, maxRaw: BigInt(a.preview.fee.raw) } : undefined;
  await verifyAction(a, { signer, user: user as `0x${string}`, allowedContracts: [], fee });
  return a;
}

// live Fluid users on Sui: position owners, and whoever lent or withdrew most recently
const positions: any[] = (await (await fetch("https://api.sui.fluid.io/v1/borrowing/positions?perPage=100")).json()).data;
const recent = await gql(`query($f:String!){ transactions(last:30, filter:{function:$f}){ nodes { sender { address } } } }`, { f: "0xc63078660d7e3ed001e565b8bd7e2e6eb7313ef809051165cda901621e1db842::user" });
const users = [...new Set<string>([...positions.map((p) => p.owner), ...(recent?.transactions?.nodes ?? []).map((n: any) => n.sender.address)])];
const held = new Map<string, { usdc: bigint; hbtc: bigint; shares: bigint }>();
await Promise.all(users.map(async (u) => held.set(u, { usdc: await balance(u, USDC), hbtc: await balance(u, HBTC), shares: await balance(u, `0xc63078660d7e3ed001e565b8bd7e2e6eb7313ef809051165cda901621e1db842${FUSDC_SUFFIX}`) })));
const find = (f: (h: { usdc: bigint; hbtc: bigint; shares: bigint }, u: string) => boolean) => users.find((u) => f(held.get(u)!, u));

console.log("read");
await check("markets and a live position match Fluid's own figures", async () => {
  assert.equal(lend.asset.symbol, "USDC");
  assert.equal(vault.collateral.symbol, "hBTC");
  assert.ok(vault.maxLtv < vault.liquidationThreshold && vault.liquidationThreshold < 100);
  const p = positions.find((x) => Number(x.borrow) > 0);
  const mine = (await fluid.positions(p.owner, SUI)).borrow.find((b: any) => b.positionId === p.positionObjectId);
  assert.ok(Math.abs(mine.ltv - Number(p.ratio) * 100) < 0.5, `ltv ${mine.ltv} vs ${p.ratio}`);
  assert.ok(Math.abs(mine.healthFactor - Number(p.healthFactor)) < 0.02, `hf ${mine.healthFactor} vs ${p.healthFactor}`);
});

console.log("lend");
await check("lend 5 USDC: 5 USDC leaves, fUSDC arrives", async () => {
  const u = find((h) => h.usdc >= 5_000_000n);
  if (!u) return "skip";
  const a = await ok(await fluid.lend({ chainId: SUI, asset: "USDC", amount: "5", user: u as any }), u);
  assert.equal(change(a, u, "::usdc::USDC"), -5_000_000n);
  const got = change(a, u, FUSDC_SUFFIX);
  assert.ok(got > 4_900_000n && got <= 5_000_000n, `shares ${got}`);
});
await check("withdraw 1 USDC, and withdraw everything", async () => {
  const u = find((h) => h.shares >= 2_000_000n);
  if (!u) return "skip";
  const a = await ok(await fluid.withdraw({ chainId: SUI, asset: "USDC", amount: "1", user: u as any }), u);
  assert.equal(change(a, u, "::usdc::USDC"), 1_000_000n);
  const all = await ok(await fluid.withdraw({ chainId: SUI, asset: "USDC", amount: "max", user: u as any }), u);
  assert.equal(change(all, u, FUSDC_SUFFIX), -held.get(u)!.shares, "all shares burned");
  const out = change(all, u, "::usdc::USDC");
  assert.ok(Math.abs(Number(out) - Number(all.preview.withdraw.raw)) <= Number(out) / 1e5, "received what the preview said");
});
await check("lending more than the user holds is refused", async () => {
  await expectError("insufficient_balance", () => fluid.lend({ chainId: SUI, asset: "USDC", amount: "999999999", user: users[0] as any }));
  await expectError("market_not_found", () => fluid.lend({ chainId: SUI, asset: "WETH", amount: "1", user: users[0] as any }));
});

await check("the verifier rejects a Sui action that pays someone else or calls outside Fluid", async () => {
  const u = find((h) => h.shares >= 2_000_000n);
  if (!u) return "skip";
  const a = await fluid.withdraw({ chainId: SUI, asset: "USDC", amount: "1", user: u as any });
  const base = { signer, user: u as `0x${string}`, allowedContracts: [] };
  await verifyAction(a, base);
  await assert.rejects(verifyAction(a, { ...base, user: users.find((x) => x !== u) as any }), /sent from/);
  await assert.rejects(verifyAction(a, { ...base, suiPackages: [] }), /never does/);
  await assert.rejects(verifyAction(a, { ...base, signer: "0x000000000000000000000000000000000000dEaD" }), /signed by/);
  const other = await fluid.withdraw({ chainId: SUI, asset: "USDC", amount: "1", user: u as any, receiver: users.find((x) => x !== u) as any });
  await assert.rejects(verifyAction(other, base), /pays/);
});

console.log("borrow");
const withBtc = find((h) => h.hbtc >= 10_000n);
await check("open: deposit 0.0001 hBTC and borrow 2 USDC, fee taken in the same transaction", async () => {
  if (!withBtc) return "skip";
  const a = await ok(await fluid.openPosition({ chainId: SUI, user: withBtc as any, collateral: "hBTC", debt: "USDC", collateralAmount: "0.0001", borrowAmount: "2" }), withBtc);
  assert.equal(change(a, withBtc, "::btc::BTC"), -10_000n);
  const fee = BigInt(a.preview.fee?.raw ?? 0);
  assert.equal(change(a, withBtc, "::usdc::USDC"), 2_000_000n - fee);
  if (a.preview.fee) {
    assert.equal(fee, 2_000n, "0.1% of 2 USDC");
    assert.equal(change(a, a.preview.fee.recipient, "::usdc::USDC"), fee, "integrator received the fee");
  }
  assert.match(a.preview.positionId, /^0x[0-9a-f]{64}$/, "new position id predicted");
  assert.ok(a.preview.ltv.after > 0 && a.preview.ltv.after < vault.maxLtv);
});
await check("open with collateral only, then the guardrails", async () => {
  if (!withBtc) return "skip";
  await ok(await fluid.openPosition({ chainId: SUI, user: withBtc as any, market: vault.market, collateralAmount: "0.0001" }), withBtc);
  await expectError("exceeds_max_ltv", () => fluid.openPosition({ chainId: SUI, user: withBtc as any, collateral: "hBTC", debt: "USDC", collateralAmount: "0.0001", borrowAmount: "4.5" }));
  await expectError("insufficient_balance", () => fluid.openPosition({ chainId: SUI, user: withBtc as any, collateral: "hBTC", debt: "USDC", collateralAmount: "50" }));
});

const live = positions.filter((p) => Number(p.borrow) > 0 && !p.isLiquidated);
const safe = live.find((p) => Number(p.ratio) < 0.6 && Number(p.supply) > 200_000);
await check("borrow more and withdraw collateral on an existing position", async () => {
  if (!safe) return "skip";
  const u = safe.owner;
  const b = await ok(await fluid.borrow({ chainId: SUI, user: u, positionId: safe.positionObjectId, amount: "1" }), u);
  const fee = BigInt(b.preview.fee?.raw ?? 0);
  assert.equal(change(b, u, "::usdc::USDC"), 1_000_000n - fee);
  const w = await ok(await fluid.withdrawCollateral({ chainId: SUI, user: u, positionId: safe.positionObjectId, amount: "0.00001" }), u);
  assert.equal(change(w, u, "::btc::BTC"), 1_000n);
  await expectError("exceeds_max_ltv", () => fluid.borrow({ chainId: SUI, user: u, positionId: safe.positionObjectId, amount: "1000000" }));
  await expectError("not_position_owner", () => fluid.borrow({ chainId: SUI, user: users.find((x) => x !== u) as any, positionId: safe.positionObjectId, amount: "1" }));
});
await check("repay part of a loan", async () => {
  const p = live.find((x) => held.get(x.owner)!.usdc > 1_000_000n && Number(x.borrow) > 3_000_000);
  if (!p) return "skip";
  const a = await ok(await fluid.repay({ chainId: SUI, user: p.owner, positionId: p.positionObjectId, amount: "1" }), p.owner);
  const paid = -change(a, p.owner, "::usdc::USDC");
  assert.ok(paid === 1_000_000n || paid === 1_000_001n, `paid ${paid}`); // the vault rounds repayments up by one unit
  assert.ok(a.preview.ltv.after < a.preview.ltv.before);
});
await check("repay everything and close in one transaction", async () => {
  const p = live.find((x) => held.get(x.owner)!.usdc > (BigInt(x.borrow) * 1002n) / 1000n);
  if (!p) return "skip";
  const a = await ok(await fluid.closePosition({ chainId: SUI, user: p.owner, positionId: p.positionObjectId }), p.owner);
  const paid = -change(a, p.owner, "::usdc::USDC");
  assert.ok(paid >= BigInt(p.borrow) && paid <= (BigInt(p.borrow) * 1002n) / 1000n, `paid ${paid} for debt ${p.borrow}`);
  assert.ok(change(a, p.owner, "::btc::BTC") >= BigInt(p.supply) - 2n, "all collateral back");
});
await check("add collateral to an existing position", async () => {
  const p = positions.find((x) => held.get(x.owner)!.hbtc >= 1_000n);
  if (!p) return "skip";
  const a = await ok(await fluid.addCollateral({ chainId: SUI, user: p.owner, positionId: p.positionObjectId, amount: "0.00001" }), p.owner);
  assert.equal(change(a, p.owner, "::btc::BTC"), -1_000n);
});

console.log(`\n${passed} checks passed${skipped ? `, ${skipped} skipped` : ""}`);
