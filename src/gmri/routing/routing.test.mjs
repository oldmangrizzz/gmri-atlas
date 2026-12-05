import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  localClock,
  valhallaLocalDateTime,
  windowCovers,
  validateWindow,
} from './clock.js';
import {
  decodePolyline6,
  distanceToLineKm,
  decimate,
  haversineKm,
} from './geo.js';
import {
  activeRules,
  excludeLocationsFor,
  validateRules,
} from './standingRules.js';
import {
  FEEDS,
  inForce,
  normalizeCfwAccidents,
  normalizeCfwClosuresHtml,
  normalizeDallasCalls,
  normalizeWzdx,
  fetchClosures,
} from './closures.js';
import {
  CLOSURE_BUFFER_KM,
  MAX_EXCLUDE_POLYGON_VERTICES,
  createSystemStateRouter,
  excludesForFullClosures,
  fullClosuresNearShapes,
  isHardFullClosure,
  mentionsAvoidedRoad,
  pathHonorsHardRules,
} from './systemStateRouter.js';
import { bearingDegrees, bufferPolygon, offsetPoint } from './geo.js';
import { normalizeTomTomIncidents } from './tomtomTraffic.js';

const RULES = JSON.parse(
  readFileSync(
    new URL('../../../gmri/routing/avoid-rules.json', import.meta.url),
    'utf8',
  ),
);
const TOMTOM_DFW = JSON.parse(
  readFileSync(
    new URL('./fixtures/tomtom-incidents-dfw.json', import.meta.url),
    'utf8',
  ),
);
const CITY_CLOSURES = JSON.parse(
  readFileSync(
    new URL('./fixtures/city-closures.json', import.meta.url),
    'utf8',
  ),
);
const AVOID_VIAS = JSON.parse(
  readFileSync(
    new URL('../../../gmri/routing/avoid-vias.json', import.meta.url),
    'utf8',
  ),
);
const BURLESON = { lat: 32.54208, lon: -97.32085, name: 'Burleson' };
const HASLET = { lat: 32.97445, lon: -97.34826, name: 'Haslet' };
const ARLINGTON = { lat: 32.7357, lon: -97.1081, name: 'Arlington' };
const PLANO = { lat: 33.0198, lon: -96.6989, name: 'Plano' };

function encode6(points) {
  let out = '';
  let pLat = 0;
  let pLon = 0;
  const enc = (v) => {
    v = v < 0 ? ~(v << 1) : v << 1;
    let s = '';
    while (v >= 0x20) {
      s += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
      v >>= 5;
    }
    return s + String.fromCharCode(v + 63);
  };
  for (const p of points) {
    const lat = Math.round(p.lat * 1e6);
    const lon = Math.round(p.lon * 1e6);
    out += enc(lat - pLat) + enc(lon - pLon);
    pLat = lat;
    pLon = lon;
  }
  return out;
}

test('local clock is DFW time with day of week', () => {
  // 2026-11-25T23:30Z is Wednesday 17:30 in Chicago (CST, UTC-6).
  const c = localClock(new Date('2026-11-25T23:30:00Z'));
  assert.deepEqual(c, { day: 'wed', minutes: 17 * 60 + 30, hhmm: '17:30' });
  assert.equal(
    valhallaLocalDateTime(new Date('2026-11-25T23:30:00Z')),
    '2026-11-25T17:30',
  );
});

test('time windows: plain, overnight wrap, day filter', () => {
  const w = {
    days: ['mon', 'tue', 'wed', 'thu', 'fri'],
    hours: ['06:30-09:00', '15:30-19:00'],
  };
  assert.equal(windowCovers(w, { day: 'wed', minutes: 17 * 60 }), true);
  assert.equal(windowCovers(w, { day: 'wed', minutes: 12 * 60 }), false);
  assert.equal(windowCovers(w, { day: 'sat', minutes: 17 * 60 }), false);
  const night = { days: ['fri'], hours: ['22:00-06:00'] };
  assert.equal(windowCovers(night, { day: 'fri', minutes: 23 * 60 }), true);
  assert.equal(windowCovers(night, { day: 'sat', minutes: 2 * 60 }), true);
  assert.equal(windowCovers(night, { day: 'thu', minutes: 23 * 60 }), false);
  assert.throws(() => validateWindow({ days: ['funday'] }), /bad day/);
  assert.throws(() => validateWindow({ hours: ['7-9'] }), /bad time/);
});

