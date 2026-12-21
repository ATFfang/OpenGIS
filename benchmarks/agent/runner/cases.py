"""Load, validate and address the versioned benchmark case set (T1)."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

CASE_SCHEMA_VERSION = 1

# The T1 acceptance matrix fixes these counts. Do not silently rebalance them.
GROUP_COUNTS: dict[str, int] = {
    "map": 7,
    "thematic": 6,
    "spatial": 6,
    "conversion": 5,
    "raster": 5,
    "multistep": 5,
    "recovery": 6,
    "multi-turn": 5,
    "long-context": 5,
}

GROUPS = list(GROUP_COUNTS)
TOTAL_CASES = sum(GROUP_COUNTS.values())  # 50

_REQUIRED = ("id", "group", "title", "turns", "script", "expect", "forbid", "timeoutMs", "cleanup")
_SCRIPT_KEYS = {"kind", "text", "toolCalls", "usage", "hold", "delayMs", "httpError", "finish"}
_CHECK_KINDS = {
    "store", "toolCalled", "toolNotCalled", "toolSequence", "toolResult",
    "finalAnswer", "runStatus", "noToolErrors", "requestCount", "requestTools",
    "requestMessage", "requestKindCount", "fileExists", "fileMissing",
    "fileContains", "fileJson", "mapWrites", "mapCallCount", "mapErrorCount",
    "engineCalled", "usageTokens", "artifactCount", "contextValue",
}


class CaseValidationError(ValueError):
    pass


def case_files(index: dict[str, Any], cases_dir: Path) -> list[Path]:
    return [cases_dir / group["file"] for group in index["groups"]]


def load_suite(cases_dir: Path) -> dict[str, Any]:
    """Return ``{index, cases, caseSetHash}`` after validating the fixed matrix."""
    index_path = cases_dir / "index.json"
    index = json.loads(index_path.read_text(encoding="utf-8"))
    if index.get("schemaVersion") != CASE_SCHEMA_VERSION:
        raise CaseValidationError(
            f"unsupported case schemaVersion {index.get('schemaVersion')!r}"
        )
    if [g["name"] for g in index["groups"]] != GROUPS:
        raise CaseValidationError("case index groups do not match the T1 acceptance matrix")
    seen: dict[str, dict[str, Any]] = {}
    cases: list[dict[str, Any]] = []
    for group in index["groups"]:
        payload = json.loads((cases_dir / group["file"]).read_text(encoding="utf-8"))
        if payload.get("schemaVersion") != CASE_SCHEMA_VERSION:
            raise CaseValidationError(f"{group['file']}: wrong schemaVersion")
        items = payload.get("cases", [])
        if len(items) != GROUP_COUNTS[group["name"]]:
            raise CaseValidationError(
                f"{group['name']}: expected {GROUP_COUNTS[group['name']]} cases, got {len(items)}"
            )
        for case in items:
            validate_case(case)
            if case["group"] != group["name"]:
                raise CaseValidationError(f"{case['id']}: group does not match file")
            if case["id"] in seen:
                raise CaseValidationError(f"duplicate case id: {case['id']}")
            seen[case["id"]] = case
            cases.append(case)
    if len(cases) != TOTAL_CASES:
        raise CaseValidationError(f"expected {TOTAL_CASES} cases, got {len(cases)}")
    digest = hashlib.sha256(
        json.dumps(cases, ensure_ascii=False, sort_keys=True).encode("utf-8")
    ).hexdigest()
    return {"index": index, "cases": cases, "caseSetHash": digest}


def validate_case(case: dict[str, Any]) -> None:
    missing = [k for k in _REQUIRED if k not in case]
    if missing:
        raise CaseValidationError(f"{case.get('id', '?')}: missing keys {missing}")
    cid = case["id"]
    if not isinstance(cid, str) or "-" not in cid:
        raise CaseValidationError(f"bad case id: {cid!r}")
    if case["group"] not in GROUP_COUNTS:
        raise CaseValidationError(f"{cid}: unknown group {case['group']!r}")
    if not isinstance(case["turns"], list) or not case["turns"]:
        raise CaseValidationError(f"{cid}: turns must be a non-empty array")
    if not isinstance(case["script"], list) or not case["script"]:
        raise CaseValidationError(f"{cid}: script must be a non-empty array")
    for action in case["script"]:
        if action.get("kind") not in ("business", "summary"):
            raise CaseValidationError(f"{cid}: script action kind must be business|summary")
        unknown = set(action) - _SCRIPT_KEYS
        if unknown:
            raise CaseValidationError(f"{cid}: unknown script keys {sorted(unknown)}")
        for call in action.get("toolCalls", []) or []:
            if not isinstance(call.get("name"), str) or not call["name"]:
                raise CaseValidationError(f"{cid}: tool call without a name")
    if not isinstance(case["expect"], list) or not case["expect"]:
        raise CaseValidationError(f"{cid}: expect must be a non-empty array")
    for check in case["expect"]:
        if check.get("kind") not in _CHECK_KINDS:
            raise CaseValidationError(f"{cid}: unknown check kind {check.get('kind')!r}")
    if not isinstance(case["forbid"], list):
        raise CaseValidationError(f"{cid}: forbid must be an array")
    if not isinstance(case["timeoutMs"], int) or case["timeoutMs"] <= 0:
        raise CaseValidationError(f"{cid}: timeoutMs must be a positive integer")
    if not isinstance(case["cleanup"], list) or not case["cleanup"]:
        raise CaseValidationError(f"{cid}: cleanup steps are required")
    for key in ("initial", "checkpoints", "initialContext", "faults", "agentOptions"):
        if key in case and not isinstance(case[key], dict):
            raise CaseValidationError(f"{cid}: {key} must be an object")
    if "restartAfterTurn" in case and not isinstance(case["restartAfterTurn"], list):
        raise CaseValidationError(f"{cid}: restartAfterTurn must be an array")
    if "keyPath" in case and not isinstance(case["keyPath"], bool):
        raise CaseValidationError(f"{cid}: keyPath must be boolean")


def select_cases(
    cases: list[dict[str, Any]],
    *,
    suite: str = "all",
    case_ids: list[str] | None = None,
) -> list[dict[str, Any]]:
    """Address cases by suite (all | group name | comma list) or explicit ids."""
    if case_ids:
        wanted = set(case_ids)
        unknown = wanted - {c["id"] for c in cases}
        if unknown:
            raise CaseValidationError(f"unknown case ids: {sorted(unknown)}")
        return [c for c in cases if c["id"] in wanted]
    if suite == "all":
        return list(cases)
    if suite == "key":
        return [c for c in cases if c.get("keyPath")]
    names = [part.strip() for part in suite.split(",") if part.strip()]
    unknown = [n for n in names if n not in GROUP_COUNTS]
    if unknown:
        raise CaseValidationError(f"unknown suite: {unknown}")
    return [c for c in cases if c["group"] in names]


__all__ = [
    "CASE_SCHEMA_VERSION", "GROUP_COUNTS", "GROUPS", "TOTAL_CASES",
    "CaseValidationError", "load_suite", "validate_case", "select_cases",
]
