// Enciphered Finance keeper.
// - challenges revealed positions whose liquidation price the oracle crossed while they were open (earns 5% of margin)
// - settles positions after the challenge window (pays the trader; no reward)
// - expires positions older than maxDuration (earns 1% of margin)
//
// Env: RPC_URL, PERPS_ADDRESS, KEEPER_PRIVATE_KEY (a dedicated hot wallet holding only gas), START_BLOCK, POLL_SECONDS
import { createPublicClient, createWalletClient, http, parseAbi, getAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { PERPS_ABI, FEED_ABI } from '../web/js/core.js';

const RPC = process.env.RPC_URL;
const PERPS = process.env.PERPS_ADDRESS && getAddress(process.env.PERPS_ADDRESS);
const KEY = process.env.KEEPER_PRIVATE_KEY;
const UNLOCKED = process.env.KEEPER_UNLOCKED_ADDRESS; // local Anvil only
const POLL = Number(process.env.POLL_SECONDS || 30) * 1000;
const CHUNK = BigInt(process.env.LOG_CHUNK || 50000);
const DRY = !KEY && !UNLOCKED;
if (!RPC || !PERPS) { console.error('Set RPC_URL and PERPS_ADDRESS'); process.exit(1); }

const perpsAbi = parseAbi(PERPS_ABI);
const feedAbi = parseAbi(FEED_ABI);
const pub = createPublicClient({ transport: http(RPC) });
const chainId = await pub.getChainId();
const chain = { id: chainId, name: 'chain', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const account = KEY ? privateKeyToAccount(KEY.startsWith('0x') ? KEY : '0x' + KEY) : UNLOCKED ? getAddress(UNLOCKED) : null;
const wallet = account ? createWalletClient({ account, chain, transport: http(RPC) }) : null;
console.log(`keeper on chain ${chainId}, perps ${PERPS}, ${DRY ? 'DRY RUN (no key)' : 'signer ' + (account.address || account)}`);

const read = (fn, args = []) => pub.readContract({ address: PERPS, abi: perpsAbi, functionName: fn, args });
let nextBlock = BigInt(process.env.START_BLOCK || 0);
const watch = new Map(); // id -> true while Open or Closing
const markets = [];

async function tx(fn, args) {
  if (DRY) { console.log('[dry] would call', fn, args.map(String).join(',')); return; }
  const { request } = await pub.simulateContract({ account, address: PERPS, abi: perpsAbi, functionName: fn, args });
  const hash = await wallet.writeContract(request);
  const rc = await pub.waitForTransactionReceipt({ hash });
  console.log(fn, args.map(String).join(','), rc.status, hash);
}

/** Find a round in [openTime, closeTime] that crossed liq. Walks back from the latest round of the current phase. */
async function findCrossingRound(feed, p) {
  const latest = await pub.readContract({ address: feed, abi: feedAbi, functionName: 'latestRoundData' });
  const phase = latest[0] >> 64n;
  let agg = latest[0] & ((1n << 64n) - 1n);
  for (let n = 0; agg >= 1n && n < 5000; n++, agg--) {
    const id = (phase << 64n) | agg;
    const r = await pub.readContract({ address: feed, abi: feedAbi, functionName: 'getRoundData', args: [id] }).catch(() => null);
    if (!r) continue;
    const t = r[3];
    if (t < p.openTime) break;
    if (t > p.closeTime) continue;
    const price = BigInt(r[1]);
    if (p.isLong ? price <= p.liqPrice : price >= p.liqPrice) return id;
  }
  return null;
}

async function tick() {
  if (!markets.length) {
    const n = await read('marketCount');
    for (let i = 0n; i < n; i++) markets.push((await read('markets', [i]))[0]);
  }
  const head = await pub.getBlockNumber();
  const ev = perpsAbi.find((x) => x.name === 'PositionOpened');
  while (nextBlock <= head) {
    const end = nextBlock + CHUNK - 1n < head ? nextBlock + CHUNK - 1n : head;
    for (const l of await pub.getLogs({ address: PERPS, event: ev, fromBlock: nextBlock, toBlock: end })) watch.set(l.args.id, true);
    nextBlock = end + 1n;
  }
  const now = (await pub.getBlock()).timestamp;
  const [win, maxDur] = await Promise.all([read('challengeWindow'), read('maxDuration')]);
  for (const id of [...watch.keys()]) {
    try {
      const p = await read('getPosition', [id]);
      if (p.status === 1 && now > p.openTime + maxDur) await tx('expire', [id]);
      else if (p.status === 2) {
        const round = await findCrossingRound(markets[p.marketId], p);
        if (round !== null && now <= p.closeTime + win) await tx('challenge', [id, round]);
        else if (round === null && now > p.closeTime + win) await tx('settle', [id]);
      } else if (p.status >= 3) watch.delete(id);
    } catch (e) { console.error('position', String(id), e.shortMessage || e.message); }
  }
}

const once = process.argv.includes('--once');
do {
  try { await tick(); } catch (e) { console.error('tick failed:', e.shortMessage || e.message); }
  if (!once) await new Promise((r) => setTimeout(r, POLL));
} while (!once);
