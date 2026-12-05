import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCommand,
  resolveLayer,
  normalizeUtterance,
} from './commandGrammar.js';
import {
  createCommandRouter,
  LAYA_UNREACHABLE_NOTICE,
} from './commandRouter.js';
import {
  createChatCompletionsExplainer,
  createLayaIntentClassifier,
  isLayaUnreachable,
  LAYA_AROUND_CRITERIA,
  LAYA_ALIAS_CRITERIA,
  LAYA_INTENT_CRITERIA,
  pickLayaAnswers,
} from './explainBackends.js';

const act = (t) => {
  const r = parseCommand(t);
  assert.equal(r.ok, true, `${t} -> ${JSON.stringify(r)}`);
  return r;
};

test('normalize strips wake word and courtesy', () => {
  assert.equal(
    normalizeUtterance('Hey Atlas, please show me Dallas.'),
    'show me dallas',
  );
});

test('show me a place flies there', () => {
  const r = act('show me Fort Worth');
  assert.equal(r.action, 'fly_to_location');
  assert.deepEqual(r.args, { query: 'Fort Worth', viewMode: 'close' });
});

test('show/hide layers resolve through the GEV voice manifest', () => {
  assert.deepEqual(act('show earthquakes').args, {
    layerId: 'earthquakes',
    enabled: true,
  });
  assert.deepEqual(act('hide traffic').args, {
    layerId: 'traffic',
    enabled: false,
  });
  assert.deepEqual(act('turn satellites off').args, {
    layerId: 'satellites',
    enabled: false,
  });
  assert.equal(resolveLayer('the earthquake layer'), 'earthquakes');
});

test('navigate, drive, and take me to are routes, not fly-to', () => {
  for (const phrase of [
    'navigate to Haslet',
    'drive to Dallas',
    'take me to Fort Worth',
  ]) {
    const r = parseCommand(phrase);
    assert.equal(r.ok, false, phrase);
    assert.equal(r.kind, 'clarify', phrase);
    assert.equal(r.rule, 'route_to', phrase);
    assert.equal(r.partial?.toTarget, phrase.split(' to ')[1], phrase);
  }
});

test('routes map to annotate_map route with mode', () => {
  const r = act('route from Fort Worth to Dallas by car');
  assert.equal(r.action, 'annotate_map');
  assert.deepEqual(r.args.annotations[0], {
    type: 'route',
    points: [{ target: 'Fort Worth' }, { target: 'Dallas' }],
    mode: 'driving',
  });
  assert.equal(
    act('directions from a to b walking').args.annotations[0].mode,
    'walking',
  );
  assert.equal(parseCommand('route this').kind, 'clarify');
  assert.equal(parseCommand('route to Dallas').need, 'origin');
  assert.equal(act('fly the route fast').args.speed, 'fast');
});

test('camera and tracking verbs', () => {
  assert.deepEqual(act('zoom in a little').args, {
    direction: 'in',
    amount: 'little',
  });
  assert.deepEqual(act('zoom out').args, {
    direction: 'out',
    amount: 'medium',
  });
  assert.equal(act('track N123AB').action, 'track_entity');
  assert.equal(act('Hey Atlas, please track N123AB.').args.query, 'N123AB');
  assert.equal(act('stop tracking').action, 'stop_tracking');
  assert.equal(act('nearest military aircraft').args.layerId, 'military');
  assert.equal(act('clear the map').action, 'clear_annotations');
  assert.equal(act('whole globe').action, 'zoom_to_globe');
  assert.deepEqual(act('street view at Sundance Square').args, {
    query: 'Sundance Square',
  });
});

test('explanations are separated from commands; unknowns are not guessed', () => {
  assert.equal(parseCommand('explain this fire perimeter').kind, 'explain');
  assert.equal(parseCommand('banana phone').kind, 'no_match');
  assert.equal(parseCommand('turn on unicorns').kind, 'clarify');
});

