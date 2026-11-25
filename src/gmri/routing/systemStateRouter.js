// Route from system state at the moment of departure, not shortest distance.
// Inputs at decision time: standing operator rules (corridor avoids, by day and
// hour), what is closed or blocked right now (closures/incident feeds), and
// the local clock. Valhalla computes candidates; this module chooses, and
// writes a ledger entry explaining why. No memory between calls.

import { localClock, valhallaLocalDateTime } from './clock.js';
import { distanceToLineKm, decodePolyline6, decimate } from './geo.js';
import { activeRules, excludeLocationsFor } from './standingRules.js';
import { inForce } from './closures.js';
import { congestionPenalty } from './congestion.js';

const DEFAULT_PENALTY_MINUTES = { major: 15, minor: 5 }; // placeholder weights: Grizz to set
const NEAR_ROUTE_KM = 0.15;
const CORRIDOR_TOUCH_KM = 0.06;

function summarize(trip) {
  const leg = trip.legs?.[0] || {};
  const names = [];
  for (const m of leg.maneuvers || [])
    for (const n of m.street_names || []) if (!names.includes(n)) names.push(n);
  return {
    km: Math.round(trip.summary.length * 10) / 10,
    minutes: Math.round(trip.summary.time / 6) / 10,
    via: names,
    shape: decodePolyline6(leg.shape || ''),
    maneuvers: (leg.maneuvers || []).map((m) => ({
      instruction: m.instruction,
      km: m.length,
      streets: m.street_names || [],
    })),
  };
}

function touchesCorridor(shape, corridor) {
  const pts = corridor?.points || [];
  // Sample corridor points to bound the cost on long corridors.
  const step = Math.max(1, Math.floor(pts.length / 150));
  for (let i = 0; i < pts.length; i += step)
    if (distanceToLineKm(pts[i], shape) <= CORRIDOR_TOUCH_KM) return true;
  return false;
}

function closureExcludes(items) {
  const out = [];
  for (const c of items) {
    if (c.kind !== 'closure' || !c.full) continue;
    if (Array.isArray(c.line) && c.line.length)
      for (const p of decimate(c.line, 20))
        out.push({ lat: p.lat, lon: p.lon, radius: 0 });
    else if (typeof c.lat === 'number')
      out.push({ lat: c.lat, lon: c.lon, radius: 0 });
  }
  return out;
}

const COSTING = {
  auto: 'auto',
  pedestrian: 'pedestrian',
  bicycle: 'bicycle',
  truck: 'truck',
};

/**
 * createSystemStateRouter({valhallaUrl, rules, corridors, closures, fetchImpl, penalties})
 *  rules: validated standing rules; corridors: {ruleId: {points}};
 *  closures: async () => {items, feeds} (e.g. a cached fetchClosures).
 */
