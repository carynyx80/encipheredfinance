// Network settings for the app. After deploying, paste the EncipheredPerps address and deploy block here.
//
// oracle.signers: 'prod' = RedStone's production signers (same on every chain);
//                 'local' = Anvil test keys, served by scripts/local-oracle.mjs.
// oracle.urls:    where to fetch signed prices. PRICE_PROXY is our Vercel function
//                 (api/redstone.js), which adds the RedStone API key on the server.
// Relative, so it works on www.encipheredfinance.xyz, the apex and Vercel preview URLs alike.
export const PRICE_PROXY = '/api/redstone/f/{feeds}';

export const NETWORKS = {
  99901: {
    name: 'Elysium',
    rpc: 'https://rpc.elysium.kinetiq.xyz', // shared public RPC; use a provider endpoint for production
    explorer: 'https://elysium.kinetiq.xyz/explorer',
    perps: '0x10f736D560A5a1E4CDa63e895F1BD4C2Edfa4D14', // deployed by the company wallet
    deployBlock: 19561106n,
    usdc: '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65', // Kinetiq canonical USDC (6 dp)
    multicall3: '0xcA11bde05977b3631167028862bE2a173976CA11',
    logChunk: 10000n,
    mock: false,
    nativeSymbol: 'HYPE',
    oracle: { signers: 'prod', urls: [PRICE_PROXY] },
  },
  99801: {
    name: 'Elysium Testnet',
    rpc: 'https://testnet-rpc.elysium.kinetiq.xyz',
    explorer: 'https://elysium.kinetiq.xyz/testnet-explorer',
    perps: '', // set after running script/DeployTestnet.s.sol on 99801
    deployBlock: 0n,
    multicall3: '0xcA11bde05977b3631167028862bE2a173976CA11',
    logChunk: 10000n,
    mock: true, // faucet USDC; prices are real RedStone prices
    nativeSymbol: 'HYPE',
    oracle: { signers: 'prod', urls: [PRICE_PROXY] },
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
    oracle: { signers: 'prod', urls: [PRICE_PROXY] },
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
    oracle: { signers: 'local', urls: ['http://localhost:4401'] },
  },
};

// Markets every deployment adds (DeployBase._addMarkets), used for prices before a contract is configured.
export const SYMBOLS = ['BTC', 'ETH', 'SOL'];

// Owner and fee recipient of every deployment. Never holds trader or pool funds.
export const COMPANY = '0x0B6a2a3AB3189B7643e3B81F4e67a9aF78FBDF58';

// The app uses ?chain=99801 (etc.) to pick another network; otherwise this one.
export const DEFAULT_CHAIN = 99901;
