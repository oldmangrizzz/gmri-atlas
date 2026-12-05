#!/usr/bin/env python3
"""Turn a standing-avoid rule's road selector into Valhalla exclude_locations.

Valhalla's exclude_polygons also blocks every road that *crosses* the polygon
(overpasses, cross streets), which would wall off a whole side of town for a
long interstate corridor. exclude_locations instead snaps each point to one
edge; with the way's own heading and a tight tolerance it lands on the
mainlane / frontage edge and leaves crossings usable.

Usage: build_corridor.py dfw.osm.pbf rules.json OUT_DIR
Writes OUT_DIR/<rule-id>.json = {"rule": id, "points": [{lat, lon, heading}], ...}
"""
import json, math, re, sys
import osmium


def bearing(a, b):
    la1, la2 = math.radians(a[1]), math.radians(b[1])
    dl = math.radians(b[0] - a[0])
    y = math.sin(dl) * math.cos(la2)
    x = math.cos(la1) * math.sin(la2) - math.sin(la1) * math.cos(la2) * math.cos(dl)
    return (math.degrees(math.atan2(y, x)) + 360) % 360


def dist_m(a, b):
    k = 111320.0
    return math.hypot((b[0] - a[0]) * k * math.cos(math.radians(a[1])), (b[1] - a[1]) * k)


class Ways(osmium.SimpleHandler):
    def __init__(self, selectors):
        super().__init__()
        self.sel = selectors
        self.hits = {s["rule"]: [] for s in selectors}

    def way(self, w):
        tags = dict(w.tags)
        hw = tags.get("highway")
        if not hw:
            return
        for s in self.sel:
            m = s["match"]
            ok = False
            if m.get("ref_regex") and re.search(m["ref_regex"], tags.get("ref", "")):
                ok = True
            if m.get("name_regex") and re.search(m["name_regex"], tags.get("name", "")):
                ok = True
            if not ok or (m.get("highway") and hw not in m["highway"]):
                continue
            coords = [(n.location.lon, n.location.lat) for n in w.nodes if n.location.valid()]
            minx, miny, maxx, maxy = s["bbox"]
            if any(minx <= x <= maxx and miny <= y <= maxy for x, y in coords):
                self.hits[s["rule"]].append({"id": w.id, "highway": hw, "ref": tags.get("ref"), "name": tags.get("name"),
                                             "oneway": tags.get("oneway") == "yes" or hw == "motorway", "coords": coords})


def sample(ways, bbox, spacing_m):
    minx, miny, maxx, maxy = bbox
    pts = []
    for w in ways:
        c = w["coords"]
        acc = spacing_m  # emit at first eligible segment
        for a, b in zip(c, c[1:]):
            d = dist_m(a, b)
            acc += d
            if acc < spacing_m or d < 8:
                continue
            mid = ((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)
            if not (minx <= mid[0] <= maxx and miny <= mid[1] <= maxy):
                continue
            acc = 0
            h = round(bearing(a, b))
            pts.append({"lat": round(mid[1], 6), "lon": round(mid[0], 6), "heading": h, "way": w["id"]})
            if not w["oneway"]:
                pts.append({"lat": round(mid[1], 6), "lon": round(mid[0], 6), "heading": (h + 180) % 360, "way": w["id"]})
    return pts


def main(pbf, rules_path, out_dir):
    rules = json.load(open(rules_path))["rules"]
    sels = [{"rule": r["id"], "match": r["avoid"]["roads"], "bbox": r["avoid"]["bbox"]} for r in rules if r["avoid"].get("roads")]
    h = Ways(sels)
    h.apply_file(pbf, locations=True)
    for r in rules:
        if r["id"] not in h.hits:
            continue
        ways = h.hits[r["id"]]
        pts = sample(ways, r["avoid"]["bbox"], r["avoid"].get("spacing_m", 400))
        out = {"rule": r["id"], "source": "OpenStreetMap contributors (ODbL)", "ways": len(ways),
               "refs": sorted({w["ref"] or "" for w in ways}), "names": sorted({w["name"] or "" for w in ways})[:40],
               "points": pts}
        json.dump(out, open(f"{out_dir}/{r['id']}.json", "w"), separators=(",", ":"))
        print(r["id"], "ways", len(ways), "points", len(pts))


if __name__ == "__main__":
    main(*sys.argv[1:4])
