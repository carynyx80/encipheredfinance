// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {EncipheredPerps, AggregatorV3Interface} from "../src/EncipheredPerps.sol";
import {MockUSDC} from "../src/mocks/MockUSDC.sol";
import {MockFeed} from "../src/mocks/MockFeed.sol";

contract EncipheredPerpsTest is Test {
    EncipheredPerps perps;
    MockUSDC usdc;
    MockFeed btc;

    address owner = address(0xA11CE);
    address company = 0x0B6a2a3AB3189B7643e3B81F4e67a9aF78FBDF58;
    address lp = address(0x1111);
    address alice = address(0x2222);
    address bob = address(0x3333);
    bytes32 salt = keccak256("salt");

    function setUp() public {
        vm.warp(1_800_000_000);
        usdc = new MockUSDC();
        btc = new MockFeed(8, 100_000e8);
        perps = new EncipheredPerps(IERC20(address(usdc)), owner, company, AggregatorV3Interface(address(0)));
        vm.prank(owner);
        perps.addMarket(AggregatorV3Interface(address(btc)), "BTC");

        usdc.mint(lp, 100_000e6);
        usdc.mint(alice, 10_000e6);
        usdc.mint(bob, 10_000e6);
        vm.startPrank(lp);
        usdc.approve(address(perps), type(uint256).max);
        perps.deposit(50_000e6);
        vm.stopPrank();
        vm.prank(alice);
        usdc.approve(address(perps), type(uint256).max);
        vm.prank(bob);
        usdc.approve(address(perps), type(uint256).max);
    }

    function _open(address who, bool isLong, uint256 margin, uint256 size) internal returns (uint256 id) {
        bytes32 c = perps.commitmentOf(who, 0, isLong, size, salt);
        vm.prank(who);
        id = perps.open(0, margin, c, hex"deadbeef");
    }

    function _move(int256 newPrice, uint256 dt) internal {
        vm.warp(vm.getBlockTimestamp() + dt);
        btc.setAnswer(newPrice);
    }

    function test_openHidesSideAndSize() public {
        uint256 id = _open(alice, true, 100e6, 2_000e6);
        EncipheredPerps.Position memory p = perps.getPosition(id);
        assertEq(uint8(p.status), uint8(EncipheredPerps.Status.Open));
        assertEq(p.size, 0);
        assertEq(p.liqPrice, 0);
        assertEq(p.margin, 100e6);
        assertEq(perps.reserved(), 900e6);
        assertEq(perps.lockedMargin(), 100e6);
    }

    function test_longProfitSettlesAfterWindow() public {
        uint256 id = _open(alice, true, 100e6, 2_000e6); // 20x
        _move(101_000e8, 1 hours); // +1% -> +20 USDC
        vm.prank(alice);
        perps.close(id, true, 2_000e6, salt);

        vm.expectRevert(EncipheredPerps.TooEarly.selector);
        perps.settle(id);

        vm.warp(vm.getBlockTimestamp() + 31 minutes);
        uint256 before = usdc.balanceOf(alice);
        uint256 companyBefore = usdc.balanceOf(company);
        perps.settle(id);
        // fees: 0.05% trade (1.0) + 0.01%/h * 1h (0.2) = 1.2 USDC
        assertEq(usdc.balanceOf(alice) - before, 100e6 + 20e6 - 1.2e6);
        assertEq(usdc.balanceOf(company) - companyBefore, 1.2e6 * 3_000 / 10_000);
        assertEq(perps.reserved(), 0);
        assertEq(perps.lockedMargin(), 0);
        assertEq(perps.poolAssets(), 50_000e6 - 20e6 + 1.2e6 - 0.36e6);
    }

    function test_shortProfit() public {
        uint256 id = _open(alice, false, 100e6, 1_000e6);
        _move(99_000e8, 10 minutes);
        vm.prank(alice);
        perps.close(id, false, 1_000e6, salt);
        EncipheredPerps.Position memory p = perps.getPosition(id);
        assertEq(p.payout, 100e6 + 10e6 - 0.5e6 - 0.1e6);
    }

    function test_badRevealRejected() public {
        uint256 id = _open(alice, true, 100e6, 2_000e6);
        _move(101_000e8, 1 hours);
        vm.prank(alice);
        vm.expectRevert(EncipheredPerps.BadReveal.selector);
        perps.close(id, false, 2_000e6, salt); // lies about side
        vm.prank(alice);
        vm.expectRevert(EncipheredPerps.BadReveal.selector);
        perps.close(id, true, 3_000e6, salt); // lies about size
    }

    function test_onlyTraderCanClose() public {
        uint256 id = _open(alice, true, 100e6, 2_000e6);
        _move(101_000e8, 1 hours);
        vm.prank(bob);
        vm.expectRevert(EncipheredPerps.NotTrader.selector);
        perps.close(id, true, 2_000e6, salt);
    }

    function test_leverageAboveMaxRejectedAtReveal() public {
        uint256 id = _open(alice, true, 10e6, 600e6); // 60x > 50x
        _move(100_100e8, 1 hours);
        vm.prank(alice);
        vm.expectRevert(EncipheredPerps.BadReveal.selector);
        perps.close(id, true, 600e6, salt);
    }

    function test_challengeLiquidatesPositionThatDippedAndRecovered() public {
        uint256 id = _open(alice, true, 100e6, 5_000e6); // 50x, liq at -1.8%
        _move(98_000e8, 1 hours); // -2%: crossed liquidation
        uint80 dipRound = btc.latestRound();
        _move(103_000e8, 1 hours); // recovered to +3%
        vm.prank(alice);
        perps.close(id, true, 5_000e6, salt);
        EncipheredPerps.Position memory p = perps.getPosition(id);
        assertEq(p.liqPrice, 98_200e8);
        assertGt(p.payout, 100e6); // would have been paid without a challenge

        uint256 poolBefore = perps.poolAssets();
        vm.prank(bob);
        perps.challenge(id, dipRound);
        p = perps.getPosition(id);
        assertEq(uint8(p.status), uint8(EncipheredPerps.Status.Liquidated));
        assertEq(usdc.balanceOf(bob), 10_000e6 + 5e6); // 5% reward
        assertEq(perps.poolAssets(), poolBefore + 95e6);
        assertEq(perps.reserved(), 0);

        vm.expectRevert(EncipheredPerps.BadStatus.selector);
        perps.settle(id);
    }

    function test_challengeWithRoundBeforeOpenFails() public {
        _move(97_000e8, 1 minutes);
        uint80 early = btc.latestRound();
        _move(100_000e8, 1 minutes);
        uint256 id = _open(alice, true, 100e6, 5_000e6);
        _move(100_500e8, 1 hours);
        vm.prank(alice);
        perps.close(id, true, 5_000e6, salt);
        vm.expectRevert(EncipheredPerps.NotLiquidating.selector);
        perps.challenge(id, early);
    }

    function test_challengeWithNonCrossingRoundFails() public {
        uint256 id = _open(alice, true, 100e6, 5_000e6);
        _move(99_000e8, 1 hours); // -1%, above liq
        uint80 r = btc.latestRound();
        _move(100_500e8, 1 hours);
        vm.prank(alice);
        perps.close(id, true, 5_000e6, salt);
        vm.expectRevert(EncipheredPerps.NotLiquidating.selector);
        perps.challenge(id, r);
    }

    function test_closePastLiquidationPaysNothing() public {
        uint256 id = _open(alice, true, 100e6, 5_000e6);
        _move(97_000e8, 1 hours);
        vm.prank(alice);
        perps.close(id, true, 5_000e6, salt);
        EncipheredPerps.Position memory p = perps.getPosition(id);
        assertEq(uint8(p.status), uint8(EncipheredPerps.Status.Liquidated));
        assertEq(perps.poolAssets(), 50_100e6);
    }

    function test_profitIsCapped() public {
        uint256 id = _open(alice, true, 100e6, 5_000e6); // 50x
        _move(150_000e8, 1 hours); // +50% -> +2500 USDC uncapped
        vm.prank(alice);
        perps.close(id, true, 5_000e6, salt);
        EncipheredPerps.Position memory p = perps.getPosition(id);
        assertEq(p.payout, 1_000e6); // margin * (1 + 9)
        assertEq(p.protocolCut, 0);
        vm.warp(vm.getBlockTimestamp() + 31 minutes);
        perps.settle(id);
        assertEq(perps.poolAssets(), 50_000e6 - 900e6);
    }

    function test_openRequiresFreeLiquidity() public {
        vm.prank(owner);
        perps.setCaps(10_000e6, 1_000_000e6);
        usdc.mint(alice, 100_000e6);
        vm.prank(alice);
        vm.expectRevert(EncipheredPerps.PoolCapacity.selector);
        perps.open(0, 6_000e6, bytes32(0), ""); // reserve 54k > 50k
    }

    function test_marginCap() public {
        vm.prank(alice);
        vm.expectRevert(EncipheredPerps.BadAmount.selector);
        perps.open(0, 1_001e6, bytes32(0), "");
    }

    function test_expireForfeitsMargin() public {
        uint256 id = _open(alice, true, 100e6, 2_000e6);
        vm.warp(vm.getBlockTimestamp() + 14 days + 1);
        btc.setAnswer(100_000e8);
        vm.prank(alice);
        vm.expectRevert(EncipheredPerps.TooLate.selector);
        perps.close(id, true, 2_000e6, salt);
        vm.prank(bob);
        perps.expire(id);
        assertEq(usdc.balanceOf(bob), 10_000e6 + 1e6);
        assertEq(perps.poolAssets(), 50_000e6 + 99e6);
    }

    function test_stalePriceBlocksOpen() public {
        vm.warp(vm.getBlockTimestamp() + 4 hours);
        vm.prank(alice);
        vm.expectRevert(EncipheredPerps.StalePrice.selector);
        perps.open(0, 100e6, bytes32(0), "");
    }

    function test_lpWithdrawCooldownAndReservation() public {
        uint256 shares = perps.sharesOf(lp);
        _open(alice, true, 1_000e6, 10_000e6); // reserves 9,000
        vm.prank(lp);
        perps.requestWithdraw(shares);
        vm.prank(lp);
        vm.expectRevert(EncipheredPerps.TooEarly.selector);
        perps.withdraw();
        vm.warp(vm.getBlockTimestamp() + 1 days);
        vm.prank(lp);
        vm.expectRevert(EncipheredPerps.PoolCapacity.selector);
        perps.withdraw(); // cannot pull reserved liquidity
    }

    function test_lpRoundTrip() public {
        uint256 shares = perps.sharesOf(lp);
        vm.startPrank(lp);
        perps.requestWithdraw(shares);
        vm.warp(vm.getBlockTimestamp() + 1 days);
        uint256 got = perps.withdraw();
        vm.stopPrank();
        assertApproxEqAbs(got, 50_000e6, 1);
    }

    function test_ownerCannotPauseExits() public {
        uint256 id = _open(alice, true, 100e6, 2_000e6);
        vm.prank(owner);
        perps.setOpensPaused(true);
        _move(100_500e8, 1 hours);
        vm.prank(alice);
        perps.close(id, true, 2_000e6, salt);
        vm.warp(vm.getBlockTimestamp() + 31 minutes);
        perps.settle(id);
        vm.prank(alice);
        vm.expectRevert(EncipheredPerps.Paused.selector);
        perps.open(0, 100e6, bytes32(0), "");
    }

    function test_paramLimits() public {
        vm.startPrank(owner);
        vm.expectRevert(EncipheredPerps.BadParam.selector);
        perps.setParams(101, 5, 1, 3000, 30 minutes, 3 hours, 1 days);
        vm.expectRevert(EncipheredPerps.BadParam.selector);
        perps.setParams(50, 51, 1, 3000, 30 minutes, 3 hours, 1 days);
        vm.expectRevert(EncipheredPerps.BadParam.selector);
        perps.setParams(50, 5, 1, 3000, 1 minutes, 3 hours, 1 days);
        vm.stopPrank();
        vm.prank(alice);
        vm.expectRevert(EncipheredPerps.NotOwner.selector);
        perps.setOpensPaused(true);
    }

    /// Pool solvency: after any sequence of settlements the contract always holds enough USDC.
    function testFuzz_solvency(uint64 marginRaw, uint64 levRaw, int64 moveBps, bool isLong) public {
        uint256 margin = bound(marginRaw, 1e6, 1_000e6);
        uint256 lev = bound(levRaw, 1, 50);
        int256 mv = int256(bound(moveBps, -5_000, 5_000));
        uint256 size = margin * lev;
        uint256 id = _open(alice, isLong, margin, size);
        int256 newPrice = 100_000e8 + 100_000e8 * mv / 10_000;
        _move(newPrice, 2 hours);
        vm.prank(alice);
        perps.close(id, isLong, size, salt);
        vm.warp(vm.getBlockTimestamp() + 31 minutes);
        EncipheredPerps.Position memory p = perps.getPosition(id);
        if (p.status == EncipheredPerps.Status.Closing) perps.settle(id);
        assertGe(usdc.balanceOf(address(perps)), perps.poolAssets() + perps.lockedMargin());
        assertGe(perps.poolAssets(), perps.reserved());
    }
}
