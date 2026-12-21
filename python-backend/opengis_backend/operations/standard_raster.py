"""Raster processing for standard Operations."""

from __future__ import annotations

import math
import operator
from contextlib import ExitStack

import geopandas as gpd
import numpy as np
import pandas as pd
import rasterio
from rasterio.enums import Resampling
from rasterio.mask import mask
from rasterio.transform import from_origin
from rasterio.warp import calculate_default_transform, reproject
from rasterio.windows import Window


def _profile(src, *, dtype=None, count=None, **kwargs):
    return {
        "driver": "GTiff", "width": src.width, "height": src.height, "count": count or src.count,
        "crs": src.crs, "transform": src.transform, "dtype": dtype or src.dtypes[0],
        "nodata": src.nodata, "compress": "deflate", "tiled": True, "blockxsize": 256, "blockysize": 256,
    } | kwargs


def _warp(operation, src, params, path):
    if not src.crs:
        raise ValueError("Input raster must have a defined CRS")
    pixel = params.get("cell_size")
    if operation == "resample_raster":
        target = src.crs
        if src.transform.b or src.transform.d:
            raise ValueError("Resampling requires a north-up raster grid")
        bounds = src.bounds
        transform = from_origin(bounds.left, bounds.top, pixel, pixel)
        width, height = math.ceil((bounds.right - bounds.left) / pixel), math.ceil((bounds.top - bounds.bottom) / pixel)
    else:
        target = rasterio.crs.CRS.from_user_input(params["target_crs"])
        transform, width, height = calculate_default_transform(
            src.crs, target, src.width, src.height, *src.bounds, resolution=pixel,
        )
    if width * height > 250_000_000:
        raise ValueError("Requested output exceeds 250 million cells. Increase cell size.")
    method = Resampling[params.get("resampling", "nearest")]
    nodata = src.nodata
    if nodata is None:
        # Keep valid zero values distinct from cells outside the input footprint.
        dtype, nodata = "float64", np.nan
    else:
        dtype = src.dtypes[0]
    with rasterio.open(path, "w", **_profile(src, dtype=dtype, width=width, height=height,
                                             crs=target, transform=transform, nodata=nodata)) as dst:
        for band in src.indexes:
            reproject(rasterio.band(src, band), rasterio.band(dst, band), src_crs=src.crs,
                      src_transform=src.transform, src_nodata=src.nodata,
                      dst_crs=target, dst_transform=transform, dst_nodata=nodata,
                      resampling=method)
    return path, None


def _zones(path, raster):
    zones = gpd.read_file(path)
    if zones.crs is None or raster.crs is None:
        raise ValueError("Raster and zone or mask layer must have a defined CRS")
    if not zones.geom_type.dropna().isin(["Polygon", "MultiPolygon"]).all():
        raise ValueError("Mask or zone layer must contain polygons")
    return zones.to_crs(raster.crs)


def _mask(src, params, source, path):
    zones = _zones(source(params["mask_path"]), src)
    shapes = [geom for geom in zones.geometry if geom is not None and not geom.is_empty]
    if not shapes:
        raise ValueError("Mask contains no polygons")
    image, transform = mask(src, shapes, crop=True, filled=False,
                            all_touched=params.get("all_touched", False))
    dtype, nodata = (src.dtypes[0], src.nodata) if src.nodata is not None else ("float64", np.nan)
    with rasterio.open(path, "w", **_profile(src, dtype=dtype, width=image.shape[2],
                                             height=image.shape[1], transform=transform, nodata=nodata)) as dst:
        dst.write(image.astype(dtype).filled(nodata))
    return path, None


def _summary(values):
    return {"valid_count": int(values.size), "min": float(values.min()) if values.size else None,
            "max": float(values.max()) if values.size else None,
            "mean": float(values.mean(dtype="float64")) if values.size else None,
            "sum": float(values.sum(dtype="float64")) if values.size else None}


def _zonal(src, params, source, directory):
    path = source(params["zones_path"])
    band = params.get("band", 1)
    records = []
    if params.get("zone_kind", "vector") == "raster":
        with rasterio.open(path) as zones:
            _aligned(src, zones)
            groups = {}
            for _, window in src.block_windows(band):
                ids = zones.read(1, window=window, masked=True)
                values = src.read(band, window=window, masked=True)
                valid = ~(np.ma.getmaskarray(ids) | np.ma.getmaskarray(values)) & np.isfinite(ids.data) & np.isfinite(values.data)
                zone_ids, vals = ids.data[valid], values.data[valid]
                for zone_id in np.unique(zone_ids):
                    stat = _summary(vals[zone_ids == zone_id])
                    prior = groups.get(zone_id)
                    if prior:
                        prior["valid_count"] += stat["valid_count"]
                        prior["sum"] += stat["sum"]
                        prior["min"] = min(prior["min"], stat["min"])
                        prior["max"] = max(prior["max"], stat["max"])
                    else:
                        groups[zone_id] = stat
            for zone_id, stat in sorted(groups.items()):
                records.append({"zone": zone_id, **stat, "mean": stat["sum"] / stat["valid_count"]})
    else:
        zones = _zones(path, src)
        field = params.get("zone_field")
        if field and not zones[field].is_unique:
            zones = zones.dissolve(by=field, dropna=False, as_index=False)
        for i, (_, row) in enumerate(zones.iterrows(), 1):
            geom = row[zones.geometry.name]
            values = np.array([])
            if geom is not None and not geom.is_empty:
                try:
                    data, _ = mask(src, [geom], indexes=band, crop=True, filled=False,
                                   all_touched=params.get("all_touched", False))
                    values = data.compressed()
                    values = values[np.isfinite(values)]
                except ValueError as error:
                    if "do not overlap" not in str(error):
                        raise
            records.append({"zone": row[field] if field else i, **_summary(values)})
    out = directory / "result.csv"
    pd.DataFrame(records, columns=["zone", "valid_count", "min", "max", "mean", "sum"]).to_csv(out, index=False)
    return out, len(records)


