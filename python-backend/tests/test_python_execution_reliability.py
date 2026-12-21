"""T4: Python execution lifecycle, timeouts, cancellation and session pooling."""

from __future__ import annotations

import json
import time
from pathlib import Path

import pytest

from opengis_backend.agent.execution.executor import (
    ExecTimeout,
    ExecutionCancelled,
    SubprocessExecutorConfig,
    SubprocessPythonExecutor,
)
from opengis_backend.agent.execution.python_execution import (
    PythonExecutionFailed,
    PythonExecutionRuntime,
)
from opengis_backend.agent.execution.session_pool import (
    PythonSessionPool,
    SessionPoolKey,
    policy_fingerprint,
    reset_python_session_pool,
)


def _executor(timeout: float = 20.0) -> SubprocessPythonExecutor:
    return SubprocessPythonExecutor(config=SubprocessExecutorConfig(exec_timeout=timeout))


def test_timeout_kills_generation_and_next_call_can_restart():
    executor = _executor(timeout=1.5)
    try:
        assert executor("x = 41").error is None
        assert "41" in str(executor("print(x)").logs)
        gen_before = executor._generation
        with pytest.raises(ExecTimeout) as excinfo:
            executor("import time; time.sleep(10)")
        assert excinfo.value.code == "EXEC_TIMEOUT"
        assert excinfo.value.state_lost is True
        assert executor._proc is None
        assert executor._generation > gen_before
        # The run is NOT cancelled: the next explicit call spawns a new child.
        result = executor("print('new', globals().get('x', 'missing'))")
        assert result.error is None
        assert "missing" in result.logs
        assert executor._proc is not None
    finally:
        executor.cleanup()


def test_timeout_structured_error_tells_model_state_is_lost():
    executor = _executor(timeout=1.5)
    runtime = PythonExecutionRuntime(executor_call=executor)
    try:
        runtime.execute_code({"code": "answer = 42"})
        with pytest.raises(PythonExecutionFailed) as excinfo:
            runtime.execute_code({"code": "import time; time.sleep(10)"})
        payload = json.loads(excinfo.value.content)
        assert payload["error"] == "EXEC_TIMEOUT"
        assert payload["stateLost"] is True
        assert payload["retryable"] is True
        # A resumed call can now start from a clean namespace.
        assert "missing" in runtime.execute_code(
            {"code": "print(globals().get('answer', 'missing'))"}
        )
    finally:
        executor.cleanup()


def test_normal_python_exception_keeps_child_and_variables():
    executor = _executor()
    try:
        assert executor("value = 7").error is None
        result = executor("raise ValueError('bad input')")
        assert result.error and "bad input" in result.error
        assert result.error_code == "PYTHON_ERROR"
        assert result.state_lost is False
        assert "7" in str(executor("print(value)").logs)
        assert executor._proc is not None
    finally:
        executor.cleanup()


def test_cancel_is_sticky_for_the_run_and_prevents_further_code(tmp_path: Path):
    marker = tmp_path / "should-not-exist.txt"
    executor = _executor()
    try:
        assert executor("print('warm')").error is None
        executor.cancel_run()
        with pytest.raises(ExecutionCancelled):
            executor(
                "from pathlib import Path; "
                f"Path({str(marker)!r}).write_text('ran')"
            )
        assert not marker.exists()
        # Even another call after the cancellation cannot revive the run.
        with pytest.raises(ExecutionCancelled):
            executor("print('revived')")
        assert executor.is_usable() is False
        assert executor._proc is None
    finally:
        executor.cleanup()


def test_legacy_interrupt_is_run_cancellation():
    executor = _executor()
    executor.send_tools({})
    executor.interrupt()
    with pytest.raises(ExecutionCancelled, match="cancelled"):
        executor("print('unexpected')")
    assert executor._proc is None


def _pool_key(workspace: Path, conversation: str = "conv") -> SessionPoolKey:
    import sys

    return SessionPoolKey(
        workspace=str(workspace),
        conversation_id=conversation,
        python_executable=sys.executable,
    )


def test_pool_reuses_interpreter_within_same_workspace_and_conversation(tmp_path: Path):
    pool = PythonSessionPool(max_idle=2, ttl_seconds=60)
    try:
        key = _pool_key(tmp_path)
        lease1 = pool.acquire(
            key,
            create=SubprocessPythonExecutor,
            bind=lambda ex: None,
        )
        lease1("shared = 123")
        proc = lease1._proc
        lease1.cleanup()  # release, not destroy
        assert pool.idle_count() == 1
        lease2 = pool.acquire(key, create=SubprocessPythonExecutor, bind=lambda ex: None)
        assert lease2._proc is proc
        assert "123" in str(lease2("print(shared)").logs)
        lease2.cleanup()
        pool.shutdown()
        assert len(pool) == 0
    finally:
        pool.shutdown()


