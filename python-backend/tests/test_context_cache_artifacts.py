"""T6: context budget, compaction guard rails, artifact references and usage."""

from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

from opengis_backend.agent.context.context_manager import ContextManager
from opengis_backend.agent.context.context_persistence import load_context, save_context
from opengis_backend.agent.execution.tool_output import ToolOutputRuntime
from opengis_backend.tools.builtin.artifact_tools import query_artifact
from opengis_backend.tools.context import ToolContext




def test_context_persistence_is_atomic_and_roundtrips(tmp_path: Path):
    ctx = ContextManager()
    ctx.add_user_message("hello")
    ctx.add_assistant_message("world")
    save_context(str(tmp_path), "conv", ctx)
    loaded = load_context(str(tmp_path), "conv")
    assert loaded is not None and [m["role"] for m in loaded.messages] == ["user", "assistant"]
    # No temp files left behind after an atomic replace.
    context_dir = tmp_path / ".opengis" / "contexts"
    assert all(not name.endswith(".tmp") for name in [p.name for p in context_dir.iterdir()])






def test_tool_output_retains_artifact_id_and_it_is_queryable(tmp_path: Path):
    runtime = ToolOutputRuntime(workspace_path=str(tmp_path), max_lines=10, max_bytes=1024)
    big = "\n".join(f"line {i} " + "x" * 50 for i in range(500))
    bounded = runtime.bound(big, tool_name="execute_code")
    assert bounded.truncated
    artifact_id = bounded.metadata["artifact_id"]
    assert artifact_id
    assert artifact_id in bounded.content
    assert bounded.metadata["retained_output_path"]

    result = query_artifact.__wrapped__(ToolContext(meta={"workspace_path": str(tmp_path)}), artifact_id, limit=5, offset=2)
    assert result["success"] is True
    assert result["kind"] == "text"
    assert result["total"] == 500
    assert len(result["rows"]) == 5
    assert result["rows"][0].startswith("line 2")


def test_query_artifact_whitelists_fields_and_filters_bbox(tmp_path: Path):
    obj = {
        "type": "FeatureCollection",
        "features": [
            {"type": "Feature", "properties": {"name": "a", "secret": "s1"},
             "geometry": {"type": "Point", "coordinates": [0, 0]}},
            {"type": "Feature", "properties": {"name": "b", "secret": "s2"},
             "geometry": {"type": "Point", "coordinates": [10, 10]}},
        ],
    }
    path = tmp_path / "data.geojson"
    path.write_text(json.dumps(obj), encoding="utf-8")
    idx = tmp_path / ".opengis" / "artifacts.jsonl"
    idx.parent.mkdir(parents=True)
    idx.write_text(json.dumps({"id": "a_1", "kind": "vector", "path": str(path)}) + "\n", encoding="utf-8")

    ctx = ToolContext(meta={"workspace_path": str(tmp_path)})
    result = query_artifact.__wrapped__(ctx, "a_1", fields=["name"], limit=10, bbox=[-1, -1, 1, 1])
    assert result["total"] == 1
    row = result["rows"][0]
    assert row["properties"] == {"name": "a"}
    assert "secret" not in json.dumps(row)

    expired = query_artifact.__wrapped__(ctx, "missing")
    assert expired["success"] is False
    assert expired["error"] == "ARTIFACT_EXPIRED"

    bad = query_artifact.__wrapped__(ctx, "a_1", limit=0)
    assert bad["success"] is False


def test_query_artifact_rejects_paths_outside_workspace(tmp_path: Path):
    outside = tmp_path.parent / "outside-artifact.json"
    outside.write_text("[]", encoding="utf-8")
    ws = tmp_path / "ws"
    ws.mkdir()
    idx = ws / ".opengis" / "artifacts.jsonl"
    idx.parent.mkdir(parents=True)
    idx.write_text(json.dumps({"id": "a_x", "kind": "x", "path": str(outside)}) + "\n", encoding="utf-8")
    result = query_artifact.__wrapped__(ToolContext(meta={"workspace_path": str(ws)}), "a_x")
    assert result["success"] is False
    assert result["error"] == "invalid_artifact_query"
