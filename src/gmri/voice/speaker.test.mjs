import test from 'node:test';
import assert from 'node:assert/strict';
import { createVoiceLoop } from './voiceLoop.js';
import {
  ENROLL_CANCELLED,
  ENROLL_DONE,
  ENROLL_PROMPT,
  UNVERIFIED_NOTICE,
  clearEnrollment,
  cosine,
  createSpeakerGate,
  isEnrollCommand,
  loadEnrollment,
  meanEmbedding,
  readSpeakerConfig,
  saveEnrollment,
} from './speakerVerify.js';

function memoryStore(init = {}) {
  const data = { ...init };
  return {
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => {
      data[k] = String(v);
    },
    removeItem: (k) => {
      delete data[k];
    },
  };
}

test('speaker flag defaults off and is sticky until off', () => {
  const storage = memoryStore();
  assert.equal(readSpeakerConfig({ search: '', storage }).enabled, false);
  const on = readSpeakerConfig({ search: '?gmri_speaker=1', storage });
  assert.equal(on.enabled, true);
  assert.equal(on.url, '/api/gmri');
  assert.equal(readSpeakerConfig({ search: '', storage }).enabled, true);
  assert.equal(
    readSpeakerConfig({ search: '?gmri_speaker=off', storage }).enabled,
    false,
  );
});

test('cosine is 1 for a vector with itself and 0 for orthogonal', () => {
  assert.ok(Math.abs(cosine([1, 0], [1, 0]) - 1) < 1e-9);
  assert.ok(Math.abs(cosine([1, 0], [0, 1])) < 1e-9);
  assert.equal(cosine([], [1]), 0);
});

test('mean embedding averages enrollment clips', () => {
  assert.deepEqual(
    meanEmbedding([
      [0, 2],
      [2, 0],
    ]),
    [1, 1],
  );
});

test('gate is off until enrolled and then accepts or rejects by cosine', async () => {
  const storage = memoryStore();
  const client = {
    embed: async (wav) => {
      if (wav === 'enroll-a' || wav === 'enroll-b' || wav === 'enroll-c')
        return [1, 0];
      if (wav === 'same') return [0.99, 0.1];
      return [0, 1];
    },
  };
  const gate = createSpeakerGate({ client, storage, threshold: 0.5 });
  assert.equal(gate.isEnrolled(), false);
  assert.deepEqual(await gate.verify('same'), { ok: true, skipped: true });
  await gate.enroll(['enroll-a', 'enroll-b', 'enroll-c']);
  assert.equal(gate.isEnrolled(), true);
  assert.equal(loadEnrollment(storage).embedding.length, 2);
  const pass = await gate.verify('same');
  assert.equal(pass.ok, true);
  assert.ok(pass.score > 0.5);
  const fail = await gate.verify('other');
  assert.equal(fail.ok, false);
  clearEnrollment(storage);
  assert.equal(gate.isEnrolled(), false);
});

test('a failed verify is spoken and never runs the command', async () => {
  const said = [];
  const runs = [];
  const loop = createVoiceLoop({
    transcribe: async () => ({ text: 'Hey Atlas, route to Haslet' }),
    router: {
      plan: async () => ({
        parsed: { ok: true, kind: 'action', action: 'annotate_map' },
      }),
      execute: async () => (runs.push('ran'), { status: 'done' }),
    },
    speak: async (s) => said.push(s),
    verifySpeaker: async () => ({ ok: false, score: 0.1 }),
  });
  const r = await loop.onAudio(new Uint8Array([1, 2, 3]));
  assert.equal(r.type, 'unverified');
  assert.deepEqual(said, [UNVERIFIED_NOTICE]);
  assert.deepEqual(runs, []);
  assert.equal(loop.pending, null);
});

