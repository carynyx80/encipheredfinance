// Forwards RedStone price requests to the authenticated gateway, adding the API key
// on the server so it never reaches the browser. Shared by api/redstone.js (Vercel)
// and scripts/test-proxy-local.mjs.
//
// Incoming path (what the RedStone SDK 0.9 builds after the configured URL):
//   f/<FEEDS>/v2/data-packages/latest/<service>
//   f/<FEEDS>/v2/data-packages/historical/<service>/<timestampMs>
// <FEEDS> is a comma-separated list, e.g. BTC,ETH,SOL.
//
// Forwarded to (current gateway API):
//   <GATEWAY>/v2/data-packages/latest-by-data-feeds/<service>?dataFeedIds=<FEEDS>
//   <GATEWAY>/v2/data-packages/historical-by-data-feeds/<service>/<ts>?dataFeedIds=<FEEDS>
// If the gateway answers 404 to that, the plain latest/historical path is tried
// and the answer is cut down to the requested feeds.

export const DEFAULT_GATEWAY = 'https://oracle-gateway.a.redstone.finance';
export const DEFAULT_FEEDS = ['BTC', 'ETH', 'SOL'];
const SERVICES = new Set(['redstone-primary-prod']);
const STEP_MS = 10_000;
const MAX_AGE_MS = 15 * 24 * 3600 * 1000; // positions expire after 14 days; challenges look back that far
const TIMEOUT_MS = 8_000;

const fail = (status, message) => ({
  status,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  body: JSON.stringify({ error: message }),
});

/** Checks the path. Returns { feeds, kind, service, ts } or a string saying what is wrong. */
export function parsePath(path, allowedFeeds = DEFAULT_FEEDS, now = Date.now()) {
  const parts = String(path || '').split('/').filter(Boolean);
  if (parts.length < 6 || parts[0] !== 'f' || parts[2] !== 'v2' || parts[3] !== 'data-packages') return 'bad path';
  const feeds = [...new Set(decodeURIComponent(parts[1]).split(','))].sort();
  if (!feeds.length || feeds.some((f) => !allowedFeeds.includes(f))) return 'unknown feed';
  const kind = parts[4];
  const service = parts[5];
  if (!SERVICES.has(service)) return 'unknown data service';
  if (kind === 'latest') return parts.length === 6 ? { feeds, kind, service } : 'bad path';
  if (kind !== 'historical' || parts.length !== 7 || !/^\d{13}$/.test(parts[6])) return 'bad path';
  const ts = Number(parts[6]);
  if (ts % STEP_MS) return 'timestamp must be a multiple of 10 s';
  if (ts > now) return 'timestamp is in the future';
  if (ts < now - MAX_AGE_MS) return 'timestamp is too old';
  return { feeds, kind, service, ts };
}

async function get(url, apiKey, fetchImpl) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const headers = { accept: 'application/json' };
    if (apiKey) headers['x-api-key'] = apiKey;
    return await fetchImpl(url, { headers, signal: ctl.signal });
  } finally {
    clearTimeout(t);
  }
}

/**
 * @param path    request path after /api/redstone/
 * @param opts    { apiKey, gateway, feeds, fetchImpl, now }
 * @returns       { status, headers, body }
 */
export async function forward(path, { apiKey, gateway = DEFAULT_GATEWAY, feeds = DEFAULT_FEEDS, fetchImpl = fetch, now = Date.now() } = {}) {
  const req = parsePath(path, feeds, now);
  if (typeof req === 'string') return fail(400, req);

  const base = gateway.replace(/\/+$/, '');
  const tail = req.kind === 'historical' ? `/${req.ts}` : '';
  const ids = encodeURIComponent(req.feeds.join(','));
  const byFeeds = `${base}/v2/data-packages/${req.kind}-by-data-feeds/${req.service}${tail}?dataFeedIds=${ids}`;
  const plain = `${base}/v2/data-packages/${req.kind}/${req.service}${tail}`;

  let r;
  try {
    r = await get(byFeeds, apiKey, fetchImpl);
    if (r.status === 404) r = await get(plain, apiKey, fetchImpl);
  } catch (e) {
    return fail(502, e.name === 'AbortError' ? 'price gateway timed out' : 'price gateway unreachable');
  }
  if (r.status === 401 || r.status === 403) {
    return fail(502, apiKey ? 'price gateway refused the API key' : 'REDSTONE_API_KEY is not set on the server');
  }
  if (!r.ok) return fail(502, `price gateway answered ${r.status}`);

  let data;
  try { data = await r.json(); } catch { return fail(502, 'price gateway sent a bad answer'); }
  const out = {};
  for (const f of req.feeds) if (Array.isArray(data?.[f])) out[f] = data[f];
  if (!Object.keys(out).length) return fail(502, 'price gateway had no packages for these feeds');

  return {
    status: 200,
    headers: {
      'content-type': 'application/json',
      // Signed packages never change: historical answers can be cached for good.
      // Latest answers are shared for 5 s, half of RedStone's 10 s signing interval.
      'cache-control': req.kind === 'historical'
        ? 'public, max-age=86400, s-maxage=31536000, immutable'
        : 'public, max-age=0, s-maxage=5, stale-while-revalidate=5',
    },
    body: JSON.stringify(out),
  };
}
