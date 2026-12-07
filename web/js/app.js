import {
  createPublicClient, createWalletClient, http, custom, parseAbi, keccak256, encodeAbiParameters,
  toHex, hexToBytes, bytesToHex, formatUnits, parseUnits, defineChain, getAddress, BaseError,
} from '../vendor/viem.js';
import { NETWORKS, DEFAULT_CHAIN } from './config.js';
import {
  PERPS_ABI, ERC20_ABI, FEED_ABI, STATUS, KEY_MESSAGE, makeCore,
  liquidationPrice, pnlOf, estimateFees, roundHistory,
} from './core.js';

const $ = (id) => document.getElementById(id);
const core = makeCore({ keccak256, encodeAbiParameters, toHex, hexToBytes, bytesToHex });
const perpsAbi = parseAbi(PERPS_ABI);
const erc20Abi = parseAbi(ERC20_ABI);
const feedAbi = parseAbi(FEED_ABI);

// ---------------------------------------------------------------- network
const qs = new URLSearchParams(location.search);
const chainId = Number(qs.get('chain') || DEFAULT_CHAIN);
const net = NETWORKS[chainId];
const chain = defineChain({
  id: chainId,
  name: net.name,
  nativeCurrency: { name: net.nativeSymbol || 'Ether', symbol: net.nativeSymbol || 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [net.rpc] } },
  blockExplorers: net.explorer ? { default: { name: 'Explorer', url: net.explorer } } : undefined,
  contracts: net.multicall3 ? { multicall3: { address: net.multicall3 } } : undefined,
});
const pub = createPublicClient({ chain, transport: http(net.rpc) });
const PERPS = net.perps ? getAddress(net.perps) : null;

// ---------------------------------------------------------------- state
const S = {
  account: null, wallet: null, key: null, devWallet: false,
  usdc: null, markets: [], m: 0, params: {}, pool: {}, price: null, priceAge: 0,
  history: [], positions: [], balance: 0n, allowance: 0n, side: true, lp: {},
};

const usd = (v, d = 2) => '$' + Number(formatUnits(v, 6)).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const px = (v) => Number(formatUnits(v, 8)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const short = (a) => a.slice(0, 6) + '…' + a.slice(-4);
const ago = (t) => { const s = Math.max(0, Math.floor(Date.now() / 1000 - t)); return s < 60 ? s + 's ago' : s < 3600 ? Math.floor(s / 60) + 'm ago' : Math.floor(s / 3600) + 'h ago'; };
const junk = (n) => Array.from({ length: n }, () => 'abcdef0123456789'[Math.random() * 16 | 0]).join('');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function say(el, text, err = false) { $(el).textContent = text; $(el).classList.toggle('err', err); }
function errText(e) {
  if (e instanceof BaseError) return e.shortMessage || e.message;
  return e?.message || String(e);
}

// ---------------------------------------------------------------- boot
$('netChip').textContent = net.name;
if (!PERPS) {
  $('bannerDeploy').classList.add('show');
  $('bannerDeploy').textContent = `Contracts are not deployed on ${net.name} yet. The page shows live oracle prices once a market address is configured.`;
}
if (net.mock) {
  $('bannerNet').classList.add('show');
  $('bannerNet').textContent = 'Test network: USDC and prices are mock contracts.';
  $('dev').hidden = false;
}

function renderMarkets() {
  $('mkts').innerHTML = S.markets.map((m) => `<button type="button" data-i="${m.id}" aria-pressed="${m.id === S.m}"${m.enabled ? '' : ' disabled'}>${esc(m.symbol)}-PERP</button>`).join('');
}

async function loadStatic() {
  if (!PERPS) {
    S.markets = (net.feeds || []).map((f, i) => ({ id: i, feed: f.feed, enabled: true, symbol: f.symbol }));
    renderMarkets();
    return;
  }
  const r = (fn, args = []) => pub.readContract({ address: PERPS, abi: perpsAbi, functionName: fn, args });
  const [usdc, count, maxLev, cap, fee, borrow, win, maxDur, maxMargin, cool] = await Promise.all([
    r('usdc'), r('marketCount'), r('maxLeverage'), r('profitCap'), r('tradeFeeBps'), r('borrowBpsPerHour'),
    r('challengeWindow'), r('maxDuration'), r('maxMarginPerPosition'), r('lpCooldown'),
  ]);
  S.usdc = usdc;
  S.params = { maxLev, cap, fee, borrow, win, maxDur, maxMargin, cool };
  S.markets = [];
  for (let i = 0n; i < count; i++) {
    const [feed, , enabled, symbol] = await r('markets', [i]);
    S.markets.push({ id: Number(i), feed, enabled, symbol });
  }
  renderMarkets();
  $('lev').max = String(maxLev);
  $('kLev').textContent = maxLev + 'x';
  $('pFee').textContent = (Number(fee) / 100).toFixed(2) + '%';
  $('pBorrow').textContent = (Number(borrow) / 100).toFixed(2) + '%';
  $('pWin').textContent = Math.round(Number(win) / 60) + ' min';
  $('lCool').textContent = Math.round(Number(cool) / 3600) + ' h';
}

$('mkts').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  S.m = Number(b.dataset.i);
  for (const x of $('mkts').children) x.setAttribute('aria-pressed', x.dataset.i == S.m);
  S.history = [];
  refreshPrice(true);
});

