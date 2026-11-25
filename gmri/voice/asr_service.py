#!/usr/bin/env python3
"""gev-asr: local speech recognition for GEV (outside the minds, Gooey protocol).

Engine: NVIDIA Parakeet TDT 0.6B v3 (CC BY 4.0) via sherpa-onnx, int8, CPU.
This is the same network Desert Ant Labs ships as Voz; Voz itself is not used
here (see gmri/voice/README.md: licence phones home, no vocabulary biasing in
its JS/Node SDK).

Runtime biasing only, no per-user training:
  - hotwords: DFW gazetteer short list (towns, major roads/refs, landmarks)
    through modified beam search + context graph;
  - /snap: grammar place slots snapped to the full DFW gazetteer.

Endpoints (JSON unless noted):
  GET  /health
  POST /asr[?bias=0|1]   body audio/wav (any rate, mono/stereo 16-bit) or
                         audio/L16;rate=16000 raw PCM. -> {text, engine, biased, ms, audio_s}
  POST /snap             {"text": "Sundon Square"} -> {match|null}

Holds no memory: each request is independent; nothing is logged to disk.
"""
import io
import json
import os
import sys
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock

import numpy as np
import sherpa_onnx

HERE = Path(__file__).resolve().parent
MODEL_DIR = Path(os.environ.get("GEV_ASR_MODEL_DIR", "/opt/gev-voice/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8"))
HOTWORDS = Path(os.environ.get("GEV_ASR_HOTWORDS", HERE.parent / "data" / "dfw-hotwords.txt"))
GAZETTEER = Path(os.environ.get("GEV_ASR_GAZETTEER", HERE.parent / "data" / "dfw-gazetteer-core.json"))
HOTWORDS_SCORE = float(os.environ.get("GEV_ASR_HOTWORDS_SCORE", "1.5"))
DEFAULT_BIAS = os.environ.get("GEV_ASR_BIAS", "1") == "1"
THREADS = int(os.environ.get("GEV_ASR_THREADS", "2"))
BIND = os.environ.get("GEV_ASR_BIND", "127.0.0.1")
PORT = int(os.environ.get("GEV_ASR_PORT", "8811"))
MAX_AUDIO_S = 30.0


def build_beam(model_dir=MODEL_DIR, threads=THREADS):
    """Modified beam search with no hotwords (control for evaluation)."""
    return sherpa_onnx.OfflineRecognizer.from_transducer(
        encoder=str(model_dir / "encoder.int8.onnx"), decoder=str(model_dir / "decoder.int8.onnx"),
        joiner=str(model_dir / "joiner.int8.onnx"), tokens=str(model_dir / "tokens.txt"),
        model_type="nemo_transducer", num_threads=threads, decoding_method="modified_beam_search", max_active_paths=4)


def build_recognizers(model_dir=MODEL_DIR, hotwords=HOTWORDS, score=HOTWORDS_SCORE, threads=THREADS):
    kw = dict(encoder=str(model_dir / "encoder.int8.onnx"), decoder=str(model_dir / "decoder.int8.onnx"),
              joiner=str(model_dir / "joiner.int8.onnx"), tokens=str(model_dir / "tokens.txt"),
              model_type="nemo_transducer", num_threads=threads)
    plain = sherpa_onnx.OfflineRecognizer.from_transducer(**kw)
    biased = None
    if hotwords and Path(hotwords).exists() and (model_dir / "bpe.vocab").exists():
        biased = sherpa_onnx.OfflineRecognizer.from_transducer(
            **kw, decoding_method="modified_beam_search", max_active_paths=4,
            hotwords_file=str(hotwords), hotwords_score=score,
            modeling_unit="bpe", bpe_vocab=str(model_dir / "bpe.vocab"))
    return plain, biased


def decode_audio(body, content_type):
    """-> (sample_rate, float32 mono)."""
    ct = (content_type or "").lower()
    if body[:4] == b"RIFF":
        with wave.open(io.BytesIO(body)) as w:
            if w.getsampwidth() != 2:
                raise ValueError("16-bit PCM WAV required")
            sr, ch = w.getframerate(), w.getnchannels()
            x = np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(np.float32) / 32768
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


def transcribe(rec, sr, x):
    s = rec.create_stream()
    s.accept_waveform(sr, x)
    rec.decode_stream(s)
    return s.result.text.strip()


class State:
    plain = biased = gaz = None
    lock = Lock()


def handler_factory(state):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *a):
            pass

        def _json(self, code, obj):
            b = json.dumps(obj).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(b)))
            self.send_header("Access-Control-Allow-Origin", os.environ.get("GEV_VOICE_CORS", "*"))
            self.end_headers()
            self.wfile.write(b)

        def do_OPTIONS(self):
            self.send_response(204)
            self.send_header("Access-Control-Allow-Origin", os.environ.get("GEV_VOICE_CORS", "*"))
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_GET(self):
            if self.path.split("?")[0].rstrip("/") == "/health":
                return self._json(200, {"ok": state.plain is not None, "service": "gev-asr",
                                        "engine": "parakeet-tdt-0.6b-v3-int8 (sherpa-onnx)",
                                        "biasing": state.biased is not None, "default_bias": DEFAULT_BIAS,
                                        "hotwords_score": HOTWORDS_SCORE, "gazetteer": state.gaz is not None})
            return self._json(404, {"error": "not found"})

        def do_POST(self):
            path, _, query = self.path.partition("?")
            n = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(n)
            if path.rstrip("/") == "/snap":
                if state.gaz is None:
                    return self._json(503, {"error": "no gazetteer loaded"})
                try:
                    text = json.loads(body or b"{}").get("text", "")
                except Exception:
                    return self._json(400, {"error": "bad json"})
                return self._json(200, {"match": state.gaz.snap(text)})
            if path.rstrip("/") != "/asr":
                return self._json(404, {"error": "not found"})
            try:
                sr, x = decode_audio(body, self.headers.get("Content-Type"))
            except Exception as exc:
                return self._json(400, {"error": str(exc)})
            if len(x) / sr > MAX_AUDIO_S:
                return self._json(413, {"error": f"segment longer than {MAX_AUDIO_S}s; send push-to-talk segments"})
            want_bias = DEFAULT_BIAS if "bias=" not in query else "bias=1" in query
            rec = state.biased if (want_bias and state.biased is not None) else state.plain
            t = time.perf_counter()
            with state.lock:
                text = transcribe(rec, sr, x)
            return self._json(200, {"text": text, "engine": "parakeet-tdt-0.6b-v3", "biased": rec is state.biased,
                                    "ms": round((time.perf_counter() - t) * 1000), "audio_s": round(len(x) / sr, 2)})
    return Handler


def main():
    st = State()
    st.plain, st.biased = build_recognizers()
    if GAZETTEER.exists():
        sys.path.insert(0, str(HERE))
        from gazetteer_snap import Gazetteer
        st.gaz = Gazetteer(GAZETTEER)
    print(f"gev-asr on {BIND}:{PORT} bias={'on' if st.biased else 'off'} gazetteer={'on' if st.gaz else 'off'}", flush=True)
    ThreadingHTTPServer((BIND, PORT), handler_factory(st)).serve_forever()


if __name__ == "__main__":
    main()
