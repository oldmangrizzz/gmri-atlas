#!/usr/bin/env node
// gev-route: system-state routing service for GEV (local, outside the minds).
//   GET  /health
//   GET  /feeds                       -> closures feed status (cached 5 min)
//   POST /around {lat, lon, radiusKm?}  -> OSINT area briefing (no walk plan)
//   POST /route {from, to, mode?, at?, agentStamp?}
//        from/to: place name (DFW gazetteer) or {lat, lon, name}
// Env: GEV_VALHALLA_URL (default http://127.0.0.1:8813), GEV_ROUTE_PORT (8814),
//      GEV_ROUTE_BIND (127.0.0.1), TOMTOM_API_KEY (optional live incidents/flow),
//      TOMTOM_DAILY_TILE_BUDGET (same cap as the map-tile proxy, default 6000),
//      GEV_ROUTE_LEDGER (JSONL path, optional).
import { createServer } from 'node:http';
import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateRules } from '../../src/gmri/routing/standingRules.js';
import { fetchClosures, FEEDS } from '../../src/gmri/routing/closures.js';
import { createSystemStateRouter } from '../../src/gmri/routing/systemStateRouter.js';
import { createTomTomLiveTraffic } from '../../src/gmri/routing/tomtomTraffic.js';
import { createFileBudgetStore } from './tomtomBudgetStore.mjs';
import { createMapboxLiveTraffic } from '../../src/gmri/routing/mapboxTraffic.js';
import { createSubQSnapDecider } from '../../src/gmri/subq.js';
import { createAreaAwareness } from '../../src/gmri/areaAwareness.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const rules = validateRules(
  JSON.parse(readFileSync(path.join(here, 'avoid-rules.json'), 'utf8')),
);
const corridors = {};
for (const f of readdirSync(path.join(here, 'corridors')).filter((n) =>
  n.endsWith('.json'),
)) {
  const c = JSON.parse(readFileSync(path.join(here, 'corridors', f), 'utf8'));
  corridors[c.rule] = c;
}
const vias = JSON.parse(
  readFileSync(path.join(here, 'avoid-vias.json'), 'utf8'),
);
const gazetteer = JSON.parse(
  readFileSync(
    path.join(here, '..', 'data', 'dfw-gazetteer-core.json'),
    'utf8',
  ),
).entries;
const byName = new Map();
for (const e of gazetteer) {
  const k = e.name.toLowerCase();
  if (!byName.has(k) || byName.get(k).w < e.w) byName.set(k, e);
}

function resolvePlace(p) {
  if (p && typeof p === 'object' && typeof p.lat === 'number') return p;
  const e = byName.get(
    String(p || '')
      .trim()
      .toLowerCase(),
  );
  return e ? { lat: e.lat, lon: e.lon, name: e.name, county: e.county } : null;
}

let cache = { at: 0, value: null };
async function closures() {
  if (Date.now() - cache.at < 5 * 60e3 && cache.value) return cache.value;
  const value = await fetchClosures();
  cache = { at: Date.now(), value };
  return value;
}

let congestion = null;
try {
  congestion = JSON.parse(
    readFileSync(path.join(here, 'congestion-model.json'), 'utf8'),
  );
} catch {
  congestion = null;
}

const liveTraffic = process.env.TOMTOM_API_KEY
  ? createTomTomLiveTraffic({
      apiKey: process.env.TOMTOM_API_KEY,
      budgetStore: createFileBudgetStore(),
    })
  : null;
const mapboxTraffic = process.env.MAPBOX_PUBLIC_TOKEN
  ? createMapboxLiveTraffic({ token: process.env.MAPBOX_PUBLIC_TOKEN })
  : null;
const decider = process.env.SUBQ_API_KEY
  ? createSubQSnapDecider({ apiKey: process.env.SUBQ_API_KEY })
  : null;

const aroundClient = createAreaAwareness({
  fetchClosures: closures,
  liveTraffic,
  congestion,
  eventsUrl: process.env.GEV_EVENTS_URL || '',
});

