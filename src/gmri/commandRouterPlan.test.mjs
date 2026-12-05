import assert from 'node:assert/strict';
import test from 'node:test';
import { createCommandRouter, phraseRouteFromHere } from './commandRouter.js';

const snaps = {
  'Sundon Square': {
    canonical: 'Sundance Square',
    lat: 32.7548,
    lon: -97.3314,
  },
  Burleson: { canonical: 'Burleson', lat: 32.542, lon: -97.321 },
  Haslett: { canonical: 'Haslet', lat: 32.974, lon: -97.348 },
};

test('plan snaps spoken place names to the DFW gazetteer without touching the map', async () => {
  const ran = [];
  const router = createCommandRouter({
    runAction: async (n, a) => (ran.push([n, a]), { ok: true }),
    snapPlace: async (t) => snaps[t] || null,
  });
  const p = await router.plan('Hey Atlas, show me Sundon Square');
  assert.equal(p.parsed.args.query, 'Sundance Square');
  assert.equal(p.heard.query, 'Sundon Square');
  assert.deepEqual(ran, []);
  const r = await router.execute(p, 'Hey Atlas, show me Sundon Square');
  assert.equal(r.status, 'done');
  assert.deepEqual(ran, [
    ['fly_to_location', { query: 'Sundance Square', viewMode: 'close' }],
  ]);
});

test('route plans come from the system-state router and draw by coordinates', async () => {
  const ran = [];
  const shape = Array.from({ length: 40 }, (_, i) => ({
    lat: 32.54 + i * 0.011,
    lon: -97.32 - (i % 5) * 0.01,
  }));
  const router = createCommandRouter({
    runAction: async (n, a) => (ran.push([n, a]), { ok: true }),
    snapPlace: async (t) => snaps[t] || null,
    routePlanner: {
      route: async (q) => {
        assert.equal(q.from.name, 'Burleson');
        assert.equal(q.to.name, 'Haslet');
        return {
          status: 'ok',
          say: 'Route Burleson to Haslet: 75 kilometers. Avoid 35.',
          chosen: { shape },
          ledger: { chosen: 'standing-rules' },
        };
      },
    },
  });
  const p = await router.plan('route from Burleson to Haslett');
  assert.equal(
    p.readBack,
    'Route Burleson to Haslet: 75 kilometers. Avoid 35.',
  );
  const pts = p.parsed.args.annotations[0].points;
  assert.equal(pts.length, 12);
  assert.ok(pts.every((x) => typeof x.latitude === 'number'));
  const r = await router.execute(p, 'route from Burleson to Haslett');
  assert.equal(r.ledger.chosen, 'standing-rules');
  assert.equal(ran[0][0], 'annotate_map');
});

test('a hard-rule refusal is spoken and nothing is drawn', async () => {
  const ran = [];
  const router = createCommandRouter({
    runAction: async (n) => (ran.push(n), { ok: true }),
    routePlanner: {
      route: async () => ({
        status: 'no_route',
        say: 'No route that keeps your rule.',
      }),
    },
  });
  const r = await router.handle('route from Burleson to Haslet');
  assert.equal(r.status, 'refused');
  assert.equal(r.say, 'No route that keeps your rule.');
  assert.deepEqual(ran, []);
});

test('without planner or snapper, the typed path behaves as before', async () => {
  const ran = [];
  const router = createCommandRouter({
    runAction: async (n, a) => (ran.push([n, a]), { ok: true }),
  });
  const r = await router.handle(
    'route from Sundance Square to Fort Worth Stockyards',
  );
  assert.equal(r.status, 'done');
  assert.deepEqual(ran[0][1].annotations[0].points, [
    { target: 'Sundance Square' },
    { target: 'Fort Worth Stockyards' },
  ]);
});

test('a failing snapper or planner never blocks a command', async () => {
  const router = createCommandRouter({
    runAction: async () => ({ ok: true }),
    snapPlace: async () => {
      throw new Error('asr down');
    },
    routePlanner: {
      route: async () => {
        throw new Error('route down');
      },
    },
  });
  assert.equal((await router.handle('show me Haslet')).status, 'done');
  assert.equal(
    (await router.handle('route from Burleson to Haslet')).status,
    'done',
  );
});

