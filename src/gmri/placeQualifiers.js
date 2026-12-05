/**
 * DFW-biased place cleanup: drop a trailing US state / country that is
 * not how the gazetteer stores the name ("Fort Worth, Maine" → "Fort Worth").
 * Pure string helpers; snapping still happens in the DFW gazetteer.
 * @module gmri/placeQualifiers
 */

const STATE_SUFFIXES = new Set(
  [
    'alabama',
    'al',
    'alaska',
    'ak',
    'arizona',
    'az',
    'arkansas',
    'ar',
    'california',
    'ca',
    'colorado',
    'co',
    'connecticut',
    'ct',
    'delaware',
    'de',
    'florida',
    'fl',
    'georgia',
    'ga',
    'hawaii',
    'hi',
    'idaho',
    'id',
    'illinois',
    'il',
    'indiana',
    'in',
    'iowa',
    'ia',
    'kansas',
    'ks',
    'kentucky',
    'ky',
    'louisiana',
    'la',
    'maine',
    'me',
    'maryland',
    'md',
    'massachusetts',
    'ma',
    'michigan',
    'mi',
    'minnesota',
    'mn',
    'mississippi',
    'ms',
    'missouri',
    'mo',
    'montana',
    'mt',
    'nebraska',
    'ne',
    'nevada',
    'nv',
    'new hampshire',
    'nh',
    'new jersey',
    'nj',
    'new mexico',
    'nm',
    'new york',
    'ny',
    'north carolina',
    'nc',
    'north dakota',
    'nd',
    'ohio',
    'oh',
    'oklahoma',
    'ok',
    'oregon',
    'or',
    'pennsylvania',
    'pa',
    'rhode island',
    'ri',
    'south carolina',
    'sc',
    'south dakota',
    'sd',
    'tennessee',
    'tn',
    'texas',
    'tx',
    'utah',
    'ut',
    'vermont',
    'vt',
    'virginia',
    'va',
    'washington',
    'wa',
    'west virginia',
    'wv',
    'wisconsin',
    'wi',
    'wyoming',
    'wy',
    'district of columbia',
    'dc',
    'washington dc',
    'united states',
    'usa',
    'us',
  ].map((s) => s),
);

function norm(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\b(the|of)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Variants of a spoken/typed place to try against the DFW gazetteer, first wins. */
export function placeQueryVariants(text) {
  const raw = String(text || '').trim();
  const out = [];
  const add = (value) => {
    const v = String(value || '').trim();
    if (v && !out.includes(v)) out.push(v);
  };
  add(raw);
  if (raw.includes(',')) add(raw.slice(0, raw.lastIndexOf(',')).trim());
  const parts = norm(raw).split(' ').filter(Boolean);
  for (const k of [1, 2, 3]) {
    if (parts.length <= k) continue;
    const suffix = parts.slice(-k).join(' ');
    if (STATE_SUFFIXES.has(suffix)) add(parts.slice(0, -k).join(' '));
  }
  return out;
}

/** First cleaned form; the original if nothing was stripped. */
export function stripPlaceQualifiers(text) {
  const variants = placeQueryVariants(text);
  return variants[1] || variants[0] || String(text || '').trim();
}
