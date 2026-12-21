"""Shared artifact index lookup + conversation isolation (R09).

Only read access is provided here; artifact creators live next to the tool
engines that retain output.  Both ``query_artifact`` and ``inspect_dataset``
must resolve artifacts through this module so workspace, path and conversation
boundaries are checked identically.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any


def artifact_index_path(workspace: str) -> Path:
    return Path(workspace).expanduser().resolve() / ".opengis" / "artifacts.jsonl"


def find_artifact(workspace: str, artifact_id: str) -> dict[str, Any] | None:
    index = artifact_index_path(workspace)
    if not index.exists():
        return None
    for line in index.read_text(encoding="utf-8", errors="replace").splitlines():
        try:
            item = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(item, dict) and item.get("id") == artifact_id:
            return item
    return None


def artifact_owner(item: dict[str, Any]) -> str | None:
    meta = item.get("metadata") if isinstance(item.get("metadata"), dict) else {}
    owner = meta.get("conversation_id") or item.get("conversation_id")
    return str(owner) if owner else None


def artifact_shared(item: dict[str, Any]) -> bool:
    meta = item.get("metadata") if isinstance(item.get("metadata"), dict) else {}
    return bool(meta.get("shared") or item.get("shared"))


def artifact_authorized(ctx: Any, item: dict[str, Any]) -> bool:
    """Conversation isolation.

    - shared artifacts are visible to every conversation of the workspace;
    - artifacts without an owner (old indexes) stay workspace-scoped for
      backwards compatibility;
    - otherwise the current conversation must match the recorded owner.
    """
    if artifact_shared(item):
        return True
    owner = artifact_owner(item)
    if not owner:
        return True
    current = getattr(ctx, "conversation_id", None)
    return bool(current) and str(current) == owner