test('wake word is Hey Atlas; only observed mishearings are accepted', async () => {
  const { hasWakeWord } = await import('./commandGrammar.js');
  for (const t of [
    'Hey Atlas, show Dallas',
    'Hay Atlas, show me Haslet',
    'Okay Atlas, show Plano',
    'Hi Atlas.',
    'Atlas, show earthquakes',
    'Hey kvas, show me Haslet',
  ])
    assert.equal(hasWakeWord(t), true, t);
  for (const t of [
    'Show me Dallas.',
    'kvas show earthquakes',
    'Jiv show earthquakes',
    'Hey GEV, show Dallas',
    'Yes.',
    'Cancel',
  ])
    assert.equal(hasWakeWord(t), false, t);
});

test('route to X uses the device position as origin and does not ask', async () => {
  const asked = [];
  const shape = Array.from({ length: 20 }, (_, i) => ({
    lat: 32.75 + i * 0.01,
    lon: -97.33,
  }));
  const router = createCommandRouter({
    runAction: async () => ({ ok: true }),
    getLocation: async () => {
      asked.push('gps');
      return { lat: 32.75, lon: -97.33, source: 'gps' };
    },
    snapPlace: async (t) =>
      t === 'Haslet'
        ? { canonical: 'Haslet', lat: 32.974, lon: -97.348 }
        : null,
    routePlanner: {
      route: async (q) => {
        asked.push(q);
        assert.equal(q.from.lat, 32.75);
        assert.equal(q.from.lon, -97.33);
        assert.equal(q.from.name, 'your location');
        assert.equal(q.to.name, 'Haslet');
        return {
          status: 'ok',
          say: 'Route your location to Haslet: 41 kilometers, about 35 minutes via Loop 820. Avoid I-35.',
          chosen: { shape },
          ledger: { chosen: 'standing-rules' },
        };
      },
    },
  });
  const p = await router.plan('Hey Atlas, route to Haslet');
  assert.equal(p.parsed.ok, true);
  assert.equal(p.parsed.action, 'annotate_map');
  assert.equal(p.parsed.args.annotations[0].here, true);
  assert.equal(
    p.readBack,
    'Route to Haslet from your location: 41 kilometers, about 35 minutes via Loop 820. Avoid I-35.',
  );
  assert.equal(asked[0], 'gps');
  assert.equal(asked[1].from.name, 'your location');
});

