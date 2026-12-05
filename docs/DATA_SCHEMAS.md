# Bentrain Data Schemas (Lean Reference for AI Assistants)

This document provides schema definitions and small samples so AI assistants do not need to index or parse the multi-megabyte `data/*.json` files.

---

## 1. Station Model (`data/uk_stations.json`)
An array of 2,609 station objects:

```typescript
export interface Station {
  n: string;       // Name (e.g. "Edinburgh Waverley", "Abbey Wood")
  c: string;       // 3-letter CRS code (e.g. "EDB", "ABW")
  lat: number;     // Latitude (e.g. 51.49072)
  lon: number;     // Longitude (e.g. 0.12034)
  co: "England" | "Scotland" | "Wales"; // Country
  r: number[];     // Category ratings [1..5] across 10 scoring themes
}
```

### Sample Record:
```json
{
  "n": "Abbey Wood",
  "c": "ABW",
  "lat": 51.49072,
  "lon": 0.12034,
  "co": "England",
  "r": [3, 3, 4, 1, 3, 3, 3, 3, 1, 4]
}
```

---

## 2. Track Corridors Model (`data/nwr_corridors.json`)
A GeoJSON `FeatureCollection` representing Network Rail corridor segments:

```typescript
export interface CorridorFeature {
  type: "Feature";
  properties: {
    id: string;      // Unique corridor segment id
    elr: string;     // Engineer's Line Reference (e.g. "AAV", "ECML")
    start: number;   // Mileage start
    end: number;     // Mileage end
  };
  geometry: {
    type: "LineString";
    coordinates: [number, number][]; // [longitude, latitude] pairs
  };
}
```

---

## 3. Rover Model (`data/rovers.json`)
A lean relational model referencing stations by CRS and tracks by corridor IDs:

```typescript
export interface Rover {
  id: string;           // Slug key (e.g. "north_east_rover")
  name: string;         // Display name
  stations: string[];   // 3-letter CRS codes referencing data/uk_stations.json
  corridorIds: string[]; // Segment IDs referencing data/nwr_corridors.json
}
```

### Sample Record:
```json
{
  "id": "sample_rover",
  "name": "Sample Regional Rover",
  "stations": ["CAR", "LDS", "YRK", "NCL"],
  "corridorIds": ["9003000001", "9003000045"]
}
```

---

## 4. Network Rail CIF JSON (`darwin timetable/CIF_*.json.gz`)
Gzipped NDJSON (one JSON object per line):
- `{"TiplocV1": {"tiploc_code": "PADTON", "crs_code": "PAD", ...}}` — Maps TIPLOC to 3-letter CRS.
- `{"JsonScheduleV1": {...}}` — Passenger schedule record:
  - Top-level: `transaction_type` (`"Create"`), `CIF_stp_indicator` (`"P"`/`"O"`/`"N"`/`"C"`), `applicable_timetable` (`"Y"`), `CIF_train_uid`, `atoc_code` (2-letter TOC), `schedule_start_date`, `schedule_end_date` (`YYYY-MM-DD`), `schedule_days_runs` (7-char Mon–Sun bitmask e.g. `"1111100"`).
  - `schedule_segment`: `signalling_id` (headcode e.g. `"1T95"`), `schedule_location[]` (`location_type` `LO`/`LI`/`LT`, `tiploc_code`, `public_arrival`, `public_departure`, `arrival`, `departure`, `pass`, `platform`).
