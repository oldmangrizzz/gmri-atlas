# gmri/ — GEV local voice and routing services (box prototype)

GEV is an outside system that minds use, over MCP. Nothing here holds memory
or becomes part of a mind. No OpenAI, Gemini or Anthropic in any path.

| Service | File | Default port | What it does |
|---|---|---|---|
| gev-asr | `voice/asr_service.py` | 127.0.0.1:8811 | Parakeet TDT 0.6B v3 (int8, sherpa-onnx). DFW hotword biasing. `POST /asr` (WAV), `POST /snap` (gazetteer snap) |
| gev-tts | `voice/tts_service.py` | 127.0.0.1:8812 | Piper. Voice from `voice/gev-voice-spec.json` (placeholder: lessac). `POST /speak` |
| Valhalla | (pyvalhalla 3.9.3) | 127.0.0.1:8813 | DFW tiles built from Geofabrik Texas, clipped to the six counties' bbox |
| gev-route | `routing/route_service.mjs` | 127.0.0.1:8814 | System-state routing: standing avoids + closures + clock. `POST /route`, `GET /feeds` |

The browser reaches them only through GEV's own server at `/api/gmri/*`
(`server/providers/gmri.js`), because the page CSP blocks plain-http origins.
Each upstream is off unless set: `GEV_ASR_URL`, `GEV_TTS_URL`, `GEV_ROUTE_URL`.
Loopback callers only, unless `GEV_GMRI_ALLOW_REMOTE=1`. Open Atlas with voice:
`/?gmri=atlas&gmri_voice=local`.

## Voice loop (Atlas voice bar)
Wake word → ASR → deterministic grammar (`src/gmri/commandGrammar.js`) →
place names snapped to the DFW gazetteer → **spoken read-back, "Confirm?"** →
"yes / 10-4 / copy / affirmative" runs it, "no / cancel / negative" drops it.
Anything else gets "Say yes or no." The confirm window (10 s) opens after the
read-back finishes speaking. Misses, refusals and explanations are spoken,
never run. Laya is the tie-breaker only (advisory, still grammar-checked);
it is stubbed when unreachable. A local LLM may explain; it never commands.

## Why Parakeet and not Voz (yet)
Voz (Desert Ant Labs) is Parakeet TDT 0.6B v3 converted for on-device use with
the weights unchanged, so its accuracy should match what was measured here.
Downloading it means accepting its License v1.1 (source-available, free below
100k monthly licenses per platform, **mandatory phone-home license check**;
an offline license is available on request), and its vocabulary biasing is not
in the JS/Node SDK. I did not accept that contract for you. The ASR service is
engine-agnostic, so Voz drops in once the license question is answered.

## DFW accents, no per-user training
1. Beam search decoding (greedy produced garbled multilingual tokens).
2. Runtime hotwords: 1,445 DFW names from OSM (`data/dfw-hotwords.txt`).
3. Snap to gazetteer (`voice/gazetteer_snap.py`): fuzzy + metaphone against
   89,710 OSM names in Tarrant, Dallas, Johnson, Denton, Parker and Collin.
4. Fixed grammar, and the read-back catches what is left.
Rebuild the gazetteer: `python gazetteer/build_gazetteer.py` (needs a Geofabrik
Texas extract; see the script header).

## Standing avoids
`routing/avoid-rules.json`, format `gmri.standing-avoid/1`. Example:
`burleson-haslet-avoid-i35` (hard, both directions, all days and hours).
`routing/build_corridor.py` turns a road selector into Valhalla
`exclude_locations` with headings, so roads that cross I-35 stay usable.
A hard rule that cannot be kept is refused out loud, never silently broken.

## Run on the box
```
GEV_ASR_MODEL_DIR=/workspace/gev-voice/parakeet python voice/asr_service.py
GEV_VOICE_DIR=/workspace/gev-voice/voices python voice/tts_service.py
valhalla_service /workspace/gev-data/valhalla/valhalla.json 1
GEV_VALHALLA_URL=http://127.0.0.1:8813 node routing/route_service.mjs
GEV_ASR_URL=http://127.0.0.1:8811 GEV_TTS_URL=http://127.0.0.1:8812 \
  GEV_ROUTE_URL=http://127.0.0.1:8814 npx vite --port 5199
```
Eval: `python eval/eval_asr.py` (Speech Accent Archive + synthetic DFW set).
