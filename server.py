#!/usr/bin/env python3
"""
Lean UK Rail Timetable Backend for Bentraincode2.
Supports two data sources (auto-detected, CIF takes priority):
  1. CIF JSON (Network Rail Schedule full extract, multi-month)
     - darwin timetable/CIF_ALL_FULL_DAILY_toc-full.json.gz
  2. Darwin XML 48-hour snapshot (legacy fallback)
     - darwin timetable/PPTimetable_*_v8.xml.gz + *_ref_v4.xml.gz

Exposes:
  GET /api/trains             active trains at ?at= timestamp (default: now)
  GET /api/trains/<id>        corridor polyline for a journey
  GET /api/stations/<crs>/board  departure board at ?at= timestamp
Zero external dependencies (Python 3 stdlib only).
"""

import gc
import gzip
import json
import math
import os
import pickle
import xml.etree.ElementTree as ET
from datetime import datetime, date, timedelta
from functools import lru_cache
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parent
DARWIN_DIR = ROOT / "darwin timetable"
STATIONS_FILE = ROOT / "data" / "uk_stations.json"
CORRIDORS_FILE = ROOT / "data" / "nwr_corridors.json"
UK_TZ = ZoneInfo("Europe/London")
PORT = int(os.environ.get("PORT", "8000"))

# Global in-memory compact index
STATIONS = {}          # crs -> (name, lat, lon)
CORRIDOR_BUCKETS = {}  # (gx, gy) -> list of [(lat, lon), ...]
# CIF mode: JOURNEYS holds template records with days_run/date-range instead of ssd
# Darwin mode: JOURNEYS holds per-day records with ssd
JOURNEYS = []
JOURNEY_BY_ID = {}     # uid/rid -> journey dict
CIF_MODE = False       # True when using the multi-month CIF JSON file

# CIF days_run bitmask: index 0=Mon, 1=Tue, 2=Wed, 3=Thu, 4=Fri, 5=Sat, 6=Sun
_DOW_MAP = {0: 0, 1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 6}  # weekday() -> bitmask pos

# Known TOC names (supplement CIF which omits full names)
_TOC_NAMES = {
    "GW": "Great Western Railway", "GR": "LNER", "VT": "Avanti West Coast",
    "XC": "CrossCountry", "NT": "Northern", "TP": "TransPennine Express",
    "EM": "East Midlands Railway", "SE": "Southeastern", "SW": "South Western Railway",
    "SN": "Southern", "TL": "Thameslink", "GX": "Gatwick Express",
    "LE": "Greater Anglia", "CH": "Chiltern Railways", "SR": "ScotRail",
    "AW": "Transport for Wales", "LM": "West Midlands Railway", "CC": "c2c",
    "LO": "London Overground", "XR": "Elizabeth line", "CS": "Caledonian Sleeper",
    "HX": "Heathrow Express", "HT": "Hull Trains", "GC": "Grand Central",
    "LD": "Lumo", "ME": "Merseyrail", "GN": "Great Northern", "TW": "Avanti",
    "IL": "Island Line", "ES": "Eurostar",
}


def _strip_ns(tag: str) -> str:
    return tag.rsplit("}", 1)[-1] if "}" in tag else tag


def _parse_hhmm(val: str) -> int | None:
    if not val or ":" not in val:
        return None
    try:
        parts = val.split(":")
        h, m = int(parts[0]), int(parts[1])
        s = int(parts[2]) if len(parts) > 2 else 0
        return h * 3600 + m * 60 + s
    except ValueError:
        return None


def _fmt_hhmm(val: str) -> str:
    """Normalise HH:MM:SS or HHMM or HH:MM to HH:MM."""
    if not val:
        return ""
    val = val.strip()
    if len(val) == 4 and val.isdigit():
        return f"{val[:2]}:{val[2:]}"
    if ":" not in val:
        return ""
    parts = val.split(":")
    return f"{parts[0]}:{parts[1]}" if len(parts) >= 2 else val


def load_stations() -> dict:
    with open(STATIONS_FILE, "r", encoding="utf-8") as f:
        data = json.load(f)
    stations = {}
    for st in data:
        crs = st.get("c")
        if crs:
            stations[crs] = (st["n"], float(st["lat"]), float(st["lon"]))
    return stations


