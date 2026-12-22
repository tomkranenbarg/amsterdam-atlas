#!/usr/bin/env python3
"""Build processed GeoJSON/JSON data for the Interactive Amsterdam Learning Map.

Data sources:
  1. Gemeente Amsterdam official administrative divisions (Kernregistratie Gebieden,
     post-2022, Weesp excluded): Stadsdelen (8), Gebieden (24 + Westpoort),
     Wijken, Buurten.
  2. OpenStreetMap (Geofabrik Noord-Holland PBF) clipped to Amsterdam:
     - Base map: major water & canals, major parks, motorways (A10/A2/A4/A9/A5/A8),
       rail lines & major NS stations.
     - Named city streets with OSM highway class, S-route refs (S100-S118),
       GVB tram & bus route counts, metro station proximity, and POI activity.
  3. Dutch & English Wikipedia + Wikimedia Pageviews API:
     - Cultural fame signals (article presence, length, interlanguage links, views)
       and concise 1-2 sentence descriptions for the Inspector card.

Outputs (written to data/processed/):
  - areas.json
  - basemap.json
  - streets.json
"""

from __future__ import annotations

import collections
import concurrent.futures
import json
import math
import os
import re
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

import osmium
import shapely
from shapely import wkb
from shapely.geometry import LineString, MultiLineString, MultiPolygon, Point, Polygon, shape
from shapely.ops import linemerge, polylabel, unary_union
from shapely.prepared import prep

ROOT = Path(__file__).resolve().parent.parent
RAW_DIR = ROOT / "data" / "raw"
PROC_DIR = ROOT / "data" / "processed"
RAW_DIR.mkdir(parents=True, exist_ok=True)
PROC_DIR.mkdir(parents=True, exist_ok=True)

USER_AGENT = "AmsterdamLearningMap/1.0 (https://github.com/local/amsterdam-map)"
GEOFABRIK_URL = "https://download.geofabrik.de/europe/netherlands/noord-holland-latest.osm.pbf"
AMS_GEOJSON_BASE = "https://maps.amsterdam.nl/open_geodata/geojson_lnglat.php?KAARTLAAG={layer}&THEMA=gebiedsindeling"

# Bbox covering the 8 contiguous Amsterdam stadsdelen (Weesp excluded)
AMS_BBOX = (4.72, 52.275, 5.085, 52.435)
METERS_PER_DEG_LAT = 111_320.0
METERS_PER_DEG_LON = 111_320.0 * math.cos(math.radians(52.3676))

RESIDENTIAL_STADSDELEN = {
    "Centrum", "West", "Nieuw-West", "Zuid", "Oost", "Noord", "Zuidoost"
}

ICONIC_PARK_NAMES = {
    "vondelpark", "amsterdamse bos", "rembrandtpark", "oosterpark", "westerpark",
    "beatrixpark", "amstelpark", "flevopark", "noorderpark", "sarphatipark",
    "sloterpark", "gaasperpark", "nelson mandelapark", "park frankendael",
    "martin luther kingpark", "gijsbrecht van aemstelpark", "diemerpark",
    "gerbrandypark", "erasmuspark", "willem de zwijgerplantsoen", "wertheimpark",
    "schellingwouderpark", "vreugdenhof", "oeverlanden",
}

MAJOR_NS_STATIONS = {
    "amsterdam centraal": "Centraal",
    "amsterdam zuid": "Zuid",
    "amsterdam sloterdijk": "Sloterdijk",
    "amsterdam amstel": "Amstel",
    "amsterdam bijlmer arena": "Bijlmer ArenA",
    "amsterdam lelylaan": "Lelylaan",
    "amsterdam muiderpoort": "Muiderpoort",
    "amsterdam rai": "RAI",
    "amsterdam science park": "Science Park",
    "amsterdam holendrecht": "Holendrecht",
}

STREET_ALIASES = {
    "pc hooftstraat": "pieter cornelisz hooftstraat",
    "p c hooftstraat": "pieter cornelisz hooftstraat",
    "de boelelaan": "boelelaan",
    "j h hisinklaan": "j h hissinklaan",
    "mr treublaan": "meester treublaan",
    "dr jan van breemenstraat": "dokter jan van breemenstraat",
    "burg de vlugtlaan": "burgemeester de vlugtlaan",
    "burg vleeuwenlaan": "burgemeester van leeuwenlaan",
    "f bolstraat": "ferdinand bolstraat",
}


def log(msg: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def http_get_json(url: str, timeout: int = 25) -> Any:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def download_file(url: str, dest: Path) -> None:
    if dest.exists() and dest.stat().st_size > 1_000_000:
        log(f"Using cached {dest.name} ({dest.stat().st_size / 1e6:.1f} MB)")
        return
    log(f"Downloading {url} -> {dest.name} ...")
    tmp = dest.with_suffix(dest.suffix + ".part")
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=180) as resp, open(tmp, "wb") as f:
        total = int(resp.headers.get("Content-Length", 0))
        done = 0
        last_pct = -1
        while True:
            chunk = resp.read(1024 * 1024)
            if not chunk:
                break
            f.write(chunk)
            done += len(chunk)
            if total > 0:
                pct = int(done * 100 / total)
                if pct >= last_pct + 20:
                    last_pct = pct
                    log(f"  {pct}% ({done / 1e6:.1f}/{total / 1e6:.1f} MB)")
    tmp.replace(dest)
    log(f"Downloaded {dest.name} ({dest.stat().st_size / 1e6:.1f} MB)")


def is_weesp(props: dict[str, Any]) -> bool:
    code = str(props.get("Stadsdeelcode") or "").strip().upper()
    name = str(props.get("Stadsdeel") or "").strip().lower()
    return code == "S" or name == "weesp"


def round_flat_coords(coords: list[tuple[float, float]], prec: int = 5) -> list[float]:
    out: list[float] = []
    prev_x = prev_y = None
    for x, y in coords:
        rx = round(float(x), prec)
        ry = round(float(y), prec)
        if rx == prev_x and ry == prev_y:
            continue
        out.append(rx)
        out.append(ry)
        prev_x, prev_y = rx, ry
    return out


def geom_to_polys_compact(geom: Any, prec: int = 5) -> list[list[list[float]]]:
    """Encode Polygon/MultiPolygon as list of polygons, each list of flat rings [outer, hole...]."""
    polys = []
    if geom.is_empty:
        return polys
    parts = [geom] if geom.geom_type == "Polygon" else (
        list(geom.geoms) if geom.geom_type in ("MultiPolygon", "GeometryCollection") else []
    )
    for part in parts:
        if part.geom_type != "Polygon" or part.is_empty:
            continue
        rings = []
        ext = round_flat_coords(list(part.exterior.coords), prec)
        if len(ext) >= 8:
            rings.append(ext)
            for interior in part.interiors:
                hole = round_flat_coords(list(interior.coords), prec)
                if len(hole) >= 8:
                    rings.append(hole)
        if rings:
            polys.append(rings)
    return polys


def geom_label_point(geom: Any) -> list[float]:
    """Pick a visually well-centered label anchor inside the largest polygon part."""
    try:
        if geom.geom_type == "MultiPolygon":
            target = max(geom.geoms, key=lambda g: g.area)
        else:
            target = geom
        pt = polylabel(target, tolerance=0.0002)
        return [round(pt.x, 5), round(pt.y, 5)]
    except Exception:
        pt = geom.representative_point()
        return [round(pt.x, 5), round(pt.y, 5)]


def geom_bbox_rounded(geom: Any, prec: int = 5) -> list[float]:
    minx, miny, maxx, maxy = geom.bounds
    return [round(minx, prec), round(miny, prec), round(maxx, prec), round(maxy, prec)]


def line_length_m(geom: Any) -> float:
    """Approximate length of LineString/MultiLineString in meters at Amsterdam latitude."""
    if geom.is_empty:
        return 0.0
    if geom.geom_type == "LineString":
        coords = list(geom.coords)
        total = 0.0
        for (x1, y1), (x2, y2) in zip(coords, coords[1:]):
            dx = (x2 - x1) * METERS_PER_DEG_LON
            dy = (y2 - y1) * METERS_PER_DEG_LAT
            total += math.hypot(dx, dy)
        return total
    if geom.geom_type in ("MultiLineString", "GeometryCollection"):
        return sum(line_length_m(g) for g in geom.geoms)
    return 0.0


def area_m2_approx(geom: Any) -> float:
    return geom.area * METERS_PER_DEG_LON * METERS_PER_DEG_LAT


