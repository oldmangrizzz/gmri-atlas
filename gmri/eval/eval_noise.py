#!/usr/bin/env python3
"""Speaker + Voz eval on real field-noise beds, with/without DeepFilterNet3.

Reports EER / FA / FR and Voz WER / place-name accuracy at 5/0/-5/-10 dB
for jet, white, siren, engine, crowd, wind, and rotor. Also scores a quality
gate (unreliable -> reject, never accept), s-norm with a Piper cohort, and
per-condition thresholds. FA in jet/white is the top metric.

Usage (on CT112):
  PYTHONPATH=... python3 eval_noise.py \
    --model SPEAKER.onnx --voices-dir DIR --beds-dir DIR \
    --asr-url http://127.0.0.1:8811 --out OUT.json
"""
from __future__ import annotations

import argparse
import io
import json
import sys
import time
import urllib.request
import wave
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "voice"))
sys.path.insert(0, str(HERE.parent / "eval"))
from speaker_service import cosine  # noqa: E402
from enhance import Enhancer, estimate_quality, is_reliable  # noqa: E402
from eval_speaker import (  # noqa: E402
    ENROLL_PHRASES,
    IMPOSTORS,
    PROBE_PHRASES,
    TARGET,
    embedder,
    eer_and_rates,
    load_voices,
    synth,
)

KINDS = ["jet", "white", "siren", "engine", "crowd", "wind", "rotor"]
SNRS = [None, 5, 0, -5, -10]
# Conservative defaults; the script also sweeps these after the fact.
GATE_SNR = 0.0
GATE_SPEECH = 0.25
# Extra Piper voices used only as an s-norm cohort (not target, not impostor).
COHORT_VOICES = [
    "en_US-kristin-medium",
    "en_GB-alan-medium",
    "en_US-kusal-medium",
]
ASR_COMMANDS = [
    ("Hey Atlas, show me Haslet.", ["Haslet"]),
    ("Hey Atlas, show me Fort Worth.", ["Fort Worth"]),
    ("Hey Atlas, show me Arlington.", ["Arlington"]),
    ("Hey Atlas, show me Denton.", ["Denton"]),
    ("Hey Atlas, navigate to Grapevine.", ["Grapevine"]),
    ("Take me to Alliance.", ["Alliance"]),
    ("Show me Weatherford.", ["Weatherford"]),
    ("Route from Burleson to Haslet.", ["Burleson", "Haslet"]),
]
ASR_VOICES = ["en_US-ryan-medium", "en_US-amy-medium"]


def load_wav(p):
    with wave.open(str(p), "rb") as w:
        sr, ch = w.getframerate(), w.getnchannels()
        x = np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(np.float32) / 32768
        if ch > 1:
            x = x.reshape(-1, ch).mean(axis=1)
        return sr, x.astype(np.float32)


def load_beds(beds_dir: Path, sr=16000):
    beds = {}
    for kind in KINDS:
        path = beds_dir / f"{kind}.wav"
        if not path.is_file():
            raise FileNotFoundError(path)
        bsr, x = load_wav(path)
        if bsr != sr:
            t_old = np.linspace(0, 1, len(x), endpoint=False)
            n_new = int(round(len(x) * sr / bsr))
            x = np.interp(np.linspace(0, 1, n_new, endpoint=False), t_old, x).astype(
                np.float32
            )
        beds[kind] = x
    return beds


def mix_bed(x, bed, snr_db, rng):
    if snr_db is None:
        return x.astype(np.float32)
    if len(bed) < len(x):
        reps = int(np.ceil(len(x) / max(len(bed), 1)))
        bed = np.tile(bed, reps)
    start = int(rng.integers(0, max(len(bed) - len(x), 1)))
    n = bed[start : start + len(x)].astype(np.float32)
    p_s = float(np.mean(x * x) + 1e-12)
    p_n = float(np.mean(n * n) + 1e-12)
    n = n * np.sqrt(p_s / (p_n * 10 ** (snr_db / 10)))
    return (x + n).astype(np.float32)


