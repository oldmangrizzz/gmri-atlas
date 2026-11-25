import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import {
  MAGNITUDE_FALLBACK_MINUTES,
  bboxAreaKm2,
  bboxAround,
  bboxQuery,
  dailyBudgetLimit,
  DFW_CORE_BBOX,
  flowCacheKey,
  flowPenaltyAlong,
  incidentPenaltyMinutes,
  isOverBudget,
  MAX_BBOX_KM2,
  nearRoute,
  normalizeBudget,
  normalizeTomTomIncidents,
  parseFlowSegment,
  samplePointsAlong,
  utcDayKey,
  createTomTomLiveTraffic,
} from './tomtomTraffic.js';
import { createSystemStateRouter } from './systemStateRouter.js';

const FIXTURE = new URL(
  './fixtures/tomtom-incidents-dfw.json',
  import.meta.url,
);
const FLOW_FIXTURE = JSON.parse(
  readFileSync(
    new URL('./fixtures/tomtom-flow-segment.json', import.meta.url),
    'utf8',
  ),
);

const SAMPLE = {
  incidents: [
    {
      type: 'Feature',
      geometry: {
        type: 'LineString',
        coordinates: [
          [-97.32, 32.74],
          [-97.32, 32.76],
        ],
      },
      properties: {
        id: 'acc-delay',
        iconCategory: 1,
        magnitudeOfDelay: 3,
        events: [{ description: 'Accident', code: 201 }],
        from: 'I-35W',
        to: 'I-30',
        length: 400,
        delay: 480,
        roadNumbers: ['I-35W'],
        startTime: '2026-11-25T00:00:00Z',
      },
    },
    {
      type: 'Feature',
      geometry: {
        type: 'LineString',
        coordinates: [
          [-97.1, 32.8],
          [-97.09, 32.8],
        ],
      },
      properties: {
        id: 'closed-road',
        iconCategory: 8,
        magnitudeOfDelay: 4,
        events: [{ description: 'Road closed', code: 401 }],
        roadNumbers: ['SH-183'],
      },
    },
    {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [-97.2, 32.7] },
      properties: {
        id: 'minor-nodelay',
        iconCategory: 6,
        magnitudeOfDelay: 1,
        events: [{ description: 'Slow traffic', code: 101 }],
      },
    },
  ],
};

test('DFW core bbox stays under the Incident Details area cap', () => {
  const area = bboxAreaKm2(DFW_CORE_BBOX);
  assert.ok(area > 1000 && area <= MAX_BBOX_KM2, String(area));
  assert.equal(bboxQuery(DFW_CORE_BBOX), '-97.55,32.45,-96.6,33.05');
});

test('bboxAround pads a route and shrinks if the area would exceed the cap', () => {
  const small = bboxAround(
    [
      { lat: 32.54, lon: -97.32 },
      { lat: 32.97, lon: -97.35 },
    ],
    0.15,
  );
  assert.ok(bboxAreaKm2(small) < 5000);
  const huge = bboxAround(
    [
      { lat: 25, lon: -106 },
      { lat: 36, lon: -93 },
    ],
    2,
  );
  assert.ok(bboxAreaKm2(huge) <= MAX_BBOX_KM2 + 1e-6);
});

test('normalizeTomTomIncidents uses delay seconds, flags closures, keeps a line', () => {
  const items = normalizeTomTomIncidents(SAMPLE);
  assert.equal(items.length, 3);
  const acc = items.find((i) => i.id === 'tomtom-acc-delay');
  assert.equal(acc.kind, 'incident');
  assert.equal(acc.severity, 'major');
  assert.equal(acc.delaySeconds, 480);
  assert.equal(incidentPenaltyMinutes(acc), 8);
  assert.equal(acc.line.length, 2);
  assert.equal(acc.needsGeocode, false);
  const closed = items.find((i) => i.id === 'tomtom-closed-road');
  assert.equal(closed.kind, 'closure');
  assert.equal(closed.full, true);
  assert.equal(closed.delaySeconds, null);
  const minor = items.find((i) => i.id === 'tomtom-minor-nodelay');
  assert.equal(incidentPenaltyMinutes(minor), MAGNITUDE_FALLBACK_MINUTES.minor);
  const shape = [
    { lat: 32.73, lon: -97.32 },
    { lat: 32.77, lon: -97.32 },
  ];
  assert.equal(nearRoute(acc, shape, 0.15), true);
  assert.equal(nearRoute(closed, shape, 0.15), false);
});

