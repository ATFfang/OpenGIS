"""T1 replay mode: deterministic local Provider + real Pi/ToolRuntime + real map handlers.

This module never talks to a real model.  Every model turn comes from the case's
scripted actions, while the real execution chain still runs:

    OpenGISAgent -> PiBridge -> node electron/agent/pi.ts (Pi SDK)
        -> ToolRuntime (permissions, schema, archive)
            -> Python executor child (execute_code / run_script_file)
            -> headless renderer mapHost.ts (real mapStore + real map handlers)

A run also writes the normal RunArchive (events/tool_calls/llm_usage) so the
benchmark builds on production telemetry rather than a parallel mock log.
"""

from __future__ import annotations

import asyncio
import json
import os
import random
import shutil
import subprocess
import sys
import tempfile
import time
from dataclasses import replace
from pathlib import Path
from typing import Any

from .assertions import AssertionEvaluator, forbid_checks
from .cases import load_suite, select_cases
from .procmon import ProcessRecorder, install_popen_recorder
from .provider import ReplayProvider
from .sanitize import sanitize_payload, short_text, sha256_text

REPO_ROOT = Path(__file__).resolve().parents[3]
RUNNER_VERSION = "1.0.0"
REPORT_SCHEMA = "opengis.agent-bench.report.v1"
MODEL_ID = "bench-replay"
MODEL_CONFIG = {
    "id": MODEL_ID,
    "protocol": "openai",
    "baseUrl": "local-replay-provider",
    "temperature": 0,
    "maxTokens": 1024,
    "note": "synthetic local streaming provider; no external network",
}

_VITE_NODE = REPO_ROOT / "node_modules" / ".bin" / "vite-node"
_VITEST_CONFIG = REPO_ROOT / "vitest.config.ts"
_MAP_HOST = REPO_ROOT / "benchmarks" / "agent" / "runner" / "mapHost.ts"


# ---------------------------------------------------------------------------
# Placeholder expansion: {{repeat:N[:seed]}}
# ---------------------------------------------------------------------------

def _repeat_text(length: int, seed: int) -> str:
    rng = random.Random(seed)
    alphabet = "abcdefghijklmnopqrstuvwxyz0123456789 "
    return "".join(rng.choice(alphabet) for _ in range(length))


def expand_placeholders(value: Any) -> Any:
    if isinstance(value, str):
        import re

        def repl(match: "re.Match[str]") -> str:
            length = int(match.group(1))
            seed = int(match.group(2) or 42)
            return _repeat_text(length, seed)

        return re.sub(r"\{\{repeat:(\d+)(?::(\d+))?\}\}", repl, value)
    if isinstance(value, list):
        return [expand_placeholders(v) for v in value]
    if isinstance(value, dict):
        return {k: expand_placeholders(v) for k, v in value.items()}
    return value


# ---------------------------------------------------------------------------
# Map-host process helper
# ---------------------------------------------------------------------------

def _read_line_with_timeout(stream: Any, timeout: float) -> str:
    import threading
    import queue

    q: "queue.Queue[str]" = queue.Queue(maxsize=1)

    def read() -> None:
        try:
            q.put(stream.readline())
        except Exception as exc:  # pragma: no cover - defensive
            q.put(f"__ERROR__{exc}")

    thread = threading.Thread(target=read, daemon=True)
    thread.start()
    try:
        line = q.get(timeout=timeout)
    except Exception as exc:
        raise TimeoutError(f"map host did not print an endpoint in {timeout}s") from exc
    if line.startswith("__ERROR__"):
        raise RuntimeError(line)
    return line


