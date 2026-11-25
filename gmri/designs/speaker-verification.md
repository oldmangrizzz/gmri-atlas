# Voice enrollment, distributed capture, and speaker verification (design; not built)

Target: after a short enrollment, GEV hears the enrolled speaker in extreme
noise. The core of the noise design is a **distributed microphone array**:
watch + phone + two ELEHEAR Beyond hearing aids is at least four devices,
and some of those devices have more than one microphone. Channels are time-
aligned (including Bluetooth latency), beamformed / extracted for the
enrolled voice, and gated by speaker verification.

This is the target architecture. It is not built yet. The current voice loop
(`onAudio` / `onText` / `speak`) does not assume a single desktop mic, so a
watch or phone app can feed it later.

## Devices and what they actually expose

### Apple Watch (model not yet chosen)
watchOS apps can record from the Watch microphone with `AVAudioEngine`
(`inputNode`) or `AVAudioRecorder`, with `NSMicrophoneUsageDescription`.
Recording starts in the foreground and may continue in the background (red
mic indicator; background recording is CPU-limited). Source: Apple, “What’s
New in Audio,” WWDC 2017 (watchOS 4 recording policies);
https://developer.apple.com/documentation/avfaudio and Apple’s sound-analysis
notes (microphone use on iOS or watchOS requires that Info.plist key).
There is no Safari/getUserMedia path on the Watch; this is a native watchOS
app, built on Omarchy (see `omarchy-apple-toolchain.md`). Audio buffers
relay to the phone over WatchConnectivity or a local network, then to GEV.

### iPhone
The phone microphones are available to a native app (`AVAudioEngine`) and,
with a user gesture and HTTPS, to a page or PWA via `getUserMedia`. This is
the mic the current mobile voice path uses.

### ELEHEAR Beyond (OTC, the pair Grizz has)
Official specs (https://elehear.com/pages/beyond-product): Bluetooth 5.3,
“Music streaming & Phone calls,” two microphones per aid, iOS and Android.
FCC ID 2BF4W-RIC03 (RF report EED32Q80139503, 13 Jun 2024) lists both
Bluetooth LE and Bluetooth Classic.

HearingTracker’s lab review and hardware table for the original Beyond
(https://www.hearingtracker.com/hearing-aids/elehear-beyond, updated 11 Feb
2025, and the Beyond vs. Jabra / Signia comparisons) lists:
- Bluetooth audio: **A2DP** (media to the aids)
- Hands-free calling: **HFP**
- No MFi, no Android ASHA, no LE Audio / Auracast on this model. Those
  appear on other products (e.g. Beyond 2 Pro lists Auracast). This design
  does not borrow features from those models.

Hands-free calling means a call-style uplink can carry the wearer’s voice
without holding the phone to the mouth (HearingTracker’s definition of HFP
on this product; ELEHEAR’s own FAQ describes streaming phone calls and
tells iPhone users to set Settings → Accessibility → Touch → Call Audio
Routing → Bluetooth Headset). Official ELEHEAR pages do **not** document an
API that streams raw per-aid or per-microphone channels to a third-party
app. The two mics on each aid are used on the aid (VOCCLEAR directionality /
noise reduction).

Bluetooth HFP, as a profile, is monaural capture, typically 8 kHz
narrowband or 16 kHz wideband (Microsoft, “Bluetooth Classic Audio,”
Hands-Free Profile). That is the profile, not a lab measurement of Beyond.

The ELEHEAR app’s **Remote Sound Capture** and **Translation** features use
the **phone’s** microphone and send sound **to** the aids. HearingTracker
(lab review): noticeable latency, can cause lip-sync issues; Beyond does
not support iPhone Live Listen. ELEHEAR does not publish a millisecond
latency figure for Beyond streaming; this design does not invent one.

iOS Safari `getUserMedia` often stays on the iPhone microphone and can move
playback to the speaker (WebKit 282939). Forcing `navigator.audioSession.type
= 'play-and-record'` is a community workaround that may pick up a Bluetooth
headset mic and typically puts the link in HFP (lower-quality, mono). Apple
`AVAudioSession` option `allowBluetooth` enables HFP; `allowBluetoothA2DP`
keeps media-quality output but then “there is no way to read the headset’s
microphone” (A2DP is output-only). So a web page cannot have high-quality
TTS to the aids and an HFP aid-mic uplink at the same time.

**What the array can actually use today:** Watch mic + phone mic, in a
native app, with timestamps, fused with the enrolled voiceprint. A single
HFP uplink from the aids may be available in a call-style audio session,
as one mono channel, not four raw aid mics, and it forces call-quality
playback. On-aid beamforming stays on the aid. If a later firmware or
LE Audio Hearing Access Profile exposes per-aid mics, the same array
interface can take them.

## Pipeline
multi-device capture → time alignment (Bluetooth and Watch latency /
jitter; cross-correlation plus capture timestamps; do not assume a shared
sample clock) → enhancement → **target-speaker extraction** conditioned on
the enrolled embedding → VAD → ASR → **speaker verification** gate →
grammar → read-back → confirm.

Only verified speech can issue or confirm a command. Enrollment is about
30–60 s, stored as one embedding per enrolled voice, on the device; GEV
does not make it part of a mind.

## Candidates (local)
| Stage | Candidates | Notes |
|---|---|---|
| Speaker embedding / verification | sherpa-onnx speaker-embedding: 3D-Speaker ERes2Net / CAM++, WeSpeaker ResNet34 / ECAPA, NeMo TitaNet | Same runtime family as the earlier Parakeet work |
| Target-speaker extraction | WeSep, SpeakerBeam-style models | Conditioned on the enrollment embedding, across aligned channels |
| Time alignment | GCC-PHAT / cross-correlation on overlapping windows; per-device capture clocks | Must budget for Classic Bluetooth delay (industry figures for SBC are on the order of 200 ms; that is not a Beyond measurement) |

## Hardware still matters
Under a jet at full power, no software recovers speech from a distant open
mic. The watch, worn at the wrist, and a close phone are the practical
capture points until per-aid mics are actually exposed.

## How it would be measured
Enroll, then score false accepts and false rejects on clean, 5 dB, 0 dB and
−5 dB mixes using real recorded noise (sirens, diesel, crowd, rotor/jet),
and on multi-device recordings once the watch and phone apps exist.
