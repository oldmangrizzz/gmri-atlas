/**
 * GMRI command router: transcript (after Voz + gazetteer snap) -> Laya
 * (when configured) -> GEV action, with the local deterministic grammar as
 * the fallback if Laya is unreachable, and an optional explanation backend.
 *
 * Inside/outside boundary (Gooey protocol): GEV is a shared external tool.
 * Every call carries the caller's own `agentStamp`; the router keeps NO
 * conversation memory and never stores, merges or forwards one caller's
 * context to another. Each team member brings its own explainer if it wants
 * one; GEV only acts and reports.
 *
 * Laya (System One) picks one of the grammar's own verbs; the grammar still
 * has to accept the result and fill arguments. Laya never invents an action
 * or grants permission. A language model is used only for explanations.
 * @module gmri/commandRouter
 */

import { normalizeCasedUtterance, parseCommand } from './commandGrammar.js';
import { placeQueryVariants } from './placeQualifiers.js';
import { hasCoordinates } from './currentLocation.js';
import { decimate } from './routing/geo.js';

const DEFAULT_LAYA_THRESHOLD = 0.6;

/** Spoken when Laya is configured but cannot be reached; local grammar runs. */
export const LAYA_UNREACHABLE_NOTICE =
  'Laya is not reachable. Using the local command parser.';

/**
 * @param {object} deps
 * @param {(name:string,args:object,opts?:object)=>Promise<object>} deps.runAction
 *   GEV's runner, e.g. `voiceCommands.runner` or createGevActionRunner().
 * @param {null|{choose:(q:object)=>Promise<{choice:string,confidence:number}>}} [deps.laya]
 * @param {null|{explain:(q:{question:string,context:object,signal?:AbortSignal})=>Promise<string>}} [deps.explainer]
 * @param {(stamp:string)=>object} [deps.readContext] read-only world packet for explanations
 * @param {(event:object)=>void} [deps.audit] receipt sink (who asked, what ran, result)
 * @param {null|((text:string)=>Promise<null|{canonical:string,lat:number,lon:number}>)} [deps.snapPlace]
 *   DFW gazetteer snap for spoken place slots (ASR service /snap). Read-only.
 * @param {null|{route:(q:object)=>Promise<object>}} [deps.routePlanner]
 *   system-state router (gev-route service). Read-only planning; the map
 *   only changes when the plan is executed.
 */
