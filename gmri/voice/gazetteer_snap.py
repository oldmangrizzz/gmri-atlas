"""Snap a spoken place slot to the DFW gazetteer (runtime biasing, no training).

Used after the deterministic grammar has isolated a place slot ("Sundon Square"),
so only slot text is ever rewritten, never the whole utterance.
Scoring: max of character similarity and phonetic (metaphone) similarity,
weighted by entry importance. Returns None below threshold: the caller then
reads back what it heard and asks, rather than guessing.
"""
import json
import re
from pathlib import Path

import jellyfish
from rapidfuzz import fuzz

_WORDS = {"0": "zero", "1": "one", "2": "two", "3": "three", "4": "four", "5": "five",
          "6": "six", "7": "seven", "8": "eight", "9": "nine"}


def _norm(s):
    s = s.lower().replace("&", " and ")
    s = re.sub(r"[^a-z0-9 ]+", " ", s)
    s = re.sub(r"\b(the|of)\b", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def _phon(s):
    return " ".join(jellyfish.metaphone(w) for w in _norm(s).split() if not w.isdigit()) + \
        " " + " ".join(w for w in _norm(s).split() if w.isdigit())


def _apply_overrides(entries, override_path):
    path = Path(override_path)
    if not path.is_file():
        return entries
    data = json.loads(path.read_text())
    by_name = {e["name"]: e for e in entries}
    for name, ov in (data.get("entries") or {}).items():
        e = by_name.get(name)
        if not e or not isinstance(ov, dict):
            continue
        if ov.get("aliases"):
            e["aliases"] = sorted(set(e.get("aliases") or []) | set(ov["aliases"]))
        if "lat" in ov:
            e["lat"] = float(ov["lat"])
        if "lon" in ov:
            e["lon"] = float(ov["lon"])
    return entries


class Gazetteer:
    def __init__(self, path):
        path = Path(path)
        data = json.loads(path.read_text())
        entries = _apply_overrides(
            data["entries"], path.with_name("gazetteer-overrides.json")
        )
        self.rows = []
        for e in entries:
            for label in [e["name"], *e.get("aliases", [])]:
                n = _norm(label)
                if len(n) < 3:
                    continue
                self.rows.append((n, _phon(label).strip(), label, e))
        self.exact = {}
        for n, _, label, e in self.rows:
            cur = self.exact.get(n)
            if cur is None or e["w"] > cur[1]["w"]:
                self.exact[n] = (label, e)

    def snap(self, text, threshold=86.0, limit=3):
        q = _norm(text)
        if not q:
            return None
        if q in self.exact:
            label, e = self.exact[q]
            return self._hit(label, e, 100.0, "exact")
        qp = _phon(text).strip()
        best = []
        for n, p, label, e in self.rows:
            if abs(len(n) - len(q)) > max(6, len(q) // 2):
                continue
            c = fuzz.ratio(q, n)
            ph = fuzz.ratio(qp, p) if qp and p else 0
            s = max(c, 0.5 * c + 0.5 * ph) + min(4, e["w"] * 0.4)
            if s >= threshold:
                best.append((s, label, e))
        if not best:
            return None
        best.sort(key=lambda t: -t[0])
        top = best[0]
        out = self._hit(top[1], top[2], round(top[0], 1), "fuzzy")
        out["alternatives"] = [{"name": b[1], "county": b[2]["county"], "score": round(b[0], 1)} for b in best[1:limit]]
        return out

    @staticmethod
    def _hit(label, e, score, how):
        return {"name": label, "canonical": e["name"], "kind": e["kind"], "county": e["county"],
                "lat": e["lat"], "lon": e["lon"], "score": score, "how": how}
