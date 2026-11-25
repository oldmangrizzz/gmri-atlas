#!/usr/bin/env python3
"""gev-speaker: local speaker embedding + verification (WeSpeaker CAM++).

Phone-first enrollment and verification for Atlas. Fully local: no
OpenAI / Gemini / Anthropic. Bind loopback only. Holds no enrollment
on the server — the device stores the embedding.

  GET  /health
  POST /embed   audio/wav or audio/L16 -> {dim, embedding}
  POST /verify  audio/wav, header X-GEV-Speaker-Embedding: json floats
                -> {score, accept, threshold}

Env: GEV_SPEAKER_BIND (127.0.0.1), GEV_SPEAKER_PORT (8815),
     GEV_SPEAKER_MODEL (onnx path), GEV_SPEAKER_THRESHOLD (cosine).
"""
from __future__ import annotations

import io
import json
import os
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock

import numpy as np
import sherpa_onnx

BIND = os.environ.get("GEV_SPEAKER_BIND", "127.0.0.1")
PORT = int(os.environ.get("GEV_SPEAKER_PORT", "8815"))
MODEL = Path(
    os.environ.get(
        "GEV_SPEAKER_MODEL",
        "/opt/gev-atlas-staging/voice-data/speaker/wespeaker_en_voxceleb_CAM++_LM.onnx",
    )
)
THRESHOLD = float(os.environ.get("GEV_SPEAKER_THRESHOLD", "0.54"))
MAX_AUDIO_S = 60
NUM_THREADS = int(os.environ.get("GEV_SPEAKER_THREADS", "2"))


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


def cosine(a, b):
    a = np.asarray(a, dtype=np.float32).reshape(-1)
    b = np.asarray(b, dtype=np.float32).reshape(-1)
    na, nb = np.linalg.norm(a), np.linalg.norm(b)
    if na == 0 or nb == 0:
        return 0.0
    return float(np.dot(a, b) / (na * nb))


def parse_embedding(raw):
    if not raw:
        raise ValueError("missing X-GEV-Speaker-Embedding")
    vec = json.loads(raw)
    if not isinstance(vec, list) or not vec:
        raise ValueError("embedding must be a JSON array of floats")
    return [float(x) for x in vec]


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


def handler(extractor: Extractor):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            return

        def _json(self, code, payload):
            body = json.dumps(payload).encode()
            self.send_response(code)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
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
                        "threshold": THRESHOLD,
                    },
                )
            return self._json(404, {"error": "not found"})

        def do_POST(self):
            path = self.path.split("?", 1)[0].rstrip("/")
            n = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(n)
            try:
                sr, x = decode_audio(body, self.headers.get("Content-Type"))
            except Exception as exc:
                return self._json(400, {"error": str(exc)})
            if len(x) / max(sr, 1) > MAX_AUDIO_S:
                return self._json(413, {"error": f"segment longer than {MAX_AUDIO_S}s"})
            if path == "/embed":
                try:
                    emb = extractor.embed(sr, x)
                except Exception as exc:
                    return self._json(400, {"error": str(exc)})
                return self._json(200, {"dim": extractor.dim, "embedding": emb})
            if path == "/verify":
                try:
                    enrolled = parse_embedding(
                        self.headers.get("X-GEV-Speaker-Embedding")
                    )
                    probe = extractor.embed(sr, x)
                except Exception as exc:
                    return self._json(400, {"error": str(exc)})
                score = cosine(enrolled, probe)
                return self._json(
                    200,
                    {
                        "score": round(score, 4),
                        "accept": score >= THRESHOLD,
                        "threshold": THRESHOLD,
                    },
                )
            return self._json(404, {"error": "not found"})

    return Handler


def main():
    extractor = Extractor(MODEL)
    httpd = ThreadingHTTPServer((BIND, PORT), handler(extractor))
    print(
        f"gev-speaker on {BIND}:{PORT} model={MODEL.name} dim={extractor.dim} threshold={THRESHOLD}",
        flush=True,
    )
    httpd.serve_forever()


if __name__ == "__main__":
    main()
