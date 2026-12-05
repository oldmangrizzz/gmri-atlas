/**
 * Typed-chat entry to the same pipeline as voice: gazetteer snap -> Laya ->
 * deterministic actions -> Confirm? -> local explain. Never OpenAI/Gemini.
 * @module gmri/localText
 */

import { readGmriFeatures } from './features.js';

const TYPED_OPTS = Object.freeze({ requireWake: false, confirmMs: 180000 });

let cachedCloudKeys;

function chatProviderSet(keys) {
  if (!Array.isArray(keys)) return false;
  return keys.some((k) => {
    const id = String(k?.id || '');
    const vars = (k?.envVars || []).join(' ');
    return k.set && /openai|gemini/i.test(`${id} ${vars}`);
  });
}

/** Cache whether OpenAI or Gemini keys are present (from /api/setup/status). */
export async function refreshCloudKeyPresence({ fetchImpl } = {}) {
  try {
    const res = await (fetchImpl || globalThis.fetch)('/api/setup/status', {
      credentials: 'same-origin',
    });
    if (!res.ok) {
      cachedCloudKeys = false;
      return false;
    }
    const body = await res.json();
    cachedCloudKeys = chatProviderSet(body?.keys);
    return cachedCloudKeys;
  } catch {
    cachedCloudKeys = false;
    return false;
  }
}

export function noteCloudKeys(present) {
  cachedCloudKeys = Boolean(present);
}

/**
 * True in Atlas mode, or when OpenAI/Gemini keys are known to be absent.
 * Presence of the headless Atlas pipeline alone is not enough — `?gmri=off`
 * with keys must still use upstream chat.
 */
export function shouldUseLocalTextPipeline({ features, cloudKeys } = {}) {
  const f = features || readGmriFeatures();
  if (f?.atlas) return true;
  if (typeof cloudKeys === 'boolean') return !cloudKeys;
  if (typeof cachedCloudKeys === 'boolean') return !cachedCloudKeys;
  return false;
}

function sayFrom(event) {
  if (!event) return '';
  if (event.text) return event.text;
  if (event.receipt?.say) return event.receipt.say;
  if (event.type === 'cancelled') return 'Cancelled.';
  if (event.type === 'awaiting_confirmation') return 'Say yes or no.';
  if (event.type === 'done') return event.receipt?.say || 'Done.';
  return event.receipt?.say || '';
}

/** Start or stop the local Atlas listen loop (never OpenAI/Gemini realtime). */
export function localAtlasVoice() {
  return globalThis.__gmriAtlas?.voice || null;
}

/**
 * Run one typed utterance (a chat line, search, or chip) through the Atlas
 * voice loop. Rejects if the local pipeline is not mounted.
 */
export async function runLocalTypedCommand(text) {
  const value = String(text || '').trim();
  if (!value) return { type: 'empty', say: '' };
  const loop = globalThis.__gmriAtlas?.voice?.loop;
  if (typeof loop?.onText !== 'function') {
    throw new Error('Local command pipeline is not ready.');
  }
  const event = await loop.onText(value, TYPED_OPTS);
  return { ...event, say: sayFrom(event) };
}