test('route args validate against the GEV annotate_map schema shape', async () => {
  const { GEV_ACTION_SCHEMAS } = await import('../voice/actionSchemas.js');
  const schema = GEV_ACTION_SCHEMAS.find((x) => x.name === 'annotate_map');
  const item = schema.parameters.properties.annotations.items.properties;
  const ann = parseCommand('route from A to B walking').args.annotations[0];
  for (const key of Object.keys(ann)) assert.ok(key in item, key);
  for (const point of ann.points)
    for (const key of Object.keys(point))
      assert.ok(key in item.points.items.properties, key);
  assert.ok(item.mode.enum.includes(ann.mode));
});

test('every grammar action exists in the GEV action schemas', async () => {
  const { GEV_ACTION_SCHEMAS } = await import('../voice/actionSchemas.js');
  const names = new Set(GEV_ACTION_SCHEMAS.map((s) => s.name));
  for (const t of [
    'show me x',
    'show earthquakes',
    'route from a to b',
    'fly the route',
    'zoom in',
    'track x',
    'stop tracking',
    'stop',
    'nearest aircraft',
    'clear the map',
    'whole globe',
    'street view',
  ])
    assert.ok(names.has(parseCommand(t).action), t);
});

test('router runs actions, stamps receipts, keeps no memory', async () => {
  const calls = [];
  const receipts = [];
  const router = createCommandRouter({
    runAction: async (n, a, o) => {
      calls.push([n, a, o.agentStamp]);
      return { ok: true, say: 'done' };
    },
    audit: (r) => receipts.push(r),
  });
  const r = await router.handle('show earthquakes', { agentStamp: 'dottie' });
  assert.equal(r.status, 'done');
  assert.equal(calls[0][2], 'dottie');
  assert.equal(receipts[0].agentStamp, 'dottie');
  assert.equal((await router.handle('explain the map')).status, 'unavailable');
  assert.equal((await router.handle('route this')).status, 'clarify');
});

test('Laya tie-break is advisory and still grammar-checked', async () => {
  const runs = [];
  const laya = { choose: async () => ({ choice: 'turn on', confidence: 0.9 }) };
  const router = createCommandRouter({
    runAction: async (n, a) => {
      runs.push([n, a]);
      return { ok: true };
    },
    laya,
  });
  const r = await router.handle('can i see earthquakes');
  assert.equal(r.via, 'laya');
  assert.deepEqual(runs[0], [
    'set_layer_visibility',
    { layerId: 'earthquakes', enabled: true },
  ]);
  const low = createCommandRouter({
    runAction: async () => ({ ok: true }),
    laya: { choose: async () => ({ choice: 'turn on', confidence: 0.3 }) },
  });
  assert.equal((await low.handle('can i see earthquakes')).status, 'no_match');
});

test('backends speak local wire formats (no vendor default)', async () => {
  let seen;
  const fetchImpl = async (url, init) => {
    seen = [url, JSON.parse(init.body)];
    return {
      ok: true,
      json: async () =>
        url.endsWith('systemone')
          ? { answers: { intent: { choice: 'route', confidence: 0.8 } } }
          : { choices: [{ message: { content: 'It is a fire.' } }] },
    };
  };
  const ex = createChatCompletionsExplainer({
    baseUrl: 'http://127.0.0.1:8488/v1',
    model: 'lfm3',
    fetchImpl,
  });
  assert.equal(await ex.explain({ question: 'q' }), 'It is a fire.');
  assert.equal(seen[0], 'http://127.0.0.1:8488/v1/chat/completions');
  const laya = createLayaIntentClassifier({ fetchImpl });
  assert.deepEqual(await laya.choose({ utterance: 'x' }), {
    choice: 'route',
    confidence: 0.8,
  });
  assert.equal(seen[1].questions.intent.type, 'choice');
  assert.equal(seen[0], 'http://127.0.0.1:8473/v1/systemone');
  assert.equal(
    seen[1].questions.intent.criteria['around me'],
    LAYA_INTENT_CRITERIA['around me'],
  );
  assert.equal(seen[1].questions.around.type, 'choice');
  assert.equal(
    seen[1].questions.around.criteria['area check'],
    LAYA_AROUND_CRITERIA['area check'],
  );
  assert.equal(
    seen[1].questions.alias.criteria.navigate,
    LAYA_ALIAS_CRITERIA.navigate,
  );
  assert.equal(seen[1].questions.is_route.type, 'bool');
  assert.ok(seen[1].questions.intent.criteria.explain);
  const down = createLayaIntentClassifier({
    fetchImpl: async () => {
      throw new TypeError('fetch failed');
    },
  });
  await assert.rejects(down.choose({ utterance: 'x' }), (err) => {
    assert.equal(isLayaUnreachable(err), true);
    return true;
  });
});

