#!/usr/bin/env python3
"""Speaker verification eval: EER / false-accept / false-reject vs SNR.

Uses the same noise mixer as eval_asr.py (white noise, seed 3) plus simple
synthetic siren / engine / crowd / jet beds when no field recordings are
present. Target and impostor speech are Piper voices already on the machine
(ryan = enrolled speaker; joe, lessac, amy, hfc_female = impostors).

Usage:
  PYTHONPATH=... python3 eval_speaker.py --model MODEL.onnx --voices-dir DIR --out OUT.json
"""
from __future__ import annotations

import argparse
import io
import json
import sys
import wave
from pathlib import Path

import numpy as np
import sherpa_onnx
from piper import PiperVoice

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "voice"))
from speaker_service import cosine  # noqa: E402

ENROLL_PHRASES = [
    "Hey Atlas, route to Haslet.",
    "What's around me right now?",
    "Show me Fort Worth and turn on traffic.",
    "Clear the map and zoom out a bit.",
]
PROBE_PHRASES = [
    "Hey Atlas, navigate to Dallas.",
    "Hide earthquakes.",
    "Take me to Fort Worth.",
    "Explain this fire perimeter.",
    "Hey Atlas, drive to Arlington.",
    "Show me Denton.",
    "Turn on traffic.",
    "Turn off weather.",
    "Street view of Main Street.",
    "What's around me?",
    "Zoom out a bit.",
    "Clear the map.",
    "Navigate to Grapevine.",
    "Explain this closure.",
    "Show me Alliance Airport.",
    "Turn on wildfires.",
]
FIXED_THRESHOLDS = [0.40, 0.50, 0.55, 0.60, 0.65, 0.70, 0.72]
TARGET = "en_US-ryan-medium"
IMPOSTORS = [
    "en_US-joe-medium",
    "en_US-lessac-medium",
    "en_US-amy-medium",
    "en_US-hfc_female-medium",
]
SNRS = [None, 5, 0, -5]  # None = clean
NOISE_KINDS = ["white", "siren", "engine", "crowd", "jet"]


def add_noise(x, snr_db, rng):
    """White noise mixer copied from eval_asr.py / eval_voz.py."""
    p = float(np.mean(x * x) + 1e-12)
    n = rng.standard_normal(len(x)).astype(np.float32) * np.sqrt(
        p / (10 ** (snr_db / 10))
    )
    return (x + n).astype(np.float32)


def noise_bed(kind, n, sr, rng):
    t = np.arange(n, dtype=np.float32) / sr
    if kind == "white":
        return rng.standard_normal(n).astype(np.float32)
    if kind == "siren":
        freq = 600 + 400 * np.sin(2 * np.pi * 1.5 * t)
        return (0.7 * np.sin(2 * np.pi * freq * t)).astype(np.float32)
    if kind == "engine":
        base = np.sin(2 * np.pi * 80 * t) + 0.4 * np.sin(2 * np.pi * 160 * t)
        rumble = rng.standard_normal(n).astype(np.float32)
        rumble = np.convolve(rumble, np.ones(200) / 200, mode="same")
        return (0.5 * base + 0.5 * rumble).astype(np.float32)
    if kind == "crowd":
        # Many overlapping narrowband bursts — a stand-in, not a field recording.
        y = np.zeros(n, dtype=np.float32)
        for _ in range(8):
            f0 = float(rng.uniform(120, 400))
            y += 0.15 * np.sin(2 * np.pi * f0 * t + rng.uniform(0, 6))
        y += 0.25 * rng.standard_normal(n).astype(np.float32)
        return y
    if kind == "jet":
        rumble = rng.standard_normal(n).astype(np.float32)
        rumble = np.convolve(rumble, np.ones(80) / 80, mode="same")
        hiss = rng.standard_normal(n).astype(np.float32)
        return (0.7 * rumble + 0.3 * hiss).astype(np.float32)
    raise ValueError(kind)


def mix(x, kind, snr_db, sr, rng):
    if snr_db is None:
        return x
    bed = noise_bed(kind, len(x), sr, rng)
    p_s = float(np.mean(x * x) + 1e-12)
    p_n = float(np.mean(bed * bed) + 1e-12)
    bed = bed * np.sqrt(p_s / (p_n * 10 ** (snr_db / 10)))
    return (x + bed).astype(np.float32)


def load_voices(voices_dir: Path):
    out = {}
    for name in [TARGET, *IMPOSTORS]:
        path = voices_dir / f"{name}.onnx"
        if not path.is_file():
            raise FileNotFoundError(path)
        out[name] = PiperVoice.load(path)
    return out


def synth(voice, text, sr=16000):
    chunks = []
    sample_rate = None
    for ch in voice.synthesize(text):
        sample_rate = ch.sample_rate
        audio = np.asarray(ch.audio_float_array, dtype=np.float32)
        chunks.append(audio)
    if not chunks:
        raise RuntimeError(f"empty synthesis for {text!r}")
    y = np.concatenate(chunks)
    if sample_rate and sample_rate != sr:
        # Linear resample to 16 kHz for the embedding model.
        t_old = np.linspace(0, 1, len(y), endpoint=False)
        n_new = int(round(len(y) * sr / sample_rate))
        t_new = np.linspace(0, 1, n_new, endpoint=False)
        y = np.interp(t_new, t_old, y).astype(np.float32)
    return y


def embedder(model):
    cfg = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
        model=str(model), num_threads=2, debug=False, provider="cpu"
    )
    if not cfg.validate():
        raise ValueError(f"invalid model {model}")
    ext = sherpa_onnx.SpeakerEmbeddingExtractor(cfg)

    def embed(sr, x):
        stream = ext.create_stream()
        stream.accept_waveform(sample_rate=int(sr), waveform=x)
        stream.input_finished()
        if not ext.is_ready(stream):
            raise ValueError("audio too short")
        return np.array(ext.compute(stream), dtype=np.float32)

    return embed, int(ext.dim)


