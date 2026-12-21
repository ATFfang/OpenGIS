"""inspect_dataset — bounded native GIS data inspection (T7).

The goal is to answer "what is this dataset, can I do X with it?" without
running exploratory Python / loading whole tables into GeoPandas.

* Vector files (SHP / GPKG / GeoJSON) are inspected with Fiona: schema, CRS,
  bounds, a bounded sample, null rates and geometry validity.
* CSV is streamed (encoding detection + type inference + coordinate evidence).
* GeoTIFF is read through Rasterio metadata plus a bounded window / block scan.
* Map layers are sampled through the existing authorized ``rpc.ui.map.*``
  handlers (never copying the whole layer into Python).

Only pure functions live here; the small ``@tool`` wrapper at the bottom
adapts them to the registry. Every default path is bounded in bytes / rows.
"""

from __future__ import annotations

import csv
import io
import itertools
import json
import math
import re
import statistics
import time
from pathlib import Path
from typing import Any, Iterable

from opengis_backend.tools.context import ToolContext, run_async_from_sync
from opengis_backend.tools.registry import tool

# R11: avoid asking the renderer for an unbounded declared layer in full mode.
FULL_MAP_READ_MAX_FEATURES = 2000

INSPECT_DATASET_VERSION = 2

DEFAULT_SAMPLE_SIZE = 1000
MAX_SAMPLE_SIZE = 10000

# R11 round-2: one independent single-read cap for renderer layer queries.
LAYER_QUERY_MAX_LIMIT = FULL_MAP_READ_MAX_FEATURES


def _coerce_sample_size(value: Any) -> int:
    """Strict shared validation (rejects bool, fractional floats, 0/negative/too-large)."""
    if isinstance(value, bool):
        raise InspectError("invalid_sample_size", f"sample_size must be an integer 1..{MAX_SAMPLE_SIZE}")
    if isinstance(value, float) and not value.is_integer():
        raise InspectError("invalid_sample_size", f"sample_size must be an integer 1..{MAX_SAMPLE_SIZE}")
    try:
        size = int(value)
    except (TypeError, ValueError):
        raise InspectError("invalid_sample_size", f"sample_size must be an integer 1..{MAX_SAMPLE_SIZE}")
    if size < 1 or size > MAX_SAMPLE_SIZE:
        raise InspectError("invalid_sample_size", f"sample_size must be 1..{MAX_SAMPLE_SIZE}")
    return size

DEFAULT_MAX_SCAN_ROWS = 50000
DEFAULT_MAX_SECONDS = 20.0
DEFAULT_MAX_BYTES = 32 * 1024 * 1024
DEFAULT_MAX_PREVIEW_ROWS = 3
RASTER_MAX_WINDOW_PIXELS = 262144
RASTER_FULL_BLOCK_ROWS = 256

_VECTOR_SUFFIXES = {".shp", ".gpkg", ".geojson", ".json", ".gml", ".fgb", ".kml"}
_RASTER_SUFFIXES = {".tif", ".tiff", ".vrt", ".img"}
_CSV_SUFFIXES = {".csv", ".tsv", ".txt"}
_SHAPEFILE_SIDECARS = (".dbf", ".shx")


class InspectError(ValueError):
    """A model-actionable inspection failure (error code in message)."""

    def __init__(self, code: str, message: str):
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message


# ──────────────────────────────────────────────────────────────────────
# Path / source resolution
# ──────────────────────────────────────────────────────────────────────

_REMOTE_SCHEME = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*://")
_VFS_PREFIX = re.compile(r"^/(vsi|vsizip|vsicurl|zip|tar|s3|gs|az)", re.IGNORECASE)


def resolve_source_path(workspace: str | None, raw_path: str) -> Path:
    """Resolve a user path safely; reject remote URLs / symlink escapes.

    The workspace boundary is enforced after symlink resolution. When no
    workspace is open an existing absolute local path is allowed (the host
    permission layer still runs before this function).
    """
    text = str(raw_path or "").strip()
    if not text:
        raise InspectError("invalid_source", "empty path")
    if _REMOTE_SCHEME.match(text) or _VFS_PREFIX.match(text):
        raise InspectError(
            "remote_or_vfs_source_not_allowed",
            "only local files are supported; remote URLs and GDAL virtual filesystems are forbidden",
        )
    candidate = Path(text).expanduser()
    if not candidate.is_absolute():
        base = Path(workspace).expanduser().resolve() if workspace else Path.cwd().resolve()
        candidate = base / candidate
    try:
        resolved = candidate.resolve(strict=True)
    except FileNotFoundError as exc:
        raise InspectError("source_not_found", f"file not found: {text}") from exc
    if not resolved.is_file():
        raise InspectError("source_not_file", f"not a regular file: {text}")
    if workspace:
        root = Path(workspace).expanduser().resolve()
        if resolved != root and root not in resolved.parents:
            raise InspectError(
                "source_outside_workspace",
                f"path resolves outside the workspace: {text}",
            )
    for suffix in (".txt", ".json"):
        # probe read permission early
        pass
    return resolved


def _pick_layer(path: Path, layer: str | None) -> tuple[str, list[str]]:
    """Return the requested layer and the full candidate list."""
    import fiona

    try:
        layers = list(fiona.listlayers(str(path)))
    except Exception as exc:  # noqa: BLE001
        raise InspectError("unreadable_dataset", f"cannot list layers: {exc}") from exc
    if not layers:
        raise InspectError("empty_dataset", "dataset has no layers")
    if layer:
        if layer not in layers:
            raise InspectError(
                "layer_not_found",
                f"layer {layer!r} not found; candidates: {layers}",
            )
        return layer, layers
    if len(layers) > 1:
        raise InspectError(
            "layer_required",
            "multiple layers found; specify layer= one of: " + ", ".join(layers),
        )
    return layers[0], layers


