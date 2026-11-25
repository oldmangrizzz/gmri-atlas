// Standing routing rules (Grizz's preferred routing): corridors to avoid for a
// trip, when, how hard, and why. A rule is data, written by the operator; the
// router never invents one. Format: gmri.standing-avoid/1 (see
// gmri/routing/avoid-rules.json).

import { validateWindow, windowCovers } from './clock.js';
import { haversineKm } from './geo.js';

export const RULE_FORMAT = 'gmri.standing-avoid/1';
const MODES = ['auto', 'pedestrian', 'bicycle', 'truck'];

function checkArea(area, label, id) {
  if (!area) return;
  if (
    typeof area.lat !== 'number' ||
    typeof area.lon !== 'number' ||
    !(area.radius_km > 0)
  )
    throw new Error(`rule ${id}: ${label} needs lat, lon, radius_km`);
}

/** Throw on a malformed rule set; return the rules. */
export function validateRules(doc) {
  if (!doc || doc.format !== RULE_FORMAT)
    throw new Error(`rules must declare format "${RULE_FORMAT}"`);
  const ids = new Set();
  for (const r of doc.rules || []) {
    if (!r.id || ids.has(r.id))
      throw new Error(`rule id missing or duplicated: ${r.id}`);
    ids.add(r.id);
    if (!r.reason) throw new Error(`rule ${r.id}: reason is required`);
    if (!['hard', 'soft'].includes(r.strength))
      throw new Error(`rule ${r.id}: strength must be hard or soft`);
    if (r.strength === 'soft' && !(r.penalty_minutes > 0))
      throw new Error(`rule ${r.id}: soft rules need penalty_minutes`);
    const a = r.applies || {};
    checkArea(a.from, 'applies.from', r.id);
    checkArea(a.to, 'applies.to', r.id);
    for (const m of a.modes || [])
      if (!MODES.includes(m)) throw new Error(`rule ${r.id}: bad mode ${m}`);
    validateWindow(a.when);
    if (!r.avoid || (!r.avoid.roads && !r.avoid.points))
      throw new Error(`rule ${r.id}: avoid.roads or avoid.points required`);
  }
  return doc.rules || [];
}

const within = (p, area) => !area || haversineKm(p, area) <= area.radius_km;

/** Rules that apply to this trip at this local clock. */
export function activeRules(rules, { from, to, mode = 'auto', clock }) {
  return rules.filter((r) => {
    const a = r.applies || {};
    if (a.modes && !a.modes.includes(mode)) return false;
    if (!windowCovers(a.when, clock)) return false;
    const forward = within(from, a.from) && within(to, a.to);
    const reverse =
      a.both_directions && within(from, a.to) && within(to, a.from);
    return forward || reverse;
  });
}

/**
 * Valhalla exclude_locations for a rule's corridor points. Each point carries
 * the road's heading so it snaps to the corridor edge, not a crossing street.
 */
export function excludeLocationsFor(corridor, { headingTolerance = 20 } = {}) {
  return (corridor?.points || []).map((p) => ({
    lat: p.lat,
    lon: p.lon,
    heading: p.heading,
    heading_tolerance: headingTolerance,
    radius: 0,
  }));
}
