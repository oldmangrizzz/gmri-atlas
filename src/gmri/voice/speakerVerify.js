/**
 * Phone-first speaker enrollment and verification. The embedding lives on
 * the device; scoring is a local cosine against a WeSpeaker CAM++ embedding
 * from GEV's own speaker service. Off until the user enrolls. No cloud.
 * @module gmri/voice/speakerVerify
 */

export const SPEAKER_STORAGE_KEY = 'gmri.voice.speaker.enrollment';
export const SPEAKER_FLAG_KEY = 'gmri.voice.speaker';
export const UNVERIFIED_NOTICE = "I didn't verify that. Say it again.";
/** Cosine floor from eval_speaker.py (clean-gap midpoint, 0 clean FA/FR). */
export const DEFAULT_SPEAKER_THRESHOLD = 0.54;
export const MIN_ENROLL_UTTERANCES = 3;
export const ENROLL_COMMAND_RE = /\benroll(?:\s+my)?\s+voice\b/i;
export const ENROLL_PROMPT = 'Say three short phrases in your normal voice.';
export const ENROLL_DONE = "You're enrolled.";
export const ENROLL_CANCELLED = 'Enrollment cancelled.';

/** True for "enroll my voice" / "enroll voice", with or without a wake word. */
export function isEnrollCommand(text) {
  return ENROLL_COMMAND_RE.test(String(text || ''));
}

export function enrollProgressNotice(collected, need = MIN_ENROLL_UTTERANCES) {
  const left = need - collected;
  if (left <= 0) return ENROLL_DONE;
  if (left === 1) return 'Got it. One more.';
  return `Got it. ${left} more.`;
}

function safeStorage(storage) {
  try {
    return storage ?? globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * Flag defaults off. `?gmri_speaker=1` turns it on (sticky);
 * `?gmri_speaker=off` clears it. The service URL follows `?gmri_voice=local`
 * (`/api/gmri`) or `?gmri_speaker_url=`.
 */
export function readSpeakerConfig({ search, storage } = {}) {
  const store = safeStorage(storage);
  let params;
  try {
    params = new URLSearchParams(search ?? globalThis.location?.search ?? '');
  } catch {
    params = new URLSearchParams();
  }
  const flag = params.get('gmri_speaker');
  try {
    if (flag === '1') store?.setItem(SPEAKER_FLAG_KEY, '1');
    if (flag === 'off') store?.removeItem(SPEAKER_FLAG_KEY);
  } catch {
    /* Storage is optional. */
  }
  let enabled = false;
  try {
    enabled = store?.getItem(SPEAKER_FLAG_KEY) === '1' || flag === '1';
  } catch {
    enabled = flag === '1';
  }
  const allowed = (v) =>
    /^https:\/\/[^\s]+$/.test(v) || /^\/api\/[\w/-]+$/.test(v);
  let url = params.get('gmri_speaker_url');
  if (!url && (enabled || params.get('gmri_voice') === 'local'))
    url = '/api/gmri';
  if (url === 'off') url = null;
  url = url && allowed(url) ? url : enabled ? '/api/gmri' : null;
  return Object.freeze({ enabled, url });
}

export function loadEnrollment(storage) {
  const store = safeStorage(storage);
  try {
    const raw = store?.getItem(SPEAKER_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed?.embedding) || !parsed.embedding.length)
      return null;
    return parsed;
  } catch {
    return null;
  }
}

export function saveEnrollment(storage, enrollment) {
  const store = safeStorage(storage);
  try {
    store?.setItem(SPEAKER_STORAGE_KEY, JSON.stringify(enrollment));
    return true;
  } catch {
    return false;
  }
}

export function clearEnrollment(storage) {
  try {
    safeStorage(storage)?.removeItem(SPEAKER_STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

export function meanEmbedding(vectors) {
  const list = (vectors || []).filter((v) => Array.isArray(v) && v.length);
  if (!list.length) return [];
  const dim = list[0].length;
  const out = new Array(dim).fill(0);
  for (const v of list) {
    if (v.length !== dim) continue;
    for (let i = 0; i < dim; i += 1) out[i] += Number(v[i]) || 0;
  }
  const n = list.length;
  for (let i = 0; i < dim; i += 1) out[i] /= n;
  return out;
}

export function cosine(a, b) {
  if (!a?.length || !b?.length || a.length !== b.length) return 0;
  let dot = 0,
    na = 0,
    nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = Number(a[i]) || 0;
    const y = Number(b[i]) || 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (!na || !nb) return 0;
  return dot / Math.sqrt(na * nb);
}

const trim = (u) => String(u).replace(/\/$/, '');

export function createSpeakerClient({
  url,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!url) throw new TypeError('speaker url is required');
  return {
    async health({ signal } = {}) {
      const res = await fetchImpl(`${trim(url)}/speaker/health`, { signal });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      return body;
    },
    async embed(wav, { signal } = {}) {
      const res = await fetchImpl(`${trim(url)}/speaker/embed`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: wav,
        signal,
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      return body.embedding;
    },
    async verify(wav, embedding, { signal } = {}) {
      const res = await fetchImpl(`${trim(url)}/speaker/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'audio/wav',
          'X-GEV-Speaker-Embedding': JSON.stringify(embedding),
        },
        body: wav,
        signal,
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      return body;
    },
  };
}

/**
 * Device-side gate. Disabled when the flag is off or no enrollment is stored,
 * so an unenrolled phone is unchanged. A failed verify never executes.
 */
export function createSpeakerGate({
  client,
  storage,
  threshold = DEFAULT_SPEAKER_THRESHOLD,
  now = () => Date.now(),
} = {}) {
  const store = safeStorage(storage);
  return {
    isEnrolled() {
      return Boolean(loadEnrollment(store));
    },
    async enroll(wavs) {
      const clips = (wavs || []).filter(Boolean);
      if (clips.length < MIN_ENROLL_UTTERANCES) {
        throw new Error(
          `Need at least ${MIN_ENROLL_UTTERANCES} enrollment utterances`,
        );
      }
      const vectors = [];
      for (const wav of clips) vectors.push(await client.embed(wav));
      const embedding = meanEmbedding(vectors);
      const enrollment = {
        embedding,
        dim: embedding.length,
        utterances: clips.length,
        enrolledAt: now(),
      };
      saveEnrollment(store, enrollment);
      return enrollment;
    },
    /**
     * @returns {Promise<{ok: boolean, skipped?: boolean, score?: number, threshold?: number}>}
     */
    async verify(wav) {
      const enrollment = loadEnrollment(store);
      if (!enrollment) return { ok: true, skipped: true };
      const probe = await client.embed(wav);
      const score = cosine(enrollment.embedding, probe);
      const floor = Number(threshold);
      return { ok: score >= floor, score, threshold: floor };
    },
  };
}
