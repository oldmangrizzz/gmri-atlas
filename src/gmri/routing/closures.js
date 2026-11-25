// Closures / incidents ingest (know what is shut down before going into the
// field). Feed list verified from the box on 2026-11-24; see FEEDS[].verified.
// Each normalizer returns the common shape:
//   {id, source, kind: 'closure'|'incident'|'hazard', lat?, lon?, line?,
//    text, severity, starts?, ends?, needsGeocode}
// Items without coordinates are kept (needsGeocode) and counted in the
// ledger, never silently dropped.

export const FEEDS = Object.freeze([
  {
    id: 'cfw-traffic-accidents',
    name: 'City of Fort Worth current traffic accidents (ArcGIS FeatureServer)',
    url: 'https://services5.arcgis.com/3ddLCBXe1bRt7mzj/ArcGIS/rest/services/CFW_Current_Traffic_Accidents/FeatureServer/0/query?where=1%3D1&outFields=*&f=geojson',
    key: false,
    verified:
      '2026-11-24: 200, GeoJSON points with Severity/Address/Cross_Street',
  },
  {
    id: 'dallas-police-active-calls',
    name: 'Dallas Police active calls (Dallas OpenData, Socrata 9fxf-t2tr)',
    url: 'https://www.dallasopendata.com/resource/9fxf-t2tr.json?$limit=1000',
    key: false,
    verified:
      '2026-11-24: 200, JSON rows; street text only (no coordinates); includes "Major Accident Freeway"',
  },
  {
    id: 'cfw-road-closures',
    name: 'City of Fort Worth weekly road closures (HTML table)',
    url: 'https://www.fortworthtexas.gov/projects/closures',
    key: false,
    verified:
      '2026-11-24: 200, HTML tables: project/from/to/start/end/type (Full, One Lane, ...)',
  },
  {
    id: 'drivetexas-conditions',
    name: 'TxDOT DriveTexas conditions + WZDx (state roads)',
    url: 'https://api.drivetexas.org/api/conditions.wzdx.geojson?key={DRIVETEXAS_KEY}',
    key: true,
    verified:
      '2026-11-24: 401 without key. Key by request (api.drivetexas.org/request-key), intended for emergency-management use',
  },
  {
    id: 'nws-alerts',
    name: 'National Weather Service active alerts (api.weather.gov)',
    url: 'https://api.weather.gov/alerts/active?area=TX',
    key: false,
    verified:
      '2026-11-24: 200, GeoJSON; flood/ice warnings as hazard polygons (User-Agent required)',
  },
]);

const ACCIDENT_SEVERITY = { MAJOR: 'major', MINOR: 'minor' };

export function normalizeCfwAccidents(geojson) {
  return (geojson?.features || []).map((f) => {
    const p = f.properties || {};
    const [lon, lat] = f.geometry?.coordinates || [];
    return {
      id: `cfw-acc-${p.ID ?? p.OBJECTID}`,
      source: 'cfw-traffic-accidents',
      kind: 'incident',
      lat,
      lon,
      text: [p.Description, p.Address, p.Cross_Street]
        .filter(Boolean)
        .join(' · '),
      severity: ACCIDENT_SEVERITY[String(p.Severity).toUpperCase()] || 'minor',
      starts: p.CreationTime ? new Date(p.CreationTime).toISOString() : null,
      needsGeocode: !(typeof lat === 'number' && typeof lon === 'number'),
    };
  });
}

const ROAD_CALL =
  /accident|major acc|freeway|traffic hazard|flood|road ?block/i;

export function normalizeDallasCalls(rows) {
  return (rows || [])
    .filter((r) => ROAD_CALL.test(r.nature_of_call || ''))
    .map((r) => ({
      id: `dpd-${r.incident_number}`,
      source: 'dallas-police-active-calls',
      kind: 'incident',
      text: `${r.nature_of_call} · ${[r.block, r.location].filter(Boolean).join(' ')}`,
      street: r.location || null,
      severity: /major/i.test(r.nature_of_call) ? 'major' : 'minor',
      starts: r.date && r.time ? `${r.date.slice(0, 10)}T${r.time}` : null,
      needsGeocode: true,
    }));
}

const strip = (s) =>
  s
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();

function usDate(s) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s || '');
  return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : null;
}

