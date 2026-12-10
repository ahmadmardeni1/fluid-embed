// Fluid Embed console. No build step, no dependencies: the API hands back unsigned
// transactions and the browser wallet signs them.

const app = document.getElementById("app");
// the console also runs under a path prefix (example.com/some/path/): every URL is built from where the page lives
const BASE = new URL(".", location.href).pathname;
const S = { config: null, account: null, provider: null, vaults: [], draft: { fee: 10, mgmt: 0, exit: 0, active: "fee", name: "", symbol: "", recipient: "" }, pick: {}, mode: "lend", me: null, apiKey: null, activity: {} };

/* ------------------------------ helpers ------------------------------ */

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
/** Cut, never round up: a balance must not read as more than it is. */
const floorTo = (v, dp) => Math.floor(Number(v) * 10 ** dp + 1e-9) / 10 ** dp;
/**
 * Amounts. With `dp` it is a plain fixed format. Without it the amount is shown as it is, up to six decimals,
 * with digits cut rather than rounded: 9,528.349999 / 8,000.00 / 0.998451.
 */
function num(v, dp) {
  v = Number(v);
  if (dp !== undefined) return v.toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp });
  return floorTo(v, 6).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 });
}
const usd = (v, dp = 2) => `$${num(floorTo(v, dp), dp)}`;
const usdS = (v) => (v > 0 && v < 0.005 ? "<$0.01" : usd(v));
const big = (v) => (v >= 1e9 ? `$${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `$${(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(1)}K` : usd(v));
const compact = (v) => (v >= 1e6 ? `${+(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `${+(v / 1e3).toFixed(1)}K` : num(v, 0));
const pct = (v) => `${Number(v).toLocaleString("en-US", { maximumFractionDigits: 2 })}%`;
const hex = (v) => `0x${BigInt(v).toString(16)}`;
const tokenIcon = (sym) => `<img src="${BASE}assets/token-${esc(sym.toLowerCase())}.png" alt="">`;
const chainIcon = (c) => `<img src="${BASE}assets/chain-${c.chainId}.${c.chainId === 784 ? "png" : "svg"}" alt="">`;

const ICON = {
  copy: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="5.5" y="5.5" width="8" height="8" rx="1.8"/><path d="M10.5 3.2v-.2A1.5 1.5 0 0 0 9 1.5H3A1.5 1.5 0 0 0 1.5 3v6A1.5 1.5 0 0 0 3 10.5h.2"/></svg>`,
  out: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3H3.5A1.5 1.5 0 0 0 2 4.5v8A1.5 1.5 0 0 0 3.5 14h8a1.5 1.5 0 0 0 1.5-1.5V10M9 2h5v5M14 2 7.5 8.5"/></svg>`,
  down: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M11.5 4.5l-7 7M4.5 6v5.5H10"/></svg>`,
  up: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 11.5l7-7M6 4.5h5.5V10"/></svg>`,
  fee: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M12 4 4 12"/><circle cx="4.8" cy="4.8" r="1.6"/><circle cx="11.2" cy="11.2" r="1.6"/></svg>`,
  spark: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2v3M8 11v3M2 8h3M11 8h3"/></svg>`,
  check: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m3.5 8.5 3 3 6-7"/></svg>`,
  warn: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2.2 14.3 13H1.7L8 2.2ZM8 6.5v3M8 11.3v.2"/></svg>`,
  bolt: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 1.5 3 9h4.5L7 14.5 13 7H8.5L9 1.5Z"/></svg>`,
};

async function api(path, body) {
  const res = await fetch(`${BASE}v1/console${path}`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json?.error?.message ?? `Request failed (${res.status})`);
  return json;
}

/** Clipboard that also works on plain http, where navigator.clipboard does not exist. */
async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const t = Object.assign(document.createElement("textarea"), { value: text });
    t.style.cssText = "position:fixed;opacity:0";
    document.body.append(t);
    t.select();
    document.execCommand("copy");
    t.remove();
  }
}

let toastTimer;
function toast(message, isError = false) {
  const t = document.getElementById("toast");
  t.textContent = message;
  t.className = `toast${isError ? " err" : ""}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), isError ? 9000 : 4000);
}
const explain = (e) => (e?.code === 4001 || /user rejected|denied/i.test(e?.message ?? "") ? "Cancelled in the wallet." : (e?.shortMessage ?? e?.message ?? "Something went wrong."));

function ago(seconds) {
  const d = Math.max(0, Date.now() / 1000 - seconds);
  if (d < 90) return "Just now";
  if (d < 3600) return `${Math.round(d / 60)} min ago`;
  if (d < 86400 * 2) return `${Math.round(d / 3600)} h ago`;
  return new Date(seconds * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

/** Every vault on the factory. The connected wallet's own come first. */
async function loadVaults() {
  S.vaults = (await api("/vaults")).vaults;
}
const mine = (v) => same(v.owner, S.account);

/* ------------------------------ wallet ------------------------------ */

const announced = [];
window.addEventListener("eip6963:announceProvider", (e) => announced.push(e.detail));
window.dispatchEvent(new Event("eip6963:requestProvider"));

async function connect(silent = false) {
  const provider = announced[0]?.provider ?? window.ethereum;
  if (!provider) {
    if (!silent) toast("No wallet found in this browser. Install MetaMask or Rabby, then reload.", true);
    return;
  }
  try {
    const accounts = await provider.request({ method: silent ? "eth_accounts" : "eth_requestAccounts" });
    if (!accounts?.length) return;
    S.provider = provider;
    if (!S.listening) {
      provider.on?.("accountsChanged", (a) => setAccount(a[0] ?? null));
      S.listening = true;
    }
    await setAccount(accounts[0]);
  } catch (e) {
    if (!silent) toast(explain(e), true);
  }
}

async function setAccount(account) {
  S.account = account;
  S.apiKey = null;
  account ? localStorage.setItem("fe:connected", "1") : localStorage.removeItem("fe:connected");
  await loadVaults();
  route();
}

async function ensureChain(chainId) {
  const current = await S.provider.request({ method: "eth_chainId" });
  if (Number(current) !== chainId) await S.provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex(chainId) }] });
}

async function waitFor(hash) {
  for (let i = 0; i < 240; i++) {
    const r = await S.provider.request({ method: "eth_getTransactionReceipt", params: [hash] }).catch(() => null);
    if (r) {
      if (Number(r.status) !== 1) throw new Error("The transaction failed on-chain.");
      return r;
    }
    await new Promise((ok) => setTimeout(ok, 1500));
  }
  throw new Error("Still not confirmed. Check your wallet's activity.");
}

const CALLS = {
  "0x095ea7b3": "approve", "0x6e553f65": "deposit", "0x94bf804d": "deposit", "0xb460af94": "withdraw", "0xba087652": "withdraw",
  "0x534c6bcb": "admin", "0xe74b981b": "admin", "0x17629d1a": "create", "0xf878369e": "cap",
};

/**
 * Last check before the wallet opens. Whatever the API returned, a transaction is only passed on if it is one of
 * the few calls this console makes, goes to the contract we expect, and moves funds to the connected wallet only.
 * `allow` comes from data loaded earlier (the vault list, the config), not from the response being checked.
 */
function guard(action, allow) {
  const word = (data, i) => data.slice(10 + 64 * i, 10 + 64 * (i + 1));
  const arg = (data, i) => `0x${word(data, i).slice(24)}`;
  for (const tx of action.transactions) {
    const stop = (why) => {
      throw new Error(`Blocked before signing: ${why}. Nothing was sent.`);
    };
    const call = CALLS[tx.data?.slice(0, 10)];
    if (!call) stop("the transaction is not one this console makes");
    if (!same(tx.from, S.account)) stop("it is not from your wallet");
    if (tx.chainId !== allow.chainId) stop("it is for another chain");
    if (BigInt(tx.value ?? 0) !== 0n) stop("it sends ETH");
    if (call === "approve") {
      if (!same(tx.to, allow.token)) stop("it approves an unexpected token");
      if (!same(arg(tx.data, 0), allow.vault)) stop("it approves an unexpected spender");
      if (allow.maxRaw !== undefined && BigInt(`0x${word(tx.data, 1)}`) > allow.maxRaw) stop("it approves more than you entered");
    } else if (call === "create" || call === "cap") {
      if (!same(tx.to, allow.factory)) stop("it does not go to the vault factory");
      if (call === "create" && !same(arg(tx.data, 1), S.account)) stop("the vault would not be owned by your wallet");
    } else {
      if (!same(tx.to, allow.vault)) stop("it does not go to this vault");
      if (call === "deposit" && !same(arg(tx.data, 1), S.account)) stop("the position would not be credited to your wallet");
      if (call === "withdraw" && !(same(arg(tx.data, 1), S.account) && same(arg(tx.data, 2), S.account))) stop("funds would not return to your wallet");
    }
  }
}
/** "12.5" with 6 decimals -> 12500000n, without floating point. */
const toRaw = (amount, decimals) => {
  const [whole, frac = ""] = String(amount).split(".");
  return BigInt(whole + frac.padEnd(decimals, "0").slice(0, decimals));
};
const allowFor = (v, extra = {}) => ({ chainId: v.chainId, vault: v.vault, token: v.asset.address, ...extra });

/** Sign and send what the API prepared, one transaction at a time. */
async function run(action, say, allow) {
  if (action.simulation?.status === "reverted") throw new Error(action.warnings?.[0] ?? `This would fail: ${action.simulation.error}`);
  guard(action, allow);
  await ensureChain(action.transactions[0].chainId);
  const n = action.transactions.length;
  for (const [i, tx] of action.transactions.entries()) {
    say(`${n > 1 ? `Step ${i + 1} of ${n}. ` : ""}Confirm in your wallet: ${tx.description}`);
    const hash = await S.provider.request({ method: "eth_sendTransaction", params: [{ from: tx.from, to: tx.to, data: tx.data, value: hex(tx.value), ...(tx.gasLimit ? { gas: hex(tx.gasLimit) } : {}) }] });
    say("Waiting for the network to confirm");
    await waitFor(hash);
  }
}

/** Wrap a button action: disable while busy, show progress next to it, surface errors. */
async function busy(button, statusEl, fn) {
  button.disabled = true;
  button.classList.add("working");
  // while something is in flight the message gets a spinner; an error or the end removes it
  const say = (m, err) => {
    if (statusEl) {
      statusEl.textContent = m;
      statusEl.className = `status${err ? " err" : m ? " busy" : ""}`;
    }
  };
  try {
    await fn(say);
    say("");
  } catch (e) {
    say(explain(e), true);
  } finally {
    if (document.body.contains(button)) {
      button.disabled = false;
      button.classList.remove("working");
    }
  }
}

/* ------------------------------ shell ------------------------------ */

function renderChrome(active) {
  document.getElementById("wallet").innerHTML = S.account
    ? `<button class="btn wallet" data-act="disconnect" title="Disconnect"><i></i>${short(S.account)}</button>`
    : `<button class="btn blue" data-act="connect">Connect</button>`;
  document.getElementById("nav").innerHTML = [
    ["vaults", "#/", "Vaults"],
    ["new", "#/new", "Create"],
    ["docs", `${BASE}docs`, "API"],
  ]
    .map(([id, href, label]) => `<a href="${href}" ${id === active ? 'aria-current="page"' : ""} ${id === "docs" ? 'target="_blank" rel="noopener"' : ""}>${label}</a>`)
    .join("");
}

function notice() {
  const chain = liveChain();
  if (chain.live) return "";
  return `<div class="notice"><span class="dot">${ICON.warn}</span><div><b>Not live yet<span>Setup</span></b><p>Vaults open here once the current contracts are deployed on ${esc(chain.name)}.</p></div></div>`;
}

/* ------------------------------ yield split ------------------------------ */

function split({ share, rows, empty }) {
  const s = Math.min(1, Math.max(0, share));
  return `<figure class="split${empty ? " is-empty" : ""}">
    <div class="split-track" role="img" aria-label="${esc(rows.map((r) => `${r.label} ${r.value}`).join(", "))}"><i class="u" style="flex-grow:${(1 - s).toFixed(4)}"></i><i class="y" style="flex-grow:${s.toFixed(4)}"></i></div>
    <dl class="legend">${rows.map((r, i) => `<div class="${i ? "y" : "u"}"><dt>${esc(r.label)}</dt><dd>${r.value}${r.note ? `<small>${esc(r.note)}</small>` : ""}</dd></div>`).join("")}</dl>
  </figure>`;
}

/* ------------------------------ create ------------------------------ */

function liveChain() {
  return S.config.chains.find((c) => c.offered);
}

/** The three fees a vault can charge. Limits match the contract's hard caps. */
const FEES = [
  { key: "fee", label: "Performance", unit: "of the yield", max: 50, step: 0.5 },
  { key: "mgmt", label: "Management", unit: "of assets per year", max: 5, step: 0.05 },
  { key: "exit", label: "Withdrawal", unit: "of each withdrawal", max: 1, step: 0.05 },
];
const feesOf = (v) => ({ fee: v.performanceFeeBps / 100, mgmt: v.managementFeeBps / 100, exit: v.withdrawalFeeBps / 100 });

/** Three tabs that each show their value, and one slider for the selected fee. `vals` is { fee, mgmt, exit } in percent. */
function feesControl(id, vals, active = "fee") {
  const f = FEES.find((x) => x.key === active);
  return `<div class="fees" id="${id}" data-active="${active}">
    <div class="feetabs" role="tablist">${FEES.map((x) => `<button type="button" role="tab" data-fee="${x.key}" aria-selected="${x.key === active}"><span>${x.label}</span><b>${pct(vals[x.key])}</b></button>`).join("")}</div>
    <div class="fee-big"><output>${pct(vals[active])}</output><span>${f.unit}</span></div>
    <input type="range" min="0" max="${f.max}" step="${f.step}" value="${vals[active]}" style="--p:${(vals[active] / f.max) * 100}%" aria-label="${f.label} fee">
  </div>`;
}

function bindFees(id, vals, onChange) {
  const box = document.getElementById(id);
  if (!box) return;
  const input = box.querySelector("input"), out = box.querySelector("output"), unit = box.querySelector(".fee-big span");
  const paint = () => {
    const f = FEES.find((x) => x.key === box.dataset.active);
    input.max = f.max;
    input.step = f.step;
    input.value = vals[f.key];
    input.style.setProperty("--p", `${(vals[f.key] / f.max) * 100}%`);
    input.setAttribute("aria-label", `${f.label} fee`);
    out.textContent = pct(vals[f.key]);
    unit.textContent = f.unit;
    for (const b of box.querySelectorAll("[data-fee]")) {
      b.setAttribute("aria-selected", String(b.dataset.fee === f.key));
      b.querySelector("b").textContent = pct(vals[b.dataset.fee]);
    }
  };
  for (const b of box.querySelectorAll("[data-fee]"))
    b.addEventListener("click", () => {
      box.dataset.active = b.dataset.fee;
      paint();
      onChange(vals, box.dataset.active);
    });
  input.addEventListener("input", () => {
    vals[box.dataset.active] = Number(input.value);
    paint();
    onChange(vals, box.dataset.active);
  });
}

/** Who earns what with these fees, as APR on the amount lent. */
function feeCard(asset) {
  const d = S.draft;
  const net = Math.max(0, asset.rate * (1 - d.fee / 100) - d.mgmt);
  return `<dl class="earn">
    <div><dt>Your users earn</dt><dd>${pct(net)}<i>APR</i></dd></div>
    <div><dt>You earn</dt><dd>${pct(Math.min(asset.rate, (asset.rate * d.fee) / 100 + d.mgmt))}<i>APR</i></dd></div>
  </dl>
  ${d.exit ? `<dl class="earn-extra"><dt>You also earn</dt><dd>${pct(d.exit)} <span>of withdrawals</span></dd></dl>` : ""}`;
}

/** What is selected on the create page. Anything can be picked; only live pairs can be created. */
function picked() {
  const chain = S.config.chains.find((c) => c.chainId === S.pick.chainId) ?? liveChain();
  const asset = chain.assets.find((a) => a.symbol === S.pick.symbol) ?? chain.assets.find((a) => a.offered) ?? chain.assets.find((a) => a.symbol === "USDC") ?? chain.assets[0];
  return { chain, asset, ready: !!(chain.live && asset?.live) };
}

function viewCreate() {
  renderChrome("new");
  const { chain, asset, ready } = picked();
  const d = S.draft;
  const sym = asset ? esc(asset.symbol) : "";
  const cta = !asset
    ? ""
    : ready
      ? S.account
        ? [`<button class="btn blue big" data-act="create">${ICON.bolt}Create vault</button>`, ""]
        : [`<button class="btn blue big" data-act="connect">${ICON.bolt}Connect wallet</button>`, ""]
      : asset.offered && !chain.live
        ? [`<a class="btn blue big" href="#/setup">Finish setup</a>`, `Contracts are not deployed on ${esc(chain.name)} yet.`]
        : [`<button class="btn big" disabled>Coming soon</button>`, `${sym} on ${esc(chain.name)} is not open yet.`];
  app.innerHTML = `${notice()}
    <section class="hero">
      <h1>Launch your vault</h1>
      <p class="sub">Offer Fluid lending inside your product and keep a share of the yield. Your users lend through your vault, the split happens on-chain.</p>
      ${
        asset
          ? `<dl class="hero-stats">
        <div><dt>${sym} lent on Fluid</dt><dd>${big(asset.totalLent.usd)}</dd></div>
        <div><dt>Lending APR today</dt><dd>${pct(asset.rate)}</dd></div>
        <div><dt>Time to launch</dt><dd>1 transaction</dd></div>
      </dl>`
          : ""
      }
    </section>

    <div class="create">
      <div class="stack">
        <section class="panel"><div class="body">
          <div class="step-title"><h3>Chain</h3></div>
          <div class="chains">${S.config.chains.map((c) => `<button class="pick${c.offered ? "" : " soon"}" data-chain="${c.chainId}" aria-pressed="${c.chainId === chain.chainId}">${chainIcon(c)}${esc(c.name)}${c.offered ? "" : `<span class="tag">Soon</span>`}</button>`).join("")}</div>
        </div></section>

        <section class="panel"><div class="body">
          <div class="step-title"><h3>Asset your users lend</h3></div>
          ${
            asset
              ? `<div class="assets">${chain.assets
                  .map((a) => {
                    const open = a.offered;
                    return `<button class="asset${open ? "" : " soon"}" data-asset="${esc(a.symbol)}" aria-pressed="${a.symbol === asset.symbol}">
                <span class="row">${tokenIcon(a.symbol)}${open ? "" : `<span class="tag">Soon</span>`}</span>
                <b>${esc(a.symbol)}</b>
                <dl><dt>Net APR</dt><dd>${pct(a.rate)}</dd></dl>
              </button>`;
                  })
                  .join("")}</div>`
              : `<div class="blank">Markets on ${esc(chain.name)} could not be loaded.</div>`
          }
        </div></section>
      </div>

      ${
        asset
          ? `<aside class="panel"><div class="body">
        <h3>Your fees</h3>
        ${feesControl("fees", d, d.active)}
        <div id="fee-split">${feeCard(asset)}</div>
        <div class="hr"></div>
        <div class="fields">
          <label class="in">Vault name<input class="txt" id="name" maxlength="64" placeholder="Acme ${sym} Earn" value="${esc(d.name)}"></label>
          <label class="in">Token symbol<input class="txt" id="symbol" maxlength="16" placeholder="ac${sym}" value="${esc(d.symbol)}"></label>
          <label class="in wide">Fee wallet<input class="txt" id="recipient" placeholder="${S.account ? short(S.account) + " (connected wallet)" : "Defaults to your connected wallet"}" value="${esc(d.recipient)}" spellcheck="false"></label>
        </div>
        <div style="margin-top:28px">${cta[0]}<div class="status" id="create-status">${cta[1]}</div></div>
      </div></aside>`
          : ""
      }
    </div>`;

  for (const b of app.querySelectorAll("[data-chain]")) b.addEventListener("click", () => ((S.pick = { chainId: Number(b.dataset.chain) }), viewCreate()));
  for (const b of app.querySelectorAll("[data-asset]")) b.addEventListener("click", () => ((S.pick = { chainId: chain.chainId, symbol: b.dataset.asset }), viewCreate()));
  if (!asset) return;
  bindFees("fees", d, (_, active) => {
    d.active = active;
    document.getElementById("fee-split").innerHTML = feeCard(asset);
  });
  for (const id of ["name", "symbol", "recipient"]) document.getElementById(id).addEventListener("input", (e) => (d[id] = e.target.value));
}

async function createVault(button) {
  const { chain, asset, ready } = picked();
  if (!ready) return;
  const d = S.draft;
  await busy(button, document.getElementById("create-status"), async (say) => {
    const name = d.name.trim() || `${asset.symbol} Earn`;
    const symbol = d.symbol.trim() || `e${asset.symbol}`;
    const feeRecipient = d.recipient.trim() || undefined;
    if (feeRecipient && !/^0x[0-9a-fA-F]{40}$/.test(feeRecipient)) throw new Error("The fee wallet is not a valid address.");
    say("Preparing");
    const action = await api("/vaults", { chainId: chain.chainId, asset: asset.symbol, owner: S.account, feeRecipient, performanceFeeBps: Math.round(d.fee * 100), managementFeeBps: Math.round(d.mgmt * 100), withdrawalFeeBps: Math.round(d.exit * 100), name, symbol });
    await run(action, say, { chainId: chain.chainId, factory: chain.factory });
    await loadVaults();
    S.draft = { fee: 10, mgmt: 0, exit: 0, active: "fee", name: "", symbol: "", recipient: "" };
    S.pick = {};
    toast(`${name} is live.`);
    location.hash = `#/vault/${action.preview.vault}`;
  });
}

