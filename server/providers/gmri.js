/**
 * GMRI local services, same-origin: the page's CSP allows no plain-http
 * origins, so the browser reaches GEV's own local voice/routing services
 * through these fixed paths. Each upstream is set by env and is OFF when unset.
 *
 *   POST /api/gmri/asr    -> GEV_ASR_URL/asr     (gmri/voice/asr_service.py)
 *   POST /api/gmri/snap   -> GEV_ASR_URL/snap
 *   POST /api/gmri/speak  -> GEV_TTS_URL/speak   (gmri/voice/tts_service.py)
 *   POST /api/gmri/route  -> GEV_ROUTE_URL/route (gmri/routing/route_service.mjs)
 *   GET  /api/gmri/feeds  -> GEV_ROUTE_URL/feeds
 *   POST /api/gmri/around -> GEV_ROUTE_URL/around
 *   GET  /api/gmri/laya/info     -> GEV_LAYA_URL/info
 *   GET  /api/gmri/v1/models     -> GEV_LAYA_URL/v1/models
 *   POST /api/gmri/v1/systemone  -> GEV_LAYA_URL/v1/systemone
 *   GET  /api/gmri/speaker/health -> GEV_SPEAKER_URL/health
 *   POST /api/gmri/speaker/embed  -> GEV_SPEAKER_URL/embed
 *   POST /api/gmri/speaker/verify -> GEV_SPEAKER_URL/verify
 *   POST /api/gmri/speaker/enroll -> GEV_SPEAKER_URL/enroll
 *   GET  /api/gmri/subq/status
 *   POST /api/gmri/subq/systemone        -> https://api.subq.ai/v1/systemone
 *   POST /api/gmri/subq/chat/completions -> https://api.subq.ai/v1/chat/completions
 *   GET  /api/gmri/mapbox/traffic/{z}/{x}/{y}.pbf
 *        -> Mapbox Traffic vector tiles (optional Atlas overlay)
 *   GET  /api/gmri/giscloud/status
 *   GET  /api/gmri/giscloud/inventory
 *   GET  /api/gmri/giscloud/layers/{id}/features.geojson
 *
 * SubQ, Mapbox and GIS Cloud stay off unless SUBQ_API_KEY /
 * MAPBOX_PUBLIC_TOKEN / GISCLOUD_API_KEY are set
 * on the server. Those values are never written into responses or logs.
 *
 * Loopback callers only unless GEV_GMRI_ALLOW_REMOTE=1 (the kiosk is local;
 * team members use MCP, not this path). Holds no state.
 */

import { createGisCloudClient } from '../../src/gmri/giscloud.js';

const MIB = 1024 * 1024;
const SUBQ_UPSTREAM = 'https://api.subq.ai/v1';
const MAPBOX_TRAFFIC_UPSTREAM =
  'https://api.mapbox.com/v4/mapbox.mapbox-traffic-v1';

const ROUTES = {
  '/asr': ['GEV_ASR_URL', '/asr', 'POST'],
  '/snap': ['GEV_ASR_URL', '/snap', 'POST'],
  '/speak': ['GEV_TTS_URL', '/speak', 'POST'],
  '/route': ['GEV_ROUTE_URL', '/route', 'POST'],
  '/feeds': ['GEV_ROUTE_URL', '/feeds', 'GET'],
  '/around': ['GEV_ROUTE_URL', '/around', 'POST'],
  '/laya/info': ['GEV_LAYA_URL', '/info', 'GET'],
  '/v1/models': ['GEV_LAYA_URL', '/v1/models', 'GET'],
  '/v1/systemone': ['GEV_LAYA_URL', '/v1/systemone', 'POST'],
  '/speaker/health': ['GEV_SPEAKER_URL', '/health', 'GET'],
  '/speaker/embed': ['GEV_SPEAKER_URL', '/embed', 'POST'],
  '/speaker/verify': ['GEV_SPEAKER_URL', '/verify', 'POST'],
  '/speaker/enroll': ['GEV_SPEAKER_URL', '/enroll', 'POST'],
};

