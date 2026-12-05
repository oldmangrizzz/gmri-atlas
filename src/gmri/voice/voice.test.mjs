import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeWav16, resampleLinear } from './wav.js';
import { createVad } from './vad.js';
import { confirmationOf, readBackText } from './readBack.js';
import { createVoiceLoop } from './voiceLoop.js';
import { readVoiceConfig } from './services.js';
import { hasWakeWord } from '../commandGrammar.js';
import { LAYA_UNREACHABLE_NOTICE } from '../commandRouter.js';

test('WAV encoding: header and length', () => {
  const wav = encodeWav16(new Float32Array([0, 0.5, -0.5, 1]), 16000);
  assert.equal(wav.length, 44 + 8);
  assert.equal(String.fromCharCode(...wav.slice(0, 4)), 'RIFF');
  const v = new DataView(wav.buffer);
  assert.equal(v.getUint32(24, true), 16000);
  assert.equal(v.getInt16(44 + 6, true), 0x7fff);
  assert.equal(
    resampleLinear(new Float32Array(48000), 48000, 16000).length,
    16000,
  );
});

test('VAD cuts one utterance out of silence-speech-silence and fires barge-in', () => {
  const sr = 16000;
  const frame = (amp) =>
    Float32Array.from({ length: 320 }, (_, i) => amp * Math.sin(i / 3));
  const got = [];
  let starts = 0;
  const vad = createVad({
    sampleRate: sr,
    onUtterance: (s) => got.push(s),
    onSpeechStart: () => starts++,
  });
  for (let i = 0; i < 50; i++) vad.push(frame(0.001));
  for (let i = 0; i < 40; i++) vad.push(frame(0.3)); // 0.8 s speech
  for (let i = 0; i < 50; i++) vad.push(frame(0.001));
  assert.equal(starts, 1);
  assert.equal(got.length, 1);
  assert.ok(got[0].length >= 40 * 320);
  // A click shorter than minSpeechMs is dropped.
  vad.push(frame(0.3));
  for (let i = 0; i < 50; i++) vad.push(frame(0.001));
  assert.equal(got.length, 1);
});

test('confirmation words, including radio speech and ASR forms', () => {
  for (const y of [
    'Yes.',
    'yeah',
    'Confirm',
    '10-4',
    '104',
    '10 4',
    'ten four',
    'copy that',
    'Roger',
    'go ahead',
    'Hey Atlas, yes',
  ])
    assert.equal(confirmationOf(y), 'yes', y);
  for (const n of [
    'No.',
    'cancel',
    'negative',
    'scratch that',
    'never mind',
    'Abort',
  ])
    assert.equal(confirmationOf(n), 'no', n);
  assert.equal(confirmationOf('show me Dallas'), null);
});

test('read-back text names the action and asks for confirmation', () => {
  assert.equal(
    readBackText({ action: 'fly_to_location', args: { query: 'Haslet' } }),
    'Show Haslet. Confirm?',
  );
  assert.equal(
    readBackText({
      action: 'annotate_map',
      args: {
        annotations: [
          {
            type: 'route',
            points: [{ target: 'Burleson' }, { target: 'Haslet' }],
          },
        ],
      },
    }),
    'Route from Burleson to Haslet. Confirm?',
  );
  assert.equal(
    readBackText({
      action: 'annotate_map',
      args: {
        annotations: [
          {
            type: 'route',
            points: [
              { target: 'your location', here: true, lat: 32.75, lon: -97.33 },
              { target: 'Haslet' },
            ],
          },
        ],
      },
    }),
    'Route to Haslet from your location. Confirm?',
  );
  assert.equal(
    readBackText({ action: 'x', readBack: 'Route Burleson to Haslet: 75 km.' }),
    'Route Burleson to Haslet: 75 km. Confirm?',
  );
  assert.equal(hasWakeWord('Hey Atlas, show me Fort Worth'), true);
  assert.equal(hasWakeWord('show me Fort Worth'), false);
});

