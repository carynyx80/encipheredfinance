// Enciphered Finance price signer.
//
// Every 10 s it reads Hyperliquid's public oracle price for each feed, signs a package
// (feedId, price with 8 decimals, timestamp in ms) with its signer key(s), stores it, and serves it.
// EncipheredPerps accepts a package only if enough of its configured signers signed it.
//
// TRUST: whoever holds these keys can sign any price. Keep this service and its volume private.
//
// Environment
//   PORT                  HTTP port (default 8080)
//   DATA_DIR              where packages and the generated key are kept (default ./data). On Railway,
//                         mount a volume here so history and the key survive restarts.
//   SIGNER_PRIVATE_KEYS   optional, comma-separated. If unset, a key is generated on first start and
//                         saved to DATA_DIR/signer-key (never printed); only its address is shown.
//   FEEDS                 default BTC,ETH,SOL (Hyperliquid perp names)
//   MAX_DEVIATION_BPS     skip a feed when Hyperliquid's oracle and mark prices differ by more (default 200)
//   MAX_JUMP_BPS          skip a feed when it moved more than this since the last package (default 1500)
//   PRICE_SOURCE          'hyperliquid' (default) or 'fake' (local development: deterministic prices,
//                         signed on demand for any time, POST /move to shift them)
//
// API (CORS open, read only)
//   GET /v1/signers                       { signers: [address] }
//   GET /v1/latest?feeds=BTC,ETH          { BTC: package, ETH: package }
//   GET /v1/at/<timestampMs>?feeds=BTC    first package at or after the time (up to 60 s later), per feed
//   GET /health
// package = { feed, feedId, price, timestamp, signatures: [0x…65 bytes] }; price is a decimal string, 8 dp.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { keccak256, encodeAbiParameters, toHex, stringToHex } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';

export const INTERVAL = 10_000;
export const PRICE_DOMAIN = keccak256(stringToHex('EncipheredFinance.Price.v1'));
const KEEP_MS = 15 * 24 * 3600 * 1000; // positions live up to 14 days; challenges look back that far
const LOOKAHEAD_MS = 60_000;

export const feedId = (symbol) => toHex(symbol, { size: 32 });
export const priceHash = (fid, price, ts) =>
  keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'uint256' }],
    [PRICE_DOMAIN, fid, BigInt(price), BigInt(ts)]));

/** "47681.3" -> 4768130000000n (8 decimals, exact) */
export function toUnits(decimal) {
  const [i, f = ''] = String(decimal).split('.');
  if (!/^\d+$/.test(i) || !/^\d*$/.test(f)) throw new Error(`bad price ${decimal}`);
  return BigInt(i) * 10n ** 8n + BigInt((f + '00000000').slice(0, 8));
}

async function signPackage(accounts, symbol, price, ts) {
  const fid = feedId(symbol);
  const h = priceHash(fid, price, ts);
  const signatures = await Promise.all(accounts.map((a) => a.signMessage({ message: { raw: h } })));
  return { feed: symbol, feedId: fid, price: price.toString(), timestamp: ts, signatures };
}

// ------------------------------------------------------------------ price sources
async function hyperliquidPrices(feeds, { maxDeviationBps }) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 4_000);
  try {
    const r = await fetch('https://api.hyperliquid.xyz/info', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'metaAndAssetCtxs' }), signal: ctl.signal,
    });
    if (!r.ok) throw new Error(`hyperliquid answered ${r.status}`);
    const [meta, ctxs] = await r.json();
    const out = {};
    meta.universe.forEach((a, i) => {
      if (!feeds.includes(a.name)) return;
      const oracle = toUnits(ctxs[i].oraclePx);
      const mark = toUnits(ctxs[i].markPx);
      const dev = (oracle > mark ? oracle - mark : mark - oracle) * 10_000n / oracle;
      if (oracle === 0n) return;
      if (dev > BigInt(maxDeviationBps)) { console.warn(`${a.name}: oracle ${ctxs[i].oraclePx} vs mark ${ctxs[i].markPx}, skipped`); return; }
      out[a.name] = oracle;
    });
    return out;
  } finally { clearTimeout(t); }
}

