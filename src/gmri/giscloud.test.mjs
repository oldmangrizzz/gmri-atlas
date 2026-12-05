import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FEATURE_CAP,
  FEATURE_PAGE_SIZE,
  createGisCloudClient,
  featuresToGeoJSON,
  inventoryNames,
  isFeatureLayer,
  readGiscloudKey,
} from './giscloud.js';
import { createGisCloudAtlas } from './giscloudAtlas.js';

const KEY = 'test-giscloud-key-not-real';

function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function mockApi({
  userId = '7',
  maps,
  layersByMap = {},
  featuresByLayer = {},
}) {
  const seen = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    seen.push({
      path: u.pathname,
      query: Object.fromEntries(u.searchParams),
      header: init?.headers?.['API-Key'] || init?.headers?.['api-key'],
    });
    if (u.pathname.endsWith('/users/current.json'))
      return jsonRes({ id: userId, username: 'box' });
    if (u.pathname.endsWith('/maps.json')) {
      const page = Number(u.searchParams.get('page') || 1);
      const all = maps;
      const start = (page - 1) * FEATURE_PAGE_SIZE;
      return jsonRes({
        data: all.slice(start, start + FEATURE_PAGE_SIZE),
        total: all.length,
      });
    }
    const mapLayers = u.pathname.match(/\/maps\/(\d+)\/layers\.json$/);
    if (mapLayers) {
      const list = layersByMap[mapLayers[1]] || [];
      return jsonRes({ data: list, total: list.length });
    }
    const feats = u.pathname.match(/\/layers\/(\d+)\/features\.json$/);
    if (feats) {
      const all = featuresByLayer[feats[1]] || [];
      const page = Number(u.searchParams.get('page') || 1);
      const start = (page - 1) * FEATURE_PAGE_SIZE;
      return jsonRes({
        data: all.slice(start, start + FEATURE_PAGE_SIZE),
        total: all.length,
      });
    }
    return jsonRes({ error: 'nope' }, 404);
  };
  return { fetchImpl, seen };
}

test('giscloud: off without a key, and never puts the key in a URL', () => {
  assert.equal(readGiscloudKey({}), '');
  assert.equal(createGisCloudClient({}), null);
  assert.equal(createGisCloudClient({ apiKey: '   ' }), null);
});

test('giscloud: lists only the account’s own maps and feature layers', async () => {
  const maps = [
    { id: 11, name: 'DFW Ops', owner: { id: '7' } },
    { id: 12, name: 'Someone else’s public map', owner: { id: '99' } },
    { id: 13, name: 'Shared but mine', owner: { id: 7 } },
  ];
  const layersByMap = {
    11: [
      { id: 101, name: 'Hydrants', type: 'point', map_id: 11 },
      { id: 102, name: 'Basemap tiles', type: 'tile', map_id: 11 },
      { id: 103, name: 'County line', type: 'line', map_id: 11 },
    ],
    13: [{ id: 201, name: 'Yard polygons', type: 'polygon', map_id: 13 }],
  };
  const { fetchImpl, seen } = mockApi({ maps, layersByMap });
  const client = createGisCloudClient({ apiKey: KEY, fetchImpl });
  const inv = await client.inventory();
  assert.deepEqual(
    inv.maps.map((m) => m.name),
    ['DFW Ops', 'Shared but mine'],
  );
  assert.equal(
    inv.maps.some((m) => m.name.includes('public')),
    false,
  );
  assert.deepEqual(
    inv.maps[0].layers.map((l) => [l.name, l.feature]),
    [
      ['Hydrants', true],
      ['Basemap tiles', false],
      ['County line', true],
    ],
  );
  const names = inventoryNames(inv);
  assert.deepEqual(names, [
    {
      map: 'DFW Ops',
      layers: ['Hydrants', 'Basemap tiles', 'County line'],
      featureLayers: ['Hydrants', 'County line'],
    },
    {
      map: 'Shared but mine',
      layers: ['Yard polygons'],
      featureLayers: ['Yard polygons'],
    },
  ]);
  assert.ok(seen.every((s) => s.header === KEY));
  assert.ok(seen.every((s) => !JSON.stringify(s.query).includes(KEY)));
  assert.ok(
    seen.some(
      (s) =>
        s.path.endsWith('/maps.json') &&
        s.query.type === 'private,shared' &&
        s.query.expand === 'owner',
    ),
  );
});

