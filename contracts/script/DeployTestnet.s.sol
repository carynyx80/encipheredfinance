// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {console} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {EncipheredPerps, ISequencerUptimeFeed} from "../src/EncipheredPerps.sol";
import {MockUSDC} from "../src/mocks/MockUSDC.sol";
import {DeployBase} from "./DeployBase.sol";

/// Public testnets (e.g. Elysium testnet, chain 99801): faucet USDC, with prices from our price signer service (PRICE_SIGNERS).
///   forge script script/DeployTestnet.s.sol --rpc-url https://testnet-rpc.elysium.kinetiq.xyz --broadcast --ledger
contract DeployTestnet is DeployBase {
    function run() external {
        require(block.chainid != 1 && block.chainid != 42161 && block.chainid != 99901, "not for mainnet");
        (address[] memory signers, uint256 threshold) = _priceSigners();
        vm.startBroadcast();
        MockUSDC usdc = new MockUSDC();
        EncipheredPerps perps =
            new EncipheredPerps(IERC20(address(usdc)), msg.sender, COMPANY, ISequencerUptimeFeed(address(0)), signers, threshold);
        _addMarkets(perps);
        perps.setParams(50, 5, 1, 3_000, 10 minutes, 20, 1 days);
        usdc.mint(msg.sender, 1_000_000e6);
        usdc.approve(address(perps), type(uint256).max);
        perps.deposit(50_000e6);
        vm.stopBroadcast();
        console.log("USDC:", address(usdc));
        _log(perps);
    }
}