def load_corridors() -> dict:
    """Index corridor polylines into 0.1-deg spatial buckets for fast lookup."""
    buckets = {}
    if not CORRIDORS_FILE.exists():
        return buckets
    with open(CORRIDORS_FILE, "r", encoding="utf-8") as f:
        data = json.load(f)
    for feat in data.get("features", []):
        geom = feat.get("geometry") or {}
        if geom.get("type") != "LineString":
            continue
        coords = [(float(c[1]), float(c[0])) for c in geom.get("coordinates", [])]
        if len(coords) < 2:
            continue
        seen_cells = set()
        for lat, lon in coords:
            cell = (round(lat, 1), round(lon, 1))
            if cell not in seen_cells:
                seen_cells.add(cell)
                buckets.setdefault(cell, []).append(coords)
    return buckets


@lru_cache(maxsize=8192)
def _segment_polyline(crs_a: str, crs_b: str) -> tuple:
    """Return a polyline [(lat, lon), ...] between two stations using corridor data if close."""
    _, lat_a, lon_a = STATIONS[crs_a]
    _, lat_b, lon_b = STATIONS[crs_b]
    direct = ((lat_a, lon_a), (lat_b, lon_b))

    cell_a = (round(lat_a, 1), round(lon_a, 1))
    candidates = CORRIDOR_BUCKETS.get(cell_a, [])
    best_slice = None
    best_err = 0.0004

    for poly in candidates:
        ia = min(range(len(poly)), key=lambda i: (poly[i][0] - lat_a) ** 2 + (poly[i][1] - lon_a) ** 2)
        ea = (poly[ia][0] - lat_a) ** 2 + (poly[ia][1] - lon_a) ** 2
        if ea > best_err:
            continue
        ib = min(range(len(poly)), key=lambda i: (poly[i][0] - lat_b) ** 2 + (poly[i][1] - lon_b) ** 2)
        eb = (poly[ib][0] - lat_b) ** 2 + (poly[ib][1] - lon_b) ** 2
        if eb > best_err or ia == ib:
            continue
        err = ea + eb
        if err < best_err:
            best_err = err
            step = 1 if ia <= ib else -1
            pts = [(lat_a, lon_a)] + poly[ia:ib + step:step] + [(lat_b, lon_b)]
            best_slice = tuple(pts)

    return best_slice or direct


def interpolate_along_poly(poly: tuple, t: float) -> tuple[float, float]:
    """Interpolate [lat, lon] at fraction t in [0, 1] along a polyline."""
    if t <= 0.0 or len(poly) < 2:
        return poly[0]
    if t >= 1.0:
        return poly[-1]

    dists = []
    total = 0.0
    for i in range(len(poly) - 1):
        d = math.hypot(poly[i + 1][0] - poly[i][0], poly[i + 1][1] - poly[i][1])
        dists.append(d)
        total += d
    if total <= 0.0:
        return poly[0]

    target = t * total
    acc = 0.0
    for i, d in enumerate(dists):
        if acc + d >= target and d > 0:
            frac = (target - acc) / d
            lat = poly[i][0] + (poly[i + 1][0] - poly[i][0]) * frac
            lon = poly[i][1] + (poly[i + 1][1] - poly[i][1]) * frac
            return (round(lat, 5), round(lon, 5))
        acc += d
    return poly[-1]


def _bearing_deg(p1: tuple[float, float], p2: tuple[float, float]) -> float:
    """Geographic bearing in degrees (0 = North, 90 = East, clockwise)."""
    d_lat = p2[0] - p1[0]
    mid_lat = math.radians((p1[0] + p2[0]) * 0.5)
    d_lon = (p2[1] - p1[1]) * math.cos(mid_lat)
    if abs(d_lat) < 1e-9 and abs(d_lon) < 1e-9:
        return 0.0
    return round((math.degrees(math.atan2(d_lon, d_lat)) + 360.0) % 360.0, 1)


# ---------------------------------------------------------------------------
# CIF JSON parsing (multi-month Network Rail Schedule extract)
# ---------------------------------------------------------------------------

def _cif_time_to_sec(val: str) -> int | None:
    """Convert CIF time string 'HHMM' or 'HHMMSS' or 'HH:MM' to seconds."""
    if not val:
        return None
    val = val.strip().replace(":", "").replace("H", "30")  # 'H' = half-minute
    if len(val) >= 4:
        try:
            h, m = int(val[:2]), int(val[2:4])
            s = int(val[4:6]) if len(val) >= 6 else 0
            return h * 3600 + m * 60 + s
        except ValueError:
            return None
    return None


