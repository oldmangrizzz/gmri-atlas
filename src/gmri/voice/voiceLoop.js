/**
 * Hands-free voice loop: listen -> enhance (on the service) -> transcribe
 * every speaker -> attribute -> plan/read-back only for the partner.
 *
 * A person hears everyone at once. This loop does the same: every utterance
 * is transcribed into session scene memory. Only the enrolled partner's
 * attributed words can issue or confirm a command (so nobody else can
 * trigger or "10-4" one). Uncertain attribution is treated as not-the-
 * partner for commands, but the words are still kept. Other speech is
 * available to "what did they say" and to the explanation model.
 *
 * A new command from the partner must open with the wake word ("Hey Atlas
 * ..."). While a read-back is pending, the partner's reply ("yes" /
 * "confirm" / "10-4" or "no" / "cancel") needs no wake word. A pending
 * read-back expires after `confirmMs` and is cancelled. Holds only the
 * one pending plan. Scene memory is session-only and is not a mind.
 * @module gmri/voice/voiceLoop
 */

import { hasWakeWord } from '../commandGrammar.js';
import { confirmationOf, readBackText } from './readBack.js';
import {
  ENROLL_CANCELLED,
  ENROLL_DONE,
  ENROLL_PROMPT,
  MIN_ENROLL_UTTERANCES,
  enrollProgressNotice,
  isEnrollCommand,
} from './listening.js';

/**
 * @param {object} d
 * @param {(wav: Uint8Array) => Promise<{text: string}>} d.transcribe
 * @param {{plan: Function, execute: Function}} d.router
 * @param {(text: string) => Promise<void>} d.speak
 * @param {(event: object) => void} [d.onEvent] UI hook: heard/readback/done/...
 * @param {(wav: Uint8Array) => Promise<object>} [d.attributeSpeaker]
 * @param {{add: Function, brief?: Function, clear?: Function}} [d.scene]
 */
