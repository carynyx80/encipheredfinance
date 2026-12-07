// LOCAL DEVELOPMENT ONLY: the price signer with fake prices, signed by Anvil test keys #7-#9
// (which EncipheredPerpsLocal trusts, any 2 of 3). Anyone can sign with these keys.
//
//   node scripts/local-oracle.mjs            (port 4401)
//   curl -X POST 'localhost:4401/move?symbol=BTC&pct=-2'   shift a price by a percentage from now on
import { startSigner } from '../signer/signer.mjs';

await startSigner({
  port: Number(process.env.PORT || 4401),
  source: 'fake',
  keys: [
    '0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356',
    '0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97',
    '0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6',
  ],
});
