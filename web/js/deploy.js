// One-click deployment from the connected wallet. Every step checks chain state first, so it can be resumed.
import {
  createPublicClient, createWalletClient, http, custom, parseAbi, toHex, getAddress, defineChain, parseUnits,
  formatUnits, BaseError, decodeErrorResult,
} from '../vendor/viem.js?v=3';
import { NETWORKS, SYMBOLS, COMPANY } from './config.js';

const $ = (id) => document.getElementById(id);
const ZERO = '0x0000000000000000000000000000000000000000';
const qs = new URLSearchParams(location.search);
const local = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
const CHAINS = [99901, 99801, ...(local || qs.get('chain') === '31337' ? [31337] : [])];

const perpsAbi = parseAbi([
  'constructor(address usdc_, address owner_, address feeRecipient_, address sequencerFeed_, address[] signers_, uint256 threshold_)',
  'function marketCount() view returns (uint256)',
  'function owner() view returns (address)',
  'function pendingOwner() view returns (address)',
  'function challengeWindow() view returns (uint256)',
  'function poolAssets() view returns (uint256)',
  'function usdc() view returns (address)',
  'function addMarket(bytes32 feedId, string symbol) returns (uint256)',
  'function setParams(uint256,uint256,uint256,uint256,uint256,uint256,uint256)',
  'function transferOwnership(address newOwner)',
  'function acceptOwnership()',
  'function deposit(uint256 amount) returns (uint256)',
  'error NotOwner()', 'error BadParam()', 'error BadAmount()',
]);
const localAbi = parseAbi(['constructor(address usdc_, address owner_, address feeRecipient_)']);
const usdcAbi = parseAbi([
  'constructor()',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
  'function mint(address,uint256)',
]);

const S = { chainId: CHAINS[0], account: null, wallet: null, pub: null, chain: null, bytecode: null, signers: null };

/** Signer addresses the price signer service publishes; the contract will trust these (1 signature needed). */
async function loadSigners() {
  S.signers = null;
  $('signerInfo').textContent = 'Reading the price signer address…';
  if (S.chainId === 31337) { $('signerInfo').textContent = 'Price signers: the Anvil test keys (local only).'; return; }
  const url = new URL(net().prices, location.origin).href.replace(/\/$/, ''); // never from the page URL: a crafted link must not choose who signs prices
  try {
    const r = await fetch(`${url}/v1/signers`, { cache: 'no-cache' });
    const { signers } = await r.json();
    if (!r.ok || !Array.isArray(signers) || !signers.length) throw new Error('no signers');
    S.signers = signers.map((a) => getAddress(a));
    $('signerInfo').textContent = `Price signer${S.signers.length > 1 ? 's' : ''} the contract will trust: ${S.signers.join(', ')} (from ${url})`;
  } catch {
    $('signerInfo').textContent = `Could not read the price signer at ${url}. Deploying is disabled until it answers.`;
  }
  render();
}
const net = () => NETWORKS[S.chainId];
const isTest = () => !!net().mock;
const storeKey = () => `ef:deploy:${S.chainId}:${S.account}`;
const loadState = () => { try { return JSON.parse(localStorage.getItem(storeKey())) || {}; } catch { return {}; } };
const saveState = (st) => localStorage.setItem(storeKey(), JSON.stringify(st));
const say = (el, t, err = false) => { $(el).textContent = t; $(el).classList.toggle('err', err); };
function errText(e) {
  const raw = e?.walk?.((x) => typeof x?.data === 'string' && x.data.startsWith('0x'))?.data;
  if (raw && raw.length >= 10) { try { return decodeErrorResult({ abi: perpsAbi, data: raw }).errorName; } catch { /* unknown */ } }
  if (e instanceof BaseError) return e.shortMessage || e.message;
  return e?.message || String(e);
}

