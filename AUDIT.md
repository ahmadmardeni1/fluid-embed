# Audit notes

Scope: two contracts, 570 lines.

| File | Lines | Role |
|---|---|---|
| `contracts/src/FluidFeeVault.sol` | 449 | ERC-4626 wrapper over one Fluid fToken with fees and per-user accounting |
| `contracts/src/FluidFeeVaultFactory.sol` | 121 | Deploys vault clones (EIP-1167), registry, protocol fee share, deposit caps |

Solidity 0.8.28, EVM `cancun` (uses transient storage for the reentrancy guard), optimizer 200 runs. OpenZeppelin 5.6.1 (`ERC4626Upgradeable`, `Ownable2StepUpgradeable`, `Clones`, `SafeERC20`, `ReentrancyGuardTransient`).

```bash
npm install
npm run test:contracts     # forks Ethereum mainnet, runs against the real fUSDC / fUSDT
```

## What the vault does

Users deposit the underlying asset. The vault deposits it into one Fluid fToken and holds only that fToken. `totalAssets()` is the fToken position valued by the fToken itself. The vault is not upgradeable: clones point at a fixed implementation.

**Roles**

- **Vault owner** (the integrator, two-step ownership): `setFees` within hard caps, `setFeeRecipient`, `rescue` of any token except the fToken. Cannot pause, cannot move user funds, cannot change the fToken.
- **Factory owner** (Fluid): `setProtocolFee` (share of integrator fees, max 25%) and `setDepositCap` per fToken. Caps only limit new deposits.
- **Anyone**: `createVault` on any fToken listed by Fluid's `LendingFactory`, `accrueFees`.

**Fees**, all paid by minting vault shares to the fee recipient (and Fluid's share to the protocol recipient):

- Performance: `performanceFeeBps` (max 5000) of the growth of `totalAssets` since the last accrual.
- Management: `managementFeeBps` (max 500) per year of `totalAssets`, pro rata to time.
- Withdrawal: `withdrawalFeeBps` (max 100) of the amount the user receives. On `withdraw(assets)` the fee is added on top; on `redeem(shares)` it is taken out of the gross value. The user's shares are burned and shares worth the fee are minted to the fee recipients at the pre-burn price, so the share price does not move. `feeRecipient` and the protocol recipient are exempt.

Accrual runs at the start of every deposit, mint, withdraw, redeem, `setFees` and `setFeeRecipient`. `_convertToShares` / `_convertToAssets` include fee shares that are owed but not minted yet, so previews match execution.

**Accounting kept for the API** (not used for payouts): `principalOf`, `realizedYieldOf`, `totalPrincipal`, `depositors`, `lifetimeGrossYield`, `lifetimeFees`, `lifetimeWithdrawalFees`. Share transfers move cost basis pro rata.

## Properties the tests assert

- Deposits go to Fluid in full; the vault holds no idle underlying.
- Performance fee is charged only on yield earned while in the vault; management fee is linear in time.
- Changing fees settles the past at the old rates.
- `previewDeposit`, `previewWithdraw`, `previewRedeem` equal what execution does (for non-exempt callers).
- A withdrawal pays exactly the requested amount; the fee equals `ceil(amount * bps / 10000)`; other holders' value does not drop (fuzzed over amount, fee and size).
- Withdrawal fees are not booked as yield or as performance fees.
- Fee recipients redeem without a fee; after everyone exits the vault is empty.
- Deposit cap binds deposits and never withdrawals.
- USDT works (non-standard `approve` / `transfer`).
- `rescue` cannot take the fToken; the implementation and clones cannot be re-initialized.

## Things worth a close look

1. **Share inflation / first depositor.** Mitigated with `_decimalsOffset() = 6` (virtual shares). Shares have asset decimals + 6.
2. **`_pendingFees` cap.** Fees per accrual are capped at half of `totalAssets`. Only reachable after years without interaction; check it cannot be abused.
3. **Rounding direction** in `_exit`, `_feeOnRaw`, `_feeOnTotal`, `maxWithdraw`, `maxRedeem`. Intent: always in favour of the vault, and `withdraw(maxWithdraw(owner))` and `redeem(balanceOf(owner))` must succeed when Fluid is liquid.
4. **Fluid rounding.** The fToken rounds its own burn up by a wei on withdrawals, so `totalAssets` can fall a wei more than what was paid. Fluid also rejects dust-sized operations, so very small withdrawals revert at the Fluid layer.
5. **Negative yield.** A drop in `totalAssets` resets the high-water mark (`lastTotalAssets`) at the next accrual: there is no loss carry-forward for the performance fee. fTokens are not expected to lose value, but confirm this is acceptable.
6. **Owner powers.** The owner can raise fees to the caps at any time with no timelock, including the withdrawal fee just before users exit (bounded at 1%). Decide whether a delay or an event-only notice is wanted.
7. **Exemption by address.** `feeRecipient` is exempt from the withdrawal fee, so an owner who lends through its own fee wallet pays none. Changing the fee recipient leaves already minted fee shares with the old recipient.
8. **Reentrancy.** All state-changing entry points are `nonReentrant` (transient). External calls go to the fToken, the underlying token and the factory (`protocolFee`, `depositCap`).
9. **`_isFToken`** loops over Fluid's `allTokens()` on every `createVault`. Fine at today's size; note the gas growth.
10. **ERC-4626 conformance.** `withdraw` and `redeem` are overridden end to end (OZ's `_withdraw` hook is unused). Previews assume a non-exempt caller, so they are conservative for fee recipients.
11. **Clone determinism.** Salt is `(owner, fToken, count of the owner's vaults)`; `predictVault` is used by the API to show the address before creation.

## Off-chain

The API and console cannot move funds, but they build the transactions users sign. See "Security model" in the README, `src/actions.ts` (builders), `sdk/index.ts` (`verifyAction`) and `guard()` in `web/app.js`.

## Deployments

None final. An earlier version without the withdrawal fee was deployed on Ethereum mainnet for testing (factory `0x329D7CD666Ea66E29C55b94A4368F90a0846C53f`) and is superseded by this code.
