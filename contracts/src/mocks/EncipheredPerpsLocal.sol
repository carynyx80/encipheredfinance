// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {EncipheredPerps, ISequencerUptimeFeed} from "../EncipheredPerps.sol";

/// @notice LOCAL DEVELOPMENT ONLY. Same contract with price packages signed by well-known Anvil test keys
///         (#7, #8, #9; any 2 of them), so a local chain runs with scripts/local-oracle.mjs.
///         Anyone can sign with these keys: never deploy this to a public network.
contract EncipheredPerpsLocal is EncipheredPerps {
    constructor(IERC20 usdc_, address owner_, address feeRecipient_)
        EncipheredPerps(usdc_, owner_, feeRecipient_, ISequencerUptimeFeed(address(0)), _anvil(), 2)
    {
        require(block.chainid == 31337, "local only");
    }

    function _anvil() private pure returns (address[] memory s) {
        s = new address[](3);
        s[0] = 0x14dC79964da2C08b23698B3D3cc7Ca32193d9955; // anvil #7
        s[1] = 0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f; // anvil #8
        s[2] = 0xa0Ee7A142d267C1f36714E4a8F75612F20a79720; // anvil #9
    }
}
