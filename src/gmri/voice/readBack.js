/**
 * Spoken read-back and confirmation words. Every voice command is read back
 * before it runs, so a mishear is caught by ear, not by looking at a screen.
 * @module gmri/voice/readBack
 */

const YES =
  /^(?:yes|yeah|yep|yup|yes sir|yes ma'?am|confirm(?:ed)?|affirm(?:ative)?|correct|go|go ahead|do it|copy|roger|10[- ]?4|ten-? ?four|that'?s right|right)\b/i;
const NO =
  /^(?:no|nope|nah|negative|cancel|stop|abort|scratch that|never ?mind|wrong|that'?s wrong)\b/i;

const clean = (t) =>
  String(t ?? '')
    .trim()
    .replace(/^(?:(?:hey|ok|okay)\s+)?(?:gev|jev|atlas)\b[\s,:.!]*/i, '')
    .replace(/[.!?,]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** 'yes' | 'no' | null for a reply to a read-back. */
export function confirmationOf(text) {
  const t = clean(text);
  if (NO.test(t)) return 'no';
  if (YES.test(t)) return 'yes';
  return null;
}

function placeName(p) {
  return (
    p?.target ||
    (typeof p?.latitude === 'number' ? 'the selected point' : 'there')
  );
}

/** One short sentence saying what is about to happen, ending in "Confirm?". */
export function readBackText(plan) {
  if (plan.readBack) return `${plan.readBack} Confirm?`;
  const a = plan.args || {};
  switch (plan.action) {
    case 'fly_to_location':
      return `Show ${a.query ?? a.target}. Confirm?`;
    case 'set_layer_visibility':
      return `${a.enabled ? 'Show' : 'Hide'} ${String(a.layerId).replace(/[-_]/g, ' ')}. Confirm?`;
    case 'annotate_map': {
      const r = a.annotations?.[0];
      if (r?.type === 'route') {
        const from = r.points?.[0];
        const to = r.points?.[r.points.length - 1];
        if (from?.here || from?.target === 'your location')
          return `Route to ${placeName(to)} from your location. Confirm?`;
        return `Route from ${placeName(from)} to ${placeName(to)}. Confirm?`;
      }
      return 'Mark the map. Confirm?';
    }
    case 'track_entity':
      return `Track ${a.query ?? a.target ?? 'that'}. Confirm?`;
    case 'clear_annotations':
      return 'Clear the map. Confirm?';
    case 'area_awareness':
      return 'Brief what is around you. Confirm?';
    default:
      return `${String(plan.action).replace(/_/g, ' ')}. Confirm?`;
  }
}
