import assert from 'node:assert/strict';
import test from 'node:test';
import {
  congestionSummary,
  createMapboxLiveTraffic,
  crossCheck,
  mapboxDelayReason,
  matchCandidateToGeometry,
  parseDrivingTraffic,
} from './mapboxTraffic.js';

const TOKEN = 'pk.test-mapbox-token-not-real';

const payload = {
  routes: [
    {
      duration: 4500,
      duration_typical: 3600,
      distance: 80000,
      geometry: {
        type: 'LineString',
        coordinates: [
          [-97.32, 32.54],
          [-97.33, 32.8],
          [-97.34, 32.95],
        ],
      },
      legs: [
        {
          annotation: {
            congestion: ['low', 'heavy', 'severe', 'moderate'],
            duration: [100, 200, 300, 50],
          },
        },
      ],
    },
  ],
};

test('mapbox: parseDrivingTraffic uses duration_typical delay and annotations', () => {
  const parsed = parseDrivingTraffic(payload);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.durationMinutes, 75);
  assert.equal(parsed.typicalMinutes, 60);
  assert.equal(parsed.delayMinutes, 15);
  assert.equal(parsed.delaySource, 'duration_typical');
  assert.equal(parsed.distanceKm, 80);
  assert.equal(parsed.congestion.heavy, 1);
  assert.equal(parsed.congestion.severe, 1);
  assert.equal(parsed.heavySeconds, 500);
  assert.equal(parsed.geometry.length, 3);
  const reason = mapboxDelayReason(parsed);
  assert.equal(reason.mapbox, true);
  assert.equal(reason.minutes, 15);
});

test('mapbox: congestionSummary and heavy_annotation fallback', () => {
  const summary = congestionSummary(payload.routes);
  assert.equal(summary.heavySeconds, 500);
  const noTypical = parseDrivingTraffic({
    routes: [
      {
        duration: 100,
        distance: 1000,
        legs: payload.routes[0].legs,
      },
    ],
  });
  assert.equal(noTypical.delaySource, 'heavy_annotation');
  assert.equal(noTypical.delayMinutes, Math.round((500 / 60) * 10) / 10);
});

test('mapbox: crossCheck agrees within max(5, 20% of Valhalla)', () => {
  const mapbox = parseDrivingTraffic(payload);
  const agree = crossCheck(mapbox, { minutes: 70, congestionMinutes: 0 });
  assert.equal(agree.ok, true);
  assert.equal(agree.agree, true);
  const diverge = crossCheck(mapbox, { minutes: 40, congestionMinutes: 0 });
  assert.equal(diverge.agree, false);
  assert.ok(Math.abs(diverge.deltaMinutes) > 5);
});

test('mapbox: matchCandidateToGeometry picks the closer shape', () => {
  const geometry = [
    { lat: 32.54, lon: -97.32 },
    { lat: 32.8, lon: -97.33 },
  ];
  const west = {
    label: 'west',
    honorsHard: true,
    shape: [
      { lat: 32.54, lon: -97.5 },
      { lat: 32.8, lon: -97.5 },
    ],
  };
  const along = {
    label: 'along',
    honorsHard: true,
    shape: [
      { lat: 32.54, lon: -97.32 },
      { lat: 32.8, lon: -97.33 },
    ],
  };
  assert.equal(
    matchCandidateToGeometry([west, along], geometry).label,
    'along',
  );
});

test('mapbox: live client is off without a token and never logs the token', async () => {
  const off = createMapboxLiveTraffic({ token: '' });
  const none = await off.directions({
    from: { lat: 32.54, lon: -97.32 },
    to: { lat: 32.97, lon: -97.34 },
  });
  assert.equal(none.ok, false);
  assert.equal(none.feeds[0].error, 'no_token');

  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const live = createMapboxLiveTraffic({ token: TOKEN, fetchImpl });
  const st = await live.status();
  assert.equal(st.hasToken, true);
  const first = await live.directions({
    from: { lat: 32.5426, lon: -97.3208 },
    to: { lat: 32.9746, lon: -97.3478 },
  });
  assert.equal(first.ok, true);
  assert.equal(first.delayMinutes, 15);
  const second = await live.directions({
    from: { lat: 32.5426, lon: -97.3208 },
    to: { lat: 32.9746, lon: -97.3478 },
  });
  assert.equal(seen.length, 1, 'memory cache should skip the second fetch');
  assert.ok(String(seen[0]).includes('mapbox.com/directions'));
  assert.ok(String(seen[0]).includes('driving-traffic'));
  assert.ok(String(seen[0]).includes('access_token='));
  // The token is a query param on the official URL (required), but the
  // parsed result and feed record must not echo it.
  assert.ok(!JSON.stringify(first).includes(TOKEN));
  assert.ok(!JSON.stringify(second).includes(TOKEN));
});
