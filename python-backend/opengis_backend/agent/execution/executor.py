"""Subprocess-backed Python executor for the OpenGIS agent loop.

Replaces the default in-process executor with a **real** Python subprocess.
The child has the full stdlib, can ``pip install``, ``git clone``, spawn GPU
workloads, and run for tens of minutes — exactly what's needed for
GNNWR-class workloads.

Safety is handled by the permission gate, workspace-scoped execution, and
script archiving. The sandbox philosophy here is explicitly
**"Claude Code-style", not "Docker-style"**.

Protocol
--------
See ``execution/subprocess_runner.py`` for the full wire format. In short:

* Parent and child exchange newline-delimited JSON over stdin/stdout.
* The child has stub functions for each Tool; calling a stub pipes
  an RPC back to the parent, which invokes the real Tool and sends
  the result back.
* Output value of an ``exec`` call is returned via ``{"kind":"done",
  "ok": true, "output": ..., "logs": ...}``.
"""

from __future__ import annotations

import json
import logging
import asyncio
import os
import queue
import signal
import subprocess

logger = logging.getLogger(__name__)
import sys
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Optional

from opengis_backend.agent.loop.types import CodeExecResult

_IS_WINDOWS = sys.platform == "win32"


# ─────────────────────────────────────────────────────────────────────
# Configuration
# ─────────────────────────────────────────────────────────────────────


@dataclass
class SubprocessExecutorConfig:
    """Per-run configuration for the subprocess executor."""

    # Python interpreter to run in the child. Defaults to the same one
    # that's running us. Callers may replace this with the workspace-local
    # venv so pip installs stay per-project.
    python_executable: str = field(default_factory=lambda: sys.executable)

    # Working directory for the child. Chat-layer callers should pass the
    # workspace root; None → child inherits cwd.
    working_dir: Optional[str] = None

    # Extra env for the child. We always set ``PYTHONUNBUFFERED=1``.
    env: Optional[dict[str, str]] = None

    # Seconds to wait for a single exec call before we SIGTERM.
    # None → no per-call timeout. Default 10 min matches the existing
    # agent.chat budget in MEMORY.
    exec_timeout: Optional[float] = 600.0

    # Seconds to wait after SIGTERM before we SIGKILL on shutdown.
    kill_grace: float = 2.0


# ─────────────────────────────────────────────────────────────────────
# Exceptions
# ─────────────────────────────────────────────────────────────────────


class SubprocessExecutorError(RuntimeError):
    """Wrapper for anything that breaks the IPC contract."""

    code = "EXECUTION_ERROR"
    state_lost = False


class ChildDiedError(SubprocessExecutorError):
    """The child process exited before completing the requested operation."""

    code = "CHILD_DIED"
    state_lost = True


class ExecTimeout(SubprocessExecutorError):
    """A single exec call exceeded ``config.exec_timeout``."""

    code = "EXEC_TIMEOUT"
    state_lost = True


class ExecutionCancelled(SubprocessExecutorError):
    """The owning run asked to stop executing Python."""

    code = "CANCELLED"
    state_lost = True

# ─────────────────────────────────────────────────────────────────────
# Executor
# ─────────────────────────────────────────────────────────────────────


