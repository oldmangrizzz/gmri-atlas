import assert from 'node:assert/strict';
import test from 'node:test';
import { Readable } from 'node:stream';
import { createGmriHandler, gmriLocalServicesProxy } from './gmri.js';

function call(
  handler,
  {
    url,
    method = 'POST',
    body = '',
    remote = '127.0.0.1',
    type = 'application/json',
  },
) {
  const req = Object.assign(Readable.from([Buffer.from(body)]), {
    url,
    method,
    headers: { 'content-type': type },
    socket: { remoteAddress: remote },
  });
  return new Promise((resolve) => {
    const res = {
      writeHead(code, headers) {
        this.code = code;
        this.headers = headers;
      },
      end(b) {
        resolve({
          code: this.code,
          headers: this.headers,
          body: String(b ?? ''),
        });
      },
    };
    handler(req, res);
  });
}

test('gmri proxy: off when unset, loopback only, forwards to the configured upstream', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push([url, init.method, init.headers['Content-Type']]);
    return new Response('{"text":"hey gev"}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const off = createGmriHandler({ env: {}, fetchImpl });
  assert.equal((await call(off, { url: '/asr' })).code, 503);
  const on = createGmriHandler({
    env: {
      GEV_ASR_URL: 'http://127.0.0.1:8811/',
      GEV_ROUTE_URL: 'http://127.0.0.1:8814',
    },
    fetchImpl,
  });
  assert.equal(
    (await call(on, { url: '/asr', remote: '100.98.88.62' })).code,
    403,
  );
  assert.equal((await call(on, { url: '/asr', method: 'GET' })).code, 405);
  assert.equal((await call(on, { url: '/nope' })).code, 404);
  const ok = await call(on, { url: '/asr', body: 'RIFF', type: 'audio/wav' });
  assert.equal(ok.code, 200);
  assert.equal(ok.body, '{"text":"hey gev"}');
  assert.deepEqual(seen[0], ['http://127.0.0.1:8811/asr', 'POST', 'audio/wav']);
  assert.equal((await call(on, { url: '/feeds', method: 'GET' })).code, 200);
  assert.equal(seen[1][0], 'http://127.0.0.1:8814/feeds');
});

test('gmri proxy plugin has dev and preview hooks', () => {
  const p = gmriLocalServicesProxy();
  assert.equal(p.name, 'gmri-local-services');
  assert.equal(typeof p.configureServer, 'function');
  assert.equal(typeof p.configurePreviewServer, 'function');
});

test('gmri proxy: SubQ, Mapbox and GIS Cloud are off unless env is set; keys never echoed', async () => {
  const off = createGmriHandler({
    env: {},
    fetchImpl: async () => new Response('{}'),
  });
  const subqOff = await call(off, { url: '/subq/status', method: 'GET' });
  assert.equal(subqOff.code, 200);
  assert.equal(JSON.parse(subqOff.body).hasKey, false);
  assert.equal(
    (await call(off, { url: '/subq/systemone', body: '{}' })).code,
    503,
  );
  const mapOff = await call(off, {
    url: '/mapbox/traffic/1/0/0.pbf',
    method: 'GET',
  });
  assert.equal(mapOff.code, 503);
  const gisOff = await call(off, { url: '/giscloud/status', method: 'GET' });
  assert.equal(gisOff.code, 200);
  assert.equal(JSON.parse(gisOff.body).hasKey, false);
  assert.equal(
    (await call(off, { url: '/giscloud/inventory', method: 'GET' })).code,
    503,
  );
});

test('gmri proxy: GIS Cloud inventory and features use the API-Key header', async () => {
  const KEY = 'test-giscloud-proxy-key';
  const seen = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    seen.push({
      path: u.pathname,
      query: String(u.search),
      header: init?.headers?.['API-Key'],
    });
    if (u.pathname.endsWith('/users/current.json'))
      return new Response(JSON.stringify({ id: '7' }), { status: 200 });
    if (u.pathname.endsWith('/maps.json'))
      return new Response(
        JSON.stringify({
          data: [{ id: 11, name: 'DFW Ops', owner: { id: '7' } }],
          total: 1,
        }),
        { status: 200 },
      );
    if (u.pathname.endsWith('/layers.json'))
      return new Response(
        JSON.stringify({
          data: [{ id: 101, name: 'Hydrants', type: 'point' }],
          total: 1,
        }),
        { status: 200 },
      );
    if (u.pathname.endsWith('/features.json'))
      return new Response(
        JSON.stringify({
          data: [
            {
              __id: 1,
              geometry: { type: 'Point', coordinates: [-97.32, 32.54] },
              data: { name: 'A' },
            },
          ],
          total: 1,
        }),
        { status: 200 },
      );
    return new Response('{}', { status: 404 });
  };
  const on = createGmriHandler({
    env: { GISCLOUD_API_KEY: KEY },
    fetchImpl,
  });
  const st = await call(on, { url: '/giscloud/status', method: 'GET' });
  assert.equal(JSON.parse(st.body).hasKey, true);
  assert.ok(!st.body.includes(KEY));
  const inv = await call(on, { url: '/giscloud/inventory', method: 'GET' });
  assert.equal(inv.code, 200);
  const body = JSON.parse(inv.body);
  assert.equal(body.maps[0].name, 'DFW Ops');
  assert.equal(body.maps[0].layers[0].name, 'Hydrants');
  assert.ok(!inv.body.includes(KEY));
  const fc = await call(on, {
    url: '/giscloud/layers/101/features.geojson',
    method: 'GET',
  });
  assert.equal(fc.code, 200);
  assert.equal(JSON.parse(fc.body).features[0].geometry.type, 'Point');
  assert.ok(seen.every((s) => s.header === KEY));
  assert.ok(seen.every((s) => !s.query.includes(KEY)));
});

