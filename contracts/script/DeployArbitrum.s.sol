// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {EncipheredPerps, ISequencerUptimeFeed} from "../src/EncipheredPerps.sol";
import {DeployBase} from "./DeployBase.sol";

/// Arbitrum One mainnet. Native USDC, our price signers, Chainlink sequencer-uptime check.
///
///   forge script script/DeployArbitrum.s.sol --rpc-url https://arb1.arbitrum.io/rpc --broadcast --ledger
contract DeployArbitrum is DeployBase {
    address constant USDC = 0xaf88d065e77c8cC2239327C5EDb3A432268e5831;
    address constant SEQUENCER = 0xFdB631F5EE196F0ed6FAa767959853A9F217697D;

    function run() external {
        require(block.chainid == 42161, "not Arbitrum One");
        vm.startBroadcast();
        (address[] memory signers, uint256 threshold) = _priceSigners();
        EncipheredPerps perps = new EncipheredPerps(
            IERC20(USDC), msg.sender, COMPANY, ISequencerUptimeFeed(SEQUENCER), signers, threshold
        );
        _addMarkets(perps);
        _handOver(perps);
        vm.stopBroadcast();
        _log(perps);
    }
}