// ---------------------------------------------------------------- prices + chart
async function refreshPrice(full = false) {
  const m = S.markets[S.m]; if (!m) return;
  try {
    const [roundId, answer, , updatedAt] = await pub.readContract({ address: m.feed, abi: feedAbi, functionName: 'latestRoundData' });
    S.price = answer; S.priceAge = Number(updatedAt);
    $('kPrice').textContent = px(answer);
    $('kAge').textContent = ago(S.priceAge);
    const last = S.history[S.history.length - 1];
    if (full || !S.history.length) {
      S.history = await roundHistory(pub, m.feed, 120, !!net.multicall3, feedAbi);
    } else if (!last || last.roundId !== roundId) {
      S.history.push({ roundId, price: answer, time: Number(updatedAt) });
      if (S.history.length > 240) S.history.shift();
    }
    $('chartEmpty').hidden = S.history.length > 1;
    drawChart();
    renderForm();
  } catch (e) {
    $('chartEmpty').hidden = false;
    $('chartEmpty').textContent = 'Could not read the oracle: ' + errText(e);
  }
}

const cv = $('cv'), ctx = cv.getContext('2d');
function drawChart() {
  const box = $('chartBox'), W = box.clientWidth, H = box.clientHeight, r = devicePixelRatio || 1;
  cv.width = W * r; cv.height = H * r; ctx.setTransform(r, 0, 0, r, 0, 0); ctx.clearRect(0, 0, W, H);
  const h = S.history; if (h.length < 2) return;
  const mine = S.positions.filter((p) => p.marketId === S.m && p.status === 1 && p.note);
  const vals = h.map((x) => Number(x.price));
  for (const p of mine) vals.push(Number(p.entryPrice), Number(p.liq));
  let hi = Math.max(...vals), lo = Math.min(...vals);
  const pad = (hi - lo) * 0.08 || hi * 0.001; hi += pad; lo -= pad;
  const padR = 84, padT = 14, padB = 26, t0 = h[0].time, t1 = Math.max(h[h.length - 1].time, Date.now() / 1000);
  const x = (t) => 8 + (t - t0) / (t1 - t0 || 1) * (W - padR - 16);
  const y = (v) => padT + (hi - v) / (hi - lo) * (H - padT - padB);
  ctx.font = '12px "Geist Mono", monospace'; ctx.textBaseline = 'middle';
  for (let i = 0; i <= 4; i++) {
    const v = lo + (hi - lo) * i / 4, yy = y(v);
    ctx.strokeStyle = '#1d1d22'; ctx.beginPath(); ctx.moveTo(0, yy); ctx.lineTo(W - padR, yy); ctx.stroke();
    ctx.fillStyle = '#6f6f76'; ctx.fillText(px(BigInt(Math.round(v))), W - padR + 8, yy);
  }
  // step line: oracle price holds until the next round
  const grad = ctx.createLinearGradient(0, padT, 0, H - padB);
  grad.addColorStop(0, 'rgba(236,235,230,.16)'); grad.addColorStop(1, 'rgba(236,235,230,0)');
  ctx.beginPath(); ctx.moveTo(x(h[0].time), y(vals[0]));
  for (let i = 1; i < h.length; i++) { ctx.lineTo(x(h[i].time), y(Number(h[i - 1].price))); ctx.lineTo(x(h[i].time), y(Number(h[i].price))); }
  ctx.lineTo(x(t1), y(Number(h[h.length - 1].price)));
  ctx.strokeStyle = '#ecebe6'; ctx.lineWidth = 1.5; ctx.stroke();
  ctx.lineTo(x(t1), H - padB); ctx.lineTo(x(h[0].time), H - padB); ctx.closePath(); ctx.fillStyle = grad; ctx.fill();
  ctx.lineWidth = 1;
  const tag = (v, label, color, dash) => {
    const yy = y(v); ctx.setLineDash(dash); ctx.strokeStyle = color; ctx.beginPath(); ctx.moveTo(0, yy); ctx.lineTo(W - padR, yy); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = color; ctx.fillRect(W - padR + 2, yy - 10, padR - 4, 20); ctx.fillStyle = '#0a0a0b'; ctx.fillText(label, W - padR + 8, yy);
  };
  for (const p of mine) { tag(Number(p.entryPrice), 'entry', '#8d8d93', [2, 3]); tag(Number(p.liq), 'liq', '#ef5b68', [4, 4]); }
  tag(Number(h[h.length - 1].price), px(h[h.length - 1].price), '#ecebe6', [3, 4]);
  ctx.fillStyle = '#6f6f76'; ctx.textBaseline = 'alphabetic'; ctx.font = '12.5px Geist, sans-serif';
  ctx.fillText(`${S.markets[S.m]?.symbol}/USD · Chainlink · last ${h.length} updates`, 10, H - 8);
}
const chartRO = new ResizeObserver(drawChart); chartRO.observe($('chartBox'));

