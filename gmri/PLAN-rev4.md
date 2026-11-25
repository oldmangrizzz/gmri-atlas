> Updated in place to rev 5; this file is the same text as PLAN-rev5.md.

# GEV Phase 2 Plan — rev 5 (2026-11-24, America/Chicago)

Rev 5 adds Grizz's answers from the same evening: wake word "Hey Atlas";
Voz as the ASR; historical congestion from public data; OSINT as ordinary
open-source information; phone path for ELEHEAR Beyond; watch as the future
main I/O (distributed mic array); Omarchy as the iOS/watchOS toolchain.
Updated 2026-11-25 (America/Chicago): live TomTom and Mapbox traffic,
optional SubQ Snap/Savant, and GIS Cloud overlays; DriveTexas dropped.
Later the same night: on-demand OSINT area awareness (“what’s around me”)
and the phone / PWA voice path for ELEHEAR Beyond; walking limits removed.
Rev 4 is kept at `gev-phase2-plan.rev4-superseded.md` for history.

Repo: oldmangrizzz/gods-eye-view, local branch `gmri/phase2-local` on the box
(`/workspace/recon/gods-eye-view`). **Not pushed. Nothing deployed.** No
changes on the Macs, GitHub, or Proxmox.

GEV is not GrizzOS. GEV holds no memory and is never part of a mind.

## Status against the spec

| Spec item                                       | Status on the box                                                                                                                                                                                                                                             |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 Gooey/MCP                                     | Unchanged GEV MCP. New services keep no memory. Per-member access: later                                                                                                                                                                                      |
| 2 ASR                                           | **Voz is the ASR backend** (`gmri/voice/asr_service.mjs`). Parakeet int8 remains for comparison. License recorded accurately (CLI MIT; Voz is Source-Available, not MIT) — see `gmri/voice/VOZ-LICENSE.md` and `gmri/README.md`                               |
| 2 Wake word                                     | **Hey Atlas**. Only measured variants added (Voz: "Atlas" 35/35, one "Hay Atlas"; Parakeet: 34/35, one "Hey kvas")                                                                                                                                            |
| 2 Read-back + confirm                           | Built. Confirm window starts after the read-back finishes                                                                                                                                                                                                     |
| 2 Piper TTS                                     | Built. Custom voice still not chosen (placeholder lessac)                                                                                                                                                                                                     |
| 2 Laya / LLM                                    | Client built, stubbed (Laya not reachable). Optional SubQ Savant explain backend when SUBQ_API_KEY is set (402/403 fall back silently). LLM explain-only otherwise                                                                                            |
| 2 Enrollment / verification / distributed array | **Design only**: `gmri/designs/speaker-verification.md`                                                                                                                                                                                                       |
| 2 Phone + ELEHEAR Beyond                        | **Built (mobile web / PWA)**: phone mic push-to-talk, TTS as media after the mic is released (A2DP to paired Beyond aids), Hey Atlas, Atlas PWA start URL `/?gmri=atlas&gmri_voice=local`. See `gmri/designs/phone-hearing-aids.md`                           |
| 2 Watch as main I/O                             | **Target architecture, not built.** Watch mic/speaker/haptics → phone relay (ELEHEAR + GEV). Toolchain: `gmri/designs/omarchy-apple-toolchain.md`                                                                                                             |
| 3 Atlas declutter                               | Atlas mode behind `?gmri=atlas`, Listen button, larger on touch                                                                                                                                                                                               |
| 4 Closures                                      | Feeds verified; DriveTexas dropped (no key). Most city closures still not geocoded                                                                                                                                                                            |
| 4 Historical congestion                         | **Built (first pass)**: TCI from TxDOT Top 100 2026 (Dallas/Fort Worth, 47 segments) and NCTCOG CMP (125 segments), scaled by a published weekday/weekend hour envelope (FHWA UCR peaks). Not observed speeds by hour. `gmri/routing/congestion-model.json`   |
| 4 Standing avoids                               | Built (I-35 Burleson→Haslet)                                                                                                                                                                                                                                  |
| 4 System-state choice                           | Built; historical TCI envelope, plus live TomTom incidents/flow and Mapbox driving-traffic when those env names are set; optional SubQ Snap as a decision backend                                                                                             |
| 5 Density / walking                             | **Built (first pass)**: on-demand OSINT area awareness around the current location (“Hey Atlas, what’s around me”). No predicted walks, and no distance / speed / slope / endurance or “accessibility” defaults. `src/gmri/areaAwareness.js`, `POST /around`. |
| 6 Local-first, Valhalla                         | Valhalla 3.9.3 DFW tiles on the box                                                                                                                                                                                                                           |

## Target voice architecture

```
Watch (mic, speaker, haptics)  — main I/O, model not chosen yet
  → iPhone app (relay, optional phone mic as a second channel)
      → GEV (Voz ASR, grammar, routing, Piper TTS)
      → iPhone plays TTS to ELEHEAR Beyond over Bluetooth A2DP
```