# ──────────────────────────────────────────────────────────────────────
# Small helpers
# ──────────────────────────────────────────────────────────────────────


def _crs_info(raw_crs: Any) -> dict[str, Any]:
    """Describe a CRS without ever guessing an EPSG code."""
    if not raw_crs:
        return {"id": None, "unit": None}
    try:
        from pyproj import CRS

        crs = CRS.from_user_input(raw_crs)
        epsg = crs.to_epsg()
        crs_id = f"EPSG:{epsg}" if epsg else crs.to_string()
        if crs.is_geographic:
            unit = "degree"
        else:
            axis = crs.axis_info[0] if crs.axis_info else None
            unit = (axis.unit_name if axis is not None else None) or "unknown"
        return {"id": crs_id, "unit": unit, "_geographic": bool(crs.is_geographic)}
    except Exception:  # noqa: BLE001
        return {"id": str(raw_crs), "unit": "unknown", "_geographic": False}


def _public_crs(info: dict[str, Any]) -> dict[str, Any]:
    return {"id": info.get("id"), "unit": info.get("unit")}


def _infer_scalar(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, (int, float)):
        return "number"
    if isinstance(value, (list, tuple)):
        return "array"
    if isinstance(value, dict):
        return "object"
    text = str(value).strip()
    if text == "":
        return "null"
    try:
        int(text)
        return "integer"
    except ValueError:
        pass
    try:
        float(text)
        return "number"
    except ValueError:
        return "string"


def _merge_type(types: set[str]) -> str:
    clean = {t for t in types if t != "null"}
    if not clean:
        return "unknown"
    if clean <= {"integer", "number"}:
        return "number"
    if clean <= {"boolean"}:
        return "boolean"
    if "string" in clean or len(clean) > 1:
        return "mixed" if len(clean) > 1 and "string" not in clean else "string"
    return clean.pop()