export function createCommandRouter({
  runAction,
  laya = null,
  explainer = null,
  readContext = () => ({}),
  audit = () => {},
  layaThreshold = DEFAULT_LAYA_THRESHOLD,
  snapPlace = null,
  routePlanner = null,
  getLocation = null,
  areaAwareness = null,
  sceneSpeech = null,
} = {}) {
  if (typeof runAction !== 'function')
    throw new TypeError('runAction is required');

  async function snap(text) {
    if (!snapPlace || !text) return null;
    try {
      let fuzzy = null;
      for (const variant of placeQueryVariants(text)) {
        const hit = await snapPlace(variant);
        if (!hit) continue;
        if (hit.how === 'exact' || hit.score === 100) return hit;
        if (!fuzzy || (hit.score || 0) > (fuzzy.score || 0)) fuzzy = hit;
      }
      return fuzzy;
    } catch {
      return null; // snapping is optional; the heard text stands
    }
  }

  /**
   * Parse (and, when configured, snap place names and plan the route) without
   * touching the map. Returns {parsed, via, readBack?, heard?}.
   */
  async function plan(utterance, { agentStamp = 'operator', signal } = {}) {
    let { parsed, via, notice, preSnap } = await parseWithLaya(
      utterance,
      signal,
    );
    parsed = await fillRouteOrigin(parsed, getLocation);
    if (!parsed.ok) return { parsed, via, notice };
    const heard = {};
    const lookup = async (slot) => {
      if (!slot) return null;
      return preSnap?.hits?.[slot] || (await snap(slot));
    };
    const spoken = (slot) => preSnap?.spoken?.[slot] || slot;
    if (parsed.action === 'fly_to_location' && parsed.args.query) {
      const hit = await lookup(parsed.args.query);
      if (hit && hit.canonical !== spoken(parsed.args.query)) {
        heard.query = spoken(parsed.args.query);
        parsed.args = { ...parsed.args, query: hit.canonical };
      } else if (hit && spoken(hit.canonical) !== hit.canonical) {
        heard.query = spoken(hit.canonical);
        parsed.args = { ...parsed.args, query: hit.canonical };
      }
    }
    const route =
      parsed.action === 'annotate_map' &&
      parsed.args.annotations?.[0]?.type === 'route'
        ? parsed.args.annotations[0]
        : null;
    if (route) {
      const ends = [route.points[0], route.points[route.points.length - 1]];
      const fromHere = Boolean(ends[0]?.here);
      const snapped = await Promise.all(
        ends.map((p) => (hasCoordinates(p) ? null : lookup(p.target))),
      );
      snapped.forEach((hit, i) => {
        if (hit && hit.canonical !== ends[i].target) {
          heard[i ? 'to' : 'from'] = ends[i].target;
          ends[i] = { ...ends[i], target: hit.canonical };
        }
      });
      if (routePlanner) {
        const mode =
          { walking: 'pedestrian', cycling: 'bicycle' }[route.mode] || 'auto';
        let planned = null;
        try {
          planned = await routePlanner.route({
            from: endForPlanner(ends[0], snapped[0]),
            to: endForPlanner(ends[1], snapped[1]),
            mode,
            agentStamp,
          });
        } catch {
          planned = null;
        }
        if (planned?.status === 'ok' && planned.chosen?.shape?.length > 1) {
          const pts = decimate(planned.chosen.shape, 12).map((p) => ({
            latitude: p.lat,
            longitude: p.lon,
          }));
          parsed.args = {
            annotations: [
              {
                ...route,
                points: pts,
                label: `${ends[0].target} → ${ends[1].target}`,
                ...(fromHere ? { here: true } : {}),
              },
            ],
          };
          const destName = ends[1].target;
          const dest = endForPlanner(ends[1], snapped[1]);
          return {
            parsed,
            via,
            notice,
            readBack: fromHere
              ? phraseRouteFromHere(planned.say, destName)
              : planned.say,
            ledger: planned.ledger,
            heard,
            guidance: {
              shape: planned.chosen.shape,
              maneuvers: planned.chosen.maneuvers || [],
              from: endForPlanner(ends[0], snapped[0]),
              to: dest,
              mode,
              km: planned.chosen.km,
              minutes: planned.chosen.minutes,
            },
          };
        }
        if (planned?.status === 'no_route')
          return {
            parsed: { ok: false, kind: 'refused', rule: 'standing_rule' },
            via,
            notice,
            say: planned.say,
            ledger: planned.ledger,
          };
      }
      parsed.args = {
        annotations: [
          {
            ...route,
            points: [ends[0], ...route.points.slice(1, -1), ends[1]],
          },
        ],
      };
    }
    return { parsed, via, notice, heard };
  }

  /** Run a plan from plan(). Map changes happen only here. */
  async function execute(
    planned,
    utterance,
    { agentStamp = 'operator', signal, started = Date.now() } = {},
  ) {
    const { parsed, via } = planned;
    let outcome;
    if (parsed.kind === 'refused') {
      outcome = { status: 'refused', say: planned.say };
    } else if (parsed.ok && parsed.action === 'area_awareness') {
      outcome = await briefAround(parsed);
    } else if (parsed.ok && parsed.action === 'scene_speech') {
      outcome = briefScene();
    } else if (parsed.ok) {
      const result = await runAction(parsed.action, parsed.args, {
        signal,
        agentStamp,
      });
      outcome = {
        status: result?.ok === false ? 'failed' : 'done',
        action: parsed.action,
        args: parsed.args,
        result,
        say: result?.say ?? planned.readBack ?? null,
        ...(planned.ledger ? { ledger: planned.ledger } : {}),
      };
    } else {
      outcome = await answer(parsed, { agentStamp, signal });
    }
    return receiptOf({
      agentStamp,
      utterance,
      via,
      parsed,
      outcome,
      started,
      notice: planned.notice,
      guidance: planned.guidance,
    });
  }

  async function handle(utterance, { agentStamp = 'operator', signal } = {}) {
    const started = Date.now();
    const planned = await plan(utterance, { agentStamp, signal });
    return execute(planned, utterance, { agentStamp, signal, started });
  }

  async function briefAround(parsed) {
    let point = null;
    if (parsed.args?.query) {
      const hit = await snap(parsed.args.query);
      if (hit && typeof hit.lat === 'number' && typeof hit.lon === 'number')
        point = { lat: hit.lat, lon: hit.lon, name: hit.canonical };
    } else if (typeof getLocation === 'function') {
      try {
        point = await getLocation();
      } catch {
        point = null;
      }
    }
    if (!hasCoordinates(point))
      return {
        status: 'unavailable',
        say: 'I need a location to say what is around you.',
      };
    const lookup = areaAwareness?.around || routePlanner?.around;
    if (typeof lookup !== 'function')
      return {
        status: 'unavailable',
        say: 'Area awareness is not connected.',
      };
    try {
      const report = await lookup({
        lat: point.lat,
        lon: point.lon,
        name: point.name,
      });
      return {
        status: report?.ok ? 'briefed' : 'unavailable',
        say: report?.say || 'Area awareness is not connected.',
        report,
      };
    } catch {
      return {
        status: 'unavailable',
        say: 'Area awareness is not connected.',
      };
    }
  }

  function briefScene() {
    const say =
      typeof sceneSpeech === 'function'
        ? sceneSpeech()
        : sceneSpeech?.brief
          ? sceneSpeech.brief()
          : null;
    return {
      status: 'briefed',
      action: 'scene_speech',
      say: say || "I haven't heard anyone else.",
    };
  }

  async function parseWithLaya(utterance, signal) {
    const preSnap = await snapPlacesInTranscript(utterance, snap);
    const snappedText = preSnap.text;
    let parsed = parseCommand(snappedText);
    let via = 'grammar';
    let notice;

    if (laya) {
      try {
        const verdict = await laya.choose({
          utterance: snappedText,
          signal,
        });
        if (
          verdict &&
          verdict.confidence >= layaThreshold &&
          verdict.choice &&
          verdict.choice !== 'none'
        ) {
          // Laya only picks the verb; the grammar must still accept the result.
          const retry = mapLayaChoice(verdict.choice, snappedText);
          if (retry.kind !== 'no_match') {
            const swap =
              (parsed.action === 'scene_speech' &&
                retry.action === 'area_awareness') ||
              (parsed.action === 'area_awareness' &&
                retry.action === 'scene_speech');
            if (!swap) {
              parsed = retry;
              via = 'laya';
            }
          }
        }
        // Reachable Laya with none / low confidence: keep the local parse
        // (no spoken notice). The grammar still must not invent.
      } catch {
        notice = LAYA_UNREACHABLE_NOTICE;
        via = 'grammar';
        parsed = parseCommand(snappedText);
      }
    }

    return { parsed, via, notice, preSnap };
  }

  async function answer(parsed, { agentStamp, signal }) {
    if (parsed.kind === 'explain') {
      if (!explainer)
        return {
          status: 'unavailable',
          say: 'No explanation model is connected. Commands still work.',
        };
      try {
        const base = readContext(agentStamp) || {};
        const heardAround =
          typeof sceneSpeech === 'function'
            ? undefined
            : sceneSpeech?.recent
              ? sceneSpeech.recent()
              : undefined;
        const text = await explainer.explain({
          question: parsed.question,
          context: {
            ...base,
            ...(heardAround && heardAround.length
              ? { heardAround }
              : {}),
          },
          signal,
        });
        if (text) return { status: 'explained', say: text };
      } catch {
        /* explainer is optional; fall through to the local unavailable path */
      }
      return {
        status: 'unavailable',
        say: 'No explanation model is connected. Commands still work.',
      };
    }
    if (parsed.kind === 'clarify')
      return {
        status: 'clarify',
        need: parsed.need,
        partial: parsed.partial ?? null,
        say: clarifyPrompt(parsed),
      };
    return { status: 'no_match', say: "I didn't catch a command." };
  }

  function receiptOf({
    agentStamp,
    utterance,
    via,
    parsed,
    outcome,
    started,
    notice,
    guidance,
  }) {
    const receipt = {
      agentStamp,
      utterance: String(utterance),
      via,
      rule: parsed.rule ?? parsed.kind,
      ...outcome,
      ...(notice ? { notice } : {}),
      ...(guidance ? { guidance } : {}),
      ms: Date.now() - started,
    };
    try {
      audit(receipt);
    } catch {
      /* receipts must not break commands */
    }
    return receipt;
  }

  return { handle, plan, execute };
}

