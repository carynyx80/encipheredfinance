// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @notice Test-only Chainlink-style feed that keeps round history. Never deploy to mainnet.
contract MockFeed {
    struct Round {
        int256 answer;
        uint256 updatedAt;
    }

    uint8 public immutable decimals;
    uint80 public latestRound;
    mapping(uint80 => Round) public rounds;
    address public immutable updater;

    constructor(uint8 decimals_, int256 initial) {
        decimals = decimals_;
        updater = msg.sender;
        _push(initial);
    }

    function setAnswer(int256 answer) external {
        require(msg.sender == updater, "not updater");
        _push(answer);
    }

    function _push(int256 answer) internal {
        latestRound++;
        rounds[latestRound] = Round(answer, block.timestamp);
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        Round memory r = rounds[latestRound];
        return (latestRound, r.answer, r.updatedAt, r.updatedAt, latestRound);
    }

    function getRoundData(uint80 id) external view returns (uint80, int256, uint256, uint256, uint80) {
        Round memory r = rounds[id];
        require(r.updatedAt != 0, "no round");
        return (id, r.answer, r.updatedAt, r.updatedAt, id);
    }
}
