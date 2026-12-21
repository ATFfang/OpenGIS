"""T5: consolidated tool semantics.

A consolidated tool (``style_layer``, ``map_view`` ...) is only a schema/entry
wrapper. Every call is resolved to the *canonical* old tool and its canonical
arguments BEFORE permissions, argument validation, accounting and retries —
so the outer name can never grant more authority than the underlying action.

The old tool names stay valid for Python scripts, historical tool_calls and
skills (registered as callables in the executor). When the consolidated mode is
enabled they are hidden from the provider tool schemas so both naming schemes
are never resident at the same time.
"""

from __future__ import annotations

import os
from dataclasses import dataclass


@dataclass(frozen=True)
class ActionSpec:
    canonical: str
    allowed: frozenset[str]
    required: frozenset[str] = frozenset()


def _spec(canonical: str, allowed: tuple[str, ...] = (), required: tuple[str, ...] = ()) -> ActionSpec:
    return ActionSpec(canonical, frozenset(allowed), frozenset(required))


STYLE_UPDATE_FIELDS = (
    "layer_id", "color", "opacity", "fill_color", "fill_opacity", "line_color",
    "line_width", "line_opacity", "line_dasharray", "border_color", "border_width",
    "border_opacity", "point_color", "point_size", "point_opacity", "visible",
)
STYLE_LABEL_FIELDS = (
    "layer_id", "field", "visible", "font_size", "color", "halo_color", "halo_width",
)

CONSOLIDATED_TOOLS: dict[str, dict[str, ActionSpec]] = {
    "inspect_layer": {
        "list": _spec("list_layers"),
        "get": _spec("get_layer", ("layer_id",), ("layer_id",)),
    },
    "map_view": {
        "get_state": _spec("get_map_state"),
        "fly_to": _spec(
            "fly_to", ("lng", "lat", "zoom", "pitch", "bearing", "bbox", "duration")
        ),
        "zoom_to_layer": _spec(
            "zoom_to_layer", ("layer_id", "duration", "padding"), ("layer_id",)
        ),
    },
    "style_layer": {
        "update": _spec("update_layer_style", STYLE_UPDATE_FIELDS, ("layer_id",)),
        "label": _spec("set_layer_label", STYLE_LABEL_FIELDS, ("layer_id",)),
        "filter": _spec("set_layer_filter", ("layer_id", "attribute_filter"), ("layer_id",)),
    },
    "render_thematic": {
        "aggregate": _spec(
            "set_point_aggregation",
            ("layer_id", "aggregation_mode", "statistic", "field", "radius_px", "size_m", "elevation_scale", "color_range"),
            ("layer_id", "aggregation_mode"),
        ),
        "scatter": _spec("set_scatter_style", ("layer_id", "radius_px", "color"), ("layer_id",)),
        "restore": _spec("restore_thematic_style", ("layer_id",), ("layer_id",)),
        "categorized": _spec(
            "set_categorized_style",
            ("layer_id", "field", "max_categories", "other_color", "colors", "categories"),
            ("layer_id", "field"),
        ),
        "graduated": _spec(
            "set_graduated_style",
            ("layer_id", "field", "method", "classes", "palette", "breaks"),
            ("layer_id", "field"),
        ),
    },
    "raster": {
        "add": _spec(
            "add_raster",
            (
                "path", "raster_path", "file_path", "name", "opacity", "render_mode",
                "ramp", "band", "stops", "stops_unit", "min", "max", "reverse",
            ),
        ),
        "info": _spec("get_raster_info", ("layer_id", "path")),
        "style": _spec(
            "set_raster_style",
            ("layer_id", "ramp", "stops", "stops_unit", "band", "min", "max", "opacity", "reverse", "mode"),
            ("layer_id",),
        ),
    },
    "search_files": {
        "glob": _spec("glob", ("pattern", "path"), ("pattern", "path")),
        "grep": _spec("grep", ("pattern", "path", "include"), ("pattern", "path", "include")),
    },
    "operation": {
        "list": _spec("list_operations", ("query", "limit")),
        "get": _spec("get_operation", ("operation_id", "include_code", "max_code_chars"), ("operation_id",)),
        "validate": _spec("validate_operation", ("operation_id", "params"), ("operation_id",)),
        "run": _spec("run_operation", ("operation_id", "params", "timeout_seconds"), ("operation_id", "params")),
    },
}

# Every canonical tool that the consolidated entries replace (exactly once).
CONSOLIDATED_REPLACED: frozenset[str] = frozenset(
    spec.canonical for actions in CONSOLIDATED_TOOLS.values() for spec in actions.values()
)

