#!/usr/bin/env python3
"""Partner attribution scoring: fusion, s-norm, noise-augmented enrollment.

Used by the speaker service and by eval. Fully local. Embeddings are
compared to attribute speech as the enrolled partner or as someone else
— never to drop other voices. Cosine is the base score; optional
score fusion (raw + DeepFilterNet3 embeddings) and adaptive s-norm
calibrate it. Enrollment may average a quiet print with noise-mixed
copies of the same quiet utterances.
"""
from __future__ import annotations

import json
from typing import Iterable

import numpy as np


def l2_normalize(v):
    a = np.asarray(v, dtype=np.float32).reshape(-1)
    n = float(np.linalg.norm(a))
    if n <= 0:
        return a
    return (a / n).astype(np.float32)


def mean_embeddings(vectors: Iterable) -> np.ndarray:
    """L2-normalize each vector, average, L2-normalize the mean."""
    mats = [l2_normalize(v) for v in vectors if v is not None and len(np.asarray(v))]
    if not mats:
        return np.zeros(0, dtype=np.float32)
    return l2_normalize(np.mean(np.stack(mats, axis=0), axis=0))


def cosine(a, b) -> float:
    a = np.asarray(a, dtype=np.float32).reshape(-1)
    b = np.asarray(b, dtype=np.float32).reshape(-1)
    if a.size == 0 or b.size == 0 or a.size != b.size:
        return 0.0
    na, nb = float(np.linalg.norm(a)), float(np.linalg.norm(b))
    if na == 0.0 or nb == 0.0:
        return 0.0
    return float(np.dot(a, b) / (na * nb))


def fuse_scores(score_raw, score_enh, method="weighted", w_enh=0.7) -> float:
    """Combine raw-probe and enhanced-probe cosine scores.

    ``max`` is evaluated but is usually unsafe (raw jet/white FA is high).
    If one side is missing, the other is used so a down enhancer does not
    block attribution.
    """
    has_raw = score_raw is not None
    has_enh = score_enh is not None
    if has_raw and not has_enh:
        return float(score_raw)
    if has_enh and not has_raw:
        return float(score_enh)
    if not has_raw and not has_enh:
        return 0.0
    r, e = float(score_raw), float(score_enh)
    method = (method or "weighted").lower()
    if method in ("enh", "enhanced"):
        return e
    if method == "raw":
        return r
    if method == "mean":
        return 0.5 * (r + e)
    if method == "max":
        return max(r, e)
    if method == "min":
        return min(r, e)
    w = min(max(float(w_enh), 0.0), 1.0)
    return (1.0 - w) * r + w * e


def snorm(score, enrolled, probe, cohort) -> float:
    """Adaptive s-norm using a fixed impostor cohort of embeddings."""
    if not cohort:
        return float(score)
    z_scores = np.array([cosine(enrolled, c) for c in cohort], dtype=np.float64)
    t_scores = np.array([cosine(probe, c) for c in cohort], dtype=np.float64)
    z = (float(score) - z_scores.mean()) / (z_scores.std() + 1e-6)
    t = (float(score) - t_scores.mean()) / (t_scores.std() + 1e-6)
    return float(0.5 * (z + t))


def parse_print(raw):
    """Accept a legacy flat embedding list or a versioned enrollment print."""
    if raw is None or raw == "":
        raise ValueError("missing enrollment")
    if isinstance(raw, (bytes, bytearray)):
        raw = raw.decode("utf-8")
    if isinstance(raw, str):
        raw = json.loads(raw)
    if isinstance(raw, dict):
        emb = raw.get("embedding")
        if not emb:
            raise ValueError("enrollment missing embedding")
        members = raw.get("members") or [emb]
        return {
            "version": int(raw.get("version") or raw.get("v") or 1),
            "embedding": np.asarray(emb, dtype=np.float32),
            "members": [np.asarray(m, dtype=np.float32) for m in members],
            "method": raw.get("method") or "enh",
            "threshold": raw.get("threshold"),
            "snorm": bool(raw.get("snorm")),
            "enroll": raw.get("enroll"),
        }
    if isinstance(raw, (list, tuple)):
        emb = np.asarray(raw, dtype=np.float32)
        return {
            "version": 1,
            "embedding": emb,
            "members": [emb],
            "method": "enh",
            "threshold": None,
        }
    raise ValueError("unrecognized enrollment")


