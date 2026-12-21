"""Vector and table algorithms used by the standard toolbox."""

from __future__ import annotations

import math
import operator

import geopandas as gpd
import numpy as np
import pandas as pd
import shapely
from pyproj import CRS
from shapely.geometry import Polygon, box


def _table(path):
    if path.suffix.lower() == ".csv":
        return pd.read_csv(path)
    return gpd.read_file(path, ignore_geometry=True)


def _same_crs(frame, target):
    if frame.crs is None or target is None:
        raise ValueError("Define the source CRS for every input layer first")
    return frame.to_crs(target) if frame.crs != target else frame


def _metric(frame, requested=None):
    if frame.crs is None:
        raise ValueError("Define the source CRS before measuring distances")
    if requested:
        frame = frame.to_crs(requested)
    elif frame.crs.is_geographic:
        west, south, east, north = frame.to_crs(4326).total_bounds
        if not np.isfinite([west, south, east, north]).all() or east - west > 6 or south < -80 or north > 84:
            raise ValueError("Set a suitable projected working_crs for this study extent")
        frame = frame.to_crs(frame.estimate_utm_crs())
    if not frame.crs.is_projected or not frame.crs.axis_info:
        raise ValueError("Use a projected working CRS")
    return frame, frame.crs.axis_info[0].unit_conversion_factor


def _filtered(table, conditions, match):
    tests = []
    comparisons = {"eq": operator.eq, "ne": operator.ne, "lt": operator.lt, "lte": operator.le,
                   "gt": operator.gt, "gte": operator.ge}
    for test in conditions:
        column = table[test["field"]]
        op = test["op"]
        if op == "is_null":
            selected = column.isna()
        elif op == "not_null":
            selected = column.notna()
        elif op == "in":
            selected = column.isin(test["value"])
        elif op == "between":
            selected = column.between(*test["value"])
        else:
            selected = comparisons[op](column, test["value"]) & column.notna()
        tests.append(selected.fillna(False))
    if not tests:
        return table.copy()
    mask = pd.concat(tests, axis=1)
    return table[mask.any(axis=1) if match == "any" else mask.all(axis=1)].copy()


def _statistics(table, fields, group_by):
    if group_by:
        groups = table.groupby(group_by, dropna=False, sort=False)
        result = groups.size().rename("feature_count").reset_index()
        for i, item in enumerate(fields):
            values = groups[item["field"]]
            column = f"{item['field']}_{item['stat']}_{i + 1}"
            series = values.sum(min_count=1) if item["stat"] == "sum" else values.agg(item["stat"])
            result = result.merge(series.rename(column).reset_index(), on=group_by)
        return result
    row = {"feature_count": len(table)}
    for i, item in enumerate(fields):
        values = table[item["field"]]
        row[f"{item['field']}_{item['stat']}_{i + 1}"] = (
            values.sum(min_count=1) if item["stat"] == "sum" else values.agg(item["stat"])
        )
    return pd.DataFrame([row])


def _overlay(frame, other, how, geometry_type=None):
    result = gpd.overlay(frame, other, how=how, keep_geom_type=geometry_type is None, make_valid=False)
    if geometry_type:
        family = {"point": ["Point", "MultiPoint"], "line": ["LineString", "MultiLineString"],
                  "polygon": ["Polygon", "MultiPolygon"]}[geometry_type]
        result = result.explode(index_parts=False, ignore_index=True)
        result = result[result.geom_type.isin(family)]
    return result


def _geometry_family(frame):
    types = set(frame.geom_type.dropna().str.removeprefix("Multi"))
    if len(types) > 1:
        raise ValueError("Input layer must have a single geometry family")
    return next(iter(types), None)


def _require_polygon(frame):
    if _geometry_family(frame) not in ("Polygon", None):
        raise ValueError("Mask or zone layer must contain polygons")


def _buffers(frame, params, rings=False):
    metric, factor = _metric(frame, params.get("working_crs"))
    if rings:
        distances = sorted(set(params["distances_m"]))
        previous = None
        rows = []
        for distance in distances:
            geom = shapely.union_all(metric.buffer(distance / factor))
            ring = geom.difference(previous) if previous is not None and params.get("mode", "rings") == "rings" else geom
            rows.append({"distance_m": distance, "geometry": ring})
            previous = geom
        return gpd.GeoDataFrame(rows, geometry="geometry", crs=metric.crs).to_crs(frame.crs)
    metric = metric.copy()
    distances = pd.to_numeric(metric[params["distance_field"]]) if params.get("distance_field") else params.get("distance_m")
    if distances is None or not np.isfinite(distances).all():
        raise ValueError("Provide finite buffer distances or a numeric distance field")
    metric.geometry = metric.buffer(distances / factor)
    if params.get("dissolve"):
        metric = gpd.GeoDataFrame(geometry=[metric.geometry.union_all() if hasattr(metric.geometry, "union_all")
                                           else shapely.union_all(metric.geometry)], crs=metric.crs)
    return metric.to_crs(frame.crs)


