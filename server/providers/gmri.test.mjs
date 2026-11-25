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
