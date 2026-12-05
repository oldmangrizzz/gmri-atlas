import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  DEFAULT_RADIUS_KM,
  createAreaAwareness,
  inRadius,
  itemDistanceKm,
  localClock,
  nearbyCorridors,
  normalizeNwsAlerts,
  normalizePublicEvents,
  normalizeUsgsEarthquakes,
  summarizeAround,
} from './areaAwareness.js';
import {
  cameraLonLat,
  classifyGeolocationError,
  readCurrentLocation,
} from './currentLocation.js';

const origin = { lat: 32.755, lon: -97.33 };

test('area awareness radius is a query window, not a walking cap', () => {
  assert.equal(DEFAULT_RADIUS_KM, 5);
  const near = {
    lat: 32.755,
    lon: -97.325,
    text: 'Main at 4th',
  };
  const far = { lat: 33.2, lon: -96.8, text: 'far' };
  assert.equal(inRadius(near, origin, 5), true);
  assert.equal(inRadius(far, origin, 5), false);
  assert.ok(itemDistanceKm(near, origin) < 1);
});

test('NWS, USGS and public events normalize without person fields', () => {
  const alerts = normalizeNwsAlerts({
    features: [
      {
        properties: {
          id: 'a1',
          event: 'Heat Advisory',
          headline: 'Heat Advisory until 7 PM',
          severity: 'Moderate',
        },
      },
    ],
  });
  assert.equal(alerts[0].kind, 'hazard');
  assert.equal(alerts[0].event, 'Heat Advisory');
  const quakes = normalizeUsgsEarthquakes({
    features: [
      {
        id: 'q1',
        geometry: { type: 'Point', coordinates: [-97.3, 32.8, 5] },
        properties: { mag: 3.2, title: 'M 3.2 - 8 km N of Fort Worth' },
      },
    ],
  });
  assert.equal(quakes[0].category, 'earthquake');
  const events = normalizePublicEvents({
    features: [
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [-97.33, 32.755] },
        properties: { name: 'Sundance Square concert', start: '2026-11-25' },
      },
    ],
  });
  assert.equal(events[0].kind, 'event');
  assert.equal(events[0].text, 'Sundance Square concert');
});

test('spoken briefing is area-level and never gives walking advice', () => {
  const report = summarizeAround({
    origin,
    weather: { text: 'Weather: 84 F, partly cloudy.' },
    alerts: [{ event: 'Heat Advisory', text: 'Heat Advisory until 7 PM' }],
    closures: [
      {
        text: 'Main at 4th · Full',
        lat: 32.756,
        lon: -97.331,
        kind: 'closure',
      },
    ],
    incidents: [
      {
        text: 'Major accident · I-35W',
        lat: 32.76,
        lon: -97.33,
        severity: 'major',
      },
    ],
    hazards: [],
    events: [{ text: 'Sundance Square concert', lat: 32.755, lon: -97.33 }],
    congestion: [{ name: 'I-35W', peakish: true, km: 0.4, tci: 1.5 }],
    feeds: [],
  });
  assert.match(report.say, /Around you/);
  assert.match(report.say, /Heat Advisory/);
  assert.match(report.say, /closure/);
  assert.match(report.say, /incident/);
  assert.match(report.say, /event/);
  assert.match(report.say, /peak-period/);
  assert.equal(
    /walk|hike|slope|endurance|too steep|slow/i.test(report.say),
    false,
  );
  assert.equal(/loki/i.test(report.say), false);
});

test('nearby corridors use published TCI, not people', () => {
  const clock = { day: 'wed', hour: 17, minutes: 17 * 60 };
  const near = nearbyCorridors(
    origin,
    5,
    {
      corridors: [
        {
          id: 'c1',
          name: 'I-35W',
          tci: 1.5,
          points: [
            { lat: 32.75, lon: -97.33 },
            { lat: 32.76, lon: -97.33 },
          ],
        },
        {
          id: 'c2',
          name: 'far freeway',
          tci: 1.9,
          points: [
            { lat: 33.4, lon: -96.7 },
            { lat: 33.5, lon: -96.7 },
          ],
        },
      ],
    },
    clock,
  );
  assert.equal(near.length, 1);
  assert.equal(near[0].name, 'I-35W');
  assert.equal(near[0].peakish, true);
});

