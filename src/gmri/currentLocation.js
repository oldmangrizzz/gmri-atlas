/**
 * Current operator location for on-demand area awareness.
 * Prefers the phone/browser GPS; falls back to the map camera.
 * Never predicts a destination or a walking path.
 * @module gmri/currentLocation
 */

function viewerOf(application) {
  return (
    application?.viewer ||
    application?.cesiumViewer ||
    application?.getViewer?.() ||
    application?.getComponents?.()?.viewer ||
    application?.getComponents?.()?.scene?.viewer ||
    null
  );
}

export function cameraLonLat(application, cesium = globalThis.Cesium) {
  const carto = viewerOf(application)?.camera?.positionCartographic;
  if (!carto) return null;
  const toDeg = (rad) =>
    cesium?.Math?.toDegrees
      ? cesium.Math.toDegrees(rad)
      : (rad * 180) / Math.PI;
  const lat = toDeg(carto.latitude);
  const lon = toDeg(carto.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return { lat, lon };
}

/**
 * @returns {Promise<null|{lat:number,lon:number,source:'gps'|'map'}>}
 */
export async function readCurrentLocation({
  geolocation = globalThis.navigator?.geolocation,
  application = null,
  cesium = globalThis.Cesium,
  timeoutMs = 8000,
} = {}) {
  if (geolocation?.getCurrentPosition) {
    try {
      const pos = await new Promise((resolve, reject) => {
        geolocation.getCurrentPosition(resolve, reject, {
          enableHighAccuracy: true,
          timeout: timeoutMs,
          maximumAge: 30_000,
        });
      });
      const lat = Number(pos?.coords?.latitude);
      const lon = Number(pos?.coords?.longitude);
      if (Number.isFinite(lat) && Number.isFinite(lon))
        return { lat, lon, source: 'gps' };
    } catch {
      /* fall through to the map camera */
    }
  }
  const cam = cameraLonLat(application, cesium);
  return cam ? { ...cam, source: 'map' } : null;
}
