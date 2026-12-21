#!/usr/bin/env python3
"""``npm run bench:agent`` entrypoint.

Exit codes
----------
0  all executed deterministic assertions passed
1  at least one case failed (report still written)
2  usage/configuration error
3  requested mode not verified/executable in this environment (report written)
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
import time
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))


def _unverified_report(*, mode: str, reason: str, suite: str, seed: int,
                       out_dir: Path, label: str) -> dict:
    from benchmarks.agent.runner.cases import load_suite, select_cases
    from benchmarks.agent.runner.replay import _environment_fingerprint, RUNNER_VERSION

    suite_data = load_suite(REPO_ROOT / "benchmarks" / "agent" / "cases")
    cases = select_cases(suite_data["cases"], suite=suite)
    env_fp, count = _environment_fingerprint()
    rows = [
        {
            "id": c["id"], "group": c["group"], "title": c["title"],
            "status": "unverified", "assertions": [], "failure": None,
            "timingsMs": {}, "tokens": {}, "trace": {},
            "samples": [], "latency": {}, "keyPath": bool(c.get("keyPath")),
            "unexecuted": True,
            "reason": reason,
        }
        for c in cases
    ]
    by_group: dict[str, dict[str, int]] = {}
    for row in rows:
        g = by_group.setdefault(row["group"], {"planned": 0, "executed": 0, "passed": 0, "failed": 0})
        g["planned"] += 1
    return {
        "schemaVersion": "opengis.agent-bench.report.v1",
        "runnerVersion": RUNNER_VERSION,
        "label": label,
        "mode": mode,
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "seed": seed,
        "suite": suite,
        "repeat": 1,
        "environment": {
            "os": sys.platform,
            "python": sys.version.split()[0],
            "gitHead": "unknown",
            "sourceFingerprint": env_fp,
            "sourceFiles": count,
            "dataHash": None,
            "caseSetHash": suite_data["caseSetHash"],
            "model": {"id": "unverified"},
            "temperature": None,
        },
        "cases": rows,
        "summary": {
            "planned": len(rows), "executed": 0, "passed": 0, "failed": 0,
            "unexecuted": len(rows), "skipped": 0,
            "passRateAllPlanned": 0.0, "passRateExecuted": None,
            "byGroup": by_group,
            "latency": {"samples": 0, "failures": 0, "metrics": {}},
            "unexecutedCases": [{"id": c["id"], "reason": reason} for c in cases],
        },
        "unverified": {"executed": False, "reason": reason},
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="bench:agent",
        description="OpenGIS T1 agent benchmark (replay | desktop | live)",
    )
    parser.add_argument("--mode", choices=["replay", "desktop", "live"], default="replay")
    parser.add_argument("--suite", default="all",
                        help="all | key | group name(s) comma separated")
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--out", default="./bench-results/run",
                        help="output directory (report.json + traces/)")
    parser.add_argument("--label", default=None)
    parser.add_argument("--repeat", type=int, default=1,
                        help="repeat each selected case N times (key paths: 20)")
    parser.add_argument("--case", action="append", default=None,
                        help="explicit case id (repeatable)")
    parser.add_argument("--keep-work", action="store_true",
                        help="keep temporary workspaces (debug only)")
    parser.add_argument("--allow-live", action="store_true",
                        help="allow a live run against an authorized model endpoint")
    parser.add_argument("--model", default=None)
    parser.add_argument("--base-url", default=None)
    parser.add_argument("--protocol", default="openai")
    args = parser.parse_args(argv)

    out_dir = (Path.cwd() / args.out).resolve() if not Path(args.out).is_absolute() else Path(args.out)
    label = args.label or args.mode
    out_dir.mkdir(parents=True, exist_ok=True)

    if args.mode in ("desktop", "live"):
        if args.mode == "desktop":
            reason = (
                "desktop mode requires the Electron dev-mode CDP driver; it is not "
                "available in this delivery. No desktop case was executed; replay "
                "results must not be presented as desktop evidence."
            )
        else:
            import os
            key = os.getenv("OPENGIS_BENCH_API_KEY")
            if not args.allow_live or not key or not args.model or not args.base_url:
                missing = []
                if not args.allow_live:
                    missing.append("--allow-live")
                if not key:
                    missing.append("OPENGIS_BENCH_API_KEY")
                if not args.model:
                    missing.append("--model")
                if not args.base_url:
                    missing.append("--base-url")
                reason = (
                    "live mode unverified: missing " + ", ".join(missing) +
                    ". No external model call was made."
                )
            else:
                reason = (
                    "live mode runner is not implemented in this delivery; no "
                    "external model call was made."
                )
        report = _unverified_report(mode=args.mode, reason=reason, suite=args.suite,
                                    seed=args.seed, out_dir=out_dir, label=label)
        (out_dir / "report.json").write_text(
            json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        print(f"[{label}] {args.mode} unverified: {reason}")
        return 3

    from benchmarks.agent.runner.replay import run_suite

    report = asyncio.run(run_suite(
        suite=args.suite, seed=args.seed, out_dir=out_dir, label=label,
        repeat=args.repeat, case_ids=args.case, keep_work=args.keep_work,
    ))
    summary = report["summary"]
    print(
        f"[{label}] planned={summary['planned']} executed={summary['executed']} "
        f"passed={summary['passed']} failed={summary['failed']} "
        f"passRateAllPlanned={summary['passRateAllPlanned']}"
    )
    print(f"report: {out_dir / 'report.json'}")
    return 0 if summary["failed"] == 0 and summary["executed"] == summary["planned"] else 1


if __name__ == "__main__":
    sys.exit(main())