test('captured DFW Incident Details fixture normalizes and contains no key material', () => {
  if (!existsSync(FIXTURE)) {
    assert.ok(true, 'fixture not captured yet');
    return;
  }
  const raw = readFileSync(FIXTURE, 'utf8');
  assert.equal(/key=|TOMTOM_API_KEY/i.test(raw), false);
  const payload = JSON.parse(raw);
  assert.ok(Array.isArray(payload.incidents));
  const items = normalizeTomTomIncidents(payload);
  assert.ok(items.length >= 1);
  assert.ok(items.every((i) => i.source === 'tomtom-incidents' && i.id));
  assert.ok(items.some((i) => i.line.length || typeof i.lat === 'number'));
});

test('flow penalty uses live speeds and falls back to zero when samples miss', () => {
  const seg = parseFlowSegment(FLOW_FIXTURE);
  assert.equal(seg.currentSpeed, 42);
  assert.equal(seg.freeFlowSpeed, 88);
  const a = { lat: 32.75, lon: -97.32 };
  const b = { lat: 32.77, lon: -97.32 };
  const map = new Map([[flowCacheKey(a), seg]]);
  const on = flowPenaltyAlong([a, b], map);
  assert.equal(on.ok, true);
  assert.ok(on.minutes > 0);
  const miss = flowPenaltyAlong(
    [
      { lat: 33.1, lon: -96.8 },
      { lat: 33.2, lon: -96.8 },
    ],
    map,
  );
  assert.equal(miss.ok, false);
  assert.equal(miss.minutes, 0);
});

test('samplePointsAlong keeps the ends and steps along the line', () => {
  const line = [];
  for (let i = 0; i <= 20; i++) line.push({ lat: 32.5 + i * 0.02, lon: -97.3 });
  const pts = samplePointsAlong(line, { maxPoints: 8, minStepKm: 2 });
  assert.equal(pts[0], line[0]);
  assert.equal(pts[pts.length - 1], line[line.length - 1]);
  assert.ok(pts.length <= 8);
});

test('daily budget helpers follow the tile-proxy pattern', () => {
  assert.equal(dailyBudgetLimit({}), 6000);
  assert.equal(dailyBudgetLimit({ TOMTOM_DAILY_TILE_BUDGET: '100' }), 100);
  assert.equal(utcDayKey(Date.parse('2026-11-25T06:00:00Z')), '2026-11-25');
  const rolled = normalizeBudget(
    { date: '2026-11-24', count: 99 },
    '2026-11-25',
  );
  assert.deepEqual(rolled, { date: '2026-11-25', count: 0 });
  assert.equal(isOverBudget({ count: 100 }, 100), true);
  assert.equal(isOverBudget({ count: 99 }, 100), false);
});

