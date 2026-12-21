#!/usr/bin/env python3
"""Deterministic synthetic fixture generator for the T1 agent benchmark.

Usage::

    python benchmarks/agent/fixtures/generate.py --out /tmp/fixtures --seed 42

The same seed always produces the same fixture bytes.  The generator uses only
synthetic data: no user project, no network access, no real personal data.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sqlite3
import struct
import sys
from pathlib import Path
from typing import Any

SEED = 42

# ---------------------------------------------------------------------------
# Small vector fixtures (pure Python, deterministic JSON text)
# ---------------------------------------------------------------------------

POINTS_3 = {
    "type": "FeatureCollection",
    "features": [
        {
            "type": "Feature",
            "geometry": {"type": "Point", "coordinates": [116.4, 39.9]},
            "properties": {
                "name": "天安门", "score": 1, "category": "a",
                "value": 10, "rating": 4.6, "comment_count": 10,
            },
        },
        {
            "type": "Feature",
            "geometry": {"type": "Point", "coordinates": [116.5, 40.0]},
            "properties": {
                "name": "鸟巢", "score": 2, "category": "b",
                "value": 20, "rating": 4.8, "comment_count": 30,
            },
        },
        {
            "type": "Feature",
            "geometry": {"type": "Point", "coordinates": [116.3, 39.95]},
            "properties": {
                "name": "颐和园", "score": 3, "category": "a",
                "value": 30, "rating": 4.7, "comment_count": 20,
            },
        },
    ],
}

POINTS_6 = {
    "type": "FeatureCollection",
    "features": [
        {
            "type": "Feature",
            "geometry": {"type": "Point", "coordinates": [116.30 + i * 0.05, 39.90 + i * 0.02]},
            "properties": {
                "name": f"P{i + 1}",
                "category": ["A", "A", "B", "B", "C", "C"][i],
                "value": i + 1,
                "rating": [3.1, 4.2, 4.6, 2.9, 4.9, 3.4][i],
                "highway": ["primary", "secondary", "primary", "motorway", "secondary", "primary"][i],
            },
        }
        for i in range(6)
    ],
}

POLYGONS_2 = {
    "type": "FeatureCollection",
    "features": [
        {
            "type": "Feature",
            "geometry": {
                "type": "Polygon",
                "coordinates": [[[116.3, 39.85], [116.45, 39.85], [116.45, 39.95],
                                 [116.3, 39.95], [116.3, 39.85]]],
            },
            "properties": {"name": "zone-a", "population": 100},
        },
        {
            "type": "Feature",
            "geometry": {
                "type": "Polygon",
                "coordinates": [[[116.4, 39.9], [116.55, 39.9], [116.55, 40.0],
                                 [116.4, 40.0], [116.4, 39.9]]],
            },
            "properties": {"name": "zone-b", "population": 200},
        },
    ],
}

LINES_3 = {
    "type": "FeatureCollection",
    "features": [
        {
            "type": "Feature",
            "geometry": {"type": "LineString", "coordinates": [[116.3, 39.9], [116.4, 39.95], [116.5, 40.0]]},
            "properties": {"name": "road-primary", "highway": "primary", "lanes": 4},
        },
        {
            "type": "Feature",
            "geometry": {"type": "LineString", "coordinates": [[116.35, 39.9], [116.45, 39.92]]},
            "properties": {"name": "road-motorway", "highway": "motorway", "lanes": 8},
        },
        {
            "type": "Feature",
            "geometry": {"type": "LineString", "coordinates": [[116.3, 39.95], [116.4, 39.97]]},
            "properties": {"name": "road-secondary", "highway": "secondary", "lanes": 2},
        },
    ],
}

MIXED = {
    "type": "FeatureCollection",
    "features": [
        {"type": "Feature", "geometry": {"type": "MultiPoint", "coordinates": [[116.4, 39.9], [116.41, 39.91]]},
         "properties": {"name": "mp", "kind": "point"}},
        {"type": "Feature", "geometry": {"type": "MultiLineString", "coordinates": [[[116.3, 39.9], [116.4, 39.95]]]},
         "properties": {"name": "ml", "kind": "line"}},
        {"type": "Feature", "geometry": {"type": "Polygon", "coordinates": [[[116.42, 39.93], [116.44, 39.93], [116.44, 39.96], [116.42, 39.96], [116.42, 39.93]]]},
         "properties": {"name": "poly", "kind": "polygon"}},
        {"type": "Feature", "geometry": {"type": "Point", "coordinates": [116.5, 39.99]},
         "properties": {"name": "single", "kind": "point"}},
    ],
}

# Planar (EPSG:3857-style metres) fixture for deterministic spatial analysis.
ANALYSIS = {
    "type": "FeatureCollection",
    "name": "analysis-planar-meters",
    "features": [
        {"type": "Feature", "geometry": {"type": "Polygon", "coordinates": [[[0, 0], [1000, 0], [1000, 1000], [0, 1000], [0, 0]]]},
         "properties": {"name": "square"}},
        {"type": "Feature", "geometry": {"type": "Polygon", "coordinates": [[[200, 200], [800, 200], [800, 800], [200, 800], [200, 200]]]},
         "properties": {"name": "inner"}},
        {"type": "Feature", "geometry": {"type": "LineString", "coordinates": [[0, 0], [300, 400], [1000, 0]]},
         "properties": {"name": "line"}},
        {"type": "Feature", "geometry": {"type": "Point", "coordinates": [500, 500]}, "properties": {"name": "p1", "zone": "inner"}},
        {"type": "Feature", "geometry": {"type": "Point", "coordinates": [100, 100]}, "properties": {"name": "p2", "zone": "outer"}},
        {"type": "Feature", "geometry": {"type": "Point", "coordinates": [900, 900]}, "properties": {"name": "p3", "zone": "outer"}},
        {"type": "Feature", "geometry": {"type": "Point", "coordinates": [1500, 1500]}, "properties": {"name": "p4", "zone": "outside"}},
    ],
}

INVALID = {
    "type": "FeatureCollection",
    "features": [
        {"type": "Feature", "geometry": {"type": "Polygon", "coordinates": [[[0, 0], [1, 1], [1, 0], [0, 1], [0, 0]]]},
         "properties": {"name": "bowtie"}},
        {"type": "Feature", "geometry": {"type": "Polygon", "coordinates": [[[2, 2], [3, 2], [3, 3], [2, 3], [2, 2]]]},
         "properties": {"name": "valid-square"}},
    ],
}


def _dump_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def _write_csv(path: Path, encoding: str) -> None:
    rows = [
        ["name", "lon", "lat", "score", "category"],
        ["丙点", "116.3", "39.95", "3", "a"],
        ["甲点", "116.4", "39.9", "1", "a"],
        ["乙点", "116.5", "40.0", "2", "b"],
    ]
    text = "\n".join(",".join(r) for r in rows) + "\n"
    path.write_bytes(text.encode(encoding))


def _fix_dbf_date(path: Path, *, year: int = 2020, month: int = 1, day: int = 1) -> None:
    """Rewrite dBase header date bytes to keep fixture hashes stable over time."""
    data = bytearray(path.read_bytes())
    if len(data) >= 4:
        data[1] = year - 1900
        data[2] = month
        data[3] = day
        path.write_bytes(bytes(data))


def _write_shapefile(fixtures: Path) -> None:
    import fiona

    folder = fixtures / "points-shp"
    folder.mkdir(parents=True, exist_ok=True)
    schema = {"geometry": "Point", "properties": {"name": "str:24", "score": "int", "category": "str:4"}}
    dst = folder / "points.shp"
    with fiona.open(dst, "w", driver="ESRI Shapefile", crs="EPSG:4326", schema=schema, encoding="utf-8") as sink:
        for i, (name, x, y, cat) in enumerate([
            ("A", 116.4, 39.9, "a"), ("B", 116.5, 40.0, "b"), ("C", 116.3, 39.95, "a"),
        ]):
            sink.write({"geometry": {"type": "Point", "coordinates": (x, y)},
                        "properties": {"name": name, "score": i + 1, "category": cat}})
    for sidecar in folder.iterdir():
        if sidecar.suffix.lower() == ".dbf":
            _fix_dbf_date(sidecar)
    # Make sure a stable .cpg is present.
    (folder / "points.cpg").write_text("UTF-8", encoding="utf-8")


def _write_gpkg(fixtures: Path) -> None:
    import fiona

    dst = fixtures / "places.gpkg"
    if dst.exists():
        dst.unlink()
    points_schema = {"geometry": "Point", "properties": {"name": "str:24", "score": "int"}}
    with fiona.open(dst, "w", driver="GPKG", layer="cities", crs="EPSG:4326",
                    schema=points_schema, encoding="utf-8") as sink:
        for name, x, y, score in [("A", 116.4, 39.9, 1), ("B", 116.5, 40.0, 2), ("C", 116.3, 39.95, 3)]:
            sink.write({"geometry": {"type": "Point", "coordinates": (x, y)},
                        "properties": {"name": name, "score": score}})
    lines_schema = {"geometry": "LineString", "properties": {"name": "str:24"}}
    with fiona.open(dst, "w", driver="GPKG", layer="rivers", crs="EPSG:4326",
                    schema=lines_schema, encoding="utf-8") as sink:
        sink.write({"geometry": {"type": "LineString", "coordinates": [(116.3, 39.9), (116.5, 40.0)]},
                    "properties": {"name": "r1"}})
        sink.write({"geometry": {"type": "LineString", "coordinates": [(116.35, 39.95), (116.45, 39.96)]},
                    "properties": {"name": "r2"}})
    # GeoPackage stores wall-clock "last_change" timestamps in gpkg_contents.
    # Pin them so regeneration produces identical bytes.
    conn = sqlite3.connect(dst)
    try:
        conn.execute("UPDATE gpkg_contents SET last_change='2020-01-01T00:00:00.000Z'")
        conn.commit()
    finally:
        conn.close()


def _write_rasters(fixtures: Path) -> None:
    import numpy as np
    import rasterio
    from rasterio.transform import from_origin

    values = np.array(
        [[1, 2, 3, 4, 5], [6, 7, 8, 9, 10], [11, 12, -9999, 14, 15], [16, 17, 18, 19, 20]],
        dtype="float32",
    )
    profile = {
        "driver": "GTiff", "height": 4, "width": 5, "count": 1,
        "dtype": "float32", "crs": "EPSG:4326", "nodata": -9999.0,
        "transform": from_origin(116.3, 40.0, 0.01, 0.01),
        "compress": "none",
    }
    with rasterio.open(fixtures / "dem.tif", "w", **profile) as dst:
        dst.write(values, 1)

    flat = np.full((2, 2), -9999.0, dtype="float32")
    flat_profile = {**profile, "height": 2, "width": 2,
                    "transform": from_origin(116.3, 40.0, 0.01, 0.01)}
    with rasterio.open(fixtures / "dem-all-nodata.tif", "w", **flat_profile) as dst:
        dst.write(flat, 1)


def _write_osm_recorded(fixtures: Path) -> None:
    payload = {
        "version": 0.6,
        "generator": "opengis-bench-recorded",
        "osm3s": {"timestamp_osm_base": "2020-01-01T00:00:00Z"},
        "elements": [
            {
                "type": "node", "id": 101, "lat": 39.9, "lon": 116.4,
                "tags": {"name": "Bench Cafe", "amenity": "cafe", "wheelchair": "yes"},
            },
            {
                "type": "node", "id": 102, "lat": 39.95, "lon": 116.45,
                "tags": {"name": "Bench Library", "amenity": "library"},
            },
            {
                "type": "node", "id": 103, "lat": 39.92, "lon": 116.35,
                "tags": {"name": "Bench Park", "leisure": "park"},
            },
        ],
    }
    _dump_json(fixtures / "osm-recorded.json", payload)


def _write_script(workspace: Path) -> None:
    script = workspace / "script"
    script.mkdir(parents=True, exist_ok=True)
    code = (
        "\"\"\"Benchmark script fixture: deterministic rerun target.\"\"\"\n"
        "import json\n"
        "\n"
        "def main():\n"
        "    total = sum(i * i for i in range(1, 6))\n"
        "    return {\"total\": total, \"items\": 5}\n"
        "\n"
        "if __name__ == \"__main__\":\n"
        "    print(\"SCRIPT_RESULT=\" + json.dumps(main(), sort_keys=True))\n"
    )
    (script / "rerun_demo.py").write_text(code, encoding="utf-8")


# ---------------------------------------------------------------------------
# Catalog / hashing
# ---------------------------------------------------------------------------

def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def build_fixtures(workspace: Path, *, seed: int = SEED) -> dict[str, Any]:
    """Generate every fixture into ``workspace`` and return a catalog."""
    workspace.mkdir(parents=True, exist_ok=True)
    fixtures = workspace / "fixtures"
    fixtures.mkdir(parents=True, exist_ok=True)
    (workspace / "out").mkdir(parents=True, exist_ok=True)
    _dump_json(fixtures / "points-3.geojson", POINTS_3)
    _dump_json(fixtures / "points-6.geojson", POINTS_6)
    _dump_json(fixtures / "polygons-2.geojson", POLYGONS_2)
    _dump_json(fixtures / "lines-3.geojson", LINES_3)
    _dump_json(fixtures / "mixed.geojson", MIXED)
    _dump_json(fixtures / "analysis.geojson", ANALYSIS)
    _dump_json(fixtures / "invalid.geojson", INVALID)
    _dump_json(fixtures / "empty.geojson", {"type": "FeatureCollection", "features": []})
    _write_csv(fixtures / "points.csv", "utf-8")
    _write_csv(fixtures / "points-gbk.csv", "gb18030")
    _write_shapefile(fixtures)
    _write_gpkg(fixtures)
    _write_rasters(fixtures)
    _write_osm_recorded(fixtures)
    _write_script(workspace)

    files = []
    for path in sorted(p for p in workspace.rglob("*") if p.is_file()):
        rel = path.relative_to(workspace).as_posix()
        if rel.startswith(".opengis/"):
            continue
        files.append({"path": rel, "sha256": sha256_file(path), "bytes": path.stat().st_size})
    catalog = {
        "schemaVersion": "opengis.agent-bench.fixtures.v1",
        "seed": seed,
        "files": files,
        "dataHash": hashlib.sha256(
            json.dumps([[f["path"], f["sha256"]] for f in files], ensure_ascii=False).encode("utf-8")
        ).hexdigest(),
    }
    _dump_json(workspace / "fixtures" / "catalog.json", catalog)
    return catalog


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Generate deterministic T1 benchmark fixtures")
    parser.add_argument("--out", required=True, help="target workspace directory")
    parser.add_argument("--seed", type=int, default=SEED)
    args = parser.parse_args(argv)
    catalog = build_fixtures(Path(args.out), seed=args.seed)
    print(json.dumps({"dataHash": catalog["dataHash"], "files": len(catalog["files"])}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