function fakeRouter() {
  const ran = [];
  return {
    ran,
    async plan(text) {
      if (/show me (.+)/i.test(text)) {
        const target = /show me (.+?)[.]?$/i.exec(text)[1];
        return {
          parsed: { ok: true, action: 'fly_to_location', args: { target } },
          via: 'grammar',
        };
      }
      return { parsed: { ok: false, kind: 'no_match' }, via: 'grammar' };
    },
    async execute(planned, utterance) {
      if (planned.parsed.ok) ran.push(planned.parsed.args.target);
      return {
        status: planned.parsed.ok ? 'done' : 'no_match',
        say: planned.parsed.ok ? null : "I didn't catch a command.",
      };
    },
  };
}

test('voice loop: wake word required, read back, yes runs, no cancels, nothing runs without yes', async () => {
  const said = [];
  const router = fakeRouter();
  let t = 0;
  const loop = createVoiceLoop({
    transcribe: async () => ({}),
    router,
    speak: async (s) => said.push(s),
    now: () => t,
  });
  assert.equal((await loop.onText('show me Dallas')).type, 'ignored');
  assert.equal(
    (await loop.onText('Hey Atlas, show me Haslet')).type,
    'readback',
  );
  assert.equal(said.at(-1), 'Show Haslet. Confirm?');
  assert.deepEqual(router.ran, []);
  assert.equal((await loop.onText('uh what')).type, 'awaiting_confirmation');
  assert.equal((await loop.onText('Yes.')).type, 'done');
  assert.deepEqual(router.ran, ['Haslet']);
  await loop.onText('Hey Atlas, show me Burleson');
  assert.equal((await loop.onText('negative')).type, 'cancelled');
  assert.deepEqual(router.ran, ['Haslet']);
  // Read-back expires: a late "yes" does not run anything.
  await loop.onText('Hey Atlas, show me Azle');
  t += 11000;
  assert.equal((await loop.onText('yes')).type, 'ignored');
  assert.deepEqual(router.ran, ['Haslet']);
});


test('typed onText skips the wake word, confirms, and a new command replaces pending', async () => {
  const said = [];
  const router = fakeRouter();
  const loop = createVoiceLoop({
    transcribe: async () => ({}),
    router,
    speak: async (s) => said.push(s),
  });
  const opts = { requireWake: false, confirmMs: 180000 };
  assert.equal((await loop.onText('show me Dallas', opts)).type, 'readback');
  assert.equal(said.at(-1), 'Show Dallas. Confirm?');
  assert.deepEqual(router.ran, []);
  assert.equal((await loop.onText('show me Haslet', opts)).type, 'readback');
  assert.equal(said.at(-1), 'Show Haslet. Confirm?');
  assert.equal((await loop.onText('yes', opts)).type, 'done');
  assert.deepEqual(router.ran, ['Haslet']);
});

test('confirm window opens after a long read-back finishes speaking', async () => {
  let t = 0;
  const router = fakeRouter();
  const loop = createVoiceLoop({
    router,
    now: () => t,
    speak: async () => {
      t += 25000;
    },
  });
  assert.equal(
    (await loop.onText('Hey Atlas, show me Haslet')).type,
    'readback',
  );
  t += 3000;
  assert.equal((await loop.onText('Yes.')).type, 'done');
  assert.deepEqual(router.ran, ['Haslet']);
});

test('voice loop speaks misses instead of running them, and audio goes through ASR', async () => {
  const said = [];
  const router = fakeRouter();
  const loop = createVoiceLoop({
    transcribe: async () => ({ text: 'Hey Atlas, flibber' }),
    router,
    speak: async (s) => said.push(s),
  });
  const r = await loop.onAudio(new Uint8Array(44));
  assert.equal(r.type, 'answer');
  assert.equal(said.at(-1), "I didn't catch a command.");
});