test('shipped rule file validates; I-35 Burleson-Haslet rule is hard and both ways', () => {
  const rules = validateRules(RULES);
  const r = rules.find((x) => x.id === 'burleson-haslet-avoid-i35');
  assert.equal(r.strength, 'hard');
  assert.match(r.reason, /35/);
  const clock = { day: 'wed', minutes: 17 * 60 };
  assert.deepEqual(
    activeRules(rules, { from: BURLESON, to: HASLET, clock }).map((x) => x.id),
    [r.id],
  );
  assert.deepEqual(
    activeRules(rules, { from: HASLET, to: BURLESON, clock }).map((x) => x.id),
    [r.id],
  );
  assert.deepEqual(
    activeRules(rules, { from: ARLINGTON, to: PLANO, clock }),
    [],
  );
  assert.deepEqual(
    activeRules(rules, {
      from: BURLESON,
      to: HASLET,
      mode: 'pedestrian',
      clock,
    }),
    [],
  );
});

test('rule validation rejects missing reason, bad strength, soft without penalty', () => {
  const base = (rule) => ({ format: 'gmri.standing-avoid/1', rules: [rule] });
  const ok = { id: 'x', reason: 'r', strength: 'hard', avoid: { points: [] } };
  assert.equal(validateRules(base(ok)).length, 1);
  assert.throws(() => validateRules(base({ ...ok, reason: '' })), /reason/);
  assert.throws(
    () => validateRules(base({ ...ok, strength: 'maybe' })),
    /strength/,
  );
  assert.throws(
    () => validateRules(base({ ...ok, strength: 'soft' })),
    /penalty_minutes/,
  );
  assert.throws(() => validateRules({ rules: [] }), /format/);
});

test('corridor points become heading-locked Valhalla exclude_locations', () => {
  const ex = excludeLocationsFor({
    points: [{ lat: 32.7, lon: -97.3, heading: 2 }],
  });
  assert.deepEqual(ex, [
    { lat: 32.7, lon: -97.3, heading: 2, heading_tolerance: 20, radius: 0 },
  ]);
});

test('geo helpers', () => {
  const line = [
    { lat: 32.5, lon: -97.3 },
    { lat: 32.6, lon: -97.3 },
  ];
  assert.deepEqual(
    decodePolyline6(encode6(line)).map((p) => [p.lat, p.lon]),
    [
      [32.5, -97.3],
      [32.6, -97.3],
    ],
  );
  assert.ok(distanceToLineKm({ lat: 32.55, lon: -97.3 }, line) < 0.001);
  assert.ok(Math.abs(haversineKm(BURLESON, HASLET) - 48.2) < 1);
  assert.equal(decimate([1, 2, 3, 4, 5, 6, 7], 3).join(), '1,4,7');
  assert.ok(Math.abs(bearingDegrees(line[0], line[1]) - 0) < 1);
  const east = offsetPoint({ lat: 32.7, lon: -97.3 }, 90, 1);
  assert.ok(east.lon > -97.3);
  const poly = bufferPolygon(line, 0.02);
  assert.ok(poly.length >= 5);
  assert.equal(poly[0].lat, poly[poly.length - 1].lat);
  assert.equal(poly[0].lon, poly[poly.length - 1].lon);
});

test('closure normalizers keep unlocated items and flag them', () => {
  const acc = normalizeCfwAccidents({
    features: [
      {
        geometry: { coordinates: [-97.38, 32.94] },
        properties: {
          ID: 7,
          Severity: 'MAJOR',
          Description: 'Major Accident',
          Address: '1 MAIN',
        },
      },
    ],
  });
  assert.equal(acc[0].severity, 'major');
  assert.equal(acc[0].needsGeocode, false);
  const dpd = normalizeDallasCalls([
    {
      incident_number: '1',
      nature_of_call: '7XF - Major Accident Freeway',
      location: 'I35 / X',
      date: '2026-11-24T00:00:00.000',
      time: '18:24:01',
    },
    {
      incident_number: '2',
      nature_of_call: '20 - Robbery',
      location: 'Coit Rd',
    },
  ]);
  assert.equal(dpd.length, 1);
  assert.equal(dpd[0].needsGeocode, true);
  const html =
    '<table><tr><th>Project</th></tr><tr><td>McCandless Street</td><td>Azle Ave</td><td>23rd St</td><td>10/19/2026</td><td>12/19/2026</td><td>Full</td></tr></table>';
  const clo = normalizeCfwClosuresHtml(html);
  assert.equal(clo.length, 1);
  assert.equal(clo[0].full, true);
  assert.equal(clo[0].ends, '2026-12-19');
  assert.equal(inForce(clo[0], new Date('2026-11-24T12:00:00Z')), true);
  assert.equal(inForce(clo[0], new Date('2027-01-05T12:00:00Z')), false);
  const wz = normalizeWzdx({
    features: [
      {
        id: 'a',
        geometry: {
          type: 'LineString',
          coordinates: [
            [-97.3, 32.7],
            [-97.3, 32.71],
          ],
        },
        properties: {
          vehicle_impact: 'all-lanes-closed',
          core_details: { road_names: ['IH 35W'] },
        },
      },
    ],
  });
  assert.equal(wz[0].full, true);
  assert.equal(wz[0].line.length, 2);
});

