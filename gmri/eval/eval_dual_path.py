#!/usr/bin/env python3
"""Dual-path listening eval: DFN3 for attribution only; Voz/ASR stays raw.

Builds raw + enhanced embeddings once, then scores enrollment/fusion/s-norm
combos offline. A second pass measures ASR on raw audio vs a gentle
spectral gate (never DFN3). Run on the box, not against live staging ASR.

  PYTHONUNBUFFERED=1 python3 eval_dual_path.py \
    --model MODEL.onnx --voices-dir DIR --beds-dir DIR \
    --out-dir DIR [--asr {none,sherpa,http}] [--asr-url URL]
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import time
import wave
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "voice"))
sys.path.insert(0, str(HERE.parent / "eval"))

from attribution import (  # noqa: E402
    AUG_KINDS,
    AUG_SNRS,
    apply_snorm,
    build_enrollment,
    cosine,
    mean_embeddings,
    score_against,
)
from enhance import Enhancer, estimate_input_snr, gentle_spectral_gate  # noqa: E402
from eval_noise import (  # noqa: E402
    ASR_COMMANDS,
    ASR_VOICES,
    COHORT_VOICES,
    KINDS,
    SNRS,
    AsrClient,
    cond_key,
    load_beds,
    load_wav,
    mix_bed,
    slot_hits,
    wav_bytes,
    wer,
)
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


def rates_at(tgt, imp, thr):
    tgt = np.asarray(tgt, dtype=np.float64)
    imp = np.asarray(imp, dtype=np.float64)
    fa = float(np.mean(imp >= thr)) if len(imp) else 0.0
    fr = float(np.mean(tgt < thr)) if len(tgt) else 0.0
    return {
        "false_accept": round(fa, 4),
        "false_reject": round(fr, 4),
        "n_target": int(len(tgt)),
        "n_impostor": int(len(imp)),
        "threshold": round(float(thr), 4),
    }


def wav_cache_key(*parts):
    h = hashlib.sha1()
    for p in parts:
        h.update(str(p).encode())
        h.update(b"\0")
    return h.hexdigest()[:16]


class SherpaAsr:
    """Local Parakeet TDT 0.6B v3 via sherpa-onnx (same family as Voz)."""

    def __init__(self, model_dir, tokens=None, num_threads=4):
        import sherpa_onnx

        model_dir = Path(model_dir)
        tokens = tokens or (model_dir / "tokens.txt")
        self.rec = sherpa_onnx.OfflineRecognizer.from_transducer(
            encoder=str(model_dir / "encoder.int8.onnx"),
            decoder=str(model_dir / "decoder.int8.onnx"),
            joiner=str(model_dir / "joiner.int8.onnx"),
            tokens=str(tokens),
            num_threads=int(num_threads),
            provider="cpu",
            model_type="nemo_transducer",
        )
        self.snap_fn = None

    def asr(self, sr, x):
        stream = self.rec.create_stream()
        stream.accept_waveform(sr, np.asarray(x, dtype=np.float32))
        self.rec.decode_stream(stream)
        return (stream.result.text or "").strip()

    def snap(self, text):
        if not self.snap_fn:
            return None
        return self.snap_fn(text)


def load_snapper():
    try:
        from gazetteer_snap import Gazetteer

        gaz_path = HERE.parent / "data" / "dfw-gazetteer-core.json"
        gaz = Gazetteer(gaz_path)

        def snap(text):
            hit = gaz.snap(text)
            if not hit:
                return None
            if isinstance(hit, dict):
                return hit
            return {"canonical": getattr(hit, "canonical", None) or str(hit)}

        return snap
    except Exception as exc:
        print("snapper unavailable:", exc, flush=True)
        return None


def save_json(path, obj):
    path = Path(path)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(obj, indent=2) + "\n")
    tmp.replace(path)


# Fusion / enrollment combos to score after embeddings are cached.
STRATEGIES = [
    # (name, enroll_print, fuse_method, w_enh, use_snorm)
    ("baseline_raw", "clean_raw", "raw", 0.0, False),
    ("baseline_enh", "clean_enh", "enh", 1.0, False),
    ("fusion_mean_clean", "clean_enh", "mean", 0.5, False),
    ("fusion_w70_clean", "clean_enh", "weighted", 0.7, False),
    ("fusion_w70_clean_rawenroll", "clean_raw", "weighted", 0.7, False),
    ("aug_enh", "aug_enh", "enh", 1.0, False),
    ("aug_all_enh", "aug_all", "enh", 1.0, False),
    ("aug_enh_w70", "aug_enh", "weighted", 0.7, False),
    ("aug_all_w70", "aug_all", "weighted", 0.7, False),
    ("aug_enh_mean", "aug_enh", "mean", 0.5, False),
    ("aug_enh_snorm", "aug_enh", "enh", 1.0, True),
    ("aug_enh_w70_snorm", "aug_enh", "weighted", 0.7, True),
    ("aug_all_w70_snorm", "aug_all", "weighted", 0.7, True),
    ("fusion_w70_clean_snorm", "clean_enh", "weighted", 0.7, True),
    ("baseline_enh_snorm", "clean_enh", "enh", 1.0, True),
]


def jet_white_keys():
    keys = ["clean"]
    for snr in (5, 0, -5, -10):
        for kind in ("jet", "white"):
            keys.append(f"{kind}_snr{snr}")
    return keys


def pick_threshold(by_cond, fa_cap=0.03, baseline_fa=None):
    """Global threshold: keep jet/white FA at or under cap, minimize FR.

    Sweeps candidate thresholds from the pooled score lists.
    """
    keys = jet_white_keys()
    # exclude clean from the FA cap pool? Include jet/white only for cap;
    # still report clean. FA cap applies to pooled jet+white (all SNRs).
    pool_t, pool_i = [], []
    for k in keys:
        if k == "clean":
            continue
        rec = by_cond.get(k) or {}
        pool_t.extend(rec.get("target") or [])
        pool_i.extend(rec.get("impostor") or [])
    if not pool_t or not pool_i:
        return None
    cap = float(fa_cap)
    if baseline_fa is not None:
        cap = max(cap, float(baseline_fa))
    candidates = sorted(set(np.round(np.linspace(-2, 2, 401), 4)))
    # also include score values
    candidates = sorted(set(list(candidates) + [round(s, 4) for s in pool_t + pool_i]))
    best = None
    for thr in candidates:
        fa = float(np.mean(np.asarray(pool_i) >= thr))
        fr = float(np.mean(np.asarray(pool_t) < thr))
        if fa > cap + 1e-12:
            continue
        cand = {"threshold": float(thr), "jet_white_fa": fa, "jet_white_fr": fr}
        if best is None or (fr, fa, -thr) < (best["jet_white_fr"], best["jet_white_fa"], -best["threshold"]):
            best = cand
    return best


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--voices-dir", required=True)
    ap.add_argument("--beds-dir", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--sr", type=int, default=16000)
    ap.add_argument("--seed", type=int, default=3)
    ap.add_argument("--skip-speaker", action="store_true")
    ap.add_argument("--asr", choices=("none", "sherpa", "http"), default="none")
    ap.add_argument("--asr-url", default="")
    ap.add_argument("--asr-model-dir", default="")
    ap.add_argument("--cosine-threshold", type=float, default=0.54)
    ap.add_argument("--fa-cap", type=float, default=0.03)
    args = ap.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    cache_path = out_dir / "embedding-cache.npz"
    t0 = time.time()
    rng = np.random.default_rng(args.seed)

    voices = load_voices(Path(args.voices_dir))
    # cohort voices are optional extras in the same dir
    from piper import PiperVoice

    cohort_voices = {}
    for name in COHORT_VOICES:
        path = Path(args.voices_dir) / f"{name}.onnx"
        if path.is_file():
            cohort_voices[name] = PiperVoice.load(path)
    beds = load_beds(Path(args.beds_dir), args.sr)
    embed, dim = embedder(args.model)
    print("loading enhancer…", flush=True)
    enhancer = Enhancer()
    print("dim", dim, "cohort voices", list(cohort_voices), flush=True)

    def enhance(x, sr):
        return enhancer.enhance(x, sr)

    # ---- enrollment from quiet target speech ----
    enroll_clips = [synth(voices[TARGET], p) for p in ENROLL_PHRASES]
    members, prints = build_enrollment(
        enroll_clips,
        embed_fn=embed,
        enhance_fn=enhance,
        beds=beds,
        sr=args.sr,
        rng=np.random.default_rng(args.seed + 17),
        aug_kinds=AUG_KINDS,
        aug_snrs=AUG_SNRS,
    )
    print(
        "enrollment members",
        len(members),
        "prints",
        {k: int(v.size) for k, v in prints.items()},
        flush=True,
    )

    # cohort embeddings (clean, enhanced when possible)
    cohort = []
    for name, v in cohort_voices.items():
        clips = [synth(v, p) for p in ENROLL_PHRASES[:2]]
        vecs = []
        for c in clips:
            y, _q = enhance(c, args.sr)
            vecs.append(embed(args.sr, y))
        cohort.append(mean_embeddings(vecs))
    print("cohort size", len(cohort), flush=True)
    save_json(
        out_dir / "cohort-embeddings.json",
        {
            "voices": list(cohort_voices),
            "dim": dim,
            "embeddings": [[round(float(x), 6) for x in c] for c in cohort],
        },
    )

    # ---- probe embeddings (cached) ----
    # Structure: trials[key][speaker][i] = {raw, enh}
    # speakers: target + impostor names
    trials_path = out_dir / "trials.json"
    # Keep embeddings in npz-friendly dict
    cache = {}
    if cache_path.is_file():
        raw = np.load(cache_path, allow_pickle=True)
        cache = {k: raw[k] for k in raw.files}
        print("resumed embedding cache", len(cache), "arrays", flush=True)

    def cache_get(key):
        return cache.get(key)

    def cache_put(key, raw_e, enh_e):
        cache[key + "/raw"] = np.asarray(raw_e, dtype=np.float32)
        cache[key + "/enh"] = np.asarray(enh_e, dtype=np.float32)

    speakers = [TARGET, *IMPOSTORS]
    n_done = 0
    n_total = 0
    for snr in SNRS:
        for kind in KINDS:
            if snr is None and kind != "white":
                continue
            for spk in speakers:
                n_total += len(PROBE_PHRASES)

    for snr in SNRS:
        for kind in KINDS:
            if snr is None and kind != "white":
                continue
            key = cond_key(kind, snr)
            for spk in speakers:
                voice = voices[spk]
                for i, phrase in enumerate(PROBE_PHRASES):
                    ck = f"{key}|{spk}|{i}"
                    if cache_get(ck + "/raw") is not None and cache_get(ck + "/enh") is not None:
                        n_done += 1
                        continue
                    x = synth(voice, phrase)
                    x = mix_bed(
                        x,
                        beds[kind if snr is not None else "white"],
                        snr,
                        rng,
                    )
                    raw_e = embed(args.sr, x)
                    y, _q = enhance(x, args.sr)
                    enh_e = embed(args.sr, y)
                    cache_put(ck, raw_e, enh_e)
                    n_done += 1
                    if n_done % 25 == 0:
                        np.savez(cache_path, **cache)
                        print(
                            f"embed {n_done}/{n_total}  last={ck}",
                            flush=True,
                        )
    np.savez(cache_path, **cache)
    print(f"embeddings ready {n_done}/{n_total}", flush=True)

    # ---- score every strategy ----
    speaker_out = {
        "dim": dim,
        "model": Path(args.model).name,
        "threshold_default": args.cosine_threshold,
        "fa_cap": args.fa_cap,
        "strategies": {},
        "enrollment": {k: [round(float(x), 5) for x in v] for k, v in prints.items()},
        "n_enroll_members": len(members),
        "cohort_voices": list(cohort_voices),
    }

    def collect_scores(print_name, method, w_enh, use_snorm):
        enrolled = prints[print_name]
        by_cond = {}
        for snr in SNRS:
            for kind in KINDS:
                if snr is None and kind != "white":
                    continue
                key = cond_key(kind, snr)
                tgt, imp = [], []
                for i, _phrase in enumerate(PROBE_PHRASES):
                    def vecs(spk):
                        ck = f"{key}|{spk}|{i}"
                        return cache[ck + "/raw"], cache[ck + "/enh"]

                    pr, pe = vecs(TARGET)
                    s_raw, s_enh, fused = score_against(
                        enrolled, pr, pe, method=method, w_enh=w_enh
                    )
                    probe_for_norm = pe if pe is not None else pr
                    sc = apply_snorm(
                        fused, enrolled, probe_for_norm, cohort, enabled=use_snorm
                    )
                    tgt.append(sc)
                    for name in IMPOSTORS:
                        pr2, pe2 = vecs(name)
                        s_raw, s_enh, fused = score_against(
                            enrolled, pr2, pe2, method=method, w_enh=w_enh
                        )
                        probe_for_norm = pe2 if pe2 is not None else pr2
                        sc2 = apply_snorm(
                            fused, enrolled, probe_for_norm, cohort, enabled=use_snorm
                        )
                        imp.append(sc2)
                by_cond[key] = {
                    "target": [float(s) for s in tgt],
                    "impostor": [float(s) for s in imp],
                }
        return by_cond

    # baseline FA at cosine 0.54 on enhanced clean-enroll (for cap)
    base = collect_scores("clean_enh", "enh", 1.0, False)
    base_jw_imp, base_jw_tgt = [], []
    for k in jet_white_keys():
        if k == "clean":
            continue
        base_jw_imp.extend(base[k]["impostor"])
        base_jw_tgt.extend(base[k]["target"])
    baseline_fa = float(np.mean(np.asarray(base_jw_imp) >= args.cosine_threshold))
    baseline_fr = float(np.mean(np.asarray(base_jw_tgt) < args.cosine_threshold))
    speaker_out["baseline_enh_at_0.54"] = {
        "jet_white_fa": round(baseline_fa, 4),
        "jet_white_fr": round(baseline_fr, 4),
    }
    print(
        f"baseline enh@0.54 jet/white FA={baseline_fa:.3f} FR={baseline_fr:.3f}",
        flush=True,
    )

    for name, print_name, method, w_enh, use_snorm in STRATEGIES:
        by_cond = collect_scores(print_name, method, w_enh, use_snorm)
        # rates at 0.54 (only meaningful for cosine, not s-norm)
        conds = {}
        all_t, all_i = [], []
        for key, rec in by_cond.items():
            tgt, imp = rec["target"], rec["impostor"]
            all_t.extend(tgt)
            all_i.extend(imp)
            entry = {
                "eer": eer_and_rates(tgt, imp),
                "at_0.54": rates_at(tgt, imp, args.cosine_threshold),
            }
            conds[key] = entry
        picked = pick_threshold(
            by_cond,
            fa_cap=args.fa_cap,
            baseline_fa=max(baseline_fa, args.fa_cap),
        )
        # also rates at picked threshold
        if picked:
            for key, rec in by_cond.items():
                conds[key]["at_picked"] = rates_at(
                    rec["target"], rec["impostor"], picked["threshold"]
                )
        overall = {
            "eer": eer_and_rates(all_t, all_i) if all_t else {},
            "at_0.54": rates_at(all_t, all_i, args.cosine_threshold) if all_t else {},
        }
        if picked:
            overall["at_picked"] = rates_at(all_t, all_i, picked["threshold"])
            overall["picked"] = {
                k: (round(v, 4) if isinstance(v, float) else v)
                for k, v in picked.items()
            }
        speaker_out["strategies"][name] = {
            "enroll": print_name,
            "fusion": method,
            "w_enh": w_enh,
            "snorm": use_snorm,
            "conditions": {
                k: {
                    "eer": v["eer"],
                    "at_0.54": v["at_0.54"],
                    **({"at_picked": v["at_picked"]} if "at_picked" in v else {}),
                }
                for k, v in conds.items()
            },
            "overall": overall,
        }
        jw = picked or {}
        print(
            f"{name:28} EER={overall['eer'].get('eer')}  "
            f"picked thr={jw.get('threshold')}  "
            f"jw FA/FR={jw.get('jet_white_fa')}/{jw.get('jet_white_fr')}",
            flush=True,
        )

    # pick a winner: lowest jet/white FR among strategies with a valid pick,
    # tie-break on clean FR at that threshold, then overall EER.
    def clean_fr(strat):
        rec = (strat.get("conditions") or {}).get("clean") or {}
        ap = rec.get("at_picked") or rec.get("at_0.54") or {}
        return float(ap.get("false_reject") or 1)

    def clean_fa(strat):
        rec = (strat.get("conditions") or {}).get("clean") or {}
        ap = rec.get("at_picked") or rec.get("at_0.54") or {}
        return float(ap.get("false_accept") or 1)

    ranked = []
    for name, strat in speaker_out["strategies"].items():
        pk = (strat.get("overall") or {}).get("picked")
        if not pk:
            continue
        ranked.append(
            (
                float(pk["jet_white_fr"]),
                float(pk["jet_white_fa"]),
                clean_fr(strat),
                clean_fa(strat),
                float((strat["overall"].get("eer") or {}).get("eer") or 1),
                name,
            )
        )
    ranked.sort()
    winner = ranked[0][-1] if ranked else "baseline_enh"
    speaker_out["recommended"] = {
        "strategy": winner,
        **{
            k: speaker_out["strategies"][winner][k]
            for k in ("enroll", "fusion", "w_enh", "snorm")
        },
        "threshold": (speaker_out["strategies"][winner]["overall"].get("picked") or {}).get(
            "threshold", args.cosine_threshold
        ),
        "jet_white": speaker_out["strategies"][winner]["overall"].get("picked"),
        "ranking": [
            {"name": n, "jw_fr": fr, "jw_fa": fa, "clean_fr": cfr, "clean_fa": cfa, "eer": eer}
            for fr, fa, cfr, cfa, eer, n in ranked
        ],
    }
    print("recommended", json.dumps(speaker_out["recommended"], indent=2), flush=True)
    save_json(out_dir / "speaker-dual-path.json", speaker_out)

    # ---- ASR (raw vs gentle gate; never DFN3) ----
    asr_out = None
    if args.asr != "none":
        if args.asr == "http":
            client = AsrClient(args.asr_url)
        else:
            model_dir = args.asr_model_dir or os.environ.get(
                "GEV_PARAKEET_DIR",
                "/workspace/recon/voice-spike/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8",
            )
            client = SherpaAsr(model_dir)
            snap = load_snapper()
            if snap:
                # wrap to the match shape used by slot_hits
                def snap_fn(text):
                    hit = snap(text)
                    return hit

                client.snap_fn = snap
                client.snap = lambda text: snap_fn(text)

        gate_cfgs = [
            ("raw", None),
            ("gate_snr5_os1_fl15", dict(trigger_db=5.0, oversub=1.0, floor=0.15)),
            ("gate_snr3_os1_fl15", dict(trigger_db=3.0, oversub=1.0, floor=0.15)),
            ("gate_snr0_os1_fl15", dict(trigger_db=0.0, oversub=1.0, floor=0.15)),
            ("gate_snr5_os1.2_fl12", dict(trigger_db=5.0, oversub=1.2, floor=0.12)),
        ]
        asr_out = {"engine": args.asr, "modes": {}}
        asr_ckpt = out_dir / "asr-dual-path.partial.json"
        if asr_ckpt.is_file():
            try:
                asr_out = json.loads(asr_ckpt.read_text())
            except json.JSONDecodeError:
                pass
        for mode, cfg in gate_cfgs:
            asr_out.setdefault("modes", {}).setdefault(mode, {"conditions": {}, "cfg": cfg})
            # Same mixes for every mode so raw vs gate is a fair paired test.
            asr_rng = np.random.default_rng(args.seed)
            for snr in SNRS:
                for kind in KINDS:
                    if snr is None and kind != "white":
                        continue
                    key = cond_key(kind, snr)
                    if asr_out["modes"][mode]["conditions"].get(key):
                        rec = asr_out["modes"][mode]["conditions"][key]
                        print(
                            f"asr-{mode:20} {key:16} skipped WER={rec.get('wer')}",
                            flush=True,
                        )
                        continue
                    rows = []
                    applied = 0
                    for vname in ASR_VOICES:
                        if vname not in voices:
                            # load extra asr voices on demand
                            path = Path(args.voices_dir) / f"{vname}.onnx"
                            if not path.is_file():
                                continue
                            from piper import PiperVoice as _PV

                            voices[vname] = _PV.load(path)
                        v = voices[vname]
                        for text, slots in ASR_COMMANDS:
                            pcm = synth(v, text)
                            xx = mix_bed(
                                pcm,
                                beds[kind if snr is not None else "white"],
                                snr,
                                asr_rng,
                            )
                            if cfg is None:
                                yy, g = xx, {"applied": False, "snr_est": estimate_input_snr(xx, args.sr)}
                            else:
                                yy, g = gentle_spectral_gate(xx, args.sr, **cfg)
                            if g.get("applied"):
                                applied += 1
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
                                    "gate": g,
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
                        "wer": round(100 * wer(refs, hyps), 2) if rows else None,
                        "place_acc_snap": round(acc, 1),
                        "place_acc": round(acc_raw, 1),
                        "gate_applied": applied,
                        "hyps": [{"ref": r["ref"], "hyp": r["hyp"], "voice": r["voice"]} for r in rows],
                    }
                    asr_out["modes"][mode]["conditions"][key] = rec
                    save_json(asr_ckpt, asr_out)
                    print(
                        f"asr-{mode:20} {key:16} WER={rec['wer']}  "
                        f"place={rec['place_acc_snap']}  gate={applied}/{len(rows)}",
                        flush=True,
                    )
        save_json(out_dir / "asr-dual-path.json", asr_out)

    elapsed = round(time.time() - t0)
    save_json(
        out_dir / "summary.json",
        {
            "elapsed_s": elapsed,
            "recommended": speaker_out.get("recommended"),
            "baseline_enh_at_0.54": speaker_out.get("baseline_enh_at_0.54"),
        },
    )
    print(f"done in {elapsed}s  wrote {out_dir}", flush=True)


if __name__ == "__main__":
    main()
