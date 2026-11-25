# OSINT density and walking routes (design; not built)

OSINT here means ordinary open-source information: published feeds and maps
anyone can read — events, crowds, closures, weather, hazards, transit, and
the like. The product uses that information in aggregate, as density and
area conditions, and does not track individuals.

## Rules
- Inputs are about places or aggregates, not people. Faces, plates, device
  IDs, social accounts, and per-person tracks are dropped at ingest.
- Output is a per-cell score (H3 cell or 250 m grid) with its sources and
  age, spoken as a read-back like every other command.
- GEV holds the cells; it does not remember who asked.

## Candidate sources (DFW, public)
| Signal | Source | Notes |
|---|---|---|
| Incidents in progress | Fort Worth `CFW_Current_Traffic_Accidents` (ArcGIS, no key); Dallas Police Active Calls (`dallasopendata.com/resource/9fxf-t2tr.json`, text only, needs geocoding) | Already wired into routing as closures |
| Reported crime, aggregated | Dallas Open Data police incidents; Fort Worth crime data portal | Bin to cells and to hour-of-week; no addresses kept |
| How busy a place is | Census ACS and LODES (daytime population by block), OSM POI counts, Trinity Metro and DART GTFS (service frequency) | Density, not people |
| Lighting | OSM `lit=*`, city streetlight datasets where published | |
| Weather and hazards | NWS alerts (`api.weather.gov`) | Already listed in `/feeds` |
| Traffic volume | TxDOT AADT counts; the congestion model in `gmri/routing/congestion-model.json` | |
| Events | City and venue public calendars, where published | Crowd density, not attendance lists |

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

## Questions that still need Grizz
1. Walking speed, the longest walk you want offered, and how steep is too steep.
2. Should a low safety score ever block a walking route (hard), or only warn?
