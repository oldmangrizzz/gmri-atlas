// GMRI Atlas mode: flag defaults, layout data, and the shell over happy-dom.
import '../testSupport/registerDom.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readGmriFeatures, setIntelMode } from './features.js';
import {
  ATLAS_OMIT_VIEWS,
  HAZARD_LAYERS,
  LAYER_PRESETS,
  extractRouteSummary,
  formatRouteSummary,
  presetLayerIds,
} from './atlasLayout.js';
import { createAtlasShell } from './atlasShell.js';
import { createCommandRouter } from './commandRouter.js';
import { VOICE_TOGGLE_LAYER_IDS } from '../voice/layerManifest.js';
import { APPLICATION_VIEWS } from '../ui/views/index.js';

function memoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  };
}

test('Atlas defaults on and sticks local voice + Laya on a bare URL', () => {
  const s = memoryStorage();
  assert.deepEqual(readGmriFeatures({ search: '', storage: s }), {
    atlas: true,
    intel: false,
  });
  assert.equal(s.getItem('gmri.atlas'), '1');
  assert.equal(s.getItem('gmri.voice.asr'), '/api/gmri');
  assert.equal(s.getItem('gmri.voice.tts'), '/api/gmri');
  assert.equal(s.getItem('gmri.voice.route'), '/api/gmri');
  assert.equal(s.getItem('gmri.voice.laya'), '/api/gmri');
  assert.deepEqual(readGmriFeatures({ search: '', storage: null }), {
    atlas: true,
    intel: false,
  });
});

test('?gmri=atlas is sticky, ?gmri=off clears; intel needs atlas', () => {
  const off = memoryStorage();
  off.setItem('gmri.atlas', '0');
  assert.equal(
    readGmriFeatures({ search: '?intel=1', storage: off }).intel,
    false,
  );
  const s = memoryStorage();
  assert.deepEqual(readGmriFeatures({ search: '?gmri=atlas', storage: s }), {
    atlas: true,
    intel: false,
  });
  readGmriFeatures({ search: '?intel=1', storage: s });
  assert.deepEqual(readGmriFeatures({ search: '?gmri=atlas', storage: s }), {
    atlas: true,
    intel: true,
  });
  setIntelMode(false, { storage: s });
  assert.deepEqual(readGmriFeatures({ search: '', storage: s }), {
    atlas: true,
    intel: false,
  });
  assert.deepEqual(readGmriFeatures({ search: '?gmri=off', storage: s }), {
    atlas: false,
    intel: false,
  });
  assert.deepEqual(readGmriFeatures({ search: '', storage: s }), {
    atlas: false,
    intel: false,
  });
});

test('omitted views are real upstream views and never the map host', () => {
  for (const name of ATLAS_OMIT_VIEWS)
    assert.ok(Object.hasOwn(APPLICATION_VIEWS, name), name);
  assert.ok(!ATLAS_OMIT_VIEWS.includes('scene-chrome'));
});

test('presets and hazards name real toggleable layers', () => {
  const known = new Set(VOICE_TOGGLE_LAYER_IDS);
  for (const preset of LAYER_PRESETS)
    assert.deepEqual(
      presetLayerIds(preset),
      preset.layers,
      `${preset.id} has unknown ids`,
    );
  for (const id of HAZARD_LAYERS) assert.ok(known.has(id), id);
});

test('route summary is found in an action result and formatted honestly', () => {
  const r = extractRouteSummary({
    ok: true,
    results: [{ annotation: { distanceM: 4979, durationS: 358, mode: 'car' } }],
  });
  assert.deepEqual(r, {
    distanceM: 4979,
    durationS: 358,
    mode: 'car',
    fallback: false,
  });
  assert.equal(formatRouteSummary(r, 0).line, '5.0 km · 6 min · car');
  assert.match(
    formatRouteSummary({ ...r, fallback: true }, 0).line,
    /Straight line/,
  );
  assert.equal(formatRouteSummary(null).line, 'No active route');
  assert.equal(extractRouteSummary({ ok: true }), null);
});

