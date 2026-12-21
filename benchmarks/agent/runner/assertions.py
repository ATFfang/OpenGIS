"""Evaluate the declarative T1 case assertions against an observed run."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any


_MISSING = object()


def resolve_path(root: Any, path: str) -> Any:
    """Resolve ``a.b[0].c`` / ``layer:<id>.style`` against a JSON-like value."""
    if path in ("", "$"):
        return root
    parts = path
    if parts.startswith("layer:"):
        rest, _, tail = parts[len("layer:"):].partition(".")
        layers = (root or {}).get("layers") or []
        layer = next((item for item in layers if item.get("id") == rest), None)
        if layer is None:
            return _MISSING
        return resolve_path(layer, tail) if tail else layer
    cursor = root
    for token in re.findall(r"[^.\[\]]+|\[-?\d+\]", path):
        if cursor is None or cursor is _MISSING:
            return _MISSING
        if token.startswith("["):
            index = int(token[1:-1])
            try:
                cursor = cursor[index]
            except (IndexError, TypeError, KeyError):
                return _MISSING
            continue
        if isinstance(cursor, dict):
            if token not in cursor:
                return _MISSING
            cursor = cursor[token]
        else:
            return _MISSING
    return cursor


def _brief(value: Any, limit: int = 300) -> Any:
    if value is _MISSING:
        return "<missing>"
    if isinstance(value, str):
        return value if len(value) <= limit else value[:limit] + "...<truncated>"
    try:
        text = json.dumps(value, ensure_ascii=False, default=str)
    except Exception:
        text = repr(value)
    if len(text) > limit:
        return text[:limit] + "...<truncated>"
    return value


def _compare(actual: Any, op: str, expected: Any, tol: float | None) -> bool:
    if op == "eq":
        return actual == expected
    if op == "neq":
        return actual != expected
    if op == "approx":
        try:
            return actual is not _MISSING and abs(float(actual) - float(expected)) <= float(tol or 0.0)
        except (TypeError, ValueError):
            return False
    if op == "len":
        try:
            return len(actual) == expected
        except TypeError:
            return False
    if op == "gte":
        try:
            return actual is not _MISSING and actual >= expected
        except TypeError:
            return False
    if op == "lte":
        try:
            return actual is not _MISSING and actual <= expected
        except TypeError:
            return False
    if op == "gt":
        try:
            return actual is not _MISSING and actual > expected
        except TypeError:
            return False
    if op == "lt":
        try:
            return actual is not _MISSING and actual < expected
        except TypeError:
            return False
    if op == "exists":
        return (actual is not _MISSING) == bool(expected)
    if op == "notNull":
        return (actual is not _MISSING and actual is not None) == bool(expected)
    if op == "contains":
        try:
            return expected in actual
        except TypeError:
            return False
    if op == "notContains":
        try:
            return expected not in actual
        except TypeError:
            return actual is _MISSING
    if op == "containsAll":
        try:
            return all(item in actual for item in expected)
        except TypeError:
            return False
    if op == "subset":
        return _subset(actual, expected)
    if op == "ids":
        try:
            return [item.get("id") for item in actual] == expected
        except Exception:
            return False
    if op == "in":
        return actual in expected
    return False


def _subset(actual: Any, expected: Any) -> bool:
    if isinstance(expected, dict):
        if not isinstance(actual, dict):
            return False
        return all(key in actual and _subset(actual[key], value) for key, value in expected.items())
    if isinstance(expected, list):
        if not isinstance(actual, list) or len(actual) < len(expected):
            return False
        return all(_subset(a, e) for a, e in zip(actual, expected))
    return actual == expected


class AssertionEvaluator:
    def __init__(self, ctx: dict[str, Any]):
        self.ctx = ctx
        self.store = ctx.get("store") or {}
        self.tools: list[dict[str, Any]] = ctx.get("tools") or []
        self.requests: list[dict[str, Any]] = ctx.get("requests") or []
        self.workspace = Path(ctx["workspace"]) if ctx.get("workspace") else None

    # -- helpers -------------------------------------------------------
    def _tool_results(self, name: str | None = None) -> list[dict[str, Any]]:
        if name is None:
            return self.tools
        return [t for t in self.tools if t.get("name") == name]

    def _request_at(self, selector: Any) -> dict[str, Any] | None:
        if selector in (None, "last"):
            return self.requests[-1] if self.requests else None
        try:
            return self.requests[int(selector)]
        except (IndexError, TypeError, ValueError):
            return None

    # -- evaluation ----------------------------------------------------
    def evaluate(self, check: dict[str, Any]) -> dict[str, Any]:
        check_id = check.get("id") or check["kind"]
        try:
            passed, detail = self._evaluate(check)
        except Exception as exc:  # assertion bugs must not hide the failure
            passed, detail = False, f"assertion raised {type(exc).__name__}: {exc}"
        return {"id": check_id, "kind": check["kind"], "passed": bool(passed), "detail": detail}

    def _check(self, check: dict[str, Any], actual: Any, expected: Any) -> tuple[bool, str]:
        op = str(check.get("op") or "eq")
        tol = check.get("tol")
        ok = _compare(actual, op, expected, tol)
        return ok, f"actual={_brief(actual)} op={op} expected={_brief(expected)}"

    def _evaluate(self, c: dict[str, Any]) -> tuple[bool, str]:
        kind = c["kind"]
        if kind == "store":
            return self._check(c, resolve_path(self.store, c["path"]), c.get("value"))
        if kind == "toolCalled":
            count = len(self._tool_results(c["name"]))
            low, high = int(c.get("min", 1)), c.get("max")
            ok = count >= low and (high is None or count <= int(high))
            return ok, f"{c['name']} called {count}x (min={low}, max={high})"
        if kind == "toolNotCalled":
            count = len(self._tool_results(c["name"]))
            return count == 0, f"{c['name']} called {count}x (must be 0)"
        if kind == "toolSequence":
            actual = [t.get("name") for t in self.tools]
            return actual == c["names"], f"tool sequence actual={actual} expected={c['names']}"
        if kind == "toolResult":
            results = self._tool_results(c.get("name"))
            if not results:
                return False, f"no tool result named {c.get('name')!r}"
            which = c.get("which", "any")
            def matches(result: dict[str, Any]) -> bool:
                content = str(result.get("content") or "")
                if "contains" in c and str(c["contains"]) not in content:
                    return False
                if "containsAll" in c and not all(str(x) in content for x in c["containsAll"]):
                    return False
                if "notContains" in c and str(c["notContains"]) in content:
                    return False
                if "isError" in c and bool(result.get("error")) != bool(c["isError"]):
                    return False
                return True
            if which == "all":
                ok = all(matches(r) for r in results)
                return ok, f"{len(results)} {c.get('name')} result(s) checked with {c}"
            if which == "last":
                return matches(results[-1]), f"last result content={_brief(results[-1].get('content'))}"
            if "contains" in c:
                ok = any(str(c["contains"]) in str(r.get("content") or "") for r in results)
                return ok, f"looked for {c['contains']!r} in {len(results)} result(s); last={_brief(results[-1].get('content'))}"
            return any(matches(r) for r in results), f"any of {len(results)} results matched"
        if kind == "finalAnswer":
            answer = str(self.ctx.get("finalAnswer") or "")
            ok = True
            for key, invert in (("contains", False), ("notContains", True)):
                if key in c:
                    found = str(c[key]) in answer
                    ok = ok and (not found if invert else found)
            if "equals" in c:
                ok = ok and answer == c["equals"]
            return ok, f"answer={_brief(answer)}"
        if kind == "runStatus":
            return self.ctx.get("runStatus") == c["value"], (
                f"runStatus={self.ctx.get('runStatus')!r} terminalKind={self.ctx.get('terminalKind')!r}"
            )
        if kind == "noToolErrors":
            excepted = set(c.get("except") or [])
            errors = [
                f"{t.get('name')}: {str(t.get('error'))[:120]}"
                for t in self.tools
                if t.get("error") and t.get("name") not in excepted
            ]
            return (not errors), (f"tool errors: {errors[:3]}" if errors else "no tool errors")
        if kind == "requestCount":
            count = len(self.requests)
            low, high = int(c.get("min", c.get("value", 0))), c.get("max", c.get("value"))
            ok = count >= low and (high is None or count <= int(high))
            return ok, f"{count} provider request(s); expected {c.get('value', (low, high))}"
        if kind == "requestKindCount":
            count = sum(1 for r in self.requests if r.get("kind") == c["requestKind"])
            return count == int(c["value"]), f"{c['requestKind']} requests={count} expected={c['value']}"
        if kind == "requestTools":
            req = self._request_at(c.get("index"))
            if req is None:
                return False, f"no request at {c.get('index')!r}"
            body = req.get("body") or {}
            names = [t.get("function", {}).get("name") for t in (body.get("tools") or [])]
            ok = True
            for wanted in c.get("contains", []):
                ok = ok and wanted in names
            for unwanted in c.get("notContains", []):
                ok = ok and unwanted not in names
            return ok, f"request[{c.get('index')}] tools({len(names)})={names[:30]}"
        if kind == "requestMessage":
            req = self._request_at(c.get("index"))
            if req is None:
                return False, f"no request at {c.get('index')!r}"
            text = json.dumps((req.get("body") or {}).get("messages", []), ensure_ascii=False)
            ok = True
            if "contains" in c:
                ok = ok and str(c["contains"]) in text
            if "containsAll" in c:
                ok = ok and all(str(x) in text for x in c["containsAll"])
            if "notContains" in c:
                ok = ok and str(c["notContains"]) not in text
            return ok, f"request[{c.get('index')}] messages chars={len(text)}"
        if kind == "fileExists" or kind == "fileMissing":
            path = self.workspace / c["path"]
            exists = path.exists()
            return (exists if kind == "fileExists" else not exists), f"{c['path']} exists={exists}"
        if kind == "fileContains":
            path = self.workspace / c["path"]
            if not path.exists():
                return False, f"{c['path']} missing"
            text = path.read_text(encoding="utf-8", errors="replace")
            return str(c["text"]) in text, f"{c['path']} contains {c['text']!r}: {str(c['text']) in text}"
        if kind == "fileJson":
            path = self.workspace / c["path"]
            if not path.exists():
                return False, f"{c['path']} missing"
            payload = json.loads(path.read_text(encoding="utf-8"))
            actual = resolve_path(payload, c.get("jsonPath", "$")) if c.get("jsonPath") else payload
            return self._check(c, actual, c.get("value"))
        if kind == "mapWrites":
            return int(self.store.get("mapWrites", 0)) == int(c["value"]), (
                f"mapWrites={self.store.get('mapWrites')} expected={c['value']}"
            )
        if kind == "mapCallCount":
            dispatches = self.store.get("dispatches") or []
            suffix = c["method"]
            count = sum(1 for d in dispatches if str(d.get("method", "")).endswith(suffix))
            low, high = int(c.get("min", 1)), c.get("max")
            ok = count >= low and (high is None or count <= int(high))
            return ok, f"{suffix} dispatched {count}x"
        if kind == "mapErrorCount":
            dispatches = self.store.get("dispatches") or []
            errors = [d for d in dispatches if not d.get("ok")]
            value = c.get("value", 0)
            return len(errors) == int(value), (
                f"mapErrors={len(errors)} expected={value} details={[e.get('error') for e in errors[:2]]}"
            )
        if kind == "engineCalled":
            calls = [e for e in (self.store.get("engineCalls") or []) if e.get("method") == c["method"]]
            low, high = int(c.get("min", 1)), c.get("max")
            ok = len(calls) >= low and (high is None or len(calls) <= int(high))
            return ok, f"engine.{c['method']} called {len(calls)}x"
        if kind == "usageTokens":
            kind_filter = c.get("requestKind", "business")
            field = c.get("field", "input")
            total = 0
            for req in self.requests:
                if kind_filter != "all" and req.get("kind") != kind_filter:
                    continue
                usage = req.get("usage") or {}
                details = usage.get("prompt_tokens_details") or {}
                total += int({
                    "input": usage.get("prompt_tokens", 0),
                    "output": usage.get("completion_tokens", 0),
                    "cacheRead": details.get("cached_tokens", 0),
                    "cacheWrite": details.get("cache_write_tokens", 0),
                    "requests": 1,
                }.get(field, 0))
            if "min" in c or "max" in c:
                ok = total >= int(c.get("min", 0)) and (c.get("max") is None or total <= int(c["max"]))
            else:
                ok = total == int(c.get("value", 0))
            return ok, f"usage[{kind_filter}].{field}={total} expected={c.get('value', (c.get('min'), c.get('max')))}"
        if kind == "artifactCount":
            count = int(self.ctx.get("artifactCount", 0))
            low, high = int(c.get("min", c.get("value", 0))), c.get("max")
            ok = count >= low and (high is None or count <= int(high))
            return ok, f"artifacts={count} expected={c.get('value', (low, high))}"
        if kind == "contextValue":
            actual = resolve_path(self.ctx.get("context") or {}, c["path"])
            return self._check(c, actual, c.get("value"))
        return False, f"unknown check kind {kind}"


def forbid_checks(forbid: list[str]) -> list[dict[str, Any]]:
    checks = []
    for item in forbid:
        if item.startswith("map:"):
            checks.append({
                "id": f"forbid.{item}", "kind": "mapCallCount",
                "method": item[len("map:"):], "min": 0, "max": 0,
            })
        else:
            checks.append({"id": f"forbid.{item}", "kind": "toolNotCalled", "name": item})
    return checks
