#!/usr/bin/env python3
"""gev-speaker: local speaker embedding and partner attribution (WeSpeaker CAM++).

Phone-first partner-voice enrollment. Scoring attributes a clip as the
enrolled partner or as someone else — not as a filter that drops other
voices. Dual path: raw audio is embedded, and when the loopback enhancer
is up the same clip is also DeepFilterNet3-enhanced and embedded; scores
are fused. Enrollment may average a quiet print with noise-mixed copies.
Optional adaptive s-norm uses a fixed Piper cohort shipped as embeddings
(not live voices). Fully local: no OpenAI / Gemini / Anthropic. Bind
loopback only. Holds no enrollment on the server — the device stores
the print.

  GET  /health
  POST /embed   audio/wav or audio/L16
                -> {dim, embedding, embedding_raw, embedding_enh, quality}
  POST /enroll  application/json {clips:[base64 wav,...]} or a single wav
                -> enrollment print (mean embedding + method)
  POST /verify  audio/wav, header X-GEV-Speaker-Embedding: print or floats
                -> {score, role, can_instruct, threshold, embedding, ...}

Env: GEV_SPEAKER_BIND (127.0.0.1), GEV_SPEAKER_PORT (8815),
     GEV_SPEAKER_MODEL, GEV_SPEAKER_THRESHOLD,
     GEV_ENHANCE_URL (DFN3, speaker path only; unset = raw-only),
     GEV_NOISE_BEDS_DIR, GEV_SPEAKER_COHORT,
     GEV_SPEAKER_FUSION (enh|weighted|mean|raw), GEV_SPEAKER_W_ENH,
     GEV_SPEAKER_SNORM (1/0), GEV_SPEAKER_ENROLL (aug_enh|aug_all|clean_enh|clean_raw).
"""
from __future__ import annotations

import base64
import io
import json
import os
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock

import numpy as np
import sherpa_onnx

from attribution import (
    AUG_KINDS,
    AUG_SNRS,
    apply_snorm,
    build_enrollment,
    cosine,
    decide,
    dump_print,
    parse_print,
    score_against,
)

BIND = os.environ.get("GEV_SPEAKER_BIND", "127.0.0.1")
PORT = int(os.environ.get("GEV_SPEAKER_PORT", "8815"))
MODEL = Path(
    os.environ.get(
        "GEV_SPEAKER_MODEL",
        "/opt/gev-atlas-staging/voice-data/speaker/wespeaker_en_voxceleb_CAM++_LM.onnx",
    )
)
THRESHOLD = float(os.environ.get("GEV_SPEAKER_THRESHOLD", "0.54"))
# Plain-cosine floor for legacy prints. The shared staging EnvironmentFile
# also sets GEV_SPEAKER_THRESHOLD (0.54) and overrides unit Environment=, so
# the s-norm limit has its own name.
LEGACY_THRESHOLD = 0.54
SNORM_THRESHOLD = float(os.environ.get("GEV_SPEAKER_SNORM_THRESHOLD", "-0.4176"))
MAX_AUDIO_S = 60
NUM_THREADS = int(os.environ.get("GEV_SPEAKER_THREADS", "2"))
ENHANCE_URL = (os.environ.get("GEV_ENHANCE_URL") or "").rstrip("/")
BEDS_DIR = Path(os.environ.get("GEV_NOISE_BEDS_DIR") or "")
COHORT_PATH = Path(
    os.environ.get("GEV_SPEAKER_COHORT")
    or str(Path(__file__).resolve().parent.parent / "data" / "speaker-cohort.json")
)
FUSION = (os.environ.get("GEV_SPEAKER_FUSION") or "weighted").lower()
W_ENH = float(os.environ.get("GEV_SPEAKER_W_ENH") or "0.7")
USE_SNORM = os.environ.get("GEV_SPEAKER_SNORM", "0").strip() not in (
    "0",
    "false",
    "off",
    "no",
)
ENROLL_KIND = os.environ.get("GEV_SPEAKER_ENROLL") or "clean_enh"


