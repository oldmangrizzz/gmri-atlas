/**
 * GMRI deterministic command grammar for God's Eye View.
 *
 * Text in (from any ASR, a keyboard, or a digital team member), one GEV
 * action out, with no language model in the path. The same utterance always
 * yields the same action. Anything the grammar cannot place is returned as
 * `explain` or `no_match`; it is never guessed.
 *
 * Output actions are the existing GEV action names and argument shapes
 * (src/voice/actionSchemas.js), so the result can be handed straight to the
 * existing runner (`voiceCommands.runner(name, args)` / createGevActionRunner).
 *
 * Pure: no DOM, Cesium, network or Node imports.
 * @module gmri/commandGrammar
 */

import { voiceLayerAliasMap } from '../voice/layerManifest.js';

// Wake word is "Hey Atlas" (Grizz, 2026-11-24). Measured the same day on this
// box against five Piper voices (lessac, amy, joe, ryan, hfc_female), seven
// phrases each (35 utterances). Voz heard "Atlas" correctly in 35/35; it once
// heard the prefix as "Hay Atlas" (lessac, already allowed). Parakeet int8
// heard "Atlas" in 34/35; the only name mishearing was joe-medium "Hey Atlas."
// -> "Hey kvas." No other name variants were observed; none are invented.
const WAKE =
  /^(?:(?:(?:hey|ok|okay|hi|hay)[\s,]+)(?:atlas|kvas)|atlas)\b[\s,:.!]*/i;

// Command verbs ASR mis-hears at the start of an utterance, from the same
// spike: "route" -> "rou", "track" -> "truck". Only the first word is fixed.
const ASR_VERB_FIXES = [
  [/^(?:rou|root|rout|raut|rute)\b/i, 'route'],
  [/^truck\b/i, 'track'],
];
const POLITE =
  /\b(?:please|could you|can you|would you|for me|real quick|now)\b/gi;

/** True when the utterance opens with a wake word ("Hey Atlas", "Atlas", ...). */
export function hasWakeWord(text) {
  return WAKE.test(String(text ?? '').trim());
}

/** Lower-case, strip wake word, courtesy words and trailing punctuation. */
export function normalizeUtterance(text) {
  return normalizeCased(text).toLowerCase();
}

/** The same normalization, keeping the speaker's casing for place names. */
export function normalizeCasedUtterance(text) {
  return normalizeCased(text);
}

