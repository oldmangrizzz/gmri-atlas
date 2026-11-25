/**
 * gev-asr: local speech recognition for GEV (outside the minds, Gooey protocol).
 *
 * Engine: Voz (Desert Ant Labs), NVIDIA Parakeet TDT 0.6B v3 converted/compressed
 * with the weight values otherwise unchanged. Official Node SDK
 * `@desert-ant-labs/voz` + onnxruntime-node.
 *
 * Licensing (read from the repos and https://license.desertant.com/latest, not
 * assumed): the `desert-ant-cli` is MIT. Voz the model and its SDKs are under
 * the Desert Ant Labs Source-Available License v1.1 (30 Oct 2026) — source
 * available, not OSI open source / not MIT. Free below 100,000 monthly licenses
 * per model per platform; a commercial license is required above that. Loading
 * a model performs a license check (random install ID and app details, not
 * user audio) with no opt-out; if the check fails the model keeps running.
 * Offline licenses: licensing@desertant.com. Visible attribution required:
 * "Powered by Desert Ant Labs". Do not use outputs to train a competing model.
 *
 * Vocabulary biasing is not available in the JavaScript SDK (official Voz docs).
 * Place names are snapped after the fact via the DFW gazetteer (/snap).
 *
 *   GET  /health
 *   POST /asr[?bias= ignored]  audio/wav or audio/L16 -> {text, engine, words, ms, audio_s}
 *   POST /snap                 {"text": "..."} -> {match|null}
 *
 * Holds no memory: each request is independent; nothing is logged to disk.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { Voz } from '@desert-ant-labs/voz';
import * as ort from 'onnxruntime-node';

const HERE = dirname(fileURLToPath(import.meta.url));
const BIND = process.env.GEV_ASR_BIND || '127.0.0.1';
const PORT = Number(process.env.GEV_ASR_PORT || 8811);
const MODEL_BASE = process.env.GEV_VOZ_MODEL_BASE || 'http://127.0.0.1:8810/';
const GAZETTEER =
  process.env.GEV_ASR_GAZETTEER ||
  join(HERE, '../data/dfw-gazetteer-core.json');
const PYTHON =
  process.env.GEV_PYTHON || '/workspace/recon/voice-spike/.venv/bin/python';

function startSnap(path) {
  const child = spawn(PYTHON, [join(HERE, 'snap_worker.py'), path], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let buf = '';
  const pending = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      const waiter = pending.shift();
      if (waiter) waiter(JSON.parse(line));
    }
  });
  // first line is the ready banner
  const ready = new Promise((resolve, reject) => {
    pending.push((j) => (j.ok ? resolve(j) : reject(new Error(j.error))));
    setTimeout(() => reject(new Error('snap worker timeout')), 30000);
  });
  return {
    ready,
    snap(text) {
      return new Promise((resolve, reject) => {
        pending.push(resolve);
        child.stdin.write(JSON.stringify({ text }) + '\n');
        setTimeout(() => reject(new Error('snap timeout')), 10000);
      });
    },
  };
}

async function readBody(req, cap = 4 * 1024 * 1024) {
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > cap) {
      const err = new Error('body too large');
      err.status = 413;
      throw err;
    }
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

function wavToSamples(buf) {
  if (buf.slice(0, 4).toString() !== 'RIFF') {
    // raw L16
    const samples = new Float32Array(buf.length / 2);
    for (let i = 0; i < samples.length; i++)
      samples[i] = buf.readInt16LE(i * 2) / 32768;
    return { samples, sampleRate: 16000 };
  }
  const sr = buf.readUInt32LE(24);
  const ch = buf.readUInt16LE(22);
  const bits = buf.readUInt16LE(34);
  if (bits !== 16) throw new Error('16-bit PCM WAV required');
  let offset = 12;
  while (
    offset + 8 < buf.length &&
    buf.slice(offset, offset + 4).toString() !== 'data'
  )
    offset += 8 + buf.readUInt32LE(offset + 4);
  if (buf.slice(offset, offset + 4).toString() !== 'data')
    throw new Error('no data chunk');
  const size = buf.readUInt32LE(offset + 4);
  const start = offset + 8;
  const n = Math.floor(size / 2);
  const pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) pcm[i] = buf.readInt16LE(start + i * 2);
  let samples;
  if (ch > 1) {
    const mono = new Float32Array(Math.floor(n / ch));
    for (let i = 0; i < mono.length; i++) {
      let s = 0;
      for (let c = 0; c < ch; c++) s += pcm[i * ch + c];
      mono[i] = s / ch / 32768;
    }
    samples = mono;
  } else {
    samples = new Float32Array(n);
    for (let i = 0; i < n; i++) samples[i] = pcm[i] / 32768;
  }
  return { samples, sampleRate: sr };
}

const t0 = Date.now();
console.error('loading Voz…');
const voz = await Voz.load({
  ort,
  modelBaseUrl: MODEL_BASE.endsWith('/') ? MODEL_BASE : MODEL_BASE + '/',
  cache: true,
});
console.error(`Voz ready in ${Date.now() - t0} ms`);
const snapper = startSnap(GAZETTEER);
await snapper.ready;

const server = createServer(async (req, res) => {
  const send = (code, obj, type = 'application/json') => {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
  };
  try {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.replace(/\/$/, '') || '/';
    if (req.method === 'GET' && (path === '/health' || path === '/'))
      return send(200, {
        ok: true,
        service: 'gev-asr',
        engine: 'voz-parakeet-tdt-0.6b-v3',
        sdk: '@desert-ant-labs/voz',
        attribution: 'Powered by Desert Ant Labs',
        biasing: false,
        gazetteer: true,
        note: 'JS SDK has no vocabulary biasing; place names go through /snap',
      });
    if (req.method === 'POST' && path === '/asr') {
      const body = await readBody(req);
      const audio = wavToSamples(body);
      const t = Date.now();
      const result = await voz.transcribe({
        samples: audio.samples,
        sampleRate: audio.sampleRate,
      });
      return send(200, {
        text: result.text,
        engine: 'voz-parakeet-tdt-0.6b-v3',
        biased: false,
        words: result.words,
        ms: Date.now() - t,
        audio_s: audio.samples.length / audio.sampleRate,
        realtimeFactor: result.realtimeFactor,
      });
    }
    if (req.method === 'POST' && path === '/snap') {
      const body = JSON.parse((await readBody(req)).toString() || '{}');
      const out = await snapper.snap(body.text || '');
      return send(200, out);
    }
    send(404, { error: 'not found' });
  } catch (error) {
    send(error.status || 500, { error: String(error.message || error) });
  }
});
server.listen(PORT, BIND, () =>
  console.error(`gev-asr (Voz) on http://${BIND}:${PORT}`),
);