# Field definitions used to build the flat discriminated-union-like schema.
FIELD_SPECS: dict[str, tuple[str, str]] = {
    "radius_px": ("number", "Scatter or smooth heatmap radius in CSS pixels."),
    "aggregation_mode": ("string", "One of heatmap, heatmap-3d, hexagon, grid."),
    "statistic": ("string", "One of count, sum, mean. Sum and mean require field."),
    "size_m": ("number", "Hexagon radius or square cell side in meters."),
    "elevation_scale": ("number", "Height multiplier for heatmap-3d."),
    "color_range": ("array", "Two to twelve CSS colors, ordered low to high."),
    "action": ("string", "Action discriminator."),
    "layer_id": ("string", "Layer id from list_layers / inspect_layer."),
    "field": ("string", "Attribute field name."),
    "lng": ("number", "Longitude / x."),
    "lat": ("number", "Latitude / y."),
    "zoom": ("number", "Zoom level."),
    "pitch": ("number", "Camera pitch."),
    "bearing": ("number", "Camera bearing."),
    "bbox": ("array", "Bounding box [minX, minY, maxX, maxY]."),
    "duration": ("number", "Animation duration in ms."),
    "padding": ("number", "Padding around the zoom target."),
    "color": ("string", "Color."),
    "opacity": ("number", "Opacity 0..1."),
    "fill_color": ("string", "Fill color."),
    "fill_opacity": ("number", "Fill opacity 0..1."),
    "line_color": ("string", "Line color."),
    "line_width": ("number", "Line width."),
    "line_opacity": ("number", "Line opacity 0..1."),
    "line_dasharray": ("array", "Dash pattern."),
    "border_color": ("string", "Border color."),
    "border_width": ("number", "Border width."),
    "border_opacity": ("number", "Border opacity 0..1."),
    "point_color": ("string", "Point color."),
    "point_size": ("number", "Point radius."),
    "point_opacity": ("number", "Point opacity 0..1."),
    "visible": ("boolean", "Visibility flag."),
    "font_size": ("number", "Label font size."),
    "halo_color": ("string", "Label halo color."),
    "halo_width": ("number", "Label halo width."),
    "attribute_filter": ("array", "Array of {field, op, value} attribute filters."),
    "max_categories": ("number", "Maximum number of categories."),
    "other_color": ("string", "Color for other categories."),
    "colors": ("object", "Explicit category color mapping."),
    "categories": ("array", "Explicit category order."),
    "method": ("string", "Classification method (quantile, equal-interval, jenks)."),
    "classes": ("number", "Number of classes."),
    "palette": ("any", "Named palette or list of colors."),
    "breaks": ("array", "Manual class breaks."),
    "path": ("string", "File path."),
    "raster_path": ("string", "Alternative raster path."),
    "file_path": ("string", "Alternative raster file path."),
    "name": ("string", "Layer display name."),
    "render_mode": ("string", "Raster render mode."),
    "ramp": ("string", "Color ramp name."),
    "band": ("number", "Raster band index."),
    "stops": ("array", "Custom color stops."),
    "stops_unit": ("string", "Stop unit (value or percent)."),
    "min": ("number", "Stretch minimum."),
    "max": ("number", "Stretch maximum."),
    "reverse": ("boolean", "Reverse the ramp."),
    "mode": ("string", "Raster style mode."),
    "pattern": ("string", "Glob pattern or grep regex."),
    "include": ("string", "grep include glob (e.g. '*.py')."),
    "query": ("string", "Operation search query."),
    "limit": ("number", "Maximum results."),
    "operation_id": ("string", "Operation id."),
    "include_code": ("boolean", "Include operation source code."),
    "max_code_chars": ("number", "Limit operation code length."),
    "params": ("object", "Operation input parameters."),
    "timeout_seconds": ("number", "Operation timeout in seconds."),
}


def consolidated_tools_enabled() -> bool:
    """Credential-free trusted app config: env flag (default on for this candidate)."""
    return os.getenv("OPENGIS_CONSOLIDATED_TOOLS", "1").strip().lower() not in {
        "0",
        "false",
        "off",
        "no",
    }


def resolve_consolidated_call(name: str, arguments: dict | None) -> tuple[str, dict] | None:
    """Resolve a consolidated call to (canonical_tool, canonical_arguments).

    Returns None when ``name`` is not a consolidated tool (normal path).
    Raises ValueError when the discriminator/action fields are invalid.
    """
    actions = CONSOLIDATED_TOOLS.get(name)
    if actions is None:
        return None
    if not isinstance(arguments, dict):
        raise ValueError(f"{name} arguments must be an object")
    action = arguments.get("action")
    if not isinstance(action, str) or action not in actions:
        raise ValueError(
            f"{name}.action must be one of {sorted(actions)} (got {action!r})"
        )
    spec = actions[action]
    body = {k: v for k, v in arguments.items() if k != "action"}
    missing = sorted(spec.required - body.keys())
    if missing:
        raise ValueError(f"{name}.{action} requires: {', '.join(missing)}")
    extra = sorted(k for k in body if k not in spec.allowed and body[k] is not None)
    if extra:
        raise ValueError(f"{name}.{action} does not accept: {', '.join(extra)}")
    canonical_args = {
        k: v for k, v in body.items() if k in spec.allowed and v is not None
    }
    return spec.canonical, canonical_args


def consolidated_fields(name: str) -> tuple[str, ...]:
    """Union of every argument field accepted by any action of a tool."""
    fields: list[str] = []
    for spec in CONSOLIDATED_TOOLS[name].values():
        for field in sorted(spec.allowed):
            if field not in fields:
                fields.append(field)
    return tuple(fields)


def consolidated_action_enum(name: str) -> list[str]:
    return list(CONSOLIDATED_TOOLS[name].keys())


def describe_consolidated_action(name: str, action: str) -> str:
    spec = CONSOLIDATED_TOOLS[name][action]
    return f"{action} -> {spec.canonical}"


__all__ = [
    "ActionSpec",
    "CONSOLIDATED_REPLACED",
    "CONSOLIDATED_TOOLS",
    "consolidated_action_enum",
    "consolidated_fields",
    "consolidated_tools_enabled",
    "resolve_consolidated_call",
]