test('feeds list records verification; no DriveTexas feed is called', async () => {
  assert.ok(FEEDS.every((f) => f.verified && /^https:\/\//.test(f.url)));
  assert.ok(!FEEDS.some((f) => f.id.includes('drivetexas')));
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('dallasopendata'))
      return new Response('[]', { status: 200 });
    if (url.includes('fortworthtexas.gov'))
      return new Response('<table></table>', { status: 200 });
    return new Response('{"features":[]}', { status: 200 });
  };
  const out = await fetchClosures({ fetchImpl });
  assert.ok(!calls.some((u) => /drivetexas/i.test(u)));
  assert.equal(
    out.feeds.find((f) => f.id === 'drivetexas-conditions'),
    undefined,
  );
  assert.ok(out.feeds.filter((f) => f.ok).length >= 3);
});

function fakeValhalla({ direct, avoid, failAvoid = false }) {
  const requests = [];
  const trip = (t) => ({
    summary: { length: t.km, time: t.min * 60 },
    legs: [
      {
        shape: encode6(t.shape),
        maneuvers: [{ instruction: 'Go', length: t.km, street_names: t.via }],
      },
    ],
  });
  return {
    requests,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      // Standing-rule avoids are the test I-35 corridor points (32.7 and 32.8),
      // not a short heading-locked closure on a nearby segment.
      const locs = body.exclude_locations || [];
      const hasCorridor = (lat) =>
        locs.some(
          (e) =>
            e.heading != null &&
            Math.abs(e.lon + 97.32) < 0.001 &&
            Math.abs(e.lat - lat) < 0.001,
        );
      const avoiding = hasCorridor(32.7) && hasCorridor(32.8);
      if (avoiding && failAvoid)
        return new Response(
          JSON.stringify({ error: 'No path could be found' }),
          { status: 400 },
        );
      return new Response(
        JSON.stringify({ trip: trip(avoiding ? avoid : direct) }),
        { status: 200 },
      );
    },
  };
}

const I35 = [
  { lat: 32.6, lon: -97.32 },
  { lat: 32.9, lon: -97.32 },
];
const WEST = [
  { lat: 32.6, lon: -97.45 },
  { lat: 32.9, lon: -97.45 },
];
const corridors = {
  'burleson-haslet-avoid-i35': {
    points: [
      { lat: 32.7, lon: -97.32, heading: 0 },
      { lat: 32.8, lon: -97.32, heading: 0 },
    ],
  },
};

test('system-state router takes the slower route when a standing rule forbids the straight line', async () => {
  const v = fakeValhalla({
    direct: {
      km: 52.7,
      min: 31.3,
      via: ['I 35W North'],
      shape: [BURLESON, ...I35, HASLET],
    },
    avoid: {
      km: 75.1,
      min: 58.6,
      via: ['FM 731', 'I 820'],
      shape: [BURLESON, ...WEST, HASLET],
    },
  });
  const router = createSystemStateRouter({
    valhallaUrl: 'http://v',
    rules: validateRules(RULES),
    corridors,
    fetchImpl: v.fetchImpl,
  });
  const out = await router.route({
    from: BURLESON,
    to: HASLET,
    departAt: new Date('2026-11-25T23:00:00Z'),
    agentStamp: 'grizz-voice',
  });
  assert.equal(out.status, 'ok');
  assert.equal(out.chosen.label, 'standing-rules');
  assert.deepEqual(out.chosen.via, ['FM 731', 'I 820']);
  assert.match(out.say, /avoiding I-35/);
  assert.match(out.say, /via /);
  assert.match(out.say, /adds about 27 minutes/);
  assert.equal(out.ledger.agentStamp, 'grizz-voice');
  assert.equal(out.ledger.departLocal, 'wed 17:00 (America/Chicago)');
  assert.equal(v.requests[0].date_time.value, '2026-11-25T17:00');
  assert.ok(out.ledger.reasonCodes.includes('NO_HISTORICAL_TRAFFIC'));
});

