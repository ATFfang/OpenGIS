"""TS-host → Python tool executor endpoint + Python → TS callback channel."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest


class CallbackServer:
    def __init__(self) -> None:
        self.calls: list[dict] = []
        self.token = "cb-token"
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                outer.calls.append(body)
                if body.get("token") != outer.token:
                    out = {"ok": False, "error": "bad token"}
                elif body.get("method") == "rpc.ui.map.list_layers":
                    out = {"ok": True, "result": {"layers": [{"id": "dem", "name": "DEM"}]}}
                elif body.get("method") == "rpc.ui.map.get_layer":
                    out = {"ok": True, "result": {
                        "layer_id": "poi", "name": "POI",
                        "bbox": {"minX": 0, "minY": 0, "maxX": 1, "maxY": 1},
                        "feature_count": 1, "geometry_type": "Point", "crs": "EPSG:4326",
                        "fields": [{"name": "name", "type": "string"}],
                        "sampled": False, "full_data_available": True,
                    }}
                elif body.get("method") == "rpc.ui.map.query_features":
                    out = {"ok": True, "result": {
                        "layer_id": "poi", "total_matched": 1, "truncated": False,
                        "features": [{"type": "Feature", "properties": {"name": "a"},
                                      "geometry": {"type": "Point", "coordinates": [0, 0]}}],
                    }}
                elif body.get("method") == "opengis.authorize":
                    out = {"ok": True, "result": {"action": "allow", "reason": "approved by test", "rule": "test"}}
                else:
                    out = {"ok": True, "result": {}}
                data = json.dumps(out).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_port}/callback"

    def close(self):
        self.server.shutdown()
        self.thread.join(timeout=5)


@pytest.fixture()
def callback():
    server = CallbackServer()
    try:
        yield server
    finally:
        server.close()


def _client():
    from fastapi.testclient import TestClient
    import opengis_backend.server as srv

    return srv, TestClient(srv.app)


def _auth(srv, name: str, args: dict, call_id: str, *, run_id: str = "run-test", generation: int = 1,
          policy_revision: str = "policy-test", ttl: int = 60,
          workspace_path: str | None = None, conversation_id: str | None = None) -> dict:
    """Build the same HMAC-signed per-call authorization the TS AgentHost sends."""
    issued = int(time.time())
    expires = issued + ttl
    args_json = json.dumps(args, ensure_ascii=False)
    digest = hashlib.sha256(args_json.encode("utf-8")).hexdigest()
    material = "|".join([run_id, str(generation), call_id, name, policy_revision, digest,
                         str(issued), str(expires), workspace_path or "", conversation_id or ""])
    signature = hmac.new(srv.EXECUTOR_TOKEN.encode("utf-8"), material.encode("utf-8"), hashlib.sha256).hexdigest()
    return {
        "callId": call_id, "runId": run_id, "generation": generation, "name": name,
        "policyRevision": policy_revision, "argsDigest": digest, "argsJson": args_json,
        "issuedAt": issued, "expiresAt": expires,
        "workspacePath": workspace_path, "conversationId": conversation_id,
        "signature": signature,
    }


@pytest.mark.asyncio
async def test_cancel_waits_for_in_flight_ordinary_tool(monkeypatch):
    import httpx
    import opengis_backend.server as srv

    started = asyncio.Event()
    release = asyncio.Event()

    async def execute(name, args, context=None):
        started.set()
        await release.wait()
        return {"success": True, "data": {"success": False, "error": "invalid_sample_size", "message": "example"}}

    monkeypatch.setattr(srv.tool_registry, "execute", execute)
    run_id = "run-wait-for-ordinary"
    headers = {"X-Opengis-Token": srv.EXECUTOR_TOKEN}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=srv.app), base_url="http://test") as client:
        call = asyncio.create_task(client.post("/api/tool/execute", headers=headers, json={
            "name": "inspect_dataset",
            "execution_auth": _auth(srv, "inspect_dataset", {}, "ordinary", run_id=run_id),
        }))
        await asyncio.wait_for(started.wait(), timeout=2)
        cancel = asyncio.create_task(client.post("/api/tool/cancel", headers=headers, json={
            "run_id": run_id, "wait_for_cleanup": True,
        }))
        try:
            for _ in range(20):
                if run_id in srv._CANCELLED_RUN_IDS:
                    break
                await asyncio.sleep(0)
            assert run_id in srv._CANCELLED_RUN_IDS
            assert not cancel.done()
        finally:
            release.set()
        assert (await asyncio.wait_for(cancel, timeout=2)).json()["in_flight_uncancellable"] == 1
        result = (await asyncio.wait_for(call, timeout=2)).json()
        assert result["success"] is False
        assert result["error"] == "invalid_sample_size"
        assert result["data"]["message"] == "example"


def test_inspect_dataset_validation_surfaces_as_tool_failure(tmp_path):
    srv, client = _client()
    args = {"source": "layer:poi", "sample_size": 100001}
    with client:
        response = client.post("/api/tool/execute", headers={"X-Opengis-Token": srv.EXECUTOR_TOKEN}, json={
            "name": "inspect_dataset",
            "args": args,
            "workspace_path": str(tmp_path),
            "execution_auth": _auth(srv, "inspect_dataset", args, "invalid-sample", workspace_path=str(tmp_path)),
        })
    assert response.status_code == 200
    result = response.json()
    assert result["success"] is False
    assert result["error"] == "invalid_sample_size"
    assert result["data"]["message"]


def test_execute_code_calls_callback_for_tool_request(tmp_path, callback):
    srv, client = _client()
    with client:
        r = client.post(
            "/api/tool/execute",
            headers={"X-Opengis-Token": srv.EXECUTOR_TOKEN},
            json={
                "execution_auth": _auth(srv, "execute_code", {"code": "print(list_layers())"}, "t1", workspace_path=str(tmp_path), conversation_id="cb1"),
                "name": "execute_code",
                "args": {"code": "print(list_layers())"},
                "workspace_path": str(tmp_path),
                "conversation_id": "cb1",
                "callback_url": callback.url,
                "callback_token": callback.token,
            },
        )
        assert r.status_code == 200, r.text
        payload = r.json()
        assert payload["success"] is True, payload
        assert "dem" in payload["data"], payload["data"]
    assert any(c.get("method") == "rpc.ui.map.list_layers" for c in callback.calls)


def test_inner_tool_permission_ask_routes_to_ts_callback(tmp_path, callback):
    srv, client = _client()
    target = tmp_path / "victim.txt"
    target.write_text("x")
    with client:
        r = client.post(
            "/api/tool/execute",
            headers={"X-Opengis-Token": srv.EXECUTOR_TOKEN},
            json={
                "execution_auth": _auth(srv, "execute_code", {"code": f"print(delete_file({str(target)!r}))"}, "t2", workspace_path=str(tmp_path), conversation_id="cb2"),
                "name": "execute_code",
                "args": {"code": f"print(delete_file({str(target)!r}))"},
                "workspace_path": str(tmp_path),
                "conversation_id": "cb2",
                "callback_url": callback.url,
                "callback_token": callback.token,
            },
        )
        payload = r.json()
        assert payload["success"] is True, payload
    auth_calls = [c for c in callback.calls if c.get("method") == "opengis.authorize"]
    assert auth_calls, callback.calls
    assert auth_calls[0]["params"]["tool_name"] == "delete_file"
    assert not target.exists()


def test_bad_callback_token_is_rejected(tmp_path):
    srv, client = _client()
    with client:
        r = client.post(
            "/api/tool/execute",
            headers={"X-Opengis-Token": srv.EXECUTOR_TOKEN},
            json={
                "execution_auth": _auth(srv, "execute_code", {"code": "print(list_layers())"}, "t3", workspace_path=str(tmp_path), conversation_id="cb3"),
                "name": "execute_code",
                "args": {"code": "print(list_layers())"},
                "workspace_path": str(tmp_path),
                "conversation_id": "cb3",
                "callback_url": "http://127.0.0.1:1/does-not-exist",
                "callback_token": "x",
            },
        )
        # The callback failure must surface as a failed tool result, never crash.
        assert r.status_code == 200
        assert r.json()["success"] is False


def test_regular_python_tool_can_request_map_layer_data(tmp_path, callback):
    """inspect_dataset(source='layer:poi') needs ctx.request → TS callback."""
    srv, client = _client()
    with client:
        r = client.post(
            "/api/tool/execute",
            headers={"X-Opengis-Token": srv.EXECUTOR_TOKEN},
            json={
                "execution_auth": _auth(srv, "inspect_dataset", {"source": "layer:poi"}, "t4", workspace_path=str(tmp_path), conversation_id="cb4"),
                "name": "inspect_dataset",
                "args": {"source": "layer:poi"},
                "workspace_path": str(tmp_path),
                "conversation_id": "cb4",
                "callback_url": callback.url,
                "callback_token": callback.token,
            },
        )
        payload = r.json()
        assert payload["success"] is True, payload
        data = payload["data"]
        assert data["kind"] == "vector"
        assert data["sourceId"] == "layer:poi"
        assert data["sample"]["size"] == 1
    methods = [c.get("method") for c in callback.calls]
    assert "rpc.ui.map.get_layer" in methods
    assert "rpc.ui.map.query_features" in methods


def test_execution_auth_rejects_wrong_token_tampering_expiry_and_replay(tmp_path):
    """R01: executor credential + per-call signed authorization."""
    srv, client = _client()
    args = {"path": str(tmp_path)}
    url = "/api/tool/execute"
    with client:
        # No per-call authorization at all.
        r = client.post(url, headers={"X-Opengis-Token": srv.EXECUTOR_TOKEN},
                        json={"name": "file_exists", "args": args, "workspace_path": str(tmp_path)})
        assert r.status_code == 403
        # The renderer-visible WebSocket token is NOT an executor credential.
        r = client.post(url, headers={"X-Opengis-Token": srv.WS_TOKEN},
                        json={"name": "file_exists", "args": args,
                              "execution_auth": _auth(srv, "file_exists", args, "ws-token-try", workspace_path=str(tmp_path)),
                              "workspace_path": str(tmp_path)})
        assert r.status_code == 401
        # Tampered arguments.
        auth = _auth(srv, "file_exists", args, "tamper", workspace_path=str(tmp_path))
        auth["argsJson"] = '{"path": "/etc/passwd"}'
        r = client.post(url, headers={"X-Opengis-Token": srv.EXECUTOR_TOKEN},
                        json={"name": "file_exists", "args": args, "execution_auth": auth,
                              "workspace_path": str(tmp_path)})
        assert r.status_code == 403
        # Expired authorization.
        r = client.post(url, headers={"X-Opengis-Token": srv.EXECUTOR_TOKEN},
                        json={"name": "file_exists", "args": args,
                              "execution_auth": _auth(srv, "file_exists", args, "expired", ttl=-5, workspace_path=str(tmp_path)),
                              "workspace_path": str(tmp_path)})
        assert r.status_code == 403
        # Name mismatch.
        auth = _auth(srv, "file_exists", args, "name-mismatch", workspace_path=str(tmp_path))
        r = client.post(url, headers={"X-Opengis-Token": srv.EXECUTOR_TOKEN},
                        json={"name": "list_directory", "args": args, "execution_auth": auth,
                              "workspace_path": str(tmp_path)})
        assert r.status_code == 403
        # Replay: the exact same authorization must work once and then be rejected.
        auth = _auth(srv, "file_exists", args, "replay", workspace_path=str(tmp_path))
        body = {"name": "file_exists", "args": args, "execution_auth": auth, "workspace_path": str(tmp_path)}
        first = client.post(url, headers={"X-Opengis-Token": srv.EXECUTOR_TOKEN}, json=body)
        assert first.status_code == 200 and first.json()["success"] is True
        second = client.post(url, headers={"X-Opengis-Token": srv.EXECUTOR_TOKEN}, json=body)
        assert second.status_code == 403


def test_cancel_stops_execute_code_before_late_write(tmp_path):
    """R02: cancelling a run kills the in-flight Python execution."""
    import threading
    import time as _time

    srv, client = _client()
    target = tmp_path / "late.txt"
    code = f"import time\ntime.sleep(2)\nopen({str(target)!r}, 'w').write('late')\nvisited = True\n"
    with client:
        host = srv._build_ts_tool_host(str(tmp_path), "cancel-1", {"code_timeout": 60})
        entry = {"run_id": "run-cancel", "call_id": "call-1", "host": host, "finished": asyncio.Event()}
        srv._ACTIVE_TS_CALLS.append(entry)
        result = {}

        def run():
            result["r"] = host.tool_runtime.execute("execute_code", {"code": code}, True)

        thread = threading.Thread(target=run)
        thread.start()
        _time.sleep(0.3)
        r = client.post("/api/tool/cancel", headers={"X-Opengis-Token": srv.EXECUTOR_TOKEN},
                        json={"run_id": "run-cancel"})
        assert r.status_code == 200 and r.json()["cancelled"] >= 1
        thread.join(timeout=10)
        assert not thread.is_alive()
        _time.sleep(2.4)  # longer than the scheduled write
        assert not target.exists()
        assert result["r"].ok is False
        try:
            srv._ACTIVE_TS_CALLS.remove(entry)
        except ValueError:
            pass
        host.executor.cleanup()
        # A later call for the same (cancelled) run id is rejected.
        args = {"code": "print(1)"}
        rr = client.post("/api/tool/execute", headers={"X-Opengis-Token": srv.EXECUTOR_TOKEN}, json={
            "execution_auth": _auth(srv, "execute_code", args, "cancelled-run-call", run_id="run-cancel", workspace_path=str(tmp_path), conversation_id="cancel-1"),
            "name": "execute_code", "args": args, "run_id": "run-cancel",
            "workspace_path": str(tmp_path), "conversation_id": "cancel-1",
        })
        assert rr.status_code == 409


def _execute(client, srv, tmp_path, code: str, call_id: str, *, timeout: float | None = None):
    args = {"code": code}
    body = {
        "execution_auth": _auth(srv, "execute_code", args, call_id, run_id="run-exec-" + call_id, workspace_path=str(tmp_path), conversation_id="exec-conv"),
        "name": "execute_code", "args": args, "run_id": "run-exec-" + call_id,
        "workspace_path": str(tmp_path), "conversation_id": "exec-conv",
    }
    if timeout is not None:
        body["code_timeout"] = timeout
    r = client.post("/api/tool/execute", headers={"X-Opengis-Token": srv.EXECUTOR_TOKEN}, json=body)
    return r


def test_short_code_timeout_kills_generation_and_next_call_loses_variables(tmp_path):
    srv, client = _client()
    with client:
        r = _execute(client, srv, tmp_path, "x = 42\nimport time\ntime.sleep(3)\n", "timeout-1", timeout=1.2)
        payload = r.json()
        assert payload["success"] is False
        # The next call gets a fresh interpreter: old variable is gone, code runs fine.
        r2 = _execute(client, srv, tmp_path, "print(x)", "timeout-2", timeout=10)
        assert r2.json()["success"] is False
        r3 = _execute(client, srv, tmp_path, "print(6*7)", "timeout-3", timeout=10)
        assert r3.json()["success"] is True
        assert "42" in r3.json()["data"]


def test_normal_exception_keeps_variables_for_next_call(tmp_path):
    srv, client = _client()
    with client:
        r1 = _execute(client, srv, tmp_path, "answer = 42", "exc-1", timeout=10)
        assert r1.json()["success"] is True
        r2 = _execute(client, srv, tmp_path, "raise ValueError('boom')", "exc-2", timeout=10)
        assert r2.json()["success"] is False
        r3 = _execute(client, srv, tmp_path, "print(answer)", "exc-3", timeout=10)
        assert r3.json()["success"] is True
        assert "42" in r3.json()["data"]


def test_execute_code_child_env_does_not_leak_executor_token(tmp_path, monkeypatch):
    """R01 revalidation: sandbox child env must not inherit host credentials."""
    srv, client = _client()
    monkeypatch.setenv("OPENGIS_EXECUTOR_TOKEN", "dummy-secret-for-test")
    with client:
        code = "import os; print('leak=' + str(os.environ.get('OPENGIS_EXECUTOR_TOKEN')))"
        r = _execute(client, srv, tmp_path, code, "env-1", timeout=10)
        assert r.json()["success"] is True, r.text
        assert "leak=None" in r.json()["data"]
        assert "dummy-secret-for-test" not in r.json()["data"]


def test_execution_auth_binds_workspace_and_conversation(tmp_path):
    """R01 revalidation: signed workspace/conversation mismatch → zero execution."""
    srv, client = _client()
    other = tmp_path / "other"
    other.mkdir()
    args = {"path": str(tmp_path)}
    url = "/api/tool/execute"
    headers = {"X-Opengis-Token": srv.EXECUTOR_TOKEN}
    with client:
        a1 = _auth(srv, "file_exists", args, "ws-bind-1", workspace_path=str(tmp_path), conversation_id="conv-1")
        ok = client.post(url, headers=headers, json={
            "name": "file_exists", "args": args, "execution_auth": a1,
            "workspace_path": str(tmp_path), "conversation_id": "conv-1",
        })
        assert ok.status_code == 200 and ok.json()["success"] is True

        # Workspace mismatch (signed tmp_path, body claims another workspace)
        a2 = _auth(srv, "file_exists", args, "ws-bind-2", workspace_path=str(tmp_path), conversation_id="conv-1")
        bad_ws = client.post(url, headers=headers, json={
            "name": "file_exists", "args": args, "execution_auth": a2,
            "workspace_path": str(other), "conversation_id": "conv-1",
        })
        assert bad_ws.status_code == 403
        assert "workspace" in bad_ws.json()["detail"]

        # Conversation mismatch (signed conv-1, body claims conv-2)
        a3 = _auth(srv, "file_exists", args, "ws-bind-3", workspace_path=str(tmp_path), conversation_id="conv-1")
        bad_conv = client.post(url, headers=headers, json={
            "name": "file_exists", "args": args, "execution_auth": a3,
            "workspace_path": str(tmp_path), "conversation_id": "conv-2",
        })
        assert bad_conv.status_code == 403
        assert "conversation" in bad_conv.json()["detail"]

        # Run/call identity in outer fields must match the signed identity
        a4 = _auth(srv, "file_exists", args, "ws-bind-4", run_id="run-a", workspace_path=str(tmp_path), conversation_id="conv-1")
        bad_run = client.post(url, headers=headers, json={
            "name": "file_exists", "args": args, "execution_auth": a4,
            "workspace_path": str(tmp_path), "conversation_id": "conv-1", "run_id": "run-b",
        })
        assert bad_run.status_code == 403
