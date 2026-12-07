// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {EncipheredPerps, ISequencerUptimeFeed} from "../src/EncipheredPerps.sol";
import {MockUSDC} from "../src/mocks/MockUSDC.sol";

/// Replaces price package verification with a settable price, to test trading logic.
/// Signature verification is tested in SignedPriceTest below and end to end by scripts/test-redstone-local.mjs.
contract PerpsHarness is EncipheredPerps {
    uint256 public mockPx;
    uint256 public mockTsMs;

    constructor(IERC20 usdc_, address owner_, address fee_)
        EncipheredPerps(usdc_, owner_, fee_, ISequencerUptimeFeed(address(0)), _one(), 1)
    {}

    function _one() private pure returns (address[] memory s) {
        s = new address[](1);
        s[0] = address(0x5161);
    }

    function setMockPrice(uint256 px, uint256 tsMs) external {
        mockPx = px;
        mockTsMs = tsMs;
    }

    function _oraclePrice(bytes32) internal view override returns (uint256, uint256) {
        return (mockPx, mockTsMs);
    }
}

contract EncipheredPerpsTest is Test {
    PerpsHarness perps;
    MockUSDC usdc;

    address owner = address(0xA11CE);
    address company = 0x0B6a2a3AB3189B7643e3B81F4e67a9aF78FBDF58;
    address lp = address(0x1111);
    address alice = address(0x2222);
    address bob = address(0x3333);
    bytes32 salt = keccak256("salt");

    function setUp() public {
        vm.warp(1_800_000_000);
        usdc = new MockUSDC();
        perps = new PerpsHarness(IERC20(address(usdc)), owner, company);
        vm.prank(owner);
        perps.addMarket(bytes32("BTC"), "BTC");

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

    function _now() internal view returns (uint256) {
        return vm.getBlockTimestamp();
    }

    /// price signed `delay` seconds after now
    function _price(uint256 px, uint256 delay) internal {
        perps.setMockPrice(px, (_now() + delay) * 1000);
    }

    function _request(address who, bool isLong, uint256 margin, uint256 size) internal returns (uint256 id) {
        bytes32 c = perps.commitmentOf(who, 0, isLong, size, salt);
        vm.prank(who);
        id = perps.open(0, margin, c, hex"deadbeef");
    }

    function _open(address who, bool isLong, uint256 margin, uint256 size) internal returns (uint256 id) {
        id = _request(who, isLong, margin, size);
        _price(100_000e8, 10);
        vm.warp(_now() + 10);
        perps.fillOpen(id);
    }

    function _close(uint256 id, bool isLong, uint256 size, uint256 exitPx, uint256 after_) internal {
        vm.warp(_now() + after_);
        vm.prank(alice);
        perps.close(id, isLong, size, salt);
        _price(exitPx, 5);
        vm.warp(_now() + 5);
        perps.fillClose(id);
    }

    // ------------------------------------------------------------------ open / fill
    function test_openHidesSideAndSize() public {
        uint256 id = _open(alice, true, 100e6, 2_000e6);
        EncipheredPerps.Position memory p = perps.getPosition(id);
        assertEq(uint8(p.status), uint8(EncipheredPerps.Status.Open));
        assertEq(p.size, 0);
        assertEq(p.liqPrice, 0);
        assertEq(p.margin, 100e6);
        assertEq(p.entryPrice, 100_000e8);
        assertEq(perps.reserved(), 900e6);
        assertEq(perps.lockedMargin(), 100e6);
    }

    function test_fillRejectsPriceSignedBeforeRequest() public {
        uint256 id = _request(alice, true, 100e6, 2_000e6);
        perps.setMockPrice(100_000e8, (_now() - 1) * 1000); // a price the trader already knew
        vm.expectRevert(EncipheredPerps.PriceOutOfWindow.selector);
        perps.fillOpen(id);
    }

    function test_fillRejectsPriceAfterWindow() public {
        uint256 id = _request(alice, true, 100e6, 2_000e6);
        _price(100_000e8, 21); // fillWindow = 20s
        vm.warp(_now() + 21);
        vm.expectRevert(EncipheredPerps.PriceOutOfWindow.selector);
        perps.fillOpen(id);
    }

    function test_cannotCloseBeforeFill() public {
        uint256 id = _request(alice, true, 100e6, 2_000e6);
        vm.prank(alice);
        vm.expectRevert(EncipheredPerps.BadStatus.selector);
        perps.close(id, true, 2_000e6, salt);
    }

    function test_unfilledOpenCancelsWithPenalty() public {
        uint256 id = _request(alice, true, 100e6, 2_000e6);
        vm.expectRevert(EncipheredPerps.TooEarly.selector);
        perps.cancelOpen(id);
        vm.warp(_now() + 30 minutes + 1);
        uint256 before = usdc.balanceOf(alice);
        vm.prank(bob);
        perps.cancelOpen(id);
        assertEq(usdc.balanceOf(alice) - before, 95e6);
        assertEq(perps.poolAssets(), 50_005e6);
        assertEq(perps.reserved(), 0);
        assertEq(perps.lockedMargin(), 0);
        vm.expectRevert(EncipheredPerps.BadStatus.selector);
        perps.fillOpen(id);
    }

    // ------------------------------------------------------------------ close / settle
    function test_longProfitSettlesAfterWindow() public {
        uint256 id = _open(alice, true, 100e6, 2_000e6); // 20x
        _close(id, true, 2_000e6, 101_000e8, 1 hours - 20); // +1% -> +20 USDC, 1h after the open request

        vm.expectRevert(EncipheredPerps.TooEarly.selector);
        perps.settle(id);

        vm.warp(_now() + 31 minutes);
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
        _close(id, false, 1_000e6, 99_000e8, 10 minutes);
        EncipheredPerps.Position memory p = perps.getPosition(id);
        assertEq(uint8(p.status), uint8(EncipheredPerps.Status.Closing));
        assertEq(p.payout, 100e6 + 10e6 - 0.5e6 - 0.1e6);
    }

    function test_closeRevealsThenFillPrices() public {
        uint256 id = _open(alice, true, 100e6, 2_000e6);
        vm.warp(_now() + 1 hours);
        vm.prank(alice);
        perps.close(id, true, 2_000e6, salt);
        EncipheredPerps.Position memory p = perps.getPosition(id);
        assertEq(uint8(p.status), uint8(EncipheredPerps.Status.ClosePending));
        assertEq(p.size, 2_000e6);
        assertEq(p.liqPrice, 95_500e8);
        // the exit price must be signed after the close request
        perps.setMockPrice(105_000e8, (_now() - 1) * 1000);
        vm.expectRevert(EncipheredPerps.PriceOutOfWindow.selector);
        perps.fillClose(id);
    }

    function test_badRevealRejected() public {
        uint256 id = _open(alice, true, 100e6, 2_000e6);
        vm.startPrank(alice);
        vm.expectRevert(EncipheredPerps.BadReveal.selector);
        perps.close(id, false, 2_000e6, salt); // lies about side
        vm.expectRevert(EncipheredPerps.BadReveal.selector);
        perps.close(id, true, 3_000e6, salt); // lies about size
        vm.stopPrank();
    }

    function test_onlyTraderCanClose() public {
        uint256 id = _open(alice, true, 100e6, 2_000e6);
        vm.prank(bob);
        vm.expectRevert(EncipheredPerps.NotTrader.selector);
        perps.close(id, true, 2_000e6, salt);
    }

    function test_leverageAboveMaxRejectedAtReveal() public {
        uint256 id = _open(alice, true, 10e6, 600e6); // 60x > 50x
        vm.prank(alice);
        vm.expectRevert(EncipheredPerps.BadReveal.selector);
        perps.close(id, true, 600e6, salt);
    }

    function test_closePastLiquidationPaysNothing() public {
        uint256 id = _open(alice, true, 100e6, 5_000e6);
        _close(id, true, 5_000e6, 97_000e8, 1 hours);
        EncipheredPerps.Position memory p = perps.getPosition(id);
        assertEq(uint8(p.status), uint8(EncipheredPerps.Status.Liquidated));
        assertEq(perps.poolAssets(), 50_100e6);
        assertEq(perps.reserved(), 0);
    }

    function test_profitIsCapped() public {
        uint256 id = _open(alice, true, 100e6, 5_000e6); // 50x
        _close(id, true, 5_000e6, 150_000e8, 1 hours); // +50% -> +2500 USDC uncapped
        EncipheredPerps.Position memory p = perps.getPosition(id);
        assertEq(p.payout, 1_000e6); // margin * (1 + 9)
        assertEq(p.protocolCut, 0);
        vm.warp(_now() + 31 minutes);
        perps.settle(id);
        assertEq(perps.poolAssets(), 50_000e6 - 900e6);
    }

    // ------------------------------------------------------------------ challenges
    function test_challengeLiquidatesPositionThatDippedAndRecovered() public {
        uint256 id = _open(alice, true, 100e6, 5_000e6); // 50x, liq at -1.8%
        uint256 dipTs = (_now() + 1 hours) * 1000; // price was 98,000 an hour in
        _close(id, true, 5_000e6, 103_000e8, 2 hours); // recovered to +3%
        EncipheredPerps.Position memory p = perps.getPosition(id);
        assertEq(p.liqPrice, 98_200e8);
        assertGt(p.payout, 100e6); // would be paid without a challenge

        uint256 poolBefore = perps.poolAssets();
        perps.setMockPrice(98_000e8, dipTs);
        vm.prank(bob);
        perps.challenge(id);
        p = perps.getPosition(id);
        assertEq(uint8(p.status), uint8(EncipheredPerps.Status.Liquidated));
        assertEq(usdc.balanceOf(bob), 10_000e6 + 5e6); // 5% reward
        assertEq(perps.poolAssets(), poolBefore + 95e6);
        assertEq(perps.reserved(), 0);

        vm.expectRevert(EncipheredPerps.BadStatus.selector);
        perps.settle(id);
    }

    function test_challengeWithPriceBeforeEntryFails() public {
        uint256 id = _open(alice, true, 100e6, 5_000e6);
        uint256 entryTs = perps.getPosition(id).entryPriceTime;
        _close(id, true, 5_000e6, 100_500e8, 1 hours);
        perps.setMockPrice(97_000e8, entryTs - 1000);
        vm.expectRevert(EncipheredPerps.PriceOutOfWindow.selector);
        perps.challenge(id);
    }

    function test_challengeWithPriceAfterExitFails() public {
        uint256 id = _open(alice, true, 100e6, 5_000e6);
        _close(id, true, 5_000e6, 100_500e8, 1 hours);
        uint256 exitTs = perps.getPosition(id).exitPriceTime;
        perps.setMockPrice(97_000e8, exitTs + 1000);
        vm.expectRevert(EncipheredPerps.PriceOutOfWindow.selector);
        perps.challenge(id);
    }

    function test_challengeWithNonCrossingPriceFails() public {
        uint256 id = _open(alice, true, 100e6, 5_000e6);
        uint256 ts = (_now() + 30 minutes) * 1000;
        _close(id, true, 5_000e6, 100_500e8, 1 hours);
        perps.setMockPrice(99_000e8, ts); // -1%, above liq
        vm.expectRevert(EncipheredPerps.NotLiquidating.selector);
        perps.challenge(id);
    }

    function test_challengeAfterWindowFails() public {
        uint256 id = _open(alice, true, 100e6, 5_000e6);
        uint256 ts = (_now() + 30 minutes) * 1000;
        _close(id, true, 5_000e6, 100_500e8, 1 hours);
        vm.warp(_now() + 31 minutes);
        perps.setMockPrice(97_000e8, ts);
        vm.expectRevert(EncipheredPerps.TooLate.selector);
        perps.challenge(id);
    }

    // ------------------------------------------------------------------ limits / expiry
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
        vm.warp(_now() + 14 days + 1);
        vm.prank(alice);
        vm.expectRevert(EncipheredPerps.TooLate.selector);
        perps.close(id, true, 2_000e6, salt);
        vm.prank(bob);
        perps.expire(id);
        assertEq(usdc.balanceOf(bob), 10_000e6 + 1e6);
        assertEq(perps.poolAssets(), 50_000e6 + 99e6);
    }

    function test_unfilledCloseExpires() public {
        uint256 id = _open(alice, true, 100e6, 2_000e6);
        vm.prank(alice);
        perps.close(id, true, 2_000e6, salt);
        vm.expectRevert(EncipheredPerps.TooEarly.selector);
        perps.expire(id);
        vm.warp(_now() + 14 days + 1);
        perps.expire(id);
        assertEq(uint8(perps.getPosition(id).status), uint8(EncipheredPerps.Status.Expired));
    }

    function test_priceViewRejectsStale() public {
        perps.setMockPrice(100_000e8, (_now() - 61) * 1000);
        vm.expectRevert(EncipheredPerps.StalePrice.selector);
        perps.price(0);
        perps.setMockPrice(100_000e8, (_now() - 60) * 1000);
        (uint256 px,) = perps.price(0);
        assertEq(px, 100_000e8);
    }

    function test_lpWithdrawCooldownAndReservation() public {
        uint256 shares = perps.sharesOf(lp);
        _open(alice, true, 1_000e6, 10_000e6); // reserves 9,000
        vm.prank(lp);
        perps.requestWithdraw(shares);
        vm.prank(lp);
        vm.expectRevert(EncipheredPerps.TooEarly.selector);
        perps.withdraw();
        vm.warp(_now() + 1 days);
        vm.prank(lp);
        vm.expectRevert(EncipheredPerps.PoolCapacity.selector);
        perps.withdraw(); // cannot pull reserved liquidity
    }

    function test_lpRoundTrip() public {
        uint256 shares = perps.sharesOf(lp);
        vm.startPrank(lp);
        perps.requestWithdraw(shares);
        vm.warp(_now() + 1 days);
        uint256 got = perps.withdraw();
        vm.stopPrank();
        assertApproxEqAbs(got, 50_000e6, 1);
    }

    function test_ownerCannotPauseExits() public {
        uint256 id = _open(alice, true, 100e6, 2_000e6);
        vm.prank(owner);
        perps.setOpensPaused(true);
        _close(id, true, 2_000e6, 100_500e8, 1 hours);
        vm.warp(_now() + 31 minutes);
        perps.settle(id);
        vm.prank(alice);
        vm.expectRevert(EncipheredPerps.Paused.selector);
        perps.open(0, 100e6, bytes32(0), "");
    }

    function test_paramLimits() public {
        vm.startPrank(owner);
        vm.expectRevert(EncipheredPerps.BadParam.selector);
        perps.setParams(101, 5, 1, 3000, 30 minutes, 20, 1 days);
        vm.expectRevert(EncipheredPerps.BadParam.selector);
        perps.setParams(50, 51, 1, 3000, 30 minutes, 20, 1 days);
        vm.expectRevert(EncipheredPerps.BadParam.selector);
        perps.setParams(50, 5, 1, 3000, 1 minutes, 20, 1 days);
        vm.expectRevert(EncipheredPerps.BadParam.selector);
        perps.setParams(50, 5, 1, 3000, 30 minutes, 5, 1 days); // fill window too short
        vm.expectRevert(EncipheredPerps.BadParam.selector);
        perps.setParams(50, 5, 1, 3000, 30 minutes, 3 minutes, 1 days); // too long
        vm.expectRevert(EncipheredPerps.BadParam.selector);
        perps.addMarket(bytes32(0), "X");
        vm.stopPrank();
        vm.prank(alice);
        vm.expectRevert(EncipheredPerps.NotOwner.selector);
        perps.setOpensPaused(true);
    }

    /// Pool solvency: after any open/close/settle sequence the contract always holds enough USDC.
    function testFuzz_solvency(uint64 marginRaw, uint64 levRaw, int64 moveBps, bool isLong) public {
        uint256 margin = bound(marginRaw, 1e6, 1_000e6);
        uint256 lev = bound(levRaw, 1, 50);
        int256 mv = int256(bound(moveBps, -5_000, 5_000));
        uint256 size = margin * lev;
        uint256 id = _open(alice, isLong, margin, size);
        uint256 newPrice = uint256(int256(100_000e8) + int256(100_000e8) * mv / 10_000);
        _close(id, isLong, size, newPrice, 2 hours);
        vm.warp(_now() + 31 minutes);
        EncipheredPerps.Position memory p = perps.getPosition(id);
        if (p.status == EncipheredPerps.Status.Closing) perps.settle(id);
        assertGe(usdc.balanceOf(address(perps)), perps.poolAssets() + perps.lockedMargin());
        assertGe(perps.poolAssets(), perps.reserved());
    }
}