test('system-state router refuses rather than breaking a hard rule', async () => {
  const v = fakeValhalla({
    direct: {
      km: 52.7,
      min: 31.3,
      via: ['I 35W North'],
      shape: [BURLESON, HASLET],
    },
    avoid: null,
    failAvoid: true,
  });
  const router = createSystemStateRouter({
    valhallaUrl: 'http://v',
    rules: validateRules(RULES),
    corridors,
    fetchImpl: v.fetchImpl,
  });
  const out = await router.route({ from: BURLESON, to: HASLET });
  assert.equal(out.status, 'no_route');
  assert.equal(out.chosen, null);
  assert.match(out.say, /that avoids I-35/);
});

test('soft rules and incidents on the route add penalty minutes and can flip the choice', async () => {
  const soft = {
    format: 'gmri.standing-avoid/1',
    rules: [
      {
        id: 'soft-35',
        reason: '35 backs up at rush hour',
        strength: 'soft',
        penalty_minutes: 30,
        applies: { when: { hours: ['15:00-19:00'] } },
        avoid: { points: [] },
      },
    ],
  };
  const v = fakeValhalla({
    direct: {
      km: 50,
      min: 30,
      via: ['I 35W'],
      shape: [BURLESON, ...I35, HASLET],
    },
    avoid: null,
  });
  const router = createSystemStateRouter({
    valhallaUrl: 'http://v',
    rules: validateRules(soft),
    corridors: { 'soft-35': corridors['burleson-haslet-avoid-i35'] },
    closures: async () => ({
      items: [
        {
          id: 'acc1',
          kind: 'incident',
          severity: 'major',
          lat: 32.75,
          lon: -97.32,
          text: 'Major Accident',
        },
      ],
      feeds: [],
    }),
    fetchImpl: v.fetchImpl,
  });
  const out = await router.route({
    from: BURLESON,
    to: HASLET,
    departAt: new Date('2026-11-25T23:00:00Z'),
  });
  assert.equal(out.chosen.penaltyMinutes, 45);
  assert.deepEqual(
    out.chosen.reasons.map((r) => r.rule || r.incident),
    ['soft-35', 'acc1'],
  );
  const offPeak = await router.route({
    from: BURLESON,
    to: HASLET,
    departAt: new Date('2026-11-25T16:00:00Z'),
  });
  assert.equal(offPeak.chosen.penaltyMinutes, 15); // 10:00 local: soft rule asleep, accident still there
});

test('hour envelope is 1.0 in published weekday peaks and lower at night and weekend', async () => {
  const { hourFactor, congestionPenalty, HOUR_FACTOR } =
    await import('./congestion.js');
  assert.equal(hourFactor({ day: 'Wednesday', hour: 17 }), 1);
  assert.equal(hourFactor({ day: 'wed', minutes: 17 * 60, hhmm: '17:00' }), 1);
  assert.equal(hourFactor({ day: 'Monday', hour: 7 }), 1);
  assert.ok(hourFactor({ day: 'Wednesday', hour: 2 }) < 0.2);
  assert.ok(hourFactor({ day: 'Saturday', hour: 17 }) < 0.5);
  assert.ok(hourFactor({ day: 'sat', minutes: 17 * 60 }) < 0.5);
  // localClock returns {day:'wed', minutes}, not {day:'Wednesday', hour}.
  assert.equal(hourFactor({ day: 'wed', minutes: 17 * 60, hhmm: '17:00' }), 1);
  assert.ok(hourFactor({ day: 'sat', minutes: 17 * 60, hhmm: '17:00' }) < 0.5);
  assert.equal(HOUR_FACTOR.weekday.length, 24);
  const model = {
    corridors: [
      {
        id: 't',
        name: 'North Fwy / IH 35W',
        tci: 2.28,
        points: [
          { lat: 32.7, lon: -97.32 },
          { lat: 32.8, lon: -97.32 },
        ],
      },
    ],
  };
  const on = congestionPenalty(
    [
      { lat: 32.72, lon: -97.32 },
      { lat: 32.78, lon: -97.32 },
    ],
    { day: 'Wednesday', hour: 17, hhmm: '17:00' },
    model,
  );
  const off = congestionPenalty(
    [
      { lat: 32.72, lon: -97.32 },
      { lat: 32.78, lon: -97.32 },
    ],
    { day: 'Wednesday', hour: 2, hhmm: '02:00' },
    model,
  );
  assert.ok(on.minutes > off.minutes, `${on.minutes} vs ${off.minutes}`);
  assert.ok(on.reasons[0].text.includes('IH 35W'));
  const miss = congestionPenalty(
    [
      { lat: 33.1, lon: -96.8 },
      { lat: 33.2, lon: -96.8 },
    ],
    { day: 'Wednesday', hour: 17, hhmm: '17:00' },
    model,
  );
  assert.equal(miss.minutes, 0);
});