def _aligned(left, right):
    if (left.crs, left.transform, left.width, left.height) != (right.crs, right.transform, right.width, right.height):
        raise ValueError("Inputs must share a CRS, pixel grid and extent. Align rasters first.")


def _calculate(src, params, source, path):
    functions = {"add": operator.add, "subtract": operator.sub, "multiply": operator.mul,
                 "divide": operator.truediv, "greater": operator.gt, "less": operator.lt, "equal": operator.eq}
    function = functions[params["operator"]]
    band = params.get("band", 1)
    with ExitStack() as stack:
        other = stack.enter_context(rasterio.open(source(params["other_path"]))) if params.get("other_path") else None
        if other:
            _aligned(src, other)
        if other is None and "value" not in params:
            raise ValueError("Provide a scalar value or other_path")
        dst = stack.enter_context(rasterio.open(path, "w", **_profile(src, count=1, dtype="float64", nodata=np.nan)))
        for _, window in dst.block_windows(1):
            left = src.read(band, window=window, masked=True).astype("float64")
            right = other.read(params.get("other_band", 1), window=window, masked=True).astype("float64") if other else params["value"]
            invalid = np.ma.getmaskarray(left) | ~np.isfinite(left.data)
            if other:
                invalid |= np.ma.getmaskarray(right) | ~np.isfinite(right.data)
            with np.errstate(divide="ignore", invalid="ignore", over="ignore"):
                data = np.asarray(function(left, right), dtype="float64")
            if params["operator"] in ("greater", "less", "equal"):
                data = np.where(data, params.get("true_value", 1), params.get("false_value", 0)).astype("float64")
            data[invalid | ~np.isfinite(data)] = np.nan
            dst.write(data, 1, window=window)
    return path, None


def _slope(src, params, path):
    if not src.crs or not src.crs.is_projected or src.transform.b or src.transform.d:
        raise ValueError("Slope requires a projected, north-up DEM")
    horizontal_m = src.crs.linear_units_factor[1]
    vertical_m = 0.3048 if params.get("elevation_unit") == "foot" else 1
    dx, dy = abs(src.transform.a) * horizontal_m, abs(src.transform.e) * horizontal_m
    with rasterio.open(path, "w", **_profile(src, count=1, dtype="float32", nodata=np.nan)) as dst:
        for _, window in dst.block_windows(1):
            padded = Window(window.col_off - 1, window.row_off - 1, window.width + 2, window.height + 2)
            dem = src.read(params.get("band", 1), window=padded, boundless=True,
                           masked=True, fill_value=src.nodata).astype("float64").filled(np.nan) * vertical_m
            if window.row_off == 0:
                dem[0, :] = np.nan
            if window.col_off == 0:
                dem[:, 0] = np.nan
            if window.row_off + window.height == src.height:
                dem[-1, :] = np.nan
            if window.col_off + window.width == src.width:
                dem[:, -1] = np.nan
            east = dem[:-2, 2:] + 2 * dem[1:-1, 2:] + dem[2:, 2:]
            west = dem[:-2, :-2] + 2 * dem[1:-1, :-2] + dem[2:, :-2]
            north = dem[:-2, :-2] + 2 * dem[:-2, 1:-1] + dem[:-2, 2:]
            south = dem[2:, :-2] + 2 * dem[2:, 1:-1] + dem[2:, 2:]
            gradient = np.hypot((east - west) / (8 * dx), (north - south) / (8 * dy))
            gradient[~np.isfinite(dem[1:-1, 1:-1])] = np.nan
            values = gradient * 100 if params.get("unit") == "percent" else np.degrees(np.arctan(gradient))
            dst.write(values.astype("float32"), 1, window=window)
    return path, None


def run_raster(operation, params, source, directory):
    path = directory / "result.tif"
    with rasterio.open(source(params["input_path"])) as src:
        if operation in ("project_raster", "resample_raster"):
            return _warp(operation, src, params, path)
        if operation == "extract_by_mask":
            return _mask(src, params, source, path)
        if operation == "zonal_statistics_as_table":
            return _zonal(src, params, source, directory)
        if operation == "raster_calculator":
            return _calculate(src, params, source, path)
        if operation == "slope":
            return _slope(src, params, path)
    raise ValueError(f"Unknown raster operation: {operation}")
