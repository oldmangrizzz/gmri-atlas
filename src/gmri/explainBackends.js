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
  'show me':
    'go to or look at a named place on the map, not a data layer. Examples: show me Fort Worth, go to Dallas, look at Haslet',
  'turn on':
    'show or turn on a data layer such as traffic or earthquakes. Examples: turn on traffic, show earthquakes',
  'turn off':
    'hide or turn off a data layer. Examples: turn off traffic, hide earthquakes, turn traffic off',
  route:
    'directions, navigate, drive, or take me to a place. Examples: route to Haslet, navigate to Haslet, drive to Dallas, take me to Fort Worth, directions to Dallas',
  'zoom in': 'move the camera closer',
  'zoom out': 'move the camera away. Examples: zoom out, zoom out a bit',
  track: 'follow an aircraft, ship or object',
  'clear the map':
    'remove drawings and routes. Examples: clear the map, clear the drawings',
  'around me':
    "a briefing of what is nearby as places and events, not what people just said. Examples: what's around me, what's going on around here, anything near me, area check, what's nearby, around me, what's around a place",
  'what did they say':
    "a briefing of speech just heard around the listener, not places. Examples: what did they say, what's being said around me, what are they saying, what was just said, who said what",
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
  'what did they say':
    "what did they say, what's being said around me, what are they saying, what was just said, who said what",
  other:
    'directions, show a place, layers, zoom, tracking, explain, greetings, what people just said, or anything that is not an area briefing',
});

export const LAYA_AROUND_INSTRUCTIONS =
  'Is this an area briefing (what is nearby or going on around the speaker or a place), or something else?';

/**
 * Close-call aliases. Short labels that match how people say the command
 * (navigate / drive / take me / hide / show layer / street view / zoom out)
 * score more reliably than the long verb list. Mapped back to a grammar verb
 * only when the utterance also contains the matching words.
 */
export const LAYA_ALIAS_CRITERIA = Object.freeze({
  navigate: 'navigate to a place',
  drive: 'drive to a place',
  'take me': 'take me to a place',
  hide: 'hide a data layer such as earthquakes or traffic',
  'show layer':
    'show a data layer such as earthquakes or traffic, not a named place',
  'street view': 'street view or street-level imagery',
  'zoom in': 'zoom in, not zoom out',
  'zoom out': 'zoom out, not zoom in',
  other: 'anything else',
});

export const LAYA_ALIAS_INSTRUCTIONS =
  'Pick the command if the utterance is one of these exact kinds. Otherwise other.';

export const LAYA_ALIAS_TO_VERB = Object.freeze({
  navigate: 'route',
  drive: 'route',
  'take me': 'route',
  hide: 'turn off',
  'show layer': 'turn on',
  'street view': 'street view',
  'zoom in': 'zoom in',
  'zoom out': 'zoom out',
});

export const LAYA_BOOL_QUESTIONS = Object.freeze({
  is_show_place: {
    type: 'bool',
    instructions:
      'Is this a request to go to or look at a named place on the map, and not a data layer or directions?',
  },
  is_route: {
    type: 'bool',
    instructions:
      'Is this a request for directions, or to navigate, drive, or be taken to a place? Not a request to fly or play a route already on the map.',
  },
  is_layer_off: {
    type: 'bool',
    instructions:
      'Is this a request to hide or turn off a data layer such as traffic or earthquakes?',
  },
  is_layer_on: {
    type: 'bool',
    instructions:
      'Is this a request to show or turn on a data layer such as traffic or earthquakes, not show a named place?',
  },
});

export const LAYA_AROUND_MIN_CONFIDENCE = 0.6;

