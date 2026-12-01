// Crizo live feed: a small Cloudflare Worker that keeps the CricketData.org key private
// and caches answers so a whole league of managers costs only a few API hits per match.
// Set a secret called CRICAPI_KEY in the Worker settings.
const API = 'https://api.cricapi.com/v1/';
const ALLOW = ['https://crizosuperfantasy.github.io'];
const TTL = { live: 120, scorecard: 120, squad: 86400, info: 300 };

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const origin = req.headers.get('Origin') || '';
    const cors = {
      'Access-Control-Allow-Origin': ALLOW.includes(origin) || origin.startsWith('http://localhost') ? origin : ALLOW[0],
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Vary': 'Origin'
    };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (!env.CRICAPI_KEY) return json({ status: 'failure', reason: 'CRICAPI_KEY is not set on the Worker' }, cors, 500);

    const route = url.pathname.replace(/^\/+|\/+$/g, '') || 'live';
    const id = url.searchParams.get('id') || '';
    let path, ttl;
    if (route === 'live') { path = 'currentMatches?offset=0'; ttl = TTL.live; }
    else if (route === 'scorecard' && id) { path = 'match_scorecard?id=' + encodeURIComponent(id); ttl = TTL.scorecard; }
    else if (route === 'squad' && id) { path = 'match_squad?id=' + encodeURIComponent(id); ttl = TTL.squad; }
    else if (route === 'info' && id) { path = 'match_info?id=' + encodeURIComponent(id); ttl = TTL.info; }
    else return json({ status: 'failure', reason: 'Use /live, /scorecard?id=, /squad?id= or /info?id=' }, cors, 404);

    const cache = caches.default;
    const key = new Request('https://crizo-cache/v2/' + path);
    let hit = await cache.match(key);
    if (hit) { const h = new Headers(hit.headers); Object.entries(cors).forEach(([k, v]) => h.set(k, v)); h.set('X-Crizo-Cache', 'hit'); return new Response(hit.body, { headers: h }); }

    const sep = path.includes('?') ? '&' : '?';
    const r = await fetch(API + path + sep + 'apikey=' + env.CRICAPI_KEY);
    let body = await r.text();
    let ok = r.ok;
    try { const j = JSON.parse(body); ok = ok && j.status === 'success'; delete j.apikey; body = JSON.stringify(j); } catch (e) { ok = false; body = JSON.stringify({ status: 'failure', reason: 'The feed did not answer properly' }); }
    const res = new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=' + (ok ? ttl : 15) } });
    ctx.waitUntil(cache.put(key, res.clone()));
    const h = new Headers(res.headers); Object.entries(cors).forEach(([k, v]) => h.set(k, v)); h.set('X-Crizo-Cache', 'miss');
    return new Response(body, { status: r.status, headers: h });
  }
};
function json(o, cors, status) { return new Response(JSON.stringify(o), { status: status || 200, headers: { 'Content-Type': 'application/json', ...cors } }); }