// ---------------------------------------------------------------- network
for (const id of CHAINS) $('net').insertAdjacentHTML('beforeend', `<option value="${id}">${NETWORKS[id].name}${NETWORKS[id].mock ? ' (test USDC)' : ''}</option>`);
if (CHAINS.includes(Number(qs.get('chain')))) S.chainId = Number(qs.get('chain'));
$('net').value = String(S.chainId);
$('net').onchange = () => { S.chainId = Number($('net').value); setup(); if (S.account) connect(); };

function setup() {
  const n = net();
  S.chain = defineChain({
    id: S.chainId, name: n.name,
    nativeCurrency: { name: n.nativeSymbol || 'Ether', symbol: n.nativeSymbol || 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [n.rpc] } },
  });
  S.pub = createPublicClient({ chain: S.chain, transport: http(n.rpc) });
  $('mainnetBox').hidden = isTest();
  renderSteps();
  render();
  loadSigners();
}

// ---------------------------------------------------------------- steps
function plan() {
  const steps = [];
  if (isTest()) steps.push({ key: 'usdc', label: 'Deploy test USDC' });
  steps.push({ key: 'perps', label: 'Deploy the EncipheredPerps contract' });
  SYMBOLS.forEach((s, i) => steps.push({ key: 'market' + i, label: `Add ${s}-PERP market (price feed "${s}")` }));
  if (isTest()) {
    steps.push({ key: 'params', label: 'Shorten the challenge window to 10 minutes for testing' });
    steps.push({ key: 'seed', label: 'Mint test USDC and seed the pool with 50,000' });
  }
  if (S.account && getAddress(S.account) !== getAddress(COMPANY)) steps.push({ key: 'handover', label: `Offer ownership to the company wallet ${COMPANY.slice(0, 6)}…${COMPANY.slice(-4)}` });
  return steps;
}
function renderSteps(done = {}, running = null, failed = null) {
  $('steps').innerHTML = plan().map((s) => `<li class="${s.key === failed ? 'err' : s.key === running ? 'run' : done[s.key] ? 'ok' : ''}">${s.label}</li>`).join('');
}

async function send(label, fn) {
  say('dMsg', `${label}: confirm in your wallet…`);
  const hash = await fn();
  say('dMsg', `${label}: waiting for the block…`);
  const rc = await S.pub.waitForTransactionReceipt({ hash });
  if (rc.status !== 'success') throw new Error(`${label} reverted`);
  return rc;
}
const rd = (address, abi, functionName, args = []) => S.pub.readContract({ address, abi, functionName, args });

