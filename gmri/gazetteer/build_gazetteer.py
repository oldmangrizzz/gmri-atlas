#!/usr/bin/env python3
"""Build the DFW place-name gazetteer used for ASR runtime biasing and slot snapping.

Input: an OSM PBF covering DFW (e.g. `osmium extract -b -98.10,32.05,-96.28,33.45 texas-latest.osm.pbf`).
Output: gazetteer JSON (every named place/road/landmark in the six counties) and a
short hotwords list (towns, major roads/highway refs, major landmarks) for the ASR.

No training data: this is runtime vocabulary only. Counties: Tarrant, Dallas,
Johnson, Denton, Parker, Collin (Grizz's spec).

Usage: build_gazetteer.py dfw.osm.pbf counties.geojson OUT_DIR
Requires: pyosmium, shapely.
"""
import json, re, sys
from collections import defaultdict
import osmium
from shapely.geometry import shape, Point
from shapely.prepared import prep

COUNTIES = ["Tarrant County", "Dallas County", "Johnson County", "Denton County", "Parker County", "Collin County"]
PLACE_KINDS = {"city", "town", "village", "hamlet", "suburb", "neighbourhood", "quarter", "locality"}
ROAD_CLASSES = {"motorway": 6, "trunk": 5, "primary": 4, "secondary": 3, "tertiary": 2, "residential": 1, "unclassified": 1, "living_street": 1}
LANDMARK_TAGS = {
    ("amenity", "hospital"), ("amenity", "fire_station"), ("amenity", "police"), ("amenity", "university"),
    ("amenity", "college"), ("leisure", "stadium"), ("tourism", "attraction"), ("aeroway", "aerodrome"),
    ("railway", "station"), ("shop", "mall"), ("leisure", "park"), ("historic", "monument"),
    ("amenity", "courthouse"), ("leisure", "sports_centre"), ("tourism", "museum"), ("amenity", "townhall"),
}
MAJOR_LANDMARK = {("amenity", "hospital"), ("leisure", "stadium"), ("aeroway", "aerodrome"), ("amenity", "university"),
                  ("tourism", "attraction"), ("shop", "mall"), ("railway", "station")}


def ref_aliases(ref):
    """'I 35W;US 287' -> ['I-35W', 'Interstate 35W', 'US 287', 'Highway 287', ...]."""
    out = []
    for r in re.split(r"[;,]", ref or ""):
        r = r.strip()
        m = re.match(r"^(I|US|SH|TX|FM|RM|SL|Loop|Spur|CR|PR)\s*-?\s*(\d+[A-Z]?)\b", r, re.I)
        if not m:
            continue
        p, n = m.group(1).upper(), m.group(2).upper()
        if p == "I":
            out += [f"I-{n}", f"Interstate {n}"]
        elif p == "US":
            out += [f"US {n}", f"Highway {n}"]
        elif p in ("SH", "TX"):
            out += [f"State Highway {n}", f"Highway {n}"]
        elif p == "FM":
            out += [f"FM {n}", f"Farm to Market {n}"]
        elif p in ("SL", "LOOP"):
            out += [f"Loop {n}"]
        elif p == "SPUR":
            out += [f"Spur {n}"]
        elif p == "CR":
            out += [f"County Road {n}"]
    return out


