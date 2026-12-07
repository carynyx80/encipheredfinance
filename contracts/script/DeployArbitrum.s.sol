// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {EncipheredPerps, AggregatorV3Interface} from "../src/EncipheredPerps.sol";

/// Arbitrum One mainnet deployment. Real USDC, real Chainlink feeds.
/// The company wallet becomes owner and fee recipient. It never receives trader or LP funds.
///
///   forge script script/DeployArbitrum.s.sol --rpc-url $ARBITRUM_RPC_URL --broadcast --ledger   (or --interactive)
contract DeployArbitrum is Script {
    address constant COMPANY = 0x0B6a2a3AB3189B7643e3B81F4e67a9aF78FBDF58;
    address constant USDC = 0xaf88d065e77c8cC2239327C5EDb3A432268e5831; // native USDC
    address constant SEQUENCER = 0xFdB631F5EE196F0ed6FAa767959853A9F217697D;
    address constant BTC_USD = 0x6ce185860a4963106506C203335A2910413708e9;
    address constant ETH_USD = 0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612;
    address constant SOL_USD = 0x24ceA4b8ce57cdA5058b924B9B9987992450590c;

    function run() external {
        require(block.chainid == 42161, "not Arbitrum One");
        vm.startBroadcast();
        // Deployer is temporary owner so it can add markets, then hands ownership to the company wallet.
        EncipheredPerps perps =
            new EncipheredPerps(IERC20(USDC), msg.sender, COMPANY, AggregatorV3Interface(SEQUENCER));
        perps.addMarket(AggregatorV3Interface(BTC_USD), "BTC");
        perps.addMarket(AggregatorV3Interface(ETH_USD), "ETH");
        perps.addMarket(AggregatorV3Interface(SOL_USD), "SOL");
        if (msg.sender != COMPANY) perps.transferOwnership(COMPANY); // company wallet must call acceptOwnership()
        vm.stopBroadcast();
        console.log("EncipheredPerps:", address(perps));
        console.log("Deploy block:", block.number);
    }
}