test('createAreaAwareness aggregates mocked public feeds and optional TomTom', async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes('/points/'))
      return new Response(
        JSON.stringify({
          properties: { forecast: 'https://api.weather.gov/forecast/x' },
        }),
        { status: 200 },
      );
    if (String(url).includes('/forecast/'))
      return new Response(
        JSON.stringify({
          properties: {
            periods: [
              {
                name: 'This Afternoon',
                temperature: 84,
                temperatureUnit: 'F',
                shortForecast: 'Partly cloudy',
              },
            ],
          },
        }),
        { status: 200 },
      );
    if (String(url).includes('alerts/active'))
      return new Response(
        JSON.stringify({
          features: [
            {
              properties: {
                id: 'a1',
                event: 'Heat Advisory',
                headline: 'Heat Advisory until 7 PM',
                severity: 'Moderate',
              },
            },
          ],
        }),
        { status: 200 },
      );
    if (String(url).includes('earthquake.usgs.gov'))
      return new Response(JSON.stringify({ features: [] }), { status: 200 });
    return new Response('{}', { status: 404 });
  };
  const client = createAreaAwareness({
    fetchImpl,
    fetchClosures: async () => ({
      items: [
        {
          id: 'c1',
          kind: 'closure',
          text: 'Main at 4th · Full',
          lat: 32.7555,
          lon: -97.3305,
          severity: 'major',
        },
        {
          id: 'far',
          kind: 'incident',
          text: 'far crash',
          lat: 33.4,
          lon: -96.8,
        },
      ],
      feeds: [{ id: 'cfw-road-closures', ok: true, count: 2 }],
    }),
    liveTraffic: {
      async incidents() {
        return {
          items: [
            {
              id: 'tt1',
              text: 'Accident on I-30',
              lat: 32.754,
              lon: -97.331,
              severity: 'minor',
              line: [
                { lat: 32.754, lon: -97.331 },
                { lat: 32.755, lon: -97.33 },
              ],
            },
          ],
          feeds: [{ id: 'tomtom-incidents', ok: true, count: 1 }],
        };
      },
    },
    congestion: {
      corridors: [
        {
          id: 'c1',
          name: 'I-35W',
          tci: 1.4,
          points: [
            { lat: 32.75, lon: -97.33 },
            { lat: 32.76, lon: -97.33 },
          ],
        },
      ],
    },
    now: () => new Date('2026-11-25T23:00:00Z'),
  });
  const out = await client.around(origin);
  assert.equal(out.ok, true);
  assert.equal(out.counts.closures, 1);
  assert.equal(out.counts.incidents, 1);
  assert.equal(out.counts.alerts, 1);
  assert.match(out.say, /Around you/);
  assert.match(out.say, /84 F/);
  assert.ok(out.feeds.some((f) => f.id === 'tomtom-incidents' && f.ok));
  assert.equal(
    /walk|loki|endurance|too steep/i.test(JSON.stringify(out)),
    false,
  );
});

test('missing coordinates are refused honestly', async () => {
  const client = createAreaAwareness({
    fetchImpl: async () => new Response('{}', { status: 500 }),
  });
  const out = await client.around({});
  assert.equal(out.ok, false);
  assert.equal(out.status, 'no_location');
});

test('current location prefers GPS and falls back to the camera', async () => {
  const gps = await readCurrentLocation({
    geolocation: {
      getCurrentPosition(ok) {
        ok({ coords: { latitude: 32.75, longitude: -97.33 } });
      },
    },
    application: {},
  });
  assert.deepEqual(gps, { lat: 32.75, lon: -97.33, source: 'gps' });

  const cam = cameraLonLat(
    {
      getComponents() {
        return {
          viewer: {
            camera: {
              positionCartographic: { latitude: 0.571, longitude: -1.699 },
            },
          },
        };
      },
    },
    { Math: { toDegrees: (r) => (r * 180) / Math.PI } },
  );
  assert.ok(Math.abs(cam.lat - 32.72) < 0.2);
  assert.ok(Math.abs(cam.lon - -97.35) < 0.2);

  const denied = await readCurrentLocation({
    geolocation: {
      getCurrentPosition(_ok, err) {
        err(new Error('denied'));
      },
    },
    application: {},
  });
  assert.deepEqual(denied, { error: 'denied' });

  const timeout = await readCurrentLocation({
    geolocation: {
      getCurrentPosition(_ok, err) {
        err({ code: 3, message: 'Timeout expired' });
      },
    },
    application: {},
  });
  assert.deepEqual(timeout, { error: 'timeout' });
  assert.equal(classifyGeolocationError({ code: 1 }), 'denied');
  assert.equal(classifyGeolocationError({ code: 2 }), 'unavailable');
});

test('weekday clock uses America/Chicago', () => {
  const clock = localClock(new Date('2026-11-25T23:00:00Z'), 'America/Chicago');
  assert.equal(clock.day, 'wed');
  assert.equal(clock.hour, 17);
});

test('designs and plan do not impose walking limits or name a service animal', () => {
  const root = path.join(fileURLToPath(new URL('.', import.meta.url)), '../..');
  const files = [
    'gmri/designs/density-safety.md',
    'gmri/PLAN-rev5.md',
    'gmri/PLAN-rev4.md',
    'gmri/README.md',
  ].map((f) => readFileSync(path.join(root, f), 'utf8'));
  const blob = files.join('\n');
  assert.equal(
    /walking_speed|max_hiking_difficulty|step_penalty|longest walk|how steep is too steep/i.test(
      blob,
    ),
    false,
  );
  assert.equal(/\bLoki\b/i.test(blob), false);
});
