/**
 * Typed-chat entry to the same pipeline as voice: gazetteer snap -> Laya ->
 * deterministic actions -> Confirm? -> local explain. Never OpenAI/Gemini.
 * @module gmri/localText
 */

import { readGmriFeatures } from './features.js';

const TYPED_OPTS = Object.freeze({ requireWake: false, confirmMs: 180000 });

/** True in Atlas mode, or when the Atlas pipeline has already mounted. */
export function shouldUseLocalTextPipeline({ features } = {}) {
  const f = features || readGmriFeatures();
  if (f?.atlas) return true;
  return Boolean(globalThis.__gmriAtlas);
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
