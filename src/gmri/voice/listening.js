/**
 * Partner-voice enrollment, speaker attribution, and session scene memory.
 *
 * Built like a person listens: every voice is heard, speech is pulled out of
 * noise, the enrolled partner is recognized, and who-said-what is kept as
 * live scene context. Only the partner's attributed words count as
 * instructions. Other people are "Speaker 2", "Speaker 3", … for this
 * Listen session only — never identified, never persisted. Uncertain
 * attribution is treated as not-the-partner for commands, but the words
 * are still transcribed into the scene. No cloud.
 * @module gmri/voice/listening
 */

export const SPEAKER_STORAGE_KEY = 'gmri.voice.speaker.enrollment';
export const SPEAKER_FLAG_KEY = 'gmri.voice.speaker';
/** Cosine floor from eval_speaker.py (clean-gap midpoint, 0 clean FA/FR). */
export const DEFAULT_SPEAKER_THRESHOLD = 0.54;
export const MIN_ENROLL_UTTERANCES = 3;
export const ENROLL_COMMAND_RE = /\benroll(?:\s+my)?\s+voice\b/i;
export const ENROLL_PROMPT = 'Say three short phrases in your normal voice.';
export const ENROLL_DONE = "You're enrolled.";
export const ENROLL_CANCELLED = 'Enrollment cancelled.';
export const SCENE_EMPTY = "I haven't heard anyone else.";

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
 * Flag defaults off. `?gmri_speaker=1` turns partner attribution on (sticky);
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
      return {
        embedding: body.embedding,
        embeddingRaw: body.embedding_raw || null,
        embeddingEnh: body.embedding_enh || null,
        quality: body.quality || null,
      };
    },
    /** Server-side quiet enrollment plus noise-augmented copies of the print. */
    async enroll(wavs, { signal } = {}) {
      const clips = [];
      for (const wav of wavs || []) {
        const buf =
          wav instanceof ArrayBuffer
            ? new Uint8Array(wav)
            : wav instanceof Uint8Array
              ? wav
              : new Uint8Array(wav);
        let binary = '';
        const chunk = 0x1000;
        for (let i = 0; i < buf.length; i += chunk) {
          binary += String.fromCharCode(...buf.subarray(i, i + chunk));
        }
        clips.push(btoa(binary));
      }
      const res = await fetchImpl(`${trim(url)}/speaker/enroll`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clips }),
        signal,
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      return body;
    },
    async verify(wav, enrollment, { signal } = {}) {
      const print = Array.isArray(enrollment)
        ? enrollment
        : enrollment?.embedding
          ? enrollment
          : enrollment;
      const res = await fetchImpl(`${trim(url)}/speaker/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'audio/wav',
          'X-GEV-Speaker-Embedding': JSON.stringify(print),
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
 * Device-side partner voice. Off when the flag is off or no enrollment is
 * stored, so an unenrolled phone is unchanged. Attribution never blocks
 * transcription; it only decides whether the words can be an instruction.
 */
export function createPartnerVoice({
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
      let enrollment;
      if (typeof client.enroll === 'function') {
        try {
          const body = await client.enroll(clips);
          if (Array.isArray(body?.embedding) && body.embedding.length) {
            enrollment = {
              ...body,
              utterances: body.utterances || clips.length,
              enrolledAt: body.enrolledAt || now(),
            };
          }
        } catch {
          enrollment = null;
        }
      }
      if (!enrollment) {
        const vectors = [];
        for (const wav of clips) {
          const raw = await client.embed(wav);
          vectors.push(Array.isArray(raw) ? raw : raw.embedding);
        }
        const embedding = meanEmbedding(vectors);
        enrollment = {
          embedding,
          dim: embedding.length,
          utterances: clips.length,
          enrolledAt: now(),
        };
      }
      saveEnrollment(store, enrollment);
      return enrollment;
    },
    /**
     * @returns {Promise<{
     *   role: 'partner'|'other'|'uncertain'|'skipped',
     *   canInstruct: boolean,
     *   score?: number,
     *   threshold?: number,
     *   quality?: object|null,
     *   embedding?: number[],
     *   label?: string,
     * }>}
     */
    async attribute(wav) {
      const enrollment = loadEnrollment(store);
      if (!enrollment) return { role: 'skipped', canInstruct: true };
      const floor = Number(threshold);
      if (typeof client.verify === 'function') {
        try {
          const body = await client.verify(wav, enrollment);
          const score = Number(body.score);
          const role =
            body.role ||
            (score >= (body.threshold ?? floor) ? 'partner' : 'other');
          const canInstruct =
            typeof body.can_instruct === 'boolean'
              ? body.can_instruct
              : role === 'partner';
          return {
            role,
            canInstruct,
            score,
            threshold: body.threshold ?? floor,
            quality: body.quality || null,
            embedding: body.embedding,
            label: canInstruct ? 'you' : 'someone',
          };
        } catch {
          // Service down: fall through to a local cosine so a command is
          // never dropped because attribution could not run.
        }
      }
      const raw = await client.embed(wav);
      // Tests may stub embed as a bare vector; the live client returns
      // { embedding, quality }. Quality/SNR never overrides the score —
      // a noisy but matching partner can still instruct.
      // Local cosine is not s-norm; never apply an s-norm threshold here.
      const probe = Array.isArray(raw) ? raw : raw?.embedding;
      const quality = Array.isArray(raw) ? null : raw?.quality || null;
      const score = cosine(enrollment.embedding, probe);
      const localFloor = enrollment.snorm
        ? DEFAULT_SPEAKER_THRESHOLD
        : Number(enrollment.threshold ?? floor);
      if (score >= localFloor) {
        return {
          role: 'partner',
          canInstruct: true,
          score,
          threshold: localFloor,
          quality,
          embedding: probe,
          label: 'you',
        };
      }
      return {
        role: 'other',
        canInstruct: false,
        score,
        threshold: localFloor,
        quality,
        embedding: probe,
        label: 'someone',
      };
    },
  };
}

/**
 * Session-only memory of who said what while Listen is on. Nothing is
 * written to disk or to the enrollment store. Other people are labeled
 * Speaker 2, Speaker 3, … by clustering embeddings in this session only.
 */
export function createSceneMemory({
  maxTurns = 40,
  otherThreshold = DEFAULT_SPEAKER_THRESHOLD,
} = {}) {
  const turns = [];
  const roster = [];
  let nextId = 2;

  function labelOther(embedding) {
    if (!embedding?.length) return 'someone';
    let best = null;
    let bestScore = -1;
    for (const row of roster) {
      const s = cosine(row.embedding, embedding);
      if (s > bestScore) {
        bestScore = s;
        best = row;
      }
    }
    if (best && bestScore >= otherThreshold) return best.label;
    const label = `Speaker ${nextId}`;
    nextId += 1;
    roster.push({ label, embedding });
    return label;
  }

  return {
    add(turn) {
      const role = turn?.role || turn?.attribution?.role || 'someone';
      const embedding =
        turn?.embedding || turn?.attribution?.embedding || null;
      let label = turn?.label || turn?.attribution?.label;
      if (role === 'partner') label = 'you';
      else if (role === 'uncertain') label = label || 'someone';
      else if (role === 'other') label = labelOther(embedding);
      else label = label || 'you';
      const entry = {
        text: String(turn?.text || '').trim(),
        role,
        label,
        at: turn?.at || Date.now(),
        score: turn?.score ?? turn?.attribution?.score,
      };
      if (!entry.text) return null;
      turns.push(entry);
      if (turns.length > maxTurns) turns.shift();
      return entry;
    },
    recent() {
      return turns.map((t) => ({ ...t }));
    },
    others() {
      return turns
        .filter((t) => t.role === 'other' || t.role === 'uncertain')
        .map((t) => ({ ...t }));
    },
    /** Spoken brief for "what did they say" / "what's being said around me". */
    brief() {
      const lines = turns.filter(
        (t) => t.role === 'other' || t.role === 'uncertain',
      );
      if (!lines.length) return SCENE_EMPTY;
      return lines
        .slice(-3)
        .map((t) => `${t.label} said: ${t.text}`)
        .join(' ');
    },
    clear() {
      turns.length = 0;
      roster.length = 0;
      nextId = 2;
    },
  };
}
