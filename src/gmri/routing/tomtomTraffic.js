// Live TomTom Traffic Incidents (v5 Incident Details) and Traffic Flow
// (Flow Segment Data) for the system-state route chooser.
//
// Key: TOMTOM_API_KEY, read from the process environment by the caller and
// passed in. This module never logs, prints, or includes the key or a keyed
// URL in errors, headers, or return values.
//
// Budget: the same soft daily cap as the map-tile proxy
// (TOMTOM_DAILY_TILE_BUDGET, default 6000, persistent {date, count} in
// .gev-cache/tomtom/budget.json, UTC day, cache hits do not count, over-cap
// serves stale or reports unavailable). Incident Details and Flow Segment
// Data are not tiles, but each upstream attempt still counts against that
// cap so routing cannot spend the day's TomTom allowance on its own.
//
// When live flow is missing, over budget, or the key is unset, the caller
// keeps the historical TCI envelope as the congestion baseline.

import { decimate, distanceToLineKm, haversineKm } from './geo.js';

export const DEFAULT_DAILY_BUDGET = 6000;
export const TILE_TTL_MS = 120_000;
export const MAX_BBOX_KM2 = 10_000;
export const MAX_INCIDENT_BYTES = 8 * 1024 * 1024;
export const MAX_FLOW_BYTES = 1 * 1024 * 1024;

/** DFW core bbox used for verification (~5,900 km², under the 10,000 km² cap). */
export const DFW_CORE_BBOX = Object.freeze({
  minLon: -97.55,
  minLat: 32.45,
  maxLon: -96.6,
  maxLat: 33.05,
});

/** Incident Details `fields` — includes delay (seconds) and magnitudeOfDelay. */
export const INCIDENT_FIELDS =
  '{incidents{type,geometry{type,coordinates},properties{id,iconCategory,magnitudeOfDelay,events{description,code,iconCategory},startTime,endTime,from,to,length,delay,roadNumbers,timeValidity}}}';

/** TomTom magnitudeOfDelay: 0 unknown, 1 minor, 2 moderate, 3 major, 4 indefinite. */
export const MAGNITUDE = Object.freeze({
  0: 'unknown',
  1: 'minor',
  2: 'moderate',
  3: 'major',
  4: 'indefinite',
});

/** Minutes used only when an incident has no delay field. */
export const MAGNITUDE_FALLBACK_MINUTES = Object.freeze({
  unknown: 5,
  minor: 5,
  moderate: 10,
  major: 15,
  indefinite: 15,
});

const INCIDENT_URL =
  'https://api.tomtom.com/traffic/services/5/incidentDetails';
const FLOW_URL =
  'https://api.tomtom.com/traffic/services/4/flowSegmentData/absolute/12/json';

