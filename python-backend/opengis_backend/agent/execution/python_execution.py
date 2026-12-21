"""Python execution strategy for execute_code and script reruns."""

from __future__ import annotations

import json
import logging
import re
from pathlib import Path
from typing import Any, Callable

from opengis_backend.agent.governance.permission import PermissionRuntime


logger = logging.getLogger(__name__)


class PythonExecutionFailed(RuntimeError):
    """Keep sandbox diagnostics available to Pi without marking the step successful."""

    def __init__(self, error: str, content: str):
        super().__init__(error)
        self.content = content


class PythonExecutionRuntime:
    """Execute Python code through the persistent subprocess executor."""

    def __init__(
        self,
        *,
        executor_call: Callable[[str], Any],
        permission_runtime: PermissionRuntime | None = None,
        progress_callback: Callable[[str, str], None] | None = None,
        execution_output_callback: Callable[[str], None] | None = None,
        python_executable: str | None = None,
        workspace_path: str | None = None,
    ) -> None:
        self.executor_call = executor_call
        self.permission_runtime = permission_runtime
        self.progress_callback = progress_callback
        self.execution_output_callback = execution_output_callback
        self.python_executable = python_executable
        self.workspace_path = workspace_path

    def execute_code(self, arguments: dict[str, Any]) -> str:
        code = str(arguments.get("code") or "")
        if not code.strip():
            raise ValueError("No code provided")
        resident_warning = self.resident_dynamic_script_warning(code)
        if resident_warning:
            content = json.dumps(
                {
                    "success": False,
                    "error": "resident_loop_unsupported",
                    "message": resident_warning,
                },
                ensure_ascii=False,
            )
            raise PythonExecutionFailed("resident_loop_unsupported", content)
        platform_import_error = self.platform_import_error(code)
        if platform_import_error:
            content = json.dumps(
                {
                    "success": False,
                    "error": "reserved_platform_import",
                    "message": platform_import_error,
                    "retry": "Call the registered OpenGIS function tool directly instead of importing a Python SDK.",
                },
                ensure_ascii=False,
            )
            raise PythonExecutionFailed("reserved_platform_import", content)

        install_notes: list[str] = []
        installed = self.auto_install_for_code(code)
        if installed:
            install_notes.append(installed)

        try:
            result = self.executor_call(code)
        except Exception as exc:  # executor-level failures (timeout, cancel, death)
            raise self._structured_failure(exc, install_notes) from exc
        missing_import = self.missing_import_from_error(getattr(result, "error", None))
        if missing_import:
            retry_install = self.auto_install_for_code(f"import {missing_import}")
            if retry_install:
                install_notes.append(f"{retry_install}; retrying original code")
                try:
                    result = self.executor_call(code)
                except Exception as exc:  # executor-level failures
                    raise self._structured_failure(exc, install_notes) from exc

        parts: list[str] = []
        if install_notes:
            parts.extend(f"[auto-install] {note}" for note in install_notes)
        if getattr(result, "logs", ""):
            parts.append(str(result.logs))
        output = getattr(result, "output", None)
        if output is not None:
            parts.append(str(output))
        error = getattr(result, "error", None)
        if error:
            state_lost = bool(getattr(result, "state_lost", False))
            if state_lost:
                parts.append(
                    "State lost: the Python namespace was reset. Variables from "
                    "earlier calls are no longer available."
                )
            parts.append(f"Error: {error}")
            raise PythonExecutionFailed(str(error), "\n".join(parts).strip())
        return "\n".join(parts).strip() or "(no output)"

    def _structured_failure(
        self, exc: Exception, install_notes: list[str]
    ) -> PythonExecutionFailed:
        """Translate an executor failure into a model-readable, coded payload.

        The model must be able to distinguish a normal Python exception (state
        kept) from a timeout / death / cancellation (state lost, do not retry
        side-effecting code automatically).
        """
        code = str(getattr(exc, "code", "") or "EXECUTION_ERROR")
        state_lost = bool(getattr(exc, "state_lost", False))
        retryable = code == "EXEC_TIMEOUT"
        message = str(exc) or type(exc).__name__
        payload: dict[str, Any] = {
            "success": False,
            "error": code,
            "message": message,
            "stateLost": state_lost,
            "retryable": retryable,
        }
        if state_lost:
            payload["hint"] = (
                "The Python namespace was reset; variables from earlier calls "
                "are gone. Do not automatically repeat file writes or installs."
            )
        if install_notes:
            payload["notes"] = install_notes
        content = json.dumps(payload, ensure_ascii=False)
        return PythonExecutionFailed(code, content)

    def execute_code_only_tool(self, tool_name: str, arguments: dict[str, Any]) -> str:
        """Proxy child-only helper calls, such as save_plot, into execute_code."""
        if tool_name != "save_plot":
            return json.dumps(
                {
                    "success": False,
                    "error": f"{tool_name} is only available inside execute_code.",
                },
                ensure_ascii=False,
            )

        allowed = {"caption", "filename", "dpi", "auto_close"}
        kwargs = {
            key: value
            for key, value in arguments.items()
            if key in allowed and value is not None
        }
        rendered_kwargs = ", ".join(
            f"{key}={value!r}"
            for key, value in kwargs.items()
        )
        return self.execute_code({"code": f"save_plot({rendered_kwargs})"})

    def load_script_file(self, script_path: str) -> tuple[Path, str]:
        path = self.resolve_script_file(script_path)
        return path, path.read_text(encoding="utf-8", errors="replace")

    def resolve_script_file(self, script_path: str) -> Path:
        if not self.workspace_path:
            raise RuntimeError("workspace_path is required to run a persisted script file")
        workspace = Path(self.workspace_path).expanduser().resolve()
        raw = Path(script_path).expanduser()
        path = raw.resolve() if raw.is_absolute() else (workspace / raw).resolve()
        script_root = (workspace / "script").resolve()
        if path.suffix.lower() != ".py":
            raise ValueError(f"script_path must point to a .py file: {script_path}")
        if script_root != path and script_root not in path.parents:
            raise ValueError(f"script_path must be under workspace script/: {script_path}")
        if not path.exists() or not path.is_file():
            raise FileNotFoundError(f"script not found: {script_path}")
        return path

    def relative_script_path(self, path: Any) -> str:
        try:
            if self.workspace_path:
                return str(Path(path).resolve().relative_to(Path(self.workspace_path).expanduser().resolve()))
        except Exception:
            pass
        return str(path)

    @staticmethod
    def resident_dynamic_script_warning(code: str) -> str | None:
        """Block obvious live-map loops from execute_code."""
        compact = code.lower()
        emits_dynamic_map = (
            "dynamic_layer_update" in compact
            or "emit_dynamic_layer" in compact
            or "emit_dynamic_points" in compact
            or "emit_dynamic_tracks" in compact
            or "emit_moving_objects" in compact
            or "rpc.ui.map.dynamic_layer_update" in compact
        )
        has_resident_loop = (
            re.search(r"\bwhile\s+true\s*:", compact) is not None
            or re.search(r"\bwhile\s+1\s*:", compact) is not None
            or "time.sleep(" in compact
            or "asyncio.sleep(" in compact
        )
        if emits_dynamic_map and has_resident_loop:
            return (
                "This code looks like a resident dynamic-map refresh loop. "
                "Do not run it with execute_code/run_script_file: it will stop "
                "when the agent run stops. Use a finite computation instead."
            )
        return None

    def auto_install_for_code(self, code: str) -> str | None:
        try:
            from opengis_backend.agent.execution.auto_install import auto_install_missing

            return auto_install_missing(
                code,
                python_executable=self.python_executable,
                progress_callback=self.progress_callback,
                output_callback=self.execution_output_callback,
                permission_runtime=self.permission_runtime,
            )
        except Exception:
            logger.warning(
                "auto_install check failed (non-fatal), code execution may fail if packages are missing",
                exc_info=True,
            )
            return None

    @staticmethod
    def platform_import_error(code: str) -> str | None:
        try:
            from opengis_backend.agent.execution.auto_install import (
                extract_imports,
                platform_import_error,
            )

            return platform_import_error(extract_imports(code)) or None
        except Exception:
            return None

    @staticmethod
    def missing_import_from_error(error: Any) -> str | None:
        if not error:
            return None
        text = str(error)
        patterns = [r"No module named ['\"]([^'\"]+)['\"]"]
        for pattern in patterns:
            match = re.search(pattern, text)
            if not match:
                continue
            name = match.group(1).split(".")[0].strip()
            if re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", name):
                return name
        return None

__all__ = ["PythonExecutionFailed", "PythonExecutionRuntime"]
