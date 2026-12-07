// Network settings for the app. After deploying, paste the EncipheredPerps address and deploy block here.
//
// prices: the price signer service (signer/signer.mjs). It signs Hyperliquid's oracle price every 10 s
//         with keys the contract is configured to trust. localPrices: true = the local fake-price signer
//         (scripts/local-oracle.mjs), which also shows the test-price buttons.
// Served through the site itself (a Vercel rewrite to https://prices.encipheredfinance.xyz, see vercel.json),
// so browsers never need to reach a second domain.
export const PRICE_SIGNER = '/prices';

export const NETWORKS = {
  99901: {
    name: 'Elysium',
    rpc: 'https://rpc.elysium.kinetiq.xyz', // shared public RPC; use a provider endpoint for production
    explorer: 'https://elysium.kinetiq.xyz/explorer',
    // Signed-price contract, deployed from /deploy by the company wallet.
    // (The RedStone-priced contract 0x10f736D560A5a1E4CDa63e895F1BD4C2Edfa4D14 is retired.)
    perps: '0xDd507172740a58D708a40A2e6DfBD6D7144A843c',
    deployBlock: 19609422n,
    usdc: '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65', // Kinetiq canonical USDC (6 dp)
    multicall3: '0xcA11bde05977b3631167028862bE2a173976CA11',
    logChunk: 10000n,
    mock: false,
    nativeSymbol: 'HYPE',
    prices: PRICE_SIGNER,
  },
  99801: {
    name: 'Elysium Testnet',
    rpc: 'https://testnet-rpc.elysium.kinetiq.xyz',
    explorer: 'https://elysium.kinetiq.xyz/testnet-explorer',
    perps: '', // set after running script/DeployTestnet.s.sol on 99801
    deployBlock: 0n,
    multicall3: '0xcA11bde05977b3631167028862bE2a173976CA11',
    logChunk: 10000n,
    mock: true, // faucet USDC; real prices from the price signer
    nativeSymbol: 'HYPE',
    prices: PRICE_SIGNER,
  },
  42161: {
    name: 'Arbitrum One',
    rpc: 'https://arb1.arbitrum.io/rpc',
    explorer: 'https://arbiscan.io',
    perps: '', // set after running script/DeployArbitrum.s.sol
    deployBlock: 0n,
    usdc: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', // native USDC
    sequencerFeed: '0xFdB631F5EE196F0ed6FAa767959853A9F217697D',
    multicall3: '0xcA11bde05977b3631167028862bE2a173976CA11',
    logChunk: 200000n,
    mock: false,
    prices: PRICE_SIGNER,
  },
  31337: {
    name: 'Local Anvil',
    rpc: 'http://127.0.0.1:8545',
    explorer: '',
    perps: '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512', // fresh Anvil + DeployLocal
    deployBlock: 0n,
    multicall3: '',
    logChunk: 100000n,
    mock: true,
    prices: 'http://localhost:4401',
    localPrices: true,
  },
};

// Markets every deployment adds (DeployBase._addMarkets), used for prices before a contract is configured.
export const SYMBOLS = ['BTC', 'ETH', 'SOL'];

// Owner and fee recipient of every deployment. Never holds trader or pool funds.
export const COMPANY = '0x0B6a2a3AB3189B7643e3B81F4e67a9aF78FBDF58';

// The app uses ?chain=99801 (etc.) to pick another network; otherwise this one.
export const DEFAULT_CHAIN = 99901;