/// Real price package verification: signatures from signer keys appended to calldata.
contract SignedPriceTest is Test {
    EncipheredPerps perps;
    MockUSDC usdc;
    address owner = address(0xA11CE);
    address company = 0x0B6a2a3AB3189B7643e3B81F4e67a9aF78FBDF58;
    address alice = address(0x2222);
    uint256[3] keys = [uint256(0xA1), 0xA2, 0xA3];
    bytes32 salt = keccak256("salt");
    bytes32 constant BTC = bytes32("BTC");

    function setUp() public {
        vm.warp(1_800_000_000);
        usdc = new MockUSDC();
        address[] memory s = new address[](3);
        for (uint256 i; i < 3; ++i) s[i] = vm.addr(keys[i]);
        perps = new EncipheredPerps(IERC20(address(usdc)), owner, company, ISequencerUptimeFeed(address(0)), s, 2);
        vm.prank(owner);
        perps.addMarket(BTC, "BTC");
        usdc.mint(address(this), 100_000e6);
        usdc.approve(address(perps), type(uint256).max);
        perps.deposit(50_000e6);
        usdc.mint(alice, 1_000e6);
        vm.prank(alice);
        usdc.approve(address(perps), type(uint256).max);
    }

    function _sig(uint256 key, bytes32 fid, uint256 px, uint256 ts) internal view returns (bytes memory) {
        bytes32 h = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", perps.priceHash(fid, px, ts)));
        (uint8 v, bytes32 r, bytes32 s_) = vm.sign(key, h);
        return abi.encodePacked(r, s_, v);
    }

    function _pkg(bytes32 fid, uint256 px, uint256 ts, bytes memory sigs, uint8 n) internal pure returns (bytes memory) {
        return abi.encodePacked(fid, px, ts, sigs, n, bytes8(0x454e435052494345));
    }

    function _two(bytes32 fid, uint256 px, uint256 ts) internal view returns (bytes memory) {
        return _pkg(fid, px, ts, abi.encodePacked(_sig(keys[0], fid, px, ts), _sig(keys[2], fid, px, ts)), 2);
    }

    function _request() internal returns (uint256 id) {
        bytes32 c = perps.commitmentOf(alice, 0, true, 2_000e6, salt);
        vm.prank(alice);
        id = perps.open(0, 100e6, c, "");
    }

    function _fill(uint256 id, bytes memory pkg) internal returns (bool ok, bytes memory ret) {
        return address(perps).call(abi.encodePacked(abi.encodeCall(perps.fillOpen, (id)), pkg));
    }

    function _err(bytes memory ret) internal pure returns (bytes4 sel) {
        assembly { sel := mload(add(ret, 32)) }
    }

    function test_fillWithTwoSignatures() public {
        uint256 id = _request();
        uint256 ts = (block.timestamp + 10) * 1000;
        vm.warp(block.timestamp + 10);
        (bool ok,) = _fill(id, _two(BTC, 100_000e8, ts));
        assertTrue(ok);
        EncipheredPerps.Position memory p = perps.getPosition(id);
        assertEq(p.entryPrice, 100_000e8);
        assertEq(p.entryPriceTime, ts);
    }

    function test_rejectsBadPackages() public {
        uint256 id = _request();
        uint256 ts = (block.timestamp + 10) * 1000;
        vm.warp(block.timestamp + 10);
        bytes memory one = _sig(keys[0], BTC, 100_000e8, ts);
        bytes memory stranger = _sig(0xBEEF, BTC, 100_000e8, ts);
        bool ok;
        bytes memory ret;

        (ok, ret) = _fill(id, _pkg(BTC, 100_000e8, ts, one, 1)); // below threshold
        assertEq(_err(ret), EncipheredPerps.NotEnoughSigners.selector);
        (ok, ret) = _fill(id, _pkg(BTC, 100_000e8, ts, abi.encodePacked(one, one), 2)); // same signer twice
        assertEq(_err(ret), EncipheredPerps.NotEnoughSigners.selector);
        (ok, ret) = _fill(id, _pkg(BTC, 100_000e8, ts, abi.encodePacked(one, stranger), 2)); // unknown key
        assertEq(_err(ret), EncipheredPerps.NotEnoughSigners.selector);
        bytes memory signed = _two(BTC, 100_000e8, ts);
        signed[63] = bytes1(uint8(signed[63]) ^ 1); // tamper with the price
        (ok, ret) = _fill(id, signed);
        assertEq(_err(ret), EncipheredPerps.NotEnoughSigners.selector);
        (ok, ret) = _fill(id, _two(bytes32("ETH"), 100_000e8, ts)); // other feed
        assertEq(_err(ret), EncipheredPerps.WrongFeed.selector);
        (ok, ret) = _fill(id, ""); // no package
        assertEq(_err(ret), EncipheredPerps.NoPrice.selector);
        uint256 future = (block.timestamp + 61) * 1000;
        (ok, ret) = _fill(id, _two(BTC, 100_000e8, future));
        assertEq(_err(ret), EncipheredPerps.PriceOutOfWindow.selector);
        assertFalse(ok);
        assertEq(uint8(perps.getPosition(id).status), uint8(EncipheredPerps.Status.Pending));
    }

    function test_priceView() public view {
        uint256 ts = block.timestamp * 1000;
        (bool ok, bytes memory ret) =
            address(perps).staticcall(abi.encodePacked(abi.encodeCall(perps.price, (0)), _two(BTC, 42e8, ts)));
        assertTrue(ok);
        (uint256 px, uint256 t) = abi.decode(ret, (uint256, uint256));
        assertEq(px, 42e8);
        assertEq(t, ts);
    }

    function test_signerChangesAreDelayed() public {
        address[] memory next = new address[](1);
        next[0] = vm.addr(0xB1);
        vm.prank(alice);
        vm.expectRevert(EncipheredPerps.NotOwner.selector);
        perps.proposeSigners(next, 1);

        vm.prank(owner);
        perps.proposeSigners(next, 1);
        vm.expectRevert(EncipheredPerps.TooEarly.selector);
        perps.applySigners();
        assertEq(perps.signers().length, 3); // old set still in force

        vm.warp(block.timestamp + 2 days);
        perps.applySigners(); // anyone
        assertEq(perps.signers().length, 1);
        assertEq(perps.signerThreshold(), 1);
        assertEq(perps.signerIndex(vm.addr(keys[0])), 0);
        assertEq(perps.signerIndex(next[0]), 1);
    }

    function test_removeSignerIsInstantAndCanStopPrices() public {
        vm.startPrank(owner);
        perps.removeSigner(vm.addr(keys[2]));
        perps.removeSigner(vm.addr(keys[1]));
        vm.stopPrank();
        assertEq(perps.signers().length, 1);
        uint256 id = _request();
        uint256 ts = (block.timestamp + 10) * 1000;
        vm.warp(block.timestamp + 10);
        (, bytes memory ret) = _fill(id, _two(BTC, 100_000e8, ts)); // only key 0 still counts, threshold 2
        assertEq(_err(ret), EncipheredPerps.NotEnoughSigners.selector);
    }

    function test_badSignerSets() public {
        address[] memory s = new address[](2);
        s[0] = address(1);
        s[1] = address(1);
        vm.startPrank(owner);
        vm.expectRevert(EncipheredPerps.BadParam.selector);
        perps.proposeSigners(s, 1); // duplicate
        s[1] = address(2);
        vm.expectRevert(EncipheredPerps.BadParam.selector);
        perps.proposeSigners(s, 3); // threshold above count
        vm.expectRevert(EncipheredPerps.BadParam.selector);
        perps.proposeSigners(s, 0);
        vm.stopPrank();
    }
}
