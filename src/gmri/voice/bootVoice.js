/**
 * Build the local voice/routing pieces from configuration (services.js). Every
 * piece is optional: with nothing configured, Atlas mode behaves exactly as the
 * typed prototype did.
 * @module gmri/voice/bootVoice
 */

import { createLayaIntentClassifier } from '../explainBackends.js';
import {
  createAsrClient,
  createRouteClient,
  createTtsClient,
  readVoiceConfig,
} from './services.js';
import { createVoiceLoop } from './voiceLoop.js';
import {
  createSpeakerClient,
  createSpeakerGate,
  readSpeakerConfig,
} from './speakerVerify.js';

export function setupVoice({
  doc = globalThis.document,
  config = readVoiceConfig(),
} = {}) {
  const asr = config.asr ? createAsrClient({ url: config.asr }) : null;
  const tts = config.tts ? createTtsClient({ url: config.tts }) : null;
  const route = config.route ? createRouteClient({ url: config.route }) : null;
  const speakerCfg = readSpeakerConfig();
  const speakerGate =
    speakerCfg.enabled && speakerCfg.url
      ? createSpeakerGate({
          client: createSpeakerClient({ url: speakerCfg.url }),
        })
      : null;
  // Check enrollment at call time so a just-finished enroll starts gating
  // in this same session. Unenrolled (or flag-off) traffic is unchanged.
  const verifySpeaker = speakerGate
    ? async (wav) => {
        if (!speakerGate.isEnrolled()) return { ok: true, skipped: true };
        return speakerGate.verify(wav);
      }
    : null;
  const enrollSpeaker = speakerGate ? (wavs) => speakerGate.enroll(wavs) : null;
  let speaker = null;
  const speak = tts
    ? async (text) => {
        const { createSpeaker } = await import('./microphone.js');
        speaker ||= createSpeaker({ doc });
        await speaker.play(await tts.speak(text));
      }
    : null;
  return {
    config,
    laya: config.laya
      ? createLayaIntentClassifier({ baseUrl: config.laya })
      : null,
    speaker: speakerGate,
    snapPlace: asr ? (text) => asr.snap(text) : null,
    routePlanner: route,
    speak,
    /** Hands-free control for the shell's Listen button, or null without ASR. */
    voiceControl(router, onEvent) {
      if (!asr) return null;
      const loop = createVoiceLoop({
        transcribe: (wav) => asr.transcribe(wav),
        router,
        speak: speak || (async () => {}),
        onEvent,
        verifySpeaker,
        enrollSpeaker,
      });
      let mic = null;
      return {
        loop,
        label:
          // i18n-ignore: spoken GMRI Atlas prototype text (flag-gated), English until translated
          'Hands-free: say "Hey Atlas, ..." then yes or no. Powered by Desert Ant Labs.',
        async start() {
          const { startMicrophone, unlockPlayback } =
            await import('./microphone.js');
          await unlockPlayback(doc);
          const listen = async () => {
            mic = await startMicrophone({
              onUtterance: async (wav) => {
                // Release the mic before the read-back so iOS can play TTS
                // as media (A2DP to paired hearing aids) instead of staying
                // in a call-quality session.
                mic?.stop();
                mic = null;
                await loop.onAudio(wav);
                if (!mic) await listen();
              },
              onSpeechStart: () => speaker?.stop(),
            });
          };
          await listen();
        },
        stop() {
          mic?.stop();
          mic = null;
        },
      };
    },
  };
}
