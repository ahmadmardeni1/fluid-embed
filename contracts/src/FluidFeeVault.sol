// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC4626Upgradeable} from "@openzeppelin/contracts-upgradeable/token/ERC20/extensions/ERC4626Upgradeable.sol";
import {ERC20Upgradeable} from "@openzeppelin/contracts-upgradeable/token/ERC20/ERC20Upgradeable.sol";
import {Ownable2StepUpgradeable} from "@openzeppelin/contracts-upgradeable/access/Ownable2StepUpgradeable.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

interface IFluidFeeVaultFactory {
    /// @return recipient Fluid's fee recipient
    /// @return shareBps share of the integrator's fee that goes to Fluid, in bps of the fee
    function protocolFee() external view returns (address recipient, uint16 shareBps);

    /// @return cap most assets a single vault on this fToken may hold, 0 for no limit
    function depositCap(address fToken) external view returns (uint256 cap);
}

/// @title FluidFeeVault
/// @notice ERC-4626 wrapper around one Fluid fToken. Users lend through it, the integrator
///         takes a performance fee on yield, a management fee on assets and/or a withdrawal fee,
///         all paid as vault shares.
///         Non-custodial: the vault only ever holds the fToken, and the owner can only change fees
///         (within hard caps) and the fee recipient.
/// @dev Fees accrue on every interaction by minting shares, so the share price users see is always
///      net of fees. The vault also keeps a per-user cost basis so that "how much has this user
///      earned" can be read on-chain without an indexer.
contract FluidFeeVault is ERC4626Upgradeable, Ownable2StepUpgradeable, ReentrancyGuardTransient {
    using Math for uint256;
    using SafeERC20 for IERC20;

    uint16 public constant MAX_PERFORMANCE_FEE_BPS = 5000; // 50% of yield
    uint16 public constant MAX_MANAGEMENT_FEE_BPS = 500; // 5% of assets per year
    uint16 public constant MAX_WITHDRAWAL_FEE_BPS = 100; // 1% of the amount withdrawn
    uint256 internal constant BPS = 10_000;
    uint256 internal constant YEAR = 365 days;

    IERC4626 public fToken;
    IFluidFeeVaultFactory public factory;

    address public feeRecipient;
    uint16 public performanceFeeBps;
    uint16 public managementFeeBps;
    /// @notice fee on withdrawals, in bps of the amount the user receives. The fee recipients never pay it.
    uint16 public withdrawalFeeBps;

    /// @notice total assets at the last fee accrual; yield is measured against this
    uint256 public lastTotalAssets;
    uint64 public lastAccrual;

    /// @notice all yield the vault has produced since inception, before fees (asset units)
    uint256 public lifetimeGrossYield;
    /// @notice performance and management fees charged since inception, valued when they accrued (asset units)
    uint256 public lifetimeFees;
    /// @notice withdrawal fees charged since inception (asset units). Not part of lifetimeFees: they are not taken from yield.
    uint256 public lifetimeWithdrawalFees;

    /// @notice cost basis of the shares a user currently holds (asset units)
    mapping(address => uint256) public principalOf;
    /// @notice yield a user has already taken out through withdrawals (asset units)
    mapping(address => uint256) public realizedYieldOf;
    /// @notice sum of principalOf over all depositors
    uint256 public totalPrincipal;
    /// @notice number of addresses with money in the vault (fee recipients holding only fee shares do not count)
    uint256 public depositors;

    event FeesAccrued(uint256 grossYield, uint256 feeAssets, uint256 integratorShares, uint256 protocolShares);
    event WithdrawalFeeCharged(address indexed owner, uint256 feeAssets, uint256 integratorShares, uint256 protocolShares);
    event FeesSet(uint16 performanceFeeBps, uint16 managementFeeBps, uint16 withdrawalFeeBps);
    event FeeRecipientSet(address feeRecipient);

    error FeeTooHigh();
    error ZeroAddress();
    error NotRescuable();

    constructor() {
        _disableInitializers();
    }

    function initialize(
        IERC4626 fToken_,
        address owner_,
        address feeRecipient_,
        uint16 performanceFeeBps_,
        uint16 managementFeeBps_,
        uint16 withdrawalFeeBps_,
        string calldata name_,
        string calldata symbol_
    ) external initializer {
        if (owner_ == address(0) || feeRecipient_ == address(0)) revert ZeroAddress();
        _checkFees(performanceFeeBps_, managementFeeBps_, withdrawalFeeBps_);
        __ERC20_init(name_, symbol_);
        __ERC4626_init(IERC20(fToken_.asset()));
        __Ownable_init(owner_);

        fToken = fToken_;
        factory = IFluidFeeVaultFactory(msg.sender);
        feeRecipient = feeRecipient_;
        performanceFeeBps = performanceFeeBps_;
        managementFeeBps = managementFeeBps_;
        withdrawalFeeBps = withdrawalFeeBps_;
        lastAccrual = uint64(block.timestamp);

        IERC20(asset()).forceApprove(address(fToken_), type(uint256).max);
    }

    /*//////////////////////////////////////////////////////////////
                               ERC-4626
    //////////////////////////////////////////////////////////////*/

    /// @dev extra share precision, protects the first depositor against share-price inflation
    function _decimalsOffset() internal pure override returns (uint8) {
        return 6;
    }

    function totalAssets() public view override returns (uint256) {
        return fToken.convertToAssets(fToken.balanceOf(address(this)));
    }

    /// @dev bounded by the fToken's own limit and by the factory's deposit cap for this fToken, if one is set
    function maxDeposit(address) public view override returns (uint256 max_) {
        max_ = fToken.maxDeposit(address(this));
        uint256 cap_ = factory.depositCap(address(fToken));
        if (cap_ != 0) {
            uint256 total_ = totalAssets();
            max_ = Math.min(max_, cap_ > total_ ? cap_ - total_ : 0);
        }
    }

    function maxMint(address) public view override returns (uint256) {
        uint256 max_ = maxDeposit(address(0));
        return max_ == type(uint256).max ? max_ : _convertToShares(max_, Math.Rounding.Floor);
    }

    /// @dev what `owner_` can receive: the value of its shares after the withdrawal fee, bounded by what
    ///      Fluid's liquidity layer lets the vault withdraw right now
    function maxWithdraw(address owner_) public view override returns (uint256) {
        uint256 gross_ = _convertToAssets(balanceOf(owner_), Math.Rounding.Floor);
        return Math.min(gross_ - _feeOnTotal(owner_, gross_), fToken.maxWithdraw(address(this)));
    }

    /// @dev the whole balance, unless Fluid cannot pay it out right now; then only the shares that fit
    function maxRedeem(address owner_) public view override returns (uint256) {
        uint256 balance_ = balanceOf(owner_);
        uint256 gross_ = _convertToAssets(balance_, Math.Rounding.Floor);
        uint256 liquid_ = fToken.maxWithdraw(address(this));
        if (gross_ - _feeOnTotal(owner_, gross_) <= liquid_) return balance_;
        return Math.min(balance_, _convertToShares(liquid_, Math.Rounding.Floor));
    }

    /// @dev previews include the withdrawal fee. The fee recipients are exempt, so for them a preview is conservative.
    function previewWithdraw(uint256 assets) public view override returns (uint256) {
        return _convertToShares(assets + _feeOnRaw(address(0), assets), Math.Rounding.Ceil);
    }

    function previewRedeem(uint256 shares) public view override returns (uint256) {
        uint256 gross_ = _convertToAssets(shares, Math.Rounding.Floor);
        return gross_ - _feeOnTotal(address(0), gross_);
    }

    function deposit(uint256 assets, address receiver) public override nonReentrant returns (uint256 shares) {
        _accrueFees();
        shares = super.deposit(assets, receiver);
        lastTotalAssets = totalAssets();
    }

    function mint(uint256 shares, address receiver) public override nonReentrant returns (uint256 assets) {
        _accrueFees();
        assets = super.mint(shares, receiver);
        lastTotalAssets = totalAssets();
    }

    /// @param assets amount `receiver` gets. The withdrawal fee, if any, is taken on top in shares.
    function withdraw(uint256 assets, address receiver, address owner_)
        public
        override
        nonReentrant
        returns (uint256 shares)
    {
        _accrueFees();
        uint256 max_ = maxWithdraw(owner_);
        if (assets > max_) revert ERC4626ExceededMaxWithdraw(owner_, assets, max_);
        uint256 fee_ = _feeOnRaw(owner_, assets);
        shares = _convertToShares(assets + fee_, Math.Rounding.Ceil);
        _exit(msg.sender, receiver, owner_, assets, shares, fee_);
        lastTotalAssets = totalAssets();
    }

    /// @return assets amount `receiver` gets, after the withdrawal fee
    function redeem(uint256 shares, address receiver, address owner_)
        public
        override
        nonReentrant
        returns (uint256 assets)
    {
        _accrueFees();
        uint256 max_ = maxRedeem(owner_);
        if (shares > max_) revert ERC4626ExceededMaxRedeem(owner_, shares, max_);
        uint256 gross_ = _convertToAssets(shares, Math.Rounding.Floor);
        uint256 fee_ = _feeOnTotal(owner_, gross_);
        assets = gross_ - fee_;
        _exit(msg.sender, receiver, owner_, assets, shares, fee_);
        lastTotalAssets = totalAssets();
    }

    function _deposit(address caller, address receiver, uint256 assets, uint256 shares) internal override {
        IERC20(asset()).safeTransferFrom(caller, address(this), assets);
        fToken.deposit(assets, address(this));
        _mint(receiver, shares);

        _setPrincipal(receiver, principalOf[receiver] + assets);
        totalPrincipal += assets;

        emit Deposit(caller, receiver, assets, shares);
    }

    /// @dev burns `shares` from `owner_` and pays `assets` to `receiver`. `fee_` (asset units, already inside
    ///      `shares`) stays lent and is handed to the fee recipients as shares, so the share price does not move.
    function _exit(address caller, address receiver, address owner_, uint256 assets, uint256 shares, uint256 fee_)
        internal
    {
        if (caller != owner_) _spendAllowance(owner_, caller, shares);

        uint256 principal_ = principalOf[owner_].mulDiv(shares, balanceOf(owner_));
        _setPrincipal(owner_, principalOf[owner_] - principal_);
        totalPrincipal -= principal_;
        if (assets > principal_) realizedYieldOf[owner_] += assets - principal_;

        // priced before the burn, at the same rate the user's shares were priced at
        uint256 feeShares_ = fee_ == 0 ? 0 : Math.min(_convertToShares(fee_, Math.Rounding.Floor), shares);
        _burn(owner_, shares);
        if (feeShares_ != 0) {
            lifetimeWithdrawalFees += fee_;
            uint256 protocolShares_ = _mintFeeShares(feeShares_);
            emit WithdrawalFeeCharged(owner_, fee_, feeShares_ - protocolShares_, protocolShares_);
        }
        fToken.withdraw(assets, receiver, address(this));

        emit Withdraw(caller, receiver, owner_, assets, shares);
    }

    /// @dev share transfers carry their cost basis with them
    function _update(address from, address to, uint256 value) internal override {
        if (value != 0 && from != address(0) && to != address(0) && from != to) {
            uint256 moved_ = principalOf[from].mulDiv(value, balanceOf(from));
            _setPrincipal(from, principalOf[from] - moved_);
            _setPrincipal(to, principalOf[to] + moved_);
        }
        super._update(from, to, value);
    }

    function _setPrincipal(address user, uint256 principal_) internal {
        uint256 old_ = principalOf[user];
        if (old_ == 0 && principal_ != 0) depositors++;
        else if (old_ != 0 && principal_ == 0) depositors--;
        principalOf[user] = principal_;
    }

    /// @dev conversions count fee shares that are owed but not minted yet, so previews are exact
    function _convertToShares(uint256 assets, Math.Rounding rounding) internal view override returns (uint256) {
        (uint256 feeShares_, uint256 totalAssets_,,) = _pendingFees();
        return assets.mulDiv(totalSupply() + feeShares_ + 10 ** _decimalsOffset(), totalAssets_ + 1, rounding);
    }

    function _convertToAssets(uint256 shares, Math.Rounding rounding) internal view override returns (uint256) {
        (uint256 feeShares_, uint256 totalAssets_,,) = _pendingFees();
        return shares.mulDiv(totalAssets_ + 1, totalSupply() + feeShares_ + 10 ** _decimalsOffset(), rounding);
    }

    /*//////////////////////////////////////////////////////////////
                                 FEES
    //////////////////////////////////////////////////////////////*/

    /// @notice mints any fees owed. Anyone can call it; every deposit and withdrawal does it too.
    function accrueFees() external nonReentrant {
        _accrueFees();
    }

    function _accrueFees() internal {
        (uint256 feeShares_, uint256 totalAssets_, uint256 gain_, uint256 feeAssets_) = _pendingFees();

        lastTotalAssets = totalAssets_;
        lastAccrual = uint64(block.timestamp);
        if (gain_ != 0) lifetimeGrossYield += gain_;
        if (feeShares_ == 0) return;

        lifetimeFees += feeAssets_;
        uint256 protocolShares_ = _mintFeeShares(feeShares_);

        emit FeesAccrued(gain_, feeAssets_, feeShares_ - protocolShares_, protocolShares_);
    }

    /// @dev splits fee shares between Fluid and the integrator
    function _mintFeeShares(uint256 feeShares_) internal returns (uint256 protocolShares_) {
        (address protocolRecipient_, uint16 protocolShareBps_) = factory.protocolFee();
        protocolShares_ = protocolRecipient_ == address(0) ? 0 : feeShares_.mulDiv(protocolShareBps_, BPS);
        if (protocolShares_ != 0) _mint(protocolRecipient_, protocolShares_);
        _mint(feeRecipient, feeShares_ - protocolShares_);
    }

    /// @dev fee recipients cash out fees without paying a fee on them
    function _exempt(address owner_) internal view returns (bool) {
        if (withdrawalFeeBps == 0 || owner_ == feeRecipient) return true;
        (address protocolRecipient_,) = factory.protocolFee();
        return owner_ != address(0) && owner_ == protocolRecipient_;
    }

    /// @dev fee to add on top of `assets` the user receives
    function _feeOnRaw(address owner_, uint256 assets) internal view returns (uint256) {
        return _exempt(owner_) ? 0 : assets.mulDiv(withdrawalFeeBps, BPS, Math.Rounding.Ceil);
    }

    /// @dev fee contained in `assets`, such that (assets - fee) + _feeOnRaw(assets - fee) <= assets
    function _feeOnTotal(address owner_, uint256 assets) internal view returns (uint256) {
        return _exempt(owner_) ? 0 : assets.mulDiv(withdrawalFeeBps, uint256(withdrawalFeeBps) + BPS, Math.Rounding.Ceil);
    }

    function _checkFees(uint16 performanceFeeBps_, uint16 managementFeeBps_, uint16 withdrawalFeeBps_) internal pure {
        if (
            performanceFeeBps_ > MAX_PERFORMANCE_FEE_BPS || managementFeeBps_ > MAX_MANAGEMENT_FEE_BPS
                || withdrawalFeeBps_ > MAX_WITHDRAWAL_FEE_BPS
        ) revert FeeTooHigh();
    }

    /// @return feeShares shares to mint for the fees owed since the last accrual
    /// @return totalAssets_ current total assets
    /// @return gain yield since the last accrual, before fees
    /// @return feeAssets value of the fees owed, in asset units
    function _pendingFees()
        internal
        view
        returns (uint256 feeShares, uint256 totalAssets_, uint256 gain, uint256 feeAssets)
    {
        totalAssets_ = totalAssets();
        uint256 supply_ = totalSupply();
        if (supply_ == 0) return (0, totalAssets_, 0, 0);

        gain = totalAssets_ > lastTotalAssets ? totalAssets_ - lastTotalAssets : 0;
        feeAssets = gain.mulDiv(performanceFeeBps, BPS)
            + totalAssets_.mulDiv(uint256(managementFeeBps) * (block.timestamp - lastAccrual), BPS * YEAR);
        if (feeAssets == 0) return (0, totalAssets_, gain, 0);
        if (feeAssets > totalAssets_ / 2) feeAssets = totalAssets_ / 2; // only reachable after years without any interaction

        // mint so that the new shares are worth exactly feeAssets after dilution
        feeShares = feeAssets.mulDiv(supply_ + 10 ** _decimalsOffset(), totalAssets_ - feeAssets + 1);
    }

    /// @notice fees owed but not minted yet, in asset units
    function pendingFeeAssets() external view returns (uint256 feeAssets) {
        (,,, feeAssets) = _pendingFees();
    }

    function setFees(uint16 performanceFeeBps_, uint16 managementFeeBps_, uint16 withdrawalFeeBps_)
        external
        onlyOwner
        nonReentrant
    {
        _checkFees(performanceFeeBps_, managementFeeBps_, withdrawalFeeBps_);
        _accrueFees(); // settle everything earned so far at the old rates
        performanceFeeBps = performanceFeeBps_;
        managementFeeBps = managementFeeBps_;
        withdrawalFeeBps = withdrawalFeeBps_;
        emit FeesSet(performanceFeeBps_, managementFeeBps_, withdrawalFeeBps_);
    }

    function setFeeRecipient(address feeRecipient_) external onlyOwner nonReentrant {
        if (feeRecipient_ == address(0)) revert ZeroAddress();
        _accrueFees();
        feeRecipient = feeRecipient_;
        emit FeeRecipientSet(feeRecipient_);
    }

    /// @notice recover tokens sent here by mistake or paid as incentives. Can never touch the fToken.
    function rescue(IERC20 token, address to) external onlyOwner {
        if (address(token) == address(fToken)) revert NotRescuable();
        token.safeTransfer(to, token.balanceOf(address(this)));
    }

    /*//////////////////////////////////////////////////////////////
                                 STATS
    //////////////////////////////////////////////////////////////*/

    /// @notice total yield a user has earned through this vault, net of fees (asset units)
    function earnedOf(address user) public view returns (uint256) {
        uint256 value_ = _convertToAssets(balanceOf(user), Math.Rounding.Floor);
        uint256 principal_ = principalOf[user];
        return realizedYieldOf[user] + (value_ > principal_ ? value_ - principal_ : 0);
    }

    struct UserStats {
        uint256 shares;
        uint256 assets;
        uint256 principal;
        uint256 earned;
        uint256 withdrawable;
    }

    function userStats(address user) external view returns (UserStats memory s) {
        s.shares = balanceOf(user);
        s.assets = _convertToAssets(s.shares, Math.Rounding.Floor);
        s.principal = principalOf[user];
        s.earned = earnedOf(user);
        s.withdrawable = maxWithdraw(user);
    }

    struct VaultStats {
        address asset;
        address fToken;
        address owner;
        address feeRecipient;
        uint16 performanceFeeBps;
        uint16 managementFeeBps;
        uint16 withdrawalFeeBps;
        uint256 totalAssets;
        uint256 totalSupply;
        uint256 sharePrice; // assets per one whole share (10 ** decimals())
        uint256 totalPrincipal;
        uint256 depositors;
        uint256 lifetimeGrossYield;
        uint256 lifetimeFees;
        uint256 lifetimeWithdrawalFees;
        uint256 pendingFees;
        uint256 feeRecipientAssets;
    }

    function vaultStats() external view returns (VaultStats memory s) {
        (uint256 feeShares_, uint256 totalAssets_, uint256 gain_, uint256 feeAssets_) = _pendingFees();
        s.asset = asset();
        s.fToken = address(fToken);
        s.owner = owner();
        s.feeRecipient = feeRecipient;
        s.performanceFeeBps = performanceFeeBps;
        s.managementFeeBps = managementFeeBps;
        s.withdrawalFeeBps = withdrawalFeeBps;
        s.totalAssets = totalAssets_;
        s.totalSupply = totalSupply() + feeShares_;
        s.sharePrice = _convertToAssets(10 ** decimals(), Math.Rounding.Floor);
        s.totalPrincipal = totalPrincipal;
        s.depositors = depositors;
        s.lifetimeGrossYield = lifetimeGrossYield + gain_;
        s.lifetimeFees = lifetimeFees + feeAssets_;
        s.lifetimeWithdrawalFees = lifetimeWithdrawalFees;
        s.pendingFees = feeAssets_;
        s.feeRecipientAssets = _convertToAssets(balanceOf(feeRecipient), Math.Rounding.Floor);
    }
}
