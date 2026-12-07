// Local check of the keeper: it fills requests left unfilled and challenges a dodged liquidation.
// Needs anvil, scripts/local-oracle.mjs and DeployLocal (see test-redstone-local.mjs).
import { execFileSync } from 'node:child_process';
import { createPublicClient, createWalletClient, http, parseAbi, keccak256, encodeAbiParameters, toHex, hexToBytes, bytesToHex } from 'viem';
import { privateKeyToAccount, mnemonicToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { PERPS_ABI, ERC20_ABI, S, makeCore } from '../web/js/core.js';
import { fillTimestamp } from '../web/js/oracle.js';

const PERPS = process.env.PERPS || '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512';
const ORACLE = 'http://localhost:4401';
const MNEMONIC = 'test test test test test test test test test test test junk';
const trader = mnemonicToAccount(MNEMONIC, { addressIndex: 3 });
const keeper = mnemonicToAccount(MNEMONIC, { addressIndex: 4 });
const keeperKey = toHex(keeper.getHdKey().privateKey);
const perpsAbi = parseAbi(PERPS_ABI), erc20 = parseAbi(ERC20_ABI);
const pub = createPublicClient({ chain: foundry, transport: http() });
const w = createWalletClient({ account: trader, chain: foundry, transport: http() });
const core = makeCore({ keccak256, encodeAbiParameters, toHex, hexToBytes, bytesToHex });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`); if (!ok) failures++; };
const pos = (id) => pub.readContract({ address: PERPS, abi: perpsAbi, functionName: 'getPosition', args: [id] });
const wr = async (address, abi, functionName, args) => pub.waitForTransactionReceipt({ hash: await w.writeContract({ address, abi, functionName, args }) });
const runKeeper = () => execFileSync('node', ['keeper/keeper.mjs', '--once'], {
  env: { ...process.env, RPC_URL: 'http://127.0.0.1:8545', PERPS_ADDRESS: PERPS, KEEPER_PRIVATE_KEY: keeperKey, ORACLE_SIGNERS: 'local', ORACLE_URLS: ORACLE, SCAN_STEP_SECONDS: '10' },
  encoding: 'utf8',
}).trim().split('\n').forEach((l) => console.log('   keeper> ' + l));

const usdc = await pub.readContract({ address: PERPS, abi: perpsAbi, functionName: 'usdc' });
const balBefore = await pub.readContract({ address: usdc, abi: erc20, functionName: 'balanceOf', args: [keeper.address] });
await wr(usdc, erc20, 'mint', [trader.address, 10_000n * 10n ** 6n]);
await wr(usdc, erc20, 'approve', [PERPS, 2n ** 255n]);
const margin = 100n * 10n ** 6n, size = 5_000n * 10n ** 6n, salt = core.randomSalt();
let rc = await wr(PERPS, perpsAbi, 'open', [0n, margin, core.commitment(trader.address, 0, true, size, salt), '0x']);
const id = (await pub.readContract({ address: PERPS, abi: perpsAbi, functionName: 'positionCount' })) - 1n;
const openTime = Number((await pub.getBlock({ blockNumber: rc.blockNumber })).timestamp);
while (Date.now() < fillTimestamp(openTime) + 6_000) await sleep(500);
runKeeper();
check((await pos(id)).status === S.Open, 'keeper filled an open request the trader left unfilled');

await fetch(`${ORACLE}/move?symbol=BTC&pct=-2.5`, { method: 'POST' });
await sleep(12_000);
await fetch(`${ORACLE}/move?symbol=BTC&pct=${(1 / 0.975 - 1) * 100 + 2}`, { method: 'POST' });
await sleep(12_000);
rc = await wr(PERPS, perpsAbi, 'close', [id, true, size, salt]);
const closeTime = Number((await pub.getBlock({ blockNumber: rc.blockNumber })).timestamp);
while (Date.now() < fillTimestamp(closeTime) + 6_000) await sleep(500);
runKeeper();
let p = await pos(id);
check(p.status === S.Closing && p.payout > margin, `keeper filled the close; trader would be paid ${Number(p.payout) / 1e6} USDC`);
if (p.status === S.Closing) runKeeper(); // the fill and the challenge can also land in one run
p = await pos(id);
check(p.status === S.Liquidated, 'keeper found the signed dip in history and liquidated the position');
const bal = await pub.readContract({ address: usdc, abi: erc20, functionName: 'balanceOf', args: [keeper.address] });
check(bal - balBefore === margin * 500n / 10_000n, `keeper earned ${Number(bal - balBefore) / 1e6} USDC`);
console.log(failures ? `\n${failures} FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
