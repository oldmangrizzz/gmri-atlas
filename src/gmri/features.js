/**
 * GMRI feature flags.
 *
 * Atlas mode is on by default and remembered in localStorage `gmri.atlas`,
 * so a bare host URL with no query still lands in Atlas (with local voice
 * and Laya). Turn it off with `?gmri=off` (also sticky). `?gmri=atlas`
 * turns it back on. Intel mode (the full upstream interface under the
 * Atlas shell) is `?intel=1` / `?intel=0`, remembered in `gmri.atlas.intel`.
 * @module gmri/features
 */

const ATLAS_KEY = 'gmri.atlas';
const INTEL_KEY = 'gmri.atlas.intel';
const VOICE_KEYS = ['asr', 'tts', 'route', 'laya'];
const LOCAL_VOICE = '/api/gmri';

function safeStorage(storage) {
  try {
    return storage ?? globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function read(storage, key) {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function write(storage, key, value) {
  try {
    if (value === null) storage?.removeItem(key);
    else storage?.setItem(key, value);
  } catch {
    /* Storage is optional. */
  }
}

/** When Atlas is on, keep local ASR/TTS/route/Laya so a bare URL still works. */
export function persistLocalVoiceBundle(storage) {
  const store = safeStorage(storage);
  for (const k of VOICE_KEYS) {
    const key = `gmri.voice.${k}`;
    if (!read(store, key)) write(store, key, LOCAL_VOICE);
  }
}

/**
 * @param {{search?: string, storage?: Storage|null}} [options]
 * @returns {{atlas: boolean, intel: boolean}}
 */
export function readGmriFeatures({ search, storage } = {}) {
  const store = safeStorage(storage);
  let params;
  try {
    params = new URLSearchParams(search ?? globalThis.location?.search ?? '');
  } catch {
    params = new URLSearchParams();
  }
  const gmri = params.get('gmri');
  if (gmri === 'atlas') write(store, ATLAS_KEY, '1');
  if (gmri === 'off') {
    write(store, ATLAS_KEY, '0');
    write(store, INTEL_KEY, null);
  }
  const intel = params.get('intel');
  if (intel === '1') write(store, INTEL_KEY, '1');
  if (intel === '0') write(store, INTEL_KEY, null);
  const stored = read(store, ATLAS_KEY);
  // Default on (and then sticky) so https://host:8443/ with no query is Atlas.
  const atlas = stored === '0' ? false : stored === '1' || stored == null;
  if (atlas && stored == null) write(store, ATLAS_KEY, '1');
  if (atlas) persistLocalVoiceBundle(store);
  return Object.freeze({
    atlas,
    intel: atlas && read(store, INTEL_KEY) === '1',
  });
}

/** Persist Intel mode; the caller reloads, because omitted views are gone. */
export function setIntelMode(on, { storage } = {}) {
  write(safeStorage(storage), INTEL_KEY, on ? '1' : null);
}
