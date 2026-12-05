/**
 * Live turn-by-turn while a route is active: follow the phone's GPS along
 * the planned shape, speak the next turn, and reroute when the fix is off
 * the line. Does not invent a walking path or a standing avoid rule.
 * @module gmri/guidance
 */

const EARTH_M = 6371000;
const OFF_ROUTE_M = 80;
const ARRIVE_M = 40;
const REROUTE_COOLDOWN_MS = 20000;
const ALERT_BANDS_M = [1600, 400, 80];

export function haversineM(a, b) {
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLon = ((b.lon - a.lon) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a.lat * Math.PI) / 180) *
      Math.cos((b.lat * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_M * Math.asin(Math.sqrt(s));
}

function projectOnSegment(p, a, b) {
  const ax = a.lon;
  const ay = a.lat;
  const vx = b.lon - ax;
  const vy = b.lat - ay;
  const den = vx * vx + vy * vy;
  const t =
    den <= 0
      ? 0
      : Math.max(0, Math.min(1, ((p.lon - ax) * vx + (p.lat - ay) * vy) / den));
  const lat = ay + t * vy;
  const lon = ax + t * vx;
  return { lat, lon, t };
}

/** Nearest point on a polyline and distance along it, in meters. */
export function locateOnRoute(shape, point) {
  const pts = shape || [];
  if (pts.length < 2 || !point) return null;
  let best = null;
  let alongBefore = 0;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const a = pts[i];
    const b = pts[i + 1];
    const seg = haversineM(a, b);
    const hit = projectOnSegment(point, a, b);
    const distM = haversineM(point, hit);
    const alongM = alongBefore + hit.t * seg;
    if (!best || distM < best.distM) {
      best = { distM, alongM, index: i, lat: hit.lat, lon: hit.lon };
    }
    alongBefore += seg;
  }
  return best ? { ...best, lengthM: alongBefore } : null;
}

export function isOffRoute(loc, thresholdM = OFF_ROUTE_M) {
  return Boolean(loc) && loc.distM > thresholdM;
}

export function maneuverAlongM(shape, maneuver) {
  const pts = shape || [];
  const i = Number(maneuver?.begin_shape_index);
  if (!Number.isFinite(i) || i <= 0 || i >= pts.length) return 0;
  let along = 0;
  for (let k = 0; k < i && k < pts.length - 1; k += 1) {
    along += haversineM(pts[k], pts[k + 1]);
  }
  return along;
}

export function nextManeuver(shape, maneuvers, loc) {
  if (!loc) return null;
  const list = maneuvers || [];
  for (let i = 0; i < list.length; i += 1) {
    const m = list[i];
    const along = maneuverAlongM(shape, m);
    const distM = along - loc.alongM;
    if (distM > 15) return { maneuver: m, index: i, distM };
  }
  const last = list[list.length - 1];
  if (!last) return null;
  const end = (shape || []).at(-1);
  return {
    maneuver: last,
    index: list.length - 1,
    distM: end ? haversineM({ lat: loc.lat, lon: loc.lon }, end) : 0,
  };
}

/** US driving distances, spoken. */
export function phraseDistance(m) {
  const meters = Number(m);
  if (!Number.isFinite(meters) || meters <= 25) return 'Now';
  const miles = meters / 1609.34;
  if (miles >= 1.5) return `In ${Math.round(miles)} miles`;
  if (miles >= 0.75) return 'In 1 mile';
  if (miles >= 0.4) return 'In a half mile';
  if (miles >= 0.15) return 'In a quarter mile';
  const feet = Math.max(50, Math.round((meters * 3.28084) / 50) * 50);
  return `In ${feet} feet`;
}

export function phraseUpcoming(maneuver, distM) {
  const instruction = String(
    (distM <= 200 && maneuver?.verbal_pre) ||
      maneuver?.verbal_alert ||
      maneuver?.instruction ||
      'continue',
  ).replace(/\.$/, '');
  const lead = phraseDistance(distM);
  if (lead === 'Now') return `${instruction}.`;
  const inst = instruction.charAt(0).toLowerCase() + instruction.slice(1);
  return `${lead}, ${inst}.`;
}

function destPoint(guidance) {
  const to = guidance?.to;
  if (to && Number.isFinite(Number(to.lat)) && Number.isFinite(Number(to.lon)))
    return { lat: Number(to.lat), lon: Number(to.lon) };
  return (guidance?.shape || []).at(-1) || null;
}

/**
 * @param {object} d
 * @param {(opts:object, ok:Function, err:Function)=>number} [d.watchPosition]
 * @param {(id:number)=>void} [d.clearWatch]
 * @param {(text:string)=>Promise<void>} [d.speak]
 * @param {(route:object)=>Promise<object|null>} [d.reroute]
 * @param {(update:object)=>void} [d.onUpdate]
 * @param {()=>Promise<object|undefined>} [d.requestWakeLock]
 */
