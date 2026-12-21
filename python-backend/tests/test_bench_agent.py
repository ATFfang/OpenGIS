"""Unit tests for the T1 agent benchmark infrastructure."""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from benchmarks.agent.runner import assertions as assertions_mod  # noqa: E402
from benchmarks.agent.runner.cases import (  # noqa: E402
    GROUP_COUNTS,
    TOTAL_CASES,
    CaseValidationError,
    load_suite,
    select_cases,
    validate_case,
)
from benchmarks.agent.runner.provider import (  # noqa: E402
    ReplayProvider,
    ScriptedAction,
    classify_request,
    deterministic_usage,
)
from benchmarks.agent.runner.replay import expand_placeholders  # noqa: E402
from benchmarks.agent.runner.sanitize import sanitize_payload, short_text  # noqa: E402


CASES_DIR = REPO_ROOT / "benchmarks" / "agent" / "cases"


def test_suite_has_fixed_50_cases_and_group_counts():
    suite = load_suite(CASES_DIR)
    cases = suite["cases"]
    assert len(cases) == TOTAL_CASES == 50
    seen = set()
    counts = {}
    for case in cases:
        assert case["id"] not in seen
        seen.add(case["id"])
        counts[case["group"]] = counts.get(case["group"], 0) + 1
        # every case is fully addressable: required fields exist and are usable
        assert case["turns"] and case["script"] and case["expect"]
        assert isinstance(case["forbid"], list)
        assert case["timeoutMs"] > 0
        assert case["cleanup"]
        assert "-" in case["id"]
    assert counts == GROUP_COUNTS
    assert len(suite["caseSetHash"]) == 64


def test_case_selection_by_suite_and_id():
    suite = load_suite(CASES_DIR)
    assert len(select_cases(suite["cases"], suite="all")) == 50
    assert len(select_cases(suite["cases"], suite="map")) == 7
    assert len(select_cases(suite["cases"], suite="recovery")) == 6
    key = select_cases(suite["cases"], suite="key")
    assert key and all(c.get("keyPath") for c in key)
    assert [c["id"] for c in select_cases(suite["cases"], case_ids=["map-01"])] == ["map-01"]
    with pytest.raises(CaseValidationError):
        select_cases(suite["cases"], case_ids=["does-not-exist"])


def test_case_validation_rejects_bad_input():
    suite = load_suite(CASES_DIR)
    case = dict(suite["cases"][0])
    bad = {**case, "expect": [{"kind": "madeUpKind"}]}
    with pytest.raises(CaseValidationError):
        validate_case(bad)
    missing = {k: v for k, v in case.items() if k != "cleanup"}
    with pytest.raises(CaseValidationError):
        validate_case(missing)


def test_json_schema_matches_required_fields():
    schema = json.loads(
        (REPO_ROOT / "benchmarks" / "agent" / "schema" / "case.schema.json").read_text()
    )
    assert schema["$schema"].startswith("https://json-schema.org/")
    required = set(schema["required"])
    suite = load_suite(CASES_DIR)
    for case in suite["cases"]:
        missing = required - set(case)
        assert not missing, f"{case['id']} missing schema-required keys {missing}"


def test_fixture_generation_is_deterministic(tmp_path):
    from benchmarks.agent.fixtures.generate import build_fixtures

    a = build_fixtures(tmp_path / "a", seed=42)
    b = build_fixtures(tmp_path / "b", seed=42)
    assert a["dataHash"] == b["dataHash"]
    assert [f["sha256"] for f in a["files"]] == [f["sha256"] for f in b["files"]]
    names = {f["path"] for f in a["files"]}
    for expected in [
        "fixtures/points-3.geojson",
        "fixtures/analysis.geojson",
        "fixtures/places.gpkg",
        "fixtures/dem.tif",
        "fixtures/points-shp/points.shp",
        "fixtures/osm-recorded.json",
        "script/rerun_demo.py",
    ]:
        assert expected in names
    # byte-level equality for the regenerated GIS fixtures
    for rel in ["fixtures/places.gpkg", "fixtures/dem.tif", "fixtures/points-shp/points.shp"]:
        assert (tmp_path / "a" / rel).read_bytes() == (tmp_path / "b" / rel).read_bytes()


