// Vercel function: /api/redstone/<path> (see the rewrite in vercel.json and api/_gateway.js).
// Environment variables (Vercel project settings):
//   REDSTONE_API_KEY, REDSTONE_GATEWAY_URL        first (gateway, key) pair from RedStone
//   REDSTONE_API_KEY_2, REDSTONE_GATEWAY_URL_2    optional fallback pair
//   REDSTONE_FEEDS                                optional, default BTC,ETH,SOL
import { forward, DEFAULT_GATEWAY, DEFAULT_FEEDS } from './_gateway.js';

export async function GET(request) {
  const url = new URL(request.url);
  const path = url.searchParams.get('p') || '';
  const env = process.env;
  const feeds = (env.REDSTONE_FEEDS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const targets = [{ gateway: env.REDSTONE_GATEWAY_URL || DEFAULT_GATEWAY, apiKey: env.REDSTONE_API_KEY }];
  if (env.REDSTONE_API_KEY_2) targets.push({ gateway: env.REDSTONE_GATEWAY_URL_2 || targets[0].gateway, apiKey: env.REDSTONE_API_KEY_2 });
  const r = await forward(path, { targets, feeds: feeds.length ? feeds : DEFAULT_FEEDS });
  return new Response(r.body, { status: r.status, headers: r.headers });
}
