import { parseAbi } from "viem";

export const erc20Abi = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address owner) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
]);

/** Fluid fToken and FluidFeeVault share the ERC-4626 surface. */
export const erc4626Abi = parseAbi([
  "function asset() view returns (address)",
  "function balanceOf(address owner) view returns (uint256)",
  "function convertToAssets(uint256 shares) view returns (uint256)",
  "function convertToShares(uint256 assets) view returns (uint256)",
  "function previewDeposit(uint256 assets) view returns (uint256)",
  "function maxWithdraw(address owner) view returns (uint256)",
  "function maxRedeem(address owner) view returns (uint256)",
  "function totalAssets() view returns (uint256)",
  "function deposit(uint256 assets, address receiver) returns (uint256)",
  "function withdraw(uint256 assets, address receiver, address owner) returns (uint256)",
  "function redeem(uint256 shares, address receiver, address owner) returns (uint256)",
]);

export const fTokenNativeAbi = parseAbi([
  "function depositNative(address receiver) payable returns (uint256)",
  "function withdrawNative(uint256 assets, address receiver, address owner) returns (uint256)",
  "function redeemNative(uint256 shares, address receiver, address owner) returns (uint256)",
]);

export const fluidVaultAbi = parseAbi([
  "function operate(uint256 nftId, int256 newCol, int256 newDebt, address to) payable returns (uint256, int256, int256)",
]);

export const vaultResolverAbi = parseAbi([
  "function positionsNftIdOfUser(address user) view returns (uint256[])",
  "function vaultByNftId(uint256 nftId) view returns (address)",
]);

export const vaultPositionsResolverAbi = parseAbi([
  "struct UserPosition { uint256 nftId; address owner; uint256 supply; uint256 borrow; }",
  "function getPositionsForNftIds(uint256[] nftIds) view returns (UserPosition[])",
]);

export const feeVaultFactoryAbi = parseAbi([
  "function createVault(address fToken, address owner, address feeRecipient, uint16 performanceFeeBps, uint16 managementFeeBps, uint16 withdrawalFeeBps, string name, string symbol) returns (address)",
  "function predictVault(address owner, address fToken) view returns (address)",
  "function vaultsOf(address owner) view returns (address[])",
  "function isVault(address vault) view returns (bool)",
  "function allVaults(uint256 index) view returns (address)",
  "function allVaultsLength() view returns (uint256)",
  "function implementation() view returns (address)",
  "function owner() view returns (address)",
  "function protocolFee() view returns (address, uint16)",
]);

export const feeVaultAbi = parseAbi([
  "struct VaultStats { address asset; address fToken; address owner; address feeRecipient; uint16 performanceFeeBps; uint16 managementFeeBps; uint16 withdrawalFeeBps; uint256 totalAssets; uint256 totalSupply; uint256 sharePrice; uint256 totalPrincipal; uint256 depositors; uint256 lifetimeGrossYield; uint256 lifetimeFees; uint256 lifetimeWithdrawalFees; uint256 pendingFees; uint256 feeRecipientAssets; }",
  "struct UserStats { uint256 shares; uint256 assets; uint256 principal; uint256 earned; uint256 withdrawable; }",
  "function vaultStats() view returns (VaultStats)",
  "function userStats(address user) view returns (UserStats)",
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function setFees(uint16 performanceFeeBps, uint16 managementFeeBps, uint16 withdrawalFeeBps)",
  "function MAX_WITHDRAWAL_FEE_BPS() view returns (uint16)",
  "function setFeeRecipient(address feeRecipient)",
]);