export function dailyBudgetLimit(env = process.env) {
  const raw = Number.parseInt(env.TOMTOM_DAILY_TILE_BUDGET || '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_DAILY_BUDGET;
}

export function utcDayKey(epochMs = Date.now()) {
  return new Date(epochMs).toISOString().slice(0, 10);
}

export function normalizeBudget(state, periodKey) {
  const valid =
    Boolean(state) &&
    state.date === periodKey &&
    Number.isFinite(state.count) &&
    state.count >= 0;
  return valid ? state : { date: periodKey, count: 0 };
}

export function isOverBudget(state, limit) {
  if (!Number.isFinite(limit) || limit <= 0) return false;
  return state.count >= limit;
}

export function bboxAreaKm2({ minLon, minLat, maxLon, maxLat }) {
  const midLat = (minLat + maxLat) / 2;
  const h = (maxLat - minLat) * 110.57;
  const w = (maxLon - minLon) * 111.32 * Math.cos((midLat * Math.PI) / 180);
  return Math.abs(w * h);
}

export function bboxAround(points, padDeg = 0.15) {
  const pts = (points || []).filter(
    (p) => typeof p?.lat === 'number' && typeof p?.lon === 'number',
  );
  if (!pts.length) return { ...DFW_CORE_BBOX };
  let minLat = pts[0].lat;
  let maxLat = pts[0].lat;
  let minLon = pts[0].lon;
  let maxLon = pts[0].lon;
  for (const p of pts) {
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (p.lon < minLon) minLon = p.lon;
    if (p.lon > maxLon) maxLon = p.lon;
  }
  const boxed = (pad) => ({
    minLon: minLon - pad,
    minLat: minLat - pad,
    maxLon: maxLon + pad,
    maxLat: maxLat + pad,
  });
  let pad = padDeg;
  for (let i = 0; i < 10; i++) {
    const bbox = boxed(pad);
    if (bboxAreaKm2(bbox) <= MAX_BBOX_KM2) return bbox;
    pad *= 0.5;
  }
  if (bboxAreaKm2(boxed(0)) <= MAX_BBOX_KM2) return boxed(0);
  // Unpadded span already exceeds the cap: shrink around the center.
  const midLat = (minLat + maxLat) / 2;
  const midLon = (minLon + maxLon) / 2;
  let halfLat = Math.max((maxLat - minLat) / 2, 0.001);
  let halfLon = Math.max((maxLon - minLon) / 2, 0.001);
  for (let i = 0; i < 24; i++) {
    const bbox = {
      minLon: midLon - halfLon,
      minLat: midLat - halfLat,
      maxLon: midLon + halfLon,
      maxLat: midLat + halfLat,
    };
    if (bboxAreaKm2(bbox) <= MAX_BBOX_KM2) return bbox;
    halfLat *= 0.7;
    halfLon *= 0.7;
  }
  return { minLon: midLon, minLat: midLat, maxLon: midLon, maxLat: midLat };
}

export function bboxQuery(bbox) {
  return `${bbox.minLon},${bbox.minLat},${bbox.maxLon},${bbox.maxLat}`;
}

export function samplePointsAlong(
  line,
  { maxPoints = 12, minStepKm = 2 } = {},
) {
  if (!line?.length) return [];
  if (line.length === 1) return [line[0]];
  const out = [line[0]];
  let acc = 0;
  for (let i = 1; i < line.length; i++) {
    acc += haversineKm(line[i - 1], line[i]);
    if (acc >= minStepKm) {
      out.push(line[i]);
      acc = 0;
    }
  }
  const last = line[line.length - 1];
  if (out[out.length - 1] !== last) out.push(last);
  return decimate(out, maxPoints);
}

function geometryLine(geometry) {
  const type = geometry?.type;
  const raw = geometry?.coordinates;
  if (!raw) return [];
  const paths =
    type === 'LineString'
      ? [raw]
      : type === 'MultiLineString'
        ? raw
        : type === 'Point'
          ? [[raw]]
          : type === 'MultiPoint'
            ? [raw]
            : Array.isArray(raw[0]) && typeof raw[0][0] === 'number'
              ? [raw]
              : [];
  const line = [];
  for (const path of paths)
    for (const c of path) {
      if (!Array.isArray(c) || c.length < 2) continue;
      const lon = Number(c[0]);
      const lat = Number(c[1]);
      if (Number.isFinite(lat) && Number.isFinite(lon)) line.push({ lat, lon });
    }
  return line;
}

export function normalizeTomTomIncidents(payload) {
  return (payload?.incidents || []).map((inc, i) => {
    const p = inc.properties || {};
    const line = geometryLine(inc.geometry);
    const mid = line[Math.floor(line.length / 2)] || {};
    const mag = p.magnitudeOfDelay;
    const closed = p.iconCategory === 8 || mag === 4;
    const events = (p.events || [])
      .map((e) => e.description)
      .filter(Boolean)
      .join('; ');
    const roads = (p.roadNumbers || []).filter(Boolean).join('/');
    const span = p.from && p.to ? `${p.from} to ${p.to}` : p.from || p.to || '';
    const delay = Number(p.delay);
    return {
      id: `tomtom-${p.id || i}`,
      source: 'tomtom-incidents',
      kind: closed ? 'closure' : 'incident',
      full: closed,
      lat: mid.lat,
      lon: mid.lon,
      line,
      text: [roads, events, span].filter(Boolean).join(' · '),
      severity: MAGNITUDE[mag] ?? 'unknown',
      delaySeconds: Number.isFinite(delay) ? delay : null,
      starts: p.startTime || null,
      ends: p.endTime || null,
      needsGeocode: line.length === 0,
    };
  });
}

/** Minutes of delay: TomTom `delay` (seconds) when present, else magnitude fallback. */
export function incidentPenaltyMinutes(
  item,
  fallback = MAGNITUDE_FALLBACK_MINUTES,
) {
  if (Number.isFinite(item?.delaySeconds) && item.delaySeconds >= 0)
    return Math.round((item.delaySeconds / 60) * 10) / 10;
  return fallback[item?.severity] ?? fallback.minor ?? 5;
}

export function nearRoute(item, shape, km) {
  if (!shape?.length) return false;
  if (Array.isArray(item?.line) && item.line.length) {
    if (shape.some((p) => distanceToLineKm(p, item.line) <= km)) return true;
    return item.line.some((p) => distanceToLineKm(p, shape) <= km);
  }
  if (typeof item?.lat === 'number' && typeof item?.lon === 'number')
    return distanceToLineKm(item, shape) <= km;
  return false;
}

export function flowPenaltyAlong(shape, segmentsByPoint) {
  const pts = shape || [];
  if (pts.length < 2) return { ok: false, minutes: 0, reasons: [], hits: 0 };
  let minutes = 0;
  let hits = 0;
  let closures = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const key = flowCacheKey(pts[i]);
    const seg = segmentsByPoint.get(key);
    if (!seg) continue;
    const stepKm = haversineKm(pts[i], pts[i + 1]);
    if (seg.roadClosure) {
      closures += 1;
      minutes += Math.max(5, stepKm * 3);
      hits += 1;
      continue;
    }
    const cur = Number(seg.currentSpeed);
    const ff = Number(seg.freeFlowSpeed);
    if (!(cur > 0) || !(ff > 0) || !Number.isFinite(stepKm)) continue;
    const extra = (stepKm / cur) * 60 - (stepKm / ff) * 60;
    if (extra > 0) minutes += extra;
    hits += 1;
  }
  const ok = hits > 0 && hits >= Math.min(2, Math.max(1, pts.length - 1) * 0.4);
  const rounded = Math.round(minutes * 10) / 10;
  const reasons = [];
  if (ok && rounded > 0)
    reasons.push({
      liveFlow: true,
      minutes: rounded,
      text: `Live traffic adds about ${Math.round(rounded)} minutes`,
    });
  if (ok && closures)
    reasons.push({
      liveFlow: true,
      minutes: 0,
      text: `${closures} road ${closures === 1 ? 'closure' : 'closures'} on the live flow`,
    });
  return { ok, minutes: ok ? rounded : 0, reasons, hits, closures };
}