// ---------------------------------------------------------------- pool + public feed
async function refreshPool() {
  if (!PERPS) return;
  const r = (fn, args = []) => pub.readContract({ address: PERPS, abi: perpsAbi, functionName: fn, args });
  const [assets, res, locked, free] = await Promise.all([r('poolAssets'), r('reserved'), r('lockedMargin'), r('freeLiquidity')]);
  S.pool = { assets, res, locked, free };
  $('pAssets').textContent = usd(assets, 0);
  $('pRes').textContent = usd(res, 0);
  $('pMargin').textContent = usd(locked, 0);
  $('kFree').textContent = usd(free, 0);
  $('pMeter').style.width = (assets ? Math.min(100, Number(res * 1000n / assets) / 10) : 0) + '%';
  try {
    const to = await pub.getBlockNumber();
    const from = to > 20000n ? to - 20000n : 0n;
    const logs = await pub.getLogs({ address: PERPS, event: perpsAbi.find((x) => x.name === 'PositionOpened'), fromBlock: from > net.deployBlock ? from : net.deployBlock, toBlock: to });
    const rows = logs.slice(-14).reverse();
    $('feed').innerHTML = rows.length ? rows.map((l) => `<div><span>${esc(S.markets[Number(l.args.marketId)]?.symbol ?? '?')} · ${junk(6)}</span><span>${usd(l.args.margin, 0)}</span><span>#${l.args.id}</span></div>`).join('') : '<div><span class="mute">No opens yet</span></div>';
  } catch { /* public RPCs may limit log ranges; the feed is optional */ }
}

// ---------------------------------------------------------------- wallet
async function connect() {
  try {
    if (window.ethereum) {
      const [addr] = await window.ethereum.request({ method: 'eth_requestAccounts' });
      const cur = Number(await window.ethereum.request({ method: 'eth_chainId' }));
      if (cur !== chainId) {
        try { await window.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: toHex(chainId) }] }); }
        catch (e) {
          if (e.code === 4902) await window.ethereum.request({ method: 'wallet_addEthereumChain', params: [{ chainId: toHex(chainId), chainName: net.name, rpcUrls: [net.rpc], nativeCurrency: { name: net.nativeSymbol || 'Ether', symbol: net.nativeSymbol || 'ETH', decimals: 18 }, blockExplorerUrls: net.explorer ? [net.explorer] : undefined }] });
          else throw e;
        }
      }
      S.account = getAddress(addr);
      S.wallet = createWalletClient({ account: S.account, chain, transport: custom(window.ethereum) });
      window.ethereum.on?.('accountsChanged', () => location.reload());
      window.ethereum.on?.('chainChanged', () => location.reload());
    } else if (net.mock) {
      // Local Anvil only: use its unlocked dev account. No keys involved.
      const [addr] = await pub.request({ method: 'eth_accounts' });
      S.account = getAddress(addr); S.devWallet = true;
      S.wallet = createWalletClient({ account: S.account, chain, transport: http(net.rpc) });
    } else {
      say('tMsg', 'No wallet found. Install a browser wallet such as MetaMask or Rabby.', true);
      return;
    }
    $('connect').textContent = short(S.account);
    await refreshAccount();
    await loadPositions();
  } catch (e) { say('tMsg', errText(e), true); }
}
$('connect').onclick = connect;