The web voice loop already takes audio or text in and speak() out, so the
watch app does not require a new command path. Built and signed on Omarchy
(no Xcode app, no Mac). Distributed capture (watch + phone + two aids, each
aid having two on-device mics) is the core of the noise design; what each
device actually exposes is in `speaker-verification.md`.

## ASR notes and licensing

Voz is NVIDIA Parakeet TDT 0.6B v3, converted and compressed, weights
otherwise unchanged (Desert Ant docs). The JS SDK has no vocabulary
biasing; gazetteer snap is the second layer. "Powered by Desert Ant Labs"
is on the Listen control.

The CLI is MIT. Voz's shipped `LICENSE.md` points to Source-Available
License **v1.0**. The vendor **latest** is **v1.1** (30 Oct 2026), which
states a no-opt-out license check on model load (install ID and app
details, not audio). This box accepted those terms by installing and
loading Voz for the local prototype.

Benchmark comparison used the same Speech Accent Archive Set A and the same
synthetic DFW commands as rev 4 (place seed 7, noise seed 3; commands still
say "Hey GEV" so the numbers are apples-to-apples). SAA recordings:
Weinberger & Kelley, George Mason University, CC BY-NC-SA 4.0,
https://accent.gmu.edu. Voz has no JS vocabulary biasing; the second
column on DFW place accuracy is gazetteer snap only. Wall time: Voz 643 s
(`asr-eval-voz.json`), Parakeet run 2 729 s with more decode variants
(`asr-eval2.json`). Both on this box's CPU.

SAA word error rate, percent (lower is better):

| group       |   n | Parakeet plain | beam | hot 1.5 | hot 3.0 |  Voz |
| ----------- | --: | -------------: | ---: | ------: | ------: | ---: |
| texas       |  11 |           1.71 | 0.79 |    0.53 |    0.40 | 0.26 |
| south_other |  20 |           6.30 | 5.36 |    3.33 |    2.75 | 2.39 |
| standard    |  20 |           4.49 | 2.75 |    1.16 |    0.58 | 0.07 |

DFW place-name / noise set, 5 Piper voices × 30 places × 3 conditions
(150 utterances each):

| condition | PK WER plain |  beam | hot 1.5 | Voz WER | PK place greedy | PK beam+hot | PK beam+hot+snap | Voz place | Voz+snap |
| --------- | -----------: | ----: | ------: | ------: | --------------: | ----------: | ---------------: | --------: | -------: |
| clean     |        26.34 | 21.79 |   20.80 |   18.75 |            44.0 |        60.4 |             93.8 |      53.8 |     97.8 |
| SNR 5 dB  |        31.16 | 29.02 |   28.30 |   24.38 |            37.8 |        48.0 |             76.4 |      43.1 |     85.8 |
| SNR 0 dB  |        46.34 | 46.70 |   46.52 |   36.52 |            15.6 |        22.7 |             39.1 |      28.4 |     58.2 |

Voz wins every WER column, including against Parakeet with hotwords, and
Voz+snap is the best place accuracy in every noise condition. Snap is doing
most of the place-name recovery for both engines. Raw Voz place accuracy
without snap sits between Parakeet greedy and Parakeet beam+hotwords.

## Congestion model resolution

Corridor-level **peak/annual travel-time index**, not hour-by-hour speeds.
Hour shape: FHWA Urban Congestion Reports weekday peaks 6–9 and 16–19 as
1.0, with a non-zero midday shoulder (TTI 2025 UMR notes delay spreading
out of the traditional peaks; the PDF itself 403'd from this box). Unused:
TxDOT AADT (annual only), NCTCOG 2026 LoC (three regional polygons),
STARS II (no bulk API used), DriveTexas dropped (no key), INRIX raw speeds unused.
Live TomTom flow and Mapbox driving-traffic replace the envelope when those
keys are set; otherwise the TCI envelope stays the baseline.

## Optional live backends (off unless the env name is set)

Names only — never commit or print values. The browser never receives these;
same-origin `/api/gmri/*` attaches them server-side.

- `TOMTOM_API_KEY` — Traffic Incidents + Flow in the route chooser (and the existing tile budget `TOMTOM_DAILY_TILE_BUDGET`, default 6000)
- `MAPBOX_PUBLIC_TOKEN` — driving-traffic directions as a second live layer and cross-check; optional traffic tiles at `/api/gmri/mapbox/traffic/{z}/{x}/{y}.pbf`
- `SUBQ_API_KEY` — Snap (`subq-snap-1.2`) as a route / warn decision backend; Savant (`subq-savant-1.4`) as an explain backend. 402/403 fall back to the local path
- `GISCLOUD_API_KEY` — list the account's own maps/layers and load feature layers as GeoJSON Atlas overlays (`/api/gmri/giscloud/*`). Not the public catalog

DriveTexas is not used (no key).

## Remaining questions

None. There are no blockers. Custom Piper voice, watch model, Laya address,
confirmation style, and a Voz offline license for a kiosk are later
choices, not things this prototype is waiting on. Walking is not a
preference to collect: area awareness is on demand around the current
location, with no distance, speed, slope, or endurance limits.