def _nearest(frame, other, params):
    metric, factor = _metric(frame, params.get("working_crs"))
    joined = _same_crs(other, metric.crs)
    valid = joined.geometry.notna() & ~joined.is_empty
    positions = np.flatnonzero(valid)
    geoms = joined.geometry.iloc[positions].to_numpy()
    frame_geoms = metric.geometry.to_numpy()
    radius = params.get("radius_m")
    count = params.get("neighbors", 1)
    tree = shapely.STRtree(geoms)
    result = []
    if count > 1 and radius is None:
        raise ValueError("Provide radius_m when requesting more than one nearest neighbor")
    for i, geometry in enumerate(frame_geoms):
        if geometry is None or geometry.is_empty:
            continue
        if radius is not None:
            candidates = tree.query(geometry, predicate="dwithin", distance=radius / factor)
            distances = shapely.distance(geometry, geoms[candidates])
        else:
            candidates, distances = tree.query_nearest(geometry, all_matches=True, return_distance=True)
        candidates = positions[candidates]
        ordered = sorted(zip(distances, candidates), key=lambda pair: (pair[0], pair[1]))[:count]
        result.extend((i + 1, int(j) + 1, float(distance * factor), rank)
                      for rank, (distance, j) in enumerate(ordered, 1))
    return pd.DataFrame(result, columns=["input_row", "near_row", "distance_m", "rank"])


def _grid(params):
    west, south, east, north = params["bounds"]
    size = params["size"]
    if east <= west or north <= south:
        raise ValueError("Grid bounds must have positive width and height")
    crs = CRS.from_user_input(params["crs"])
    if not crs.is_projected:
        raise ValueError("Use a projected CRS and express grid size in its coordinate units")
    hexagonal = params.get("shape") == "hexagon"
    dx = 1.5 * size if hexagonal else size
    dy = math.sqrt(3) * size if hexagonal else size
    cols, rows = math.ceil((east - west) / dx) + int(hexagonal), math.ceil((north - south) / dy) + int(hexagonal)
    if cols * rows > 250_000:
        raise ValueError("Choose a larger cell size or a smaller extent")
    extent = box(west, south, east, north)
    cells = []
    for col in range(cols):
        for row in range(rows):
            x, y = west + col * dx, south + row * dy
            if hexagonal:
                y += dy / 2 * (col % 2)
                cell = Polygon([(x + size * math.cos(k * math.pi / 3), y + size * math.sin(k * math.pi / 3))
                                for k in range(6)])
            else:
                cell = box(x, y, x + size, y + size)
            if cell.intersects(extent):
                cells.append(cell)
    return gpd.GeoDataFrame({"cell_id": np.arange(1, len(cells) + 1)}, geometry=cells, crs=crs)


def _summarize(zones, features, params):
    _require_polygon(zones)
    zones, factor = _metric(zones, params.get("working_crs"))
    features = _same_crs(features, zones.crs)
    family = _geometry_family(features)
    pairs = zones.sindex.query(features.geometry, predicate="intersects")
    z = zones.copy()
    z["feature_count"] = np.bincount(pairs[1], minlength=len(zones))
    if family in ("Polygon", "LineString"):
        portions = shapely.intersection(features.geometry.to_numpy()[pairs[0]], zones.geometry.to_numpy()[pairs[1]])
        measure = shapely.area(portions) * factor ** 2 if family == "Polygon" else shapely.length(portions) * factor
        z["area_m2" if family == "Polygon" else "length_m"] = np.bincount(pairs[1], weights=measure,
                                                                           minlength=len(zones))
    return z


