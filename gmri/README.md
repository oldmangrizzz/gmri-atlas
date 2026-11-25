# gmri/ — GEV local voice and routing services (box prototype)

GEV is an outside system that minds use, over MCP. Nothing here holds memory
or becomes part of a mind. No OpenAI, Gemini or Anthropic in any path.

| Service   | File                        | Default port   | What it does                                                                                                                                                           |
| --------- | --------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| gev-asr   | `voice/asr_service.mjs`     | 127.0.0.1:8811 | Voz (Desert Ant Labs; Parakeet TDT 0.6B v3 converted). `POST /asr` (WAV), `POST /snap` (gazetteer snap). The Python `asr_service.py` remains for Parakeet comparisons. |
| gev-tts   | `voice/tts_service.py`      | 127.0.0.1:8812 | Piper. Voice from `voice/gev-voice-spec.json` (placeholder: lessac). `POST /speak`                                                                                     |
| Valhalla  | (pyvalhalla 3.9.3)          | 127.0.0.1:8813 | DFW tiles built from Geofabrik Texas, clipped to the six counties' bbox                                                                                                |
| gev-route | `routing/route_service.mjs` | 127.0.0.1:8814 | System-state routing: standing avoids + closures + clock. `POST /route`, `GET /feeds`                                                                                  |

The browser reaches them only through GEV's own server at `/api/gmri/*`
(`server/providers/gmri.js`), because the page CSP blocks plain-http origins.
Each upstream is off unless set: `GEV_ASR_URL`, `GEV_TTS_URL`, `GEV_ROUTE_URL`, `GEV_LAYA_URL`.
Loopback callers only, unless `GEV_GMRI_ALLOW_REMOTE=1`. Open Atlas with voice:
`/?gmri=atlas&gmri_voice=local&gmri_laya=/api/gmri`.

## Voice loop (Atlas voice bar)

Wake word ("Hey Atlas") → ASR (Voz) → gazetteer snap of place names → Laya
System One (`POST /v1/systemone`) when `GEV_LAYA_URL` / `?gmri_laya=` is set →
the pick is mapped through the deterministic grammar (`src/gmri/commandGrammar.js`)
→ **spoken read-back, "Confirm?"** →
"yes / 10-4 / copy / affirmative" runs it, "no / cancel / negative" drops it.
Anything else gets "Say yes or no." The confirm window (10 s) opens after the
read-back finishes speaking. Misses, refusals and explanations are spoken,
never run. If Laya is unreachable the local grammar runs and a spoken notice
says so. A local LLM may explain; it never commands.

## Voz licensing (as read from the repos, not assumed)

