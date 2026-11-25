// Route from system state at the moment of departure, not shortest distance.
// Inputs at decision time: standing operator rules (corridor avoids, by day and
// hour), what is closed or blocked right now (closures/incident feeds), and
// the local clock. Valhalla computes candidates; this module chooses, and
// writes a ledger entry explaining why. No memory between calls.
//
// Hard Valhalla excludes are only verified full closures that have line
// geometry and sit inside a buffer of the candidate routes — not the whole
// metro. Incidents, partial/lane closures, and delays are scored as penalties.
// Exclude points carry heading so they snap to the closed edge, not a cross
// street or overpass; a thin polygon follows the closed segment. If a hard
// avoid still has no path, try Valhalla alternates and named/west via points
// before refusing.

import { localClock, valhallaLocalDateTime } from './clock.js';
import {
  bearingDegrees,
  bufferPolygon,
  decimate,
  decodePolyline6,
  distanceToLineKm,
} from './geo.js';
import { activeRules, excludeLocationsFor } from './standingRules.js';
import { inForce } from './closures.js';
import { congestionPenalty } from './congestion.js';
import { incidentPenaltyMinutes, nearRoute } from './tomtomTraffic.js';
import {
  crossCheck,
  mapboxDelayReason,
  matchCandidateToGeometry,
} from './mapboxTraffic.js';
import { applyRouteDecision, routeDecisionQuestions } from '../subq.js';

// Used only when an incident has no delaySeconds (city feeds without a delay field).
const DEFAULT_PENALTY_MINUTES = {
  major: 15,
  moderate: 10,
  minor: 5,
  unknown: 5,
  indefinite: 15,
};
const NEAR_ROUTE_KM = 0.15;
const CORRIDOR_TOUCH_KM = 0.06;
/** Only full closures inside this buffer of a seed candidate become excludes. */
export const CLOSURE_BUFFER_KM = 0.35;
const CLOSURE_SAMPLE_POINTS = 8;
const CLOSURE_POLYGON_WIDTH_KM = 0.02;
/** Valhalla rejects exclude_polygons with more than 100 vertices total. */
export const MAX_EXCLUDE_POLYGON_VERTICES = 90;
const HEADING_TOLERANCE = 20;
const VALHALLA_ALTERNATES = 3;
/** Degrees of longitude west of an avoided corridor midpoint (~11 km at DFW). */
const WEST_VIA_LON = 0.12;

