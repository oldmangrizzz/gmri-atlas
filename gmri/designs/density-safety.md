# Design (not built): OSINT density and area safety, plus walking routes

Spec: situational awareness from OSINT density. **Never track individuals.**
Pedestrian routing for someone walking a long way with a cane and a service
animal.

## Rules
- Inputs are aggregate or about places, never about people. No faces, plates,
  device IDs, social accounts, or per-person tracks. Anything person-level is
  dropped at ingest, not filtered later.
- Output is a per-cell score (H3 cell or 250 m grid) with its sources and age,
  spoken as a read-back like every other command.
- GEV holds the cells; it does not remember who asked.

## Candidate sources (DFW, public)
| Signal | Source | Notes |
|---|---|---|
| Incidents in progress | Fort Worth `CFW_Current_Traffic_Accidents` (ArcGIS, no key); Dallas Police Active Calls (`dallasopendata.com/resource/9fxf-t2tr.json`, text only, needs geocoding) | Already wired into routing as closures |
| Reported crime, aggregated | Dallas Open Data police incidents; Fort Worth crime data portal | Bin to cells and to hour-of-week; no addresses kept |
| How busy a place is | Census ACS and LODES (daytime population by block), OSM POI counts, Trinity Metro and DART GTFS (service frequency) | Density, not people |
| Lighting | OSM `lit=*`, city streetlight datasets where published | |
| Weather and hazards | NWS alerts (`api.weather.gov`) | Already listed in `/feeds` |
| Traffic volume | TxDOT AADT counts | |

## Walking route (cane + service animal)
Valhalla `pedestrian` costing on the same DFW tiles. Checked on the box: it
accepts `type`, `walking_speed`, `step_penalty`, `max_hiking_difficulty`,
`use_lit`, `use_hills`, `sidewalk_factor`, `alley_factor`. Profile sketch:
slow walking speed, heavy step penalty, avoid hills, prefer lit ways and
sidewalks, avoid alleys, and treat low-scoring cells as soft avoids in the
same `gmri.standing-avoid/1` format used for driving.
OSM tags that matter: `sidewalk`, `surface`, `smoothness`, `incline`, `kerb`,
`highway=steps`, `lit`. DFW sidewalk coverage in OSM is uneven, so the route
says when it is walking on a road with no mapped sidewalk.

## Questions for Grizz
1. Which sources count as acceptable OSINT for you, and are any off-limits?
2. Walking speed, the longest walk you want offered, and how steep is too steep.
3. Should the safety score ever block a walking route (hard), or only warn?
4. Cell size and the time window for "historical" (hour of week, last 90 days?).