The `desert-ant-cli` (`da`) is **MIT**. Voz the model and `@desert-ant-labs/voz`
are **not MIT**. The npm package's `LICENSE.md` (copied at `voice/VOZ-LICENSE.md`)
points to the Desert Ant Labs Source-Available License **Version 1.0**
(https://license.desertant.com/1.0): source-available, not OSI open source;
free below 100,000 monthly active devices per platform per model; a commercial
license is required above that; credit Desert Ant Labs in the app; do not train
a competing on-device model from outputs or logs. The vendor's **latest** text
(https://license.desertant.com/latest) is **Version 1.1** (30 October 2026),
which additionally states that when the app loads a model the SDK performs a
license check (random install ID and app details, not user audio), with no
opt-out; if the check fails the model keeps running; air-gapped use takes an
offline license from licensing@desertant.com. Installing and loading Voz on
this box accepted those terms for this local prototype. The Atlas Listen
control carries the required "Powered by Desert Ant Labs" line.

Vocabulary biasing is not in the JavaScript SDK (official Voz docs). Place
names go through gazetteer snap. The CLI was installed from the v0.7.0
linux-x86_64 release (checksum-verified) and `da pull voz` fetched the
LiteRT weights (v0.5.0). The service uses the official Node SDK with the
`web/` ONNX bundle, served locally.

## DFW accents, no per-user training

Default path is Voz plus gazetteer snap. The JavaScript SDK has no
vocabulary biasing, so hotwords apply only to the Parakeet comparison
service.

1. Voz (converted Parakeet TDT 0.6B v3) as the ASR.
2. Snap to gazetteer (`voice/gazetteer_snap.py`): fuzzy + metaphone against
   89,710 OSM names in Tarrant, Dallas, Johnson, Denton, Parker and Collin.
3. Fixed grammar, and the read-back catches what is left.
4. Parakeet comparison only: beam search and 1,445 DFW hotwords
   (`data/dfw-hotwords.txt`).
   Rebuild the gazetteer: `python gazetteer/build_gazetteer.py` (needs a Geofabrik
   Texas extract; see the script header).

## Standing avoids

`routing/avoid-rules.json`, format `gmri.standing-avoid/1`. Example:
`burleson-haslet-avoid-i35` (hard, both directions, all days and hours).
`routing/build_corridor.py` turns a road selector into Valhalla
`exclude_locations` with headings, so roads that cross I-35 stay usable.
A hard rule that cannot be kept is refused out loud, never silently broken.
Historical congestion (`routing/congestion-model.json`, format
`gmri.congestion/1`) adds a time-of-day / day-of-week penalty from published
corridor travel-time index (TxDOT Top 100 2026 Dallas+Fort Worth, NCTCOG
CMP, FHWA UCR weekday peak envelope 6–9 and 16–19). This is a TCI-scaled
envelope, not measured hourly speeds. Rebuild: `python routing/build_congestion.py`.
When live keys are set, TomTom incidents/flow and Mapbox driving-traffic
are an additional live layer on top of that envelope (see below).

## Optional live backends (env names only)

Each of these stays off unless the named environment variable is set. Values
are never logged, printed, or committed. They are not sent to the browser;
`server/providers/gmri.js` attaches them on the same-origin `/api/gmri/*`
proxy. DriveTexas is not used (no key).

| Env name              | What it enables                                                                                                                                                                                                                                                      |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TOMTOM_API_KEY`      | Live Traffic Incidents + Flow Segment Data in the route chooser. Shares `TOMTOM_DAILY_TILE_BUDGET` (default 6000, UTC day, cache hits do not count).                                                                                                                 |
| `MAPBOX_PUBLIC_TOKEN` | Mapbox Directions `driving-traffic` as a second live layer and a cross-check against Valhalla. Optional traffic tiles: `GET /api/gmri/mapbox/traffic/{z}/{x}/{y}.pbf`.                                                                                               |
| `SUBQ_API_KEY`        | Snap (`POST /api/gmri/subq/systemone`, model `subq-snap-1.2`) as a decision backend for route choice and warn/no-warn; Savant (`POST /api/gmri/subq/chat/completions`, model `subq-savant-1.4`) as an explanation backend. HTTP 402/403 fall back to the local path. |
| `GISCLOUD_API_KEY`    | The account's own maps and layers (not the public catalog). Atlas can load feature layers as GeoJSON via `GET /api/gmri/giscloud/inventory` and `GET /api/gmri/giscloud/layers/{id}/features.geojson`.                                                               |

`gev-route` reports only booleans (`hasKey` / `hasToken`) for these backends
on `GET /feeds`. The route service loads a backend only when its env name is
set in that process.

## Area awareness and phone voice

“Hey Atlas, what’s around me” (or “what’s around &lt;place&gt;” when a place
is asked for) is an on-demand OSINT briefing around that point: weather and
NWS alerts, city closures and incidents, TomTom incidents when the key is
set, USGS earthquakes, optional public events (`GEV_EVENTS_URL`), and
nearby corridor TCI as an area-level traffic-density signal. It does not
predict a walk or impose distance, speed, slope, or endurance limits.
Service: `POST /around` on gev-route, proxied as `POST /api/gmri/around`.

On a phone, open `/?gmri=atlas&gmri_voice=local` or install the Atlas PWA
(`public/gmri-atlas.webmanifest`). Listen uses the phone microphone
(push-to-talk); spoken replies play as media after the mic is released so
iOS can route them over A2DP to paired ELEHEAR Beyond hearing aids. See
`designs/phone-hearing-aids.md`.

## Run on the box

```
# weights HTTP (Node fetch cannot use file:)
python3 -m http.server 8810 --bind 127.0.0.1 --directory /workspace/gev-voice/voz-weights/web
# from a cwd that can resolve @desert-ant-labs/voz (gmri/voice/node_modules symlink)
GEV_ASR_PORT=8811 GEV_VOZ_MODEL_BASE=http://127.0.0.1:8810/ node voice/asr_service.mjs
# optional Parakeet comparison:
# GEV_ASR_PORT=8816 GEV_ASR_MODEL_DIR=/workspace/gev-voice/parakeet python voice/asr_service.py
GEV_VOICE_DIR=/workspace/gev-voice/voices python voice/tts_service.py
valhalla_service /workspace/gev-data/valhalla/valhalla.json 1
GEV_VALHALLA_URL=http://127.0.0.1:8813 node routing/route_service.mjs
GEV_ASR_URL=http://127.0.0.1:8811 GEV_TTS_URL=http://127.0.0.1:8812 \
  GEV_ROUTE_URL=http://127.0.0.1:8814 npx vite --port 5199
```

Eval (Voz): `python eval/eval_voz.py <saa_dir> <voices_dir> <gazetteer.json> <asr_url> <out.json>`

Eval (Parakeet comparison): `python eval/eval_asr.py` (same Speech Accent
Archive Set A and synthetic DFW set; place seed 7, noise seed 3).

## Benchmarks (2026-11-25, America/Chicago)

Same SAA Set A and DFW synthetic commands as the Parakeet run in
`/workspace/gev-data/asr-eval2.json`. Voz results:
`/workspace/gev-data/asr-eval-voz.json` (643 s). SAA source: Weinberger &
Kelley, George Mason University, CC BY-NC-SA 4.0, https://accent.gmu.edu.
DFW commands still say "Hey GEV" so the comparison stays matched.

SAA WER, percent:

| group       |   n | Parakeet plain | beam | hot 1.5 | hot 3.0 |  Voz |
| ----------- | --: | -------------: | ---: | ------: | ------: | ---: |
| texas       |  11 |           1.71 | 0.79 |    0.53 |    0.40 | 0.26 |
| south_other |  20 |           6.30 | 5.36 |    3.33 |    2.75 | 2.39 |
| standard    |  20 |           4.49 | 2.75 |    1.16 |    0.58 | 0.07 |

DFW place-name / noise (5 Piper voices × 30 places, 150 utterances/condition):

| condition | PK WER plain |  beam | hot 1.5 | Voz WER | PK place greedy | PK beam+hot | PK beam+hot+snap | Voz place | Voz+snap |
| --------- | -----------: | ----: | ------: | ------: | --------------: | ----------: | ---------------: | --------: | -------: |
| clean     |        26.34 | 21.79 |   20.80 |   18.75 |            44.0 |        60.4 |             93.8 |      53.8 |     97.8 |
| SNR 5 dB  |        31.16 | 29.02 |   28.30 |   24.38 |            37.8 |        48.0 |             76.4 |      43.1 |     85.8 |
| SNR 0 dB  |        46.34 | 46.70 |   46.52 |   36.52 |            15.6 |        22.7 |             39.1 |      28.4 |     58.2 |

Voz wins every WER column, including against Parakeet with hotwords.
Voz+snap is the best place accuracy in every noise condition.
