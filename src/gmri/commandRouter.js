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

const DEFAULT_LAYA_THRESHOLD = 0.6;

/**
 * @param {object} deps
 * @param {(name:string,args:object,opts?:object)=>Promise<object>} deps.runAction
 *   GEV's runner, e.g. `voiceCommands.runner` or createGevActionRunner().
 * @param {null|{choose:(q:object)=>Promise<{choice:string,confidence:number}>}} [deps.laya]
 * @param {null|{explain:(q:{question:string,context:object,signal?:AbortSignal})=>Promise<string>}} [deps.explainer]
 * @param {(stamp:string)=>object} [deps.readContext] read-only world packet for explanations
 * @param {(event:object)=>void} [deps.audit] receipt sink (who asked, what ran, result)
 */
export function createCommandRouter({
  runAction,
  laya = null,
  explainer = null,
  readContext = () => ({}),
  audit = () => {},
  layaThreshold = DEFAULT_LAYA_THRESHOLD,
} = {}) {
  if (typeof runAction !== 'function')
    throw new TypeError('runAction is required');

  async function handle(utterance, { agentStamp = 'operator', signal } = {}) {
    const started = Date.now();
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

    let outcome;
    if (parsed.ok) {
      const result = await runAction(parsed.action, parsed.args, {
        signal,
        agentStamp,
      });
      outcome = {
        status: result?.ok === false ? 'failed' : 'done',
        action: parsed.action,
        args: parsed.args,
        result,
        say: result?.say ?? null,
      };
    } else if (parsed.kind === 'explain') {
      if (!explainer) {
        outcome = {
          status: 'unavailable',
          say: 'No explanation model is connected. Commands still work.',
        };
      } else {
        const text = await explainer.explain({
          question: parsed.question,
          context: readContext(agentStamp),
          signal,
        });
        outcome = { status: 'explained', say: text };
      }
    } else if (parsed.kind === 'clarify') {
      outcome = {
        status: 'clarify',
        need: parsed.need,
        partial: parsed.partial ?? null,
        say: clarifyPrompt(parsed),
      };
    } else {
      outcome = { status: 'no_match', say: "I didn't catch a command." };
    }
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

  return { handle };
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