/** Parse the CFW closures page tables: Project | From | To | Start | End | Type. */
export function normalizeCfwClosuresHtml(html) {
  const out = [];
  for (const row of String(html).match(/<tr[\s\S]*?<\/tr>/gi) || []) {
    const cells = (row.match(/<td[\s\S]*?<\/td>/gi) || []).map(strip);
    if (cells.length < 6) continue;
    const [street, from, to, start, end, type] = cells;
    out.push({
      id: `cfw-clo-${street}-${from}-${to}-${start}`.toLowerCase(),
      source: 'cfw-road-closures',
      kind: 'closure',
      street,
      from: from.replace(/^@\s*/, ''),
      to: to || null,
      text: `${street} ${from}${to ? ` to ${to}` : ''} · ${type}`,
      full: /^full/i.test(type),
      severity: /^full/i.test(type) ? 'major' : 'minor',
      starts: usDate(start),
      ends: usDate(end),
      needsGeocode: true,
    });
  }
  return out;
}

/** WZDx 4.x road events (DriveTexas publishes WZDx 4.2). Untested against the live feed (key-gated). */
export function normalizeWzdx(geojson) {
  return (geojson?.features || []).map((f) => {
    const p = f.properties || {};
    const core = p.core_details || {};
    const coords =
      f.geometry?.type === 'LineString'
        ? f.geometry.coordinates
        : f.geometry?.type === 'MultiPoint'
          ? f.geometry.coordinates
          : f.geometry?.type === 'Point'
            ? [f.geometry.coordinates]
            : [];
    const full = p.vehicle_impact === 'all-lanes-closed';
    return {
      id: `wzdx-${f.id ?? core.data_source_id}`,
      source: 'drivetexas-conditions',
      kind: 'closure',
      line: coords.map(([lon, lat]) => ({ lat, lon })),
      text: `${(core.road_names || []).join('/')} · ${core.description || p.vehicle_impact || ''}`,
      full,
      severity: full ? 'major' : 'minor',
      starts: p.start_date || null,
      ends: p.end_date || null,
      needsGeocode: !coords.length,
    };
  });
}

/** Is a closure/incident in force at this instant? Missing dates count as in force. */
export function inForce(item, at = new Date()) {
  const t = at.getTime();
  if (item.starts && Date.parse(item.starts) > t + 12 * 3600e3) return false;
  if (
    item.ends &&
    Date.parse(
      `${item.ends}`.length === 10 ? `${item.ends}T23:59:59` : item.ends,
    ) < t
  )
    return false;
  return true;
}

/**
 * Fetch every keyless feed (plus keyed ones when a key is given). Returns
 * {items, feeds:[{id, ok, count, error, fetchedAt}]}. One bad feed never
 * blocks the others.
 */
export async function fetchClosures({
  fetchImpl = fetch,
  keys = {},
  timeoutMs = 8000,
  userAgent = 'gev-gmri (local)',
} = {}) {
  const normalizers = {
    'cfw-traffic-accidents': [(r) => r.json(), normalizeCfwAccidents],
    'dallas-police-active-calls': [(r) => r.json(), normalizeDallasCalls],
    'cfw-road-closures': [(r) => r.text(), normalizeCfwClosuresHtml],
    'drivetexas-conditions': [(r) => r.json(), normalizeWzdx],
  };
  const feeds = [];
  const items = [];
  await Promise.all(
    FEEDS.filter((f) => normalizers[f.id]).map(async (f) => {
      const fetchedAt = new Date().toISOString();
      if (f.key && !keys[f.id]) {
        feeds.push({
          id: f.id,
          ok: false,
          count: 0,
          error: 'no key configured',
          fetchedAt,
        });
        return;
      }
      const url = f.url.replace(
        '{DRIVETEXAS_KEY}',
        encodeURIComponent(keys[f.id] || ''),
      );
      try {
        const res = await fetchImpl(url, {
          headers: { 'User-Agent': userAgent },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const [read, normalize] = normalizers[f.id];
        const got = normalize(await read(res));
        items.push(...got);
        feeds.push({ id: f.id, ok: true, count: got.length, fetchedAt });
      } catch (error) {
        feeds.push({
          id: f.id,
          ok: false,
          count: 0,
          error: String(error.message || error),
          fetchedAt,
        });
      }
    }),
  );
  feeds.sort((a, b) => a.id.localeCompare(b.id));
  return { items, feeds };
}