async function unlockKey() {
  if (S.key) return S.key;
  const sig = await S.wallet.signMessage({ account: S.account, message: KEY_MESSAGE });
  S.key = await core.keyFromSignature(sig);
  return S.key;
}

async function refreshAccount() {
  if (!S.account || !S.usdc) return;
  const [bal, allow, shares, wShares, unlock] = await Promise.all([
    pub.readContract({ address: S.usdc, abi: erc20Abi, functionName: 'balanceOf', args: [S.account] }),
    pub.readContract({ address: S.usdc, abi: erc20Abi, functionName: 'allowance', args: [S.account, PERPS] }),
    pub.readContract({ address: PERPS, abi: perpsAbi, functionName: 'sharesOf', args: [S.account] }),
    pub.readContract({ address: PERPS, abi: perpsAbi, functionName: 'withdrawShares', args: [S.account] }),
    pub.readContract({ address: PERPS, abi: perpsAbi, functionName: 'withdrawUnlock', args: [S.account] }),
  ]);
  const value = shares ? await pub.readContract({ address: PERPS, abi: perpsAbi, functionName: 'shareValue', args: [shares] }) : 0n;
  S.balance = bal; S.allowance = allow; S.lp = { shares, wShares, unlock: Number(unlock), value };
  $('bal').textContent = 'Balance ' + usd(bal);
  $('bal2').textContent = 'Balance ' + usd(bal);
  $('lValue').textContent = usd(value);
  $('lReq').textContent = wShares ? (Number(unlock) * 1000 > Date.now() ? 'unlocks ' + new Date(Number(unlock) * 1000).toLocaleString() : 'ready') : 'none';
  renderForm();
}

async function send(fn, args, msgEl) {
  const { request } = await pub.simulateContract({ account: S.account, address: PERPS, abi: perpsAbi, functionName: fn, args });
  const hash = await S.wallet.writeContract(request);
  say(msgEl, 'Waiting for confirmation…');
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== 'success') throw new Error('Transaction reverted');
  return rc;
}

async function ensureAllowance(amount, msgEl) {
  if (S.allowance >= amount) return;
  say(msgEl, 'Approve USDC in your wallet…');
  const hash = await S.wallet.writeContract({ address: S.usdc, abi: erc20Abi, functionName: 'approve', args: [PERPS, amount], account: S.account, chain });
  await pub.waitForTransactionReceipt({ hash });
  S.allowance = amount;
}

// ---------------------------------------------------------------- trade form
const setSide = (l) => { S.side = l; $('bLong').setAttribute('aria-pressed', l); $('bShort').setAttribute('aria-pressed', !l); renderForm(); };
$('bLong').onclick = () => setSide(true);
$('bShort').onclick = () => setSide(false);
$('margin').oninput = renderForm;
$('lev').oninput = renderForm;
$('pct').onclick = (e) => {
  const b = e.target.closest('button'); if (!b) return;
  const cap = S.params.maxMargin ?? 0n;
  let v = S.balance * BigInt(Math.round(Number(b.dataset.p) * 100)) / 100n;
  if (cap && v > cap) v = cap;
  $('margin').value = formatUnits(v, 6); renderForm();
};

function formValues() {
  let margin = 0n;
  try { margin = parseUnits(String($('margin').value || '0'), 6); } catch { margin = 0n; }
  const lev = BigInt($('lev').value);
  return { margin, lev, size: margin * lev };
}

