// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface AggregatorV3Interface {
    function decimals() external view returns (uint8);
    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
    function getRoundData(uint80 roundId)
        external
        view
        returns (uint80, int256 answer, uint256 startedAt, uint256 updatedAt, uint80);
}

/// @title Enciphered Finance: sealed-position perpetuals
/// @notice Non-custodial perps against a USDC liquidity pool, priced by Chainlink.
///
/// Privacy model
/// - Opening a position publishes only: trader address, market, margin, open time and a commitment
///   keccak256(trader, marketId, isLong, size, salt). Side, size, leverage and liquidation price stay
///   hidden while the position is open, so nobody can hunt its liquidation level.
/// - The trader reveals the position when closing. The contract then knows the liquidation price and
///   opens a challenge window: anyone can point to a Chainlink round between open and close whose price
///   crossed that level, which liquidates the position instead of paying it out.
/// - Solvency does not depend on hidden data: size is capped at margin * maxLeverage, payouts are capped
///   at margin * (1 + profitCap), and every open position reserves margin * profitCap from the pool.
///
/// Custody
/// - Trader margin and LP liquidity are held by this contract only. The owner cannot move them. The owner
///   can pause new opens, add markets, tune parameters inside hard limits, and receives the protocol share
///   of fees at `feeRecipient`.
contract EncipheredPerps is ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ------------------------------------------------------------------ constants / hard limits
    uint256 public constant BPS = 10_000;
    uint256 public constant PRICE_DECIMALS = 1e8; // all prices normalised to 8 decimals
    uint256 public constant MAX_LEVERAGE_LIMIT = 100;
    uint256 public constant MAX_TRADE_FEE_BPS = 50; // 0.50%
    uint256 public constant MAX_BORROW_BPS_PER_HOUR = 10; // 0.10% of notional per hour
    uint256 public constant MAINTENANCE_BPS = 1_000; // liquidated when equity < 10% of margin
    uint256 public constant CHALLENGER_REWARD_BPS = 500; // 5% of margin to whoever proves a liquidation
    uint256 public constant EXPIRE_REWARD_BPS = 100; // 1% of margin to whoever expires a stale position
    uint256 public constant MIN_CHALLENGE_WINDOW = 10 minutes;
    uint256 public constant VIRTUAL_SHARES = 1e6; // inflation-attack guard for LP shares

    // ------------------------------------------------------------------ types
    enum Status {
        None,
        Open,
        Closing, // revealed, inside challenge window
        Settled,
        Liquidated,
        Expired
    }

    struct Market {
        AggregatorV3Interface feed;
        uint8 feedDecimals;
        bool enabled;
        string symbol;
    }

    struct Position {
        address trader;
        uint32 marketId;
        Status status;
        bool isLong; // valid after reveal
        uint64 openTime;
        uint64 closeTime;
        uint128 margin; // USDC, 6 decimals
        uint128 size; // notional USDC, valid after reveal
        uint128 entryPrice; // 8 decimals, public: oracle price at open
        uint128 exitPrice; // 8 decimals
        uint128 liqPrice; // 8 decimals, valid after reveal
        uint128 payout; // trader payout if not challenged
        uint128 protocolCut;
        bytes32 commitment;
    }

    // ------------------------------------------------------------------ storage
    IERC20 public immutable usdc;
    AggregatorV3Interface public immutable sequencerFeed; // optional L2 sequencer uptime feed

    address public owner;
    address public pendingOwner;
    address public feeRecipient;
    bool public opensPaused;

    uint256 public maxLeverage = 50;
    uint256 public profitCap = 9; // max payout = margin * (1 + profitCap)
    uint256 public tradeFeeBps = 5; // 0.05% of notional, charged at close
    uint256 public borrowBpsPerHour = 1; // 0.01% of notional per hour
    uint256 public protocolShareBps = 3_000; // 30% of fees to feeRecipient, rest to LPs
    uint256 public challengeWindow = 30 minutes;
    uint256 public maxDuration = 14 days;
    uint256 public maxPriceAge = 3 hours;
    uint256 public lpCooldown = 1 days;

    // launch guardrails (unaudited code: keep these small)
    uint256 public maxMarginPerPosition = 1_000e6;
    uint256 public maxPoolAssets = 100_000e6;

    Market[] public markets;
    Position[] internal _positions;

    // pool accounting
    uint256 public poolAssets; // LP-owned USDC
    uint256 public reserved; // sum of margin * profitCap over open/closing positions
    uint256 public lockedMargin; // trader margin held for open/closing positions
    uint256 public totalShares;
    mapping(address => uint256) public sharesOf;
    mapping(address => uint256) public withdrawShares;
    mapping(address => uint256) public withdrawUnlock;

    // ------------------------------------------------------------------ events
    event MarketAdded(uint256 indexed marketId, address feed, string symbol);
    event MarketEnabled(uint256 indexed marketId, bool enabled);
    event PositionOpened(
        uint256 indexed id,
        address indexed trader,
        uint256 indexed marketId,
        uint256 margin,
        uint256 entryPrice,
        bytes32 commitment,
        bytes encryptedNote
    );
    event PositionRevealed(
        uint256 indexed id, bool isLong, uint256 size, uint256 exitPrice, uint256 liqPrice, uint256 payout
    );
    event PositionSettled(uint256 indexed id, address indexed trader, uint256 payout, uint256 protocolCut);
    event PositionLiquidated(uint256 indexed id, address indexed by, uint80 roundId, uint256 reward);
    event PositionExpired(uint256 indexed id, address indexed by, uint256 reward);
    event LiquidityAdded(address indexed lp, uint256 amount, uint256 shares);
    event WithdrawRequested(address indexed lp, uint256 shares, uint256 unlockTime);
    event LiquidityRemoved(address indexed lp, uint256 amount, uint256 shares);
    event ParamsUpdated();
    event OpensPaused(bool paused);
    event OwnershipTransferStarted(address indexed newOwner);
    event OwnershipTransferred(address indexed newOwner);
    event FeeRecipientUpdated(address indexed recipient);

    // ------------------------------------------------------------------ errors
    error NotOwner();
    error Paused();
    error BadMarket();
    error BadAmount();
    error BadStatus();
    error NotTrader();
    error BadReveal();
    error StalePrice();
    error SequencerDown();
    error PoolCapacity();
    error TooEarly();
    error TooLate();
    error NotLiquidating();
    error BadParam();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(IERC20 usdc_, address owner_, address feeRecipient_, AggregatorV3Interface sequencerFeed_) {
        if (address(usdc_) == address(0) || owner_ == address(0) || feeRecipient_ == address(0)) revert BadParam();
        usdc = usdc_;
        owner = owner_;
        feeRecipient = feeRecipient_;
        sequencerFeed = sequencerFeed_;
        emit OwnershipTransferred(owner_);
        emit FeeRecipientUpdated(feeRecipient_);
    }

    // ------------------------------------------------------------------ views
    function marketCount() external view returns (uint256) {
        return markets.length;
    }

    function positionCount() external view returns (uint256) {
        return _positions.length;
    }

    function getPosition(uint256 id) external view returns (Position memory) {
        return _positions[id];
    }

    function freeLiquidity() public view returns (uint256) {
        return poolAssets > reserved ? poolAssets - reserved : 0;
    }

    function shareValue(uint256 shares) public view returns (uint256) {
        return shares * (poolAssets + 1) / (totalShares + VIRTUAL_SHARES);
    }

    function price(uint256 marketId) public view returns (uint256) {
        Market storage m = markets[marketId];
        _checkSequencer();
        (, int256 answer,, uint256 updatedAt,) = m.feed.latestRoundData();
        if (answer <= 0 || block.timestamp - updatedAt > maxPriceAge) revert StalePrice();
        return _norm(uint256(answer), m.feedDecimals);
    }

    function commitmentOf(address trader, uint256 marketId, bool isLong, uint256 size, bytes32 salt)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(trader, marketId, isLong, size, salt));
    }

    /// @notice Liquidation price for a revealed position (8 decimals).
    function liquidationPrice(uint256 entry, uint256 margin, uint256 size, bool isLong) public pure returns (uint256) {
        // equity hits MAINTENANCE_BPS of margin after a move of (1 - m) * margin / size
        uint256 move = entry * margin * (BPS - MAINTENANCE_BPS) / (size * BPS);
        if (isLong) return move >= entry ? 0 : entry - move;
        return entry + move;
    }

    /// @notice What the trader would receive if they closed now and were not challenged (before fees cap).
    function quote(uint256 id, bool isLong, uint256 size, uint256 exitPrice, uint256 closeTime)
        public
        view
        returns (uint256 payout, uint256 protocolCut, uint256 liqPrice, bool liquidated)
    {
        Position storage p = _positions[id];
        return _quote(p.margin, p.entryPrice, p.openTime, isLong, size, exitPrice, closeTime);
    }

    // ------------------------------------------------------------------ trading
    /// @param commitment keccak256(abi.encode(msg.sender, marketId, isLong, size, salt))
    /// @param encryptedNote position details encrypted to the trader's own key, so any device holding the
    ///        wallet can recover them. The contract never reads it.
    function open(uint256 marketId, uint256 margin, bytes32 commitment, bytes calldata encryptedNote)
        external
        nonReentrant
        returns (uint256 id)
    {
        if (opensPaused) revert Paused();
        if (marketId >= markets.length || !markets[marketId].enabled) revert BadMarket();
        if (margin == 0 || margin > maxMarginPerPosition || encryptedNote.length > 512) revert BadAmount();
        uint256 reserve = margin * profitCap;
        if (reserve > freeLiquidity()) revert PoolCapacity();

        uint256 entry = price(marketId);
        usdc.safeTransferFrom(msg.sender, address(this), margin);

        reserved += reserve;
        lockedMargin += margin;
        id = _positions.length;
        _positions.push(
            Position({
                trader: msg.sender,
                marketId: uint32(marketId),
                status: Status.Open,
                isLong: false,
                openTime: uint64(block.timestamp),
                closeTime: 0,
                margin: uint128(margin),
                size: 0,
                entryPrice: uint128(entry),
                exitPrice: 0,
                liqPrice: 0,
                payout: 0,
                protocolCut: 0,
                commitment: commitment
            })
        );
        emit PositionOpened(id, msg.sender, marketId, margin, entry, commitment, encryptedNote);
    }

    /// @notice Reveal and close. Payout is released by `settle` once the challenge window has passed.
    function close(uint256 id, bool isLong, uint256 size, bytes32 salt) external nonReentrant {
        Position storage p = _positions[id];
        if (p.status != Status.Open) revert BadStatus();
        if (p.trader != msg.sender) revert NotTrader();
        if (block.timestamp > p.openTime + maxDuration) revert TooLate();
        if (block.timestamp == p.openTime) revert TooEarly(); // no same-block round trips
        if (commitmentOf(msg.sender, p.marketId, isLong, size, salt) != p.commitment) revert BadReveal();
        if (size < p.margin || size > uint256(p.margin) * maxLeverage) revert BadReveal();

        uint256 exit = price(p.marketId);
        (uint256 payout, uint256 cut, uint256 liq, bool liquidated) =
            _quote(p.margin, p.entryPrice, p.openTime, isLong, size, exit, block.timestamp);

        p.isLong = isLong;
        p.size = uint128(size);
        p.exitPrice = uint128(exit);
        p.liqPrice = uint128(liq);
        p.closeTime = uint64(block.timestamp);
        emit PositionRevealed(id, isLong, size, exit, liq, payout);

        if (liquidated) {
            _liquidate(id, p, address(0), 0, 0);
        } else {
            p.payout = uint128(payout);
            p.protocolCut = uint128(cut);
            p.status = Status.Closing;
        }
    }

    /// @notice Prove that the oracle crossed the revealed liquidation price while the position was open.
    function challenge(uint256 id, uint80 roundId) external nonReentrant {
        Position storage p = _positions[id];
        if (p.status != Status.Closing) revert BadStatus();
        if (block.timestamp > p.closeTime + challengeWindow) revert TooLate();
        Market storage m = markets[p.marketId];
        (, int256 answer,, uint256 updatedAt,) = m.feed.getRoundData(roundId);
        if (answer <= 0 || updatedAt < p.openTime || updatedAt > p.closeTime) revert NotLiquidating();
        uint256 px = _norm(uint256(answer), m.feedDecimals);
        bool crossed = p.isLong ? px <= p.liqPrice : px >= p.liqPrice;
        if (!crossed) revert NotLiquidating();
        uint256 reward = uint256(p.margin) * CHALLENGER_REWARD_BPS / BPS;
        _liquidate(id, p, msg.sender, roundId, reward);
    }

    /// @notice Release the payout after the challenge window. Callable by anyone; funds go to the trader.
    function settle(uint256 id) external nonReentrant {
        Position storage p = _positions[id];
        if (p.status != Status.Closing) revert BadStatus();
        if (block.timestamp <= p.closeTime + challengeWindow) revert TooEarly();
        p.status = Status.Settled;

        uint256 margin = p.margin;
        uint256 payout = p.payout;
        uint256 cut = p.protocolCut;
        lockedMargin -= margin;
        reserved -= margin * profitCap;
        // pool receives margin, pays payout and the protocol cut; reservation guarantees this cannot underflow
        poolAssets = poolAssets + margin - payout - cut;

        if (payout > 0) usdc.safeTransfer(p.trader, payout);
        if (cut > 0) usdc.safeTransfer(feeRecipient, cut);
        emit PositionSettled(id, p.trader, payout, cut);
    }

    /// @notice A position not closed within maxDuration forfeits its margin to the pool.
    function expire(uint256 id) external nonReentrant {
        Position storage p = _positions[id];
        if (p.status != Status.Open) revert BadStatus();
        if (block.timestamp <= p.openTime + maxDuration) revert TooEarly();
        p.status = Status.Expired;
        uint256 margin = p.margin;
        uint256 reward = margin * EXPIRE_REWARD_BPS / BPS;
        lockedMargin -= margin;
        reserved -= margin * profitCap;
        poolAssets += margin - reward;
        usdc.safeTransfer(msg.sender, reward);
        emit PositionExpired(id, msg.sender, reward);
    }

    // ------------------------------------------------------------------ liquidity
    function deposit(uint256 amount) external nonReentrant returns (uint256 shares) {
        if (amount == 0 || poolAssets + amount > maxPoolAssets) revert BadAmount();
        shares = amount * (totalShares + VIRTUAL_SHARES) / (poolAssets + 1);
        if (shares == 0) revert BadAmount();
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        poolAssets += amount;
        totalShares += shares;
        sharesOf[msg.sender] += shares;
        emit LiquidityAdded(msg.sender, amount, shares);
    }

    /// @notice Start the cooldown. Shares stay in the pool (and keep earning or losing) until withdrawn.
    function requestWithdraw(uint256 shares) external {
        if (shares == 0 || shares > sharesOf[msg.sender]) revert BadAmount();
        withdrawShares[msg.sender] = shares;
        withdrawUnlock[msg.sender] = block.timestamp + lpCooldown;
        emit WithdrawRequested(msg.sender, shares, block.timestamp + lpCooldown);
    }

    function withdraw() external nonReentrant returns (uint256 amount) {
        uint256 shares = withdrawShares[msg.sender];
        if (shares == 0 || shares > sharesOf[msg.sender]) revert BadAmount();
        if (block.timestamp < withdrawUnlock[msg.sender]) revert TooEarly();
        amount = shareValue(shares);
        if (amount > freeLiquidity()) revert PoolCapacity();
        withdrawShares[msg.sender] = 0;
        sharesOf[msg.sender] -= shares;
        totalShares -= shares;
        poolAssets -= amount;
        usdc.safeTransfer(msg.sender, amount);
        emit LiquidityRemoved(msg.sender, amount, shares);
    }

    // ------------------------------------------------------------------ admin (cannot touch funds)
    function addMarket(AggregatorV3Interface feed, string calldata symbol) external onlyOwner returns (uint256 id) {
        uint8 dec = feed.decimals();
        if (dec > 18) revert BadParam();
        id = markets.length;
        markets.push(Market({feed: feed, feedDecimals: dec, enabled: true, symbol: symbol}));
        emit MarketAdded(id, address(feed), symbol);
    }

    function setMarketEnabled(uint256 id, bool enabled) external onlyOwner {
        markets[id].enabled = enabled;
        emit MarketEnabled(id, enabled);
    }

    function setOpensPaused(bool paused) external onlyOwner {
        opensPaused = paused;
        emit OpensPaused(paused);
    }

    /// @dev profitCap is fixed after launch because open positions' reservations depend on it.
    function setParams(
        uint256 maxLeverage_,
        uint256 tradeFeeBps_,
        uint256 borrowBpsPerHour_,
        uint256 protocolShareBps_,
        uint256 challengeWindow_,
        uint256 maxPriceAge_,
        uint256 lpCooldown_
    ) external onlyOwner {
        if (
            maxLeverage_ == 0 || maxLeverage_ > MAX_LEVERAGE_LIMIT || tradeFeeBps_ > MAX_TRADE_FEE_BPS
                || borrowBpsPerHour_ > MAX_BORROW_BPS_PER_HOUR || protocolShareBps_ > 5_000
                || challengeWindow_ < MIN_CHALLENGE_WINDOW || challengeWindow_ > 1 days || maxPriceAge_ == 0
                || maxPriceAge_ > 1 days || lpCooldown_ > 7 days
        ) revert BadParam();
        maxLeverage = maxLeverage_;
        tradeFeeBps = tradeFeeBps_;
        borrowBpsPerHour = borrowBpsPerHour_;
        protocolShareBps = protocolShareBps_;
        challengeWindow = challengeWindow_;
        maxPriceAge = maxPriceAge_;
        lpCooldown = lpCooldown_;
        emit ParamsUpdated();
    }

    function setCaps(uint256 maxMarginPerPosition_, uint256 maxPoolAssets_) external onlyOwner {
        maxMarginPerPosition = maxMarginPerPosition_;
        maxPoolAssets = maxPoolAssets_;
        emit ParamsUpdated();
    }

    function setFeeRecipient(address r) external onlyOwner {
        if (r == address(0)) revert BadParam();
        feeRecipient = r;
        emit FeeRecipientUpdated(r);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(newOwner);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotOwner();
        owner = msg.sender;
        pendingOwner = address(0);
        emit OwnershipTransferred(msg.sender);
    }

    // ------------------------------------------------------------------ internal
    function _liquidate(uint256 id, Position storage p, address by, uint80 roundId, uint256 reward) internal {
        p.status = Status.Liquidated;
        p.payout = 0;
        p.protocolCut = 0;
        uint256 margin = p.margin;
        lockedMargin -= margin;
        reserved -= margin * profitCap;
        poolAssets += margin - reward;
        if (reward > 0) usdc.safeTransfer(by, reward);
        emit PositionLiquidated(id, by, roundId, reward);
    }

    function _quote(
        uint256 margin,
        uint256 entry,
        uint256 openTime,
        bool isLong,
        uint256 size,
        uint256 exitPrice,
        uint256 closeTime
    ) internal view returns (uint256 payout, uint256 protocolCut, uint256 liqPrice, bool liquidated) {
        liqPrice = liquidationPrice(entry, margin, size, isLong);
        liquidated = isLong ? exitPrice <= liqPrice : exitPrice >= liqPrice;
        if (liquidated) return (0, 0, liqPrice, true);

        int256 pnl = int256(size) * (int256(exitPrice) - int256(entry)) / int256(entry);
        if (!isLong) pnl = -pnl;
        int256 gross = int256(margin) + pnl;
        if (gross <= 0) return (0, 0, liqPrice, true);

        uint256 hoursOpen = (closeTime - openTime + 3599) / 3600;
        uint256 fees = size * tradeFeeBps / BPS + size * borrowBpsPerHour * hoursOpen / BPS;
        uint256 paidFees = fees > uint256(gross) ? uint256(gross) : fees;
        uint256 maxOut = margin * (1 + profitCap);
        uint256 net = uint256(gross) - paidFees;
        payout = net > maxOut ? maxOut : net;
        protocolCut = paidFees * protocolShareBps / BPS;
        if (protocolCut > maxOut - payout) protocolCut = maxOut - payout;
    }

    function _norm(uint256 answer, uint8 dec) internal pure returns (uint256) {
        if (dec == 8) return answer;
        if (dec > 8) return answer / 10 ** (dec - 8);
        return answer * 10 ** (8 - dec);
    }

    function _checkSequencer() internal view {
        if (address(sequencerFeed) == address(0)) return;
        (, int256 answer, uint256 startedAt,,) = sequencerFeed.latestRoundData();
        // answer 0 = up; require an hour of uptime after a restart
        if (answer != 0 || block.timestamp - startedAt < 1 hours) revert SequencerDown();
    }
}