export function createGuidance({
  watchPosition = globalThis.navigator?.geolocation?.watchPosition?.bind(
    globalThis.navigator?.geolocation,
  ),
  clearWatch = globalThis.navigator?.geolocation?.clearWatch?.bind(
    globalThis.navigator?.geolocation,
  ),
  speak = async () => {},
  reroute = null,
  onUpdate = () => {},
  requestWakeLock = null,
  now = () => Date.now(),
  offRouteM = OFF_ROUTE_M,
} = {}) {
  let watchId = null;
  let lock = null;
  let state = null;
  let lastRerouteAt = 0;
  let spoken = new Set();
  let lastPhrase = '';
  let lastCue = null;

  async function say(text) {
    const phrase = String(text || '').trim();
    if (!phrase || phrase === lastPhrase) return;
    lastPhrase = phrase;
    try {
      await speak(phrase);
    } catch {
      /* spoken prompts are best-effort */
    }
  }

  function stopWatch() {
    if (watchId != null && clearWatch) clearWatch(watchId);
    watchId = null;
    try {
      lock?.release?.();
    } catch {
      /* ignore */
    }
    lock = null;
  }

  async function onFix(pos) {
    if (!state?.shape?.length) return;
    const coords = pos?.coords || pos;
    const point = {
      lat: Number(coords.latitude ?? coords.lat),
      lon: Number(coords.longitude ?? coords.lon),
    };
    const accuracy = Number(coords.accuracy);
    if (!Number.isFinite(point.lat) || !Number.isFinite(point.lon)) return;
    const dest = destPoint(state);
    if (dest && haversineM(point, dest) <= ARRIVE_M) {
      onUpdate({ kind: 'arrived', position: point });
      // i18n-ignore: spoken by the local TTS, English-only
      await say("You've arrived.");
      stop();
      return;
    }
    const loc = locateOnRoute(state.shape, point);
    if (!loc) return;
    const accuracyOk = !Number.isFinite(accuracy) || accuracy <= offRouteM;
    if (accuracyOk && isOffRoute(loc, offRouteM) && reroute) {
      const t = now();
      if (t - lastRerouteAt >= REROUTE_COOLDOWN_MS) {
        lastRerouteAt = t;
        onUpdate({ kind: 'off_route', position: point, distM: loc.distM });
        // i18n-ignore: spoken by the local TTS, English-only
        await say('Rerouting.');
        try {
          const next = await reroute(point);
          if (next?.shape?.length > 1) {
            state = next;
            spoken = new Set();
            lastPhrase = '';
            lastCue = null;
            onUpdate({ kind: 'rerouted', guidance: next });
          }
        } catch {
          /* keep following the current line */
        }
      }
      return;
    }
    const nxt = nextManeuver(state.shape, state.maneuvers, loc);
    const remaining = dest ? haversineM(point, dest) : loc.lengthM - loc.alongM;
    onUpdate({
      kind: 'progress',
      position: point,
      loc,
      next: nxt,
      remainingM: remaining,
    });
    // If we just passed a maneuver without an at-turn cue (sparse GPS),
    // speak that turn now so a highway exit is not silent after the 1-mile warning.
    if (lastCue && nxt && nxt.index !== lastCue.index) {
      const atBand = ALERT_BANDS_M.at(-1);
      const passed = `${lastCue.index}:${atBand}`;
      if (!spoken.has(passed)) {
        spoken.add(passed);
        await say(phraseUpcoming(lastCue.maneuver, 0));
      }
    }
    if (nxt) lastCue = { index: nxt.index, maneuver: nxt.maneuver };
    if (!nxt) return;
    // Tightest band the fix has entered, not the first (largest) match —
    // otherwise a 1-mile cue is spoken once and 0.25-mile / at-turn never fire.
    const band = ALERT_BANDS_M.filter((b) => nxt.distM <= b).at(-1);
    if (band == null) return;
    const key = `${nxt.index}:${band}`;
    if (spoken.has(key)) return;
    spoken.add(key);
    await say(phraseUpcoming(nxt.maneuver, nxt.distM));
  }

  function start(guidance) {
    stopWatch();
    state = guidance;
    spoken = new Set();
    lastPhrase = '';
    lastCue = null;
    lastRerouteAt = 0;
    if (typeof requestWakeLock === 'function') {
      Promise.resolve(requestWakeLock())
        .then((h) => {
          lock = h;
        })
        .catch(() => {});
    }
    if (typeof watchPosition !== 'function') {
      onUpdate({ kind: 'no_gps' });
      return { stop };
    }
    watchId = watchPosition(
      (pos) => {
        onFix(pos);
      },
      () => {
        onUpdate({ kind: 'gps_error' });
      },
      { enableHighAccuracy: true, maximumAge: 2000, timeout: 15000 },
    );
    return { stop };
  }

  function stop() {
    stopWatch();
    state = null;
    spoken = new Set();
  }

  return { start, stop, _onFix: onFix };
}

export async function requestScreenWakeLock(
  wakeLock = globalThis.navigator?.wakeLock,
  doc = globalThis.document,
) {
  if (!wakeLock?.request) return null;
  const acquire = () => wakeLock.request('screen');
  let handle = await acquire();
  if (doc?.addEventListener) {
    doc.addEventListener('visibilitychange', () => {
      if (doc.visibilityState === 'visible' && handle) {
        acquire()
          .then((h) => {
            handle = h;
          })
          .catch(() => {});
      }
    });
  }
  return handle;
}