def test_pool_isolates_same_conversation_in_different_workspaces(tmp_path: Path):
    pool = PythonSessionPool(max_idle=4, ttl_seconds=60)
    a, b = tmp_path / "a", tmp_path / "b"
    a.mkdir()
    b.mkdir()
    try:
        la = pool.acquire(_pool_key(a), create=SubprocessPythonExecutor, bind=lambda ex: None)
        lb = pool.acquire(_pool_key(b), create=SubprocessPythonExecutor, bind=lambda ex: None)
        la("name = 'workspace-a'")
        lb("name = 'workspace-b'")
        assert "workspace-a" in str(la("print(name)").logs)
        assert "workspace-b" in str(lb("print(name)").logs)
        assert la._proc is not lb._proc
        la.cleanup()
        lb.cleanup()
    finally:
        pool.shutdown()


def test_pool_ttl_evicts_idle_but_not_leased(tmp_path: Path):
    now = [0.0]
    pool = PythonSessionPool(max_idle=2, ttl_seconds=10, clock=lambda: now[0])
    try:
        key = _pool_key(tmp_path)
        lease = pool.acquire(key, create=SubprocessPythonExecutor, bind=lambda ex: None)
        now[0] = 100.0
        # Leased sessions must never be evicted by TTL.
        assert pool.sweep() == 0
        lease.cleanup()
        now[0] = 200.0 + 11.0
        assert pool.sweep() == 1
        assert len(pool) == 0
    finally:
        pool.shutdown()


def test_pool_max_idle_lru_eviction_and_cancelled_session_discarded(tmp_path: Path):
    pool = PythonSessionPool(max_idle=1, ttl_seconds=60)
    try:
        a, b = tmp_path / "a", tmp_path / "b"
        a.mkdir()
        b.mkdir()
        la = pool.acquire(_pool_key(a), create=SubprocessPythonExecutor, bind=lambda ex: None)
        la("a_var = 1")
        proc_a = la._proc
        la.cleanup()
        lb = pool.acquire(_pool_key(b), create=SubprocessPythonExecutor, bind=lambda ex: None)
        lb("b_var = 2")
        lb.cleanup()
        assert len(pool) == 1
        assert pool.keys()[0].workspace == str(b.resolve())
        assert proc_a.poll() is not None

        # A cancelled lease poisons the executor; release discards it.
        lc = pool.acquire(_pool_key(a), create=SubprocessPythonExecutor, bind=lambda ex: None)
        lc("a_var = 3")
        lc.interrupt()
        lc.cleanup()
        assert [k.workspace for k in pool.keys()] == [str(b.resolve())]
    finally:
        pool.shutdown()


def test_pool_clear_conversation_leaves_other_workspaces(tmp_path: Path):
    pool = PythonSessionPool(max_idle=2, ttl_seconds=60)
    try:
        a, b = tmp_path / "a", tmp_path / "b"
        a.mkdir()
        b.mkdir()
        la = pool.acquire(_pool_key(a), create=SubprocessPythonExecutor, bind=lambda ex: None)
        la.cleanup()
        lb = pool.acquire(_pool_key(b), create=SubprocessPythonExecutor, bind=lambda ex: None)
        lb.cleanup()
        assert pool.reset_conversation(str(a), "conv") == 1
        assert [k.workspace for k in pool.keys()] == [str(b.resolve())]
        assert pool.reset_conversation(str(a), "conv") == 0
    finally:
        pool.shutdown()


def test_policy_fingerprint_changes_with_profile_or_policy():
    from opengis_backend.agent.governance.permission import PermissionRuntime
    from opengis_backend.agent.governance.profile import AgentProfile

    build = AgentProfile.gis_build()
    plan = AgentProfile.gis_plan()
    rp = PermissionRuntime.from_profile(build, workspace_path="/tmp/w")
    rpp = PermissionRuntime.from_profile(plan, workspace_path="/tmp/w")
    assert policy_fingerprint(rp, build) != policy_fingerprint(rpp, plan)
    assert policy_fingerprint(rp, build) == policy_fingerprint(rp, build)


def test_factory_common_pools_only_when_conversation_and_workspace_present(tmp_path: Path):
    """build_pooled_executor gates on workspace + conversation id."""
    from opengis_backend.agent.execution.session_pool import build_pooled_executor
    from opengis_backend.tools.context import ToolContext

    pool_calls: list[tuple] = []

    class FakePool:
        pass

    pool_before = reset_python_session_pool(PythonSessionPool(max_idle=2, ttl_seconds=60))

    def build(**kwargs):
        return SubprocessPythonExecutor(config=SubprocessExecutorConfig(exec_timeout=5))

    try:
        no_conv = build_pooled_executor(
            ctx=ToolContext(meta={"workspace_path": str(tmp_path)}),
            executor_kwargs={},
            build=build,
            bind=lambda ex: None,
        )
        assert not hasattr(no_conv, "_pool")

        with_ctx = build_pooled_executor(
            ctx=ToolContext(conversation_id="c1", meta={"workspace_path": str(tmp_path)}),
            executor_kwargs={},
            build=build,
            bind=lambda ex: None,
        )
        assert hasattr(with_ctx, "_pool")
        assert len(pool_before) == 1
        with_ctx.cleanup()
    finally:
        reset_python_session_pool()
