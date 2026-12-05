import assert from 'node:assert/strict';
import test from 'node:test';
import { createSubQSavantExplainer } from './explainBackends.js';
import {
  applyRouteDecision,
  createSubQSnapDecider,
  isSubqFallbackStatus,
  readSubqKey,
  routeDecisionQuestions,
} from './subq.js';

const KEY = 'test-subq-key-not-real';

function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const candidates = [
  {
    label: 'direct',
    km: 80,
    minutes: 70,
    costMinutes: 70,
    honorsHard: true,
    via: ['I-35W'],
    reasons: [{ text: 'shortest' }],
  },
  {
    label: 'west belt',
    km: 95,
    minutes: 75,
    costMinutes: 75,
    honorsHard: true,
    via: ['I-20', 'I-820'],
    reasons: [{ text: 'avoids I-35' }],
  },
  {
    label: 'closed',
    km: 10,
    minutes: 0,
    costMinutes: 0,
    honorsHard: false,
    error: 'blocked',
  },
];

test('subq: off without a key when talking to api.subq.ai', () => {
  assert.equal(readSubqKey({}), '');
  assert.equal(createSubQSnapDecider({}), null);
  assert.equal(createSubQSnapDecider({ apiKey: '  ' }), null);
});

test('subq: Snap posts systemone, never logs the key, and records a decision', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return jsonRes({
      model: 'subq-snap-1.2',
      answers: {
        route: { choice: 'west belt', confidence: 0.82 },
        warn: { noul: 0.7 },
      },
    });
  };
  const decider = createSubQSnapDecider({ apiKey: KEY, fetchImpl });
  const { questions, state, eligible } = routeDecisionQuestions(candidates, {
    from: { name: 'Burleson' },
    to: { name: 'Haslet' },
    mode: 'auto',
    clock: { day: 'wed', hhmm: '07:30' },
  });
  assert.equal(eligible.length, 2);
  assert.equal(questions.route.type, 'choice');
  assert.ok(!('closed' in questions.route.criteria));
  const decision = await decider.decide({ state, questions });
  assert.equal(decision.ok, true);
  const applied = applyRouteDecision(eligible, decision);
  assert.equal(applied.chosen.label, 'west belt');
  assert.equal(applied.warn, true);
  assert.equal(applied.decision.chosenLabel, 'west belt');
  assert.equal(seen[0].url, 'https://api.subq.ai/v1/systemone');
  assert.equal(seen[0].headers.Authorization, `Bearer ${KEY}`);
  assert.equal(seen[0].body.model, 'subq-snap-1.2');
  assert.ok(!JSON.stringify(applied.decision).includes(KEY));
});

test('subq: unknown or low-confidence Snap choices are ignored', () => {
  const { eligible } = routeDecisionQuestions(candidates);
  const unknown = applyRouteDecision(eligible, {
    ok: true,
    answers: { route: { choice: 'invented highway', confidence: 0.99 } },
  });
  assert.equal(unknown.chosen.label, 'direct');
  const low = applyRouteDecision(eligible, {
    ok: true,
    answers: {
      route: { choice: 'west belt', confidence: 0.4 },
      warn: { noul: 0.1 },
    },
  });
  assert.equal(low.chosen.label, 'direct');
  assert.equal(low.warn, false);
});

test('subq: 402 and 403 fall back silently', async () => {
  assert.equal(isSubqFallbackStatus(402, {}), true);
  assert.equal(
    isSubqFallbackStatus(403, { detail: { error_type: 'model_not_allowed' } }),
    true,
  );
  const fetchImpl = async () =>
    jsonRes({ detail: { error_type: 'insufficient_credits' } }, 402);
  const decider = createSubQSnapDecider({ apiKey: KEY, fetchImpl });
  const decision = await decider.decide({ questions: {}, state: {} });
  assert.equal(decision.ok, false);
  assert.equal(decision.fallback, true);
  assert.equal(decision.error, 'insufficient_credits');
  const applied = applyRouteDecision(
    [{ label: 'direct', honorsHard: true }],
    decision,
  );
  assert.equal(applied.chosen.label, 'direct');
  assert.equal(applied.warn, false);
});

test('subq: Savant omits temperature and throws on 402/403', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, body: JSON.parse(init.body), headers: init.headers });
    return jsonRes({
      choices: [{ message: { content: 'Take the west belt.' } }],
    });
  };
  const explainer = createSubQSavantExplainer({ apiKey: KEY, fetchImpl });
  const text = await explainer.explain({
    question: 'Why this route?',
    context: { from: 'Burleson' },
  });
  assert.equal(text, 'Take the west belt.');
  assert.equal(seen[0].url, 'https://api.subq.ai/v1/chat/completions');
  assert.equal(seen[0].body.model, 'subq-savant-1.4');
  assert.equal('temperature' in seen[0].body, false);
  assert.equal('reasoning_effort' in seen[0].body, false);
  assert.equal(seen[0].body.store, false);

  const denied = createSubQSavantExplainer({
    apiKey: KEY,
    fetchImpl: async () =>
      jsonRes({ error: { code: 'model_not_allowed' } }, 403),
  });
  await assert.rejects(
    () => denied.explain({ question: 'hi' }),
    (err) => err.fallback === true && err.status === 403,
  );
});
