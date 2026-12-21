"""Agent tools for capturing and composing map exports."""

import json
from pathlib import Path
from shutil import rmtree
from uuid import uuid4

from opengis_backend.cartography.layout import LayoutError
from opengis_backend.cartography.project import (
    capture_root, describe_plan, legacy_layout_report, map_series, read_layout, require_running, write_geotiff, write_layout,
)
from opengis_backend.tools.context import ToolContext, run_async_from_sync
from opengis_backend.tools.registry import tool


def _workspace(ctx: ToolContext) -> Path:
    path = ctx.meta.get("workspace_path")
    if not path or not Path(path).is_dir():
        raise LayoutError("WORKSPACE_REQUIRED", "Open a project before using cartography tools")
    return Path(path).resolve()


@tool(
    name="map_capture", display_name="Capture Map for Export", category="visualization", group="map",
    description="Render a high-resolution PNG from the project map without changing user view. "
                "Call map_compose action=plan first to obtain capture_px and optional inset_px. "
                "Use capture_id for map_compose. Optional bounds are [west, south, east, north] in WGS84.",
    params=[
        {"name": "width_px", "type": "number", "required": True, "description": "Capture width from plan."},
        {"name": "height_px", "type": "number", "required": True, "description": "Capture height from plan."},
        {"name": "bounds", "type": "array", "required": False, "description": "WGS84 bounds. Omit for current view."},
        {"name": "extent_layer_id", "type": "string", "required": False, "description": "Frame a layer when bounds are omitted."},
        {"name": "visible_layers", "type": "array", "required": False, "description": "Visible layer IDs. Omit to inherit."},
        {"name": "bearing", "type": "number", "required": False, "description": "Map rotation in degrees."},
        {"name": "pitch", "type": "number", "required": False, "description": "Tilt in degrees. Prefer zero for print maps."},
        {"name": "hide_basemap", "type": "boolean", "required": False, "description": "Omit basemap and keep transparency."},
        {"name": "basemap_id", "type": "string", "required": False,
         "description": "Built-in basemap override for the export only, when requested."},
    ],
    returns="Capture ID, map image and spatial metadata paths, pixel dimensions, and warnings.",
    needs_context=True,
)
def map_capture(ctx: ToolContext, width_px, height_px, bounds=None, visible_layers=None,
                bearing=None, pitch=None, hide_basemap=None, extent_layer_id=None, basemap_id=None) -> dict:
    try:
        cancel_event = ctx.meta.get("operation_cancel_event")
        require_running(cancel_event)
        workspace = _workspace(ctx)
        root = capture_root(workspace)
        root.mkdir(parents=True, exist_ok=True)
        capture_id = uuid4().hex
        stage = root / f".{capture_id}"
        stage.mkdir()
        try:
            args = {key: value for key, value in {
                "width_px": width_px, "height_px": height_px, "bounds": bounds,
                "visible_layers": visible_layers, "bearing": bearing, "pitch": pitch,
                "hide_basemap": hide_basemap, "staging_id": capture_id,
                "extent_layer_id": extent_layer_id, "basemap_id": basemap_id,
            }.items() if value is not None}
            result = run_async_from_sync(ctx.request("rpc.ui.map.capture_for_layout", args))
            if not result.get("success"):
                return result
            metadata = result["metadata"] | {"captureId": capture_id}
            if not (stage / "map.png").is_file():
                raise LayoutError("WRITE_FAILED", "Capture image was not written")
            (stage / "map.metadata.json").write_text(json.dumps(metadata, ensure_ascii=False), encoding="utf-8")
            final = root / capture_id
            require_running(cancel_event)
            stage.rename(final)
            return {"success": True, "capture_id": capture_id,
                    "image_path": str((final / "map.png").relative_to(workspace)),
                    "metadata_path": str((final / "map.metadata.json").relative_to(workspace)),
                    "width_px": metadata["widthPx"], "height_px": metadata["heightPx"],
                    "footprint": metadata["footprint"], "warnings": metadata["warnings"]}
        finally:
            rmtree(stage, ignore_errors=True)
    except LayoutError as exc:
        return {"success": False, "error": exc.code, "message": str(exc)}
    except (OSError, RuntimeError, ValueError) as exc:
        return {"success": False, "error": "CAPTURE_FAILED", "message": str(exc)}


