"""Project-scoped storage and revision publishing for map exports."""

from __future__ import annotations

import json
import re
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

from matplotlib.backends.backend_pdf import PdfPages

from .layout import LayoutError, compose_map, plan_layout


def identifier(value: str | None) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[a-f0-9]{32}", value):
        raise LayoutError("INVALID_REFERENCE", "Use an ID returned by a cartography tool")
    return value


def scoped(root: Path, *parts: str) -> Path:
    path = root.joinpath(*parts)
    if path.resolve() != path:
        raise LayoutError("INVALID_REFERENCE", "Cartography storage cannot follow symbolic links")
    return path


def capture_root(workspace: Path) -> Path:
    return scoped(workspace, ".opengis", "cartography", "captures")


def read_capture(workspace: Path, capture_id: str) -> tuple[Path, dict]:
    root = scoped(capture_root(workspace), identifier(capture_id))
    try:
        metadata = json.loads(scoped(root, "map.metadata.json").read_text(encoding="utf-8"))
        return scoped(root, "map.png"), metadata
    except FileNotFoundError as exc:
        raise LayoutError("SOURCE_UNAVAILABLE", "Capture is missing from this project") from exc


def _revision_root(workspace: Path, layout_id: str) -> Path:
    return scoped(workspace, "exports", "cartography", identifier(layout_id))


def _latest(root: Path) -> int:
    if not root.is_dir():
        return 0
    return max((int(path.name) for path in root.iterdir()
                if path.name.isdecimal() and path.is_dir()), default=0)