test('tolerates what local ASR actually heard (Parakeet spike, 2026-11-24)', () => {
  assert.deepEqual(act('Hey Atlas, show me Fort Worth.').args, {
    query: 'Fort Worth',
    viewMode: 'close',
  });
  const r = act('Rou from Sundon Square to Fort Worth Stockyards by car.');
  assert.equal(r.action, 'annotate_map');
  assert.deepEqual(r.args.annotations[0].points, [
    { target: 'Sundon Square' },
    { target: 'Fort Worth Stockyards' },
  ]);
  assert.deepEqual(act('Truck November 123 Alpha Bravo').args, {
    query: 'November 123 Alpha Bravo',
  });
  // Only the first word is corrected: a place called "Root" stays a place.
  assert.equal(act('show me Root Square').args.query, 'Root Square');
});

test('pickLayaAnswers prefers a confident around-me or area-check gate', () => {
  assert.deepEqual(
    pickLayaAnswers({
      around: { choice: 'area check', confidence: 0.91 },
      intent: { choice: 'none', confidence: 0.69 },
    }),
    { choice: 'around me', confidence: 0.91 },
  );
  assert.deepEqual(
    pickLayaAnswers({
      around: { choice: 'other', confidence: 0.77 },
      intent: { choice: 'route', confidence: 1 },
    }),
    { choice: 'route', confidence: 1 },
  );
  assert.deepEqual(
    pickLayaAnswers({
      around: { choice: 'around me', confidence: 0.51 },
      intent: { choice: 'none', confidence: 0.69 },
    }),
    { choice: 'none', confidence: 0.69 },
  );
  assert.deepEqual(
    pickLayaAnswers({
      around: { choice: 'around me', confidence: 0.63 },
      intent: { choice: 'none', confidence: 0.99 },
    }),
    { choice: 'none', confidence: 0.99 },
  );
  // Bare "around me" still wins when the around-gate is the stronger pick.
  assert.deepEqual(
    pickLayaAnswers({
      around: { choice: 'around me', confidence: 0.89 },
      intent: { choice: 'none', confidence: 0.8 },
    }),
    { choice: 'around me', confidence: 0.89 },
  );
});

