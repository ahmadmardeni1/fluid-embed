// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {FluidFeeVault} from "../src/FluidFeeVault.sol";
import {FluidFeeVaultFactory, IFluidLendingFactory} from "../src/FluidFeeVaultFactory.sol";

/// Runs against a fork of Ethereum mainnet and the real Fluid fTokens.
///   forge test --fork-url $ETH_RPC_URL
contract FluidFeeVaultTest is Test {
    address constant LENDING_FACTORY = 0x54B91A0D94cb471F37f949c60F7Fa7935b551D03;
    IERC4626 constant F_USDC = IERC4626(0x9Fb7b4477576Fe5B32be4C1843aFB1e55F251B33);
    IERC4626 constant F_USDT = IERC4626(0x5C20B550819128074FD538Edf79791733ccEdd18);
    IERC20 constant USDC = IERC20(0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48);
    IERC20 constant USDT = IERC20(0xdAC17F958D2ee523a2206206994597C13D831ec7);

    address fluid = makeAddr("fluid");
    address integrator = makeAddr("integrator");
    address treasury = makeAddr("integratorTreasury");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");

    FluidFeeVaultFactory factory;
    FluidFeeVault vault;

    function setUp() public {
        factory = new FluidFeeVaultFactory(fluid, IFluidLendingFactory(LENDING_FACTORY));
        vault = FluidFeeVault(
            factory.createVault(F_USDC, integrator, treasury, 1000, 0, 0, "Acme USDC Earn", "acUSDC")
        );
        deal(address(USDC), alice, 1_000_000e6);
        deal(address(USDC), bob, 1_000_000e6);
        vm.prank(alice);
        USDC.approve(address(vault), type(uint256).max);
        vm.prank(bob);
        USDC.approve(address(vault), type(uint256).max);
    }

    function test_registry() public view {
        assertEq(factory.vaultsOf(integrator).length, 1);
        assertTrue(factory.isVault(address(vault)));
        assertEq(vault.asset(), address(USDC));
        assertEq(vault.owner(), integrator);
        assertEq(vault.decimals(), 12);
    }

    function test_rejectsNonFToken() public {
        vm.expectRevert(FluidFeeVaultFactory.NotFToken.selector);
        factory.createVault(IERC4626(address(USDC)), integrator, treasury, 1000, 0, 0, "x", "x");
    }

    function test_feeCaps() public {
        vm.expectRevert(FluidFeeVault.FeeTooHigh.selector);
        factory.createVault(F_USDC, integrator, treasury, 5001, 0, 0, "x", "x");
        vm.expectRevert(FluidFeeVault.FeeTooHigh.selector);
        factory.createVault(F_USDC, integrator, treasury, 0, 501, 0, "x", "x");
        vm.prank(integrator);
        vm.expectRevert(FluidFeeVault.FeeTooHigh.selector);
        vault.setFees(5001, 0, 0);
        vm.prank(alice);
        vm.expectRevert();
        vault.setFees(100, 0, 0);
    }

    function test_depositGoesToFluid() public {
        vm.prank(alice);
        uint256 shares = vault.deposit(10_000e6, alice);

        assertEq(USDC.balanceOf(address(vault)), 0, "vault holds no idle USDC");
        assertGt(F_USDC.balanceOf(address(vault)), 0, "vault holds fUSDC");
        assertApproxEqAbs(vault.totalAssets(), 10_000e6, 2);
        assertApproxEqAbs(vault.convertToAssets(shares), 10_000e6, 2);
        assertEq(vault.principalOf(alice), 10_000e6);
        assertEq(vault.depositors(), 1);
    }

    function test_performanceFee() public {
        vm.prank(alice);
        vault.deposit(100_000e6, alice);

        skip(90 days);

        uint256 total = vault.totalAssets();
        uint256 gross = total - vault.lastTotalAssets();
        assertGt(gross, 0, "fUSDC accrued yield");

        // before anything is minted, views already show values net of fees
        assertApproxEqAbs(vault.pendingFeeAssets(), gross / 10, 1);
        assertApproxEqAbs(vault.earnedOf(alice), gross - gross / 10, 3);

        vault.accrueFees();
        assertApproxEqAbs(vault.convertToAssets(vault.balanceOf(treasury)), gross / 10, 3, "integrator got 10% of yield");
        assertApproxEqAbs(vault.lifetimeFees(), gross / 10, 1);
        assertEq(vault.lifetimeGrossYield(), gross);

        // user exits with principal + 90% of the yield
        uint256 before = USDC.balanceOf(alice);
        vm.startPrank(alice);
        vault.redeem(vault.balanceOf(alice), alice, alice);
        vm.stopPrank();
        uint256 got = USDC.balanceOf(alice) - before;
        assertApproxEqAbs(got, 100_000e6 + gross - gross / 10, 5);
        assertApproxEqAbs(vault.realizedYieldOf(alice), gross - gross / 10, 5);
        assertEq(vault.principalOf(alice), 0);
        assertEq(vault.depositors(), 0, "fee recipient is not counted as a depositor");

        // integrator can cash out its fee shares like any other holder
        vm.startPrank(treasury);
        vault.redeem(vault.balanceOf(treasury), treasury, treasury);
        vm.stopPrank();
        assertApproxEqAbs(USDC.balanceOf(treasury), gross / 10, 5);
    }

    function test_feeOnlyOnYieldEarnedWhileInVault() public {
        vm.prank(alice);
        vault.deposit(100_000e6, alice);
        skip(30 days);
        // bob joins after a month: he must not pay for, or share in, alice's first month
        vm.prank(bob);
        vault.deposit(100_000e6, bob);
        assertApproxEqAbs(vault.earnedOf(bob), 0, 2);
        uint256 aliceMonth1 = vault.earnedOf(alice);
        assertGt(aliceMonth1, 0);

        skip(30 days);
        uint256 aliceMonth2 = vault.earnedOf(alice) - aliceMonth1;
        // same capital, same period, same net yield (alice has slightly more capital from month 1)
        assertApproxEqRel(vault.earnedOf(bob), aliceMonth2, 0.01e18);
    }

    function test_managementFee() public {
        FluidFeeVault v = FluidFeeVault(
            factory.createVault(F_USDC, integrator, treasury, 0, 100, 0, "Acme USDC Managed", "acmUSDC")
        );
        vm.startPrank(alice);
        USDC.approve(address(v), type(uint256).max);
        v.deposit(100_000e6, alice);
        vm.stopPrank();

        skip(365 days);
        uint256 total = v.totalAssets();
        v.accrueFees();
        // 1% of assets per year
        assertApproxEqRel(v.convertToAssets(v.balanceOf(treasury)), total / 100, 0.0001e18);
    }

    function test_protocolFeeShare() public {
        vm.prank(fluid);
        factory.setProtocolFee(fluid, 2000); // Fluid takes 20% of the integrator's fee

        vm.prank(alice);
        vault.deposit(100_000e6, alice);
        skip(90 days);
        uint256 gross = vault.totalAssets() - vault.lastTotalAssets();
        vault.accrueFees();

        uint256 fee = gross / 10;
        assertApproxEqAbs(vault.convertToAssets(vault.balanceOf(fluid)), fee / 5, 3);
        assertApproxEqAbs(vault.convertToAssets(vault.balanceOf(treasury)), fee - fee / 5, 3);

        vm.prank(fluid);
        vm.expectRevert(FluidFeeVaultFactory.ShareTooHigh.selector);
        factory.setProtocolFee(fluid, 2501);
    }

    function test_changingFeesSettlesAtOldRate() public {
        vm.prank(alice);
        vault.deposit(100_000e6, alice);
        skip(30 days);
        uint256 gross = vault.totalAssets() - vault.lastTotalAssets();

        vm.prank(integrator);
        vault.setFees(5000, 0, 0);
        // the month already earned was charged at 10%, not 50%
        assertApproxEqAbs(vault.lifetimeFees(), gross / 10, 1);
        assertEq(vault.pendingFeeAssets(), 0);
    }

    function test_transferMovesCostBasis() public {
        vm.prank(alice);
        uint256 shares = vault.deposit(10_000e6, alice);
        vm.prank(alice);
        vault.transfer(bob, shares / 4);
        assertEq(vault.principalOf(alice), 7_500e6);
        assertEq(vault.principalOf(bob), 2_500e6);
        assertEq(vault.totalPrincipal(), 10_000e6);
        assertEq(vault.depositors(), 2);
    }

    function test_usdt() public {
        FluidFeeVault v =
            FluidFeeVault(factory.createVault(F_USDT, integrator, treasury, 1500, 0, 0, "Acme USDT Earn", "acUSDT"));
        deal(address(USDT), alice, 50_000e6);
        vm.startPrank(alice);
        (bool ok,) = address(USDT).call(abi.encodeWithSelector(IERC20.approve.selector, address(v), 50_000e6));
        assertTrue(ok);
        v.deposit(50_000e6, alice);
        skip(30 days);
        uint256 max = v.maxWithdraw(alice);
        assertGt(max, 50_000e6);
        v.withdraw(max, alice, alice);
        vm.stopPrank();
        assertGt(USDT.balanceOf(alice), 50_000e6);
    }

    function test_previewsMatchExecution() public {
        vm.prank(alice);
        vault.deposit(100_000e6, alice);
        skip(45 days);

        uint256 previewShares = vault.previewDeposit(25_000e6);
        vm.prank(bob);
        assertEq(vault.deposit(25_000e6, bob), previewShares);

        skip(10 days);
        uint256 previewAssets = vault.previewRedeem(vault.balanceOf(bob));
        vm.startPrank(bob);
        assertEq(vault.redeem(vault.balanceOf(bob), bob, bob), previewAssets);
        vm.stopPrank();
    }

    /*//////////////////////////////////////////////////////////////
                            WITHDRAWAL FEE
    //////////////////////////////////////////////////////////////*/

    function _exitFeeVault(uint16 performanceBps, uint16 withdrawalBps) internal returns (FluidFeeVault v) {
        v = FluidFeeVault(
            factory.createVault(F_USDC, integrator, treasury, performanceBps, 0, withdrawalBps, "Acme USDC Exit", "acxUSDC")
        );
        vm.prank(alice);
        USDC.approve(address(v), type(uint256).max);
        vm.prank(bob);
        USDC.approve(address(v), type(uint256).max);
    }

    function test_withdrawalFeeCap() public {
        vm.expectRevert(FluidFeeVault.FeeTooHigh.selector);
        factory.createVault(F_USDC, integrator, treasury, 0, 0, 101, "x", "x");
        vm.prank(integrator);
        vm.expectRevert(FluidFeeVault.FeeTooHigh.selector);
        vault.setFees(1000, 0, 101);
        vm.prank(integrator);
        vault.setFees(1000, 0, 100);
        assertEq(vault.withdrawalFeeBps(), 100);
        vm.prank(alice);
        vm.expectRevert();
        vault.setFees(0, 0, 0);
    }

    function test_withdrawalFee_withdraw() public {
        FluidFeeVault v = _exitFeeVault(0, 100); // 1% on withdrawals, nothing else
        vm.prank(alice);
        v.deposit(100_000e6, alice);
        vm.prank(bob);
        v.deposit(40_000e6, bob);

        uint256 priceBefore = v.convertToAssets(1e18);
        uint256 bobValueBefore = v.convertToAssets(v.balanceOf(bob));
        uint256 expectedShares = v.previewWithdraw(50_000e6);
        uint256 balBefore = USDC.balanceOf(alice);

        vm.prank(alice);
        uint256 burned = v.withdraw(50_000e6, alice, alice);

        assertEq(burned, expectedShares, "preview matches");
        assertEq(USDC.balanceOf(alice) - balBefore, 50_000e6, "receives exactly what was asked");
        assertEq(v.lifetimeWithdrawalFees(), 500e6, "1% of the amount withdrawn");
        assertApproxEqAbs(v.convertToAssets(v.balanceOf(treasury)), 500e6, 2, "fee sits with the fee recipient as shares");
        assertApproxEqAbs(v.convertToAssets(v.balanceOf(alice)), 100_000e6 - 50_500e6, 3, "alice paid the fee on top");
        // nobody else is touched: same share price, same value for bob, and the fee is not booked as yield
        // (Fluid's fToken rounds its own burn up by a wei on withdrawals; 1e18 shares are ~1,000,000 USDC)
        assertApproxEqAbs(v.convertToAssets(1e18), priceBefore, 25);
        assertApproxEqAbs(v.convertToAssets(v.balanceOf(bob)), bobValueBefore, 2);
        assertLe(v.vaultStats().lifetimeGrossYield, 5);
        assertEq(v.lifetimeFees(), 0);
    }

    function test_withdrawalFee_redeemAndMax() public {
        FluidFeeVault v = _exitFeeVault(0, 100);
        vm.prank(alice);
        v.deposit(100_000e6, alice);

        uint256 shares = v.balanceOf(alice);
        uint256 preview = v.previewRedeem(shares);
        uint256 max = v.maxWithdraw(alice);
        assertEq(preview, max, "max withdraw is the redeem value after the fee");
        // gross 100,000 = net + 1% of net
        assertApproxEqAbs(max, uint256(100_000e6) * 10_000 / 10_100, 3);

        vm.prank(alice);
        vm.expectRevert();
        v.withdraw(max + 1, alice, alice);

        uint256 snap = vm.snapshotState();
        vm.prank(alice);
        assertEq(v.redeem(shares, alice, alice), preview, "redeem pays the preview");
        assertEq(v.balanceOf(alice), 0);
        assertEq(v.principalOf(alice), 0);
        assertEq(v.depositors(), 0);
        vm.revertToState(snap);

        // withdrawing the maximum by amount also works and leaves at most dust
        vm.prank(alice);
        v.withdraw(max, alice, alice);
        assertLe(v.convertToAssets(v.balanceOf(alice)), 2);
        assertApproxEqAbs(v.convertToAssets(v.balanceOf(treasury)), 100_000e6 - max, 3);
    }

    function test_withdrawalFee_feeRecipientsAreExempt() public {
        vm.prank(fluid);
        factory.setProtocolFee(fluid, 2000);
        FluidFeeVault v = _exitFeeVault(0, 100);
        vm.prank(alice);
        v.deposit(100_000e6, alice);
        vm.startPrank(alice);
        v.redeem(v.balanceOf(alice), alice, alice);
        vm.stopPrank();

        uint256 fee = v.lifetimeWithdrawalFees();
        assertApproxEqAbs(fee, 100_000e6 - uint256(100_000e6) * 10_000 / 10_100, 3);
        uint256 treasuryValue = v.convertToAssets(v.balanceOf(treasury));
        uint256 fluidValue = v.convertToAssets(v.balanceOf(fluid));
        assertApproxEqAbs(fluidValue, fee / 5, 3, "Fluid's share of the fee");
        assertApproxEqAbs(treasuryValue, fee - fee / 5, 3);

        // both cash out in full: no fee on fees
        vm.startPrank(treasury);
        assertApproxEqAbs(v.redeem(v.balanceOf(treasury), treasury, treasury), treasuryValue, 1);
        vm.stopPrank();
        vm.startPrank(fluid);
        assertApproxEqAbs(v.redeem(v.balanceOf(fluid), fluid, fluid), fluidValue, 1);
        vm.stopPrank();
        assertEq(v.lifetimeWithdrawalFees(), fee, "no new fee was charged");
        assertEq(v.totalSupply(), 0);
        assertLe(v.totalAssets(), 3, "vault is empty");
    }

    function test_withdrawalFee_withPerformanceFeeAndAllowance() public {
        FluidFeeVault v = _exitFeeVault(1000, 50); // 10% of yield, 0.5% on withdrawals
        vm.prank(alice);
        v.deposit(100_000e6, alice);
        skip(60 days);

        FluidFeeVault.VaultStats memory s = v.vaultStats();
        uint256 gross = s.lifetimeGrossYield;
        assertGt(gross, 0);
        assertApproxEqAbs(s.lifetimeFees, gross / 10, 2);

        // bob withdraws for alice with an allowance: the fee still applies, the allowance covers the fee shares
        uint256 shares = v.previewWithdraw(10_000e6);
        vm.prank(alice);
        v.approve(bob, shares);
        vm.prank(bob);
        assertEq(v.withdraw(10_000e6, bob, alice), shares);
        assertEq(v.allowance(alice, bob), 0);

        s = v.vaultStats();
        assertEq(s.lifetimeWithdrawalFees, 50e6, "0.5% of 10,000");
        assertApproxEqAbs(s.lifetimeFees, gross / 10, 2, "withdrawal fee is not counted as a performance fee");
        assertApproxEqAbs(s.lifetimeGrossYield, gross, 2, "and not as yield");
        assertApproxEqAbs(v.convertToAssets(v.balanceOf(treasury)), gross / 10 + 50e6, 4);

        // turning the fee off applies to later withdrawals
        vm.prank(integrator);
        v.setFees(1000, 0, 0);
        uint256 value = v.convertToAssets(v.balanceOf(alice));
        vm.startPrank(alice);
        assertApproxEqAbs(v.redeem(v.balanceOf(alice), alice, alice), value, 1);
        vm.stopPrank();
        assertEq(v.vaultStats().lifetimeWithdrawalFees, 50e6);
    }

    /// forge-config: default.fuzz.runs = 48
    function testFuzz_withdrawalFee(uint256 amount, uint16 bps, uint256 part) public {
        amount = bound(amount, 100e6, 500_000e6);
        bps = uint16(bound(bps, 0, 100));
        part = bound(part, 100, 10_000); // Fluid itself refuses dust-sized operations, so stay above 1 USDC
        FluidFeeVault v = _exitFeeVault(0, bps);
        vm.prank(bob);
        v.deposit(10_000e6, bob);
        vm.prank(alice);
        v.deposit(amount, alice);

        uint256 bobBefore = v.convertToAssets(v.balanceOf(bob));
        uint256 out = v.maxWithdraw(alice) * part / 10_000;
        if (out == 0) return;
        uint256 preview = v.previewWithdraw(out);
        uint256 balBefore = USDC.balanceOf(alice);
        vm.prank(alice);
        assertEq(v.withdraw(out, alice, alice), preview, "preview");
        assertEq(USDC.balanceOf(alice) - balBefore, out, "exact amount out");
        assertEq(v.lifetimeWithdrawalFees(), (out * bps + 9_999) / 10_000, "fee is bps of the amount, rounded up");
        assertGe(v.convertToAssets(v.balanceOf(bob)) + 3, bobBefore, "other holders never pay for it");

        uint256 rest = v.balanceOf(alice);
        if (v.convertToAssets(rest) >= 1e6) {
            uint256 previewRest = v.previewRedeem(rest);
            vm.prank(alice);
            assertEq(v.redeem(rest, alice, alice), previewRest, "full exit pays the preview");
            assertEq(v.principalOf(alice), 0);
        }
        // what left plus what is still lent adds up to what came in (Fluid rounds a few wei its own way)
        assertApproxEqAbs(USDC.balanceOf(alice) - balBefore + v.totalAssets(), amount + 10_000e6, 12, "nothing is lost");
    }

    function test_depositCap() public {
        vm.prank(alice);
        vm.expectRevert();
        factory.setDepositCap(address(F_USDC), 1);

        vm.prank(fluid);
        factory.setDepositCap(address(F_USDC), 10_000e6);
        assertEq(vault.maxDeposit(alice), 10_000e6);

        vm.prank(alice);
        vault.deposit(6_000e6, alice);
        assertApproxEqAbs(vault.maxDeposit(bob), 4_000e6, 2);

        vm.prank(bob);
        vm.expectRevert();
        vault.deposit(5_000e6, bob);
        vm.prank(bob);
        vault.deposit(3_000e6, bob);

        // once yield pushes the vault to its cap nothing more goes in, but everyone can still leave
        skip(3650 days);
        assertEq(vault.maxDeposit(bob), 0);
        vm.startPrank(alice);
        vault.redeem(vault.balanceOf(alice), alice, alice);
        vm.stopPrank();
        assertGt(USDC.balanceOf(alice), 1_000_000e6);

        vm.prank(fluid);
        factory.setDepositCap(address(F_USDC), 0);
        assertGt(vault.maxDeposit(bob), 1_000_000e6);
    }

    function test_rescueCannotTouchFToken() public {
        vm.prank(integrator);
        vm.expectRevert(FluidFeeVault.NotRescuable.selector);
        vault.rescue(IERC20(address(F_USDC)), integrator);
    }

    function test_cannotReinitialize() public {
        vm.expectRevert();
        vault.initialize(F_USDC, alice, alice, 0, 0, 0, "x", "x");
    }
}