/* ------------------------------ vault ------------------------------ */

const TABS = [
  ["overview", "Overview"],
  ["activity", "Activity"],
  ["settings", "Settings"],
  ["integrate", "Integrate"],
];

async function viewVault(address, tab = "overview") {
  const v = S.vaults.find((x) => same(x.vault, address));
  if (!v) return (location.hash = "#/");
  renderChrome("vaults");
  if (!same(S.current?.vault, v.vault)) S.mode = "lend"; // a newly opened vault starts on Lend
  S.current = v;
  const chain = S.config.chains.find((c) => c.chainId === v.chainId);
  const sym = v.asset.symbol;
  const isRecipient = same(v.feeRecipient, S.account);
  const isOwner = mine(v);
  const tabs = TABS.filter(([id]) => isOwner || id === "overview" || id === "activity");
  if (!tabs.some(([id]) => id === tab)) tab = "overview";

  app.innerHTML = `${notice()}
    <section class="hero">
      <h1>${esc(v.name)}</h1>
      <div class="chips">
        <span class="chip">${chainIcon(chain)}${esc(chain.name)}</span>
        <span class="chip">${tokenIcon(sym)}${esc(sym)}</span>
        <button class="chip plain" data-copy="${v.vault}" title="Copy the vault address">${short(v.vault)}${ICON.copy}</button>
        ${chain.explorer ? `<a class="chip plain" href="${chain.explorer}/address/${v.vault}" target="_blank" rel="noopener">Etherscan${ICON.out}</a>` : ""}
      </div>
      <dl class="hero-stats">
        <div><dt>Total lent</dt><dd>${usd(v.deployed.usd)}<small>${num(v.deployed.amount)} ${esc(sym)}</small></dd></div>
        <div><dt>Net APR for users</dt><dd>${pct(v.netRate)}<small>after fees</small></dd></div>
        <div><dt>Fees earned</dt><dd>${usdS(v.fees.usd)}<small>${num(v.fees.amount)} ${esc(sym)}</small></dd></div>
      </dl>
    </section>

    <dl class="panel strip">
      <div><dt>Depositors</dt><dd>${v.users}</dd></div>
      <div><dt>Yield paid to users</dt><dd>${usdS(v.userYield.usd)}</dd></div>
      <div><dt>${isRecipient ? "Ready to collect" : "Uncollected fees"}</dt><dd>${usdS(v.feesUnclaimed.usd)}${isRecipient ? `<button class="btn blue small" data-act="collect" ${Number(v.feesUnclaimed.amount) > 0 ? "" : "disabled"}>Collect</button>` : `<small>to ${short(v.feeRecipient)}</small>`}</dd></div>
      <div class="feecell"><dt>${isOwner ? "Your fees" : "Fees"}</dt><dd>${FEES.map((f) => `<span><b>${pct(feesOf(v)[f.key])}</b><small>${f.label}</small></span>`).join("")}</dd></div>
    </dl>
    <div class="status" id="collect-status" style="text-align:center"></div>

    <nav class="tabs" aria-label="Vault sections"><div>${tabs.map(([id, label]) => `<a href="#/vault/${v.vault}/${id}" aria-selected="${id === tab}">${label}</a>`).join("")}</div></nav>
    <div id="tab"></div>`;

  ({ overview: tabOverview, activity: tabActivity, settings: tabSettings, integrate: tabIntegrate })[tab]?.(v, chain);
}

