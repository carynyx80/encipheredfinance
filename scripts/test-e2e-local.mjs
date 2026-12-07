// End-to-end check of the signed price path against a local chain:
// real signed packages from the price signer, real on-chain signature verification (EncipheredPerpsLocal: 2 of 3 Anvil keys).
//
// Needs: anvil on :8545, `node scripts/local-oracle.mjs` on :4401, and script/DeployLocal.s.sol deployed.
//   node scripts/test-e2e-local.mjs
import {
  createPublicClient, createWalletClient, http, parseAbi, encodeFunctionData, keccak256, encodeAbiParameters,
  toHex, hexToBytes, bytesToHex, decodeErrorResult,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { PERPS_ABI, ERC20_ABI, S, makeCore } from '../web/js/core.js';
import { makeOracle, encodePackage, fillTimestamp } from '../web/js/oracle.js';

const PERPS = process.env.PERPS || '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512';
const ORACLE = 'http://localhost:4401';
const perpsAbi = parseAbi(PERPS_ABI);
const erc20 = parseAbi(ERC20_ABI);
const alice = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'); // anvil #1
const bob = privateKeyToAccount('0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a'); // anvil #2

const pub = createPublicClient({ chain: foundry, transport: http() });
const wallet = (account) => createWalletClient({ account, chain: foundry, transport: http() });
const oracle = makeOracle({ url: ORACLE });
const core = makeCore({ keccak256, encodeAbiParameters, toHex, hexToBytes, bytesToHex });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`); if (!ok) failures++; };

async function send(account, functionName, args, payloadHex) {
  let data = encodeFunctionData({ abi: perpsAbi, functionName, args });
  if (payloadHex) data += payloadHex;
  // simulate first so reverts surface with a decoded reason
  await pub.call({ account: account.address, to: PERPS, data });
  const hash = await wallet(account).sendTransaction({ to: PERPS, data });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`${functionName} reverted`);
  return r;
}

async function expectRevert(account, functionName, args, payloadHex, name) {
  try {
    await send(account, functionName, args, payloadHex);
    check(false, `${functionName} should revert with ${name}`);
  } catch (e) {
    let got = 'unknown';
    const raw = e?.walk?.((x) => typeof x?.data === 'string')?.data;
    if (raw) {
      try { got = decodeErrorResult({ abi: perpsAbi, data: raw }).errorName; } catch { got = raw.slice(0, 10); }
    }
    check(got === name, `${functionName} rejected: ${name}${got === name ? '' : ` (got ${got})`}`);
  }
}

const position = (id) => pub.readContract({ address: PERPS, abi: perpsAbi, functionName: 'getPosition', args: [id] });
const blockTime = async (r) => Number((await pub.getBlock({ blockNumber: r.blockNumber })).timestamp);

async function waitForPackage(tsMs) {
  while (Date.now() < tsMs + 1500) await sleep(500);
}

async function main() {
  const usdc = await pub.readContract({ address: PERPS, abi: perpsAbi, functionName: 'usdc' });
  for (const a of [alice, bob]) {
    await pub.waitForTransactionReceipt({ hash: await wallet(a).writeContract({ address: usdc, abi: erc20, functionName: 'mint', args: [a.address, 10_000n * 10n ** 6n] }) });
    await pub.waitForTransactionReceipt({ hash: await wallet(a).writeContract({ address: usdc, abi: erc20, functionName: 'approve', args: [PERPS, 2n ** 255n] }) });
  }

  // ---- open: request, then fill with the first package at/after the request
  const margin = 100n * 10n ** 6n;
  const size = 5_000n * 10n ** 6n; // 50x
  const salt = core.randomSalt();
  const commit = core.commitment(alice.address, 0, true, size, salt);
  let r = await send(alice, 'open', [0n, margin, commit, '0x']);
  const id = (await pub.readContract({ address: PERPS, abi: perpsAbi, functionName: 'positionCount' })) - 1n;
  const openTime = await blockTime(r);
  check((await position(id)).status === S.Pending, 'open request is Pending and carries no price');

  // a package signed before the request must be refused
  const stale = await oracle.payload('BTC', openTime * 1000 - 10_000);
  await expectRevert(bob, 'fillOpen', [id], stale.hex, 'PriceOutOfWindow');

  // a tampered package must be refused by signature verification
  const fillTs = fillTimestamp(openTime);
  await waitForPackage(fillTs);
  const good = await oracle.payload('BTC', fillTs);
  const valueHex = BigInt(Math.round(good.price * 1e8)).toString(16).padStart(64, '0');
  const tampered = good.hex.replace(valueHex, (BigInt('0x' + valueHex) * 2n).toString(16).padStart(64, '0'));
  check(tampered !== good.hex, 'built a payload with a doubled price');
  await expectRevert(bob, 'fillOpen', [id], tampered, 'NotEnoughSigners');

  // one signature is not enough: the local contract needs 2 of its 3 signers
  const raw = (await (await fetch(`${ORACLE}/v1/at/${fillTs}?feeds=BTC`)).json()).BTC;
  check(raw.signatures.length === 3, 'signer returned 3 signatures');
  await expectRevert(bob, 'fillOpen', [id], encodePackage({ ...raw, signatures: raw.signatures.slice(0, 1) }), 'NotEnoughSigners');
  // the ETH package cannot fill a BTC position
  const eth = await oracle.payload('ETH', fillTs);
  await expectRevert(bob, 'fillOpen', [id], eth.hex, 'WrongFeed');

  // fill by a third party (bob) with the genuine package
  await send(bob, 'fillOpen', [id], good.hex);
  let p = await position(id);
  check(p.status === S.Open, 'fillOpen with genuine signed package: position Open');
  check(p.entryPrice === BigInt(Math.round(good.price * 1e8)), `entry price ${good.price} matches the signed price`);
  check(Number(p.entryPriceTime) === fillTs, 'entry price timestamp recorded');

  // ---- dip below liquidation, then recover
  const liqPct = -2.5; // 50x long liquidates at about -1.8%
  await fetch(`${ORACLE}/move?symbol=BTC&pct=${liqPct}`, { method: 'POST' });
  await sleep(12_000);
  const dip = await oracle.latest(['BTC']);
  const dipTs = dip.BTC.timestamp;
  await fetch(`${ORACLE}/move?symbol=BTC&pct=${(1 / (1 + liqPct / 100) - 1) * 100 + 3}`, { method: 'POST' });
  await sleep(12_000);

  // ---- close: reveal, then fill
  r = await send(alice, 'close', [id, true, size, salt]);
  const closeTime = await blockTime(r);
  p = await position(id);
  check(p.status === S.ClosePending && p.size === size, 'close reveals side and size, waits for its price');
  const closeTs = fillTimestamp(closeTime);
  await waitForPackage(closeTs);
  const exit = await oracle.payload('BTC', closeTs);
  await send(alice, 'fillClose', [id], exit.hex);
  p = await position(id);
  check(p.status === S.Closing && p.payout > margin, `closed in profit at ${exit.price}: payout ${Number(p.payout) / 1e6} USDC pending`);

  // ---- challenge with the signed historical dip
  const nonCrossing = await oracle.payload('BTC', closeTs);
  await expectRevert(bob, 'challenge', [id], nonCrossing.hex, 'NotLiquidating');
  const proof = await oracle.payload('BTC', dipTs);
  check(BigInt(Math.round(proof.price * 1e8)) <= p.liqPrice, `historical price ${proof.price} is below liquidation ${Number(p.liqPrice) / 1e8}`);
  const before = await pub.readContract({ address: usdc, abi: erc20, functionName: 'balanceOf', args: [bob.address] });
  await send(bob, 'challenge', [id], proof.hex);
  p = await position(id);
  const after = await pub.readContract({ address: usdc, abi: erc20, functionName: 'balanceOf', args: [bob.address] });
  check(p.status === S.Liquidated, 'challenge with signed historical price liquidated the position');
  check(after - before === margin * 500n / 10_000n, 'challenger earned 5% of margin');

  // ---- price view via eth_call with a fresh payload
  const fresh = await oracle.payload('BTC');
  const res = await pub.call({ to: PERPS, data: encodeFunctionData({ abi: perpsAbi, functionName: 'price', args: [0n] }) + fresh.hex });
  check(!!res.data, `price() view verifies a fresh payload (${fresh.price})`);

  console.log(failures ? `\n${failures} FAILED` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