def eer_and_rates(target_scores, impostor_scores, threshold=None):
    """Equal error rate and rates at a chosen (or EER) threshold."""
    tgt = np.asarray(target_scores, dtype=np.float64)
    imp = np.asarray(impostor_scores, dtype=np.float64)
    scores = np.concatenate([tgt, imp])
    labels = np.concatenate([np.ones(len(tgt)), np.zeros(len(imp))])
    order = np.argsort(-scores)
    scores, labels = scores[order], labels[order]
    p_imp = np.cumsum(labels == 0) / max(len(imp), 1)
    p_miss = 1 - np.cumsum(labels == 1) / max(len(tgt), 1)
    diff = np.abs(p_imp - p_miss)
    i = int(np.argmin(diff))
    eer_thr = float(scores[i])
    eer = float(0.5 * (p_imp[i] + p_miss[i]))
    thr = eer_thr if threshold is None else float(threshold)
    fa = float(np.mean(imp >= thr)) if len(imp) else 0.0
    fr = float(np.mean(tgt < thr)) if len(tgt) else 0.0
    return {
        "eer": round(eer, 4),
        "eer_threshold": round(eer_thr, 4),
        "threshold": round(thr, 4),
        "false_accept": round(fa, 4),
        "false_reject": round(fr, 4),
        "n_target": int(len(tgt)),
        "n_impostor": int(len(imp)),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--voices-dir", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--sr", type=int, default=16000)
    ap.add_argument("--seed", type=int, default=3)
    ap.add_argument("--threshold", type=float, default=None)
    args = ap.parse_args()
    rng = np.random.default_rng(args.seed)
    voices = load_voices(Path(args.voices_dir))
    embed, dim = embedder(args.model)
    # Enroll on clean target speech only.
    enroll = [embed(args.sr, synth(voices[TARGET], p)) for p in ENROLL_PHRASES]
    enrolled = np.mean(np.stack(enroll), axis=0)

    results = {"model": Path(args.model).name, "dim": dim, "conditions": {}}
    all_tgt, all_imp = [], []
    for snr in SNRS:
        for kind in NOISE_KINDS:
            if snr is None and kind != "white":
                continue  # clean once
            key = "clean" if snr is None else f"{kind}_snr{snr}"
            tgt, imp = [], []
            for phrase in PROBE_PHRASES:
                x = synth(voices[TARGET], phrase)
                x = mix(x, kind if snr is not None else "white", snr, args.sr, rng)
                tgt.append(cosine(enrolled, embed(args.sr, x)))
                for name in IMPOSTORS:
                    y = synth(voices[name], phrase)
                    y = mix(y, kind if snr is not None else "white", snr, args.sr, rng)
                    imp.append(cosine(enrolled, embed(args.sr, y)))
            rates = eer_and_rates(tgt, imp, args.threshold)
            rates["target_scores"] = [round(float(s), 4) for s in tgt]
            rates["impostor_scores"] = [round(float(s), 4) for s in imp]
            rates["target_min"] = round(float(min(tgt)), 4)
            rates["target_max"] = round(float(max(tgt)), 4)
            rates["impostor_min"] = round(float(min(imp)), 4)
            rates["impostor_max"] = round(float(max(imp)), 4)
            rates["at_threshold"] = {
                f"{thr:.2f}": eer_and_rates(tgt, imp, thr)
                for thr in FIXED_THRESHOLDS
            }
            results["conditions"][key] = rates
            all_tgt.extend(tgt)
            all_imp.extend(imp)
            print(
                f"{key:16} EER={rates['eer']:.3f}  FA={rates['false_accept']:.3f}  "
                f"FR={rates['false_reject']:.3f}  thr={rates['threshold']:.3f}  "
                f"tgt=[{rates['target_min']:.3f},{rates['target_max']:.3f}]  "
                f"imp=[{rates['impostor_min']:.3f},{rates['impostor_max']:.3f}]"
            )

    overall = eer_and_rates(all_tgt, all_imp, args.threshold)
    overall["at_threshold"] = {
        f"{thr:.2f}": eer_and_rates(all_tgt, all_imp, thr)
        for thr in FIXED_THRESHOLDS
    }
    results["overall"] = overall
    # Recommend the largest fixed threshold with zero clean false accepts,
    # preferring also zero clean false rejects when the gap allows it.
    clean = results["conditions"]["clean"]
    # Midpoint of the clean gap (min target vs max impostor), floored to 3 decimals.
    gap_lo = clean["impostor_max"]
    gap_hi = clean["target_min"]
    if gap_hi > gap_lo:
        rec = round((gap_lo + gap_hi) / 2, 3)
    else:
        rec = clean["eer_threshold"]
    results["recommended_threshold"] = rec
    results["clean_gap"] = {"impostor_max": gap_lo, "target_min": gap_hi}
    Path(args.out).write_text(json.dumps(results, indent=2) + "\n")
    print(f"overall EER={overall['eer']:.3f} recommended_threshold={rec}")
    print("FA/FR at fixed thresholds (per condition):")
    header = "condition".ljust(16) + "".join(f"  {t:.2f}FA/FR" for t in FIXED_THRESHOLDS)
    print(header)
    for key, rates in results["conditions"].items():
        cells = []
        for t in FIXED_THRESHOLDS:
            r = rates["at_threshold"][f"{t:.2f}"]
            cells.append(f"  {r['false_accept']:.2f}/{r['false_reject']:.2f} ")
        print(key.ljust(16) + "".join(cells))
    print(f"wrote {args.out}")


if __name__ == "__main__":
    main()
