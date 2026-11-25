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

export function setupVoice({
  doc = globalThis.document,
  config = readVoiceConfig(),
} = {}) {
  const asr = config.asr ? createAsrClient({ url: config.asr }) : null;
  const tts = config.tts ? createTtsClient({ url: config.tts }) : null;
  const route = config.route ? createRouteClient({ url: config.route }) : null;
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
      });
      let mic = null;
      return {
        loop,
        // i18n-ignore: spoken GMRI Atlas prototype text (flag-gated), English until translated
        label: 'Hands-free: say "Hey GEV, ..." then yes or no',
        async start() {
          const { startMicrophone } = await import('./microphone.js');
          mic = await startMicrophone({
            onUtterance: (wav) => loop.onAudio(wav),
            onSpeechStart: () => speaker?.stop(), // barge-in
          });
        },
        stop() {
          mic?.stop();
          mic = null;
        },
      };
    },
  };
}
