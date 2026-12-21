"""JSON-RPC 2.0 protocol handler for WebSocket communication."""

import asyncio
import json
import logging
import traceback
import uuid
from typing import Any

import numpy as np
from fastapi import WebSocket, WebSocketDisconnect

from opengis_backend.agent.governance.permission import PermissionAction
from opengis_backend.agent.governance.permission_store import PermissionRuleStore
from opengis_backend.operations import OperationStore
from opengis_backend.runtime.constants import (  # noqa: E402 module-level import
    CLEANUP_FUTURE_TIMEOUT,
    DEFAULT_EXEC_TIMEOUT,
    MAX_EXEC_TIMEOUT,
    MIN_EXEC_TIMEOUT,
)
from opengis_backend.runs import RunArchive
from opengis_backend.sandbox.script_runner import ScriptRunner
from opengis_backend.tools.context import ToolContext
from opengis_backend.skills.discovery import UserSkillDiscovery, add_source_path
from opengis_backend.tools.registry import ToolRegistry
from opengis_backend.workspace import WorkspaceManager, WorkspaceManagerError

logger = logging.getLogger(__name__)



class NumpyEncoder(json.JSONEncoder):
    """JSON encoder that handles numpy types."""

    def default(self, obj):
        if isinstance(obj, np.integer):
            return int(obj)
        if isinstance(obj, np.floating):
            return float(obj)
        if isinstance(obj, np.ndarray):
            return obj.tolist()
        return super().default(obj)


def _looks_like_websocket_closed(exc: BaseException) -> bool:
    text = f"{exc.__class__.__module__}.{exc.__class__.__name__}: {exc}"
    return (
        "ClientDisconnected" in text
        or "ConnectionClosed" in text
        or "WebSocketDisconnect" in text
        or "Cannot call \"send\"" in text
        or "Unexpected ASGI message" in text
    )


def _normalise_workspace(path: str | None) -> str:
    """Canonicalise a workspace path for use as a lock key.

    Returned value is the resolved absolute path with forward slashes,
    or the sentinel ``"<no-workspace>"`` for orphan runs. Using a
    sentinel (rather than None) means two concurrent workspace-less
    chats still serialise — they share the sidecar's subprocess pool
    and must not race on cwd / archive dirs.
    """
    if not path:
        return "<no-workspace>"
    try:
        from pathlib import Path

        return str(Path(path).expanduser().resolve()).replace("\\", "/")
    except Exception:
        return str(path).replace("\\", "/")


_TITLED_FILE = ".opengis/titled_conversations.json"


def _load_titled_set(workspace: str) -> set[str]:
    """Load the set of conversation IDs that already have auto-generated titles."""
    from pathlib import Path

    try:
        path = Path(workspace) / _TITLED_FILE
        if not path.exists():
            return set()
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, list):
            return set(data)
        return set()
    except Exception as e:
        logger.warning("Failed to load titled conversations from %s: %s", workspace, e)
        return set()


def _save_titled_set(workspace: str, titled: set[str]) -> None:
    """Persist the set of titled conversation IDs to disk."""
    from pathlib import Path

    try:
        path = Path(workspace) / _TITLED_FILE
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(list(titled), ensure_ascii=False, indent=2), encoding="utf-8")
        logger.debug("Titled conversations saved: %d entries", len(titled))
    except Exception as e:
        logger.warning("Failed to save titled conversations to %s: %s", workspace, e)


# Binary file extensions that should NOT be injected as text context.
_BINARY_EXTENSIONS = frozenset(
    {
        ".tif",
        ".tiff",
        ".geotiff",
        ".png",
        ".jpg",
        ".jpeg",
        ".gif",
        ".bmp",
        ".ico",
        ".webp",
        ".pdf",
        ".doc",
        ".docx",
        ".xls",
        ".xlsx",
        ".ppt",
        ".pptx",
        ".zip",
        ".tar",
        ".gz",
        ".bz2",
        ".7z",
        ".rar",
        ".shp",
        ".shx",
        ".dbf",
        ".prj",  # Shapefile components
        ".gpkg",
        ".sqlite",
        ".db",
        ".nc",
        ".hdf",
        ".hdf5",
        ".h5",  # NetCDF / HDF
        ".bin",
        ".dat",
        ".exe",
        ".dll",
        ".so",
        ".dylib",
        ".mp3",
        ".mp4",
        ".wav",
        ".avi",
        ".mov",
        ".parquet",
        ".feather",
        ".arrow",
    }
)