async function activityOf(v) {
  const key = `${v.chainId}:${v.vault}`;
  S.activity[key] ??= api(`/vaults/${v.vault}/activity?chainId=${v.chainId}`).catch((e) => {
    delete S.activity[key];
    throw e;
  });
  return S.activity[key];
}

const isOwnerLabel = (v, yes, no) => (mine(v) ? yes : no);

function tabOverview(v, chain) {
  const sym = v.asset.symbol;
  const gross = Number(v.grossYield.amount);
  const exitFees = Number(v.withdrawalFees.amount);
  const fees = Math.max(0, Number(v.fees.amount) - exitFees); // taken from yield
  const feesUsd = Math.max(0, v.fees.usd - v.withdrawalFees.usd);
  const el = document.getElementById("tab");
  el.innerHTML = `<div class="grid-2">
    <div class="stack">
      <section class="panel">
        <header><h3>${esc(sym)} lent through this vault</h3><span class="dim" id="chart-range"></span></header>
        <div class="body"><div class="chart" id="chart"><div class="blank">Loading</div></div></div>
      </section>
      <section class="panel table" id="recent" hidden></section>
    </div>
    <div class="stack">
      <section class="panel"><div class="body">
        <h3 style="margin-bottom:16px">Yield split to date</h3>
        ${split({
          empty: gross === 0,
          share: gross ? fees / gross : v.performanceFeeBps / 10000,
          rows: [
            { label: isOwnerLabel(v, "Paid to your users", "Paid to users"), value: usdS(v.userYield.usd), note: gross ? pct(((gross - fees) / gross) * 100) : "" },
            { label: isOwnerLabel(v, "Earned by you", "Earned by the owner"), value: usdS(feesUsd), note: gross ? pct((fees / gross) * 100) : "" },
          ],
        })}
        ${exitFees > 0 ? `<dl class="kv" style="margin-top:14px"><div><dt>Withdrawal fees earned</dt><dd>${usdS(v.withdrawalFees.usd)}</dd></div></dl>` : ""}
      </div></section>
      <section class="panel"><div class="body">
        <h3>${mine(v) ? "Test the vault" : "Lend through this vault"}</h3>
        ${S.account ? "" : `<p class="muted" style="margin-top:4px">Connect a wallet to lend.</p>`}
        <dl class="kv" id="me" style="margin-top:16px"></dl>
        <div class="seg" role="tablist" style="margin-top:18px">${["lend", "withdraw"].map((m) => `<button role="tab" data-mode="${m}" aria-selected="${S.mode === m}">${m === "lend" ? "Lend" : "Withdraw"}</button>`).join("")}</div>
        <div class="amount"><input class="txt" id="amount" inputmode="decimal" placeholder="Amount in ${esc(sym)}" aria-label="Amount"><button type="button" class="max" id="max">Max</button></div>
        <button class="btn blue" id="go" data-act="${S.mode}" style="width:100%;margin-top:10px">${S.mode === "lend" ? "Lend" : "Withdraw"}</button>
        ${v.withdrawalFeeBps && !same(S.account, v.feeRecipient) ? `<p class="dim" style="margin-top:10px;font-size:12px">Withdrawals pay a ${pct(v.withdrawalFeeBps / 100)} fee, taken from the position on top of the amount.</p>` : ""}
        <div class="status" id="try-status"></div>
      </div></section>
    </div>
  </div>`;
  // Lend or withdraw, any amount. Max fills the wallet balance or the whole position.
  const amount = document.getElementById("amount");
  for (const b of el.querySelectorAll("[data-mode]"))
    b.addEventListener("click", () => {
      S.mode = b.dataset.mode;
      for (const x of el.querySelectorAll("[data-mode]")) x.setAttribute("aria-selected", String(x === b));
      const go = document.getElementById("go");
      go.dataset.act = S.mode;
      go.textContent = S.mode === "lend" ? "Lend" : "Withdraw";
      amount.value = "";
      delete amount.dataset.max;
    });
  amount.addEventListener("input", () => delete amount.dataset.max);
  document.getElementById("max").addEventListener("click", () => {
    if (!S.me) return S.account ? null : connect();
    amount.value = S.mode === "lend" ? S.me.wallet.amount : S.me.withdrawable.amount;
    amount.dataset.max = "1";
  });
  loadMe(v);
  activityOf(v)
    .then(({ events }) => {
      if (!same(S.current?.vault, v.vault) || !document.getElementById("chart")) return;
      drawChart(v, events);
      const rows = shown(events).slice(0, 5);
      const recent = document.getElementById("recent");
      recent.hidden = false;
      recent.innerHTML = `<header><h3>Recent activity</h3><a href="#/vault/${v.vault}/activity">View all</a></header><table><tbody>${activityRows(v, chain, rows)}</tbody></table>`;
    })
    .catch(() => (document.getElementById("chart").innerHTML = `<div class="blank">The chart could not be loaded.</div>`));
}