function fakeSource(feeds) {
  const BASE = { BTC: 46_500, ETH: 1_455, SOL: 61 };
  const moves = Object.fromEntries(feeds.map((f) => [f, []]));
  const priceAt = (symbol, ts) => {
    const s = ts / 1000;
    let p = (BASE[symbol] || 100) * (1 + 0.003 * Math.sin(s / 900) + 0.001 * Math.sin(s / 97));
    for (const m of moves[symbol]) if (ts >= m.from) p *= m.factor;
    return toUnits(p.toFixed(symbol === 'SOL' ? 4 : 2));
  };
  return { priceAt, moves };
}

// ------------------------------------------------------------------ store
function makeStore(dir) {
  const byFeed = new Map(); // feed -> sorted array of packages
  fs.mkdirSync(dir, { recursive: true });
  const day = (ts) => new Date(ts).toISOString().slice(0, 10);
  const add = (pkg) => {
    if (!byFeed.has(pkg.feed)) byFeed.set(pkg.feed, []);
    const a = byFeed.get(pkg.feed);
    if (a.length && a[a.length - 1].timestamp >= pkg.timestamp) return false;
    a.push(pkg);
    return true;
  };
  // load the last 15 days
  const cutoff = Date.now() - KEEP_MS;
  for (const f of fs.readdirSync(dir).filter((f) => /^prices-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort()) {
    if (f < `prices-${day(cutoff)}.jsonl`) { fs.rmSync(path.join(dir, f)); continue; }
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!line) continue;
      try { add(JSON.parse(line)); } catch { /* torn last line after a crash */ }
    }
  }
  return {
    save(pkgs) {
      const lines = pkgs.filter(add).map((p) => JSON.stringify(p) + '\n').join('');
      if (lines) fs.appendFileSync(path.join(dir, `prices-${day(pkgs[0].timestamp)}.jsonl`), lines);
    },
    latest: (feed) => { const a = byFeed.get(feed); return a && a[a.length - 1]; },
    firstFrom(feed, ts) {
      const a = byFeed.get(feed) || [];
      let lo = 0, hi = a.length;
      while (lo < hi) { const m = (lo + hi) >> 1; if (a[m].timestamp < ts) lo = m + 1; else hi = m; }
      const p = a[lo];
      return p && p.timestamp <= ts + LOOKAHEAD_MS ? p : null;
    },
    prune() {
      const c = Date.now() - KEEP_MS;
      for (const a of byFeed.values()) { let k = 0; while (k < a.length && a[k].timestamp < c) k++; if (k) a.splice(0, k); }
    },
  };
}

function loadKeys(dir) {
  const env = (process.env.SIGNER_PRIVATE_KEYS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (env.length) return env;
  const file = path.join(dir, 'signer-key');
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, generatePrivateKey() + '\n', { mode: 0o600 });
    console.log('generated a new signer key in', file);
  }
  return [fs.readFileSync(file, 'utf8').trim()];
}

