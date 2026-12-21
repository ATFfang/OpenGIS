"""FastAPI server with WebSocket hub for JSON-RPC 2.0 communication."""

import asyncio
from threading import Event
import contextvars
import logging
import os
import secrets
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, Query, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware

from opengis_backend.runtime.config import settings
from opengis_backend.rpc.handler import RpcHandler
from opengis_backend.skills.discovery import UserSkillDiscovery, add_source_path
from opengis_backend.tools.registry import ToolRegistry

logger = logging.getLogger(__name__)

# Global instances
tool_registry = ToolRegistry()

# 生成 WebSocket 认证 token（防御性深度防护）
WS_TOKEN = secrets.token_urlsafe(32)
logger.info("WebSocket auth token generated")


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Application startup and shutdown lifecycle."""
    # Startup
    logger.info("Initializing backend...")
    # macOS CPython + PROJ: if the first pyproj CRS call happens in a worker
    # thread, a later fork() (subprocess.Popen) segfaults. Warm the PROJ
    # context in the main thread once so worker-thread usage stays fork-safe.
    try:
        from pyproj import CRS as _WarmCRS
        _warm = _WarmCRS.from_user_input("EPSG:4326")
        _warm.to_epsg()
        _ = _warm.is_geographic
        _ = _warm.axis_info
    except Exception:
        pass
    await tool_registry.discover_and_load()
    logger.info("Loaded %d executable tools", len(tool_registry.list_all()))
    # 输出 WebSocket 认证 token（必须在 OPENGIS_READY 之前，确保 Electron 先收到 token）
    print(f"OPENGIS_WS_TOKEN={WS_TOKEN}", flush=True)
    # Signal to Electron that backend is ready.
    # This MUST go to stdout as a plain line — pythonManager.ts grep's for it.
    print("OPENGIS_READY", flush=True)
    logger.info("Backend ready. OPENGIS_READY emitted.")
    yield
    # Shutdown
    logger.info("Shutting down backend...")


app = FastAPI(
    title="OpenGIS Backend",
    version="0.1.0",
    lifespan=lifespan,
)

# CORS — allow Electron renderer and local dev servers.
# For production, set ALLOWED_ORIGINS env var (comma-separated).
# Electron production uses app:// protocol; dev uses http://localhost.
_cors_env = os.environ.get("ALLOWED_ORIGINS", "")
if _cors_env:
    _allowed_origins = [o.strip() for o in _cors_env.split(",") if o.strip()]
else:
    # Default: Electron app protocol + local dev servers
    _allowed_origins = [
        "app://opengis",
        "http://localhost",
        "http://127.0.0.1",
    ]
    # Also allow common Vite dev ports
    for _port in (5173, 5174, 5175, 3000):
        _allowed_origins.append(f"http://localhost:{_port}")
        _allowed_origins.append(f"http://127.0.0.1:{_port}")

app.add_middleware(
    CORSMiddleware,
    allow_origins=_allowed_origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Content-Type", "Authorization", "X-Requested-With"],
)


# ─── REST Endpoints ───


@app.get("/api/health")
async def health():
    """Health check endpoint."""
    return {"status": "ok", "version": "0.1.0"}


@app.get("/api/tools")
async def list_tools():
    """List executable function-call tools registered by the backend."""
    tools = [s.to_dict() for s in tool_registry.list_all()]
    return {"tools": tools}


# ── TS → Python tool executor credential (R01) ────────────────────────────
# The executor token is injected by Electron Main through the environment and
# never reaches the renderer, the model context or user scripts. Every call
# additionally carries an HMAC-signed, single-use authorization bound to the
# run / call / args digest / policy revision / expiry.
# R01 revalidation: take the executor credential OUT of the environment at
# import time so no sandbox / tool child inherits it via os.environ.copy().
_maybe_exec_token = os.environ.pop("OPENGIS_EXECUTOR_TOKEN", "")
EXECUTOR_TOKEN = _maybe_exec_token or secrets.token_urlsafe(32)
_EXECUTOR_SEEN: dict[str, float] = {}
_EXECUTOR_AUTH_MAX_TTL = 300.0

_CALLBACK_ENDPOINT: contextvars.ContextVar = contextvars.ContextVar("ts_callback_endpoint", default=None)


def _verify_executor_auth(body: dict) -> tuple[str | None, dict | None]:
    """Verify the per-call authorization issued by the TS AgentHost."""
    import hashlib
    import hmac
    import json
    import time

    auth = body.get("execution_auth")
    if not isinstance(auth, dict):
        return "missing execution_auth", None
    try:
        call_id = str(auth["callId"])
        run_id = str(auth["runId"])
        generation = int(auth["generation"])
        name = str(auth["name"])
        policy_revision = str(auth.get("policyRevision") or "")
        args_digest = str(auth["argsDigest"])
        args_json = str(auth["argsJson"])
        issued_at = int(auth["issuedAt"])
        expires_at = int(auth["expiresAt"])
        signature = str(auth["signature"])
    except Exception:
        return "malformed execution_auth", None
    now = time.time()
    if expires_at <= now:
        return "execution auth expired", None
    if issued_at > now + 60:
        return "execution auth issued in the future", None
    if expires_at - now > _EXECUTOR_AUTH_MAX_TTL:
        return "execution auth TTL too long", None
    if name != str(body.get("name") or ""):
        return "execution auth name mismatch", None
    try:
        parsed_args = json.loads(args_json)
    except Exception:
        return "execution auth args invalid", None
    if parsed_args != (body.get("args") or {}):
        return "execution auth args mismatch", None
    if hashlib.sha256(args_json.encode("utf-8")).hexdigest() != args_digest:
        return "execution auth args digest mismatch", None
    # R01 revalidation: workspace + conversation are part of the signed identity.
    if (auth.get("workspacePath") or None) != (body.get("workspace_path") or None):
        return "execution auth workspace mismatch", None
    if (auth.get("conversationId") or None) != (body.get("conversation_id") or None):
        return "execution auth conversation mismatch", None
    if str(body.get("run_id") or "") not in ("", run_id):
        return "execution auth run mismatch", None
    if str(body.get("call_id") or "") not in ("", call_id):
        return "execution auth call mismatch", None
    material = "|".join([
        run_id, str(generation), call_id, name, policy_revision, args_digest,
        str(issued_at), str(expires_at), str(auth.get("workspacePath") or ""),
        str(auth.get("conversationId") or ""),
    ])
    expected = hmac.new(EXECUTOR_TOKEN.encode("utf-8"), material.encode("utf-8"), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(signature, expected):
        return "execution auth signature invalid", None
    replay_key = f"{run_id}:{call_id}:{args_digest}"
    previous = _EXECUTOR_SEEN.get(replay_key)
    if previous is not None and previous > now:
        return "duplicate execution auth", None
    if len(_EXECUTOR_SEEN) > 1000:
        for key, expiry in list(_EXECUTOR_SEEN.items()):
            if expiry <= now:
                _EXECUTOR_SEEN.pop(key, None)
    _EXECUTOR_SEEN[replay_key] = float(expires_at)
    return None, auth


def _ts_callback_post(payload: dict, timeout: float = 130.0, lease: dict | None = None):
    """POST one callback message to the TS Main host lease of this request."""
    import json as _json
    import urllib.request

    lease = lease or _CALLBACK_ENDPOINT.get()
    if not lease or not lease.get("url"):
        raise RuntimeError("no TS callback channel is configured for this execution lease")
    body = {**payload, "token": lease.get("token", "")}
    data = _json.dumps(body, ensure_ascii=False, default=str).encode("utf-8")
    req = urllib.request.Request(lease["url"], data=data, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310 - local loopback only
        raw = resp.read().decode("utf-8")
    parsed = _json.loads(raw)
    if not parsed.get("ok"):
        raise RuntimeError(parsed.get("error") or "TS callback failed")
    return parsed.get("result")


def _ts_callback_request(method: str, params, lease: dict | None = None):
    return _ts_callback_post({
        "kind": "request",
        "method": method,
        "params": params or {},
    }, lease=lease)


def _ts_callback_notify(method: str, params, lease: dict | None = None):
    return _ts_callback_post({"kind": "notify", "method": method, "params": params or {}}, lease=lease)


def _make_ts_approval_callback(get_lease=None):
    from opengis_backend.agent.governance.permission import PermissionAction, PermissionDecision

    def _approval(tool_name: str, arguments: dict, decision):
        try:
            lease = get_lease() if get_lease is not None else None
            resp = _ts_callback_request("opengis.authorize", {
                "tool_name": tool_name,
                "arguments": arguments,
            }, lease=lease)
            try:
                action = PermissionAction(str(resp.get("action") or "deny"))
            except Exception:
                action = PermissionAction.DENY
            return PermissionDecision(
                action,
                str(resp.get("reason") or ""),
                str(resp.get("rule") or decision.rule),
            )
        except Exception as exc:  # noqa: BLE001
            return PermissionDecision(PermissionAction.DENY, f"TS approval callback failed: {exc}", decision.rule)

    return _approval


def _build_ts_tool_host(
    workspace_path: str | None,
    conversation_id: str | None,
    agent_options: dict | None = None,
):
    """Build a fresh Python ToolRuntime lease for one execute_code request.

    R06: no outer host cache. The interpreter lease is returned to the session
    pool after every request (variables survive through the pool when the
    executor is still usable; a cancelled/timed-out one is discarded).
    """
    import asyncio as _asyncio

    from opengis_backend.agent.factory_common import build_pi_tool_host
    from opengis_backend.agent.governance.profile import AgentProfile
    from opengis_backend.tools.context import ToolContext as _ToolContext

    ctx_holder: dict = {}

    def _current_lease():
        ctx_obj = ctx_holder.get("ctx")
        return getattr(ctx_obj, "_ts_callback_lease", None) if ctx_obj is not None else None

    async def _request_fn(method: str, params: dict):
        return await _asyncio.to_thread(_ts_callback_request, method, params, _current_lease())

    async def _notify_fn(method: str, params: dict):
        try:
            await _asyncio.to_thread(_ts_callback_notify, method, params, _current_lease())
        except Exception:
            pass

    meta: dict = {"workspace_path": workspace_path} if workspace_path else {}
    if agent_options:
        meta["agent_options"] = agent_options

    ctx = _ToolContext(
        notify_fn=_notify_fn,
        request_fn=_request_fn,
        conversation_id=conversation_id,
        meta=meta,
    )
    ctx_holder["ctx"] = ctx
    host = build_pi_tool_host(
        tools=tool_registry,
        ctx=ctx,
        profile=AgentProfile.gis_build(),
        progress_callback=None,
        execution_output_callback=None,
        risky_op_listener=None,
        tool_groups=None,
    )
    # Always bind the approval callback: an ASK decision from an inner tool
    # must go back to the TS Main / approval UI, never silently allow.
    host.tool_runtime.permission_runtime.approval_callback = _make_ts_approval_callback(_current_lease)
    host._ts_callback_ctx = ctx  # type: ignore[attr-defined]
    return host


@app.post("/api/tool/execute")
async def execute_tool_for_ts_host(request: Request):
    """Execute one registered Python tool for the TypeScript agent host.

    Auth: executor-only token (never exposed to the renderer) + per-call
    signed authorization bound to run / call / args / policy / expiry, with
    replay protection.  The TS host already decided the top-level permission;
    inner tool calls from execute_code still evaluate and route ASK to TS.
    """
    import json as _json

    from fastapi.encoders import jsonable_encoder
    from fastapi.responses import JSONResponse

    from opengis_backend.tools.context import ToolContext

    token = request.headers.get("x-opengis-token", "")
    if not token or token != EXECUTOR_TOKEN:
        raise HTTPException(status_code=401, detail="invalid executor token")
    try:
        body = await request.json()
    except Exception:
        raise HTTPException(status_code=400, detail="invalid json")
    auth_error, verified_auth = _verify_executor_auth(body)
    if auth_error or verified_auth is None:
        raise HTTPException(status_code=403, detail=auth_error or "invalid execution auth")
    # R01 revalidation: every downstream registration / execution / cancellation
    # uses this verified identity — never independent outer fields.
    run_id = str(verified_auth.get("runId") or "")
    call_id = str(verified_auth.get("callId") or "")
    name = str(body.get("name") or "")
    args = body.get("args") or {}
    if not name or not isinstance(args, dict):
        raise HTTPException(status_code=400, detail="name/args required")
    workspace_path = verified_auth.get("workspacePath") or None
    conversation_id = verified_auth.get("conversationId") or None
    if run_id and run_id in _CANCELLED_RUN_IDS:
        raise HTTPException(status_code=409, detail="run was cancelled; execution rejected")

    callback_lease = None
    callback_url = body.get("callback_url")
    if isinstance(callback_url, str) and callback_url:
        callback_lease = {"url": callback_url, "token": str(body.get("callback_token") or "")}
    callback_ctx_token = _CALLBACK_ENDPOINT.set(callback_lease)
    try:
        if name in ("execute_code", "run_script_file"):
            # Special runtime tools are not in the @tool registry. The top-level
            # permission was decided by TS (preauthorized=True).
            agent_options = {}
            raw_timeout = body.get("code_timeout")
            if raw_timeout is not None:
                try:
                    timeout_value = float(raw_timeout)
                    if timeout_value > 0:
                        agent_options["code_timeout"] = timeout_value
                except (TypeError, ValueError):
                    pass
            host = None
            entry = {"run_id": run_id, "call_id": call_id, "host": None, "finished": asyncio.Event()}
            try:
                host = _build_ts_tool_host(workspace_path, conversation_id, agent_options)
                ts_ctx = getattr(host, "_ts_callback_ctx", None)
                if ts_ctx is not None:
                    ts_ctx._ts_callback_lease = callback_lease
                entry["host"] = host
                _ACTIVE_TS_CALLS.append(entry)
                # Run off the ASGI event loop: tools may run run_async_from_sync() internally.
                result = await asyncio.to_thread(
                    host.tool_runtime.execute, name, args, True,
                )
                payload = {
                    "success": result.ok,
                    "data": result.content,
                    "error": result.error,
                    "metadata": result.metadata or {},
                    "truncated": bool(result.truncated),
                }
                return JSONResponse(content=jsonable_encoder(payload))
            except Exception as exc:  # noqa: BLE001
                return JSONResponse(content={"success": False, "error": f"{type(exc).__name__}: {exc}"})
            finally:
                if host is not None:
                    # R06: always return the lease (pool keeps usable variables;
                    # cancelled/timed-out executors are discarded by the pool).
                    try:
                        host.executor.cleanup()
                    except Exception:
                        logger.debug("TS tool executor cleanup failed", exc_info=True)
                _finish_ts_call(entry)

        async def _request_fn(method: str, params: dict):
            return await asyncio.to_thread(_ts_callback_request, method, params, callback_lease)

        async def _notify_fn(method: str, params: dict):
            try:
                await asyncio.to_thread(_ts_callback_notify, method, params, callback_lease)
            except Exception:
                pass

        cancel_event = Event() if name in {"run_operation", "map_capture", "map_compose"} else None
        ctx = ToolContext(
            notify_fn=_notify_fn,
            request_fn=_request_fn,
            conversation_id=conversation_id,
            meta={"workspace_path": workspace_path, "operation_cancel_event": cancel_event},
        )
        # R02 round-2: ordinary Python tools are also registered in-flight so a
        # cancel can account for them (they usually cannot be interrupted).
        entry = {"run_id": run_id, "call_id": call_id, "host": None, "finished": asyncio.Event(), "cancel_event": cancel_event}
        _ACTIVE_TS_CALLS.append(entry)
        try:
            result = await tool_registry.execute(name, args, context=ctx)
        finally:
            _finish_ts_call(entry)
        data = result.get("data")
        if (result.get("success") and isinstance(data, dict)
                and data.get("success") is False and isinstance(data.get("error"), str)):
            result = {**result, "success": False, "error": data["error"]}
        try:
            encoded = jsonable_encoder(result)
        except Exception:
            encoded = _json.loads(_json.dumps(result, default=str))
        return JSONResponse(content=encoded)
    finally:
        _CALLBACK_ENDPOINT.reset(callback_ctx_token)


_ACTIVE_TS_CALLS: list[dict] = []
_CANCELLED_RUN_IDS: dict[str, None] = {}


def _finish_ts_call(entry: dict) -> None:
    if entry in _ACTIVE_TS_CALLS:
        _ACTIVE_TS_CALLS.remove(entry)
    entry["finished"].set()


@app.post("/api/tool/cancel")
async def cancel_tool_for_ts_host(request: Request):
    """R02: cancel in-flight Python execution for a run (executor token only)."""
    token = request.headers.get("x-opengis-token", "")
    if not token or token != EXECUTOR_TOKEN:
        raise HTTPException(status_code=401, detail="invalid executor token")
    try:
        body = await request.json()
    except Exception:
        raise HTTPException(status_code=400, detail="invalid json")
    run_id = str(body.get("run_id") or "")
    call_id = str(body.get("call_id") or "")
    if run_id:
        _CANCELLED_RUN_IDS[run_id] = None
        if len(_CANCELLED_RUN_IDS) > 500:
            del _CANCELLED_RUN_IDS[next(iter(_CANCELLED_RUN_IDS))]
    cancelled = 0
    in_flight_uncancellable = 0
    pending = []
    for entry in list(_ACTIVE_TS_CALLS):
        if entry.get("run_id") != run_id:
            continue
        if call_id and entry.get("call_id") != call_id:
            continue
        pending.append(entry["finished"])
        host = entry.get("host")
        try:
            if host is not None:
                host.executor.interrupt()
                cancelled += 1
            elif entry.get("cancel_event") is not None:
                entry["cancel_event"].set()
                cancelled += 1
            else:
                in_flight_uncancellable += 1
        except Exception:
            logger.debug("cancel in-flight TS tool call failed", exc_info=True)
    if body.get("wait_for_cleanup") is True and pending:
        try:
            await asyncio.wait_for(asyncio.gather(*(event.wait() for event in pending)), timeout=30)
        except asyncio.TimeoutError:
            raise HTTPException(status_code=504, detail="tool cleanup is still pending")
    return {"ok": True, "cancelled": cancelled, "in_flight_uncancellable": in_flight_uncancellable}


@app.get("/api/user-skills")
async def list_user_skills(workspace_path: str | None = None):
    """List user-loadable instruction skills discovered on disk."""
    skills = UserSkillDiscovery(workspace_path=workspace_path).list()
    return {"skills": [item.to_dict() for item in skills]}


@app.post("/api/user-skills/sources")
async def add_user_skill_source(body: dict):
    """Persist an additional user skill source path."""
    result = add_source_path(
        str(body.get("path") or body.get("source_path") or ""),
        workspace_path=body.get("workspace_path") or None,
        scope=str(body.get("scope") or "workspace"),
    )
    return result


@app.get("/api/system/logs-dir")
async def get_logs_dir():
    """Return the absolute path of the active log directory (None if not configured)."""
    from opengis_backend.runtime.logging import get_log_dir
    log_dir = get_log_dir()
    return {"log_dir": str(log_dir) if log_dir else None}


@app.post("/api/rasters/register")
async def register_local_raster(request: Request, body: dict):
    """Register a local file selected by Electron."""
    from opengis_backend.integrations.gis.raster_service import register_raster

    if not secrets.compare_digest(
        request.headers.get("X-Opengis-Token", "").encode(), EXECUTOR_TOKEN.encode()
    ):
        raise HTTPException(status_code=403, detail="invalid raster registration credential")
    try:
        registration = await asyncio.to_thread(register_raster, body["path"], style=body.get("style"))
        return registration.to_dict()
    except (KeyError, OSError, RuntimeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/rasters/{raster_id}/metadata")
async def get_raster_metadata(raster_id: str):
    """Return backend tile-raster metadata and current render style."""
    from opengis_backend.integrations.gis.raster_service import get_registered_raster

    try:
        return get_registered_raster(raster_id).to_dict()
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.post("/api/rasters/{raster_id}/style")
async def update_raster_style(raster_id: str, body: dict):
    """Update a backend tile-raster style.

    The tile URL carries a style revision query param. Updating the revision
    lets the frontend invalidate MapLibre's tile cache without recreating the
    whole layer.
    """
    from opengis_backend.integrations.gis.raster_service import update_registered_raster_style

    try:
        return update_registered_raster_style(raster_id, dict(body or {})).to_dict()
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/rasters/{raster_id}/tiles/{z}/{x}/{y}.png")
async def get_raster_tile(raster_id: str, z: int, x: int, y: int):
    """Render a local raster as an XYZ PNG tile."""
    from opengis_backend.integrations.gis.raster_service import render_registered_raster_tile

    try:
        tile = await asyncio.to_thread(render_registered_raster_tile, raster_id, z, x, y)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Exception as exc:
        logger.debug("Raster tile render failed", exc_info=True)
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    return Response(
        content=tile,
        media_type="image/png",
        headers={"Cache-Control": "public, max-age=31536000, immutable"},
    )


@app.post("/api/rpc")
async def http_rpc(body: dict):
    """JSON-RPC 2.0 over HTTP — mirrors the WebSocket channel for easy testing.

    Accepts the same JSON format as the WebSocket:
        POST /api/rpc
        {"jsonrpc":"2.0","method":"rpc.agent.test_connection","params":{...},"id":1}

    Returns the same JSON-RPC response format.
    For streaming methods (chat.*), only the initial acknowledgement is returned;
    background notifications are not delivered over HTTP.
    """
    from opengis_backend.rpc.http import dispatch_http

    return await dispatch_http(body, tool_registry)


# ─── WebSocket Endpoint ───

@app.websocket("/ws")
async def websocket_endpoint(
    websocket: WebSocket,
    token: str = Query(None, alias="token"),
):
    """Main WebSocket endpoint for JSON-RPC 2.0 communication.

    Requires token authentication via query parameter:
      ws://localhost:port/ws?token=xxx
    """
    # 验证 token
    if not token or token != WS_TOKEN:
        logger.warning("WebSocket connection rejected: invalid or missing token")
        await websocket.accept()
        await websocket.send_text(
            '{"jsonrpc":"2.0","error":{"code":-32001,"message":"Unauthorized: invalid or missing token"},"id":null}'
        )
        await websocket.close()
        return

    await websocket.accept()
    logger.info("WebSocket client connected (authenticated)")
    handler = RpcHandler(websocket, tool_registry)

    # Track background tasks so we can clean up on disconnect.
    background_tasks: set[asyncio.Task] = set()

    def _task_done(task: asyncio.Task) -> None:
        background_tasks.discard(task)
        if not task.cancelled() and task.exception():
            logger.error("Unhandled error in WS message task: %s", task.exception())

    try:
        while True:
            data = await websocket.receive_text()
            # Dispatch each message concurrently so that interrupt
            # requests are not blocked by a running agent task.
            task = asyncio.create_task(handler.handle_message(data))
            background_tasks.add(task)
            task.add_done_callback(_task_done)
    except WebSocketDisconnect:
        logger.info("WebSocket client disconnected")
    except Exception as e:
        logger.exception("WebSocket error: %s", e)
        try:
            await websocket.close()
        except Exception:
            pass
    finally:
        # A websocket disconnect/reload must stop the active agent, not just
        # cancel the request coroutine. Otherwise the worker thread can keep
        # driving the previous plan run and leak stale events/state into the
        # next renderer connection.
        try:
            await handler.shutdown()
        except Exception:
            logger.debug("websocket handler shutdown failed", exc_info=True)
        # Cancel any lingering background tasks on disconnect.
        for t in background_tasks:
            t.cancel()
        if background_tasks:
            await asyncio.gather(*background_tasks, return_exceptions=True)