def normalize_name(s: str) -> str:
    s = s.lower().strip()
    s = re.sub(r"\s*\([^)]*\)\s*$", "", s)  # strip trailing (Amsterdam)
    s = s.replace("ij", "ij")
    s = s.replace("’", "'").replace("`", "'").replace("–", "-").replace("—", "-")
    s = re.sub(r"[.,;:'\"\-/]", " ", s)
    s = re.sub(r"\s+", " ", s).strip()
    return STREET_ALIASES.get(s, s)


# ---------------------------------------------------------------------------
# 1. Fetch & Process Official Gemeente Amsterdam Administrative Layers
# ---------------------------------------------------------------------------

def fetch_and_build_areas() -> tuple[dict[str, Any], Any, dict[str, Any]]:
    log("Fetching official Gemeente Amsterdam GeoJSON layers (Weesp excluded)...")
    layer_specs = [
        ("stadsdelen", "INDELING_STADSDEEL", 0.00018),
        ("gebieden", "INDELING_GEBIED", 0.00015),
        ("wijken", "INDELING_WIJK", 0.00011),
        ("buurten", "INDELING_BUURT", 0.00008),
    ]

    raw_layers: dict[str, dict[str, Any]] = {}
    for key, layer_name, _ in layer_specs:
        cache_path = RAW_DIR / f"{layer_name}.geojson"
        if cache_path.exists() and cache_path.stat().st_size > 10_000:
            raw_layers[key] = json.loads(cache_path.read_text(encoding="utf-8"))
        else:
            url = AMS_GEOJSON_BASE.format(layer=layer_name)
            data = http_get_json(url, timeout=30)
            cache_path.write_text(json.dumps(data), encoding="utf-8")
            raw_layers[key] = data

    # Build raw shapely geometries for stadsdelen (used for union & spatial filtering)
    stadsdeel_geoms_raw: dict[str, Any] = {}
    westpoort_feature = None
    for feat in raw_layers["stadsdelen"]["features"]:
        props = feat["properties"]
        if is_weesp(props):
            continue
        geom = shape(feat["geometry"]).buffer(0)
        stadsdeel_geoms_raw[props["Stadsdeel"]] = geom
        if props.get("Stadsdeelcode") == "B" or props.get("Stadsdeel") == "Westpoort":
            westpoort_feature = feat

    amsterdam_union = unary_union(list(stadsdeel_geoms_raw.values())).buffer(0)

    areas_out: dict[str, list[dict[str, Any]]] = {}
    for key, _, tol in layer_specs:
        items: list[dict[str, Any]] = []
        feats = list(raw_layers[key]["features"])
        # Filter out Weesp
        feats = [f for f in feats if not is_weesp(f["properties"])]

        for f in feats:
            p = f["properties"]
            geom_raw = shape(f["geometry"]).buffer(0)
            geom = geom_raw.simplify(tol, preserve_topology=True)
            if geom.is_empty:
                geom = geom_raw
            polys = geom_to_polys_compact(geom, prec=5)
            if not polys:
                continue

            if key == "stadsdelen":
                item = {
                    "code": p.get("Stadsdeelcode", ""),
                    "name": p.get("Stadsdeel", ""),
                    "stadsdeel": p.get("Stadsdeel", ""),
                    "stadsdeelCode": p.get("Stadsdeelcode", ""),
                    "areaKm2": round(float(p.get("Oppervlakte_m2") or 0) / 1e6, 2),
                }
            elif key == "gebieden":
                item = {
                    "code": p.get("Gebiedcode", ""),
                    "name": p.get("Gebied", ""),
                    "stadsdeel": p.get("Stadsdeel", ""),
                    "stadsdeelCode": p.get("Stadsdeelcode", ""),
                    "gebied": p.get("Gebied", ""),
                    "gebiedCode": p.get("Gebiedcode", ""),
                    "areaKm2": round(float(p.get("Oppervlakte_m2") or 0) / 1e6, 2),
                }
            elif key == "wijken":
                item = {
                    "code": p.get("Wijkcode", ""),
                    "cbsCode": p.get("CBS_Wijkcode", ""),
                    "name": p.get("Wijk", ""),
                    "stadsdeel": p.get("Stadsdeel", ""),
                    "stadsdeelCode": p.get("Stadsdeelcode", ""),
                    "gebied": p.get("Gebied", "") or p.get("Stadsdeel", ""),
                    "gebiedCode": p.get("Gebiedcode", "") or p.get("Stadsdeelcode", ""),
                    "wijk": p.get("Wijk", ""),
                    "wijkCode": p.get("Wijkcode", ""),
                    "areaKm2": round(float(p.get("Oppervlakte_m2") or 0) / 1e6, 2),
                }
            else:  # buurten
                item = {
                    "code": p.get("Buurtcode", ""),
                    "cbsCode": p.get("CBS_Buurtcode", ""),
                    "name": p.get("Buurt", ""),
                    "stadsdeel": p.get("Stadsdeel", ""),
                    "stadsdeelCode": p.get("Stadsdeelcode", ""),
                    "gebied": p.get("Gebied", "") or p.get("Stadsdeel", ""),
                    "gebiedCode": p.get("Gebiedcode", "") or p.get("Stadsdeelcode", ""),
                    "wijk": p.get("Wijk", ""),
                    "wijkCode": p.get("Wijkcode", ""),
                    "buurt": p.get("Buurt", ""),
                    "buurtCode": p.get("Buurtcode", ""),
                    "areaKm2": round(float(p.get("Oppervlakte_m2") or 0) / 1e6, 2),
                }

            item["label"] = geom_label_point(geom_raw)
            item["bbox"] = geom_bbox_rounded(geom_raw, prec=5)
            item["polys"] = polys
            items.append(item)

        # Add Westpoort placeholder at Gebieden level so the northwest port silhouette stays whole
        if key == "gebieden" and westpoort_feature is not None:
            wp_props = westpoort_feature["properties"]
            wp_raw = shape(westpoort_feature["geometry"]).buffer(0)
            wp_geom = wp_raw.simplify(tol, preserve_topology=True)
            items.append({
                "code": "B",
                "name": "Westpoort",
                "stadsdeel": "Westpoort",
                "stadsdeelCode": "B",
                "gebied": "Westpoort",
                "gebiedCode": "B",
                "areaKm2": round(float(wp_props.get("Oppervlakte_m2") or 0) / 1e6, 2),
                "isNonGgw": True,
                "note": "Port & industrial area (officially outside the 24 GGW areas)",
                "label": geom_label_point(wp_raw),
                "bbox": geom_bbox_rounded(wp_raw, prec=5),
                "polys": geom_to_polys_compact(wp_geom, prec=5),
            })

        items.sort(key=lambda x: (x["stadsdeelCode"], x["code"]))
        areas_out[key] = items
        log(f"  {key}: {len(items)} features")

    # Compute exact municipality bounds (8 stadsdelen, Weesp excluded)
    bounds = geom_bbox_rounded(amsterdam_union, prec=5)
    silhouette_geom = amsterdam_union.simplify(0.00018, preserve_topology=True)
    meta = {
        "bounds": bounds,
        "silhouette": geom_to_polys_compact(silhouette_geom, prec=5),
        "counts": {k: len(v) for k, v in areas_out.items()},
    }
    return areas_out, amsterdam_union, {"stadsdeel_geoms": stadsdeel_geoms_raw, "meta": meta}


# ---------------------------------------------------------------------------
# 2. Extract OSM Basemap, Transit, S-Routes, POIs & Named Streets
# ---------------------------------------------------------------------------

def ensure_amsterdam_pbf() -> Path:
    nh_pbf = RAW_DIR / "noord-holland-latest.osm.pbf"
    ams_pbf = RAW_DIR / "amsterdam.osm.pbf"
    if ams_pbf.exists() and ams_pbf.stat().st_size > 2_000_000:
        log(f"Using cached {ams_pbf.name} ({ams_pbf.stat().st_size / 1e6:.1f} MB)")
        return ams_pbf
    download_file(GEOFABRIK_URL, nh_pbf)
    bbox_str = ",".join(str(x) for x in AMS_BBOX)
    log(f"Extracting Amsterdam bbox ({bbox_str}) with osmium...")
    subprocess.run(
        ["osmium", "extract", "-b", bbox_str, str(nh_pbf), "-o", str(ams_pbf), "--overwrite"],
        check=True,
    )
    log(f"Extracted {ams_pbf.name} ({ams_pbf.stat().st_size / 1e6:.1f} MB)")
    return ams_pbf


