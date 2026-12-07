// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {EncipheredPerps, ISequencerUptimeFeed} from "../src/EncipheredPerps.sol";
import {DeployBase} from "./DeployBase.sol";

/// Elysium mainnet (Kinetiq, chain 99901). Canonical USDC, prices from our price signer service.
///
///   PRICE_SIGNERS=0x... forge script script/DeployElysium.s.sol --rpc-url https://rpc.elysium.kinetiq.xyz --broadcast --ledger
contract DeployElysium is DeployBase {
    address constant USDC = 0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65;

    function run() external {
        require(block.chainid == 99901, "not Elysium mainnet");
        (address[] memory signers, uint256 threshold) = _priceSigners();
        vm.startBroadcast();
        EncipheredPerps perps = new EncipheredPerps(
            IERC20(USDC), msg.sender, COMPANY, ISequencerUptimeFeed(address(0)), signers, threshold
        );
        _addMarkets(perps);
        _handOver(perps);
        vm.stopBroadcast();
        _log(perps);
    }
}