test('pickLayaAnswers uses word-gated aliases and bools when intent is weak', () => {
  assert.deepEqual(
    pickLayaAnswers(
      {
        around: { choice: 'other', confidence: 0.61 },
        intent: { choice: 'none', confidence: 0.39 },
        alias: { choice: 'navigate', confidence: 1 },
      },
      { utterance: 'navigate to Haslet' },
    ),
    { choice: 'route', confidence: 1 },
  );
  assert.deepEqual(
    pickLayaAnswers(
      {
        around: { choice: 'other', confidence: 0.82 },
        intent: { choice: 'none', confidence: 0.78 },
        alias: { choice: 'drive', confidence: 1 },
      },
      { utterance: 'drive to Dallas' },
    ),
    { choice: 'route', confidence: 1 },
  );
  // "go to Dallas" must not become route just because alias said drive.
  assert.deepEqual(
    pickLayaAnswers(
      {
        around: { choice: 'other', confidence: 0.69 },
        intent: { choice: 'none', confidence: 0.38 },
        alias: { choice: 'drive', confidence: 0.7 },
        is_show_place: { noul: 0.75 },
        is_route: { noul: 0.41 },
      },
      { utterance: 'go to Dallas' },
    ),
    { choice: 'show me', confidence: 0.75 },
  );
  assert.deepEqual(
    pickLayaAnswers(
      {
        around: { choice: 'other', confidence: 0.7 },
        intent: { choice: 'none', confidence: 0.58 },
        alias: { choice: 'other', confidence: 0.25 },
        is_show_place: { noul: 0.68 },
        is_route: { noul: 0.23 },
      },
      { utterance: 'show me Fort Worth' },
    ),
    { choice: 'show me', confidence: 0.68 },
  );
  assert.deepEqual(
    pickLayaAnswers(
      {
        around: { choice: 'around me', confidence: 0.48 },
        intent: { choice: 'none', confidence: 0.67 },
        alias: { choice: 'hide', confidence: 1 },
      },
      { utterance: 'hide earthquakes' },
    ),
    { choice: 'turn off', confidence: 1 },
  );
  assert.deepEqual(
    pickLayaAnswers(
      {
        around: { choice: 'around me', confidence: 0.47 },
        intent: { choice: 'none', confidence: 0.63 },
        alias: { choice: 'show layer', confidence: 0.98 },
      },
      { utterance: 'show earthquakes' },
    ),
    { choice: 'turn on', confidence: 0.98 },
  );
  assert.deepEqual(
    pickLayaAnswers(
      {
        around: { choice: 'other', confidence: 0.67 },
        intent: { choice: 'street view', confidence: 0.38 },
        alias: { choice: 'street view', confidence: 0.9 },
      },
      { utterance: 'street view' },
    ),
    { choice: 'street view', confidence: 0.9 },
  );
  // Confident zoom-in intent is kept even if the zoom-out alias is confused.
  assert.deepEqual(
    pickLayaAnswers(
      {
        around: { choice: 'other', confidence: 0.45 },
        intent: { choice: 'zoom in', confidence: 1 },
        alias: { choice: 'zoom out', confidence: 0.98 },
      },
      { utterance: 'zoom in' },
    ),
    { choice: 'zoom in', confidence: 1 },
  );
  assert.deepEqual(
    pickLayaAnswers(
      {
        around: { choice: 'other', confidence: 0.49 },
        intent: { choice: 'zoom in', confidence: 0.65 },
        alias: { choice: 'zoom out', confidence: 1 },
      },
      { utterance: 'zoom out a bit' },
    ),
    { choice: 'zoom out', confidence: 1 },
  );
  assert.deepEqual(
    pickLayaAnswers(
      {
        around: { choice: 'other', confidence: 0.44 },
        intent: { choice: 'none', confidence: 0.33 },
        alias: { choice: 'other', confidence: 0.4 },
        is_layer_off: { noul: 0.76 },
      },
      { utterance: 'turn traffic off' },
    ),
    { choice: 'turn off', confidence: 0.76 },
  );
  // Confident whole-globe intent beats a "show layer" alias.
  assert.deepEqual(
    pickLayaAnswers(
      {
        around: { choice: 'other', confidence: 0.45 },
        intent: { choice: 'whole globe', confidence: 0.72 },
        alias: { choice: 'show layer', confidence: 0.71 },
        is_show_place: { noul: 0.73 },
      },
      { utterance: 'show the whole earth' },
    ),
    { choice: 'whole globe', confidence: 0.72 },
  );
});