class RelationHandler(osmium.SimpleHandler):
    """Pass 1: extract GVB tram/bus route ways and Amsterdam S-route ways."""

    def __init__(self) -> None:
        super().__init__()
        self.way_trams: dict[int, set[str]] = collections.defaultdict(set)
        self.way_buses: dict[int, set[str]] = collections.defaultdict(set)
        self.way_sroutes: dict[int, set[str]] = collections.defaultdict(set)

    def relation(self, r: Any) -> None:
        tags = r.tags
        if tags.get("type") != "route":
            return
        route = tags.get("route", "")
        ref = (tags.get("ref") or "").strip()
        network = (tags.get("network") or "").strip()
        if route == "tram" and ref:
            # Keep official GVB tram lines only (exclude museum trams like EMA 20/30)
            op = (tags.get("operator") or "").strip().upper()
            if re.match(r"^\d{1,2}$", ref) and ("GVB" in op or op == ""):
                for m in r.members:
                    if m.type == "w":
                        self.way_trams[m.ref].add(ref)
        elif route == "bus" and ref:
            # Filter out night/special duplicates minimally, keep clean refs
            if len(ref) <= 5:
                for m in r.members:
                    if m.type == "w":
                        self.way_buses[m.ref].add(ref)
        elif route == "road":
            m_ref = re.match(r"^[sS](1\d\d)$", ref)
            if m_ref or network == "NL:S:Amsterdam":
                s_val = f"S{m_ref.group(1)}" if m_ref else ref.upper()
                if re.match(r"^S1\d\d$", s_val):
                    for m in r.members:
                        if m.type == "w":
                            self.way_sroutes[m.ref].add(s_val)


HIGHWAY_CLASSES = {
    "trunk", "primary", "secondary", "tertiary",
    "unclassified", "residential", "living_street", "pedestrian",
    "primary_link", "secondary_link", "tertiary_link",
}

POI_AMENITIES = {
    "cafe", "restaurant", "bar", "pub", "museum", "theatre", "cinema",
    "marketplace", "university", "hospital", "library", "arts_centre",
    "music_venue", "college", "townhall",
}
POI_TOURISM = {"museum", "attraction", "hotel", "gallery", "viewpoint"}
POI_HISTORIC = {"monument", "memorial"}

MOTORWAY_REFS = {"A10", "A2", "A4", "A9", "A5", "A8", "A1"}


class FeatureHandler(osmium.SimpleHandler):
    """Pass 2: extract streets, POIs, stations, motorways, rails, canals, parks, water."""

    def __init__(self, ams_union: Any, clip_buf: Any) -> None:
        super().__init__()
        self.wkb_factory = osmium.geom.WKBFactory()
        self.ams_prep = prep(ams_union)
        self.clip_prep = prep(clip_buf)
        self.street_ways: list[dict[str, Any]] = []
        self.tram_ways: list[tuple[int, Any]] = []
        self.motorways: list[tuple[str, Any]] = []
        self.rails: list[Any] = []
        self.canal_lines: list[tuple[str, Any]] = []
        self.water_polys: list[Any] = []
        self.park_polys: list[tuple[str, Any]] = []
        self.pois_addr: dict[str, int] = collections.Counter()
        self.poi_points: list[tuple[float, float]] = []
        self.metro_stations: list[tuple[float, float]] = []
        self.ns_stations: dict[str, tuple[float, float, str]] = {}

    def node(self, n: Any) -> None:
        if not n.location.valid():
            return
        tags = n.tags
        if not tags:
            return
        lon, lat = n.location.lon, n.location.lat

        # Major NS & Metro stations
        railway = tags.get("railway")
        station = tags.get("station")
        public_transport = tags.get("public_transport")
        name = (tags.get("name") or "").strip()
        if railway == "subway_entrance":
            self.metro_stations.append((lon, lat))
        elif railway in ("station", "halt") or public_transport == "station":
            if station == "subway" or tags.get("subway") == "yes":
                self.metro_stations.append((lon, lat))
            elif name:
                norm = name.lower()
                if norm in MAJOR_NS_STATIONS:
                    self.ns_stations[norm] = (lon, lat, MAJOR_NS_STATIONS[norm])
                if tags.get("subway") == "yes":
                    self.metro_stations.append((lon, lat))

        # POIs for urban activity
        is_poi = (
            "shop" in tags
            or tags.get("amenity") in POI_AMENITIES
            or tags.get("tourism") in POI_TOURISM
            or tags.get("historic") in POI_HISTORIC
        )
        if is_poi:
            addr_st = tags.get("addr:street")
            if addr_st:
                self.pois_addr[normalize_name(addr_st)] += 1
            self.poi_points.append((lon, lat))

    def way(self, w: Any) -> None:
        tags = w.tags
        if not tags:
            return

        # Building/POI ways with addr:street or shop/amenity
        is_poi = (
            "shop" in tags
            or tags.get("amenity") in POI_AMENITIES
            or tags.get("tourism") in POI_TOURISM
            or tags.get("historic") in POI_HISTORIC
        )
        if is_poi and len(w.nodes) >= 1:
            addr_st = tags.get("addr:street")
            if addr_st:
                self.pois_addr[normalize_name(addr_st)] += 1
            n0 = w.nodes[0]
            if n0.location.valid():
                self.poi_points.append((n0.location.lon, n0.location.lat))

        hw = tags.get("highway")
        rw = tags.get("railway")
        ww = tags.get("waterway")

        if hw:
            if hw == "motorway":
                ref_raw = (tags.get("ref") or "").upper()
                refs = [r.strip() for r in re.split(r"[;,\s]+", ref_raw) if r.strip() in MOTORWAY_REFS]
                label_ref = refs[0] if refs else ""
                try:
                    ls = wkb.loads(self.wkb_factory.create_linestring(w), hex=True)
                    if self.clip_prep.intersects(ls):
                        self.motorways.append((label_ref, ls))
                except Exception:
                    pass
                return

            if hw in HIGHWAY_CLASSES:
                name = (tags.get("name") or "").strip()
                if not name:
                    return
                ref_raw = (tags.get("ref") or "").upper()
                # Skip motorway-numbered segments that accidentally carry trunk/primary
                if re.search(r"\bA\d{1,2}\b", ref_raw) and hw in ("trunk", "primary_link"):
                    return
                # Skip pure service/parking/tunnel access ramps if clearly labeled highway
                if re.match(r"^(A\d+|E\d+)(\s|$)", name):
                    return
                try:
                    ls = wkb.loads(self.wkb_factory.create_linestring(w), hex=True)
                except Exception:
                    return
                if not self.ams_prep.intersects(ls):
                    return
                way_srefs = set()
                for m in re.finditer(r"\bS(1\d\d)\b", ref_raw):
                    way_srefs.add(f"S{m.group(1)}")
                self.street_ways.append({
                    "id": w.id,
                    "name": name,
                    "hw": hw,
                    "geom": ls,
                    "srefs": way_srefs,
                    "tunnel": tags.get("tunnel") == "yes",
                    "area": tags.get("area") == "yes",
                })
                return

        if rw == "tram":
            try:
                ls = wkb.loads(self.wkb_factory.create_linestring(w), hex=True)
                if self.ams_prep.intersects(ls):
                    self.tram_ways.append((w.id, ls))
            except Exception:
                pass
            return

        if rw == "rail" and not tags.get("service") and tags.get("usage") != "tourism":
            if tags.get("tunnel") != "yes":
                try:
                    ls = wkb.loads(self.wkb_factory.create_linestring(w), hex=True)
                    if self.clip_prep.intersects(ls):
                        self.rails.append(ls)
                except Exception:
                    pass
            return

        if ww in ("canal", "river"):
            try:
                ls = wkb.loads(self.wkb_factory.create_linestring(w), hex=True)
                if self.clip_prep.intersects(ls):
                    self.canal_lines.append((ww, ls))
            except Exception:
                pass

    def area(self, a: Any) -> None:
        tags = a.tags
        if not tags:
            return
        natural = tags.get("natural")
        waterway = tags.get("waterway")
        leisure = tags.get("leisure")
        landuse = tags.get("landuse")

        is_water = natural == "water" or waterway == "riverbank"
        is_park = (
            leisure in ("park", "nature_reserve")
            or landuse == "forest"
        )
        if not (is_water or is_park):
            return
        try:
            poly = wkb.loads(self.wkb_factory.create_multipolygon(a), hex=True)
        except Exception:
            return
        if poly.is_empty or not self.clip_prep.intersects(poly):
            return
        am2 = area_m2_approx(poly)
        if is_water:
            if am2 >= 6_000:
                self.water_polys.append(poly)
        elif is_park:
            name = (tags.get("name") or "").strip()
            if am2 >= 25_000 or name.lower() in ICONIC_PARK_NAMES:
                self.park_polys.append((name, poly))


