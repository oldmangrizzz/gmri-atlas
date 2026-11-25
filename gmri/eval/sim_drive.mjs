/**
 * Headless replay of Burleson -> Cook Children's through the staging
 * client's guidance.js. Does not restart staging services.
 *
 *   node gmri/eval/sim_drive.mjs
 *   node gmri/eval/sim_drive.mjs --hold-minutes 20
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import puppeteer from 'puppeteer';

const ROUTE_PATH = resolve(
  '/workspace/recon/gev-eval-checkpoints/drive-sim/route.json',
);
const OUT_DIR = resolve('/workspace/recon/gev-eval-checkpoints/drive-sim');
const STAGING =
  'https://100.98.191.220:8443/?gmri=atlas&gmri_voice=local&gmri_laya=/api/gmri';
const holdMinutes = (() => {
  const i = process.argv.indexOf('--hold-minutes');
  return i >= 0 ? Number(process.argv[i + 1]) : 0;
})();

const MILE = 1609.34;
const HIGHWAY = /\b(?:i[\s-]*\d+|interstate|freeway|us[\s-]*\d+|west freeway)\b/i;

function haversineM(a, b) {
  const R = 6371000;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLon = ((b.lon - a.lon) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a.lat * Math.PI) / 180) *
      Math.cos((b.lat * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

function densify(shape, stepM = 25) {
  const out = [];
  let along = 0;
  for (let i = 0; i < shape.length - 1; i += 1) {
    const a = shape[i];
    const b = shape[i + 1];
    const seg = haversineM(a, b);
    if (seg <= 0) continue;
    const n = Math.max(1, Math.ceil(seg / stepM));
    for (let k = 0; k < n; k += 1) {
      const t = k / n;
      out.push({
        lat: a.lat + t * (b.lat - a.lat),
        lon: a.lon + t * (b.lon - a.lon),
        alongM: along + t * seg,
        index: i,
      });
    }
    along += seg;
  }
  const last = shape.at(-1);
  out.push({ lat: last.lat, lon: last.lon, alongM: along, index: shape.length - 1 });
  return { points: out, lengthM: along };
}

function currentStreets(maneuvers, shapeIndex) {
  let streets = [];
  for (const m of maneuvers) {
    if ((m.begin_shape_index ?? 0) <= shapeIndex) streets = m.streets || [];
  }
  return streets;
}

function speedMps(streets) {
  return streets.some((s) => HIGHWAY.test(s)) ? 31.3 : 15.6; // ~70 vs 35 mph
}

function offsetEast(point, meters) {
  const dLon = meters / (111320 * Math.cos((point.lat * Math.PI) / 180));
  return { lat: point.lat, lon: point.lon + dLon };
}

const route = JSON.parse(readFileSync(ROUTE_PATH, 'utf8'));
const { points, lengthM } = densify(route.shape, 25);
console.log(
  `trace ${points.length} pts, ${ (lengthM / 1000).toFixed(2) } km, ${route.maneuvers.length} maneuvers`,
);

mkdirSync(OUT_DIR, { recursive: true });

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: true,
  acceptInsecureCerts: true,
  args: [
    '--no-sandbox',
    '--disable-gpu',
    '--ignore-certificate-errors',
    '--allow-insecure-localhost',
  ],
});
const page = await browser.newPage();
page.setDefaultTimeout(90000);
const errors = [];
page.on('pageerror', (e) => errors.push({ t: Date.now(), type: 'pageerror', msg: e.message, stack: e.stack }));
page.on('error', (e) => errors.push({ t: Date.now(), type: 'error', msg: e.message }));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push({ t: Date.now(), type: 'console', msg: m.text() });
});

const resp = await page.goto(STAGING, { waitUntil: 'domcontentloaded', timeout: 45000 });
console.log('page', resp?.status(), page.url());
// Give Vite a moment; don't wait on full Cesium tiles.
await new Promise((r) => setTimeout(r, 4000));

const result = await page.evaluate(async (payload) => {
  const mod = await import('/src/gmri/guidance.js');
  const said = [];
  const updates = [];
  const rerouteCalls = [];
  const g = mod.createGuidance({
    speak: async (t) => {
      said.push({ text: t, at: Date.now() });
    },
    reroute: async (point) => {
      rerouteCalls.push(point);
      // Client-side stub: straight back onto the remaining planned shape
      // from the nearest later point. Tests the guidance state machine,
      // not the route service (already verified live).
      const shape = payload.route.shape;
      let best = 0;
      let bestD = Infinity;
      for (let i = 0; i < shape.length; i += 1) {
        const dLat = shape[i].lat - point.lat;
        const dLon = shape[i].lon - point.lon;
        const d = dLat * dLat + dLon * dLon;
        if (d < bestD) {
          bestD = d;
          best = i;
        }
      }
      const nextShape = [point, ...shape.slice(Math.min(best + 1, shape.length - 1))];
      const maneuvers = (payload.route.maneuvers || [])
        .filter((m) => (m.begin_shape_index ?? 0) >= best)
        .map((m, i) => ({
          ...m,
          begin_shape_index: i === 0 ? 1 : Math.max(1, (m.begin_shape_index - best) + 1),
        }));
      return {
        shape: nextShape,
        maneuvers: maneuvers.length
          ? maneuvers
          : [{ instruction: "Continue to Cook Children's.", begin_shape_index: nextShape.length - 1 }],
        to: payload.route.shape.at(-1),
      };
    },
    onUpdate: (u) => {
      updates.push({
        kind: u.kind,
        distM: u.next?.distM,
        remainingM: u.remainingM,
        inst: u.next?.maneuver?.instruction,
        off: u.distM,
      });
    },
    now: () => Date.now(),
  });

  const dest = payload.route.shape.at(-1);
  g.start({
    shape: payload.route.shape,
    maneuvers: payload.route.maneuvers,
    to: { lat: dest.lat, lon: dest.lon, name: "Cook Children's Medical Center" },
    km: payload.route.km,
    minutes: payload.route.minutes,
  });

  // 1) Drive the planned line.
  for (const p of payload.points) {
    await g._onFix({ latitude: p.lat, longitude: p.lon, accuracy: 8 });
  }
  const afterLine = { said: said.length, arrived: said.some((s) => /arrived/i.test(s.text)) };

  // 2) Fresh run: stop before arrival, go off-route mid I-35, then arrive.
  said.length = 0;
  updates.length = 0;
  rerouteCalls.length = 0;
  g.start({
    shape: payload.route.shape,
    maneuvers: payload.route.maneuvers,
    to: { lat: dest.lat, lon: dest.lon, name: "Cook Children's Medical Center" },
    km: payload.route.km,
    minutes: payload.route.minutes,
  });
  const mid = payload.points.find((p) => p.alongM >= 12000) || payload.points[Math.floor(payload.points.length / 2)];
  for (const p of payload.points) {
    if (p.alongM >= mid.alongM) break;
    await g._onFix({ latitude: p.lat, longitude: p.lon, accuracy: 8 });
  }
  const beforeOff = said.map((s) => s.text);
  await g._onFix({
    latitude: payload.off.lat,
    longitude: payload.off.lon,
    accuracy: 8,
  });
  const afterOff = said.map((s) => s.text);
  // Continue from mid to arrival on the (possibly rerouted) path using original remaining points.
  const rest = payload.points.filter((p) => p.alongM >= mid.alongM);
  for (const p of rest) {
    await g._onFix({ latitude: p.lat, longitude: p.lon, accuracy: 8 });
  }

  return {
    afterLine,
    beforeOff,
    afterOff,
    rerouteCalls: rerouteCalls.length,
    said: said.map((s) => s.text),
    updatesTail: updates.slice(-8).map((u) => u.kind),
    updateKinds: updates.reduce((acc, u) => {
      acc[u.kind] = (acc[u.kind] || 0) + 1;
      return acc;
    }, {}),
    highways: payload.highwayAlerts,
  };
}, {
  route: { shape: route.shape, maneuvers: route.maneuvers, km: route.km, minutes: route.minutes },
  points,
  off: offsetEast(points.find((p) => p.alongM >= 12000) || points[100], 150),
});

// Also replay locally in Node? The evaluate already used staging guidance.
// Analyze spoken cues vs highway exit (maneuver 6, I-30).
const spoken = result.said || [];
const report = {
  route: { km: route.km, minutes: route.minutes, maneuvers: route.maneuvers.length, say: route.say },
  afterLine: result.afterLine,
  offRoute: {
    rerouteCalls: result.rerouteCalls,
    spokeRerouting: (result.afterOff || []).includes('Rerouting.'),
    beforeCount: (result.beforeOff || []).length,
    afterOff: result.afterOff,
  },
  arrival: (result.said || []).some((t) => /arrived/i.test(t)) || result.afterLine?.arrived,
  spoken: result.said,
  updateKinds: result.updateKinds,
  errors: errors.slice(),
  pageStatus: resp?.status(),
};

// Classify warnings by distance phrase
report.warningPhrases = (result.afterLine ? null : null);
// afterLine run's speeches weren't returned separately — first run only stored count.
// Second run speeches are in result.said (includes pre-off + reroute + rest).
// Re-run a speech-only pass in the page for a clean on-route log.
const onRouteSpeech = await page.evaluate(async (payload) => {
  const mod = await import('/src/gmri/guidance.js');
  const said = [];
  const g = mod.createGuidance({
    speak: async (t) => said.push(t),
    reroute: async () => null,
    onUpdate: () => {},
  });
  const dest = payload.route.shape.at(-1);
  g.start({
    shape: payload.route.shape,
    maneuvers: payload.route.maneuvers,
    to: dest,
  });
  const log = [];
  let i = 0;
  for (const p of payload.points) {
    const before = said.length;
    await g._onFix({ latitude: p.lat, longitude: p.lon, accuracy: 8 });
    if (said.length > before) {
      log.push({ text: said.at(-1), alongM: p.alongM, lat: p.lat, lon: p.lon });
    }
    i += 1;
  }
  return log;
}, { route: { shape: route.shape, maneuvers: route.maneuvers }, points });

function alongAtIndex(shape, idx) {
  let along = 0;
  for (let i = 0; i < idx && i < shape.length - 1; i += 1) along += haversineM(shape[i], shape[i + 1]);
  return along;
}

const manAlong = route.maneuvers.map((m, i) => ({
  i,
  instruction: m.instruction,
  streets: m.streets,
  begin: m.begin_shape_index,
  alongM: alongAtIndex(route.shape, m.begin_shape_index || 0),
  km: m.km,
}));

report.onRouteSpeech = onRouteSpeech.map((s) => {
  // nearest upcoming maneuver at speech time
  const upcoming = manAlong.find((m) => m.alongM - s.alongM > 15) || manAlong.at(-1);
  const distM = upcoming ? upcoming.alongM - s.alongM : null;
  const distMi = distM == null ? null : distM / MILE;
  return {
    text: s.text,
    alongKm: Math.round(s.alongM) / 1000,
    next: upcoming?.instruction,
    distM: distM == null ? null : Math.round(distM),
    distMi: distMi == null ? null : Math.round(distMi * 100) / 100,
    highway: (upcoming?.streets || []).some((x) => HIGHWAY.test(x)) || /exit|ramp|I 35|I 30/i.test(upcoming?.instruction || ''),
  };
});

const highwayExit = manAlong.find((m) => /exit 51A/i.test(m.instruction));
report.i30Exit = highwayExit
  ? {
      alongM: Math.round(highwayExit.alongM),
      instruction: highwayExit.instruction,
      warnings: report.onRouteSpeech.filter((s) => /51A|I 30/i.test(s.text) || /51A|I 30/i.test(s.next || '')),
    }
  : null;

report.checks = {
  importedStagingGuidance: true,
  noPageErrorsDuringReplay: errors.length === 0,
  arrived: Boolean(report.arrival),
  rerouted: Boolean(report.offRoute.spokeRerouting && report.offRoute.rerouteCalls >= 1),
  oneMileBeforeI30: Boolean(
    report.i30Exit?.warnings?.some((w) => w.distMi != null && w.distMi >= 0.7 && w.distMi <= 1.3 && /1 mile/i.test(w.text)),
  ),
  quarterMileBeforeI30: Boolean(
    report.i30Exit?.warnings?.some((w) => w.distMi != null && w.distMi >= 0.2 && w.distMi <= 0.35),
  ),
  atTurnI30: Boolean(
    report.i30Exit?.warnings?.some((w) => w.distM != null && w.distM <= 80),
  ),
};

writeFileSync(resolve(OUT_DIR, 'fast-replay.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({
  checks: report.checks,
  i30Exit: report.i30Exit,
  speechCount: report.onRouteSpeech.length,
  offRoute: report.offRoute.spokeRerouting,
  arrival: report.arrival,
  errors: errors.length,
  speeches: report.onRouteSpeech,
}, null, 2));

if (holdMinutes > 0) {
  const holdLog = resolve(OUT_DIR, 'hold-session.log');
  const start = Date.now();
  const end = start + holdMinutes * 60 * 1000;
  console.log(`holding session until ${new Date(end).toISOString()} (${holdMinutes} min)`);
  let ticks = 0;
  // Park just before the I-30 exit and pulse a GPS fix so the page stays live.
  const park = points.find((p) => p.alongM >= (highwayExit?.alongM || lengthM * 0.7) - 2000) || points.at(-10);
  while (Date.now() < end) {
    try {
      if (page.isClosed()) {
        errors.push({ t: Date.now(), type: 'closed', msg: 'page closed during hold' });
        break;
      }
      await page.evaluate(async (p) => {
        // Keep a tiny heartbeat on the imported module via window hook if present.
        if (!window.__gevHoldFix) return 'no-hook';
        return window.__gevHoldFix(p);
      }, park);
      ticks += 1;
      if (ticks === 1) {
        await page.evaluate(async (payload) => {
          const mod = await import('/src/gmri/guidance.js');
          const said = (window.__gevHoldSaid = window.__gevHoldSaid || []);
          const g = (window.__gevHoldG = mod.createGuidance({
            speak: async (t) => said.push(t),
            reroute: async () => null,
            onUpdate: () => {},
          }));
          const dest = payload.shape.at(-1);
          g.start({ shape: payload.shape, maneuvers: payload.maneuvers, to: dest });
          window.__gevHoldFix = async (p) => {
            await g._onFix({ latitude: p.lat, longitude: p.lon, accuracy: 8 });
            return window.__gevHoldSaid.length;
          };
        }, { shape: route.shape, maneuvers: route.maneuvers });
      }
      writeFileSync(
        holdLog,
        `${new Date().toISOString()} tick=${ticks} errors=${errors.length} pageClosed=${page.isClosed()}\n`,
        { flag: 'a' },
      );
    } catch (e) {
      errors.push({ t: Date.now(), type: 'hold', msg: String(e && e.message ? e.message : e) });
      writeFileSync(holdLog, `${new Date().toISOString()} ERROR ${String(e)}\n`, { flag: 'a' });
    }
    await new Promise((r) => setTimeout(r, 15000));
  }
  report.hold = {
    minutes: holdMinutes,
    ticks,
    errors: errors.slice(),
    pageClosed: page.isClosed(),
  };
  writeFileSync(resolve(OUT_DIR, 'hold-report.json'), JSON.stringify(report.hold, null, 2) + '\n');
  console.log('hold done', report.hold);
}

await browser.close();