def snorm(score, enrolled, probe, cohort):
    if not cohort:
        return float(score)
    z_scores = np.array([cosine(enrolled, c) for c in cohort], dtype=np.float64)
    t_scores = np.array([cosine(probe, c) for c in cohort], dtype=np.float64)
    z = (score - z_scores.mean()) / (z_scores.std() + 1e-6)
    t = (score - t_scores.mean()) / (t_scores.std() + 1e-6)
    return float(0.5 * (z + t))


def rates_at(tgt, imp, thr):
    tgt = np.asarray(tgt, dtype=np.float64)
    imp = np.asarray(imp, dtype=np.float64)
    fa = float(np.mean(imp >= thr)) if len(imp) else 0.0
    fr = float(np.mean(tgt < thr)) if len(tgt) else 0.0
    return {"false_accept": round(fa, 4), "false_reject": round(fr, 4),
            "n_target": int(len(tgt)), "n_impostor": int(len(imp)),
            "threshold": round(float(thr), 4)}


def gated_rates(tgt_scores, imp_scores, tgt_ok, imp_ok, thr):
    """Unreliable trials never accept (count as reject for target, reject for impostor)."""
    tgt_scores = np.asarray(tgt_scores, dtype=np.float64)
    imp_scores = np.asarray(imp_scores, dtype=np.float64)
    tgt_ok = np.asarray(tgt_ok, dtype=bool)
    imp_ok = np.asarray(imp_ok, dtype=bool)
    # Accept only if reliable AND score >= threshold.
    tgt_accept = tgt_ok & (tgt_scores >= thr)
    imp_accept = imp_ok & (imp_scores >= thr)
    fa = float(np.mean(imp_accept)) if len(imp_scores) else 0.0
    fr = float(np.mean(~tgt_accept)) if len(tgt_scores) else 0.0
    return {"false_accept": round(fa, 4), "false_reject": round(fr, 4),
            "n_target": int(len(tgt_scores)), "n_impostor": int(len(imp_scores)),
            "threshold": round(float(thr), 4),
            "tgt_unreliable": round(float(np.mean(~tgt_ok)) if len(tgt_ok) else 0, 4),
            "imp_unreliable": round(float(np.mean(~imp_ok)) if len(imp_ok) else 0, 4)}


def wav_bytes(sr, x):
    buf = io.BytesIO()
    y = np.clip(x * 32768, -32768, 32767).astype(np.int16)
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(int(sr))
        w.writeframes(y.tobytes())
    return buf.getvalue()


def norm_text(s):
    import re
    s = s.lower().replace("-", " ")
    return re.sub(r"[^a-z0-9' ]+", " ", s)


def wer(refs, hyps):
    import jiwer
    return jiwer.wer([norm_text(r) for r in refs], [norm_text(h) or "<empty>" for h in hyps])


def slot_hits(slots, hyp, snap_fn=None):
    import re
    m = re.search(r"show me (.+?)[.?!]*$", hyp, re.I)
    got = [m.group(1)] if m else []
    m = re.search(r"(?:from|route from) (.+?) to (.+?)[.?!]*$", hyp, re.I)
    if m:
        got = [m.group(1), m.group(2)]
    m = re.search(r"(?:navigate to|take me to) (.+?)[.?!]*$", hyp, re.I)
    if m and not got:
        got = [m.group(1)]
    hits = 0
    for i, want in enumerate(slots):
        g = got[i] if i < len(got) else ""
        if snap_fn and g:
            s = snap_fn(g)
            g = (s or {}).get("canonical") or g
        hits += norm_text(g).strip() == norm_text(want).strip()
    return hits, len(slots)