def build_basemap_json(fh: FeatureHandler, ams_meta: dict[str, Any], clip_buf: Any) -> dict[str, Any]:
    log("Building compact base map layers (water, canals, parks, motorways, rails, stations)...")

    # Clip & simplify water polygons
    water_out = []
    for p in fh.water_polys:
        try:
            c = p.intersection(clip_buf).simplify(0.00010, preserve_topology=True)
            water_out.extend(geom_to_polys_compact(c, prec=4))
        except Exception:
            pass

    # Merge & simplify canal/river centerlines
    canal_geoms = [ls for _, ls in fh.canal_lines if ls.length > 0.0004]
    canals_out = []
    try:
        merged_canals = linemerge(unary_union(canal_geoms))
        parts = [merged_canals] if merged_canals.geom_type == "LineString" else list(merged_canals.geoms)
        for part in parts:
            s = part.intersection(clip_buf).simplify(0.00009, preserve_topology=True)
            sub_parts = [s] if s.geom_type == "LineString" else (
                list(s.geoms) if hasattr(s, "geoms") else []
            )
            for sp in sub_parts:
                if sp.geom_type == "LineString" and line_length_m(sp) >= 120:
                    flat = round_flat_coords(list(sp.coords), prec=4)
                    if len(flat) >= 4:
                        canals_out.append(flat)
    except Exception:
        for ls in canal_geoms:
            flat = round_flat_coords(list(ls.simplify(0.0001).coords), prec=4)
            if len(flat) >= 4:
                canals_out.append(flat)

    # Parks (deduplicate overlapping park/forest polygons by keeping simplified list)
    parks_out = []
    park_labels = []
    seen_park_labels = set()
    for name, p in fh.park_polys:
        try:
            c = p.intersection(clip_buf).simplify(0.00012, preserve_topology=True)
            parks_out.extend(geom_to_polys_compact(c, prec=4))
            nl = name.lower()
            if nl in ICONIC_PARK_NAMES and nl not in seen_park_labels and area_m2_approx(p) >= 60_000:
                seen_park_labels.add(nl)
                pt = geom_label_point(c)
                park_labels.append({"name": name, "label": pt})
        except Exception:
            pass

    # Motorways grouped by ref for quiet context & shield anchors
    mw_by_ref: dict[str, list[Any]] = collections.defaultdict(list)
    for ref, ls in fh.motorways:
        mw_by_ref[ref].append(ls)

    motorways_out = []
    mw_shields = []
    for ref, geoms in mw_by_ref.items():
        try:
            m = linemerge(geoms)
            parts = [m] if m.geom_type == "LineString" else list(m.geoms)
        except Exception:
            parts = geoms
        for part in parts:
            s = part.intersection(clip_buf).simplify(0.00015, preserve_topology=True)
            sub_parts = [s] if s.geom_type == "LineString" else (
                list(s.geoms) if hasattr(s, "geoms") else []
            )
            for sp in sub_parts:
                if sp.geom_type == "LineString" and line_length_m(sp) >= 150:
                    flat = round_flat_coords(list(sp.coords), prec=4)
                    if len(flat) >= 4:
                        motorways_out.append(flat)

        # Add clean shield label points for A10 (4 cardinal points) and A2/A4/A9 (1 point)
        if ref == "A10":
            targets = [
                (4.842, 52.388, "A10"),  # West/Coentunnel
                (4.922, 52.404, "A10"),  # Noord
                (4.972, 52.362, "A10"),  # Oost
                (4.892, 52.337, "A10"),  # Zuid
            ]
            for tx, ty, lbl in targets:
                mw_shields.append({"ref": lbl, "pt": [tx, ty]})
        elif ref in ("A2", "A4", "A9", "A5"):
            all_pts = [pt for g in geoms for pt in g.coords]
            if all_pts:
                # Pick a point inside clip near middle
                mid = sorted(all_pts, key=lambda c: c[1] if ref == "A2" else c[0])[len(all_pts) // 2]
                mw_shields.append({"ref": ref, "pt": [round(mid[0], 4), round(mid[1], 4)]})

    # Railways
    rails_out = []
    try:
        merged_rails = linemerge(fh.rails)
        parts = [merged_rails] if merged_rails.geom_type == "LineString" else list(merged_rails.geoms)
    except Exception:
        parts = fh.rails
    for part in parts:
        s = part.intersection(clip_buf).simplify(0.00014, preserve_topology=True)
        sub_parts = [s] if s.geom_type == "LineString" else (
            list(s.geoms) if hasattr(s, "geoms") else []
        )
        for sp in sub_parts:
            if sp.geom_type == "LineString" and line_length_m(sp) >= 200:
                flat = round_flat_coords(list(sp.coords), prec=4)
                if len(flat) >= 4:
                    rails_out.append(flat)

    stations_out = [
        {"name": short_name, "pt": [round(lon, 5), round(lat, 5)]}
        for _, (lon, lat, short_name) in sorted(fh.ns_stations.items())
    ]

    log(
        f"  basemap: {len(water_out)} water polys, {len(canals_out)} canal lines, "
        f"{len(parks_out)} park polys, {len(motorways_out)} motorway segs, "
        f"{len(rails_out)} rail segs, {len(stations_out)} NS stations"
    )
    return {
        "bounds": ams_meta["bounds"],
        "silhouette": ams_meta["silhouette"],
        "water": water_out,
        "canals": canals_out,
        "parks": parks_out,
        "parkLabels": park_labels,
        "motorways": motorways_out,
        "motorwayShields": mw_shields,
        "rails": rails_out,
        "stations": stations_out,
    }


# ---------------------------------------------------------------------------
# 3. Fetch Dutch & English Wikipedia Cultural Fame Metrics + Descriptions
# ---------------------------------------------------------------------------

def clean_extract(text: str, max_chars: int = 220) -> str:
    if not text:
        return ""
    text = re.sub(r"\s+", " ", text).strip()
    if len(text) <= max_chars:
        return text
    # Trim cleanly at sentence or word boundary
    cut = text[:max_chars]
    m = re.search(r"^(.*[.!?])\s", cut)
    if m and len(m.group(1)) >= 60:
        return m.group(1)
    return cut.rsplit(" ", 1)[0].rstrip(",;:") + "…"


EXTRA_WIKI_TITLES = [
    "Stadhouderskade (Amsterdam)",
    "Vijzelstraat (Amsterdam)",
    "Singel (Amsterdam)",
    "Albert Cuypmarkt",
    "Dappermarkt",
    "Bloemenmarkt (Amsterdam)",
    "Waterlooplein (Amsterdam)",
    "Noordermarkt",
]

MARKET_TO_STREET = {
    "albert cuypmarkt": "albert cuypstraat",
    "dappermarkt": "dapperstraat",
    "bloemenmarkt": "singel",
}


def merge_page_dict(dst: dict[str, Any], src: dict[str, Any]) -> None:
    """Merge MediaWiki continuation responses for a single page object."""
    for k, v in src.items():
        if k == "langlinks":
            existing = {x.get("lang"): x for x in dst.get("langlinks", [])}
            for item in v or []:
                existing[item.get("lang")] = item
            dst["langlinks"] = list(existing.values())
        elif k == "pageviews":
            pv = dst.setdefault("pageviews", {})
            if isinstance(v, dict):
                for day, cnt in v.items():
                    if cnt is not None:
                        pv[day] = cnt
        elif k == "extract":
            if v and not dst.get("extract"):
                dst["extract"] = v
        elif k not in dst or dst[k] in (None, "", 0):
            dst[k] = v


def query_wiki_batch_with_continue(api_url: str, base_params: dict[str, str], timeout: int = 25) -> dict[str, dict[str, Any]]:
    """Query MediaWiki API following all continuation tokens so pageviews/langlinks aren't truncated."""
    merged_pages: dict[str, dict[str, Any]] = {}
    cont: dict[str, str] = {}
    for _ in range(12):  # safety cap
        params = dict(base_params)
        params.update(cont)
        res = None
        for attempt in range(3):
            try:
                res = http_get_json(f"{api_url}?{urllib.parse.urlencode(params)}", timeout=timeout)
                break
            except Exception as e:
                if "429" in str(e) and attempt < 2:
                    time.sleep(1.5 * (attempt + 1))
                    continue
                raise
        if not res:
            break
        for pid, pdata in res.get("query", {}).get("pages", {}).items():
            if pid not in merged_pages:
                merged_pages[pid] = {}
            merge_page_dict(merged_pages[pid], pdata)
        if "continue" in res:
            cont = {k: str(v) for k, v in res["continue"].items()}
            time.sleep(0.08)
        else:
            break
    return merged_pages


def fetch_wikipedia_data() -> dict[str, dict[str, Any]]:
    cache_path = RAW_DIR / "wikipedia_amsterdam_streets_v2.json"
    if cache_path.exists() and cache_path.stat().st_size > 10_000:
        log(f"Using cached {cache_path.name}")
        return json.loads(cache_path.read_text(encoding="utf-8"))

    log("Fetching Amsterdam street, canal & market articles from Dutch Wikipedia (v2 w/ continuation)...")
    nl_api = "https://nl.wikipedia.org/w/api.php"
    en_api = "https://en.wikipedia.org/w/api.php"

    def get_cat_members(cat: str) -> list[str]:
        titles = []
        cmcont = None
        while True:
            params = {
                "action": "query", "list": "categorymembers",
                "cmtitle": cat, "cmtype": "page", "cmlimit": "500", "format": "json",
            }
            if cmcont:
                params["cmcontinue"] = cmcont
            data = http_get_json(f"{nl_api}?{urllib.parse.urlencode(params)}", timeout=20)
            for m in data.get("query", {}).get("categorymembers", []):
                titles.append(m["title"])
            cmcont = data.get("continue", {}).get("cmcontinue")
            if not cmcont:
                break
        return titles

    subcats = [
        "Categorie:Straat in Amsterdam-Centrum",
        "Categorie:Straat in Amsterdam-West",
        "Categorie:Straat in Amsterdam Nieuw-West",
        "Categorie:Straat in Amsterdam-Zuid",
        "Categorie:Straat in Amsterdam-Oost",
        "Categorie:Straat in Amsterdam-Noord",
        "Categorie:Straat in Amsterdam-Zuidoost",
        "Categorie:Straat in Westpoort (Amsterdam)",
        "Categorie:Gracht in Amsterdam",
    ]
    all_titles_set: set[str] = set(EXTRA_WIKI_TITLES)
    for sc in subcats:
        try:
            members = get_cat_members(sc)
            all_titles_set.update(members)
            log(f"  {sc}: {len(members)} pages")
        except Exception as e:
            log(f"  WARN {sc}: {e}")

    # Filter out list/meta pages
    titles = sorted(
        t for t in all_titles_set
        if not t.startswith("Lijst van ") and t != "Amsterdamse grachten"
    )
    log(f"Querying full metadata & extracts for {len(titles)} nl.wikipedia articles...")

    wiki_by_norm: dict[str, dict[str, Any]] = {}
    en_title_map: dict[str, str] = {}  # en_title -> norm_key

    batch_size = 15
    for i in range(0, len(titles), batch_size):
        batch = titles[i:i + batch_size]
        params = {
            "action": "query",
            "titles": "|".join(batch),
            "prop": "info|langlinks|pageviews|extracts",
            "exintro": "1",
            "explaintext": "1",
            "exsentences": "2",
            "exlimit": "max",
            "pvipdays": "60",
            "lllimit": "max",
            "redirects": "1",
            "format": "json",
        }
        try:
            pages = query_wiki_batch_with_continue(nl_api, params, timeout=25)
        except Exception as e:
            log(f"  WARN nl batch {i}: {e}")
            continue
        time.sleep(0.12)

        for p in pages.values():
            if "missing" in p:
                continue
            title = p.get("title", "")
            norm = normalize_name(title)
            if not norm:
                continue
            pv_vals = [v for v in (p.get("pageviews") or {}).values() if v]
            pv_60d = sum(pv_vals)
            ll = p.get("langlinks") or []
            en_title = next((x["*"] for x in ll if x.get("lang") == "en"), "")
            rec = {
                "nlTitle": title,
                "enTitle": en_title,
                "lengthBytes": int(p.get("length") or 0),
                "langCount": len(ll),
                "views60d": int(pv_60d),
                "viewsAnnual": int(pv_60d * 6),
                "nlSummary": clean_extract(p.get("extract") or "", 220),
                "enSummary": "",
            }
            prev = wiki_by_norm.get(norm)
            if prev is None or (rec["langCount"], rec["lengthBytes"]) > (prev["langCount"], prev["lengthBytes"]):
                wiki_by_norm[norm] = rec
                if en_title:
                    en_title_map[en_title] = norm

    # Merge famous street-market fame signals into their host streets
    for market_norm, street_norm in MARKET_TO_STREET.items():
        mrec = wiki_by_norm.get(market_norm)
        if not mrec:
            continue
        srec = wiki_by_norm.get(street_norm)
        if srec:
            srec["langCount"] = max(srec["langCount"], mrec["langCount"])
            srec["viewsAnnual"] = max(srec["viewsAnnual"], mrec["viewsAnnual"])
            srec["lengthBytes"] = int(max(srec["lengthBytes"], mrec["lengthBytes"]) + 0.5 * min(srec["lengthBytes"], mrec["lengthBytes"]))
            if market_norm == "albert cuypmarkt" and not srec.get("enTitle") and mrec.get("enTitle"):
                srec["enTitle"] = mrec["enTitle"]
                en_title_map[mrec["enTitle"]] = street_norm
            log(f"  merged market '{market_norm}' -> '{street_norm}' (langs={srec['langCount']}, views={srec['viewsAnnual']}, bytes={srec['lengthBytes']})")
        else:
            wiki_by_norm[street_norm] = dict(mrec)
            log(f"  linked market '{market_norm}' -> '{street_norm}'")

    # Backfill REST annual pageviews only for articles still at 0 views and decent length
    missing_pv = [
        (norm, rec["nlTitle"])
        for norm, rec in wiki_by_norm.items()
        if rec["viewsAnnual"] == 0 and rec["lengthBytes"] >= 2500 and norm not in MARKET_TO_STREET
    ]
    log(f"Backfilling REST annual pageviews for {len(missing_pv)} remaining 0-view articles...")

    def fetch_rest_views(item: tuple[str, str]) -> tuple[str, int]:
        norm, title = item
        encoded = urllib.parse.quote(title.replace(" ", "_"), safe="")
        url = (
            f"https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/"
            f"nl.wikipedia/all-access/user/{encoded}/monthly/2025010100/2025123100"
        )
        try:
            j = http_get_json(url, timeout=12)
            return norm, sum(int(x.get("views") or 0) for x in j.get("items", []))
        except Exception:
            return norm, 0

    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
        for norm, views in ex.map(fetch_rest_views, missing_pv):
            if views > 0:
                wiki_by_norm[norm]["viewsAnnual"] = views

    # Fetch English Wikipedia extracts politely (sequential small batches)
    en_titles = sorted(en_title_map.keys())
    log(f"Fetching concise English summaries for {len(en_titles)} en.wikipedia pages...")
    for i in range(0, len(en_titles), 15):
        batch = en_titles[i:i + 15]
        params = {
            "action": "query",
            "titles": "|".join(batch),
            "prop": "extracts",
            "exintro": "1",
            "explaintext": "1",
            "exsentences": "2",
            "exlimit": "max",
            "redirects": "1",
            "format": "json",
        }
        try:
            pages = query_wiki_batch_with_continue(en_api, params, timeout=20)
        except Exception as e:
            log(f"  WARN en batch {i}: {e}")
            continue
        time.sleep(0.22)
        for p in pages.values():
            if "missing" in p:
                continue
            t = p.get("title", "")
            norm = en_title_map.get(t)
            if not norm:
                # Try normalized match if redirect altered punctuation/suffix
                nt = normalize_name(t)
                if nt in wiki_by_norm:
                    norm = nt
            if norm and norm in wiki_by_norm:
                ex_text = clean_extract(p.get("extract") or "", 220)
                if ex_text:
                    wiki_by_norm[norm]["enSummary"] = ex_text

    # Enrich Albert Cuypstraat summary nicely if market summary is English and street summary wasn't
    ac = wiki_by_norm.get("albert cuypstraat")
    if ac and ac.get("enSummary") and "market" in ac["enSummary"].lower() and "street" not in ac["enSummary"].lower():
        ac["enSummary"] = f"Famous street in De Pijp hosting the Albert Cuyp Market. {ac['enSummary']}"

    cache_path.write_text(json.dumps(wiki_by_norm, ensure_ascii=False, indent=1), encoding="utf-8")
    log(f"Saved {len(wiki_by_norm)} normalized Wikipedia records to {cache_path.name}.")
    return wiki_by_norm


# ---------------------------------------------------------------------------
# 4. Aggregate Streets, Compute Spatial Matches & 5-Pillar Importance Score
# ---------------------------------------------------------------------------

HW_SCORE = {
    "trunk": 12.5,
    "primary": 12.5,
    "primary_link": 10.0,
    "secondary": 10.5,
    "secondary_link": 8.0,
    "tertiary": 7.0,
    "tertiary_link": 5.5,
    "pedestrian": 5.5,
    "unclassified": 3.0,
    "residential": 3.0,
    "living_street": 2.0,
}

KNOWN_MARKET_STREETS = {
    "albert cuypstraat", "dapperstraat", "ten katestraat",
    "waterlooplein", "noordermarkt", "lindengracht",
}


def compute_label_anchor(merged_geom: Any) -> tuple[list[float], float]:
    """Compute midpoint anchor & readable tangent angle along longest continuous segment."""
    parts = [merged_geom] if merged_geom.geom_type == "LineString" else (
        [g for g in merged_geom.geoms if g.geom_type == "LineString"]
    )
    if not parts:
        pt = merged_geom.representative_point()
        return [round(pt.x, 5), round(pt.y, 5)], 0.0
    longest = max(parts, key=lambda g: line_length_m(g))
    mid = longest.interpolate(0.5, normalized=True)
    p1 = longest.interpolate(0.45, normalized=True)
    p2 = longest.interpolate(0.55, normalized=True)
    dx = (p2.x - p1.x) * METERS_PER_DEG_LON
    dy = (p2.y - p1.y) * METERS_PER_DEG_LAT
    # Canvas Y grows downward so flip dy sign
    angle = math.atan2(-dy, dx)
    if angle > math.pi / 2:
        angle -= math.pi
    elif angle < -math.pi / 2:
        angle += math.pi
    return [round(mid.x, 5), round(mid.y, 5)], round(angle, 3)


def cluster_same_name_segments(segs: list[dict[str, Any]], gap_deg: float = 0.015) -> list[list[dict[str, Any]]]:
    """Separate disconnected segments of the same street name (>~1.5km apart)."""
    if len(segs) <= 1:
        return [segs]
    # Fast union-find using segment bbox centroids
    n = len(segs)
    parent = list(range(n))

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    def union(a: int, b: int) -> None:
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[rb] = ra

    bboxes = [s["geom"].bounds for s in segs]
    for i in range(n):
        minx1, miny1, maxx1, maxy1 = bboxes[i]
        for j in range(i + 1, n):
            minx2, miny2, maxx2, maxy2 = bboxes[j]
            if (
                maxx1 + gap_deg >= minx2 and maxx2 + gap_deg >= minx1
                and maxy1 + gap_deg >= miny2 and maxy2 + gap_deg >= miny1
            ):
                union(i, j)

    groups: dict[int, list[dict[str, Any]]] = collections.defaultdict(list)
    for i, s in enumerate(segs):
        groups[find(i)].append(s)
    return list(groups.values())


def build_street_ranking(
    fh: FeatureHandler,
    rh: RelationHandler,
    wiki_data: dict[str, dict[str, Any]],
    stadsdeel_geoms: dict[str, Any],
    areas_out: dict[str, list[dict[str, Any]]],
) -> list[dict[str, Any]]:
    log("Grouping streets & computing 5-pillar importance scores...")

    # Spatial grid index for POIs (cell ~0.0005 deg ≈ 35-55m)
    CELL = 0.0005
    poi_grid: dict[tuple[int, int], int] = collections.Counter()
    for lon, lat in fh.poi_points:
        poi_grid[(int(lon / CELL), int(lat / CELL))] += 1

    # Spatial grid for metro stations (cell ~0.0012 deg ≈ 100-130m)
    MCELL = 0.0012
    metro_grid: set[tuple[int, int]] = set()
    for lon, lat in fh.metro_stations:
        metro_grid.add((int(lon / MCELL), int(lat / MCELL)))
    for lon, lat, _ in fh.ns_stations.values():
        metro_grid.add((int(lon / MCELL), int(lat / MCELL)))

    # Spatial grid for railway=tram tracks with tangent direction (cell ~0.00028 deg ≈ 19-31m)
    # Require parallel alignment (|cos(Δθ)| >= 0.78) AND >=100m of parallel overlap per line
    # so perpendicular canal/bridge crossings (Herengracht, Keizersgracht) never falsely inherit trams!
    TCELL = 0.00028
    tram_grid: dict[tuple[int, int], list[tuple[float, float, set[str]]]] = collections.defaultdict(list)
    for wid, ls in fh.tram_ways:
        trefs = rh.way_trams.get(wid)
        if not trefs:
            continue
        coords = list(ls.coords)
        for (x1, y1), (x2, y2) in zip(coords, coords[1:]):
            dx = (x2 - x1) * METERS_PER_DEG_LON
            dy = (y2 - y1) * METERS_PER_DEG_LAT
            seg_len = math.hypot(dx, dy)
            if seg_len < 1.0:
                continue
            ux, uy = dx / seg_len, dy / seg_len
            steps = max(1, int(seg_len / 18.0))
            for si in range(steps + 1):
                t = si / steps
                px = x1 + (x2 - x1) * t
                py = y1 + (y2 - y1) * t
                tram_grid[(int(px / TCELL), int(py / TCELL))].append((ux, uy, trefs))
    log(f"  spatial tram grid cells: {len(tram_grid)}")

    # Group street ways by exact name
    by_name: dict[str, list[dict[str, Any]]] = collections.defaultdict(list)
    for sw in fh.street_ways:
        by_name[sw["name"]].append(sw)

    # Prepared stadsdeel polygons for fast street-to-stadsdeel tagging
    sd_preps = {name: prep(geom) for name, geom in stadsdeel_geoms.items()}

    candidates = []
    for name, segs in by_name.items():
        # Skip single tiny unnamed-like labels or pure numeric codes
        if len(name) < 2 or name.isdigit():
            continue
        clusters = cluster_same_name_segments(segs, gap_deg=0.015)
        # Keep the longest cluster for each name (avoids unrelated tiny duplicates)
        clusters.sort(key=lambda cl: sum(line_length_m(s["geom"]) for s in cl), reverse=True)
        for ci, cl in enumerate(clusters[:1]):
            raw_lines = [s["geom"] for s in cl]
            total_raw_len = sum(line_length_m(g) for g in raw_lines)
            if total_raw_len < 45:
                continue

            # Collect attributes across all segments
            trams: set[str] = set()
            tram_parallel_m: dict[str, float] = collections.Counter()
            buses: set[str] = set()
            sroutes: set[str] = set()
            hw_len: dict[str, float] = collections.Counter()
            area_frac = 0.0
            for s in cl:
                wid = s["id"]
                slen = line_length_m(s["geom"])
                hw_len[s["hw"]] += slen
                if s["area"]:
                    area_frac += slen
                trams.update(rh.way_trams.get(wid, ()))
                buses.update(rh.way_buses.get(wid, ()))
                sroutes.update(rh.way_sroutes.get(wid, ()))
                sroutes.update(s["srefs"])

                # Check each sub-segment for parallel tram track alignment
                coords = list(s["geom"].coords)
                for (x1, y1), (x2, y2) in zip(coords, coords[1:]):
                    dx = (x2 - x1) * METERS_PER_DEG_LON
                    dy = (y2 - y1) * METERS_PER_DEG_LAT
                    sub_len = math.hypot(dx, dy)
                    if sub_len < 2.0:
                        continue
                    ux, uy = dx / sub_len, dy / sub_len
                    steps = max(1, int(sub_len / 20.0))
                    step_m = sub_len / steps
                    for si in range(steps):
                        t = (si + 0.5) / steps
                        px = x1 + (x2 - x1) * t
                        py = y1 + (y2 - y1) * t
                        cx, cy = int(px / TCELL), int(py / TCELL)
                        matched_here: set[str] = set()
                        for ddx in (-1, 0, 1):
                            for ddy in (-1, 0, 1):
                                entries = tram_grid.get((cx + ddx, cy + ddy))
                                if not entries:
                                    continue
                                for tux, tuy, trefs in entries:
                                    if abs(ux * tux + uy * tuy) >= 0.78:
                                        matched_here.update(trefs)
                        for ref in matched_here:
                            tram_parallel_m[ref] += step_m

            # Accept tram line if street runs parallel alongside it for >=110m
            for ref, pm in tram_parallel_m.items():
                if pm >= 110.0:
                    trams.add(ref)

            # Detect parallel dual-carriageway / parallel canal quay factor slightly
            norm = normalize_name(name)
            is_canal = norm.endswith("gracht") or norm.endswith("kade") or norm in (
                "singel", "kloveniersburgwal", "geldersekade", "amstel", "oudeschans",
                "buitenkant", "prins hendrikkade",
            )
            effective_len = total_raw_len * (0.58 if is_canal and total_raw_len > 600 else 1.0)

            # Merge lines for clean rendering
            try:
                merged = linemerge(unary_union(raw_lines))
            except Exception:
                merged = MultiLineString(raw_lines)

            # Spatial POI count (deduplicated grid cells along street)
            norm_poi_addr = fh.pois_addr.get(norm, 0)
            visited_cells: set[tuple[int, int]] = set()
            near_metro = False
            for s in cl:
                for lon, lat in s["geom"].coords:
                    cx, cy = int(lon / CELL), int(lat / CELL)
                    for dx in (-1, 0, 1):
                        for dy in (-1, 0, 1):
                            visited_cells.add((cx + dx, cy + dy))
                    if not near_metro:
                        mx, my = int(lon / MCELL), int(lat / MCELL)
                        if (mx, my) in metro_grid:
                            near_metro = True
            prox_pois = sum(poi_grid.get(c, 0) for c in visited_cells)
            # Blend addr:street (high precision) + capped proximity density
            poi_score_input = norm_poi_addr * 1.0 + min(prox_pois * 0.25, 90.0)

            # Determine intersected stadsdelen
            sds = [sd_name for sd_name, sp in sd_preps.items() if sp.intersects(merged)]
            if not sds:
                continue

            # Pillar 1: Cultural Fame (0-38)
            wiki = wiki_data.get(norm)
            p_fame = 0.0
            summary = ""
            if wiki:
                len_pts = 10.0 * min(1.0, math.log1p(wiki["lengthBytes"]) / math.log1p(18000))
                lang_pts = 10.0 * min(1.0, math.log1p(wiki["langCount"]) / math.log1p(10))
                views = wiki["viewsAnnual"]
                if views > 0:
                    view_pts = 10.0 * min(1.0, math.log1p(views) / math.log1p(6500))
                else:
                    proxy = min(1.0, 0.5 * (len_pts / 10.0) + 0.5 * (lang_pts / 10.0))
                    view_pts = 8.0 * proxy
                p_fame = min(38.0, 8.0 + len_pts + lang_pts + view_pts)
                summary = wiki.get("enSummary") or wiki.get("nlSummary") or ""

            # Pillar 2: Urban Activity & Vibe (0-22) — volume + spatial density + market streets
            pois_per_100m = poi_score_input / max(1.5, effective_len / 100.0)
            volume_pts = 13.0 * min(1.0, math.log1p(poi_score_input) / math.log1p(120.0))
            density_pts = 9.0 * min(1.0, math.log1p(pois_per_100m) / math.log1p(14.0))
            market_bonus = 2.5 if norm in KNOWN_MARKET_STREETS else 0.0
            p_activity = min(22.0, volume_pts + density_pts + market_bonus)

            # Pillar 3: Corridor & City Structure (0-20) — smooth curves, no sharp cliff
            best_hw_pts = 2.0
            for hw, l_val in hw_len.items():
                if l_val >= 120 or l_val >= 0.2 * total_raw_len:
                    best_hw_pts = max(best_hw_pts, HW_SCORE.get(hw, 3.0))
            if best_hw_pts == 2.0 and hw_len:
                top_hw = max(hw_len.items(), key=lambda kv: HW_SCORE.get(kv[0], 0))[0]
                best_hw_pts = HW_SCORE.get(top_hw, 3.0)
            if sroutes:
                s_bonus = 7.0 if (wiki is not None or poi_score_input >= 20) else 3.5
            else:
                s_bonus = 0.0
            arterial_len = hw_len.get("trunk", 0.0) + hw_len.get("primary", 0.0) + hw_len.get("secondary", 0.0)
            is_arterial = arterial_len >= 200.0
            civic = 0.0
            if is_canal and wiki:
                civic = (
                    7.0
                    + 3.5 * min(1.0, math.log1p(wiki["langCount"]) / math.log1p(8))
                    + 4.5 * min(1.0, poi_score_input / 70.0)
                    + 1.5 * min(1.0, effective_len / 2500.0)
                )
                civic = min(16.5, civic)
            elif wiki and poi_score_input >= 35:
                civic = (
                    5.0
                    + 5.5 * min(1.0, pois_per_100m / 12.0)
                    + 4.5 * min(1.0, math.log1p(wiki["langCount"] + wiki["lengthBytes"] / 3500.0) / math.log1p(10))
                )
                civic = min(15.0, civic)
            p_corridor = min(20.0, max(best_hw_pts + s_bonus, civic))

            # Pillar 4: Public Transit (0-10) — halved from 20 so transit doesn't dominate
            t_cnt = len(trams)
            b_cnt = len(buses)
            tram_pts = min(5.5, 3.2 + 1.15 * (t_cnt - 1)) if t_cnt >= 1 else 0.0
            bus_pts = min(3.5, 1.15 * math.log2(1 + b_cnt)) if b_cnt >= 1 else 0.0
            metro_pts = 2.0 if near_metro else 0.0
            p_transit = min(10.0, tram_pts + bus_pts + metro_pts)

            # Pillar 5 (base part): Network Scale (0-6; + up to 4 outer-gebied anchor boost below)
            len_scale = 6.0 * min(1.0, math.log1p(effective_len / 100.0) / math.log1p(38.0))

            prelim = p_fame + p_activity + p_corridor + p_transit + len_scale
            candidates.append({
                "name": name,
                "norm": norm,
                "geom": merged,
                "lengthM": int(round(effective_len)),
                "stadsdelen": sorted(sds),
                "sRoutes": sorted(sroutes),
                "trams": sorted(trams, key=lambda x: int(x) if x.isdigit() else 999),
                "busCount": b_cnt,
                "poiAddr": norm_poi_addr,
                "hasWiki": wiki is not None,
                "nearMetro": near_metro,
                "isArterial": is_arterial,
                "summary": summary,
                "pillars": [p_fame, p_activity, p_corridor, p_transit, len_scale],
                "prelim": prelim,
            })

    # Apply Outer-Gebied & Outer-Stadsdeel Arterial Anchor Boost (up to +4 pts in pillar 5)
    # Restricted to major arterial spines (>=1200m and S-route or primary/secondary/trunk)
    # so inner-ring shopping streets don't consume outer-district orientation anchor slots.
    boost_by_norm: dict[str, float] = collections.defaultdict(float)
    arterial_cands = [
        c for c in candidates
        if c["lengthM"] >= 1200 and (bool(c["sRoutes"]) or c["isArterial"]) and c["prelim"] >= 48.0
    ]

    # #1 arterial spine in each outer official Gebied gets +4.0
    for g_item in areas_out.get("gebieden", []):
        if g_item.get("stadsdeel") in ("Centrum", "Westpoort"):
            continue
        gx1, gy1, gx2, gy2 = g_item["bbox"]
        g_polys = []
        for p_rings in g_item["polys"]:
            ext = [(p_rings[0][i], p_rings[0][i + 1]) for i in range(0, len(p_rings[0]), 2)]
            g_polys.append(Polygon(ext))
        if not g_polys:
            continue
        g_prep = prep(unary_union(g_polys))
        g_matches = []
        for c in arterial_cands:
            bx1, by1, bx2, by2 = c["geom"].bounds
            if gx2 < bx1 or bx2 < gx1 or gy2 < by1 or by2 < gy1:
                continue
            if g_prep.intersects(c["geom"]):
                g_matches.append(c)
        g_matches.sort(key=lambda c: c["prelim"], reverse=True)
        if g_matches:
            boost_by_norm[g_matches[0]["name"]] = max(boost_by_norm[g_matches[0]["name"]], 4.0)

    # #2 arterial spine in each non-Centrum residential Stadsdeel gets +2.0
    for sd in RESIDENTIAL_STADSDELEN:
        if sd == "Centrum":
            continue
        sd_arts = [c for c in arterial_cands if sd in c["stadsdelen"]]
        sd_arts.sort(key=lambda c: c["prelim"], reverse=True)
        for c in sd_arts[:2]:
            boost_by_norm[c["name"]] = max(boost_by_norm[c["name"]], 2.0)

    for c in candidates:
        b = boost_by_norm.get(c["name"], 0.0)
        c["pillars"][4] = min(10.0, c["pillars"][4] + b)
        c["score"] = round(sum(c["pillars"]), 1)

    candidates.sort(key=lambda c: c["score"], reverse=True)
    top500 = candidates[:500]

    # Build compact output list
    streets_out: list[dict[str, Any]] = []
    street_geoms: list[Any] = []
    for rank, c in enumerate(top500, start=1):
        tier = 1 if rank <= 25 else (2 if rank <= 80 else (3 if rank <= 200 else 4))
        simp = c["geom"].simplify(0.00008, preserve_topology=True)
        parts = [simp] if simp.geom_type == "LineString" else (
            [g for g in simp.geoms if g.geom_type == "LineString"]
        )
        lines = []
        for p in parts:
            flat = round_flat_coords(list(p.coords), prec=5)
            if len(flat) >= 4:
                lines.append(flat)
        if not lines:
            continue

        anchor, angle = compute_label_anchor(c["geom"])
        bbox = geom_bbox_rounded(c["geom"], prec=5)
        street_geoms.append(c["geom"])
        streets_out.append({
            "rank": rank,
            "name": c["name"],
            "score": c["score"],
            "pillars": [round(v, 1) for v in c["pillars"]],
            "tier": tier,
            "sRoutes": c["sRoutes"],
            "trams": c["trams"],
            "busCount": c["busCount"],
            "lengthM": c["lengthM"],
            "stadsdelen": c["stadsdelen"],
            "summary": c["summary"],
            "label": anchor,
            "angle": angle,
            "bbox": bbox,
            "lines": lines,
        })

    # Re-index ranks cleanly 1..N in case any empty geom skipped
    for i, s in enumerate(streets_out, start=1):
        s["rank"] = i
        s["tier"] = 1 if i <= 25 else (2 if i <= 80 else (3 if i <= 200 else 4))

    # Cross-link top 5 ranked streets for each Stadsdeel, Gebied, Wijk
    log("Computing top streets per official area for Inspector cross-links...")
    for level_key in ("stadsdelen", "gebieden", "wijken"):
        for item in areas_out[level_key]:
            # Quick bbox check then exact polygon intersect against top 200 streets
            ax1, ay1, ax2, ay2 = item["bbox"]
            top_ranks = []
            # Reconstruct simplified polygon for intersection test
            polys_sh = []
            for p_rings in item["polys"]:
                ext = [(p_rings[0][i], p_rings[0][i + 1]) for i in range(0, len(p_rings[0]), 2)]
                polys_sh.append(Polygon(ext))
            if not polys_sh:
                continue
            area_p = prep(unary_union(polys_sh))
            for st, sg in zip(streets_out[:250], street_geoms[:250]):
                bx1, by1, bx2, by2 = st["bbox"]
                if ax2 < bx1 or bx2 < ax1 or ay2 < by1 or by2 < ay1:
                    continue
                if area_p.intersects(sg):
                    top_ranks.append(st["rank"])
                    if len(top_ranks) >= 5:
                        break
            item["topStreets"] = top_ranks

    return streets_out


def print_diagnostics(areas_out: dict[str, Any], streets_out: list[dict[str, Any]]) -> None:
    print("\n" + "=" * 78)
    print("AMSTERDAM DATA PIPELINE DIAGNOSTICS (WEESP EXCLUDED)")
    print("=" * 78)
    for k, v in areas_out.items():
        weesp_hits = sum(1 for x in v if x.get("stadsdeel", "").lower() == "weesp")
        print(f"  {k:12s}: {len(v):4d} features (Weesp count: {weesp_hits})")

    print(f"\nRanked streets exported: {len(streets_out)}")
    print("\nTop 40 Streets:")
    print(f"{'Rk':>3} {'Name':32} {'Score':>5} {'Fam':>4} {'Act':>4} {'Cor':>4} {'Tr':>4} {'Scl':>4}  {'S/Tram':14} Stadsdelen")
    for s in streets_out[:40]:
        f, a, co, t, sc = s["pillars"]
        tags = ",".join(s["sRoutes"][:2] + [f"T{x}" for x in s["trams"][:2]])
        sds = ",".join(x[:4] for x in s["stadsdelen"][:3])
        print(f"{s['rank']:3d} {s['name'][:32]:32s} {s['score']:5.1f} {f:4.1f} {a:4.1f} {co:4.1f} {t:4.1f} {sc:4.1f}  {tags:14s} {sds}")

    print("\nBenchmark Street Check:")
    for target in [
        "Albert Cuypstraat", "Herengracht", "Keizersgracht", "Prinsengracht", "Singel",
        "Kalverstraat", "Damrak", "Rokin", "Overtoom", "Ferdinand Bolstraat", "De Boelelaan",
        "Pieter Cornelisz. Hooftstraat", "Stadhouderskade", "Ceintuurbaan", "Wibautstraat",
        "Utrechtsestraat", "Haarlemmerstraat", "Zeedijk", "Warmoesstraat", "Kinkerstraat",
        "Cornelis Lelylaan", "IJburglaan", "Bijlmerdreef", "Johan van Hasseltweg",
        "Parnassusweg", "Elandsgracht", "Postjesweg", "Slotermeerlaan",
    ]:
        hit = next((s for s in streets_out if s["name"].lower() == target.lower()), None)
        if hit:
            print(f"  {target:30s} -> Rank #{hit['rank']:3d} (score {hit['score']:.1f}, pillars={hit['pillars']}, S={hit['sRoutes']}, T={hit['trams']}, summary={'yes' if hit['summary'] else 'no'})")
        else:
            print(f"  {target:30s} -> NOT IN TOP 500!")

    print("\nStadsdeel Coverage in Top 50:")
    top50 = streets_out[:50]
    for sd in sorted(RESIDENTIAL_STADSDELEN):
        cnt = sum(1 for s in top50 if sd in s["stadsdelen"])
        examples = [s["name"] for s in top50 if sd in s["stadsdelen"]][:4]
        print(f"  {sd:12s}: {cnt:2d} streets  ({', '.join(examples)})")


def main() -> None:
    t0 = time.time()
    areas_out, ams_union, extra = fetch_and_build_areas()
    ams_pbf = ensure_amsterdam_pbf()

    log("OSM Pass 1: scanning transit (tram/bus) & S-route relations...")
    rh = RelationHandler()
    rh.apply_file(str(ams_pbf))
    log(
        f"  relations mapped: {len(rh.way_trams)} tram ways, "
        f"{len(rh.way_buses)} bus ways, {len(rh.way_sroutes)} S-route ways"
    )

    clip_buf = ams_union.buffer(0.012)  # subtle buffer for surrounding context (IJ, ring, parks)
    log("OSM Pass 2: extracting water, canals, parks, motorways, rails, POIs & streets...")
    fh = FeatureHandler(ams_union, clip_buf)
    fh.apply_file(str(ams_pbf), locations=True, idx="flex_mem")
    log(
        f"  extracted: {len(fh.street_ways)} street ways, {len(fh.poi_points)} POIs, "
        f"{len(fh.metro_stations)} metro nodes, {len(fh.ns_stations)} NS stations"
    )

    basemap_out = build_basemap_json(fh, extra["meta"], clip_buf)
    wiki_data = fetch_wikipedia_data()
    streets_out = build_street_ranking(fh, rh, wiki_data, extra["stadsdeel_geoms"], areas_out)

    print_diagnostics(areas_out, streets_out)

    # Save compact JSON files
    for fname, obj in [
        ("areas.json", areas_out),
        ("basemap.json", basemap_out),
        ("streets.json", streets_out),
    ]:
        out_path = PROC_DIR / fname
        out_path.write_text(json.dumps(obj, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        log(f"Wrote {out_path.name}: {out_path.stat().st_size / 1024:.1f} KB")

    log(f"Total pipeline time: {time.time() - t0:.1f}s")


if __name__ == "__main__":
    main()