test('a pending confirm that fails verify is spoken and stays pending', async () => {
  const said = [];
  const runs = [];
  let verifyOk = true;
  const loop = createVoiceLoop({
    transcribe: async () => ({
      text: verifyOk ? 'Hey Atlas, clear the map' : '10-4',
    }),
    router: {
      plan: async () => ({
        parsed: { ok: true, kind: 'action', action: 'clear_annotations' },
        readBack: 'clear the map. Confirm?',
      }),
      execute: async () => (runs.push('ran'), { status: 'done' }),
    },
    speak: async (s) => said.push(s),
    verifySpeaker: async () => ({ ok: verifyOk, score: verifyOk ? 0.9 : 0.05 }),
  });
  const first = await loop.onAudio(new Uint8Array([1]));
  assert.equal(first.type, 'readback');
  assert.ok(loop.pending);
  said.length = 0;
  verifyOk = false;
  const second = await loop.onAudio(new Uint8Array([2]));
  assert.equal(second.type, 'unverified');
  assert.deepEqual(said, [UNVERIFIED_NOTICE]);
  assert.deepEqual(runs, []);
  assert.ok(loop.pending, 'pending confirm must still be waiting');
});

test('enroll my voice is recognized with or without the wake word', () => {
  assert.equal(isEnrollCommand('Hey Atlas, enroll my voice'), true);
  assert.equal(isEnrollCommand('enroll voice'), true);
  assert.equal(isEnrollCommand('route to Haslet'), false);
});

test('unenrolled enroll-my-voice collects three phrases and does not run them', async () => {
  const said = [];
  const runs = [];
  const planned = [];
  const enrolled = [];
  const texts = [
    'Hey Atlas, enroll my voice',
    'This is my first phrase',
    'Here is another one',
    'And a third phrase',
  ];
  let i = 0;
  const loop = createVoiceLoop({
    transcribe: async () => ({ text: texts[i++] }),
    router: {
      plan: async (t) => (planned.push(t), { parsed: { ok: true, kind: 'action', action: 'annotate_map' } }),
      execute: async () => (runs.push('ran'), { status: 'done' }),
    },
    speak: async (s) => said.push(s),
    enrollSpeaker: async (wavs) => enrolled.push(wavs.length),
  });
  assert.equal((await loop.onAudio(new Uint8Array([1]))).type, 'enroll_start');
  assert.equal((await loop.onAudio(new Uint8Array([2]))).type, 'enroll_progress');
  assert.equal((await loop.onAudio(new Uint8Array([3]))).type, 'enroll_progress');
  const done = await loop.onAudio(new Uint8Array([4]));
  assert.equal(done.type, 'enrolled');
  assert.deepEqual(enrolled, [3]);
  assert.deepEqual(runs, []);
  assert.deepEqual(planned, []);
  assert.equal(said[0], ENROLL_PROMPT);
  assert.equal(said.at(-1), ENROLL_DONE);
});

test('cancel during enrollment is spoken and leaves the gate unenrolled', async () => {
  const said = [];
  const enrolled = [];
  const texts = ['Hey Atlas, enroll my voice', 'cancel'];
  let i = 0;
  const loop = createVoiceLoop({
    transcribe: async () => ({ text: texts[i++] }),
    router: { plan: async () => ({ parsed: { ok: false } }), execute: async () => ({}) },
    speak: async (s) => said.push(s),
    enrollSpeaker: async () => enrolled.push('yes'),
  });
  await loop.onAudio(new Uint8Array([1]));
  const r = await loop.onAudio(new Uint8Array([2]));
  assert.equal(r.type, 'enroll_cancelled');
  assert.deepEqual(enrolled, []);
  assert.equal(said.at(-1), ENROLL_CANCELLED);
});

test('re-enroll is verified; a failed verify never overwrites the voiceprint', async () => {
  const said = [];
  const enrolled = [];
  const loop = createVoiceLoop({
    transcribe: async () => ({ text: 'Hey Atlas, enroll my voice' }),
    router: { plan: async () => ({ parsed: { ok: false } }), execute: async () => ({}) },
    speak: async (s) => said.push(s),
    verifySpeaker: async () => ({ ok: false, score: 0.1 }),
    enrollSpeaker: async () => enrolled.push('yes'),
  });
  const r = await loop.onAudio(new Uint8Array([1]));
  assert.equal(r.type, 'unverified');
  assert.deepEqual(said, [UNVERIFIED_NOTICE]);
  assert.deepEqual(enrolled, []);
});
