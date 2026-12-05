/**
 * Atlas hook for GIS Cloud: list the account's own maps/layers (via the
 * same-origin proxy) and load feature layers as GeoJSON.
 * Drawing goes through an injected `overlay` ({ add, remove }) so this module
 * never reaches the viewer or Cesium; without one, layers are kept as data.
 * The browser never sees GISCLOUD_API_KEY.
 * @module gmri/giscloudAtlas
 */

export function createGisCloudAtlas({
  baseUrl = '/api/gmri/giscloud',
  fetchImpl = globalThis.fetch,
  overlay = null,
  timeoutMs = 30000,
} = {}) {
  const root = String(baseUrl).replace(/\/$/, '');
  const sources = new Map();

  async function get(path) {
    const res = await fetchImpl(`${root}${path}`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(`giscloud proxy HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return body;
  }

  async function status() {
    try {
      return await get('/status');
    } catch {
      return { hasKey: false };
    }
  }

  async function inventory() {
    return get('/inventory');
  }

  async function loadLayer(id, name) {
    const layerId = Number(id);
    if (!Number.isInteger(layerId) || layerId <= 0) return { ok: false };
    if (sources.has(layerId)) return { ok: true, already: true };
    const fc = await get(`/layers/${layerId}/features.geojson`);
    const label = name || `giscloud-${layerId}`;
    if (overlay?.add) {
      const handle = await overlay.add(fc, { name: label });
      sources.set(layerId, { handle, name: label });
    } else {
      sources.set(layerId, { geojson: fc, name: label });
    }
    return {
      ok: true,
      features: Array.isArray(fc?.features) ? fc.features.length : 0,
    };
  }

  async function unloadLayer(id) {
    const layerId = Number(id);
    const ds = sources.get(layerId);
    if (!ds) return { ok: true };
    if (ds.handle !== undefined && overlay?.remove)
      await overlay.remove(ds.handle);
    sources.delete(layerId);
    return { ok: true };
  }

  function isLoaded(id) {
    return sources.has(Number(id));
  }

  return { status, inventory, loadLayer, unloadLayer, isLoaded };
}
