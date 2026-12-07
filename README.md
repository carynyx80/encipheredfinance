# Enciphered Finance

Sealed-position perpetuals on Elysium (Kinetiq, chain 99901). Live at https://www.encipheredfinance.xyz, contract [`0x10f736D560A5a1E4CDa63e895F1BD4C2Edfa4D14`](https://elysium.kinetiq.xyz/explorer/address/0x10f736D560A5a1E4CDa63e895F1BD4C2Edfa4D14) (deploy block 19561106, owner: company wallet). Traders go long or short on BTC, ETH and SOL with up to 50x against a USDC liquidity pool. Prices are RedStone signed prices, verified on-chain. While a position is open, its side, size, leverage and liquidation price are not visible on-chain.

> **Unaudited.** Margin per position (1,000 USDC) and pool size (100,000 USDC) are capped in the contract until an independent audit is done. Do not raise the caps before then.

> **RedStone licence.** The on-chain verifier (`@redstone-finance/evm-connector`) and the SDK are published under the Business Source License 1.1, which allows non-production use only. Get RedStone's written permission (or a commercial licence) before deploying to mainnet with real funds.

## Prices: RedStone pull model

Elysium has no on-chain price feeds, so nothing is read from an oracle contract. RedStone's nodes sign a price package every 10 seconds; the app or keeper fetches one from RedStone's gateways and appends it to the calldata of the transaction that needs it. The contract (`PrimaryProdDataServiceConsumerBase`) accepts a price only if 3 of RedStone's 5 production signers signed it. The company wallet cannot set or change prices. The same contract works on any EVM chain.

Because a signed package stays usable after it is signed, a trader who could choose the price would open at an old price they already know is stale. So every open and close is two steps:

