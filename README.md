# Enciphered Finance

Landing page and simulated trading terminal for a private perpetuals exchange.
Single static page: `index.html`. Prices, order book and fills are simulated in the browser.

## Run locally

```bash
npm install
npm start
```

Then open http://localhost:3000.

## Deploy

- **Vercel**: static, no build step (`vercel.json`).
- **Railway**: `npm start` serves the folder on `$PORT`.
