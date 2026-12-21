"""Pooled Python execution sessions (T4).

A ``SubprocessPythonExecutor`` keeps a child interpreter alive so variables
survive between ``execute_code`` calls. Before this module every agent run
built a fresh executor and destroyed it when the run finished, so a
multi-turn analysis had to recompute everything.

The pool is deliberately conservative:

* Keyed by workspace, conversation, interpreter, environment fingerprint and
  the permission/profile fingerprint.  Two workspaces using the same
  conversation id never share a process.
* Only explicitly leased by a run; the executor callbacks / tools are rebound
  on every lease so old closures never see the new run's privileges.
* Max 2 idle instances, 10 minute TTL (configurable via environment).
* ``cancel_run()`` poisons an executor for the rest of the run; the pool
  discards it.  A timeout only kills the child generation and the session can
  be reused (variables lost, reported to the model).
* Disabled by default for sub-agents, runs without a workspace and runs
  without a conversation id (short-lived executor instead).
"""

from __future__ import annotations

import atexit
import logging
import os
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Optional

logger = logging.getLogger(__name__)

DEFAULT_POOL_TTL_SECONDS = 600.0
DEFAULT_POOL_MAX_IDLE = 2


def _env_float(name: str, default: float) -> float:
    raw = os.getenv(name)
    if raw is None or not str(raw).strip():
        return default
    try:
        value = float(raw)
    except ValueError:
        return default
    return value if value > 0 else default


def _env_int(name: str, default: int) -> int:
    raw = os.getenv(name)
    if raw is None or not str(raw).strip():
        return default
    try:
        value = int(float(raw))
    except ValueError:
        return default
    return value if value >= 0 else default


def pool_enabled() -> bool:
    return os.getenv("OPENGIS_PYTHON_POOL", "1").strip().lower() not in {
        "0",
        "false",
        "off",
        "no",
    }


@dataclass(frozen=True)
class SessionPoolKey:
    """Isolation domain of a pooled interpreter."""

    workspace: str
    conversation_id: str
    python_executable: str
    env_fingerprint: str = ""
    policy_fingerprint: str = ""
    profile: str = ""

    def normalized(self) -> "SessionPoolKey":
        return SessionPoolKey(
            workspace=str(Path(self.workspace).expanduser().resolve()),
            conversation_id=self.conversation_id,
            python_executable=self.python_executable,
            env_fingerprint=self.env_fingerprint,
            policy_fingerprint=self.policy_fingerprint,
            profile=self.profile,
        )


@dataclass
class _PoolEntry:
    key: SessionPoolKey
    executor: Any
    last_used: float
    leased: bool = False
    leases: int = 0


class PooledExecutorLease:
    """A run-scoped lease over a shared ``SubprocessPythonExecutor``.

    It preserves the executor's public surface (``__call__``, ``send_tools``,
    ``config``, ``_proc``...) so existing callers need minimal changes.
    ``cleanup()`` is the lease release; the underlying child survives until the
    pool evicts it.
    """

    def __init__(self, pool: "PythonSessionPool", key: SessionPoolKey, entry: _PoolEntry):
        self._pool = pool
        self._key = key
        self._entry = entry
        self._released = False

    @property
    def executor(self):
        return self._entry.executor

    def __getattr__(self, name: str):
        return getattr(self._entry.executor, name)

    def __call__(self, code: str):
        if self._released:
            raise RuntimeError("Executor lease was already released")
        return self._entry.executor(code)

    def cleanup(self) -> None:
        if self._released:
            return
        self._released = True
        self._pool.release(self)

    # Compatibility: some callers call ``interrupt`` on cancellation.
    def interrupt(self) -> None:
        self._entry.executor.interrupt()