test('only nearby full closures with geometry become heading-locked excludes; the rest are penalties', () => {
  const tomtom = normalizeTomTomIncidents(TOMTOM_DFW);
  const city = CITY_CLOSURES.items;
  const items = [...tomtom, ...city];
  const closed = items.filter(isHardFullClosure);
  assert.ok(
    closed.length > 100,
    `expected many fixture closures, got ${closed.length}`,
  );
  const unlocatedFull = city.find((c) => c.id.startsWith('cfw-clo-'));
  assert.equal(unlocatedFull.full, true);
  assert.equal(isHardFullClosure(unlocatedFull), false);

  const i35Shape = [BURLESON, ...I35, HASLET];
  const nearby = fullClosuresNearShapes(items, [i35Shape], CLOSURE_BUFFER_KM);
  assert.ok(nearby.some((c) => c.id === 'i35w-full-near'));
  assert.ok(!nearby.some((c) => c.id === 'dallas-full-far'));
  assert.ok(!nearby.some((c) => c.id === 'i35w-lane-partial'));
  assert.ok(!nearby.some((c) => c.id === 'cfw-acc-near'));
  assert.ok(
    nearby.length < closed.length / 4,
    `nearby ${nearby.length} should be a slice of ${closed.length}`,
  );
  const farDallas = fullClosuresNearShapes(
    items,
    [
      [
        { lat: 32.79, lon: -96.8 },
        { lat: 32.8, lon: -96.8 },
      ],
    ],
    CLOSURE_BUFFER_KM,
  );
  assert.ok(farDallas.some((c) => c.id === 'dallas-full-far'));
  assert.ok(!farDallas.some((c) => c.id === 'i35w-full-near'));

  const ex = excludesForFullClosures(nearby);
  assert.ok(ex.exclude_locations.length > 0);
  assert.ok(ex.exclude_locations.length < 400);
  assert.ok(
    ex.exclude_locations.every(
      (p) => typeof p.heading === 'number' && p.heading_tolerance === 20,
    ),
  );
  assert.ok(ex.exclude_polygons.length > 0);
  const polygonVerts = ex.exclude_polygons.reduce(
    (n, ring) => n + ring.length,
    0,
  );
  assert.ok(polygonVerts <= MAX_EXCLUDE_POLYGON_VERTICES, polygonVerts);
  assert.ok(
    ex.exclude_polygons.every(
      (ring) =>
        ring.length >= 5 &&
        Array.isArray(ring[0]) &&
        ring[0][0] === ring[ring.length - 1][0] &&
        ring[0][1] === ring[ring.length - 1][1],
    ),
  );
  // Metro-wide "closed" incidents must not all become excludes.
  const allEx = excludesForFullClosures(closed);
  assert.ok(allEx.exclude_locations.length > ex.exclude_locations.length);
});

