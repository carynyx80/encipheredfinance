// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {EncipheredPerps, ISequencerUptimeFeed} from "../EncipheredPerps.sol";

/// @notice LOCAL DEVELOPMENT ONLY. Same contract, but price packages are signed by three well-known Anvil test
///         keys instead of RedStone's production signers, so a local chain can run without RedStone's gateways.
///         Anyone can sign with these keys: never deploy this to a public network.
contract EncipheredPerpsLocal is EncipheredPerps {
    constructor(IERC20 usdc_, address owner_, address feeRecipient_)
        EncipheredPerps(usdc_, owner_, feeRecipient_, ISequencerUptimeFeed(address(0)))
    {
        require(block.chainid == 31337, "local only");
    }

    function getAuthorisedSignerIndex(address signer) public view virtual override returns (uint8) {
        if (signer == 0x14dC79964da2C08b23698B3D3cc7Ca32193d9955) return 0; // anvil #7
        if (signer == 0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f) return 1; // anvil #8
        if (signer == 0xa0Ee7A142d267C1f36714E4a8F75612F20a79720) return 2; // anvil #9
        revert SignerNotAuthorised(signer);
    }
}