function summarize(trip) {
  const legs = trip.legs || [];
  const names = [];
  const maneuvers = [];
  const shape = [];
  for (const leg of legs) {
    for (const m of leg.maneuvers || [])
      for (const n of m.street_names || [])
        if (!names.includes(n)) names.push(n);
    maneuvers.push(
      ...(leg.maneuvers || []).map((m) => ({
        instruction: m.instruction,
        km: m.length,
        streets: m.street_names || [],
      })),
    );
    shape.push(...decodePolyline6(leg.shape || ''));
  }
  return {
    km: Math.round(trip.summary.length * 10) / 10,
    minutes: Math.round(trip.summary.time / 6) / 10,
    via: names,
    shape,
    maneuvers,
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

/**
 * Street-name / ref check for a hard avoid. Corridor metadata may list
 * overlapping refs (US 377 on I-35W); those generic US routes are ignored
 * so a western US 377 / Business 287 path is not rejected. I-35 names and
 * "North/South Freeway" (I-35W in Fort Worth) still count.
 */
export function mentionsAvoidedRoad(streets, corridor) {
  const blocked = new Set();
  for (const n of corridor?.names || []) {
    if (!n || /^US\s/i.test(n)) continue;
    blocked.add(n.toLowerCase());
  }
  for (const r of corridor?.refs || []) {
    if (!r || /^US\s/i.test(r)) continue;
    blocked.add(r.toLowerCase());
  }
  for (const s of streets || []) {
    const sl = String(s).toLowerCase();
    if (blocked.has(sl)) return true;
    if (/\bi[\s-]*35w?\b/.test(sl)) return true;
  }
  return false;
}

/** True when the trip does not use any hard-avoid corridor or I-35-style name. */
export function pathHonorsHardRules(summary, hard, corridors) {
  if (!hard?.length) return true;
  for (const rule of hard) {
    const corridor = corridors[rule.id];
    if (touchesCorridor(summary?.shape, corridor)) return false;
    if (mentionsAvoidedRoad(summary?.via, corridor)) return false;
  }
  return true;
}

/** Verified full road closure with line geometry (enough to snap a heading). */
export function isHardFullClosure(item) {
  return (
    item?.kind === 'closure' &&
    item.full === true &&
    !item.needsGeocode &&
    Array.isArray(item.line) &&
    item.line.length >= 2
  );
}

export function fullClosuresNearShapes(items, shapes, km = CLOSURE_BUFFER_KM) {
  const lines = (shapes || []).filter((s) => Array.isArray(s) && s.length);
  if (!lines.length) return [];
  return (items || []).filter(
    (c) => isHardFullClosure(c) && lines.some((s) => nearRoute(c, s, km)),
  );
}

function headingAt(line, i) {
  const a = line[Math.max(0, i - 1)];
  const b = line[Math.min(line.length - 1, i + 1)];
  if (a.lat === b.lat && a.lon === b.lon) return null;
  return bearingDegrees(a, b);
}

/**
 * Valhalla excludes for full closures: heading-locked points along the
 * closed segment (both directions) plus a thin polygon on the road bed.
 */
export function excludesForFullClosures(items) {
  const exclude_locations = [];
  const exclude_polygons = [];
  for (const c of items || []) {
    if (!isHardFullClosure(c)) continue;
    const pts = decimate(
      c.line,
      Math.min(CLOSURE_SAMPLE_POINTS, c.line.length),
    );
    for (let i = 0; i < pts.length; i++) {
      const heading = headingAt(c.line, indexOnLine(c.line, pts[i]));
      const base = { lat: pts[i].lat, lon: pts[i].lon, radius: 0 };
      if (heading == null) {
        // Fall back to the polygon only; a heading-less point can snap a cross street.
        continue;
      }
      exclude_locations.push({
        ...base,
        heading,
        heading_tolerance: HEADING_TOLERANCE,
      });
      exclude_locations.push({
        ...base,
        heading: (heading + 180) % 360,
        heading_tolerance: HEADING_TOLERANCE,
      });
    }
    const ring = bufferPolygon(
      decimate(c.line, Math.min(8, c.line.length)),
      CLOSURE_POLYGON_WIDTH_KM,
    );
    // Valhalla exclude_polygons are rings of [lon, lat] arrays, not {lat, lon}.
    const ll = ring.length >= 4 ? ring.map((pt) => [pt.lon, pt.lat]) : [];
    const used = exclude_polygons.reduce((n, r) => n + r.length, 0);
    if (ll.length && used + ll.length <= MAX_EXCLUDE_POLYGON_VERTICES)
      exclude_polygons.push(ll);
  }
  return { exclude_locations, exclude_polygons };
}

function indexOnLine(line, p) {
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i < line.length; i++) {
    const d = Math.hypot(line[i].lat - p.lat, line[i].lon - p.lon);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

function westwardVia(from, to, corridor) {
  const pts = corridor?.points || [];
  const mid = pts.length
    ? pts[Math.floor(pts.length / 2)]
    : { lat: (from.lat + to.lat) / 2, lon: (from.lon + to.lon) / 2 };
  return {
    name: 'west of avoided corridor',
    lat: mid.lat,
    lon: mid.lon - WEST_VIA_LON,
  };
}

function viaListFor(hard, from, to, corridors, viasByRule) {
  const named = hard.flatMap((r) => viasByRule[r.id] || []);
  const computed = hard.length
    ? [westwardVia(from, to, corridors[hard[0].id])]
    : [];
  const seen = new Set();
  const out = [];
  for (const v of [...named, ...computed]) {
    if (!(typeof v.lat === 'number' && typeof v.lon === 'number')) continue;
    const key = `${v.name || ''}:${v.lat.toFixed(4)},${v.lon.toFixed(4)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v);
  }
  return out;
}

function viaLabel(v) {
  const name = String(v.name || 'via')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return `via-${name || 'waypoint'}`;
}

const COSTING = {
  auto: 'auto',
  pedestrian: 'pedestrian',
  bicycle: 'bicycle',
  truck: 'truck',
};

function attachExcludes(body, locations, polygons) {
  const next = { ...body };
  if (locations.length) next.exclude_locations = locations;
  else delete next.exclude_locations;
  if (polygons.length) next.exclude_polygons = polygons;
  else delete next.exclude_polygons;
  return next;
}

/**
 * createSystemStateRouter({valhallaUrl, rules, corridors, closures, liveTraffic, fetchImpl, penalties})
 *  rules: validated standing rules; corridors: {ruleId: {points}};
 *  closures: async () => {items, feeds} (e.g. a cached fetchClosures).
 *  liveTraffic: {incidents, flowAlong} from createTomTomLiveTraffic, or null.
 *  mapboxTraffic: {directions} from createMapboxLiveTraffic, or null.
 *  decider: SubQ Snap client (createSubQSnapDecider), or null.
 *  vias: {ruleId: [{name, lat, lon}]} tried only when a hard avoid has no path.
 *  Live TomTom flow, else live Mapbox driving-traffic delay, else the
 *  historical TCI envelope is the congestion baseline. Mapbox also
 *  cross-checks the chosen candidate's time.
 */
export function createSystemStateRouter({
  valhallaUrl,
  rules = [],
  corridors = {},
  closures = async () => ({ items: [], feeds: [] }),
  liveTraffic = null,
  mapboxTraffic = null,
  decider = null,
  congestion = null,
  fetchImpl = fetch,
  penalties = DEFAULT_PENALTY_MINUTES,
  vias: viasByRule = {},
} = {}) {
  async function valhalla(body) {
    const res = await fetchImpl(`${valhallaUrl.replace(/\/$/, '')}/route`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) return { error: json.error || `HTTP ${res.status}` };
    const alts = (json.alternates || [])
      .map((a) => a.trip || a)
      .filter((t) => t?.summary);
    return { trip: json.trip, alternates: alts };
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
    const municipal = (state.items || []).filter((c) => inForce(c, departAt));
    let liveItems = [];
    let liveFeeds = [];
    let liveIncidentStale = false;
    if (liveTraffic?.incidents) {
      const got = await liveTraffic.incidents({ from, to, departAt });
      liveItems = (got.items || []).filter((c) => inForce(c, departAt));
      liveFeeds = got.feeds || [];
      liveIncidentStale = Boolean(got.stale);
    }
    const live = [...municipal, ...liveItems];
    const located = live.filter((c) => !c.needsGeocode);
    const allHardClosures = located.filter(isHardFullClosure);
    const base = {
      locations: [
        { lat: from.lat, lon: from.lon },
        { lat: to.lat, lon: to.lon },
      ],
      costing: COSTING[mode] || 'auto',
      date_time: { type: 1, value: valhallaLocalDateTime(departAt) },
      units: 'kilometers',
    };
    const ruleEx = hard.flatMap((r) => excludeLocationsFor(corridors[r.id]));
    const candidates = [];
    let usedAlternates = false;
    let usedVia = false;
    let nearby = [];
    let closureLocs = [];
    let closurePolys = [];
    let excludedIds = new Set();

    const scoreReasons = (s, skipIds = excludedIds) => {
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
      for (const c of located) {
        if (skipIds.has(c.id)) continue;
        if (c.kind !== 'incident' && c.kind !== 'closure') continue;
        if (!nearRoute(c, s.shape, NEAR_ROUTE_KM)) continue;
        const m = incidentPenaltyMinutes(c, penalties);
        penalty += m;
        reasons.push({
          incident: c.id,
          minutes: m,
          text: c.text,
        });
      }
      return { reasons, penalty };
    };

    async function applyCongestion(s, reasons, penalty) {
      let cong = { minutes: 0, reasons: [] };
      let usedLiveFlow = false;
      if (liveTraffic?.flowAlong) {
        const flow = await liveTraffic.flowAlong(s.shape);
        if (flow?.feeds?.length) liveFeeds.push(...flow.feeds);
        if (flow?.ok) {
          usedLiveFlow = true;
          penalty += flow.minutes;
          reasons.push(...(flow.reasons || []));
          cong = { minutes: flow.minutes, reasons: flow.reasons || [] };
        }
      }
      if (!usedLiveFlow) {
        cong = congestionPenalty(s.shape, clock, congestion);
        penalty += cong.minutes;
        reasons.push(...cong.reasons);
      }
      return { cong, penalty, reasons, usedLiveFlow };
    }

    async function runPlan(p) {
      const r = await valhalla(p.body);
      if (r.error) {
        candidates.push({
          label: p.label,
          error: r.error,
          honorsHard: p.honorsHard,
        });
        return;
      }
      const trips = [
        { label: p.label, trip: r.trip },
        ...(r.alternates || []).map((trip, i) => ({
          label: `${p.label}-alt-${i + 1}`,
          trip,
        })),
      ];
      if ((r.alternates || []).length) usedAlternates = true;
      for (const t of trips) {
        if (!t.trip?.summary) continue;
        const s = summarize(t.trip);
        const scored = scoreReasons(s, p.skipIds || excludedIds);
        const applied = await applyCongestion(
          s,
          scored.reasons,
          scored.penalty,
        );
        candidates.push({
          label: t.label,
          honorsHard:
            Boolean(p.honorsHard) && pathHonorsHardRules(s, hard, corridors),
          ...s,
          penaltyMinutes: applied.penalty,
          congestionMinutes: applied.cong.minutes,
          liveFlow: applied.usedLiveFlow,
          costMinutes: s.minutes + applied.penalty,
          reasons: applied.reasons,
        });
      }
    }

    // Seed pass: no metro-wide closure excludes. Nearby full closures are
    // chosen from these candidate shapes, then a refine pass may follow.
    const seedPlans = [
      {
        label: 'unconstrained',
        body: { ...base },
        honorsHard: hard.length === 0,
      },
    ];
    if (hard.length)
      seedPlans.push({
        label: 'standing-rules',
        body: attachExcludes({ ...base }, ruleEx, []),
        honorsHard: true,
      });
    for (const p of seedPlans) await runPlan(p);

    const seedUnconst = candidates.find(
      (c) => c.label === 'unconstrained' && c.shape?.length,
    );
    const seedAvoid = candidates.find(
      (c) => c.label === 'standing-rules' && c.shape?.length,
    );
    const fallbackShape = [from, to];
    const nearbyDirect = fullClosuresNearShapes(
      allHardClosures,
      seedUnconst ? [seedUnconst.shape] : [fallbackShape],
    );
    const nearbyAvoid = fullClosuresNearShapes(
      allHardClosures,
      seedAvoid
        ? [seedAvoid.shape]
        : seedUnconst
          ? [seedUnconst.shape]
          : [fallbackShape],
    );
    // Ledger "nearby" is the union, but each plan only excludes closures on its
    // own corridor so I-35 street closures cannot blank a western avoid.
    const nearbyMap = new Map();
    for (const c of [...nearbyDirect, ...nearbyAvoid]) nearbyMap.set(c.id, c);
    nearby = [...nearbyMap.values()];
    const exDirect = excludesForFullClosures(nearbyDirect);
    const exAvoid = excludesForFullClosures(nearbyAvoid);
    closureLocs = exAvoid.exclude_locations;
    closurePolys = exAvoid.exclude_polygons;
    excludedIds = new Set(nearbyAvoid.map((c) => c.id));

    if (nearbyDirect.length || nearbyAvoid.length) {
      const ridesClosure = (c) =>
        !c.error &&
        c.shape &&
        allHardClosures.some((cl) => nearRoute(cl, c.shape, NEAR_ROUTE_KM));
      // Keep a hard-avoid seed even if it grazes a closure, when refine
      // cannot produce a replacement — a western path beats no_route.
      const seedKept = candidates.filter(
        (c) => !c.error && (!ridesClosure(c) || c.honorsHard),
      );
      const refinePlans = [
        {
          label: 'unconstrained',
          body: attachExcludes(
            { ...base },
            exDirect.exclude_locations,
            exDirect.exclude_polygons,
          ),
          honorsHard: hard.length === 0,
          skipIds: new Set(nearbyDirect.map((c) => c.id)),
        },
      ];
      if (hard.length)
        refinePlans.push({
          label: 'standing-rules',
          body: attachExcludes(
            { ...base },
            [...exAvoid.exclude_locations, ...ruleEx],
            exAvoid.exclude_polygons,
          ),
          honorsHard: true,
          skipIds: new Set(nearbyAvoid.map((c) => c.id)),
        });
      const beforeRefine = candidates.length;
      for (const p of refinePlans) await runPlan(p);
      const refined = candidates.splice(beforeRefine);
      const refineOk = refined.filter((c) => !c.error);
      const refineOkLabels = new Set(refineOk.map((c) => c.label));
      const keptSeed = seedKept.filter((c) => !refineOkLabels.has(c.label));
      // Prefer successful refined trips; keep seed trips that already avoided
      // the nearby full closures if refine failed (e.g. polygon vertex cap).
      candidates.splice(
        0,
        candidates.length,
        ...refineOk,
        ...keptSeed,
        ...refined.filter((c) => c.error),
      );
    }
    function honorsHardOk() {
      return candidates.some((c) => !c.error && c.honorsHard);
    }

    if (hard.length && !honorsHardOk()) {
      const retryBody = attachExcludes(
        { ...base, alternates: VALHALLA_ALTERNATES },
        [...closureLocs, ...ruleEx],
        closurePolys,
      );
      await runPlan({
        label: 'standing-rules',
        body: retryBody,
        honorsHard: true,
        skipIds: new Set(nearbyAvoid.map((c) => c.id)),
      });
    }

    // Always score named/west vias against the seed avoid so a better
    // I-35-free path (e.g. Chisholm Trail) can win. Use rule excludes
    // only — metro/path closure polygons can blank a good via.
    if (hard.length) {
      for (const v of viaListFor(hard, from, to, corridors, viasByRule)) {
        usedVia = true;
        await runPlan({
          label: viaLabel(v),
          body: attachExcludes(
            {
              ...base,
              locations: [
                { lat: from.lat, lon: from.lon },
                { lat: v.lat, lon: v.lon, type: 'through' },
                { lat: to.lat, lon: to.lon },
              ],
            },
            ruleEx,
            [],
          ),
          honorsHard: true,
        });
      }
    }

    const eligible = candidates.filter((c) => !c.error && c.honorsHard);
    eligible.sort((a, b) => a.costMinutes - b.costMinutes);
    let chosen = eligible[0] || null;
    let mapbox = null;
    let mapboxCheck = null;
    if (mapboxTraffic?.directions) {
      mapbox = await mapboxTraffic.directions({ from, to, mode });
      if (mapbox?.feeds?.length) liveFeeds.push(...mapbox.feeds);
      if (mapbox?.ok) {
        mapboxCheck = chosen ? crossCheck(mapbox, chosen) : null;
        const anyTomTom = candidates.some((c) => c.liveFlow);
        if (!anyTomTom && mapbox.delayMinutes > 0) {
          const target =
            matchCandidateToGeometry(eligible, mapbox.geometry) || chosen;
          if (target) {
            const reason = mapboxDelayReason(mapbox);
            target.penaltyMinutes += mapbox.delayMinutes;
            target.congestionMinutes += mapbox.delayMinutes;
            target.liveMapbox = true;
            target.costMinutes = target.minutes + target.penaltyMinutes;
            if (reason) target.reasons.push(reason);
            eligible.sort((a, b) => a.costMinutes - b.costMinutes);
            chosen = eligible[0] || target;
          }
        }
        if (chosen) mapboxCheck = crossCheck(mapbox, chosen);
      }
    }
    let warn = false;
    let subqDecision = null;
    if (decider?.decide && eligible.length) {
      const q = routeDecisionQuestions(eligible, { from, to, mode, clock });
      const raw = await decider.decide({
        state: q.state,
        questions: q.questions,
      });
      const applied = applyRouteDecision(eligible, raw);
      subqDecision = applied.decision;
      if (applied.chosen) chosen = applied.chosen;
      warn = Boolean(applied.warn);
    }
    const liveKind = candidates.some((c) => c.liveFlow)
      ? 'tomtom'
      : candidates.some((c) => c.liveMapbox) || chosen?.liveMapbox
        ? 'mapbox'
        : congestion
          ? 'historical'
          : 'none';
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
        feeds: [...(state.feeds || []), ...liveFeeds],
        inForce: live.length,
        located: located.length,
        unlocated: live.length - located.length,
        fullWithGeometry: allHardClosures.length,
        nearbyFull: nearby.length,
        nearbyFullDirect: nearbyDirect.length,
        nearbyFullAvoid: nearbyAvoid.length,
        excludedPoints: closureLocs.length,
        excludedPolygons: closurePolys.length,
        bufferKm: CLOSURE_BUFFER_KM,
      },
      timeModel:
        liveKind === 'tomtom'
          ? 'Valhalla free-flow times plus live TomTom Traffic Flow speeds'
          : liveKind === 'mapbox'
            ? 'Valhalla free-flow times plus live Mapbox driving-traffic duration'
            : liveKind === 'historical'
              ? 'Valhalla free-flow times plus corridor TCI scaled by a published hour/day envelope (live flow unavailable)'
              : 'Valhalla date_time; no live or historical traffic loaded (free-flow times)',
      mapbox: mapbox?.ok
        ? {
            durationMinutes: mapbox.durationMinutes,
            typicalMinutes: mapbox.typicalMinutes,
            delayMinutes: mapbox.delayMinutes,
            delaySource: mapbox.delaySource,
            congestion: mapbox.congestion,
            alternatives: mapbox.alternatives,
            stale: Boolean(mapbox.stale),
          }
        : mapbox
          ? { ok: false, error: mapbox.feeds?.[0]?.error || 'unavailable' }
          : null,
      crossCheck: mapboxCheck,
      subq: subqDecision,
      candidates: candidates.map(({ shape, maneuvers, ...rest }) => rest),
      chosen: chosen?.label || null,
      reasonCodes: [
        ...new Set([
          ...(state.feeds || [])
            .filter((f) => !f.ok)
            .map((f) => `FEED_UNAVAILABLE:${f.id}`),
          ...liveFeeds
            .filter((f) => !f.ok)
            .map((f) => `FEED_UNAVAILABLE:${f.id}`),
          ...(liveIncidentStale ? ['TOMTOM_INCIDENTS_STALE'] : []),
          ...(live.length - located.length ? ['CLOSURES_NOT_GEOCODED'] : []),
          ...(allHardClosures.length ? ['CLOSURES_SCOPED_TO_CANDIDATES'] : []),
          liveKind === 'tomtom'
            ? 'LIVE_TOMTOM_FLOW'
            : liveKind === 'mapbox'
              ? 'LIVE_MAPBOX_TRAFFIC'
              : liveKind === 'historical'
                ? 'CONGESTION_TCI_ENVELOPE'
                : 'NO_HISTORICAL_TRAFFIC',
          ...(liveItems.length ? ['LIVE_TOMTOM_INCIDENTS'] : []),
          ...(mapboxCheck && mapboxCheck.ok && !mapboxCheck.agree
            ? ['MAPBOX_CROSSCHECK_DIVERGED']
            : mapboxCheck?.ok
              ? ['MAPBOX_CROSSCHECK']
              : []),
          ...(subqDecision?.ok
            ? ['SUBQ_SNAP_DECISION']
            : subqDecision?.fallback
              ? ['SUBQ_FALLBACK']
              : []),
          ...(usedAlternates ? ['VALHALLA_ALTERNATES'] : []),
          ...(usedVia ? ['VIA_CANDIDATES'] : []),
          ...(usedVia &&
          chosen?.label?.startsWith('via-') &&
          !candidates.some(
            (c) => c.label === 'standing-rules' && !c.error && c.honorsHard,
          )
            ? ['VIA_FALLBACK']
            : []),
        ]),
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
      (warn ? 'Warning. ' : '') +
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
