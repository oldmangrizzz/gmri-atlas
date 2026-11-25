import assert from 'node:assert/strict';
import test from 'node:test';
import { createCommandRouter } from './commandRouter.js';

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
  const p = await router.plan('Hey Jev, show me Sundon Square');
  assert.equal(p.parsed.args.query, 'Sundance Square');
  assert.equal(p.heard.query, 'Sundon Square');
  assert.deepEqual(ran, []);
  const r = await router.execute(p, 'Hey Jev, show me Sundon Square');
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

test('wake word: loose ASR spellings only after hey/ok; bare commands never wake', async () => {
  const { hasWakeWord } = await import('./commandGrammar.js');
  for (const t of [
    'Hey GEV, show Dallas',
    'Hv route from Burleson to Haslet',
    'Hey Jiv, show earthquakes',
    'Hev Route from Burleson to Haslet.',
    'Heyev route from Burleson to Haslet.',
    'Hey Jeff, show me Sundance Square',
    'Atlas, show Plano',
    'GEV show Plano',
  ])
    assert.equal(hasWakeWord(t), true, t);
  for (const t of [
    'Show me Dallas.',
    'Jiv show earthquakes',
    'Jeb route home',
    'Yes.',
    'Cancel',
  ])
    assert.equal(hasWakeWord(t), false, t);
});
