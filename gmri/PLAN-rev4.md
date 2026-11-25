# GEV Phase 2 Plan — rev 4 (2026-11-24, America/Chicago)

Rev 4 restates Grizz's spec exactly, records what was built on the box, and
lists questions instead of extra features. Rev 3 is kept at
`gev-phase2-plan.rev3-superseded.md` for history only.

Repo: oldmangrizzz/gods-eye-view, local branch `gmri/phase2-local` on the box
(`/workspace/recon/gods-eye-view`). **Not pushed. Nothing deployed.** No changes
on the Macs, GitHub, or Proxmox.

## 1. The spec (from Grizz; this is the whole scope)
1. **Gooey protocol.** GEV is an outside system that minds use via MCP. It
   holds no memory and is never part of a mind. Each digital team member gets
   its own access path, later. GEV is not GrizzOS.
2. **Voice, 100%.** No OpenAI, Gemini or Anthropic. ASR is Voz (Desert Ant Labs)
   or Parakeet, out of the box, no per-user training. DFW accents handled at
   runtime: gazetteer biasing plus a fixed grammar. Every command is read back
   and confirmed. TTS is Piper with custom voices. Laya handles deterministic
   commands; a local LLM only explains. Voice enrollment, speaker
   verification, and target-speaker extraction for extreme noise.
3. **Screen.** Decluttered Atlas mode: situational awareness plus satnav.
4. **Routing = navigation + system status management.** Closures known before
   going out (TxDOT, city, incident feeds). Historical congestion by hour and
   day of week. Standing corridor avoids (Burleson→Haslet: avoid I-35 at all
   costs, even though it is the straight line). Choose the route from system
   state at that time, not shortest distance.
5. **Density and safety.** OSINT density; never track individuals. Walking
   routes for someone with a cane and a service animal.
6. **North Star.** The Responder Atlas documents; the Blueprint sets the
   architecture (local-first, Valhalla).

## 2. Status against the spec
| Spec item | Status on the box |
|---|---|
| 1 Gooey/MCP | Unchanged GEV MCP. New services keep no memory. Per-member access: not started (later, per spec) |
| 2 ASR | **Built**: Parakeet TDT 0.6B v3 int8 service, DFW hotwords + gazetteer snap. Voz not downloaded (license, see §4) |
| 2 Read-back + confirm | **Built** and verified end to end in the Atlas page with spoken audio |
| 2 Piper TTS | **Built**: service + spoken read-backs. Custom voice not chosen yet (placeholder lessac) |
| 2 Laya / LLM | Laya tie-break client built, **stubbed** (Laya not reachable from the box). LLM explain-only path unchanged |
| 2 Enrollment / verification / extraction | **Design only**: `gmri/designs/speaker-verification.md` |
| 3 Atlas declutter | Atlas mode behind `?gmri=atlas` (rev 2 work) plus a Listen button |
| 4 Closures | Feeds verified and polled; **most closures not geocoded yet** (see §5) |
| 4 Historical congestion | **Not built**: no historical traffic data on hand |
| 4 Standing avoids | **Built**: format + I-35 rule, enforced in Valhalla, refused out loud if it can't be kept |
| 4 System-state choice | **Built** (first pass): candidates scored on rules, incidents, clock; ledger with reason codes |
| 5 Density/safety + walking | **Design only**: `gmri/designs/density-safety.md` |
| 6 Local-first, Valhalla | Valhalla 3.9.3 DFW tiles on the box |

## 3. Built this round (files)
- `gmri/voice/` ASR and TTS services, gazetteer snap. `gmri/gazetteer/` OSM
  builder. `gmri/data/` hotwords and core gazetteer. `gmri/eval/` ASR eval.
- `gmri/routing/` standing-avoid rules, corridor builder, route service.
- `src/gmri/voice/` voice loop, VAD, mic/speaker, read-back, service clients.
- `src/gmri/routing/` clock, geo, standing rules, closures, system-state router.
- `server/providers/gmri.js` same-origin `/api/gmri/*` proxy (off unless env set,
  loopback only) because the page CSP blocks plain-http local services.
- Router now plans, reads back, then executes; wake word required for new
  commands. See `gmri/README.md`.

