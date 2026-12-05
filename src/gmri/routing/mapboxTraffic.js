// Live Mapbox Directions (driving-traffic) for the system-state route chooser.
// Annotations (congestion, duration) are a second live traffic layer and a
// cross-check against TomTom flow / Valhalla times.
//
// Token: MAPBOX_PUBLIC_TOKEN, read from the process environment by the caller
// and passed in. This module never logs, prints, or includes the token or a
// signed URL in errors, headers, or return values. Off when the token is unset.

import { distanceToLineKm } from './geo.js';

export const MAPBOX_DIRECTIONS_URL =
  'https://api.mapbox.com/directions/v5/mapbox/driving-traffic';
export const MAPBOX_TRAFFIC_TILE_URL =
  'https://api.mapbox.com/v4/mapbox.mapbox-traffic-v1';
export const TILE_TTL_MS = 120_000;
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

const PROFILE = {
  auto: 'driving-traffic',
  truck: 'driving-traffic',
  pedestrian: 'walking',
  bicycle: 'cycling',
};

function hasToken(token) {
  return typeof token === 'string' && token.trim().length > 0;
}

function coord(p) {
  return `${Number(p.lon).toFixed(6)},${Number(p.lat).toFixed(6)}`;
}

export function congestionSummary(routes) {
  const counts = { unknown: 0, low: 0, moderate: 0, heavy: 0, severe: 0 };
  let heavySeconds = 0;
  for (const route of routes || []) {
    for (const leg of route.legs || []) {
      const labels = leg.annotation?.congestion || [];
      const durs = leg.annotation?.duration || [];
      for (let i = 0; i < labels.length; i++) {
        const level = labels[i] || 'unknown';
        if (counts[level] == null) counts[level] = 0;
        counts[level] += 1;
        if (level === 'heavy' || level === 'severe')
          heavySeconds += Number(durs[i]) || 0;
      }
    }
  }
  return { counts, heavySeconds };
}

export function parseDrivingTraffic(payload) {
  const routes = payload?.routes;
  if (!Array.isArray(routes) || !routes.length) return null;
  const route = routes[0];
  const durationSec = Number(route.duration);
  const typicalSec = Number(route.duration_typical);
  const distanceM = Number(route.distance);
  const { counts, heavySeconds } = congestionSummary(routes);
  let delayMinutes = 0;
  let delaySource = null;
  if (
    Number.isFinite(durationSec) &&
    Number.isFinite(typicalSec) &&
    typicalSec >= 0
  ) {
    delayMinutes = Math.max(0, (durationSec - typicalSec) / 60);
    delaySource = 'duration_typical';
  } else if (heavySeconds > 0) {
    delayMinutes = heavySeconds / 60;
    delaySource = 'heavy_annotation';
  }
  const geometry = [];
  const coords = route.geometry?.coordinates;
  if (Array.isArray(coords)) {
    for (const c of coords) {
      if (!Array.isArray(c) || c.length < 2) continue;
      const lon = Number(c[0]);
      const lat = Number(c[1]);
      if (Number.isFinite(lat) && Number.isFinite(lon))
        geometry.push({ lat, lon });
    }
  }
  return {
    ok: true,
    durationMinutes: Number.isFinite(durationSec)
      ? Math.round((durationSec / 60) * 10) / 10
      : null,
    typicalMinutes:
      Number.isFinite(typicalSec) && typicalSec >= 0
        ? Math.round((typicalSec / 60) * 10) / 10
        : null,
    delayMinutes: Math.round(delayMinutes * 10) / 10,
    delaySource,
    distanceKm: Number.isFinite(distanceM)
      ? Math.round((distanceM / 1000) * 10) / 10
      : null,
    congestion: counts,
    heavySeconds,
    geometry,
    alternatives: Math.max(0, routes.length - 1),
  };
}

/** Cross-check Mapbox duration against Valhalla + any live/historical add-on. */
export function crossCheck(mapbox, candidate) {
  if (!mapbox?.ok || !candidate || !Number.isFinite(mapbox.durationMinutes))
    return { ok: false };
  const valhallaMinutes =
    Math.round(
      ((Number(candidate.minutes) || 0) +
        (Number(candidate.congestionMinutes) || 0)) *
        10,
    ) / 10;
  const delta =
    Math.round((mapbox.durationMinutes - valhallaMinutes) * 10) / 10;
  const tol = Math.max(5, Math.abs(valhallaMinutes) * 0.2);
  return {
    ok: true,
    mapboxMinutes: mapbox.durationMinutes,
    mapboxDelayMinutes: mapbox.delayMinutes,
    valhallaMinutes,
    deltaMinutes: delta,
    agree: Math.abs(delta) <= tol,
  };
}

