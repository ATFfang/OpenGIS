"""Shared construction helpers for Pi tool execution."""

from __future__ import annotations

import inspect
import logging
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from opengis_backend.agent.context.context_projector import ContextProjector
from opengis_backend.agent.context.request_budget import RequestBudgetManager
from opengis_backend.agent.execution.executor_factory import build_subprocess_executor
from opengis_backend.agent.execution.session_pool import build_pooled_executor
from opengis_backend.agent.execution.tool_output import ToolOutputRuntime
from opengis_backend.agent.execution.tool_runtime import ToolRuntime, build_tool_schemas
from opengis_backend.agent.execution.tool_semantics import (
    CONSOLIDATED_REPLACED,
    CONSOLIDATED_TOOLS,
    consolidated_tools_enabled,
)
from opengis_backend.agent.governance.permission import PermissionRuntime
from opengis_backend.agent.governance.profile import AgentProfile
from opengis_backend.agent.prompts import OPENGIS_SYSTEM_PROMPT
from opengis_backend.agent.telemetry.event_log import MessagePart
from opengis_backend.agent.tools import build_tool_callables, filter_agent_tools
from opengis_backend.skills.discovery import UserSkillDiscovery, format_available_skills
from opengis_backend.tools.context import ToolContext, run_async_from_sync
from opengis_backend.tools.registry import ToolRegistry

logger = logging.getLogger(__name__)


@dataclass
class PiToolHost:
    tool_schemas: list[dict[str, Any]]
    executor: Any
    tool_runtime: ToolRuntime
    system_prompt: str
    project_memory: str = ""


def compose_system_prompt(ctx: ToolContext) -> str:
    """Project task-specific memory separately from the workspace prompt."""
    workspace = (getattr(ctx, "meta", None) or {}).get("workspace_path")
    user_skills = UserSkillDiscovery(workspace_path=workspace).list()
    prompt = OPENGIS_SYSTEM_PROMPT.format(
        available_skills=format_available_skills(user_skills),
    )
    options = (ctx.meta or {}).get("agent_options", {})
    if "auto_render" in options:
        prompt += ("\nDisplay new spatial analysis outputs on the map unless the user declines.\n"
                   if options["auto_render"] else
                   "\nOnly display analysis outputs when the user asks to show or load them.\n")
    if not workspace:
        return prompt

    prompt += (
        "\n## Workspace\n"
        f"Your current working directory is: {workspace}\n"
        "All relative paths in your code resolve against it.\n"
    )
    return prompt + "Respect the current permission policy for workspace writes.\n"


def project_run_memory(ctx: ToolContext) -> str:
    """Retrieve task-relevant project memory for the CURRENT user message.

    Returns a ready-to-inject block (or ``""``). This is intentionally NOT part
    of the system prompt: because it is keyed on the live user message it
    changes every run and would otherwise break the cacheable stable prefix at
    the very top. The loops inject the returned text into the DYNAMIC TAIL,
    physically after the conversation history.
    """
    workspace = (getattr(ctx, "meta", None) or {}).get("workspace_path")
    if not workspace:
        return ""
    try:
        current_user_message = str(((getattr(ctx, "meta", None) or {}).get("_current_user_message")) or "")
        memory_limit = RequestBudgetManager().suggest_limits().max_memory_records
        projected = ContextProjector(workspace).project(
            current_user_message,
            max_records=memory_limit,
        )
        if projected:
            return f"## Retrieved Project Memory\n{projected}"
    except Exception:
        logger.debug("project_run_memory failed; continuing without project memory", exc_info=True)
    return ""