function normalizeCased(text) {
  let out = String(text ?? '')
    .trim()
    .replace(WAKE, '')
    .replace(POLITE, ' ')
    .replace(/[.!?]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  for (const [re, verb] of ASR_VERB_FIXES) out = out.replace(re, verb);
  return out;
}

const MODE_WORDS = [
  [/\b(?:on foot|walk(?:ing)?)\b/, 'walking'],
  [/\b(?:bike|bicycle|cycl(?:e|ing))\b/, 'cycling'],
  [/\b(?:car|driv(?:e|ing)|by road)\b/, 'driving'],
];

function routeMode(text) {
  for (const [re, mode] of MODE_WORDS) if (re.test(text)) return mode;
  return 'driving';
}

function stripMode(text) {
  return text
    .replace(
      /\b(?:by|on|via)?\s*(?:foot|walking|walk|bike|bicycle|cycling|car|driving|road)\b/g,
      '',
    )
    .replace(/\s+/g, ' ')
    .trim();
}

const ZOOM_AMOUNT = [
  [/\b(?:a lot|way|much|far)\b/, 'lot'],
  [/\b(?:a little|a bit|slightly|a touch)\b/, 'little'],
];

let aliasCache = null;
function aliases() {
  if (!aliasCache) {
    // Longest alias first so "military flights" wins over "military".
    aliasCache = [...voiceLayerAliasMap().entries()].sort(
      (a, b) => b[0].length - a[0].length,
    );
  }
  return aliasCache;
}

/** Resolve a spoken phrase to a toggleable GEV layer id, or null. */
export function resolveLayer(phrase) {
  const p = String(phrase || '')
    .toLowerCase()
    .replace(/\b(?:the|layer|layers|data|feed|overlay|all)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!p) return null;
  for (const [alias, id] of aliases()) {
    if (p === alias) return id;
  }
  // Plural/singular tolerance: "earthquake" -> "earthquakes", "fires" -> alias.
  for (const [alias, id] of aliases()) {
    if (p + 's' === alias || p === alias + 's') return id;
  }
  return null;
}

const ok = (rule, action, args = {}) => ({
  ok: true,
  kind: 'action',
  rule,
  action,
  args,
});

/**
 * Parse one utterance.
 * @returns {{ok:true,kind:'action',rule:string,action:string,args:object}
 *   | {ok:false,kind:'explain',question:string}
 *   | {ok:false,kind:'clarify',rule:string,need:string,partial?:object}
 *   | {ok:false,kind:'no_match',text:string}}
 */
export function parseCommand(input) {
  const cased = normalizeCased(input);
  const text = cased.toLowerCase();
  // Slots are matched in lower case but returned with the speaker's casing.
  const keep = (slot) => {
    if (!slot) return slot;
    const at = text.lastIndexOf(slot);
    return at < 0 || cased.length !== text.length
      ? slot
      : cased.slice(at, at + slot.length);
  };
  if (!text) return { ok: false, kind: 'no_match', text };
  let m;

  // --- stop / clear / reset -------------------------------------------------
  if (/^(?:stop tracking|stop following|let it go|release)$/.test(text))
    return ok('stop_tracking', 'stop_tracking');
  if (/^(?:stop|stop moving|hold|freeze)(?: (?:the )?camera)?$/.test(text))
    return ok('stop_camera', 'move_camera', { motion: 'stop' });
  if (
    /^clear(?: the)? (?:map|annotations|marks|markers|routes?|pins)$/.test(text)
  )
    return ok('clear', 'clear_annotations');
  if (
    /^(?:show (?:me )?the (?:whole )?(?:globe|earth|world)|zoom (?:all the way )?out to (?:the )?(?:globe|earth|world)|(?:whole|full) globe|reset view)$/.test(
      text,
    )
  )
    return ok('globe', 'zoom_to_globe');

  // --- zoom -----------------------------------------------------------------
  if ((m = text.match(/^zoom (in|out)\b(.*)$/))) {
    const amount = ZOOM_AMOUNT.find(([re]) => re.test(m[2]))?.[1] ?? 'medium';
    return ok('zoom', 'adjust_camera_zoom', { direction: m[1], amount });
  }

  // --- routes ("route this", "route from A to B", "directions to B") ----------
  if (/^(?:fly|ride|follow|play) (?:the |that |this )?route\b/.test(text)) {
    const speed = /\bfast\b/.test(text)
      ? 'fast'
      : /\bslow\b/.test(text)
        ? 'slow'
        : 'normal';
    return ok('fly_route', 'fly_route', { speed });
  }
  if (
    (m = text.match(
      /^(?:route|directions|navigate|get directions|how do i get|take me|drive)\b\s*(.*)$/,
    ))
  ) {
    const mode = routeMode(m[1]);
    const rest = stripMode(m[1]).replace(/^(?:me\s+)?/, '');
    const fromTo = rest.match(/^from (.+?) to (.+)$/);
    if (fromTo)
      return ok('route_from_to', 'annotate_map', {
        annotations: [
          {
            type: 'route',
            points: [{ target: keep(fromTo[1]) }, { target: keep(fromTo[2]) }],
            mode,
          },
        ],
      });
    const toOnly = rest.match(/^(?:to|towards?) (.+)$/);
    if (toOnly)
      return {
        ok: false,
        kind: 'clarify',
        rule: 'route_to',
        need: 'origin',
        partial: { toTarget: keep(toOnly[1]), mode },
      };
    if (/^(?:this|that|it|here|there)?$/.test(rest))
      return {
        ok: false,
        kind: 'clarify',
        rule: 'route_this',
        need: 'origin_and_destination',
        partial: { mode },
      };
  }

  // --- tracking / nearest aircraft -------------------------------------------
  if (
    (m = text.match(
      /^(?:nearest|closest) (military )?(?:aircraft|plane|flight|jet)(?: (?:to|near) (.+))?$/,
    ))
  )
    return ok('nearest_aircraft', 'select_nearest_aircraft', {
      layerId: m[1] ? 'military' : 'flights',
      ...(m[2] ? { locationQuery: keep(m[2]) } : {}),
    });
  if ((m = text.match(/^(?:track|follow|lock on(?: to)?) (.+)$/)))
    return ok('track', 'track_entity', { query: keep(m[1]) });

  // --- street level ---------------------------------------------------------
  if (
    (m = text.match(
      /^(?:show (?:me )?)?street (?:level|view)(?: (?:at|of|in|for) (.+))?$/,
    ))
  )
    return ok(
      'street_level',
      'show_street_level',
      m[1] ? { query: keep(m[1]) } : {},
    );

  // --- layers on / off ------------------------------------------------------
  if ((m = text.match(/^(?:hide|turn off|disable|remove|kill|drop) (.+)$/))) {
    const layerId = resolveLayer(m[1]);
    if (layerId)
      return ok('layer_off', 'set_layer_visibility', {
        layerId,
        enabled: false,
      });
    return {
      ok: false,
      kind: 'clarify',
      rule: 'layer_off',
      need: 'layer',
      partial: { phrase: m[1] },
    };
  }
  if (
    (m = text.match(
      /^(?:turn on|enable|add|overlay|show(?: me)?|display|put up) (.+)$/,
    ))
  ) {
    const phrase = m[1].replace(/\s+(?:on|up)$/, '');
    const layerId = resolveLayer(phrase);
    if (layerId)
      return ok('layer_on', 'set_layer_visibility', { layerId, enabled: true });
    if (!/^(?:show|display)/.test(text))
      return {
        ok: false,
        kind: 'clarify',
        rule: 'layer_on',
        need: 'layer',
        partial: { phrase },
      };
    // "show me X" where X is not a layer is a place.
    if (/^(?:show|display)/.test(text))
      return ok('show_place', 'fly_to_location', {
        query: keep(phrase),
        viewMode: 'close',
      });
  }
  if ((m = text.match(/^(?:turn|switch) (.+?) (on|off)$/))) {
    const layerId = resolveLayer(m[1]);
    if (layerId)
      return ok('layer_toggle', 'set_layer_visibility', {
        layerId,
        enabled: m[2] === 'on',
      });
  }

  // --- go to a place --------------------------------------------------------
  if (
    (m = text.match(
      /^(?:fly (?:me )?to|go to|take me to|jump to|zoom (?:in )?(?:to|on)|center on|find|where is|locate) (.+)$/,
    ))
  )
    return ok('goto', 'fly_to_location', {
      query: keep(m[1]),
      viewMode: 'close',
    });

  // --- what's being said around me (heard speech, not places) ---------------
  if (
    /^(?:what(?:'s| is|s)? being said(?: around(?: me| here| us)?)?|what are they saying(?: around(?: me| here)?)?|what did they say|what was just said|what did i just hear|who said what|repeat what they said)$/.test(
      text,
    )
  )
    return {
      ok: true,
      kind: 'briefing',
      rule: 'heard_around',
      action: 'scene_speech',
      args: {},
    };

  // --- area awareness (on-demand, around the current place; not a walk) ------
  if (
    /^(?:what(?:'s| is|s)?|whats|tell me(?: about)?|brief me(?: on)?)\s+(?:going on |happening )?(?:around|near)(?:\s+me|\s+here|\s+this area|\s+us)?$/.test(
      text,
    ) ||
    /^(?:around me|near me|nearby|what(?:'s| is) nearby|anything (?:near me|nearby)|area check|area briefing|check the area)$/.test(
      text,
    )
  )
    return {
      ok: true,
      kind: 'briefing',
      rule: 'around_me',
      action: 'area_awareness',
      args: { here: true },
    };
  if (
    (m = text.match(
      /^(?:what(?:'s| is)|tell me(?: about)?|brief me(?: on)?)\s+(?:going on |happening )?(?:around|near) (.+)$/,
    ))
  ) {
    const place = m[1].replace(/^(?:me|here|this area|us)\s*$/, '').trim();
    if (place)
      return {
        ok: true,
        kind: 'briefing',
        rule: 'around_place',
        action: 'area_awareness',
        args: { query: keep(place) },
      };
  }

  // --- explanation: the only path that may reach a language model ------------
  if (
    /^(?:explain|why|what(?:'s| is| are| was)?|who|how come|tell me about|describe|brief me|summari[sz]e)\b/.test(
      text,
    )
  )
    return { ok: false, kind: 'explain', question: text };

  return { ok: false, kind: 'no_match', text };
}

/** The rule table, for documentation and for a team member's tool card. */
export const GRAMMAR_EXAMPLES = Object.freeze([
  ['show me Fort Worth', 'fly_to_location'],
  ['show earthquakes', 'set_layer_visibility'],
  ['hide traffic', 'set_layer_visibility'],
  ['route from Fort Worth to Dallas by car', 'annotate_map(route)'],
  ['route this', 'clarify(origin_and_destination)'],
  ['fly the route', 'fly_route'],
  ['zoom in a little', 'adjust_camera_zoom'],
  ['track N123AB', 'track_entity'],
  ['nearest military aircraft', 'select_nearest_aircraft'],
  ['street view at Sundance Square', 'show_street_level'],
  ['clear the map', 'clear_annotations'],
  ["what's around me", 'area_awareness'],
  ['what did they say', 'scene_speech'],
  ["what's being said around me", 'scene_speech'],
  ['stop tracking', 'stop_tracking'],
  ['whole globe', 'zoom_to_globe'],
  ['explain this fire perimeter', 'explain → optional LLM'],
]);
