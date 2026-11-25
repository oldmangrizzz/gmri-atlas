/**
 * GIS Cloud client for the account's own maps and feature layers.
 * Off unless GISCLOUD_API_KEY is set (or a same-origin proxy already holds
 * the key). The key is sent only as an `API-Key` header, never as a query
 * param, and is never logged, returned, or committed.
 *
 * Base: https://api.giscloud.com/1/
 * Docs: https://docs.giscloud.com/rest
 * @module gmri/giscloud
 */

export const GISCLOUD_API_BASE = 'https://api.giscloud.com/1';
export const FEATURE_LAYER_TYPES = Object.freeze(['point', 'line', 'polygon']);
export const FEATURE_PAGE_SIZE = 1000;
export const FEATURE_CAP = 20_000;

export function readGiscloudKey(env = process.env) {
  const k = env?.GISCLOUD_API_KEY;
  return typeof k === 'string' && k.trim() ? k.trim() : '';
}

function headers(apiKey) {
  const h = { Accept: 'application/json' };
  if (apiKey) h['API-Key'] = apiKey;
  return h;
}

async function readJson(res) {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}

function rows(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.data)) return payload.data;
  return [];
}

function ownerId(value) {
  if (value == null) return '';
  if (typeof value === 'object') return String(value.id ?? value.uid ?? '');
  return String(value);
}

function currentUserId(payload) {
  if (!payload || typeof payload !== 'object') return '';
  if (payload.id != null) return String(payload.id);
  if (payload.uid != null) return String(payload.uid);
  if (payload.data && payload.data.id != null) return String(payload.data.id);
  if (payload.user?.id != null) return String(payload.user.id);
  return '';
}

function asInt(id) {
  const n = Number(id);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** GIS Cloud feature rows (or a FeatureCollection) to a GeoJSON FeatureCollection. */
export function featuresToGeoJSON(payload) {
  if (payload?.type === 'FeatureCollection' && Array.isArray(payload.features))
    return {
      type: 'FeatureCollection',
      features: payload.features.filter((f) => f && f.geometry),
    };
  const features = [];
  for (const row of rows(payload)) {
    if (row?.type === 'Feature' && row.geometry) {
      features.push(row);
      continue;
    }
    const geometry = row?.geometry || row?.__geometry || row?.geom || null;
    if (!geometry || typeof geometry !== 'object') continue;
    const props = { ...(row.data || {}) };
    if (row.__id != null && props.id == null) props.id = row.__id;
    features.push({
      type: 'Feature',
      id: row.__id ?? props.id ?? undefined,
      geometry,
      properties: props,
    });
  }
  return { type: 'FeatureCollection', features };
}

export function isFeatureLayer(layer) {
  return FEATURE_LAYER_TYPES.includes(String(layer?.type || '').toLowerCase());
}

/**
 * createGisCloudClient({ apiKey, baseUrl, fetchImpl })
 * In the browser, point baseUrl at `/api/gmri/giscloud` and omit the key.
 * Returns null when talking to api.giscloud.com directly with no key.
 */
export function createGisCloudClient({
  apiKey = '',
  baseUrl = GISCLOUD_API_BASE,
  fetchImpl = globalThis.fetch,
  timeoutMs = 20000,
} = {}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  const root = String(baseUrl || GISCLOUD_API_BASE).replace(/\/$/, '');
  const direct = /api\.giscloud\.com/i.test(root);
  if (direct && !key) return null;

  async function get(path, query = {}) {
    const url = new URL(
      path.startsWith('http')
        ? path
        : `${root}${path.startsWith('/') ? path : `/${path}`}`,
    );
    for (const [k, v] of Object.entries(query)) {
      if (v != null && v !== '') url.searchParams.set(k, String(v));
    }
    const res = await fetchImpl(url.toString(), {
      method: 'GET',
      headers: headers(key),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await readJson(res);
    if (!res.ok) {
      const err = new Error(`giscloud HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return body;
  }

  async function listPages(path, query = {}) {
    const out = [];
    let page = 1;
    for (;;) {
      const payload = await get(path, {
        ...query,
        page,
        perpage: FEATURE_PAGE_SIZE,
      });
      const batch = rows(payload);
      out.push(...batch);
      const total = Number(payload?.total);
      if (!batch.length) break;
      if (Number.isFinite(total) && out.length >= total) break;
      if (batch.length < FEATURE_PAGE_SIZE) break;
      page += 1;
      if (page > 50) break;
    }
    return out;
  }

  async function currentUser() {
    const payload = await get('/users/current.json');
    return { id: currentUserId(payload), raw: payload };
  }

  async function listOwnedMaps() {
    const user = await currentUser();
    const maps = await listPages('/maps.json', {
      type: 'private,shared',
      expand: 'owner',
    });
    const mine = user.id
      ? maps.filter((m) => ownerId(m.owner) === user.id)
      : maps;
    return mine.map((m) => ({
      id: asInt(m.id) ?? m.id,
      name: String(m.name || m.title || `Map ${m.id}`),
    }));
  }

  async function listMapLayers(mapId) {
    const id = asInt(mapId);
    if (!id) return [];
    const layers = await listPages(`/maps/${id}/layers.json`);
    return layers.map((layer) => ({
      id: asInt(layer.id) ?? layer.id,
      name: String(layer.name || `Layer ${layer.id}`),
      type: String(layer.type || ''),
      mapId: asInt(layer.map_id) ?? id,
      feature: isFeatureLayer(layer),
    }));
  }

  /** Names (and load ids) for every map the account owns, with its layers. */
  async function inventory() {
    const maps = [];
    for (const map of await listOwnedMaps()) {
      const layers = await listMapLayers(map.id);
      maps.push({ ...map, layers });
    }
    return { maps };
  }

  async function layerFeaturesGeoJSON(layerId) {
    const id = asInt(layerId);
    if (!id) return { type: 'FeatureCollection', features: [] };
    const collected = [];
    let page = 1;
    let total = Infinity;
    for (;;) {
      const payload = await get(`/layers/${id}/features.json`, {
        geometry: 'geojson',
        epsg: '4326',
        page,
        perpage: FEATURE_PAGE_SIZE,
      });
      const fc = featuresToGeoJSON(payload);
      collected.push(...fc.features);
      total = Number(payload?.total);
      if (!fc.features.length) break;
      if (Number.isFinite(total) && collected.length >= total) break;
      if (fc.features.length < FEATURE_PAGE_SIZE) break;
      if (collected.length >= FEATURE_CAP) break;
      page += 1;
      if (page > 50) break;
    }
    return {
      type: 'FeatureCollection',
      features: collected.slice(0, FEATURE_CAP),
    };
  }

  return {
    currentUser,
    listOwnedMaps,
    listMapLayers,
    inventory,
    layerFeaturesGeoJSON,
  };
}

/** Names-only view for reports (no ids required in the written summary). */
export function inventoryNames(inventory) {
  return (inventory?.maps || []).map((m) => ({
    map: m.name,
    layers: (m.layers || []).map((l) => l.name),
    featureLayers: (m.layers || []).filter((l) => l.feature).map((l) => l.name),
  }));
}
