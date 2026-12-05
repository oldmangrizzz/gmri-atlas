/**
 * On-demand OSINT area awareness around a point the operator is at now.
 *
 * This is not a walking router and does not predict a path. It does not
 * impose distance, speed, slope, or endurance limits. The radius is only
 * the query window for "what's around me." Outputs are about places and
 * aggregates, never individuals.
 *
 * Sources (all public / already-wired feeds): city closures and incidents,
 * NWS point forecast and alerts, USGS earthquakes, live TomTom incidents
 * when that key is set, historical corridor TCI as an area-level traffic
 * density signal, and an optional public events URL.
 *
 * @module gmri/areaAwareness
 */

import { distanceToLineKm, haversineKm } from './routing/geo.js';
import { hourFactor } from './routing/congestion.js';
import { inForce } from './routing/closures.js';

/** Query window for "around me." Not a walking-distance cap. */
export const DEFAULT_RADIUS_KM = 5;
/** Earthquakes can matter farther than the tight window; still reported with distance. */
export const HAZARD_RADIUS_KM = 50;
export const NWS_API = 'https://api.weather.gov';
export const USGS_QUAKES_DAY =
  'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_day.geojson';
const USER_AGENT = 'gev-gmri (local)';
const SPEAK_CAP = 3;

export function localClock(at = new Date(), timeZone = 'America/Chicago') {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(at);
  const pick = (type) => parts.find((p) => p.type === type)?.value;
  const hour = Number(pick('hour'));
  const minute = Number(pick('minute'));
  return {
    day: String(pick('weekday') || '').toLowerCase(),
    hour: Number.isFinite(hour) ? hour : 0,
    minutes:
      (Number.isFinite(hour) ? hour : 0) * 60 +
      (Number.isFinite(minute) ? minute : 0),
  };
}

export function itemDistanceKm(item, origin) {
  if (!origin) return Infinity;
  if (typeof item?.lat === 'number' && typeof item?.lon === 'number')
    return haversineKm(origin, { lat: item.lat, lon: item.lon });
  if (Array.isArray(item?.line) && item.line.length)
    return distanceToLineKm(origin, item.line);
  return Infinity;
}

export function inRadius(item, origin, radiusKm) {
  return itemDistanceKm(item, origin) <= radiusKm;
}

function rows(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.features)) return payload.features;
  if (Array.isArray(payload?.data)) return payload.data;
  return [];
}

/** NWS Active Alerts GeoJSON (already filtered if fetched with ?point=). */
export function normalizeNwsAlerts(geojson) {
  return rows(geojson).map((f) => {
    const p = f.properties || f;
    const coords =
      f.geometry?.type === 'Point'
        ? f.geometry.coordinates
        : f.geometry?.type === 'Polygon'
          ? f.geometry.coordinates?.[0]?.[0]
          : null;
    const [lon, lat] = Array.isArray(coords) ? coords : [];
    return {
      id: String(p.id || p['@id'] || p.headline || Math.random()),
      source: 'nws-alerts',
      kind: 'hazard',
      category: 'weather',
      lat: Number.isFinite(lat) ? lat : undefined,
      lon: Number.isFinite(lon) ? lon : undefined,
      text: String(p.headline || p.event || p.description || 'Weather alert')
        .replace(/\s+/g, ' ')
        .trim(),
      event: p.event || null,
      severity: String(p.severity || 'unknown').toLowerCase(),
      ends: p.ends || p.expires || null,
      // Point-queried alerts already apply to this location.
      coversPoint: true,
    };
  });
}

export function normalizeUsgsEarthquakes(geojson) {
  return rows(geojson).map((f) => {
    const p = f.properties || {};
    const [lon, lat] = f.geometry?.coordinates || [];
    const mag = Number(p.mag);
    return {
      id: String(f.id || p.code || p.ids || ''),
      source: 'usgs-earthquakes',
      kind: 'hazard',
      category: 'earthquake',
      lat,
      lon,
      text: String(p.title || `M${mag} earthquake`).trim(),
      severity: mag >= 5 ? 'major' : mag >= 4 ? 'moderate' : 'minor',
      starts: p.time ? new Date(p.time).toISOString() : null,
    };
  });
}

