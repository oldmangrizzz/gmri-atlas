/**
 * PCM helpers for the local voice path: downsample browser microphone audio to
 * 16 kHz and wrap it as a 16-bit mono WAV for the ASR service. Pure.
 * @module gmri/voice/wav
 */

/** Linear-interpolation resample of mono float samples. */
export function resampleLinear(samples, fromRate, toRate = 16000) {
  if (fromRate === toRate) return Float32Array.from(samples);
  const n = Math.max(1, Math.round((samples.length * toRate) / fromRate));
  const out = new Float32Array(n);
  const step = (samples.length - 1) / Math.max(1, n - 1);
  for (let i = 0; i < n; i++) {
    const x = i * step;
    const a = Math.floor(x);
    const b = Math.min(samples.length - 1, a + 1);
    out[i] = samples[a] + (samples[b] - samples[a]) * (x - a);
  }
  return out;
}

/** 16-bit PCM mono WAV bytes. */
export function encodeWav16(samples, sampleRate = 16000) {
  const data = samples.length * 2;
  const buf = new ArrayBuffer(44 + data);
  const v = new DataView(buf);
  const str = (o, s) =>
    [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF');
  v.setUint32(4, 36 + data, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, data, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Uint8Array(buf);
}