test("what's around me is area awareness, not an explanation", () => {
  const here = parseCommand("Hey Atlas, what's around me");
  assert.equal(here.ok, true);
  assert.equal(here.kind, 'briefing');
  assert.equal(here.action, 'area_awareness');
  assert.equal(here.args.here, true);
  assert.equal(parseCommand('around me').action, 'area_awareness');
  assert.equal(parseCommand('anything near me').action, 'area_awareness');
  assert.equal(parseCommand('area check').action, 'area_awareness');
  assert.equal(parseCommand('area briefing').args.here, true);
  assert.equal(parseCommand("what's nearby").action, 'area_awareness');
  const place = parseCommand("what's around Fort Worth");
  assert.equal(place.rule, 'around_place');
  assert.equal(place.args.query, 'Fort Worth');
  assert.equal(parseCommand('what is a fire perimeter').kind, 'explain');
});

test("what's being said around me is heard speech, not area awareness", () => {
  for (const phrase of [
    'what did they say',
    "Hey Atlas, what's being said around me",
    'what are they saying',
    'what was just said',
    'who said what',
  ]) {
    const parsed = parseCommand(phrase);
    assert.equal(parsed.action, 'scene_speech', phrase);
    assert.equal(parsed.kind, 'briefing', phrase);
  }
  assert.equal(parseCommand("what's around me").action, 'area_awareness');
});

test('pickLayaAnswers prefers what they said over an area briefing', () => {
  assert.deepEqual(
    pickLayaAnswers({
      around: { choice: 'what did they say', confidence: 0.92 },
      intent: { choice: 'around me', confidence: 0.7 },
    }),
    { choice: 'what did they say', confidence: 0.92 },
  );
});

test('area awareness briefing uses the current or snapped location and does not run a map action', async () => {
  const ran = [];
  const router = createCommandRouter({
    runAction: async (name, args) => {
      ran.push([name, args]);
      return { ok: true };
    },
    getLocation: async () => ({ lat: 32.75, lon: -97.33, source: 'gps' }),
    areaAwareness: {
      around: async ({ lat, lon }) => ({
        ok: true,
        say: `Around you. Heat Advisory near ${lat.toFixed(2)}, ${lon.toFixed(2)}.`,
      }),
    },
    snapPlace: async (q) =>
      q.toLowerCase() === 'haslet'
        ? { canonical: 'Haslet', lat: 32.97, lon: -97.35 }
        : null,
  });
  const here = await router.handle("Hey Atlas, what's around me");
  assert.equal(here.status, 'briefed');
  assert.match(here.say, /Around you/);
  assert.equal(ran.length, 0);
  const place = await router.handle("what's around Haslet");
  assert.equal(place.status, 'briefed');
  assert.match(place.say, /32\.97/);
  const missing = await createCommandRouter({
    runAction: async () => ({ ok: true }),
  }).handle("what's around me");
  assert.equal(missing.status, 'unavailable');
  assert.match(missing.say, /location/);
});

test('Laya is the primary command path; picks are still grammar-checked', async () => {
  const runs = [];
  const asked = [];
  const router = createCommandRouter({
    runAction: async (n, a) => {
      runs.push([n, a]);
      return { ok: true };
    },
    laya: {
      choose: async ({ utterance }) => {
        asked.push(utterance);
        return { choice: 'route', confidence: 0.99 };
      },
    },
  });
  const r = await router.plan('Hey Atlas, route to Haslet');
  assert.equal(r.via, 'laya');
  assert.equal(r.parsed.kind, 'clarify');
  assert.equal(r.parsed.need, 'origin');
  assert.equal(r.parsed.partial.toTarget, 'Haslet');
  assert.deepEqual(asked, ['route to Haslet']);
  assert.equal(r.notice, undefined);
});

