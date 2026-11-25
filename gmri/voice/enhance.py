#!/usr/bin/env python3
"""Local speech enhancement (DeepFilterNet3) and a quality estimate.

DeepFilterNet3 is used only in front of the WeSpeaker CAM++ embedder
(speaker attribution). Voz ASR stays on raw audio, with an optional
gentle spectral gate when input SNR is very low. Fully local:
no OpenAI / Gemini / Anthropic. The HTTP server binds loopback only.

  GET  /health
  POST /enhance  audio/wav or audio/L16 -> audio/wav
                 headers: X-GEV-Snr-Est, X-GEV-Speech-Frac, X-GEV-Reliable,
                          X-GEV-Enhance-Ms

Env: GEV_ENHANCE_BIND (127.0.0.1), GEV_ENHANCE_PORT (8816),
     DEEPFILTER_STREAM_MODEL_DIR, GEV_ENHANCE_THREADS,
     GEV_ENHANCE_MIN_SNR_DB (-20, off), GEV_ENHANCE_MIN_SPEECH (0, off),
     GEV_ENHANCE_MIN_RMS (0.005, silence backstop).
"""
from __future__ import annotations

import io
import json
import os
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock

import numpy as np

BIND = os.environ.get("GEV_ENHANCE_BIND", "127.0.0.1")
PORT = int(os.environ.get("GEV_ENHANCE_PORT", "8816"))
THREADS = int(os.environ.get("GEV_ENHANCE_THREADS", "2"))
MIN_SNR_DB = float(os.environ.get("GEV_ENHANCE_MIN_SNR_DB", "-20"))
MIN_SPEECH = float(os.environ.get("GEV_ENHANCE_MIN_SPEECH", "0"))
MIN_RMS = float(os.environ.get("GEV_ENHANCE_MIN_RMS", "0.005"))
MAX_AUDIO_S = 60

# Model name as loaded; deepfilter-stream ships a DeepFilterNet3 ONNX graph
# (MIT wrapper; DeepFilterNet weights are MIT or Apache-2.0).
MODEL_NAME = "DeepFilterNet3"


def decode_audio(body, content_type):
    ct = (content_type or "").lower()
    if body[:4] == b"RIFF":
        with wave.open(io.BytesIO(body)) as w:
            if w.getsampwidth() != 2:
                raise ValueError("16-bit PCM WAV required")
            sr, ch = w.getframerate(), w.getnchannels()
            x = np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(
                np.float32
            ) / 32768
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


def encode_wav(sr, x):
    buf = io.BytesIO()
    y = np.clip(np.asarray(x) * 32768, -32768, 32767).astype(np.int16)
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(int(sr))
        w.writeframes(y.tobytes())
    return buf.getvalue()


