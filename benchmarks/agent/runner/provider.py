"""Deterministic local streaming Provider used by replay mode.

It speaks the OpenAI chat-completions SSE dialect that ``@earendil-works/pi-ai``
consumes.  Every response is produced from a scripted action, never from a
network model, and every request payload is recorded so assertions can inspect
exactly what was sent to the model (tool schema, messages, history, ...).
"""

from __future__ import annotations

import json
import threading
import time
from collections import deque
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any


@dataclass
class ScriptedAction:
    kind: str = "business"                     # business | summary
    text: str | None = None
    tool_calls: list[dict[str, Any]] = field(default_factory=list)
    usage: dict[str, Any] | None = None
    hold: bool = False                         # block until release()/timeout
    delay_ms: float = 0.0
    http_error: int | None = None
    finish: str | None = None

    @classmethod
    def from_json(cls, raw: dict[str, Any]) -> "ScriptedAction":
        if not isinstance(raw, dict):
            raise ValueError(f"script action must be an object: {raw!r}")
        unknown = set(raw) - {
            "kind", "text", "toolCalls", "tool_calls", "usage", "hold",
            "delayMs", "delay_ms", "httpError", "http_error", "finish",
        }
        if unknown:
            raise ValueError(f"unknown script action keys: {sorted(unknown)}")
        calls = raw.get("toolCalls", raw.get("tool_calls", [])) or []
        for index, call in enumerate(calls):
            if not isinstance(call, dict) or not isinstance(call.get("name"), str):
                raise ValueError(f"bad tool call #{index}: {call!r}")
        return cls(
            kind=str(raw.get("kind") or "business"),
            text=raw.get("text"),
            tool_calls=list(calls),
            usage=raw.get("usage"),
            hold=bool(raw.get("hold", False)),
            delay_ms=float(raw.get("delayMs", raw.get("delay_ms", 0)) or 0),
            http_error=raw.get("httpError", raw.get("http_error")),
            finish=raw.get("finish"),
        )


def classify_request(body: dict[str, Any]) -> str:
    """Return ``summary`` for compaction requests, ``business`` otherwise.

    Pi's ``generateSummaryWithUsage`` sends a tools-less context; normal agent
    turns always carry the visible tool registry (at least ``load_tools`` or a
    core tool).
    """
    tools = body.get("tools")
    return "summary" if not tools else "business"


def deterministic_usage(body: dict[str, Any], action: ScriptedAction) -> dict[str, Any]:
    """Return a deterministic, synthetic usage payload for one response.

    Replay usage is *synthetic* and is marked as such in the report.  It is
    derived from the actual request bytes so it stays stable across runs.
    Explicit ``usage`` in a scripted action wins.
    """
    if action.usage:
        usage = dict(action.usage)
    else:
        prompt = 10 + len(json.dumps(body.get("messages", []), ensure_ascii=False)) // 4
        text = action.text or ""
        calls = json.dumps(action.tool_calls, ensure_ascii=False) if action.tool_calls else ""
        completion = max(
            1,
            (len(text) + len(calls)) // 4 + 4 * len(action.tool_calls),
        )
        usage = {"prompt_tokens": prompt, "completion_tokens": completion}
    usage.setdefault("total_tokens", int(usage.get("prompt_tokens", 0)) + int(usage.get("completion_tokens", 0)))
    details = usage.setdefault("prompt_tokens_details", {})
    details.setdefault("cached_tokens", 0)
    details.setdefault("cache_write_tokens", 0)
    return usage


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        # Keep benchmark output clean.
        return

    def do_POST(self) -> None:  # noqa: N802
        server: "_Server" = self.server  # type: ignore[assignment]
        provider = server.provider
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            self.send_error(400, "invalid json")
            return
        provider._handle_request(self, body)


class _Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address: tuple[str, int], provider: "ReplayProvider"):
        self.provider = provider
        super().__init__(address, _Handler)


