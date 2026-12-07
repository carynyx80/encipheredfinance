// Shared logic for the browser app and the Node keeper/tests.
// Pass in viem's helpers so this file works with either import path.

export const STATUS = ['None', 'Pending', 'Open', 'ClosePending', 'Closing', 'Settled', 'Liquidated', 'Expired', 'Cancelled'];
export const S = Object.fromEntries(STATUS.map((n, i) => [n, i]));
export const BPS = 10000n;
export const MAINTENANCE_BPS = 1000n;

export const PERPS_ABI = [
  'function usdc() view returns (address)',
  'function owner() view returns (address)',
  'function feeRecipient() view returns (address)',
  'function opensPaused() view returns (bool)',
  'function maxLeverage() view returns (uint256)',
  'function profitCap() view returns (uint256)',
  'function tradeFeeBps() view returns (uint256)',
  'function borrowBpsPerHour() view returns (uint256)',
  'function challengeWindow() view returns (uint256)',
  'function maxDuration() view returns (uint256)',
  'function maxMarginPerPosition() view returns (uint256)',
  'function maxPoolAssets() view returns (uint256)',
  'function lpCooldown() view returns (uint256)',
  'function fillWindow() view returns (uint256)',
  'function fillDeadline() view returns (uint256)',
  'function poolAssets() view returns (uint256)',
  'function reserved() view returns (uint256)',
  'function lockedMargin() view returns (uint256)',
  'function totalShares() view returns (uint256)',
  'function sharesOf(address) view returns (uint256)',
  'function withdrawShares(address) view returns (uint256)',
  'function withdrawUnlock(address) view returns (uint256)',
  'function freeLiquidity() view returns (uint256)',
  'function shareValue(uint256) view returns (uint256)',
  'function marketCount() view returns (uint256)',
  'function positionCount() view returns (uint256)',
  'function markets(uint256) view returns (bytes32 feedId, bool enabled, string symbol)',
  'function price(uint256) view returns (uint256 px, uint256 priceTime)',
  'function signers() view returns (address[])',
  'function signerThreshold() view returns (uint256)',
  'function pendingSigners() view returns (address[])',
  'function signersEta() view returns (uint256)',
  'function getPosition(uint256) view returns ((address trader, uint32 marketId, uint8 status, bool isLong, uint64 openTime, uint64 closeTime, uint64 entryPriceTime, uint64 exitPriceTime, uint64 settleAfter, uint128 margin, uint128 size, uint128 entryPrice, uint128 exitPrice, uint128 liqPrice, uint128 payout, uint128 protocolCut, bytes32 commitment))',
  'function open(uint256 marketId, uint256 margin, bytes32 commitment, bytes encryptedNote) returns (uint256)',
  'function fillOpen(uint256 id)',
  'function cancelOpen(uint256 id)',
  'function close(uint256 id, bool isLong, uint256 size, bytes32 salt)',
  'function fillClose(uint256 id)',
  'function settle(uint256 id)',
  'function challenge(uint256 id)',
  'function expire(uint256 id)',
  'function deposit(uint256 amount) returns (uint256)',
  'function requestWithdraw(uint256 shares)',
  'function withdraw() returns (uint256)',
  'event PositionOpened(uint256 indexed id, address indexed trader, uint256 indexed marketId, uint256 margin, bytes32 commitment, bytes encryptedNote)',
  'event OpenFilled(uint256 indexed id, uint256 entryPrice, uint256 priceTime)',
  'event PositionRevealed(uint256 indexed id, bool isLong, uint256 size, uint256 liqPrice)',
  'event CloseFilled(uint256 indexed id, uint256 exitPrice, uint256 priceTime, uint256 payout)',
  'error PriceOutOfWindow()',
  'error StalePrice()',
  'error BadStatus()',
  'error TooEarly()',
  'error TooLate()',
  'error NotLiquidating()',
  'error PoolCapacity()',
  'error BadAmount()',
  'error BadReveal()',
  'error Paused()',
  'error NoPrice()',
  'error WrongFeed()',
  'error NotEnoughSigners()',
];

export const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
  'function mint(address,uint256)',
];

export const KEY_MESSAGE =
  'Enciphered Finance\nPosition key v1\n\nSigning creates the key that encrypts your positions on this device. It costs no gas and approves nothing.';

export function makeCore({ keccak256, encodeAbiParameters, toHex, hexToBytes, bytesToHex }) {
  const subtle = globalThis.crypto.subtle;

  function commitment(trader, marketId, isLong, size, salt) {
    return keccak256(
      encodeAbiParameters(
        [{ type: 'address' }, { type: 'uint256' }, { type: 'bool' }, { type: 'uint256' }, { type: 'bytes32' }],
        [trader, BigInt(marketId), isLong, BigInt(size), salt],
      ),
    );
  }

  function randomSalt() {
    return bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(32)));
  }

  /** AES-GCM key derived from the wallet's signature of KEY_MESSAGE. */
  async function keyFromSignature(signature) {
    const digest = await subtle.digest('SHA-256', hexToBytes(signature));
    return subtle.importKey('raw', digest, 'AES-GCM', false, ['encrypt', 'decrypt']);
  }

  async function encryptNote(key, note) {
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const data = new TextEncoder().encode(JSON.stringify({ v: 1, l: note.isLong, s: note.size.toString(), salt: note.salt }));
    const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, key, data));
    const out = new Uint8Array(12 + ct.length);
    out.set(iv);
    out.set(ct, 12);
    return bytesToHex(out);
  }

  async function decryptNote(key, hex) {
    const bytes = hexToBytes(hex);
    if (bytes.length < 29) return null;
    try {
      const pt = await subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, key, bytes.slice(12));
      const j = JSON.parse(new TextDecoder().decode(pt));
      return { isLong: !!j.l, size: BigInt(j.s), salt: j.salt };
    } catch {
      return null;
    }
  }

  return { commitment, randomSalt, keyFromSignature, encryptNote, decryptNote, toHex };
}

// ---- math mirrored from the contract (bigint; USDC 6 dp, prices 8 dp)
export function liquidationPrice(entry, margin, size, isLong) {
  const move = (entry * margin * (BPS - MAINTENANCE_BPS)) / (size * BPS);
  if (isLong) return move >= entry ? 0n : entry - move;
  return entry + move;
}

export function pnlOf(entry, mark, size, isLong) {
  const p = (size * (mark - entry)) / entry;
  return isLong ? p : -p;
}

export function estimateFees(size, tradeFeeBps, borrowBpsPerHour, seconds) {
  const hours = (BigInt(seconds) + 3599n) / 3600n;
  return (size * tradeFeeBps) / BPS + (size * borrowBpsPerHour * hours) / BPS;
}

/** Calldata with a signed price package appended (package hex has no 0x). */
export function withPayload(data, payloadHex) {
  return data + payloadHex;
}