class SubprocessPythonExecutor:
    """Subprocess executor for the agent loop.

    Implements the protocol:

    * ``send_tools(tools: dict[str, Any]) -> None``
    * ``send_variables(variables: dict) -> None``
    * ``__call__(code_action: str) -> CodeExecResult``
    * ``cleanup() -> None``

    Lifecycle
    ---------
    The child is spawned **lazily** on first use (first ``send_variables`` or
    first ``__call__``), and re-used across multiple ``__call__`` invocations
    for the same agent.run — so state (imports, dataframes, trained models)
    persists between steps just like in a Jupyter kernel.

    Thread-safety
    -------------
    The agent loop calls ``__call__`` one at a time.
    We therefore *don't* need to serialise exec calls ourselves. We DO use
    a background reader thread to drain stdout into a queue.
    """

    def __init__(
        self,
        config: Optional[SubprocessExecutorConfig] = None,
        stdout_listener: Optional[Callable[[str], None]] = None,
        risky_op_listener: Optional[Callable[[dict], None]] = None,
        plot_saved_listener: Optional[Callable[[dict], None]] = None,
    ) -> None:
        self.config = config or SubprocessExecutorConfig()
        self._stdout_listener = stdout_listener
        self._risky_op_listener = risky_op_listener
        self._plot_saved_listener = plot_saved_listener
        # Tool registry. Key is the tool name as the LLM sees it;
        # value is the callable we invoke on RPC (a Tool forward, usually).
        self._tools: dict[str, Any] = {}
        # Names the live child namespace was initialised with. When a warm
        # pooled executor is re-leased for the same tool set, re-sending
        # "init" would rebuild the namespace and silently drop variables.
        self._initialized_tool_names: Optional[tuple[str, ...]] = None
        self._proc: Optional[subprocess.Popen] = None
        self._reader_thread: Optional[threading.Thread] = None
        # Messages coming from the child, except 'stdout' and 'stderr'
        # which we fan out to listeners immediately.
        self._msg_q: "queue.Queue[dict]" = queue.Queue()
        self._shutdown = threading.Event()
        self._cancelled = threading.Event()
        self._async_loop: Optional[asyncio.AbstractEventLoop] = None
        # One lock protects child creation, generation switches and teardown.
        # Timeouts and cancellation may arrive from different threads.
        self._lifecycle_lock = threading.RLock()
        self._generation = 0
        self._last_error: Optional[str] = None

    # ─────────────────────────────────────────────────────────────────────
    # Agent loop protocol
    # ─────────────────────────────────────────────────────────────────────

    def send_tools(self, tools: dict[str, Any]) -> None:
        """Snapshot tools without starting Python for map-only or text runs.

        We snapshot callables here. The child doesn't see the tools
        themselves — it gets *names only* and receives values via
        ``tool_call`` RPCs back to us.

        ``tools`` is a dict mapping tool name → callable.
        """
        self._tools = dict(tools)
        names = tuple(self._tools.keys())
        if self._proc is not None and self._proc.poll() is None:
            # Warm pooled interpreter with the same tool names: keep the
            # namespace so variables from the previous turn survive.
            if self._initialized_tool_names == names:
                return
            self._initialize_namespace()

    def _initialize_namespace(self) -> None:
        self._send({
            "kind": "init",
            "tool_names": list(self._tools.keys()),
            # Reserved for future import policy enforcement. The subprocess
            # currently ignores this because import whitelists are not enabled.
            "authorized_imports": ["*"],
        })
        msg = self._expect({"init_ok"})
        if msg.get("kind") != "init_ok":
            raise SubprocessExecutorError(f"Unexpected init response: {msg!r}")
        self._initialized_tool_names = tuple(self._tools.keys())

    def send_variables(self, variables: dict[str, Any]) -> None:
        """Inject named values into the child's globals.

        Can be used to pre-seed state (for example an initial plan).
        We route each entry via ``set_var``.
        """
        with self._lifecycle_lock:
            self._ensure_child()
            for name, value in variables.items():
                # Only JSON-serialisable values survive the pipe. Non-JSON
                # values are dropped with a warning — matches the Docker/E2B
                # executor behaviour.
                try:
                    json.dumps(value, default=str)
                except (TypeError, ValueError):
                    self._log_stderr(
                        f"[SubprocessPythonExecutor] skipping non-serialisable var '{name}'\n"
                    )
                    continue
                self._send({"kind": "set_var", "name": name, "value": value})
                self._expect({"set_var_ok"})

    def __call__(self, code_action: str) -> CodeExecResult:
        """Execute ``code_action`` in the child and return a CodeExecResult."""
        self._ensure_child()
        generation = self._generation
        self._send({"kind": "exec", "code": code_action})

        deadline = (
            time.monotonic() + self.config.exec_timeout
            if self.config.exec_timeout is not None
            else None
        )

        while True:
            msg = self._recv(deadline=deadline)
            kind = msg.get("kind")

            if kind == "stdout":
                # Live-streamed print output. Already routed by _reader_loop.
                continue

            if kind == "tool_call":
                self._handle_tool_call(msg)
                continue

            if kind == "done":
                if msg.get("ok"):
                    return CodeExecResult(
                        output=msg.get("output"),
                        logs=msg.get("logs", "") or "",
                        generation=generation,
                    )
                # Child-side failure: wrap as a CodeExecResult with error.
                err = msg.get("error") or "unknown error"
                logs = msg.get("logs", "") or ""
                return CodeExecResult(
                    error=f"{err}\n--- stdout before error ---\n{logs}",
                    logs=logs,
                    error_code="PYTHON_ERROR",
                    generation=generation,
                )

            # Anything else is a protocol bug; log and keep waiting.
            self._log_stderr(f"[executor] unexpected msg: {msg!r}\n")

    def cleanup(self) -> None:
        """Final teardown of this executor. Safe to call more than once."""
        self._shutdown.set()
        self.terminate_child("cleanup")
        if self._async_loop is not None and not self._async_loop.is_closed():
            self._async_loop.close()
            self._async_loop = None

    # ─────────────────────────────────────────────────────────────────────
    # Lifecycle: terminate generation / cancel run / close
    # ─────────────────────────────────────────────────────────────────────

    def terminate_child(self, reason: str = "terminate", hard: bool = False) -> None:
        """Destroy the current child generation but allow a later restart.

        ``hard=True`` (used for user cancellation) kills the process group
        immediately instead of waiting for a graceful shutdown — a sleeping
        child must not get a chance to perform a late write.

        A timeout only loses the state of *this* generation: the run keeps
        going and the next explicit call spawns a fresh child. Generation
        guard in the reader thread discards late stdout / done / tool calls
        belonging to the dead generation.
        """
        with self._lifecycle_lock:
            proc = self._proc
            self._last_error = reason
            self._generation += 1
            self._proc = None
            self._initialized_tool_names = None
            self._msg_q = queue.Queue()
            if proc is None:
                return
            try:
                if proc.poll() is None:
                    if hard:
                        # Cancellation: no grace period — kill the whole tree now.
                        try:
                            if _IS_WINDOWS:
                                proc.kill()
                            else:
                                os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
                            proc.wait(timeout=min(self.config.kill_grace, 1.0))
                        except Exception:
                            self._terminate(proc)
                    else:
                        try:
                            if proc.stdin and not proc.stdin.closed:
                                proc.stdin.write(json.dumps({"kind": "shutdown"}) + "\n")
                                proc.stdin.flush()
                        except Exception:
                            pass
                        try:
                            proc.wait(timeout=self.config.kill_grace)
                        except subprocess.TimeoutExpired:
                            self._terminate(proc)
            finally:
                try:
                    if proc.stdin and not proc.stdin.closed:
                        proc.stdin.close()
                except Exception:
                    pass
                reader = self._reader_thread
                self._reader_thread = None
                if reader is not None and reader.is_alive() and reader is not threading.current_thread():
                    reader.join(timeout=2.0)
                # Close the old generation's pipes now, before a later spawn
                # may reuse the same fd numbers; a delayed Popen GC closing a
                # reused fd would kill the new child.
                for stream_name in ("stdout", "stderr"):
                    stream = getattr(proc, stream_name, None)
                    try:
                        if stream is not None and not stream.closed:
                            stream.close()
                    except Exception:
                        pass

    def cancel_run(self) -> None:
        """Cancel the owning run: no later explicit call may start Python."""
        self._cancelled.set()
        self.terminate_child("cancelled", hard=True)

    def close(self) -> None:
        self.cleanup()

    def is_usable(self) -> bool:
        """Whether this executor can still serve a later call."""
        return not self._cancelled.is_set() and not self._shutdown.is_set()

    def configure_run(
        self,
        *,
        stdout_listener: Optional[Callable[[str], None]] = None,
        risky_op_listener: Optional[Callable[[dict], None]] = None,
        plot_saved_listener: Optional[Callable[[dict], None]] = None,
        exec_timeout: Optional[float] = None,
        working_dir: Optional[str] = None,
    ) -> None:
        """Rebind per-run state when a pooled executor is leased again.

        The child process (and its variables) survives across runs, but the
        callbacks, timeout, working directory and tool closures must always
        belong to the run that owns the lease.
        """
        self._stdout_listener = stdout_listener
        self._risky_op_listener = risky_op_listener
        self._plot_saved_listener = plot_saved_listener
        if exec_timeout is not None:
            self.config.exec_timeout = exec_timeout
        if working_dir is not None:
            self.config.working_dir = working_dir

    # ─────────────────────────────────────────────────────────────────────
    # Interrupt
    # ─────────────────────────────────────────────────────────────────────

    def interrupt(self) -> None:
        """Cancel the owning run (kept for RPC compatibility).

        Cancellation is sticky for the run: the child tree is destroyed and
        every later call raises ``ExecutionCancelled``. Use
        :meth:`terminate_child` for a single-generation timeout instead.
        """
        self.cancel_run()

    # ─────────────────────────────────────────────────────────────────────
    # Internals: subprocess lifecycle
    # ─────────────────────────────────────────────────────────────────────

    def _ensure_child(self) -> None:
        with self._lifecycle_lock:
            if self._cancelled.is_set():
                raise ExecutionCancelled("Execution cancelled")
            if self._shutdown.is_set():
                raise SubprocessExecutorError("Executor was closed")
            if self._proc is not None and self._proc.poll() is None:
                return

            if self._proc is not None:
                # The previous generation died on its own.
                self.terminate_child("child_died")
            env = os.environ.copy()
            if self.config.env:
                env.update(self.config.env)
            # R01 revalidation: host credentials must never reach sandbox children
            # (nor their descendants). server.py pops its env token at import; this
            # is the second line of defence for executor config merges.
            for _secret_key in ("OPENGIS_EXECUTOR_TOKEN", "OPENGIS_WS_TOKEN"):
                env.pop(_secret_key, None)
            env.setdefault("PYTHONUNBUFFERED", "1")
            env.setdefault("PYTHONIOENCODING", "utf-8")

            creationflags = 0
            start_new_session = False
            if _IS_WINDOWS:
                # CREATE_NEW_PROCESS_GROUP lets us send CTRL_BREAK_EVENT later.
                creationflags = subprocess.CREATE_NEW_PROCESS_GROUP  # type: ignore[attr-defined]
            else:
                start_new_session = True  # new process group, for SIGKILL fan-out

            self._generation += 1
            generation = self._generation
            self._msg_q = queue.Queue()
            self._proc = subprocess.Popen(
                [
                    self.config.python_executable,
                    "-u",
                    "-m",
                    "opengis_backend.agent.execution.subprocess_runner",
                ],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                cwd=self.config.working_dir,
                env=env,
                creationflags=creationflags,
                start_new_session=start_new_session,
                bufsize=1,  # line-buffered on the parent side
                text=True,
                encoding="utf-8",
            )
            if self._cancelled.is_set():
                self.terminate_child("cancelled")
                raise ExecutionCancelled("Execution cancelled")
            self._shutdown.clear()
            self._reader_thread = threading.Thread(
                target=self._reader_loop,
                args=(self._proc, generation, self._msg_q),
                name="opengis-exec-reader",
                daemon=True,
            )
            self._reader_thread.start()

            # Also drain stderr in a daemon thread so a chatty child can't
            # deadlock the pipe.
            threading.Thread(
                target=self._stderr_loop,
                args=(self._proc,),
                name="opengis-exec-stderr",
                daemon=True,
            ).start()

            # Wait for the initial "ready" handshake.
            ready = self._expect({"ready"}, timeout=5.0)
            if ready.get("kind") != "ready":
                raise SubprocessExecutorError(f"Child did not report ready: {ready!r}")

            self._initialize_namespace()

    def _terminate(self, proc: subprocess.Popen) -> None:
        try:
            if _IS_WINDOWS:
                proc.terminate()
            else:
                os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
            try:
                proc.wait(timeout=self.config.kill_grace)
            except subprocess.TimeoutExpired:
                if _IS_WINDOWS:
                    proc.kill()
                else:
                    os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        except Exception as e:
            self._log_stderr(f"[executor] terminate failed: {e}\n")

    # ─────────────────────────────────────────────────────────────────────
    # Internals: IPC primitives
    # ─────────────────────────────────────────────────────────────────────

    def _send(self, obj: dict) -> None:
        if self._proc is None or self._proc.stdin is None:
            raise SubprocessExecutorError("Child not running")
        line = json.dumps(obj, default=str) + "\n"
        try:
            self._proc.stdin.write(line)
            self._proc.stdin.flush()
        except (BrokenPipeError, OSError) as e:
            raise ChildDiedError(f"Child pipe closed while writing: {e}") from e

    def _recv(self, deadline: Optional[float] = None) -> dict:
        """Block on the next control message from the child.

        ``stdout`` messages are handled inline by the reader loop (fanned
        out to listeners), so they don't appear here — otherwise long
        prints would spam the caller's message stream.
        """
        while True:
            if self._cancelled.is_set():
                raise ExecutionCancelled("Execution cancelled")
            remaining = deadline - time.monotonic() if deadline is not None else 0.25
            if remaining <= 0:
                # A timeout only kills this generation. It must not poison the
                # executor for the rest of the run: the next call may spawn a
                # fresh child and report stateLost.
                self.terminate_child("timeout")
                raise ExecTimeout("exec call exceeded timeout")
            try:
                return self._msg_q.get(timeout=min(remaining, 0.25))
            except queue.Empty:
                proc = self._proc
                if proc is None or proc.poll() is not None:
                    self.terminate_child("child_died")
                    raise ChildDiedError("Python execution process exited")

    def _expect(
        self,
        kinds: set[str],
        timeout: Optional[float] = 10.0,
    ) -> dict:
        deadline = None if timeout is None else time.monotonic() + timeout
        while True:
            msg = self._recv(deadline=deadline)
            if msg.get("kind") in kinds:
                return msg
            # Drop unexpected messages, continue waiting.
            self._log_stderr(f"[executor] dropping unexpected msg: {msg!r}\n")

    def _reader_loop(
        self,
        proc: subprocess.Popen | None = None,
        generation: int | None = None,
        msg_q: "queue.Queue[dict]" | None = None,
    ) -> None:
        """Drain the child's stdout forever."""
        proc = proc if proc is not None else self._proc
        generation = self._generation if generation is None else generation
        msg_q = msg_q if msg_q is not None else self._msg_q
        if proc is None or proc.stdout is None:
            return
        for line in proc.stdout:
            if self._shutdown.is_set() or generation != self._generation:
                break
            line = line.rstrip("\r\n")
            if not line:
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                # Non-JSON output from the child — shouldn't happen, but
                # surface it so we don't silently lose it.
                self._log_stderr(f"[child non-JSON] {line}\n")
                continue

            kind = msg.get("kind")
            if kind == "stdout":
                text = msg.get("text", "")
                if self._stdout_listener is not None:
                    try:
                        self._stdout_listener(text)
                    except Exception as e:
                        self._log_stderr(f"[executor] stdout listener raised: {e}\n")
                # Also forward stdout messages into the main queue so
                # __call__ can observe them if it wants — but normally
                # they are dropped by _recv's filter above.
                continue
            if kind == "stderr":
                self._log_stderr(msg.get("text", ""))
                continue
            if kind == "risky_op":
                # D3 telemetry — fan out to the listener, do NOT enqueue
                # (so exec's __call__ loop never sees these).
                if self._risky_op_listener is not None:
                    try:
                        self._risky_op_listener(msg)
                    except Exception as e:
                        self._log_stderr(f"[executor] risky_op listener raised: {e}\n")
                continue
            if kind == "plot_saved":
                # Child saved a matplotlib figure locally and wants the
                # parent to notify the chat UI.
                if self._plot_saved_listener is not None:
                    try:
                        self._plot_saved_listener(msg)
                    except Exception as e:
                        self._log_stderr(f"[executor] plot_saved listener raised: {e}\n")
                continue
            if generation != self._generation:
                break
            msg_q.put(msg)

    def _stderr_loop(self, proc: subprocess.Popen | None = None) -> None:
        proc = proc if proc is not None else self._proc
        if proc is None or proc.stderr is None:
            return
        for line in proc.stderr:
            if self._shutdown.is_set():
                break
            self._log_stderr(line)

    def _log_stderr(self, text: str) -> None:
        # Forward the child's stderr through our own stderr so the runtime
        # logging handlers pick it up naturally.
        try:
            sys.stderr.write(text)
            sys.stderr.flush()
        except Exception:
            pass

    # ─────────────────────────────────────────────────────────────────────
    # Internals: tool bridge
    # ─────────────────────────────────────────────────────────────────────

    def _handle_tool_call(self, msg: dict) -> None:
        """Invoke a registered tool on behalf of the child."""
        import time as _time

        call_id = msg.get("call_id") or uuid.uuid4().hex
        name = msg.get("name")
        args = msg.get("args") or []
        kwargs = msg.get("kwargs") or {}

        tool = self._tools.get(name) if isinstance(name, str) else None
        if tool is None:
            logger.error("TOOL NOT FOUND: %s (call_id=%s)", name, call_id[:8])
            self._send({
                "kind": "tool_result",
                "call_id": call_id,
                "ok": False,
                "error": f"Tool not found: {name!r}",
            })
            return

        # Log tool call start (INFO — always visible)
        _args_repr = repr(args)[:200] if args else ""
        _kwargs_repr = repr(kwargs)[:200] if kwargs else ""
        _params = ", ".join(filter(None, [_args_repr, _kwargs_repr]))
        logger.info("TOOL CALL: %s(%s)", name, _params)
        logger.debug("TOOL CALL [%s] full args=%s  kwargs=%s", name, args, kwargs)

        t0 = _time.monotonic()
        try:
            # Tool is callable: tool(*args, **kwargs) invokes the tool.
            value = tool(*args, **kwargs)
            # Defensive: if the tool is `async def`, unwrap the
            # coroutine on a private loop. Without this guard, we'd hand
            # back a `<coroutine object>` to the child and the LLM would
            # be very confused.
            import inspect as _inspect
            if _inspect.iscoroutine(value):
                import asyncio as _asyncio
                if self._async_loop is None or self._async_loop.is_closed():
                    self._async_loop = _asyncio.new_event_loop()
                value = self._async_loop.run_until_complete(value)
        except Exception as e:  # noqa: BLE001
            duration_ms = (_time.monotonic() - t0) * 1000
            logger.error(
                "TOOL FAIL: %s — %s: %s (%.0fms)  params=%s",
                name, type(e).__name__, e, duration_ms, _params,
            )
            self._send({
                "kind": "tool_result",
                "call_id": call_id,
                "ok": False,
                "error": f"{type(e).__name__}: {e}",
            })
            return

        duration_ms = (_time.monotonic() - t0) * 1000

        # Ensure the return value survives the pipe. If it doesn't,
        # fall back to repr — matches the JSON-RPC handler's NumpyEncoder
        # spirit.
        try:
            json.dumps(value, default=str)
            safe_value = value
        except (TypeError, ValueError):
            safe_value = repr(value)

        # Log tool result (INFO for summary, DEBUG for full payload)
        _result_summary = repr(safe_value)[:200]
        logger.info("TOOL OK: %s — %.0fms — result: %s", name, duration_ms, _result_summary)
        logger.debug("TOOL RESULT [%s] full: %s", name, repr(safe_value)[:1000])

        self._send({
            "kind": "tool_result",
            "call_id": call_id,
            "ok": True,
            "value": safe_value,
        })


__all__ = [
    "SubprocessPythonExecutor",
    "SubprocessExecutorConfig",
    "SubprocessExecutorError",
    "ChildDiedError",
    "ExecTimeout",
]