def _align(noisy, enhanced, sr, max_lag_ms=80):
    """Return enhanced cropped/padded to noisy, delay-aligned by max correlation."""
    a = np.asarray(noisy, dtype=np.float32).reshape(-1)
    b = np.asarray(enhanced, dtype=np.float32).reshape(-1)
    if len(b) == 0:
        return np.zeros_like(a)
    n = min(len(a), len(b))
    # Search a small lag window; DeepFilterNet's algorithmic delay is ~32 ms.
    max_lag = min(int(sr * max_lag_ms / 1000), n // 4)
    # Coarse: correlate the first ~1 s to keep this cheap.
    w = min(n, int(sr * 1.0))
    aa = a[:w] - float(np.mean(a[:w]))
    bb = b[: min(len(b), w + max_lag)]
    bb = bb - float(np.mean(bb))
    corr = np.correlate(bb, aa, mode="valid") if len(bb) >= len(aa) else np.array([0.0])
    lag = int(np.argmax(np.abs(corr))) if len(corr) else 0
    lag = min(lag, max_lag)
    if lag + len(a) <= len(b):
        return b[lag : lag + len(a)]
    out = np.zeros_like(a)
    take = min(len(b) - lag, len(a)) if lag < len(b) else 0
    if take > 0:
        out[:take] = b[lag : lag + take]
    return out


def estimate_quality(noisy, enhanced, sr):
    """SNR via residual after delay alignment, plus a coarse speech fraction."""
    y = _align(noisy, enhanced, sr)
    x = np.asarray(noisy, dtype=np.float32).reshape(-1)
    n = min(len(x), len(y))
    x, y = x[:n], y[:n]
    residual = x - y
    p_s = float(np.mean(y * y) + 1e-12)
    p_n = float(np.mean(residual * residual) + 1e-12)
    snr_est = 10.0 * np.log10(p_s / p_n)
    # 20 ms frames; speech if energy is above a robust floor.
    hop = max(int(sr * 0.02), 1)
    if n < hop:
        speech_frac = 0.0
    else:
        frames = n // hop
        e = np.mean(
            (y[: frames * hop].reshape(frames, hop)) ** 2, axis=1
        )
        floor = float(np.percentile(e, 20) + 1e-12)
        speech_frac = float(np.mean(e > max(floor * 8.0, 1e-6)))
    rms = float(np.sqrt(np.mean(y * y) + 1e-16))
    return {
        "snr_est": round(float(snr_est), 2),
        "speech_frac": round(speech_frac, 3),
        "rms": round(rms, 5),
    }


def is_reliable(
    quality,
    min_snr_db=MIN_SNR_DB,
    min_speech=MIN_SPEECH,
    min_rms=MIN_RMS,
):
    """Quality estimate only — never used to drop a transcript or command."""
    if not quality:
        return False
    return (
        float(quality.get("snr_est", -99)) >= float(min_snr_db)
        and float(quality.get("speech_frac", 0)) >= float(min_speech)
        and float(quality.get("rms", 0)) >= float(min_rms)
    )



def estimate_input_snr(x, sr, frame_ms=20):
    """Cheap prior SNR from frame energy (quietest 20% as noise floor).

    Stationary tones have almost no energy dynamics, so the percentile
    floor looks like the signal and the ratio collapses toward 0 dB.
    Those are treated as high SNR (do not gate). Real speech has pauses.
    """
    x = np.asarray(x, dtype=np.float32).reshape(-1)
    hop = max(int(sr * frame_ms / 1000), 1)
    if x.size < hop * 2:
        rms = float(np.sqrt(np.mean(x * x) + 1e-16))
        return 20.0 if rms >= 0.005 else -20.0
    frames = x.size // hop
    e = np.mean((x[: frames * hop].reshape(frames, hop)) ** 2, axis=1)
    floor = float(np.percentile(e, 20) + 1e-12)
    peak = float(np.percentile(e, 80) + 1e-12)
    dyn_db = 10.0 * np.log10(peak / floor)
    spec = np.abs(np.fft.rfft(x[: min(len(x), int(sr * 1.0))])) + 1e-12
    sfm = float(np.exp(np.mean(np.log(spec))) / np.mean(spec))
    if dyn_db < 3.0 and sfm < 0.05:
        # Steady tone / vowel, not noise.
        return 20.0
    speech = e[e > max(floor * 8.0, 1e-6)]
    p_s = float(np.mean(speech) if len(speech) else np.mean(e))
    snr = 10.0 * np.log10(p_s / floor)
    return float(snr)


def gentle_spectral_gate(
    x,
    sr,
    trigger_db=0.0,
    oversub=1.0,
    floor=0.15,
    n_fft=512,
):
    """Light spectral subtraction, applied only when estimated SNR is very low.

    Never DeepFilterNet. On cleaner audio this is a no-op so ASR capability
    is unchanged. ``floor`` (0.1–0.2) keeps residual speech; ``oversub``
    around 1.0 stays gentle.
    """
    x = np.asarray(x, dtype=np.float32).reshape(-1)
    snr = estimate_input_snr(x, sr)
    info = {
        "applied": False,
        "snr_est": round(float(snr), 2),
        "method": "pass",
        "trigger_db": float(trigger_db),
    }
    if not np.isfinite(snr) or snr > float(trigger_db) or x.size < n_fft:
        return x, info
    hop = n_fft // 2
    win = np.hanning(n_fft).astype(np.float32)
    # Pad to cover the last frame.
    pad = (hop - (x.size - n_fft) % hop) % hop
    xp = np.concatenate([x, np.zeros(pad, dtype=np.float32)]) if pad else x
    n_frames = 1 + (len(xp) - n_fft) // hop
    frames = np.stack(
        [xp[i * hop : i * hop + n_fft] * win for i in range(n_frames)]
    )
    spec = np.fft.rfft(frames, n=n_fft, axis=1)
    power = np.abs(spec) ** 2
    frame_e = np.mean(frames ** 2, axis=1)
    n_noise = max(int(round(0.2 * n_frames)), 1)
    quiet = np.argsort(frame_e)[:n_noise]
    noise_psd = np.mean(power[quiet], axis=0) + 1e-12
    gain = 1.0 - float(oversub) * (noise_psd / (power + 1e-12))
    gain = np.clip(gain, float(floor), 1.0)
    rec = np.fft.irfft(spec * gain, n=n_fft, axis=1)
    y = np.zeros(len(xp), dtype=np.float32)
    wsum = np.zeros(len(xp), dtype=np.float32)
    for i in range(n_frames):
        sl = slice(i * hop, i * hop + n_fft)
        y[sl] += rec[i] * win
        wsum[sl] += win * win
    y = y / np.maximum(wsum, 1e-6)
    y = y[: x.size].astype(np.float32)
    info.update(
        {
            "applied": True,
            "method": "spectral_gate",
            "oversub": float(oversub),
            "floor": float(floor),
        }
    )
    return y, info


class Enhancer:
    def __init__(self, threads=THREADS):
        from deepfilter_stream import DeepFilterModel

        self.model = DeepFilterModel(intra_op_num_threads=int(threads))
        self.lock = Lock()

    def enhance(self, x, sr, min_snr_db=MIN_SNR_DB, min_speech=MIN_SPEECH):
        x = np.asarray(x, dtype=np.float32).reshape(-1)
        t0 = time.perf_counter()
        with self.lock:
            stream = self.model.new_stream()
            y = stream.process(x, sr=int(sr))
            tail = stream.flush()
        if tail is not None and len(tail):
            y = np.concatenate([y, np.asarray(tail, dtype=np.float32)])
        y = np.asarray(y, dtype=np.float32).reshape(-1)
        ms = (time.perf_counter() - t0) * 1000
        quality = estimate_quality(x, y, sr)
        quality["reliable"] = is_reliable(
            quality, min_snr_db=min_snr_db, min_speech=min_speech
        )
        quality["ms"] = round(ms, 1)
        quality["rtf"] = round((ms / 1000) / max(len(x) / float(sr), 1e-6), 3)
        # Return delay-aligned audio so residual/ASR/embed see the same timeline.
        aligned = _align(x, y, sr)
        return aligned, quality


def handler(enhancer):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            return

        def _json(self, code, obj):
            body = json.dumps(obj).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            path = self.path.split("?", 1)[0].rstrip("/") or "/"
            if path in ("/health", ""):
                return self._json(
                    200,
                    {
                        "ok": True,
                        "service": "gev-enhance",
                        "model": MODEL_NAME,
                        "min_snr_db": MIN_SNR_DB,
                        "min_speech": MIN_SPEECH,
                        "min_rms": MIN_RMS,
                        "gate": "/gate",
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
            if path == "/gate":
                y, g = gentle_spectral_gate(x, sr)
                wav = encode_wav(sr, y)
                self.send_response(200)
                self.send_header("Content-Type", "audio/wav")
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-GEV-Gate", json.dumps(g, separators=(",", ":")))
                self.send_header("X-GEV-Snr-Est", str(g.get("snr_est", "")))
                self.send_header("X-GEV-Gate-Applied", "1" if g.get("applied") else "0")
                self.send_header("Content-Length", str(len(wav)))
                self.end_headers()
                self.wfile.write(wav)
                return
            if path != "/enhance":
                return self._json(404, {"error": "not found"})
            y, q = enhancer.enhance(x, sr)
            wav = encode_wav(sr, y)
            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-GEV-Snr-Est", str(q["snr_est"]))
            self.send_header("X-GEV-Speech-Frac", str(q["speech_frac"]))
            self.send_header("X-GEV-Reliable", "1" if q["reliable"] else "0")
            self.send_header("X-GEV-Enhance-Ms", str(q["ms"]))
            self.send_header("X-GEV-Quality", json.dumps(q, separators=(",", ":")))
            self.send_header("Content-Length", str(len(wav)))
            self.end_headers()
            self.wfile.write(wav)

    return Handler


def main():
    enhancer = Enhancer()
    httpd = ThreadingHTTPServer((BIND, PORT), handler(enhancer))
    print(
        f"gev-enhance on {BIND}:{PORT} model={MODEL_NAME} "
        f"min_snr_db={MIN_SNR_DB} min_speech={MIN_SPEECH}",
        flush=True,
    )
    httpd.serve_forever()


if __name__ == "__main__":
    main()
