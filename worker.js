// Cloudflare Worker: serves the site files, tournament sign-ups (see
// registrations.js), plus two YouTube endpoints:
//   /api/subs  the channel's live subscriber count
//   /api/live  whether the channel is streaming right now, and which video
// The YouTube ones need a secret named YT_API_KEY (a YouTube Data API v3 key) set in the
// Cloudflare dashboard.
import { handleRegistrations } from './registrations.js';
export { Registrations } from './registrations.js';

const HANDLE = '@fightingcowboy9955';
const CHANNEL_ID = 'UCERp_b0FOIM7EoBQ9AS2nzQ';   // channel id of @fightingcowboy9955
const UPLOADS = 'UU' + CHANNEL_ID.slice(2);      // the channel's uploads playlist

// Checks the 5 newest uploads (a live stream shows there while it runs) for one
// that is live now. Costs 2 API units per check; cached for 60 seconds.
async function liveStatus(key) {
  const yt = 'https://www.googleapis.com/youtube/v3/';
  const pl = await fetch(`${yt}playlistItems?part=contentDetails&maxResults=5&playlistId=${UPLOADS}&key=${key}`);
  if (!pl.ok) return null;
  const ids = ((await pl.json()).items || []).map(i => i.contentDetails.videoId).join(',');
  if (!ids) return { live: false };
  const v = await fetch(`${yt}videos?part=snippet&id=${ids}&key=${key}`);
  if (!v.ok) return null;
  const hit = ((await v.json()).items || []).find(i => i.snippet.liveBroadcastContent === 'live');
  return hit ? { live: true, videoId: hit.id, title: hit.snippet.title } : { live: false };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (['/api/register', '/api/registrations', '/api/test-email'].includes(url.pathname)) return handleRegistrations(request, env, ctx, url);
    if (url.pathname !== '/api/subs' && url.pathname !== '/api/live') return env.ASSETS.fetch(request);

    const cors = { 'access-control-allow-origin': '*', 'content-type': 'application/json' };
    const cache = caches.default;
    const key = new Request(url.origin + url.pathname);
    const hit = await cache.match(key);
    if (hit) return hit;

    if (!env.YT_API_KEY) return new Response(JSON.stringify({ error: 'YT_API_KEY not set' }), { status: 503, headers: cors });

    if (url.pathname === '/api/live') {
      const st = await liveStatus(env.YT_API_KEY).catch(() => null);
      if (!st) return new Response(JSON.stringify({ error: 'status unavailable' }), { status: 502, headers: cors });
      const res = new Response(JSON.stringify({ ...st, checked: new Date().toISOString() }),
        { headers: { ...cors, 'cache-control': 'public, max-age=60' } });
      ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    }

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
