// LOCAL DEVELOPMENT ONLY: a stand-in for RedStone's gateway, for use with Anvil and EncipheredPerpsLocal.
// Serves the same routes the RedStone SDK calls, with packages signed by Anvil test keys #7-#9.
//
//   node scripts/local-oracle.mjs            (port 4401)
//   curl -X POST 'localhost:4401/move?symbol=BTC&pct=-2'   shift a price by a percentage from now on
import http from 'node:http';
import protocol from '@redstone-finance/protocol';

const { DataPackage, NumericDataPoint } = protocol;
const PORT = Number(process.env.PORT || 4401);
const INTERVAL = 10_000;
// Well-known Anvil test keys. Anyone can sign with them, which is why only EncipheredPerpsLocal trusts them.
const KEYS = [
  '0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356',
  '0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97',
  '0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6',
];
const BASE = { BTC: 46_500, ETH: 1_455, SOL: 61 };
const moves = { BTC: [], ETH: [], SOL: [] }; // [{ from, factor }]

// Deterministic gentle wobble so history is stable across requests, plus manual moves.
function priceAt(symbol, ts) {
  const t = ts / 1000;
  let p = BASE[symbol] * (1 + 0.003 * Math.sin(t / 900) + 0.001 * Math.sin(t / 97));
  for (const m of moves[symbol]) if (ts >= m.from) p *= m.factor;
  return Number(p.toFixed(symbol === 'SOL' ? 4 : 2));
}

const cache = new Map();
function packagesAt(ts) {
  if (cache.has(ts)) return cache.get(ts);
  const out = {};
  for (const symbol of Object.keys(BASE)) {
    const value = priceAt(symbol, ts);
    out[symbol] = KEYS.map((key) =>
      new DataPackage([new NumericDataPoint({ dataFeedId: symbol, value, decimals: 8 })], ts, symbol).sign(key).toObj());
  }
  if (cache.size > 5000) cache.clear();
  cache.set(ts, out);
  return out;
}

const send = (res, code, body) => {
  res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
  res.end(JSON.stringify(body));
};

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const parts = url.pathname.split('/').filter(Boolean);
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (req.method === 'POST' && parts[0] === 'move') {
    const symbol = url.searchParams.get('symbol');
    const pct = Number(url.searchParams.get('pct'));
    if (!moves[symbol] || !Number.isFinite(pct)) return send(res, 400, { error: 'symbol and pct required' });
    const from = Math.floor(Date.now() / INTERVAL) * INTERVAL + INTERVAL; // next package onwards
    moves[symbol].push({ from, factor: 1 + pct / 100 });
    cache.clear();
    return send(res, 200, { symbol, from, price: priceAt(symbol, from) });
  }
  if (parts[0] === 'v2' && parts[1] === 'data-packages') {
    const now = Math.floor(Date.now() / INTERVAL) * INTERVAL;
    if (parts[2] === 'latest') return send(res, 200, packagesAt(now));
    if (parts[2] === 'historical') {
      const ts = Math.floor(Number(parts[4]) / INTERVAL) * INTERVAL;
      if (!ts || ts > now) return send(res, 404, { error: 'no packages for that time' });
      return send(res, 200, packagesAt(ts));
    }
  }
  send(res, 404, { error: 'not found' });
}).listen(PORT, () => console.log(`local oracle on http://localhost:${PORT} (signers: anvil #7-#9)`));