const router = createSystemStateRouter({
  valhallaUrl: process.env.GEV_VALHALLA_URL || 'http://127.0.0.1:8813',
  rules,
  corridors,
  vias,
  closures,
  liveTraffic,
  mapboxTraffic,
  decider,
  congestion,
});

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': process.env.GEV_VOICE_CORS || '*',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(body);
}

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (req.method === 'GET' && url.pathname === '/health') {
    const tomtom = liveTraffic ? await liveTraffic.status() : { hasKey: false };
    const mapbox = mapboxTraffic
      ? await mapboxTraffic.status()
      : { hasToken: false };
    return send(res, 200, {
      ok: true,
      service: 'gev-route',
      rules: rules.map((r) => r.id),
      corridors: Object.keys(corridors),
      tomtom,
      mapbox,
      subq: { hasKey: Boolean(process.env.SUBQ_API_KEY) },
    });
  }
  if (req.method === 'GET' && url.pathname === '/feeds') {
    const c = await closures();
    return send(res, 200, {
      feeds: FEEDS.map((f) => ({
        ...f,
        url: f.url.replace(/key=[^&]*/, 'key=…'),
        status: c.feeds.find((s) => s.id === f.id) || null,
      })),
    });
  }
  if (req.method === 'POST' && url.pathname === '/around') {
    let body = '';
    for await (const chunk of req) body += chunk;
    let q;
    try {
      q = JSON.parse(body || '{}');
    } catch {
      return send(res, 400, { error: 'bad json' });
    }
    let point =
      typeof q.lat === 'number' && typeof q.lon === 'number'
        ? { lat: q.lat, lon: q.lon, name: q.name }
        : resolvePlace(q.place || q.at || q.query);
    if (!point)
      return send(res, 422, {
        error: 'no location',
        say: 'I need a location to say what is around you.',
      });
    try {
      const out = await aroundClient.around({
        lat: point.lat,
        lon: point.lon,
        radiusKm: q.radiusKm,
      });
      return send(res, 200, out);
    } catch (error) {
      return send(res, 502, {
        error: 'upstream',
        say: 'Area awareness is not connected.',
      });
    }
  }
  if (req.method === 'POST' && url.pathname === '/route') {
    let body = '';
    for await (const chunk of req) body += chunk;
    let q;
    try {
      q = JSON.parse(body || '{}');
    } catch {
      return send(res, 400, { error: 'bad json' });
    }
    const from = resolvePlace(q.from);
    const to = resolvePlace(q.to);
    if (!from || !to)
      return send(res, 422, {
        error: 'unknown place',
        from: !!from,
        to: !!to,
        say: `I don't know where ${!from ? q.from : q.to} is.`,
      });
    try {
      const out = await router.route({
        from,
        to,
        mode: q.mode || 'auto',
        departAt: q.at ? new Date(q.at) : new Date(),
        agentStamp: q.agentStamp || 'unstamped',
      });
      if (process.env.GEV_ROUTE_LEDGER)
        appendFileSync(
          process.env.GEV_ROUTE_LEDGER,
          JSON.stringify(out.ledger) + '\n',
        );
      const { chosen } = out;
      return send(res, 200, {
        status: out.status,
        say: out.say,
        ledger: out.ledger,
        chosen: chosen && {
          label: chosen.label,
          km: chosen.km,
          minutes: chosen.minutes,
          via: chosen.via,
          maneuvers: chosen.maneuvers,
          shape: chosen.shape,
        },
      });
    } catch (error) {
      return send(res, 502, { error: String(error.message || error) });
    }
  }
  send(res, 404, { error: 'not found' });
}).listen(
  Number(process.env.GEV_ROUTE_PORT || 8814),
  process.env.GEV_ROUTE_BIND || '127.0.0.1',
  () =>
    console.log(
      `gev-route on ${process.env.GEV_ROUTE_BIND || '127.0.0.1'}:${process.env.GEV_ROUTE_PORT || 8814}`,
    ),
);