def _field_summary(name: str, values: list[Any]) -> dict[str, Any]:
    total = len(values)
    nulls = sum(1 for v in values if v is None or (isinstance(v, str) and v.strip() == ""))
    types = {_infer_scalar(v) for v in values if v is not None}
    info: dict[str, Any] = {
        "name": name,
        "type": _merge_type(types),
        "nullRate": round(nulls / total, 4) if total else 0,
    }
    numeric = [v for v in values if isinstance(v, (int, float)) and not isinstance(v, bool)
               and not (isinstance(v, float) and (math.isnan(v) or math.isinf(v)))]
    if len(numeric) > max(4, total // 2):
        info["stats"] = {
            "min": min(numeric),
            "max": max(numeric),
            "mean": round(statistics.fmean(numeric), 6),
        }
    return info


def _valid_json_value(v: Any) -> Any:
    if isinstance(v, float) and (math.isnan(v) or math.isinf(v)):
        return None
    return v


# ──────────────────────────────────────────────────────────────────────
# CSV
# ──────────────────────────────────────────────────────────────────────

_CSV_ENCODINGS = ("utf-8-sig", "utf-8", "gb18030", "cp1252", "latin-1")
_LAT_HINT = re.compile(r"(^|_)(lat|latitude|y|纬度)($|_)", re.IGNORECASE)
_LON_HINT = re.compile(r"(^|_)(lon|lng|long|longitude|x|经度)($|_)", re.IGNORECASE)


def _detect_csv_encoding(path: Path, probe_bytes: int = 65536) -> str:
    prefix = path.open("rb").read(probe_bytes)
    if prefix.startswith(b"\xef\xbb\xbf"):
        return "utf-8-sig"
    for enc in _CSV_ENCODINGS:
        if enc == "utf-8-sig":
            continue
        try:
            prefix.decode(enc)
            return enc
        except UnicodeDecodeError:
            continue
    return "utf-8"


def inspect_csv_file(
    path: Path,
    *,
    mode: str,
    sample_size: int,
    fields: list[str] | None,
    include_preview: bool,
    seed: int,
    budget_seconds: float = DEFAULT_MAX_SECONDS,
    max_scan_rows: int = DEFAULT_MAX_SCAN_ROWS,
) -> dict[str, Any]:
    started = time.monotonic()
    encoding = _detect_csv_encoding(path)
    size = path.stat().st_size
    warnings: list[str] = []
    if encoding not in {"utf-8-sig", "utf-8"}:
        warnings.append(f"Non-UTF-8 CSV; decoded as {encoding}.")

    with path.open("r", encoding=encoding, newline="", errors="replace") as handle:
        sample_text = handle.read(min(size, 131072))
        try:
            dialect = csv.Sniffer().sniff(sample_text, delimiters=",;\t|")
            delimiter = dialect.delimiter
        except csv.Error:
            delimiter = "\t" if path.suffix.lower() == ".tsv" else ","
            warnings.append("Could not detect delimiter; assumed " + repr(delimiter))
        handle.seek(0)
        reader = csv.reader(handle, delimiter=delimiter)
        try:
            header = next(reader)
        except StopIteration:
            raise InspectError("empty_dataset", "CSV has no header row")
        header = [str(name).strip() or f"column_{i + 1}" for i, name in enumerate(header)]
        if len(set(header)) != len(header):
            warnings.append("Duplicate column names detected; they are kept in order.")
        selected = header
        if fields:
            missing = [f for f in fields if f not in header]
            if missing:
                raise InspectError("unknown_fields", f"fields not found: {missing}")
            selected = [h for h in header if h in set(fields)]

        sample_values: dict[str, list[Any]] = {name: [] for name in header}
        sample_rows: list[dict[str, Any]] = []
        row_count = 0
        eof = False
        scan_limit = max_scan_rows if mode != "metadata" else 0
        skipped_rows = 0

        if mode == "metadata":
            # Read a bounded prefix for type evidence only; claim no count.
            rows_iter: Iterable[list[str]] = itertools.islice(reader, min(sample_size, 64))
            eof = False
        elif mode == "full":
            rows_iter = reader
            scan_limit = None
        else:
            rows_iter = reader
            scan_limit = max(sample_size, max_scan_rows)

        for row in rows_iter:
            if mode != "metadata" and row_count + skipped_rows >= scan_limit:
                eof = False
                break
            if len(row) != len(header):
                skipped_rows += 1
                if skipped_rows <= 3:
                    warnings.append(
                        f"Row {row_count + skipped_rows} has {len(row)} columns (expected {len(header)}); skipped."
                    )
                continue
            row_count += 1
            record = {name: (row[i].strip() if row[i].strip() != "" else None)
                      for i, name in enumerate(header)}
            if len(sample_rows) < sample_size:
                sample_rows.append(record)
                for name in header:
                    sample_values[name].append(record[name])
            if row_count % 5000 == 0 and time.monotonic() - started > budget_seconds:
                warnings.append(
                    f"Time budget exceeded after {row_count} rows; scan stopped (prefix only)."
                )
                eof = False
                break
        else:
            eof = True

    basis = "exact" if (eof and mode != "metadata") else ("unknown" if mode == "metadata" else "estimated")
    if mode == "metadata":
        basis = "unknown"
    count = {
        "value": row_count if basis == "exact" else (
            None if mode == "metadata" else (row_count or None)
        ),
        "basis": basis,
    }
    if basis != "exact" and mode != "metadata":
        warnings.append(
            f"Count is a prefix scan ({row_count} rows); the CSV may contain more rows."
        )

    numeric_columns: dict[str, list[float]] = {}
    for name in header:
        numeric_columns[name] = [
            float(v) for v in sample_values[name]
            if isinstance(v, str) and _looks_numeric(v)
        ]

    lat_candidates, lon_candidates = [], []
    for name in header:
        nums = numeric_columns[name]
        if not nums:
            continue
        lo, hi = min(nums), max(nums)
        if _LAT_HINT.search(name) and -90 <= lo and hi <= 90:
            lat_candidates.append(name)
        if _LON_HINT.search(name) and -180 <= lo and hi <= 180:
            lon_candidates.append(name)
    coord_candidates = [
        {"latitude": lat, "longitude": lon}
        for lat in lat_candidates[:3]
        for lon in lon_candidates[:3]
        if lat != lon
    ]
    if coord_candidates:
        warnings.append(
            "Coordinate columns guessed from names and ranges: "
            + ", ".join(f"{c['latitude']}/{c['longitude']}" for c in coord_candidates[:3])
            + " (no CRS is implied by CSV)."
        )

    fields_out = [
        _field_summary(name, sample_values[name]) for name in selected
    ]
    preview = None
    if include_preview:
        preview = [
            {name: _valid_json_value(row.get(name)) for name in selected}
            for row in sample_rows[:DEFAULT_MAX_PREVIEW_ROWS]
        ]

    return {
        "kind": "table",
        "sourceId": str(path),
        "crs": {"id": None, "unit": None},
        "bbox": None,
        "count": count,
        "geometry": None,
        "fields": fields_out,
        "sample": {
            "method": "prefix" if basis != "exact" or sample_size < row_count else "all",
            "size": len(sample_rows),
            "seed": seed,
            "coverage": "all" if row_count == len(sample_rows) and basis == "exact" else "sample",
        },
        "warnings": warnings,
        "artifactId": None,
        "table": {
            "encoding": encoding,
            "delimiter": delimiter,
            "columnCount": len(header),
            "rowCountScanned": row_count,
            "skippedRows": skipped_rows,
            "coordinateCandidates": coord_candidates,
        },
        "preview": preview,
    }


def _looks_numeric(value: str) -> bool:
    try:
        float(value)
        return True
    except (TypeError, ValueError):
        return False


# ──────────────────────────────────────────────────────────────────────
# Vector (Fiona)
# ──────────────────────────────────────────────────────────────────────


def _feature_geometry_stats(features: list[dict[str, Any]]) -> dict[str, Any]:
    def _geom_dict(geom: Any) -> dict[str, Any] | None:
        if geom is None:
            return None
        if isinstance(geom, dict):
            return geom
        interface = getattr(geom, "__geo_interface__", None)
        if isinstance(interface, dict):
            return interface
        try:
            return dict(geom)
        except Exception:  # noqa: BLE001
            return None

    types: set[str] = set()
    empty = 0
    invalid = 0
    valid_checked = 0
    try:
        from shapely.geometry import shape
        from shapely.validation import explain_validity

        have_shapely = True
    except Exception:  # noqa: BLE001
        have_shapely = False

    for feature in features:
        raw_geom = feature.get("geometry") if isinstance(feature, dict) else None
        geom = _geom_dict(raw_geom)
        if not geom:
            empty += 1
            continue
        gtype = geom.get("type")
        if gtype:
            types.add(str(gtype))
        if have_shapely:
            try:
                g = shape(geom)
                valid_checked += 1
                if g.is_empty:
                    empty += 1
                elif not g.is_valid:
                    invalid += 1
            except Exception:  # noqa: BLE001
                invalid += 1
    return {
        "types": sorted(types),
        "empty": empty,
        "invalid": invalid,
        "validityChecked": valid_checked,
    }


def inspect_vector_file(
    path: Path,
    *,
    layer: str | None,
    mode: str,
    sample_size: int,
    fields: list[str] | None,
    include_preview: bool,
    seed: int,
    budget_seconds: float = DEFAULT_MAX_SECONDS,
) -> dict[str, Any]:
    import fiona

    suffix = path.suffix.lower()
    if suffix == ".shp":
        missing_sidecars = [
            ext for ext in _SHAPEFILE_SIDECARS
            if not path.with_suffix(ext).exists() and not (path.parent / (path.stem + ext)).exists()
        ]
        if missing_sidecars:
            raise InspectError(
                "missing_shapefile_sidecar",
                "Shapefile is missing " + ", ".join(missing_sidecars),
            )

    chosen, layers = _pick_layer(path, layer)
    warnings: list[str] = []
    started = time.monotonic()

    try:
        with fiona.open(str(path), layer=chosen) as src:
            schema = src.schema or {}
            properties = dict(schema.get("properties") or {})
            if fields:
                missing = [f for f in fields if f not in properties]
                if missing:
                    raise InspectError("unknown_fields", f"fields not found: {missing}")
            geom_type = schema.get("geometry")
            crs = _crs_info(src.crs)
            try:
                bounds = src.bounds
                bbox = list(bounds) if bounds is not None else None
            except Exception:  # noqa: BLE001 - empty layers cannot compute bounds
                bbox = None
                if mode != "metadata":
                    warnings.append("Bounds could not be calculated (empty layer or unsupported driver).")
            declared_count: int | None = None
            if mode != "metadata":
                try:
                    declared_count = len(src)
                except Exception:  # noqa: BLE001
                    declared_count = None
            sample: list[dict[str, Any]] = []
            if mode != "metadata":
                for index, feature in enumerate(src):
                    sample.append(dict(feature))
                    if len(sample) >= sample_size:
                        break
                    if index % 2000 == 0 and time.monotonic() - started > budget_seconds:
                        warnings.append(
                            f"Time budget exceeded after {index} features; sample truncated."
                        )
                        break
            elif geom_type is None:
                warnings.append("Geometry type could not be determined from metadata.")
    except InspectError:
        raise
    except Exception as exc:  # noqa: BLE001
        raise InspectError("unreadable_dataset", f"fiona failed: {exc}") from exc

    if crs.get("_geographic"):
        warnings.append("Geographic coordinates. Do not buffer in degrees; project first.")
    if crs.get("id") is None:
        warnings.append("Dataset declares no CRS; CRS is unknown (no EPSG guessed).")
    if len(layers) > 1:
        warnings.append(f"Dataset has {len(layers)} layers; inspected layer {chosen!r}.")

    property_values: dict[str, list[Any]] = {name: [] for name in properties}
    for feature in sample:
        props = feature.get("properties") or {}
        for name in properties:
            property_values[name].append(props.get(name))

    fields_out = []
    for name, ftype in properties.items():
        summary = _field_summary(name, property_values.get(name, []))
        if ftype and summary.get("type") in {"unknown", "mixed"}:
            summary["type"] = str(ftype).split(":")[0]
        fields_out.append(summary)

    size = len(sample)
    count_value: Any = declared_count
    basis = "exact" if declared_count is not None else "unknown"
    if mode == "metadata":
        count_value = declared_count
    if mode != "metadata" and declared_count is not None and size >= len(sample) and sample_size < declared_count:
        basis = "exact"
    if declared_count is None and mode != "metadata":
        basis = "unknown"
        warnings.append("Driver could not count features quickly; count is unknown.")
    elif declared_count is not None and sample_size < declared_count:
        warnings.append(
            f"Schema/validity/null-rate evidence is from a bounded sample of {size} of {declared_count} features."
        )

    preview = None
    if include_preview:
        name_filter = set(fields or properties.keys())
        preview = []
        for feature in sample[:DEFAULT_MAX_PREVIEW_ROWS]:
            props = feature.get("properties") or {}
            preview.append({k: _valid_json_value(v) for k, v in props.items() if k in name_filter})

    geometry = _feature_geometry_stats(sample) if mode != "metadata" else {
        "types": [str(geom_type)] if geom_type else [],
        "empty": 0,
        "invalid": 0,
        "validityChecked": 0,
    }
    # A sample can never prove that no invalid geometry exists in an
    # un-sampled remainder.
    geometry["coverage"] = "sample" if declared_count and sample_size < declared_count else (
        "declared" if mode == "metadata" else "all"
    )

    return {
        "kind": "vector",
        "sourceId": str(path),
        "layer": chosen,
        "candidateLayers": layers if len(layers) > 1 else None,
        "crs": _public_crs(crs),
        "bbox": bbox,
        "count": {"value": count_value, "basis": basis},
        "geometry": geometry,
        "fields": fields_out,
        "sample": {
            "method": "all" if size and (declared_count is None or size == declared_count) else "bounded",
            "size": size,
            "seed": seed,
            "coverage": "all" if declared_count is not None and size == declared_count else "sample",
        },
        "warnings": warnings,
        "artifactId": None,
        "preview": preview,
    }


# ──────────────────────────────────────────────────────────────────────
# Raster (Rasterio)
# ──────────────────────────────────────────────────────────────────────


def _band_stats_from_masked(masked: Any) -> dict[str, Any] | None:
    import numpy as np

    values = masked.compressed() if hasattr(masked, "compressed") else masked
    values = np.asarray(values)
    finite = values[np.isfinite(values)]
    if finite.size == 0:
        return None
    return {
        "min": float(finite.min()),
        "max": float(finite.max()),
        "mean": float(finite.mean()),
        "std": float(finite.std()),
        "validPixels": int(finite.size),
    }


def inspect_raster_file(
    path: Path,
    *,
    mode: str,
    sample_size: int,
    budget_seconds: float = DEFAULT_MAX_SECONDS,
) -> dict[str, Any]:
    try:
        import numpy as np
        import rasterio
        from rasterio.windows import Window
    except Exception as exc:  # noqa: BLE001
        raise InspectError("rasterio_unavailable", str(exc)) from exc

    warnings: list[str] = []
    started = time.monotonic()
    try:
        dataset = rasterio.open(str(path))
    except Exception as exc:  # noqa: BLE001
        raise InspectError("unreadable_dataset", f"rasterio open failed: {exc}") from exc

    with dataset as ds:
        width, height = int(ds.width), int(ds.height)
        band_count = int(ds.count)
        crs = _crs_info(ds.crs)
        bounds = list(ds.bounds) if ds.bounds is not None else None
        resolution = [abs(float(ds.res[0])), abs(float(ds.res[1]))]
        nodata = ds.nodata
        dtypes = [str(d) for d in ds.dtypes]
        transform = list(ds.transform)[:6] if ds.transform is not None else None
        mask_flags = ds.mask_flag_enums if hasattr(ds, "mask_flag_enums") else None

        if crs.get("_geographic"):
            warnings.append("Geographic raster: resolution is in degrees, not metres.")
        if crs.get("id") is None:
            warnings.append("Raster declares no CRS; resolution units are unknown.")
        if nodata is None:
            warnings.append("No NoData value declared; only NaN/Inf pixels are skipped.")
        if mask_flags and any("PER_DATASET" in str(m) for m in mask_flags):
            warnings.append("Dataset has a per-dataset mask; it is honoured in the stats.")

        band_stats: list[dict[str, Any]] = []
        sampled_pixels = 0
        for band in range(1, band_count + 1):
            if mode == "full":
                # Block scan bounded by memory: process RASTER_FULL_BLOCK_ROWS rows
                # at a time and update running statistics.
                stats: dict[str, Any] | None = None
                total_valid = 0
                total = 0
                for row0 in range(0, height, RASTER_FULL_BLOCK_ROWS):
                    rows = min(RASTER_FULL_BLOCK_ROWS, height - row0)
                    window = Window(0, row0, width, rows)
                    arr = ds.read(band, window=window, masked=True).astype("float64")
                    total += arr.size
                    chunk = _band_stats_from_masked(arr)
                    if chunk is None:
                        continue
                    total_valid += chunk["validPixels"]
                    if stats is None:
                        stats = {**chunk, "m2": 0.0}
                    # Merge sum-based statistics: recompute from merged mean/std is
                    # approximate for std, so fall back to weighted variance update.
                    n_new = chunk["validPixels"]
                    n_old = total_valid - n_new
                    mean_old = stats["mean"]
                    mean_new = chunk["mean"]
                    var_old = stats["std"] ** 2
                    var_new = chunk["std"] ** 2
                    if n_old + n_new:
                        delta = mean_new - mean_old
                        mean = mean_old + delta * n_new / (n_old + n_new)
                        var = (n_old * var_old + n_new * var_new + delta * delta * n_old * n_new / (n_old + n_new)) / (n_old + n_new)
                        stats.update({
                            "min": min(stats["min"], chunk["min"]),
                            "max": max(stats["max"], chunk["max"]),
                            "mean": mean,
                            "std": math.sqrt(max(0.0, var)),
                            "validPixels": total_valid,
                        })
                    if time.monotonic() - started > budget_seconds * 10:
                        warnings.append("Full raster scan exceeded its time budget; stats are partial.")
                        break
                if stats is None:
                    band_stats.append({"band": band, "stats": None, "warning": "all pixels invalid or NoData"})
                    warnings.append(f"Band {band} has no valid pixels (all NaN/Infinity/NoData).")
                else:
                    band_stats.append({
                        "band": band, "stats": stats,
                        "validFraction": round(stats["validPixels"] / total, 6) if total else 0,
                    })
            else:
                # Bounded decimated window: choose an integer step so the
                # sampled window never exceeds RASTER_MAX_WINDOW_PIXELS.
                step = max(1, int(math.ceil(math.sqrt(width * height / RASTER_MAX_WINDOW_PIXELS))))
                out_h = min(height, max(1, height // step))
                out_w = min(width, max(1, width // step))
                arr = ds.read(
                    band,
                    out_shape=(out_h, out_w),
                    resampling=rasterio.enums.Resampling.nearest,
                    masked=True,
                ).astype("float64")
                sampled_pixels += arr.size
                stats = _band_stats_from_masked(arr)
                entry: dict[str, Any] = {"band": band, "stats": stats}
                if stats is None:
                    entry["warning"] = "all pixels invalid or NoData"
                    warnings.append(f"Band {band} has no valid pixels (all NaN/Infinity/NoData).")
                else:
                    entry["validFraction"] = round(stats["validPixels"] / arr.size, 6) if arr.size else 0
                band_stats.append(entry)

    method = "full_block_scan" if mode == "full" else ("decimated_window" if mode != "metadata" else "metadata")
    return {
        "kind": "raster",
        "sourceId": str(path),
        "crs": _public_crs(crs),
        "bbox": bounds,
        "count": {"value": height * width, "basis": "exact"},
        "geometry": None,
        "fields": [
            {"name": f"band_{i + 1}", "type": dtypes[i] if i < len(dtypes) else "unknown"}
            for i in range(band_count)
        ],
        "sample": {
            "method": method,
            "size": sampled_pixels if mode != "full" else 0,
            "seed": None,
            "coverage": "all" if mode == "full" else "sample",
        },
        "warnings": warnings,
        "artifactId": None,
        "raster": {
            "width": width,
            "height": height,
            "bands": band_count,
            "dtypes": dtypes,
            "resolution": resolution,
            "transform": transform,
            "nodata": nodata,
            "bandStats": band_stats,
        },
    }


# ──────────────────────────────────────────────────────────────────────
# Map layer source (via authorized rpc.ui.map.* handlers)
# ──────────────────────────────────────────────────────────────────────


def inspect_map_layer(
    ctx: ToolContext,
    layer_id: str,
    *,
    sample_size: int,
    fields: list[str] | None,
    include_preview: bool,
    mode: str = "sample",
) -> dict[str, Any]:
    async def _call(method: str, params: dict) -> Any:
        return await ctx.request(method, params)

    if mode not in {"metadata", "sample", "full"}:
        raise InspectError("invalid_mode", "mode must be metadata, sample or full")

    try:
        layer = run_async_from_sync(_call("rpc.ui.map.get_layer", {"layer_id": layer_id}))
    except Exception as exc:  # noqa: BLE001
        raise InspectError("layer_not_found", f"get_layer failed: {exc}") from exc

    warnings: list[str] = []
    if mode != "metadata":
        warnings.append(
            "In-memory map layer: sample comes from the renderer's paged query_features, not the file."
        )
    sample_features: list[dict[str, Any]] = []
    truncated = False
    full_unavailable = False
    query_ok = True
    query_error: str | None = None
    full_cap_exceeded = False
    declared_count = int(layer.get("feature_count") or 0)
    if mode != "metadata":
        limit = max(1, min(int(sample_size), LAYER_QUERY_MAX_LIMIT))
        if mode == "full":
            if layer.get("full_data_available") is False:
                full_unavailable = True
                warnings.append(
                    "full data is not available for this in-memory layer (renderer only has a sample); "
                    "returning a bounded sample. Use the underlying source file for a full scan."
                )
            elif declared_count > FULL_MAP_READ_MAX_FEATURES:
                # Never ask the renderer to serialize a huge declared layer in one go.
                full_cap_exceeded = True
                warnings.append(
                    f"declared feature_count {declared_count} exceeds the full-read cap "
                    f"({FULL_MAP_READ_MAX_FEATURES}); returning a bounded sample. "
                    "Use the underlying source file for a complete read."
                )
            else:
                limit = max(limit, declared_count) if declared_count > 0 else max(limit, 1)
        limit = max(1, min(limit, LAYER_QUERY_MAX_LIMIT))
        try:
            result = run_async_from_sync(
                _call(
                    "rpc.ui.map.query_features",
                    {"layer_id": layer_id, "limit": limit},
                )
            )
            sample_features = list(result.get("features") or [])
            truncated = bool(result.get("truncated"))
        except Exception as exc:  # noqa: BLE001
            query_ok = False
            query_error = str(exc)
            warnings.append(f"query_features failed: {exc}")
    # R11 revalidation: a failed query must never be reported as full coverage.
    # Also be conservative when the declared count is larger than what came back.
    returned_short = mode == "full" and declared_count > 0 and len(sample_features) < declared_count
    full_coverage = (
        mode == "full" and query_ok and not truncated and not full_unavailable
        and not full_cap_exceeded and not returned_short
    )
    if full_coverage:
        coverage = "all"
    elif mode == "metadata":
        coverage = "sample"
    elif not query_ok:
        coverage = "failed"
    elif truncated or full_cap_exceeded or returned_short:
        coverage = "partial"
    else:
        coverage = "sample"

    field_info = layer.get("fields") or []
    available = [str(f.get("name")) for f in field_info if f.get("name")]
    if fields:
        missing = [f for f in fields if f not in available]
        if missing:
            raise InspectError("unknown_fields", f"fields not found: {missing}")
    keys = fields or available
    values: dict[str, list[Any]] = {name: [] for name in keys}
    for feature in sample_features:
        props = feature.get("properties") or {}
        for name in keys:
            values[name].append(props.get(name))

    fields_out = []
    declared_types = {f.get("name"): f.get("type") for f in field_info}
    for name in keys:
        summary = _field_summary(name, values[name])
        if summary.get("type") in {"unknown", "mixed"} and declared_types.get(name):
            summary["type"] = str(declared_types[name])
        fields_out.append(summary)

    bbox = layer.get("bbox")
    if isinstance(bbox, dict):
        bbox = [bbox.get(k) for k in ("minX", "minY", "maxX", "maxY")]
    crs_raw = layer.get("crs")
    crs = _crs_info(crs_raw) if crs_raw else {"id": None, "unit": None}
    if crs.get("_geographic"):
        warnings.append("Geographic coordinates. Do not buffer in degrees.")

    geometry = _feature_geometry_stats(sample_features)
    geometry["coverage"] = "all" if full_coverage else ("unknown" if not query_ok else "sample")

    preview = None
    if include_preview:
        preview = [
            {k: _valid_json_value((f.get("properties") or {}).get(k)) for k in keys}
            for f in sample_features[:DEFAULT_MAX_PREVIEW_ROWS]
        ]

    return {
        "kind": "vector",
        "sourceId": f"layer:{layer_id}",
        "layer": layer_id,
        "crs": _public_crs(crs),
        "bbox": bbox,
        "count": {
            "value": layer.get("feature_count"),
            "basis": "declared",
        },
        "geometry": geometry,
        "fields": fields_out,
        "sample": {
            "method": "full_page" if full_coverage else ("metadata" if mode == "metadata" else "page"),
            "size": len(sample_features),
            "seed": None,
            "coverage": coverage,
            "complete": full_coverage,
        },
        "query": {"ok": query_ok, "error": query_error},
        "warnings": warnings,
        "artifactId": None,
        "preview": preview,
        "sampled": bool(layer.get("sampled")),
        "fullDataAvailable": layer.get("full_data_available"),
        "truncated": truncated,
    }


# ──────────────────────────────────────────────────────────────────────
# Artifact resolution + cache
# ──────────────────────────────────────────────────────────────────────


def _resolve_artifact(workspace: str | None, artifact_id: str) -> dict[str, Any]:
    if not workspace:
        raise InspectError("artifact_not_found", "artifact lookup requires a workspace")
    from opengis_backend.tools.artifact_access import find_artifact

    item = find_artifact(workspace, artifact_id)
    if item is not None:
        return item
    raise InspectError("artifact_not_found", f"artifact {artifact_id!r} was not found or expired")


_cache: dict[tuple, dict[str, Any]] = {}
_CACHE_LIMIT = 32


def _cache_key(
    workspace: str | None,
    path: Path,
    params: dict[str, Any],
) -> tuple:
    stat = path.stat()
    sidecars = ()
    if path.suffix.lower() == ".shp":
        sidecars = tuple(
            (ext, (path.parent / (path.stem + ext)).stat().st_mtime_ns)
            for ext in _SHAPEFILE_SIDECARS
            if (path.parent / (path.stem + ext)).exists()
        )
    return (
        "inspect-v" + str(INSPECT_DATASET_VERSION),
        str(Path(workspace).expanduser().resolve()) if workspace else "",
        str(path),
        stat.st_size,
        stat.st_mtime_ns,
        sidecars,
        tuple(sorted(params.items())),
    )


def _cache_get(key: tuple) -> dict[str, Any] | None:
    cached = _cache.get(key)
    if cached is None:
        return None
    # Return a shallow copy so callers cannot mutate the cache.
    return json.loads(json.dumps(cached))


def _cache_put(key: tuple, value: dict[str, Any]) -> None:
    if len(_cache) >= _CACHE_LIMIT:
        _cache.pop(next(iter(_cache)))
    _cache[key] = json.loads(json.dumps(value))


def clear_inspection_cache() -> None:
    _cache.clear()


def _parse_source(
    *,
    source: str | None,
    path: str | None,
    layer_id: str | None,
    artifact_id: str | None,
) -> tuple[str, str]:
    """Return (kind, value) where kind is path | layer | artifact."""
    explicit = [bool(path), bool(layer_id), bool(artifact_id)]
    if sum(explicit) > 1:
        raise InspectError("ambiguous_source", "specify only one of path / layer_id / artifact_id")
    if path:
        return "path", str(path)
    if layer_id:
        return "layer", str(layer_id)
    if artifact_id:
        return "artifact", str(artifact_id)
    text = str(source or "").strip()
    if not text:
        raise InspectError(
            "invalid_source",
            "provide source (file path, layer:<id> or artifact:<id>) or path / layer_id / artifact_id",
        )
    if text.startswith("layer:"):
        return "layer", text.split(":", 1)[1]
    if text.startswith("artifact:"):
        return "artifact", text.split(":", 1)[1]
    return "path", text


def inspect_dataset_pure(
    *,
    workspace: str | None,
    source: str | None = None,
    path: str | None = None,
    layer_id: str | None = None,
    artifact_id: str | None = None,
    layer: str | None = None,
    mode: str = "sample",
    sample_size: int = DEFAULT_SAMPLE_SIZE,
    fields: list[str] | None = None,
    include_preview: bool = False,
    seed: int = 42,
    use_cache: bool = True,
) -> dict[str, Any]:
    """Pure, testable entry point (no ToolContext)."""
    if mode not in {"metadata", "sample", "full"}:
        raise InspectError("invalid_mode", "mode must be metadata, sample or full")
    sample_size = _coerce_sample_size(sample_size)
    if not isinstance(seed, int):
        try:
            seed = int(seed)
        except (TypeError, ValueError):
            seed = 42
    kind, value = _parse_source(source=source, path=path, layer_id=layer_id, artifact_id=artifact_id)
    if kind == "artifact":
        item = _resolve_artifact(workspace, value)
        if item.get("path"):
            resolved = resolve_source_path(workspace, str(item["path"]))
            result = inspect_dataset_pure(
                workspace=workspace, path=str(resolved), layer=layer, mode=mode,
                sample_size=sample_size, fields=fields, include_preview=include_preview,
                seed=seed, use_cache=use_cache,
            )
            result["artifactId"] = value
            return result
        if item.get("layer_id"):
            raise InspectError(
                "layer_artifact_requires_context",
                f"artifact {value!r} points to a map layer; call with layer_id={item['layer_id']!r}",
            )
        raise InspectError("artifact_not_inspectable", f"artifact {value!r} has no file path or layer")

    if kind == "layer":
        raise InspectError("layer_requires_context", "map layer inspection needs the tool context")

    resolved = resolve_source_path(workspace, value)
    suffix = resolved.suffix.lower()
    params = {
        "mode": mode, "sampleSize": sample_size,
        "fields": tuple(fields or ()), "includePreview": bool(include_preview),
        "seed": seed, "layer": layer or "",
    }
    key = _cache_key(workspace, resolved, params)
    if use_cache:
        cached = _cache_get(key)
        if cached is not None:
            cached["cacheHit"] = True
            return cached

    if suffix in _CSV_SUFFIXES:
        result = inspect_csv_file(
            resolved, mode=mode, sample_size=sample_size, fields=fields,
            include_preview=include_preview, seed=seed,
        )
    elif suffix in _RASTER_SUFFIXES:
        result = inspect_raster_file(
            resolved, mode=mode, sample_size=sample_size,
        )
    elif suffix in _VECTOR_SUFFIXES or not suffix:
        result = inspect_vector_file(
            resolved, layer=layer, mode=mode, sample_size=sample_size,
            fields=fields, include_preview=include_preview, seed=seed,
        )
    else:
        # Try raster then vector based on magic bytes.
        try:
            result = inspect_raster_file(resolved, mode=mode, sample_size=sample_size)
        except InspectError as exc:
            if exc.code not in {"unreadable_dataset", "rasterio_unavailable"}:
                raise
            result = inspect_vector_file(
                resolved, layer=layer, mode=mode, sample_size=sample_size,
                fields=fields, include_preview=include_preview, seed=seed,
            )

    if use_cache:
        _cache_put(key, result)
    return result


# ──────────────────────────────────────────────────────────────────────
# Tool wrapper
# ──────────────────────────────────────────────────────────────────────


@tool(
    name="inspect_dataset",
    display_name="Inspect Dataset",
    description=(
        "Inspect a local geospatial dataset (SHP/GPKG/GeoJSON/CSV/GeoTIFF) or a map "
        "layer before analysis: kind, CRS/unit, bbox, count, geometry validity, "
        "field types/null rates and a bounded sample preview. Use this first to "
        "answer 'can I buffer this by 500m?' or to check CRS and field names — "
        "do not load a whole table with execute_code just to inspect it. "
        "Default mode is a bounded sample; full scans must be requested explicitly."
    ),
    category="data",
    params=[
        {"name": "source", "type": "string", "required": False,
         "description": (
             "File path (relative to workspace) or 'layer:<layer_id>' or "
             "'artifact:<artifactId>'. Exactly one source is required."
         )},
        {"name": "path", "type": "string", "required": False,
         "description": "Explicit file path alias for source."},
        {"name": "layer_id", "type": "string", "required": False,
         "description": "In-memory map layer id (sampled via authorized map RPC)."},
        {"name": "artifact_id", "type": "string", "required": False,
         "description": "Artifact id from the workspace artifact index."},
        {"name": "layer", "type": "string", "required": False,
         "description": "Layer name for multi-layer datasets (GPKG); required when ambiguous."},
        {"name": "mode", "type": "enum", "required": False,
         "options": ["metadata", "sample", "full"], "default": "sample",
         "description": "metadata = structure only; sample = bounded sample (default); full = bounded block scan."},
        {"name": "sample_size", "type": "number", "required": False, "default": DEFAULT_SAMPLE_SIZE,
         "description": f"Sample size, 1..{MAX_SAMPLE_SIZE}. Default {DEFAULT_SAMPLE_SIZE}."},
        {"name": "fields", "type": "array", "required": False,
         "description": "Optional field whitelist. Default: schema only, no raw rows."},
        {"name": "include_preview", "type": "boolean", "required": False, "default": False,
         "description": "Include up to 3 raw sample rows (only for whitelisted fields)."},
        {"name": "seed", "type": "number", "required": False, "default": 42,
         "description": "Sampling seed recorded in the result."},
    ],
    returns=(
        "dict with kind, crs, bbox, count{basis}, geometry, fields, sample{method,size,seed}, "
        "warnings and optional raster band statistics."
    ),
    examples=["inspect_dataset(source='data/points.geojson')",
              "inspect_dataset(source='layer:poi', mode='metadata')"],
    needs_context=True,
    tags=["dataset", "inspect", "crs", "schema", "preview", "raster", "vector"],
    group="core",
)
def inspect_dataset(
    ctx: ToolContext,
    source: str | None = None,
    path: str | None = None,
    layer_id: str | None = None,
    artifact_id: str | None = None,
    layer: str | None = None,
    mode: str = "sample",
    sample_size: int = DEFAULT_SAMPLE_SIZE,
    fields: list[str] | None = None,
    include_preview: bool = False,
    seed: int = 42,
) -> dict[str, Any]:
    workspace = (getattr(ctx, "meta", None) or {}).get("workspace_path")
    try:
        sample_size = _coerce_sample_size(sample_size)
        if mode not in {"metadata", "sample", "full"}:
            raise InspectError("invalid_mode", "mode must be metadata, sample or full")
        kind, value = _parse_source(
            source=source, path=path, layer_id=layer_id, artifact_id=artifact_id
        )
        if kind == "layer":
            return inspect_map_layer(
                ctx, value, sample_size=int(sample_size), fields=fields,
                include_preview=bool(include_preview), mode=mode,
            )
        if kind == "artifact":
            item = _resolve_artifact(workspace, value)
            from opengis_backend.tools.artifact_access import artifact_authorized

            if not artifact_authorized(ctx, item):
                raise InspectError(
                    "artifact_not_authorized",
                    f"artifact {value!r} belongs to another conversation",
                )
            if item.get("layer_id") and not item.get("path"):
                return inspect_map_layer(
                    ctx, str(item["layer_id"]), sample_size=int(sample_size),
                    fields=fields, include_preview=bool(include_preview), mode=mode,
                )
        result = inspect_dataset_pure(
            workspace=workspace, source=source, path=path,
            layer_id=None, artifact_id=artifact_id, layer=layer, mode=mode,
            sample_size=sample_size, fields=fields,
            include_preview=bool(include_preview), seed=seed,
        )
        return result
    except InspectError as exc:
        return {
            "success": False,
            "error": exc.code,
            "message": exc.message,
        }


__all__ = [
    "INSPECT_DATASET_VERSION",
    "InspectError",
    "clear_inspection_cache",
    "inspect_csv_file",
    "inspect_dataset",
    "inspect_dataset_pure",
    "inspect_map_layer",
    "inspect_raster_file",
    "inspect_vector_file",
    "resolve_source_path",
]