def test_placeholder_repeat_is_deterministic():
    text = expand_placeholders("x={{repeat:20:3}}")
    assert text.startswith("x=")
    assert len(text) == 22
    repeated = expand_placeholders("{{repeat:20:3}}")
    assert repeated == expand_placeholders("{{repeat:20:3}}")
    assert len(repeated) == 20


def test_assertion_ops_and_paths():
    ctx = {
        "store": {
            "layers": [
                {"id": "poi", "visible": False, "style": {"opacity": 0, "renderType": "circle"}},
                {"id": "roads", "visible": True, "style": {"opacity": 1}},
            ],
            "mapWrites": 1,
            "dispatches": [
                {"method": "rpc.ui.map.update_layer_style", "ok": True},
                {"method": "rpc.ui.map.list_layers", "ok": True},
            ],
        },
        "tools": [
            {"name": "update_layer_style", "content": '{"success": true}', "error": None},
        ],
        "requests": [
            {"kind": "business", "body": {"tools": [{"function": {"name": "list_layers"}}]},
             "usage": {"prompt_tokens": 100, "completion_tokens": 5,
                       "prompt_tokens_details": {"cached_tokens": 20, "cache_write_tokens": 0}}},
            {"kind": "summary", "body": {}, "usage": {"prompt_tokens": 30, "completion_tokens": 4}},
        ],
        "workspace": "/tmp/nonexistent-bench-test",
        "finalAnswer": "完成",
        "runStatus": "success",
    }
    ev = assertions_mod.AssertionEvaluator(ctx)

    def check(c):
        return ev.evaluate(c)

    assert check({"kind": "store", "path": "layer:poi.visible", "value": False})["passed"]
    assert check({"kind": "store", "path": "layer:roads.style.opacity", "op": "gte", "value": 1})["passed"]
    assert check({"kind": "store", "path": "layers", "op": "ids", "value": ["poi", "roads"]})["passed"]
    assert check({"kind": "store", "path": "layers", "op": "len", "value": 2})["passed"]
    assert check({"kind": "store", "path": "layer:missing", "op": "exists", "value": False})["passed"]
    assert check({"kind": "store", "path": "layers[0].style", "op": "subset",
                  "value": {"renderType": "circle", "opacity": 0}})["passed"]
    assert check({"kind": "toolCalled", "name": "update_layer_style", "min": 1, "max": 1})["passed"]
    assert check({"kind": "toolNotCalled", "name": "execute_code"})["passed"]
    assert check({"kind": "toolResult", "name": "update_layer_style", "contains": "success"})["passed"]
    assert check({"kind": "mapWrites", "value": 1})["passed"]
    assert check({"kind": "mapCallCount", "method": "update_layer_style", "min": 1, "max": 1})["passed"]
    assert check({"kind": "requestKindCount", "requestKind": "summary", "value": 1})["passed"]
    assert check({"kind": "requestTools", "index": 0, "contains": ["list_layers"]})["passed"]
    assert check({"kind": "usageTokens", "requestKind": "business", "field": "cacheRead", "value": 20})["passed"]
    assert check({"kind": "finalAnswer", "contains": "完成"})["passed"]
    assert check({"kind": "runStatus", "value": "success"})["passed"]
    assert not check({"kind": "store", "path": "layer:poi.visible", "value": True})["passed"]
    assert not check({"kind": "toolCalled", "name": "nope"})["passed"]


def test_forbid_checks_map_to_tool_and_map_methods():
    checks = assertions_mod.forbid_checks(["execute_code", "map:set_basemap"])
    assert checks[0]["kind"] == "toolNotCalled"
    assert checks[1]["kind"] == "mapCallCount"
    assert checks[1]["max"] == 0