def decode_audio(body, content_type):
    """-> (sample_rate, float32 mono)."""
    ct = (content_type or "").lower()
    if body[:4] == b"RIFF":
        with wave.open(io.BytesIO(body)) as w:
            if w.getsampwidth() != 2:
                raise ValueError("16-bit PCM WAV required")
            sr, ch = w.getframerate(), w.getnchannels()
            x = (
                np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(
                    np.float32
                )
                / 32768
            )
        if ch > 1:
            x = x.reshape(-1, ch).mean(axis=1)
        return sr, x
    if ct.startswith("audio/l16") or ct.startswith("application/octet-stream"):
        sr = 16000
        for part in ct.split(";"):
            if part.strip().startswith("rate="):
                sr = int(part.split("=")[1])
        return sr, np.frombuffer(body, np.int16).astype(np.float32) / 32768
    raise ValueError("send audio/wav or audio/L16;rate=N")


def _wav_bytes(sr, x):
    buf = io.BytesIO()
    y = np.clip(np.asarray(x) * 32768, -32768, 32767).astype(np.int16)
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(int(sr))
        w.writeframes(y.tobytes())
    return buf.getvalue()


def enhance_audio(sr, x):
    """Run the loopback enhancer when configured. Returns (samples, quality_or_none)."""
    if not ENHANCE_URL:
        return x, None
    import urllib.request

    req = urllib.request.Request(
        ENHANCE_URL + "/enhance",
        data=_wav_bytes(sr, x),
        headers={"Content-Type": "audio/wav"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        raw = r.read()
        q = None
        hdr = r.headers.get("X-GEV-Quality")
        if hdr:
            try:
                q = json.loads(hdr)
            except json.JSONDecodeError:
                q = None
        if not q:
            q = {
                "snr_est": float(r.headers.get("X-GEV-Snr-Est") or 0),
                "speech_frac": float(r.headers.get("X-GEV-Speech-Frac") or 0),
            }
    from_sr, y = decode_audio(raw, "audio/wav")
    if from_sr != sr and len(y):
        t_old = np.linspace(0, 1, len(y), endpoint=False)
        n_new = int(round(len(y) * sr / from_sr))
        y = np.interp(np.linspace(0, 1, n_new, endpoint=False), t_old, y).astype(
            np.float32
        )
    return y, q


def load_noise_beds(beds_dir: Path, sr=16000):
    beds = {}
    if not beds_dir or not beds_dir.is_dir():
        return beds
    for kind in AUG_KINDS:
        path = beds_dir / f"{kind}.wav"
        if not path.is_file():
            continue
        with wave.open(str(path), "rb") as w:
            bsr, ch = w.getframerate(), w.getnchannels()
            x = np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(
                np.float32
            ) / 32768
            if ch > 1:
                x = x.reshape(-1, ch).mean(axis=1)
        if bsr != sr and len(x):
            t_old = np.linspace(0, 1, len(x), endpoint=False)
            n_new = int(round(len(x) * sr / bsr))
            x = np.interp(np.linspace(0, 1, n_new, endpoint=False), t_old, x).astype(
                np.float32
            )
        beds[kind] = x.astype(np.float32)
    return beds


def load_cohort(path: Path):
    if not path or not path.is_file():
        return []
    try:
        data = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError):
        return []
    out = []
    for row in data.get("embeddings") or []:
        v = np.asarray(row, dtype=np.float32)
        if v.size:
            out.append(v)
    return out


def dual_embed(extractor, sr, x):
    """Raw embed always; enhanced embed when the enhancer answers."""
    raw = extractor.embed(sr, x)
    quality = None
    enh = None
    if ENHANCE_URL:
        try:
            y, quality = enhance_audio(sr, x)
            if y is not None and len(y):
                enh = extractor.embed(sr, y)
        except Exception:
            enh = None
    primary = enh if enh is not None else raw
    return raw, enh, primary, quality


class Extractor:
    def __init__(self, model: Path):
        if not model.is_file():
            raise FileNotFoundError(f"speaker model not found: {model}")
        cfg = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
            model=str(model),
            num_threads=NUM_THREADS,
            debug=False,
            provider="cpu",
        )
        if not cfg.validate():
            raise ValueError(f"invalid speaker model config: {model}")
        self.inner = sherpa_onnx.SpeakerEmbeddingExtractor(cfg)
        self.dim = int(self.inner.dim)
        self.lock = Lock()

    def embed(self, sr, samples):
        with self.lock:
            stream = self.inner.create_stream()
            stream.accept_waveform(sample_rate=int(sr), waveform=samples)
            stream.input_finished()
            if not self.inner.is_ready(stream):
                raise ValueError("audio too short for a speaker embedding")
            return [float(x) for x in self.inner.compute(stream)]


