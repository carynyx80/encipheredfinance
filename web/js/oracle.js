// Signed prices from the Perps Finance price signer (signer/signer.mjs), shared by the web app and keeper.
// No dependencies: runs in browsers and Node 18+.

// Anvil test accounts #7-#9: must match EncipheredPerpsLocal. Local development only.
export const LOCAL_SIGNERS = [
  '0x14dC79964da2C08b23698B3D3cc7Ca32193d9955',
  '0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f',
  '0xa0Ee7A142d267C1f36714E4a8F75612F20a79720',
];

export const PACKAGE_INTERVAL_MS = 10_000; // the signer signs a package every 10 s
const MAGIC = '454e435052494345'; // "ENCPRICE", must match EncipheredPerps.PRICE_MAGIC

const word = (v) => BigInt(v).toString(16).padStart(64, '0');
const strip = (h) => (h.startsWith('0x') ? h.slice(2) : h);

/** Calldata suffix for one package: feedId | price | timestampMs | signatures | count | magic (hex, no 0x). */
export function encodePackage(pkg) {
  const sigs = pkg.signatures.map(strip);
  if (!sigs.length || sigs.length > 8 || sigs.some((s) => s.length !== 130)) throw new Error('bad signatures');
  return strip(pkg.feedId) + word(pkg.price) + word(pkg.timestamp) + sigs.join('') + sigs.length.toString(16).padStart(2, '0') + MAGIC;
}

/**
 * @param config  { url: string }   base URL of the price signer, e.g. https://prices.example.com
 */
export function makeOracle({ url }) {
  const base = url.replace(/\/+$/, '');

  async function get(path) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 8_000);
    try {
      const r = await fetch(base + path, { signal: ctl.signal });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(`price signer: ${body.error || 'HTTP ' + r.status}`);
      return body;
    } catch (e) {
      if (e.name === 'AbortError') throw new Error('price signer: timed out');
      if (e instanceof TypeError) throw new Error('price signer: unreachable');
      throw e;
    } finally { clearTimeout(t); }
  }

  const summarise = (p) => ({ price: Number(p.price) / 1e8, raw: BigInt(p.price), timestamp: p.timestamp, signers: p.signatures.length });

  return {
    /** Latest prices for display: { BTC: { price, raw, timestamp, signers } } */
    async latest(symbols) {
      const resp = await get(`/v1/latest?feeds=${symbols.join(',')}`);
      const out = {};
      for (const s of symbols) if (resp[s]) out[s] = summarise(resp[s]);
      return out;
    },

    /** First signed price at or after a time (up to 60 s later). */
    async at(symbol, timestampMs) {
      const resp = await get(`/v1/at/${Math.floor(timestampMs)}?feeds=${symbol}`);
      return summarise(resp[symbol]);
    },

    /**
     * Package to append to a transaction's calldata (hex, no 0x), plus the price it carries.
     * Pass timestampMs for the first package at or after that time (fills, challenges); omit for the latest.
     */
    async payload(symbol, timestampMs) {
      const resp = timestampMs
        ? await get(`/v1/at/${Math.floor(timestampMs)}?feeds=${symbol}`)
        : await get(`/v1/latest?feeds=${symbol}`);
      const p = resp[symbol];
      if (!p) throw new Error(`price signer: no ${symbol} price`);
      return { ...summarise(p), hex: encodePackage(p) };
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
