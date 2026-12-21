"""query_artifact — bounded, workspace-scoped retrieval of retained tool output (T6)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from opengis_backend.tools.context import ToolContext
from opengis_backend.tools.registry import tool

MAX_LIMIT = 500
DEFAULT_LIMIT = 50


def _artifact_index(workspace: str) -> Path:
    return Path(workspace).expanduser().resolve() / ".opengis" / "artifacts.jsonl"


def _find_artifact(workspace: str, artifact_id: str) -> dict[str, Any] | None:
    from opengis_backend.tools.artifact_access import find_artifact

    return find_artifact(workspace, artifact_id)


def _safe_artifact_path(workspace: str, raw: str) -> Path:
    root = Path(workspace).expanduser().resolve()
    candidate = Path(raw).expanduser()
    if not candidate.is_absolute():
        candidate = root / candidate
    resolved = candidate.resolve(strict=True)
    if resolved != root and root not in resolved.parents:
        raise ValueError("artifact path resolves outside the workspace")
    if not resolved.is_file():
        raise ValueError("artifact path is not a regular file")
    return resolved


def _iter_coords(value: Any):
    if isinstance(value, (list, tuple)):
        if len(value) >= 2 and all(isinstance(v, (int, float)) for v in value[:2]):
            yield float(value[0]), float(value[1])
        for item in value:
            yield from _iter_coords(item)
    elif isinstance(value, dict):
        for item in value.values():
            yield from _iter_coords(item)


def _geom_bbox(geom: Any) -> list[float] | None:
    if not isinstance(geom, dict) or not geom.get("coordinates"):
        return None
    coords = list(_iter_coords(geom.get("coordinates")))
    if not coords:
        return None
    xs = [c[0] for c in coords]
    ys = [c[1] for c in coords]
    return [min(xs), min(ys), max(xs), max(ys)]


def _bbox_intersects(a: list[float], b: list[float]) -> bool:
    return not (a[2] < b[0] or a[0] > b[2] or a[3] < b[1] or a[1] > b[3])


def _validated_bbox(raw: Any) -> list[float] | None:
    if raw is None:
        return None
    if not isinstance(raw, (list, tuple)) or len(raw) != 4:
        raise ValueError("bbox must be [minX, minY, maxX, maxY]")
    values = [float(v) for v in raw]
    if values[0] > values[2] or values[1] > values[3]:
        raise ValueError("bbox minimums must be <= maximums")
    return values




# ── R09: streaming GeoJSON FeatureCollection pagination ─────────────────

_STREAM_CHUNK = 65536


class _NotFeatureCollection(Exception):
    """The JSON file is not a top-level GeoJSON FeatureCollection."""


def _iter_feature_collection_features(path: Path):
    """Yield top-level features of a GeoJSON FeatureCollection without loading the file.

    R09 round-2: a plain substring search for ``"features"`` is wrong when a
    nested member has the same name.  This incremental JSON scanner walks the
    *root object* only, honours string escapes, and requires
    ``"type": "FeatureCollection"`` before streaming the root features array.
    """
    decoder = json.JSONDecoder()
    chunk = _STREAM_CHUNK
    with path.open("r", encoding="utf-8", errors="replace") as fh:
        buf = fh.read(chunk)
        pos = 0
        eof = False

        def fill() -> bool:
            nonlocal buf, eof
            if eof:
                return False
            more = fh.read(chunk)
            if more:
                buf += more
                return True
            eof = True
            return False

        def skip_ws() -> bool:
            nonlocal pos
            while True:
                while pos < len(buf) and buf[pos] in " \t\r\n":
                    pos += 1
                if pos < len(buf):
                    return True
                if not fill():
                    return False

        def decode_value():
            while True:
                try:
                    value, end = decoder.raw_decode(buf, pos)
                except json.JSONDecodeError:
                    if not fill():
                        raise
                    continue
                if end < len(buf) or not fill():
                    return value, end

        def compact() -> None:
            nonlocal buf, pos
            if pos > chunk:
                buf = buf[pos:]
                pos = 0

        if not skip_ws():
            raise _NotFeatureCollection("empty file")
        if buf[pos] != "{":
            raise _NotFeatureCollection("root is not an object")
        pos += 1

        root_type: str | None = None
        saw_features = False
        first = True
        while True:
            if not skip_ws():
                raise ValueError("truncated FeatureCollection")
            if buf[pos] == "}":
                if not saw_features:
                    raise _NotFeatureCollection("no features member")
                pos += 1
                if skip_ws():
                    raise ValueError("unexpected content after FeatureCollection")
                return
            if not first:
                # after a value we must see ',' or '}'
                if buf[pos] == ",":
                    pos += 1
                    if not skip_ws():
                        raise ValueError("truncated FeatureCollection")
                elif buf[pos] != "}":
                    raise _NotFeatureCollection("malformed root object")
            first = False
            try:
                key, pos = decode_value()
            except Exception:
                raise _NotFeatureCollection("malformed root key")
            if not isinstance(key, str):
                raise _NotFeatureCollection("root key is not a string")
            if not skip_ws() or buf[pos] != ":":
                raise _NotFeatureCollection("missing colon")
            pos += 1
            if not skip_ws():
                raise ValueError("truncated FeatureCollection")
            if key == "type":
                if saw_features:
                    raise ValueError("duplicate FeatureCollection type")
                try:
                    value, pos = decode_value()
                except Exception:
                    raise _NotFeatureCollection("malformed type")
                if isinstance(value, str):
                    root_type = value
                compact()
                continue
            if key == "features":
                if saw_features:
                    raise ValueError("duplicate features array")
                if root_type != "FeatureCollection":
                    raise _NotFeatureCollection("root type is not FeatureCollection")
                if buf[pos] != "[":
                    raise _NotFeatureCollection("features is not an array")
                pos += 1
                saw_features = True
                first_feature = True
                while True:
                    if not skip_ws():
                        raise ValueError("truncated features array")
                    if buf[pos] == "]":
                        if not first_feature:
                            raise ValueError("trailing comma in features array")
                        pos += 1
                        break
                    try:
                        value, pos = decode_value()
                    except Exception:
                        raise ValueError("malformed feature in FeatureCollection")
                    yield value
                    first_feature = False
                    compact()
                    if not skip_ws():
                        raise ValueError("truncated features array")
                    if buf[pos] == ",":
                        pos += 1
                        continue
                    if buf[pos] == "]":
                        pos += 1
                        break
                    raise ValueError("malformed features array separator")
                compact()
                continue
            # skip any other root member value
            try:
                _value, pos = decode_value()
            except Exception:
                raise _NotFeatureCollection("malformed member value")
            compact()


def _project_feature(row: Any, fields: list[str] | None) -> Any:
    if not fields:
        return row
    allowed = set(fields)
    if isinstance(row, dict) and isinstance(row.get("properties"), dict):
        return {**row, "properties": {k: v for k, v in row["properties"].items() if k in allowed}}
    if isinstance(row, dict):
        return {k: v for k, v in row.items() if k in allowed}
    return row


def _stream_feature_collection_page(path: Path, artifact_id: str, *, offset: int, limit: int,
                                    bbox_filter: list[float] | None, fields: list[str] | None):
    """Return a query_artifact response for a FeatureCollection, or None to fall back."""
    try:
        iterator = _iter_feature_collection_features(path)
        first = next(iterator)
    except StopIteration:
        # Empty array or genuinely empty FeatureCollection: let the whole-file path
        # confirm it's really a FeatureCollection.
        return None
    except _NotFeatureCollection:
        return None
    except Exception:
        return None

    total = 0
    page: list[Any] = []
    try:
        def _all_features():
            yield first
            yield from iterator

        for feature in _all_features():
            if bbox_filter is not None:
                if not isinstance(feature, dict):
                    continue
                box = _geom_bbox(feature.get("geometry"))
                if box is None or not _bbox_intersects(box, bbox_filter):
                    continue
            if offset <= total < offset + limit:
                page.append(_project_feature(feature, fields))
            total += 1
    except Exception as exc:  # noqa: BLE001
        return {"success": False, "error": "artifact_not_readable", "message": str(exc)}

    if offset > total:
        return {"success": False, "error": "invalid_artifact_query",
                "message": f"offset {offset} is beyond total {total}"}
    return {
        "success": True,
        "artifact_id": artifact_id,
        "kind": "geojson_features",
        "total": total,
        "offset": offset,
        "limit": limit,
        "truncated": offset + len(page) < total,
        "rows": page,
    }


@tool(
    name="query_artifact",
    display_name="Query Artifact",
    description=(
        "Retrieve a bounded slice of a retained artifact (large tool output, JSON/GeoJSON) by "
        "artifact id. Use this instead of re-running an expensive tool when output was truncated. "
        "Supports field whitelist, row offset/limit and a bbox filter for GeoJSON features."
    ),
    category="data",
    params=[
        {"name": "artifact_id", "type": "string", "required": True,
         "description": "Artifact id from a truncated tool output or the artifact index."},
        {"name": "fields", "type": "array", "required": False,
         "description": "Optional property whitelist (for Vector rows)."},
        {"name": "offset", "type": "number", "required": False, "default": 0,
         "description": "Zero-based row/line offset."},
        {"name": "limit", "type": "number", "required": False, "default": DEFAULT_LIMIT,
         "description": f"Maximum rows/lines to return (1..{MAX_LIMIT})."},
        {"name": "bbox", "type": "array", "required": False,
         "description": "[minX, minY, maxX, maxY] filter for GeoJSON features."},
    ],
    returns="dict with artifact_id, kind, total, offset, limit, truncated, rows/preview",
    examples=["query_artifact(artifact_id='a_34', limit=20, fields=['name'])",
              "query_artifact(artifact_id='a_34', bbox=[116.3,39.9,116.5,40.0])"],
    needs_context=True,
    tags=["artifact", "pagination", "bbox", "result", "preview"],
    group="core",
)
def query_artifact(
    ctx: ToolContext,
    artifact_id: str,
    fields: list[str] | None = None,
    offset: int = 0,
    limit: int = DEFAULT_LIMIT,
    bbox: list[float] | None = None,
) -> dict[str, Any]:
    workspace = (getattr(ctx, "meta", None) or {}).get("workspace_path")
    if not workspace:
        return {"success": False, "error": "ARTIFACT_EXPIRED", "message": "no workspace is open"}
    try:
        item = _find_artifact(str(workspace), str(artifact_id))
        if item is None:
            return {
                "success": False,
                "error": "ARTIFACT_EXPIRED",
                "message": f"artifact {artifact_id!r} was not found in this workspace (expired or wrong project)",
            }
        from opengis_backend.tools.artifact_access import artifact_authorized

        if not artifact_authorized(ctx, item):
            return {
                "success": False,
                "error": "ARTIFACT_NOT_AUTHORIZED",
                "message": f"artifact {artifact_id!r} belongs to another conversation",
            }
        raw_path = item.get("path")
        if not isinstance(raw_path, str) or not raw_path:
            return {"success": False, "error": "artifact_not_readable", "message": "artifact has no file path"}
        path = _safe_artifact_path(str(workspace), raw_path)
        limit = int(limit)
        offset = int(offset)
        if limit < 1 or limit > MAX_LIMIT:
            raise ValueError(f"limit must be 1..{MAX_LIMIT}")
        if offset < 0:
            raise ValueError("offset must be >= 0")
        bbox_filter = _validated_bbox(bbox)
    except (ValueError, FileNotFoundError) as exc:
        return {"success": False, "error": "invalid_artifact_query", "message": str(exc)}

    suffix = path.suffix.lower()
    if suffix in {".json", ".geojson"}:
        streamed = _stream_feature_collection_page(
            path, artifact_id, offset=offset, limit=limit, bbox_filter=bbox_filter, fields=fields,
        )
        if streamed is not None:
            return streamed
        try:
            data = json.loads(path.read_text(encoding="utf-8", errors="replace"))
        except Exception as exc:  # noqa: BLE001
            return {"success": False, "error": "artifact_not_readable", "message": str(exc)}
        if isinstance(data, dict) and data.get("type") == "FeatureCollection":
            rows = data.get("features") or []
            geometry_based = True
        elif isinstance(data, list):
            rows = data
            geometry_based = False
        else:
            rows = [data]
            geometry_based = False
        if bbox_filter is not None and geometry_based:
            filtered = []
            for feature in rows:
                if not isinstance(feature, dict):
                    continue
                box = _geom_bbox(feature.get("geometry"))
                if box is not None and _bbox_intersects(box, bbox_filter):
                    filtered.append(feature)
            rows = filtered
        total = len(rows)
        if offset > total:
            return {
                "success": False,
                "error": "invalid_artifact_query",
                "message": f"offset {offset} is beyond total {total}",
            }
        sliced = rows[offset: offset + limit]
        if fields:
            allowed = set(fields)
            cleaned = []
            for row in sliced:
                if isinstance(row, dict) and isinstance(row.get("properties"), dict):
                    cleaned.append({**row, "properties": {k: v for k, v in row["properties"].items() if k in allowed}})
                elif isinstance(row, dict):
                    cleaned.append({k: v for k, v in row.items() if k in allowed})
                else:
                    cleaned.append(row)
            sliced = cleaned
        return {
            "success": True,
            "artifact_id": artifact_id,
            "kind": "geojson_features" if geometry_based else "json",
            "total": total,
            "offset": offset,
            "limit": limit,
            "truncated": offset + len(sliced) < total,
            "rows": sliced,
        }

    # Plain text (e.g. retained stdout): stream line-by-line so a huge file does
    # not need to be loaded into memory just to return a small page (R09).
    sliced: list[str] = []
    total = 0
    try:
        with path.open("r", encoding="utf-8", errors="replace") as fh:
            for i, line in enumerate(fh):
                total += 1
                if offset <= i < offset + limit:
                    sliced.append(line.rstrip("\n").rstrip("\r"))
    except Exception as exc:  # noqa: BLE001
        return {"success": False, "error": "artifact_not_readable", "message": str(exc)}
    if offset > total:
        return {
            "success": False,
            "error": "invalid_artifact_query",
            "message": f"offset {offset} is beyond total {total}",
        }
    return {
        "success": True,
        "artifact_id": artifact_id,
        "kind": "text",
        "total": total,
        "offset": offset,
        "limit": limit,
        "truncated": offset + len(sliced) < total,
        "rows": sliced,
    }


__all__ = ["query_artifact"]
