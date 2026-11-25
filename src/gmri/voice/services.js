/**
 * Clients for GEV's local voice/routing services (all outside the minds, all
 * local; no OpenAI/Gemini/Anthropic). Endpoints default to OFF, so nothing is
 * contacted unless configured (sticky in localStorage, "off" clears):
 *   ?gmri_voice=local  -> asr, tts and route all through GEV's own server at
 *                         /api/gmri (server/providers/gmri.js; the page CSP
 *                         blocks plain-http origins, so this is the normal way)
 *   ?gmri_asr= / ?gmri_tts= / ?gmri_route= / ?gmri_laya=  one endpoint each:
 *                         a same-origin path ("/api/gmri") or an https URL.
 * @module gmri/voice/services
 */

const KEYS = ['asr', 'tts', 'route', 'laya'];

export function readVoiceConfig({ search, storage } = {}) {
  let store = null;
  try {
    store = storage ?? globalThis.localStorage ?? null;
  } catch {
    store = null;
  }
  let params;
  try {
    params = new URLSearchParams(search ?? globalThis.location?.search ?? '');
  } catch {
    params = new URLSearchParams();
  }
  const allowed = (v) =>
    /^https:\/\/[^\s]+$/.test(v) || /^\/api\/[\w/-]+$/.test(v);
  const voice = params.get('gmri_voice');
  const out = {};
  for (const k of KEYS) {
    const key = `gmri.voice.${k}`;
    let v = params.get(`gmri_${k}`);
    if (!v && voice === 'local' && k !== 'laya') v = '/api/gmri';
    if (!v && voice === 'off') v = 'off';
    try {
      if (v === 'off') store?.removeItem(key);
      else if (v && allowed(v)) store?.setItem(key, v);
      out[k] = store?.getItem(key) || null;
    } catch {
      out[k] = v && v !== 'off' && allowed(v) ? v : null;
    }
  }
  return Object.freeze(out);
}

const trim = (u) => String(u).replace(/\/$/, '');

async function json(res) {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

export function createAsrClient({ url, fetchImpl = globalThis.fetch }) {
  return {
    /** wav: Uint8Array of a 16-bit mono WAV. */
    async transcribe(wav, { signal } = {}) {
      const res = await fetchImpl(`${trim(url)}/asr`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: wav,
        signal,
      });
      return json(res);
    },
    async snap(text) {
      const res = await fetchImpl(`${trim(url)}/snap`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      return (await json(res)).match || null;
    },
  };
}

export function createTtsClient({ url, fetchImpl = globalThis.fetch }) {
  return {
    /** -> ArrayBuffer (audio/wav) */
    async speak(text, { signal } = {}) {
      const res = await fetchImpl(`${trim(url)}/speak`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
        signal,
      });
      if (!res.ok) throw new Error(`TTS HTTP ${res.status}`);
      return res.arrayBuffer();
    },
  };
}

export function createRouteClient({ url, fetchImpl = globalThis.fetch }) {
  return {
    async route(q) {
      const res = await fetchImpl(`${trim(url)}/route`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(q),
      });
      const body = await res.json().catch(() => ({}));
      if (res.status === 422) return { status: 'unknown_place', say: body.say };
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      return body;
    },
    async around(q) {
      const res = await fetchImpl(`${trim(url)}/around`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(q),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      return body;
    },
  };
}
