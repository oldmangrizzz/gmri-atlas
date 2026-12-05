#!/usr/bin/env python3
"""Honest ASR evaluation for GEV (Parakeet TDT 0.6B v3 int8 via sherpa-onnx).

Set A, real accented speech: Speech Accent Archive (Weinberger & Kelley, GMU,
CC BY-NC-SA 4.0), the read "Please call Stella" paragraph. Groups: every
Texas-born native-English speaker in the archive, 20 other-Southern-US, 20
"standard" (California / Upper Midwest / New England), seeded sample.
Caveat: read paragraph, not commands; reading slips count as errors.

Decoders compared: greedy, modified beam search (no hotwords), beam + DFW
hotwords at score 1.5 and 3.0. Beam vs greedy isolates the decoder effect from
the hotword effect.

Set B, in-domain commands: DFW command sentences with gazetteer place names,
spoken by stock Piper voices (synthetic, NOT accented), clean and with white
noise at 5 dB and 0 dB SNR. Measures place-name accuracy: raw, + hotwords,
+ hotwords + gazetteer snap.

Usage: eval_asr.py MODEL_DIR SAA_DIR VOICES_DIR GAZETTEER HOTWORDS OUT.json
"""
import json, random, re, sys, time, wave
from pathlib import Path
import numpy as np
import jiwer

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "voice"))
from asr_service import build_beam, build_recognizers, transcribe  # noqa: E402
from gazetteer_snap import Gazetteer  # noqa: E402

STELLA = ("Please call Stella. Ask her to bring these things with her from the store: Six spoons of fresh snow "
          "peas, five thick slabs of blue cheese, and maybe a snack for her brother Bob. We also need a small "
          "plastic snake and a big toy frog for the kids. She can scoop these things into three red bags, and we "
          "will go meet her Wednesday at the train station.")
NUM = {"1": "one", "2": "two", "3": "three", "4": "four", "5": "five", "6": "six", "7": "seven", "8": "eight", "9": "nine", "10": "ten"}


def norm(s):
    s = s.lower().replace("-", " ")
    s = re.sub(r"[^a-z0-9' ]+", " ", s)
    s = " ".join(NUM.get(w, w) for w in s.split())
    return s


def wer(refs, hyps):
    return jiwer.wer([norm(r) for r in refs], [norm(h) or "<empty>" for h in hyps])


def load_wav(p):
    with wave.open(str(p)) as w:
        return w.getframerate(), np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(np.float32) / 32768


def add_noise(x, snr_db, rng):
    p = np.mean(x ** 2) + 1e-12
    n = rng.standard_normal(len(x)).astype(np.float32) * np.sqrt(p / (10 ** (snr_db / 10)))
    return np.clip(x + n, -1, 1).astype(np.float32)


