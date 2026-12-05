# Bentrain — Lean Agent Guide

Static-first UK rail map + live/simulated CIF timetable backend. Zero external dependencies (Python 3 stdlib + Leaflet + vanilla JS).

## Repo Map
- `server.py` — HTTP server (`:8000`) + Network Rail CIF JSON parser (`build_index_cif`), binary index cache, train interpolation, and station boards.
- `benrailcodemain.html` — Single-page map shell, HUD controls, clock bar + scrubber popup, station board card.
- `css/app.css` — Core map & layout styles.
- `css/trains-hud.css` — Live trains HUD, clock scrubber popup, operator pills, station board styles.
- `js/map-core.js` — Leaflet map, basemaps, station/corridor rendering, thematic scoring.
- `js/data-loader.js` — Loads `data/uk_stations.json`, `data/nwr_corridors.json`, `data/rovers.json`.
- `js/rovers-catalog.js`, `js/journey-fares.js` — Rover explorer & fare lookup UI.
- `js/clock-scrubber.js` — Clickable clock pill & scroll/type date-time scrubber popup.
- `js/train-tracker.js` — Live train arrow rendering, operator filter, keyboard hopping (`Space`/`←`/`→`/`↓`/`↑`), station board.
- `docs/DATA_SCHEMAS.md` — Schemas for JSON/CIF data (read instead of inspecting raw data files).

## Rules for Minimal-Token Edits
1. **Never read or grep** `js/station-bank.js` (256 KB, 1 line), `data/*.json`, or `darwin timetable/*`.
2. **Search first, slice second:** Use `rg -n` to locate functions, then `read_file` with `StartLine`/`EndLine`.
3. **API Endpoints (`server.py`):**
   - `GET /api/trains[?at=YYYY-MM-DDTHH:MM:SS]` — Active trains + interpolated lat/lng/bearing.
   - `GET /api/trains/<id>` — Full stop list & polyline for one train.
   - `GET /api/stations/<crs>/board[?at=...]` — Previous/upcoming departures & arrivals.
   - `GET /health` — Server status & journey count.

## Fast Verification Commands
- JS syntax: `node --check js/train-tracker.js js/clock-scrubber.js`
- Python syntax: `python3 -m py_compile server.py`
- Run server: `python3 server.py` (loads cached CIF index in ~1–2s after first build)