@tool(
    name="map_compose", display_name="Compose Map Layout", category="visualization", group="map",
    description="Plan and publish map layouts. First use action=plan with settings for paper, orientation, "
                "dpi and template (academic, standard, modern, atlas). Capture the requested dimensions. "
                "Use action=export with the same settings plus capture_id and inset_capture_id for atlas. "
                "Optional title, source, formats, legend, north_arrow, scale_bar. Use get or update with "
                "layout_id and revision to reuse a saved capture. Use series with page overrides to make a PDF map book. "
                "Use geotiff with settings.capture_id for a flat north-up frame. Use legacy_report to inspect an old layout. The interface shows the published preview automatically. "
                "Give file references in the answer without embedding the preview again.",
    params=[
        {"name": "action", "type": "enum", "options": ["plan", "export", "get", "update", "series", "geotiff", "legacy_report"],
         "required": True, "description": "Layout operation."},
        {"name": "settings", "type": "object", "required": False,
         "description": "Layout settings or partial patch. Keys: paper, orientation, dpi, template, capture_id, "
                        "inset_capture_id, title, source, formats, legend, north_arrow, scale_bar, "
                        "legend_position (right or bottom-left), north_arrow_style (simple or compass), "
                        "legend_font_size and title_font_size (points)."},
        {"name": "layout_id", "type": "string", "required": False, "description": "Saved layout ID."},
        {"name": "revision", "type": "number", "required": False, "description": "Current revision for update; optional on get."},
        {"name": "pages", "type": "array", "required": False,
         "description": "Series page overrides, each with capture_id and optional inset_capture_id, title, source."},
    ],
    returns="Capture dimensions or saved layout references, warnings, preview and output paths.",
    needs_context=True,
)
def map_compose(ctx: ToolContext, action, settings=None, layout_id=None, revision=None, pages=None) -> dict:
    settings = {} if settings is None else settings
    try:
        if not isinstance(settings, dict):
            raise LayoutError("INVALID_LAYOUT", "settings must be an object")
        if action == "plan":
            return {"success": True, **describe_plan(settings)}
        workspace = _workspace(ctx)
        cancel_event = ctx.meta.get("operation_cancel_event")
        if action == "export":
            result = write_layout(workspace, settings, cancel_event=cancel_event)
        elif action == "update":
            if not layout_id or type(revision) is not int or revision < 1:
                raise LayoutError("INVALID_LAYOUT", "Update requires a layout ID and positive integer revision")
            result = write_layout(workspace, settings, layout_id, revision, cancel_event)
        elif action == "get":
            if revision is not None and (type(revision) is not int or revision < 1):
                raise LayoutError("INVALID_LAYOUT", "Revision must be a positive integer")
            return {"success": True, **read_layout(workspace, layout_id, revision)}
        elif action == "series":
            result = map_series(workspace, settings, pages, cancel_event)
        elif action == "geotiff":
            result = write_geotiff(workspace, settings.get("capture_id"), cancel_event)
        elif action == "legacy_report":
            return {"success": True, **legacy_layout_report(workspace)}
        else:
            raise LayoutError("INVALID_LAYOUT", "Unknown map composition action")
        return {"success": True, "published": True, **result}
    except LayoutError as exc:
        response = {"success": False, "error": exc.code, "message": str(exc)}
        if exc.code == "RECAPTURE_REQUIRED":
            effective = (read_layout(workspace, layout_id, revision)["settings"] | settings
                         if action == "update" else settings)
            response["plan"] = describe_plan(effective)
        return response
    except (OSError, ValueError, KeyError, TypeError) as exc:
        return {"success": False, "error": "COMPOSITION_FAILED", "message": str(exc)}