export function flowCacheKey(p) {
  return `${Number(p.lat).toFixed(3)},${Number(p.lon).toFixed(3)}`;
}

export function parseFlowSegment(payload) {
  const d = payload?.flowSegmentData;
  if (!d || typeof d !== 'object') return null;
  return {
    currentSpeed: d.currentSpeed,
    freeFlowSpeed: d.freeFlowSpeed,
    currentTravelTime: d.currentTravelTime,
    freeFlowTravelTime: d.freeFlowTravelTime,
    roadClosure: Boolean(d.roadClosure),
    confidence: d.confidence,
    frc: d.frc,
  };
}

function hasKey(apiKey) {
  return typeof apiKey === 'string' && apiKey.trim().length > 0;
}

async function readJsonBody(res, maxBytes) {
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) throw new Error('body too large');
  return JSON.parse(buf.toString('utf8'));
}

/**
 * createTomTomLiveTraffic({ apiKey, fetchImpl, budgetStore, env, now, ttlMs })
 * apiKey is taken from the environment by the caller; never logged here.
 * budgetStore is optional `{ load(), save(state) }`. The Node route service
 * passes a file store for `.gev-cache/tomtom/budget.json`. This module stays
 * free of Node builtins so it can be imported from the Atlas graph.
 */
export function createTomTomLiveTraffic({
  apiKey = '',
  fetchImpl = fetch,
  budgetStore = null,
  env = process.env,
  now = () => Date.now(),
  ttlMs = TILE_TTL_MS,
  timeoutMs = 8000,
} = {}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  const memIncidents = new Map();
  const memFlow = new Map();
  const inflight = new Map();
  let budget = null;
  let budgetLoaded = false;
  const limit = () => dailyBudgetLimit(env);

  async function loadBudgetOnce() {
    if (budgetLoaded) return;
    budgetLoaded = true;
    if (!budgetStore?.load) return;
    try {
      const parsed = await budgetStore.load();
      if (
        parsed &&
        typeof parsed.date === 'string' &&
        Number.isFinite(parsed.count)
      )
        budget = parsed;
    } catch {
      /* no budget yet */
    }
  }

  async function persistBudget() {
    if (!budgetStore?.save) return;
    try {
      await budgetStore.save(budget);
    } catch {
      /* store may be read-only */
    }
  }

  function currentBudget() {
    budget = normalizeBudget(budget, utcDayKey(now()));
    return budget;
  }

  function recordUpstreamFetch() {
    currentBudget().count += 1;
    void persistBudget();
  }

  async function status() {
    await loadBudgetOnce();
    const b = currentBudget();
    return {
      hasKey: hasKey(key),
      dailyCount: b.count,
      budget: limit(),
      date: b.date,
    };
  }

  async function upstream(url, maxBytes) {
    recordUpstreamFetch();
    const res = await fetchImpl(url, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return readJsonBody(res, maxBytes);
  }

  function incidentRequestUrl(bbox) {
    const q = new URL(INCIDENT_URL);
    q.searchParams.set('key', key);
    q.searchParams.set('bbox', bboxQuery(bbox));
    q.searchParams.set('fields', INCIDENT_FIELDS);
    q.searchParams.set('language', 'en-US');
    q.searchParams.set('timeValidityFilter', 'present');
    return q.toString();
  }

  function flowRequestUrl(point) {
    const q = new URL(FLOW_URL);
    q.searchParams.set('key', key);
    q.searchParams.set('point', `${point.lat},${point.lon}`);
    q.searchParams.set('unit', 'KMPH');
    return q.toString();
  }

  async function incidents({ from, to } = {}) {
    const fetchedAt = new Date(now()).toISOString();
    const bbox = bboxAround([from, to].filter(Boolean));
    const cacheKey = bboxQuery(bbox);
    await loadBudgetOnce();
    if (!hasKey(key)) {
      return {
        items: [],
        feeds: [
          {
            id: 'tomtom-incidents',
            ok: false,
            count: 0,
            error: 'no_key',
            fetchedAt,
          },
        ],
        stale: false,
        bbox,
      };
    }
    const entry = memIncidents.get(cacheKey);
    const fresh = entry && now() - entry.at < ttlMs;
    if (fresh) {
      return { ...entry.value, stale: false, cached: true, bbox };
    }
    if (isOverBudget(currentBudget(), limit())) {
      if (entry) return { ...entry.value, stale: true, bbox };
      return {
        items: [],
        feeds: [
          {
            id: 'tomtom-incidents',
            ok: false,
            count: 0,
            error: 'budget',
            fetchedAt,
          },
        ],
        stale: false,
        bbox,
      };
    }
    const flightKey = `inc:${cacheKey}`;
    if (!inflight.has(flightKey)) {
      inflight.set(
        flightKey,
        upstream(incidentRequestUrl(bbox), MAX_INCIDENT_BYTES)
          .then((payload) => {
            const items = normalizeTomTomIncidents(payload);
            const value = {
              items,
              feeds: [
                {
                  id: 'tomtom-incidents',
                  ok: true,
                  count: items.length,
                  fetchedAt: new Date(now()).toISOString(),
                },
              ],
            };
            memIncidents.set(cacheKey, { at: now(), value });
            return value;
          })
          .catch(() => null)
          .finally(() => inflight.delete(flightKey)),
      );
    }
    const value = await inflight.get(flightKey);
    if (value) return { ...value, stale: false, bbox };
    if (entry) return { ...entry.value, stale: true, bbox };
    return {
      items: [],
      feeds: [
        {
          id: 'tomtom-incidents',
          ok: false,
          count: 0,
          error: 'upstream',
          fetchedAt,
        },
      ],
      stale: false,
      bbox,
    };
  }

  async function flowOne(point) {
    const cacheKey = flowCacheKey(point);
    const entry = memFlow.get(cacheKey);
    if (entry && now() - entry.at < ttlMs)
      return { key: cacheKey, seg: entry.seg, stale: false };
    if (isOverBudget(currentBudget(), limit())) {
      return { key: cacheKey, seg: entry?.seg || null, stale: Boolean(entry) };
    }
    const flightKey = `flow:${cacheKey}`;
    if (!inflight.has(flightKey)) {
      inflight.set(
        flightKey,
        upstream(flowRequestUrl(point), MAX_FLOW_BYTES)
          .then((payload) => {
            const seg = parseFlowSegment(payload);
            if (seg) memFlow.set(cacheKey, { at: now(), seg });
            return seg;
          })
          .catch(() => null)
          .finally(() => inflight.delete(flightKey)),
      );
    }
    const seg = (await inflight.get(flightKey)) || entry?.seg || null;
    return { key: cacheKey, seg, stale: !seg && Boolean(entry) };
  }

  async function flowAlong(shape) {
    const fetchedAt = new Date(now()).toISOString();
    const samples = samplePointsAlong(shape);
    if (!hasKey(key)) {
      return {
        ok: false,
        minutes: 0,
        reasons: [],
        hits: 0,
        feeds: [
          {
            id: 'tomtom-flow',
            ok: false,
            count: 0,
            error: 'no_key',
            fetchedAt,
          },
        ],
      };
    }
    await loadBudgetOnce();
    const byPoint = new Map();
    let stale = false;
    let okCount = 0;
    for (const p of samples) {
      const got = await flowOne(p);
      if (got.stale) stale = true;
      if (got.seg) {
        byPoint.set(got.key, got.seg);
        okCount += 1;
      }
    }
    // Score the sampled polyline so each lookup matches a fetched point.
    const scored = flowPenaltyAlong(samples, byPoint);
    const ok = scored.ok;
    return {
      ...scored,
      ok,
      stale,
      samples: samples.length,
      fetched: okCount,
      feeds: [
        {
          id: 'tomtom-flow',
          ok,
          count: okCount,
          error: ok ? undefined : 'unavailable',
          fetchedAt,
        },
      ],
    };
  }

  return { status, incidents, flowAlong, dailyBudgetLimit: limit };
}
