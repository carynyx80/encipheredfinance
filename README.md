# Enciphered Finance

Sealed-position perpetuals on Elysium (Kinetiq, chain 99901). Site: https://www.encipheredfinance.xyz. The signed-price contract is deployed from `/deploy`; the earlier RedStone-priced contract `0x10f736D560A5a1E4CDa63e895F1BD4C2Edfa4D14` is retired (its pool was never funded).

> **Trusted price signer.** Elysium has no oracle today (no Chainlink, Pyth, RedStone, Stork, API3 or Supra deployment), Pyth and RedStone now need paid or approved API keys, and Elysium's built-in HyperCore price precompile has not shipped. So prices come from our own **price signer**, which signs Hyperliquid's public oracle price. Whoever controls the signer key can sign any price: they could liquidate traders and drain the pool. Users must trust the operator. Keep the signer service private, and switch to Elysium's precompile when it ships.

## Prices: the price signer

`signer/signer.mjs` runs on Railway. Every 10 seconds it reads Hyperliquid's oracle price for BTC, ETH and SOL (`api.hyperliquid.xyz`, free, no key), signs a package `(feedId, price with 8 decimals, timestamp in ms)` and stores it for 15 days. It skips a feed when Hyperliquid's oracle and mark prices disagree by more than 2% or the price jumped more than 15% in a minute.

- **Signature:** EIP-191 signed message of `keccak256(abi.encode(keccak256("EncipheredFinance.Price.v1"), feedId, price, timestampMs))`.
- **On-chain:** the app or keeper appends the package to the calldata of the transaction that needs it: `feedId | price | timestampMs | signatures (65 bytes each) | count (1 byte) | "ENCPRICE"`. The contract accepts it only if `signerThreshold` of its configured signers signed it.
- **Key:** on first start the service generates its key into `DATA_DIR/signer-key` on its Railway volume and never prints it; `GET /v1/signers` shows the address. Nobody has to copy the key anywhere. (You can supply `SIGNER_PRIVATE_KEYS` instead.)
- **Changing signers:** `proposeSigners(addresses, threshold)` from the owner, then anyone calls `applySigners()` after 2 days, which gives LPs and traders time to leave if the owner key is stolen. `removeSigner` is instant (for a leaked signer key; prices stop until a new set applies). If the volume is lost, the key is lost: start a new signer and propose its address.
- **API:** `GET /v1/latest?feeds=BTC,ETH`, `GET /v1/at/<timestampMs>?feeds=BTC` (first package at or after that time, up to 60 s later), `GET /v1/signers`, `GET /health`.

Because a signed package stays usable after it is signed, a trader who could choose the price would open at an old price they already know is stale. So every open and close is two steps:

