/**
 * Browser microphone -> VAD -> 16 kHz WAV utterances, plus TTS playback with
 * barge-in (playback stops the moment the operator starts talking).
 * Browser-only; everything testable lives in vad.js / wav.js / voiceLoop.js.
 * @module gmri/voice/microphone
 */

import { createVad } from './vad.js';
import { encodeWav16, resampleLinear } from './wav.js';

/** Best-effort iOS audio session. After the mic is released, reset to playback
 * so media (TTS) can go to a paired Bluetooth device (ELEHEAR Beyond uses
 * A2DP for media, HFP for calls). Safari often reroutes to the speaker while
 * getUserMedia is open (WebKit 282939). */
/** Unlock playback during a user gesture so later TTS can autoplay on iOS. */
export async function unlockPlayback(doc = globalThis.document) {
  setAudioSession('playback');
  const Ctor =
    doc?.defaultView?.AudioContext ||
    doc?.defaultView?.webkitAudioContext ||
    globalThis.AudioContext;
  if (!Ctor) return;
  try {
    const ctx = new Ctor();
    if (ctx.state === 'suspended') await ctx.resume();
    await ctx.close();
  } catch {
    /* optional */
  }
}

export function setAudioSession(kind) {
  const s = globalThis.navigator?.audioSession;
  if (!s) return;
  try {
    if (kind === 'playback') {
      s.type = 'playback';
      s.type = 'auto';
    } else if (kind === 'record') s.type = 'auto';
  } catch {
    /* audioSession is optional */
  }
}

export function createSpeaker({ doc = globalThis.document } = {}) {
  let audio = null;
  let url = null;
  const stop = () => {
    if (audio) {
      audio.pause();
      audio = null;
    }
    if (url) {
      URL.revokeObjectURL(url);
      url = null;
    }
  };
  return {
    stop,
    /** Play WAV bytes; resolves when playback ends or is interrupted. */
    async play(wavBuffer) {
      stop();
      setAudioSession('playback');
      url = URL.createObjectURL(new Blob([wavBuffer], { type: 'audio/wav' }));
      audio = new (doc.defaultView?.Audio || Audio)(url);
      const el = audio;
      el.playsInline = true;
      el.setAttribute('playsinline', '');
      return new Promise((resolve) => {
        el.onended = el.onpause = el.onerror = () => resolve();
        el.play().catch(() => resolve());
      });
    },
  };
}

/**
 * Start listening. Needs a user gesture once (browser rule) unless the kiosk
 * grants microphone permission up front.
 * @returns {Promise<{stop: () => void}>}
 */
export async function startMicrophone({
  onUtterance,
  onSpeechStart = () => {},
}) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
    },
  });
  // Phone mic on purpose: ELEHEAR Beyond does not expose raw aid-mic
  // channels to a web app. Releasing tracks in stop() lets iOS leave HFP.
  setAudioSession('record');
  const ctx = new AudioContext();
  const source = ctx.createMediaStreamSource(stream);
  // ScriptProcessor is deprecated but universally available; an AudioWorklet
  // port is a drop-in later.
  const node = ctx.createScriptProcessor(2048, 1, 1);
  const vad = createVad({
    sampleRate: ctx.sampleRate,
    onSpeechStart,
    onUtterance: (samples) =>
      onUtterance(
        encodeWav16(resampleLinear(samples, ctx.sampleRate, 16000), 16000),
      ),
  });
  node.onaudioprocess = (e) =>
    vad.push(Float32Array.from(e.inputBuffer.getChannelData(0)));
  source.connect(node);
  node.connect(ctx.destination);
  return {
    stop() {
      node.disconnect();
      source.disconnect();
      stream.getTracks().forEach((t) => t.stop());
      ctx.close();
      setAudioSession('playback');
    },
  };
}