def main(model_dir, saa_dir, voices_dir, gaz_path, hot_path, out_path):
    model_dir, saa_dir, voices_dir = Path(model_dir), Path(saa_dir), Path(voices_dir)
    t0 = time.time()
    plain, b15 = build_recognizers(model_dir, hot_path, 1.5, 6)
    _, b30 = build_recognizers(model_dir, hot_path, 3.0, 6)
    recs = {"plain": plain, "beam": build_beam(model_dir, 6), "hot1.5": b15, "hot3.0": b30}
    res = {"model": "parakeet-tdt-0.6b-v3-int8 (sherpa-onnx)", "hotwords": sum(1 for _ in open(hot_path))}

    # ---- Set A: Speech Accent Archive
    sel = json.load(open(saa_dir / "selection.json"))
    rows = []
    for g, items in sel.items():
        for it in items:
            sr, x = load_wav(saa_dir / "wav" / f"{it['id']}.wav")
            row = {"group": g, **it}
            for k, r in recs.items():
                row[k] = transcribe(r, sr, x)
            rows.append(row)
    a = {}
    for g in sel:
        gr = [r for r in rows if r["group"] == g]
        a[g] = {"n": len(gr), **{k: round(100 * wer([STELLA] * len(gr), [r[k] for r in gr]), 2) for k in recs},
                "per_speaker_plain": {r["id"]: round(100 * wer([STELLA], [r["plain"]]), 1) for r in gr}}
    res["saa"] = a
    res["saa_rows"] = rows

    # ---- Set B: synthetic in-domain DFW commands
    from piper import PiperVoice
    gaz = Gazetteer(gaz_path)
    entries = json.load(open(gaz_path))["entries"]
    rnd = random.Random(7)
    pool = [e for e in entries if e["kind"] in ("place:city", "place:town", "place:village", "place:hamlet", "place:suburb", "place:quarter")
            or (e["kind"].startswith("landmark:") and e["w"] >= 6)]
    places = ["Haslet", "Burleson", "Sundance Square"] + [e["name"] for e in rnd.sample(pool, 27)]
    cmds = []
    for i, p in enumerate(places):
        if i % 2 == 0:
            cmds.append((f"Hey GEV, show me {p}.", [p]))
        else:
            q = places[(i + 7) % len(places)]
            cmds.append((f"Route from {p} to {q}.", [p, q]))
    voices = sorted(voices_dir.glob("en_US-*-medium.onnx"))
    rng = np.random.default_rng(3)
    brow = []
    for vp in voices:
        v = PiperVoice.load(str(vp))
        for text, slots in cmds:
            pcm = np.frombuffer(b"".join(c.audio_int16_bytes for c in v.synthesize(text)), np.int16).astype(np.float32) / 32768
            for cond, xx in (("clean", pcm), ("snr5", add_noise(pcm, 5, rng)), ("snr0", add_noise(pcm, 0, rng))):
                row = {"voice": vp.stem, "cond": cond, "ref": text, "slots": slots}
                for k in ("plain", "beam", "hot1.5"):
                    row[k] = transcribe(recs[k], v.config.sample_rate, xx)
                brow.append(row)

    def slot_hits(row, key, snap):
        hyp = row[key]
        m = re.search(r"show me (.+?)[.?!]*$", hyp, re.I)
        got = [m.group(1)] if m else []
        m = re.search(r"from (.+?) to (.+?)[.?!]*$", hyp, re.I)
        if m:
            got = [m.group(1), m.group(2)]
        hits = 0
        for i, want in enumerate(row["slots"]):
            g = got[i] if i < len(got) else ""
            if snap and g:
                s = gaz.snap(g)
                g = s["canonical"] if s else g
            hits += norm(g).strip() == norm(want).strip()
        return hits, len(row["slots"])

    b = {}
    for cond in ("clean", "snr5", "snr0"):
        cr = [r for r in brow if r["cond"] == cond]
        out = {"utterances": len(cr)}
        for k in ("plain", "beam", "hot1.5"):
            out[f"wer_{k}"] = round(100 * wer([r["ref"] for r in cr], [r[k] for r in cr]), 2)
        for label, key, snap in (("greedy", "plain", False), ("beam", "beam", False), ("beam+hotwords", "hot1.5", False),
                                 ("beam+hotwords+snap", "hot1.5", True), ("greedy+snap", "plain", True), ("beam+snap", "beam", True)):
            h = [slot_hits(r, key, snap) for r in cr]
            out[f"place_acc_{label}"] = round(100 * sum(x for x, _ in h) / sum(n for _, n in h), 1)
        b[cond] = out
    res["dfw_synthetic"] = {"voices": [v.stem for v in voices], "places": places, **b}
    res["dfw_rows"] = brow
    res["elapsed_s"] = round(time.time() - t0)
    json.dump(res, open(out_path, "w"), indent=1)
    print(json.dumps({"saa": {g: {k: v for k, v in d.items() if k != "per_speaker_plain"} for g, d in a.items()},
                      "dfw_synthetic": b}, indent=1))


if __name__ == "__main__":
    main(*sys.argv[1:7])
