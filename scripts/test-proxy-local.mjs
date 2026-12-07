// Tests the price proxy (api/_gateway.js, api/redstone.js) against scripts/local-oracle.mjs.
// Run: npm run oracle:local   (in another terminal), then: node scripts/test-proxy-local.mjs
import http from 'node:http';
import * as sdk from '@redstone-finance/sdk';
import { forward, parsePath } from '../api/_gateway.js';
import { GET } from '../api/redstone.js';
import { makeOracle, LOCAL_SIGNERS } from '../web/js/oracle.js';

const GW = 'http://localhost:4401';
let pass = 0, failed = 0;
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`);
  ok ? pass++ : failed++;
};

// 1. Path checks
const now = Date.now();
const recent = Math.floor((now - 60_000) / 10_000) * 10_000;
const P = 'f/BTC,ETH/v2/data-packages';
check('accepts latest', typeof parsePath(`${P}/latest/redstone-primary-prod`, undefined, now) === 'object');
check('accepts historical', typeof parsePath(`${P}/historical/redstone-primary-prod/${recent}`, undefined, now) === 'object');
for (const [name, p] of [
  ['rejects unknown feed', 'f/DOGE/v2/data-packages/latest/redstone-primary-prod'],
  ['rejects other data service', `${P}/latest/redstone-avalanche-prod`],
  ['rejects future timestamp', `${P}/historical/redstone-primary-prod/${recent + 3_600_000}`],
  ['rejects old timestamp', `${P}/historical/redstone-primary-prod/${recent - 20 * 86_400_000}`],
  ['rejects odd timestamp', `${P}/historical/redstone-primary-prod/${recent + 1}`],
  ['rejects extra path', `${P}/latest/redstone-primary-prod/../../x`],
  ['rejects missing prefix', 'v2/data-packages/latest/redstone-primary-prod'],
]) check(name, typeof parsePath(p, undefined, now) === 'string');

// 2. Key header, fallback path, filtering
const seen = [];
const spy = async (url, init) => { seen.push({ url, key: init.headers['x-api-key'] }); return fetch(url, init); };
const r = await forward(`${P}/latest/redstone-primary-prod`, { apiKey: 'k-123', gateway: GW, fetchImpl: spy });
const body = JSON.parse(r.body);
check('sends key to gateway', seen.length && seen.every((s) => s.key === 'k-123'));
check('asks by-data-feeds first', seen[0]?.url.includes('/latest-by-data-feeds/redstone-primary-prod?dataFeedIds=BTC%2CETH'));
check('falls back to plain path on 404', seen[1]?.url === `${GW}/v2/data-packages/latest/redstone-primary-prod`);
check('returns only asked feeds', r.status === 200 && Object.keys(body).sort().join() === 'BTC,ETH', Object.keys(body).join());
check('latest cached 5 s', r.headers['cache-control'].includes('s-maxage=5'));
const h = await forward(`${P}/historical/redstone-primary-prod/${recent}`, { gateway: GW });
check('very recent history cached only 5 s', h.status === 200 && h.headers['cache-control'].includes('s-maxage=5'));
const older = Math.floor((now - 600_000) / 10_000) * 10_000;
const h2 = await forward(`${P}/historical/redstone-primary-prod/${older}`, { gateway: GW });
check('settled history cached for good', h2.status === 200 && h2.headers['cache-control'].includes('immutable'));
const two = async (url) => { const r = await fetch(url); if (!r.ok) return r; const d = await r.json(); for (const k in d) d[k] = d[k].slice(0, 2); return new Response(JSON.stringify(d)); };
const h3 = await forward(`${P}/historical/redstone-primary-prod/${older}`, { gateway: GW, fetchImpl: two });
check('never caches fewer than 3 signers for good', h3.status === 200 && !h3.headers['cache-control'].includes('immutable'));

// Rate limit: 1 request/s per key, second (gateway, key) pair as fallback
const limited = async () => new Response('{}', { status: 429 });
const keys = [];
const firstLimited = async (url, init) => { keys.push(init.headers['x-api-key']); return init.headers['x-api-key'] === 'a' ? limited() : fetch(url, init); };
const fb = await forward(`${P}/latest/redstone-primary-prod`, { targets: [{ gateway: GW, apiKey: 'a' }, { gateway: GW, apiKey: 'b' }], fetchImpl: firstLimited });
check('falls back to second key on 429', fb.status === 200 && keys.join() === 'a,b,b', keys.join());
const rl = await forward(`${P}/latest/redstone-primary-prod`, { apiKey: 'a', fetchImpl: limited });
check('passes 429 on with retry-after, uncached', rl.status === 429 && rl.headers['retry-after'] === '1' && rl.headers['cache-control'] === 'no-store');

// 3. Refusals give readable errors and never the key
const refuse = async () => new Response('{"message":"Forbidden"}', { status: 403 });
const noKey = await forward(`${P}/latest/redstone-primary-prod`, { fetchImpl: refuse });
check('says key is missing', noKey.status === 502 && noKey.body.includes('REDSTONE_API_KEY is not set'));
const badKey = await forward(`${P}/latest/redstone-primary-prod`, { apiKey: 'secret-xyz', fetchImpl: refuse });
check('says key was refused, without echoing it', badKey.body.includes('refused') && !badKey.body.includes('secret-xyz'));

// 4. The Vercel handler itself, with env vars
process.env.REDSTONE_API_KEY = 'env-key';
process.env.REDSTONE_GATEWAY_URL = GW;
process.env.REDSTONE_API_KEY_2 = 'env-key-2';
const realFetch = globalThis.fetch;
let envKey; const envKeys = [];
globalThis.fetch = (url, init) => { envKey = init.headers['x-api-key']; envKeys.push(envKey); return realFetch(url, init); };
const res = await GET(new Request(`https://www.encipheredfinance.xyz/api/redstone?p=${encodeURIComponent('f/SOL/v2/data-packages/latest/redstone-primary-prod')}`));
globalThis.fetch = realFetch;
check('handler uses REDSTONE_API_KEY first', envKeys[0] === 'env-key' && !envKeys.includes('env-key-2'));
check('handler returns SOL packages', res.status === 200 && Array.isArray((await res.json()).SOL));

// 5. Real SDK through the proxy, as the app and keeper use it
const server = http.createServer(async (req, rs) => {
  const path = new URL(req.url, 'http://x').pathname.replace(/^\/api\/redstone\//, '');
  const out = await forward(path, { apiKey: 'k', gateway: GW });
  rs.writeHead(out.status, out.headers).end(out.body);
}).listen(4402);
await new Promise((ok) => server.once('listening', ok));
const oracle = makeOracle(sdk, { urls: ['http://localhost:4402/api/redstone/f/{feeds}'], signers: LOCAL_SIGNERS });
try {
  const latest = await oracle.latest(['BTC', 'ETH', 'SOL']);
  check('SDK latest via proxy', ['BTC', 'ETH', 'SOL'].every((s) => latest[s]?.price > 0), JSON.stringify(Object.fromEntries(Object.entries(latest).map(([k, v]) => [k, v.price]))));
  const at = await oracle.at('BTC', now - 120_000);
  check('SDK historical via proxy', at.price > 0 && at.timestamp <= now - 120_000);
  const pl = await oracle.payload('ETH');
  check('SDK payload via proxy', /^[0-9a-f]+$/i.test(pl.hex) && pl.hex.length > 200 && pl.signers >= 3);
} catch (e) {
  check('SDK via proxy', false, e.message);
}
server.close();

console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