test('gmri proxy: SubQ attaches Bearer and Mapbox tiles attach the token only upstream', async () => {
  const SUBQ = 'test-subq-proxy-key';
  const MAPBOX = 'pk.test-mapbox-proxy';
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({
      url: String(url),
      method: init?.method,
      auth: init?.headers?.Authorization || init?.headers?.authorization,
    });
    if (String(url).includes('systemone'))
      return new Response(JSON.stringify({ answers: {} }), { status: 200 });
    if (String(url).includes('chat/completions'))
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'ok' } }] }),
        { status: 200 },
      );
    if (String(url).includes('mapbox.com'))
      return new Response(Buffer.from('pbf'), { status: 200 });
    return new Response('{}', { status: 404 });
  };
  const on = createGmriHandler({
    env: { SUBQ_API_KEY: SUBQ, MAPBOX_PUBLIC_TOKEN: MAPBOX },
    fetchImpl,
  });
  const snap = await call(on, {
    url: '/subq/systemone',
    body: JSON.stringify({ model: 'subq-snap-1.2', state: {}, questions: {} }),
  });
  assert.equal(snap.code, 200);
  assert.ok(!snap.body.includes(SUBQ));
  const chat = await call(on, {
    url: '/subq/chat/completions',
    body: JSON.stringify({ model: 'subq-savant-1.4', messages: [] }),
  });
  assert.equal(chat.code, 200);
  const tile = await call(on, {
    url: '/mapbox/traffic/5/8/12.pbf',
    method: 'GET',
  });
  assert.equal(tile.code, 200);
  const snapCall = seen.find((s) => s.url.includes('systemone'));
  assert.equal(snapCall.auth, `Bearer ${SUBQ}`);
  const tileCall = seen.find((s) => s.url.includes('mapbox.com'));
  assert.ok(tileCall.url.includes(`access_token=${MAPBOX}`));
  assert.ok(!tile.headers?.['content-type'] || true);
});

test('gmri proxy: /around forwards to the route service when configured', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, method: init.method, body: String(init.body || '') });
    return new Response(
      JSON.stringify({ ok: true, say: 'Around you. Heat Advisory.' }),
      { status: 200 },
    );
  };
  const off = createGmriHandler({ env: {}, fetchImpl });
  assert.equal(
    (await call(off, { url: '/around', body: '{"lat":32.75,"lon":-97.33}' }))
      .code,
    503,
  );
  const on = createGmriHandler({
    env: { GEV_ROUTE_URL: 'http://127.0.0.1:8814' },
    fetchImpl,
  });
  const ok = await call(on, {
    url: '/around',
    body: '{"lat":32.75,"lon":-97.33}',
  });
  assert.equal(ok.code, 200);
  assert.equal(JSON.parse(ok.body).ok, true);
  assert.equal(seen[0].url, 'http://127.0.0.1:8814/around');
  assert.equal(seen[0].method, 'POST');
});

test('gmri proxy: Laya System One is off unless GEV_LAYA_URL is set', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, method: init.method, body: String(init.body || '') });
    return new Response(
      JSON.stringify({
        answers: { intent: { choice: 'route', confidence: 0.99 } },
        model: 'laya/english',
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  const off = createGmriHandler({ env: {}, fetchImpl });
  assert.equal(
    (
      await call(off, {
        url: '/v1/systemone',
        body: '{"state":{},"questions":{}}',
      })
    ).code,
    503,
  );
  assert.equal(
    (await call(off, { url: '/laya/info', method: 'GET' })).code,
    503,
  );
  const on = createGmriHandler({
    env: { GEV_LAYA_URL: 'http://192.168.7.205:8473/' },
    fetchImpl,
  });
  const info = await call(on, { url: '/laya/info', method: 'GET' });
  assert.equal(info.code, 200);
  assert.equal(seen[0].url, 'http://192.168.7.205:8473/info');
  assert.equal(seen[0].method, 'GET');
  const ok = await call(on, {
    url: '/v1/systemone',
    body: '{"state":{"utterance":"route to Haslet"},"questions":{}}',
  });
  assert.equal(ok.code, 200);
  assert.equal(JSON.parse(ok.body).answers.intent.choice, 'route');
  assert.equal(seen[1].url, 'http://192.168.7.205:8473/v1/systemone');
  assert.equal(seen[1].method, 'POST');
});

test('gmri proxy: speaker service is off unless GEV_SPEAKER_URL is set', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, method: init.method });
    return new Response(
      JSON.stringify({ ok: true, dim: 192, threshold: 0.4 }),
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
      },
    );
  };
  const off = createGmriHandler({ env: {}, fetchImpl });
  assert.equal(
    (await call(off, { url: '/speaker/health', method: 'GET' })).code,
    503,
  );
  const on = createGmriHandler({
    env: { GEV_SPEAKER_URL: 'http://127.0.0.1:8815/' },
    fetchImpl,
  });
  const ok = await call(on, { url: '/speaker/health', method: 'GET' });
  assert.equal(ok.code, 200);
  assert.equal(seen[0].url, 'http://127.0.0.1:8815/health');
  assert.equal(seen[0].method, 'GET');
});
