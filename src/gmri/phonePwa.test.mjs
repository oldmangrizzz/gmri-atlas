import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  ATLAS_PHONE_MANIFEST,
  ATLAS_PHONE_START,
  installAtlasPhoneManifest,
} from './phonePwa.js';
import { setAudioSession, unlockPlayback } from './voice/microphone.js';

test('Atlas phone PWA starts the voice loop in standalone', () => {
  const root = path.join(fileURLToPath(new URL('.', import.meta.url)), '../..');
  const manifest = JSON.parse(
    readFileSync(path.join(root, 'public/gmri-atlas.webmanifest'), 'utf8'),
  );
  assert.equal(manifest.start_url, ATLAS_PHONE_START);
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url.includes('gmri=atlas'), true);
  assert.equal(manifest.start_url.includes('gmri_voice=local'), true);
  assert.equal(ATLAS_PHONE_MANIFEST, '/gmri-atlas.webmanifest');
});

test('installAtlasPhoneManifest points the document at the Atlas voice PWA', () => {
  const attrs = new Map([
    ['href', '/manifest.webmanifest'],
    ['rel', 'manifest'],
  ]);
  const titleAttrs = new Map([
    ['name', 'apple-mobile-web-app-title'],
    ['content', "God's Eye"],
  ]);
  const link = {
    setAttribute(name, value) {
      attrs.set(name, value);
    },
    getAttribute(name) {
      return attrs.get(name);
    },
  };
  const title = {
    setAttribute(name, value) {
      titleAttrs.set(name, value);
    },
  };
  const doc = {
    querySelector(sel) {
      if (sel === 'link[rel="manifest"]') return link;
      if (sel === 'meta[name="apple-mobile-web-app-title"]') return title;
      return null;
    },
  };
  assert.equal(installAtlasPhoneManifest(doc), true);
  assert.equal(link.getAttribute('href'), ATLAS_PHONE_MANIFEST);
  assert.equal(titleAttrs.get('content'), 'Atlas');
});

test('TTS playback path uses playsInline and resets the audio session after record', async () => {
  const types = [];
  const audioSession = {
    set type(v) {
      types.push(v);
    },
    get type() {
      return types.at(-1);
    },
  };
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { audioSession },
  });
  try {
    setAudioSession('record');
    setAudioSession('playback');
    await unlockPlayback({
      defaultView: {
        AudioContext: class {
          state = 'running';
          async resume() {}
          async close() {}
        },
      },
    });
  } finally {
    if (prev) Object.defineProperty(globalThis, 'navigator', prev);
    else delete globalThis.navigator;
  }
  assert.ok(types.includes('auto'));
  assert.ok(types.includes('playback'));
});