/** Area chart of the amount lent, built from the vault's own lend and withdraw events. */
function drawChart(v, events) {
  const box = document.getElementById("chart");
  const flows = events.filter((e) => e.type === "deposit" || e.type === "withdraw").sort((a, b) => a.time - b.time);
  if (!flows.length) {
    box.innerHTML = `<div class="blank"><b>No funds lent yet</b>Lend a small amount on the right, or send your first user through the API.</div>`;
    return;
  }
  const now = Math.max(Date.now() / 1000, flows.at(-1).time + 1);
  const pts = [];
  let bal = 0;
  for (const e of flows) {
    pts.push({ t: e.time, y: bal });
    bal = Math.max(0, bal + (e.type === "deposit" ? 1 : -1) * Number(e.amount.amount));
    pts.push({ t: e.time, y: bal });
  }
  pts.push({ t: now, y: Number(v.deployed.amount) });
  const t0 = pts[0].t - (now - pts[0].t) * 0.04;
  pts.unshift({ t: t0, y: 0 });

  const W = box.clientWidth || 600, H = 240, pad = { l: 48, r: 8, t: 12, b: 26 };
  const max = Math.max(...pts.map((p) => p.y)) * 1.15 || 1;
  const x = (t) => pad.l + ((t - t0) / (now - t0)) * (W - pad.l - pad.r);
  const y = (val) => pad.t + (1 - val / max) * (H - pad.t - pad.b);
  const line = pts.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.y).toFixed(1)}`).join("");
  // round gridlines (1, 2 or 5 times a power of ten), labelled with as many decimals as the step needs
  const rough = max / 1.15 / 2;
  const pow = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map((m) => m * pow).find((x) => x >= rough);
  const ticks = [step, step * 2].filter((t) => t <= max);
  const dp = step >= 1 ? 0 : Math.ceil(-Math.log10(step));
  const tickLabel = (t) => (t >= 1000 ? compact(t) : num(t, dp));
  const day = (t) => new Date(t * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  const span = now - t0;
  const label = (t) => (span < 2 * 86400 ? new Date(t * 1000).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }) : day(t));

  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Amount lent over time, now ${num(v.deployed.amount)} ${esc(v.asset.symbol)}">
      <defs><linearGradient id="fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#4a7bff" stop-opacity="0.28"/><stop offset="1" stop-color="#4a7bff" stop-opacity="0"/></linearGradient></defs>
      <g class="grid">${ticks.map((t) => `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y(t)}" y2="${y(t)}"/><text x="${pad.l - 10}" y="${y(t) + 4}" text-anchor="end">${tickLabel(t)}</text>`).join("")}<line x1="${pad.l}" x2="${W - pad.r}" y1="${y(0)}" y2="${y(0)}"/><text x="${pad.l - 10}" y="${y(0) + 4}" text-anchor="end">0</text></g>
      <path d="${line}L${x(now)},${y(0)}L${x(t0)},${y(0)}Z" fill="url(#fill)"/>
      <path d="${line}" fill="none" stroke="#4a7bff" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
      <circle cx="${x(now)}" cy="${y(pts.at(-1).y)}" r="4" fill="#4a7bff" stroke="#070b18" stroke-width="2"/>
      <text x="${pad.l}" y="${H - 6}">${label(pts[1].t)}</text><text x="${W - pad.r}" y="${H - 6}" text-anchor="end">Now</text>
      <line id="cross" y1="${pad.t}" y2="${y(0)}" stroke="rgba(255,255,255,.3)" stroke-dasharray="3 3" visibility="hidden"/>
      <circle id="dot" r="4" fill="#fff" stroke="#4a7bff" stroke-width="2" visibility="hidden"/>
      <rect x="${pad.l}" y="${pad.t}" width="${W - pad.l - pad.r}" height="${H - pad.t - pad.b}" fill="transparent" id="hit" tabindex="0" aria-label="Hover to read values"/>
    </svg><div class="tip" hidden><b></b><span></span></div>`;
  document.getElementById("chart-range").textContent = `Since ${day(pts[1].t)}`;

  const tip = box.querySelector(".tip"), cross = box.querySelector("#cross"), dot = box.querySelector("#dot"), hit = box.querySelector("#hit");
  const valueAt = (t) => {
    let val = 0;
    for (const p of pts) if (p.t <= t) val = p.y;
    return val;
  };
  const show = (clientX) => {
    const r = box.getBoundingClientRect();
    const px = Math.min(W - pad.r, Math.max(pad.l, ((clientX - r.left) / r.width) * W));
    const t = t0 + ((px - pad.l) / (W - pad.l - pad.r)) * (now - t0);
    const val = valueAt(t);
    cross.setAttribute("x1", px); cross.setAttribute("x2", px); cross.setAttribute("visibility", "visible");
    dot.setAttribute("cx", px); dot.setAttribute("cy", y(val)); dot.setAttribute("visibility", "visible");
    tip.hidden = false;
    tip.querySelector("b").textContent = `${num(val)} ${v.asset.symbol}`;
    tip.querySelector("span").textContent = t >= now - 1 ? "Now" : new Date(t * 1000).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
    tip.style.left = `${Math.min(r.width - 70, Math.max(70, (px / W) * r.width))}px`;
    tip.style.top = `${(y(val) / H) * r.height}px`;
  };
  const hide = () => { tip.hidden = true; cross.setAttribute("visibility", "hidden"); dot.setAttribute("visibility", "hidden"); };
  hit.addEventListener("pointermove", (e) => show(e.clientX));
  hit.addEventListener("pointerleave", hide);
  hit.addEventListener("focus", () => show(box.getBoundingClientRect().right));
  hit.addEventListener("blur", hide);
}

const WHAT = {
  deposit: ["in", ICON.down, "Lent"],
  withdraw: ["", ICON.up, "Withdrew"],
  fees: ["fee", ICON.fee, "Fee charged"],
  exitFee: ["fee", ICON.fee, "Withdrawal fee"],
  feesSet: ["", ICON.spark, "Fee changed"],
  created: ["", ICON.spark, "Vault created"],
};

function activityRows(v, chain, rows) {
  return rows
    .map((e) => {
      const [cls, icon, label] = WHAT[e.type];
      const detail = e.type === "feesSet" || e.type === "created" ? `Performance ${pct(e.performanceFeeBps / 100)}, management ${pct((e.managementFeeBps ?? 0) / 100)}, withdrawal ${pct((e.withdrawalFeeBps ?? 0) / 100)}` : "";
      const sign = e.type === "deposit" ? "+" : e.type === "withdraw" ? "−" : "";
      const link = chain.explorer ? `<a class="iconbtn" href="${chain.explorer}/tx/${e.tx}" target="_blank" rel="noopener" title="View transaction">${ICON.out}</a>` : "";
      return `<tr>
        <td><span class="what"><i class="${cls}">${icon}</i><span>${label}${detail ? `<small>${detail}</small>` : ""}</span></span></td>
        <td class="hide-s muted">${e.user ? short(e.user) : ""}</td>
        <td class="r">${e.amount ? `<span class="${e.type === "deposit" ? "pos" : ""}">${sign}${num(e.amount.amount)}</span> <span class="dim">${esc(v.asset.symbol)}</span>` : `<span class="dim">–</span>`}</td>
        <td class="r muted" title="${new Date(e.time * 1000).toLocaleString()}"><span class="when">${ago(e.time)}${link}</span></td>
      </tr>`;
    })
    .join("");
}
const shown = (events) => events.filter((e) => (e.type !== "fees" && e.type !== "exitFee") || Number(e.amount?.amount) >= 0.005);

function tabActivity(v, chain) {
  const el = document.getElementById("tab");
  el.innerHTML = `<section class="panel table"><div class="blank">Loading</div></section>`;
  activityOf(v)
    .then(({ events, incomplete }) => {
      if (!same(S.current?.vault, v.vault)) return;
      const rows = shown(events);
      el.innerHTML = rows.length
        ? `<section class="panel table"><table>
            <thead><tr><th>Event</th><th class="hide-s">Wallet</th><th class="r">Amount</th><th class="r">Time</th></tr></thead>
            <tbody>${activityRows(v, chain, rows)}</tbody>
          </table></section>${incomplete ? `<p class="dim" style="text-align:center;margin-top:12px">Older activity is not shown.</p>` : ""}`
        : `<section class="panel"><div class="blank"><b>Nothing yet</b>Activity shows up here as soon as someone lends through the vault.</div></section>`;
    })
    .catch((e) => (el.innerHTML = `<section class="panel"><div class="blank"><b>Activity could not be loaded</b>${esc(explain(e))}</div></section>`));
}

function tabSettings(v, chain) {
  const isOwner = same(v.owner, S.account);
  const copyBtn = (a) => `<button class="iconbtn" data-copy="${a}" title="Copy">${ICON.copy}</button>`;
  document.getElementById("tab").innerHTML = `<div class="grid-eq">
    <section class="panel"><div class="body">
      <h3>${isOwner ? "Your fee" : "Fees"}</h3>
      ${
        isOwner
          ? `${feesControl("edit-fees", feesOf(v))}
             <p class="muted" style="margin-top:20px">Yield earned up to now is settled at the current fees before new ones apply. Your fee wallet never pays the withdrawal fee.</p>
             <button class="btn blue" data-act="save-fee" disabled style="margin-top:16px">Save fees</button><div class="status" id="fee-status"></div>`
          : `<dl class="kv" style="margin-top:14px">${FEES.map((f) => `<div><dt>${f.label}</dt><dd>${pct(feesOf(v)[f.key])} <span class="dim">${f.unit}</span></dd></div>`).join("")}</dl><p class="dim" style="margin-top:12px">Only the owner can change them.</p>`
      }
    </div></section>
    <div class="stack">
      <section class="panel"><div class="body">
        <h3>Fee wallet</h3>
        <p class="muted" style="margin:4px 0 14px">Where your share of the yield accrues. Collect it at any time.</p>
        <div class="keybox"><span>${v.feeRecipient}</span>${copyBtn(v.feeRecipient)}</div>
        ${isOwner ? `<div class="inline" style="margin-top:10px"><input class="txt" id="new-recipient" placeholder="New wallet address" spellcheck="false" aria-label="New fee wallet"><button class="btn" data-act="save-recipient">Change</button></div><div class="status" id="recipient-status"></div>` : ""}
      </div></section>
      <section class="panel"><div class="body">
        <h3 style="margin-bottom:14px">Details</h3>
        <dl class="kv">
          <div><dt>Owner</dt><dd>${short(v.owner)}${copyBtn(v.owner)}</dd></div>
          <div><dt>Vault</dt><dd>${short(v.vault)}${copyBtn(v.vault)}</dd></div>
          <div><dt>Fluid market</dt><dd>${short(v.market)}${copyBtn(v.market)}</dd></div>
          <div><dt>Share token</dt><dd>${esc(v.symbol)}</dd></div>
          ${v.depositCap ? `<div><dt>Test cap</dt><dd>${num(v.depositCap.amount, 0)} ${esc(v.asset.symbol)}</dd></div>` : ""}
        </dl>
      </div></section>
    </div>
  </div>`;
  S.edit = feesOf(v);
  bindFees("edit-fees", S.edit, (vals) => {
    const now = feesOf(v);
    app.querySelector('[data-act="save-fee"]').disabled = FEES.every((f) => Math.round(vals[f.key] * 100) === Math.round(now[f.key] * 100));
  });
}

function snippet(v) {
  return `curl ${location.origin}${BASE}v1/lend/deposit \\
  -H "content-type: application/json" \\
  -d '{
    "chainId": ${v.chainId},
    "asset": "${v.asset.symbol}",
    "amount": "100",
    "user": "0xYourUsersWallet",
    "vault": "${v.vault}"
  }'`;
}

