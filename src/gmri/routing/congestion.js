/**
 * Time-of-day / day-of-week congestion penalties for DFW corridors.
 *
 * Corridor travel-time index (TCI / TTI) comes from public planning datasets
 * (TxDOT Top 100 2026; NCTCOG CMP corridors). Those figures are peak-period /
 * annual, not observed speeds by hour. The hour shape is an envelope from
 * published peak-period definitions (FHWA Urban Congestion Reports: weekday
 * 6–9 and 16–19), with a non-zero midday shoulder because TTI's 2025 Urban
 * Mobility Report notes that freeway delay has spread out of the traditional
 * peaks. This is not measured hour-by-hour speed for DFW; see
 * gmri/routing/congestion-model.json for sources and resolution.
 * @module gmri/routing/congestion
 */

import { distanceToLineKm } from './geo.js';

const TOUCH_KM = 0.08;

/** Weekday and weekend factors in [0, 1], keyed 0–23. Peak hours are 1.0. */
export const HOUR_FACTOR = {
  weekday: [
    0.08, 0.06, 0.06, 0.06, 0.08, 0.2, 1, 1, 1, 0.55, 0.45, 0.35, 0.35, 0.35,
    0.45, 0.7, 1, 1, 1, 0.5, 0.25, 0.15, 0.1, 0.08,
  ],
  weekend: [
    0.08, 0.06, 0.06, 0.06, 0.06, 0.08, 0.1, 0.15, 0.2, 0.25, 0.3, 0.3, 0.3,
    0.3, 0.3, 0.3, 0.3, 0.25, 0.2, 0.15, 0.12, 0.1, 0.08, 0.08,
  ],
};

const WEEKEND = new Set(['sat', 'saturday', 'sun', 'sunday']);

export function hourFactor(clock) {
  const day = String(clock?.day || '').toLowerCase();
  const table = WEEKEND.has(day) ? HOUR_FACTOR.weekend : HOUR_FACTOR.weekday;
  const hour = Number.isInteger(clock?.hour)
    ? clock.hour
    : Math.floor(Number(clock?.minutes) / 60);
  return table[hour] ?? 0.1;
}

function touches(shape, corridor) {
  const pts = corridor.points || [];
  if (!pts.length || !shape?.length) return false;
  const step = Math.max(1, Math.floor(shape.length / 80));
  for (let i = 0; i < shape.length; i += step)
    if (distanceToLineKm(shape[i], pts) <= TOUCH_KM) return true;
  return false;
}

/**
 * Minutes of delay to add to a free-flow candidate, from corridors the shape
 * touches: (TCI - 1) * free-flow minutes of the whole trip is too coarse, so
 * we scale by a per-corridor share of 0.25 when we don't have a measured
 * overlap length, times the hour factor. Returns {minutes, hits, reasons}.
 */
export function congestionPenalty(shape, clock, model) {
  const corridors = model?.corridors || [];
  if (!shape?.length || !corridors.length)
    return { minutes: 0, hits: [], reasons: [] };
  const factor = hourFactor(clock);
  const hits = [];
  for (const c of corridors) {
    if (c.tci == null || c.tci <= 1) continue;
    if (!touches(shape, c)) continue;
    const share = c.share ?? 0.25;
    const minutes = Math.round((c.tci - 1) * share * factor * 10) / 10;
    if (minutes <= 0) continue;
    hits.push({
      id: c.id,
      name: c.name,
      tci: c.tci,
      source: c.source,
      minutes,
      hourFactor: factor,
    });
  }
  const minutes = Math.round(hits.reduce((s, h) => s + h.minutes, 0) * 10) / 10;
  const reasons = hits.map((h) => ({
    congestion: h.id,
    minutes: h.minutes,
    text: `${h.name}: historical congestion (TCI ${h.tci}, ${clock.day} ${clock.hhmm})`,
  }));
  return { minutes, hits, reasons };
}
