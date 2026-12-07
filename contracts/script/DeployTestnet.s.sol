// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {EncipheredPerps, AggregatorV3Interface} from "../src/EncipheredPerps.sol";
import {MockUSDC} from "../src/mocks/MockUSDC.sol";
import {MockFeed} from "../src/mocks/MockFeed.sol";

/// Local Anvil or any testnet: mock USDC with an open faucet and mock price feeds you can move.
///   forge script script/DeployTestnet.s.sol --rpc-url http://127.0.0.1:8545 --broadcast --private-key <anvil key>
contract DeployTestnet is Script {
    address constant COMPANY = 0x0B6a2a3AB3189B7643e3B81F4e67a9aF78FBDF58;

    function run() external {
        require(block.chainid != 42161 && block.chainid != 1, "mocks are not for mainnet");
        vm.startBroadcast();
        MockUSDC usdc = new MockUSDC();
        MockFeed btc = new MockFeed(8, 46_500e8);
        MockFeed eth = new MockFeed(8, 1_455e8);
        MockFeed sol = new MockFeed(8, 61e8);
        EncipheredPerps perps = new EncipheredPerps(IERC20(address(usdc)), msg.sender, COMPANY, AggregatorV3Interface(address(0)));
        perps.addMarket(AggregatorV3Interface(address(btc)), "BTC");
        perps.addMarket(AggregatorV3Interface(address(eth)), "ETH");
        perps.addMarket(AggregatorV3Interface(address(sol)), "SOL");
        perps.setParams(50, 5, 1, 3_000, 10 minutes, 1 days, 1 days);
        usdc.mint(msg.sender, 1_000_000e6);
        usdc.approve(address(perps), type(uint256).max);
        perps.deposit(50_000e6);
        vm.stopBroadcast();
        console.log("USDC:", address(usdc));
        console.log("BTC feed:", address(btc));
        console.log("ETH feed:", address(eth));
        console.log("SOL feed:", address(sol));
        console.log("EncipheredPerps:", address(perps));
    }
}