test('voice config: off by default, sticky when set, "off" clears', () => {
  const m = new Map();
  const storage = {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => m.set(k, v),
    removeItem: (k) => m.delete(k),
  };
  assert.deepEqual(
    { ...readVoiceConfig({ search: '', storage }) },
    { asr: null, tts: null, route: null, laya: null },
  );
  readVoiceConfig({
    search:
      '?gmri_asr=https://asr.local&gmri_tts=javascript:alert(1)&gmri_route=http://x',
    storage,
  });
  const c = readVoiceConfig({ search: '', storage });
  assert.equal(c.asr, 'https://asr.local');
  assert.equal(c.tts, null);
  assert.equal(c.route, null); // plain http is blocked by the page CSP; use /api/gmri
  assert.equal(readVoiceConfig({ search: '?gmri_asr=off', storage }).asr, null);
  const local = readVoiceConfig({ search: '?gmri_voice=local', storage });
  assert.deepEqual(
    [local.asr, local.tts, local.route, local.laya],
    ['/api/gmri', '/api/gmri', '/api/gmri', '/api/gmri'],
  );
  assert.equal(
    readVoiceConfig({ search: '?gmri_voice=off', storage }).asr,
    null,
  );
});

test('area awareness briefings are spoken without a confirm step', async () => {
  const said = [];
  const executed = [];
  const loop = createVoiceLoop({
    transcribe: async () => ({}),
    router: {
      async plan() {
        return {
          parsed: {
            ok: true,
            kind: 'briefing',
            action: 'area_awareness',
            args: { here: true },
          },
        };
      },
      async execute(planned) {
        executed.push(planned.parsed.action);
        return { status: 'briefed', say: 'Around you. Heat Advisory.' };
      },
    },
    speak: async (s) => said.push(s),
  });
  const r = await loop.onText("Hey Atlas, what's around me");
  assert.equal(r.type, 'answer');
  assert.deepEqual(executed, ['area_awareness']);
  assert.equal(said.at(-1), 'Around you. Heat Advisory.');
  assert.equal(
    said.some((s) => /Confirm\?/.test(s)),
    false,
  );
});

test('Laya fallback notice is spoken, then Confirm? read-back still waits for yes/10-4/copy', async () => {
  const said = [];
  const executed = [];
  const loop = createVoiceLoop({
    transcribe: async () => ({}),
    router: {
      async plan() {
        return {
          notice: LAYA_UNREACHABLE_NOTICE,
          via: 'grammar',
          parsed: {
            ok: true,
            kind: 'action',
            action: 'fly_to_location',
            args: { query: 'Haslet', viewMode: 'close' },
          },
        };
      },
      async execute(planned) {
        executed.push(planned.parsed.action);
        return { status: 'done', say: 'Done.' };
      },
    },
    speak: async (s) => said.push(s),
  });
  const readback = await loop.onText('Hey Atlas, route to Haslet');
  assert.equal(readback.type, 'readback');
  assert.deepEqual(said, [LAYA_UNREACHABLE_NOTICE, 'Show Haslet. Confirm?']);
  assert.deepEqual(executed, []);
  said.length = 0;
  const yes = await loop.onText('10-4');
  assert.equal(yes.type, 'done');
  assert.deepEqual(executed, ['fly_to_location']);
  assert.equal(said.at(-1), 'Done.');
});

test('Laya fallback notice is spoken for around-me without a confirm step', async () => {
  const said = [];
  const loop = createVoiceLoop({
    transcribe: async () => ({}),
    router: {
      async plan() {
        return {
          notice: LAYA_UNREACHABLE_NOTICE,
          via: 'grammar',
          parsed: {
            ok: true,
            kind: 'briefing',
            action: 'area_awareness',
            args: { here: true },
          },
        };
      },
      async execute() {
        return { status: 'briefed', say: 'Around you. Heat Advisory.' };
      },
    },
    speak: async (s) => said.push(s),
  });
  const r = await loop.onText("Hey Atlas, what's around me");
  assert.equal(r.type, 'answer');
  assert.deepEqual(said, [
    LAYA_UNREACHABLE_NOTICE,
    'Around you. Heat Advisory.',
  ]);
});
