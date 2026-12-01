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
    else if (route === 'seriessquad' && id) { path = 'series_squad?id=' + encodeURIComponent(id); ttl = TTL.squad; }
    else if (route === 'upcoming') return upcoming(env, ctx, cors);
    else return json({ status: 'failure', reason: 'Use /live, /upcoming, /scorecard?id=, /squad?id= or /info?id=' }, cors, 404);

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

// Upcoming big T20s in the next 7 days: finds the big series, then reads their fixture lists.
// Cached for 12 hours, so it costs about 5 to 8 feed calls a day however many people look.
const BIG = /Indian Premier League|\bIPL\b|Pakistan Super League|\bPSL\b|Big Bash|\bBBL\b|SA20|International League T20|ILT20|Caribbean Premier League|\bCPL\b|Major League Cricket|\bMLC\b|The Hundred|Bangladesh Premier League|\bBPL\b|Lanka Premier League|\bLPL\b|Super Smash|T20 World Cup|Asia Cup/i;
const FULL = ['India','Pakistan','Australia','England','New Zealand','South Africa','Sri Lanka','Bangladesh','West Indies','Afghanistan','Ireland','Zimbabwe'];
function bigSeries(x) {
  const n = String(x.name || '');
  if (/Women|U-?19|Under-?19|\bA\b|Lions|Emerging|Legends|Masters|Softball/i.test(n)) return false;
  if (BIG.test(n)) return true;
  const m = n.match(/^(.+?) tour of (.+?)(,|$)/i);
  return !!(m && FULL.includes(m[1].trim()) && FULL.includes(m[2].trim()) && (+x.t20 > 0));
}
async function api(env, path) {
  const r = await fetch(API + path + (path.includes('?') ? '&' : '?') + 'apikey=' + env.CRICAPI_KEY);
  const j = await r.json(); delete j.apikey; return j;
}
async function upcoming(env, ctx, cors) {
  const cache = caches.default, key = new Request('https://crizo-cache/v6/upcoming');
  const hit = await cache.match(key);
  if (hit) { const h = new Headers(hit.headers); Object.entries(cors).forEach(([k, v]) => h.set(k, v)); return new Response(hit.body, { headers: h }); }
  const now = Date.now(), week = now + 7 * 864e5, out = [];
  let series = [], notes = [];
  const add = (j, tag) => { if (j.status === 'success') series = series.concat(j.data || []); else notes.push(tag + ': ' + (j.reason || j.status)); };
  // the newest series (for international tours), then a search for each big league by name
  add(await api(env, 'series?offset=0'), 'series');
  for (const q of ['International League T20', 'Big Bash', 'SA20', 'Pakistan Super League', 'Indian Premier League', 'Caribbean Premier', 'Major League Cricket', 'Bangladesh Premier', 'Lanka Premier', 'Super Smash'])
    add(await api(env, 'series?offset=0&search=' + encodeURIComponent(q)), q);
  const seen = new Set(), soon = now + 8 * 864e5;
  const pick = series.filter(x => x && x.id && !seen.has(x.id) && seen.add(x.id)).filter(bigSeries).filter(x => {
    // the feed gives end dates without a year ("Jan 26"), so judge by the start date and let the fixture list decide
    const st = Date.parse(x.startDate || '') || 0;
    return !st || (st <= soon && st >= now - 150 * 864e5);
  }).sort((a, b) => String(b.startDate).localeCompare(String(a.startDate))).slice(0, 8);
  for (const s of pick) {
    const j = await api(env, 'series_info?id=' + encodeURIComponent(s.id)); if (j.status !== 'success') notes.push(s.name + ': ' + (j.reason || j.status));
    const list = (j.data && j.data.matchList) || [];
    for (const m of list) {
      const t = Date.parse((m.dateTimeGMT || m.date || '') + (m.dateTimeGMT && !/Z$/.test(m.dateTimeGMT) ? 'Z' : '')) || 0;
      if (t >= now - 6 * 36e5 && t <= week && !m.matchEnded) out.push({ ...m, series: s.name, series_id: m.series_id || s.id });
    }
  }
  out.sort((a, b) => String(a.dateTimeGMT).localeCompare(String(b.dateTimeGMT)));
  const body = JSON.stringify({ status: 'success', data: out, series: pick.map(x => x.name), looked: series.length, notes, sample: out.length ? undefined : series.slice(0, 40).map(x => [x.name, x.startDate, x.endDate, x.t20]) });
  const res = new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=' + (notes.length ? 600 : (out.length || pick.length ? 43200 : 3600)) } });
  ctx.waitUntil(cache.put(key, res.clone()));
  return new Response(body, { headers: { 'Content-Type': 'application/json', ...cors } });
}