class PythonSessionPool:
    """A small LRU/TTL pool of idle Python interpreters."""

    def __init__(
        self,
        *,
        max_idle: int | None = None,
        ttl_seconds: float | None = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.max_idle = max_idle if max_idle is not None else _env_int(
            "OPENGIS_PYTHON_POOL_MAX_IDLE", DEFAULT_POOL_MAX_IDLE
        )
        self.ttl_seconds = (
            ttl_seconds
            if ttl_seconds is not None
            else _env_float("OPENGIS_PYTHON_POOL_TTL", DEFAULT_POOL_TTL_SECONDS)
        )
        self._clock = clock
        self._lock = threading.RLock()
        self._entries: "OrderedDict[SessionPoolKey, _PoolEntry]" = OrderedDict()
        self._closed = False

    # ── introspection helpers (used by tests and diagnostics) ─────────

    def __len__(self) -> int:
        with self._lock:
            return len(self._entries)

    def idle_count(self) -> int:
        with self._lock:
            return sum(1 for e in self._entries.values() if not e.leased)

    def stats(self) -> dict[str, Any]:
        with self._lock:
            return {
                "entries": len(self._entries),
                "idle": sum(1 for e in self._entries.values() if not e.leased),
                "leased": sum(1 for e in self._entries.values() if e.leased),
                "maxIdle": self.max_idle,
                "ttlSeconds": self.ttl_seconds,
            }

    def keys(self) -> list[SessionPoolKey]:
        with self._lock:
            return list(self._entries.keys())

    # ── acquire / release ─────────────────────────────────────────────

    def acquire(
        self,
        key: SessionPoolKey,
        *,
        create: Callable[[], Any],
        bind: Optional[Callable[[Any], None]] = None,
    ) -> PooledExecutorLease:
        key = key.normalized()
        with self._lock:
            if self._closed:
                raise RuntimeError("PythonSessionPool is closed")
            self._expire_locked()
            entry = self._entries.get(key)
            if entry is not None:
                if entry.leased or not self._usable(entry.executor):
                    entry = None
                else:
                    self._entries.move_to_end(key)
            if entry is None:
                executor = create()
                entry = _PoolEntry(key=key, executor=executor, last_used=self._clock())
                self._entries[key] = entry
            entry.leased = True
            entry.leases += 1
            entry.last_used = self._clock()
            try:
                if bind is not None:
                    bind(entry.executor)
            except Exception:
                entry.leased = False
                self._drop_locked(key)
                raise
            return PooledExecutorLease(self, key, entry)

    def release(self, lease: PooledExecutorLease) -> None:
        key = lease._key
        with self._lock:
            entry = self._entries.get(key)
            if entry is None or entry.executor is not lease._entry.executor:
                # Entry was evicted while the lease was held. No process left.
                return
            entry.leased = False
            entry.last_used = self._clock()
            if not self._usable(entry.executor):
                self._drop_locked(key)
                logger.debug("discarded unusable pooled Python session %s", key.conversation_id)
                return
            self._entries.move_to_end(key)
            self._expire_locked()
            self._enforce_max_idle_locked()

    def _usable(self, executor: Any) -> bool:
        try:
            checker = getattr(executor, "is_usable", None)
            if callable(checker):
                return bool(checker())
        except Exception:
            return False
        return True

    def _drop_locked(self, key: SessionPoolKey) -> None:
        entry = self._entries.pop(key, None)
        if entry is None:
            return
        try:
            entry.executor.cleanup()
        except Exception:
            logger.debug("pooled executor cleanup failed", exc_info=True)

    def _expire_locked(self) -> None:
        now = self._clock()
        expired = [
            key
            for key, entry in self._entries.items()
            if not entry.leased and now - entry.last_used > self.ttl_seconds
        ]
        for key in expired:
            self._drop_locked(key)

    def _enforce_max_idle_locked(self) -> None:
        idle = [
            key for key, entry in self._entries.items() if not entry.leased
        ]
        while len(idle) > max(0, self.max_idle):
            self._drop_locked(idle.pop(0))

    # ── explicit lifecycle ────────────────────────────────────────────

    def sweep(self) -> int:
        """Expire idle sessions (used by tests and periodic callers)."""
        with self._lock:
            before = len(self._entries)
            self._expire_locked()
            return before - len(self._entries)

    def reset_conversation(self, workspace: str, conversation_id: str) -> int:
        """Drop every pooled interpreter for this conversation (reset button)."""
        ws = str(Path(workspace).expanduser().resolve())
        with self._lock:
            targets = [
                key
                for key in self._entries
                if key.workspace == ws and key.conversation_id == conversation_id
            ]
            for key in targets:
                self._drop_locked(key)
            return len(targets)

    def shutdown(self) -> None:
        with self._lock:
            self._closed = True
            for key in list(self._entries.keys()):
                self._drop_locked(key)

    def reopen(self) -> None:
        with self._lock:
            self._closed = False


_default_pool: PythonSessionPool | None = None
_default_pool_lock = threading.Lock()


def get_python_session_pool() -> PythonSessionPool:
    global _default_pool
    with _default_pool_lock:
        if _default_pool is None:
            _default_pool = PythonSessionPool()
            atexit.register(_default_pool.shutdown)
        return _default_pool


def reset_python_session_pool(pool: PythonSessionPool | None = None) -> PythonSessionPool:
    """Replace the module singleton (tests). Returns the new pool."""
    global _default_pool
    with _default_pool_lock:
        if _default_pool is not None:
            _default_pool.shutdown()
        _default_pool = pool or PythonSessionPool()
        return _default_pool


def policy_fingerprint(permission_runtime: Any, profile: Any) -> str:
    """Stable identity of the permission domain (never secrets)."""
    parts: list[str] = []
    if permission_runtime is not None:
        policy = getattr(permission_runtime, "policy", None)
        if policy is not None:
            parts.append(
                "|".join(
                    [
                        str(getattr(policy, "default", "")),
                        str(sorted((getattr(policy, "tool_overrides", {}) or {}).items())),
                        str(getattr(policy, "ask_on_external_paths", "")),
                        str(getattr(policy, "workspace_path", "")),
                        str(getattr(policy, "enforce", "")),
                    ]
                )
            )
        else:
            parts.append(repr(policy))
    if profile is not None:
        parts.append(str(getattr(profile, "name", "")))
        parts.append(str(getattr(profile, "permission_level", "")))
        parts.append(str(getattr(profile, "tool_groups", "")))
    return "::".join(parts)


def build_pooled_executor(
    *,
    ctx: Any,
    executor_kwargs: dict[str, Any],
    build: Callable[..., Any],
    bind: Callable[[Any], None],
    permission_runtime: Any = None,
    profile: Any = None,
    python_executable: str | None = None,
) -> Any:
    """Return a pooled lease when eligible, otherwise a fresh executor.

    ``build`` must construct the executor and ``bind`` must reassign all
    per-run state (callbacks, timeout, working dir).
    """
    meta = getattr(ctx, "meta", None) or {}
    workspace = meta.get("workspace_path")
    conversation_id = getattr(ctx, "conversation_id", None)
    if (
        not pool_enabled()
        or not workspace
        or not conversation_id
        or meta.get("_subagent_depth")
        or meta.get("python_session_pool") is False
    ):
        executor = build(**executor_kwargs)
        bind(executor)
        return executor

    pool = get_python_session_pool()
    key = SessionPoolKey(
        workspace=str(workspace),
        conversation_id=str(conversation_id),
        python_executable=str(python_executable or ""),
        env_fingerprint=str(meta.get("_python_env_fingerprint") or ""),
        policy_fingerprint=policy_fingerprint(permission_runtime, profile),
        profile=str(getattr(profile, "name", "") or ""),
    )
    return pool.acquire(
        key,
        create=lambda: build(**executor_kwargs),
        bind=bind,
    )


__all__ = [
    "DEFAULT_POOL_MAX_IDLE",
    "DEFAULT_POOL_TTL_SECONDS",
    "PooledExecutorLease",
    "PythonSessionPool",
    "SessionPoolKey",
    "build_pooled_executor",
    "get_python_session_pool",
    "policy_fingerprint",
    "pool_enabled",
    "reset_python_session_pool",
]
