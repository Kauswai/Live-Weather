# SkyPulse checks (dev only)

Nothing here is deployed: the Pages workflow publishes `LiveWeather/` only.

| Script | What it checks |
|---|---|
| `pulse.test.mjs` | The Pulse Advisor decision logic (`LiveWeather/pulse.js`) against hand-made weather: every level from "No umbrella needed" to "Stay indoors", profiles, warnings inside/outside the window, gear. No dependencies. |
| `sun.test.mjs` | The year-chart markers (`Solar.year` in `LiveWeather/sun.js`) at Arctic, Antarctic, near-circle, tropical and mid-latitude places: four blue dots inside the polar circles, two overhead days and two lows in the tropics, and which high and low get the larger dot. No dependencies. |
| `conditions.test.mjs` | When the condition label becomes "Stormy" or "Snowstorm" (`WX.stormy` in `LiveWeather/icons.js`): cyclone winds and rain bands, storm-type warnings, windstorm and deep-low criteria, and the cases that must stay "Showers" or "Thunderstorm". No dependencies. |
| `moon.test.mjs` | The lunar maths (`LiveWeather/moon.js`): the Moon covers the Sun during the 2017 and 2024 total eclipses, new/full/quarter times and a supermoon distance against published values, rise/set/transit consistency at three cities, and up-all-day/down-all-day at Svalbard. No dependencies. |
| `meteoalarm.test.mjs` | Which MeteoAlarm warnings reach a place (`meteoalarmWarnings` in `LiveWeather/hazards.js`): inside/outside area polygons, area-name matching (Kreis/County words, accents, whole words only, whole-country areas), and that one country's file never applies in another. No dependencies. |
| `meteoalarm_pipeline_test.py` | `pipeline/fetch_meteoalarm.py` against a hand-made feed (`fixtures/meteoalarm-sample.json`): drops expired, superseded, cancelled, exercise, all-clear and green messages, prefers English, collapses duplicates, keeps only https links, thins polygons. Run with `python3 tests/meteoalarm_pipeline_test.py`. |
| `smoke.mjs` | Serves `LiveWeather/` locally and drives it in Chromium with **every external API mocked** (`fixtures.mjs`: Open-Meteo, BigDataCloud, NWS, map tiles, `tropical.json`, `data/meteoalarm/de.json`). Five places/weather scenarios on a phone and a desktop viewport, every tab (Berlin must list its MeteoAlarm warning and not Munich's), then interactions: storm selection, forecast slider, full-screen map, settings (units, theme, layout), persistence, the on-device cache, the offline fallback and the HTTP 400 fallback. A resilience group checks that one failing section doesn't stop the page loading, that a start-up crash is shown on screen, that a page cached from the previous release reloads itself, that jittery PC positioning isn't treated as movement, that a distant cyclone with a country-wide GDACS Red rating doesn't push the Pulse Advisor to "dangerous weather", and that research stations show up in search (Esperanza, Vostok once, South Pole) with Antarctic places labelled "Antarctica", that a saved GPS fix is used at launch without asking for location (unless the browser already allows it). Fails on page errors, console errors, CSP violations, horizontal scrolling, or any JavaScript dialog — the fixtures carry XSS probes (`<img onerror>`, `<script>`, `javascript:` links). Screenshots go to `smoke-out/`. |

```bash
cd tests
npm install                       # Playwright
npx playwright install chromium   # once
npm test                          # all suites
node smoke.mjs ../smoke-out --only=interact   # one group
```

Python 3 must be on the PATH (the smoke test serves the site with `python3 -m http.server`).