function clarifyPrompt(parsed) {
  switch (parsed.need) {
    case 'origin':
      return originClarifyPrompt(parsed);
    case 'origin_and_destination':
      return 'Route from where to where?';
    case 'layer':
      return `I don't have a layer called "${parsed.partial?.phrase}".`;
    default:
      return 'Say that a different way?';
  }
}

async function fillRouteOrigin(parsed, getLocation) {
  if (
    !parsed ||
    parsed.ok ||
    parsed.kind !== 'clarify' ||
    parsed.need !== 'origin' ||
    !parsed.partial?.toTarget
  )
    return parsed;
  let here = null;
  if (typeof getLocation === 'function') {
    try {
      here = await getLocation();
    } catch (error) {
      here = { error: error?.error || 'unavailable' };
    }
  }
  if (hasCoordinates(here)) {
    const name = 'your location';
    return {
      ok: true,
      kind: 'action',
      rule: 'route_to',
      action: 'annotate_map',
      args: {
        annotations: [
          {
            type: 'route',
            points: [
              {
                target: name,
                lat: Number(here.lat),
                lon: Number(here.lon),
                here: true,
              },
              { target: parsed.partial.toTarget },
            ],
            mode: parsed.partial.mode || 'driving',
          },
        ],
      },
    };
  }
  return {
    ...parsed,
    locationError:
      here?.error ||
      (typeof getLocation === 'function' ? 'unavailable' : 'unavailable'),
  };
}

