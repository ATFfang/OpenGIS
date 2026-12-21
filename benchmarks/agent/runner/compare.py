#!/usr/bin/env python3
"""``npm run bench:compare`` — compare two T1 benchmark reports.

Exit codes: 0 compatible + no regressions, 1 regression/incompatibility,
2 usage error.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any


def _load(path: str) -> tuple[Path, dict[str, Any]]:
    p = Path(path)
    if p.is_dir():
        p = p / "report.json"
    if not p.exists():
        raise SystemExit(f"bench:compare: report not found: {p}")
    return p, json.loads(p.read_text(encoding="utf-8"))


def _metric(report: dict[str, Any], name: str) -> dict[str, Any] | None:
    return ((report.get("summary") or {}).get("latency") or {}).get("metrics", {}).get(name)


def _pct_delta(base: float | None, cand: float | None) -> str:
    if base is None or cand is None or base == 0:
        return "n/a"
    return f"{((cand - base) / base) * 100:+.1f}%"


def _sum_tokens(report: dict[str, Any]) -> dict[str, dict[str, int]]:
    out: dict[str, dict[str, int]] = {}
    for case in report.get("cases", []):
        for kind, bucket in (case.get("tokens") or {}).get("byKind", {}).items():
            dest = out.setdefault(kind, {"requests": 0, "input": 0, "output": 0,
                                         "cacheRead": 0, "cacheWrite": 0})
            for key in dest:
                dest[key] += int(bucket.get(key) or 0)
    return out


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="bench:compare")
    parser.add_argument("--base", required=True)
    parser.add_argument("--candidate", required=True)
    parser.add_argument("--out", default=None)
    args = parser.parse_args(argv)
    base_path, base = _load(args.base)
    cand_path, cand = _load(args.candidate)

    base_cases = {c["id"]: c for c in base.get("cases", [])}
    cand_cases = {c["id"]: c for c in cand.get("cases", [])}
    lines: list[str] = []
    problems: list[str] = []

    same_ids = set(base_cases) == set(cand_cases)
    if not same_ids:
        problems.append(
            "case id sets differ: only-base=" + str(sorted(set(base_cases) - set(cand_cases))) +
            " only-candidate=" + str(sorted(set(cand_cases) - set(base_cases)))
        )
    if base.get("mode") != cand.get("mode"):
        problems.append(f"mode differs: base={base.get('mode')} candidate={cand.get('mode')}")
    if base.get("seed") != cand.get("seed"):
        problems.append(f"seed differs: base={base.get('seed')} candidate={cand.get('seed')}")

    be = base.get("environment") or {}
    ce = cand.get("environment") or {}
    for key in ("dataHash", "caseSetHash", "node", "python", "gitHead", "temperature"):
        if be.get(key) != ce.get(key):
            problems.append(f"environment {key} differs: base={be.get(key)} candidate={ce.get(key)}")
    if (be.get("model") or {}).get("id") != (ce.get("model") or {}).get("id"):
        problems.append("model id differs")

    lines.append("# T1 agent benchmark diff")
    lines.append("")
    lines.append(f"- base: `{base_path}` (label={base.get('label')})")
    lines.append(f"- candidate: `{cand_path}` (label={cand.get('label')})")
    lines.append(f"- generatedAt: base={base.get('generatedAt')} candidate={cand.get('generatedAt')}")
    lines.append("")
    lines.append("## Summary")
    lines.append("")
    lines.append("| metric | base | candidate | delta |")
    lines.append("|---|---:|---:|---:|")
    for key in ("planned", "executed", "passed", "failed", "unexecuted"):
        bv = (base.get("summary") or {}).get(key)
        cv = (cand.get("summary") or {}).get(key)
        delta = "n/a" if not isinstance(bv, (int, float)) or not isinstance(cv, (int, float)) else f"{cv - bv:+}"
        lines.append(f"| {key} | {bv} | {cv} | {delta} |")
    for key in ("passRateAllPlanned", "passRateExecuted"):
        bv = (base.get("summary") or {}).get(key)
        cv = (cand.get("summary") or {}).get(key)
        lines.append(f"| {key} | {bv} | {cv} | |")
    lines.append("")

    regressions = [cid for cid in sorted(set(base_cases) & set(cand_cases))
                   if base_cases[cid].get("status") == "passed"
                   and cand_cases[cid].get("status") != "passed"]
    fixes = [cid for cid in sorted(set(base_cases) & set(cand_cases))
             if base_cases[cid].get("status") != "passed"
             and cand_cases[cid].get("status") == "passed"]
    lines.append("## Regressions (passed in base, not passed in candidate)")
    lines.append("")
    if regressions:
        for cid in regressions:
            failure = cand_cases[cid].get("failure") or {}
            lines.append(f"- **{cid}** — {failure.get('assertionId', '?')}: {failure.get('message', '')}")
    else:
        lines.append("- none")
    lines.append("")
    lines.append("## Fixed (not passed in base, passed in candidate)")
    lines.append("")
    if fixes:
        lines.extend(f"- **{cid}**" for cid in fixes)
    else:
        lines.append("- none")
    lines.append("")

    lines.append("## Case diff")
    lines.append("")
    lines.append("| case | group | base | candidate | failed assertions (candidate) |")
    lines.append("|---|---|---|---|---|")
    for cid in sorted(set(base_cases) | set(cand_cases)):
        b = base_cases.get(cid, {})
        c = cand_cases.get(cid, {})
        bad = [a.get("id") for a in c.get("assertions", []) if not a.get("passed")]
        lines.append(
            f"| {cid} | {c.get('group', b.get('group', ''))} | {b.get('status', 'missing')} "
            f"| {c.get('status', 'missing')} | {', '.join(bad[:4])} |"
        )
    lines.append("")

    lines.append("## Latency (samples aggregated by the runner; N/A metrics omitted unless present)")
    lines.append("")
    lines.append("| metric | base n | base p50 | base p95 | cand n | cand p50 | cand p95 | p50 delta | p95 delta |")
    lines.append("|---|---:|---:|---:|---:|---:|---:|---:|---:|")
    metric_names = sorted({
        *(((base.get("summary") or {}).get("latency") or {}).get("metrics") or {}).keys(),
        *(((cand.get("summary") or {}).get("latency") or {}).get("metrics") or {}).keys(),
    })
    for name in metric_names:
        bm = _metric(base, name) or {}
        cm = _metric(cand, name) or {}
        lines.append(
            f"| {name} | {bm.get('n')} | {bm.get('p50')} | {bm.get('p95')} | {cm.get('n')} "
            f"| {cm.get('p50')} | {cm.get('p95')} | {_pct_delta(bm.get('p50'), cm.get('p50'))} "
            f"| {_pct_delta(bm.get('p95'), cm.get('p95'))} |"
        )
    lines.append("")
    lines.append("No latency target is declared for replay in T1; these numbers are a reference "
                 "for later T2/T3 comparisons. They are synthetic-provider wall times, not model latency.")
    lines.append("")

    lines.append("## Tokens (synthetic replay usage; input excludes cacheRead/cacheWrite)")
    lines.append("")
    lines.append("| kind | base requests | base input | base output | base cacheRead | base cacheWrite "
                 "| cand requests | cand input | cand output | cand cacheRead | cand cacheWrite |")
    lines.append("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
    bt, ct = _sum_tokens(base), _sum_tokens(cand)
    for kind in sorted(set(bt) | set(ct)):
        b = bt.get(kind, {})
        c = ct.get(kind, {})
        lines.append(
            f"| {kind} | {b.get('requests', 0)} | {b.get('input', 0)} | {b.get('output', 0)} "
            f"| {b.get('cacheRead', 0)} | {b.get('cacheWrite', 0)} | {c.get('requests', 0)} "
            f"| {c.get('input', 0)} | {c.get('output', 0)} | {c.get('cacheRead', 0)} "
            f"| {c.get('cacheWrite', 0)} |"
        )
    lines.append("")
    lines.append("## Compatibility / comparability")
    lines.append("")
    if problems:
        lines.extend(f"- **PROBLEM**: {p}" for p in problems)
    else:
        lines.append("- environment, model, seed, case ids and data/case hashes match")
    lines.append("")
    lines.append("Exit status: " + ("FAIL" if (problems or regressions) else "OK"))
    lines.append("")

    markdown = "\n".join(lines) + "\n"
    out = Path(args.out) if args.out else cand_path.parent / "diff.md"
    out.write_text(markdown, encoding="utf-8")
    print(markdown.split("## Case diff")[0])
    print(f"diff written to {out}")

    return 1 if (problems or regressions) else 0


if __name__ == "__main__":
    sys.exit(main())
