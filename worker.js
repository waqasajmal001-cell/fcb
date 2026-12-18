// Cloudflare Worker: serves the site files, plus /api/subs, which returns the
// YouTube channel's live subscriber count. Needs a secret named YT_API_KEY
// (a YouTube Data API v3 key) set in the Cloudflare dashboard.
const HANDLE = '@fightingcowboy9955';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname !== '/api/subs') return env.ASSETS.fetch(request);

    const cors = { 'access-control-allow-origin': '*', 'content-type': 'application/json' };
    const cache = caches.default;
    const key = new Request(url.origin + '/api/subs');
    const hit = await cache.match(key);
    if (hit) return hit;

    if (!env.YT_API_KEY) return new Response(JSON.stringify({ error: 'YT_API_KEY not set' }), { status: 503, headers: cors });
    const api = `https://www.googleapis.com/youtube/v3/channels?part=statistics&forHandle=${encodeURIComponent(HANDLE)}&key=${env.YT_API_KEY}`;
    const r = await fetch(api);
    const j = r.ok ? await r.json() : null;
    const st = j && j.items && j.items[0] && j.items[0].statistics;
    if (!st || st.hiddenSubscriberCount) return new Response(JSON.stringify({ error: 'count unavailable' }), { status: 502, headers: cors });

    const res = new Response(JSON.stringify({ subscribers: Number(st.subscriberCount), updated: new Date().toISOString() }),
      { headers: { ...cors, 'cache-control': 'public, max-age=600' } });
    ctx.waitUntil(cache.put(key, res.clone()));
    return res;
  }
};
