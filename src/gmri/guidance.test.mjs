import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createGuidance,
  haversineM,
  isOffRoute,
  locateOnRoute,
  nextManeuver,
  phraseDistance,
  phraseUpcoming,
} from './guidance.js';

const shape = [
  { lat: 32.54, lon: -97.32 },
  { lat: 32.60, lon: -97.32 },
  { lat: 32.70, lon: -97.33 },
  { lat: 32.73648, lon: -97.3408 },
];

test('locateOnRoute finds a point on the line and flags a far fix as off route', () => {
  const on = locateOnRoute(shape, { lat: 32.60, lon: -97.3201 });
  assert.ok(on.distM < 20);
  assert.ok(on.alongM > 0);
  const off = locateOnRoute(shape, { lat: 32.60, lon: -97.33 });
  assert.equal(isOffRoute(off, 80), true);
});

test('nextManeuver is the upcoming indexed turn, not a past one', () => {
  const maneuvers = [
    { instruction: 'Drive north.', begin_shape_index: 0 },
    { instruction: 'Turn right onto 7th Avenue.', begin_shape_index: 2 },
    { instruction: 'You have arrived.', begin_shape_index: 3 },
  ];
  const loc = locateOnRoute(shape, { lat: 32.62, lon: -97.32 });
  const nxt = nextManeuver(shape, maneuvers, loc);
  assert.equal(nxt.maneuver.instruction, 'Turn right onto 7th Avenue.');
  assert.ok(nxt.distM > 1000);
});

test('phraseDistance uses miles and feet, and upcoming speech names the turn', () => {
  assert.equal(phraseDistance(10), 'Now');
  assert.equal(phraseDistance(800), 'In a half mile');
  assert.equal(phraseDistance(1609), 'In 1 mile');
  assert.match(phraseDistance(120), /feet/);
  assert.equal(
    phraseUpcoming({ instruction: 'Turn right onto 7th Avenue.' }, 800),
    'In a half mile, turn right onto 7th Avenue.',
  );
  assert.equal(
    phraseUpcoming({ instruction: 'Turn right onto 7th Avenue.' }, 20),
    'Turn right onto 7th Avenue.',
  );
});

test('guidance speaks the next turn once, reroutes when off the line, and stops at the destination', async () => {
  const said = [];
  const updates = [];
  const reroutes = [];
  let watchCb = null;
  const g = createGuidance({
    watchPosition: (ok) => {
      watchCb = ok;
      return 7;
    },
    clearWatch: () => {},
    speak: async (t) => said.push(t),
    reroute: async (p) => {
      reroutes.push(p);
      return {
        shape: [
          { lat: p.lat, lon: p.lon },
          { lat: 32.73648, lon: -97.3408 },
        ],
        maneuvers: [
          { instruction: 'Continue to Cook Children\'s.', begin_shape_index: 1 },
        ],
        to: { lat: 32.73648, lon: -97.3408 },
      };
    },
    onUpdate: (u) => updates.push(u.kind),
    now: (() => {
      let t = 1_000_000;
      return () => {
        t += 30_000;
        return t;
      };
    })(),
  });
  g.start({
    shape,
    maneuvers: [
      { instruction: 'Turn right onto 7th Avenue.', begin_shape_index: 2 },
    ],
    to: { lat: 32.73648, lon: -97.3408 },
  });
  // Mid-route, approaching the turn (~the 32.70 vertex is the turn).
  await g._onFix({ latitude: 32.69, longitude: -97.329, accuracy: 10 });
  assert.ok(said.some((s) => /7th Avenue/.test(s)));
  const n = said.length;
  await g._onFix({ latitude: 32.69, longitude: -97.329, accuracy: 10 });
  assert.equal(said.length, n, 'same band must not be repeated');

  await g._onFix({ latitude: 32.70, longitude: -97.36, accuracy: 10 });
  assert.ok(reroutes.length >= 1);
  assert.equal(said.includes('Rerouting.'), true);
  assert.ok(updates.includes('rerouted') || updates.includes('off_route'));

  await g._onFix({ latitude: 32.73648, longitude: -97.3408, accuracy: 8 });
  assert.equal(said.at(-1), "You've arrived.");
  assert.ok(haversineM(shape[0], shape.at(-1)) > 1000);
});
