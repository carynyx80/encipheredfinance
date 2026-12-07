// Copies compiled bytecode into web/artifacts/bytecode.json for the one-click deploy page.
// Run `forge build` in contracts/ first.
import { readFileSync, writeFileSync } from 'node:fs';

const read = (name) => JSON.parse(readFileSync(new URL(`../contracts/out/${name}.sol/${name}.json`, import.meta.url)));
const out = {};
for (const name of ['EncipheredPerps', 'EncipheredPerpsLocal', 'MockUSDC']) out[name] = read(name).bytecode.object;
writeFileSync(new URL('../web/artifacts/bytecode.json', import.meta.url), JSON.stringify(out) + '\n');
console.log('wrote web/artifacts/bytecode.json', Object.fromEntries(Object.entries(out).map(([k, v]) => [k, (v.length - 2) / 2 + ' bytes'])));