export function createVoiceLoop({
  transcribe,
  router,
  speak,
  onEvent = () => {},
  agentStamp = 'operator-voice',
  confirmMs = 10000,
  requireWake = true,
  now = () => Date.now(),
  attributeSpeaker = null,
  enrollSpeaker = null,
  scene = null,
} = {}) {
  let pending = null; // {planned, utterance, at}
  let enrolling = null; // { wavs: Uint8Array[] }
  let busy = Promise.resolve();

  async function say(text) {
    if (!text) return;
    try {
      await speak(text);
    } catch (error) {
      onEvent({ type: 'tts_error', error: String(error?.message || error) });
    }
  }

  async function onText(text, opts = {}) {
    const heard = String(text || '').trim();
    if (!heard) return { type: 'empty' };
    const mustWake = opts.requireWake ?? requireWake;
    const windowMs = opts.confirmMs ?? confirmMs;
    onEvent({ type: 'heard', text: heard });

    if (pending && now() - pending.at > windowMs) {
      pending = null;
      onEvent({ type: 'expired' });
    }
    if (pending) {
      const answer = confirmationOf(heard);
      if (answer === 'yes') {
        const { planned, utterance } = pending;
        pending = null;
        const receipt = await router.execute(planned, utterance, {
          agentStamp,
        });
        onEvent({ type: 'done', receipt });
        const said =
          receipt.status === 'done'
            ? 'Done.' // i18n-ignore: spoken prototype text
            : receipt.say || 'That did not work.'; // i18n-ignore: spoken prototype text
        await say(said);
        return { type: 'done', receipt };
      }
      if (answer === 'no') {
        pending = null;
        onEvent({ type: 'cancelled' });
        // i18n-ignore: spoken GMRI Atlas prototype text (flag-gated), English until translated
        await say('Cancelled.');
        return { type: 'cancelled' };
      }
      if (mustWake && !hasWakeWord(heard)) {
        // i18n-ignore: spoken GMRI Atlas prototype text (flag-gated), English until translated
        await say('Say yes or no.');
        return { type: 'awaiting_confirmation' };
      }
      pending = null; // a fresh command replaces the pending one
    }

    if (enrolling) {
      if (confirmationOf(heard) === 'no') {
        enrolling = null;
        onEvent({ type: 'enroll_cancelled' });
        await say(ENROLL_CANCELLED);
        return { type: 'enroll_cancelled' };
      }
      // i18n-ignore: spoken GMRI Atlas prototype text (flag-gated), English until translated
      await say('Please speak the phrase.');
      return { type: 'enroll_need_audio' };
    }
    if (mustWake && !hasWakeWord(heard)) {
      onEvent({ type: 'ignored', text: heard });
      return { type: 'ignored' };
    }
    if (enrollSpeaker && isEnrollCommand(heard)) {
      pending = null;
      enrolling = { wavs: [] };
      onEvent({ type: 'enroll_start' });
      await say(ENROLL_PROMPT);
      return { type: 'enroll_start' };
    }
    const planned = await router.plan(heard, { agentStamp });
    if (planned.notice) await say(planned.notice);
    if (planned.parsed?.ok && planned.parsed.kind !== 'briefing') {
      const mine = { planned, utterance: heard, at: now() };
      pending = mine;
      const text = readBackText({
        ...planned.parsed,
        readBack: planned.readBack,
      });
      onEvent({ type: 'readback', text, planned });
      await say(text);
      // The confirm window opens when the read-back has finished speaking,
      // not when it was planned (a long route read-back runs ~20 s).
      if (pending === mine) mine.at = now();
      return { type: 'readback', text };
    }
    // Refusals, clarifications, explanations and misses are spoken, never run.
    const receipt = await router.execute(planned, heard, { agentStamp });
    onEvent({ type: 'answer', receipt });
    await say(receipt.say);
    return { type: 'answer', receipt };
  }

  return {
    /** Feed one utterance's audio (WAV bytes). Serialized: one at a time. */
    onAudio(wav) {
      busy = busy.then(async () => {
        try {
          const { text } = await transcribe(wav);
          const heard = String(text || '').trim();

          if (enrolling) {
            onEvent({ type: 'heard', text: heard });
            if (confirmationOf(heard) === 'no') {
              enrolling = null;
              onEvent({ type: 'enroll_cancelled' });
              await say(ENROLL_CANCELLED);
              return { type: 'enroll_cancelled' };
            }
            if (!heard) return { type: 'empty' };
            enrolling.wavs.push(wav);
            const collected = enrolling.wavs.length;
            onEvent({
              type: 'enroll_progress',
              collected,
              need: MIN_ENROLL_UTTERANCES,
            });
            if (collected >= MIN_ENROLL_UTTERANCES) {
              const clips = enrolling.wavs;
              enrolling = null;
              await enrollSpeaker(clips);
              onEvent({ type: 'enrolled', utterances: clips.length });
              await say(ENROLL_DONE);
              return { type: 'enrolled', utterances: clips.length };
            }
            await say(enrollProgressNotice(collected));
            return {
              type: 'enroll_progress',
              collected,
              need: MIN_ENROLL_UTTERANCES,
            };
          }

          let attribution = { role: 'skipped', canInstruct: true };
          if (attributeSpeaker) {
            attribution = await attributeSpeaker(wav);
          }
          if (heard && scene?.add) {
            scene.add({ text: heard, attribution, at: now() });
          }
          // Only the partner's attributed words can issue or confirm a
          // command. Everyone else's speech, and uncertain attribution,
          // stay in the scene and are not spoken as a rejection.
          if (
            attributeSpeaker &&
            attribution &&
            attribution.canInstruct === false
          ) {
            onEvent({
              type: 'scene',
              text: heard,
              attribution,
            });
            return { type: 'scene', text: heard, attribution };
          }
          return await onText(text);
        } catch (error) {
          onEvent({
            type: 'asr_error',
            error: String(error?.message || error),
          });
          return { type: 'error' };
        }
      });
      return busy;
    },
    onText: (text, opts) => (busy = busy.then(() => onText(text, opts))),
    get pending() {
      return pending ? { utterance: pending.utterance, at: pending.at } : null;
    },
  };
}
