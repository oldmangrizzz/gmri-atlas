// Small geodesy helpers for routing decisions (no dependencies).

export function haversineKm(a, b) {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLon = ((b.lon - a.lon) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a.lat * Math.PI) / 180) *
      Math.cos((b.lat * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

/** Decode a Valhalla shape (encoded polyline, precision 6) to [{lat, lon}]. */
export function decodePolyline6(str) {
  const out = [];
  let index = 0;
  let lat = 0;
  let lon = 0;
  while (index < str.length) {
    for (const which of [0, 1]) {
      let result = 0;
      let shift = 0;
      let byte;
      do {
        byte = str.charCodeAt(index++) - 63;
        result |= (byte & 0x1f) << shift;
        shift += 5;
      } while (byte >= 0x20);
      const delta = result & 1 ? ~(result >> 1) : result >> 1;
      if (which === 0) lat += delta;
      else lon += delta;
    }
    out.push({ lat: lat / 1e6, lon: lon / 1e6 });
  }
  return out;
}

/** Minimum distance (km) from point p to a polyline, using an equirectangular approximation. */
export function distanceToLineKm(p, line) {
  if (!line.length) return Infinity;
  const k = Math.cos((p.lat * Math.PI) / 180);
  const toXY = (q) => [q.lon * 111.32 * k, q.lat * 110.57];
  const [px, py] = toXY(p);
  let best = Infinity;
  for (let i = 0; i < line.length - 1; i++) {
    const [ax, ay] = toXY(line[i]);
    const [bx, by] = toXY(line[i + 1]);
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2
      ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2))
      : 0;
    best = Math.min(best, Math.hypot(px - (ax + t * dx), py - (ay + t * dy)));
  }
  if (line.length === 1) {
    const [ax, ay] = toXY(line[0]);
    best = Math.hypot(px - ax, py - ay);
  }
  return best;
}

/** Keep at most n points of a line, always including both ends. */
export function decimate(line, n) {
  if (line.length <= n) return line.slice();
  const out = [];
  for (let i = 0; i < n; i++)
    out.push(line[Math.round((i * (line.length - 1)) / (n - 1))]);
  return out;
}

/** Initial compass bearing in degrees [0, 360) from a to b. */
export function bearingDegrees(a, b) {
  const φ1 = (a.lat * Math.PI) / 180;
  const φ2 = (b.lat * Math.PI) / 180;
  const Δλ = ((b.lon - a.lon) * Math.PI) / 180;
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x =
    Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/** Destination point after traveling distKm along bearingDeg. */
export function offsetPoint(p, bearingDeg, distKm) {
  const R = 6371;
  const δ = distKm / R;
  const θ = (bearingDeg * Math.PI) / 180;
  const φ1 = (p.lat * Math.PI) / 180;
  const λ1 = (p.lon * Math.PI) / 180;
  const φ2 = Math.asin(
    Math.sin(φ1) * Math.cos(δ) + Math.cos(φ1) * Math.sin(δ) * Math.cos(θ),
  );
  const λ2 =
    λ1 +
    Math.atan2(
      Math.sin(θ) * Math.sin(δ) * Math.cos(φ1),
      Math.cos(δ) - Math.sin(φ1) * Math.sin(φ2),
    );
  return {
    lat: (φ2 * 180) / Math.PI,
    lon: (((λ2 * 180) / Math.PI + 540) % 360) - 180,
  };
}

/**
 * Thin buffer polygon around a polyline, as a closed ring of {lat, lon}
 * for Valhalla exclude_polygons. widthKm is half-width (road-bed scale).
 */
export function bufferPolygon(line, widthKm = 0.02) {
  if (!line || line.length < 2) return [];
  const left = [];
  const right = [];
  for (let i = 0; i < line.length; i++) {
    const a = line[Math.max(0, i - 1)];
    const b = line[Math.min(line.length - 1, i + 1)];
    const heading =
      a.lat === b.lat && a.lon === b.lon ? 0 : bearingDegrees(a, b);
    left.push(offsetPoint(line[i], heading - 90, widthKm));
    right.push(offsetPoint(line[i], heading + 90, widthKm));
  }
  const ring = [...left, ...right.reverse()];
  ring.push({ lat: ring[0].lat, lon: ring[0].lon });
  return ring;
}