function tabIntegrate(v) {
  const copyBtn = (a) => `<button class="iconbtn" data-copy="${a}" title="Copy">${ICON.copy}</button>`;
  document.getElementById("tab").innerHTML = `<div class="grid-eq">
    <section class="panel"><div class="body">
      <h3>Lend 100 ${esc(v.asset.symbol)} for a user</h3>
      <p class="muted" style="margin:4px 0 14px">Pass your vault address in the request. No API key needed.</p>
      <pre id="snippet">${esc(snippet(v))}</pre>
      <a class="btn" href="${BASE}docs" target="_blank" rel="noopener" style="margin-top:16px">API reference${ICON.out}</a>
    </div></section>
    <section class="panel"><div class="body">
      <h3>Verifying a response</h3>
      <p class="muted" style="margin:4px 0 16px">Each response returns unsigned transactions for your user's wallet, with a signature. Recommended checks before signing:</p>
      <dl class="kv steps">
        <div><dt>1. Response signer</dt><dd>${short(S.config.signer)}${copyBtn(S.config.signer)}</dd></div>
        <div><dt>2. Approval spender is your vault</dt><dd>${short(v.vault)}${copyBtn(v.vault)}</dd></div>
        <div><dt>3. Deposit receiver is your user</dt></div>
        <div><dt>4. Amount matches your request</dt></div>
      </dl>
      <p class="dim" style="margin-top:16px">The SDK runs all four in one call: <code>verifyAction(action, { signer, user, allowedContracts: [vault] })</code>.</p>
    </div></section>
  </div>`;
}