def _cif_time_fmt(val: str) -> str:
    """Format CIF time string to HH:MM."""
    if not val:
        return ""
    val = val.strip().replace("H", "")
    if len(val) >= 4:
        return f"{val[:2]}:{val[2:4]}"
    return ""


def build_index_cif(cif_files: list[Path] | Path) -> tuple[list, dict, dict]:
    """Stream-parse one or more Network Rail CIF JSON (NDJSON) files into the journey schema."""
    files = [cif_files] if isinstance(cif_files, Path) else list(cif_files)
    tpl_to_crs: dict[str, str] = {}
    journeys: list[dict] = []
    by_id: dict[str, dict] = {}
    skipped = 0

    for cif_file in files:
        with gzip.open(cif_file, "rb") as f:
            for raw_line in f:
                raw_line = raw_line.strip()
                if not raw_line:
                    continue
                try:
                    obj = json.loads(raw_line)
                except json.JSONDecodeError:
                    continue

                # --- TIPLOC records (build tpl_to_crs) ---
                tiploc = obj.get("TiplocV1")
                if tiploc:
                    tpl = tiploc.get("tiploc_code", "").strip()
                    crs = (tiploc.get("crs_code") or "").strip().upper()
                    if tpl and crs and crs in STATIONS:
                        tpl_to_crs[tpl] = crs
                    continue

                # --- Schedule records ---
                sv = obj.get("JsonScheduleV1")
                if not sv:
                    continue

                if sv.get("transaction_type") != "Create":
                    continue
                if sv.get("CIF_stp_indicator") == "C":
                    continue
                if sv.get("applicable_timetable") != "Y":
                    continue

                runs_from_str = sv.get("schedule_start_date", "")
                runs_to_str = sv.get("schedule_end_date", "")
                days_run = sv.get("schedule_days_runs", "0000000")
                if not runs_from_str or not days_run or days_run == "0000000":
                    skipped += 1
                    continue

                try:
                    runs_from = date.fromisoformat(runs_from_str)
                    runs_to = date.fromisoformat(runs_to_str) if runs_to_str else runs_from
                except ValueError:
                    skipped += 1
                    continue

                seg = sv.get("schedule_segment") or {}
                toc_code = (sv.get("atoc_code") or seg.get("atoc_code") or "").strip().upper()
                headcode = (seg.get("signalling_id") or sv.get("CIF_train_uid") or "").strip()
                uid = (sv.get("CIF_train_uid") or headcode).strip()

                locs = seg.get("schedule_location") or []
                stops: list[tuple] = []
                prev_sec = -1

                for loc in locs:
                    tpl = (loc.get("tiploc_code") or "").strip()
                    crs = tpl_to_crs.get(tpl)
                    if not crs:
                        continue

                    raw_arr = loc.get("public_arrival") or loc.get("arrival") or ""
                    raw_dep = loc.get("public_departure") or loc.get("departure") or ""
                    raw_pass = loc.get("pass") or ""

                    arr_s = _cif_time_to_sec(raw_arr or raw_pass)
                    dep_s = _cif_time_to_sec(raw_dep or raw_pass)
                    t_ref = dep_s if dep_s is not None else arr_s
                    if t_ref is None:
                        continue

                    if prev_sec >= 0:
                        if arr_s is not None and arr_s < prev_sec - 3600:
                            arr_s += 86400
                        if dep_s is not None and dep_s < prev_sec - 3600:
                            dep_s += 86400
                    t_ref = dep_s if dep_s is not None else arr_s
                    prev_sec = t_ref

                    if arr_s is None:
                        arr_s = dep_s
                    if dep_s is None:
                        dep_s = arr_s

                    calling = not bool(loc.get("pass"))
                    plat = (loc.get("platform") or "").strip()
                    arr_fmt = _cif_time_fmt(raw_arr) if raw_arr else ""
                    dep_fmt = _cif_time_fmt(raw_dep) if raw_dep else ""
                    stops.append((crs, arr_s, dep_s, calling, plat, arr_fmt, dep_fmt))

                if len(stops) < 2 or sum(1 for s in stops if s[3]) < 2:
                    skipped += 1
                    continue

                calling_stops = [s for s in stops if s[3]]
                operator = _TOC_NAMES.get(toc_code, toc_code or "National Rail")

                j = {
                    "id": uid,
                    "headcode": headcode,
                    "toc": toc_code,
                    "operator": operator,
                    "origin": STATIONS[calling_stops[0][0]][0],
                    "destination": STATIONS[calling_stops[-1][0]][0],
                    "start_sec": stops[0][2],
                    "end_sec": stops[-1][1],
                    "stops": stops,
                    "runs_from": runs_from,
                    "runs_to": runs_to,
                    "days_run": days_run,
                }
                journeys.append(j)
                by_id[uid] = j

    return journeys, by_id, tpl_to_crs


