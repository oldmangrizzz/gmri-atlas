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
 *
 * Loopback callers only unless GEV_GMRI_ALLOW_REMOTE=1 (the kiosk is local;
 * team members use MCP, not this path). Holds no state.
 */

const MIB = 1024 * 1024;
const ROUTES = {
  '/asr': ['GEV_ASR_URL', '/asr', 'POST'],
  '/snap': ['GEV_ASR_URL', '/snap', 'POST'],
  '/speak': ['GEV_TTS_URL', '/speak', 'POST'],
  '/route': ['GEV_ROUTE_URL', '/route', 'POST'],
  '/feeds': ['GEV_ROUTE_URL', '/feeds', 'GET'],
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

export function createGmriHandler({
  env = process.env,
  fetchImpl = (...a) => globalThis.fetch(...a),
} = {}) {
  return async function handler(req, res) {
    const send = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    const path = new URL(req.url, 'http://localhost').pathname.replace(
      /\/$/,
      '',
    );
    const route = ROUTES[path];
    if (!route) return send(404, { error: 'not found' });
    const [envName, upstreamPath, method] = route;
    if (req.method !== method)
      return send(405, { error: 'Method Not Allowed' });
    if (env.GEV_GMRI_ALLOW_REMOTE !== '1' && !isLoopback(req))
      return send(403, { error: 'local kiosk only' });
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
