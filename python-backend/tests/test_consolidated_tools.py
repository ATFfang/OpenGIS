"""T5: consolidated tool semantics — coverage, permissions and schema budget."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest

from opengis_backend.agent.execution.tool_semantics import (
    CONSOLIDATED_REPLACED,
    CONSOLIDATED_TOOLS,
    consolidated_tools_enabled,
    resolve_consolidated_call,
)
from opengis_backend.agent.execution.tool_schemas import build_tool_schemas
from opengis_backend.agent.governance.permission import PermissionAction, PermissionRuntime
from opengis_backend.agent.governance.profile import AgentProfile
from opengis_backend.agent.tools import filter_agent_tools
from opengis_backend.tools.registry import ToolRegistry


@pytest.fixture(scope="module")
def registry():
    r = ToolRegistry()
    asyncio.run(r.discover_and_load())
    return r


def _sample_args(spec) -> dict:
    values = {
        "string": "x",
        "number": 1,
        "boolean": True,
        "array": [],
        "object": {},
        "any": "x",
    }
    from opengis_backend.tools.registry import get_registered_tool

    record = get_registered_tool(spec.canonical)
    assert record is not None, spec.canonical
    args: dict = {}
    for field in spec.required:
        param = next((p for p in record.schema.params if p.name == field), None)
        assert param is not None, (spec.canonical, field)
        ptype = str(getattr(param, "type", "string"))
        if ptype.startswith("enum"):
            args[field] = param.options[0]
        else:
            args[field] = values.get(ptype, "x")
    return args


def test_every_consolidated_action_maps_to_a_real_canonical_entry(registry):
    canonical_names = {r.schema.name for r in registry.list_registered()}
    action_count = 0
    for name, actions in CONSOLIDATED_TOOLS.items():
        for action, spec in actions.items():
            action_count += 1
            args = {"action": action, **_sample_args(spec)}
            resolution = resolve_consolidated_call(name, args)
            assert resolution is not None
            canonical, canonical_args = resolution
            assert canonical == spec.canonical
            assert canonical in canonical_names, canonical
            assert "action" not in canonical_args
    assert action_count == 19
    assert len(CONSOLIDATED_REPLACED) == 19


def test_invalid_action_missing_or_extra_fields_are_rejected():
    with pytest.raises(ValueError, match="action"):
        resolve_consolidated_call("style_layer", {"action": "bogus"})
    with pytest.raises(ValueError, match="requires"):
        resolve_consolidated_call("style_layer", {"action": "update"})
    with pytest.raises(ValueError, match="does not accept"):
        resolve_consolidated_call(
            "style_layer", {"action": "update", "layer_id": "x", "not_a_field": 1}
        )
    # Non-consolidated names are not touched.
    assert resolve_consolidated_call("list_layers", {}) is None
    # None optional fields are dropped (omitted != explicit null clearing).
    assert resolve_consolidated_call(
        "style_layer", {"action": "update", "layer_id": "x", "opacity": None}
    ) == ("update_layer_style", {"layer_id": "x"})






def test_permission_evaluates_canonical_action_not_outer_name(registry):
    from opengis_backend.agent.execution.tool_runtime import ToolRuntime

    registered = filter_agent_tools(registry.list_registered())
    validation_schemas = build_tool_schemas(registered)
    exposed = [r for r in registered if r.schema.name not in CONSOLIDATED_REPLACED]
    model_schemas = build_tool_schemas(exposed)
    calls: list[tuple[str, dict]] = []

    def make(name: str):
        def fn(**kwargs):
            calls.append((name, kwargs))
            return {"success": True, "name": name}
        return fn

    tool_callables = {r.schema.name: make(r.schema.name) for r in registered}
    permission = PermissionRuntime.from_profile(AgentProfile.gis_build())
    permission.policy.enforce = True
    permission.policy.tool_overrides = {"update_layer_style": PermissionAction.DENY}

    runtime = ToolRuntime(
        tool_schemas=model_schemas,
        validation_schemas=validation_schemas,
        tool_callables=tool_callables,
        executor_call=lambda code: None,
        permission_runtime=permission,
    )

    denied = runtime.execute(
        "style_layer", {"action": "update", "layer_id": "roads", "visible": False}
    )
    assert denied.error and "permission" in (denied.content or "")
    assert not calls
    assert denied.metadata.get("permission") == "deny"

    # The same consolidated outer name is allowed for a different (allowed) action.
    ok = runtime.execute("inspect_layer", {"action": "list"})
    assert ok.error is None
    assert calls[-1][0] == "list_layers"
    assert ok.metadata.get("requested_tool") == "inspect_layer"

    bad = runtime.execute("style_layer", {"action": "not-an-action"})
    assert bad.error == "invalid_tool_arguments"
    assert calls[-1][0] == "list_layers"  # no execution of the invalid call


def test_schema_budget_reduction_is_recorded():
    stats_path = Path(__file__).resolve().parents[2] / "docs" / "tool-migration-matrix.json"
    data = json.loads(stats_path.read_text(encoding="utf-8"))
    stats = data["schema_stats"]
    assert stats["schema_count_after"] < stats["schema_count_before"]
    assert stats["schema_char_reduction_pct"] >= 20.0
    assert data["consolidated_enabled_by_default"] is True


def test_migration_matrix_is_generated_from_registry(registry):
    path = Path(__file__).resolve().parents[2] / "docs" / "tool-migration-matrix.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    names = {row["old_name"] for row in data["rows"]}
    assert "list_layers" in names and "style_layer" in names
    assert len(data["consolidated_actions"]) == 19
    assert any(row["new_entry"] == "style_layer(action=update)" for row in data["rows"])
    assert all(row["test_id"].startswith("t5.") for row in data["rows"])
