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

/** 'denied' | 'timeout' | 'unavailable' from a GeolocationPositionError or similar. */
export function classifyGeolocationError(error) {
  const code = Number(error?.code);
  const msg = String(error?.message || error || '').toLowerCase();
  if (code === 1 || /denied|permission/.test(msg)) return 'denied';
  if (code === 3 || /timeout/.test(msg)) return 'timeout';
  return 'unavailable';
}

export function hasCoordinates(point) {
  return (
    point != null &&
    Number.isFinite(Number(point.lat)) &&
    Number.isFinite(Number(point.lon))
  );
}

/**
 * @returns {Promise<
 *   {lat:number,lon:number,source:'gps'|'map'}
 *   | {error:'denied'|'timeout'|'unavailable'}
 *   | null
 * >}
 */
export async function readCurrentLocation({
  geolocation = globalThis.navigator?.geolocation,
  application = null,
  cesium = globalThis.Cesium,
  timeoutMs = 8000,
} = {}) {
  let gpsError = null;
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
      gpsError = 'unavailable';
    } catch (error) {
      gpsError = classifyGeolocationError(error);
    }
  } else if (geolocation === undefined || geolocation === null) {
    gpsError = 'unavailable';
  }
  const cam = cameraLonLat(application, cesium);
  if (cam) return { ...cam, source: 'map' };
  return gpsError ? { error: gpsError } : null;
}
