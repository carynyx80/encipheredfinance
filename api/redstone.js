// Vercel function: /api/redstone/<path> (see the rewrite in vercel.json and api/_gateway.js).
// Set REDSTONE_API_KEY in the Vercel project's environment variables.
// Optional: REDSTONE_GATEWAY_URL, REDSTONE_FEEDS (comma-separated, default BTC,ETH,SOL).
import { forward, DEFAULT_GATEWAY, DEFAULT_FEEDS } from './_gateway.js';

export async function GET(request) {
  const url = new URL(request.url);
  const path = url.searchParams.get('p') || '';
  const feeds = (process.env.REDSTONE_FEEDS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const r = await forward(path, {
    apiKey: process.env.REDSTONE_API_KEY,
    gateway: process.env.REDSTONE_GATEWAY_URL || DEFAULT_GATEWAY,
    feeds: feeds.length ? feeds : DEFAULT_FEEDS,
  });
  return new Response(r.body, { status: r.status, headers: r.headers });
}