test('router does not send metro-wide TomTom closures as Valhalla excludes', async () => {
  const tomtom = normalizeTomTomIncidents(TOMTOM_DFW);
  const items = [...tomtom, ...CITY_CLOSURES.items];
  const v = fakeValhalla({
    direct: {
      km: 52.7,
      min: 31.3,
      via: ['I 35W North'],
      shape: [BURLESON, ...I35, HASLET],
    },
    avoid: {
      km: 75.1,
      min: 58.6,
      via: ['Chisholm Trail Parkway', 'I 820'],
      shape: [BURLESON, ...WEST, HASLET],
    },
  });
  const router = createSystemStateRouter({
    valhallaUrl: 'http://v',
    rules: validateRules(RULES),
    corridors,
    vias: AVOID_VIAS,
    closures: async () => ({
      items,
      feeds: [
        { id: 'cfw-road-closures', ok: true, count: 1 },
        { id: 'tomtom-incidents', ok: true, count: tomtom.length },
      ],
    }),
    fetchImpl: v.fetchImpl,
  });
  const out = await router.route({
    from: BURLESON,
    to: HASLET,
    departAt: new Date('2026-11-25T08:00:00Z'),
    agentStamp: 'test',
  });
  assert.equal(out.status, 'ok');
  assert.equal(out.chosen.label, 'standing-rules');
  assert.ok(out.ledger.reasonCodes.includes('CLOSURES_SCOPED_TO_CANDIDATES'));
  assert.equal(out.ledger.closures.nearbyFull < 80, true);
  assert.ok(out.ledger.closures.excludedPoints < 400);
  assert.ok(out.ledger.closures.fullWithGeometry > 100);
  // Seed pass has no closure excludes; refine may add only nearby ones.
  const seed = v.requests[0];
  assert.equal((seed.exclude_locations || []).length, 0);
  const withClosures = v.requests.filter(
    (b) =>
      (b.exclude_polygons || []).length ||
      (b.exclude_locations || []).some(
        (e) => e.heading != null && Math.abs(e.lon + 97.32) >= 0.02,
      ),
  );
  // Standing-rules refine includes heading-locked I-35 points plus nearby closures.
  const refined = v.requests.find((b) => (b.exclude_polygons || []).length);
  assert.ok(refined, 'expected a refine request with closure polygons');
  assert.ok(refined.exclude_polygons.length < 80);
  void withClosures;
  // Partial lane closure and the accident on I-35 are penalties, not excludes.
  const stand = out.candidates.find(
    (c) => c.label === 'standing-rules' && !c.error,
  );
  assert.ok(stand);
  // The western avoid path is 0.13 deg west of I-35, so I-35 incidents should not be near it.
  const direct = out.candidates.find(
    (c) => c.label === 'unconstrained' && !c.error,
  );
  if (direct) {
    const penaltyIds = direct.reasons.map((r) => r.incident).filter(Boolean);
    assert.ok(
      penaltyIds.includes('i35w-lane-partial') ||
        penaltyIds.includes('cfw-acc-near'),
    );
    assert.ok(!penaltyIds.includes('i35w-full-near'));
    assert.ok(!penaltyIds.includes('dallas-full-far'));
  }
});

test('when a hard avoid has no path, try alternates and west vias before refusing', async () => {
  const requests = [];
  const trip = (t) => ({
    summary: { length: t.km, time: t.min * 60 },
    legs: [
      {
        shape: encode6(t.shape),
        maneuvers: [{ instruction: 'Go', length: t.km, street_names: t.via }],
      },
    ],
  });
  const west = {
    km: 80,
    min: 62,
    via: ['Chisholm Trail Parkway', 'Northwest Loop 820'],
    shape: [BURLESON, ...WEST, HASLET],
  };
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    const hasVia = (body.locations || []).some((l) => l.type === 'through');
    const hasAlts = Number(body.alternates) > 0;
    const locs = body.exclude_locations || [];
    const hasCorridor = (lat) =>
      locs.some(
        (e) =>
          e.heading != null &&
          Math.abs(e.lon + 97.32) < 0.001 &&
          Math.abs(e.lat - lat) < 0.001,
      );
    const avoiding = hasCorridor(32.7) && hasCorridor(32.8);
    if (avoiding && !hasVia && !hasAlts)
      return new Response(
        JSON.stringify({ error: 'No path could be found for input' }),
        { status: 400 },
      );
    if (avoiding && hasAlts && !hasVia)
      return new Response(
        JSON.stringify({ error: 'No path could be found for input' }),
        { status: 400 },
      );
    if (hasVia)
      return new Response(JSON.stringify({ trip: trip(west) }), {
        status: 200,
      });
    return new Response(
      JSON.stringify({
        trip: trip({
          km: 52.7,
          min: 31.3,
          via: ['I 35W North'],
          shape: [BURLESON, ...I35, HASLET],
        }),
      }),
      { status: 200 },
    );
  };
  const router = createSystemStateRouter({
    valhallaUrl: 'http://v',
    rules: validateRules(RULES),
    corridors,
    vias: AVOID_VIAS,
    fetchImpl,
  });
  const out = await router.route({ from: BURLESON, to: HASLET });
  assert.equal(out.status, 'ok');
  assert.match(out.chosen.label, /^via-/);
  assert.deepEqual(out.chosen.via, [
    'Chisholm Trail Parkway',
    'Northwest Loop 820',
  ]);
  assert.ok(out.ledger.reasonCodes.includes('VIA_FALLBACK'));
  assert.ok(requests.some((b) => Number(b.alternates) > 0));
  assert.ok(
    requests.some((b) => (b.locations || []).some((l) => l.type === 'through')),
  );
  const viaReq = requests.find((b) =>
    (b.locations || []).some((l) => l.type === 'through'),
  );
  assert.ok(
    AVOID_VIAS['burleson-haslet-avoid-i35'].some(
      (v) =>
        Math.abs(viaReq.locations[1].lat - v.lat) < 1e-6 &&
        Math.abs(viaReq.locations[1].lon - v.lon) < 1e-6,
    ),
  );
});

