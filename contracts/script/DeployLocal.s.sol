// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {console} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {EncipheredPerps} from "../src/EncipheredPerps.sol";
import {EncipheredPerpsLocal} from "../src/mocks/EncipheredPerpsLocal.sol";
import {MockUSDC} from "../src/mocks/MockUSDC.sol";
import {DeployBase} from "./DeployBase.sol";

/// Local Anvil only: faucet USDC and price packages signed by Anvil test keys (see scripts/local-oracle.mjs).
///   forge script script/DeployLocal.s.sol --rpc-url http://127.0.0.1:8545 --broadcast --private-key <anvil key>
contract DeployLocal is DeployBase {
    function run() external {
        vm.startBroadcast();
        MockUSDC usdc = new MockUSDC();
        EncipheredPerpsLocal perps = new EncipheredPerpsLocal(IERC20(address(usdc)), msg.sender, COMPANY);
        _addMarkets(perps);
        perps.setParams(50, 5, 1, 3_000, 10 minutes, 20, 1 days);
        usdc.mint(msg.sender, 1_000_000e6);
        usdc.approve(address(perps), type(uint256).max);
        perps.deposit(50_000e6);
        vm.stopBroadcast();
        console.log("USDC:", address(usdc));
        _log(EncipheredPerps(address(perps)));
    }
}
