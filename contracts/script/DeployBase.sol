// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {EncipheredPerps} from "../src/EncipheredPerps.sol";

abstract contract DeployBase is Script {
    address constant COMPANY = 0x0B6a2a3AB3189B7643e3B81F4e67a9aF78FBDF58;

    /// RedStone data feed ids: the feed name as bytes32.
    function _addMarkets(EncipheredPerps perps) internal {
        perps.addMarket(bytes32("BTC"), "BTC");
        perps.addMarket(bytes32("ETH"), "ETH");
        perps.addMarket(bytes32("SOL"), "SOL");
    }

    /// Deployer is temporary owner so it can add markets; ownership then goes to the company wallet,
    /// which must call acceptOwnership(). The company wallet is owner and fee recipient only: it never
    /// holds trader or LP funds and cannot set prices.
    function _handOver(EncipheredPerps perps) internal {
        if (msg.sender != COMPANY) perps.transferOwnership(COMPANY);
    }

    function _log(EncipheredPerps perps) internal view {
        console.log("EncipheredPerps:", address(perps));
        console.log("Deploy block:", block.number);
    }
}
