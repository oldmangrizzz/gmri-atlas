/**
 * GMRI command router: transcript -> grammar -> (optional Laya tie-break) ->
 * GEV action runner, with an optional, swappable explanation backend.
 *
 * Inside/outside boundary (Gooey protocol): GEV is a shared external tool.
 * Every call carries the caller's own `agentStamp`; the router keeps NO
 * conversation memory and never stores, merges or forwards one caller's
 * context to another. Each team member brings its own explainer if it wants
 * one; GEV only acts and reports.
 *
 * Laya (System One) results are advisory: they may pick between candidate
 * intents the grammar already allows, never invent an action or arguments,
 * and never grant permission.
 * @module gmri/commandRouter
 */

import { parseCommand } from './commandGrammar.js';
import { decimate } from './routing/geo.js';

const DEFAULT_LAYA_THRESHOLD = 0.6;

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
} = {}) {
  if (typeof runAction !== 'function')
    throw new TypeError('runAction is required');

  async function snap(text) {
    if (!snapPlace || !text) return null;
    try {
      return await snapPlace(text);
    } catch {
      return null; // snapping is optional; the heard text stands
    }
  }

  /**
   * Parse (and, when configured, snap place names and plan the route) without
   * touching the map. Returns {parsed, via, readBack?, heard?}.
   */
  async function plan(utterance, { agentStamp = 'operator', signal } = {}) {
    const { parsed, via } = await parseWithLaya(utterance, signal);
    if (!parsed.ok) return { parsed, via };
    const heard = {};
    if (parsed.action === 'fly_to_location' && parsed.args.query) {
      const hit = await snap(parsed.args.query);
      if (hit && hit.canonical !== parsed.args.query) {
        heard.query = parsed.args.query;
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
      const snapped = await Promise.all(ends.map((p) => snap(p.target)));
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
            from: snapped[0]
              ? {
                  lat: snapped[0].lat,
                  lon: snapped[0].lon,
                  name: snapped[0].canonical,
                }
              : ends[0].target,
            to: snapped[1]
              ? {
                  lat: snapped[1].lat,
                  lon: snapped[1].lon,
                  name: snapped[1].canonical,
                }
              : ends[1].target,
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
              },
            ],
          };
          return {
            parsed,
            via,
            readBack: planned.say,
            ledger: planned.ledger,
            heard,
          };
        }
        if (planned?.status === 'no_route')
          return {
            parsed: { ok: false, kind: 'refused', rule: 'standing_rule' },
            via,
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
    return { parsed, via, heard };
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
    return receiptOf({ agentStamp, utterance, via, parsed, outcome, started });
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
    if (!point)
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

  async function parseWithLaya(utterance, signal) {
    let parsed = parseCommand(utterance);
    let via = 'grammar';

    // Optional Laya tie-break only for unmatched short commands.
    if (!parsed.ok && parsed.kind === 'no_match' && laya && parsed.text) {
      try {
        const verdict = await laya.choose({ utterance: parsed.text, signal });
        if (
          verdict &&
          verdict.confidence >= layaThreshold &&
          verdict.choice !== 'none'
        ) {
          // Laya only picks the verb; the grammar must still accept the result.
          const retry = parseCommand(
            `${verdict.choice} ${stripLeadVerb(parsed.text)}`.trim(),
          );
          if (retry.ok) {
            parsed = retry;
            via = 'laya';
          }
        }
      } catch {
        /* Laya is optional; fall through. */
      }
    }

    return { parsed, via };
  }

  async function answer(parsed, { agentStamp, signal }) {
    if (parsed.kind === 'explain') {
      if (!explainer)
        return {
          status: 'unavailable',
          say: 'No explanation model is connected. Commands still work.',
        };
      try {
        const text = await explainer.explain({
          question: parsed.question,
          context: readContext(agentStamp),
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

  function receiptOf({ agentStamp, utterance, via, parsed, outcome, started }) {
    const receipt = {
      agentStamp,
      utterance: String(utterance),
      via,
      rule: parsed.rule ?? parsed.kind,
      ...outcome,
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
      return `Route to ${parsed.partial?.toTarget} from where?`;
    case 'origin_and_destination':
      return 'Route from where to where?';
    case 'layer':
      return `I don't have a layer called "${parsed.partial?.phrase}".`;
    default:
      return 'Say that a different way?';
  }
}

/** Drop a leading conversational verb so Laya's chosen verb can lead. */
function stripLeadVerb(text) {
  return String(text).replace(
    /^(?:i want to see|i wanna see|can i see|let me see|gimme|give me|put|get|bring up|pull up|lose|ditch|get rid of)\s+/,
    '',
  );
}