function endForPlanner(end, hit) {
  if (hasCoordinates(end))
    return {
      lat: Number(end.lat),
      lon: Number(end.lon),
      name: end.target || 'your location',
    };
  if (hasCoordinates(hit))
    return {
      lat: Number(hit.lat),
      lon: Number(hit.lon),
      name: hit.canonical || end?.target,
    };
  return end?.target;
}

/** Reorder a planner sentence so the destination leads and the origin is "your location". */
export function phraseRouteFromHere(say, dest) {
  const name = dest || 'that destination';
  if (!say) return `Route to ${name} from your location.`;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(
    `^((?:Warning\\. )?)Route\\s+your location\\s+to\\s+${escaped}\\s*:?\\s*`,
    'i',
  );
  if (re.test(say))
    return say
      .replace(re, `$1Route to ${name} from your location: `)
      .replace(/\s+/g, ' ')
      .trim();
  return `Route to ${name} from your location. ${say}`
    .replace(/\s+/g, ' ')
    .trim();
}

function originClarifyPrompt(parsed) {
  const dest = parsed.partial?.toTarget || 'that destination';
  switch (parsed.locationError) {
    case 'denied':
      return `I couldn't use your location because permission was denied. Route to ${dest} from where?`;
    case 'timeout':
      return `I couldn't get your location in time. Route to ${dest} from where?`;
    default:
      return `I couldn't get your location. Route to ${dest} from where?`;
  }
}

/** Drop a leading conversational verb so Laya's chosen verb can lead. */
function stripLeadVerb(text) {
  return String(text).replace(
    /^(?:i want to see|i wanna see|can i see|let me see|gimme|give me|put|get|bring up|pull up|lose|ditch|get rid of)\s+/,
    '',
  );
}