test('live client counts upstream attempts, caches, and never returns the key', async () => {
  const FAKE = 'test-tomtom-key';
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    assert.ok(url.includes(FAKE));
    if (url.includes('incidentDetails')) {
      return new Response(JSON.stringify(SAMPLE), { status: 200 });
    }
    if (url.includes('flowSegmentData')) {
      return new Response(JSON.stringify(FLOW_FIXTURE), { status: 200 });
    }
    return new Response('nope', { status: 404 });
  };
  const traffic = createTomTomLiveTraffic({
    apiKey: FAKE,
    fetchImpl,
    env: { TOMTOM_DAILY_TILE_BUDGET: '5' },
    now: () => Date.parse('2026-11-25T18:00:00Z'),
    ttlMs: 60_000,
  });
  const st = await traffic.status();
  assert.deepEqual(st, {
    hasKey: true,
    dailyCount: 0,
    budget: 5,
    date: '2026-11-25',
  });
  assert.equal(JSON.stringify(st).includes(FAKE), false);

  const first = await traffic.incidents({
    from: { lat: 32.54, lon: -97.32 },
    to: { lat: 32.97, lon: -97.35 },
  });
  assert.equal(first.feeds[0].ok, true);
  assert.equal(first.items.length, 3);
  assert.equal(JSON.stringify(first).includes(FAKE), false);
  const second = await traffic.incidents({
    from: { lat: 32.54, lon: -97.32 },
    to: { lat: 32.97, lon: -97.35 },
  });
  assert.equal(second.cached, true);
  assert.equal(calls.filter((u) => u.includes('incidentDetails')).length, 1);

  const shape = [
    { lat: 32.75, lon: -97.32 },
    { lat: 32.77, lon: -97.32 },
  ];
  const flow = await traffic.flowAlong(shape);
  assert.equal(flow.ok, true);
  assert.ok(flow.minutes > 0);
  assert.equal(JSON.stringify(flow).includes(FAKE), false);

  const after = await traffic.status();
  assert.ok(after.dailyCount >= 2);
  assert.equal(JSON.stringify(after).includes(FAKE), false);
});

test('no key and over-budget leave live traffic unavailable for historical fallback', async () => {
  const none = createTomTomLiveTraffic({
    apiKey: '   ',
    fetchImpl: async () => {
      throw new Error('should not fetch');
    },
  });
  const skipped = await none.incidents({
    from: { lat: 32.7, lon: -97.3 },
    to: { lat: 32.8, lon: -97.3 },
  });
  assert.equal(skipped.feeds[0].error, 'no_key');
  assert.equal((await none.status()).hasKey, false);

  let fetches = 0;
  const tight = createTomTomLiveTraffic({
    apiKey: 'test-tomtom-key',
    fetchImpl: async () => {
      fetches += 1;
      return new Response(JSON.stringify(SAMPLE), { status: 200 });
    },
    env: { TOMTOM_DAILY_TILE_BUDGET: '1' },
    now: () => Date.parse('2026-11-25T18:00:00Z'),
    ttlMs: 1,
  });
  const a = await tight.incidents({
    from: { lat: 32.7, lon: -97.3 },
    to: { lat: 32.8, lon: -97.3 },
  });
  assert.equal(a.feeds[0].ok, true);
  // Different bbox so the first cache entry does not apply; budget is spent.
  const b = await tight.incidents({
    from: { lat: 32.71, lon: -97.31 },
    to: { lat: 32.81, lon: -97.31 },
  });
  assert.equal(b.feeds[0].error, 'budget');
  assert.equal(fetches, 1);
});