/** Pick the candidate whose shape is closest to a Mapbox geometry. */
export function matchCandidateToGeometry(candidates, geometry) {
  const line = geometry || [];
  const list = (candidates || []).filter((c) => !c.error && c.shape?.length);
  if (!line.length || !list.length) return list[0] || candidates?.[0] || null;
  const step = Math.max(1, Math.floor(line.length / 20));
  let best = list[0];
  let bestScore = Infinity;
  for (const c of list) {
    let acc = 0;
    let n = 0;
    for (let i = 0; i < line.length; i += step) {
      acc += distanceToLineKm(line[i], c.shape);
      n += 1;
    }
    const score = n ? acc / n : Infinity;
    if (score < bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best;
}

export function mapboxDelayReason(parsed) {
  if (!parsed?.ok || !(parsed.delayMinutes > 0)) return null;
  return {
    mapbox: true,
    minutes: parsed.delayMinutes,
    text: `Live Mapbox traffic adds about ${Math.round(parsed.delayMinutes)} minutes`,
  };
}

function directionsUrl(token, from, to, mode) {
  const profile = PROFILE[mode] || 'driving-traffic';
  const path = `${MAPBOX_DIRECTIONS_URL.replace('driving-traffic', profile)}/${encodeURIComponent(coord(from))};${encodeURIComponent(coord(to))}`;
  const q = new URL(path);
  q.searchParams.set('access_token', token);
  q.searchParams.set('geometries', 'geojson');
  q.searchParams.set('overview', 'full');
  if (profile === 'driving-traffic') {
    q.searchParams.set(
      'annotations',
      'congestion,congestion_numeric,duration,speed,distance',
    );
    q.searchParams.set('alternatives', 'true');
  }
  return q.toString();
}

/**
 * createMapboxLiveTraffic({ token, fetchImpl, now, ttlMs })
 * token is taken from MAPBOX_PUBLIC_TOKEN by the caller; never logged here.
 */
export function createMapboxLiveTraffic({
  token = '',
  fetchImpl = fetch,
  now = () => Date.now(),
  ttlMs = TILE_TTL_MS,
  timeoutMs = 8000,
} = {}) {
  const access = typeof token === 'string' ? token.trim() : '';
  const mem = new Map();
  const inflight = new Map();

  function cacheKey(from, to, mode) {
    return `${coord(from)};${coord(to)};${mode || 'auto'}`;
  }

  async function status() {
    return { hasToken: hasToken(access) };
  }

  async function directions({ from, to, mode = 'auto' } = {}) {
    const fetchedAt = new Date(now()).toISOString();
    if (!hasToken(access)) {
      return {
        ok: false,
        feeds: [
          {
            id: 'mapbox-directions',
            ok: false,
            error: 'no_token',
            fetchedAt,
          },
        ],
      };
    }
    if (
      typeof from?.lat !== 'number' ||
      typeof to?.lat !== 'number' ||
      typeof from?.lon !== 'number' ||
      typeof to?.lon !== 'number'
    ) {
      return {
        ok: false,
        feeds: [
          {
            id: 'mapbox-directions',
            ok: false,
            error: 'bad_points',
            fetchedAt,
          },
        ],
      };
    }
    const key = cacheKey(from, to, mode);
    const entry = mem.get(key);
    if (entry && now() - entry.at < ttlMs)
      return { ...entry.value, stale: false, cached: true };

    if (!inflight.has(key)) {
      inflight.set(
        key,
        (async () => {
          const res = await fetchImpl(directionsUrl(access, from, to, mode), {
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length > MAX_RESPONSE_BYTES)
            throw new Error('body too large');
          const parsed = parseDrivingTraffic(JSON.parse(buf.toString('utf8')));
          if (!parsed) throw new Error('no routes');
          const value = {
            ...parsed,
            feeds: [
              {
                id: 'mapbox-directions',
                ok: true,
                count: 1 + parsed.alternatives,
                fetchedAt: new Date(now()).toISOString(),
              },
            ],
          };
          mem.set(key, { at: now(), value });
          return value;
        })()
          .catch(() => null)
          .finally(() => inflight.delete(key)),
      );
    }
    const value = await inflight.get(key);
    if (value) return { ...value, stale: false };
    if (entry) return { ...entry.value, stale: true };
    return {
      ok: false,
      feeds: [
        {
          id: 'mapbox-directions',
          ok: false,
          error: 'upstream',
          fetchedAt,
        },
      ],
    };
  }

  return { status, directions };
}