function renderForm() {
  const { margin, lev, size } = formValues();
  $('levV').textContent = lev + 'x';
  $('eSize').textContent = size ? usd(size) : '—';
  $('eLiq').textContent = size && S.price ? px(liquidationPrice(S.price, margin, size, S.side)) : '—';
  $('eFee').textContent = size && S.params.fee !== undefined ? usd(estimateFees(size, S.params.fee, S.params.borrow, 3600)) : '—';
  $('eCap').textContent = margin && S.params.cap !== undefined ? usd(margin * (1n + S.params.cap)) : '—';
  const go = $('goTrade');
  if (!PERPS) { go.textContent = 'Not deployed on this network'; go.disabled = true; return; }
  if (!S.account) { go.textContent = 'Connect wallet'; go.disabled = false; return; }
  go.disabled = !margin;
  go.textContent = margin > S.allowance ? `Approve and open ${S.side ? 'long' : 'short'}` : `Seal and open ${S.side ? 'long' : 'short'}`;
}

$('trade').onsubmit = async (e) => {
  e.preventDefault();
  if (!S.account) return connect();
  const { margin, size } = formValues();
  const m = S.markets[S.m];
  if (!margin) return say('tMsg', 'Enter a margin above zero.', true);
  if (margin > S.balance) return say('tMsg', `Margin ${usd(margin)} is more than your USDC balance.`, true);
  if (S.params.maxMargin && margin > S.params.maxMargin) return say('tMsg', `Margin is capped at ${usd(S.params.maxMargin, 0)} per position during launch.`, true);
  if (S.pool.free !== undefined && margin * S.params.cap > S.pool.free) return say('tMsg', 'Not enough free pool liquidity for this margin. Try a smaller one.', true);
  $('goTrade').disabled = true;
  try {
    say('tMsg', 'Sign once to create your position key…');
    const key = await unlockKey();
    const salt = core.randomSalt();
    const c = core.commitment(S.account, m.id, S.side, size, salt);
    const note = await core.encryptNote(key, { isLong: S.side, size, salt });
    await ensureAllowance(margin, 'tMsg');
    say('tMsg', 'Confirm the sealed order in your wallet…');
    const rc = await send('open', [BigInt(m.id), margin, c, note], 'tMsg');
    backupNote(rc, { isLong: S.side, size: size.toString(), salt });
    say('tMsg', `Opened. The chain recorded ${m.symbol}, ${usd(margin)} margin and a sealed commitment.`);
    await Promise.all([refreshAccount(), refreshPool(), loadPositions()]);
  } catch (err) { say('tMsg', errText(err), true); }
  $('goTrade').disabled = false; renderForm();
};

// local backup of notes, in case a wallet signs non-deterministically
const storeKey = () => `ef:${chainId}:${PERPS}:${S.account}`;
function loadStore() { try { return JSON.parse(localStorage.getItem(storeKey())) || { notes: {} }; } catch { return { notes: {} }; } }
function saveStore(s) { try { localStorage.setItem(storeKey(), JSON.stringify(s)); } catch { /* storage unavailable */ } }
function backupNote(rc, note) {
  const log = rc.logs.find((l) => l.address.toLowerCase() === PERPS.toLowerCase() && l.topics.length === 4);
  if (!log) return;
  const st = loadStore(); st.notes[BigInt(log.topics[1]).toString()] = note; saveStore(st);
}

// ---------------------------------------------------------------- positions
async function loadPositions() {
  if (!PERPS || !S.account) return;
  const st = loadStore();
  const ev = perpsAbi.find((x) => x.name === 'PositionOpened');
  const to = await pub.getBlockNumber();
  let from = st.last ? BigInt(st.last) + 1n : net.deployBlock;
  st.logs = st.logs || [];
  try {
    while (from <= to) {
      const end = from + net.logChunk - 1n < to ? from + net.logChunk - 1n : to;
      const logs = await pub.getLogs({ address: PERPS, event: ev, args: { trader: S.account }, fromBlock: from, toBlock: end });
      for (const l of logs) st.logs.push({ id: l.args.id.toString(), note: l.args.encryptedNote });
      from = end + 1n; st.last = end.toString();
    }
  } catch (e) { say('tMsg', 'Could not scan all position history: ' + errText(e), true); }
  saveStore(st);
  const out = [];
  for (const { id, note } of st.logs) {
    const p = await pub.readContract({ address: PERPS, abi: perpsAbi, functionName: 'getPosition', args: [BigInt(id)] });
    let n = null;
    if (S.key) n = await core.decryptNote(S.key, note);
    if (!n && st.notes[id]) n = { isLong: st.notes[id].isLong, size: BigInt(st.notes[id].size), salt: st.notes[id].salt };
    const row = { id: BigInt(id), marketId: Number(p.marketId), status: Number(p.status), margin: p.margin, entryPrice: p.entryPrice, openTime: Number(p.openTime), closeTime: Number(p.closeTime), payout: p.payout, revealed: p, note: n };
    if (n) row.liq = liquidationPrice(p.entryPrice, p.margin, n.size, n.isLong);
    out.push(row);
  }
  S.positions = out.reverse();
  renderPositions();
  drawChart();
}