def _build_map_calls(case: dict[str, Any], workspace: Path) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Expand the declarative initial state into real rpc.ui.map calls."""
    initial = dict(case.get("initial") or {})
    out_ops: list[dict[str, Any]] = list(initial.get("mapCalls") or [])
    for layer in initial.get("layers") or []:
        fixture = str(layer["fixture"])
        layer_id = str(layer.get("layer_id") or Path(fixture).stem.replace(".", "_"))
        path = workspace / fixture
        suffix = path.suffix.lower()
        params: dict[str, Any] = {"layer_id": layer_id,
                                  "name": layer.get("name") or layer_id}
        if layer.get("visible") is not None:
            params["visible"] = layer["visible"]
        if layer.get("appearance"):
            params["appearance"] = layer["appearance"]
        if layer.get("opacity") is not None:
            params["opacity"] = layer["opacity"]
        if suffix in (".geojson", ".json"):
            params["geojson"] = json.loads(path.read_text(encoding="utf-8"))
            out_ops.append({"method": "rpc.ui.map.add_layer_from_geojson", "params": params})
        else:
            params["path"] = str(path)
            out_ops.append({"method": "rpc.ui.map.add_layer", "params": params})
    return out_ops, {
        "viewState": initial.get("viewState"),
        "basemapVisible": initial.get("basemapVisible"),
        "labelsVisible": initial.get("labelsVisible"),
    }


def _read_jsonl(path: Path) -> list[dict[str, Any]]:
    if not path.exists():
        return []
    out = []
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            out.append(json.loads(line))
        except Exception:
            continue
    return out


# ---------------------------------------------------------------------------
# Core case execution
# ---------------------------------------------------------------------------

async def run_case_once(
    case: dict[str, Any],
    *,
    registry: Any,
    fixtures_template: Path,
    work_root: Path,
    out_dir: Path,
    repeat_index: int = 0,
    seed: int = 42,
) -> dict[str, Any]:
    from opengis_backend.agent.llm import LLMConfig
    from opengis_backend.agent.open_gis_agent import OpenGISAgent
    from opengis_backend.agent.governance.permission import (
        PermissionAction,
        PermissionDecision,
    )
    from opengis_backend.agent.governance.profile import AgentProfile
    from opengis_backend.tools.context import ToolContext
    from opengis_backend.agent.context.context_persistence import load_context

    case_id = case["id"]
    # T1 replay measures the migration-period one-shot Pi entry unless the
    # caller explicitly selects another runtime mode (e.g. after T2 lands).
    os.environ.setdefault("OPENGIS_PI_RUNTIME_MODE", "oneshot")
    # T1 cases address the canonical (pre-T5) tool names. T5's consolidated
    # schema is a separate candidate whose own benchmark comparison is T5's
    # acceptance evidence; keep it off unless the caller opts in.
    os.environ.setdefault("OPENGIS_CONSOLIDATED_TOOLS", "0")
    run_tag = f"{case_id}" if repeat_index == 0 else f"{case_id}.r{repeat_index}"
    workspace = work_root / run_tag
    if workspace.exists():
        shutil.rmtree(workspace)
    shutil.copytree(fixtures_template, workspace)
    trace_path = out_dir / "traces" / f"{run_tag}.json"

    expanded_script = expand_placeholders(case["script"])
    provider = ReplayProvider(expanded_script, model=MODEL_ID)
    provider.start()

    # Optional deterministic local stand-in for recorded external responses.
    # Nothing in replay ever reaches the public network.
    aux = case.get("aux") or {}
    overpass_server = None
    overpass_thread = None
    overpass_old_url = None
    overpass_module = None
    overpass_calls = 0
    if aux.get("overpassRecorded"):
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        import threading

        recorded = json.loads((workspace / str(aux["overpassRecorded"])).read_text(encoding="utf-8"))
        recorded_bytes = json.dumps(recorded, ensure_ascii=False).encode("utf-8")

        class _OverpassHandler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:  # noqa: D401
                return

            def do_POST(self) -> None:  # noqa: N802
                nonlocal overpass_calls
                length = int(self.headers.get("Content-Length") or 0)
                self.rfile.read(length) if length else None
                overpass_calls += 1
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(recorded_bytes)))
                self.end_headers()
                self.wfile.write(recorded_bytes)

        overpass_server = ThreadingHTTPServer(("127.0.0.1", 0), _OverpassHandler)
        overpass_thread = threading.Thread(target=overpass_server.serve_forever, daemon=True)
        overpass_thread.start()
        import opengis_backend.integrations.osm.overpass as overpass_module
        overpass_old_url = overpass_module.OVERPASS_URL
        overpass_module.OVERPASS_URL = (
            f"http://127.0.0.1:{overpass_server.server_port}/api/interpreter"
        )
        overpass_module._last_overpass_call = 0.0

    map_calls, initial_extra = _build_map_calls(case, workspace)
    map_config_path = workspace.parent / f".{run_tag}.map-config.json"
    snapshot_path = workspace.parent / f".{run_tag}.map-snapshot.json"
    event_log_path = workspace.parent / f".{run_tag}.map-events.jsonl"
    host_stderr_path = workspace.parent / f".{run_tag}.map-host.stderr.log"
    map_config = {
        "workspace": str(workspace),
        "snapshotPath": str(snapshot_path),
        "eventLogPath": str(event_log_path),
        "initial": {"mapCalls": map_calls, **initial_extra},
        "faults": case.get("faults") or {},
        "stubs": case.get("stubs") or {},
    }
    map_config_path.write_text(json.dumps(map_config, ensure_ascii=False), encoding="utf-8")

    host: subprocess.Popen[str] | None = None
    host_stderr = None
    recorder = ProcessRecorder()
    events: list[dict[str, Any]] = []
    turn_timings: list[dict[str, Any]] = []
    all_tool_results: list[dict[str, Any]] = []
    final_answers: list[str] = []
    run_status = "success"
    terminal_kind: str | None = None
    error_text: str | None = None
    cancelled = False
    context_snapshot: dict[str, Any] = {}

    # ------------------------------------------------------------------
    install_popen_recorder()

    def _make_agent() -> Any:
        checkpoints = case.get("checkpoints") or {}
        profile_name = checkpoints.get("profile") or "gis-build"
        profile = {
            "gis-build": AgentProfile.gis_build,
            "gis-plan": AgentProfile.gis_plan,
            "gis-explore": AgentProfile.gis_explore,
        }[profile_name]()
        overrides = checkpoints.get("permissionToolOverrides")
        if overrides:
            profile = replace(
                profile,
                metadata={**(profile.metadata or {}),
                          "permission_tool_overrides": dict(overrides)},
            )
        return OpenGISAgent(
            registry,
            protocol="openai",
            model=MODEL_ID,
            api_key="replay-not-a-secret",
            base_url=f"{provider.base_url}",
        ), profile

    agent, profile = _make_agent()
    conversation_id = f"bench-{case_id}"

    def _approval_callback(tool_name: str, args: dict[str, Any], decision: Any) -> Any:
        mode = (case.get("checkpoints") or {}).get("approval", "allow")
        if mode == "deny":
            return PermissionDecision(
                action=PermissionAction.DENY, reason="benchmark approval denied",
                rule="benchmark:deny",
            )
        return PermissionDecision(action=PermissionAction.ALLOW, rule=decision.rule)

    def _context() -> Any:
        return ToolContext(
            conversation_id=conversation_id,
            meta={
                "workspace_path": str(workspace),
                "conversation_id": conversation_id,
                "agent_profile": profile,
                "agent_options": {
                    "temperature": 0,
                    "max_tokens": 1024,
                    "code_timeout": 30,
                    "auto_condense": True,
                    **expand_placeholders(case.get("agentOptions") or {}),
                },
                "_approval_callback": _approval_callback,
                "_map_request": bootstrap,
            },
        )

    handshake_count = 0

    def bootstrap(method: str, params: dict[str, Any]) -> Any:
        nonlocal handshake_count
        if method != "rpc.agent.open_map_channel":
            raise RuntimeError(f"unexpected bootstrap method {method}")
        handshake_count += 1
        if host is None:
            raise RuntimeError("map host is not running")
        if current_endpoint["value"] is None:
            raise RuntimeError("map channel endpoint is not ready")
        return current_endpoint["value"]

    # ------------------------------------------------------------------
    async def _preload_context() -> None:
        """Seed a long conversation into the workspace context store."""
        seed_spec = case.get("initialContext")
        if not seed_spec:
            return
        from opengis_backend.agent.context.context_manager import ContextManager
        from opengis_backend.agent.context.context_persistence import save_context

        ctx_manager = ContextManager()
        turns = int(seed_spec.get("turns", 20))
        user_text = str(expanded_user_text(seed_spec.get("userText") or "Long bench turn"))
        assistant_text = str(expanded_user_text(seed_spec.get("assistantText") or "noted"))
        fixture_text = seed_spec.get("fixtureText")
        for index in range(turns):
            text = user_text.replace("{{i}}", str(index))
            if fixture_text and index == 0:
                text = text + "\n" + Path(str(workspace / fixture_text)).read_text(encoding="utf-8")
            ctx_manager.add_user_message(text)
            ctx_manager.add_assistant_message(assistant_text)
        if seed_spec.get("summary"):
            ctx_manager._summary = str(seed_spec["summary"])
            ctx_manager._summary_cutoff = min(2, len(ctx_manager.messages))
        save_context(str(workspace), conversation_id, ctx_manager)

    def expanded_user_text(value: str) -> str:
        return str(expand_placeholders(value))

    async def _drive_turn(turn_index: int, text: str) -> None:
        nonlocal agent, profile, run_status, terminal_kind, error_text, cancelled
        checkpoints = case.get("checkpoints") or {}
        if (case.get("restartAfterTurn") or []) and turn_index in case["restartAfterTurn"]:
            agent, profile = _make_agent()
        ctx = _context()
        submit_mono = time.monotonic()
        submit_epoch = time.time()
        record: dict[str, Any] = {
            "turn": turn_index, "submitEpoch": submit_epoch,
            "firstTextMs": None, "firstToolMs": None, "terminalMs": None,
            "processReadyMs": None, "firstMapCommitMs": None,
            "answer": "", "status": "success", "events": 0,
        }
        answer_parts: list[str] = []
        saw_error = False
        saw_end = False

        cancel_after = checkpoints.get("cancelAfterMs")
        cancel_task = None
        if cancel_after and turn_index == int(checkpoints.get("cancelTurn", len(case["turns"]) - 1)):
            async def _cancel() -> None:
                nonlocal cancelled
                await asyncio.sleep(float(cancel_after) / 1000.0)
                cancelled = True
                loop = getattr(agent, "_current_loop", None)
                if loop is not None and hasattr(loop, "interrupt"):
                    try:
                        loop.interrupt()
                    except Exception:
                        pass
                executor = getattr(agent, "current_executor", None)
                if executor is not None:
                    for fn in ("interrupt", "cleanup"):
                        try:
                            getattr(executor, fn)()
                        except Exception:
                            pass
                provider.release()
            cancel_task = asyncio.create_task(_cancel())
        elif checkpoints.get("releaseAfterMs"):
            async def _release() -> None:
                await asyncio.sleep(float(checkpoints["releaseAfterMs"]) / 1000.0)
                provider.release()
            cancel_task = asyncio.create_task(_release())

        gen = agent.run(text, ctx)
        try:
            async for event in gen:
                now = time.monotonic()
                etype = getattr(event.type, "value", str(event.type))
                data = event.data
                record["events"] += 1
                events.append({
                    "turn": turn_index, "type": etype, "data": data,
                    "atMs": round((now - submit_mono) * 1000, 3),
                })
                if etype == "stream_delta" and isinstance(data, dict):
                    content = data.get("content")
                    if isinstance(content, str) and content:
                        answer_parts.append(content)
                        if record["firstTextMs"] is None:
                            record["firstTextMs"] = round((now - submit_mono) * 1000, 3)
                elif etype == "tool_start" and isinstance(data, dict):
                    if record["firstToolMs"] is None:
                        record["firstToolMs"] = round((now - submit_mono) * 1000, 3)
                elif etype == "tool_result" and isinstance(data, dict):
                    all_tool_results.append({
                        "name": data.get("name"),
                        "callId": data.get("call_id"),
                        "content": data.get("output"),
                        "error": data.get("error"),
                        "durationMs": data.get("duration_ms"),
                        "metadata": data.get("metadata"),
                    })
                elif etype == "error":
                    saw_error = True
                    error_text = str(data.get("error") if isinstance(data, dict) else data)
                elif etype == "stream_end":
                    saw_end = True
                    if isinstance(data, dict):
                        terminal_kind = data.get("terminal_kind")
        except asyncio.CancelledError:
            cancelled = True
            raise
        except Exception as exc:  # noqa: BLE001 - benchmark boundary
            saw_error = True
            error_text = f"{type(exc).__name__}: {exc}"
        finally:
            if cancel_task is not None:
                cancel_task.cancel()
                with contextlib_suppress():
                    await cancel_task
            try:
                await gen.aclose()
            except Exception:
                pass

        record["answer"] = "".join(answer_parts)
        final_answers.append(record["answer"])
        record["terminalMs"] = round((time.monotonic() - submit_mono) * 1000, 3)
        pi_spawn = next((s for s in recorder.spawns if s["kind"] == "pi-runtime"), None)
        # Process-ready is measured from this turn's submit to the first Pi spawn.
        if pi_spawn is not None:
            record["processReadyMs"] = round(
                (pi_spawn["t"] - (submit_mono - recorder._t0)) * 1000, 3
            )
        turn_timings.append(record)
        if saw_error or not saw_end:
            run_status = "cancelled" if cancelled else "error"
            record["status"] = run_status
        else:
            record["status"] = "success"
            if run_status not in ("error", "cancelled"):
                run_status = "success"

    # ------------------------------------------------------------------
    class _Suppress:
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return True

    def contextlib_suppress() -> _Suppress:
        return _Suppress()

    # ------------------------------------------------------------------
    map_events_holder: list[dict[str, Any]] = []
    current_endpoint: dict[str, Any] = {"value": None}
    archive_summary: dict[str, Any] = {}
    usage_snapshot: dict[str, Any] = {}

    try:
        with recorder:
            host_stderr = host_stderr_path.open("w", encoding="utf-8")
            host_env = {**os.environ, "BENCH_MAP_CONFIG": str(map_config_path),
                        "ELECTRON_RUN_AS_NODE": "1"}
            host = subprocess.Popen(
                [str(_VITE_NODE), "-c", str(_VITEST_CONFIG), str(_MAP_HOST)],
                cwd=str(REPO_ROOT), env=host_env, stdin=subprocess.PIPE,
                stdout=subprocess.PIPE, stderr=host_stderr, text=True,
            )
            endpoint_line = _read_line_with_timeout(host.stdout, 20.0)
            if not endpoint_line.strip():
                raise RuntimeError("map host closed stdout before printing an endpoint")
            current_endpoint["value"] = json.loads(endpoint_line)["endpoint"]

            await _preload_context()
            async with asyncio.timeout(max(1.0, float(case["timeoutMs"]) / 1000.0)):
                for turn_index, turn in enumerate(case["turns"]):
                    if turn_index > 0:
                        # Each agent.run() builds a fresh Pi session/map route;
                        # the single-use channel handshake is per run.
                        assert host.stdin is not None
                        host.stdin.write(json.dumps({"op": "new-channel"}) + "\n")
                        host.stdin.flush()
                        next_line = _read_line_with_timeout(host.stdout, 20.0)
                        if not next_line.strip():
                            raise RuntimeError("map host did not open the next channel")
                        current_endpoint["value"] = json.loads(next_line)["endpoint"]
                    recorder.spawns.clear()
                    await _drive_turn(turn_index, expand_placeholders(str(turn)))
    except TimeoutError:
        run_status = "error"
        error_text = error_text or "benchmark case timeout"
    except Exception as exc:  # noqa: BLE001
        run_status = "error"
        error_text = f"{type(exc).__name__}: {exc}"
    finally:
        try:
            if host is not None and host.stdin is not None:
                host.stdin.close()
            if host is not None:
                try:
                    host.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    host.kill()
                    host.wait(timeout=5)
        except Exception:
            pass
        if host_stderr is not None:
            host_stderr.close()
        provider.stop()
        if overpass_module is not None and overpass_old_url is not None:
            overpass_module.OVERPASS_URL = overpass_old_url
        if overpass_server is not None:
            overpass_server.shutdown()
            overpass_server.server_close()
        if overpass_thread is not None:
            overpass_thread.join(timeout=3)

    # ------------------------------------------------------------------
    map_snapshot: dict[str, Any] = {}
    if snapshot_path.exists():
        try:
            map_snapshot = json.loads(snapshot_path.read_text(encoding="utf-8"))
        except Exception:
            map_snapshot = {}
    map_events_holder = _read_jsonl(event_log_path)

    # map writes counted by the map host (actual store mutations)
    map_writes = int(map_snapshot.get("mapWrites", 0)) if map_snapshot else 0
    if map_snapshot:
        map_snapshot["mapWrites"] = map_writes

    # ---- archive (production telemetry) ------------------------------
    runs_root = workspace / ".opengis" / "runs"
    archive_runs: list[dict[str, Any]] = []
    artifacts_total = 0
    archive_llm_tokens = 0
    archive_tool_calls = 0
    archive_events = 0
    if runs_root.exists():
        for run_dir in sorted(p for p in runs_root.iterdir() if p.is_dir()):
            try:
                meta = json.loads((run_dir / "meta.json").read_text(encoding="utf-8"))
            except Exception:
                meta = {}
            tool_calls = _read_jsonl(run_dir / "tool_calls.jsonl")
            latest_calls = {}
            for row in tool_calls:
                if row.get("call_id"):
                    latest_calls[str(row["call_id"])] = row
            terminal_calls = [r for r in latest_calls.values()
                              if r.get("status") not in (None, "running")]
            llm = _read_jsonl(run_dir / "llm_usage.jsonl")
            events_rows = _read_jsonl(run_dir / "events.jsonl")
            artifacts = _read_jsonl(run_dir / "artifacts.jsonl")
            archive_runs.append({
                "runId": run_dir.name,
                "status": meta.get("status"),
                "model": meta.get("model"),
                "stepCount": meta.get("step_count"),
                "toolCallCount": len(terminal_calls),
                "llmTurnCount": len(llm),
                "eventCount": len(events_rows),
                "artifactCount": len(artifacts),
                "llmPromptTokens": sum(int((r.get("usage") or {}).get("prompt_tokens") or 0) for r in llm),
                "llmTotalTokens": sum(int((r.get("usage") or {}).get("total_tokens") or 0) for r in llm),
                "error": meta.get("error"),
            })
            artifacts_total += len(artifacts)
            archive_llm_tokens += sum(int((r.get("usage") or {}).get("prompt_tokens") or 0) for r in llm)
            archive_tool_calls += len(terminal_calls)
            archive_events += len(events_rows)

    # ---- context snapshot --------------------------------------------
    try:
        ctx_obj = load_context(str(workspace), conversation_id)
        if ctx_obj is not None:
            context_snapshot = {
                "messageCount": len(ctx_obj.messages),
                "summary": ctx_obj._summary or "",
                "summaryCutoff": ctx_obj._summary_cutoff,
                "messages": ctx_obj.messages,
            }
    except Exception:
        context_snapshot = {}

    # ---- tokens ------------------------------------------------------
    def _usage_bucket(requests: list[dict[str, Any]]) -> dict[str, dict[str, int]]:
        out: dict[str, dict[str, int]] = {}
        for req in requests:
            bucket = out.setdefault(str(req.get("kind") or "business"),
                                    {"requests": 0, "input": 0, "output": 0,
                                     "cacheRead": 0, "cacheWrite": 0})
            usage = req.get("usage") or {}
            details = usage.get("prompt_tokens_details") or {}
            prompt = int(usage.get("prompt_tokens") or 0)
            cache_read = int(details.get("cached_tokens") or 0)
            cache_write = int(details.get("cache_write_tokens") or 0)
            bucket["requests"] += 1
            bucket["input"] += max(0, prompt - cache_read - cache_write)
            bucket["output"] += int(usage.get("completion_tokens") or 0)
            bucket["cacheRead"] += cache_read
            bucket["cacheWrite"] += cache_write
        return out

    tokens_by_kind = _usage_bucket(provider.requests)

    # ---- timing ------------------------------------------------------
    primary = turn_timings[0] if turn_timings else {}
    first_map_commit_ms = None
    if turn_timings:
        submit_epoch_ms = turn_timings[0]["submitEpoch"] * 1000.0
        first_ok = next((e for e in map_events_holder
                         if e.get("type") == "map.end" and e.get("ok")
                         and not e.get("readOnly")
                         and float(e.get("epochMs", 0)) >= submit_epoch_ms), None)
        if first_ok:
            first_map_commit_ms = round(
                float(first_ok.get("epochMs", 0)) - turn_timings[0]["submitEpoch"] * 1000.0, 3
            )
            turn_timings[0]["firstMapCommitMs"] = first_map_commit_ms
    timings = {
        "submitMs": 0.0,
        "queueWaitMs": None,  # replay bypasses the desktop queue (recorded as N/A)
        "processReadyMs": primary.get("processReadyMs"),
        "firstTextMs": next((t.get("firstTextMs") for t in turn_timings if t.get("firstTextMs") is not None), None),
        "firstToolMs": next((t.get("firstToolMs") for t in turn_timings if t.get("firstToolMs") is not None), None),
        "firstMapCommitMs": first_map_commit_ms,
        "firstFrameMs": None,  # replay has no MapLibre frame; desktop mode fills this
        "terminalMs": sum(float(t.get("terminalMs") or 0) for t in turn_timings),
    }

    # ---- evaluate ----------------------------------------------------
    context_public = {
        "messageCount": context_snapshot.get("messageCount", 0),
        "summary": context_snapshot.get("summary", ""),
        "summaryCutoff": context_snapshot.get("summaryCutoff", 0),
    }
    eval_ctx = {
        "store": map_snapshot,
        "tools": all_tool_results,
        "requests": provider.requests,
        "workspace": str(workspace),
        "finalAnswer": final_answers[-1] if final_answers else "",
        "runStatus": run_status if turn_timings else "error",
        "terminalKind": terminal_kind,
        "artifactCount": artifacts_total,
        "context": context_public,
    }
    evaluator = AssertionEvaluator(eval_ctx)
    assertions = [evaluator.evaluate(check) for check in case["expect"]]
    assertions += [evaluator.evaluate(check) for check in forbid_checks(case["forbid"])]

    # Harness invariants: the scripted conversation actually ran out and the
    # local provider saw no unexpected request.
    script_consumed = provider.remaining == 0
    assertions.append({
        "id": "harness.scriptConsumed", "kind": "harness", "passed": script_consumed,
        "detail": f"remaining scripted actions={provider.remaining}",
    })
    assertions.append({
        "id": "harness.providerClean", "kind": "harness",
        "passed": not provider.errors,
        "detail": "; ".join(provider.errors[:3]) or "no unexpected provider requests",
    })
    assertions.append({
        "id": "harness.requestsObserved", "kind": "harness",
        "passed": len(provider.requests) > 0,
        "detail": f"{len(provider.requests)} provider request(s)",
    })

    failed = [a for a in assertions if not a["passed"]]
    expects_non_success_run = any(
        isinstance(c, dict) and c.get("kind") == "runStatus" and c.get("value") != "success"
        for c in case["expect"]
    )
    run_ok = run_status == "success" or expects_non_success_run
    status = "passed" if not failed and run_ok else "failed"

    # ---- trace (sanitized, compact) ----------------------------------
    trace = {
        "caseId": case_id,
        "repeat": repeat_index,
        "mode": "replay",
        "runStatus": run_status,
        "error": short_text(error_text, 500) if error_text else None,
        "turns": [
            {k: v for k, v in t.items() if k not in ("events",)}
            for t in turn_timings
        ],
        "timingsMs": timings,
        "events": [
            {
                "i": i, "turn": e.get("turn"), "type": e.get("type"), "atMs": e.get("atMs"),
                "summary": _event_summary(e),
            }
            for i, e in enumerate(events)
        ],
        "toolCalls": [
            {
                "name": t.get("name"), "callId": t.get("callId"),
                "error": short_text(t.get("error"), 300) if t.get("error") else None,
                "durationMs": t.get("durationMs"),
                "argKeys": sorted(list((t.get("metadata") or {}).get("permission", {})))[:5],
                "resultPreview": short_text(t.get("content"), 500),
            }
            for t in all_tool_results
        ],
        "map": {
            "dispatches": map_snapshot.get("dispatches", []),
            "mapWrites": map_writes,
            "engineCalls": map_snapshot.get("engineCalls", []),
            "finalLayers": [
                {"id": layer.get("id"), "visible": layer.get("visible"),
                 "renderType": (layer.get("style") or {}).get("renderType"),
                 "opacity": (layer.get("style") or {}).get("opacity")}
                for layer in (map_snapshot.get("layers") or [])
            ],
            "store": sanitize_payload(map_snapshot) if map_snapshot else None,
        } if map_snapshot else None,
        "requests": [
            {
                "seq": req.get("seq"), "kind": req.get("kind"),
                "tools": len((req.get("body") or {}).get("tools") or []),
                "messageCount": len((req.get("body") or {}).get("messages") or []),
                "bodySha256": sha256_text(json.dumps(req.get("body") or {}, sort_keys=True)),
                "usage": req.get("usage"),
            }
            for req in provider.requests
        ],
        "archive": {
            "runs": archive_runs,
            "toolCallCount": archive_tool_calls,
            "eventCount": archive_events,
            "promptTokens": archive_llm_tokens,
        },
        "context": context_public,
        "scriptConsumed": script_consumed,
    }
    process_summary = recorder.summary()
    try:
        import resource
        ru = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
        rss_mb = ru / (1024.0 * 1024.0) if sys.platform == "darwin" else ru / 1024.0
        if rss_mb > 0:
            process_summary["peakRssMb"] = round(max(rss_mb, process_summary.get("peakRssMb") or 0), 2)
            process_summary["peakRssSource"] = "getrusage(RUSAGE_CHILDREN).ru_maxrss"
    except Exception:
        pass
    trace["process"] = process_summary
    trace = sanitize_payload(trace, workspace=str(workspace))
    trace_path.parent.mkdir(parents=True, exist_ok=True)
    trace_path.write_text(json.dumps(trace, ensure_ascii=False, indent=1), encoding="utf-8")
    trace_sha = sha256_text(trace_path.read_text(encoding="utf-8"))

    result = {
        "id": case_id,
        "group": case["group"],
        "title": case["title"],
        "mode": "replay",
        "status": status,
        "assertions": assertions,
        "failure": ({
            "assertionId": failed[0]["id"],
            "message": failed[0]["detail"],
        } if failed else ({"assertionId": "run", "message": error_text or "run did not finish"} if status != "passed" else None)),
        "timingsMs": timings,
        "tokens": {
            "byKind": tokens_by_kind,
            "requests": len(provider.requests),
            "summaryRequests": sum(1 for r in provider.requests if r.get("kind") == "summary"),
            "cost": None,
            "costNote": "synthetic replay provider reports no pricing; null means unknown, not free",
            "archivePromptTokens": archive_llm_tokens,
        },
        "process": process_summary,
        "trace": {
            "file": f"traces/{run_tag}.json",
            "sha256": trace_sha,
            "events": len(events),
            "toolCalls": len(all_tool_results),
            "mapDispatches": len(map_snapshot.get("dispatches", [])) if map_snapshot else 0,
        },
        "repeat": repeat_index,
        "cold": repeat_index == 0,
        "keyPath": bool(case.get("keyPath")),
    }
    return result


def _event_summary(event: dict[str, Any]) -> Any:
    data = event.get("data")
    etype = event.get("type")
    if isinstance(data, dict):
        if etype == "stream_delta":
            return short_text(data.get("content"), 120)
        if etype == "tool_start":
            return {"name": data.get("name"), "callId": data.get("call_id")}
        if etype == "tool_result":
            return {"name": data.get("name"), "error": short_text(data.get("error"), 120)}
        if etype == "error":
            return short_text(data.get("error"), 300)
        return short_text(data, 300)
    return short_text(data, 300)


# ---------------------------------------------------------------------------
# Full suite runner
# ---------------------------------------------------------------------------

def _environment_fingerprint() -> tuple[str, str]:
    import hashlib

    base = REPO_ROOT
    h = hashlib.sha256()
    roots = [
        base / "electron" / "agent",
        base / "python-backend" / "opengis_backend" / "agent",
        base / "python-backend" / "opengis_backend" / "runs",
        base / "src" / "services" / "rpc" / "handlers" / "map",
        base / "src" / "stores" / "mapStore.ts",
        base / "benchmarks" / "agent" / "cases",
        base / "benchmarks" / "agent" / "runner",
    ]
    count = 0
    for root in roots:
        files = [root] if root.is_file() else sorted(root.rglob("*"))
        for path in files:
            if not path.is_file() or "__pycache__" in path.parts or path.suffix == ".pyc":
                continue
            h.update(str(path.relative_to(base)).encode())
            h.update(path.read_bytes())
            count += 1
    return h.hexdigest(), str(count)


async def run_suite(
    *,
    suite: str = "all",
    seed: int = 42,
    out_dir: Path,
    label: str = "run",
    repeat: int = 1,
    case_ids: list[str] | None = None,
    keep_work: bool = False,
) -> dict[str, Any]:
    from opengis_backend.tools.registry import ToolRegistry

    cases_dir = REPO_ROOT / "benchmarks" / "agent" / "cases"
    suite_data = load_suite(cases_dir)
    cases = select_cases(suite_data["cases"], suite=suite, case_ids=case_ids)
    out_dir = out_dir.resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    # Generate the shared deterministic fixture set once and copy per case.
    from benchmarks.agent.fixtures.generate import build_fixtures

    template = Path(tempfile.mkdtemp(prefix="opengis-bench-fixtures-"))
    fixture_catalog = build_fixtures(template, seed=seed)
    work_root = Path(tempfile.mkdtemp(prefix="opengis-bench-work-"))
    install_popen_recorder()

    registry = ToolRegistry()
    await registry.discover_and_load()

    # Replay is strictly offline: never let execute_code auto-pip-install a
    # missing import (the missing-dependency case asserts the real error).
    try:
        import opengis_backend.agent.execution.auto_install as _auto_install
        _auto_install.auto_install_missing = lambda *a, **k: None  # type: ignore[assignment]
    except Exception:
        pass

    started = time.time()
    results: list[dict[str, Any]] = []
    try:
        for repeat_index in range(max(1, repeat)):
            for case in cases:
                try:
                    result = await run_case_once(
                        case, registry=registry, fixtures_template=template,
                        work_root=work_root, out_dir=out_dir,
                        repeat_index=repeat_index, seed=seed,
                    )
                except Exception as exc:  # noqa: BLE001
                    result = {
                        "id": case["id"], "group": case["group"], "title": case["title"],
                        "mode": "replay", "status": "error",
                        "assertions": [{"id": "harness.crash", "kind": "harness",
                                        "passed": False, "detail": f"{type(exc).__name__}: {exc}"}],
                        "failure": {"assertionId": "harness.crash", "message": str(exc)},
                        "timingsMs": {}, "tokens": {}, "process": {},
                        "trace": {"file": None, "sha256": None, "events": 0,
                                  "toolCalls": 0, "mapDispatches": 0},
                        "repeat": repeat_index, "cold": repeat_index == 0,
                        "keyPath": bool(case.get("keyPath")),
                    }
                results.append(result)
                print(
                    f"[{label}] {result['id']} #{repeat_index + 1}/{repeat} "
                    f"{result['status']}" + ("" if result["status"] == "passed"
                                             else f" — {result.get('failure')}"),
                    flush=True,
                )
    finally:
        shutil.rmtree(template, ignore_errors=True)
        if not keep_work:
            shutil.rmtree(work_root, ignore_errors=True)

    report = build_report(
        cases=cases, results=results, label=label, seed=seed,
        suite=suite, case_set_hash=suite_data["caseSetHash"],
        fixture_catalog=fixture_catalog, out_dir=out_dir,
        started=started, repeat=repeat,
    )
    (out_dir / "report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return report


def _percentile(values: list[float], pct: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    if len(ordered) == 1:
        return ordered[0]
    rank = (len(ordered) - 1) * pct
    low = int(rank)
    high = min(low + 1, len(ordered) - 1)
    frac = rank - low
    return ordered[low] + (ordered[high] - ordered[low]) * frac


def build_report(
    *,
    cases: list[dict[str, Any]],
    results: list[dict[str, Any]],
    label: str,
    seed: int,
    suite: str,
    case_set_hash: str,
    fixture_catalog: dict[str, Any],
    out_dir: Path,
    started: float,
    repeat: int,
) -> dict[str, Any]:
    import platform
    import subprocess
    import sys as _sys

    by_id: dict[str, list[dict[str, Any]]] = {}
    for res in results:
        by_id.setdefault(res["id"], []).append(res)

    metric_names = ["processReadyMs", "firstTextMs", "firstToolMs",
                    "firstMapCommitMs", "terminalMs"]
    case_rows: list[dict[str, Any]] = []
    for case in cases:
        samples = sorted(by_id.get(case["id"], []), key=lambda r: r.get("repeat", 0))
        if not samples:
            case_rows.append({
                "id": case["id"], "group": case["group"], "title": case["title"],
                "status": "skipped", "assertions": [],
                "failure": {"assertionId": "not-executed", "message": "not executed"},
                "timingsMs": {}, "tokens": {}, "trace": {},
                "samples": [], "latency": {}, "keyPath": bool(case.get("keyPath")),
                "unexecuted": True,
            })
            continue
        first = samples[0]
        any_fail = any(s["status"] != "passed" for s in samples)
        status = "failed" if any_fail else first["status"]
        case_rows.append({
            "id": case["id"], "group": case["group"], "title": case["title"],
            "status": status,
            "assertions": first.get("assertions", []),
            "failure": next((s.get("failure") for s in samples if s.get("failure")), None),
            "timingsMs": first.get("timingsMs", {}),
            "tokens": first.get("tokens", {}),
            "process": first.get("process", {}),
            "trace": first.get("trace", {}),
            "samples": [
                {
                    "repeat": s.get("repeat"), "cold": s.get("cold"), "status": s.get("status"),
                    "timingsMs": s.get("timingsMs"), "tokens": s.get("tokens"),
                    "process": s.get("process"), "trace": s.get("trace"),
                    "failure": s.get("failure"),
                }
                for s in samples
            ],
            "latency": _latency_summary(samples, metric_names),
            "keyPath": bool(case.get("keyPath")),
            "unexecuted": False,
        })

    planned = len(cases)
    executed = sum(1 for c in case_rows if not c.get("unexecuted"))
    passed = sum(1 for c in case_rows if c["status"] == "passed")
    failed = sum(1 for c in case_rows if c["status"] in ("failed", "error"))
    unexecuted_rows = [c for c in case_rows if c.get("unexecuted")]
    by_group: dict[str, dict[str, int]] = {}
    for row in case_rows:
        g = by_group.setdefault(row["group"], {"planned": 0, "executed": 0, "passed": 0, "failed": 0})
        g["planned"] += 1
        if not row.get("unexecuted"):
            g["executed"] += 1
        if row["status"] == "passed":
            g["passed"] += 1
        elif row["status"] in ("failed", "error"):
            g["failed"] += 1

    # Latency aggregates over *samples* (key paths get repeat=20 in their run).
    repeated = [r for r in results]
    latency_overall = _latency_summary(repeated, metric_names)

    env_fp, env_files = _environment_fingerprint()
    try:
        git_head = subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=str(REPO_ROOT), text=True
        ).strip()
    except Exception:
        git_head = "unknown"
    try:
        electron_version = json.loads((REPO_ROOT / "package.json").read_text())[
            "devDependencies"]["electron"]
    except Exception:
        electron_version = "unknown"

    report = {
        "schemaVersion": REPORT_SCHEMA,
        "runnerVersion": RUNNER_VERSION,
        "label": label,
        "mode": "replay",
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "durationMs": round((time.time() - started) * 1000, 1),
        "seed": seed,
        "suite": suite,
        "repeat": repeat,
        "environment": {
            "os": platform.platform(),
            "machine": platform.machine(),
            "processor": platform.processor(),
            "python": platform.python_version(),
            "pythonExecutableReal": str(Path(_sys.executable).resolve()),
            "node": _node_version(),
            "electron": electron_version,
            "gitHead": git_head,
            "sourceFingerprint": env_fp,
            "sourceFiles": env_files,
            "model": MODEL_CONFIG,
            "temperature": 0,
            "dataHash": fixture_catalog.get("dataHash"),
            "fixtureFiles": len(fixture_catalog.get("files", [])),
            "caseSetHash": case_set_hash,
            "runnerVersion": RUNNER_VERSION,
            "coldWarm": "cold = first repeat of a case in this invocation, "
                        "warm = subsequent repeats",
        },
        "cases": case_rows,
        "summary": {
            "planned": planned,
            "executed": executed,
            "passed": passed,
            "failed": failed,
            "unexecuted": len(unexecuted_rows),
            "skipped": sum(1 for c in case_rows if c["status"] == "skipped"),
            "passRateAllPlanned": round(passed / planned, 4) if planned else None,
            "passRateExecuted": round(passed / executed, 4) if executed else None,
            "byGroup": by_group,
            "latency": latency_overall,
            "unexecutedCases": [
                {"id": c["id"], "reason": (c.get("failure") or {}).get("message")}
                for c in unexecuted_rows
            ],
        },
        "sanitization": {
            "applied": [
                "temp workspace paths replaced with <workspace>",
                "strings >4000 chars truncated with sha256 suffix",
                "secret-like tokens redacted",
                "no API credentials present (local replay provider)",
            ],
        },
    }
    return sanitize_payload(report, workspace=str(out_dir))


def _node_version() -> str:
    try:
        import subprocess
        return subprocess.check_output(["node", "--version"], text=True).strip()
    except Exception:
        return "unknown"


def _latency_summary(samples: list[dict[str, Any]], metrics: list[str]) -> dict[str, Any]:
    out: dict[str, Any] = {"samples": len(samples),
                           "failures": sum(1 for s in samples if s.get("status") != "passed"),
                           "metrics": {}}
    for metric in metrics:
        values = []
        for s in samples:
            value = (s.get("timingsMs") or {}).get(metric)
            if isinstance(value, (int, float)):
                values.append(float(value))
        out["metrics"][metric] = {
            "n": len(values),
            "p50": round(_percentile(values, 0.5), 3) if values else None,
            "p95": round(_percentile(values, 0.95), 3) if values else None,
        }
    return out


__all__ = ["run_suite", "run_case_once", "build_report", "expand_placeholders"]