1. **Request:** `open` or `close` is mined at block time *T*. No price is involved.
2. **Fill:** anyone (the trader's app does it automatically, the keeper as backup) calls `fillOpen` / `fillClose` with the package whose timestamp is in `[T, T + fillWindow]` (20 s). That price did not exist when the request landed.

An open nobody fills within 30 minutes can be cancelled; the trader gets the margin back less 5%, so withholding a fill on purpose never pays.

### Price proxy and the RedStone API key

RedStone's gateway (`https://oracle-gateway.a.redstone.finance`) only answers requests carrying an API key in an `x-api-key` header. The key must not be shipped to browsers, so the app asks `api/redstone.js`, a Vercel function on our own domain, which adds the key and forwards the request:

```
/api/redstone/f/BTC,ETH/v2/data-packages/latest/redstone-primary-prod
  -> <gateway>/v2/data-packages/latest-by-data-feeds/redstone-primary-prod?dataFeedIds=BTC,ETH
```

- **Getting a key:** RedStone issues keys through the form linked from their [pull-model docs](https://docs.redstone.finance/docs/stage1-market-data/price-feeds/pull-model/) (company name, feeds, Telegram handle; they reply by Telegram/email). They give two (gateway URL, key) pairs.
- **Set in Vercel** (Settings, Environment Variables, Production), then redeploy: `REDSTONE_API_KEY` and `REDSTONE_GATEWAY_URL` (the first pair), `REDSTONE_API_KEY_2` and `REDSTONE_GATEWAY_URL_2` (the fallback pair). Optional: `REDSTONE_FEEDS` (default `BTC,ETH,SOL`; add a symbol here when you add a market).
- **Rate limit:** RedStone allows 1 request per second per key. The proxy tries the second pair when the first is rate-limited, history is fetched on a shared 2-minute grid so the cache answers most of it, and the keeper paces its history scans (`HISTORY_GAP_MS`, default 1100). Very recent history (under 2 minutes) and any answer with fewer than 3 signers are only cached for 5 s, so a fill is never stuck on an incomplete answer.
- The proxy only serves the listed feeds and `redstone-primary-prod`, and only history from the last 15 days at 10-second steps. Latest prices are cached at Vercel's edge for 5 s and history for good, so visitors share requests and the key's quota is not multiplied per visitor.
- The proxy cannot change prices: the contract checks RedStone's signatures, whatever the proxy returns.
- The keeper uses the same proxy by default, so the key lives in one place.
- Test locally: `npm run oracle:local`, then `node scripts/test-proxy-local.mjs`.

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

**Company wallet `0x0B6a2a3AB3189B7643e3B81F4e67a9aF78FBDF58`** is the owner and fee recipient. It can pause new opens, add markets and tune fees inside hard limits. It cannot move trader margin or LP funds, cannot set prices, and cannot stop anyone closing, settling or withdrawing.

### Known limits

- Wallet address, market, margin and entry price are public. Use a fresh wallet for unlinkability.
- Liquidations are proven with RedStone's 10-second history. A dip shorter than 10 s between packages cannot be proven. How far back RedStone's gateways keep history is not documented; positions can stay open 14 days, so confirm retention with RedStone.
- Liquidation is only enforced if someone challenges within the window. Run the keeper: it records every price it sees and fills gaps from history at `SCAN_STEP_SECONDS` spacing (60 s default), so a short dip during a keeper outage can be missed.
- When a request's 20 s window contains two packages, whoever fills it can choose between them. Fees cover the small edge this gives.
- LP share price ignores open positions' unrealised PnL (it is hidden). The 1-day withdrawal cooldown and reservation limit, but do not remove, informed-LP timing.
- Fills depend on RedStone's gateways being reachable. If they are down, opens wait (and can be cancelled after 30 minutes) and closes wait.

## Layout

```
contracts/   Foundry project: EncipheredPerps.sol, mocks, tests, deploy scripts
web/         Static site: landing page (index.html), trading app (app.html), js/oracle.js (RedStone client)
keeper/      Bot that fills requests, challenges dodged liquidations, settles, cancels and expires
scripts/     Static server, local RedStone stand-in, end-to-end tests, bundle entries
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

Then `npm start` and open http://localhost:3000/app?chain=31337&dev=1 (Anvil's unlocked dev account; test buttons mint USDC and move the local test price). `npm run oracle:local` signs with public Anvil keys and is only trusted by `EncipheredPerpsLocal`, which refuses to deploy outside chain 31337.

Signed-payload tests against the running local chain:

```bash
npm run test:e2e
```

```bash
node scripts/test-keeper-local.mjs
```

After changing `scripts/*-entry.js`, run `npm run build:vendor` and bump the `?v=` on the vendor imports in `web/js/app.js`.

## Deploy to Elysium mainnet

**From the browser (no tools needed):** open `/deploy` on the site (e.g. https://www.encipheredfinance.xyz/deploy), connect the deploying wallet on Elysium, tick the confirmation and press Deploy. The wallet signs each step: deploy, three markets, and an ownership offer to the company wallet (skipped if the company wallet deploys). The page then links to the app on the new contract, can seed the pool, and shows an **Accept ownership** button when the company wallet connects. Progress is saved in the browser, so a rejected step can be resumed. After changing the contract, run `npm run build:deploy` to refresh `web/artifacts/bytecode.json`.

**From the command line:**

You need HYPE on Elysium for gas in the deployer wallet. Use a hardware wallet (`--ledger`) or `--interactive`; never put a private key in a file or chat. Confirm RedStone's licence first (see above).

1. Deploy:
   ```bash
   cd contracts && forge script script/DeployElysium.s.sol --rpc-url https://rpc.elysium.kinetiq.xyz --broadcast --ledger
   ```
   It prints the `EncipheredPerps` address and deploy block, adds BTC, ETH and SOL markets, and starts an ownership transfer to the company wallet. It uses Kinetiq's canonical USDC `0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65`.
2. From the company wallet, call `acceptOwnership()` on the contract.
3. Seed the pool: approve USDC to the contract and call `deposit(amount)`. Trading needs free liquidity of at least 9× the margin of each position.
4. In `web/js/config.js`, set `perps` and `deployBlock` for chain 99901. Commit and push; Vercel and Railway redeploy.
5. Run the keeper (below).

Try it first on Elysium testnet (99801) with faucet USDC and real RedStone prices: `forge script script/DeployTestnet.s.sol --rpc-url https://testnet-rpc.elysium.kinetiq.xyz --broadcast --ledger`, set `perps` for 99801, open `/app?chain=99801`.

Arbitrum One works the same way with `script/DeployArbitrum.s.sol` (adds the sequencer-uptime check) and `?chain=42161`.

## Keeper on Railway

Create a second service from this repo with:

- Build: `npm ci --prefix keeper`
- Start: `node keeper/keeper.mjs`
- Variables: `RPC_URL` (`https://rpc.elysium.kinetiq.xyz` or a provider endpoint), `PERPS_ADDRESS`, `START_BLOCK` (deploy block), `KEEPER_PRIVATE_KEY` (a dedicated wallet holding only a little HYPE for gas; set it in the Railway dashboard yourself). Optional: `HISTORY_GAP_MS`, `MAX_SCAN_REQUESTS` (default 1200), `ORACLE_URLS` (default `https://www.encipheredfinance.xyz/api/redstone/f/{feeds}`, the price proxy), `SCAN_STEP_SECONDS`, `POLL_SECONDS`.

Without `KEEPER_PRIVATE_KEY` it runs in dry-run mode and only logs what it would do. Keep it running continuously: it records every signed price it sees, which is how it proves short dips.

## Hosting

- Vercel serves `web/` as static files and runs the price proxy in `api/` (`vercel.json`). It needs `REDSTONE_API_KEY`.
- Railway runs `npm start`, a dependency-free static server for `web/`.