function aliasAllowed(alias, utterance) {
  const text = String(utterance || '');
  switch (alias) {
    case 'navigate':
      return /\bnavigate\b/i.test(text);
    case 'drive':
      return /\bdrive\b/i.test(text);
    case 'take me':
      return /\btake me\b/i.test(text);
    case 'hide':
      return /\bhide\b/i.test(text);
    case 'show layer':
      return (
        /\bshow\b/i.test(text) &&
        !/\bshow me\b/i.test(text) &&
        !/\bwhole\s+(?:earth|globe|world)\b/i.test(text)
      );
    case 'street view':
      return /\bstreet\s+(?:view|level)\b/i.test(text);
    case 'zoom in':
      return /\bzoom in\b/i.test(text);
    case 'zoom out':
      return /\bzoom out\b/i.test(text);
    default:
      return false;
  }
}

function numConf(ans) {
  return Number(ans?.confidence ?? ans?.answer_confidence ?? 0);
}

function noulTrue(ans, min) {
  const p = Number(
    ans?.noul ?? (ans?.bool === true ? 1 : ans?.bool === false ? 0 : NaN),
  );
  return Number.isFinite(p) && p >= min ? p : 0;
}

function confidentVerb(choice, p, min) {
  return Boolean(choice && choice !== 'none' && choice !== 'other' && p >= min);
}

/**
 * Two-stage pick: around-me gate, then a confident intent verb, then
 * close-call alias labels and per-verb bools when intent is none or weak.
 */
export function pickLayaAnswers(
  answers = {},
  { aroundMin = LAYA_AROUND_MIN_CONFIDENCE, utterance = '' } = {},
) {
  const around = answers.around || {};
  const intent = answers.intent || {};
  const alias = answers.alias || {};
  const aroundChoice = String(around.choice || '');
  const aroundP = numConf(around);
  const intentChoice = intent.choice ?? 'none';
  const intentP = numConf(intent);
  if (
    aroundChoice === 'what did they say' &&
    Number.isFinite(aroundP) &&
    aroundP >= aroundMin
  ) {
    return { choice: 'what did they say', confidence: aroundP };
  }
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
  const aliasChoice = String(alias.choice || '');
  const aliasP = numConf(alias);
  // Close-call: "zoom out a bit" is often scored as zoom in. Trust the
  // zoom-out alias only when the utterance actually says "zoom out".
  if (
    intentChoice === 'zoom in' &&
    aliasChoice === 'zoom out' &&
    aliasP >= aroundMin &&
    aliasAllowed('zoom out', utterance)
  ) {
    return { choice: 'zoom out', confidence: aliasP };
  }
  if (confidentVerb(intentChoice, intentP, aroundMin)) {
    return {
      choice: intentChoice,
      confidence: Number.isFinite(intentP) ? intentP : 0,
    };
  }

  const verb = LAYA_ALIAS_TO_VERB[aliasChoice];
  if (verb && aliasP >= aroundMin && aliasAllowed(aliasChoice, utterance)) {
    return { choice: verb, confidence: aliasP };
  }

  const offP = noulTrue(answers.is_layer_off, aroundMin);
  if (offP) return { choice: 'turn off', confidence: offP };
  const onP = noulTrue(answers.is_layer_on, aroundMin);
  const showP = noulTrue(answers.is_show_place, aroundMin);
  const routeP = noulTrue(answers.is_route, aroundMin);
  if (onP && onP >= showP) return { choice: 'turn on', confidence: onP };
  if (routeP && routeP >= showP) return { choice: 'route', confidence: routeP };
  if (showP) return { choice: 'show me', confidence: showP };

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
 * Asks an around-me gate, the full command list, short alias labels for
 * close-call verbs, and per-verb bools in one call. commandRouter maps the
 * pick to a GEV action; Laya does not invent arguments.
 */
export function createLayaIntentClassifier({
  baseUrl = 'http://127.0.0.1:8473',
  model = 'english',
  fetchImpl = globalThis.fetch,
  timeoutMs = 12000,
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
                alias: {
                  type: 'choice',
                  instructions: LAYA_ALIAS_INSTRUCTIONS,
                  criteria: LAYA_ALIAS_CRITERIA,
                },
                ...LAYA_BOOL_QUESTIONS,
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
        return pickLayaAnswers(body?.answers ?? {}, { utterance });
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