def _journey_runs_on(j: dict, d: date) -> bool:
    """Return True if this CIF journey runs on date d."""
    if d < j["runs_from"] or d > j["runs_to"]:
        return False
    dow = d.weekday()  # 0=Mon ... 6=Sun
    return j["days_run"][dow] == "1"


# ---------------------------------------------------------------------------
# Darwin XML parsing (48-hour snapshot fallback)
# ---------------------------------------------------------------------------

def find_darwin_files() -> tuple[Path, Path]:
    refs = sorted(DARWIN_DIR.glob("*_ref_*.xml.gz"))
    tts = sorted(p for p in DARWIN_DIR.glob("*.xml.gz") if "_ref_" not in p.name and "CIF" not in p.name)
    if not refs or not tts:
        raise FileNotFoundError(f"Missing Darwin .xml.gz files in {DARWIN_DIR}")
    return refs[-1], tts[-1]


def build_index_darwin() -> tuple[list, dict]:
    tpl_to_crs: dict[str, str] = {}
    tocs: dict[str, str] = {}
    ref_file, tt_file = find_darwin_files()

    with gzip.open(ref_file, "rb") as gz:
        for _, elem in ET.iterparse(gz, events=("end",)):
            tag = _strip_ns(elem.tag)
            if tag == "LocationRef":
                crs = elem.attrib.get("crs")
                tpl = elem.attrib.get("tpl")
                if tpl and crs and crs in STATIONS:
                    tpl_to_crs[tpl] = crs
            elif tag == "TocRef":
                toc = elem.attrib.get("toc")
                name = elem.attrib.get("tocname")
                if toc and name:
                    tocs[toc] = name
            elem.clear()

    journeys: list[dict] = []
    by_id: dict[str, dict] = {}

    with gzip.open(tt_file, "rb") as gz:
        for _, elem in ET.iterparse(gz, events=("end",)):
            if _strip_ns(elem.tag) != "Journey":
                continue
            attrib = elem.attrib
            if attrib.get("isPassengerSvc") == "false" or attrib.get("trainCat") == "BS" or attrib.get("status") == "B":
                elem.clear()
                continue
            ssd = attrib.get("ssd")
            if not ssd:
                elem.clear()
                continue

            stops: list[tuple] = []
            prev_sec = -1
            for child in elem:
                ctag = _strip_ns(child.tag)
                if ctag not in ("OR", "IP", "OPIP", "PP", "DT"):
                    continue
                tpl = child.attrib.get("tpl")
                crs = tpl_to_crs.get(tpl)
                if not crs:
                    continue
                raw_arr = child.attrib.get("pta") or child.attrib.get("wta") or ""
                raw_dep = child.attrib.get("ptd") or child.attrib.get("wtd") or ""
                raw_pass = child.attrib.get("wtp") or ""
                arr_s = _parse_hhmm(raw_arr or raw_pass)
                dep_s = _parse_hhmm(raw_dep or raw_pass)
                t_ref = dep_s if dep_s is not None else arr_s
                if t_ref is None:
                    continue
                if prev_sec >= 0:
                    if arr_s is not None and arr_s < prev_sec - 3600:
                        arr_s += 86400
                    if dep_s is not None and dep_s < prev_sec - 3600:
                        dep_s += 86400
                t_ref = dep_s if dep_s is not None else arr_s
                prev_sec = t_ref
                if arr_s is None:
                    arr_s = dep_s
                if dep_s is None:
                    dep_s = arr_s
                calling = ctag != "PP"
                plat = child.attrib.get("plat") or ""
                stops.append((crs, arr_s, dep_s, calling, plat, _fmt_hhmm(raw_arr), _fmt_hhmm(raw_dep)))

            if len(stops) >= 2 and sum(1 for s in stops if s[3]) >= 2:
                calling_stops = [s for s in stops if s[3]]
                toc_code = attrib.get("toc", "")
                rid = attrib.get("rid", "")
                j = {
                    "id": rid,
                    "headcode": attrib.get("trainId", ""),
                    "ssd": ssd,
                    "toc": toc_code,
                    "operator": tocs.get(toc_code, toc_code or "National Rail"),
                    "origin": STATIONS[calling_stops[0][0]][0],
                    "destination": STATIONS[calling_stops[-1][0]][0],
                    "start_sec": stops[0][2],
                    "end_sec": stops[-1][1],
                    "stops": stops,
                }
                journeys.append(j)
                if rid:
                    by_id[rid] = j
            elem.clear()

    return journeys, by_id


