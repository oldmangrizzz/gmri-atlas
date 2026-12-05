/**
 * Hands-free utterance segmentation (no push-to-talk). Energy gate with an
 * adaptive noise floor: speech starts when frame energy rises well above the
 * floor and ends after a stretch of quiet. This is the simple first stage; the
 * extreme-noise path (target-speaker extraction keyed to the enrolled voice)
 * is in the speaker-verification design, not built yet.
 * @module gmri/voice/vad
 */

const rms = (frame) => {
  let s = 0;
  for (let i = 0; i < frame.length; i++) s += frame[i] * frame[i];
  return Math.sqrt(s / Math.max(1, frame.length));
};

/**
 * @param {object} o
 * @param {number} o.sampleRate
 * @param {(samples: Float32Array) => void} o.onUtterance
 * @param {() => void} [o.onSpeechStart] e.g. barge-in: stop TTS playback
 */
export function createVad({
  sampleRate,
  onUtterance,
  onSpeechStart = () => {},
  startRatio = 3.0,
  minFloor = 0.003,
  hangMs = 700,
  minSpeechMs = 250,
  maxSpeechMs = 15000,
  preRollMs = 200,
} = {}) {
  let floor = minFloor;
  let speaking = false;
  let quietMs = 0;
  let chunks = [];
  let speechMs = 0; // whole segment, for the max-length cut
  let voicedMs = 0; // loud frames only, for the min-length check
  const pre = [];
  let preMs = 0;

  function flush() {
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const out = new Float32Array(total);
    let o = 0;
    for (const c of chunks) {
      out.set(c, o);
      o += c.length;
    }
    const keep = voicedMs >= minSpeechMs;
    speaking = false;
    chunks = [];
    speechMs = 0;
    voicedMs = 0;
    quietMs = 0;
    if (keep) onUtterance(out);
  }

  return {
    get speaking() {
      return speaking;
    },
    get floor() {
      return floor;
    },
    push(frame) {
      const ms = (frame.length / sampleRate) * 1000;
      const e = rms(frame);
      const loud = e > Math.max(minFloor, floor) * startRatio;
      if (!speaking) {
        // Track the noise floor only while nobody is talking.
        floor = Math.max(minFloor, floor * 0.95 + e * 0.05);
        pre.push(frame);
        preMs += ms;
        while (preMs > preRollMs && pre.length > 1)
          preMs -= (pre.shift().length / sampleRate) * 1000;
        if (loud) {
          speaking = true;
          chunks = pre.splice(0);
          preMs = 0;
          speechMs = ms;
          voicedMs = ms;
          quietMs = 0;
          onSpeechStart();
        }
        return;
      }
      chunks.push(frame);
      speechMs += ms;
      if (loud) voicedMs += ms;
      quietMs = loud ? 0 : quietMs + ms;
      if (quietMs >= hangMs || speechMs >= maxSpeechMs) flush();
    },
  };
}