async function deploy() {
  const st = loadState();
  const done = {};
  let current = null;
  const step = async (key, fn) => { current = key; renderSteps(done, key); await fn(); done[key] = true; renderSteps(done); };
  try {
    if (!S.bytecode) S.bytecode = await (await fetch('artifacts/bytecode.json', { cache: 'no-cache' })).json();
    const account = S.account;
    let usdc = isTest() ? st.usdc : net().usdc;

    if (isTest()) await step('usdc', async () => {
      if (usdc && (await S.pub.getCode({ address: usdc }))) return;
      const rc = await send('Test USDC', () => S.wallet.deployContract({ abi: usdcAbi, bytecode: S.bytecode.MockUSDC, account, chain: S.chain }));
      usdc = rc.contractAddress; st.usdc = usdc; saveState(st);
    });

    await step('perps', async () => {
      if (st.perps && (await S.pub.getCode({ address: st.perps }))) return;
      const rc = S.chainId === 31337
        ? await send('Contract', () => S.wallet.deployContract({ abi: localAbi, bytecode: S.bytecode.EncipheredPerpsLocal, args: [usdc, account, COMPANY], account, chain: S.chain }))
        : await send('Contract', () => {
          if (!S.signers) throw new Error('The price signer address is not known yet.');
          return S.wallet.deployContract({ abi: perpsAbi, bytecode: S.bytecode.EncipheredPerps, args: [usdc, account, COMPANY, net().sequencerFeed || ZERO, S.signers, 1n], account, chain: S.chain });
        });
      st.perps = rc.contractAddress; st.block = rc.blockNumber.toString(); saveState(st);
    });
    const perps = st.perps;
    const write = (label, functionName, args = []) => send(label, async () => {
      const { request } = await S.pub.simulateContract({ account, address: perps, abi: perpsAbi, functionName, args });
      return S.wallet.writeContract(request);
    });

    for (let i = 0; i < SYMBOLS.length; i++) {
      await step('market' + i, async () => {
        if (Number(await rd(perps, perpsAbi, 'marketCount')) > i) return;
        await write(`${SYMBOLS[i]} market`, 'addMarket', [toHex(SYMBOLS[i], { size: 32 }), SYMBOLS[i]]);
      });
    }
    if (isTest()) {
      await step('params', async () => {
        if ((await rd(perps, perpsAbi, 'challengeWindow')) === 600n) return;
        await write('Test parameters', 'setParams', [50n, 5n, 1n, 3000n, 600n, 20n, 86400n]);
      });
      await step('seed', async () => {
        if ((await rd(perps, perpsAbi, 'poolAssets')) > 0n) return;
        const amt = 50_000n * 10n ** 6n;
        await send('Mint', () => S.wallet.writeContract({ address: usdc, abi: usdcAbi, functionName: 'mint', args: [account, 1_000_000n * 10n ** 6n], account, chain: S.chain }));
        await send('Approve', () => S.wallet.writeContract({ address: usdc, abi: usdcAbi, functionName: 'approve', args: [perps, amt], account, chain: S.chain }));
        await write('Deposit', 'deposit', [amt]);
      });
    }
    if (plan().some((s) => s.key === 'handover')) {
      await step('handover', async () => {
        const [owner, pending] = await Promise.all([rd(perps, perpsAbi, 'owner'), rd(perps, perpsAbi, 'pendingOwner')]);
        if (getAddress(owner) === getAddress(COMPANY) || getAddress(pending) === getAddress(COMPANY)) return;
        await write('Ownership offer', 'transferOwnership', [COMPANY]);
      });
    }
    say('dMsg', 'All steps done.');
  } catch (e) {
    renderSteps(done, null, current);
    say('dMsg', errText(e) + ' You can press the button again to continue from this step.', true);
  }
  render();
}

// ---------------------------------------------------------------- result + seeding
async function render() {
  $('reset').hidden = true;
  if (!S.account) { $('go').disabled = true; $('go').textContent = 'Connect wallet first'; return; }
  const st = loadState();
  $('go').disabled = (!isTest() && !$('ack').checked) || (S.chainId !== 31337 && !S.signers);
  $('go').textContent = st.perps ? 'Continue deployment' : `Deploy on ${net().name}`;
  if (!st.perps || !(await S.pub.getCode({ address: st.perps }).catch(() => null))) { $('result').hidden = true; $('seed').hidden = true; return; }
  $('reset').hidden = false;
  const [owner, pending] = await Promise.all([rd(st.perps, perpsAbi, 'owner'), rd(st.perps, perpsAbi, 'pendingOwner')]);
  $('result').hidden = false;
  $('seed').hidden = isTest();
  $('rAddr').textContent = st.perps;
  $('rBlock').textContent = st.block;
  $('rOwner').textContent = owner + (getAddress(pending) !== ZERO ? ` (offered to ${pending})` : '');
  $('rOpen').href = `app?chain=${S.chainId}&perps=${st.perps}&from=${st.block}`;
  $('rAccept').hidden = !(getAddress(pending) === getAddress(S.account));
  $('rCopy').onclick = async () => {
    await navigator.clipboard.writeText(`Enciphered Finance on ${net().name} (chain ${S.chainId})\ncontract ${st.perps}\ndeploy block ${st.block}`);
    say('rMsg', 'Copied.');
  };
}

