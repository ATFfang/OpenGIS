"""Report/trace sanitization for T1: no secrets, no user paths, bounded payloads."""

from __future__ import annotations

import hashlib
import re
from pathlib import Path
from typing import Any

_SECRET_PATTERNS = [
    re.compile(r"sk-[A-Za-z0-9_\-]{6,}"),
    re.compile(r"Bearer\s+[A-Za-z0-9._\-]{6,}", re.IGNORECASE),
    re.compile(r"(?i)(api[_-]?key|authorization|password)\s*[:=]\s*\"?[^\s\",}]{4,}"),
]
_SECRET_KEYS = {"api_key", "apiKey", "authorization", "password", "token", "secret"}
_MAX_STRING = 4000
_KEEP_HEAD = 1000


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8", errors="replace")).hexdigest()


def short_text(value: Any, limit: int = 300) -> Any:
    if value is None:
        return None
    if isinstance(value, str):
        return value if len(value) <= limit else value[:limit] + f"...<+{len(value) - limit} chars>"
    try:
        import json
        text = json.dumps(value, ensure_ascii=False, default=str)
    except Exception:
        text = repr(value)
    return text if len(text) <= limit else text[:limit] + "...<truncated>"


def _sanitize_string(text: str, replacements: list[tuple[str, str]]) -> str:
    out = text
    for needle, token in replacements:
        if needle:
            out = out.replace(needle, token)
    for pattern in _SECRET_PATTERNS:
        out = pattern.sub("<redacted>", out)
    if len(out) > _MAX_STRING:
        digest = sha256_text(out)[:16]
        out = out[:_KEEP_HEAD] + f"...<trimmed {len(out)} chars sha256={digest}>"
    return out


def sanitize_payload(value: Any, *, workspace: str | None = None,
                     replacements: list[tuple[str, str]] | None = None) -> Any:
    import tempfile

    pairs: list[tuple[str, str]] = list(replacements or [])
    if workspace:
        pairs.append((str(workspace), "<workspace>"))
    pairs.append((tempfile.gettempdir(), "<tmp>"))
    try:
        pairs.append((str(Path.home()), "~"))
    except Exception:
        pass

    def walk(v: Any) -> Any:
        if isinstance(v, str):
            return _sanitize_string(v, pairs)
        if isinstance(v, list):
            return [walk(x) for x in v]
        if isinstance(v, tuple):
            return [walk(x) for x in v]
        if isinstance(v, dict):
            out: dict[str, Any] = {}
            for k, item in v.items():
                if str(k) in _SECRET_KEYS and isinstance(item, str) and item:
                    out[str(k)] = "<redacted>"
                else:
                    out[str(k)] = walk(item)
            return out
        return v

    return walk(value)


__all__ = ["sanitize_payload", "short_text", "sha256_text"]