def read_layout(workspace: Path, layout_id: str, revision: int | None = None) -> dict:
    root = _revision_root(workspace, layout_id)
    try:
        version = _latest(root) if revision is None else revision
        folder = scoped(root, f"{version:04d}")
        return json.loads(scoped(folder, "layout.json").read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise LayoutError("INVALID_REFERENCE", "Layout revision was not found") from exc


def plan_for(settings: dict):
    return plan_layout(**{key: settings[key] for key in ("paper", "orientation", "dpi", "template")
                          if key in settings})


def describe_plan(settings: dict) -> dict:
    plan = plan_for(settings)
    return {"page_mm": plan.page_mm, "frame_mm": plan.frame_mm, "capture_px": plan.capture_px,
            "inset_mm": plan.inset_mm, "inset_px": plan.inset_px}


_SETTINGS = {
    "paper", "orientation", "dpi", "template", "capture_id", "inset_capture_id",
    "title", "source", "legend", "north_arrow", "scale_bar", "formats", "format",
    "legend_position", "north_arrow_style", "legend_font_size", "title_font_size",
}


def _validate_settings(settings: dict) -> dict:
    if not isinstance(settings, dict):
        raise LayoutError("INVALID_LAYOUT", "Layout settings must be an object")
    if unknown := set(settings) - _SETTINGS:
        raise LayoutError("INVALID_LAYOUT", f"Unsupported settings: {', '.join(sorted(unknown))}")
    settings = settings.copy()
    if "format" in settings:
        output_format = settings.pop("format")
        if "formats" in settings and settings["formats"] != [output_format]:
            raise LayoutError("INVALID_LAYOUT", "Use formats or format with consistent values")
        settings["formats"] = [output_format]
    for key, minimum, maximum in (("legend_font_size", 6, 12), ("title_font_size", 8, 32)):
        if key in settings and (type(settings[key]) not in (int, float)
                                or not minimum <= settings[key] <= maximum):
            raise LayoutError("INVALID_LAYOUT", f"{key} must be between {minimum} and {maximum} points")
    for key in ("title", "source"):
        if key in settings and (not isinstance(settings[key], str) or len(settings[key]) > 1000):
            raise LayoutError("INVALID_LAYOUT", f"{key} must be text up to 1000 characters")
    for key in ("legend", "north_arrow", "scale_bar"):
        if key in settings and type(settings[key]) is not bool:
            raise LayoutError("INVALID_LAYOUT", f"{key} must be a boolean")
    if "formats" in settings and (not isinstance(settings["formats"], list)
                                  or not settings["formats"]
                                  or any(item not in ("png", "pdf") for item in settings["formats"])):
        raise LayoutError("INVALID_LAYOUT", "Choose PNG, PDF or both")
    for key in ("paper", "orientation", "template", "legend_position", "north_arrow_style"):
        if key in settings and not isinstance(settings[key], str):
            raise LayoutError("INVALID_LAYOUT", f"{key} must be text")
    return settings


def require_running(cancel_event=None) -> None:
    if cancel_event is not None and cancel_event.is_set():
        raise LayoutError("CANCELLED", "Map export was cancelled")


def _font() -> Path | None:
    # The application can install a shared CJK font later. Use the system font on macOS.
    mac = Path("/System/Library/Fonts/Hiragino Sans GB.ttc")
    return mac if mac.is_file() else None


def _render(workspace: Path, settings: dict, stage: Path, book: PdfPages | None = None):
    plan = plan_for(settings)
    path, metadata = read_capture(workspace, settings.get("capture_id"))
    inset_id = settings.get("inset_capture_id")
    inset = read_capture(workspace, inset_id) if inset_id else None
    return compose_map(
        path, metadata, plan, stage, inset=inset, pdf_book=book, font_path=_font(),
        **{key: settings[key] for key in ("title", "source", "formats", "legend", "north_arrow", "scale_bar",
                                           "legend_position", "north_arrow_style", "legend_font_size", "title_font_size")
           if key in settings},
    )


def write_layout(workspace: Path, settings: dict, layout_id: str | None = None,
                 revision: int | None = None, cancel_event=None) -> dict:
    require_running(cancel_event)
    patch = _validate_settings(settings)
    if layout_id is None:
        layout_id = uuid4().hex
        previous = 0
        effective = patch
    else:
        root = _revision_root(workspace, layout_id)
        previous = _latest(root)
        if previous == 0 or revision != previous:
            raise LayoutError("STALE_REVISION", f"Use the current revision ({previous}) before updating")
        effective = read_layout(workspace, layout_id, previous)["settings"] | patch

    root = _revision_root(workspace, layout_id)
    root.mkdir(parents=True, exist_ok=True)
    new_revision = previous + 1
    output = scoped(root, f"{new_revision:04d}")
    with TemporaryDirectory(prefix=".render-", dir=root) as tmp:
        stage = Path(tmp)
        result = _render(workspace, effective, stage)
        record = {
            "schema_version": 1, "template_version": 1, "layout_id": layout_id, "revision": new_revision,
            "settings": effective, "geometry": describe_plan(effective),
            "outputs": {kind: str((output / file.name).relative_to(workspace))
                        for kind, file in result["outputs"].items()},
            "preview_path": str((output / result["preview"].name).relative_to(workspace)),
            "warnings": result["warnings"],
        }
        (stage / "layout.json").write_text(json.dumps(record, ensure_ascii=False, indent=2), encoding="utf-8")
        require_running(cancel_event)
        try:
            stage.rename(output)
        except OSError as exc:
            if output.exists():
                raise LayoutError("STALE_REVISION", f"Revision {new_revision} has already been published") from exc
            raise
    return record


def legacy_layout_report(workspace: Path) -> dict:
    path = scoped(workspace, ".opengis", "layout-composer.json")
    if not path.is_file():
        return {"found": False}
    raw = json.loads(path.read_text(encoding="utf-8"))
    layout = raw.get("layout", raw)
    return {
        "found": True, "path": str(path.relative_to(workspace)), "page": layout.get("page"),
        "elements": [{"id": element.get("id"), "type": element.get("type"),
                      "migration": "recapture" if element.get("type") == "map-frame" else "recreate"}
                     for element in layout.get("elements", [])][:100],
    }


def map_series(workspace: Path, settings: dict, pages: list[dict], cancel_event=None) -> dict:
    settings = _validate_settings(settings)
    if not isinstance(pages, list) or not 1 <= len(pages) <= 12:
        raise LayoutError("INVALID_LAYOUT", "A map series requires 1 to 12 pages per call")
    if any(not isinstance(page, dict) or set(page) - {"capture_id", "inset_capture_id", "title", "source"} for page in pages):
        raise LayoutError("INVALID_LAYOUT", "Series pages can override capture IDs, title and source")
    root = scoped(workspace, "exports", "cartography")
    root.mkdir(parents=True, exist_ok=True)
    output = scoped(root, uuid4().hex)
    symbols = {}
    for i, page in enumerate(pages, 1):
        effective = _validate_settings(settings | page)
        _, meta = read_capture(workspace, effective.get("capture_id"))
        for layer in meta["layers"]:
            legend = layer.get("legend")
            if legend and legend.get("ramp") and not legend["ramp"].get("domain"):
                raise LayoutError("INCONSISTENT_LEGEND", f"Page {i} uses a relative aggregation color scale")
            key = layer["id"]
            if key in symbols and symbols[key] != legend:
                raise LayoutError("INCONSISTENT_LEGEND", f"Legend for {layer['name']} changes on page {i}")
            symbols[key] = legend
    with TemporaryDirectory(prefix=".series-", dir=root) as tmp:
        stage = Path(tmp)
        result = None
        with PdfPages(stage / "map-series.pdf") as book:
            for i, page in enumerate(pages, 1):
                require_running(cancel_event)
                try:
                    result = _render(workspace, settings | page | {"formats": ["png"]},
                                     stage / f"{i:04d}", book)
                except LayoutError as exc:
                    raise LayoutError(exc.code, f"Page {i}: {exc}") from exc
        record = {"schema_version": 1, "series_id": output.name, "page_count": len(pages),
                  "settings": settings, "pages": pages,
                  "outputs": {"pdf": str((output / "map-series.pdf").relative_to(workspace))},
                  "preview_path": str((output / "0001" / "preview.png").relative_to(workspace)),
                  "warnings": result["warnings"]}
        (stage / "series.json").write_text(json.dumps(record, ensure_ascii=False, indent=2), encoding="utf-8")
        require_running(cancel_event)
        stage.rename(output)
    return record


def write_geotiff(workspace: Path, capture_id: str, cancel_event=None) -> dict:
    from .georeference import export_geotiff

    require_running(cancel_event)
    path, metadata = read_capture(workspace, capture_id)
    root = scoped(workspace, "exports", "cartography")
    root.mkdir(parents=True, exist_ok=True)
    output = scoped(root, uuid4().hex)
    with TemporaryDirectory(prefix=".geotiff-", dir=root) as tmp:
        stage = Path(tmp)
        export_geotiff(path, metadata, stage / "map.tif")
        require_running(cancel_event)
        stage.rename(output)
    return {"outputs": {"tif": str((output / "map.tif").relative_to(workspace))},
            "warnings": metadata.get("warnings", [])}