class RpcHandler:
    """
    Handles JSON-RPC 2.0 messages over WebSocket.

    Supports:
    - Request/response (with id)
    - Notifications (without id, server → client push)
    - Streaming responses via notifications

    This class is the WebSocket-facing coordinator; typed payload models live
    under :mod:`opengis_backend.runtime.protocol_types`.
    """

    def __init__(
        self, websocket: WebSocket, tool_registry: ToolRegistry
    ):
        self.ws = websocket
        self._ws_write_lock = asyncio.Lock()  # Protect concurrent send_text
        self.tool_registry = tool_registry
        # Reusable agent instance — built lazily once we know the LLM config.
        # D2: per-workspace serial lock. Key is the normalised workspace
        # path (or "<no-workspace>" for orphan runs). We reject rather
        # than queue a second Send on the same workspace to keep the
        # state model simple — mirrors the decision in MEMORY ADR-009.
        # Workspace manager — shared across runs, stateless.
        self._workspace_manager = WorkspaceManager()
        # ScriptRunner — user-authored scripts bypass the LLM and run in
        # the same subprocess sandbox the agent uses. Instantiated lazily
        # so the notify_fn closure sees the final self._safe_notify.
        self._script_runner: ScriptRunner | None = None
        self._current_script_task: asyncio.Task | None = None
        # Capture the event loop the websocket lives on; sandbox-thread
        # callbacks need it to schedule notifications.
        try:
            self._loop: asyncio.AbstractEventLoop | None = asyncio.get_running_loop()
        except RuntimeError:
            self._loop = None
        self._pending_client_requests: dict[str, asyncio.Future] = {}
        self._closed = False
        self._method_handlers = {
            # rpc.* channel: synchronous command / query.
            "rpc.fs.load_file": self._handle_load_file,
            "rpc.fs.get_file_info": self._handle_get_file_info,
            "rpc.tool.list": self._handle_tool_list,
            "rpc.tool.execute": self._handle_tool_execute,
            "rpc.user_skill.list": self._handle_user_skill_list,
            "rpc.user_skill.load": self._handle_user_skill_load,
            "rpc.user_skill.add_source": self._handle_user_skill_add_source,
            "rpc.code.run_script": self._handle_run_script,
            "rpc.code.cancel_script": self._handle_cancel_script,
            # user_instructions — global personalization prompt.
            "user_instructions.get": self._handle_ui_get,
            "user_instructions.set": self._handle_ui_set,
            # Workspace / run inspection and control.
            "rpc.workspace.revert_run": self._handle_workspace_revert_run,
            "rpc.runs.list": self._handle_runs_list,
            "rpc.runs.get": self._handle_runs_get,
            "rpc.agent.permissions.rules.list": self._handle_agent_permission_rules_list,
            "rpc.agent.permissions.rules.add": self._handle_agent_permission_rules_add,
            "rpc.agent.permissions.rules.remove": self._handle_agent_permission_rules_remove,
            "rpc.operations.list": self._handle_operations_list,
            "rpc.operations.get": self._handle_operations_get,
            "rpc.operations.preferences.set": self._handle_operation_preferences_set,
            # chat.* channel: long-running conversation turn (streams via notifications)
            # debug channel: runtime log level control
            "rpc.debug.set_log_level": self._handle_set_log_level,
            "rpc.debug.get_log_level": self._handle_get_log_level,
        }
    def mark_closed(self) -> None:
        """Mark this websocket handler as closed and unblock pending UI requests."""
        self._closed = True
        for fut in list(self._pending_client_requests.values()):
            if not fut.done():
                fut.cancel()
        self._pending_client_requests.clear()

    async def shutdown(self) -> None:
        """Best-effort cleanup for websocket disconnect/app shutdown."""
        self.mark_closed()
        try:
            if self._script_runner is not None:
                self._script_runner.cancel()
        except Exception:
            logger.debug("script runner shutdown cancel failed", exc_info=True)

    async def handle_message(self, raw: str) -> None:
        """Parse and route a JSON-RPC message."""
        if self._loop is None:
            self._loop = asyncio.get_running_loop()

        try:
            data = json.loads(raw)
        except json.JSONDecodeError:
            await self._send_error(None, -32700, "Parse error: invalid JSON")
            return

        if data.get("jsonrpc") != "2.0":
            await self._send_error(data.get("id"), -32600, "Invalid Request: missing jsonrpc 2.0")
            return

        method = data.get("method")
        params = data.get("params", {})
        request_id = data.get("id")

        if request_id is not None and not method and request_id in self._pending_client_requests:
            fut = self._pending_client_requests.pop(request_id)
            if not fut.done():
                if data.get("error") is not None:
                    fut.set_exception(RuntimeError(str(data.get("error"))))
                else:
                    fut.set_result(data.get("result"))
            return

        if not method:
            await self._send_error(request_id, -32600, "Invalid Request: missing method")
            return

        handler = self._method_handlers.get(method)
        if not handler:
            await self._send_error(request_id, -32601, f"Method not found: {method}")
            return

        try:
            result = await handler(params)
            if request_id is not None:
                await self._send_result(request_id, result)
        except ValueError as e:
            # 参数错误 - 客户端可修正
            traceback.print_exc()
            if request_id is not None:
                await self._send_error(request_id, -32602, f"Invalid params: {str(e)}")
        except KeyError as e:
            # 缺少必需字段
            traceback.print_exc()
            if request_id is not None:
                await self._send_error(request_id, -32602, f"Missing field: {str(e)}")
        except Exception as e:
            # 未预期错误 - 记录完整 traceback
            traceback.print_exc()
            if request_id is not None:
                await self._send_error(request_id, -32603, f"Internal error: {str(e)}")

    # ─── Method Handlers ───

    async def _handle_load_file(self, params: dict) -> Any:
        path = params.get("path")
        if not path:
            raise ValueError("Missing required parameter: path")
        return {
            "status": "not_implemented",
            "message": f"File loading not yet implemented for: {path}",
        }

    async def _handle_get_file_info(self, params: dict) -> Any:
        path = params.get("path")
        if not path:
            raise ValueError("Missing required parameter: path")
        return {
            "status": "not_implemented",
            "message": f"File info not yet implemented for: {path}",
        }

    async def _handle_tool_list(self, params: dict) -> Any:
        tools = [s.to_dict() for s in self.tool_registry.list_all()]
        return {"tools": tools}

    async def _handle_tool_execute(self, params: dict) -> Any:
        name = params.get("name")
        args = params.get("args", {})
        if not name:
            raise ValueError("Missing required parameter: name")

        tool_timeout = 50.0
        # Tools triggered directly (not via agent) still get a ToolContext
        # so context-aware display tools work end-to-end.
        workspace_path = params.get("workspace_path") or params.get("workspace")
        ctx = ToolContext(
            notify_fn=self._safe_notify,
            request_fn=self._safe_request,
            meta={"workspace_path": workspace_path} if workspace_path else {},
        )
        try:
            result = await asyncio.wait_for(
                self.tool_registry.execute(name, args, context=ctx),
                timeout=tool_timeout,
            )
            return result
        except TimeoutError:
            return {
                "success": False,
                "error": (
                    f"Tool '{name}' timed out after {tool_timeout}s. "
                    "The operation may be too complex for the tool."
                ),
            }

    async def _handle_user_skill_list(self, params: dict) -> Any:
        workspace_path = params.get("workspace_path") or None
        skills = UserSkillDiscovery(workspace_path=workspace_path).list()
        return {"skills": [item.to_dict() for item in skills]}

    async def _handle_user_skill_load(self, params: dict) -> Any:
        name = params.get("name")
        if not name:
            raise ValueError("Missing required parameter: name")
        workspace_path = params.get("workspace_path") or None
        info = UserSkillDiscovery(workspace_path=workspace_path).require(str(name))
        return {"skill": info.to_dict(include_content=True)}

    async def _handle_user_skill_add_source(self, params: dict) -> Any:
        source_path = params.get("path") or params.get("source_path")
        if not source_path:
            raise ValueError("Missing required parameter: path")
        workspace_path = params.get("workspace_path") or None
        scope = str(params.get("scope") or "workspace")
        result = add_source_path(str(source_path), workspace_path=workspace_path, scope=scope)
        skills = UserSkillDiscovery(workspace_path=workspace_path).list()
        return {**result, "skills": [item.to_dict() for item in skills]}

    # ─── Script Runner (user-authored scripts in the agent's sandbox) ───

    def _ensure_script_runner(self) -> ScriptRunner:
        if self._script_runner is None:
            self._script_runner = ScriptRunner(
                tool_registry=self.tool_registry,
                notify_fn=self._safe_notify,
                request_fn=self._safe_request,
            )
        return self._script_runner

    async def _handle_run_script(self, params: dict) -> Any:
        """Run a user-authored Python script in the subprocess sandbox.

        Params
        ------
        code           str — required.  The Python source to execute.
        workspace_path str — optional.  Child cwd; defaults to sidecar cwd.
        run_id         str — optional.  Correlation id (auto-gen if missing).
        exec_timeout   float — optional.  Per-run budget (s). Default 600.

        Returns
        -------
        dict with ok/run_id/output/logs/error/duration_ms, identical to
        the final ``rpc.code.script_done`` notification. Caller can use
        either the response or the notification — both are authoritative.
        """
        code = params.get("code")
        if not code or not isinstance(code, str):
            raise ValueError("Missing required parameter: code (str)")
        workspace_path = params.get("workspace_path") or None
        run_id = params.get("run_id") or None
        try:
            exec_timeout = float(params.get("exec_timeout", DEFAULT_EXEC_TIMEOUT))
        except (TypeError, ValueError):
            exec_timeout = DEFAULT_EXEC_TIMEOUT
        exec_timeout = min(max(exec_timeout, MIN_EXEC_TIMEOUT), MAX_EXEC_TIMEOUT)  # 1s..1h hard cap

        runner = self._ensure_script_runner()
        if runner.is_running:
            return {
                "ok": False,
                "error": "another_script_running",
                "message": (
                    "A script is already running. Cancel it first via "
                    "rpc.code.cancel_script before starting another."
                ),
            }

        async def _drive() -> dict:
            return await runner.run(
                code,
                run_id=run_id,
                workspace_path=workspace_path,
                exec_timeout=exec_timeout,
            )

        # Track the task so cancel_script can find it (though the runner
        # itself also tracks via _current_executor and can be interrupted
        # from any thread).
        self._current_script_task = asyncio.create_task(_drive())
        try:
            return await self._current_script_task
        finally:
            self._current_script_task = None

    async def _handle_cancel_script(self, params: dict) -> Any:
        """Interrupt the currently-running script, if any."""
        if self._script_runner is None or not self._script_runner.is_running:
            return {"status": "idle"}
        cancelled = self._script_runner.cancel()
        return {"status": "cancelling" if cancelled else "idle"}









    # ── T8: steering / follow-up inputs for the active Pi run ──────────










    # ─── Debug: log level control ──────────────────────────────────────

    async def _handle_set_log_level(self, params: dict) -> Any:
        """Change the backend log level at runtime.

        Params: {"level": "DEBUG" | "INFO" | "WARNING" | "ERROR"}
        """
        import logging as _logging
        from opengis_backend.runtime.logging import set_level

        level_name = (params.get("level") or "INFO").upper()
        level = getattr(_logging, level_name, None)
        if level is None:
            return {"status": "error", "message": f"Unknown level: {level_name}"}

        set_level(level)
        return {"status": "ok", "level": level_name}

    async def _handle_get_log_level(self, params: dict) -> Any:
        """Return the current log level."""
        from opengis_backend.runtime.logging import get_level
        return {"status": "ok", "level": get_level()}

    # ─── Workspace: install built-in templates ───────────────────────


    async def _handle_workspace_revert_run(self, params: dict) -> Any:
        """Reset the workspace to a previous run's pre-run snapshot.

        Params
        ------
        workspace_path : str — required.
        run_id         : str — required.

        Returns {"status":"ok","reset_to":<sha>} or {"status":"error",...}.
        We refuse if a run is active on the workspace — the user must
        stop it first.
        """
        workspace = params.get("workspace_path")
        run_id = params.get("run_id")
        if not workspace or not run_id:
            raise ValueError("Missing required parameters: workspace_path, run_id")

        ra = RunArchive.load(workspace, run_id)
        if ra is None:
            return {"status": "not_found", "message": f"no archive for run_id={run_id}"}
        pre_sha = ra.meta.get("pre_sha")
        if not pre_sha:
            return {
                "status": "no_snapshot",
                "message": (
                    "this run has no pre-snapshot (workspace was not git-tracked when it started)."
                ),
            }
        try:
            self._workspace_manager.reset_hard(workspace, pre_sha)
        except WorkspaceManagerError as e:
            return {"status": "error", "message": str(e)}
        return {"status": "ok", "reset_to": pre_sha, "run_id": run_id}

    # ─── C3: run listing / inspection / replay ──────────────────────────────────────────

    async def _handle_runs_list(self, params: dict) -> Any:
        workspace = params.get("workspace_path")
        limit = int(params.get("limit", 50))
        runs = RunArchive.list_runs(workspace, limit=limit)
        return {
            "runs": [
                {
                    "run_id": r.run_id,
                    "status": r.status,
                    "prompt": r.prompt,
                    "created_at": r.created_at,
                    "finished_at": r.finished_at,
                    "step_count": r.step_count,
                    "pre_sha": r.pre_sha,
                    "post_sha": r.post_sha,
                }
                for r in runs
            ]
        }

    async def _handle_runs_get(self, params: dict) -> Any:
        workspace = params.get("workspace_path")
        run_id = params.get("run_id")
        if not run_id:
            raise ValueError("Missing required parameter: run_id")
        ra = RunArchive.load(workspace, run_id)
        if ra is None:
            return {"status": "not_found"}
        return {
            "status": "ok",
            "meta": ra.meta,
            "steps": ra.read_steps(),
            "tool_calls": ra.read_tool_calls(),
            "tool_call_events": ra.read_tool_call_events(),
            "artifacts": ra.read_artifacts(),
            "events": ra.read_events(),
            "message_parts": ra.read_message_parts(),
            "llm_usage": ra.read_llm_usage(),
        }

    def _operation_store(self, params: dict) -> OperationStore:
        workspace = params.get("workspace_path")
        if not workspace:
            raise ValueError("Missing required parameter: workspace_path")
        return OperationStore.from_workspace(workspace)

    async def _handle_operations_list(self, params: dict) -> Any:
        store = self._operation_store(params)
        query = str(params.get("query") or "")
        limit = int(params.get("limit") or 50)
        return {
            "status": "ok",
            "operation_root": str(store.root),
            "operation_roots": store.roots,
            "operations": store.list(query=query, limit=limit),
        }

    async def _handle_operations_get(self, params: dict) -> Any:
        operation_id = str(params.get("operation_id") or "").strip()
        if not operation_id:
            raise ValueError("Missing required parameter: operation_id")
        store = self._operation_store(params)
        operation = store.load(
            operation_id,
            include_readme=bool(params.get("include_readme", True)),
            include_code=bool(params.get("include_code", False)),
            max_code_chars=int(params.get("max_code_chars") or 40000),
        )
        return {"status": "ok", "operation": operation}

    async def _handle_operation_preferences_set(self, params: dict) -> Any:
        operation_id = str(params.get("operation_id") or "").strip()
        if not operation_id:
            raise ValueError("Missing required parameter: operation_id")
        preferences = self._operation_store(params).save_preferences(
            operation_id, params.get("choices"), params.get("prompt"),
        )
        return {"success": True, "preferences": preferences}


    async def _handle_agent_permission_rules_list(self, params: dict) -> Any:
        """List persisted workspace permission rules."""
        workspace = params.get("workspace_path")
        if not workspace:
            raise ValueError("Missing required parameter: workspace_path")
        return {"rules": PermissionRuleStore(workspace).list_rules()}

    async def _handle_agent_permission_rules_add(self, params: dict) -> Any:
        """Add a persisted workspace permission rule."""
        workspace = params.get("workspace_path")
        tool = params.get("tool") or params.get("pattern")
        action_raw = params.get("action")
        if not workspace:
            raise ValueError("Missing required parameter: workspace_path")
        if not tool:
            raise ValueError("Missing required parameter: tool")
        try:
            action = PermissionAction(str(action_raw))
        except ValueError:
            raise ValueError("action must be one of: allow, ask, deny")
        rule = PermissionRuleStore(workspace).add_rule(
            tool=str(tool),
            action=action,
            scope=str(params.get("scope") or "workspace"),
            reason=str(params.get("reason") or ""),
            profile_name=params.get("profile_name"),
        )
        return {"status": "ok", "rule": rule}

    async def _handle_agent_permission_rules_remove(self, params: dict) -> Any:
        """Remove a persisted workspace permission rule."""
        workspace = params.get("workspace_path")
        rule_id = params.get("rule_id") or params.get("id")
        if not workspace:
            raise ValueError("Missing required parameter: workspace_path")
        if not rule_id:
            raise ValueError("Missing required parameter: rule_id")
        removed = PermissionRuleStore(workspace).remove_rule(str(rule_id))
        return {"status": "ok" if removed else "not_found", "removed": removed}


    # ─── Agent helpers ───
    





    async def _safe_notify(self, method: str, params: dict) -> None:
        """
        Notify callback that the ToolContext hands to tools.

        Sandbox-side tool code may run in a worker thread, so we route
        the websocket send back to the original event loop to avoid
        cross-thread `ws.send_text` issues.
        """
        try:
            if self._loop and self._loop.is_running():
                # If we're already on the loop, send directly.
                try:
                    running = asyncio.get_running_loop()
                except RuntimeError:
                    running = None
                if running is self._loop:
                    await self._send_notification(method, params)
                    return
                # Schedule the send onto the websocket's loop.
                fut = asyncio.run_coroutine_threadsafe(
                    self._send_notification(method, params), self._loop
                )
                # Don't block the worker indefinitely.
                fut.result(timeout=CLEANUP_FUTURE_TIMEOUT)
            else:
                await self._send_notification(method, params)
        except Exception as e:
            print(f"[RpcHandler] notify failed: {e}")

    async def _safe_request(self, method: str, params: dict) -> Any:
        """Thread-safe request callback for context-aware read tools."""
        if self._loop is None or not self._loop.is_running():
            raise RuntimeError("Frontend request channel is not connected.")
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is self._loop:
            return await self._request_client(method, params)
        return self._request_from_agent_thread(method, params)

    def _request_from_agent_thread(self, method: str, params: dict) -> Any:
        """Submit a renderer RPC directly on the websocket loop from the Pi tool thread."""
        if self._closed or self._loop is None or not self._loop.is_running():
            raise RuntimeError("Frontend request channel is not connected.")
        fut = asyncio.run_coroutine_threadsafe(self._request_client(method, params), self._loop)
        try:
            return fut.result(timeout=65)
        except TimeoutError:
            fut.cancel()
            raise


    # ─── User Instructions ───

    async def _handle_ui_get(self, params: dict) -> Any:
        """Return the current user instructions."""
        from opengis_backend.user_prefs.store import load
        return {"content": load()}

    async def _handle_ui_set(self, params: dict) -> Any:
        """Replace user instructions (called from Settings UI)."""
        from opengis_backend.user_prefs.store import save
        content = params.get("content", "")
        save(str(content))
        return {"status": "ok"}

    # ─── JSON-RPC Helpers ───

    async def _send_result(self, request_id: str, result: Any) -> None:
        if self._closed:
            return
        async with self._ws_write_lock:
            if self._closed:
                return
            await self._send_text_safe(
                json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": request_id,
                        "result": result,
                    },
                    cls=NumpyEncoder,
                )
            )

    async def _send_error(self, request_id: str | None, code: int, message: str) -> None:
        if self._closed:
            return
        async with self._ws_write_lock:
            if self._closed:
                return
            await self._send_text_safe(
                json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": request_id,
                        "error": {"code": code, "message": message},
                    },
                    cls=NumpyEncoder,
                )
            )

    async def _send_notification(self, method: str, params: dict) -> None:
        if self._closed:
            return
        async with self._ws_write_lock:
            if self._closed:
                return
            await self._send_text_safe(
                json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "method": method,
                        "params": params,
                    },
                    cls=NumpyEncoder,
                )
            )

    async def _send_text_safe(self, payload: str) -> bool:
        """Send one websocket payload, treating client disconnect as normal."""
        try:
            await self.ws.send_text(payload)
            return True
        except WebSocketDisconnect:
            self._closed = True
            return False
        except RuntimeError as exc:
            if _looks_like_websocket_closed(exc):
                self._closed = True
                return False
            raise

    async def _request_client(
        self,
        method: str,
        params: dict,
        *,
        timeout: float = 60.0,
    ) -> Any:
        """Send a JSON-RPC request to the frontend and await its response."""
        if self._closed:
            raise RuntimeError("Frontend request channel is closed.")
        request_id = uuid.uuid4().hex
        loop = asyncio.get_running_loop()
        fut: asyncio.Future = loop.create_future()
        self._pending_client_requests[request_id] = fut
        try:
            async with self._ws_write_lock:
                sent = await self._send_text_safe(
                    json.dumps(
                        {
                            "jsonrpc": "2.0",
                            "id": request_id,
                            "method": method,
                            "params": params,
                        },
                        cls=NumpyEncoder,
                    )
                )
                if not sent:
                    raise RuntimeError("Frontend request channel is closed.")
            return await asyncio.wait_for(fut, timeout=timeout)
        finally:
            self._pending_client_requests.pop(request_id, None)
