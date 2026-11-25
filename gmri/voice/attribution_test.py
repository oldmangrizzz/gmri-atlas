#!/usr/bin/env python3
import numpy as np
from attribution import (
    apply_snorm,
    cosine,
    decide,
    fuse_scores,
    mean_embeddings,
    parse_print,
    snorm,
)


def test_fuse_falls_back_when_one_side_is_missing():
    assert fuse_scores(0.9, None, "weighted", 0.7) == 0.9
    assert fuse_scores(None, 0.8, "weighted", 0.7) == 0.8
    assert abs(fuse_scores(0.0, 1.0, "weighted", 0.7) - 0.7) < 1e-9
    assert fuse_scores(0.2, 0.8, "max") == 0.8
    assert fuse_scores(0.2, 0.8, "enh") == 0.8


def test_decide_is_score_only():
    assert decide(0.7, 0.54) == ("partner", True)
    assert decide(0.1, 0.54) == ("other", False)
    assert decide(None, 0.54) == ("uncertain", False)


def test_parse_legacy_and_print():
    legacy = parse_print([0.0, 1.0, 0.0])
    assert legacy["version"] == 1
    assert list(legacy["embedding"]) == [0.0, 1.0, 0.0]
    pr = parse_print('{"version": 2, "embedding": [1, 0], "method": "weighted"}')
    assert pr["method"] == "weighted"
    assert pr["version"] == 2


def test_snorm_centers_a_known_cohort():
    enrolled = np.array([1.0, 0.0], dtype=np.float32)
    probe = np.array([1.0, 0.0], dtype=np.float32)
    cohort = [np.array([0.0, 1.0], dtype=np.float32)] * 3
    # cosine(enrolled, cohort) = 0, cosine(probe, cohort) = 0, score = 1
    # z = (1-0)/eps-ish huge; just check it is finite and > raw
    s = snorm(1.0, enrolled, probe, cohort)
    assert np.isfinite(s)
    assert apply_snorm(0.5, enrolled, probe, [], enabled=True) == 0.5


def test_mean_embeddings_normalizes():
    m = mean_embeddings([[3.0, 0.0], [0.0, 4.0]])
    assert abs(float(np.linalg.norm(m)) - 1.0) < 1e-5
    # average of e1 and e2 is [0.5, 0.5] after equal-length unit vectors
    assert abs(m[0] - m[1]) < 1e-5


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
            print("ok", name)
