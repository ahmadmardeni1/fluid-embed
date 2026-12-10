# Fluid Embed

One integration for fintechs, wallets and exchanges to offer lending and borrowing on Fluid, and earn fees on it.

> **Status: test deployment. The contracts in `contracts/src` are not audited.** Deposits are capped per vault until they are. Start with [AUDIT.md](AUDIT.md).

| Part | What it does | Where |
|---|---|---|
| Fee vaults | An ERC-4626 vault per integrator and asset on top of a Fluid lending market. Performance fee on yield, yearly management fee, withdrawal fee (max 1%), all paid on-chain as vault shares. | `contracts/` |
| API | Returns unsigned transactions for lend, withdraw and borrow, simulated and signed. Reads markets, positions and stats live from chain. No API key, no custody. | `src/` |
| Console | Web app to create a vault, set fees, watch deposits and fees, collect. | `web/` |
| SDK | Typed client, response verifier, sign-and-send helper. | `sdk/` |

Chains: Ethereum, Arbitrum, Base, Polygon, Plasma and Sui for the API. Fee vaults are EVM only; the console currently opens USDC and USDT on Ethereum (`CONSOLE_LIVE` in `src/config.ts`).

## Run it

Node 20+. Foundry comes in through npm.

```bash
npm install
npm start            # console on http://localhost:8787, API docs on /docs, live chain data
```

Full flow with real transactions on a local fork of mainnet:

```bash
npm run fork         # terminal 1: anvil fork of Ethereum
npm run deploy:fork  # terminal 2: build and deploy the factory to the fork
npm run start:fork   # terminal 2: API against the fork
npm run demo         # terminal 3: create a vault, lend, borrow, read stats
```

## Tests

```bash
npm run test:contracts   # 21 Foundry tests against real Fluid markets on a mainnet fork (incl. a fuzz test)
npm run test:e2e         # 15 API checks on the fork: every action signed, verified, sent and checked on-chain
npm run test:sui         # 11 checks simulated against Sui mainnet
npm run typecheck
```

`test:e2e` needs the fork, the factory and the API running (the three commands above).

## How an integrator uses it

1. **Create a vault** in the console, or `npm run vault:create -- --chain 1 --asset USDC --owner 0x... --performance 10 --withdrawal 0.25`. One transaction from the owner wallet.
2. **Lend for a user** by naming the vault. The API checks on-chain that the factory created it.

   ```bash
   curl $API/v1/lend/deposit -H "content-type: application/json" \
     -d '{"chainId":1,"asset":"USDC","amount":"100","user":"0xUser","vault":"0xYourVault"}'
   ```

3. **Verify, then let the user sign.** The response holds the unsigned transactions, a simulation result and a signature.

   ```ts
   import { FluidEmbed, verifyAction, execute } from "./sdk";
   const fluid = new FluidEmbed({ baseUrl: API });
   const action = await fluid.lend({ chainId: 1, asset: "USDC", amount: "100", user, vault });
   await verifyAction(action, { signer: PINNED_SIGNER, user, allowedContracts: [vault], request: { amount: "100" } });
   await execute(action, walletClient, publicClient);
   ```

4. **Read the numbers**: `GET /v1/stats?owner=0x...` and `GET /v1/fee-vaults?owner=0x...`.

Without `vault` a lend goes straight into the Fluid market with no fee. Borrow endpoints (`/v1/borrow/*`) work the same way. Full reference: `/docs` (OpenAPI at `/openapi.json`).

## Fees

| Fee | Charged on | Cap | Notes |
|---|---|---|---|
| Performance | yield | 50% | minted as vault shares when yield accrues |
| Management | assets, per year | 5% | same |
| Withdrawal | amount withdrawn | 1% | taken on top, in shares; the fee wallet itself never pays it |

Fees stay lent and keep earning until the fee wallet withdraws them. The owner can change fees within the caps and change the fee wallet; nothing else. Fluid can take a share of integrator fees (`setProtocolFee`, max 25%, off by default).

## Security model

- The API never holds keys or funds. Every transaction is signed by the user's or owner's own wallet.
- Transaction targets come from chain data (the factory, Fluid's registry), never from request input. Approvals are for the exact amount.
- Responses are simulated, signed (EIP-191, signer shown by `GET /v1/chains`) and expire. Integrators pin the signer.
- `verifyAction` re-checks the calldata on the integrator's side: allowed contracts only, funds only to the user. It holds even if the API is compromised.
- The console runs an equivalent check before every wallet prompt.
- Open API, rate limited per address (`RATE_LIMIT_PER_MIN`, default 240). An optional `x-api-key` raises the limit and enables a borrow fee.

## Deploy

```bash
scp fluid-embed.tgz root@server:/root/ && ssh root@server \
  'mkdir -p fe-src && tar -xzf fluid-embed.tgz -C fe-src && bash fe-src/fluid-embed/scripts/server-install.sh'
```

Installs a `fluid-embed` systemd service. Settings live in `/etc/fluid-embed.env`:

| Variable | Meaning |
|---|---|
| `PORT`, `HOST` | listen address. `HOST=127.0.0.1` behind a reverse proxy |
| `PUBLIC_URL` | public base URL, e.g. `https://example.com/fluid-embed`. The frontend uses relative paths, so a path prefix works |
| `TRUST_PROXY=1` | take the client address from `X-Forwarded-For` (set it only behind your own proxy) |
| `SIGNER_PRIVATE_KEY` | signs API responses. Generated on first install |
| `RPC_URL_<chainId>` | RPC endpoints. Defaults are public ones; use paid endpoints for real traffic |
| `DATA_DIR`, `DEPLOYMENTS_FILE` | where the registered factory and vault activity are kept |

Then open `/#/setup` once with the wallet that should own the factory: it deploys the contracts, registers them and sets deposit caps. Only that owner can later replace them with a new version.

## Layout

```
contracts/src    FluidFeeVault.sol, FluidFeeVaultFactory.sol
contracts/test   Foundry fork tests
artifacts/       compiled ABI + bytecode the API deploys from (npm run build:contracts)
src/             API: actions, markets, positions, fee vaults, stats, console backend, Sui
web/             console (plain HTML, CSS, JS; no build step)
sdk/             TypeScript client and verifier
scripts/         fork, deploy, create-vault CLI, server install
test/, examples/ end-to-end tests and a demo
```