$('ack').onchange = render;
$('go').onclick = async () => { $('go').disabled = true; await deploy(); };
$('reset').onclick = () => {
  if (!confirm('Forget this deployment on this device and deploy a new contract? The existing contract stays on-chain.')) return;
  localStorage.removeItem(storeKey());
  renderSteps(); render(); say('dMsg', '');
};
$('rAccept').onclick = async () => {
  try {
    const st = loadState();
    await send('Accept ownership', async () => {
      const { request } = await S.pub.simulateContract({ account: S.account, address: st.perps, abi: perpsAbi, functionName: 'acceptOwnership' });
      return S.wallet.writeContract(request);
    });
    say('rMsg', 'The company wallet is now the owner.');
    render();
  } catch (e) { say('rMsg', errText(e), true); }
};
$('seedGo').onclick = async () => {
  try {
    const st = loadState();
    const amt = parseUnits(String($('seedAmt').value || '0'), 6);
    if (!amt) return say('sMsg', 'Enter an amount.', true);
    const usdc = await rd(st.perps, perpsAbi, 'usdc');
    const bal = await rd(usdc, usdcAbi, 'balanceOf', [S.account]);
    if (bal < amt) return say('sMsg', `Your wallet has ${formatUnits(bal, 6)} USDC on ${net().name}.`, true);
    if ((await rd(usdc, usdcAbi, 'allowance', [S.account, st.perps])) < amt) {
      await send('Approve USDC', () => S.wallet.writeContract({ address: usdc, abi: usdcAbi, functionName: 'approve', args: [st.perps, amt], account: S.account, chain: S.chain }));
    }
    await send('Deposit', async () => {
      const { request } = await S.pub.simulateContract({ account: S.account, address: st.perps, abi: perpsAbi, functionName: 'deposit', args: [amt] });
      return S.wallet.writeContract(request);
    });
    say('sMsg', `Deposited ${formatUnits(amt, 6)} USDC into the pool.`);
  } catch (e) { say('sMsg', errText(e), true); }
};

// ---------------------------------------------------------------- wallet
async function connect() {
  try {
    const n = net();
    if (window.ethereum) {
      const [addr] = await window.ethereum.request({ method: 'eth_requestAccounts' });
      if (Number(await window.ethereum.request({ method: 'eth_chainId' })) !== S.chainId) {
        try { await window.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: toHex(S.chainId) }] }); }
        catch (e) {
          if (e.code !== 4902) throw e;
          await window.ethereum.request({ method: 'wallet_addEthereumChain', params: [{ chainId: toHex(S.chainId), chainName: n.name, rpcUrls: [n.rpc], nativeCurrency: { name: n.nativeSymbol || 'Ether', symbol: n.nativeSymbol || 'ETH', decimals: 18 }, blockExplorerUrls: n.explorer ? [n.explorer] : undefined }] });
        }
      }
      S.account = getAddress(addr);
      S.wallet = createWalletClient({ account: S.account, chain: S.chain, transport: custom(window.ethereum) });
      window.ethereum.on?.('accountsChanged', () => location.reload());
    } else if (S.chainId === 31337) {
      const [addr] = await S.pub.request({ method: 'eth_accounts' }); // Anvil's unlocked dev account
      S.account = getAddress(addr);
      S.wallet = createWalletClient({ account: S.account, chain: S.chain, transport: http(n.rpc) });
    } else {
      return say('dMsg', 'No wallet found. Open this page in a browser with MetaMask, Rabby or another wallet.', true);
    }
    const bal = await S.pub.getBalance({ address: S.account });
    $('connect').textContent = `${S.account.slice(0, 6)}…${S.account.slice(-4)}`;
    const isCompany = S.account === getAddress(COMPANY);
    $('who').textContent = `${formatUnits(bal, 18).slice(0, 8)} ${n.nativeSymbol || 'ETH'} for gas · ${isCompany ? 'company wallet: it will own the contract directly' : 'ownership will be offered to the company wallet'}`;
    say('dMsg', '');
    renderSteps();
    render();
  } catch (e) { say('dMsg', errText(e), true); }
}
$('connect').onclick = connect;

setup();
if (!window.ethereum && S.chainId === 31337 && qs.get('dev') === '1') connect();
