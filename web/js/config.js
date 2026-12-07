// Network settings for the app. After deploying, paste the EncipheredPerps address and deploy block here.
export const NETWORKS = {
  42161: {
    name: 'Arbitrum One',
    rpc: 'https://arb1.arbitrum.io/rpc',
    explorer: 'https://arbiscan.io',
    perps: '', // set after running script/DeployArbitrum.s.sol
    deployBlock: 0n,
    multicall3: '0xcA11bde05977b3631167028862bE2a173976CA11',
    logChunk: 200000n,
    mock: false,
    // shown before the contract is configured; must match the markets added in DeployArbitrum.s.sol
    feeds: [
      { symbol: 'BTC', feed: '0x6ce185860a4963106506C203335A2910413708e9' },
      { symbol: 'ETH', feed: '0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612' },
      { symbol: 'SOL', feed: '0x24ceA4b8ce57cdA5058b924B9B9987992450590c' },
    ],
  },
  99901: {
    name: 'Elysium',
    rpc: 'https://rpc.elysium.kinetiq.xyz', // shared public RPC; use a provider endpoint for production
    explorer: 'https://elysium.kinetiq.xyz/explorer',
    perps: '', // set after running script/DeployElysium.s.sol
    deployBlock: 0n,
    multicall3: '0xcA11bde05977b3631167028862bE2a173976CA11',
    logChunk: 10000n,
    mock: false,
    nativeSymbol: 'HYPE',
  },
  99801: {
    name: 'Elysium Testnet',
    rpc: 'https://testnet-rpc.elysium.kinetiq.xyz',
    explorer: 'https://elysium.kinetiq.xyz/testnet-explorer',
    perps: '', // set after running script/DeployTestnet.s.sol on 99801
    deployBlock: 0n,
    multicall3: '0xcA11bde05977b3631167028862bE2a173976CA11',
    logChunk: 10000n,
    mock: true,
    nativeSymbol: 'HYPE',
  },
  31337: {
    name: 'Local Anvil',
    rpc: 'http://127.0.0.1:8545',
    explorer: '',
    perps: '0xDc64a140Aa3E981100a9becA4E685f962f0cF6C9', // deterministic address from a fresh Anvil + DeployTestnet
    deployBlock: 0n,
    multicall3: '',
    logChunk: 100000n,
    mock: true,
  },
};

// The app uses ?chain=31337 to pick another network; otherwise this one.
export const DEFAULT_CHAIN = 42161;