// ------------------------------------------------------------------ service
export async function startSigner(opts = {}) {
  const port = Number(opts.port ?? process.env.PORT ?? 8080);
  const feeds = opts.feeds ?? (process.env.FEEDS || 'BTC,ETH,SOL').split(',').map((s) => s.trim()).filter(Boolean);
  const fake = (opts.source ?? process.env.PRICE_SOURCE) === 'fake';
  const dir = opts.dataDir ?? process.env.DATA_DIR ?? './data';
  const maxDeviationBps = Number(process.env.MAX_DEVIATION_BPS || 200);
  const maxJumpBps = BigInt(process.env.MAX_JUMP_BPS || 1500);
  const accounts = (opts.keys ?? loadKeys(dir)).map((k) => privateKeyToAccount(k));
  const signers = accounts.map((a) => a.address);

  const store = fake ? null : makeStore(dir);
  const src = fake ? fakeSource(feeds) : null;
  const fakeCache = new Map();
  const fakeAt = async (feed, ts) => {
    const key = `${feed}:${ts}`;
    if (!fakeCache.has(key)) {
      if (fakeCache.size > 20_000) fakeCache.clear();
      fakeCache.set(key, signPackage(accounts, feed, src.priceAt(feed, ts), ts));
    }
    return fakeCache.get(key);
  };
  const boundary = (ts) => Math.floor(ts / INTERVAL) * INTERVAL;

  async function tick() {
    const ts = boundary(Date.now());
    try {
      const prices = await hyperliquidPrices(feeds, { maxDeviationBps });
      const pkgs = [];
      for (const f of feeds) {
        const px = prices[f];
        if (!px) continue;
        const prev = store.latest(f);
        if (prev && ts - prev.timestamp <= 60_000) {
          const p0 = BigInt(prev.price);
          if ((px > p0 ? px - p0 : p0 - px) * 10_000n > p0 * maxJumpBps) { console.warn(`${f}: jump ${prev.price} -> ${px}, skipped`); continue; }
        }
        pkgs.push(await signPackage(accounts, f, px, ts));
      }
      if (pkgs.length) store.save(pkgs);
    } catch (e) { console.error('tick:', e.message); }
  }

  const send = (res, code, body, cache = 'no-store') => {
    res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': cache });
    res.end(JSON.stringify(body));
  };
  const askFeeds = (url) => {
    const q = (url.searchParams.get('feeds') || feeds.join(',')).split(',').filter(Boolean);
    return q.every((f) => feeds.includes(f)) ? q : null;
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      const parts = url.pathname.split('/').filter(Boolean);
      if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST' }); return res.end(); }
      if (url.pathname === '/health') return send(res, 200, { ok: true, signers, feeds, source: fake ? 'fake' : 'hyperliquid' });
      if (url.pathname === '/v1/signers') return send(res, 200, { signers }, 'public, max-age=60');
      if (fake && req.method === 'POST' && parts[0] === 'move') {
        const symbol = url.searchParams.get('symbol');
        const pct = Number(url.searchParams.get('pct'));
        if (!src.moves[symbol] || !Number.isFinite(pct)) return send(res, 400, { error: 'symbol and pct required' });
        const from = boundary(Date.now()) + INTERVAL;
        src.moves[symbol].push({ from, factor: 1 + pct / 100 });
        fakeCache.clear();
        return send(res, 200, { symbol, from, price: src.priceAt(symbol, from).toString() });
      }
      if (req.method !== 'GET' || parts[0] !== 'v1') return send(res, 404, { error: 'not found' });
      const want = askFeeds(url);
      if (!want) return send(res, 400, { error: 'unknown feed' });
      const now = Date.now();
      if (parts[1] === 'latest' && parts.length === 2) {
        const out = {};
        for (const f of want) {
          const p = fake ? await fakeAt(f, boundary(now)) : store.latest(f);
          if (p) out[f] = p;
        }
        return send(res, Object.keys(out).length ? 200 : 503, Object.keys(out).length ? out : { error: 'no prices yet' }, 'public, max-age=2');
      }
      if (parts[1] === 'at' && parts.length === 3 && /^\d{1,15}$/.test(parts[2])) {
        const ts = Number(parts[2]);
        if (ts > now) return send(res, 404, { error: 'that time is in the future' });
        const out = {};
        for (const f of want) {
          const p = fake ? await fakeAt(f, Math.ceil(ts / INTERVAL) * INTERVAL) : store.firstFrom(f, ts);
          if (p && p.timestamp <= now) out[f] = p;
        }
        if (Object.keys(out).length !== want.length) return send(res, 404, { error: 'no package for that time yet' });
        return send(res, 200, out, 'public, max-age=31536000, immutable');
      }
      send(res, 404, { error: 'not found' });
    } catch (e) {
      console.error('request:', e.message);
      send(res, 500, { error: 'internal error' });
    }
  });

  await new Promise((ok) => server.listen(port, ok));
  console.log(`price signer on :${port}, ${fake ? 'FAKE prices' : 'Hyperliquid oracle prices'}, feeds ${feeds.join(',')}, signers ${signers.join(',')}`);

  let timers = [];
  if (!fake) {
    await tick();
    const align = () => {
      const wait = INTERVAL - (Date.now() % INTERVAL) + 250; // just after each 10 s boundary
      timers[0] = setTimeout(async () => { await tick(); align(); }, wait);
    };
    align();
    timers[1] = setInterval(() => store.prune(), 3600_000);
  }
  return { server, signers, close: () => { timers.forEach((t) => clearTimeout(t)); clearInterval(timers[1]); server.close(); } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startSigner().catch((e) => { console.error(e); process.exit(1); });
}