async function loadMe(v) {
  const el = document.getElementById("me");
  S.me = null;
  if (!el || !S.account) return;
  try {
    const me = await api(`/vaults/${v.vault}/account/${S.account}?chainId=${v.chainId}`);
    if (!document.body.contains(el)) return;
    S.me = me;
    const sym = esc(v.asset.symbol);
    el.innerHTML = `<div><dt>Wallet balance</dt><dd>${num(me.wallet.amount)} ${sym}</dd></div>
      <div><dt>Your position</dt><dd>${num(me.lent.amount)} ${sym}</dd></div>
      <div><dt>Earned</dt><dd class="pos">${num(me.earned.amount)} ${sym}</dd></div>`;
  } catch {
    el.innerHTML = "";
  }
}

async function refreshVault() {
  S.activity = {};
  await loadVaults();
  route();
}

const vaultActions = {
  async collect(button) {
    const v = S.current;
    await busy(button, document.getElementById("collect-status"), async (say) => {
      const me = await api(`/vaults/${v.vault}/account/${S.account}?chainId=${v.chainId}`);
      // fee shares carry no principal; if this wallet also lent, take out only the fees
      const amount = Number(me.principal.raw) === 0 ? "max" : (Math.floor(Math.min(Number(me.earned.amount), Number(v.feesUnclaimed.amount)) * 1e6) / 1e6).toFixed(6);
      await run(await api(`/vaults/${v.vault}/withdraw`, { chainId: v.chainId, user: S.account, amount }), say, allowFor(v));
      toast("Fees collected.");
      await refreshVault();
    });
  },
  async "save-fee"(button) {
    const v = S.current;
    await busy(button, document.getElementById("fee-status"), async (say) => {
      const e = S.edit;
      await run(await api(`/vaults/${v.vault}/fees`, { chainId: v.chainId, owner: S.account, performanceFeeBps: Math.round(e.fee * 100), managementFeeBps: Math.round(e.mgmt * 100), withdrawalFeeBps: Math.round(e.exit * 100) }), say, allowFor(v));
      toast("Fees updated.");
      await refreshVault();
    });
  },
  async "save-recipient"(button) {
    const v = S.current;
    await busy(button, document.getElementById("recipient-status"), async (say) => {
      const feeRecipient = document.getElementById("new-recipient").value.trim();
      if (!/^0x[0-9a-fA-F]{40}$/.test(feeRecipient)) throw new Error("That is not a valid address.");
      await run(await api(`/vaults/${v.vault}/fee-recipient`, { chainId: v.chainId, owner: S.account, feeRecipient }), say, allowFor(v));
      toast("Fee wallet changed.");
      await refreshVault();
    });
  },
  async lend(button) {
    const v = S.current;
    await busy(button, document.getElementById("try-status"), async (say) => {
      const amount = document.getElementById("amount").value.trim().replace(",", ".");
      if (!/^\d+(\.\d+)?$/.test(amount) || Number(amount) <= 0) throw new Error("Enter an amount.");
      await run(await api(`/vaults/${v.vault}/deposit`, { chainId: v.chainId, user: S.account, amount }), say, allowFor(v, { maxRaw: toRaw(amount, v.asset.decimals) }));
      toast(`Lent ${amount} ${v.asset.symbol}.`);
      await refreshVault();
    });
  },
  async withdraw(button) {
    const v = S.current;
    await busy(button, document.getElementById("try-status"), async (say) => {
      const input = document.getElementById("amount");
      const typed = input.value.trim().replace(",", ".");
      if (!/^\d+(\.\d+)?$/.test(typed) || Number(typed) <= 0) throw new Error("Enter an amount.");
      // Max, or everything typed out, closes the position exactly instead of leaving dust behind
      const most = S.me ? Number(S.me.withdrawable.amount) : Infinity; // after the withdrawal fee, if there is one
      const all = input.dataset.max === "1" || Number(typed) >= most;
      if (Number(typed) > most + 1e-6) throw new Error(`You can withdraw ${num(most)} ${v.asset.symbol}${v.withdrawalFeeBps && !same(S.account, v.feeRecipient) ? ` after the ${pct(v.withdrawalFeeBps / 100)} withdrawal fee` : ""}.`);
      await run(await api(`/vaults/${v.vault}/withdraw`, { chainId: v.chainId, user: S.account, amount: all ? "max" : typed }), say, allowFor(v));
      toast(all ? "Withdrawn." : `Withdrew ${typed} ${v.asset.symbol}.`);
      await refreshVault();
    });
  },
};