# ---------------------------------------------------------------------------
# Main index builder — auto-detects CIF vs Darwin
# ---------------------------------------------------------------------------

def build_index() -> None:
    global STATIONS, CORRIDOR_BUCKETS, JOURNEYS, JOURNEY_BY_ID, CIF_MODE
    STATIONS = load_stations()
    CORRIDOR_BUCKETS = load_corridors()

    cif_files = sorted(DARWIN_DIR.glob("CIF_*.json.gz"))
    if cif_files:
        sig = (3, tuple((f.name, st.st_size, st.st_mtime_ns) for f in cif_files for st in (f.stat(),)))
        total_mb = sum(f.stat().st_size for f in cif_files) // 1_048_576
        cache_file = DARWIN_DIR / ".cif_index_cache.pkl"
        loaded = False
        if cache_file.exists():
            try:
                with open(cache_file, "rb") as cf:
                    if pickle.load(cf) == sig:
                        cached = pickle.load(cf)
                        JOURNEYS = cached["journeys"]
                        JOURNEY_BY_ID = {j["id"]: j for j in JOURNEYS}
                        tpl_count = cached.get("tpl_count", 0)
                        loaded = True
                        print(f"[cif] Loaded cached index ({len(STATIONS)} stations, {tpl_count} TIPLOCs, {len(JOURNEYS)} schedules)")
            except Exception:
                loaded = False
        if not loaded:
            print(f"[cif] Loading {len(cif_files)} CIF file(s) ({total_mb} MB)…")
            journeys, by_id, tpl_to_crs = build_index_cif(cif_files)
            JOURNEYS = journeys
            JOURNEY_BY_ID = by_id
            print(f"[cif] Indexed {len(STATIONS)} stations, {len(tpl_to_crs)} TIPLOCs, {len(JOURNEYS)} schedules (multi-day CIF)")
            try:
                tmp_cache = DARWIN_DIR / ".cif_index_cache.pkl.tmp"
                gc.collect()
                with open(tmp_cache, "wb") as cf:
                    pickle.dump(sig, cf, protocol=pickle.HIGHEST_PROTOCOL)
                    pickle.dump({"journeys": journeys, "tpl_count": len(tpl_to_crs)}, cf, protocol=pickle.HIGHEST_PROTOCOL)
                os.replace(tmp_cache, cache_file)
                print(f"[cif] Saved index cache -> {cache_file.name}")
            except OSError as exc:
                print(f"[cif] Cache write skipped: {exc}")
        CIF_MODE = True
    else:
        print("[darwin] No CIF file found — falling back to Darwin XML snapshot")
        journeys, by_id = build_index_darwin()
        JOURNEYS = journeys
        JOURNEY_BY_ID = by_id
        CIF_MODE = False
        print(f"[darwin] Indexed {len(STATIONS)} stations, {len(JOURNEYS)} passenger journeys")


# ---------------------------------------------------------------------------
# Active trains computation (shared by both modes)
# ---------------------------------------------------------------------------

