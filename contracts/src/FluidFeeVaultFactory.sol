// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Ownable2Step, Ownable} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {FluidFeeVault} from "./FluidFeeVault.sol";

interface IFluidLendingFactory {
    function allTokens() external view returns (address[] memory);
}

/// @title FluidFeeVaultFactory
/// @notice Deploys FluidFeeVaults (cheap minimal-proxy clones) and keeps the registry the
///         stats API reads from. Owned by Fluid; the owner can only set Fluid's share of integrator fees and per-vault deposit caps.
contract FluidFeeVaultFactory is Ownable2Step {
    uint16 public constant MAX_PROTOCOL_FEE_SHARE_BPS = 2500; // Fluid can take at most 25% of an integrator's fee

    address public immutable implementation;
    IFluidLendingFactory public immutable lendingFactory;

    address public protocolFeeRecipient;
    uint16 public protocolFeeShareBps;

    /// @notice most assets a single vault on an fToken may hold, 0 for no limit. For guarded launches.
    mapping(address => uint256) public depositCap;

    address[] public allVaults;
    mapping(address => bool) public isVault;
    mapping(address => address[]) internal _vaultsOf;

    event VaultCreated(
        address indexed vault,
        address indexed owner,
        address indexed fToken,
        address feeRecipient,
        uint16 performanceFeeBps,
        uint16 managementFeeBps,
        uint16 withdrawalFeeBps
    );
    event ProtocolFeeSet(address recipient, uint16 shareBps);
    event DepositCapSet(address indexed fToken, uint256 cap);

    error NotFToken();
    error ShareTooHigh();

    constructor(address owner_, IFluidLendingFactory lendingFactory_) Ownable(owner_) {
        implementation = address(new FluidFeeVault());
        lendingFactory = lendingFactory_;
    }

    /// @notice deploy a fee vault on top of a Fluid fToken
    /// @param owner_ integrator admin: can change fees (within caps) and the fee recipient
    function createVault(
        IERC4626 fToken,
        address owner_,
        address feeRecipient,
        uint16 performanceFeeBps,
        uint16 managementFeeBps,
        uint16 withdrawalFeeBps,
        string calldata name,
        string calldata symbol
    ) external returns (address vault) {
        if (!_isFToken(address(fToken))) revert NotFToken();

        bytes32 salt_ = keccak256(abi.encode(owner_, fToken, _vaultsOf[owner_].length));
        vault = Clones.cloneDeterministic(implementation, salt_);
        FluidFeeVault(vault).initialize(
            fToken, owner_, feeRecipient, performanceFeeBps, managementFeeBps, withdrawalFeeBps, name, symbol
        );

        allVaults.push(vault);
        isVault[vault] = true;
        _vaultsOf[owner_].push(vault);

        emit VaultCreated(
            vault, owner_, address(fToken), feeRecipient, performanceFeeBps, managementFeeBps, withdrawalFeeBps
        );
    }

    /// @notice address the next vault created for `owner_` on `fToken` will get
    function predictVault(address owner_, IERC4626 fToken) external view returns (address) {
        bytes32 salt_ = keccak256(abi.encode(owner_, fToken, _vaultsOf[owner_].length));
        return Clones.predictDeterministicAddress(implementation, salt_);
    }

    /// @notice vaults created for an integrator (keyed by the owner passed at creation)
    function vaultsOf(address owner_) external view returns (address[] memory) {
        return _vaultsOf[owner_];
    }

    function allVaultsLength() external view returns (uint256) {
        return allVaults.length;
    }

    function protocolFee() external view returns (address, uint16) {
        return (protocolFeeRecipient, protocolFeeShareBps);
    }

    function setProtocolFee(address recipient, uint16 shareBps) external onlyOwner {
        if (shareBps > MAX_PROTOCOL_FEE_SHARE_BPS) revert ShareTooHigh();
        protocolFeeRecipient = recipient;
        protocolFeeShareBps = shareBps;
        emit ProtocolFeeSet(recipient, shareBps);
    }

    /// @notice cap how much each vault on `fToken` may hold, in asset units. 0 removes the cap.
    ///         Only limits new deposits: withdrawals are never restricted.
    function setDepositCap(address fToken, uint256 cap) external onlyOwner {
        depositCap[fToken] = cap;
        emit DepositCapSet(fToken, cap);
    }

    function _isFToken(address token) internal view returns (bool) {
        address[] memory tokens_ = lendingFactory.allTokens();
        for (uint256 i; i < tokens_.length; ++i) {
            if (tokens_[i] == token) return true;
        }
        return false;
    }
}