/* ------------------------------ vault list ------------------------------ */

function viewVaults() {
  renderChrome("vaults");
  const byLent = (a, b) => b.deployed.usd - a.deployed.usd;
  const own = S.vaults.filter(mine).sort(byLent);
  const others = S.vaults.filter((v) => !mine(v)).sort(byLent);
  const sum = (list, f) => list.reduce((a, v) => a + f(v), 0);
  const fees = (v) => FEES.map((f) => `<td class="r hide-s">${pct(feesOf(v)[f.key])}</td>`).join("");
  const name = (v) => {
    const chain = S.config.chains.find((c) => c.chainId === v.chainId);
    return `<td><span class="what">${tokenIcon(v.asset.symbol).replace("<img", '<img class="tok"')}<span>${esc(v.name)}<small>${esc(v.asset.symbol)} on ${esc(chain.name)}</small></span></span></td>`;
  };
  const table = (list, isMine) => `<section class="panel table"><table>
      <thead><tr><th>Vault</th>${isMine ? "" : `<th class="hide-s">Owner</th>`}<th class="r">Lent</th><th class="r hide-s">Depositors</th><th class="r">Net APR</th>${FEES.map((f) => `<th class="r hide-s">${f.label}</th>`).join("")}${isMine ? `<th class="r">Fees earned</th>` : ""}</tr></thead>
      <tbody>${list
        .map(
          (v) => `<tr data-go="#/vault/${v.vault}" tabindex="0">
            ${name(v)}${isMine ? "" : `<td class="hide-s muted">${short(v.owner)}</td>`}
            <td class="r">${usd(v.deployed.usd)}</td><td class="r hide-s">${v.users}</td><td class="r">${pct(v.netRate)}</td>${fees(v)}${isMine ? `<td class="r">${usdS(v.fees.usd)}</td>` : ""}
          </tr>`,
        )
        .join("")}</tbody>
    </table></section>`;
  const blank = (title, text, action = "") => `<section class="panel"><div class="blank"><b>${title}</b>${text}${action ? `<div style="margin-top:18px">${action}</div>` : ""}</div></section>`;

  app.innerHTML = `${notice()}
    <section class="hero">
      <h1>Vaults</h1>
      <p class="sub">Every vault launched on Fluid Embed.</p>
      <dl class="hero-stats">
        <div><dt>Total lent</dt><dd>${usd(sum(S.vaults, (v) => v.deployed.usd))}</dd></div>
        <div><dt>Vaults</dt><dd>${S.vaults.length}</dd></div>
        <div><dt>Yield paid to users</dt><dd>${usdS(sum(S.vaults, (v) => v.userYield.usd))}</dd></div>
      </dl>
    </section>

    <div class="section-title"><h2>My vaults</h2>${own.length ? `<a class="btn small" href="#/new">New vault</a>` : ""}</div>
    ${
      !S.account
        ? blank("Connect your wallet", "Your vaults show up here.", `<button class="btn blue" data-act="connect">Connect wallet</button>`)
        : own.length
          ? table(own, true)
          : blank("You have no vaults yet", "Creating one takes a single transaction.", `<a class="btn blue" href="#/new">Create a vault</a>`)
    }

    <div class="section-title"><h2>Other vaults</h2></div>
    ${others.length ? table(others, false) : blank("No other vaults yet", "Vaults created by other wallets are listed here.")}`;
}