/** Public event points: FeatureCollection or {name,lat,lon,start} rows. */
export function normalizePublicEvents(payload) {
  const out = [];
  for (const row of rows(payload)) {
    if (row?.type === 'Feature' || row?.geometry) {
      const [lon, lat] = row.geometry?.coordinates || [];
      const p = row.properties || {};
      const name = p.name || p.title || p.event_name || p.Event || '';
      if (!name || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      out.push({
        id: String(row.id || p.id || name),
        source: 'public-events',
        kind: 'event',
        lat,
        lon,
        text: String(name).trim(),
        starts: p.start || p.start_date || p.starts || null,
      });
      continue;
    }
    const lat = Number(row.lat ?? row.latitude);
    const lon = Number(row.lon ?? row.longitude);
    const name = row.name || row.title || row.event_name || '';
    if (!name || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    out.push({
      id: String(row.id || name),
      source: 'public-events',
      kind: 'event',
      lat,
      lon,
      text: String(name).trim(),
      starts: row.start || row.start_date || row.starts || null,
    });
  }
  return out;
}

export function nearbyCorridors(origin, radiusKm, model, clock) {
  const corridors = model?.corridors || [];
  const factor = hourFactor(clock);
  const out = [];
  for (const c of corridors) {
    const pts = c.points || [];
    if (!pts.length) continue;
    const km = distanceToLineKm(origin, pts);
    if (km > radiusKm) continue;
    const tci = Number(c.tci);
    out.push({
      id: c.id,
      name: c.name,
      source: c.source || 'congestion-model',
      kind: 'density',
      category: 'traffic',
      km: Math.round(km * 10) / 10,
      tci: Number.isFinite(tci) ? tci : null,
      hourFactor: factor,
      peakish: factor >= 0.7 && Number.isFinite(tci) && tci >= 1.25,
    });
  }
  out.sort((a, b) => a.km - b.km);
  return out;
}

function plural(n, one, many) {
  return n === 1 ? one : many;
}

function clipped(items) {
  return items.slice(0, SPEAK_CAP);
}

function withDistance(item, origin) {
  const km = itemDistanceKm(item, origin);
  if (!Number.isFinite(km) || km === Infinity) return item.text;
  const shown =
    km < 1 ? `${Math.round(km * 1000)} meters` : `${km.toFixed(1)} kilometers`;
  return `${item.text} (${shown})`;
}

/**
 * Build a spoken briefing and a structured report. Never advises whether
 * to walk, and never names a person or an animal.
 */
export function summarizeAround(report) {
  const origin = report.origin;
  const bits = [];
  const weather = report.weather;
  if (weather?.text) bits.push(weather.text);

  const alerts = report.alerts || [];
  if (alerts.length) {
    const names = clipped(alerts)
      .map((a) => a.event || a.text)
      .join('; ');
    bits.push(
      `${alerts.length} weather ${plural(alerts.length, 'alert', 'alerts')}: ${names}.`,
    );
  }

  const closures = report.closures || [];
  if (closures.length) {
    const sample = clipped(closures)
      .map((c) => withDistance(c, origin))
      .join('; ');
    bits.push(
      `${closures.length} road ${plural(closures.length, 'closure', 'closures')}, including ${sample}.`,
    );
  }

  const incidents = report.incidents || [];
  if (incidents.length) {
    const major = incidents.filter(
      (i) => i.severity === 'major' || i.kind === 'closure',
    ).length;
    const sample = clipped(incidents)
      .map((i) => withDistance(i, origin))
      .join('; ');
    bits.push(
      `${incidents.length} traffic ${plural(incidents.length, 'incident', 'incidents')}` +
        (major ? `, ${major} major` : '') +
        `, including ${sample}.`,
    );
  }

  const hazards = report.hazards || [];
  if (hazards.length) {
    const sample = clipped(hazards)
      .map((h) => withDistance(h, origin))
      .join('; ');
    bits.push(
      `${hazards.length} ${plural(hazards.length, 'hazard', 'hazards')}, including ${sample}.`,
    );
  }

  const events = report.events || [];
  if (events.length) {
    const sample = clipped(events)
      .map((e) => withDistance(e, origin))
      .join('; ');
    bits.push(
      `${events.length} public ${plural(events.length, 'event', 'events')} listed: ${sample}.`,
    );
  }

  const congestion = report.congestion || [];
  const peak = congestion.filter((c) => c.peakish);
  if (peak.length) {
    const names = clipped(peak)
      .map((c) => c.name)
      .join(', ');
    bits.push(
      `Nearby corridors are in a peak-period window, including ${names}.`,
    );
  } else if (congestion.length) {
    bits.push(
      `${congestion.length} busy ${plural(congestion.length, 'corridor is', 'corridors are')} nearby; this is a quieter hour on the published envelope.`,
    );
  }

  const densityCount = incidents.length + events.length + closures.length;
  if (densityCount >= 8) {
    bits.push(
      `Public feeds show a busy area: ${incidents.length} incidents, ${closures.length} closures, ${events.length} listed events.`,
    );
  }

  const say = bits.length
    ? `Around you. ${bits.join(' ')}`
    : 'Nothing unusual is in the public feeds around you.';

  const failed = (report.feeds || []).filter((f) => !f.ok).map((f) => f.id);
  return {
    ...report,
    say,
    counts: {
      alerts: alerts.length,
      closures: closures.length,
      incidents: incidents.length,
      hazards: hazards.length,
      events: events.length,
      congestion: congestion.length,
    },
    feedsFailed: failed,
  };
}

async function readJson(res) {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}

/**
 * createAreaAwareness({ fetchImpl, fetchClosures, liveTraffic, congestion, eventsUrl })
 * Off-key feeds always run. TomTom runs only when liveTraffic is provided.
 */
export function createAreaAwareness({
  fetchImpl = globalThis.fetch,
  fetchClosures: fetchClosuresFn = null,
  liveTraffic = null,
  congestion: congestionModel = null,
  eventsUrl = '',
  userAgent = USER_AGENT,
  timeoutMs = 8000,
  now = () => new Date(),
  timeZone = 'America/Chicago',
} = {}) {
  async function get(url) {
    const res = await fetchImpl(url, {
      headers: {
        'User-Agent': userAgent,
        Accept: 'application/geo+json, application/json',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return readJson(res);
  }

  async function weatherAt(origin) {
    const fetchedAt = new Date(now()).toISOString();
    try {
      const pts = await get(
        `${NWS_API}/points/${origin.lat.toFixed(4)},${origin.lon.toFixed(4)}`,
      );
      const forecastUrl = pts?.properties?.forecast;
      if (!forecastUrl) throw new Error('no forecast');
      const fc = await get(forecastUrl);
      const period = fc?.properties?.periods?.[0];
      const text = period
        ? `Weather: ${period.temperature} ${period.temperatureUnit}, ${period.shortForecast}.`
        : null;
      return {
        weather: text ? { text, period: period.name || null } : null,
        feed: { id: 'nws-forecast', ok: true, fetchedAt },
      };
    } catch (error) {
      return {
        weather: null,
        feed: {
          id: 'nws-forecast',
          ok: false,
          error: String(error.message || error),
          fetchedAt,
        },
      };
    }
  }

  async function alertsAt(origin) {
    const fetchedAt = new Date(now()).toISOString();
    try {
      const body = await get(
        `${NWS_API}/alerts/active?point=${origin.lat.toFixed(4)},${origin.lon.toFixed(4)}`,
      );
      const items = normalizeNwsAlerts(body);
      return {
        items,
        feed: { id: 'nws-alerts', ok: true, count: items.length, fetchedAt },
      };
    } catch (error) {
      return {
        items: [],
        feed: {
          id: 'nws-alerts',
          ok: false,
          count: 0,
          error: String(error.message || error),
          fetchedAt,
        },
      };
    }
  }

  async function quakes() {
    const fetchedAt = new Date(now()).toISOString();
    try {
      const body = await get(USGS_QUAKES_DAY);
      const items = normalizeUsgsEarthquakes(body);
      return {
        items,
        feed: {
          id: 'usgs-earthquakes',
          ok: true,
          count: items.length,
          fetchedAt,
        },
      };
    } catch (error) {
      return {
        items: [],
        feed: {
          id: 'usgs-earthquakes',
          ok: false,
          count: 0,
          error: String(error.message || error),
          fetchedAt,
        },
      };
    }
  }

  async function eventsNear(origin, radiusKm) {
    const url = typeof eventsUrl === 'string' ? eventsUrl.trim() : '';
    const fetchedAt = new Date(now()).toISOString();
    if (!url)
      return {
        items: [],
        feed: {
          id: 'public-events',
          ok: true,
          count: 0,
          unused: true,
          fetchedAt,
        },
      };
    try {
      const items = normalizePublicEvents(await get(url)).filter((e) =>
        inRadius(e, origin, radiusKm),
      );
      return {
        items,
        feed: { id: 'public-events', ok: true, count: items.length, fetchedAt },
      };
    } catch (error) {
      return {
        items: [],
        feed: {
          id: 'public-events',
          ok: false,
          count: 0,
          error: String(error.message || error),
          fetchedAt,
        },
      };
    }
  }

  async function around({ lat, lon, radiusKm = DEFAULT_RADIUS_KM } = {}) {
    const origin = {
      lat: Number(lat),
      lon: Number(lon),
    };
    if (!Number.isFinite(origin.lat) || !Number.isFinite(origin.lon)) {
      return {
        ok: false,
        status: 'no_location',
        say: 'I need a location to say what is around you.',
      };
    }
    const radius = Number(radiusKm);
    const windowKm =
      Number.isFinite(radius) && radius > 0 ? radius : DEFAULT_RADIUS_KM;
    const clock = localClock(now(), timeZone);
    const feeds = [];

    const closuresP = fetchClosuresFn
      ? fetchClosuresFn().catch(() => ({ items: [], feeds: [] }))
      : Promise.resolve({ items: [], feeds: [] });
    const tomtomP = liveTraffic?.incidents
      ? liveTraffic
          .incidents({ from: origin, to: origin })
          .catch(() => ({ items: [], feeds: [] }))
      : Promise.resolve({ items: [], feeds: [] });

    const [wx, alerts, quake, ev, closures, tomtom] = await Promise.all([
      weatherAt(origin),
      alertsAt(origin),
      quakes(),
      eventsNear(origin, windowKm),
      closuresP,
      tomtomP,
    ]);

    feeds.push(wx.feed, alerts.feed, quake.feed, ev.feed);
    if (closures.feeds?.length) feeds.push(...closures.feeds);
    if (tomtom.feeds?.length) feeds.push(...tomtom.feeds);

    const at = now();
    const placed = (closures.items || []).filter(
      (i) => inForce(i, at) && inRadius(i, origin, windowKm),
    );
    const closureItems = placed.filter((i) => i.kind === 'closure');
    const cityIncidents = placed.filter((i) => i.kind === 'incident');
    const tomtomItems = (tomtom.items || []).filter((i) =>
      inRadius(i, origin, windowKm),
    );
    const incidents = [...cityIncidents, ...tomtomItems];
    const hazards = [
      ...quake.items.filter((i) => inRadius(i, origin, HAZARD_RADIUS_KM)),
    ];

    const congestion = congestionModel
      ? nearbyCorridors(origin, windowKm, congestionModel, clock)
      : [];

    return summarizeAround({
      ok: true,
      origin,
      radiusKm: windowKm,
      weather: wx.weather,
      alerts: alerts.items,
      closures: closureItems,
      incidents,
      hazards,
      events: ev.items,
      congestion,
      feeds,
      clock,
    });
  }

  return { around };
}