def build_pi_tool_host(
    *,
    tools: ToolRegistry,
    ctx: ToolContext,
    profile: AgentProfile,
    progress_callback: Callable[[str, str], None] | None,
    execution_output_callback: Callable[[str], None] | None,
    risky_op_listener: Callable[[dict], None] | None,
    tool_groups: list[str] | None = None,
) -> PiToolHost:
    registered = tools.list_registered()
    effective_groups = tool_groups if tool_groups is not None else profile.tool_groups
    if effective_groups is not None:
        allowed = set(effective_groups)
        if profile.tool_groups is not None:
            allowed.intersection_update(profile.tool_groups)
        registered = [s for s in registered if s.schema.group in allowed]
    registered = filter_agent_tools(registered, allow_3d=True)

    # T5: consolidated entries replace their canonical tools in the provider
    # schema. Old names stay callable from Python scripts and historical calls.
    profile_registered = list(registered)
    exposed_registered = profile_registered
    if consolidated_tools_enabled():
        exposed_registered = [
            s for s in profile_registered if s.schema.name not in CONSOLIDATED_REPLACED
        ]
    else:
        exposed_registered = [
            s for s in profile_registered if s.schema.name not in CONSOLIDATED_TOOLS
        ]
    tool_callables = build_tool_callables(profile_registered, ctx_provider=lambda: ctx)
    tool_schemas = build_tool_schemas(exposed_registered)
    validation_schemas = build_tool_schemas(profile_registered)

    def _plot_saved_listener(msg: dict) -> None:
        run_id = (getattr(ctx, "meta", None) or {}).get("run_id")
        path = str(msg.get("path") or "")
        if not path:
            return
        caption = str(msg.get("caption") or Path(path).stem)
        part = MessagePart.create(
            id=f"{run_id or 'run'}:artifact:image:{Path(path).name}",
            type="artifact",
            status="completed",
            text=caption,
            run_id=str(run_id or ""),
            data={
                "kind": "image",
                "images": [path],
                "files": [path],
                "path": path,
                "title": caption,
            },
        )
        try:
            run_async_from_sync(ctx.notify("chat.message_part", {"part": part.to_dict()}))
        except Exception as exc:
            logger.warning("plot_saved_listener notify failed: %s", exc)

    approval_callback = (getattr(ctx, "meta", None) or {}).get("_approval_callback")
    permission_runtime = PermissionRuntime.from_profile(
        profile,
        workspace_path=(getattr(ctx, "meta", None) or {}).get("workspace_path"),
    )
    if callable(approval_callback):
        permission_runtime.approval_callback = approval_callback

    exec_timeout = (ctx.meta or {}).get("agent_options", {}).get("code_timeout", 600)
    workspace_path = (getattr(ctx, "meta", None) or {}).get("workspace_path")

    def _bind_executor(ex):
        # Rebind per-run state: a pooled child survives across turns, the
        # callbacks / timeout / tools must belong to the run that leased it.
        ex.configure_run(
            stdout_listener=execution_output_callback,
            risky_op_listener=risky_op_listener,
            plot_saved_listener=_plot_saved_listener,
            exec_timeout=exec_timeout,
            working_dir=str(workspace_path) if workspace_path else None,
        )

    executor = build_pooled_executor(
        ctx=ctx,
        executor_kwargs={
            "ctx": ctx,
            "exec_timeout": exec_timeout,
            "stdout_listener": execution_output_callback,
            "risky_op_listener": risky_op_listener,
            "plot_saved_listener": _plot_saved_listener,
        },
        build=build_subprocess_executor,
        bind=_bind_executor,
        permission_runtime=permission_runtime,
        profile=profile,
        python_executable=sys.executable,
    )

    tool_runtime = ToolRuntime(
        tool_schemas=tool_schemas,
        validation_schemas=validation_schemas,
        tool_callables=tool_callables,
        executor_call=executor,
        permission_runtime=permission_runtime,
        map_request=ctx.meta.get("_map_request") if ctx.meta else None,
        output_runtime=ToolOutputRuntime(
            workspace_path=(getattr(ctx, "meta", None) or {}).get("workspace_path"),
            conversation_id=getattr(ctx, "conversation_id", None),
        ),
        progress_callback=progress_callback,
        execution_output_callback=execution_output_callback,
        python_executable=executor.config.python_executable,
        workspace_path=(getattr(ctx, "meta", None) or {}).get("workspace_path"),
    )

    # Existing scripts may call tools by name. Preserve their native results
    # without allowing a script to skip the profile's ASK/DENY decisions.
    def guarded_tool(record):
        name = record.schema.name
        call = tool_callables[name]
        signature = inspect.signature(record.raw_function)

        def invoke(*args, **kwargs):
            bound = signature.bind(*((ctx, *args) if record.needs_context else args), **kwargs)
            arguments = dict(bound.arguments)
            if record.needs_context:
                arguments.pop(next(iter(signature.parameters)))
            decision = permission_runtime.evaluate(name, arguments)
            if permission_runtime.policy.enforce and not decision.allowed:
                raise PermissionError(decision.reason or decision.action.value)
            return call(*args, **kwargs)

        return invoke

    executor.send_tools({record.schema.name: guarded_tool(record) for record in profile_registered})
    return PiToolHost(
        tool_schemas=tool_schemas,
        executor=executor,
        tool_runtime=tool_runtime,
        system_prompt=compose_system_prompt(ctx),
        project_memory=project_run_memory(ctx),
    )