/** Gazetteer-snap place slots in the transcript before Laya sees it. */
async function snapPlacesInTranscript(utterance, snap) {
  const text = normalizeCasedUtterance(utterance);
  const empty = { text, hits: {}, spoken: {} };
  if (!text) return empty;
  const parsed = parseCommand(text);
  const slots = [];
  if (parsed.args?.query) slots.push(parsed.args.query);
  const points = parsed.args?.annotations?.[0]?.points;
  if (Array.isArray(points)) {
    for (const point of points) {
      if (point?.target) slots.push(point.target);
    }
  }
  if (parsed.partial?.toTarget) slots.push(parsed.partial.toTarget);
  if (!slots.length) return empty;
  let out = text;
  const hits = {};
  const spoken = {};
  for (const slot of slots) {
    const hit = await snap(slot);
    if (!hit?.canonical) continue;
    hits[slot] = hit;
    hits[hit.canonical] = hit;
    if (hit.canonical !== slot) {
      spoken[hit.canonical] = slot;
      const at = out.lastIndexOf(slot);
      if (at >= 0)
        out = out.slice(0, at) + hit.canonical + out.slice(at + slot.length);
    }
  }
  return { text: out, hits, spoken };
}

function remainderAfterChoice(text, choice) {
  const raw = stripLeadVerb(String(text || '').trim());
  const lower = raw.toLowerCase();
  const verb = String(choice || '').toLowerCase();
  if (verb && lower.startsWith(verb))
    return raw
      .slice(choice.length)
      .replace(/^[,:\s]+/, '')
      .trim();
  return raw;
}

/**
 * Map Laya's verb pick onto the local grammar. Clarify / briefing / explain
 * results are kept; a no_match means the pick did not produce an action.
 */
function mapLayaChoice(choice, text) {
  const rest = remainderAfterChoice(text, choice);
  switch (choice) {
    case 'what did they say':
    case "what's being said around me":
      return parseCommand('what did they say');
    case 'area check':
    case 'around me':
    case "what's around me": {
      const local = parseCommand(text);
      if (local.action === 'area_awareness') return local;
      const around = String(text || '')
        .replace(
          /^(?:what(?:'s| is|s)?|whats|tell me(?: about)?|brief me(?: on)?)\s+(?:going on |happening )?(?:around|near)\s+/i,
          '',
        )
        .trim();
      if (
        !around ||
        /^(?:me|here|this area|us|area check|area briefing|check the area|anything (?:near me|nearby))$/i.test(
          around,
        )
      )
        return parseCommand("what's around me");
      return parseCommand(`what's around ${around}`);
    }
    case 'explain':
      return { ok: false, kind: 'explain', question: text };
    case 'whole globe':
      return parseCommand('whole globe');
    case 'street view':
      return parseCommand(rest ? `street view ${rest}` : 'street view');
    case 'nearest aircraft':
      return parseCommand(
        rest ? `nearest aircraft ${rest}` : 'nearest aircraft',
      );
    case 'navigate':
    case 'drive':
    case 'take me': {
      const local = parseCommand(text);
      if (local.kind !== 'no_match') return local;
      return parseCommand(`route ${rest}`.trim());
    }
    case 'turn off':
    case 'hide':
    case 'turn on':
    case 'show layer': {
      const local = parseCommand(text);
      if (local.action === 'set_layer_visibility') return local;
      const prefixed = parseCommand(
        `${choice === 'show layer' ? 'show' : choice} ${rest}`.trim(),
      );
      if (prefixed.kind !== 'no_match') return prefixed;
      return local.kind !== 'no_match' ? local : parseCommand(text);
    }
    case 'fly the route':
      return parseCommand(rest ? `fly the route ${rest}` : 'fly the route');
    case 'stop tracking':
      return parseCommand('stop tracking');
    case 'clear the map':
      return parseCommand('clear the map');
    default: {
      const prefixed = parseCommand(`${choice} ${rest}`.trim());
      if (prefixed.kind !== 'no_match') return prefixed;
      return parseCommand(text);
    }
  }
}