class H(osmium.SimpleHandler):
    def __init__(self):
        super().__init__()
        self.items = []

    def _add(self, tags, lon, lat):
        name = tags.get("name")
        hw = tags.get("highway")
        place = tags.get("place")
        kind = None
        w = 0
        if place in PLACE_KINDS:
            kind = "place:" + place
            pop = re.sub(r"\D", "", tags.get("population", "") or "")
            w = {"city": 10, "town": 8, "village": 6, "suburb": 5, "quarter": 4, "neighbourhood": 3, "hamlet": 3, "locality": 2}[place]
            if pop:
                w += min(10, len(pop))
        elif hw in ROAD_CLASSES:
            kind = "road:" + hw
            w = ROAD_CLASSES[hw]
        else:
            for k, v in LANDMARK_TAGS:
                if tags.get(k) == v:
                    kind = f"landmark:{k}={v}"
                    w = 6 if (k, v) in MAJOR_LANDMARK else 3
                    break
        if not kind:
            return
        aliases = ref_aliases(tags.get("ref")) if hw else []
        if not name and not aliases:
            return
        self.items.append({"name": name or aliases[0], "aliases": aliases, "kind": kind, "w": w, "lon": round(lon, 5), "lat": round(lat, 5)})

    def node(self, n):
        if n.tags and ("name" in n.tags) and n.location.valid():
            self._add(dict(n.tags), n.location.lon, n.location.lat)

    def way(self, w):
        if not w.tags or not ("name" in w.tags or "ref" in w.tags):
            return
        nodes = [nd for nd in w.nodes if nd.location.valid()]
        if not nodes:
            return
        mid = nodes[len(nodes) // 2].location
        self._add(dict(w.tags), mid.lon, mid.lat)


def main(pbf, counties_geojson, out_dir):
    feats = json.load(open(counties_geojson))["features"]
    polys = {f["properties"]["name"]: prep(shape(f["geometry"])) for f in feats
             if f["properties"].get("admin_level") == "6" and f["properties"].get("name") in COUNTIES}
    missing = set(COUNTIES) - set(polys)
    if missing:
        sys.exit(f"county polygons missing: {missing}")
    h = H()
    h.apply_file(pbf, locations=True)
    merged = {}
    for it in h.items:
        p = Point(it["lon"], it["lat"])
        county = next((c for c, poly in polys.items() if poly.contains(p)), None)
        if not county:
            continue
        key = (it["name"].lower(), it["kind"].split(":")[0], county)
        cur = merged.get(key)
        if cur is None or it["w"] > cur["w"]:
            it = dict(it, county=county.replace(" County", ""))
            if cur:
                it["aliases"] = sorted(set(it["aliases"]) | set(cur["aliases"]))
            merged[key] = it
        else:
            cur["aliases"] = sorted(set(cur["aliases"]) | set(it["aliases"]))
    entries = sorted(merged.values(), key=lambda e: (-e["w"], e["name"]))
    by_kind = defaultdict(int)
    for e in entries:
        by_kind[e["kind"].split(":")[0]] += 1
    gaz = {"source": "OpenStreetMap contributors (ODbL), Geofabrik texas-latest", "counties": COUNTIES,
           "counts": dict(by_kind), "entries": entries}
    json.dump(gaz, open(f"{out_dir}/dfw-gazetteer.json", "w"), separators=(",", ":"))
    # Core subset small enough to ship with the app: places, landmarks, tertiary+ roads.
    core = [e for e in entries if not e["kind"].startswith("road:") or e["w"] >= 2]
    json.dump(dict(gaz, entries=core, counts={"core_entries": len(core)}),
              open(f"{out_dir}/dfw-gazetteer-core.json", "w"), separators=(",", ":"))
    # Hotwords: short on purpose (long generic lists hurt accuracy). Towns/cities,
    # major roads + their refs, major landmarks; deduped, case kept as written.
    hot = []
    for e in entries:
        k = e["kind"]
        if k in ("place:city", "place:town", "place:village", "place:hamlet", "place:suburb", "place:quarter") or (k.startswith("road:") and e["w"] >= 4) \
                or (k.startswith("landmark:") and e["w"] >= 6):
            hot.append(e["name"])
            hot += e["aliases"]
    seen, uniq = set(), []
    for t in hot:
        t = re.sub(r"\s+", " ", t).strip()
        if t and t.lower() not in seen and len(t) <= 40:
            seen.add(t.lower())
            uniq.append(t)
    open(f"{out_dir}/dfw-hotwords.txt", "w").write("\n".join(uniq) + "\n")
    print(json.dumps({"entries": len(entries), "by_kind": dict(by_kind), "hotwords": len(uniq)}))


if __name__ == "__main__":
    main(*sys.argv[1:4])
