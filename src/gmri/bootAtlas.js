/**
 * Atlas mode boot glue. main.js calls `atlasOmitViews()` before the
 * application is built and `mountAtlas(application)` after it starts. View
 * omission is a no-op when Atlas is off. The local command pipeline still
 * mounts (headless) so typed chat never depends on OpenAI or Gemini keys.
 * @module gmri/bootAtlas
 */

import { readGmriFeatures, setIntelMode } from './features.js';
import { ATLAS_OMIT_VIEWS } from './atlasLayout.js';
import { readCurrentLocation } from './currentLocation.js';
import { installAtlasPhoneManifest } from './phonePwa.js';
import { refreshCloudKeyPresence } from './localText.js';

let features;
const current = () => (features ||= readGmriFeatures());

/** Views to leave out of the page: none unless Atlas mode is on (and Intel off). */
export function atlasOmitViews() {
  const f = current();
  if (!f.atlas || f.intel) return [];
  // Dev-only hook for boot-testing other omission sets (scripts/gmri probe).
  const override = import.meta.env?.DEV
    ? globalThis.__GMRI_OMIT_OVERRIDE
    : null;
  return Array.isArray(override) ? [...override] : [...ATLAS_OMIT_VIEWS];
}

/** Mount the Atlas shell over a started application. Never throws. */
export async function mountAtlas(application, options = {}) {
  try {
    return await mountAtlasShell(application, options);
  } catch (error) {
    console.error(
      '[GMRI] Atlas mode failed to mount; GEV continues without it.',
      error,
    );
    return null;
  }
}

async function mountAtlasShell(
  application,
  { doc = globalThis.document } = {},
) {
  const f = current();
  const [
    { createAtlasShell },
    { createCommandRouter },
    { createSubQSavantExplainer },
    { createGisCloudAtlas },
    voiceKit,
  ] = await Promise.all([
    import('./atlasShell.js'),
    import('./commandRouter.js'),
    import('./explainBackends.js'),
    import('./giscloudAtlas.js'),
    import('./voice/bootVoice.js'),
    import('./atlas.css'),
  ]);
  void refreshCloudKeyPresence();
  if (f.atlas) installAtlasPhoneManifest(doc);
  const voiceSetup = voiceKit.setupVoice({ doc });
  const voiceCommands = application.getComponents?.().tools?.voiceCommands;
  if (typeof voiceCommands?.runner !== 'function') {
    console.warn('[GMRI] Atlas mode: no GEV action runner; shell not mounted.');
    return null;
  }
  const runAction = (name, args, options = {}) =>
    voiceCommands.runner(name, args, options);
  const receipts = [];
  let voiceCtl = null;
  const router = createCommandRouter({
    runAction,
    laya: voiceSetup.laya,
    snapPlace: voiceSetup.snapPlace,
    routePlanner: voiceSetup.routePlanner,
    areaAwareness: voiceSetup.routePlanner,
    sceneSpeech: voiceSetup.scene,
    getLocation: () => readCurrentLocation({ application }),
    explainer: createSubQSavantExplainer({
      baseUrl: '/api/gmri/subq',
    }),
    readContext: () => ({
      heardAround: voiceSetup.scene?.recent?.() || [],
    }),
    audit: (r) => {
      receipts.push(r);
      if (receipts.length > 50) receipts.shift();
    },
  });
  if (!f.atlas) {
    voiceCtl = voiceSetup.voiceControl(router, () => {});
    globalThis.__gmriAtlas = { shell: null, router, receipts, voice: voiceCtl };
    return { router, voice: voiceCtl, headless: true };
  }
  const shell = createAtlasShell({
    doc,
    router,
    runAction,
    features: f,
    onIntelToggle: (on) => {
      setIntelMode(on);
      globalThis.location?.reload();
    },
    speak: voiceSetup.speak,
    routePlanner: voiceSetup.routePlanner,
    getLocation: () => readCurrentLocation({ application }),
    voice: (voiceCtl = voiceSetup.voiceControl(router, (event) =>
      shell.voiceEvent(event),
    )),
    giscloud: createGisCloudAtlas({ application }),
  });
  globalThis.__gmriAtlas = { shell, router, receipts, voice: voiceCtl };
  return shell;
}
