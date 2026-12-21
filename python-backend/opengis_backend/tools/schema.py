"""Tool schema definition — defines the structure of a GIS tool."""

from dataclasses import dataclass, field
from enum import Enum
from typing import Any


class ParamType(str, Enum):
    """Parameter types for tool inputs."""
    FILE_PATH = "file_path"
    NUMBER = "number"
    STRING = "string"
    ENUM = "enum"
    BOOLEAN = "boolean"
    GEOMETRY = "geometry"
    CRS = "crs"
    LAYER_REF = "layer_ref"
    ARRAY = "array"
    OBJECT = "object"
    ANY = "any"


@dataclass
class ToolParam:
    """Definition of a single tool parameter."""
    name: str
    type: ParamType
    description: str
    required: bool = True
    default: Any = None
    options: list[str] | None = None  # For ENUM type
    min_value: float | None = None
    max_value: float | None = None

    def to_dict(self) -> dict:
        type_val = self.type.value if isinstance(self.type, ParamType) else str(self.type)
        result = {
            "name": self.name,
            "type": type_val,
            "description": self.description,
            "required": self.required,
        }
        if self.default is not None:
            result["default"] = self.default
        if self.options:
            result["options"] = self.options
        if self.min_value is not None:
            result["min_value"] = self.min_value
        if self.max_value is not None:
            result["max_value"] = self.max_value
        return result

    def to_json_schema(self, *, compact: bool = False) -> dict:
        """Convert to JSON Schema for OpenAI Function Calling."""
        flexible = self._flexible_schema(compact=compact)
        if flexible is not None:
            return flexible
        type_map = {
            ParamType.FILE_PATH: "string",
            ParamType.NUMBER: "number",
            ParamType.STRING: "string",
            ParamType.ENUM: "string",
            ParamType.BOOLEAN: "boolean",
            ParamType.GEOMETRY: "string",
            ParamType.CRS: "string",
            ParamType.LAYER_REF: "string",
            ParamType.ARRAY: "array",
            ParamType.OBJECT: "object",
            ParamType.ANY: None,
        }
        # Also support string keys for type_map lookup
        str_type_map = {
            "file_path": "string",
            "number": "number",
            "string": "string",
            "enum": "string",
            "boolean": "boolean",
            "geometry": "string",
            "crs": "string",
            "layer_ref": "string",
            "array": "array",
            "object": "object",
            "any": None,
        }
        if isinstance(self.type, ParamType):
            json_type = type_map.get(self.type, "string")
        else:
            json_type = str_type_map.get(str(self.type), "string")
        schema: dict[str, Any] = {
            "description": _compact_description(self.description, 130 if compact else 2000),
        }
        if json_type is not None:
            schema["type"] = json_type
        if json_type == "array":
            schema["items"] = self._array_items_schema()
            if self.name == "bbox":
                schema["minItems"] = 4
                schema["maxItems"] = 4
        if json_type == "object":
            schema["additionalProperties"] = True
        if self.options:
            schema["enum"] = self.options
        if self.min_value is not None:
            schema["minimum"] = self.min_value
        if self.max_value is not None:
            schema["maximum"] = self.max_value
        # In compact mode the default is intentionally omitted: it costs bytes in
        # the (cached) stable prefix while the Python function signature is the
        # real source of truth for omitted optional arguments. Full mode keeps it
        # for docs/debug projections.
        if self.default is not None and not compact:
            schema["default"] = self.default
        return schema

    def _flexible_schema(self, *, compact: bool) -> dict | None:
        description = _compact_description(self.description, 130 if compact else 2000)
        if self.name == "palette":
            return {
                "description": description,
                "anyOf": [
                    {"type": "string"},
                    {"type": "array", "items": {"type": "string"}},
                ],
            }
        if self.name in {"breaks", "size_range", "opacity_range"}:
            return {
                "description": description,
                "type": "array",
                "items": {"type": "number"},
            }
        if self.name in {"layer_ids", "categories"}:
            return {
                "description": description,
                "anyOf": [
                    {"type": "string"},
                    {"type": "array", "items": {"type": "string"}},
                ],
            }
        return None

    def _array_items_schema(self) -> dict:
        """Infer a useful item schema for common array parameters."""
        if self.name in {"tasks", "tool_groups"}:
            return {"type": "string"}
        if self.name in {"steps", "nodes", "edges"}:
            return {"type": "object", "additionalProperties": True}
        if self.name == "edits":
            return {
                "type": "object",
                "properties": {
                    "old_string": {"type": "string"},
                    "new_string": {"type": "string"},
                    "replace_all": {"type": "boolean"},
                },
                "required": ["old_string", "new_string"],
                "additionalProperties": False,
            }
        if self.name == "bbox":
            return {"type": "number"}
        return {}


@dataclass
class ToolSchema:
    """Complete definition of a GIS tool."""
    name: str
    display_name: str
    description: str
    category: str  # vector | raster | statistics | conversion | visualization
    params: list[ToolParam]
    returns: str
    examples: list[str] = field(default_factory=list)
    tags: list[str] = field(default_factory=list)
    version: str = "1.0.0"
    group: str = "core"  # "core" = always-on, "osm" = optional, etc.

    def to_dict(self) -> dict:
        return {
            "name": self.name,
            "display_name": self.display_name,
            "description": self.description,
            "category": self.category,
            "params": [p.to_dict() for p in self.params],
            "returns": self.returns,
            "examples": self.examples,
            "tags": self.tags,
            "version": self.version,
            "group": self.group,
        }

    def to_openai_schema(self, *, compact: bool = True) -> dict:
        """Convert to OpenAI Function Calling tool schema."""
        return {
            "type": "function",
            "function": {
                "name": self.name,
                "description": _compact_description(self.description, 360 if compact else 4000),
                "parameters": {
                    "type": "object",
                    "properties": {
                        p.name: p.to_json_schema(compact=compact) for p in self.params
                    },
                    "required": [p.name for p in self.params if p.required],
                },
            },
        }


def _compact_description(text: str, limit: int) -> str:
    compact = " ".join(str(text or "").split())
    if len(compact) <= limit:
        return compact
    head = max(80, int(limit * 0.7))
    tail = max(0, limit - head - 18)
    return compact[:head].rstrip() + " ... " + compact[-tail:].lstrip()