def test_provider_classification_and_usage_buckets():
    assert classify_request({"tools": [{"function": {"name": "x"}}]}) == "business"
    assert classify_request({"tools": []}) == "summary"
    assert classify_request({}) == "summary"

    action = ScriptedAction.from_json({"kind": "business", "text": "hello", "toolCalls": []})
    usage = deterministic_usage({"messages": [{"role": "user", "content": "hi"}]}, action)
    assert usage["prompt_tokens"] > 0
    assert usage["total_tokens"] == usage["prompt_tokens"] + usage["completion_tokens"]
    assert "cached_tokens" in usage["prompt_tokens_details"]

    explicit = ScriptedAction.from_json({
        "kind": "business", "text": "x",
        "usage": {"prompt_tokens": 7, "completion_tokens": 2},
    })
    assert deterministic_usage({}, explicit)["prompt_tokens"] == 7

    provider = ReplayProvider([{"kind": "business", "text": "done"}])
    assert provider.remaining == 1
    assert provider.usage_summary() == {}
    with pytest.raises(ValueError):
        ScriptedAction.from_json({"kind": "business", "unknown": 1})


def test_sanitize_redacts_secrets_and_truncates():
    payload = sanitize_payload({
        "api_key": "super-secret",
        "text": "token sk-abcdef1234567890 and Bearer abcdefghij",
        "long": "x" * 5000,
    })
    assert payload["api_key"] == "<redacted>"
    assert "sk-abcdef1234567890" not in payload["text"]
    assert "abcdefghij" not in payload["text"]
    assert "<trimmed 5000 chars sha256=" in payload["long"]
    assert short_text("abcdef", 3) == "abc...<+3 chars>"


def test_compare_detects_no_regression_and_regression(tmp_path):
    from benchmarks.agent.runner import compare

    def report(cases):
        return {
            "schemaVersion": "opengis.agent-bench.report.v1",
            "label": "x", "mode": "replay", "generatedAt": "2026-01-01T00:00:00+0800",
            "seed": 42,
            "environment": {"dataHash": "d", "caseSetHash": "c", "node": "n",
                            "python": "p", "gitHead": "g", "temperature": 0,
                            "model": {"id": "m"}},
            "cases": cases,
            "summary": {
                "planned": len(cases), "executed": len(cases),
                "passed": sum(1 for c in cases if c["status"] == "passed"),
                "failed": 0, "unexecuted": 0,
                "passRateAllPlanned": 1.0, "passRateExecuted": 1.0,
                "latency": {"metrics": {
                    "firstTextMs": {"n": 1, "p50": 10.0, "p95": 10.0},
                }},
            },
        }

    base_case = {"id": "map-01", "group": "map", "status": "passed", "assertions": []}
    base = tmp_path / "base"
    cand = tmp_path / "cand"
    base.mkdir(); cand.mkdir()
    (base / "report.json").write_text(json.dumps(report([base_case])))
    (cand / "report.json").write_text(json.dumps(report([base_case])))
    assert compare.main(["--base", str(base), "--candidate", str(cand)]) == 0
    assert (cand / "diff.md").exists()

    failed_case = {**base_case, "status": "failed",
                   "failure": {"assertionId": "a", "message": "boom"}}
    (cand / "report.json").write_text(json.dumps(report([failed_case])))
    assert compare.main(["--base", str(base), "--candidate", str(cand)]) == 1
    assert "map-01" in (cand / "diff.md").read_text()


def test_unverified_live_mode_never_claims_success(tmp_path, monkeypatch):
    from benchmarks.agent.runner import cli

    monkeypatch.delenv("OPENGIS_BENCH_API_KEY", raising=False)
    code = cli.main([
        "--mode", "live", "--suite", "map", "--out", str(tmp_path / "live"),
    ])
    assert code == 3
    report = json.loads((tmp_path / "live" / "report.json").read_text())
    assert report["mode"] == "live"
    assert report["summary"]["executed"] == 0
    assert all(c["status"] == "unverified" for c in report["cases"])
    assert report["unverified"]["executed"] is False
