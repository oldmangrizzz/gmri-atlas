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
