#!/usr/bin/env python3
"""gev-tts: Piper voice for GEV read-backs (dottie-voice wire contract, GEV's own voice).

GEV's voice is GEV's, not Dottie's. The voice is a spec file, so a custom Piper
voice (trained, or blended with dottie-hill-identity/ops/blend_voice.py) is a
config change, not a code change:

  {"model": "/opt/gev-voice/voices/<voice>.onnx", "speaker_id": null,
   "length_scale": 1.0, "noise_scale": 0.667, "noise_w_scale": 0.8, "volume": 1.0}

Endpoints:
  GET  /health
  GET  /voice/spec
  POST /speak {"text": "..."}                 -> audio/wav (whole utterance)
  POST /speak {"text": "...", "format": "frames"} -> JSON base64 PCM per sentence
Holds no memory; nothing is written to disk.
"""
import base64
import io
import json
import os
import re
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock

from piper import PiperVoice, SynthesisConfig

HERE = Path(__file__).resolve().parent
SPEC_PATH = Path(os.environ.get("GEV_TTS_SPEC", HERE / "gev-voice-spec.json"))
BIND = os.environ.get("GEV_TTS_BIND", "127.0.0.1")
PORT = int(os.environ.get("GEV_TTS_PORT", "8812"))
MAX_CHARS = 1200


def load_spec(path=SPEC_PATH):
    spec = json.loads(Path(path).read_text())
    model = Path(os.path.expandvars(spec["model"]))
    if not model.is_absolute():
        model = (Path(path).parent / model).resolve()
    spec["model"] = str(model)
    return spec


def sentences(text):
    parts = [p.strip() for p in re.split(r"(?<=[.!?])\s+", (text or "").strip()) if p.strip()]
    return parts or ([text.strip()] if (text or "").strip() else [])


class Voice:
    def __init__(self, spec):
        self.spec = spec
        self.voice = PiperVoice.load(spec["model"])
        self.cfg = SynthesisConfig(speaker_id=spec.get("speaker_id"), length_scale=spec.get("length_scale"),
                                   noise_scale=spec.get("noise_scale"), noise_w_scale=spec.get("noise_w_scale"),
                                   volume=float(spec.get("volume", 1.0)))
        self.lock = Lock()

    @property
    def sample_rate(self):
        return self.voice.config.sample_rate

    def pcm(self, text):
        with self.lock:
            return b"".join(c.audio_int16_bytes for c in self.voice.synthesize(text, syn_config=self.cfg))

    def wav(self, text):
        buf = io.BytesIO()
        with wave.open(buf, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(self.sample_rate)
            for s in sentences(text):
                w.writeframes(self.pcm(s))
        return buf.getvalue()


def handler_factory(voice):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *a):
            pass

        def _send(self, code, body, ctype):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Access-Control-Allow-Origin", os.environ.get("GEV_VOICE_CORS", "*"))
            self.end_headers()
            self.wfile.write(body)

        def _json(self, code, obj):
            self._send(code, json.dumps(obj).encode(), "application/json")

        def do_OPTIONS(self):
            self.send_response(204)
            self.send_header("Access-Control-Allow-Origin", os.environ.get("GEV_VOICE_CORS", "*"))
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_GET(self):
            path = self.path.split("?")[0].rstrip("/")
            if path == "/health":
                return self._json(200, {"ok": True, "service": "gev-tts", "engine": "piper",
                                        "voice": Path(voice.spec["model"]).stem, "sample_rate": voice.sample_rate})
            if path == "/voice/spec":
                return self._json(200, voice.spec)
            return self._json(404, {"error": "not found"})

        def do_POST(self):
            if self.path.split("?")[0].rstrip("/") != "/speak":
                return self._json(404, {"error": "not found"})
            n = int(self.headers.get("Content-Length") or 0)
            try:
                body = json.loads(self.rfile.read(n) or b"{}")
            except Exception:
                return self._json(400, {"error": "bad json"})
            text = (body.get("text") or "").strip()
            if not text:
                return self._json(400, {"error": "text required"})
            if len(text) > MAX_CHARS:
                return self._json(413, {"error": f"text longer than {MAX_CHARS} chars"})
            t = time.perf_counter()
            if (body.get("format") or "wav") == "frames":
                frames = []
                for i, s in enumerate(sentences(text)):
                    pcm = voice.pcm(s)
                    frames.append({"index": i, "text": s, "pcm_b64": base64.b64encode(pcm).decode(),
                                   "sample_rate": voice.sample_rate, "duration_s": round(len(pcm) / (2 * voice.sample_rate), 3)})
                return self._json(200, {"frames": frames, "ms": round((time.perf_counter() - t) * 1000)})
            return self._send(200, voice.wav(text), "audio/wav")
    return Handler


def main():
    v = Voice(load_spec())
    print(f"gev-tts on {BIND}:{PORT} voice={Path(v.spec['model']).stem}", flush=True)
    ThreadingHTTPServer((BIND, PORT), handler_factory(v)).serve_forever()


if __name__ == "__main__":
    main()
