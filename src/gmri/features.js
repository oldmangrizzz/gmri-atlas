/**
 * GMRI feature flags. Every flag defaults OFF, so a page without them runs
 * exactly as upstream does.
 *
 * Turn Atlas mode on with `?gmri=atlas` (sticky: it is remembered in
 * localStorage `gmri.atlas`) and off with `?gmri=off`. Intel mode (the full
 * upstream interface under the Atlas shell) is `?intel=1` / `?intel=0`,
 * remembered in `gmri.atlas.intel`.
 * @module gmri/features
 */

const ATLAS_KEY = 'gmri.atlas';
const INTEL_KEY = 'gmri.atlas.intel';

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
    write(store, ATLAS_KEY, null);
    write(store, INTEL_KEY, null);
  }
  const intel = params.get('intel');
  if (intel === '1') write(store, INTEL_KEY, '1');
  if (intel === '0') write(store, INTEL_KEY, null);
  const atlas = read(store, ATLAS_KEY) === '1';
  return Object.freeze({
    atlas,
    intel: atlas && read(store, INTEL_KEY) === '1',
  });
}

/** Persist Intel mode; the caller reloads, because omitted views are gone. */
export function setIntelMode(on, { storage } = {}) {
  write(safeStorage(storage), INTEL_KEY, on ? '1' : null);
}
