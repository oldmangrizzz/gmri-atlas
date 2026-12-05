# OSINT area awareness (on-demand)

OSINT here means ordinary open-source information: published feeds and maps
anyone can read — events, crowds, closures, weather, hazards, transit, and
the like. The product uses that information in aggregate, as density and
area conditions, and does not track individuals.

Walking support is **not** a predicted path and **not** a profile with
distance, speed, slope, or endurance limits. Grizz hikes on the order of
two hours a day and will not have those parameters guessed or imposed.
The feature is an on-demand briefing around the current location, started
by voice: “Hey Atlas, what’s around me.”

## Rules

- Inputs are about places or aggregates, not people. Faces, plates, device
  IDs, social accounts, and per-person tracks are dropped at ingest.
- The briefing uses the operator’s current location (phone GPS, or the map
  camera if GPS is unavailable). It does not anticipate a destination.
- A query radius is only the window for “around me.” It is not a cap on
  how far anyone may go.
- Output is a spoken briefing of what the public feeds show in that window,
  plus the structured items and their sources and age. No per-cell “you
  may / may not walk here” score, and no accessibility defaults.
- GEV holds no memory of who asked.

## Candidate sources (DFW, public)

| Signal                           | Source                                                                                                                                                                                                                                                          | Notes                                                                                                           |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Incidents in progress            | Fort Worth `CFW_Current_Traffic_Accidents` (ArcGIS, no key); Dallas Police Active Calls (`dallasopendata.com/resource/9fxf-t2tr.json`, text only, needs geocoding so unlocated rows stay out of the radius); live TomTom incidents when `TOMTOM_API_KEY` is set | City feeds already used for closures; TomTom is optional                                                        |
| Closures                         | Fort Worth weekly road closures                                                                                                                                                                                                                                 | Already wired                                                                                                   |
| Weather                          | NWS point forecast and active alerts (`api.weather.gov`, User-Agent required, no key)                                                                                                                                                                           | Point query, not the statewide dump                                                                             |
| Other hazards                    | USGS earthquakes (2.5+ day feed, no key)                                                                                                                                                                                                                        | Reported with distance; a slightly larger window than street incidents, because a quake can matter farther away |
| How busy a place is (area level) | Count of nearby incidents, closures, and listed public events; historical corridor TCI (`gmri/routing/congestion-model.json`) as a traffic-density signal for nearby roads                                                                                      | Density of published activity, not people                                                                       |
| Events                           | Optional public events URL (`GEV_EVENTS_URL`), GeoJSON or `{name,lat,lon}` rows                                                                                                                                                                                 | Off unless set; no invented calendar                                                                            |

Built as `src/gmri/areaAwareness.js`, `POST /around` on gev-route, and
`POST /api/gmri/around`. Voice: “what’s around me” / “what’s around
&lt;place&gt;” (the named place is only used when asked; it is not a
predicted walk).
