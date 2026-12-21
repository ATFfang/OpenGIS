"""R09: artifact workspace/conversation isolation, bounds, and retained-output ownership."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from opengis_backend.agent.execution.tool_output import ToolOutputRuntime
from opengis_backend.tools.builtin.artifact_tools import query_artifact
from opengis_backend.tools.builtin.inspect_dataset import inspect_dataset
from opengis_backend.tools.context import ToolContext


def _make_index(ws: Path, item: dict) -> None:
    dirp = ws / ".opengis"
    dirp.mkdir(parents=True, exist_ok=True)
    with (dirp / "artifacts.jsonl").open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(item) + "\n")


def _write_geojson(ws: Path, n: int = 3) -> Path:
    path = ws / "data.geojson"
    features = [
        {"type": "Feature", "properties": {"name": f"f{i}", "secret": "s"},
         "geometry": {"type": "Point", "coordinates": [i * 10, i * 10]}}
        for i in range(n)
    ]
    path.write_text(json.dumps({"type": "FeatureCollection", "features": features}), encoding="utf-8")
    return path


def test_query_artifact_is_scoped_to_the_conversation(tmp_path: Path):
    _write_geojson(tmp_path)
    _make_index(tmp_path, {
        "id": "a_owned", "kind": "vector", "path": "data.geojson",
        "metadata": {"conversation_id": "conv-A"},
    })
    owner = ToolContext(conversation_id="conv-A", meta={"workspace_path": str(tmp_path)})
    other = ToolContext(conversation_id="conv-B", meta={"workspace_path": str(tmp_path)})
    allowed = query_artifact.__wrapped__(owner, "a_owned", limit=2)
    assert allowed["success"] is True
    denied = query_artifact.__wrapped__(other, "a_owned")
    assert denied["success"] is False
    assert denied["error"] == "ARTIFACT_NOT_AUTHORIZED"


def test_shared_and_legacy_artifacts_remain_workspace_visible(tmp_path: Path):
    _write_geojson(tmp_path)
    _make_index(tmp_path, {
        "id": "a_shared", "kind": "vector", "path": "data.geojson",
        "metadata": {"conversation_id": "conv-A", "shared": True},
    })
    _make_index(tmp_path, {"id": "a_legacy", "kind": "vector", "path": "data.geojson"})
    other = ToolContext(conversation_id="conv-B", meta={"workspace_path": str(tmp_path)})
    # Last index write wins in _find_artifact scanning (first match of id): check both separately
    assert query_artifact.__wrapped__(other, "a_shared")["success"] is True
    assert query_artifact.__wrapped__(other, "a_legacy")["success"] is True


def test_cross_project_and_invalid_artifact_are_expired(tmp_path: Path):
    a = tmp_path / "a"
    b = tmp_path / "b"
    a.mkdir()
    b.mkdir()
    _write_geojson(a)
    _make_index(a, {"id": "a_only_a", "kind": "vector", "path": "data.geojson"})
    ctx_b = ToolContext(conversation_id="c", meta={"workspace_path": str(b)})
    r = query_artifact.__wrapped__(ctx_b, "a_only_a")
    assert r["success"] is False
    assert r["error"] == "ARTIFACT_EXPIRED"
    r2 = query_artifact.__wrapped__(ctx_b, "does-not-exist")
    assert r2["error"] == "ARTIFACT_EXPIRED"


def test_out_of_range_offset_is_rejected(tmp_path: Path):
    _write_geojson(tmp_path)
    _make_index(tmp_path, {"id": "a1", "kind": "vector", "path": "data.geojson"})
    ctx = ToolContext(conversation_id="c", meta={"workspace_path": str(tmp_path)})
    r = query_artifact.__wrapped__(ctx, "a1", offset=9999)
    assert r["success"] is False
    assert r["error"] == "invalid_artifact_query"
    ok = query_artifact.__wrapped__(ctx, "a1", offset=1, limit=1, fields=["name"])
    assert ok["success"] is True and ok["total"] == 3
    assert ok["rows"][0]["properties"] == {"name": "f1"}


def test_inspect_dataset_refuses_artifact_owned_by_another_conversation(tmp_path: Path):
    _write_geojson(tmp_path)
    _make_index(tmp_path, {
        "id": "a_owned", "kind": "vector", "path": "data.geojson",
        "metadata": {"conversation_id": "conv-A"},
    })
    other = ToolContext(conversation_id="conv-B", meta={"workspace_path": str(tmp_path)})
    result = inspect_dataset.__wrapped__(other, artifact_id="a_owned")
    assert result["success"] is False
    assert result["error"] == "artifact_not_authorized"
    owner = ToolContext(conversation_id="conv-A", meta={"workspace_path": str(tmp_path)})
    ok = inspect_dataset.__wrapped__(owner, artifact_id="a_owned")
    assert ok.get("success") is not False


def test_retained_tool_output_records_its_conversation_owner(tmp_path: Path):
    runtime = ToolOutputRuntime(
        workspace_path=str(tmp_path), conversation_id="conv-A", max_lines=5, max_bytes=512,
    )
    big = "\n".join(f"line {i} " + "x" * 40 for i in range(100))
    bounded = runtime.bound(big, tool_name="execute_code")
    assert bounded.truncated
    artifact_id = bounded.metadata["artifact_id"]
    entry = json.loads((tmp_path / ".opengis" / "artifacts.jsonl").read_text().splitlines()[0])
    assert entry["metadata"]["conversation_id"] == "conv-A"

    owner = ToolContext(conversation_id="conv-A", meta={"workspace_path": str(tmp_path)})
    other = ToolContext(conversation_id="conv-B", meta={"workspace_path": str(tmp_path)})
    assert query_artifact.__wrapped__(owner, artifact_id, limit=2)["success"] is True
    assert query_artifact.__wrapped__(other, artifact_id)["error"] == "ARTIFACT_NOT_AUTHORIZED"


def test_query_artifact_large_text_is_streamed_with_bounded_memory(tmp_path: Path):
    """R09 revalidation: small page from a large text artifact must not load the file."""
    import tracemalloc

    path = tmp_path / "big.txt"
    n = 200_000
    with path.open("w", encoding="utf-8") as fh:
        for i in range(n):
            fh.write(f"row {i} " + "x" * 40 + "\n")
    size = path.stat().st_size
    _make_index(tmp_path, {"id": "a_big", "kind": "tool_output", "path": "big.txt"})
    ctx = ToolContext(conversation_id="c", meta={"workspace_path": str(tmp_path)})

    tracemalloc.start()
    result = query_artifact.__wrapped__(ctx, "a_big", offset=100_000, limit=3)
    _current, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()

    assert result["success"] is True
    assert result["total"] == n
    assert len(result["rows"]) == 3
    assert result["rows"][0].startswith("row 100000 ")
    assert result["truncated"] is True
    # Streaming path: peak traced memory stays far below the whole-file size.
    assert peak < size // 4, (peak, size)


def test_query_artifact_large_geojson_is_streamed_with_bounded_memory(tmp_path: Path):
    """R09 revalidation: page from a large GeoJSON FeatureCollection without loading all features."""
    import tracemalloc

    path = tmp_path / "big.geojson"
    n = 20000
    with path.open("w", encoding="utf-8") as fh:
        fh.write('{"type":"FeatureCollection","features":[\n')
        for i in range(n):
            feat = {"type": "Feature", "properties": {"name": f"n{i}", "secret": "s"},
                    "geometry": {"type": "Point", "coordinates": [i, i]}}
            fh.write(json.dumps(feat) + ("," if i < n - 1 else "") + "\n")
        fh.write("]}\n")
    size = path.stat().st_size
    _make_index(tmp_path, {"id": "a_fc", "kind": "vector", "path": "big.geojson"})
    ctx = ToolContext(conversation_id="c", meta={"workspace_path": str(tmp_path)})

    tracemalloc.start()
    result = query_artifact.__wrapped__(ctx, "a_fc", offset=15000, limit=3, fields=["name"])
    _current, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()

    assert result["success"] is True
    assert result["kind"] == "geojson_features"
    assert result["total"] == n
    assert len(result["rows"]) == 3
    assert result["rows"][0]["properties"] == {"name": "n15000"}
    assert result["truncated"] is True
    assert peak < size // 4, (peak, size)


def test_query_artifact_geojson_bbox_filter_still_works_streamed(tmp_path: Path):
    path = tmp_path / "small.geojson"
    features = [
        {"type": "Feature", "properties": {"name": "in"},
         "geometry": {"type": "Point", "coordinates": [0.5, 0.5]}},
        {"type": "Feature", "properties": {"name": "out"},
         "geometry": {"type": "Point", "coordinates": [10, 10]}},
    ]
    path.write_text(json.dumps({"type": "FeatureCollection", "features": features}), encoding="utf-8")
    _make_index(tmp_path, {"id": "a_small", "kind": "vector", "path": "small.geojson"})
    ctx = ToolContext(conversation_id="c", meta={"workspace_path": str(tmp_path)})
    result = query_artifact.__wrapped__(ctx, "a_small", bbox=[-1, -1, 1, 1])
    assert result["total"] == 1
    assert result["rows"][0]["properties"]["name"] == "in"


def _fc_index(tmp_path: Path, fc: dict, name: str = "fc.geojson") -> None:
    (tmp_path / name).write_text(json.dumps(fc), encoding="utf-8")
    _make_index(tmp_path, {"id": "a_" + name, "kind": "vector", "path": name})


def test_streamed_geojson_uses_root_features_not_a_nested_namesake(tmp_path: Path):
    """R09 round-2: metadata.features must not shadow the root features array."""
    fc = {
        "type": "FeatureCollection",
        "metadata": {"features": [
            {"type": "Feature", "id": "nested", "geometry": None, "properties": {}},
        ]},
        "features": [
            {"type": "Feature", "id": "top", "geometry": None, "properties": {}},
        ],
    }
    _fc_index(tmp_path, fc)
    ctx = ToolContext(conversation_id="c", meta={"workspace_path": str(tmp_path)})
    result = query_artifact.__wrapped__(ctx, "a_fc.geojson", limit=1)
    assert result["success"] is True
    assert result["total"] == 1
    assert result["rows"][0]["id"] == "top"


def test_streamed_geojson_handles_member_order_and_chunk_boundaries(tmp_path: Path):
    big = "x" * 100_000  # forces the parser across a 64KB chunk boundary
    features = [
        {"type": "Feature", "id": f"f{i}", "geometry": {"type": "Point", "coordinates": [i, i]},
         "properties": {"name": "a\"b\\c" if i == 0 else f"n{i}", "pad": big if i == 1 else ""}}
        for i in range(3)
    ]
    # features BEFORE type: parser must fall back to whole-file json.loads (still correct)
    fc_first = {"features": features, "type": "FeatureCollection"}
    _fc_index(tmp_path, fc_first, "first.geojson")
    ctx = ToolContext(conversation_id="c", meta={"workspace_path": str(tmp_path)})
    r = query_artifact.__wrapped__(ctx, "a_first.geojson", limit=10)
    assert r["total"] == 3 and [row["id"] for row in r["rows"]] == ["f0", "f1", "f2"]

    # type first: streamed path must survive chunk boundaries and escaped strings
    fc = {"type": "FeatureCollection", "metadata": {"nested": {"features": [1, 2]}}, "features": features}
    _fc_index(tmp_path, fc, "chunk.geojson")
    r2 = query_artifact.__wrapped__(ctx, "a_chunk.geojson", offset=1, limit=1)
    assert r2["total"] == 3
    assert r2["rows"][0]["id"] == "f1"
    assert r2["rows"][0]["properties"]["pad"] == big
    r3 = query_artifact.__wrapped__(ctx, "a_chunk.geojson", fields=["name"])
    assert r3["rows"][0]["properties"] == {"name": 'a"b\\c'}


@pytest.mark.parametrize("content", [
    '{"type":"FeatureCollection","features":[{"type":"Feature"',
    '{"type":"FeatureCollection","features":[{"type":"Feature"}]',
    '{"type":"FeatureCollection","features":[{"type":"Feature"},]}',
    '{"type":"FeatureCollection","features":[{"type":"Feature"}]}BAD',
])
def test_streamed_geojson_malformed_file_is_not_readable(tmp_path: Path, content: str):
    path = tmp_path / "bad.geojson"
    path.write_text(content, encoding="utf-8")
    _make_index(tmp_path, {"id": "a_bad", "kind": "vector", "path": "bad.geojson"})
    ctx = ToolContext(conversation_id="c", meta={"workspace_path": str(tmp_path)})
    result = query_artifact.__wrapped__(ctx, "a_bad")
    assert result["success"] is False
    assert result["error"] == "artifact_not_readable"


def test_streamed_geojson_accepts_root_members_after_features(tmp_path: Path):
    path = tmp_path / "suffix.geojson"
    path.write_text(
        '{"type":"FeatureCollection","features":[{"type":"Feature","id":"f1"}],"metadata":{"value":3}}\n',
        encoding="utf-8",
    )
    _make_index(tmp_path, {"id": "a_suffix", "kind": "vector", "path": "suffix.geojson"})
    ctx = ToolContext(conversation_id="c", meta={"workspace_path": str(tmp_path)})
    result = query_artifact.__wrapped__(ctx, "a_suffix")
    assert result["success"] is True
    assert result["rows"][0]["id"] == "f1"


def test_streamed_geojson_matches_standard_parse_ids_total_and_bbox(tmp_path: Path):
    features = [
        {"type": "Feature", "id": f"id{i}", "geometry": {"type": "Point", "coordinates": [i, i]},
         "properties": {"name": f"n{i}", "v": i}}
        for i in range(7)
    ]
    fc = {"type": "FeatureCollection", "features": features}
    _fc_index(tmp_path, fc)
    ctx = ToolContext(conversation_id="c", meta={"workspace_path": str(tmp_path)})
    streamed = query_artifact.__wrapped__(ctx, "a_fc.geojson", limit=100, bbox=[1.5, 1.5, 5.5, 5.5])
    assert streamed["total"] == 4
    assert [f["id"] for f in streamed["rows"]] == ["id2", "id3", "id4", "id5"]
    assert all(f["properties"]["v"] == int(f["id"][2:]) for f in streamed["rows"])
