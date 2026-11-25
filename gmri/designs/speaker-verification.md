# Design (not built): voice enrollment, speaker verification, target-speaker extraction

Spec: voice biometric enrollment; then GEV hears the enrolled speaker in
extreme noise. No hours of training data: enrollment is a short sample.

## Pipeline
mic → enhancement → **target-speaker extraction** (conditioned on the
enrolled voice) → VAD → ASR → **speaker verification** gate → grammar →
read-back → confirm.
- Only verified speech can issue or confirm a command. Unverified speech is
  ignored, the same way speech without the wake word is.
- Enrollment: about 30–60 s read aloud (the existing read-back phrases and DFW
  place names), stored as one embedding per enrolled voice, on the kiosk only.
  GEV holds the template for the device; it is not part of any mind.

## Candidates (all local, no cloud)
| Stage | Candidates | Notes |
|---|---|---|
| Speaker embedding / verification | sherpa-onnx speaker-embedding models: 3D-Speaker ERes2Net / CAM++, WeSpeaker ResNet34 / ECAPA, NeMo TitaNet | Same runtime as the ASR already on the box |
| Target-speaker extraction | WeSep (open toolkit, speaker-conditioned), SpeakerBeam-style models | Conditioned on the enrollment embedding |
| Noise suppression | GTCRN (in sherpa-onnx), DeepFilterNet 3 | Runs before extraction |

## Honest limit
Under a jet at full power (~130–140 dB), no software recovers speech from an
open room mic; the microphone does most of the work: close-talk noise-cancelling
or bone-conduction / throat mic, push-to-talk as a fallback. Software
extraction then handles crowd, sirens and engine noise. This is a hardware
choice for you, not something the build can decide.

## How it would be measured
Enroll, then score false accepts and false rejects on clean, 5 dB, 0 dB and
−5 dB mixes using real recorded noise (sirens, diesel, crowd, rotor/jet), not
white noise as in this round's ASR eval.

## Questions for Grizz
1. Which mic or headset will you actually wear in the field?
2. Who gets enrolled on a kiosk (you only, or each crew member)?
3. If verification fails twice, should GEV say so out loud, or stay silent?
