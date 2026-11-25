/**
 * Optional SubQ backends, off unless SUBQ_API_KEY is set in the process
 * environment (or a same-origin proxy already holds the key). The key is
 * never logged, returned, or placed in ledger records.
 *
 * Snap (POST /v1/systemone, model subq-snap-1.2) is a typed decision backend
 * for route choice and warn/no-warn. Savant lives in explainBackends.js.
 *
 * 402 (insufficient credits) and 403 (model_not_allowed) fall back to the
 * existing local path. Docs: https://docs.subq.ai/markdown/index.md
 * @module gmri/subq
 */

export const SUBQ_API_BASE = 'https://api.subq.ai/v1';
export const SUBQ_SNAP_MODEL = 'subq-snap-1.2';
export const SUBQ_SAVANT_MODEL = 'subq-savant-1.4';

export function readSubqKey(env = process.env) {
  const k = env?.SUBQ_API_KEY;
  return typeof k === 'string' && k.trim() ? k.trim() : '';
}

/** 402 no credits, 403 model not allowed — fall back, do not throw to the user. */
export function isSubqFallbackStatus(status, body) {
  if (status === 402 || status === 403) return true;
  const code =
    body?.detail?.error_type || body?.error?.code || body?.error?.type || '';
  return (
    code === 'model_not_allowed' ||
    code === 'insufficient_credits' ||
    code === 'no_credits'
  );
}

export function subqErrorCode(status, body) {
  return (
    body?.detail?.error_type ||
    body?.error?.code ||
    (status === 402
      ? 'insufficient_credits'
      : status === 403
        ? 'model_not_allowed'
        : `http_${status}`)
  );
}

function authHeaders(apiKey) {
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  return headers;
}

async function readJson(res) {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}

/**
 * Snap decisions client. Returns null when no key is given and the caller
 * is talking to api.subq.ai directly (proxy callers omit the key).
 */
export function createSubQSnapDecider({
  apiKey = '',
  baseUrl = SUBQ_API_BASE,
  model = SUBQ_SNAP_MODEL,
  fetchImpl = globalThis.fetch,
  timeoutMs = 8000,
} = {}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  const root = String(baseUrl || SUBQ_API_BASE).replace(/\/$/, '');
  const direct = /api\.subq\.ai/i.test(root);
  if (direct && !key) return null;

  return {
    id: `subq-snap:${model}`,
    model,
    async decide({ state, questions, signal } = {}) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      signal?.addEventListener('abort', () => ctl.abort(), { once: true });
      try {
        const res = await fetchImpl(`${root}/systemone`, {
          method: 'POST',
          signal: ctl.signal,
          headers: authHeaders(key),
          body: JSON.stringify({ model, state, questions }),
        });
        const body = await readJson(res);
        if (isSubqFallbackStatus(res.status, body)) {
          return {
            ok: false,
            fallback: true,
            status: res.status,
            error: subqErrorCode(res.status, body),
            model,
            questions,
          };
        }
        if (!res.ok) {
          return {
            ok: false,
            fallback: true,
            status: res.status,
            error: subqErrorCode(res.status, body),
            model,
            questions,
          };
        }
        return {
          ok: true,
          model: body.model || model,
          answers: body.answers || {},
          usage: body.usage || null,
          questions,
        };
      } catch {
        return {
          ok: false,
          fallback: true,
          status: 0,
          error: 'upstream',
          model,
          questions,
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** Criteria + compact state for a route choice / warn decision. */
export function routeDecisionQuestions(
  candidates,
  { from, to, mode, clock } = {},
) {
  const eligible = (candidates || []).filter((c) => !c.error && c.honorsHard);
  const warn = {
    type: 'noul',
    instructions:
      'Should the driver be warned out loud about delay, incidents, or a longer detour?',
    criteria: {
      true: 'Live delay, a serious incident, a closure, or a large time cost over the direct route',
      false:
        'A routine route with no meaningful extra risk or delay to mention',
    },
  };
  const questions = { warn };
  if (eligible.length >= 2) {
    const criteria = {};
    for (const c of eligible) {
      const why = (c.reasons || [])
        .map((r) => r.text || r.reason)
        .filter(Boolean)
        .slice(0, 3)
        .join('; ');
      criteria[c.label] =
        `${c.km} km, about ${c.minutes} minutes, cost ${c.costMinutes} minutes` +
        (c.via?.length ? `, via ${c.via.slice(0, 3).join(', ')}` : '') +
        (why ? `. ${why}` : '');
    }
    questions.route = {
      type: 'choice',
      instructions:
        'Which of these already-computed routes should be taken? Pick only a named option. Do not invent a new path.',
      criteria,
    };
  }
  const state = {
    surface: "God's Eye View system-state route",
    from: from?.name || null,
    to: to?.name || null,
    mode: mode || 'auto',
    departLocal: clock ? `${clock.day} ${clock.hhmm}` : null,
    candidates: eligible.map((c) => ({
      label: c.label,
      km: c.km,
      minutes: c.minutes,
      costMinutes: c.costMinutes,
      via: (c.via || []).slice(0, 4),
    })),
  };
  return { questions, state, eligible };
}

/**
 * Apply a Snap decision to an already-ranked eligible list. Never invents a
 * route: an unknown choice is ignored. Returns {chosen, warn, decision}.
 */
export function applyRouteDecision(
  eligible,
  decision,
  { threshold = 0.6 } = {},
) {
  const fallback = eligible[0] || null;
  const record = {
    model: decision?.model || SUBQ_SNAP_MODEL,
    ok: Boolean(decision?.ok),
    fallback: Boolean(decision?.fallback) || !decision?.ok,
    status: decision?.status,
    error: decision?.error,
    questions: decision?.questions || null,
    answers: decision?.ok ? decision.answers || null : null,
  };
  // Strip anything that could have leaked a key (none should be present).
  if (record.error && /bearer|sk-|api[_-]?key/i.test(String(record.error)))
    record.error = 'upstream';
  if (!decision?.ok) return { chosen: fallback, warn: false, decision: record };
  const routeAns = decision.answers?.route;
  let chosen = fallback;
  if (
    routeAns?.choice &&
    typeof routeAns.confidence === 'number' &&
    routeAns.confidence >= threshold
  ) {
    const hit = eligible.find((c) => c.label === routeAns.choice);
    if (hit) chosen = hit;
  }
  const warnNoul = Number(decision.answers?.warn?.noul);
  const warn = Number.isFinite(warnNoul) && warnNoul >= 0.5;
  record.warn = warn;
  record.chosenLabel = chosen?.label || null;
  return { chosen, warn, decision: record };
}
