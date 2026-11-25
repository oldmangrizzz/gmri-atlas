# Noise front-end and local enhancement

Dual path, on the Grizz listening model (hear everyone; only the partner
instructs). CPU-first; a down enhancer must not take away ASR or commands.

- **ASR (everyone):** raw audio into Voz. DeepFilterNet3 is never on this
  path. An optional gentle spectral gate may run only when estimated input
  SNR is very low; if it does not help crowd/white WER it stays off.
- **Attribution (who spoke):** DeepFilterNet3-enhanced audio into the
  WeSpeaker CAM++ embedder. Scores may fuse the raw and enhanced embeddings,
  and enrollment may average a quiet print with noise-mixed copies of the
  same quiet utterances. Adaptive s-norm uses a fixed, non-identifying
  Piper cohort shipped as embeddings. Quality/SNR estimates never override
  the score: a noisy but matching partner can still confirm a command.

## Noise beds (eval only; not shipped in git)

16 kHz mono, 90 s loops, stored on the staging host under
`/opt/gev-atlas-staging/voice-data/noise/beds/`. White is a synthetic
control (seed 3), included so we can compare against the earlier Gaussian
mixer. Everything else is a field recording.

| Kind | File / source | License | Attribution |
|---|---|---|---|
| jet | [Jet airliner overhead.wav](https://commons.wikimedia.org/wiki/File:Jet_airliner_overhead.wav) | CC BY-SA 4.0 | Jud McCranie (Bubba73), own work, Wikimedia Commons |
| siren | [American police siren i.ogg](https://commons.wikimedia.org/wiki/File:American_police_siren_i.ogg) | Public domain | lezer, police sirens in Washington, D.C., 2007, via pdsounds.org (transferred to Commons by Fæ) |
| engine | [Solaris Urbino 18 engine sounds, Szczecin, 2022](https://commons.wikimedia.org/wiki/File:Solaris_Urbino_18_10472,_engine_sounds,_Szczecin,_2022.wav) | CC BY-SA 4.0 | Szczecinolog, own work |
| engine | [HR12DE-March-K13.oga](https://commons.wikimedia.org/wiki/File:HR12DE-March-K13.oga) | CC0 1.0 | Oq10pass, own work |
| crowd | [211146 unfa another-crowd.flac](https://commons.wikimedia.org/wiki/File:211146_unfa_another-crowd.flac) | CC0 1.0 | unfa, [Freesound 211146](https://freesound.org/people/unfa/sounds/211146/) |
| crowd | [360703 eguobyte large-crowd…](https://commons.wikimedia.org/wiki/File:360703_eguobyte_large-crowd-medium-distance-stereo.wav) | CC0 1.0 | eguobyte, [Freesound 360703](https://freesound.org/people/eguobyte/sounds/360703/) |
| wind | [Killiney Hill Storm Floris](https://commons.wikimedia.org/wiki/File:Killiney_Hill_Storm_Floris_20250804_1537.ogg) | CC0 1.0 | Karlunun, own work |
| wind | [Wind in Swedish pine forest at 25 m/s](https://commons.wikimedia.org/wiki/File:Wind_in_Swedish_pine_forest_at_25_mps.ogg) | CC BY-SA 4.0 | W.carter, own work |
| rotor | [Chinook helicopter flying over Greenwich](https://commons.wikimedia.org/wiki/File:Chinook_helicopter_flying_over_Greenwich_in_London.ogg) | CC0 1.0 | JoBrodie, own work, 31 May 2016 |
| white | generated Gaussian, seed 3 | n/a | synthetic control, not a field recording |

Share-alike clips (jet, bus engine, Swedish wind) stay under CC BY-SA when
redistributed. The beds are kept on the staging machine, not in the git
tree.

### DEMAND (CC BY-SA 3.0)

Thiemann, Ito, and Vincent, *The Diverse Environments Multi-channel
Acoustic Noise Database (DEMAND)*, 2013,
https://zenodo.org/records/1227121. The audio and the describing document
are CC BY-SA 3.0 (the Zenodo metadata field that says CC BY 4.0 is
superseded by the stricter terms in DEMAND.pdf). On staging we keep only
channel 01 of the 16 kHz scenes TCAR, STRAFFIC, SPSQUARE, PRESTO, and
NFIELD, as additional engine / traffic / crowd / outdoor beds.

### MUSAN and ESC-50

- **MUSAN** (OpenSLR 17, CC BY 4.0 overall; per-file licenses in the
  corpus LICENSE files; Snyder, Chen, Povey, 2015,
  https://www.openslr.org/17/) is distributed as a single 11 GB archive.
  We did not ingest the full tarball on this pass. The Commons + DEMAND
  beds already cover jet, siren, engine, crowd, wind, and rotor.
- **ESC-50** (Piczak, 2015, https://github.com/karolpiczak/ESC-50) is
  CC BY-NC 3.0 as a whole; only the ESC-10 subset (which includes
  helicopter) is CC BY 3.0. Airplane, siren, engine, and wind in ESC-50
  are non-commercial. We did not use ESC-50 clips in the reported numbers
  so the eval set stays CC0 / CC BY / CC BY-SA / public domain.

## Enhancer

**DeepFilterNet3** (Hendrik Schröter and contributors), dual-licensed MIT
or Apache-2.0, including the published weights
(https://github.com/Rikorose/DeepFilterNet). In-process CPU inference uses
`deepfilter-stream` (MIT) and ONNX Runtime, with the DFN3 graph cached
under `voice-data/enhance/dfn3-512-v1/`. Official `deep-filter` musl
binary is also on the host as a reference CLI.

RNNoise (BSD-3-Clause, Mozilla/Xiph) was the lighter alternative. We
picked DeepFilterNet3 because the failure mode we are fixing is
non-stationary and broadband (jet, siren, white), where a speech-shaped
denoiser helps more than a stationary suppressor.

Latency (box CPU, 3 s of 16 kHz audio, in-process): about 0.08 real-time
factor, plus ~32 ms of algorithmic delay from the STFT / lookahead.
Process-per-clip CLI is slower (~0.2 s startup). A recent phone should
still be faster than real time if the same ONNX graph is compiled for the
device; that number is an estimate, not a measurement, and has to be
checked on the phone before calling the path hands-free-safe. The staging
service runs on CT112 and is applied before Voz ASR and before the
speaker embedding, so both transcription of everyone and partner
attribution see the same cleaned audio.

## Listening quality (not a command filter)

If the embedding is unreliable, attribution is **uncertain**: the words
are still transcribed into the scene, but they do not count as an
instruction. That is how we avoid running a command on a junk embedding
(the earlier jet/white collapse that yielded partner-FA ≈ 0.9) without
pretending nobody else was speaking, and without a “I didn’t verify
that. Say it again.” rejection.

Reliability uses three estimates computed after enhancement:

- residual SNR (delay-aligned enhanced vs residual)
- speech fraction (20 ms energy frames)
- RMS of the enhanced signal

Eval still reports a *strict* residual-SNR / speech-fraction check
(SNR < 0 dB or speech fraction < 0.25). On enhanced field noise that
check drove false-reject near 1.0, so it is not the live default.

The live quality check is a **silence backstop only**: if the enhanced
RMS is below 0.005, attribution is uncertain — not an instruction, still
transcribed if ASR returns text. DeepFilterNet3 plus the 0.54 cosine
threshold is what actually cuts jet/white false accepts of a stranger as
the partner. `eval_noise.py` reports both cosine-only numbers and the
strict check.

s-norm (z-norm + t-norm against a small held-out Piper cohort, not the
eval target or impostors) is measured when those cohort voices are
present. The live path uses it only if it beats enhance + cosine on
jet/white partner-FA without a large clean-speech cost.

## Multi-mic plan (not built; watch later)

The architecture in `speaker-verification.md` is still the target:
phone + watch (+ hearing-aid mics if a firmware path ever exposes them),
time-aligned, then this enhancer, then diarization, transcription of
every speaker, and partner attribution. A future target-speaker
extraction step, conditioned on the enrolled embedding, would help
attention in overlap; it would not drop the other voices.

Expected gain from the array, before enhancement, as an order-of-magnitude
budget, not a measurement on Grizz’s hardware:

- Two sensors (phone and watch) in diffuse noise give a theoretical
  delay-and-sum gain of about **3 dB** (10 log10 N with N = 2
  uncorrelated). A well-steered MVDR / generalized sidelobe canceller
  can add a few dB more when the interferer is directional (a jet off to
  one side, a siren down the block), typically **4–6 dB** in published
  two-mic scenes, occasionally more, and less when the noise is
  isotropic or the talker is not closer to one mic.
- Spacing is large (wrist vs hand or pocket, on the order of 0.3–1 m),
  so spatial aliasing starts in the mid frequencies. The practical win
  is often the **closer mic already having a better SNR**, plus a second
  look after time alignment, not a compact array beam.
- Alignment has to absorb Classic Bluetooth delay (industry figures for
  SBC are on the order of 200 ms; that is not a measurement of the
  ELEHEAR Beyond). An uncompensated lag of that size undoes the array
  gain.
- Enhancement still applies after the array. Under a jet at full power,
  a distant open mic still will not recover speech; the closer phone or
  watch remains the capture point that matters.

This expected 3–6 dB is complementary to DeepFilterNet3. It is not a
substitute, and it is not available until the watch path exists.


## Measured dual path (25 Nov 2026, box eval, not live staging)

Attribution (WeSpeaker CAM++). First paired run, same enrollment and
probes. FA cap ≈ enhanced baseline at cosine 0.54 (jet/white FA 0.0488).
Winner: **clean enhanced enrollment, 0.3 raw + 0.7 enhanced cosine,
adaptive s-norm**, threshold **−0.4176**. Jet/white FA 0.0469 / FR 0.2266
(baseline enhanced, no s-norm: FA 0.0488 / FR 0.3047). Clean 0/0.
Noise-augmented enrollment did not beat that FA cap (best FR 0.297).
Legacy flat embeddings stay on raw cosine 0.54 and must not use the
s-norm threshold.

ASR (Parakeet TDT 0.6B v3 via sherpa-onnx, same mixes for every mode).
A gentle spectral gate, applied only at low estimated SNR, did not beat
raw on crowd/white (mean WER 58.1 raw vs 60.4–63.5 gated) and got worse
when it actually fired at −5 dB. Live ASR stays **raw**; `GEV_ASR_GATE_URL`
unset. DeepFilterNet3 is never on the ASR path.


## Progress log (CST)

- 2026-11-25 07:56 — typed Atlas chat on local confirm pipeline, Maine-suffix snap, sticky Atlas (26122ea7); copied to staging, no restart.
- 2026-11-25 08:50 — Atlas UI audit: GEV mic button, provider start/sendText, chat suggestion chips, and chat auth note go local when the Atlas pipeline is mounted (or keys absent). Copied to staging, no restart.
- 2026-11-25 08:53 — dual-path code committed (raw→Voz ASR; DFN3→attribution only; fusion 0.3 raw/0.7 enh, s-norm, clean_enh enroll, thr −0.4176 for v2 prints only). Not yet live; deploy at/after 9:00.
- 2026-11-25 08:55 — deployed dual path to CT112 staging (enhance unit on 127.0.0.1:8816; speaker+asr restarted; web/route/tts untouched). ASR env has no GEV_ENHANCE_URL / GEV_ASR_GATE_URL.
- 2026-11-25 08:58 — found the shared staging EnvironmentFile sets GEV_SPEAKER_THRESHOLD=0.54 and overrides the drop-in; s-norm now reads GEV_SPEAKER_SNORM_THRESHOLD, and the server owns the limit (a threshold carried inside a print is ignored).
- 2026-11-25 08:58 — **s-norm limit does not generalize.** Rotation on staging (8 Piper voices, each enrolled in turn, 2 clean probes per voice): s-norm thr −0.4176 FA 0.500 (56/112) FR 0.062; fused cosine 0.54 FA 0.304 (34/112) FR 0.125. The −0.4176 limit was tuned with one target (ryan) and a 3-voice cohort. s-norm turned OFF live (GEV_SPEAKER_SNORM=0, code default 0). Fused cosine 0.54 is live. Piper voices share training data and look more alike than real people do, so these FA numbers are pessimistic, but the threshold must be recalibrated across many targets (ideally real recordings) before s-norm returns. Data: gmri/eval/rotation-clean-2026-11-25.json.
- 2026-11-25 08:58 — verified on staging after deploy: Piper "Hey Atlas, take me to Cook Children's" → Voz text exact → snap exact Cook Children's Medical Center; typed headless mobile → Confirm? (27 km, ~17 min via I-35W, I-30, US 377) → yes → done.