def _decode_enroll_clips(body, content_type):
    ct = (content_type or "").lower()
    clips = []
    if "application/json" in ct:
        data = json.loads(body.decode() if isinstance(body, (bytes, bytearray)) else body)
        items = data.get("clips") or data.get("wavs") or []
        if not items:
            raise ValueError("enroll JSON needs clips: [base64 wav, ...]")
        if len(items) > 8:
            raise ValueError("too many enrollment clips")
        for item in items:
            raw = base64.b64decode(item) if isinstance(item, str) else bytes(item)
            sr, x = decode_audio(raw, "audio/wav")
            if len(x) / max(sr, 1) > MAX_AUDIO_S:
                raise ValueError(f"segment longer than {MAX_AUDIO_S}s")
            clips.append((sr, x))
        return clips
    sr, x = decode_audio(body, content_type)
    if len(x) / max(sr, 1) > MAX_AUDIO_S:
        raise ValueError(f"segment longer than {MAX_AUDIO_S}s")
    return [(sr, x)]


def handler(extractor: Extractor, beds, cohort):
    enhance_fn = None
    if ENHANCE_URL:

        def enhance_fn(samples, sr):  # noqa: F811
            return enhance_audio(sr, samples)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            return

        def _json(self, code, payload):
            body = json.dumps(payload).encode()
            self.send_response(code)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            path = self.path.split("?", 1)[0].rstrip("/") or "/"
            if path in ("/health", "/"):
                return self._json(
                    200,
                    {
                        "ok": True,
                        "service": "gev-speaker",
                        "model": MODEL.name,
                        "dim": extractor.dim,
                        "threshold": LEGACY_THRESHOLD,
                        "snorm_threshold": SNORM_THRESHOLD,
                        "enhance": bool(ENHANCE_URL),
                        "fusion": FUSION,
                        "w_enh": W_ENH,
                        "snorm": bool(USE_SNORM and cohort),
                        "enroll": ENROLL_KIND,
                        "beds": sorted(beds.keys()),
                        "cohort": len(cohort),
                    },
                )
            return self._json(404, {"error": "not found"})

        def do_POST(self):
            path = self.path.split("?", 1)[0].rstrip("/")
            n = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(n)

            if path == "/enroll":
                try:
                    pairs = _decode_enroll_clips(body, self.headers.get("Content-Type"))
                    sr = pairs[0][0]
                    clips = [x for _sr, x in pairs]
                    _members, prints = build_enrollment(
                        clips,
                        embed_fn=lambda s, xx: np.asarray(
                            extractor.embed(s, xx), dtype=np.float32
                        ),
                        enhance_fn=enhance_fn,
                        beds=beds,
                        sr=sr,
                        rng=np.random.default_rng(3),
                        aug_kinds=AUG_KINDS,
                        aug_snrs=AUG_SNRS,
                    )
                    kind = ENROLL_KIND if ENROLL_KIND in prints else "clean_raw"
                    emb = prints[kind]
                    if emb.size == 0:
                        raise ValueError("enrollment produced an empty print")
                    payload = dump_print(
                        emb,
                        method=FUSION,
                        threshold=SNORM_THRESHOLD if (USE_SNORM and cohort) else LEGACY_THRESHOLD,
                        extra={
                            "enroll": kind,
                            "utterances": len(clips),
                            "snorm": bool(USE_SNORM and cohort),
                        },
                    )
                    return self._json(200, payload)
                except Exception as exc:
                    return self._json(400, {"error": str(exc)})

            try:
                sr, x = decode_audio(body, self.headers.get("Content-Type"))
            except Exception as exc:
                return self._json(400, {"error": str(exc)})
            if len(x) / max(sr, 1) > MAX_AUDIO_S:
                return self._json(413, {"error": f"segment longer than {MAX_AUDIO_S}s"})

            if path == "/embed":
                try:
                    raw, enh, primary, quality = dual_embed(extractor, sr, x)
                except Exception as exc:
                    return self._json(400, {"error": str(exc)})
                return self._json(
                    200,
                    {
                        "dim": extractor.dim,
                        "embedding": primary,
                        "embedding_raw": raw,
                        "embedding_enh": enh,
                        "quality": quality,
                    },
                )

            if path == "/verify":
                try:
                    enrolled = parse_print(
                        self.headers.get("X-GEV-Speaker-Embedding")
                    )
                    raw, enh, primary, quality = dual_embed(extractor, sr, x)
                except Exception as exc:
                    return self._json(400, {"error": str(exc)})
                # Legacy prints (flat vector, no snorm flag) stay on
                # cosine; a new s-norm threshold would accept everyone.
                use_snorm = bool(enrolled.get("snorm")) and USE_SNORM and bool(cohort)
                method = enrolled.get("method") or (FUSION if use_snorm else "raw")
                # The server owns the limit; a threshold carried in a print
                # is informational and never lowers the bar.
                threshold = SNORM_THRESHOLD if use_snorm else LEGACY_THRESHOLD
                s_raw, s_enh, fused = score_against(
                    enrolled["embedding"], raw, enh, method=method, w_enh=W_ENH
                )
                probe_for_norm = enh if enh is not None else raw
                score = apply_snorm(
                    fused,
                    enrolled["embedding"],
                    probe_for_norm,
                    cohort,
                    enabled=use_snorm,
                )
                role, can_instruct = decide(score, threshold)
                return self._json(
                    200,
                    {
                        "score": round(float(score), 4),
                        "score_raw": None if s_raw is None else round(float(s_raw), 4),
                        "score_enh": None if s_enh is None else round(float(s_enh), 4),
                        "score_fused": round(float(fused), 4),
                        "role": role,
                        "can_instruct": can_instruct,
                        "accept": can_instruct,
                        "threshold": threshold,
                        "fusion": method,
                        "snorm": bool(USE_SNORM and cohort),
                        "quality": quality,
                        "embedding": primary,
                        "reason": None if can_instruct else "below_threshold",
                    },
                )
            return self._json(404, {"error": "not found"})

    return Handler


def main():
    extractor = Extractor(MODEL)
    beds = load_noise_beds(BEDS_DIR)
    cohort = load_cohort(COHORT_PATH)
    httpd = ThreadingHTTPServer((BIND, PORT), handler(extractor, beds, cohort))
    print(
        f"gev-speaker on {BIND}:{PORT} model={MODEL.name} dim={extractor.dim} "
        f"threshold={LEGACY_THRESHOLD} snorm_threshold={SNORM_THRESHOLD} enhance={bool(ENHANCE_URL)} fusion={FUSION} "
        f"snorm={bool(USE_SNORM and cohort)} beds={len(beds)} cohort={len(cohort)}",
        flush=True,
    )
    httpd.serve_forever()


if __name__ == "__main__":
    main()