def dump_print(embedding, members=None, method="enh", threshold=None, extra=None):
    out = {
        "version": 2,
        "embedding": [round(float(x), 6) for x in np.asarray(embedding).reshape(-1)],
        "dim": int(np.asarray(embedding).reshape(-1).size),
        "method": method,
    }
    if members:
        # Keep the device store small: only the mean is required. Members are
        # omitted unless a caller asks to persist them.
        out["n_members"] = int(len(members))
    if threshold is not None:
        out["threshold"] = float(threshold)
    if extra:
        out.update(extra)
    return out


def score_against(enrolled, probe_raw, probe_enh, method="weighted", w_enh=0.7):
    s_raw = cosine(enrolled, probe_raw) if probe_raw is not None else None
    s_enh = cosine(enrolled, probe_enh) if probe_enh is not None else None
    fused = fuse_scores(s_raw, s_enh, method=method, w_enh=w_enh)
    return s_raw, s_enh, fused


def apply_snorm(fused, enrolled, probe_for_norm, cohort, enabled=True):
    if not enabled or not cohort:
        return float(fused)
    # s-norm the fused cosine, using the enhanced (or available) probe vector.
    return snorm(fused, enrolled, probe_for_norm, cohort)


def decide(score, threshold):
    """Hard decision. Quality/SNR never overrides this.

    Uncertain is reserved for a missing score (caller may map errors
    separately). Below threshold is 'other', never a silent drop of the
    transcript.
    """
    if score is None:
        return "uncertain", False
    if float(score) >= float(threshold):
        return "partner", True
    return "other", False


# Default augmentation used at enrollment (quiet clip -> noise-mixed copies).
AUG_KINDS = ("jet", "white", "crowd", "engine")
AUG_SNRS = (0, -5)


def mix_bed(x, bed, snr_db, rng):
    if snr_db is None:
        return np.asarray(x, dtype=np.float32)
    x = np.asarray(x, dtype=np.float32).reshape(-1)
    bed = np.asarray(bed, dtype=np.float32).reshape(-1)
    if len(bed) < len(x):
        reps = int(np.ceil(len(x) / max(len(bed), 1)))
        bed = np.tile(bed, reps)
    start = int(rng.integers(0, max(len(bed) - len(x), 1)))
    n = bed[start : start + len(x)].astype(np.float32)
    p_s = float(np.mean(x * x) + 1e-12)
    p_n = float(np.mean(n * n) + 1e-12)
    n = n * np.sqrt(p_s / (p_n * 10 ** (snr_db / 10)))
    return (x + n).astype(np.float32)


def build_enrollment(
    clips,
    embed_fn,
    enhance_fn=None,
    beds=None,
    sr=16000,
    rng=None,
    aug_kinds=AUG_KINDS,
    aug_snrs=AUG_SNRS,
):
    """Build raw-clean, enhanced-clean, and noise-augmented member embeddings.

    ``embed_fn(sr, samples) -> vector``
    ``enhance_fn(samples, sr) -> (samples, quality)`` or None.
    ``clips`` is a list of float32 mono arrays (quiet enrollment speech).
    """
    rng = rng if rng is not None else np.random.default_rng(3)
    beds = beds or {}
    members = []  # (tag, vector)

    def add(tag, vec):
        members.append((tag, np.asarray(vec, dtype=np.float32)))

    for i, clip in enumerate(clips):
        clip = np.asarray(clip, dtype=np.float32).reshape(-1)
        add(f"raw_clean:{i}", embed_fn(sr, clip))
        enh = None
        if enhance_fn is not None:
            enh, _q = enhance_fn(clip, sr)
            add(f"enh_clean:{i}", embed_fn(sr, enh))
        for kind in aug_kinds:
            bed = beds.get(kind)
            if bed is None:
                continue
            for snr in aug_snrs:
                mixed = mix_bed(clip, bed, snr, rng)
                if enhance_fn is not None:
                    y, _q = enhance_fn(mixed, sr)
                    add(f"enh_{kind}_snr{snr}:{i}", embed_fn(sr, y))
                else:
                    add(f"raw_{kind}_snr{snr}:{i}", embed_fn(sr, mixed))

    def tagged(prefix):
        return [v for t, v in members if t.startswith(prefix)]

    prints = {
        "clean_raw": mean_embeddings(tagged("raw_clean:")),
        "clean_enh": mean_embeddings(tagged("enh_clean:"))
        if any(t.startswith("enh_clean:") for t, _ in members)
        else mean_embeddings(tagged("raw_clean:")),
        "aug_enh": mean_embeddings(
            [v for t, v in members if t.startswith("enh_")]
        )
        if any(t.startswith("enh_") for t, _ in members)
        else mean_embeddings(tagged("raw_")),
        "aug_all": mean_embeddings([v for _, v in members]),
    }
    return members, prints
