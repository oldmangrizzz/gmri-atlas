#!/usr/bin/env python3
"""Multi-speaker listening eval: understand everyone, attribute the partner.

Measures, with and without DeepFilterNet3, on real field-noise beds:
  - WER on non-partner speech (other-only mixes)
  - WER on overlapping partner+other speech (concatenated references)
  - Partner false-accept on other-only audio (stranger taken as the partner)
  - Partner false-reject on partner-only audio
Jet/white partner-FA is still the first number to look at.

Writes OUT.partial.json after every condition. --resume skips completed ones.

Usage (on CT112, after eval_noise.py has finished so ASR is not contended):
  PYTHONUNBUFFERED=1 python3 -u eval_scene.py \
    --model SPEAKER.onnx --voices-dir DIR --beds-dir DIR \
    --asr-url http://127.0.0.1:8811 --out OUT.json --resume
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "voice"))
sys.path.insert(0, str(HERE.parent / "eval"))

from enhance import Enhancer  # noqa: E402
from eval_noise import (  # noqa: E402
    AsrClient,
    load_beds,
    maybe_enhance,
    mix_bed,
    rates_at,
    wer,
)
from eval_speaker import (  # noqa: E402
    ENROLL_PHRASES,
    TARGET,
    embedder,
    load_voices,
    synth,
)
from speaker_service import cosine  # noqa: E402

KINDS = ["jet", "white", "crowd", "siren"]
SNRS = [None, 5, 0, -5]
OTHER_VOICE = "en_US-amy-medium"
OTHER_PHRASES = [
    "Watch the left side.",
    "They're coming around the corner.",
    "Hold that door.",
    "I need a medic over here.",
]
PARTNER_PHRASES = [
    "Hey Atlas, show me Haslet.",
    "Watch the right side.",
]
LAYOUTS = ("other_only", "partner_only", "overlap")


def cond_key(kind, snr, layout):
    base = "clean" if snr is None else f"{kind}_snr{snr}"
    return f"{base}_{layout}"


def overlap_mix(partner, other):
    """Other starts one third of the way into the partner phrase, same peak."""
    if partner.size == 0:
        return other.astype(np.float32)
    if other.size == 0:
        return partner.astype(np.float32)
    start = min(len(partner) // 3, len(partner) - 1)
    n = max(len(partner), start + len(other))
    out = np.zeros(n, dtype=np.float32)
    out[: len(partner)] += partner
    scaled = other * (
        (float(np.max(np.abs(partner))) + 1e-6)
        / (float(np.max(np.abs(other))) + 1e-6)
    )
    out[start : start + len(other)] += scaled
    peak = float(np.max(np.abs(out))) + 1e-9
    if peak > 0.99:
        out = out * (0.99 / peak)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--voices-dir", required=True)
    ap.add_argument("--beds-dir", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--asr-url", default="")
    ap.add_argument("--sr", type=int, default=16000)
    ap.add_argument("--seed", type=int, default=3)
    ap.add_argument("--cosine-threshold", type=float, default=0.54)
    ap.add_argument("--resume", action="store_true")
    args = ap.parse_args()

    def ckpt_path():
        return Path(str(args.out) + ".partial.json")

    def load_ckpt():
        path = ckpt_path()
        if args.resume and path.is_file():
            try:
                return json.loads(path.read_text())
            except json.JSONDecodeError:
                return {}
        return {}

    def save_ckpt(payload):
        path = ckpt_path()
        tmp = path.with_suffix(path.suffix + ".tmp")
        tmp.write_text(json.dumps(payload, indent=2) + "\n")
        tmp.replace(path)

    t0 = time.time()
    rng = np.random.default_rng(args.seed)
    voices = load_voices(Path(args.voices_dir))
    if OTHER_VOICE not in voices:
        raise SystemExit(f"missing other voice {OTHER_VOICE}")
    beds = load_beds(Path(args.beds_dir), args.sr)
    embed, dim = embedder(args.model)
    enhancer = Enhancer()
    asr = AsrClient(args.asr_url) if args.asr_url else None
    print("loaded enhancer + embedder dim", dim, flush=True)

    enroll = [embed(args.sr, synth(voices[TARGET], p)) for p in ENROLL_PHRASES]
    enrolled = np.mean(np.stack(enroll), axis=0)
    partner_wavs = [synth(voices[TARGET], p) for p in PARTNER_PHRASES]
    other_wavs = [synth(voices[OTHER_VOICE], p) for p in OTHER_PHRASES]

    prior = load_ckpt()
    results = prior.get("modes") or {}
    for enhance_on in (False, True):
        mode = "enhanced" if enhance_on else "raw"
        results.setdefault(mode, {"conditions": {}})
        results[mode].setdefault("conditions", {})
        for snr in SNRS:
            for kind in KINDS:
                if snr is None and kind != "white":
                    continue
                for layout in LAYOUTS:
                    key = cond_key(kind, snr, layout)
                    if key in results[mode]["conditions"]:
                        row = results[mode]["conditions"][key]
                        print(
                            f"{mode:9} {key:28} "
                            f"FA={row['false_accept']:.3f} FR={row['false_reject']:.3f} "
                            f"WER={row['wer']:.1f} n={row['n']} (resume)",
                            flush=True,
                        )
                        continue
                    partner_scores = []
                    other_scores = []
                    refs, hyps = [], []
                    if layout == "other_only":
                        pairs = [
                            (None, ow, op) for ow, op in zip(other_wavs, OTHER_PHRASES)
                        ]
                    elif layout == "partner_only":
                        pairs = [
                            (pw, None, pp) for pw, pp in zip(partner_wavs, PARTNER_PHRASES)
                        ]
                    else:
                        pairs = []
                        for pw, pp in zip(partner_wavs, PARTNER_PHRASES):
                            for ow, op in zip(other_wavs, OTHER_PHRASES):
                                pairs.append((pw, ow, f"{pp} {op}"))
                    for pw, ow, ref in pairs:
                        if layout == "other_only":
                            speech = ow
                        elif layout == "partner_only":
                            speech = pw
                        else:
                            speech = overlap_mix(pw, ow)
                        mixed = mix_bed(speech, beds[kind], snr, rng)
                        y, _q = maybe_enhance(enhancer, mixed, args.sr, enhance_on)
                        score = float(cosine(enrolled, embed(args.sr, y)))
                        if layout == "other_only":
                            other_scores.append(score)
                        elif layout == "partner_only":
                            partner_scores.append(score)
                        else:
                            # Overlap: a partner false-reject is missing the
                            # partner in a two-talker clip; a false-accept is
                            # not defined the same way, so we only record the score.
                            partner_scores.append(score)
                        if asr is not None:
                            try:
                                hyp = asr.asr(args.sr, y)
                            except Exception as exc:
                                hyp = ""
                                print(f"asr error {exc}", flush=True)
                            refs.append(ref)
                            hyps.append(hyp)
                    # other_only: FR is undefined (no partner). partner_only / overlap:
                    # FA is undefined for overlap in the stranger-as-partner sense;
                    # we still report cosine FA against the 0.54 floor for other_only.
                    if layout == "other_only":
                        rates = rates_at([], other_scores, args.cosine_threshold)
                    elif layout == "partner_only":
                        rates = rates_at(partner_scores, [], args.cosine_threshold)
                    else:
                        rates = rates_at(partner_scores, [], args.cosine_threshold)
                    w = 100.0 * wer(refs, hyps) if refs else 0.0
                    row = {
                        "false_accept": rates["false_accept"] if layout == "other_only" else None,
                        "false_reject": rates["false_reject"] if layout != "other_only" else None,
                        "wer": round(w, 1),
                        "n": len(pairs),
                        "scores": {
                            "partner": [round(s, 4) for s in partner_scores],
                            "other": [round(s, 4) for s in other_scores],
                        },
                    }
                    results[mode]["conditions"][key] = row
                    fa = row["false_accept"]
                    fr = row["false_reject"]
                    fa_s = f"{fa:.3f}" if fa is not None else "—"
                    fr_s = f"{fr:.3f}" if fr is not None else "—"
                    print(
                        f"{mode:9} {key:28} FA={fa_s} FR={fr_s} WER={row['wer']:.1f} n={row['n']}",
                        flush=True,
                    )
                    save_ckpt(
                        {
                            "modes": results,
                            "threshold": args.cosine_threshold,
                            "other_voice": OTHER_VOICE,
                        }
                    )

    payload = {
        "modes": results,
        "threshold": args.cosine_threshold,
        "other_voice": OTHER_VOICE,
        "elapsed_s": int(time.time() - t0),
    }
    out = Path(args.out)
    tmp = out.with_suffix(out.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, indent=2) + "\n")
    tmp.replace(out)
    print(f"wrote {out} in {payload['elapsed_s']}s", flush=True)


if __name__ == "__main__":
    main()