/* ------------------------------ setup ------------------------------ */

async function viewSetup() {
  renderChrome("");
  const chain = liveChain();
  const s = await api(`/setup?chainId=${chain.chainId}`);
  const live = s.factory && !s.outdated;
  const caps = s.caps ?? [];
  const capped = caps.length > 0 && caps.every((c) => Number(c.cap.raw) > 0);
  const isOwner = same(s.owner, S.account);
  const n = (i, done) => `<span class="n">${done ? ICON.check : i}</span>`;
  const deploy = S.account ? `<button class="btn blue" data-act="deploy" ${s.outdated && !isOwner ? "disabled" : ""}>Deploy from ${short(S.account)}</button>` : `<button class="btn blue" data-act="connect">Connect wallet</button>`;
  app.innerHTML = `<section class="hero"><h1>Set up ${esc(chain.name)}</h1><p class="sub">Done once, by Fluid. Integrators never see this page.</p></section>
    <div class="setup">
      <section class="panel ${live ? "done" : ""}">${n(1, live)}<div>
        <h3>${s.outdated ? "Deploy the new contracts" : "Deploy the contracts"}</h3>
        ${
          s.outdated
            ? `<p>The contracts were updated (withdrawal fee). One transaction from the owner wallet ${short(s.owner)} deploys the new version and the console switches to it. Vaults on the old contracts stay on-chain and can still be withdrawn from directly, but are no longer shown here.</p>
               ${deploy}${S.account && !isOwner ? `<div class="dim" style="margin-top:8px">Connect ${short(s.owner)}: only the current owner can replace the contracts.</div>` : ""}
               <div class="dim" style="margin-top:10px">Old factory <span class="addr">${s.factory}</span></div>`
            : `<p>One transaction deploys the vault factory and the vault code it clones. The wallet that deploys becomes the factory owner. The contracts are not audited yet.</p>
               ${s.factory ? `<div class="addr">${s.factory}</div><div class="dim" style="margin-top:4px">Owner ${short(s.owner)}</div>` : deploy}`
        }
        <div class="status" id="deploy-status"></div>
      </div></section>
      <section class="panel ${capped ? "done" : ""}">${n(2, capped)}<div>
        <h3>Cap test deposits</h3>
        <p>Limits how much each vault can hold while the contracts are unaudited. Withdrawals are never limited. Set 0 to remove a cap.</p>
        ${
          !live
            ? `<span class="dim">Deploy first.</span>`
            : `<div class="stack" style="gap:10px;max-width:400px">${caps
                .map((c) => {
                  const has = Number(c.cap.raw) > 0;
                  return `<div class="inline caprow">${tokenIcon(c.symbol)}<input class="txt" id="cap-${esc(c.symbol)}" inputmode="decimal" value="${has ? Number(c.cap.amount) : 10000}" aria-label="${esc(c.symbol)} cap per vault"><button class="btn ${has ? "" : "blue"}" data-act="cap" data-asset="${esc(c.symbol)}" ${isOwner ? "" : "disabled"}>${has ? "Change" : `Set ${esc(c.symbol)} cap`}</button></div>`;
                })
                .join("")}</div>
               ${isOwner ? "" : `<div class="dim" style="margin-top:8px">Connect the factory owner ${short(s.owner)} to change them.</div>`}`
        }
        <div class="status" id="cap-status"></div>
      </div></section>
      <section class="panel">${n(3, false)}<div>
        <h3>Create a vault</h3>
        <p>${live ? "Everything is ready for integrators." : "Opens once the contracts are deployed."}</p>
        <a class="btn ${live ? "blue" : ""}" href="#/new">Create a vault</a>
      </div></section>
    </div>`;
}

const setupActions = {
  async deploy(button) {
    const chain = liveChain();
    await busy(button, document.getElementById("deploy-status"), async (say) => {
      const tx = await api("/setup/factory", { chainId: chain.chainId, owner: S.account });
      await ensureChain(chain.chainId);
      say("Confirm the deployment in your wallet");
      const hash = await S.provider.request({ method: "eth_sendTransaction", params: [{ from: S.account, data: tx.data }] });
      say("Waiting for the network to confirm");
      await waitFor(hash);
      say("Registering the factory");
      // the deployment is already on-chain: keep trying rather than lose it to a network blip
      for (let i = 0; ; i++) {
        try {
          await api("/setup/factory/register", { chainId: chain.chainId, txHash: hash });
          break;
        } catch (e) {
          if (i === 5) throw new Error(`Deployed in ${hash}, but registering it failed: ${e.message}`);
          await new Promise((ok) => setTimeout(ok, 3000));
        }
      }
      await boot();
      toast("Contracts deployed.");
    });
  },
  async cap(button) {
    const chain = liveChain();
    const asset = button.dataset.asset;
    await busy(button, document.getElementById("cap-status"), async (say) => {
      const cap = document.getElementById(`cap-${asset}`).value.trim();
      if (!/^\d+(\.\d+)?$/.test(cap)) throw new Error("Enter a number.");
      await run(await api("/setup/deposit-cap", { chainId: chain.chainId, asset, cap }), say, { chainId: chain.chainId, factory: chain.factory });
      await boot();
      toast(Number(cap) ? `Each ${asset} vault now takes at most ${num(cap, 0)} ${asset}.` : `${asset} cap removed.`);
    });
  },
};

/* ------------------------------ routing ------------------------------ */

function route() {
  const hash = location.hash.replace(/^#\/?/, "");
  if (hash === "setup") return viewSetup().catch((e) => (app.innerHTML = `<section class="panel"><div class="blank">${esc(explain(e))}</div></section>`));
  if (hash.startsWith("vault/")) {
    const [, address, tab] = hash.split("/");
    return viewVault(address, tab);
  }
  if (hash === "new") return viewCreate();
  viewVaults();
}

document.addEventListener("click", (e) => {
  const copyEl = e.target.closest("[data-copy]");
  if (copyEl) return copy(copyEl.dataset.copy).then(() => toast("Copied."));
  const go = e.target.closest("[data-go]");
  if (go && !e.target.closest("a, button")) return (location.hash = go.dataset.go);
  const el = e.target.closest("[data-act]");
  if (!el) return;
  const act = el.dataset.act;
  if (act === "connect") return connect();
  if (act === "disconnect") return setAccount(null);
  if (act === "create") return createVault(el);
  if (!S.account) return connect();
  (vaultActions[act] ?? setupActions[act])?.(el);
});
window.addEventListener("hashchange", route);

async function boot() {
  S.config = await api("/config");
  await loadVaults();
  route();
}

boot()
  .then(() => localStorage.getItem("fe:connected") && connect(true))
  .catch((e) => (app.innerHTML = `<section class="panel"><div class="blank"><b>The console could not load</b>${esc(explain(e))}</div></section>`));