class ReplayProvider:
    """A scripted OpenAI-compatible HTTP endpoint bound to a loopback port."""

    def __init__(self, actions: list[dict[str, Any] | ScriptedAction], *, model: str = "bench-replay"):
        self.model = model
        self.actions: deque[ScriptedAction] = deque(
            a if isinstance(a, ScriptedAction) else ScriptedAction.from_json(a)
            for a in actions
        )
        self.requests: list[dict[str, Any]] = []
        self.errors: list[str] = []
        self._lock = threading.Lock()
        self._release = threading.Event()
        self._server: _Server | None = None
        self._thread: threading.Thread | None = None

    # -- lifecycle -----------------------------------------------------
    def __enter__(self) -> "ReplayProvider":
        self.start()
        return self

    def __exit__(self, *exc: Any) -> None:
        self.stop()

    def start(self) -> None:
        self._server = _Server(("127.0.0.1", 0), self)
        self._thread = threading.Thread(
            target=self._server.serve_forever,
            name="bench-replay-provider",
            daemon=True,
        )
        self._thread.start()

    def stop(self) -> None:
        self.release()
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None
        if self._thread is not None:
            self._thread.join(timeout=5)
            self._thread = None

    @property
    def port(self) -> int:
        assert self._server is not None
        return int(self._server.server_port)

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}/v1"

    def release(self) -> None:
        self._release.set()

    def reset_release(self) -> None:
        self._release.clear()

    # -- script consumption --------------------------------------------
    def _next(self, expected: str) -> ScriptedAction | None:
        with self._lock:
            if not self.actions:
                self.errors.append(
                    f"provider received an unexpected {expected} request with an empty script"
                )
                return None
            action = self.actions.popleft()
            if action.kind != expected:
                self.errors.append(
                    f"script action kind mismatch: scripted {action.kind!r}, request is {expected!r}"
                )
            return action

    def _sse(self, handler: BaseHTTPRequestHandler, payload: dict[str, Any]) -> None:
        handler.wfile.write(f"data: {json.dumps(payload, ensure_ascii=False)}\n\n".encode("utf-8"))
        handler.wfile.flush()

    def _handle_request(self, handler: _Handler, body: dict[str, Any]) -> None:
        seq = len(self.requests) + 1
        expected = classify_request(body)
        action = self._next(expected)
        if action is None:
            handler.send_response(500)
            handler.send_header("Content-Type", "application/json")
            handler.end_headers()
            handler.wfile.write(b'{"error":"benchmark script exhausted"}')
            return
        if action.http_error:
            self.requests.append({
                "seq": seq, "kind": expected, "httpStatus": action.http_error,
                "body": body,
            })
            handler.send_response(int(action.http_error))
            handler.send_header("Content-Type", "application/json")
            handler.end_headers()
            handler.wfile.write(b'{"error":"scripted provider error"}')
            return
        if action.hold:
            # Used by cancellation cases: wait for the coordinating harness.
            self._release.wait(timeout=20)
        if action.delay_ms:
            time.sleep(action.delay_ms / 1000.0)

        usage = deterministic_usage(body, action)
        request_record = {
            "seq": seq,
            "kind": expected,
            "receivedAt": time.time(),
            "body": body,
            "response": {
                "text": action.text,
                "toolCalls": action.tool_calls,
            },
            "usage": usage,
        }
        self.requests.append(request_record)

        if action.hold and self._release.is_set():
            # Harness released the hold; do not emit a response so the
            # cancelled client's connection closes (mirrors an aborted stream).
            try:
                handler.wfile.write(b"")
                handler.wfile.flush()
            except Exception:
                pass
            return

        handler.send_response(200)
        handler.send_header("Content-Type", "text/event-stream")
        handler.send_header("Cache-Control", "no-cache")
        handler.send_header("Connection", "close")
        handler.end_headers()
        base = {
            "id": f"chatcmpl-bench-{seq}",
            "object": "chat.completion.chunk",
            "created": 0,
            "model": self.model,
        }
        try:
            # Role chunk.
            self._sse(handler, {**base, "choices": [
                {"index": 0, "delta": {"role": "assistant"}, "finish_reason": None}
            ]})
            if action.text:
                # Stream in deterministic chunks so first-text timing is real.
                text = action.text
                chunk_size = max(1, min(24, len(text)))
                for start in range(0, len(text), chunk_size):
                    self._sse(handler, {**base, "choices": [
                        {"index": 0, "delta": {"content": text[start:start + chunk_size]}, "finish_reason": None}
                    ]})
            for index, call in enumerate(action.tool_calls):
                name = call["name"]
                arguments = call.get("arguments", {})
                arg_text = arguments if isinstance(arguments, str) else json.dumps(arguments, ensure_ascii=False)
                self._sse(handler, {**base, "choices": [
                    {
                        "index": 0,
                        "delta": {
                            "tool_calls": [{
                                "index": index,
                                "id": call.get("id") or f"call_{seq}_{index}",
                                "type": "function",
                                "function": {"name": name, "arguments": arg_text},
                            }]
                        },
                        "finish_reason": None,
                    }
                ]})
            finish = action.finish or ("tool_calls" if action.tool_calls else "stop")
            self._sse(handler, {**base, "choices": [
                {"index": 0, "delta": {}, "finish_reason": finish}
            ]})
            self._sse(handler, {**base, "choices": [], "usage": usage})
            handler.wfile.write(b"data: [DONE]\n\n")
            handler.wfile.flush()
        except Exception:
            # A cancelled request closes the socket; that is expected.
            pass

    # -- diagnostics ---------------------------------------------------
    @property
    def remaining(self) -> int:
        return len(self.actions)

    def usage_summary(self) -> dict[str, dict[str, int]]:
        out: dict[str, dict[str, int]] = {}
        for req in self.requests:
            kind = str(req.get("kind") or "business")
            bucket = out.setdefault(kind, {
                "requests": 0, "input": 0, "output": 0,
                "cacheRead": 0, "cacheWrite": 0,
            })
            usage = req.get("usage") or {}
            details = usage.get("prompt_tokens_details") or {}
            bucket["requests"] += 1
            bucket["input"] += int(usage.get("prompt_tokens") or 0)
            bucket["output"] += int(usage.get("completion_tokens") or 0)
            bucket["cacheRead"] += int(details.get("cached_tokens") or 0)
            bucket["cacheWrite"] += int(details.get("cache_write_tokens") or 0)
        return out