test('route to X asks for an origin only when location is denied or unavailable, and says why', async () => {
  const denied = createCommandRouter({
    runAction: async () => ({ ok: true }),
    getLocation: async () => ({ error: 'denied' }),
  });
  const d = await denied.handle('route to Haslet');
  assert.equal(d.status, 'clarify');
  assert.equal(d.need, 'origin');
  assert.match(d.say, /permission was denied/);
  assert.match(d.say, /Route to Haslet from where\?/);

  const timeout = await createCommandRouter({
    runAction: async () => ({ ok: true }),
    getLocation: async () => ({ error: 'timeout' }),
  }).handle('route to Haslet');
  assert.match(timeout.say, /in time/);

  const missing = await createCommandRouter({
    runAction: async () => ({ ok: true }),
  }).handle('route to Haslet');
  assert.equal(missing.status, 'clarify');
  assert.match(missing.say, /couldn't get your location/);
  assert.match(missing.say, /Route to Haslet from where\?/);
});

test('an explicit from-to route does not replace the origin with the device position', async () => {
  let fromName;
  const router = createCommandRouter({
    runAction: async () => ({ ok: true }),
    getLocation: async () => ({ lat: 32.75, lon: -97.33, source: 'gps' }),
    snapPlace: async (t) => snaps[t] || null,
    routePlanner: {
      route: async (q) => {
        fromName = q.from.name;
        return {
          status: 'ok',
          say: 'Route Burleson to Haslet: 75 kilometers. Avoid 35.',
          chosen: {
            shape: [
              { lat: 32.54, lon: -97.32 },
              { lat: 32.97, lon: -97.35 },
            ],
          },
        };
      },
    },
  });
  const p = await router.plan('route from Burleson to Haslett');
  assert.equal(fromName, 'Burleson');
  assert.match(p.readBack, /Route Burleson to Haslet/);
  assert.equal(/your location/.test(p.readBack), false);
});

test('phraseRouteFromHere reorders a planner sentence around the device origin', () => {
  assert.equal(
    phraseRouteFromHere(
      'Route your location to Haslet: 41 kilometers, about 35 minutes. Avoid I-35.',
      'Haslet',
    ),
    'Route to Haslet from your location: 41 kilometers, about 35 minutes. Avoid I-35.',
  );
});

test("take me to Cook Children's uses GPS origin, snaps the main campus, and keeps maneuvers for guidance", async () => {
  const ran = [];
  const shape = [
    { lat: 32.542, lon: -97.321 },
    { lat: 32.65, lon: -97.33 },
    { lat: 32.73648, lon: -97.3408 },
  ];
  const maneuvers = [
    { instruction: 'Drive north.', begin_shape_index: 0, km: 20 },
    {
      instruction: 'Turn right onto 7th Avenue.',
      begin_shape_index: 2,
      km: 0.4,
    },
  ];
  const router = createCommandRouter({
    runAction: async (n, a) => (ran.push([n, a]), { ok: true }),
    getLocation: async () => ({ lat: 32.542, lon: -97.321, source: 'gps' }),
    snapPlace: async (text) => {
      if (/cook/i.test(text))
        return {
          canonical: "Cook Children's Medical Center",
          lat: 32.73648,
          lon: -97.3408,
        };
      return null;
    },
    routePlanner: {
      route: async (q) => {
        assert.equal(q.from.name, 'your location');
        assert.equal(q.to.name, "Cook Children's Medical Center");
        assert.equal(q.to.lat, 32.73648);
        return {
          status: 'ok',
          say: "Route your location to Cook Children's Medical Center: 30 kilometers, about 28 minutes.",
          chosen: { shape, maneuvers, km: 30, minutes: 28 },
          ledger: { rulesApplied: [], closures: { inForce: 0, unlocated: 0 } },
        };
      },
    },
  });
  const p = await router.plan("Hey Atlas, take me to Cook Children's");
  assert.equal(p.parsed.ok, true);
  assert.equal(p.parsed.action, 'annotate_map');
  assert.equal(p.parsed.args.annotations[0].here, true);
  assert.match(p.readBack, /Route to Cook Children's Medical Center from your location/);
  assert.equal(p.guidance.to.name, "Cook Children's Medical Center");
  assert.equal(p.guidance.maneuvers.length, 2);
  assert.equal(p.guidance.shape.length, 3);
  const r = await router.execute(p, "Hey Atlas, take me to Cook Children's");
  assert.equal(r.status, 'done');
  assert.equal(r.guidance.shape.length, 3);
  assert.equal(ran[0][0], 'annotate_map');
});

test('snap strips a wrong state suffix before looking up the place', async () => {
  const seen = [];
  const router = createCommandRouter({
    runAction: async () => ({}),
    getLocation: async () => ({ lat: 32.542, lon: -97.321, source: 'gps' }),
    snapPlace: async (q) => {
      seen.push(q);
      if (/^fort worth$/i.test(String(q).trim())) {
        return { canonical: 'Fort Worth', lat: 32.7555, lon: -97.3308 };
      }
      return null;
    },
    routePlanner: {
      route: async (q) => {
        assert.equal(q.to.name, 'Fort Worth');
        return {
          status: 'ok',
          say: 'Route your location to Fort Worth: 20 kilometers.',
          chosen: {
            shape: [
              { lat: 32.542, lon: -97.321 },
              { lat: 32.7555, lon: -97.3308 },
            ],
            km: 20,
            minutes: 25,
          },
          ledger: { rulesApplied: [], closures: { inForce: 0, unlocated: 0 } },
        };
      },
    },
  });
  const p = await router.plan('Take me to Fort Worth, Maine');
  assert.equal(p.parsed.ok, true);
  assert.equal(p.parsed.action, 'annotate_map');
  assert.match(p.readBack, /Fort Worth/);
  assert.ok(seen.includes('Fort Worth, Maine'));
  assert.ok(seen.some((q) => /^fort worth$/i.test(String(q).trim())));
});