test('a successful seed avoid is kept if the refine pass fails on exclude_polygons', async () => {
  const requests = [];
  const trip = (t) => ({
    summary: { length: t.km, time: t.min * 60 },
    legs: [
      {
        shape: encode6(t.shape),
        maneuvers: [{ instruction: 'Go', length: t.km, street_names: t.via }],
      },
    ],
  });
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    if ((body.exclude_polygons || []).length)
      return new Response(
        JSON.stringify({
          error:
            'Exceeded maximum number of vertices for exclude_polygons: 100',
        }),
        { status: 400 },
      );
    const locs = body.exclude_locations || [];
    const hasCorridor = (lat) =>
      locs.some(
        (e) =>
          e.heading != null &&
          Math.abs(e.lon + 97.32) < 0.001 &&
          Math.abs(e.lat - lat) < 0.001,
      );
    const avoiding = hasCorridor(32.7) && hasCorridor(32.8);
    const shape = avoiding
      ? [BURLESON, ...WEST, HASLET]
      : [BURLESON, ...I35, HASLET];
    const via = avoiding ? ['Chisholm Trail Parkway'] : ['I 35W North'];
    return new Response(
      JSON.stringify({
        trip: trip({
          km: avoiding ? 75.1 : 52.7,
          min: avoiding ? 58.6 : 31.3,
          via,
          shape,
        }),
      }),
      { status: 200 },
    );
  };
  const router = createSystemStateRouter({
    valhallaUrl: 'http://v',
    rules: validateRules(RULES),
    corridors,
    vias: AVOID_VIAS,
    closures: async () => ({
      items: CITY_CLOSURES.items,
      feeds: [{ id: 'cfw-road-closures', ok: true, count: 1 }],
    }),
    fetchImpl,
  });
  const out = await router.route({ from: BURLESON, to: HASLET });
  assert.equal(out.status, 'ok');
  assert.equal(out.chosen.label, 'standing-rules');
  assert.deepEqual(out.chosen.via, ['Chisholm Trail Parkway']);
  assert.ok(requests.some((b) => (b.exclude_polygons || []).length));
});

test('mentionsAvoidedRoad flags I-35 names but not a western US 377', () => {
  const corridor = {
    names: [
      'I 35W TEXpress',
      'North Freeway',
      'South Freeway',
      'North Freeway Frontage Road',
    ],
    refs: ['I 35W', 'I 35W;US 377', 'US 377', 'US 287 Bus'],
  };
  assert.equal(mentionsAvoidedRoad(['I 35W North'], corridor), true);
  assert.equal(mentionsAvoidedRoad(['South Freeway'], corridor), true);
  assert.equal(
    mentionsAvoidedRoad(['US 377', 'Southwest Loop 820'], corridor),
    false,
  );
  assert.equal(
    mentionsAvoidedRoad(['Chisholm Trail Parkway', 'I 820'], corridor),
    false,
  );
  const hard = [{ id: 'burleson-haslet-avoid-i35', strength: 'hard' }];
  assert.equal(
    pathHonorsHardRules(
      { shape: [BURLESON, ...WEST, HASLET], via: ['FM 731'] },
      hard,
      corridors,
    ),
    true,
  );
  assert.equal(
    pathHonorsHardRules(
      { shape: [BURLESON, ...I35, HASLET], via: ['FM 731'] },
      hard,
      corridors,
    ),
    false,
  );
  assert.equal(
    pathHonorsHardRules(
      { shape: [BURLESON, ...WEST, HASLET], via: ['I 35W North'] },
      hard,
      corridors,
    ),
    false,
  );
});