async function marksByMarket() {
  const marks = {};
  await Promise.all(S.markets.map(async (m) => {
    try { const r = await pub.readContract({ address: m.feed, abi: feedAbi, functionName: 'latestRoundData' }); marks[m.id] = r[1]; } catch { /* skip */ }
  }));
  return marks;
}

async function renderPositions() {
  const body = $('posBody');
  if (!S.account) return;
  if (!S.positions.length) { body.innerHTML = '<tr><td class="note" colspan="10">No positions yet. Open one above.</td></tr>'; return; }
  const pubView = $('pubView').checked;
  const marks = await marksByMarket();
  const needKey = S.positions.some((p) => !p.note && p.status === 1);
  const now = Number((await pub.getBlock()).timestamp); // chain time decides settle/expiry
  body.innerHTML = (needKey ? '<tr><td class="note" colspan="10"><button type="button" data-act="unlock">Unlock sealed positions</button> Sign the key message to decrypt your positions on this device.</td></tr>' : '') +
    S.positions.map((p) => {
      const sym = esc(S.markets[p.marketId]?.symbol ?? '?') + '-PERP';
      const st = STATUS[p.status];
      const hidden = (n) => `<span class="mute">${junk(n)}</span>`;
      if (pubView && p.status === 1) {
        return `<tr><td>${p.id}</td><td>${sym}</td><td>${hidden(5)}</td><td>${hidden(9)}</td><td>${usd(p.margin)}</td><td>${px(p.entryPrice)}</td><td>${hidden(8)}</td><td>${hidden(7)}</td><td><span class="badge">${st}</span></td><td></td></tr>`;
      }
      const n = p.note, rv = p.revealed;
      const isLong = p.status >= 2 ? rv.isLong : n?.isLong;
      const size = p.status >= 2 ? rv.size : n?.size;
      const liq = p.status >= 2 ? rv.liqPrice : p.liq;
      let pnl = '—', act = '';
      if (p.status === 1 && n && marks[p.marketId]) {
        const v = pnlOf(p.entryPrice, marks[p.marketId], n.size, n.isLong);
        const crossed = n.isLong ? marks[p.marketId] <= p.liq : marks[p.marketId] >= p.liq;
        pnl = crossed ? '<span class="dn">past liq.</span>' : `<span class="${v >= 0n ? 'up' : 'dn'}">${v >= 0n ? '+' : '−'}${usd(v < 0n ? -v : v)}</span>`;
        const left = p.openTime + Number(S.params.maxDur) - now;
        act = `<button type="button" data-act="close" data-id="${p.id}">Close</button>` + (left < 86400 ? ` <span class="dn">${Math.max(0, Math.floor(left / 3600))}h left</span>` : '');
      } else if (p.status === 2) {
        const ready = p.closeTime + Number(S.params.win);
        pnl = `<span>${usd(rv.payout)} due</span>`;
        act = now > ready ? `<button type="button" data-act="settle" data-id="${p.id}">Settle</button>` : `<span class="mute">settle in ${Math.ceil((ready - now) / 60)}m</span>`;
      } else if (p.status === 3) pnl = `<span>${usd(rv.payout)} paid</span>`;
      else if (p.status === 4) pnl = '<span class="dn">margin lost</span>';
      else if (p.status === 5) pnl = '<span class="dn">expired</span>';
      return `<tr><td>${p.id}</td><td>${sym}</td><td class="${isLong === undefined ? '' : isLong ? 'up' : 'dn'}">${isLong === undefined ? '?' : isLong ? 'Long' : 'Short'}</td><td>${size !== undefined ? usd(size) : '?'}</td><td>${usd(p.margin)}</td><td>${px(p.entryPrice)}</td><td>${liq ? px(liq) : '?'}</td><td>${pnl}</td><td><span class="badge">${st}</span></td><td>${act}</td></tr>`;
    }).join('');
}
$('pubView').onchange = renderPositions;

