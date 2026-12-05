#!/usr/bin/env python3
"""Rerun the same ASR benchmarks against the Voz service (HTTP).

Set A and Set B match gmri/eval/eval_asr.py (same Stella paragraph, same
Speech Accent Archive selection, same place-name pool seed 7, same noise seed 3).
Voz's JS SDK has no vocabulary biasing, so the columns are voz and voz+snap.
"""
import json, random, re, sys, time, wave, urllib.request
from pathlib import Path
import numpy as np
import jiwer

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "voice"))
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


def add_noise(x, snr_db, rng):
    p = np.mean(x ** 2) + 1e-12
    n = rng.standard_normal(len(x)).astype(np.float32) * np.sqrt(p / (10 ** (snr_db / 10)))
    return np.clip(x + n, -1, 1).astype(np.float32)


def pcm_wav(sr, x):
    import io
    buf = io.BytesIO()
    y = np.clip(x * 32768, -32768, 32767).astype(np.int16)
    with wave.open(buf, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr)
        w.writeframes(y.tobytes())
    return buf.getvalue()


def load_wav(p):
    with wave.open(str(p)) as w:
        return w.getframerate(), np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(np.float32) / 32768


class Client:
    def __init__(self, base):
        self.base = base.rstrip("/")

    def asr(self, sr, x):
        req = urllib.request.Request(
            self.base + "/asr", data=pcm_wav(sr, x),
            headers={"Content-Type": "audio/wav"}, method="POST")
        with urllib.request.urlopen(req, timeout=120) as r:
            return json.loads(r.read())["text"]

    def snap(self, text):
        req = urllib.request.Request(
            self.base + "/snap", data=json.dumps({"text": text}).encode(),
            headers={"Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read()).get("match")


def slot_hits(row, hyp, snap, gaz=None, client=None):
    m = re.search(r"show me (.+?)[.?!]*$", hyp, re.I)
    got = [m.group(1)] if m else []
    m = re.search(r"from (.+?) to (.+?)[.?!]*$", hyp, re.I)
    if m:
        got = [m.group(1), m.group(2)]
    hits = 0
    for i, want in enumerate(row["slots"]):
        g = got[i] if i < len(got) else ""
        if snap and g:
            s = (client.snap(g) if client else gaz.snap(g))
            g = s["canonical"] if s else g
        hits += norm(g).strip() == norm(want).strip()
    return hits, len(row["slots"])


def main(saa_dir, voices_dir, gaz_path, asr_url, out_path):
    saa_dir, voices_dir = Path(saa_dir), Path(voices_dir)
    t0 = time.time()
    client = Client(asr_url)
    gaz = Gazetteer(gaz_path)
    res = {"model": "voz (Desert Ant Labs, Parakeet TDT 0.6B v3 converted)", "asr_url": asr_url}

    sel = json.load(open(saa_dir / "selection.json"))
    rows = []
    for g, items in sel.items():
        for it in items:
            sr, x = load_wav(saa_dir / "wav" / f"{it['id']}.wav")
            row = {"group": g, **it, "voz": client.asr(sr, x)}
            rows.append(row)
    a = {}
    for g in sel:
        gr = [r for r in rows if r["group"] == g]
        a[g] = {"n": len(gr), "voz": round(100 * wer([STELLA] * len(gr), [r["voz"] for r in gr]), 2),
                "per_speaker": {r["id"]: round(100 * wer([STELLA], [r["voz"]]), 1) for r in gr}}
    res["saa"] = a
    res["saa_rows"] = rows

    from piper import PiperVoice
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
                hyp = client.asr(v.config.sample_rate, xx)
                brow.append({"voice": vp.stem, "cond": cond, "ref": text, "slots": slots, "voz": hyp})

    b = {}
    for cond in ("clean", "snr5", "snr0"):
        cr = [r for r in brow if r["cond"] == cond]
        out = {"utterances": len(cr), "wer_voz": round(100 * wer([r["ref"] for r in cr], [r["voz"] for r in cr]), 2)}
        for label, snap in (("voz", False), ("voz+snap", True)):
            h = [slot_hits(r, r["voz"], snap, gaz) for r in cr]
            out[f"place_acc_{label}"] = round(100 * sum(x for x, _ in h) / sum(n for _, n in h), 1)
        b[cond] = out
    res["dfw_synthetic"] = {"voices": [v.stem for v in voices], "places": places, **b}
    res["dfw_rows"] = brow
    res["elapsed_s"] = round(time.time() - t0)
    json.dump(res, open(out_path, "w"), indent=1)
    print(json.dumps({"saa": {g: {k: v for k, v in d.items() if k != "per_speaker"} for g, d in a.items()},
                      "dfw_synthetic": b, "elapsed_s": res["elapsed_s"]}, indent=1))


if __name__ == "__main__":
    main(*sys.argv[1:6])
