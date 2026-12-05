/**
 * Atlas mode shell: situational awareness + satnav chrome over the GEV map.
 *
 *   top    — next turn / route summary / ETA / priority strip
 *   left   — grouped layer presets (collapsed drawer)
 *   right  — hazards on route (collapsed panel)
 *   bottom — voice bar (text input feeding the deterministic grammar today;
 *            local ASR transcripts later) and the last receipt
 *   corner — Intel mode toggle (full upstream interface)
 *
 * Every map change goes through the command router / GEV action runner, the
 * same path a voice command or a team member's call takes. The shell keeps no
 * memory beyond what is on screen.
 * @module gmri/atlasShell
 */

import {
  HAZARD_LAYERS,
  LAYER_PRESETS,
  PRIORITIES,
  extractRouteSummary,
  formatRouteSummary,
  presetLayerIds,
} from './atlasLayout.js';
import {
  createGuidance,
  phraseUpcoming,
  requestScreenWakeLock,
} from './guidance.js';

function el(doc, tag, attrs = {}, text) {
  const node = doc.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === false || value == null) continue;
    node.setAttribute(key, value === true ? '' : String(value));
  }
  if (text != null) node.textContent = text;
  return node;
}

function collapsible(doc, { id, title, side }) {
  const panel = el(doc, 'section', {
    id,
    class: `gmri-panel gmri-panel-${side}`,
    'data-collapsed': 'true',
  });
  const toggle = el(
    doc,
    'button',
    {
      type: 'button',
      class: 'gmri-panel-toggle',
      'aria-expanded': 'false',
      'aria-controls': `${id}-body`,
    },
    title,
  );
  const body = el(doc, 'div', {
    id: `${id}-body`,
    class: 'gmri-panel-body',
    hidden: true,
  });
  toggle.addEventListener('click', () => {
    const open = body.hidden;
    body.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    panel.setAttribute('data-collapsed', String(!open));
  });
  panel.append(toggle, body);
  return { panel, body, toggle };
}

/**
 * @param {object} options
 * @param {Document} options.doc
 * @param {{handle:(text:string,o?:object)=>Promise<object>}} options.router
 * @param {(name:string,args:object,o?:object)=>Promise<object>} options.runAction
 * @param {{intel:boolean}} [options.features]
 * @param {(on:boolean)=>void} [options.onIntelToggle]
 * @param {string} [options.agentStamp] stamp for operator commands
 * @param {()=>number} [options.now]
 * @param {null|{start:()=>Promise<void>,stop:()=>void,label:string}} [options.voice]
 *   hands-free voice control (mic -> ASR -> read-back -> confirm); null hides it
 * @param {null|((text:string)=>Promise<void>)} [options.speak] spoken replies
 */