def get_active_trains(now: datetime | None = None) -> list[dict]:
    now = now or datetime.now(UK_TZ)
    today = now.date()
    yest = today - timedelta(days=1)
    sec_today = now.hour * 3600 + now.minute * 60 + now.second

    trains = []
    for j in JOURNEYS:
        # Determine which day's clock to use for this journey
        if CIF_MODE:
            if _journey_runs_on(j, today):
                t_now = sec_today
            elif _journey_runs_on(j, yest) and j["end_sec"] > 86400:
                # overnight service starting yesterday
                t_now = sec_today + 86400
            else:
                continue
        else:
            today_str = today.isoformat()
            yest_str = yest.isoformat()
            if j["ssd"] == today_str:
                t_now = sec_today
            elif j["ssd"] == yest_str:
                t_now = sec_today + 86400
            else:
                continue

        if not (j["start_sec"] <= t_now <= j["end_sec"]):
            continue

        stops = j["stops"]
        lat, lng = STATIONS[stops[0][0]][1], STATIONS[stops[0][0]][2]
        bearing = 0.0
        at_station = False

        for i in range(len(stops)):
            crs_i, arr_i, dep_i, _, _, _, _ = stops[i]
            if arr_i <= t_now <= dep_i:
                lat, lng = STATIONS[crs_i][1], STATIONS[crs_i][2]
                at_station = True
                if i < len(stops) - 1:
                    poly = _segment_polyline(crs_i, stops[i + 1][0])
                    bearing = _bearing_deg(poly[0], interpolate_along_poly(poly, 0.05))
                elif i > 0:
                    poly = _segment_polyline(stops[i - 1][0], crs_i)
                    bearing = _bearing_deg(interpolate_along_poly(poly, 0.95), poly[-1])
                break
            if i < len(stops) - 1:
                crs_n, arr_n, _, _, _, _, _ = stops[i + 1]
                if dep_i <= t_now <= arr_n:
                    span = max(1, arr_n - dep_i)
                    frac = (t_now - dep_i) / span
                    poly = _segment_polyline(crs_i, crs_n)
                    lat, lng = interpolate_along_poly(poly, frac)
                    step = 0.02
                    if frac >= step:
                        p_prev = interpolate_along_poly(poly, frac - step)
                        bearing = _bearing_deg(p_prev, (lat, lng))
                    else:
                        p_next = interpolate_along_poly(poly, min(1.0, frac + step))
                        bearing = _bearing_deg((lat, lng), p_next)
                    break

        next_stop = j["destination"]
        next_time = ""
        plat = ""
        calling_list = []
        for crs_s, arr_s, dep_s, calling, s_plat, arr_str, dep_str in stops:
            if not calling:
                continue
            passed = dep_s <= t_now
            calling_list.append({
                "crs": crs_s,
                "name": STATIONS[crs_s][0],
                "arr": arr_str,
                "dep": dep_str,
                "calling": True,
                "passed": passed,
            })
            if not passed and next_time == "":
                next_stop = STATIONS[crs_s][0]
                next_time = arr_str or dep_str
                plat = s_plat

        trains.append({
            "id": j["id"],
            "headcode": j["headcode"],
            "toc": j["toc"],
            "operator": j["operator"],
            "lat": lat,
            "lng": lng,
            "bearing": bearing,
            "origin": j["origin"],
            "destination": j["destination"],
            "nextStop": next_stop,
            "nextTime": next_time,
            "platform": plat,
            "status": "At station" if at_station else "On time",
            "delayMins": 0,
            "stops": calling_list,
        })
    return trains


def get_station_board(crs: str, now: datetime | None = None, limit: int = 8) -> dict | None:
    """Return previous and upcoming departures/arrivals at a station around `now`."""
    crs = crs.upper()
    if crs not in STATIONS:
        return None
    now = now or datetime.now(UK_TZ)
    today = now.date()
    yest = today - timedelta(days=1)
    sec_today = now.hour * 3600 + now.minute * 60 + now.second

    prev_rows = []
    next_rows = []
    for j in JOURNEYS:
        # Resolve t_now for this journey (CIF or Darwin)
        if CIF_MODE:
            if _journey_runs_on(j, today):
                t_now = sec_today
            elif _journey_runs_on(j, yest) and j["end_sec"] > 86400:
                t_now = sec_today + 86400
            else:
                continue
        else:
            today_str = today.isoformat()
            yest_str = yest.isoformat()
            if j.get("ssd") == today_str:
                t_now = sec_today
            elif j.get("ssd") == yest_str:
                t_now = sec_today + 86400
            else:
                continue

        for stop_crs, arr_s, dep_s, calling, plat, arr_str, dep_str in j["stops"]:
            if not calling or stop_crs != crs:
                continue
            ev_sec = dep_s if dep_s is not None else arr_s
            ev_str = dep_str or arr_str
            if not ev_str:
                continue
            row = {
                "id": j["id"],
                "headcode": j["headcode"],
                "toc": j["toc"],
                "operator": j["operator"],
                "origin": j["origin"],
                "destination": j["destination"],
                "arr": arr_str,
                "dep": dep_str,
                "time": ev_str,
                "platform": plat,
                "delta": ev_sec - t_now,
            }
            if ev_sec < t_now:
                if t_now - ev_sec <= 7200:
                    prev_rows.append(row)
            else:
                if ev_sec - t_now <= 10800:
                    next_rows.append(row)

    prev_rows.sort(key=lambda r: r["delta"])
    next_rows.sort(key=lambda r: r["delta"])
    return {
        "crs": crs,
        "name": STATIONS[crs][0],
        "lat": STATIONS[crs][1],
        "lon": STATIONS[crs][2],
        "at": now.isoformat(timespec="seconds"),
        "prev": prev_rows[-limit:],
        "next": next_rows[:limit],
    }


