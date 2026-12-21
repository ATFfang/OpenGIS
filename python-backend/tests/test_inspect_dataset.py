"""T7: inspect_dataset native, bounded dataset inspection."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest

from opengis_backend.tools.builtin.inspect_dataset import (
    InspectError,
    clear_inspection_cache,
    inspect_csv_file,
    inspect_dataset,
    inspect_dataset_pure,
    inspect_map_layer,
    inspect_raster_file,
    inspect_vector_file,
    resolve_source_path,
)


@pytest.fixture(autouse=True)
def _clear_cache():
    clear_inspection_cache()
    yield
    clear_inspection_cache()


def _write_geojson(path: Path, features: list[dict]) -> None:
    path.write_text(
        json.dumps({"type": "FeatureCollection", "features": features}),
        encoding="utf-8",
    )


def _point(name: str, score, x: float, y: float) -> dict:
    return {
        "type": "Feature",
        "properties": {"name": name, "score": score},
        "geometry": {"type": "Point", "coordinates": [x, y]},
    }


def test_three_point_geojson_contract(tmp_path: Path):
    path = tmp_path / "points.geojson"
    _write_geojson(path, [
        _point("a", 1, 116.3, 39.9),
        _point("b", 2, 116.4, 39.95),
        _point("c", None, 116.5, 40.0),
    ])
    result = inspect_dataset_pure(workspace=str(tmp_path), path="points.geojson")
    assert result["kind"] == "vector"
    assert result["crs"] == {"id": "EPSG:4326", "unit": "degree"}
    assert result["bbox"][0] == pytest.approx(116.3)
    assert result["count"] == {"value": 3, "basis": "exact"}
    assert result["geometry"]["types"] == ["Point"]
    assert result["geometry"]["empty"] == 0
    assert result["geometry"]["invalid"] == 0
    fields = {f["name"]: f for f in result["fields"]}
    assert fields["score"]["type"] == "number"
    assert fields["score"]["nullRate"] == pytest.approx(1 / 3, abs=1e-3)
    assert result["sample"]["size"] == 3
    assert result["sample"]["seed"] == 42
    assert any("Geographic coordinates" in w for w in result["warnings"])
    # Default does not return raw preview rows.
    assert result.get("preview") is None
    assert "artifactId" in result


def test_no_crs_is_reported_as_unknown_not_guessed(tmp_path: Path):
    import fiona

    path = tmp_path / "nocrs.shp"
    schema = {"geometry": "Point", "properties": {"id": "int", "name": "str"}}
    with fiona.open(
        str(path), "w", driver="ESRI Shapefile", schema=schema, crs=None
    ) as dst:
        dst.write({
            "geometry": {"type": "Point", "coordinates": [1.0, 2.0]},
            "properties": {"id": 1, "name": "one"},
        })
    result = inspect_dataset_pure(workspace=str(tmp_path), path="nocrs.shp")
    assert result["crs"]["id"] is None
    assert result["crs"]["unit"] is None
    assert any("no CRS" in w for w in result["warnings"])
    assert result["count"]["value"] == 1


def test_invalid_polygon_mixed_geometry_and_empty_layer(tmp_path: Path):
    invalid = tmp_path / "invalid.geojson"
    _write_geojson(invalid, [{
        "type": "Feature",
        "properties": {"n": 1},
        "geometry": {
            "type": "Polygon",
            "coordinates": [[[0, 0], [1, 1], [1, 0], [0, 1], [0, 0]]],
        },
    }])
    result = inspect_dataset_pure(workspace=str(tmp_path), path="invalid.geojson")
    assert result["geometry"]["invalid"] >= 1

    mixed = tmp_path / "mixed.geojson"
    _write_geojson(mixed, [
        _point("p", 1, 0, 0),
        {"type": "Feature", "properties": {"name": "poly", "score": 2},
         "geometry": {"type": "Polygon", "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 0]]]}},
    ])
    result = inspect_dataset_pure(workspace=str(tmp_path), path="mixed.geojson")
    assert set(result["geometry"]["types"]) == {"Point", "Polygon"}

    empty = tmp_path / "empty.geojson"
    _write_geojson(empty, [])
    result = inspect_dataset_pure(workspace=str(tmp_path), path="empty.geojson")
    assert result["count"]["value"] == 0
    assert result["sample"]["size"] == 0


def test_non_utf8_csv_streamed_with_coordinate_evidence(tmp_path: Path):
    path = tmp_path / "places.csv"
    text = "名称,纬度,经度,人口\n北京,39.9,116.3,2154\n上海,31.2,121.5,2487\n广州,23.1,113.2,1868\n"
    path.write_bytes(text.encode("gb18030"))
    result = inspect_dataset_pure(workspace=str(tmp_path), path="places.csv")
    assert result["kind"] == "table"
    assert result["table"]["encoding"] == "gb18030"
    assert result["count"] == {"value": 3, "basis": "exact"}
    candidates = result["table"]["coordinateCandidates"]
    assert {"latitude": "纬度", "longitude": "经度"} in candidates
    fields = {f["name"]: f for f in result["fields"]}
    assert fields["人口"]["type"] == "number"
    assert result["crs"]["id"] is None

    # Field whitelist and preview
    scoped = inspect_dataset_pure(
        workspace=str(tmp_path), path="places.csv",
        fields=["名称"], include_preview=True,
    )
    assert [f["name"] for f in scoped["fields"]] == ["名称"]
    assert scoped["preview"][0] == {"名称": "北京"}
    assert "省级" not in scoped["fields"]


def test_metadata_mode_does_not_claim_exact_count(tmp_path: Path):
    path = tmp_path / "meta.csv"
    path.write_text("a,b\n" + "".join(f"{i},{i * 2}\n" for i in range(100)), encoding="utf-8")
    result = inspect_csv_file(
        path, mode="metadata", sample_size=10, fields=None,
        include_preview=False, seed=42,
    )
    assert result["count"]["basis"] == "unknown"
    assert result["count"]["value"] is None


def test_multilayer_gpkg_requires_explicit_layer(tmp_path: Path):
    import geopandas as gpd
    from shapely.geometry import Point

    path = tmp_path / "multi.gpkg"
    gpd.GeoDataFrame({"name": ["a"], "geometry": [Point(0, 0)]}, crs="EPSG:4326").to_file(
        path, layer="alpha", driver="GPKG"
    )
    gpd.GeoDataFrame({"value": [1.5], "geometry": [Point(1, 1)]}, crs="EPSG:4326").to_file(
        path, layer="beta", driver="GPKG"
    )
    with pytest.raises(InspectError) as exc:
        inspect_dataset_pure(workspace=str(tmp_path), path="multi.gpkg")
    assert exc.value.code == "layer_required"
    assert "alpha" in exc.value.message and "beta" in exc.value.message

    result = inspect_dataset_pure(workspace=str(tmp_path), path="multi.gpkg", layer="beta")
    assert result["layer"] == "beta"
    assert any(f["name"] == "value" for f in result["fields"])
    assert any("2 layers" in w for w in result["warnings"])


def test_shapefile_missing_sidecars_is_actionable(tmp_path: Path):
    import fiona

    path = tmp_path / "s.shp"
    with fiona.open(
        str(path), "w", driver="ESRI Shapefile",
        schema={"geometry": "Point", "properties": {"id": "int"}},
        crs="EPSG:4326",
    ) as dst:
        dst.write({"geometry": {"type": "Point", "coordinates": [0, 0]},
                   "properties": {"id": 1}})
    for ext in (".dbf", ".shx"):
        Path(str(path).replace(".shp", ext)).unlink(missing_ok=True)
    with pytest.raises(InspectError) as exc:
        inspect_dataset_pure(workspace=str(tmp_path), path="s.shp")
    assert exc.value.code == "missing_shapefile_sidecar"


def test_raster_nodata_excluded_and_all_invalid_band_warns(tmp_path: Path):
    import numpy as np
    import rasterio
    from rasterio.transform import from_origin

    path = tmp_path / "dem.tif"
    profile = dict(
        driver="GTiff", height=20, width=30, count=2, dtype="float32",
        crs="EPSG:4326", transform=from_origin(116.0, 40.0, 0.01, 0.01),
        nodata=-9999.0,
    )
    band1 = np.full((20, 30), -9999.0, dtype="float32")
    band1[0, 0] = 10.0
    band1[0, 1] = 20.0
    band1[1, 0] = 30.0
    band2 = np.full((20, 30), -9999.0, dtype="float32")
    with rasterio.open(path, "w", **profile) as ds:
        ds.write(band1, 1)
        ds.write(band2, 2)

    result = inspect_dataset_pure(workspace=str(tmp_path), path="dem.tif")
    assert result["kind"] == "raster"
    raster = result["raster"]
    assert raster["width"] == 30 and raster["height"] == 20
    assert raster["bands"] == 2
    assert raster["resolution"] == [pytest.approx(0.01), pytest.approx(0.01)]
    band1_stats = raster["bandStats"][0]["stats"]
    assert band1_stats["min"] == 10.0
    assert band1_stats["max"] == 30.0
    assert band1_stats["mean"] == pytest.approx(20.0)
    assert raster["bandStats"][1]["stats"] is None
    assert any("Band 2 has no valid pixels" in w for w in result["warnings"])
    assert any("Geographic raster" in w for w in result["warnings"])

    full = inspect_dataset_pure(workspace=str(tmp_path), path="dem.tif", mode="full")
    assert full["sample"]["coverage"] == "all"
    assert full["raster"]["bandStats"][0]["stats"]["validPixels"] == 3


def test_corrupt_and_unsafe_sources_fail_without_raising_raw(tmp_path: Path):
    bad = tmp_path / "broken.tif"
    bad.write_bytes(b"not a tiff")
    with pytest.raises(InspectError) as exc:
        inspect_dataset_pure(workspace=str(tmp_path), path="broken.tif")
    assert exc.value.code == "unreadable_dataset"

    badgj = tmp_path / "broken.geojson"
    badgj.write_text("{not json", encoding="utf-8")
    with pytest.raises(InspectError):
        inspect_dataset_pure(workspace=str(tmp_path), path="broken.geojson")

    with pytest.raises(InspectError) as exc:
        resolve_source_path(str(tmp_path), "https://example.com/data.geojson")
    assert exc.value.code == "remote_or_vfs_source_not_allowed"
    with pytest.raises(InspectError) as exc:
        resolve_source_path(str(tmp_path), "missing.geojson")
    assert exc.value.code == "source_not_found"


def test_symlink_escape_is_rejected(tmp_path: Path):
    outside = tmp_path.parent / "outside-points.geojson"
    _write_geojson(outside, [_point("a", 1, 0, 0)])
    inside = tmp_path / "link.geojson"
    try:
        inside.symlink_to(outside)
    except OSError:
        pytest.skip("symlink not supported on this platform")
    with pytest.raises(InspectError) as exc:
        resolve_source_path(str(tmp_path), "link.geojson")
    assert exc.value.code == "source_outside_workspace"


def test_large_csv_default_scan_is_bounded(tmp_path: Path):
    path = tmp_path / "big.csv"
    with path.open("w", encoding="utf-8") as handle:
        handle.write("id,value,label\n")
        for i in range(200_000):
            handle.write(f"{i},{i * 0.5},row-{i}\n")
    result = inspect_csv_file(
        path, mode="sample", sample_size=1000, fields=None,
        include_preview=False, seed=42, max_scan_rows=5000,
    )
    assert result["table"]["rowCountScanned"] == 5000
    assert result["count"]["basis"] == "estimated"
    assert result["sample"]["size"] == 1000
    assert result["sample"]["coverage"] == "sample"
    assert any("prefix scan" in w for w in result["warnings"])
    fields = {f["name"]: f for f in result["fields"]}
    assert fields["value"]["type"] == "number"
    assert fields["label"]["type"] == "string"


def test_inspection_cache_hits_and_invalidates_on_write(tmp_path: Path):
    path = tmp_path / "c.geojson"
    _write_geojson(path, [_point("a", 1, 0, 0)])
    first = inspect_dataset_pure(workspace=str(tmp_path), path="c.geojson")
    assert first.get("cacheHit") is not True
    second = inspect_dataset_pure(workspace=str(tmp_path), path="c.geojson")
    assert second["cacheHit"] is True
    # Touch the content: size + mtime change invalidates the cache.
    _write_geojson(path, [_point("a", 1, 0, 0), _point("b", 2, 1, 1)])
    third = inspect_dataset_pure(workspace=str(tmp_path), path="c.geojson")
    assert third.get("cacheHit") is not True
    assert third["count"]["value"] == 2


def test_artifact_source_resolves_index_and_rejects_expired(tmp_path: Path):
    data = tmp_path / "a.geojson"
    _write_geojson(data, [_point("a", 1, 0, 0)])
    idx = tmp_path / ".opengis" / "artifacts.jsonl"
    idx.parent.mkdir(parents=True)
    idx.write_text(
        json.dumps({"id": "a_1", "kind": "vector", "path": str(data)}) + "\n",
        encoding="utf-8",
    )
    result = inspect_dataset_pure(workspace=str(tmp_path), artifact_id="a_1")
    assert result["artifactId"] == "a_1"
    assert result["kind"] == "vector"
    with pytest.raises(InspectError) as exc:
        inspect_dataset_pure(workspace=str(tmp_path), artifact_id="missing")
    assert exc.value.code == "artifact_not_found"


def test_map_layer_is_sampled_through_authorized_map_requests():
    calls: list[tuple[str, dict]] = []

    async def request(method: str, params: dict):
        calls.append((method, params))
        if method == "rpc.ui.map.get_layer":
            return {
                "layer_id": "poi",
                "name": "POI",
                "bbox": {"minX": 0, "minY": 0, "maxX": 1, "maxY": 1},
                "feature_count": 120,
                "geometry_type": "Point",
                "crs": "EPSG:4326",
                "fields": [{"name": "name", "type": "string"},
                           {"name": "score", "type": "number"}],
                "sampled": False,
                "full_data_available": True,
            }
        if method == "rpc.ui.map.query_features":
            return {
                "layer_id": "poi",
                "total_matched": 2,
                "truncated": True,
                "features": [
                    {"type": "Feature", "properties": {"name": "a", "score": 1},
                     "geometry": {"type": "Point", "coordinates": [0, 0]}},
                    {"type": "Feature", "properties": {"name": "b", "score": None},
                     "geometry": {"type": "Point", "coordinates": [1, 1]}},
                ],
            }
        raise AssertionError(method)

    from opengis_backend.tools.context import ToolContext

    ctx = ToolContext(request_fn=request)
    result = inspect_map_layer(ctx, "poi", sample_size=2, fields=None, include_preview=False)
    assert result["kind"] == "vector"
    assert result["sourceId"] == "layer:poi"
    assert result["count"] == {"value": 120, "basis": "declared"}
    assert result["sample"]["size"] == 2
    assert result["geometry"]["types"] == ["Point"]
    assert calls[0][0] == "rpc.ui.map.get_layer"
    assert calls[1] == ("rpc.ui.map.query_features", {"layer_id": "poi", "limit": 2})
    # The layer was never copied wholesale; only a page was requested.
    assert all("geojson" not in str(p) for _, p in calls)


def test_tool_registration_and_pack_trigger():
    from opengis_backend.agent.execution.tool_packs import (
        infer_tool_packs_for_text,
        tool_pack_for_name,
    )

    assert tool_pack_for_name("inspect_dataset") == "data"
    assert "data" in infer_tool_packs_for_text("这个数据能否做500米缓冲？")
    import opengis_backend.tools.builtin.inspect_dataset as module

    assert module.inspect_dataset.__name__ == "inspect_dataset"


def test_bad_parameters_are_actionable():
    with pytest.raises(InspectError) as exc:
        inspect_dataset_pure(workspace=None, path="x.csv", mode="bogus")
    assert exc.value.code == "invalid_mode"
    with pytest.raises(InspectError) as exc:
        inspect_dataset_pure(workspace=None, path="x.csv", sample_size=0)
    assert exc.value.code == "invalid_sample_size"
    with pytest.raises(InspectError) as exc:
        inspect_dataset_pure(workspace=None, path="a.csv", layer_id="l1")
    assert exc.value.code == "ambiguous_source"


def _map_ctx(calls: list[tuple[str, dict]], *, feature_count: int = 120, full_data_available: bool = True,
             features: list[dict] | None = None, query_error: str | None = None,
             truncated: bool = False):
    async def request(method: str, params: dict):
        calls.append((method, params))
        if method == "rpc.ui.map.get_layer":
            return {
                "layer_id": "poi", "name": "POI",
                "bbox": {"minX": 0, "minY": 0, "maxX": 1, "maxY": 1},
                "feature_count": feature_count, "geometry_type": "Point", "crs": "EPSG:4326",
                "fields": [{"name": "name", "type": "string"}],
                "sampled": not full_data_available, "full_data_available": full_data_available,
            }
        if method == "rpc.ui.map.query_features":
            if query_error:
                raise RuntimeError(query_error)
            feats = features if features is not None else [
                {"type": "Feature", "properties": {"name": f"n{i}"},
                 "geometry": {"type": "Point", "coordinates": [i, i]}}
                for i in range(feature_count)
            ]
            return {"layer_id": "poi", "total_matched": len(feats), "truncated": truncated, "features": feats}
        raise AssertionError(method)

    from opengis_backend.tools.context import ToolContext

    return ToolContext(request_fn=request)


def test_map_layer_metadata_does_not_query_features():
    calls: list[tuple[str, dict]] = []
    result = inspect_map_layer(_map_ctx(calls), "poi", sample_size=2, fields=None,
                               include_preview=False, mode="metadata")
    assert [c[0] for c in calls] == ["rpc.ui.map.get_layer"]
    assert result["sample"]["size"] == 0
    assert result["sample"]["coverage"] == "sample"
    assert result["fields"][0]["name"] == "name"


def test_map_layer_full_requests_declared_feature_count_and_marks_all_coverage():
    calls: list[tuple[str, dict]] = []
    result = inspect_map_layer(_map_ctx(calls), "poi", sample_size=2, fields=None,
                               include_preview=False, mode="full")
    q = [c for c in calls if c[0] == "rpc.ui.map.query_features"]
    assert q == [("rpc.ui.map.query_features", {"layer_id": "poi", "limit": 120})]
    assert result["sample"]["coverage"] == "all"
    assert result["geometry"]["coverage"] == "all"


def test_map_layer_full_falls_back_to_sample_when_renderer_has_only_sample():
    calls: list[tuple[str, dict]] = []
    result = inspect_map_layer(_map_ctx(calls, full_data_available=False), "poi",
                               sample_size=2, fields=None, include_preview=False, mode="full")
    q = [c for c in calls if c[0] == "rpc.ui.map.query_features"]
    assert q == [("rpc.ui.map.query_features", {"layer_id": "poi", "limit": 2})]
    assert result["sample"]["coverage"] == "sample"
    assert any("full data is not available" in w for w in result["warnings"])


def test_inspect_dataset_forwards_mode_to_layer_source_and_rejects_invalid_mode():
    calls: list[tuple[str, dict]] = []
    ctx = _map_ctx(calls)
    inspect_dataset.__wrapped__(ctx, source="layer:poi", mode="metadata")
    assert [c[0] for c in calls] == ["rpc.ui.map.get_layer"]
    bad = inspect_dataset.__wrapped__(ctx, source="layer:poi", mode="bogus")
    assert bad["success"] is False
    assert bad["error"] == "invalid_mode"


def test_map_layer_full_query_failure_is_not_reported_as_full_coverage():
    calls: list[tuple[str, dict]] = []
    ctx = _map_ctx(calls, feature_count=42, query_error="renderer boom")
    result = inspect_map_layer(ctx, "poi", sample_size=5, fields=None,
                               include_preview=False, mode="full")
    assert result["sample"]["size"] == 0
    assert result["sample"]["coverage"] == "failed"
    assert result["sample"]["complete"] is False
    assert result["query"]["ok"] is False
    assert "renderer boom" in (result["query"]["error"] or "")
    assert result["geometry"]["coverage"] == "unknown"
    assert any("query_features failed" in w for w in result["warnings"])


def test_map_layer_full_on_true_empty_layer_reports_full_coverage():
    calls: list[tuple[str, dict]] = []
    ctx = _map_ctx(calls, feature_count=0, features=[])
    result = inspect_map_layer(ctx, "poi", sample_size=5, fields=None,
                               include_preview=False, mode="full")
    assert result["sample"]["size"] == 0
    assert result["sample"]["coverage"] == "all"
    assert result["sample"]["complete"] is True
    assert result["query"]["ok"] is True


def test_map_layer_full_with_short_return_is_partial_not_all():
    calls: list[tuple[str, dict]] = []
    one = [{"type": "Feature", "properties": {"name": "a"},
            "geometry": {"type": "Point", "coordinates": [0, 0]}}]
    ctx = _map_ctx(calls, feature_count=42, features=one)
    result = inspect_map_layer(ctx, "poi", sample_size=5, fields=None,
                               include_preview=False, mode="full")
    assert result["sample"]["size"] == 1
    assert result["sample"]["coverage"] == "partial"
    assert result["sample"]["complete"] is False


def test_map_layer_full_caps_oversized_declared_layers():
    calls: list[tuple[str, dict]] = []
    ctx = _map_ctx(calls, feature_count=100000)
    result = inspect_map_layer(ctx, "poi", sample_size=3, fields=None,
                               include_preview=False, mode="full")
    queries = [c for c in calls if c[0] == "rpc.ui.map.query_features"]
    assert queries == [("rpc.ui.map.query_features", {"layer_id": "poi", "limit": 3})]
    assert result["sample"]["coverage"] == "partial"
    assert any("full-read cap" in w for w in result["warnings"])


def test_inspect_dataset_rejects_invalid_sample_size_before_any_renderer_rpc():
    calls: list[tuple[str, dict]] = []
    ctx = _map_ctx(calls)
    for bad in (0, -1, 2.5, 10001, True):
        result = inspect_dataset.__wrapped__(ctx, source="layer:poi", sample_size=bad)
        assert result["success"] is False
        assert result["error"] == "invalid_sample_size"
        assert calls == []  # no get_layer / query_features issued


def test_inspect_dataset_layer_query_limit_is_capped_even_for_legal_large_sample():
    calls: list[tuple[str, dict]] = []
    ctx = _map_ctx(calls, feature_count=100000, features=[{
        "type": "Feature", "properties": {"name": "a"},
        "geometry": {"type": "Point", "coordinates": [0, 0]},
    }])
    result = inspect_dataset.__wrapped__(ctx, source="layer:poi", sample_size=10000, mode="full")
    queries = [c for c in calls if c[0] == "rpc.ui.map.query_features"]
    assert queries == [("rpc.ui.map.query_features", {"layer_id": "poi", "limit": 2000})]
    assert result["sample"]["coverage"] == "partial"


def test_inspect_dataset_full_layer_declared_100k_and_sample_size_100k_is_rejected():
    calls: list[tuple[str, dict]] = []
    ctx = _map_ctx(calls)
    result = inspect_dataset.__wrapped__(ctx, source="layer:poi", sample_size=100000, mode="full")
    assert result["success"] is False and result["error"] == "invalid_sample_size"
    assert calls == []
