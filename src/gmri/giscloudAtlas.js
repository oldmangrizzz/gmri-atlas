/**
 * Atlas hook for GIS Cloud: list the account's own maps/layers (via the
 * same-origin proxy) and load feature layers as GeoJSON data sources.
 * The browser never sees GISCLOUD_API_KEY.
 * @module gmri/giscloudAtlas
 */

function resolveViewer(application) {
  return (
    application?.viewer ||
    application?.cesiumViewer ||
    application?.getViewer?.() ||
    application?.getComponents?.()?.viewer ||
    application?.getComponents?.()?.scene?.viewer ||
    null
  );
}

export function createGisCloudAtlas({
  application = null,
  baseUrl = '/api/gmri/giscloud',
  fetchImpl = globalThis.fetch,
  cesium = globalThis.Cesium,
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
    const viewer = resolveViewer(application);
    if (cesium?.GeoJsonDataSource && viewer?.dataSources) {
      const ds = await cesium.GeoJsonDataSource.load(fc, {
        clampToGround: true,
      });
      ds.name = name || `giscloud-${layerId}`;
      viewer.dataSources.add(ds);
      sources.set(layerId, ds);
    } else {
      sources.set(layerId, { geojson: fc, name });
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
    const viewer = resolveViewer(application);
    if (ds && viewer?.dataSources?.remove && ds.name != null)
      viewer.dataSources.remove(ds, true);
    sources.delete(layerId);
    return { ok: true };
  }

  function isLoaded(id) {
    return sources.has(Number(id));
  }

  return { status, inventory, loadLayer, unloadLayer, isLoaded };
}