test('route chooser uses TomTom delay minutes and live flow instead of the 15/5 fallback', async () => {
  const from = { lat: 32.54, lon: -97.32, name: 'Burleson' };
  const to = { lat: 32.97, lon: -97.35, name: 'Haslet' };
  const shape = [from, { lat: 32.75, lon: -97.32 }, to];
  const encode6 = (points) => {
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
      s += String.fromCharCode(v + 63);
      return s;
    };
    for (const p of points) {
      const lat = Math.round(p.lat * 1e6);
      const lon = Math.round(p.lon * 1e6);
      out += enc(lat - pLat);
      out += enc(lon - pLon);
      pLat = lat;
      pLon = lon;
    }
    return out;
  };
  const fetchEnc = async () => ({
    ok: true,
    json: async () => ({
      trip: {
        summary: { length: 50, time: 30 * 60 },
        legs: [
          {
            shape: encode6(shape),
            maneuvers: [
              { instruction: 'Drive', length: 50, street_names: ['I 35W'] },
            ],
          },
        ],
      },
    }),
  });
  const liveTraffic = {
    incidents: async () => ({
      items: normalizeTomTomIncidents(SAMPLE).filter(
        (i) => i.id === 'tomtom-acc-delay',
      ),
      feeds: [{ id: 'tomtom-incidents', ok: true, count: 1 }],
    }),
    flowAlong: async () => ({
      ok: true,
      minutes: 12,
      reasons: [
        {
          liveFlow: true,
          minutes: 12,
          text: 'Live traffic adds about 12 minutes',
        },
      ],
      feeds: [{ id: 'tomtom-flow', ok: true, count: 3 }],
    }),
  };
  const router = createSystemStateRouter({
    valhallaUrl: 'http://v',
    fetchImpl: fetchEnc,
    liveTraffic,
    congestion: {
      corridors: [
        {
          id: 't',
          name: 'IH 35W',
          tci: 2.5,
          points: [
            { lat: 32.7, lon: -97.32 },
            { lat: 32.8, lon: -97.32 },
          ],
        },
      ],
    },
  });
  const out = await router.route({
    from,
    to,
    departAt: new Date('2026-11-25T23:00:00Z'),
  });
  assert.equal(out.status, 'ok');
  assert.equal(out.chosen.liveFlow, true);
  // 8 minutes from delay=480s, plus 12 from live flow, no historical TCI on top.
  assert.equal(out.chosen.penaltyMinutes, 20);
  assert.ok(out.ledger.reasonCodes.includes('LIVE_TOMTOM_FLOW'));
  assert.ok(out.ledger.reasonCodes.includes('LIVE_TOMTOM_INCIDENTS'));
  assert.ok(!out.ledger.reasonCodes.includes('CONGESTION_TCI_ENVELOPE'));
  assert.match(out.ledger.timeModel, /live TomTom Traffic Flow/i);
});

test('historical TCI envelope is the congestion baseline when live flow is down', async () => {
  const from = { lat: 32.72, lon: -97.32, name: 'A' };
  const to = { lat: 32.78, lon: -97.32, name: 'B' };
  const encode6 = (points) => {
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
      s += String.fromCharCode(v + 63);
      return s;
    };
    for (const p of points) {
      const lat = Math.round(p.lat * 1e6);
      const lon = Math.round(p.lon * 1e6);
      out += enc(lat - pLat);
      out += enc(lon - pLon);
      pLat = lat;
      pLon = lon;
    }
    return out;
  };
  const shape = [from, to];
  const router = createSystemStateRouter({
    valhallaUrl: 'http://v',
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        trip: {
          summary: { length: 10, time: 10 * 60 },
          legs: [
            {
              shape: encode6(shape),
              maneuvers: [
                { instruction: 'Drive', length: 10, street_names: ['I 35W'] },
              ],
            },
          ],
        },
      }),
    }),
    liveTraffic: {
      incidents: async () => ({
        items: [],
        feeds: [
          { id: 'tomtom-incidents', ok: false, error: 'upstream', count: 0 },
        ],
      }),
      flowAlong: async () => ({
        ok: false,
        minutes: 0,
        reasons: [],
        feeds: [{ id: 'tomtom-flow', ok: false, error: 'upstream', count: 0 }],
      }),
    },
    congestion: {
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
    },
  });
  const out = await router.route({
    from,
    to,
    departAt: new Date('2026-11-25T23:00:00Z'),
  });
  assert.equal(out.chosen.liveFlow, false);
  assert.ok(out.chosen.congestionMinutes > 0);
  assert.ok(out.ledger.reasonCodes.includes('CONGESTION_TCI_ENVELOPE'));
  assert.ok(out.ledger.reasonCodes.includes('FEED_UNAVAILABLE:tomtom-flow'));
});
