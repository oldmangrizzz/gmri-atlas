/**
 * Short spoken route read-back: main roads by distance share, and a plain
 * "avoiding …" phrase instead of the raw standing-rule reason.
 * @module gmri/routing/routeSpeech
 */

const MAIN_ROAD =
  /\b(?:interstate|freeway|parkway|pkwy|expressway|turnpike|tollway|highway|hwy|loop|farm[\s-]*to[\s-]*market)\b|\b(?:i|ih)[\s-]*\d+[a-z]?\b|\bus[\s-]*\d+\b|\b(?:sh|fm|state highway)[\s-]*\d+\b|\bchisholm trail\b/i;

const AVOID_I35 = /\b(?:i|ih)[\s-]*35[w]?s?\b/i;

/** Group aliases so "SW Loop 820" and "I 820" count as one road. */
export function canonicalRoadName(name) {
  const raw = String(name || '').trim();
  if (!raw) return '';
  const cleaned = raw.replace(/\./g, '').replace(/\s+/g, ' ').trim();
  // Drop only bound/NB-style suffixes so "I-35W North" and "I 35W NB" group.
  const n = cleaned
    .replace(
      /\b(?:northbound|southbound|eastbound|westbound|nb|sb|eb|wb)\b/gi,
      '',
    )
    .replace(/\s+/g, ' ')
    .trim();
  const hay = `${n} ${cleaned}`;
  if (/\b(?:i|ih)?[\s-]*820\b/i.test(hay) || /\bloop[\s-]*820\b/i.test(hay))
    return 'Loop 820';
  const ih = hay.match(/\b(?:i|ih)[\s-]*(\d+)([a-z])?\b/i);
  if (ih) return `I-${ih[1]}${(ih[2] || '').toUpperCase()}`;
  const us = hay.match(/\bus[\s-]*(\d+)\b/i);
  if (us) return `US ${us[1]}`;
  const sh = hay.match(/\b(?:sh|state highway)[\s-]*(\d+)\b/i);
  if (sh) return `SH ${sh[1]}`;
  const fm = hay.match(/\b(?:fm|farm[\s-]*to[\s-]*market)[\s-]*(\d+)\b/i);
  if (fm) return `FM ${fm[1]}`;
  if (/chisholm trail/i.test(cleaned)) return 'Chisholm Trail Parkway';
  return (
    n
      .replace(/\bpkwy\b/i, 'Parkway')
      .replace(/\b\w/g, (c) => c.toUpperCase()) || raw
  );
}

export function isMainRoad(name) {
  return MAIN_ROAD.test(String(name || ''));
}

export function joinAnd(parts) {
  const list = (parts || []).filter(Boolean);
  if (list.length === 0) return '';
  if (list.length === 1) return list[0];
  if (list.length === 2) return `${list[0]} and ${list[1]}`;
  return `${list.slice(0, -1).join(', ')}, and ${list[list.length - 1]}`;
}

/**
 * 2–3 main roads (highways, parkways, loops) covering the most distance.
 * Falls back to the longest streets if no main roads are present.
 */
export function mainRoadsForSpeech(maneuvers, { limit = 3 } = {}) {
  const kmByName = new Map();
  for (const m of maneuvers || []) {
    const km = Number(m.km ?? m.length ?? 0);
    const streets = m.streets || m.street_names || [];
    const names = streets.length ? streets : [];
    for (const raw of names) {
      const key = canonicalRoadName(raw);
      if (!key) continue;
      kmByName.set(
        key,
        (kmByName.get(key) || 0) + (Number.isFinite(km) ? km : 0),
      );
    }
  }
  const rows = [...kmByName.entries()].map(([name, km]) => ({
    name,
    km,
    main: isMainRoad(name),
  }));
  const main = rows.filter((r) => r.main);
  const pool = main.length ? main : rows;
  pool.sort((a, b) => b.km - a.km || a.name.localeCompare(b.name));
  return pool.slice(0, limit).map((r) => r.name);
}

export function formatViaPhrase(roads) {
  const joined = joinAnd(roads);
  return joined ? `via ${joined}` : '';
}

/** Short spoken name for a hard-avoid corridor, e.g. "I-35". */
export function avoidRoadLabel(rule, corridor) {
  const refs = [
    ...(corridor?.refs || []),
    rule?.avoid?.roads?.ref_regex || '',
    rule?.reason || '',
  ]
    .join(' ')
    .replace(/[()^$\\]/g, ' ');
  if (
    AVOID_I35.test(refs) ||
    AVOID_I35.test(rule?.id || '') ||
    /\bavoid(?:ing)?[\s-]+i?\s*35\b/i.test(refs) ||
    /avoid-i?35/i.test(rule?.id || '')
  )
    return 'I-35';
  const ih = refs.match(/\b(?:i|ih)[\s-]*(\d+[a-z]?)\b/i);
  if (ih) return `I-${ih[1].toUpperCase().replace(/35W/, '35')}`;
  const us = refs.match(/\bus[\s-]*(\d+)\b/i);
  if (us) return `US ${us[1]}`;
  const loop = refs.match(/\bloop[\s-]*(\d+)\b/i);
  if (loop) return `Loop ${loop[1]}`;
  return '';
}

export function plainAvoidingPhrase(hard = [], corridors = {}) {
  const names = [];
  for (const rule of hard) {
    const label = avoidRoadLabel(rule, corridors[rule.id]);
    if (label && !names.includes(label)) names.push(label);
  }
  const joined = joinAnd(names);
  return joined ? `avoiding ${joined}` : '';
}

/**
 * One short spoken sentence for a planned route (Confirm? is added later).
 */
export function speakRoute({
  fromName,
  toName,
  km,
  minutes,
  maneuvers,
  hard = [],
  corridors = {},
  warn = false,
  extraMinutes = 0,
} = {}) {
  const via = formatViaPhrase(mainRoadsForSpeech(maneuvers));
  const avoiding = plainAvoidingPhrase(hard, corridors);
  const parts = [
    warn ? 'Warning.' : '',
    `Route ${fromName || ''} to ${toName || ''}: ${Math.round(km)} kilometers, about ${Math.round(minutes)} minutes`,
    via,
  ]
    .filter(Boolean)
    .join(' ');
  const extra =
    extraMinutes > 0
      ? ` That adds about ${Math.round(extraMinutes)} minutes over the direct route.`
      : '';
  return `${parts}${avoiding ? `, ${avoiding}` : ''}.${extra}`
    .replace(/\s+/g, ' ')
    .trim();
}

export function speakNoRoute({
  fromName,
  toName,
  hard = [],
  corridors = {},
} = {}) {
  const avoiding = plainAvoidingPhrase(hard, corridors);
  if (avoiding)
    return `No route from ${fromName || 'start'} to ${toName || 'destination'} that ${avoiding.replace(/^avoiding /, 'avoids ')}.`;
  return `No route found from ${fromName || 'start'} to ${toName || 'destination'}.`;
}
