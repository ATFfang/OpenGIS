"""GIS tool schemas and renderer requests for the OpenGIS map."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Optional, Union
from uuid import uuid4

from opengis_backend.tools.context import ToolContext, run_async_from_sync
from opengis_backend.tools.registry import tool


def _style_payload(
    *,
    geometry_type: Optional[str] = None,
    color: Optional[str] = None,
    opacity: Optional[float] = None,
    fill_color: Optional[str] = None,
    fill_opacity: Optional[float] = None,
    line_color: Optional[str] = None,
    line_width: Optional[float] = None,
    line_opacity: Optional[float] = None,
    border_color: Optional[str] = None,
    border_width: Optional[float] = None,
    border_opacity: Optional[float] = None,
    point_color: Optional[str] = None,
    point_size: Optional[float] = None,
    point_opacity: Optional[float] = None,
    line_dasharray: Optional[Union[str, list[float]]] = None,
) -> Optional[dict]:
    """
    Build a frontend-compatible MapLibre-ish style payload from agent-friendly
    arguments. The TS side maps these paint keys onto OpenGIS LayerStyle.
    """
    paint: dict[str, Any] = {}

    geom = (geometry_type or "").lower()
    if geom in {"point", "multipoint"}:
        style_type = "circle"
    elif geom in {"linestring", "multilinestring"}:
        style_type = "line"
    elif not geom and (point_color is not None or point_size is not None or point_opacity is not None):
        style_type = "circle"
    elif not geom and (line_color is not None or line_width is not None or line_opacity is not None or line_dasharray is not None):
        style_type = "line"
    else:
        style_type = "fill"

    if color is not None:
        if style_type == "circle":
            point_color = point_color or color
        elif style_type == "line":
            line_color = line_color or color
        else:
            fill_color = fill_color or color
    if opacity is not None:
        if style_type == "circle":
            point_opacity = point_opacity if point_opacity is not None else opacity
        elif style_type == "line":
            line_opacity = line_opacity if line_opacity is not None else opacity
        else:
            fill_opacity = fill_opacity if fill_opacity is not None else opacity

    if fill_color is not None:
        paint["fill-color"] = fill_color
    if fill_opacity is not None:
        paint["fill-opacity"] = float(fill_opacity)

    stroke_color = border_color or line_color
    stroke_width = border_width if border_width is not None else line_width
    stroke_opacity = border_opacity if border_opacity is not None else line_opacity
    if line_color is not None:
        paint["line-color"] = line_color
    if line_width is not None:
        paint["line-width"] = float(line_width)
    if line_opacity is not None:
        paint["line-opacity"] = float(line_opacity)
    if line_dasharray is not None:
        paint["line-dasharray"] = _coerce_number_list(line_dasharray)
    if stroke_color is not None:
        paint["stroke-color"] = stroke_color
        paint["circle-stroke-color"] = stroke_color
    if stroke_width is not None:
        paint["stroke-width"] = float(stroke_width)
        paint["circle-stroke-width"] = float(stroke_width)
    if stroke_opacity is not None:
        paint["stroke-opacity"] = float(stroke_opacity)

    if point_color is not None:
        paint["circle-color"] = point_color
    if point_size is not None:
        paint["circle-radius"] = float(point_size)
    if point_opacity is not None:
        paint["circle-opacity"] = float(point_opacity)

    if not paint:
        return None
    return {"type": style_type, "paint": paint}


def _coerce_jsonish(value: Any) -> Any:
    if isinstance(value, str):
        s = value.strip()
        if not s:
            return None
        try:
            return json.loads(s)
        except json.JSONDecodeError:
            return value
    return value


def _coerce_string_map(value: Any) -> Optional[dict[str, str]]:
    value = _coerce_jsonish(value)
    if value is None:
        return None
    if not isinstance(value, dict):
        raise ValueError("Expected a JSON object / dict")
    return {str(k): str(v) for k, v in value.items()}


def _coerce_string_list(value: Any) -> Optional[list[str]]:
    value = _coerce_jsonish(value)
    if value is None:
        return None
    if isinstance(value, str):
        return [item.strip() for item in value.split(",") if item.strip()]
    if not isinstance(value, (list, tuple)):
        raise ValueError("Expected a JSON array / list")
    return [str(item) for item in value]


def _coerce_number_list(value: Any) -> list[float]:
    value = _coerce_jsonish(value)
    if value is None:
        return []
    if isinstance(value, str):
        value = [item.strip() for item in value.split(",") if item.strip()]
    if not isinstance(value, (list, tuple)):
        raise ValueError("Expected a JSON array / list of numbers")
    out = [float(item) for item in value]
    if not out:
        raise ValueError("Expected at least one number")
    return out


def _visual_variable_payload(
    *,
    field: Optional[str],
    method: str = "quantile",
    classes: int = 5,
    value_range: Any = None,
    values: Any = None,
    breaks: Any = None,
) -> Optional[dict]:
    if not field:
        return None
    payload: dict[str, Any] = {
        "field": field,
        "method": method.replace("_", "-"),
        "classes": int(classes),
    }
    if value_range is not None:
        parsed_range = _coerce_number_list(value_range)
        if len(parsed_range) != 2:
            raise ValueError("value_range must contain exactly two numbers")
        payload["range"] = parsed_range
    if values is not None:
        payload["values"] = _coerce_number_list(values)
    if breaks is not None:
        payload["breaks"] = _coerce_number_list(breaks)
        if payload["method"] == "quantile":
            payload["method"] = "manual"
    return payload


def _filter_payload(attribute_filter: Any = None) -> Optional[dict]:
    if attribute_filter is None:
        return None
    parsed = _coerce_jsonish(attribute_filter)
    if isinstance(parsed, dict) and "attribute" in parsed:
        return parsed
    if not isinstance(parsed, (list, tuple)):
        raise ValueError("attribute_filter must be a list or {'attribute': [...]}")
    return {"attribute": list(parsed)}


def _load_geojson_from_path(geojson_path: str) -> tuple[dict, str]:
    """
    Load a GeoJSON dict from a file path.
    Supports:
      - .geojson / .json  → read as GeoJSON directly
      - .shp / .gpkg    → use geopandas to read and convert to GeoJSON
    Returns (geojson_dict, display_name_stem).
    """
    p = Path(geojson_path)
    if not p.exists():
        raise FileNotFoundError(f"File not found: {geojson_path}")

    stem = p.stem

    if p.suffix.lower() in {".shp", ".gpkg"}:
        try:
            import geopandas as gpd  # type: ignore[import-untyped]
        except ImportError as e:
            raise ImportError(
                "geopandas is required to read Shapefile and GeoPackage files. "
                "Install it with: pip install geopandas"
            ) from e
        gdf = gpd.read_file(geojson_path)
        if p.suffix.lower() == ".gpkg" and gdf.crs is None:
            raise ValueError("Define the GeoPackage layer CRS before displaying it")
        # Handle different CRS — warn but don't fail
        if gdf.crs is not None and gdf.crs.to_epsg() != 4326:
            gdf = gdf.to_crs(epsg=4326)
        geojson_str = gdf.to_json()
        geojson_obj: dict = json.loads(geojson_str)
        return geojson_obj, stem

    # Default: treat as GeoJSON
    geojson_obj = json.loads(p.read_text(encoding="utf-8"))
    return geojson_obj, stem

def _map_command(ctx: ToolContext, method: str, payload: dict) -> Any:
    """Wait for renderer validation before the next tool observes the map."""
    return run_async_from_sync(ctx.request(method, payload))


def _resolve_workspace_path(ctx: ToolContext, raw_path: str) -> str:
    """Turn a (possibly-relative) path into an absolute one.

    The agent's subprocess sandbox runs with ``cwd=workspace_path``, so
    code like ``gpd.read_file("foo.geojson")`` works there. But display
    tools (add_layer, etc.) run in the **parent** worker thread whose
    cwd is the backend's launch dir — relative paths break.

    Fix: resolve against ``ctx.meta['workspace_path']`` first, then fall
    back to current cwd. Absolute paths pass through unchanged.

    NOTE: keep this helper *above* the ``# add_layer`` section so the
    ``@tool(name="add_layer", ...)`` decorator below stays glued to the
    real ``add_layer`` function. A previous refactor inserted this helper
    *between* the decorator and ``def add_layer``, which silently
    rebound ``add_layer`` to this two-arg helper and produced
    ``TypeError: _resolve_workspace_path() got an unexpected keyword
    argument 'geojson_path'`` at every call site.
    """
    p = Path(raw_path)
    if p.is_absolute():
        return str(p)
    workspace = (getattr(ctx, "meta", None) or {}).get("workspace_path")
    if workspace:
        return str((Path(workspace) / raw_path).resolve())
    return str(p.resolve())


# ──────────────────────────────────────────────────────────────────────
# add_layer
# ──────────────────────────────────────────────────────────────────────
@tool(
    name="add_layer",
    display_name="Add Map Layer",
    description=(
        "Add a vector layer (GeoJSON, Shapefile or GeoPackage) to the map. Provide either a file path "
        "OR an inline GeoJSON dict. Returns a dict with layer_id, bbox, "
        "feature_count, and geometry_type. Pass the returned bbox to fly_to, "
        "or — simpler — use zoom_to_layer(layer_id) to fit the camera. "
        "Choose point_renderer from task needs. Use auto when point count is unknown, "
        "maplibre for labels, clustering, or standard map styling, and deck-scatter for "
        "dense individual points. Categorized and graduated styles can be applied to either. "
        "Use the returned renderer and renderer_reason when reporting which mode was selected."
    ),
    category="visualization",
    params=[
        {"name": "geojson_path", "type": "string", "required": False,
         "description": "Path to a GeoJSON, Shapefile or GeoPackage file on disk."},
        {"name": "geojson", "type": "string", "required": False,
         "description": "Inline GeoJSON content as a JSON-encoded string. Used if geojson_path is not provided."},
        {"name": "layer_id", "type": "string", "required": False,
         "description": "Optional layer id. Auto-generated if omitted."},
        {"name": "name", "type": "string", "required": False,
         "description": "Display name shown in the layer panel."},
        {"name": "color", "type": "string", "required": False,
         "description": "Fill / line color, e.g. '#ff6600'. Defaults to a system color."},
        {"name": "opacity", "type": "number", "required": False,
         "description": "Layer opacity 0.0-1.0. Default 0.8."},
        {"name": "fill_color", "type": "string", "required": False,
         "description": "Polygon fill color, e.g. '#88ccff'."},
        {"name": "fill_opacity", "type": "number", "required": False,
         "description": "Polygon fill opacity 0.0-1.0."},
        {"name": "line_color", "type": "string", "required": False,
         "description": "Line color for line layers, or polygon outline color."},
        {"name": "line_width", "type": "number", "required": False,
         "description": "Line width / polygon outline width in pixels."},
        {"name": "line_opacity", "type": "number", "required": False,
         "description": "Line opacity 0.0-1.0."},
        {"name": "line_dasharray", "type": "array", "required": False,
         "description": "Line dash pattern, e.g. [2, 2] for dashed lines."},
        {"name": "border_color", "type": "string", "required": False,
         "description": "Polygon/point border color. Alias for stroke color."},
        {"name": "border_width", "type": "number", "required": False,
         "description": "Polygon/point border width in pixels."},
        {"name": "border_opacity", "type": "number", "required": False,
         "description": "Polygon/point border opacity 0.0-1.0."},
        {"name": "point_renderer", "type": "enum", "required": False,
         "options": ["auto", "maplibre", "deck-scatter"],
         "description": "Point renderer preference. Auto selects after reading actual feature count; defaults to auto in the desktop Agent."},
        {"name": "point_color", "type": "string", "required": False,
         "description": "Point fill color."},
        {"name": "point_size", "type": "number", "required": False,
         "description": "Point radius in pixels."},
        {"name": "point_opacity", "type": "number", "required": False,
         "description": "Point opacity 0.0-1.0."},
    ],
    returns=(
        "dict with keys: layer_id (str), bbox (list[float] [minx, miny, maxx, maxy] "
        "or None if empty), feature_count (int), geometry_type (str or None)."
    ),
    examples=[
        "Add the buffered school zones to the map",
        "Show the parsed CSV points",
    ],
    tags=["map", "render", "layer", "visualization"],
    needs_context=True,
)
def add_layer(
    ctx: ToolContext,
    geojson_path: Optional[str] = None,
    geojson: Optional[str] = None,
    layer_id: Optional[str] = None,
    name: Optional[str] = None,
    color: Optional[str] = None,
    opacity: Optional[float] = None,
    fill_color: Optional[str] = None,
    fill_opacity: Optional[float] = None,
    line_color: Optional[str] = None,
    line_width: Optional[float] = None,
    line_opacity: Optional[float] = None,
    line_dasharray: Optional[Union[str, list[float]]] = None,
    border_color: Optional[str] = None,
    border_width: Optional[float] = None,
    border_opacity: Optional[float] = None,
    point_color: Optional[str] = None,
    point_size: Optional[float] = None,
    point_opacity: Optional[float] = None,
    point_renderer: Optional[str] = None,
) -> dict:
    if not geojson_path and not geojson:
        raise ValueError("add_layer requires either geojson_path or geojson")

    appearance = {
        key: value for key, value in locals().items()
        if key not in {"ctx", "geojson", "geojson_path", "name", "layer_id", "point_renderer"} and value is not None
    }
    if line_dasharray is not None:
        appearance["line_dasharray"] = _coerce_number_list(line_dasharray)
    layer_id = layer_id or f"layer_{uuid4().hex}"
    payload: dict[str, Any] = {"layer_id": layer_id, "appearance": appearance}
    if point_renderer is not None:
        payload["point_renderer"] = point_renderer
    method = "rpc.ui.map.add_layer_from_geojson"
    if geojson_path:
        path = Path(_resolve_workspace_path(ctx, geojson_path))
        name = name or path.stem
        if path.suffix.lower() in {".geojson", ".json"}:
            # Renderer reads the file once and returns the metadata it actually rendered.
            method = "rpc.ui.map.add_layer"
            payload["path"] = str(path.resolve())
        else:
            payload["geojson"], _ = _load_geojson_from_path(str(path))
    else:
        payload["geojson"] = json.loads(geojson) if isinstance(geojson, str) else geojson
    payload["name"] = name or layer_id
    result = _map_command(ctx, method, payload)
    return {"name": payload["name"], **result}


# ──────────────────────────────────────────────────────────────────────
# remove_layer
# ──────────────────────────────────────────────────────────────────────
@tool(
    name="remove_layer",
    display_name="Remove Map Layer",
    description="Remove a previously added layer from the map by its layer_id.",
    category="visualization",
    params=[
        {"name": "layer_id", "type": "string", "required": True,
         "description": "The layer id returned by add_layer."},
    ],
    returns="True if the removal command was sent.",
    examples=["Remove the buffer layer"],
    tags=["map", "render", "layer"],
    needs_context=True,
)
def remove_layer(ctx: ToolContext, layer_id: str) -> bool:
    result = _map_command(ctx, "rpc.ui.map.remove_layer", {"layer_id": layer_id})
    return bool(result.get("removed"))


# ──────────────────────────────────────────────────────────────────────
# map read tools
# ──────────────────────────────────────────────────────────────────────
@tool(
    name="list_layers",
    display_name="List Map Layers",
    description=(
        "Read the current frontend map layer list. Use this whenever the user "
        "asks what layers are on the map, how many layers exist, or asks for "
        "current layer ids/names."
    ),
    category="visualization",
    params=[],
    returns="dict with keys: layers (list of layer summaries) and count (int).",
    examples=["How many layers are on the current map?", "List current layer ids"],
    tags=["map", "layer", "inspect", "current-state"],
    needs_context=True,
)
def list_layers(ctx: ToolContext) -> dict:
    return run_async_from_sync(ctx.request("rpc.ui.map.list_layers", {}))


@tool(
    name="get_layer",
    display_name="Get Map Layer",
    description=(
        "Read metadata for one current frontend map layer by id. Use after "
        "list_layers when you need bbox, geometry type, fields, visibility, "
        "or renderer/style information."
    ),
    category="visualization",
    params=[
        {"name": "layer_id", "type": "string", "required": True,
         "description": "Layer id from list_layers()."},
    ],
    returns="dict containing the layer summary, fields, style, bbox, and visibility.",
    examples=["Get metadata for the Shanghai districts layer"],
    tags=["map", "layer", "inspect", "current-state"],
    needs_context=True,
)
def get_layer(ctx: ToolContext, layer_id: str) -> dict:
    return run_async_from_sync(ctx.request("rpc.ui.map.get_layer", {"layer_id": layer_id}))


@tool(
    name="query_features",
    display_name="Query Map Features",
    description=(
        "Query features from a current frontend vector layer by attribute, bbox, "
        "or point. Use this only when the user asks to inspect actual feature "
        "records; use list_layers/get_layer for layer inventory."
    ),
    category="visualization",
    params=[
        {"name": "layer_id", "type": "string", "required": True,
         "description": "Vector layer id from list_layers()."},
        {"name": "filter", "type": "object", "required": False,
         "description": "Optional filter dict: {'attribute': [{'field': str, 'op': '=', 'value': any}], 'bbox': [minx,miny,maxx,maxy], 'point': [lng,lat]}."},
        {"name": "limit", "type": "number", "required": False,
         "description": "Maximum number of features to return. Default 1000."},
    ],
    returns="dict with keys: layer_id, total_matched, truncated, features.",
    examples=["Query the selected layer for POI type='school'"],
    tags=["map", "layer", "feature", "inspect", "query"],
    needs_context=True,
)
def query_features(
    ctx: ToolContext,
    layer_id: str,
    filter: Optional[dict] = None,
    limit: Optional[float] = None,
) -> dict:
    payload: dict = {"layer_id": layer_id}
    if filter is not None:
        payload["filter"] = filter
    if limit is not None:
        payload["limit"] = int(limit)
    return run_async_from_sync(ctx.request("rpc.ui.map.query_features", payload))


# ──────────────────────────────────────────────────────────────────────
# fly_to
# ──────────────────────────────────────────────────────────────────────
@tool(
    name="fly_to",
    display_name="Fly Camera",
    description=(
        "Animate the map camera to a target. Provide either (lng, lat) plus optional zoom, "
        "OR a bbox [minx, miny, maxx, maxy] to fit. Use after add_layer to focus the user. "
        "TIP: If you just added a layer, zoom_to_layer(layer_id) is simpler."
    ),
    category="visualization",
    params=[
        {"name": "lng", "type": "number", "required": False,
         "description": "Target longitude."},
        {"name": "lat", "type": "number", "required": False,
         "description": "Target latitude."},
        {"name": "zoom", "type": "number", "required": False,
         "description": "Target zoom level (0-22)."},
        {"name": "pitch", "type": "number", "required": False,
         "description": "Camera pitch in degrees (0=top-down, 45-70=oblique 3D)."},
        {"name": "bearing", "type": "number", "required": False,
         "description": "Camera bearing/rotation in degrees."},
        {"name": "bbox", "type": "array", "required": False,
         "description": "Bounding box as a list [minx, miny, maxx, maxy] OR a JSON-encoded string. Overrides lng/lat."},
        {"name": "duration", "type": "number", "required": False,
         "description": "Animation duration in ms. Default 1500."},
    ],
    returns="dict with keys: success (bool), target (str)",
    examples=["Fly to Beijing", "Zoom to the buffered features"],
    tags=["map", "camera", "navigation"],
    needs_context=True,
)
def fly_to(
    ctx: ToolContext,
    lng: Optional[float] = None,
    lat: Optional[float] = None,
    zoom: Optional[float] = None,
    pitch: Optional[float] = None,
    bearing: Optional[float] = None,
    bbox: Optional[Union[str, list, tuple]] = None,
    duration: Optional[float] = None,
) -> dict:
    payload: dict = {}
    if bbox is not None:
        arr: Any = bbox
        # Accept either a native sequence or a JSON string.
        if isinstance(bbox, str):
            s = bbox.strip()
            if not s:
                arr = None
            else:
                try:
                    arr = json.loads(s)
                except json.JSONDecodeError as e:
                    raise ValueError(f"Invalid bbox JSON: {e}") from e
        if arr is None or not (isinstance(arr, (list, tuple)) and len(arr) == 4):
            raise ValueError(
                "bbox must be a 4-element list [minx, miny, maxx, maxy] "
                "or a JSON-encoded string of the same."
            )
        payload["bbox"] = [float(x) for x in arr]
    elif lng is not None and lat is not None:
        payload["center"] = [float(lng), float(lat)]
        if zoom is not None:
            payload["zoom"] = float(zoom)
    else:
        raise ValueError("fly_to requires either (lng, lat) or bbox")

    if duration is not None:
        payload["duration"] = float(duration)
    if pitch is not None:
        payload["pitch"] = float(pitch)
    if bearing is not None:
        payload["bearing"] = float(bearing)

    # Route to the right canonical method based on payload shape.
    if "bbox" in payload:
        _map_command(ctx, "rpc.ui.map.zoom_to_bbox", payload)
        if pitch is not None or bearing is not None:
            camera_payload: dict = {}
            if pitch is not None:
                camera_payload["pitch"] = float(pitch)
            if bearing is not None:
                camera_payload["bearing"] = float(bearing)
            if duration is not None:
                camera_payload["duration"] = float(duration)
            run_async_from_sync(ctx.request("rpc.ui.map.set_camera", camera_payload))
        return {"success": True, "target": f"bbox={payload['bbox']}"}
    else:
        _map_command(ctx, "rpc.ui.map.fly_to", payload)
        return {"success": True, "target": f"center=[{lng}, {lat}]"}


# ──────────────────────────────────────────────────────────────────────
# set_map_camera / 3D view shortcuts
# ──────────────────────────────────────────────────────────────────────
def _set_map_camera(
    ctx: ToolContext,
    lng: Optional[float] = None,
    lat: Optional[float] = None,
    zoom: Optional[float] = None,
    pitch: Optional[float] = None,
    bearing: Optional[float] = None,
    duration: Optional[float] = None,
) -> dict:
    payload: dict = {}
    if lng is not None or lat is not None:
        if lng is None or lat is None:
            raise ValueError("set_map_camera requires both lng and lat when setting center")
        payload["center"] = [float(lng), float(lat)]
    if zoom is not None:
        payload["zoom"] = float(zoom)
    if pitch is not None:
        payload["pitch"] = float(pitch)
    if bearing is not None:
        payload["bearing"] = float(bearing)
    if duration is not None:
        payload["duration"] = float(duration)
    if not payload:
        raise ValueError("set_map_camera requires at least one camera field")
    return run_async_from_sync(ctx.request("rpc.ui.map.set_camera", payload))


@tool(
    name="set_map_camera",
    display_name="Set Map Camera",
    description=(
        "Set the map camera fields directly. Use this for view-only changes, "
        "including 3D oblique view. Provide any subset of lng/lat, zoom, pitch, "
        "bearing, duration. pitch=0 is top-down 2D; pitch around 45-70 shows 3D "
        "extrusion layers clearly."
    ),
    category="visualization",
    params=[
        {"name": "lng", "type": "number", "required": False,
         "description": "Target longitude. Must be paired with lat."},
        {"name": "lat", "type": "number", "required": False,
         "description": "Target latitude. Must be paired with lng."},
        {"name": "zoom", "type": "number", "required": False,
         "description": "Target zoom level."},
        {"name": "pitch", "type": "number", "required": False,
         "description": "Camera pitch in degrees, 0-85."},
        {"name": "bearing", "type": "number", "required": False,
         "description": "Camera bearing/rotation in degrees."},
        {"name": "duration", "type": "number", "required": False,
         "description": "Animation duration in ms."},
    ],
    returns="dict with keys: center, zoom, pitch, bearing",
    examples=["Tilt the map into a 3D view", "Rotate the map 30 degrees"],
    tags=["map", "camera", "3d", "view"],
    needs_context=True,
)
def set_map_camera(
    ctx: ToolContext,
    lng: Optional[float] = None,
    lat: Optional[float] = None,
    zoom: Optional[float] = None,
    pitch: Optional[float] = None,
    bearing: Optional[float] = None,
    duration: Optional[float] = None,
) -> dict:
    return _set_map_camera(
        ctx,
        lng=lng,
        lat=lat,
        zoom=zoom,
        pitch=pitch,
        bearing=bearing,
        duration=duration,
    )


@tool(
    name="enter_3d_view",
    display_name="Enter 3D View",
    description=(
        "Switch the map into an oblique 3D viewing angle. This changes only the "
        "camera pitch/bearing/optional zoom; it does not change basemap or layer "
        "visibility. Use after extrusion rendering or when the user asks for 3D view."
    ),
    category="visualization",
    params=[
        {"name": "pitch", "type": "number", "required": False,
         "description": "Pitch in degrees. Default 60."},
        {"name": "bearing", "type": "number", "required": False,
         "description": "Bearing in degrees. Default -25."},
        {"name": "zoom", "type": "number", "required": False,
         "description": "Optional zoom level."},
        {"name": "duration", "type": "number", "required": False,
         "description": "Animation duration in ms. Default 800."},
    ],
    returns="dict with keys: center, zoom, pitch, bearing",
    examples=["Switch to 3D view", "Show this layer from an oblique angle"],
    tags=["map", "camera", "3d", "view"],
    needs_context=True,
)
def enter_3d_view(
    ctx: ToolContext,
    pitch: Optional[float] = None,
    bearing: Optional[float] = None,
    zoom: Optional[float] = None,
    duration: Optional[float] = None,
) -> dict:
    return _set_map_camera(
        ctx,
        pitch=60.0 if pitch is None else pitch,
        bearing=-25.0 if bearing is None else bearing,
        zoom=zoom,
        duration=800.0 if duration is None else duration,
    )


@tool(
    name="exit_3d_view",
    display_name="Exit 3D View",
    description="Return the map camera to top-down 2D view by resetting pitch and bearing.",
    category="visualization",
    params=[
        {"name": "duration", "type": "number", "required": False,
         "description": "Animation duration in ms. Default 600."},
    ],
    returns="dict with keys: center, zoom, pitch, bearing",
    examples=["Return to 2D view", "Reset the map rotation"],
    tags=["map", "camera", "2d", "view"],
    needs_context=True,
)
def exit_3d_view(ctx: ToolContext, duration: Optional[float] = None) -> dict:
    return _set_map_camera(
        ctx,
        pitch=0.0,
        bearing=0.0,
        duration=600.0 if duration is None else duration,
    )


# ──────────────────────────────────────────────────────────────────────
# zoom_to_layer
# ──────────────────────────────────────────────────────────────────────
@tool(
    name="zoom_to_layer",
    display_name="Zoom To Layer",
    description=(
        "Fit the map camera to the extent of a previously-added layer. "
        "This is the simplest way to focus on a layer you just added — "
        "no need to compute bbox manually. Internally uses the bbox captured "
        "by add_layer."
    ),
    category="visualization",
    params=[
        {"name": "layer_id", "type": "string", "required": True,
         "description": "The layer id returned by add_layer (via info['layer_id'])."},
        {"name": "duration", "type": "number", "required": False,
         "description": "Animation duration in ms. Default 1500."},
        {"name": "padding", "type": "number", "required": False,
         "description": "Extra padding in pixels around the bbox when fitting. Default 40."},
    ],
    returns="dict with keys: success (bool), layer_id (str)",
    examples=["Zoom to the points layer I just added"],
    tags=["map", "camera", "layer", "navigation"],
    needs_context=True,
)
def zoom_to_layer(
    ctx: ToolContext,
    layer_id: str,
    duration: Optional[float] = None,
    padding: Optional[float] = None,
) -> dict:
    payload: dict = {"layer_id": layer_id}
    if duration is not None:
        payload["duration"] = float(duration)
    if padding is not None:
        payload["padding"] = float(padding)
    _map_command(ctx, "rpc.ui.map.zoom_to_layer", payload)
    return {"success": True, "layer_id": layer_id}


# ──────────────────────────────────────────────────────────────────────
# set_basemap
# ──────────────────────────────────────────────────────────────────────
@tool(
    name="set_basemap",
    display_name="Set Basemap",
    description=(
        "Disabled for autonomous agents. Basemap selection is user-controlled UI state. "
        "Use set_basemap_visibility(False) only when the user explicitly asks to hide the basemap."
    ),
    category="visualization",
    params=[
        {"name": "basemap_id", "type": "string", "required": True,
         "description": "Basemap identifier."},
    ],
    returns="dict with keys: success (bool), basemap_id (str)",
    examples=["Switch to satellite basemap"],
    tags=["map", "basemap"],
    needs_context=True,
)
def set_basemap(ctx: ToolContext, basemap_id: str) -> dict:
    return {
        "success": False,
        "basemap_id": basemap_id,
        "error": (
            "Agent-initiated basemap switching is disabled. "
            "Ask the user to change the basemap in the UI, or use set_basemap_visibility "
            "only if the user explicitly asked to show/hide the current basemap."
        ),
    }


# ──────────────────────────────────────────────────────────────────────
# set_basemap_visibility
# ──────────────────────────────────────────────────────────────────────
@tool(
    name="set_basemap_visibility",
    display_name="Set Basemap Visibility",
    description="Show or hide the basemap without changing vector/raster layer visibility.",
    category="visualization",
    params=[
        {"name": "visible", "type": "boolean", "required": True,
         "description": "True to show the basemap, False to hide it."},
    ],
    returns="dict with keys: success (bool), visible (bool)",
    examples=["Hide the basemap", "Show the basemap again"],
    tags=["map", "basemap", "visibility"],
    needs_context=True,
)
def set_basemap_visibility(ctx: ToolContext, visible: bool) -> dict:
    run_async_from_sync(
        ctx.request("rpc.ui.map.set_basemap_visibility", {"visible": bool(visible)})
    )
    return {"success": True, "visible": bool(visible)}


# ──────────────────────────────────────────────────────────────────────
# get_map_state
# ──────────────────────────────────────────────────────────────────────
@tool(
    name="get_map_state",
    display_name="Get Map State",
    description=(
        "Read current map camera and basemap state without changing the map. "
        "Use this when the user asks about current zoom/location, whether the "
        "basemap is visible, or before making camera/layout decisions."
    ),
    category="visualization",
    params=[],
    returns=(
        "dict with keys: basemap, basemap_visible, labels_visible, view_state, "
        "layer_count."
    ),
    examples=["What basemap is currently shown?", "Where is the map currently centered?"],
    tags=["map", "basemap", "camera", "inspect", "current-state"],
    needs_context=True,
)
def get_map_state(ctx: ToolContext) -> dict:
    return run_async_from_sync(ctx.request("rpc.ui.map.get_state", {}))


# ──────────────────────────────────────────────────────────────────────
# update_layer_style
# ──────────────────────────────────────────────────────────────────────
@tool(
    name="update_layer_style",
    display_name="Update Layer Style",
    description=(
        "Change color, opacity, line/border width, point size, or visibility "
        "of an existing vector/raster layer."
    ),
    category="visualization",
    params=[
        {"name": "layer_id", "type": "string", "required": True,
         "description": "The layer id to update."},
        {"name": "color", "type": "string", "required": False,
         "description": "New color, e.g. '#3388ff'."},
        {"name": "opacity", "type": "number", "required": False,
         "description": "New opacity 0.0-1.0."},
        {"name": "fill_color", "type": "string", "required": False,
         "description": "Polygon fill color."},
        {"name": "fill_opacity", "type": "number", "required": False,
         "description": "Polygon fill opacity 0.0-1.0."},
        {"name": "line_color", "type": "string", "required": False,
         "description": "Line color for line layers, or polygon outline color."},
        {"name": "line_width", "type": "number", "required": False,
         "description": "Line width / polygon outline width in pixels."},
        {"name": "line_opacity", "type": "number", "required": False,
         "description": "Line opacity 0.0-1.0."},
        {"name": "line_dasharray", "type": "array", "required": False,
         "description": "Line dash pattern, e.g. [2, 2] for dashed lines."},
        {"name": "border_color", "type": "string", "required": False,
         "description": "Polygon/point border color."},
        {"name": "border_width", "type": "number", "required": False,
         "description": "Polygon/point border width in pixels."},
        {"name": "border_opacity", "type": "number", "required": False,
         "description": "Polygon/point border opacity 0.0-1.0."},
        {"name": "point_color", "type": "string", "required": False,
         "description": "Point fill color."},
        {"name": "point_size", "type": "number", "required": False,
         "description": "Point radius in pixels."},
        {"name": "point_opacity", "type": "number", "required": False,
         "description": "Point opacity 0.0-1.0."},
        {"name": "visible", "type": "boolean", "required": False,
         "description": "Show / hide the layer."},
    ],
    returns="dict with keys: success (bool), layer_id (str)",
    examples=["Make the buffer layer red", "Hide the points layer"],
    tags=["map", "style", "layer"],
    needs_context=True,
)
def update_layer_style(
    ctx: ToolContext,
    layer_id: str,
    color: Optional[str] = None,
    opacity: Optional[float] = None,
    fill_color: Optional[str] = None,
    fill_opacity: Optional[float] = None,
    line_color: Optional[str] = None,
    line_width: Optional[float] = None,
    line_opacity: Optional[float] = None,
    line_dasharray: Optional[Union[str, list[float]]] = None,
    border_color: Optional[str] = None,
    border_width: Optional[float] = None,
    border_opacity: Optional[float] = None,
    point_color: Optional[str] = None,
    point_size: Optional[float] = None,
    point_opacity: Optional[float] = None,
    visible: Optional[bool] = None,
) -> dict:
    changes = {key: value for key, value in locals().items() if key != "ctx" and value is not None}
    if line_dasharray is not None:
        changes["line_dasharray"] = _coerce_number_list(line_dasharray)
    return run_async_from_sync(ctx.request("rpc.ui.map.update_layer_style", changes))


# ──────────────────────────────────────────────────────────────────────
# set_graduated_style  (choropleth / graduated renderer)
# ──────────────────────────────────────────────────────────────────────

_COLOR_RAMPS: dict[str, list[str]] = {
    "viridis": ["#fde725", "#5ec962", "#21918c", "#3b528b", "#440154"],
    "plasma": ["#f0f921", "#f89540", "#cc4778", "#7e03a8", "#0d0887"],
    "inferno": ["#fcffa4", "#f98e09", "#bc3754", "#57106e", "#000004"],
    "magma": ["#fcfdbf", "#fb8861", "#b73779", "#51127c", "#000004"],
    "reds": ["#fee5d9", "#fcae91", "#fb6a4a", "#de2d26", "#a50f15"],
    "blues": ["#eff3ff", "#bdd7e7", "#6baed6", "#3182bd", "#08519c"],
    "greens": ["#edf8e9", "#bae4b3", "#74c476", "#31a354", "#006d2c"],
    "oranges": ["#feedde", "#fdbe85", "#fd8d3c", "#e6550d", "#a63603"],
    "purples": ["#f3e8ff", "#d8b4fe", "#a855f7", "#7e22ce", "#581c87"],
    "purple": ["#f3e8ff", "#d8b4fe", "#a855f7", "#7e22ce", "#581c87"],
    "rdylgn": ["#d73027", "#fc8d59", "#ffffbf", "#91cf60", "#1a9850"],
    "rdylbu": ["#d73027", "#fc8d59", "#ffffbf", "#91bfdb", "#4575b4"],
    "spectral": ["#9e0142", "#f46d43", "#ffffbf", "#66c2a5", "#5e4fa2"],
    "tableau10": ["#4e79a7", "#f28e2b", "#e15759", "#76b7b2", "#59a14f"],
}


_COLOR_RAMP_ALIASES: dict[str, str] = {
    "spectrum": "spectral",
    "rainbow": "spectral",
    "rainbowlike": "spectral",
    "red": "reds",
    "blue": "blues",
    "green": "greens",
    "orange": "oranges",
    "purple": "purples",
    "tableau": "tableau10",
    "tableau-10": "tableau10",
}


def _normalize_color_ramp_name(value: str) -> str:
    return "-".join(value.strip().lower().replace("_", "-").split())


def _named_color_ramp(value: str) -> list[str] | None:
    key = _normalize_color_ramp_name(value)
    compact_key = key.replace("-", "")
    canonical = _COLOR_RAMP_ALIASES.get(key) or _COLOR_RAMP_ALIASES.get(compact_key)
    canonical = canonical or key
    return _COLOR_RAMPS.get(canonical) or _COLOR_RAMPS.get(compact_key)


def _resize_color_ramp(colors: list[str], classes: int) -> list[str]:
    if classes == len(colors):
        return list(colors)
    return [
        colors[round((i / max(classes - 1, 1)) * (len(colors) - 1))]
        for i in range(classes)
    ]


def _resolve_color_ramp(value: Any, classes: int) -> list[str]:
    parsed = _coerce_jsonish(value)
    if isinstance(parsed, str):
        named = _named_color_ramp(parsed)
        if named:
            return _resize_color_ramp(named, classes)
        parsed = [item.strip() for item in parsed.split(",") if item.strip()]
    colors = _coerce_string_list(parsed)
    if colors is None or not colors:
        return _resolve_color_ramp("viridis", classes)
    if len(colors) == 1:
        named = _named_color_ramp(colors[0])
        if named:
            return _resize_color_ramp(named, classes)
        candidate = colors[0].strip()
        if not (
            candidate.startswith("#")
            or candidate.lower() == "transparent"
            or candidate.lower().startswith(("rgb(", "rgba(", "hsl(", "hsla("))
        ):
            return _resize_color_ramp(_COLOR_RAMPS["viridis"], classes)
    return colors


@tool(
    name="set_point_aggregation",
    display_name="Render Point Aggregation",
    description=(
        "Render a Point layer as a smooth density heatmap, extruded 3D heatmap, "
        "hexagonal aggregation, or square-grid aggregation."
    ),
    category="visualization",
    params=[
        {"name": "layer_id", "type": "string", "required": True, "description": "Point layer ID."},
        {"name": "aggregation_mode", "type": "enum", "required": True,
         "options": ["heatmap", "heatmap-3d", "hexagon", "grid"],
         "description": "heatmap is smooth density; heatmap-3d uses extruded hexagons."},
        {"name": "statistic", "type": "enum", "required": False,
         "options": ["count", "sum", "mean"], "description": "Default count."},
        {"name": "field", "type": "string", "required": False, "description": "Numeric field for sum or mean."},
        {"name": "radius_px", "type": "number", "required": False, "description": "Smooth heatmap radius in pixels."},
        {"name": "size_m", "type": "number", "required": False, "description": "Hexagon radius or grid cell side in meters."},
        {"name": "elevation_scale", "type": "number", "required": False, "description": "3D height multiplier."},
        {"name": "color_range", "type": "array", "required": False, "description": "Two to twelve colors, low to high."},
    ],
    returns="Layer ID, renderer and accepted aggregation configuration.",
    needs_context=True,
)
def set_point_aggregation(
    ctx: ToolContext, layer_id: str, aggregation_mode: str,
    statistic: str = "count", field: str | None = None, radius_px: float | None = None,
    size_m: float | None = None, elevation_scale: float | None = None,
    color_range: list[str] | None = None,
) -> dict:
    aggregation = {
        key: value for key, value in (
            ("mode", aggregation_mode), ("operation", statistic), ("field", field),
            ("radiusPx", radius_px), ("sizeM", size_m), ("elevationScale", elevation_scale),
            ("palette", color_range),
        ) if value is not None
    }
    return _map_command(ctx, "rpc.ui.map.set_layer_renderer", {
        "layer_id": layer_id, "renderer": "deck-aggregation", "aggregation": aggregation,
    })


@tool(
    name="set_scatter_style",
    display_name="Set Scatter Style",
    description="Render a point layer with deck.gl scatterplot styling.",
    category="visualization",
    params=[
        {"name": "layer_id", "type": "string", "required": True, "description": "Point layer ID."},
        {"name": "radius_px", "type": "number", "required": False, "description": "Point radius in CSS pixels."},
        {"name": "color", "type": "string", "required": False, "description": "Point color."},
    ],
    returns="Layer id, renderer and acceptance status.",
    needs_context=True,
)
def set_scatter_style(ctx: ToolContext, layer_id: str, radius_px: float | None = None,
                      color: str | None = None) -> dict:
    scatter = {key: value for key, value in (("radiusPx", radius_px), ("color", color)) if value is not None}
    return run_async_from_sync(ctx.request("rpc.ui.map.set_layer_renderer", {
        "layer_id": layer_id, "renderer": "deck-scatter", "scatter": scatter,
    }))


@tool(
    name="restore_thematic_style",
    display_name="Restore Previous Scatter Style",
    description="Restore the style a point layer had before it entered a deck.gl visualization.",
    category="visualization",
    params=[{"name": "layer_id", "type": "string", "required": True, "description": "Point layer ID."}],
    returns="Layer id and restored renderer.",
    needs_context=True,
)
def restore_thematic_style(ctx: ToolContext, layer_id: str) -> dict:
    return run_async_from_sync(ctx.request("rpc.ui.map.set_layer_renderer", {
        "layer_id": layer_id, "renderer": "deck-restore",
    }))


@tool(
    name="set_graduated_style",
    display_name="Set Graduated Style",
    description=(
        "Apply graduated (choropleth) styling to a vector layer. "
        "Colors features by a numeric field using classification."
    ),
    category="visualization",
    params=[
        {"name": "layer_id", "type": "string", "required": True,
         "description": "The layer id to style."},
        {"name": "field", "type": "string", "required": True,
         "description": "Numeric field name to classify by (e.g. 'population', 'area')."},
        {"name": "method", "type": "string", "required": False, "default": "quantile",
         "description": "Classification method: 'quantile', 'equal-interval', 'jenks', or 'manual'."},
        {"name": "classes", "type": "number", "required": False, "default": 5,
         "description": "Number of classes (2-12)."},
        {"name": "palette", "type": "any", "required": False, "default": "viridis",
         "description": f"Color ramp name, comma-separated colors, or array of hex colors. Options: {', '.join(_COLOR_RAMPS)}."},
        {"name": "breaks", "type": "array", "required": False,
         "description": "Manual numeric breaks. If provided, method becomes 'manual' unless explicitly set."},
    ],
    returns="dict with keys: success (bool), layer_id (str), field (str), method (str), classes (int)",
    examples=["Style districts layer by population with 5 quantile classes", "Choropleth the provinces layer by GDP using blues palette"],
    tags=["map", "style", "choropleth", "graduated"],
    needs_context=True,
)
def set_graduated_style(
    ctx: ToolContext,
    layer_id: str,
    field: str,
    method: str = "quantile",
    classes: int = 5,
    palette: Any = "viridis",
    breaks: Any = None,
) -> dict:
    # Normalise method: Python callers often use underscores (e.g.
    # "equal_interval") but the frontend Zod schema expects hyphens
    # ("equal-interval").
    method = method.replace("_", "-")
    parsed_breaks = _coerce_number_list(breaks) if breaks is not None else None
    if parsed_breaks is not None and method == "quantile":
        method = "manual"
    parsed_palette = _resolve_color_ramp(palette, int(classes))

    payload = {
        "layer_id": layer_id,
        "renderer": "graduated",
        "graduated": {
            "field": field,
            "method": method,
            "classes": int(classes),
            "palette": parsed_palette,
            **({"breaks": parsed_breaks} if parsed_breaks is not None else {}),
        },
    }
    result = run_async_from_sync(ctx.request(
        "rpc.ui.map.set_layer_renderer",
        payload,
    ))
    return {
        "success": True,
        "layer_id": layer_id,
        "field": field,
        "method": method,
        "classes": int(classes),
        **(result or {}),
    }


# ──────────────────────────────────────────────────────────────────────
# set_categorized_style  (categorical renderer)
# ──────────────────────────────────────────────────────────────────────

@tool(
    name="set_categorized_style",
    display_name="Set Categorized Style",
    description=(
        "Apply categorized styling to a vector layer. "
        "Assigns unique colors to each unique value of a text/enum field."
    ),
    category="visualization",
    params=[
        {"name": "layer_id", "type": "string", "required": True,
         "description": "The layer id to style."},
        {"name": "field", "type": "string", "required": True,
         "description": "Categorical field name (e.g. 'type', 'land_use')."},
        {"name": "max_categories", "type": "number", "required": False, "default": 10,
         "description": "Max unique categories before grouping as 'other' (1-64)."},
        {"name": "other_color", "type": "string", "required": False, "default": "#cccccc",
         "description": "Color for values beyond max_categories."},
        {"name": "colors", "type": "object", "required": False,
         "description": "Explicit category color mapping as dict/JSON: {'Cafe':'#ef4444'}."},
        {"name": "categories", "type": "array", "required": False,
         "description": "Optional fixed category order / whitelist."},
    ],
    returns="dict with keys: success (bool), layer_id (str), field (str)",
    examples=["Color land_use layer by type", "Categorize roads layer by road_class"],
    tags=["map", "style", "categorized"],
    needs_context=True,
)
def set_categorized_style(
    ctx: ToolContext,
    layer_id: str,
    field: str,
    max_categories: int = 10,
    other_color: str = "#cccccc",
    colors: Any = None,
    categories: Any = None,
) -> dict:
    parsed_colors = _coerce_string_map(colors)
    parsed_categories = _coerce_string_list(categories)
    payload = {
        "layer_id": layer_id,
        "renderer": "categorized",
        "categorized": {
            "field": field,
            "maxCategories": int(max_categories),
            "otherColor": other_color,
            **({"colors": parsed_colors} if parsed_colors is not None else {}),
            **({"categories": parsed_categories} if parsed_categories is not None else {}),
        },
    }
    result = run_async_from_sync(ctx.request(
        "rpc.ui.map.set_layer_renderer",
        payload,
    ))
    return {"success": True, "layer_id": layer_id, "field": field, **(result or {})}


@tool(
    name="set_extrusion_style",
    display_name="Set 3D Extrusion Style",
    description=(
        "Extrude polygon features into 3D using a numeric height field. "
        "Use this for buildings, 3D choropleths, or any user request involving "
        "'3D', 'extrude', '拉伸', '拔起', or building height. This is the canonical "
        "tool for layer extrusion; do not use set_layer_visual_variables for extrusion."
    ),
    category="visualization",
    params=[
        {"name": "layer_id", "type": "string", "required": True,
         "description": "Polygon layer id to extrude."},
        {"name": "height_field", "type": "string", "required": True,
         "description": "Numeric field containing extrusion height, e.g. height or floors_m."},
        {"name": "height_multiplier", "type": "number", "required": False, "default": 1,
         "description": "Multiplier applied to height_field. Use >1 when heights are too subtle."},
        {"name": "base_field", "type": "string", "required": False,
         "description": "Optional numeric base/elevation field."},
        {"name": "color", "type": "string", "required": False,
         "description": "Optional extrusion color, e.g. #f59e0b."},
        {"name": "opacity", "type": "number", "required": False,
         "description": "Optional extrusion opacity 0-1."},
        {"name": "enter_3d", "type": "boolean", "required": False, "default": False,
         "description": "Also tilt the map camera. Use true only when the user asks for 3D/oblique view or wants an angled preview."},
        {"name": "pitch", "type": "number", "required": False, "default": 60,
         "description": "Camera pitch when enter_3d is true."},
        {"name": "bearing", "type": "number", "required": False, "default": -25,
         "description": "Camera bearing when enter_3d is true."},
        {"name": "zoom", "type": "number", "required": False,
         "description": "Optional zoom when entering 3D view."},
    ],
    returns="dict with keys: success, layer_id, height_field, extrusion, camera",
    examples=[
        "Extrude campus buildings by height and switch to 3D view",
        "拉伸建筑图层，height 字段作为高度，并进入三维视角",
    ],
    tags=["map", "style", "3d", "extrusion", "building", "拉伸"],
    needs_context=True,
)
def set_extrusion_style(
    ctx: ToolContext,
    layer_id: str,
    height_field: str,
    height_multiplier: float = 1,
    base_field: Optional[str] = None,
    color: Optional[str] = None,
    opacity: Optional[float] = None,
    enter_3d: bool = False,
    pitch: Optional[float] = None,
    bearing: Optional[float] = None,
    zoom: Optional[float] = None,
) -> dict:
    payload: dict[str, Any] = {
        "layer_id": layer_id,
        "renderer": "extrusion",
        "extrusion": {
            "heightField": height_field,
            "heightMultiplier": float(height_multiplier),
        },
    }
    if base_field:
        payload["extrusion"]["baseField"] = base_field

    renderer_result = run_async_from_sync(ctx.request("rpc.ui.map.set_layer_renderer", payload))

    style_result: dict[str, Any] | None = None
    paint: dict[str, Any] = {}
    if color is not None:
        paint["fill-color"] = color
    if opacity is not None:
        paint["fill-opacity"] = float(opacity)
    if paint:
        style_result = run_async_from_sync(ctx.request(
            "rpc.ui.map.set_layer_style",
            {"layer_id": layer_id, "style": {"type": "fill", "paint": paint}},
        ))

    camera_result: dict[str, Any] | None = None
    if enter_3d:
        camera_result = _set_map_camera(
            ctx,
            pitch=60.0 if pitch is None else pitch,
            bearing=-25.0 if bearing is None else bearing,
            zoom=zoom,
            duration=800.0,
        )

    return {
        "success": True,
        "layer_id": layer_id,
        "height_field": height_field,
        "height_multiplier": float(height_multiplier),
        "extrusion": payload["extrusion"],
        "renderer": renderer_result,
        "style": style_result,
        "camera": camera_result,
    }


@tool(
    name="set_layer_visual_variables",
    display_name="Set Layer Visual Variables",
    description=(
        "Overlay field-driven size and/or opacity on an existing vector layer renderer. "
        "Use after set_categorized_style or set_graduated_style when color plus size/opacity are both needed."
    ),
    category="visualization",
    params=[
        {"name": "layer_id", "type": "string", "required": True,
         "description": "The layer id to style."},
        {"name": "size_field", "type": "string", "required": False,
         "description": "Numeric field mapped to point radius, line width, or polygon border width."},
        {"name": "size_method", "type": "string", "required": False, "default": "quantile",
         "description": "Classification method for size: quantile, equal-interval, jenks, manual."},
        {"name": "size_classes", "type": "number", "required": False, "default": 5,
         "description": "Number of size classes."},
        {"name": "size_range", "type": "array", "required": False,
         "description": "Output size range, e.g. [3, 16] pixels."},
        {"name": "size_values", "type": "array", "required": False,
         "description": "Explicit output size values per class."},
        {"name": "size_breaks", "type": "array", "required": False,
         "description": "Manual numeric breaks for size classes."},
        {"name": "opacity_field", "type": "string", "required": False,
         "description": "Numeric field mapped to feature opacity."},
        {"name": "opacity_method", "type": "string", "required": False, "default": "quantile",
         "description": "Classification method for opacity: quantile, equal-interval, jenks, manual."},
        {"name": "opacity_classes", "type": "number", "required": False, "default": 5,
         "description": "Number of opacity classes."},
        {"name": "opacity_range", "type": "array", "required": False,
         "description": "Output opacity range, e.g. [0.25, 0.9]."},
        {"name": "opacity_values", "type": "array", "required": False,
         "description": "Explicit output opacity values per class."},
        {"name": "opacity_breaks", "type": "array", "required": False,
         "description": "Manual numeric breaks for opacity classes."},
        {"name": "sort_field", "type": "string", "required": False,
         "description": "Numeric field controlling feature draw order inside the layer."},
        {"name": "sort_order", "type": "string", "required": False, "default": "descending",
         "description": "Feature draw order: 'descending' draws higher values on top; 'ascending' draws lower values on top."},
        {"name": "clear_size", "type": "boolean", "required": False,
         "description": "Clear existing size visual variable."},
        {"name": "clear_opacity", "type": "boolean", "required": False,
         "description": "Clear existing opacity visual variable."},
        {"name": "clear_sort", "type": "boolean", "required": False,
         "description": "Clear existing feature draw order variable."},
    ],
    returns="dict with keys: success, layer_id, size_variable, opacity_variable, sort_variable",
    examples=[
        "Color POIs by type, then set point size by comment_count and opacity by rating",
        "Make road line width follow traffic volume",
    ],
    tags=["map", "style", "visual-variable", "symbol"],
    needs_context=True,
)
def set_layer_visual_variables(
    ctx: ToolContext,
    layer_id: str,
    size_field: Optional[str] = None,
    size_method: str = "quantile",
    size_classes: int = 5,
    size_range: Any = None,
    size_values: Any = None,
    size_breaks: Any = None,
    opacity_field: Optional[str] = None,
    opacity_method: str = "quantile",
    opacity_classes: int = 5,
    opacity_range: Any = None,
    opacity_values: Any = None,
    opacity_breaks: Any = None,
    sort_field: Optional[str] = None,
    sort_order: str = "descending",
    clear_size: bool = False,
    clear_opacity: bool = False,
    clear_sort: bool = False,
) -> dict:
    payload: dict[str, Any] = {"layer_id": layer_id}
    if clear_size:
        payload["size_variable"] = None
    elif size_field:
        payload["size_variable"] = _visual_variable_payload(
            field=size_field,
            method=size_method,
            classes=size_classes,
            value_range=size_range,
            values=size_values,
            breaks=size_breaks,
        )
    if clear_opacity:
        payload["opacity_variable"] = None
    elif opacity_field:
        payload["opacity_variable"] = _visual_variable_payload(
            field=opacity_field,
            method=opacity_method,
            classes=opacity_classes,
            value_range=opacity_range,
            values=opacity_values,
            breaks=opacity_breaks,
        )
    if clear_sort:
        payload["sort_variable"] = None
    elif sort_field:
        normalized_order = str(sort_order or "descending").replace("_", "-").lower()
        if normalized_order in {"desc", "high", "higher", "high-on-top", "高值在上"}:
            normalized_order = "descending"
        elif normalized_order in {"asc", "low", "lower", "low-on-top", "低值在上"}:
            normalized_order = "ascending"
        if normalized_order not in {"ascending", "descending"}:
            raise ValueError("sort_order must be 'ascending' or 'descending'")
        payload["sort_variable"] = {"field": sort_field, "order": normalized_order}
    if len(payload) == 1:
        raise ValueError("Provide size_field, opacity_field, sort_field, clear_size, clear_opacity, or clear_sort")
    result = run_async_from_sync(ctx.request("rpc.ui.map.update_visual_variables", payload))
    return {"success": True, "layer_id": layer_id, **(result or {})}


# ──────────────────────────────────────────────────────────────────────
# semantic layer operations
# ──────────────────────────────────────────────────────────────────────

@tool(
    name="set_layer_filter",
    display_name="Set Layer Display Filter",
    description="Apply or clear an attribute display filter on a map layer without deleting data.",
    category="visualization",
    params=[
        {"name": "layer_id", "type": "string", "required": True, "description": "Layer id."},
        {"name": "attribute_filter", "type": "array", "required": False,
         "description": "List of filters: [{'field':'rating','op':'>=','value':4.5}]. Pass null/omit to clear."},
    ],
    returns="dict with keys: success, layer_id, filter",
    examples=["Only show POIs with rating >= 4.5"],
    tags=["map", "style", "filter", "layer"],
    needs_context=True,
)
def set_layer_filter(ctx: ToolContext, layer_id: str, attribute_filter: Any = None) -> dict:
    payload = {"layer_id": layer_id, "filter": _filter_payload(attribute_filter)}
    _map_command(ctx, "rpc.ui.map.set_layer_filter", payload)
    return {"success": True, **payload}


@tool(
    name="set_layer_label",
    display_name="Set Layer Labels",
    description="Show, update, or hide labels for a vector layer while preserving its existing renderer.",
    category="visualization",
    params=[
        {"name": "layer_id", "type": "string", "required": True, "description": "Layer id."},
        {"name": "field", "type": "string", "required": False, "description": "Property field used as label text."},
        {"name": "visible", "type": "boolean", "required": False, "description": "False hides labels."},
        {"name": "font_size", "type": "number", "required": False, "description": "Label font size in pixels."},
        {"name": "color", "type": "string", "required": False, "description": "Label text color."},
        {"name": "halo_color", "type": "string", "required": False, "description": "Text halo color."},
        {"name": "halo_width", "type": "number", "required": False, "description": "Text halo width."},
    ],
    returns="dict with keys: success, layer_id",
    examples=["Label the district layer by NAME"],
    tags=["map", "label", "symbol", "style"],
    needs_context=True,
)
def set_layer_label(
    ctx: ToolContext,
    layer_id: str,
    field: Optional[str] = None,
    visible: Optional[bool] = None,
    font_size: Optional[float] = None,
    color: Optional[str] = None,
    halo_color: Optional[str] = None,
    halo_width: Optional[float] = None,
) -> dict:
    payload = {
        "layer_id": layer_id,
        "field": field,
        "visible": visible,
        "font_size": font_size,
        "color": color,
        "halo_color": halo_color,
        "halo_width": halo_width,
    }
    payload = {k: v for k, v in payload.items() if v is not None}
    _map_command(ctx, "rpc.ui.map.set_layer_label", payload)
    return {"success": True, "layer_id": layer_id}


@tool(
    name="highlight_features",
    display_name="Highlight Features",
    description=(
        "Create or replace a separate highlight overlay layer from features "
        "matching an attribute filter. This does not mutate the source layer style."
    ),
    category="visualization",
    params=[
        {"name": "layer_id", "type": "string", "required": True, "description": "Source layer id."},
        {"name": "attribute_filter", "type": "array", "required": False,
         "description": "List of filters: [{'field':'type','op':'=','value':'Cafe'}]."},
        {"name": "name", "type": "string", "required": False, "description": "Highlight layer display name."},
        {"name": "color", "type": "string", "required": False, "description": "Highlight color."},
        {"name": "opacity", "type": "number", "required": False, "description": "Highlight opacity."},
        {"name": "point_size", "type": "number", "required": False, "description": "Point highlight radius."},
    ],
    returns="dict with source layer id, highlight_layer_id, feature_count",
    examples=["Highlight beverage shops with rating >= 4.8"],
    tags=["map", "highlight", "filter", "selection"],
    needs_context=True,
)
def highlight_features(
    ctx: ToolContext,
    layer_id: str,
    attribute_filter: Any = None,
    name: Optional[str] = None,
    color: Optional[str] = None,
    opacity: Optional[float] = None,
    point_size: Optional[float] = None,
) -> dict:
    style = _style_payload(color=color, opacity=opacity, point_size=point_size)
    payload: dict = {
        "layer_id": layer_id,
        "filter": _filter_payload(attribute_filter),
    }
    if name is not None:
        payload["name"] = name
    if style is not None:
        payload["style"] = style
    return run_async_from_sync(ctx.request("rpc.ui.map.highlight_features", payload))


@tool(
    name="set_layer_order",
    display_name="Set Layer Order",
    description="Move a layer to top/bottom or above/below another layer.",
    category="visualization",
    params=[
        {"name": "layer_id", "type": "string", "required": True, "description": "Layer id to move."},
        {"name": "position", "type": "string", "required": True, "description": "top, bottom, above, or below."},
        {"name": "target_layer_id", "type": "string", "required": False, "description": "Target layer for above/below."},
    ],
    returns="dict with layer_id and new index",
    examples=["Move labels above roads", "Send basemap overlay to bottom"],
    tags=["map", "layer", "order"],
    needs_context=True,
)
def set_layer_order(
    ctx: ToolContext,
    layer_id: str,
    position: str,
    target_layer_id: Optional[str] = None,
) -> dict:
    payload = {"layer_id": layer_id, "position": position}
    if target_layer_id is not None:
        payload["target_layer_id"] = target_layer_id
    return run_async_from_sync(ctx.request("rpc.ui.map.set_layer_order", payload))


@tool(
    name="update_legend_spec",
    display_name="Update Layer Legend",
    description="Set stable legend metadata for a layer: title, labels, order, visibility.",
    category="visualization",
    params=[
        {"name": "layer_id", "type": "string", "required": True, "description": "Layer id."},
        {"name": "title", "type": "string", "required": False, "description": "Legend title."},
        {"name": "labels", "type": "object", "required": False, "description": "Legend label overrides."},
        {"name": "order", "type": "array", "required": False, "description": "Legend item order."},
        {"name": "visible", "type": "boolean", "required": False, "description": "Whether this layer appears in legends."},
    ],
    returns="dict with updated legend spec",
    examples=["Rename legend category labels for land use"],
    tags=["map", "legend", "style"],
    needs_context=True,
)
def update_legend_spec(
    ctx: ToolContext,
    layer_id: str,
    title: Optional[str] = None,
    labels: Any = None,
    order: Any = None,
    visible: Optional[bool] = None,
) -> dict:
    legend = {
        "title": title,
        "labels": _coerce_string_map(labels) if labels is not None else None,
        "order": _coerce_string_list(order) if order is not None else None,
        "visible": visible,
    }
    legend = {k: v for k, v in legend.items() if v is not None}
    return run_async_from_sync(ctx.request("rpc.ui.map.update_legend_spec", {"layer_id": layer_id, "legend": legend}))


# ──────────────────────────────────────────────────────────────────────
# add_raster
# ──────────────────────────────────────────────────────────────────────
@tool(
    name="add_raster",
    display_name="Add Raster Layer",
    description=(
        "Add a raster layer to the map. Use render_mode='tiles' for large "
        "rasters or non-trivial CRS because the backend reads windowed XYZ "
        "tiles with rasterio. Use frontend for small GeoTIFFs when direct "
        "browser rendering is enough. Returns a dict with layer_id."
    ),
    category="visualization",
    params=[
        {"name": "path", "type": "string", "required": False,
         "description": "Path to a GeoTIFF (.tif/.tiff) file on disk. Preferred parameter."},
        {"name": "raster_path", "type": "string", "required": False,
         "description": "Alias for path. Use only if you naturally refer to the file as raster_path."},
        {"name": "file_path", "type": "string", "required": False,
         "description": "Alias for path."},
        {"name": "name", "type": "string", "required": False,
         "description": "Display name shown in the layer panel. Defaults to file stem."},
        {"name": "opacity", "type": "number", "required": False,
         "description": "Layer opacity 0.0-1.0. Default 1.0."},
        {"name": "render_mode", "type": "string", "required": False,
         "description": "auto (default), frontend, backend, or tiles. tiles is best for large/multi-format rasters; frontend uses geotiff.js for small GeoTIFFs; backend renders one preview PNG."},
        {"name": "ramp", "type": "string", "required": False,
         "description": "Color ramp for single-band raster display, e.g. viridis, magma, plasma, inferno, turbo, gray, terrain, spectral."},
        {"name": "band", "type": "number", "required": False,
         "description": "1-based band index for single-band rendering."},
        {"name": "stops", "type": "array", "required": False,
         "description": "Custom color/alpha stops. For agent calls, value is a source pixel value by default, e.g. band_stats p2/mean/p98. Use stops_unit='normalized' for 0-1 stops."},
        {"name": "stops_unit", "type": "string", "required": False,
         "description": "Value coordinate system for custom stops: 'source' (default for agent/tool calls) or 'normalized' (0-1 UI color-ramp positions)."},
        {"name": "min", "type": "number", "required": False,
         "description": "Stretch minimum in source values."},
        {"name": "max", "type": "number", "required": False,
         "description": "Stretch maximum in source values."},
        {"name": "reverse", "type": "boolean", "required": False,
         "description": "Reverse the selected color ramp."},
    ],
    returns=(
        "dict with keys: layer_id (str), path (str), name (str). "
        "Full metadata (bbox, width, height, crs) is available after "
        "the frontend finishes parsing the TIFF."
    ),
    examples=[
        "Add the DEM raster to the map",
        "Load the NDVI.tif file",
    ],
    tags=["map", "raster", "visualization", "geotiff"],
    needs_context=True,
)
def add_raster(
    ctx: ToolContext,
    path: Optional[str] = None,
    raster_path: Optional[str] = None,
    file_path: Optional[str] = None,
    name: Optional[str] = None,
    opacity: Optional[float] = None,
    render_mode: Optional[str] = None,
    ramp: Optional[str] = None,
    band: Optional[int] = None,
    stops: Any = None,
    stops_unit: Optional[str] = None,
    min: Optional[float] = None,  # noqa: A002 - tool parameter name
    max: Optional[float] = None,  # noqa: A002 - tool parameter name
    reverse: Optional[bool] = None,
) -> dict:
    path = path or raster_path or file_path
    if not path:
        raise ValueError("add_raster requires path, raster_path, or file_path")
    path = _resolve_workspace_path(ctx, path)
    p = Path(path)
    if not p.exists():
        raise FileNotFoundError(f"Raster file not found: {path}")
    if not name:
        name = p.stem

    mode = (render_mode or "auto").strip().lower()
    if mode not in {"auto", "frontend", "backend", "tiles"}:
        raise ValueError("add_raster render_mode must be one of: auto, frontend, backend, tiles")

    if mode == "backend":
        return _add_raster_backend_preview(
            ctx,
            path=str(p.resolve()),
            name=name,
            opacity=opacity,
            ramp=ramp,
            band=band,
            stops=stops,
            stops_unit=stops_unit,
            min=min,
            max=max,
            reverse=reverse,
        )

    # 内容无关的唯一 id，避免同名栅格多次加载互相覆盖。
    layer_id = f"raster_{uuid4().hex}"

    payload: dict = {
        "path": str(p.resolve()),
        "name": name,
        "layer_id": layer_id,
        "render_mode": mode,
    }
    if opacity is not None:
        payload["opacity"] = float(opacity)
    if ramp or band is not None or stops is not None or min is not None or max is not None or reverse is not None:
        payload["raster"] = {
            **({"ramp": ramp} if ramp else {}),
            **({"band": int(band)} if band is not None else {}),
            **({"opacity": float(opacity)} if opacity is not None else {}),
            **({"stops": _coerce_jsonish(stops)} if stops is not None else {}),
            **({"stopsUnit": _normalize_raster_stops_unit(stops_unit)} if stops is not None else {}),
            **({"min": float(min)} if min is not None else {}),
            **({"max": float(max)} if max is not None else {}),
            **({"reverse": bool(reverse)} if reverse is not None else {}),
        }

    result = run_async_from_sync(ctx.request("rpc.ui.map.add_raster_from_file", payload))
    if not isinstance(result, dict):
        result = {}

    return {
        "layer_id": result.get("layer_id", layer_id),
        "path": str(p.resolve()),
        "name": result.get("name", name),
        "bbox": result.get("bbox"),
        "width": result.get("width"),
        "height": result.get("height"),
        "band_count": result.get("band_count"),
        "crs": result.get("crs"),
        "nodata": result.get("nodata"),
        "band_stats": result.get("band_stats"),
        "render_mode": result.get("render_mode", "frontend"),
        "raster_id": result.get("raster_id"),
        "raster_style": result.get("raster_style"),
        "rerenderable": result.get("rerenderable"),
    }


def _raster_cache_dir(ctx: ToolContext) -> str:
    workspace = ctx.meta.get("workspace_path") if isinstance(ctx.meta, dict) else None
    base = Path(str(workspace)).expanduser() if workspace else Path.cwd()
    out = base / ".opengis" / "raster-cache"
    out.mkdir(parents=True, exist_ok=True)
    return str(out)


def _normalize_raster_stops_unit(value: Optional[str]) -> str:
    unit = str(value or "source").strip().lower().replace("-", "_")
    if unit in {"source", "data", "pixel", "pixel_value", "raw"}:
        return "source"
    if unit in {"normalized", "normalised", "normalize", "normalise", "0_1", "zero_one"}:
        return "normalized"
    raise ValueError("stops_unit must be 'source' or 'normalized'")


def _raster_style_payload(
    *,
    opacity: Optional[float] = None,
    ramp: Optional[str] = None,
    band: Optional[int] = None,
    stops: Any = None,
    stops_unit: Optional[str] = None,
    min: Optional[float] = None,
    max: Optional[float] = None,
    reverse: Optional[bool] = None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "band": int(band or 1),
        "ramp": ramp or "viridis",
        "opacity": 1.0 if opacity is None else float(opacity),
        "mode": "singleband",
    }
    if stops is not None:
        payload["stops"] = _coerce_jsonish(stops)
        payload["stopsUnit"] = _normalize_raster_stops_unit(stops_unit)
        payload["ramp"] = "custom"
    if min is not None:
        payload["min"] = float(min)
    if max is not None:
        payload["max"] = float(max)
    if reverse is not None:
        payload["reverse"] = bool(reverse)
    return payload


def _add_raster_backend_preview(
    ctx: ToolContext,
    *,
    path: str,
    name: str,
    opacity: Optional[float] = None,
    ramp: Optional[str] = None,
    band: Optional[int] = None,
    stops: Any = None,
    stops_unit: Optional[str] = None,
    min: Optional[float] = None,
    max: Optional[float] = None,
    reverse: Optional[bool] = None,
) -> dict:
    from opengis_backend.integrations.gis.raster_service import render_raster_preview

    preview = render_raster_preview(
        path,
        output_dir=_raster_cache_dir(ctx),
        band=int(band or 1),
        ramp=ramp or "viridis",
        stops=_coerce_jsonish(stops) if stops is not None else None,
        stops_unit=_normalize_raster_stops_unit(stops_unit) if stops is not None else None,
        min_value=min,
        max_value=max,
        opacity=1.0,
        reverse=bool(reverse) if reverse is not None else False,
    )
    raster_style = _raster_style_payload(opacity=opacity, ramp=ramp, band=band, stops=stops, stops_unit=stops_unit, min=min, max=max, reverse=reverse)
    result = run_async_from_sync(ctx.request("rpc.ui.map.add_image_overlay", {
        "path": preview.image_path,
        "name": name,
        "bbox": list(preview.bbox),
        "opacity": 1.0 if opacity is None else float(opacity),
        "raster_source_path": path,
        "raster_info": preview.info.to_dict(),
        "raster_style": raster_style,
    }))
    if not isinstance(result, dict):
        result = {}
    return {
        "layer_id": result.get("layer_id"),
        "path": path,
        "preview_path": preview.image_path,
        "name": result.get("name", name),
        "bbox": list(preview.bbox),
        "width": preview.info.width,
        "height": preview.info.height,
        "band_count": preview.info.band_count,
        "crs": preview.info.crs,
        "nodata": preview.info.nodata,
        "band_stats": preview.info.band_stats,
        "driver": preview.info.driver,
        "render_mode": "backend",
        "raster_style": raster_style,
        "rerenderable": False,
    }


@tool(
    name="get_raster_info",
    display_name="Get Raster Info",
    description=(
        "Inspect a raster layer already on the map, or inspect a raster file path "
        "with backend rasterio. Use this before choosing bands, color ramps, or "
        "stretch ranges."
    ),
    category="visualization",
    params=[
        {"name": "layer_id", "type": "string", "required": False,
         "description": "Existing raster layer id on the map."},
        {"name": "path", "type": "string", "required": False,
         "description": "Raster file path to inspect with backend rasterio."},
    ],
    returns="dict with bbox, crs, width, height, band_count, band_stats, raster_style.",
    examples=["Inspect this TIFF's band statistics", "查看 raster 图层的数据特征"],
    tags=["map", "raster", "metadata", "statistics"],
    needs_context=True,
)
def get_raster_info(
    ctx: ToolContext,
    layer_id: Optional[str] = None,
    path: Optional[str] = None,
) -> dict:
    if layer_id:
        return run_async_from_sync(ctx.request("rpc.ui.map.get_raster_info", {"layer_id": layer_id}))
    if not path:
        raise ValueError("get_raster_info requires either layer_id or path")
    resolved = _resolve_workspace_path(ctx, path)
    from opengis_backend.integrations.gis.raster_service import inspect_raster

    return inspect_raster(resolved).to_dict()


@tool(
    name="set_raster_style",
    display_name="Set Raster Style",
    description=(
        "Update a raster layer's color ramp / stretch / opacity. For frontend "
        "GeoTIFF layers this re-renders the raster in place. Supports named ramps "
        "or custom stops with per-stop opacity."
    ),
    category="visualization",
    params=[
        {"name": "layer_id", "type": "string", "required": True,
         "description": "Raster layer id."},
        {"name": "ramp", "type": "string", "required": False,
         "description": "Named ramp: viridis, magma, plasma, inferno, turbo, gray, terrain, spectral."},
        {"name": "stops", "type": "array", "required": False,
         "description": "Custom stops. For agent calls, value is a source pixel value by default, e.g. values from band_stats. Use stops_unit='normalized' for 0-1 stops."},
        {"name": "stops_unit", "type": "string", "required": False,
         "description": "Value coordinate system for custom stops: 'source' (default for agent/tool calls) or 'normalized' (0-1 UI color-ramp positions)."},
        {"name": "band", "type": "number", "required": False,
         "description": "1-based band index."},
        {"name": "min", "type": "number", "required": False,
         "description": "Stretch minimum in source values."},
        {"name": "max", "type": "number", "required": False,
         "description": "Stretch maximum in source values."},
        {"name": "opacity", "type": "number", "required": False,
         "description": "Overall opacity 0-1."},
        {"name": "reverse", "type": "boolean", "required": False,
         "description": "Reverse color ramp."},
        {"name": "mode", "type": "string", "required": False,
         "description": "auto, singleband, or rgb."},
    ],
    returns="dict with updated raster_style and raster metadata.",
    examples=["Set DEM raster to terrain ramp with 70% opacity", "Use blue transparent to red opaque custom raster stops"],
    tags=["map", "raster", "style", "color-ramp", "opacity"],
    needs_context=True,
)
def set_raster_style(
    ctx: ToolContext,
    layer_id: str,
    ramp: Optional[str] = None,
    stops: Any = None,
    stops_unit: Optional[str] = None,
    band: Optional[int] = None,
    min: Optional[float] = None,  # noqa: A002 - tool parameter name
    max: Optional[float] = None,  # noqa: A002 - tool parameter name
    opacity: Optional[float] = None,
    reverse: Optional[bool] = None,
    mode: Optional[str] = None,
) -> dict:
    raster: dict[str, Any] = {}
    if ramp is not None:
        raster["ramp"] = ramp
    if stops is not None:
        raster["stops"] = _coerce_jsonish(stops)
        raster["stopsUnit"] = _normalize_raster_stops_unit(stops_unit)
    if band is not None:
        raster["band"] = int(band)
    if min is not None:
        raster["min"] = float(min)
    if max is not None:
        raster["max"] = float(max)
    if opacity is not None:
        raster["opacity"] = float(opacity)
    if reverse is not None:
        raster["reverse"] = bool(reverse)
    if mode is not None:
        raster["mode"] = mode
    if not raster:
        raise ValueError("set_raster_style requires at least one style option")
    return run_async_from_sync(ctx.request("rpc.ui.map.set_raster_style", {
        "layer_id": layer_id,
        "raster": raster,
    }))
