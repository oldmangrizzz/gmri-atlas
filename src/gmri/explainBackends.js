/**
 * Swappable explanation backends. None is the default: a router built with
 * no explainer answers commands and says no model is connected.
 *
 * `createChatCompletionsExplainer` speaks the common /v1/chat/completions
 * wire format, which llama.cpp `llama-server`, Ollama (/v1), vLLM, LM Studio
 * and others serve locally. It is a wire format, not a vendor: point it at a
 * local endpoint (e.g. http://127.0.0.1:8488/v1 for the Dottie lfm3 tier).
 *
 * SubQ Savant (`createSubQSavantExplainer`) is optional and OpenAI-compatible
 * at https://api.subq.ai/v1, model subq-savant-1.4. In the browser, point it
 * at the same-origin `/api/gmri/subq` proxy so the key never leaves the server.
 * Omit temperature (Savant is fixed at 1). 402/403 fall back silently.
 * @module gmri/explainBackends
 */

import {
  isSubqFallbackStatus,
  SUBQ_API_BASE,
  SUBQ_SAVANT_MODEL,
} from './subq.js';

const SYSTEM =
  "You explain what God's Eye View is showing. Use only the provided context. " +
  'If the context does not contain the answer, say so. Two or three sentences.';

export function createChatCompletionsExplainer({
  baseUrl,
  model,
  apiKey = '',
  fetchImpl = globalThis.fetch,
  maxTokens = 220,
  timeoutMs = 15000,
} = {}) {
  if (!baseUrl || !model) throw new TypeError('baseUrl and model are required');
  const url = `${baseUrl.replace(/\/$/, '')}/chat/completions`;
  return {
    id: `chat-completions:${model}`,
    async explain({ question, context = {}, signal }) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      signal?.addEventListener('abort', () => ctl.abort(), { once: true });
      try {
        const res = await fetchImpl(url, {
          method: 'POST',
          signal: ctl.signal,
          headers: {
            'content-type': 'application/json',
            ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
          },
          body: JSON.stringify({
            model,
            max_tokens: maxTokens,
            temperature: 0.2,
            messages: [
              { role: 'system', content: SYSTEM },
              {
                role: 'user',
                content: `Context:\n${JSON.stringify(context).slice(0, 6000)}\n\nQuestion: ${question}`,
              },
            ],
          }),
        });
        if (!res.ok) throw new Error(`explainer HTTP ${res.status}`);
        const body = await res.json();
        return String(body?.choices?.[0]?.message?.content ?? '').trim();
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/**
 * Criteria for the System One `intent` choice question GEV asks Laya. Labels
 * are the command grammar's own verbs (plus "explain" and "none"); Laya never
 * invents an action — commandRouter maps a pick back through the grammar.
 * The around-me label is short ("around me") so Laya does not treat the
 * apostrophe in "what's around me" as a cue to pick none.
 */
export const LAYA_INTENT_CRITERIA = Object.freeze({
  'show me': 'go to or look at a place',
  'turn on': 'show a data layer',
  'turn off': 'hide a data layer',
  route: 'directions between places',
  'zoom in': 'move the camera closer',
  'zoom out': 'move the camera away',
  track: 'follow an aircraft, ship or object',
  'clear the map': 'remove drawings and routes',
  'around me':
    "a briefing of what is nearby. Examples: what's around me, what's going on around here, anything near me, area check, what's nearby, around me, what's around a place",
  'stop tracking': 'stop following a tracked object',
  'whole globe': 'reset the camera to the whole earth',
  'street view': 'open street-level imagery at a place',
  'nearest aircraft': 'select the closest plane or flight',
  'fly the route': 'play or follow the current route',
  explain:
    'a why or how question about something already on the map, not what is nearby',
  none: 'chit-chat or something that is not a map command and not an area briefing',
});

/**
 * A second, smaller choice question asked in the same System One call. Short
 * area-awareness labels (including "area check") score more reliably here
 * than inside the full command list. commandRouter still maps the pick.
 */
export const LAYA_AROUND_CRITERIA = Object.freeze({
  'around me':
    "what's around me, what's going on around here, anything near me, what's nearby, around me, what's around a place, brief me on this area, near me",
  'area check': 'area check, area briefing, check the area',
  other:
    'directions, show a place, layers, zoom, tracking, explain, greetings, or anything that is not an area briefing',
});

export const LAYA_AROUND_INSTRUCTIONS =
  'Is this an area briefing (what is nearby or going on around the speaker or a place), or something else?';

export const LAYA_AROUND_MIN_CONFIDENCE = 0.6;

/**
 * Prefer the around-me / area-check pick when it clears the confidence floor;
 * otherwise use the full intent pick (including none).
 */
export function pickLayaAnswers(
  answers = {},
  { aroundMin = LAYA_AROUND_MIN_CONFIDENCE } = {},
) {
  const around = answers.around || {};
  const intent = answers.intent || {};
  const aroundChoice = String(around.choice || '');
  const aroundP = Number(around.confidence ?? around.answer_confidence ?? 0);
  const intentChoice = intent.choice ?? 'none';
  const intentP = Number(intent.confidence ?? intent.answer_confidence ?? 0);
  const isAround =
    aroundChoice === 'around me' || aroundChoice === 'area check';
  const aroundOk = isAround && Number.isFinite(aroundP) && aroundP >= aroundMin;
  // A clearly more confident "none" (chit-chat) should not be overwritten
  // by a weaker around-me gate, e.g. "how's it going".
  const noneWins =
    intentChoice === 'none' &&
    Number.isFinite(intentP) &&
    intentP >= aroundMin &&
    intentP > aroundP;
  if (aroundOk && !noneWins) {
    return { choice: 'around me', confidence: aroundP };
  }
  return {
    choice: intentChoice,
    confidence: Number.isFinite(intentP) ? intentP : 0,
  };
}

/** True when a Laya call failed to get a verdict (network, timeout, HTTP). */
export function isLayaUnreachable(error) {
  return Boolean(error && error.unreachable);
}

/**
 * Laya System One client (POST /v1/systemone). The live sidecar on dottie-laya
 * (`dottie-laya.service` in CT115 / dottie-memory) serves GET /info,
 * GET /v1/models, POST /v1/systemone and POST /judge on 127.0.0.1:8473.
 * Asks two `choice` questions in one call: a short area-awareness gate and
 * the full command list. commandRouter maps the pick to a GEV action; Laya
 * does not invent arguments.
 */
export function createLayaIntentClassifier({
  baseUrl = 'http://127.0.0.1:8473',
  model = 'english',
  fetchImpl = globalThis.fetch,
  timeoutMs = 8000,
} = {}) {
  const criteria = LAYA_INTENT_CRITERIA;
  const aroundCriteria = LAYA_AROUND_CRITERIA;
  return {
    async choose({ utterance, signal }) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      signal?.addEventListener('abort', () => ctl.abort(), { once: true });
      try {
        const res = await fetchImpl(
          `${baseUrl.replace(/\/$/, '')}/v1/systemone`,
          {
            method: 'POST',
            signal: ctl.signal,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              model,
              state: { utterance, surface: "God's Eye View map command" },
              questions: {
                around: {
                  type: 'choice',
                  instructions: LAYA_AROUND_INSTRUCTIONS,
                  criteria: aroundCriteria,
                },
                intent: {
                  type: 'choice',
                  instructions: 'Which map command does the utterance express?',
                  criteria,
                },
              },
            }),
          },
        );
        if (!res.ok) {
          const err = new Error(`laya HTTP ${res.status}`);
          err.unreachable = true;
          throw err;
        }
        const body = await res.json();
        return pickLayaAnswers(body?.answers ?? {});
      } catch (error) {
        if (error && error.unreachable) throw error;
        const err = new Error(error?.message || 'laya unreachable');
        err.unreachable = true;
        err.cause = error;
        throw err;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/**
 * SubQ Savant explanation backend (OpenAI-compatible Chat Completions).
 * Pass apiKey only in Node. In the browser, use baseUrl `/api/gmri/subq`
 * and omit the key — the proxy attaches SUBQ_API_KEY.
 */
export function createSubQSavantExplainer({
  baseUrl = SUBQ_API_BASE,
  apiKey = '',
  model = SUBQ_SAVANT_MODEL,
  fetchImpl = globalThis.fetch,
  maxTokens = 220,
  timeoutMs = 20000,
} = {}) {
  const url = `${String(baseUrl).replace(/\/$/, '')}/chat/completions`;
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  return {
    id: `subq-savant:${model}`,
    async explain({ question, context = {}, signal }) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      signal?.addEventListener('abort', () => ctl.abort(), { once: true });
      try {
        const headers = { 'content-type': 'application/json' };
        if (key) headers.authorization = `Bearer ${key}`;
        const res = await fetchImpl(url, {
          method: 'POST',
          signal: ctl.signal,
          headers,
          body: JSON.stringify({
            model,
            max_tokens: maxTokens,
            store: false,
            messages: [
              { role: 'system', content: SYSTEM },
              {
                role: 'user',
                content: `Context:\n${JSON.stringify(context).slice(0, 6000)}\n\nQuestion: ${question}`,
              },
            ],
          }),
        });
        const body = await res.json().catch(() => ({}));
        if (isSubqFallbackStatus(res.status, body)) {
          const err = new Error('subq fallback');
          err.fallback = true;
          err.status = res.status;
          throw err;
        }
        if (!res.ok) throw new Error(`explainer HTTP ${res.status}`);
        return String(body?.choices?.[0]?.message?.content ?? '').trim();
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
