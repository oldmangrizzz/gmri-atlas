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
  createPartnerVoice,
  createSceneMemory,
  createSpeakerClient,
  readSpeakerConfig,
} from './listening.js';

export function setupVoice({
  doc = globalThis.document,
  config = readVoiceConfig(),
} = {}) {
  const asr = config.asr ? createAsrClient({ url: config.asr }) : null;
  const tts = config.tts ? createTtsClient({ url: config.tts }) : null;
  const route = config.route ? createRouteClient({ url: config.route }) : null;
  const speakerCfg = readSpeakerConfig();
  const scene = createSceneMemory();
  const partnerVoice =
    speakerCfg.enabled && speakerCfg.url
      ? createPartnerVoice({
          client: createSpeakerClient({ url: speakerCfg.url }),
        })
      : null;
  // Check enrollment at call time so a just-finished enroll starts
  // attributing in this same session. Unenrolled (or flag-off) traffic
  // is unchanged: every voice can still be an instruction.
  const attributeSpeaker = partnerVoice
    ? async (wav) => {
        if (!partnerVoice.isEnrolled())
          return { role: 'skipped', canInstruct: true };
        return partnerVoice.attribute(wav);
      }
    : null;
  const enrollSpeaker = partnerVoice
    ? (wavs) => partnerVoice.enroll(wavs)
    : null;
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
    speaker: partnerVoice,
    scene,
    snapPlace: asr ? (text) => asr.snap(text) : null,
    routePlanner: route,
    speak,
    /** Hands-free control for the shell's Listen button, or null without ASR. */
    voiceControl(router, onEvent) {
      const loop = createVoiceLoop({
        transcribe: asr
          ? (wav) => asr.transcribe(wav)
          : async () => ({ text: '' }),
        router,
        speak: speak || (async () => {}),
        onEvent,
        attributeSpeaker,
        enrollSpeaker,
        scene,
      });
      if (!asr) {
        return {
          loop,
          listening: false,
          // i18n-ignore: Atlas typed-command label, English-only
          label: 'Type a command, then yes or no to confirm.',
          async start() {},
          stop() {
            scene.clear();
          },
        };
      }
      let mic = null;
      const ctl = {
        loop,
        listening: false,
        label:
          // i18n-ignore: spoken GMRI Atlas prototype text (flag-gated), English until translated
          'Listening: say "Hey Atlas, ..." then yes or no. Powered by Desert Ant Labs.',
        async start() {
          const { startMicrophone, unlockPlayback } =
            await import('./microphone.js');
          await unlockPlayback(doc);
          ctl.listening = true;
          const listen = async () => {
            mic = await startMicrophone({
              onUtterance: async (wav) => {
                // Release the mic before the read-back so iOS can play TTS
                // as media (A2DP to paired hearing aids) instead of staying
                // in a call-quality session.
                mic?.stop();
                mic = null;
                await loop.onAudio(wav);
                if (!mic && ctl.listening) await listen();
              },
              onSpeechStart: () => speaker?.stop(),
            });
          };
          await listen();
        },
        stop() {
          ctl.listening = false;
          mic?.stop();
          mic = null;
          scene.clear();
        },
      };
      return ctl;
    },
  };
}