## 4. ASR results (honest)
Model: Parakeet TDT 0.6B v3 int8 via sherpa-onnx. Run 2, 2026-11-24.
**Set A — Speech Accent Archive** (Weinberger & Kelley, GMU, CC BY-NC-SA 4.0,
https://accent.gmu.edu), "Please call Stella" read passage. WER %:

| Group | n | greedy | beam | beam + hotwords 1.5 | beam + hotwords 3.0 |
|---|---|---|---|---|---|
| Texas-born native English | 11 | 1.71 | 0.79 | 0.53 | 0.40 |
| Other US South | 20 | 6.30 | 5.36 | 3.33 | 2.75 |
| Other US ("standard") | 20 | 4.49 | 2.75 | 1.16 | 0.58 |

Read speech of a fixed passage, small n; run-to-run variance seen ≈ ±0.7 points.
It says the base model is not bad on Texas speakers reading aloud. It does not
measure field speech.

**Set B — synthetic DFW commands** (30 commands × 5 stock Piper US voices ×
clean / 5 dB / 0 dB white noise). Place-name accuracy %:

| | greedy | beam | beam+hotwords | beam+snap | beam+hotwords+snap |
|---|---|---|---|---|---|
| clean | 44.0 | 50.2 | 60.4 | 95.1 | 93.8 |
| 5 dB | 37.8 | 38.7 | 48.0 | 74.2 | 76.4 |
| 0 dB | 15.6 | 19.1 | 22.7 | 39.1 | 39.1 |

Gazetteer snapping does most of the work; hotwords add a little in noise and
can occasionally mangle long names. Synthetic voices are not DFW accents and
white noise is not a fire scene. **Real accented in-domain recordings are
still needed.**

## 5. Routing results
Live Valhalla, Wednesday 17:00 local, free-flow (no predicted-traffic data):
Burleson→Haslet direct 52.7 km / 31 min via I-35W. With the standing avoid:
75.0 km / 59 min via Crowley Rd, FM 731, FM 1187, US 377, Loop 820, FM 156;
spoken as "That adds about 27 minutes over the direct route."
Feeds checked 2026-11-24: Fort Worth current accidents (ArcGIS GeoJSON, no
key); Dallas Police active calls (text, no key); Fort Worth weekly closures
(HTML, 375 rows); NWS alerts (listed only); DriveTexas WZDx (401 without a
key; keys by request for emergency-management use). 286 closures in force,
284 not yet geocoded.
Known gap: the map line is redrawn by GEV's existing route provider through
12 waypoints, so its time can differ from Valhalla's (68 vs 59 min seen).

## 6. Next, in order (only spec items)
1. Answer the questions in §8.
2. Geocode city closures (street + cross street) so they affect routes.
3. Historical congestion by hour/day: needs a data source or Grizz's own windows.
4. Voz in place of Parakeet once licensed.
5. Speaker enrollment/verification/extraction (design ready).
6. Density/safety cells and the walking profile (design ready).
7. Per-team-member MCP access paths.
8. Deploy to CT112 only when Grizz says so.

## 7. Server inventory (read-only, 2026-11-24 ~22:55 CST; nothing changed)
**CT112 `gev`** (295 GB disk, 16 GB used; earlier 94%-full note is obsolete):
- `/opt/gods-eye-view` → `/opt/gev/releases/gev-59d27a4bdfd9-20261125T041306Z`:
  **upstream bilawalsidhu/gods-eye-view main @ 59d27a4** (PR #1931), activated
  by `gev-maintenance` at 22:13 CST. A second build of the same commit (22:45 CST)
  exists. Local edits on top: `server/mcp/plugin.js` (adds `GEV_MCP_REMOTE_TOKEN`
  bearer gate for mesh MCP), `package.json`/lock (pinned happy-dom 21.0.4,
  @vue/test-utils 2.4.11), `src/tools/localRoute.test.mjs`, `GEV-RELEASE.json`.
  None of our `gmri/phase2-local` work is deployed.
- `/opt/gods-eye-view.pre-grizos-backup` (an older GEV backup) is a **dangling
  symlink** to a release that no longer exists. Other releases: gev-43a67f9ae224
  (Nov 2), gev-grizos-5460ff9, gev2-702edc3, gev2-d887f5f.
- Running: `gev.service` (vite on :443 via `/etc/gev/vite-https.config.mjs`, user
  gev), nginx :80/:4173, `gev-kiosk` + `gev-xorg` (physical panel),
  `gmri-gev-gateway` (python, 127.0.0.1:8766), netbird. Disabled:
  `gev-voice-agent`.
- gev.service env names: PATH, HOME, GEV_ALLOWED_HOSTS, NODE_EXTRA_CA_CERTS,
  OVERPASS_UPSTREAMS, CCTV_TXDOT_ENABLED/DISTRICTS/MAX_SOURCES, CCTV_PREFER_AUSTIN,
  CCTV_MAX_SOURCES, FIRMS_MAP_KEY, TOMTOM_API_KEY, TOMTOM_DAILY_TILE_BUDGET
  (API keys sit inline in systemd drop-ins).
- `/opt/gev-voice-agent`: LiveKit mic/speaker bridge only (agent.py, 131 lines:
  arecord/aplay 48 kHz ↔ LiveKit room). No ASR/TTS/LLM inside. Env names:
  LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET, ROOM, IDENTITY, ICE_SERVERS.
  Last log 2026-10-24 19:18 CDT.
**CT109 `tts`** (2 cores, 2 GB, 8 GB disk): `voice-router.service` (FastAPI +
embedded Piper 1.8.0, :8090, token auth; `/v1/speech`, `/healthz` ok). Voices in
`/opt/piper-voices`: lessac, ryan, plainkeeper (all en_US medium, 22.05 kHz;
**plainkeeper is byte-identical to lessac**, so no custom voice yet). Env names:
VOICE_ROUTER_TOKEN, LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET, PYTHONPATH.

## 8. Questions for Grizz
1. Voz: accept License v1.1 with phone-home, or request the offline license?
2. DriveTexas key: request one under your EMS role?
3. Penalty weights for incidents (placeholders: major 15 min, minor 5 min)?
4. Should every command need "yes", or can view-only commands ("show me…") skip it?
5. Which custom Piper voice is GEV's? (CT109 has lessac, ryan, and
   "plainkeeper", which is byte-identical to lessac.)
6. Congestion windows you already know (corridor, days, hours)?
7. Which Laya instance and address should GEV call?
8. Which field mic/headset will you use?
9. Wake word: Parakeet hears "GEV" as Jev/Jiv/Jeff/Hv. Keep "Hey GEV" with
   those aliases, or choose a word that is easier to hear?