function isLoopback(req) {
  const a = req.socket?.remoteAddress || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function upstreamBase(name, env) {
  const v = String(env[name] || '').trim();
  if (!v) return null;
  try {
    const u = new URL(v);
    if (!['http:', 'https:'].includes(u.protocol)) return null;
    return v.replace(/\/$/, '');
  } catch {
    return null;
  }
}

function secret(env, name) {
  return String(env[name] || '').trim();
}

async function readBody(req, cap) {
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > cap)
      throw Object.assign(new Error('body too large'), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

function isValidTile(z, x, y) {
  if (!Number.isInteger(z) || !Number.isInteger(x) || !Number.isInteger(y))
    return false;
  if (z < 0 || z > 16) return false;
  const n = 2 ** z;
  return x >= 0 && x < n && y >= 0 && y < n;
}

export function createGmriHandler({
  env = process.env,
  fetchImpl = (...a) => globalThis.fetch(...a),
} = {}) {
  return async function handler(req, res) {
    const send = (code, obj, extra = {}) => {
      res.writeHead(code, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        ...extra,
      });
      res.end(JSON.stringify(obj));
    };
    const path = new URL(req.url, 'http://localhost').pathname.replace(
      /\/$/,
      '',
    );
    if (env.GEV_GMRI_ALLOW_REMOTE !== '1' && !isLoopback(req))
      return send(403, { error: 'local kiosk only' });

    if (path === '/subq/status') {
      if (req.method !== 'GET')
        return send(405, { error: 'Method Not Allowed' });
      return send(200, { hasKey: Boolean(secret(env, 'SUBQ_API_KEY')) });
    }
    if (path === '/subq/systemone' || path === '/subq/chat/completions') {
      if (req.method !== 'POST')
        return send(405, { error: 'Method Not Allowed' });
      const key = secret(env, 'SUBQ_API_KEY');
      if (!key) return send(503, { error: 'SUBQ_API_KEY not configured' });
      try {
        const body = await readBody(req, 1 * MIB);
        const upPath =
          path === '/subq/systemone' ? '/systemone' : '/chat/completions';
        const up = await fetchImpl(`${SUBQ_UPSTREAM}${upPath}`, {
          method: 'POST',
          headers: {
            'Content-Type': req.headers['content-type'] || 'application/json',
            Authorization: `Bearer ${key}`,
          },
          body,
          signal: AbortSignal.timeout(30000),
        });
        const buf = Buffer.from(await up.arrayBuffer());
        res.writeHead(up.status, {
          'Content-Type': up.headers.get('content-type') || 'application/json',
          'Cache-Control': 'no-store',
        });
        res.end(buf);
      } catch (error) {
        send(error.status || 502, { error: String(error.message || error) });
      }
      return;
    }

    const tile = path.match(/^\/mapbox\/traffic\/(\d+)\/(\d+)\/(\d+)\.pbf$/);
    if (tile) {
      if (req.method !== 'GET')
        return send(405, { error: 'Method Not Allowed' });
      const z = Number(tile[1]);
      const x = Number(tile[2]);
      const y = Number(tile[3]);
      if (!isValidTile(z, x, y)) return send(400, { error: 'invalid_tile' });
      const token = secret(env, 'MAPBOX_PUBLIC_TOKEN');
      if (!token)
        return send(503, { error: 'MAPBOX_PUBLIC_TOKEN not configured' });
      try {
        const url = new URL(`${MAPBOX_TRAFFIC_UPSTREAM}/${z}/${x}/${y}.mvt`);
        url.searchParams.set('access_token', token);
        const up = await fetchImpl(url.toString(), {
          signal: AbortSignal.timeout(15000),
        });
        if (!up.ok)
          return send(up.status === 429 ? 429 : 502, { error: 'upstream' });
        const buf = Buffer.from(await up.arrayBuffer());
        res.writeHead(200, {
          'Content-Type': 'application/vnd.mapbox-vector-tile',
          'Cache-Control': 'no-store',
        });
        res.end(buf);
      } catch (error) {
        send(error.status || 502, { error: 'upstream' });
      }
      return;
    }

    if (path === '/giscloud/status') {
      if (req.method !== 'GET')
        return send(405, { error: 'Method Not Allowed' });
      return send(200, { hasKey: Boolean(secret(env, 'GISCLOUD_API_KEY')) });
    }
    if (path === '/giscloud/inventory') {
      if (req.method !== 'GET')
        return send(405, { error: 'Method Not Allowed' });
      const key = secret(env, 'GISCLOUD_API_KEY');
      if (!key) return send(503, { error: 'GISCLOUD_API_KEY not configured' });
      try {
        const client = createGisCloudClient({ apiKey: key, fetchImpl });
        const inventory = await client.inventory();
        return send(200, inventory);
      } catch (error) {
        return send(error.status || 502, { error: 'upstream' });
      }
    }
    const gisFeatures = path.match(
      /^\/giscloud\/layers\/(\d+)\/features\.geojson$/,
    );
    if (gisFeatures) {
      if (req.method !== 'GET')
        return send(405, { error: 'Method Not Allowed' });
      const key = secret(env, 'GISCLOUD_API_KEY');
      if (!key) return send(503, { error: 'GISCLOUD_API_KEY not configured' });
      try {
        const client = createGisCloudClient({ apiKey: key, fetchImpl });
        const fc = await client.layerFeaturesGeoJSON(gisFeatures[1]);
        return send(200, fc);
      } catch (error) {
        return send(error.status || 502, { error: 'upstream' });
      }
    }
    const route = ROUTES[path];
    if (!route) return send(404, { error: 'not found' });
    const [envName, upstreamPath, method] = route;
    if (req.method !== method)
      return send(405, { error: 'Method Not Allowed' });
    const base = upstreamBase(envName, env);
    if (!base) return send(503, { error: `${envName} not configured` });
    try {
      const body = method === 'POST' ? await readBody(req, 4 * MIB) : undefined;
      const up = await fetchImpl(`${base}${upstreamPath}`, {
        method,
        headers: body
          ? {
              'Content-Type':
                req.headers['content-type'] || 'application/octet-stream',
            }
          : {},
        body,
        signal: AbortSignal.timeout(30000),
      });
      const buf = Buffer.from(await up.arrayBuffer());
      res.writeHead(up.status, {
        'Content-Type':
          up.headers.get('content-type') || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      res.end(buf);
    } catch (error) {
      send(error.status || 502, { error: String(error.message || error) });
    }
  };
}

export function gmriLocalServicesProxy(options = {}) {
  const handler = createGmriHandler(options);
  return {
    name: 'gmri-local-services',
    configureServer({ middlewares }) {
      middlewares.use('/api/gmri', handler);
    },
    configurePreviewServer({ middlewares }) {
      middlewares.use('/api/gmri', handler);
    },
  };
}