test('Laya maps a confident around-me pick to area awareness', async () => {
  const router = createCommandRouter({
    runAction: async () => ({ ok: true }),
    laya: {
      choose: async () => ({ choice: "what's around me", confidence: 0.97 }),
    },
  });
  const r = await router.plan("what's around me");
  assert.equal(r.via, 'laya');
  assert.equal(r.parsed.action, 'area_awareness');
  assert.equal(r.parsed.args.here, true);
  const place = await router.plan("what's around Fort Worth");
  assert.equal(place.via, 'laya');
  assert.equal(place.parsed.rule, 'around_place');
  assert.equal(place.parsed.args.query, 'Fort Worth');
  const hereRouter = createCommandRouter({
    runAction: async () => ({ ok: true }),
    laya: { choose: async () => ({ choice: 'around me', confidence: 0.9 }) },
  });
  for (const phrase of [
    'area check',
    'anything near me',
    "what's going on around here",
  ]) {
    const hit = await hereRouter.plan(phrase);
    assert.equal(hit.via, 'laya', phrase);
    assert.equal(hit.parsed.action, 'area_awareness', phrase);
    assert.equal(hit.parsed.args.here, true, phrase);
  }
});

test('Laya turn-off / hide picks still parse hide earthquakes', async () => {
  for (const choice of ['turn off', 'hide']) {
    const router = createCommandRouter({
      runAction: async () => ({ ok: true }),
      laya: { choose: async () => ({ choice, confidence: 0.9 }) },
    });
    const r = await router.plan('hide earthquakes');
    assert.equal(r.via, 'laya', choice);
    assert.equal(r.parsed.action, 'set_layer_visibility', choice);
    assert.equal(r.parsed.args.enabled, false, choice);
  }
});

test('Laya explain picks go to the explanation path, not a command', async () => {
  const runs = [];
  const router = createCommandRouter({
    runAction: async (n) => (runs.push(n), { ok: true }),
    laya: { choose: async () => ({ choice: 'explain', confidence: 0.9 }) },
  });
  const r = await router.handle('why is that road red');
  assert.equal(r.via, 'laya');
  assert.equal(r.status, 'unavailable');
  assert.match(r.say, /No explanation model/);
  assert.deepEqual(runs, []);
});

test('when Laya is unreachable, the local grammar runs with a spoken notice', async () => {
  const router = createCommandRouter({
    runAction: async () => ({ ok: true }),
    laya: {
      choose: async () => {
        const err = new Error('fetch failed');
        err.unreachable = true;
        throw err;
      },
    },
  });
  const around = await router.plan("Hey Atlas, what's around me");
  assert.equal(around.via, 'grammar');
  assert.equal(around.notice, LAYA_UNREACHABLE_NOTICE);
  assert.equal(around.parsed.action, 'area_awareness');
  const route = await router.handle('Hey Atlas, route to Haslet');
  assert.equal(route.via, 'grammar');
  assert.equal(route.notice, LAYA_UNREACHABLE_NOTICE);
  assert.equal(route.status, 'clarify');
  assert.equal(route.need, 'origin');
});

test('gazetteer snap runs before Laya sees the transcript', async () => {
  const asked = [];
  const router = createCommandRouter({
    runAction: async () => ({ ok: true }),
    snapPlace: async (t) =>
      t === 'Haslett'
        ? { canonical: 'Haslet', lat: 32.974, lon: -97.348 }
        : null,
    laya: {
      choose: async ({ utterance }) => {
        asked.push(utterance);
        return { choice: 'route', confidence: 0.95 };
      },
    },
  });
  const r = await router.plan('route to Haslett');
  assert.deepEqual(asked, ['route to Haslet']);
  assert.equal(r.via, 'laya');
  assert.equal(r.parsed.partial.toTarget, 'Haslet');
});

test('scene speech briefs session memory and does not run a map action', async () => {
  const ran = [];
  const router = createCommandRouter({
    runAction: async (name) => (ran.push(name), { ok: true }),
    sceneSpeech: () => 'Speaker 2 said: watch the left side',
  });
  const r = await router.handle('Hey Atlas, what did they say');
  assert.equal(r.action, 'scene_speech');
  assert.equal(r.status, 'briefed');
  assert.equal(r.say, 'Speaker 2 said: watch the left side');
  assert.deepEqual(ran, []);
  const empty = await createCommandRouter({
    runAction: async () => ({ ok: true }),
  }).handle("what's being said around me");
  assert.equal(empty.say, "I haven't heard anyone else.");
});

