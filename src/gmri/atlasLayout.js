/**
 * Atlas mode layout data: which upstream views leave the page, how the
 * toggleable layers group into presets, and which layers count as hazards.
 * Pure data and pure helpers; no DOM.
 * @module gmri/atlasLayout
 */

import { VOICE_TOGGLE_LAYER_IDS } from '../voice/layerManifest.js';

/**
 * Upstream views Atlas mode leaves out (GEV's own view-exclusion mechanism,
 * `createApplication({omitViews})`). Boot-tested on the box 2026-11-24 with
 * headless Chrome: each alone and all eight together start with 0 page
 * errors. `scene-chrome` must stay: the application fails to start without
 * it (Cesium DeveloperError). Intel mode restores every view.
 */
export const ATLAS_OMIT_VIEWS = Object.freeze([
  'intel-hud',
  'welcome',
  'provider-settings',
  'cockpit',
  'display-controls',
  'command-dock',
  'layer-panels',
  'context',
]);

/** Layer presets, in drawer order. Ids are GEV voice-manifest layer ids. */
export const LAYER_PRESETS = Object.freeze([
  {
    id: 'responder',
    // i18n-ignore: GMRI Atlas prototype (flag-gated), English until translated
    label: 'Responder',
    layers: [
      'fire-perimeters',
      'local-firms',
      'earthquakes',
      'weather-radar',
      'weather-lightning',
      'traffic',
      'air-quality',
      'weather-cyclones',
    ],
  },
  // i18n-ignore: GMRI Atlas prototype (flag-gated), English until translated
  { id: 'route', label: 'Route', layers: ['directions', 'traffic'] },
  {
    id: 'air-sea',
    // i18n-ignore: GMRI Atlas prototype (flag-gated), English until translated
    label: 'Air & Sea',
    layers: ['flights', 'military', 'ais-live-vessels'],
  },
  {
    id: 'infrastructure',
    // i18n-ignore: GMRI Atlas prototype (flag-gated), English until translated
    label: 'Infrastructure',
    layers: [
      'local-dams',
      'local-datacenters',
      'telegeography-submarine-cables',
      'military-installations',
    ],
  },
  {
    id: 'eyes',
    // i18n-ignore: GMRI Atlas prototype (flag-gated), English until translated
    label: 'Eyes',
    layers: ['cctv', 'street-level', 'recent-imagery'],
  },
]);

/** Layers whose features are hazards for the route-hazard panel. */
export const HAZARD_LAYERS = Object.freeze([
  'fire-perimeters',
  'local-firms',
  'earthquakes',
  'weather-radar',
  'weather-lightning',
  'weather-cyclones',
  'air-quality',
  'traffic',
]);

/** Priority levels (Atlas PRD / RogerRoger), most urgent first. */
export const PRIORITIES = Object.freeze(['FLASH', 'PRIORITY', 'ROUTINE']);

/** Ids in a preset that this GEV build can actually toggle. */
export function presetLayerIds(preset, known = VOICE_TOGGLE_LAYER_IDS) {
  const ok = new Set(known);
  return preset.layers.filter((id) => ok.has(id));
}

/** Find the route summary (distance, duration, mode) inside an action result. */
export function extractRouteSummary(result) {
  const seen = new Set();
  const visit = (value, depth) => {
    if (!value || typeof value !== 'object' || depth > 5 || seen.has(value))
      return null;
    seen.add(value);
    if (
      Number.isFinite(value.distanceM) &&
      ('durationS' in value || 'mode' in value)
    ) {
      return {
        distanceM: value.distanceM,
        durationS: Number.isFinite(value.durationS) ? value.durationS : null,
        mode: value.mode ?? null,
        fallback: Boolean(value.fallback),
      };
    }
    for (const child of Object.values(value)) {
      const hit = visit(child, depth + 1);
      if (hit) return hit;
    }
    return null;
  };
  return visit(result, 0);
}

/** "32.4 km · 28 min" style summary; honest about a straight-line fallback. */
export function formatRouteSummary(route, now = Date.now()) {
  if (!route) return { line: 'No active route', eta: '' };
  const km = route.distanceM / 1000;
  const dist = km >= 10 ? `${Math.round(km)} km` : `${km.toFixed(1)} km`;
  const mins =
    route.durationS == null ? null : Math.round(route.durationS / 60);
  const dur =
    mins == null
      ? ''
      : mins >= 60
        ? `${Math.floor(mins / 60)} h ${mins % 60} min`
        : `${mins} min`;
  const eta =
    route.durationS == null
      ? ''
      : new Date(now + route.durationS * 1000).toLocaleTimeString([], {
          hour: 'numeric',
          minute: '2-digit',
        });
  const mode = route.mode ? ` · ${route.mode}` : '';
  const line = route.fallback
    ? `Straight line ${dist} (no road route found)`
    : `${dist}${dur ? ` · ${dur}` : ''}${mode}`;
  return { line, eta };
}