function mountShell(runAction, features = { intel: false }) {
  document.body.replaceChildren();
  const router = createCommandRouter({ runAction });
  const toggles = [];
  const shell = createAtlasShell({
    doc: document,
    router,
    runAction,
    features,
    onIntelToggle: (on) => toggles.push(on),
    now: () => 0,
  });
  return { shell, toggles };
}

test('shell renders strip, collapsed panels, voice bar and intel toggle', () => {
  const { shell } = mountShell(async () => ({ ok: true }));
  const root = document.getElementById('gmri-atlas');
  assert.ok(root && document.body.classList.contains('gmri-atlas-mode'));
  assert.equal(
    root.querySelector('[data-field=priority]').textContent,
    'ROUTINE',
  );
  for (const id of ['gmri-layers', 'gmri-hazards']) {
    assert.equal(
      document.getElementById(id).getAttribute('data-collapsed'),
      'true',
    );
    assert.equal(document.getElementById(`${id}-body`).hidden, true);
  }
  assert.equal(
    root.querySelectorAll('.gmri-preset').length,
    LAYER_PRESETS.length,
  );
  assert.ok(root.querySelector('form.gmri-voicebar input.gmri-command'));
  assert.equal(shell.setPriority('FLASH'), true);
  assert.equal(shell.setPriority('nope'), false);
  shell.destroy();
  assert.equal(document.getElementById('gmri-atlas'), null);
  assert.ok(!document.body.classList.contains('gmri-atlas-mode'));
});

test('typed commands go through the router to the GEV runner and update the strip', async () => {
  const calls = [];
  const { shell } = mountShell(async (name, args) => {
    calls.push([name, args]);
    if (name === 'annotate_map')
      return {
        ok: true,
        results: [{ distanceM: 12000, durationS: 900, mode: 'car' }],
      };
    return { ok: true, say: 'ok' };
  });
  await shell.submit('show earthquakes');
  assert.deepEqual(calls[0], [
    'set_layer_visibility',
    { layerId: 'earthquakes', enabled: true },
  ]);
  assert.match(
    document.getElementById('gmri-hazards').textContent,
    /earthquakes/,
  );
  await shell.submit('route from A to B by car');
  assert.equal(calls[1][0], 'annotate_map');
  assert.equal(
    document.querySelector('[data-field=summary]').textContent,
    '12 km · 15 min · car',
  );
  assert.equal(
    document.querySelector('[data-field=next]').textContent,
    'Follow route',
  );
  await shell.submit('clear the map');
  assert.equal(shell.getState().route, null);
  const r = await shell.submit('banana phone');
  assert.equal(r.status, 'no_match');
  assert.equal(calls.length, 3);
});

test('a preset toggles each of its layers via set_layer_visibility', async () => {
  const calls = [];
  mountShell(async (name, args) => {
    calls.push([name, args]);
    return { ok: true };
  });
  const btn = document.querySelector('[data-preset=air-sea]');
  btn.click();
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(btn.getAttribute('aria-pressed'), 'true');
  assert.deepEqual(
    calls.map(([, a]) => a.layerId),
    presetLayerIds(LAYER_PRESETS.find((p) => p.id === 'air-sea')),
  );
  assert.ok(
    calls.every(([n, a]) => n === 'set_layer_visibility' && a.enabled === true),
  );
});

test('intel toggle reports the requested mode', () => {
  const { toggles } = mountShell(async () => ({ ok: true }), { intel: false });
  document.querySelector('.gmri-intel-toggle').click();
  assert.deepEqual(toggles, [true]);
});

test('boot glue is a no-op with the flag off (upstream unchanged)', async () => {
  // Atlas is on by default; this covers the explicit ?gmri=off setting.
  globalThis.localStorage?.setItem?.('gmri.atlas', '0');
  const { atlasOmitViews, mountAtlas } = await import('./bootAtlas.js');
  assert.deepEqual(atlasOmitViews(), []);
  let touched = false;
  const app = {
    getComponents: () => {
      touched = true;
      return {};
    },
  };
  assert.equal(await mountAtlas(app), null);
  assert.equal(touched, false);
});
