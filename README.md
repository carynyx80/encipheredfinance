# Enciphered Finance

Sealed-position perpetuals on Arbitrum One. Traders go long or short on BTC, ETH and SOL with up to 50x, against a USDC liquidity pool, priced by Chainlink. While a position is open, its side, size, leverage and liquidation price are not visible on-chain.

> **Unaudited.** Margin per position (1,000 USDC) and pool size (100,000 USDC) are capped in the contract until an independent audit is done. Do not raise the caps before then.

## How it works

| Step | On-chain | Hidden |
|---|---|---|
| **Open** | trader, market, margin, entry price (Chainlink), commitment `keccak256(trader, market, isLong, size, salt)`, encrypted note | side, size, leverage, liquidation price |
| **Close** | trader reveals `isLong, size, salt`; contract checks the commitment, prices the exit, starts a challenge window | nothing (position is public from here) |
| **Challenge** | anyone submits a Chainlink round between open and close that crossed the liquidation price → margin goes to the pool, 5% to the challenger | |
| **Settle** | after the window, anyone calls `settle`; payout goes to the trader, 30% of fees to the company wallet, the rest stays with LPs | |
| **Expire** | positions not closed within 14 days forfeit margin to the pool | |

Solvency never depends on hidden data: size is capped at `margin × maxLeverage` (checked at reveal), payout is capped at `margin × 10`, and every open position reserves `margin × 9` of pool liquidity.

The encrypted note is AES-GCM, keyed from the trader's wallet signature of a fixed message, so any device with the wallet can decrypt its own positions. The app also keeps a local backup.

**Company wallet `0x0B6a2a3AB3189B7643e3B81F4e67a9aF78FBDF58`** is the owner and fee recipient. It can pause new opens, add markets and tune fees inside hard limits. It cannot move trader margin or LP funds, and it cannot stop anyone closing, settling or withdrawing.

### Known limits

- Wallet address, market, margin and entry price are public. Use a fresh wallet for unlinkability.
- Prices are Chainlink's. Entry and exit use the latest round, so fast moves between rounds can be gamed; fees and the oracle's deviation threshold limit this, but it is the main thing an auditor should model.
- LP share price ignores open positions' unrealised PnL (it is hidden). The 1-day withdrawal cooldown and reservation limit, but do not remove, informed-LP timing.
- Liquidation is only enforced if someone challenges within the window. Run the keeper.

## Layout

```
contracts/   Foundry project: EncipheredPerps.sol, mocks, tests, deploy scripts
web/         Static site: landing page (index.html) and trading app (app.html)
keeper/      Bot that challenges dodged liquidations, settles and expires positions
scripts/     Static server for Railway, viem bundle entry
```

## Develop

```bash
cd contracts && forge install --no-git foundry-rs/forge-std OpenZeppelin/openzeppelin-contracts@v5.1.0
forge test
```

Local end to end:

```bash
anvil
```

```bash
cd contracts && forge script script/DeployTestnet.s.sol --rpc-url http://127.0.0.1:8545 --broadcast --unlocked --sender 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
```

```bash
npm install && npm start
```

Open http://localhost:3000/app?chain=31337&dev=1 (uses Anvil's unlocked dev account; test buttons mint USDC and move mock prices).

## Deploy to Arbitrum One

You need ETH on Arbitrum for gas in the deployer wallet. Use a hardware wallet (`--ledger`) or `--interactive`; never put a private key in a file or chat.

1. Deploy:
   ```bash
   cd contracts && forge script script/DeployArbitrum.s.sol --rpc-url https://arb1.arbitrum.io/rpc --broadcast --ledger --verify --etherscan-api-key $ARBISCAN_KEY
   ```
   It prints the `EncipheredPerps` address and deploy block. It adds BTC, ETH and SOL markets and starts an ownership transfer to the company wallet.
2. From the company wallet, call `acceptOwnership()` on the contract (Arbiscan "Write contract" works).
3. Seed the pool: approve USDC to the contract and call `deposit(amount)`. Trading needs free liquidity of at least 9× the margin of each position.
4. In `web/js/config.js`, set `perps` and `deployBlock` for chain 42161. Commit and push; Vercel and Railway redeploy.
5. Run the keeper (below).

## Deploy to Elysium (Kinetiq, chain 99901)

Supported in the code, not deployed yet: **Elysium has no live price oracle** (no Chainlink, Pyth or RedStone feeds; the HyperCore market-data precompile is scheduled for a later ArbOS upgrade). The contract needs Chainlink-compatible feeds with round history to price trades and prove liquidations.

- Testnet (99801), with mock USDC and prices: `forge script script/DeployTestnet.s.sol --rpc-url https://testnet-rpc.elysium.kinetiq.xyz --broadcast --ledger`, then set `perps` for 99801 in `web/js/config.js` and open `/app?chain=99801`.
- Mainnet, once feeds exist: `BTC_FEED=.. ETH_FEED=.. SOL_FEED=.. forge script script/DeployElysium.s.sol --rpc-url https://rpc.elysium.kinetiq.xyz --broadcast --ledger`. It uses Kinetiq's canonical USDC `0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65` and refuses to run if a feed is missing or stale. Gas is paid in HYPE.

## Keeper on Railway

Create a second service from this repo with:

- Build: `npm ci --prefix keeper`
- Start: `node keeper/keeper.mjs`
- Variables: `RPC_URL` (a paid Arbitrum RPC is recommended), `PERPS_ADDRESS`, `START_BLOCK` (deploy block), `KEEPER_PRIVATE_KEY` (a dedicated wallet holding only a little ETH for gas; set it in the Railway dashboard yourself)

Without `KEEPER_PRIVATE_KEY` it runs in dry-run mode and only logs what it would do.

## Hosting

- Vercel serves `web/` as static files (`vercel.json`).
- Railway runs `npm start`, a dependency-free static server for `web/`.
