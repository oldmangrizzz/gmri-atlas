#!/usr/bin/env python3
"""Stdio gazetteer snap worker for the Voz ASR service. One JSON object per line."""
import json, sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
from gazetteer_snap import Gazetteer

g = Gazetteer(sys.argv[1])
sys.stdout.write(json.dumps({"ok": True, "n": len(g.rows)}) + "\n")
sys.stdout.flush()
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        text = json.loads(line).get("text", "")
        print(json.dumps({"match": g.snap(text)}), flush=True)
    except Exception as e:
        print(json.dumps({"error": str(e)}), flush=True)
