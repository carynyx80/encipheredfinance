// RedStone signed prices, shared by the web app and the keeper.
// `sdk` is @redstone-finance/sdk (bundled in web/vendor/redstone.js for the browser).

// Must match PrimaryProdDataServiceConsumerBase.getAuthorisedSignerIndex
export const REDSTONE_PROD_SIGNERS = [
  '0x8BB8F32Df04c8b654987DAaeD53D6B6091e3B774',
  '0xdEB22f54738d54976C4c0fe5ce6d408E40d88499',
  '0x51Ce04Be4b3E32572C4Ec9135221d0691Ba7d202',
  '0xDD682daEC5A90dD295d14DA4b0bec9281017b5bE',
  '0x9c5AE89C4Af6aA32cE58588DBaF90d18a855B6de',
];

// Anvil test accounts #7-#9: must match EncipheredPerpsLocal. Local development only.
export const LOCAL_SIGNERS = [
  '0x14dC79964da2C08b23698B3D3cc7Ca32193d9955',
  '0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f',
  '0xa0Ee7A142d267C1f36714E4a8F75612F20a79720',
];

export const PACKAGE_INTERVAL_MS = 10_000; // RedStone signs a package every 10 s

const plain = (p) => (typeof p.toObj === 'function' ? p.toObj() : p);
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * @param sdk     { requestDataPackages, convertDataPackagesResponse }
 * @param config  { urls?: string[], signers: string[], uniqueSignersCount?: number }
 *                A URL may contain {feeds}, replaced by the requested symbols (e.g. BTC,ETH):
 *                our price proxy (api/redstone.js) uses it to ask the gateway for just those feeds.
 */
export function makeOracle(sdk, { urls, signers, uniqueSignersCount = 3, dataServiceId = 'redstone-primary-prod' }) {
  const base = { dataServiceId, uniqueSignersCount, authorizedSigners: signers };
  const list = urls && urls.length ? urls : null;

  async function request(symbols, historicalTimestamp) {
    const params = { ...base, dataPackagesIds: symbols };
    if (list) {
      const feeds = [...symbols].sort().join(',');
      params.urls = list.map((u) => u.replace('{feeds}', feeds));
    }
    if (historicalTimestamp) params.historicalTimestamp = historicalTimestamp;
    return sdk.requestDataPackages(params);
  }

  function summarise(resp, symbol) {
    const pkgs = (resp[symbol] || []).map(plain);
    if (!pkgs.length) throw new Error(`no ${symbol} price`);
    const values = pkgs.map((p) => Number(p.dataPoints[0].value));
    return { price: median(values), timestamp: pkgs[0].timestampMilliseconds, signers: pkgs.length };
  }

  return {
    /** Latest prices for display: { BTC: { price, timestamp } } */
    async latest(symbols) {
      const resp = await request(symbols);
      const out = {};
      for (const s of symbols) {
        try { out[s] = summarise(resp, s); } catch { /* feed missing */ }
      }
      return out;
    },

    /** Signed price at a 10 s boundary in the past. */
    async at(symbol, timestampMs) {
      const ts = Math.floor(timestampMs / PACKAGE_INTERVAL_MS) * PACKAGE_INTERVAL_MS;
      return summarise(await request([symbol], ts), symbol);
    },

    /**
     * Payload to append to a transaction's calldata (hex, no 0x), plus the price it carries.
     * Pass timestampMs for a historical package (challenges, fills of older requests).
     */
    async payload(symbol, timestampMs) {
      const ts = timestampMs ? Math.floor(timestampMs / PACKAGE_INTERVAL_MS) * PACKAGE_INTERVAL_MS : undefined;
      const resp = await request([symbol], ts);
      const info = summarise(resp, symbol);
      return { ...info, hex: sdk.convertDataPackagesResponse({ [symbol]: resp[symbol] }, 'hex') };
    },
  };
}

/**
 * First package timestamp a fill may use for a request mined at `requestTimeSec`
 * (the contract accepts [requestTime, requestTime + fillWindow]).
 */
export function fillTimestamp(requestTimeSec) {
  const t = requestTimeSec * 1000;
  return Math.ceil(t / PACKAGE_INTERVAL_MS) * PACKAGE_INTERVAL_MS;
}