def get_train_route(rid: str) -> list[list[float]] | None:
    """Assemble full origin->destination corridor polyline for a journey ID."""
    j = JOURNEY_BY_ID.get(rid)
    if not j:
        return None
    stops = j["stops"]
    route = []
    for i in range(len(stops) - 1):
        seg = _segment_polyline(stops[i][0], stops[i + 1][0])
        for pt in seg:
            if not route or route[-1][0] != pt[0] or route[-1][1] != pt[1]:
                route.append([pt[0], pt[1]])
    return route


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def end_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        super().end_headers()

    def _send_json(self, code: int, obj: dict) -> None:
        payload = json.dumps(obj, separators=(",", ":")).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        if path == "/api/trains":
            qs = parse_qs(parsed.query)
            at_raw = (qs.get("at") or [""])[0].strip()
            simulated = False
            if at_raw:
                try:
                    now = datetime.fromisoformat(at_raw)
                    if now.tzinfo is None:
                        now = now.replace(tzinfo=UK_TZ)
                    else:
                        now = now.astimezone(UK_TZ)
                    simulated = True
                except ValueError:
                    self._send_json(400, {"error": "invalid_at_timestamp"})
                    return
            else:
                now = datetime.now(UK_TZ)
            trains = get_active_trains(now)
            self._send_json(200, {
                "generatedAt": now.isoformat(timespec="seconds"),
                "simulated": simulated,
                "count": len(trains),
                "trains": trains,
            })
            return
        if path.startswith("/api/trains/"):
            rid = unquote(path[len("/api/trains/"):]).strip("/")
            j = JOURNEY_BY_ID.get(rid)
            route = get_train_route(rid)
            if route is None or j is None:
                self._send_json(404, {"error": "train_not_found"})
            else:
                stops = [
                    {
                        "crs": s[0],
                        "name": STATIONS[s[0]][0],
                        "lat": STATIONS[s[0]][1],
                        "lon": STATIONS[s[0]][2],
                        "arr": s[5],
                        "dep": s[6],
                        "platform": s[4],
                    }
                    for s in j["stops"] if s[3] and s[0] in STATIONS
                ]
                self._send_json(200, {"id": rid, "route": route, "stops": stops})
            return
        if path.startswith("/api/stations/") and path.endswith("/board"):
            crs = unquote(path[len("/api/stations/"):-len("/board")]).strip("/")
            qs = parse_qs(parsed.query)
            at_raw = (qs.get("at") or [""])[0].strip()
            if at_raw:
                try:
                    now = datetime.fromisoformat(at_raw)
                    now = now.replace(tzinfo=UK_TZ) if now.tzinfo is None else now.astimezone(UK_TZ)
                except ValueError:
                    self._send_json(400, {"error": "invalid_at_timestamp"})
                    return
            else:
                now = datetime.now(UK_TZ)
            board = get_station_board(crs, now)
            if board is None:
                self._send_json(404, {"error": "station_not_found"})
            else:
                self._send_json(200, board)
            return
        if path == "/health":
            self._send_json(200, {"ok": True, "journeys": len(JOURNEYS)})
            return
        if path == "/":
            self.path = "/benrailcodemain.html"
        return super().do_GET()

    def log_message(self, format, *args):
        pass


if __name__ == "__main__":
    build_index()
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print(f"[server] Listening on http://localhost:{PORT} (GET /api/trains)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[server] Stopped.")
