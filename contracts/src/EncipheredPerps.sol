// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// Optional Chainlink-style L2 sequencer uptime feed (Arbitrum). Pass address(0) on chains without one.
interface ISequencerUptimeFeed {
    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}

/// @title Enciphered Finance: sealed-position perpetuals
/// @notice Non-custodial perps against a USDC liquidity pool, priced by signed price packages.
///
/// Oracle (trusted signers)
/// - Prices are packages (feedId, price, timestamp) signed off-chain by the price signer service, which
///   reads Hyperliquid's public oracle price every 10 s. A package is appended to the calldata of the
///   transaction that needs it; the contract accepts it only if `signerThreshold` of the configured
///   signer keys signed it. No oracle contract has to exist on the chain.
/// - TRUST: whoever controls the signer keys can sign any price, and so can liquidate positions or
///   drain the pool. Signer changes take SIGNER_DELAY to apply, so LPs and traders can leave first if
///   the owner key is stolen; removing a signer is instant (it can only stop prices, not forge them).
///
/// Two-step execution (no picking prices)
/// - A signed package can be used by anyone for a while after it is signed, so a trader who could choose the
///   price would open at an old price they already know is stale. To prevent that, every open and close is a
///   request first. It is then filled (by anyone: the trader's app, a keeper) with the price whose timestamp
///   falls inside [request time, request time + fillWindow]. Nobody knows that price when the request lands.
///
/// Privacy model
/// - Opening publishes only: trader address, market, margin, open time and a commitment
///   keccak256(trader, marketId, isLong, size, salt). Side, size, leverage and liquidation price stay
///   hidden while the position is open, so nobody can hunt its liquidation level.
/// - The trader reveals the position when closing. Once the close is filled a challenge window opens: anyone
///   can submit a signed historical price from between the entry and exit prices that crossed the
///   liquidation level, which liquidates the position instead of paying it out.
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
    uint256 public constant PRICE_DECIMALS = 1e8; // prices use 8 decimals
    uint256 public constant MAX_LEVERAGE_LIMIT = 100;
    uint256 public constant MAX_TRADE_FEE_BPS = 50; // 0.50%
    uint256 public constant MAX_BORROW_BPS_PER_HOUR = 10; // 0.10% of notional per hour
    uint256 public constant MAINTENANCE_BPS = 1_000; // liquidated when equity < 10% of margin
    uint256 public constant CHALLENGER_REWARD_BPS = 500; // 5% of margin to whoever proves a liquidation
    uint256 public constant EXPIRE_REWARD_BPS = 100; // 1% of margin to whoever expires a stale position
    uint256 public constant CANCEL_PENALTY_BPS = 500; // 5% of margin kept by the pool when an open goes unfilled
    uint256 public constant MIN_CHALLENGE_WINDOW = 10 minutes;
    uint256 public constant MAX_FUTURE_SKEW = 60; // seconds a package may be ahead of block time
    uint256 public constant VIRTUAL_SHARES = 1e6; // inflation-attack guard for LP shares
    uint256 public constant MAX_SIGNERS = 8;
    uint256 public constant SIGNER_DELAY = 2 days;
    /// Domain of every signed price: keccak256(abi.encode(PRICE_DOMAIN, feedId, price, timestampMs)),
    /// signed as an Ethereum signed message (EIP-191).
    bytes32 public constant PRICE_DOMAIN = keccak256("EncipheredFinance.Price.v1");
    /// Last 8 bytes of calldata that carries a price package.
    bytes8 public constant PRICE_MAGIC = 0x454e435052494345; // "ENCPRICE"

    // ------------------------------------------------------------------ types
    enum Status {
        None,
        Pending, // open requested, waiting for its price
        Open,
        ClosePending, // revealed and close requested, waiting for its price
        Closing, // closed, inside challenge window
        Settled,
        Liquidated,
        Expired,
        Cancelled // open never filled
    }

    struct Market {
        bytes32 feedId; // price feed id, e.g. bytes32("BTC")
        bool enabled;
        string symbol;
    }

    struct Position {
        address trader;
        uint32 marketId;
        Status status;
        bool isLong; // valid after reveal
        uint64 openTime; // block time of the open request
        uint64 closeTime; // block time of the close request
        uint64 entryPriceTime; // ms, timestamp of the entry price package
        uint64 exitPriceTime; // ms, timestamp of the exit price package
        uint64 settleAfter; // end of the challenge window
        uint128 margin; // USDC, 6 decimals
        uint128 size; // notional USDC, valid after reveal
        uint128 entryPrice; // 8 decimals, public
        uint128 exitPrice; // 8 decimals
        uint128 liqPrice; // 8 decimals, valid after reveal
        uint128 payout; // trader payout if not challenged
        uint128 protocolCut;
        bytes32 commitment;
    }

    // ------------------------------------------------------------------ storage
    IERC20 public immutable usdc;
    ISequencerUptimeFeed public immutable sequencerFeed; // optional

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
    uint256 public maxPriceAge = 60; // seconds, for the `price` view only
    uint256 public fillWindow = 20; // seconds after a request in which its price must be timestamped
    uint256 public fillDeadline = 30 minutes; // after this an unfilled open can be cancelled
    uint256 public lpCooldown = 1 days;

    // launch guardrails (unaudited code: keep these small)
    uint256 public maxMarginPerPosition = 1_000e6;
    uint256 public maxPoolAssets = 100_000e6;

    // price signers
    address[] internal _signers;
    mapping(address => uint256) public signerIndex; // 1-based; 0 = not a signer
    uint256 public signerThreshold;
    address[] internal _pendingSigners;
    uint256 public pendingThreshold;
    uint256 public signersEta; // 0 = nothing pending

    Market[] public markets;
    Position[] internal _positions;

    // pool accounting
    uint256 public poolAssets; // LP-owned USDC
    uint256 public reserved; // sum of margin * profitCap over live positions
    uint256 public lockedMargin; // trader margin held for live positions
    uint256 public totalShares;
    mapping(address => uint256) public sharesOf;
    mapping(address => uint256) public withdrawShares;
    mapping(address => uint256) public withdrawUnlock;

    // ------------------------------------------------------------------ events
    event MarketAdded(uint256 indexed marketId, bytes32 feedId, string symbol);
    event MarketEnabled(uint256 indexed marketId, bool enabled);
    event PositionOpened(
        uint256 indexed id,
        address indexed trader,
        uint256 indexed marketId,
        uint256 margin,
        bytes32 commitment,
        bytes encryptedNote
    );
    event OpenFilled(uint256 indexed id, uint256 entryPrice, uint256 priceTime);
    event OpenCancelled(uint256 indexed id, uint256 refund);
    event PositionRevealed(uint256 indexed id, bool isLong, uint256 size, uint256 liqPrice);
    event CloseFilled(uint256 indexed id, uint256 exitPrice, uint256 priceTime, uint256 payout);
    event PositionSettled(uint256 indexed id, address indexed trader, uint256 payout, uint256 protocolCut);
    event PositionLiquidated(uint256 indexed id, address indexed by, uint256 priceTime, uint256 reward);
    event PositionExpired(uint256 indexed id, address indexed by, uint256 reward);
    event LiquidityAdded(address indexed lp, uint256 amount, uint256 shares);
    event WithdrawRequested(address indexed lp, uint256 shares, uint256 unlockTime);
    event LiquidityRemoved(address indexed lp, uint256 amount, uint256 shares);
    event ParamsUpdated();
    event OpensPaused(bool paused);
    event OwnershipTransferStarted(address indexed newOwner);
    event OwnershipTransferred(address indexed newOwner);
    event FeeRecipientUpdated(address indexed recipient);
    event SignersProposed(address[] signers, uint256 threshold, uint256 eta);
    event SignersUpdated(address[] signers, uint256 threshold);
    event SignerRemoved(address indexed signer);

    // ------------------------------------------------------------------ errors
    error NotOwner();
    error Paused();
    error BadMarket();
    error BadAmount();
    error BadStatus();
    error NotTrader();
    error BadReveal();
    error StalePrice();
    error PriceOutOfWindow();
    error SequencerDown();
    error PoolCapacity();
    error TooEarly();
    error TooLate();
    error NotLiquidating();
    error BadParam();
    error NoPrice();
    error WrongFeed();
    error NotEnoughSigners();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(
        IERC20 usdc_,
        address owner_,
        address feeRecipient_,
        ISequencerUptimeFeed sequencerFeed_,
        address[] memory signers_,
        uint256 threshold_
    ) {
        if (address(usdc_) == address(0) || owner_ == address(0) || feeRecipient_ == address(0)) revert BadParam();
        usdc = usdc_;
        owner = owner_;
        feeRecipient = feeRecipient_;
        sequencerFeed = sequencerFeed_;
        _setSigners(signers_, threshold_);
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

    function signers() external view returns (address[] memory) {
        return _signers;
    }

    function pendingSigners() external view returns (address[] memory) {
        return _pendingSigners;
    }

    /// @notice Verified current price. Call with a price package appended to the calldata.
    function price(uint256 marketId) external view returns (uint256 px, uint256 priceTime) {
        _checkSequencer();
        (px, priceTime) = _oraclePrice(markets[marketId].feedId);
        if (priceTime + maxPriceAge * 1000 < block.timestamp * 1000) revert StalePrice();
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

    /// @notice What the trader would receive at `exitPrice` if not challenged.
    function quote(uint256 id, bool isLong, uint256 size, uint256 exitPrice, uint256 closeTime)
        public
        view
        returns (uint256 payout, uint256 protocolCut, uint256 liqPrice, bool liquidated)
    {
        Position storage p = _positions[id];
        return _quote(p.margin, p.entryPrice, p.openTime, isLong, size, exitPrice, closeTime);
    }

    // ------------------------------------------------------------------ trading
    /// @notice Request an open. Fill it with `fillOpen` once a price package newer than this block exists.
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

        usdc.safeTransferFrom(msg.sender, address(this), margin);
        reserved += reserve;
        lockedMargin += margin;

        id = _positions.length;
        Position storage p = _positions.push();
        p.trader = msg.sender;
        p.marketId = uint32(marketId);
        p.status = Status.Pending;
        p.openTime = uint64(block.timestamp);
        p.margin = uint128(margin);
        p.commitment = commitment;
        emit PositionOpened(id, msg.sender, marketId, margin, commitment, encryptedNote);
    }

    /// @notice Set the entry price. Anyone can call, with a price package timestamped inside the fill window.
    function fillOpen(uint256 id) external nonReentrant {
        Position storage p = _positions[id];
        if (p.status != Status.Pending) revert BadStatus();
        _checkSequencer();
        (uint256 px, uint256 ts) = _windowPrice(p.marketId, p.openTime);
        p.entryPrice = uint128(px);
        p.entryPriceTime = uint64(ts);
        p.status = Status.Open;
        emit OpenFilled(id, px, ts);
    }

    /// @notice An open nobody filled before `fillDeadline` is refunded, minus a penalty that removes any
    ///         reason to withhold a fill on purpose.
    function cancelOpen(uint256 id) external nonReentrant {
        Position storage p = _positions[id];
        if (p.status != Status.Pending) revert BadStatus();
        if (block.timestamp <= p.openTime + fillDeadline) revert TooEarly();
        p.status = Status.Cancelled;
        uint256 margin = p.margin;
        uint256 penalty = margin * CANCEL_PENALTY_BPS / BPS;
        lockedMargin -= margin;
        reserved -= margin * profitCap;
        poolAssets += penalty;
        usdc.safeTransfer(p.trader, margin - penalty);
        emit OpenCancelled(id, margin - penalty);
    }

    /// @notice Reveal and request a close. Fill it with `fillClose`.
    function close(uint256 id, bool isLong, uint256 size, bytes32 salt) external nonReentrant {
        Position storage p = _positions[id];
        if (p.status != Status.Open) revert BadStatus();
        if (p.trader != msg.sender) revert NotTrader();
        if (block.timestamp > p.openTime + maxDuration) revert TooLate();
        if (commitmentOf(msg.sender, p.marketId, isLong, size, salt) != p.commitment) revert BadReveal();
        if (size < p.margin || size > uint256(p.margin) * maxLeverage) revert BadReveal();

        uint256 liq = liquidationPrice(p.entryPrice, p.margin, size, isLong);
        p.isLong = isLong;
        p.size = uint128(size);
        p.liqPrice = uint128(liq);
        p.closeTime = uint64(block.timestamp);
        p.status = Status.ClosePending;
        emit PositionRevealed(id, isLong, size, liq);
    }

    /// @notice Set the exit price. Anyone can call, with a price package timestamped inside the fill window.
    function fillClose(uint256 id) external nonReentrant {
        Position storage p = _positions[id];
        if (p.status != Status.ClosePending) revert BadStatus();
        _checkSequencer();
        (uint256 exit, uint256 ts) = _windowPrice(p.marketId, p.closeTime);
        (uint256 payout, uint256 cut,, bool liquidated) =
            _quote(p.margin, p.entryPrice, p.openTime, p.isLong, p.size, exit, p.closeTime);

        p.exitPrice = uint128(exit);
        p.exitPriceTime = uint64(ts);
        emit CloseFilled(id, exit, ts, liquidated ? 0 : payout);

        if (liquidated) {
            _liquidate(id, p, address(0), ts, 0);
        } else {
            p.payout = uint128(payout);
            p.protocolCut = uint128(cut);
            p.settleAfter = uint64(block.timestamp + challengeWindow);
            p.status = Status.Closing;
        }
    }

    /// @notice Prove that the price crossed the revealed liquidation level while the position was open.
    ///         Call with a historical price package timestamped between the entry and exit prices.
    function challenge(uint256 id) external nonReentrant {
        Position storage p = _positions[id];
        if (p.status != Status.Closing) revert BadStatus();
        if (block.timestamp > p.settleAfter) revert TooLate();
        (uint256 px, uint256 ts) = _oraclePrice(markets[p.marketId].feedId);
        if (ts < p.entryPriceTime || ts > p.exitPriceTime) revert PriceOutOfWindow();
        bool crossed = p.isLong ? px <= p.liqPrice : px >= p.liqPrice;
        if (!crossed) revert NotLiquidating();
        uint256 reward = uint256(p.margin) * CHALLENGER_REWARD_BPS / BPS;
        _liquidate(id, p, msg.sender, ts, reward);
    }

    /// @notice Release the payout after the challenge window. Callable by anyone; funds go to the trader.
    function settle(uint256 id) external nonReentrant {
        Position storage p = _positions[id];
        if (p.status != Status.Closing) revert BadStatus();
        if (block.timestamp <= p.settleAfter) revert TooEarly();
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

    /// @notice A position not closed (or whose close was never filled) within maxDuration forfeits its margin.
    function expire(uint256 id) external nonReentrant {
        Position storage p = _positions[id];
        if (p.status != Status.Open && p.status != Status.ClosePending) revert BadStatus();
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
    function addMarket(bytes32 feedId, string calldata symbol) external onlyOwner returns (uint256 id) {
        if (feedId == bytes32(0)) revert BadParam();
        id = markets.length;
        markets.push(Market({feedId: feedId, enabled: true, symbol: symbol}));
        emit MarketAdded(id, feedId, symbol);
    }

    function setMarketEnabled(uint256 id, bool enabled) external onlyOwner {
        markets[id].enabled = enabled;
        emit MarketEnabled(id, enabled);
    }

    function setOpensPaused(bool paused) external onlyOwner {
        opensPaused = paused;
        emit OpensPaused(paused);
    }

    /// @dev profitCap is fixed after launch because live positions' reservations depend on it.
    function setParams(
        uint256 maxLeverage_,
        uint256 tradeFeeBps_,
        uint256 borrowBpsPerHour_,
        uint256 protocolShareBps_,
        uint256 challengeWindow_,
        uint256 fillWindow_,
        uint256 lpCooldown_
    ) external onlyOwner {
        if (
            maxLeverage_ == 0 || maxLeverage_ > MAX_LEVERAGE_LIMIT || tradeFeeBps_ > MAX_TRADE_FEE_BPS
                || borrowBpsPerHour_ > MAX_BORROW_BPS_PER_HOUR || protocolShareBps_ > 5_000
                || challengeWindow_ < MIN_CHALLENGE_WINDOW || challengeWindow_ > 1 days || fillWindow_ < 10
                || fillWindow_ > 2 minutes || lpCooldown_ > 7 days
        ) revert BadParam();
        maxLeverage = maxLeverage_;
        tradeFeeBps = tradeFeeBps_;
        borrowBpsPerHour = borrowBpsPerHour_;
        protocolShareBps = protocolShareBps_;
        challengeWindow = challengeWindow_;
        fillWindow = fillWindow_;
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

    /// @notice Queue a new signer set. It can be applied by anyone after SIGNER_DELAY.
    function proposeSigners(address[] calldata signers_, uint256 threshold_) external onlyOwner {
        _checkSigners(signers_, threshold_);
        _pendingSigners = signers_;
        pendingThreshold = threshold_;
        signersEta = block.timestamp + SIGNER_DELAY;
        emit SignersProposed(signers_, threshold_, signersEta);
    }

    function cancelSigners() external onlyOwner {
        delete _pendingSigners;
        pendingThreshold = 0;
        signersEta = 0;
        emit SignersProposed(new address[](0), 0, 0);
    }

    function applySigners() external {
        if (signersEta == 0) revert BadStatus();
        if (block.timestamp < signersEta) revert TooEarly();
        address[] memory next = _pendingSigners;
        uint256 t = pendingThreshold;
        delete _pendingSigners;
        pendingThreshold = 0;
        signersEta = 0;
        _setSigners(next, t);
    }

    /// @notice Emergency: drop a signer at once (e.g. a leaked key). Prices stop if fewer than
    ///         `signerThreshold` signers remain, until a new set is applied.
    function removeSigner(address signer) external onlyOwner {
        uint256 idx = signerIndex[signer];
        if (idx == 0) revert BadParam();
        uint256 last = _signers.length;
        if (idx != last) {
            address moved = _signers[last - 1];
            _signers[idx - 1] = moved;
            signerIndex[moved] = idx;
        }
        _signers.pop();
        delete signerIndex[signer];
        emit SignerRemoved(signer);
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

    // ------------------------------------------------------------------ oracle
    /// @notice The hash a signer signs (as an EIP-191 signed message) for a price package.
    function priceHash(bytes32 feedId, uint256 px, uint256 tsMs) public pure returns (bytes32) {
        return keccak256(abi.encode(PRICE_DOMAIN, feedId, px, tsMs));
    }

    /// @dev Verified price (8 decimals) and its timestamp in ms, from the package at the end of calldata:
    ///      feedId (32) | price (32) | timestampMs (32) | n signatures (65 each, r s v) | n (1) | PRICE_MAGIC (8)
    ///      Only packages from the future are rejected here; each caller checks the time range it needs.
    function _oraclePrice(bytes32 feedId) internal view virtual returns (uint256 px, uint256 tsMs) {
        uint256 len = msg.data.length;
        if (len < 4 + 96 + 65 + 9 || bytes8(msg.data[len - 8:len]) != PRICE_MAGIC) revert NoPrice();
        uint256 n = uint8(msg.data[len - 9]);
        if (n == 0 || n > MAX_SIGNERS || len < 4 + 96 + n * 65 + 9) revert NoPrice();
        uint256 start = len - 9 - n * 65 - 96;
        bytes32 fid = bytes32(msg.data[start:start + 32]);
        px = uint256(bytes32(msg.data[start + 32:start + 64]));
        tsMs = uint256(bytes32(msg.data[start + 64:start + 96]));
        if (fid != feedId) revert WrongFeed();
        if (px == 0) revert StalePrice();
        if (tsMs > (block.timestamp + MAX_FUTURE_SKEW) * 1000) revert PriceOutOfWindow();

        bytes32 digest = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", priceHash(fid, px, tsMs)));
        uint256 seen;
        uint256 valid;
        for (uint256 k; k < n; ++k) {
            uint256 o = start + 96 + k * 65;
            (address a, ECDSA.RecoverError err,) = ECDSA.tryRecover(
                digest, uint8(msg.data[o + 64]), bytes32(msg.data[o:o + 32]), bytes32(msg.data[o + 32:o + 64])
            );
            if (err != ECDSA.RecoverError.NoError) continue;
            uint256 idx = signerIndex[a];
            if (idx == 0 || seen & (1 << idx) != 0) continue;
            seen |= 1 << idx;
            ++valid;
        }
        if (valid < signerThreshold) revert NotEnoughSigners();
    }

    function _windowPrice(uint256 marketId, uint256 requestTime) internal view returns (uint256 px, uint256 tsMs) {
        (px, tsMs) = _oraclePrice(markets[marketId].feedId);
        if (tsMs < requestTime * 1000 || tsMs > (requestTime + fillWindow) * 1000) revert PriceOutOfWindow();
    }

    // ------------------------------------------------------------------ internal
    function _liquidate(uint256 id, Position storage p, address by, uint256 priceTime, uint256 reward) internal {
        p.status = Status.Liquidated;
        p.payout = 0;
        p.protocolCut = 0;
        uint256 margin = p.margin;
        lockedMargin -= margin;
        reserved -= margin * profitCap;
        poolAssets += margin - reward;
        if (reward > 0) usdc.safeTransfer(by, reward);
        emit PositionLiquidated(id, by, priceTime, reward);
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
        if (hoursOpen == 0) hoursOpen = 1;
        uint256 fees = size * tradeFeeBps / BPS + size * borrowBpsPerHour * hoursOpen / BPS;
        uint256 paidFees = fees > uint256(gross) ? uint256(gross) : fees;
        uint256 maxOut = margin * (1 + profitCap);
        uint256 net = uint256(gross) - paidFees;
        payout = net > maxOut ? maxOut : net;
        protocolCut = paidFees * protocolShareBps / BPS;
        if (protocolCut > maxOut - payout) protocolCut = maxOut - payout;
    }

    function _checkSigners(address[] memory signers_, uint256 threshold_) internal pure {
        if (signers_.length == 0 || signers_.length > MAX_SIGNERS || threshold_ == 0 || threshold_ > signers_.length) {
            revert BadParam();
        }
        for (uint256 i; i < signers_.length; ++i) {
            if (signers_[i] == address(0)) revert BadParam();
            for (uint256 k; k < i; ++k) {
                if (signers_[k] == signers_[i]) revert BadParam();
            }
        }
    }

    function _setSigners(address[] memory signers_, uint256 threshold_) internal {
        _checkSigners(signers_, threshold_);
        for (uint256 i; i < _signers.length; ++i) {
            delete signerIndex[_signers[i]];
        }
        delete _signers;
        for (uint256 i; i < signers_.length; ++i) {
            _signers.push(signers_[i]);
            signerIndex[signers_[i]] = i + 1;
        }
        signerThreshold = threshold_;
        emit SignersUpdated(signers_, threshold_);
    }

    function _checkSequencer() internal view {
        if (address(sequencerFeed) == address(0)) return;
        (, int256 answer, uint256 startedAt,,) = sequencerFeed.latestRoundData();
        // answer 0 = up; require an hour of uptime after a restart
        if (answer != 0 || block.timestamp - startedAt < 1 hours) revert SequencerDown();
    }
}
