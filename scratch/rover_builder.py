#!/usr/bin/env python3
import json
import math
import sys
import os
import re

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATIONS_PATH = os.path.join(BASE_DIR, 'data', 'uk_stations.json')
CORRIDORS_PATH = os.path.join(BASE_DIR, 'data', 'nwr_corridors.json')
ROVERS_PATH = os.path.join(BASE_DIR, 'data', 'rovers.json')

def load_data():
    with open(STATIONS_PATH, 'r', encoding='utf-8') as f:
        stations = json.load(f)
    with open(CORRIDORS_PATH, 'r', encoding='utf-8') as f:
        corridors = json.load(f)
    rovers = []
    if os.path.exists(ROVERS_PATH):
        with open(ROVERS_PATH, 'r', encoding='utf-8') as f:
            try:
                rovers = json.load(f)
            except Exception:
                rovers = []
    return stations, corridors, rovers

def haversine_km(lat1, lon1, lat2, lon2):
    R = 6371.0
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlambda = math.radians(lon2 - lon1)
    a = math.sin(dphi/2)**2 + math.cos(phi1)*math.cos(phi2)*math.sin(dlambda/2)**2
    return 2 * R * math.atan2(math.sqrt(a), math.sqrt(1 - a))

KNOWN_ALIASES = {
    'cark & cartmel': 'CAK',
    "hall-i'-th'-wood": 'HID',
    'hall i th wood': 'HID',
    'liverpool james street': 'LVJ',
    'coombe junction halt': 'COE',
    'chapelton (devon)': 'CPN',
    'chapelton': 'CPN',
    'gillingham dorset': 'GIL',
    'st james park (exeter)': 'SJP',
    'st keyne wishing well halt': 'SKN'
}

def normalize_station_name(name):
    s = name.strip()
    # Normalize variants
    s = s.replace('-upon-', '-on-').replace('-Upon-', '-On-')
    s = s.replace('-in-', ' in ').replace('-In-', ' in ')
    s = s.replace("’", "'")
    # Strip parenthetical annotations like (Yorks) or (South Yorkshire)
    s_no_paren = re.sub(r'\s*\([^)]*\)', '', s).strip()
    return s, s_no_paren

def resolve_stations(raw_inputs, stations):
    crs_map = {s['c'].upper(): s for s in stations}
    name_map = {s['n'].strip().lower(): s for s in stations}

    # Normalized lookup maps
    clean_name_map = {}
    for s in stations:
        norm_orig, norm_clean = normalize_station_name(s['n'])
        clean_name_map[norm_orig.lower()] = s
        clean_name_map[norm_clean.lower()] = s

    matched_crs = set()
    unmatched = []

    for item in raw_inputs:
        token = str(item).strip()
        if not token:
            continue
        upper_token = token.upper()
        lower_token = token.lower()

        if lower_token in KNOWN_ALIASES:
            matched_crs.add(KNOWN_ALIASES[lower_token])
        elif upper_token in crs_map:
            matched_crs.add(upper_token)
        elif lower_token in name_map:
            matched_crs.add(name_map[lower_token]['c'])
        else:
            n_orig, n_clean = normalize_station_name(token)
            if n_orig.lower() in KNOWN_ALIASES:
                matched_crs.add(KNOWN_ALIASES[n_orig.lower()])
            elif n_clean.lower() in KNOWN_ALIASES:
                matched_crs.add(KNOWN_ALIASES[n_clean.lower()])
            elif n_orig.lower() in clean_name_map:
                matched_crs.add(clean_name_map[n_orig.lower()]['c'])
            elif n_clean.lower() in clean_name_map:
                matched_crs.add(clean_name_map[n_clean.lower()]['c'])
            else:
                unmatched.append(token)
                unmatched.append(token)

    return sorted(list(matched_crs)), unmatched

def find_connecting_corridors(rover_crs_list, stations, corridors, max_dist_km=8.0):
    crs_set = set(rover_crs_list)
    rover_stations = [s for s in stations if s['c'] in crs_set]
    if not rover_stations:
        return []

    min_lat = min(s['lat'] for s in rover_stations) - 0.08
    max_lat = max(s['lat'] for s in rover_stations) + 0.08
    min_lon = min(s['lon'] for s in rover_stations) - 0.08
    max_lon = max(s['lon'] for s in rover_stations) + 0.08

    matched_ids = []

    for feat in corridors.get('features', []):
        coords = feat.get('geometry', {}).get('coordinates', [])
        if not coords or len(coords) < 2:
            continue

        # Bounding box filter
        in_bbox = False
        for lon, lat in coords:
            if min_lat <= lat <= max_lat and min_lon <= lon <= max_lon:
                in_bbox = True
                break
        if not in_bbox:
            continue

        start_lon, start_lat = coords[0]
        end_lon, end_lat = coords[-1]
        mid_lon, mid_lat = coords[len(coords) // 2]

        near_start = any(haversine_km(start_lat, start_lon, s['lat'], s['lon']) <= max_dist_km for s in rover_stations)
        near_end = any(haversine_km(end_lat, end_lon, s['lat'], s['lon']) <= max_dist_km for s in rover_stations)
        near_mid = any(haversine_km(mid_lat, mid_lon, s['lat'], s['lon']) <= max_dist_km for s in rover_stations)

        # Segment runs between or connects rover stations
        if (near_start and near_end) or (near_start and near_mid) or (near_end and near_mid):
            matched_ids.append(feat['properties']['id'])

    return sorted(list(set(matched_ids)))

def add_or_update_rover(rover_id, rover_name, raw_station_inputs, max_corridor_dist=8.0, extra_meta=None):
    stations, corridors, rovers = load_data()
    matched_crs, unmatched = resolve_stations(raw_station_inputs, stations)
    matched_corridors = find_connecting_corridors(matched_crs, stations, corridors, max_corridor_dist)

    existing_idx = next((i for i, r in enumerate(rovers) if r.get('id') == rover_id), None)
    base = rovers[existing_idx] if existing_idx is not None else {}

    new_rover = {
        "id": rover_id,
        "key": rover_id,
        "name": rover_name,
        "icon": base.get("icon", "🟣"),
        "type": base.get("type", "Rover"),
        "region": base.get("region", ""),
        "desc": base.get("desc", ""),
        "pricing": base.get("pricing", []),
        "restrictions": base.get("restrictions", ""),
        "stations": matched_crs,
        "corridorIds": matched_corridors
    }
    if extra_meta:
        new_rover.update(extra_meta)

    if existing_idx is not None:
        rovers[existing_idx] = new_rover
    else:
        rovers.append(new_rover)

    with open(ROVERS_PATH, 'w', encoding='utf-8') as f:
        json.dump(rovers, f, indent=2)

    return {
        "id": rover_id,
        "name": rover_name,
        "stations_count": len(matched_crs),
        "corridors_count": len(matched_corridors),
        "matched_crs": matched_crs,
        "unmatched": unmatched
    }