def run_vector(operation, params, source, directory):
    def read(path):
        return gpd.read_file(source(path))

    if operation == "generate_tessellation":
        result = _grid(params)
    elif operation == "summary_statistics":
        result = _statistics(_table(source(params["input_path"])), params.get("statistics", []),
                             params.get("group_by", []))
    elif operation == "xy_table_to_point":
        table = _table(source(params["input_path"]))
        x, y = (pd.to_numeric(table[params[key]], errors="coerce") for key in ("x_field", "y_field"))
        valid = np.isfinite(x) & np.isfinite(y)
        crs = CRS.from_user_input(params["source_crs"])
        if crs.is_geographic:
            valid &= x.between(-180, 180) & y.between(-90, 90)
        geometry = gpd.points_from_xy(x[valid], y[valid], crs=crs)
        result = gpd.GeoDataFrame(table[valid].copy(), geometry=geometry, crs=crs)
        if (~valid).any():
            pd.DataFrame({"input_row": np.flatnonzero(~valid) + 1,
                          "reason": "invalid_coordinate"}).to_csv(directory / "result.invalid.csv", index=False)
    elif operation == "merge_layers":
        frames = [read(path) for path in params["input_paths"]]
        if len({_geometry_family(frame) for frame in frames if len(frame)}) > 1:
            raise ValueError("Merge requires compatible geometry types")
        result = gpd.GeoDataFrame(pd.concat([_same_crs(frame, frames[0].crs).rename_geometry("geometry")
                                            if frame.geometry.name != "geometry" else _same_crs(frame, frames[0].crs)
                                            for frame in frames], ignore_index=True), crs=frames[0].crs)
    else:
        frame = read(params["input_path"])
        if operation == "project_vector":
            result = _same_crs(frame, CRS.from_user_input(params["target_crs"]))
        elif operation == "define_projection":
            result = frame.set_crs(params["target_crs"], allow_override=True)
        elif operation == "check_geometry":
            valid = frame.is_valid & ~frame.is_empty
            reasons = shapely.is_valid_reason(frame.geometry.to_numpy())
            result = pd.DataFrame({"input_row": np.flatnonzero(~valid) + 1,
                                   "reason": np.where(frame.is_empty, "Empty geometry", reasons)[~valid]})
            result["reason"] = result["reason"].fillna("Missing geometry")
        elif operation == "repair_geometry":
            family = _geometry_family(frame)
            fixed = shapely.make_valid(frame.geometry.to_numpy())
            frame = frame.assign(geometry=fixed, source_row=np.arange(1, len(frame) + 1))
            frame = frame.set_geometry("geometry")
            result = frame.explode(index_parts=False, ignore_index=True)
            keep = result.geom_type.str.removeprefix("Multi").eq(family) & ~result.is_empty
            affected = np.flatnonzero(~frame.source_row.isin(result.loc[keep, "source_row"])) + 1
            if len(affected):
                pd.DataFrame({"input_row": affected, "reason": "no_repaired_geometry_of_input_type"}).to_csv(
                    directory / "result.repair.csv", index=False)
            result = result[keep]
        elif operation == "dissolve":
            fields = params.get("group_by", [])
            result = frame[fields + [frame.geometry.name]].dissolve(by=fields or None, dropna=False, as_index=False)
            if params.get("singleparts"):
                result = result.explode(index_parts=False, ignore_index=True)
        elif operation == "multipart_to_singlepart":
            result = frame.assign(source_row=np.arange(1, len(frame) + 1)).explode(index_parts=False, ignore_index=True)
        elif operation == "calculate_geometry_attributes":
            metric, factor = _metric(frame, params.get("working_crs"))
            result = frame.copy()
            for field in params["measurements"]:
                result[field] = metric.area * factor ** 2 if field == "area_m2" else metric.length * factor
        elif operation in ("buffer", "multiple_ring_buffer"):
            result = _buffers(frame, params, rings=operation == "multiple_ring_buffer")
        elif operation == "select_features":
            result = _filtered(frame, params["conditions"], params.get("match", "all"))
        else:
            other = _same_crs(read(params["other_path"]), frame.crs)
            if operation == "clip_vector":
                _require_polygon(other)
                result = frame.clip(other, keep_geom_type=True)
            elif operation in ("intersect", "erase", "union_overlay"):
                if operation in ("erase", "union_overlay"):
                    _require_polygon(other)
                if operation == "union_overlay":
                    _require_polygon(frame)
                result = _overlay(frame, other, {"intersect": "intersection", "erase": "difference",
                                                "union_overlay": "union"}[operation], params.get("geometry_type"))
            elif operation == "spatial_join":
                fields = params.get("join_fields")
                if fields is not None:
                    other = other[[*fields, other.geometry.name]]
                result = frame.sjoin(other, how="left" if params.get("keep_unmatched", True) else "inner",
                                     predicate=params.get("predicate", "intersects"))
            elif operation == "generate_near_table":
                result = _nearest(frame, other, params)
            elif operation == "summarize_within":
                result = _summarize(frame, other, params).to_crs(frame.crs)
            else:
                raise ValueError(f"Unknown vector operation: {operation}")

    if isinstance(result, gpd.GeoDataFrame):
        path = directory / "result.gpkg"
        result.to_file(path, driver="GPKG", layer="result", index=False)
    else:
        path = directory / "result.csv"
        result.to_csv(path, index=False)
    return path, len(result)