test('giscloud: features become a GeoJSON FeatureCollection in 4326', async () => {
  const rows = [
    {
      __id: 1,
      geometry: { type: 'Point', coordinates: [-97.32, 32.54] },
      data: { name: 'A' },
    },
    {
      __id: 2,
      __geometry: {
        type: 'LineString',
        coordinates: [
          [-97.3, 32.5],
          [-97.2, 32.6],
        ],
      },
      data: { name: 'B' },
    },
    { __id: 3, data: { name: 'no geom' } },
  ];
  const { fetchImpl, seen } = mockApi({
    maps: [],
    featuresByLayer: { 101: rows },
  });
  const client = createGisCloudClient({ apiKey: KEY, fetchImpl });
  const fc = await client.layerFeaturesGeoJSON(101);
  assert.equal(fc.type, 'FeatureCollection');
  assert.equal(fc.features.length, 2);
  assert.equal(fc.features[0].geometry.type, 'Point');
  assert.equal(fc.features[0].properties.name, 'A');
  assert.equal(fc.features[1].geometry.type, 'LineString');
  const featCall = seen.find((s) => s.path.endsWith('/features.json'));
  assert.equal(featCall.query.geometry, 'geojson');
  assert.equal(featCall.query.epsg, '4326');
  assert.equal(isFeatureLayer({ type: 'wms' }), false);
});

test('giscloud: featuresToGeoJSON accepts a FeatureCollection or row shapes', () => {
  const already = featuresToGeoJSON({
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [0, 0] },
        properties: {},
      },
    ],
  });
  assert.equal(already.features.length, 1);
  const fromGeom = featuresToGeoJSON({
    data: [{ geom: { type: 'Point', coordinates: [1, 2] }, data: { n: 1 } }],
  });
  assert.equal(fromGeom.features[0].properties.n, 1);
});

test('giscloud: feature fetch caps at FEATURE_CAP', async () => {
  const many = Array.from({ length: FEATURE_CAP + 50 }, (_, i) => ({
    __id: i + 1,
    geometry: { type: 'Point', coordinates: [0, 0] },
    data: {},
  }));
  const { fetchImpl } = mockApi({ featuresByLayer: { 9: many } });
  const client = createGisCloudClient({ apiKey: KEY, fetchImpl });
  const fc = await client.layerFeaturesGeoJSON(9);
  assert.equal(fc.features.length, FEATURE_CAP);
});

test('giscloud Atlas hook loads GeoJSON through the proxy, never a key', async () => {
  const added = [];
  const removed = [];
  const application = {
    getComponents() {
      return {
        viewer: {
          dataSources: {
            add(ds) {
              added.push(ds);
            },
            remove(ds) {
              removed.push(ds);
              return true;
            },
          },
        },
      };
    },
  };
  const cesium = {
    GeoJsonDataSource: {
      async load(fc) {
        return { name: '', fc };
      },
    },
  };
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    if (String(url).endsWith('/status')) return jsonRes({ hasKey: true });
    if (String(url).endsWith('/inventory'))
      return jsonRes({
        maps: [
          {
            id: 11,
            name: 'DFW Ops',
            layers: [
              { id: 101, name: 'Hydrants', type: 'point', feature: true },
            ],
          },
        ],
      });
    if (String(url).includes('/features.geojson'))
      return jsonRes({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [-97, 32] },
            properties: {},
          },
        ],
      });
    return jsonRes({}, 404);
  };
  const hook = createGisCloudAtlas({
    application,
    fetchImpl,
    cesium,
    baseUrl: '/api/gmri/giscloud',
  });
  const st = await hook.status();
  assert.equal(st.hasKey, true);
  const inv = await hook.inventory();
  assert.equal(inv.maps[0].name, 'DFW Ops');
  const loaded = await hook.loadLayer(101, 'Hydrants');
  assert.equal(loaded.ok, true);
  assert.equal(loaded.features, 1);
  assert.equal(added.length, 1);
  assert.equal(added[0].name, 'Hydrants');
  assert.equal(hook.isLoaded(101), true);
  await hook.unloadLayer(101);
  assert.equal(removed.length, 1);
  assert.ok(seen.every((u) => !String(u).includes(KEY)));
  assert.ok(seen.every((u) => String(u).startsWith('/api/gmri/giscloud')));
});