$('posBody').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-act]'); if (!b) return;
  b.disabled = true;
  try {
    if (b.dataset.act === 'unlock') { await unlockKey(); await loadPositions(); return; }
    const p = S.positions.find((x) => x.id === BigInt(b.dataset.id));
    if (b.dataset.act === 'close') {
      say('tMsg', 'Revealing and closing. The payout unlocks after the challenge window.');
      await send('close', [p.id, p.note.isLong, p.note.size, p.note.salt], 'tMsg');
    } else if (b.dataset.act === 'settle') {
      await send('settle', [p.id], 'tMsg');
    }
    say('tMsg', 'Done.');
    await Promise.all([refreshAccount(), refreshPool(), loadPositions()]);
  } catch (err) { say('tMsg', errText(err), true); b.disabled = false; }
});

// ---------------------------------------------------------------- liquidity tab
const tab = (trade) => {
  $('tTrade').setAttribute('aria-selected', trade); $('tPool').setAttribute('aria-selected', !trade);
  $('trade').hidden = !trade; $('pool').hidden = trade;
};
$('tTrade').onclick = () => tab(true);
$('tPool').onclick = () => tab(false);

$('pool').onsubmit = async (e) => {
  e.preventDefault();
  if (!S.account) return connect();
  try {
    const amt = parseUnits(String($('lpAmt').value || '0'), 6);
    if (!amt || amt > S.balance) return say('lMsg', 'Enter an amount up to your USDC balance.', true);
    await ensureAllowance(amt, 'lMsg');
    await send('deposit', [amt], 'lMsg');
    say('lMsg', `Deposited ${usd(amt)}.`);
    await Promise.all([refreshAccount(), refreshPool()]);
  } catch (err) { say('lMsg', errText(err), true); }
};
$('goRequest').onclick = async () => {
  if (!S.account) return connect();
  try {
    if (!S.lp.shares) return say('lMsg', 'You have no pool shares.', true);
    await send('requestWithdraw', [S.lp.shares], 'lMsg');
    say('lMsg', 'Withdrawal requested. Come back after the cooldown.');
    await refreshAccount();
  } catch (err) { say('lMsg', errText(err), true); }
};
$('goWithdraw').onclick = async () => {
  if (!S.account) return connect();
  try {
    await send('withdraw', [], 'lMsg');
    say('lMsg', 'Withdrawn.');
    await Promise.all([refreshAccount(), refreshPool()]);
  } catch (err) { say('lMsg', errText(err), true); }
};

// ---------------------------------------------------------------- test-network helpers
$('faucet').onclick = async () => {
  if (!S.account) await connect();
  try {
    const hash = await S.wallet.writeContract({ address: S.usdc, abi: erc20Abi, functionName: 'mint', args: [S.account, 10_000_000_000n], account: S.account, chain });
    await pub.waitForTransactionReceipt({ hash });
    await refreshAccount();
    say('tMsg', 'Minted 10,000 test USDC.');
  } catch (err) { say('tMsg', errText(err), true); }
};
$('dev').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-mv]'); if (!b || !S.price) return;
  try {
    if (!S.account) await connect();
    const next = S.price + S.price * BigInt(Math.round(Number(b.dataset.mv) * 10000)) / 10000n;
    const hash = await S.wallet.writeContract({ address: S.markets[S.m].feed, abi: feedAbi, functionName: 'setAnswer', args: [next], account: S.account, chain });
    await pub.waitForTransactionReceipt({ hash });
    await refreshPrice();
    renderPositions();
  } catch (err) { say('tMsg', 'Only the deployer can move mock prices: ' + errText(err), true); }
});

// ---------------------------------------------------------------- run
(async () => {
  try {
    await loadStatic();
    await Promise.all([refreshPrice(true), refreshPool()]);
  } catch (e) { say('tMsg', 'Could not reach ' + net.name + ': ' + errText(e), true); }
  renderForm();
  setInterval(() => { refreshPrice(); $('kAge').textContent = S.priceAge ? ago(S.priceAge) : '—'; }, 8000);
  setInterval(() => { refreshPool(); if (S.account) { refreshAccount(); renderPositions(); } }, 20000);
  if (net.mock && !window.ethereum && qs.get('dev') === '1') connect();
})();