export function createAtlasShell({
  doc = globalThis.document,
  router,
  runAction,
  features = { intel: false },
  onIntelToggle = () => {},
  agentStamp = 'operator',
  now = () => Date.now(),
  voice = null,
  speak = null,
  giscloud = null,
  routePlanner = null,
  getLocation = null,
} = {}) {
  const root = el(doc, 'div', {
    id: 'gmri-atlas',
    class: 'gmri-atlas',
    'data-intel': String(Boolean(features.intel)),
  });
  const enabled = new Set();
  let route = null;
  let priority = 'ROUTINE';
  const guidance = createGuidance({
    speak: speak || (async () => {}),
    requestWakeLock: () =>
      requestScreenWakeLock(globalThis.navigator?.wakeLock, doc),
    reroute: async (point) => {
      if (!routePlanner?.route || !route?.guidance?.to) return null;
      const dest = route.guidance.to;
      const planned = await routePlanner.route({
        from: { lat: point.lat, lon: point.lon, name: 'your location' },
        to: dest,
        mode: route.guidance.mode || 'auto',
        agentStamp,
      });
      if (planned?.status !== 'ok' || !planned.chosen?.shape?.length)
        return null;
      const next = {
        ...route.guidance,
        shape: planned.chosen.shape,
        maneuvers: planned.chosen.maneuvers || [],
        from: { lat: point.lat, lon: point.lon, name: 'your location' },
        to: dest,
        km: planned.chosen.km,
        minutes: planned.chosen.minutes,
      };
      try {
        await runAction(
          'annotate_map',
          {
            annotations: [
              {
                type: 'route',
                points: planned.chosen.shape.map((pt) => ({
                  latitude: pt.lat,
                  longitude: pt.lon,
                })),
                mode: route.guidance.mode || 'driving',
                label: dest.name || 'route',
                here: true,
              },
            ],
          },
          { agentStamp },
        );
      } catch {
        /* spoken guidance still updates if the map write fails */
      }
      return next;
    },
    onUpdate: (u) => {
      if (u.kind === 'progress' && u.next) {
        nextTurn.textContent = phraseUpcoming(
          u.next.maneuver,
          u.next.distM,
        ).replace(/\.$/, '');
      } else if (u.kind === 'arrived') {
        // i18n-ignore: Atlas guidance is English-only, spoken by the local TTS
        nextTurn.textContent = 'Arrived';
      } else if (u.kind === 'off_route' || u.kind === 'rerouted') {
        // i18n-ignore: Atlas guidance is English-only, spoken by the local TTS
        nextTurn.textContent = 'Rerouting';
      }
    },
  });

  // --- top strip -------------------------------------------------------------
  const strip = el(doc, 'header', {
    class: 'gmri-strip',
    role: 'status',
    'aria-live': 'polite',
  });
  const nextTurn = el(
    doc,
    'span',
    { class: 'gmri-next', 'data-field': 'next' },
    'No route',
  );
  const summary = el(
    doc,
    'span',
    { class: 'gmri-summary', 'data-field': 'summary' },
    '',
  );
  const eta = el(doc, 'span', { class: 'gmri-eta', 'data-field': 'eta' }, '');
  const prio = el(
    doc,
    'span',
    {
      class: 'gmri-priority',
      'data-field': 'priority',
      'data-level': priority,
    },
    priority,
  );
  const intelBtn = el(
    doc,
    'button',
    {
      type: 'button',
      class: 'gmri-intel-toggle',
      'aria-pressed': String(Boolean(features.intel)),
    },
    features.intel ? 'Atlas' : 'Intel',
  );
  intelBtn.addEventListener('click', () => onIntelToggle(!features.intel));
  strip.append(nextTurn, summary, eta, prio, intelBtn);

  // --- left: layer presets ----------------------------------------------------
  const layers = collapsible(doc, {
    id: 'gmri-layers',
    // i18n-ignore: GMRI Atlas prototype (flag-gated), English until translated
    title: 'Layers',
    side: 'left',
  });
  for (const preset of LAYER_PRESETS) {
    const ids = presetLayerIds(preset);
    if (!ids.length) continue;
    const btn = el(
      doc,
      'button',
      {
        type: 'button',
        class: 'gmri-preset',
        'data-preset': preset.id,
        'aria-pressed': 'false',
        title: ids.join(', '),
      },
      preset.label,
    );
    btn.addEventListener('click', async () => {
      const on = btn.getAttribute('aria-pressed') !== 'true';
      btn.setAttribute('aria-pressed', String(on));
      for (const layerId of ids) {
        try {
          const result = await runAction(
            'set_layer_visibility',
            { layerId, enabled: on },
            { agentStamp },
          );
          if (result?.ok !== false)
            on ? enabled.add(layerId) : enabled.delete(layerId);
        } catch {
          /* One layer's failure does not stop the preset. */
        }
      }
      renderHazards();
    });
    layers.body.append(btn);
  }

  if (giscloud) {
    // i18n-ignore: GMRI Atlas prototype (flag-gated), English until translated
    const gisTitle = el(doc, 'p', { class: 'gmri-muted' }, 'GIS Cloud');
    const gisList = el(doc, 'div', {
      class: 'gmri-giscloud',
      'data-giscloud': '',
    });
    layers.body.append(gisTitle, gisList);
    // i18n-ignore: GMRI Atlas prototype (flag-gated), English until translated
    gisList.append(el(doc, 'p', { class: 'gmri-muted' }, 'Checking…'));
    void (async () => {
      try {
        const st = await giscloud.status();
        if (!st?.hasKey) {
          gisList.replaceChildren();
          return;
        }
        const inv = await giscloud.inventory();
        const maps = inv?.maps || [];
        gisList.replaceChildren();
        if (!maps.length) {
          gisList.append(
            // i18n-ignore: GMRI Atlas prototype (flag-gated), English until translated
            el(doc, 'p', { class: 'gmri-muted' }, 'No maps on this account.'),
          );
          return;
        }
        for (const map of maps) {
          gisList.append(
            el(doc, 'p', { class: 'gmri-giscloud-map' }, map.name),
          );
          for (const layer of map.layers || []) {
            if (!layer.feature) continue;
            const btn = el(
              doc,
              'button',
              {
                type: 'button',
                class: 'gmri-preset',
                'data-giscloud-layer': String(layer.id),
                'aria-pressed': 'false',
                title: `${map.name} / ${layer.name}`,
              },
              layer.name,
            );
            btn.addEventListener('click', async () => {
              const on = btn.getAttribute('aria-pressed') !== 'true';
              try {
                if (on) await giscloud.loadLayer(layer.id, layer.name);
                else await giscloud.unloadLayer(layer.id);
                btn.setAttribute('aria-pressed', String(on));
              } catch {
                btn.setAttribute('aria-pressed', 'false');
              }
            });
            gisList.append(btn);
          }
        }
      } catch {
        gisList.replaceChildren();
      }
    })();
  }

  // --- right: hazards on route -------------------------------------------------
  const hazards = collapsible(doc, {
    id: 'gmri-hazards',
    // i18n-ignore: GMRI Atlas prototype (flag-gated), English until translated
    title: 'Hazards',
    side: 'right',
  });
  const hazardList = el(doc, 'ul', { class: 'gmri-hazard-list' });
  hazards.body.append(hazardList);
  function renderHazards() {
    hazardList.replaceChildren();
    const active = HAZARD_LAYERS.filter((id) => enabled.has(id));
    if (!route)
      hazardList.append(
        el(doc, 'li', { class: 'gmri-muted' }, 'No active route.'),
      );
    if (!active.length) {
      hazardList.append(
        el(
          doc,
          'li',
          { class: 'gmri-muted' },
          'No hazard layers on. Turn on Responder, or say "show fires".',
        ),
      );
    } else {
      for (const id of active)
        hazardList.append(
          el(doc, 'li', { 'data-layer': id }, `${id}: watching`),
        );
    }
    // i18n-ignore: GMRI Atlas prototype (flag-gated), English until translated
    hazards.toggle.textContent = active.length
      ? `Hazards (${active.length})`
      : 'Hazards';
  }

  // --- bottom: voice bar --------------------------------------------------------
  const bar = el(doc, 'form', { class: 'gmri-voicebar', autocomplete: 'off' });
  const input = el(doc, 'input', {
    type: 'text',
    class: 'gmri-command',
    name: 'command',
    placeholder:
      // i18n-ignore: GMRI Atlas prototype (flag-gated), English until translated
      "Say or type: what's around me · show me Fort Worth · route from A to B",
    'aria-label': 'Command',
  });
  const send = el(doc, 'button', { type: 'submit', class: 'gmri-send' }, 'Go');
  const receipt = el(
    doc,
    'output',
    { class: 'gmri-receipt', 'aria-live': 'polite' },
    '',
  );
  bar.append(input, send, receipt);
  let listenBtn = null;
  if (voice) {
    listenBtn = el(
      doc,
      'button',
      {
        type: 'button',
        class: 'gmri-listen',
        'aria-pressed': 'false',
        title: voice.label,
      },
      // i18n-ignore: GMRI Atlas prototype (flag-gated), English until translated
      'Listen',
    );
    listenBtn.addEventListener('click', async () => {
      const on = listenBtn.getAttribute('aria-pressed') !== 'true';
      try {
        if (on) {
          await voice.start();
          getLocation?.();
        } else voice.stop();
        listenBtn.setAttribute('aria-pressed', String(on));
        // i18n-ignore: GMRI Atlas prototype (flag-gated), English until translated
        listenBtn.textContent = on ? 'Listening' : 'Listen';
      } catch (error) {
        // i18n-ignore: GMRI Atlas prototype (flag-gated), English until translated
        receipt.textContent = `Microphone: ${error?.message || error}`;
      }
    });
    bar.insertBefore(listenBtn, receipt);
  }
  bar.addEventListener('submit', (event) => {
    event.preventDefault();
    submit(input.value);
  });

  async function submit(text) {
    const value = String(text ?? '').trim();
    if (!value) return null;
    receipt.textContent = '…';
    // Same path as voice: plan, speak Confirm?, wait for yes. Never OpenAI.
    if (typeof voice?.loop?.onText === 'function') {
      try {
        const event = await voice.loop.onText(value, {
          requireWake: false,
          confirmMs: 180000,
        });
        return event?.receipt || event || null;
      } catch (error) {
        // i18n-ignore: GMRI Atlas prototype (flag-gated), English until translated
        receipt.textContent = `Error: ${error?.message || error}`;
        return null;
      }
    }
    let result;
    try {
      result = await router.handle(value, { agentStamp });
    } catch (error) {
      // i18n-ignore: GMRI Atlas prototype (flag-gated), English until translated
      receipt.textContent = `Error: ${error?.message || error}`;
      return null;
    }
    receipt.textContent = result.say || describe(result);
    receipt.setAttribute('data-status', result.status);
    applyReceipt(result);
    if (speak && result.say) speak(result.say).catch(() => {});
    return result;
  }

  /** Reflect an executed receipt (typed or voice) in the strip and panels. */
  function applyReceipt(result) {
    if (result.status === 'done') {
      input.value = '';
      if (result.action === 'set_layer_visibility') {
        result.args.enabled
          ? enabled.add(result.args.layerId)
          : enabled.delete(result.args.layerId);
        renderHazards();
      }
      if (result.action === 'clear_annotations') setRoute(null);
      const found =
        result.action === 'annotate_map'
          ? extractRouteSummary(result.result)
          : null;
      if (result.guidance?.shape?.length) {
        setRoute({
          ...(found || {}),
          distanceM:
            found?.distanceM ??
            (Number.isFinite(result.guidance.km)
              ? result.guidance.km * 1000
              : null),
          durationS:
            found?.durationS ??
            (Number.isFinite(result.guidance.minutes)
              ? result.guidance.minutes * 60
              : null),
          mode: found?.mode ?? result.guidance.mode ?? null,
          guidance: result.guidance,
        });
      } else if (found) setRoute(found);
      if (result.ledger) showLedger(result.ledger);
    }
  }

  /** Voice-loop events land on the same receipt line. */
  function voiceEvent(event) {
    // i18n-ignore: spoken GMRI Atlas prototype text (flag-gated), English until translated
    if (event.type === 'heard') receipt.textContent = `Heard: ${event.text}`;
    else if (event.type === 'readback') receipt.textContent = event.text;
    // i18n-ignore: GMRI Atlas prototype (flag-gated), English until translated
    else if (event.type === 'cancelled') receipt.textContent = 'Cancelled.';
    else if (event.type === 'done' || event.type === 'answer') {
      receipt.textContent = event.receipt.say || describe(event.receipt);
      receipt.setAttribute('data-status', event.receipt.status);
      if (event.type === 'done') {
        if (event.receipt.status === 'done') input.value = '';
        applyReceipt(event.receipt);
      }
    } else if (event.type === 'asr_error' || event.type === 'tts_error')
      // i18n-ignore: GMRI Atlas prototype (flag-gated), English until translated
      receipt.textContent = `Voice: ${event.error}`;
  }

  function showLedger(ledger) {
    const rules = (ledger.rulesApplied || []).map((r) => r.id);
    summary.title = [
      `Depart ${ledger.departLocal}`,
      rules.length ? `Rules: ${rules.join(', ')}` : 'No standing rules applied',
      `Closures in force: ${ledger.closures?.inForce ?? 0} (${ledger.closures?.unlocated ?? 0} not yet located)`,
      ...(ledger.reasonCodes || []),
    ].join('\n');
  }

  function describe(result) {
    if (result.status === 'done') return `${result.action} ✓`;
    if (result.status === 'no_match')
      return "Not a command I know. Try 'show me …' or 'route from … to …'.";
    return result.status;
  }

  function setRoute(next) {
    route = next;
    const { line, eta: when } = formatRouteSummary(route, now());
    summary.textContent = route ? line : '';
    // i18n-ignore: GMRI Atlas prototype (flag-gated), English until translated
    nextTurn.textContent = route ? 'Follow route' : 'No route';
    // i18n-ignore: GMRI Atlas prototype (flag-gated), English until translated
    eta.textContent = when ? `ETA ${when}` : '';
    renderHazards();
    if (route?.guidance?.shape?.length) guidance.start(route.guidance);
    else guidance.stop();
  }

  function setPriority(level) {
    if (!PRIORITIES.includes(level)) return false;
    priority = level;
    prio.textContent = level;
    prio.setAttribute('data-level', level);
    return true;
  }

  root.append(strip, layers.panel, hazards.panel, bar);
  doc.body.append(root);
  doc.body.classList.add('gmri-atlas-mode');
  if (features.intel) doc.body.classList.add('gmri-atlas-intel');
  renderHazards();

  return {
    root,
    submit,
    voiceEvent,
    setRoute,
    setPriority,
    getState: () => ({ route, priority, enabledLayers: [...enabled] }),
    destroy() {
      guidance.stop();
      root.remove();
      doc.body.classList.remove('gmri-atlas-mode', 'gmri-atlas-intel');
    },
  };
}
