"""T5 consolidated tools: a flat discriminated-union-like surface.

Each tool takes an explicit ``action`` field. The runtime resolves the call to
its canonical tool before permission/validation/accounting (see
``agent/execution/tool_semantics.py``). Calling these from Python scripts also
works: the raw function delegates to the canonical raw tool.
"""

from __future__ import annotations

from typing import Any

from opengis_backend.agent.execution.tool_semantics import (
    FIELD_SPECS,
    consolidated_action_enum,
    consolidated_fields,
)
from opengis_backend.tools.context import ToolContext, get_current_context
from opengis_backend.tools.registry import get_registered_tool, tool


def _invoke_consolidated(name: str, arguments: dict[str, Any]) -> Any:
    from opengis_backend.agent.execution.tool_semantics import resolve_consolidated_call

    resolution = resolve_consolidated_call(name, arguments)
    if resolution is None:
        raise ValueError(f"{name} is not a consolidated tool")
    canonical, canonical_args = resolution
    record = get_registered_tool(canonical)
    if record is None:
        raise ValueError(f"canonical tool is not registered: {canonical}")
    if record.needs_context:
        return record.raw_function(get_current_context(), **canonical_args)
    return record.raw_function(**canonical_args)


def _action_params(name: str) -> list[dict[str, Any]]:
    params: list[dict[str, Any]] = [{
        "name": "action",
        "type": "enum",
        "required": True,
        "options": consolidated_action_enum(name),
        "description": "Action discriminator: " + " | ".join(consolidated_action_enum(name)),
    }]
    for field in consolidated_fields(name):
        ptype, description = FIELD_SPECS[field]
        params.append({
            "name": field,
            "type": ptype,
            "required": False,
            "description": description,
        })
    return params


def _describe(name: str) -> str:
    from opengis_backend.agent.execution.tool_semantics import CONSOLIDATED_TOOLS

    parts = []
    for action, spec in CONSOLIDATED_TOOLS[name].items():
        needed = f" requires {sorted(spec.required)}" if spec.required else ""
        parts.append(f"action={action}{needed}")
    return "; ".join(parts)


@tool(
    name="inspect_layer",
    display_name="Inspect Map Layers",
    description="Read map layer inventory or one layer's metadata. " + _describe("inspect_layer"),
    category="visualization",
    params=_action_params("inspect_layer"),
    returns="list_layers / get_layer result",
    examples=["inspect_layer(action='list')", "inspect_layer(action='get', layer_id='poi')"],
    needs_context=True,
    tags=["map", "layer", "inspect", "consolidated"],
    group="core",
)
def inspect_layer(ctx: ToolContext, action: str, **kwargs: Any) -> Any:
    return _invoke_consolidated("inspect_layer", {"action": action, **kwargs})


@tool(
    name="map_view",
    display_name="Map View",
    description="Read the map state or move the camera. " + _describe("map_view"),
    category="visualization",
    params=_action_params("map_view"),
    returns="map state or camera result",
    examples=["map_view(action='get_state')", "map_view(action='zoom_to_layer', layer_id='poi')"],
    needs_context=True,
    tags=["map", "view", "camera", "consolidated"],
    group="core",
)
def map_view(ctx: ToolContext, action: str, **kwargs: Any) -> Any:
    return _invoke_consolidated("map_view", {"action": action, **kwargs})


@tool(
    name="style_layer",
    display_name="Style Layer",
    description="Update layer appearance, labels or attribute filters. " + _describe("style_layer"),
    category="visualization",
    params=_action_params("style_layer"),
    returns="style tool result",
    examples=["style_layer(action='update', layer_id='roads', opacity=0.5, visible=False)",
              "style_layer(action='label', layer_id='roads', field='name')",
              "style_layer(action='filter', layer_id='roads', attribute_filter=[{'field':'type','op':'=','value':'highway'}])"],
    needs_context=True,
    tags=["map", "style", "label", "filter", "consolidated"],
    group="core",
)
def style_layer(ctx: ToolContext, action: str, **kwargs: Any) -> Any:
    return _invoke_consolidated("style_layer", {"action": action, **kwargs})


@tool(
    name="render_thematic",
    display_name="Render Thematic",
    description="Apply categorized, graduated, or deck.gl scatter styling. Categorized and graduated keep deck.gl on existing scatter layers. Use aggregate for heatmap, heatmap-3d, hexagon, or grid. Restore returns to the style from before deck.gl. " + _describe("render_thematic"),
    category="visualization",
    params=_action_params("render_thematic"),
    returns="thematic style result",
    examples=["render_thematic(action='graduated', layer_id='poi', field='score', classes=5)"],
    needs_context=True,
    tags=["map", "style", "thematic", "consolidated"],
    group="core",
)
def render_thematic(ctx: ToolContext, action: str, **kwargs: Any) -> Any:
    return _invoke_consolidated("render_thematic", {"action": action, **kwargs})


@tool(
    name="raster",
    display_name="Raster",
    description="Add a raster layer, read its info, or set its style. " + _describe("raster"),
    category="visualization",
    params=_action_params("raster"),
    returns="raster tool result",
    examples=["raster(action='add', path='dem.tif')", "raster(action='style', layer_id='dem', ramp='viridis')"],
    needs_context=True,
    tags=["raster", "rasterio", "consolidated"],
    group="core",
)
def raster(ctx: ToolContext, action: str, **kwargs: Any) -> Any:
    return _invoke_consolidated("raster", {"action": action, **kwargs})


@tool(
    name="search_files",
    display_name="Search Files",
    description="Find files by name (glob) or content (grep), bounded to the workspace. " + _describe("search_files"),
    category="data",
    params=_action_params("search_files"),
    returns="file search result",
    examples=["search_files(action='glob', pattern='*.geojson', path='.')",
              "search_files(action='grep', pattern='EPSG', path='.', include='*.py')"],
    needs_context=True,
    tags=["file", "search", "glob", "grep", "consolidated"],
    group="core",
)
def search_files(ctx: ToolContext, action: str, **kwargs: Any) -> Any:
    return _invoke_consolidated("search_files", {"action": action, **kwargs})


@tool(
    name="operation",
    display_name="Operation",
    description="List, inspect, validate or run a reusable Operation. " + _describe("operation"),
    category="data",
    params=_action_params("operation"),
    returns="operation tool result",
    examples=["operation(action='list')", "operation(action='run', operation_id='kernel_density', params={...})"],
    needs_context=True,
    tags=["operation", "reusable", "consolidated"],
    group="core",
)
def operation(ctx: ToolContext, action: str, **kwargs: Any) -> Any:
    return _invoke_consolidated("operation", {"action": action, **kwargs})


__all__ = [
    "inspect_layer",
    "map_view",
    "style_layer",
    "render_thematic",
    "raster",
    "search_files",
    "operation",
]
