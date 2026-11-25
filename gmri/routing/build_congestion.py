#!/usr/bin/env python3
"""Build a DFW corridor congestion model from public planning datasets.

Sources (retrieved 2026-11-24):
  - TxDOT Top 100 Congested Roadways, year 2026, Dallas and Fort Worth districts.
    Feature service: services.arcgis.com/KTcxiTD9dsQw4r7Z/.../TxDOT_Top_100_Congested_Roadways
    TCI (travel time index), rank, delay per mile, geometry.
  - NCTCOG CMP corridors (126 segments): geospatial.nctcog.org MapServer layer 5,
    TravelTimeIndex and LOTTR (reliability), geometry.
  - NCTCOG 2026 Level of Congestion (layer 4) is three regional polygons
    (Light / Moderate / Severe), not corridor-level; recorded but not used to
    score a route.
  - TxDOT AADT is annual average daily traffic, not hour-of-day; not used as a
    time penalty.
  - TTI Texas 100 / Urban Mobility Report is the analysis behind the TxDOT
    Top 100 layer. The 2025 UMR PDF could not be downloaded from this box
    (HTTP 403). FHWA Urban Congestion Reports define weekday peak periods as
    6–9 and 16–19:
    https://ops.fhwa.dot.gov/perf_measurement/ucr/documentation.htm

Resolution: corridor-level peak/annual TCI, not observed speeds by hour.
The hour/day envelope lives in src/gmri/routing/congestion.js.

Usage: build_congestion.py top100.json nctcog-cmp.json out.json
"""
import json, math, sys
from pathlib import Path


def decimate(coords, meters=400):
    if not coords:
        return []
    out = [coords[0]]
    acc = 0
    for a, b in zip(coords, coords[1:]):
        acc += haversine_m(a, b)
        if acc >= meters:
            out.append(b)
            acc = 0
    if out[-1] != coords[-1]:
        out.append(coords[-1])
    return out


def haversine_m(a, b):
    lon1, lat1 = a
    lon2, lat2 = b
    r = 6371000
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    h = math.sin(dphi / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(h))


def lines(geom):
    t = geom["type"]
    c = geom["coordinates"]
    if t == "LineString":
        return [c]
    if t == "MultiLineString":
        return c
    return []


def main(top100_path, cmp_path, out_path):
    top = json.load(open(top100_path))
    cmp = json.load(open(cmp_path))
    corridors = []
    for f in top["features"]:
        p = f["properties"]
        if p.get("DIST_NM") not in ("Dallas", "Fort Worth"):
            continue
        for i, line in enumerate(lines(f["geometry"])):
            pts = [{"lon": x, "lat": y} for x, y in decimate(line, 400)]
            corridors.append({
                "id": f"txdot-top100-{p['SEG_ID']}" + (f"-{i}" if i else ""),
                "name": p["RD_NM"],
                "source": "txdot-top100-2026",
                "district": p["DIST_NM"],
                "rank": p["RANK"],
                "tci": p["TCI"],
                "delay_per_mile": p.get("DLAY_MILE"),
                "year": p.get("YR") or p.get("DATA_YEAR"),
                "points": pts,
            })
    for f in cmp["features"]:
        p = f["properties"]
        tci = p.get("TravelTimeIndex")
        try:
            tci = float(tci)
        except (TypeError, ValueError):
            continue
        if tci <= 1:
            continue
        name = f"{p.get('Facility') or 'CMP'} {p.get('From_Facility') or ''}–{p.get('To_Facility') or ''}".strip()
        for i, line in enumerate(lines(f["geometry"])):
            pts = [{"lon": x, "lat": y} for x, y in decimate(line, 400)]
            corridors.append({
                "id": f"nctcog-cmp-{p.get('CMP_Segment')}" + (f"-{i}" if i else ""),
                "name": name,
                "source": "nctcog-cmp",
                "tci": round(tci, 3),
                "lottr": p.get("LOTTR"),
                "tci_category": p.get("TravelTimeIndex_Category"),
                "points": pts,
            })
    model = {
        "format": "gmri.congestion/1",
        "built": "2026-11-24",
        "timezone": "America/Chicago",
        "resolution": (
            "Corridor-level peak/annual travel-time index, scaled by a published "
            "weekday/weekend hour envelope. Not observed speeds by hour. No "
            "Valhalla predicted-traffic tiles."
        ),
        "sources": [
            {
                "id": "txdot-top100-2026",
                "name": "TxDOT Top 100 Congested Roadways",
                "year": 2026,
                "url": "https://gis-txdot.opendata.arcgis.com/datasets/TXDOT::txdot-top-100-congested-roadways",
                "fields": "TCI, RANK, DLAY_MILE, DIST_NM, geometry",
                "filter": "Dallas and Fort Worth districts",
            },
            {
                "id": "nctcog-cmp",
                "name": "NCTCOG CMP Corridors",
                "url": "https://geospatial.nctcog.org/map/rest/services/Transportation/DFWmaps_Roadway/MapServer/5",
                "fields": "TravelTimeIndex, LOTTR, Facility, geometry",
            },
            {
                "id": "fhwa-ucr-peaks",
                "name": "FHWA Urban Congestion Reports, peak period definition",
                "url": "https://ops.fhwa.dot.gov/perf_measurement/ucr/documentation.htm",
                "note": "Weekday peaks 6–9 and 16–19 used as the 1.0 hours of the envelope.",
            },
            {
                "id": "tti-umr-2025",
                "name": "TTI Urban Mobility Report 2025 (qualitative only; PDF 403 from this box)",
                "url": "https://mobility.tamu.edu/umr/",
                "note": "Public summary: a share of freeway delay has moved out of the traditional peaks into midday; the envelope keeps a non-zero midday factor. No hour-by-hour table was recovered.",
            },
        ],
        "not_used": [
            "TxDOT AADT: annual average, no hour-of-day.",
            "NCTCOG 2026 Level of Congestion layer: three regional polygons, not corridor scores.",
            "DriveTexas / INRIX raw speeds: no public key or bulk feed on hand.",
            "STARS II hourly ATR counts: web reports, no public bulk API used here.",
        ],
        "counts": {
            "txdot_top100_dfw": sum(1 for c in corridors if c["source"] == "txdot-top100-2026"),
            "nctcog_cmp": sum(1 for c in corridors if c["source"] == "nctcog-cmp"),
            "total": len(corridors),
        },
        "corridors": corridors,
    }
    Path(out_path).write_text(json.dumps(model, separators=(",", ":")))
    print(json.dumps(model["counts"]))


if __name__ == "__main__":
    main(*sys.argv[1:4])