1. **Request:** `open` or `close` is mined at block time *T*. No price is involved.
2. **Fill:** anyone (the trader's app does it automatically, the keeper as backup) calls `fillOpen` / `fillClose` with the package whose timestamp is in `[T, T + fillWindow]` (20 s). That price did not exist when the request landed.

An open nobody fills within 30 minutes can be cancelled; the trader gets the margin back less 5%, so withholding a fill on purpose never pays.

## How it works

| Step | On-chain | Hidden |
|---|---|---|
| **Open** | trader, market, margin, commitment `keccak256(trader, market, isLong, size, salt)`, encrypted note; then the entry price from the fill | side, size, leverage, liquidation price |
| **Close** | trader reveals `isLong, size, salt`; contract checks the commitment; the fill sets the exit price and starts a challenge window | nothing (position is public from here) |
| **Challenge** | anyone submits a signed historical price timestamped between the entry and exit prices that crossed the liquidation price → margin goes to the pool, 5% to the challenger | |
| **Settle** | after the window, anyone calls `settle`; payout goes to the trader, 30% of fees to the company wallet, the rest stays with LPs | |
| **Expire** | positions not closed within 14 days forfeit margin to the pool | |

Solvency never depends on hidden data: size is capped at `margin × maxLeverage` (checked at reveal), payout is capped at `margin × 10`, and every open position reserves `margin × 9` of pool liquidity.

The encrypted note is AES-GCM, keyed from the trader's wallet signature of a fixed message, so any device with the wallet can decrypt its own positions. The app also keeps a local backup.

**Company wallet `0x0B6a2a3AB3189B7643e3B81F4e67a9aF78FBDF58`** is the owner and fee recipient. It can pause new opens, add markets and tune fees inside hard limits. It cannot move trader margin or LP funds and cannot stop anyone closing, settling or withdrawing. It can change the price signers, with a 2-day delay.

### Known limits

- Wallet address, market, margin and entry price are public. Use a fresh wallet for unlinkability.
- **The price signer is trusted** (see the top of this file).
- Liquidations are proven with the signer's 10-second history, kept for 15 days. A dip shorter than 10 s between packages cannot be proven.
- Liquidation is only enforced if someone challenges within the window. Run the keeper: it records every price it sees and fills gaps from history at `SCAN_STEP_SECONDS` spacing (60 s default), so a short dip during a keeper outage can be missed.
- When a request's 20 s window contains two packages, whoever fills it can choose between them. Fees cover the small edge this gives.
- LP share price ignores open positions' unrealised PnL (it is hidden). The 1-day withdrawal cooldown and reservation limit, but do not remove, informed-LP timing.
- Fills depend on the price signer being up. If it is down, opens wait (and can be cancelled after 30 minutes) and closes wait. If Hyperliquid's API is down, no packages are signed.

## Layout

```
contracts/   Foundry project: EncipheredPerps.sol, mocks, tests, deploy scripts
web/         Static site: landing page (index.html), trading app (app.html), deploy page, js/oracle.js (price client)
signer/      Price signer service (Railway)
keeper/      Bot that fills requests, challenges dodged liquidations, settles, cancels and expires
scripts/     Static server, local fake-price signer, end-to-end tests, bundle entry
```

## Develop

```bash
npm install
```

```bash
cd contracts && forge install --no-git foundry-rs/forge-std OpenZeppelin/openzeppelin-contracts@v5.1.0 && forge test
```

Local end to end (three terminals):

```bash
anvil
```

```bash
npm run oracle:local
```

```bash
cd contracts && forge script script/DeployLocal.s.sol --rpc-url http://127.0.0.1:8545 --broadcast --private-key 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
```

Then `npm start` and open http://localhost:3000/app?chain=31337&dev=1 (Anvil's unlocked dev account; test buttons mint USDC and move the local test price). `npm run oracle:local` runs the price signer with fake prices, signed by public Anvil keys that only `EncipheredPerpsLocal` trusts (2 of 3); it refuses to deploy outside chain 31337.

Signed-payload tests against the running local chain:

```bash
npm run test:e2e
```

```bash
npm run test:keeper
```

After changing `scripts/*-entry.js`, run `npm run build:vendor` and bump the `?v=` on the vendor imports in `web/js/app.js`.

## Deploy to Elysium mainnet

**From the browser (no tools needed):** open `/deploy` on the site (e.g. https://www.encipheredfinance.xyz/deploy), connect the deploying wallet on Elysium, check that the price signer address shown matches `https://prices.encipheredfinance.xyz/v1/signers`, tick the confirmation and press Deploy. The contract trusts that signer (1 signature). The wallet signs each step: deploy, three markets, and an ownership offer to the company wallet (skipped if the company wallet deploys). The page then links to the app on the new contract, can seed the pool, and shows an **Accept ownership** button when the company wallet connects. Progress is saved in the browser, so a rejected step can be resumed. After changing the contract, run `npm run build:deploy` to refresh `web/artifacts/bytecode.json`.

**From the command line:**

You need HYPE on Elysium for gas in the deployer wallet. Use a hardware wallet (`--ledger`) or `--interactive`; never put a private key in a file or chat. Set `PRICE_SIGNERS` to the address from `/v1/signers` (and `PRICE_THRESHOLD` if you run more than one signer).

1. Deploy:
   ```bash
   cd contracts && PRICE_SIGNERS=0x... forge script script/DeployElysium.s.sol --rpc-url https://rpc.elysium.kinetiq.xyz --broadcast --ledger
   ```
   It prints the `EncipheredPerps` address and deploy block, adds BTC, ETH and SOL markets, and starts an ownership transfer to the company wallet. It uses Kinetiq's canonical USDC `0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65`.
2. From the company wallet, call `acceptOwnership()` on the contract.
3. Seed the pool: approve USDC to the contract and call `deposit(amount)`. Trading needs free liquidity of at least 9× the margin of each position.
4. In `web/js/config.js`, set `perps` and `deployBlock` for chain 99901. Commit and push; Vercel and Railway redeploy.
5. Run the keeper (below).

Try it first on Elysium testnet (99801) with faucet USDC and real signed prices: `forge script script/DeployTestnet.s.sol --rpc-url https://testnet-rpc.elysium.kinetiq.xyz --broadcast --ledger`, set `perps` for 99801, open `/app?chain=99801`.

Arbitrum One works the same way with `script/DeployArbitrum.s.sol` (adds the sequencer-uptime check) and `?chain=42161`.

## Price signer on Railway

Service from this repo with build `npm ci --prefix signer`, start `node signer/signer.mjs`, a volume mounted at `/data` and `DATA_DIR=/data`. Public domain: `prices.encipheredfinance.xyz`. Optional: `FEEDS`, `MAX_DEVIATION_BPS`, `MAX_JUMP_BPS`. Run one instance only.

## Keeper on Railway

Create a second service from this repo with:

- Build: `npm ci --prefix keeper`
- Start: `node keeper/keeper.mjs`
- Variables: `RPC_URL` (`https://rpc.elysium.kinetiq.xyz` or a provider endpoint), `PERPS_ADDRESS`, `START_BLOCK` (deploy block), `PRICE_URL` (`https://prices.encipheredfinance.xyz`), `KEEPER_PRIVATE_KEY` (a dedicated wallet holding only a little HYPE for gas; set it in the Railway dashboard yourself). Optional: `HISTORY_GAP_MS`, `MAX_SCAN_REQUESTS` (default 1200), `SCAN_STEP_SECONDS`, `POLL_SECONDS`.

Without `KEEPER_PRIVATE_KEY` it runs in dry-run mode and only logs what it would do. Keep it running continuously: it records every signed price it sees, which is how it proves short dips.

## Hosting

- Vercel serves `web/` as static files (`vercel.json`).
- Railway runs `npm start`, a dependency-free static server for `web/`.
