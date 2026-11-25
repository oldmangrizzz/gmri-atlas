import test from 'node:test';
import assert from 'node:assert/strict';
import { createVoiceLoop } from './voiceLoop.js';
import {
  ENROLL_CANCELLED,
  ENROLL_DONE,
  ENROLL_PROMPT,
  SCENE_EMPTY,
  clearEnrollment,
  cosine,
  createPartnerVoice,
  createSceneMemory,
  isEnrollCommand,
  loadEnrollment,
  meanEmbedding,
  readSpeakerConfig,
  saveEnrollment,
} from './listening.js';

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

test('attribution is skipped until enrolled and then names partner or other by cosine', async () => {
  const storage = memoryStore();
  const client = {
    embed: async (wav) => {
      if (wav === 'enroll-a' || wav === 'enroll-b' || wav === 'enroll-c')
        return [1, 0];
      if (wav === 'same') return [0.99, 0.1];
      return [0, 1];
    },
  };
  const voice = createPartnerVoice({ client, storage, threshold: 0.5 });
  assert.equal(voice.isEnrolled(), false);
  assert.deepEqual(await voice.attribute('same'), {
    role: 'skipped',
    canInstruct: true,
  });
  await voice.enroll(['enroll-a', 'enroll-b', 'enroll-c']);
  assert.equal(voice.isEnrolled(), true);
  assert.equal(loadEnrollment(storage).embedding.length, 2);
  const pass = await voice.attribute('same');
  assert.equal(pass.role, 'partner');
  assert.equal(pass.canInstruct, true);
  assert.ok(pass.score > 0.5);
  const fail = await voice.attribute('other');
  assert.equal(fail.role, 'other');
  assert.equal(fail.canInstruct, false);
  clearEnrollment(storage);
  assert.equal(voice.isEnrolled(), false);
});

test('speech from someone else is kept in the scene and never runs a command', async () => {
  const said = [];
  const runs = [];
  const scene = createSceneMemory();
  const loop = createVoiceLoop({
    transcribe: async () => ({ text: 'Hey Atlas, route to Haslet' }),
    router: {
      plan: async () => ({
        parsed: { ok: true, kind: 'action', action: 'annotate_map' },
      }),
      execute: async () => (runs.push('ran'), { status: 'done' }),
    },
    speak: async (s) => said.push(s),
    attributeSpeaker: async () => ({
      role: 'other',
      canInstruct: false,
      score: 0.1,
      embedding: [0, 1],
    }),
    scene,
  });
  const r = await loop.onAudio(new Uint8Array([1, 2, 3]));
  assert.equal(r.type, 'scene');
  assert.equal(r.attribution.role, 'other');
  assert.deepEqual(said, []);
  assert.deepEqual(runs, []);
  assert.equal(loop.pending, null);
  assert.equal(scene.others()[0].text, 'Hey Atlas, route to Haslet');
  assert.equal(scene.brief().startsWith('Speaker 2 said:'), true);
});

test('a pending confirm is not 10-4ed by someone else and stays pending', async () => {
  const said = [];
  const runs = [];
  const scene = createSceneMemory();
  let partner = true;
  const loop = createVoiceLoop({
    transcribe: async () => ({
      text: partner ? 'Hey Atlas, clear the map' : '10-4',
    }),
    router: {
      plan: async () => ({
        parsed: { ok: true, kind: 'action', action: 'clear_annotations' },
        readBack: 'clear the map. Confirm?',
      }),
      execute: async () => (runs.push('ran'), { status: 'done' }),
    },
    speak: async (s) => said.push(s),
    attributeSpeaker: async () =>
      partner
        ? { role: 'partner', canInstruct: true, score: 0.9, embedding: [1, 0] }
        : { role: 'other', canInstruct: false, score: 0.05, embedding: [0, 1] },
    scene,
  });
  const first = await loop.onAudio(new Uint8Array([1]));
  assert.equal(first.type, 'readback');
  assert.ok(loop.pending);
  said.length = 0;
  partner = false;
  const second = await loop.onAudio(new Uint8Array([2]));
  assert.equal(second.type, 'scene');
  assert.deepEqual(said, []);
  assert.deepEqual(runs, []);
  assert.ok(loop.pending, 'pending confirm must still be waiting for the partner');
  assert.equal(scene.others().at(-1).text, '10-4');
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

test('cancel during enrollment is spoken and leaves the partner unenrolled', async () => {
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

test('re-enroll from someone else is not an instruction and never overwrites the voiceprint', async () => {
  const said = [];
  const enrolled = [];
  const scene = createSceneMemory();
  const loop = createVoiceLoop({
    transcribe: async () => ({ text: 'Hey Atlas, enroll my voice' }),
    router: { plan: async () => ({ parsed: { ok: false } }), execute: async () => ({}) },
    speak: async (s) => said.push(s),
    attributeSpeaker: async () => ({
      role: 'other',
      canInstruct: false,
      score: 0.1,
      embedding: [0, 1],
    }),
    enrollSpeaker: async () => enrolled.push('yes'),
    scene,
  });
  const r = await loop.onAudio(new Uint8Array([1]));
  assert.equal(r.type, 'scene');
  assert.deepEqual(said, []);
  assert.deepEqual(enrolled, []);
  assert.equal(scene.brief().includes('enroll my voice'), true);
});

test('quality.reliable does not override a matching partner score', async () => {
  const storage = memoryStore();
  const client = {
    embed: async (wav) => {
      if (String(wav).startsWith('enroll')) return [1, 0];
      return { embedding: [0.99, 0.1], quality: { reliable: false, snr_est: -8 } };
    },
  };
  const voice = createPartnerVoice({ client, storage, threshold: 0.5 });
  await voice.enroll(['enroll-a', 'enroll-b', 'enroll-c']);
  const pass = await voice.attribute('probe');
  assert.equal(pass.role, 'partner');
  assert.equal(pass.canInstruct, true);
});

test('uncertain attribution is not an instruction but is still transcribed', async () => {
  const said = [];
  const runs = [];
  const scene = createSceneMemory();
  const loop = createVoiceLoop({
    transcribe: async () => ({ text: 'Hey Atlas, route to Haslet' }),
    router: {
      plan: async () => ({
        parsed: { ok: true, kind: 'action', action: 'annotate_map' },
      }),
      execute: async () => (runs.push('ran'), { status: 'done' }),
    },
    speak: async (s) => said.push(s),
    attributeSpeaker: async () => ({
      role: 'uncertain',
      canInstruct: false,
      score: 0.4,
      embedding: [0.5, 0.5],
    }),
    scene,
  });
  const r = await loop.onAudio(new Uint8Array([1]));
  assert.equal(r.type, 'scene');
  assert.deepEqual(said, []);
  assert.deepEqual(runs, []);
  assert.equal(scene.others()[0].label, 'someone');
  assert.equal(scene.brief() !== SCENE_EMPTY, true);
});

test('what they said is a brief of other speakers only', () => {
  const scene = createSceneMemory();
  assert.equal(scene.brief(), SCENE_EMPTY);
  scene.add({
    text: 'Hey Atlas, clear the map',
    role: 'partner',
    embedding: [1, 0],
  });
  scene.add({
    text: 'watch the left side',
    role: 'other',
    embedding: [0, 1],
  });
  scene.add({
    text: 'still on the left',
    role: 'other',
    embedding: [0, 0.99],
  });
  const brief = scene.brief();
  assert.equal(brief.includes('Speaker 2 said: watch the left side'), true);
  assert.equal(brief.includes('still on the left'), true);
  assert.equal(brief.includes('clear the map'), false);
});
