// Enciphered Finance keeper.
// - fills open and close requests the trader's app did not fill (first signed price after the request)
// - challenges closed positions whose liquidation price was crossed while they were open (earns 5% of margin),
//   using signed historical RedStone prices
// - settles positions after the challenge window (pays the trader; no reward)
// - cancels opens nobody could fill, and expires positions older than maxDuration (earns 1% of margin)
//
// Env:
//   RPC_URL, PERPS_ADDRESS
//   KEEPER_PRIVATE_KEY   dedicated hot wallet holding only gas (HYPE on Elysium). Omit for a dry run.
//   START_BLOCK          deploy block
//   POLL_SECONDS         position checks (default 30)
//   ORACLE_SIGNERS       'prod' (default) or 'local' (Anvil + scripts/local-oracle.mjs)
//   ORACLE_URLS          comma-separated price sources; {feeds} is replaced by the symbols asked for.
//                        Default: our price proxy, which holds the RedStone API key.
//   SCAN_STEP_SECONDS    spacing of historical prices fetched where the keeper has no recorded prices (default 60)
import { createPublicClient, createWalletClient, http, parseAbi, getAddress, encodeFunctionData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import sdk from '@redstone-finance/sdk';
import { PERPS_ABI, S } from '../web/js/core.js';
import { makeOracle, REDSTONE_PROD_SIGNERS, LOCAL_SIGNERS, PACKAGE_INTERVAL_MS, fillTimestamp } from '../web/js/oracle.js';

const RPC = process.env.RPC_URL;
const PERPS = process.env.PERPS_ADDRESS && getAddress(process.env.PERPS_ADDRESS);
const KEY = process.env.KEEPER_PRIVATE_KEY;
const UNLOCKED = process.env.KEEPER_UNLOCKED_ADDRESS; // local Anvil only
const POLL = Number(process.env.POLL_SECONDS || 30) * 1000;
const CHUNK = BigInt(process.env.LOG_CHUNK || 10000);
const SCAN_STEP = Number(process.env.SCAN_STEP_SECONDS || 60) * 1000;
const MAX_SCAN = Number(process.env.MAX_SCAN_REQUESTS || 1200); // ~22 min at 1 request/s, inside the 30 min challenge window
const HISTORY_GAP_MS = Number(process.env.HISTORY_GAP_MS || (process.env.ORACLE_SIGNERS === 'local' ? 0 : 1100));
const LOCAL = process.env.ORACLE_SIGNERS === 'local';
const DEFAULT_URLS = 'https://www.encipheredfinance.xyz/api/redstone/f/{feeds}';
const URLS = (process.env.ORACLE_URLS || (LOCAL ? '' : DEFAULT_URLS)).split(',').map((s) => s.trim()).filter(Boolean);
const DRY = !KEY && !UNLOCKED;
if (!RPC || !PERPS) { console.error('Set RPC_URL and PERPS_ADDRESS'); process.exit(1); }

const perpsAbi = parseAbi(PERPS_ABI);
const pub = createPublicClient({ transport: http(RPC) });
const chainId = await pub.getChainId();
const chain = { id: chainId, name: 'chain', nativeCurrency: { name: 'Native', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const account = KEY ? privateKeyToAccount(KEY.startsWith('0x') ? KEY : '0x' + KEY) : UNLOCKED ? getAddress(UNLOCKED) : null;
const wallet = account ? createWalletClient({ account, chain, transport: http(RPC) }) : null;
const oracle = makeOracle(sdk, { urls: URLS, signers: LOCAL ? LOCAL_SIGNERS : REDSTONE_PROD_SIGNERS });
console.log(`keeper on chain ${chainId}, perps ${PERPS}, ${DRY ? 'DRY RUN (no key)' : 'signer ' + (account.address || account)}, ${LOCAL ? 'LOCAL' : 'RedStone'} prices`);

const read = (fn, args = []) => pub.readContract({ address: PERPS, abi: perpsAbi, functionName: fn, args });
const toPx = (n) => BigInt(Math.round(n * 1e8));
let nextBlock = BigInt(process.env.START_BLOCK || 0);
const watch = new Set(); // ids not yet final
const markets = []; // symbols by market id
const verdicts = new Map(); // id -> crossing timestamp (ms) or null, for Closing positions

// ---- price recorder: every signed price the keeper sees, so dips can be proven without rescanning history
const seen = new Map(); // symbol -> Map(ts -> price bigint)
function record(symbol, ts, price) {
  if (!seen.has(symbol)) seen.set(symbol, new Map());
  const m = seen.get(symbol);
  m.set(ts, price);
  const cutoff = Date.now() - 15 * 86_400_000;
  if (m.size > 140_000) for (const t of m.keys()) { if (t < cutoff) m.delete(t); else break; }
}
async function recordLatest() {
  if (!markets.length) return;
  try {
    const latest = await oracle.latest(markets);
    for (const [sym, v] of Object.entries(latest)) record(sym, v.timestamp, toPx(v.price));
  } catch (e) { console.error('price poll:', e.message); }
}

async function tx(fn, args, payloadHex) {
  if (DRY) { console.log('[dry] would call', fn, args.map(String).join(',')); return; }
  const data = encodeFunctionData({ abi: perpsAbi, functionName: fn, args }) + (payloadHex || '');
  await pub.call({ account, to: PERPS, data }); // revert here instead of on-chain
  const hash = await wallet.sendTransaction({ account, chain, to: PERPS, data });
  const rc = await pub.waitForTransactionReceipt({ hash });
  console.log(fn, args.map(String).join(','), rc.status, hash);
}

async function fill(fn, id, symbol, requestTime) {
  const ts = fillTimestamp(Number(requestTime));
  if (Date.now() < ts + 5_000) return; // give the trader's app the first chance and the gateways time
  const payload = await oracle.payload(symbol, ts);
  await tx(fn, [id], payload.hex);
}

const crosses = (p, price) => (p.isLong ? price <= p.liqPrice : price >= p.liqPrice);

/** A signed timestamp in [entryPriceTime, exitPriceTime] whose price crossed the liquidation level, or null. */
async function findCrossing(symbol, p) {
  const from = Number(p.entryPriceTime), to = Number(p.exitPriceTime);
  // 1) prices the keeper recorded live
  const rec = seen.get(symbol) || new Map();
  const covered = [];
  for (const [ts, price] of rec) {
    if (ts < from || ts > to) continue;
    covered.push(ts);
    if (crosses(p, price)) return ts;
  }
  // 2) historical prices for the parts of the range the keeper did not record
  covered.sort((a, b) => a - b);
  const gaps = [];
  let cursor = from;
  for (const ts of covered) { if (ts - cursor > 3 * PACKAGE_INTERVAL_MS) gaps.push([cursor, ts]); cursor = ts; }
  if (to - cursor > 3 * PACKAGE_INTERVAL_MS) gaps.push([cursor, to]);
  const times = [];
  for (const [a, b] of gaps) for (let t = a; t <= b && times.length < MAX_SCAN; t += SCAN_STEP) times.push(t);
  if (times.length >= MAX_SCAN) console.warn(`position ${p.id}: history scan capped at ${MAX_SCAN} prices`);
  // One request at a time, paced: RedStone allows 1 request/s per API key.
  let missing = 0;
  for (const t of times) {
    const b = await atPaced(symbol, t);
    if (!b) { missing++; continue; }
    record(symbol, b.timestamp, toPx(b.price));
    if (b.timestamp >= from && b.timestamp <= to && crosses(p, toPx(b.price))) return b.timestamp;
  }
  // A scan with holes is not a clean verdict: return undefined so the next tick scans again.
  if (missing) { console.warn(`position ${p.id}: ${missing} historical prices unavailable, will rescan`); return undefined; }
  return null;
}

let lastHistoryCall = 0;
async function atPaced(symbol, t) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const wait = lastHistoryCall + HISTORY_GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastHistoryCall = Date.now();
    try { return await oracle.at(symbol, t); } catch { /* rate limited or missing; back off */ }
    await new Promise((r) => setTimeout(r, 2_000 * (attempt + 1)));
  }
  return null;
}

async function tick() {
  if (!markets.length) {
    const n = await read('marketCount');
    for (let i = 0n; i < n; i++) markets.push((await read('markets', [i]))[2]);
  }
  const head = await pub.getBlockNumber();
  const ev = perpsAbi.find((x) => x.name === 'PositionOpened');
  while (nextBlock <= head) {
    const end = nextBlock + CHUNK - 1n < head ? nextBlock + CHUNK - 1n : head;
    for (const l of await pub.getLogs({ address: PERPS, event: ev, fromBlock: nextBlock, toBlock: end })) watch.add(l.args.id);
    nextBlock = end + 1n;
  }
  const now = (await pub.getBlock()).timestamp;
  const [maxDur, fillDeadline] = await Promise.all([read('maxDuration'), read('fillDeadline')]);
  for (const id of [...watch]) {
    try {
      const p = { ...(await read('getPosition', [id])), id };
      const symbol = markets[p.marketId];
      if (p.status === S.Pending) {
        if (now > p.openTime + fillDeadline) await tx('cancelOpen', [id]);
        else await fill('fillOpen', id, symbol, p.openTime);
      } else if (p.status === S.Open || p.status === S.ClosePending) {
        if (now > p.openTime + maxDur) await tx('expire', [id]);
        else if (p.status === S.ClosePending) await fill('fillClose', id, symbol, p.closeTime);
      } else if (p.status === S.Closing) {
        if (!verdicts.has(id)) {
          const v = await findCrossing(symbol, p);
          if (v === undefined) continue; // incomplete scan: neither challenge nor settle yet
          verdicts.set(id, v);
        }
        const ts = verdicts.get(id);
        if (ts !== null && now <= p.settleAfter) {
          const proof = await oracle.payload(symbol, ts);
          console.log(`position ${id}: ${symbol} ${proof.price} at ${new Date(ts).toISOString()} crossed liq ${Number(p.liqPrice) / 1e8}`);
          await tx('challenge', [id], proof.hex);
        } else if (ts === null && now > p.settleAfter) await tx('settle', [id]);
      } else if (p.status >= S.Settled) { watch.delete(id); verdicts.delete(id); }
    } catch (e) { console.error('position', String(id), e.shortMessage || e.message); }
  }
}

const once = process.argv.includes('--once');
if (!once) setInterval(recordLatest, PACKAGE_INTERVAL_MS);
do {
  try { await tick(); await recordLatest(); } catch (e) { console.error('tick failed:', e.shortMessage || e.message); }
  if (!once) await new Promise((r) => setTimeout(r, POLL));
} while (!once);