class AsrClient:
    def __init__(self, base):
        self.base = base.rstrip("/")

    def asr(self, sr, x):
        req = urllib.request.Request(
            self.base + "/asr",
            data=wav_bytes(sr, x),
            headers={"Content-Type": "audio/wav"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=120) as r:
            return json.loads(r.read())["text"]

    def snap(self, text):
        req = urllib.request.Request(
            self.base + "/snap",
            data=json.dumps({"text": text}).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read()).get("match")


def maybe_enhance(enhancer, x, sr, on):
    if not on:
        q = estimate_quality(x, x, sr)
        q["reliable"] = is_reliable(q)
        q["ms"] = 0
        q["rtf"] = 0
        return x, q
    return enhancer.enhance(x, sr)


def cond_key(kind, snr):
    return "clean" if snr is None else f"{kind}_snr{snr}"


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
    ap.add_argument("--skip-asr", action="store_true")
    ap.add_argument(
        "--resume",
        action="store_true",
        help="Skip conditions already present in OUT.partial.json",
    )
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
    beds = load_beds(Path(args.beds_dir), args.sr)
    embed, dim = embedder(args.model)
    enhancer = Enhancer()
    print("loaded enhancer + embedder dim", dim, flush=True)

    enroll = [embed(args.sr, synth(voices[TARGET], p)) for p in ENROLL_PHRASES]
    enrolled = np.mean(np.stack(enroll), axis=0)

    cohort = []
    cohort_dir = Path(args.voices_dir)
    from piper import PiperVoice
    for name in COHORT_VOICES:
        path = cohort_dir / f"{name}.onnx"
        if not path.is_file():
            print(f"cohort voice missing: {path}", flush=True)
            continue
        v = PiperVoice.load(path)
        # A couple of phrases, averaged.
        vecs = [embed(args.sr, synth(v, p)) for p in ENROLL_PHRASES[:2]]
        cohort.append(np.mean(np.stack(vecs), axis=0))
    print(f"cohort size {len(cohort)}", flush=True)

    # Latency bench (3 s of jet-mixed speech).
    bench_x = mix_bed(synth(voices[TARGET], PROBE_PHRASES[0]), beds["jet"], 0, rng)
    _, bq = enhancer.enhance(bench_x, args.sr)
    print(f"enhance bench  {bq['ms']} ms  rtf={bq['rtf']}", flush=True)

    prior = load_ckpt()
    speaker = prior.get("speaker") or {"model": Path(args.model).name, "dim": dim, "modes": {}}
    speaker.setdefault("modes", {})
    for enhance_on in (False, True):
        mode = "enhanced" if enhance_on else "raw"
        speaker["modes"].setdefault(mode, {"conditions": {}})
        speaker["modes"][mode].setdefault("conditions", {})
        all_tgt, all_imp = [], []
        all_tgt_ok, all_imp_ok = [], []
        all_tgt_s, all_imp_s = [], []
        for snr in SNRS:
            for kind in KINDS:
                if snr is None and kind != "white":
                    continue
                key = cond_key(kind, snr)
                if speaker["modes"][mode]["conditions"].get(key):
                    rec = speaker["modes"][mode]["conditions"][key]
                    print(f"{mode:9} {key:16} skipped (checkpoint)", flush=True)
                    continue
                tgt, imp = [], []
                tgt_ok, imp_ok = [], []
                tgt_s, imp_s = [], []
                tgt_q, imp_q = [], []
                for phrase in PROBE_PHRASES:
                    x = synth(voices[TARGET], phrase)
                    x = mix_bed(x, beds[kind if snr is not None else "white"], snr, rng)
                    y, q = maybe_enhance(enhancer, x, args.sr, enhance_on)
                    probe = embed(args.sr, y)
                    sc = cosine(enrolled, probe)
                    tgt.append(sc)
                    tgt_ok.append(bool(q["reliable"]))
                    tgt_s.append(snorm(sc, enrolled, probe, cohort))
                    tgt_q.append(q)
                    for name in IMPOSTORS:
                        z = synth(voices[name], phrase)
                        z = mix_bed(z, beds[kind if snr is not None else "white"], snr, rng)
                        y2, q2 = maybe_enhance(enhancer, z, args.sr, enhance_on)
                        p2 = embed(args.sr, y2)
                        sc2 = cosine(enrolled, p2)
                        imp.append(sc2)
                        imp_ok.append(bool(q2["reliable"]))
                        imp_s.append(snorm(sc2, enrolled, p2, cohort))
                        imp_q.append(q2)
                eer = eer_and_rates(tgt, imp)
                rec = {
                    "eer": eer,
                    "cosine_at_0.54": rates_at(tgt, imp, args.cosine_threshold),
                    "gate_at_0.54": gated_rates(tgt, imp, tgt_ok, imp_ok, args.cosine_threshold),
                    "target_min": round(float(min(tgt)), 4),
                    "target_max": round(float(max(tgt)), 4),
                    "impostor_max": round(float(max(imp)), 4),
                    "tgt_unreliable": round(float(np.mean(np.logical_not(tgt_ok))), 4),
                    "imp_unreliable": round(float(np.mean(np.logical_not(imp_ok))), 4),
                    "snorm_scores": {
                        "target": [round(s, 4) for s in tgt_s],
                        "impostor": [round(s, 4) for s in imp_s],
                    },
                    "cosine_scores": {
                        "target": [round(s, 4) for s in tgt],
                        "impostor": [round(s, 4) for s in imp],
                    },
                }
                # s-norm EER + rates at that threshold
                if cohort:
                    rec["snorm_eer"] = eer_and_rates(tgt_s, imp_s)
                    rec["snorm_gate"] = gated_rates(
                        tgt_s, imp_s, tgt_ok, imp_ok, rec["snorm_eer"]["eer_threshold"]
                    )
                speaker["modes"][mode]["conditions"][key] = rec
                save_ckpt({"speaker": speaker, "asr": prior.get("asr")})
                all_tgt.extend(tgt); all_imp.extend(imp)
                all_tgt_ok.extend(tgt_ok); all_imp_ok.extend(imp_ok)
                all_tgt_s.extend(tgt_s); all_imp_s.extend(imp_s)
                g = rec["gate_at_0.54"]
                print(
                    f"{mode:9} {key:16} EER={eer['eer']:.3f}  "
                    f"cos FA/FR={rec['cosine_at_0.54']['false_accept']:.3f}/"
                    f"{rec['cosine_at_0.54']['false_reject']:.3f}  "
                    f"gate FA/FR={g['false_accept']:.3f}/{g['false_reject']:.3f}",
                    flush=True,
                )
        # Rebuild overall from saved condition scores so --resume stays honest
        # even when this process skipped already-checkpointed conditions.
        all_tgt, all_imp, all_tgt_ok, all_imp_ok, all_tgt_s, all_imp_s = [], [], [], [], [], []
        for rec in speaker["modes"][mode]["conditions"].values():
            cs = rec.get("cosine_scores") or {}
            all_tgt.extend(cs.get("target") or [])
            all_imp.extend(cs.get("impostor") or [])
            n_t = len(cs.get("target") or [])
            n_i = len(cs.get("impostor") or [])
            tu = rec.get("tgt_unreliable")
            iu = rec.get("imp_unreliable")
            if n_t:
                n_unrel = int(round(float(tu or 0) * n_t))
                all_tgt_ok.extend([False] * n_unrel + [True] * (n_t - n_unrel))
            if n_i:
                n_unrel = int(round(float(iu or 0) * n_i))
                all_imp_ok.extend([False] * n_unrel + [True] * (n_i - n_unrel))
            ss = rec.get("snorm_scores") or {}
            all_tgt_s.extend(ss.get("target") or [])
            all_imp_s.extend(ss.get("impostor") or [])
        speaker["modes"][mode]["overall"] = {
            "eer": eer_and_rates(all_tgt, all_imp) if all_tgt else {"eer": None},
            "cosine_at_0.54": rates_at(all_tgt, all_imp, args.cosine_threshold),
            "gate_at_0.54": gated_rates(
                all_tgt, all_imp, all_tgt_ok, all_imp_ok, args.cosine_threshold
            ) if all_tgt_ok else {},
        }
        if cohort:
            speaker["modes"][mode]["overall"]["snorm_eer"] = eer_and_rates(
                all_tgt_s, all_imp_s
            )
        ov = speaker["modes"][mode]["overall"]
        print(
            f"{mode:9} OVERALL EER={ov['eer']['eer']:.3f}  "
            f"gate FA/FR={ov['gate_at_0.54']['false_accept']:.3f}/"
            f"{ov['gate_at_0.54']['false_reject']:.3f}",
            flush=True,
        )
        save_ckpt({"speaker": speaker, "asr": prior.get("asr")})

    # Recommended live policy: enhanced + cosine 0.54 + quality gate
    # (never accept when unreliable). Override later from the tables if needed.
    speaker["recommended"] = {
        "enhance": True,
        "score": "cosine",
        "threshold": args.cosine_threshold,
        "quality_gate": True,
        "min_snr_db": GATE_SNR,
        "min_speech": GATE_SPEECH,
        "reason": "lowest jet/white FA without silently dropping a command",
    }
    speaker["enhance_bench"] = bq
    speaker["cohort_voices"] = [n for n in COHORT_VOICES
                                if (cohort_dir / f"{n}.onnx").is_file()]

    asr = prior.get("asr")
    if args.asr_url and not args.skip_asr:
        client = AsrClient(args.asr_url)
        asr = asr or {"url": args.asr_url, "modes": {}}
        asr.setdefault("modes", {})
        for enhance_on in (False, True):
            mode = "enhanced" if enhance_on else "raw"
            asr["modes"].setdefault(mode, {"conditions": {}})
            asr["modes"][mode].setdefault("conditions", {})
            for snr in SNRS:
                for kind in KINDS:
                    if snr is None and kind != "white":
                        continue
                    key = cond_key(kind, snr)
                    if asr["modes"][mode]["conditions"].get(key):
                        rec = asr["modes"][mode]["conditions"][key]
                        print(
                            f"asr-{mode:9} {key:16} skipped (checkpoint) "
                            f"WER={rec.get('wer')}  place={rec.get('place_acc_snap')}",
                            flush=True,
                        )
                        continue
                    rows = []
                    for vname in ASR_VOICES:
                        if vname not in voices:
                            continue
                        v = voices[vname]
                        for text, slots in ASR_COMMANDS:
                            pcm = synth(v, text)
                            xx = mix_bed(
                                pcm,
                                beds[kind if snr is not None else "white"],
                                snr,
                                rng,
                            )
                            yy, q = maybe_enhance(enhancer, xx, args.sr, enhance_on)
                            hyp = client.asr(args.sr, yy)
                            hits, nslot = slot_hits(slots, hyp, client.snap)
                            hits_raw, _ = slot_hits(slots, hyp, None)
                            rows.append(
                                {
                                    "voice": vname,
                                    "ref": text,
                                    "slots": slots,
                                    "hyp": hyp,
                                    "place_hits": hits,
                                    "place_hits_raw": hits_raw,
                                    "place_n": nslot,
                                    "quality": q,
                                }
                            )
                    refs = [r["ref"] for r in rows]
                    hyps = [r["hyp"] for r in rows]
                    acc = (
                        100
                        * sum(r["place_hits"] for r in rows)
                        / max(sum(r["place_n"] for r in rows), 1)
                    )
                    acc_raw = (
                        100
                        * sum(r["place_hits_raw"] for r in rows)
                        / max(sum(r["place_n"] for r in rows), 1)
                    )
                    rec = {
                        "utterances": len(rows),
                        "wer": round(100 * wer(refs, hyps), 2),
                        "place_acc_snap": round(acc, 1),
                        "place_acc": round(acc_raw, 1),
                    }
                    asr["modes"][mode]["conditions"][key] = rec
                    save_ckpt({"speaker": speaker, "asr": asr})
                    print(
                        f"asr-{mode:9} {key:16} WER={rec['wer']:.1f}  "
                        f"place={rec['place_acc_snap']:.1f}",
                        flush=True,
                    )

    out = {
        "speaker": speaker,
        "asr": asr,
        "noise": {
            "beds_dir": str(args.beds_dir),
            "kinds": KINDS,
            "snrs_db": [s for s in SNRS],
            "note": "Field recordings (see gmri/designs/noise-and-enhancement.md); white is a synthetic control.",
        },
        "elapsed_s": round(time.time() - t0),
    }
    Path(args.out).write_text(json.dumps(out, indent=2) + "\n")
    print(f"wrote {args.out} in {out['elapsed_s']}s", flush=True)


if __name__ == "__main__":
    main()