test('router picks a faster I-35-free via over a slower standing-rules path', async () => {
  const requests = [];
  const trip = (t) => ({
    summary: { length: t.km, time: t.min * 60 },
    legs: [
      {
        shape: encode6(t.shape),
        maneuvers: [{ instruction: 'Go', length: t.km, street_names: t.via }],
      },
    ],
  });
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    const hasVia = (body.locations || []).some((l) => l.type === 'through');
    const sw =
      hasVia &&
      (body.locations || []).some(
        (l) =>
          l.type === 'through' &&
          Math.abs(l.lat - 32.68421) < 1e-4 &&
          Math.abs(l.lon + 97.41043) < 1e-4,
      );
    if (sw)
      return new Response(
        JSON.stringify({
          trip: trip({
            km: 72.6,
            min: 56.5,
            via: ['Chisholm Trail Parkway', 'I 820'],
            shape: [BURLESON, ...WEST, HASLET],
          }),
        }),
        { status: 200 },
      );
    const locs = body.exclude_locations || [];
    const hasCorridor = (lat) =>
      locs.some(
        (e) =>
          e.heading != null &&
          Math.abs(e.lon + 97.32) < 0.001 &&
          Math.abs(e.lat - lat) < 0.001,
      );
    const avoiding = hasCorridor(32.7) && hasCorridor(32.8);
    if (avoiding)
      return new Response(
        JSON.stringify({
          trip: trip({
            km: 75.1,
            min: 58.6,
            via: ['FM 731', 'US 377', 'I 820'],
            shape: [BURLESON, ...WEST, HASLET],
          }),
        }),
        { status: 200 },
      );
    return new Response(
      JSON.stringify({
        trip: trip({
          km: 52.7,
          min: 31.3,
          via: ['I 35W North'],
          shape: [BURLESON, ...I35, HASLET],
        }),
      }),
      { status: 200 },
    );
  };
  const router = createSystemStateRouter({
    valhallaUrl: 'http://v',
    rules: validateRules(RULES),
    corridors,
    vias: AVOID_VIAS,
    fetchImpl,
  });
  const out = await router.route({ from: BURLESON, to: HASLET });
  assert.equal(out.status, 'ok');
  assert.equal(out.chosen.label, 'via-sw-loop-820');
  assert.deepEqual(out.chosen.via, ['Chisholm Trail Parkway', 'I 820']);
  assert.equal(out.chosen.km, 72.6);
  assert.ok(out.ledger.reasonCodes.includes('VIA_CANDIDATES'));
  assert.ok(!out.ledger.reasonCodes.includes('VIA_FALLBACK'));
  const stand = out.candidates.find(
    (c) => c.label === 'standing-rules' && !c.error,
  );
  assert.ok(stand);
  assert.ok(stand.minutes > out.chosen.minutes);
});

test('a via that still uses I-35 is not eligible even with corridor excludes', async () => {
  const trip = (t) => ({
    summary: { length: t.km, time: t.min * 60 },
    legs: [
      {
        shape: encode6(t.shape),
        maneuvers: [{ instruction: 'Go', length: t.km, street_names: t.via }],
      },
    ],
  });
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    const hasVia = (body.locations || []).some((l) => l.type === 'through');
    const locs = body.exclude_locations || [];
    const hasCorridor = (lat) =>
      locs.some(
        (e) =>
          e.heading != null &&
          Math.abs(e.lon + 97.32) < 0.001 &&
          Math.abs(e.lat - lat) < 0.001,
      );
    const avoiding = hasCorridor(32.7) && hasCorridor(32.8);
    if (hasVia)
      return new Response(
        JSON.stringify({
          trip: trip({
            km: 70.9,
            min: 55.7,
            via: ['I 35W North', 'South Freeway', 'FM 1187'],
            shape: [BURLESON, { lat: 32.56, lon: -97.32 }, HASLET],
          }),
        }),
        { status: 200 },
      );
    if (avoiding)
      return new Response(
        JSON.stringify({
          trip: trip({
            km: 75.1,
            min: 58.6,
            via: ['FM 731', 'I 820'],
            shape: [BURLESON, ...WEST, HASLET],
          }),
        }),
        { status: 200 },
      );
    return new Response(
      JSON.stringify({
        trip: trip({
          km: 52.7,
          min: 31.3,
          via: ['I 35W North'],
          shape: [BURLESON, ...I35, HASLET],
        }),
      }),
      { status: 200 },
    );
  };
  const router = createSystemStateRouter({
    valhallaUrl: 'http://v',
    rules: validateRules(RULES),
    corridors,
    vias: AVOID_VIAS,
    fetchImpl,
  });
  const out = await router.route({ from: BURLESON, to: HASLET });
  assert.equal(out.status, 'ok');
  assert.equal(out.chosen.label, 'standing-rules');
  assert.deepEqual(out.chosen.via, ['FM 731', 'I 820']);
  const sneaks = out.candidates.filter(
    (c) => c.label.startsWith('via-') && !c.error,
  );
  assert.ok(sneaks.length);
  assert.ok(sneaks.every((c) => c.honorsHard === false));
});
