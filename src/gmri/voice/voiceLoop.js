/**
 * Hands-free voice loop: utterance -> ASR -> plan -> spoken read-back ->
 * spoken yes/no -> execute -> spoken result. No screen or phone needed.
 *
 * A new command must open with the wake word ("Hey Atlas ..."), so ordinary
 * conversation near the mic never moves the map. While a read-back is
 * pending, the reply ("yes"/"confirm"/"10-4" or "no"/"cancel") needs no wake
 * word. A pending read-back expires after `confirmMs` and is cancelled.
 * Holds only the one pending plan; no conversation memory.
 * @module gmri/voice/voiceLoop
 */

import { hasWakeWord } from '../commandGrammar.js';
import { confirmationOf, readBackText } from './readBack.js';
import {
  ENROLL_CANCELLED,
  ENROLL_DONE,
  ENROLL_PROMPT,
  MIN_ENROLL_UTTERANCES,
  UNVERIFIED_NOTICE,
  enrollProgressNotice,
  isEnrollCommand,
} from './speakerVerify.js';

/**
 * @param {object} d
 * @param {(wav: Uint8Array) => Promise<{text: string}>} d.transcribe
 * @param {{plan: Function, execute: Function}} d.router
 * @param {(text: string) => Promise<void>} d.speak
 * @param {(event: object) => void} [d.onEvent] UI hook: heard/readback/done/...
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
  verifySpeaker = null,
  enrollSpeaker = null,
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

  async function onText(text) {
    const heard = String(text || '').trim();
    if (!heard) return { type: 'empty' };
    onEvent({ type: 'heard', text: heard });

    if (pending && now() - pending.at > confirmMs) {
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
      if (!hasWakeWord(heard)) {
        // i18n-ignore: spoken GMRI Atlas prototype text (flag-gated), English until translated
        await say('Say yes or no.');
        return { type: 'awaiting_confirmation' };
      }
      pending = null; // a fresh wake-word command replaces the pending one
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
    if (requireWake && !hasWakeWord(heard)) {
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

          const needsGate = Boolean(pending) || (heard && hasWakeWord(heard));
          // A failed verify is spoken; it never silently drops a command
          // (including a life-safety one) or a pending yes/10-4.
          if (verifySpeaker && needsGate) {
            const verdict = await verifySpeaker(wav);
            if (verdict && verdict.ok === false) {
              onEvent({ type: 'unverified', score: verdict.score });
              await say(UNVERIFIED_NOTICE);
              return { type: 'unverified', score: verdict.score };
            }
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
    onText: (text) => (busy = busy.then(() => onText(text))),
    get pending() {
      return pending ? { utterance: pending.utterance, at: pending.at } : null;
    },
  };
}