export function createSystemStateRouter({
  valhallaUrl,
  rules = [],
  corridors = {},
  closures = async () => ({ items: [], feeds: [] }),
  congestion = null,
  fetchImpl = fetch,
  penalties = DEFAULT_PENALTY_MINUTES,
} = {}) {
  async function valhalla(body) {
    const res = await fetchImpl(`${valhallaUrl.replace(/\/$/, '')}/route`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) return { error: json.error || `HTTP ${res.status}` };
    return { trip: json.trip };
  }

  /**
   * route({from:{lat,lon,name}, to:{...}, mode, departAt: Date, agentStamp})
   * -> {status, chosen, candidates, ledger, say}
   */
  async function route({
    from,
    to,
    mode = 'auto',
    departAt = new Date(),
    agentStamp = 'unstamped',
  }) {
    const clock = localClock(departAt);
    const active = activeRules(rules, { from, to, mode, clock });
    const hard = active.filter((r) => r.strength === 'hard');
    const soft = active.filter((r) => r.strength === 'soft');
    const state = await closures();
    const live = (state.items || []).filter((c) => inForce(c, departAt));
    const located = live.filter((c) => !c.needsGeocode);
    const base = {
      locations: [
        { lat: from.lat, lon: from.lon },
        { lat: to.lat, lon: to.lon },
      ],
      costing: COSTING[mode] || 'auto',
      date_time: { type: 1, value: valhallaLocalDateTime(departAt) },
      units: 'kilometers',
    };
    const closureEx = closureExcludes(located);
    const ruleEx = hard.flatMap((r) => excludeLocationsFor(corridors[r.id]));
    const plans = [
      {
        label: 'unconstrained',
        body: { ...base, exclude_locations: closureEx },
        honorsHard: hard.length === 0,
      },
    ];
    if (hard.length)
      plans.push({
        label: 'standing-rules',
        body: { ...base, exclude_locations: [...closureEx, ...ruleEx] },
        honorsHard: true,
      });
    const candidates = [];
    for (const p of plans) {
      if (!p.body.exclude_locations.length) delete p.body.exclude_locations;
      const r = await valhalla(p.body);
      if (r.error) {
        candidates.push({ label: p.label, error: r.error });
        continue;
      }
      const s = summarize(r.trip);
      const reasons = [];
      let penalty = 0;
      for (const rule of soft)
        if (touchesCorridor(s.shape, corridors[rule.id])) {
          penalty += rule.penalty_minutes;
          reasons.push({
            rule: rule.id,
            minutes: rule.penalty_minutes,
            reason: rule.reason,
          });
        }
      for (const c of located)
        if (
          c.kind === 'incident' &&
          distanceToLineKm(c, s.shape) <= NEAR_ROUTE_KM
        ) {
          const m = penalties[c.severity] ?? penalties.minor;
          penalty += m;
          reasons.push({ incident: c.id, minutes: m, text: c.text });
        }
      const cong = congestionPenalty(s.shape, clock, congestion);
      penalty += cong.minutes;
      reasons.push(...cong.reasons);
      candidates.push({
        label: p.label,
        honorsHard: p.honorsHard,
        ...s,
        penaltyMinutes: penalty,
        congestionMinutes: cong.minutes,
        costMinutes: s.minutes + penalty,
        reasons,
      });
    }
    const eligible = candidates.filter((c) => !c.error && c.honorsHard);
    eligible.sort((a, b) => a.costMinutes - b.costMinutes);
    const chosen = eligible[0] || null;
    const ledger = {
      at: new Date().toISOString(),
      agentStamp,
      from: { name: from.name, lat: from.lat, lon: from.lon },
      to: { name: to.name, lat: to.lat, lon: to.lon },
      mode,
      departLocal: `${clock.day} ${clock.hhmm} (America/Chicago)`,
      rulesApplied: active.map((r) => ({
        id: r.id,
        strength: r.strength,
        reason: r.reason,
      })),
      closures: {
        feeds: state.feeds || [],
        inForce: live.length,
        located: located.length,
        unlocated: live.length - located.length,
        excludedPoints: closureEx.length,
      },
      timeModel: congestion
        ? 'Valhalla free-flow times plus corridor TCI scaled by a published hour/day envelope (no speed tiles)'
        : 'Valhalla date_time; no historical speed tiles loaded (free-flow times)',
      candidates: candidates.map(({ shape, maneuvers, ...rest }) => rest),
      chosen: chosen?.label || null,
      reasonCodes: [
        ...(state.feeds || [])
          .filter((f) => !f.ok)
          .map((f) => `FEED_UNAVAILABLE:${f.id}`),
        ...(live.length - located.length ? ['CLOSURES_NOT_GEOCODED'] : []),
        congestion ? 'CONGESTION_TCI_ENVELOPE' : 'NO_HISTORICAL_TRAFFIC',
      ],
    };
    if (!chosen) {
      const rule = hard[0];
      return {
        status: 'no_route',
        chosen: null,
        candidates,
        ledger,
        say: rule
          ? `No route from ${from.name || 'start'} to ${to.name || 'destination'} that keeps your rule: ${rule.reason}`
          : `No route found from ${from.name || 'start'} to ${to.name || 'destination'}.`,
      };
    }
    const fastest = candidates.find(
      (c) => c.label === 'unconstrained' && !c.error,
    );
    const because = [
      ...hard.map((r) => r.reason),
      ...chosen.reasons.map((r) => r.reason || r.text),
    ];
    const extra =
      fastest && chosen !== fastest
        ? Math.round(chosen.minutes - fastest.minutes)
        : 0;
    const say =
      `Route ${from.name || ''} to ${to.name || ''}: ${Math.round(chosen.km)} kilometers, about ${Math.round(chosen.minutes)} minutes` +
      (chosen.via.length ? ` via ${chosen.via.slice(0, 3).join(', ')}` : '') +
      '.' +
      (because.length ? ` ${because[0]}` : '') +
      (extra > 0
        ? ` That adds about ${extra} minutes over the direct route.`
        : '');
    return {
      status: 'ok',
      chosen,
      candidates,
      ledger,
      say: say.replace(/\s+/g, ' ').trim(),
    };
  }

  return { route };
}
