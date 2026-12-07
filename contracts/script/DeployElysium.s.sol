// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {EncipheredPerps, AggregatorV3Interface} from "../src/EncipheredPerps.sol";

/// Elysium mainnet (Kinetiq, chain 99901). Canonical USDC from Kinetiq's contract list.
/// Elysium has no live price oracle yet, so feed addresses must be passed in and must be
/// Chainlink-compatible (latestRoundData + getRoundData with history). The script refuses to run without them.
///
///   BTC_FEED=0x.. ETH_FEED=0x.. SOL_FEED=0x.. forge script script/DeployElysium.s.sol \
///     --rpc-url https://rpc.elysium.kinetiq.xyz --broadcast --ledger
contract DeployElysium is Script {
    address constant COMPANY = 0x0B6a2a3AB3189B7643e3B81F4e67a9aF78FBDF58;
    address constant USDC = 0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65;

    function run() external {
        require(block.chainid == 99901, "not Elysium mainnet");
        address btc = vm.envAddress("BTC_FEED");
        address eth = vm.envAddress("ETH_FEED");
        address sol = vm.envAddress("SOL_FEED");
        for (uint256 i; i < 3; i++) {
            address f = i == 0 ? btc : i == 1 ? eth : sol;
            (, int256 answer,, uint256 updatedAt,) = AggregatorV3Interface(f).latestRoundData();
            require(answer > 0 && block.timestamp - updatedAt < 1 hours, "feed missing or stale");
        }
        vm.startBroadcast();
        // No sequencer-uptime feed on Elysium: pass address(0).
        EncipheredPerps perps = new EncipheredPerps(IERC20(USDC), msg.sender, COMPANY, AggregatorV3Interface(address(0)));
        perps.addMarket(AggregatorV3Interface(btc), "BTC");
        perps.addMarket(AggregatorV3Interface(eth), "ETH");
        perps.addMarket(AggregatorV3Interface(sol), "SOL");
        if (msg.sender != COMPANY) perps.transferOwnership(COMPANY);
        vm.stopBroadcast();
        console.log("EncipheredPerps:", address(perps));
        console.log("Deploy block:", block.number);
    }
}
