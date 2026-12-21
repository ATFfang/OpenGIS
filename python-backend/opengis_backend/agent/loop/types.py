"""Shared agent loop data types."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any


@dataclass
class CodeExecResult:
    """Result of executing Python through the subprocess executor."""

    output: Any = None
    logs: str = ""
    error: str | None = None
    # Structured failure information. ``error_code`` is one of
    # PYTHON_ERROR / EXEC_TIMEOUT / CHILD_DIED / RESOURCE_LIMIT / CANCELLED.
    # ``state_lost`` tells the model that variables from previous calls are no
    # longer available (a new child generation starts on the next call).
    error_code: str | None = None
    state_lost: bool = False
    generation: int = 0


@dataclass
class AgentStep:
    """One observable step in an Pi run."""

    step_num: int
    thought: str = ""
    code: str = ""
    output: str = ""
    error: str | None = None
    is_text_reply: bool = False
    text_reply: str = ""
    duration_ms: float = 0.0


__all__ = ["AgentStep", "CodeExecResult"]
