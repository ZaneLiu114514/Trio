#!/usr/bin/env python3
"""
Antigravity Python SDK Streaming JSONL Bridge for AI Coding Control Plane.
Invoked by AntigravityBridgeDriver in Electron Main Process.

Protocol:
  Reads JSON request payload from stdin:
    {
      "model": "gemini-4-carbon-high",
      "cwd": "C:/path/to/worktree",
      "system_instructions": "...",
      "prompt": "...",
      "writable": false,
      "allow_shell_commands": false
    }
  Emits newline-delimited JSON events to stdout:
    {"type": "thought", "text": "..."}
    {"type": "tool_call", "name": "...", "args": {...}}
    {"type": "delta", "text": "..."}
    {"type": "done", "final_text": "..."}
    {"type": "error", "message": "..."}
"""

import asyncio
import json
import os
import sys


def emit(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def agent_capabilities(writable: bool, allow_shell_commands: bool):
    from google.antigravity import CapabilitiesConfig

    if writable and allow_shell_commands:
        return CapabilitiesConfig()

    from google.antigravity.types import BuiltinTools
    tools = [BuiltinTools.LIST_DIR, BuiltinTools.SEARCH_DIR, BuiltinTools.FIND_FILE,
             BuiltinTools.VIEW_FILE, BuiltinTools.FINISH]
    if writable:
        tools.extend([BuiltinTools.CREATE_FILE, BuiltinTools.EDIT_FILE])
    caps = CapabilitiesConfig(enabled_tools=tools, enable_subagents=False)
    # Older SDKs may silently ignore unknown configuration fields.
    if getattr(caps, "enabled_tools", None) != tools or getattr(caps, "enable_subagents", True):
        raise RuntimeError("当前 SDK 无法限制终端命令，请更新 SDK 或切换通道。")
    return caps


async def run_agent(req: dict) -> None:
    try:
        from google.antigravity import Agent, CapabilitiesConfig, LocalAgentConfig
    except ImportError as exc:
        emit({
            "type": "error",
            "message": (
                "未检测到 google-antigravity Python SDK。"
                "可在「设置 → 通道与凭据」安装并登录官方 Antigravity CLI，无需 Python。"
                "如需继续使用 SDK，请在指定的 Python 环境执行 `python -m pip install google-antigravity`。"
                f" ({exc})"
            ),
        })
        sys.exit(2)

    cwd = req.get("cwd") or os.getcwd()
    os.chdir(cwd)

    writable = req.get("writable") is True
    allow_shell = writable and req.get("allow_shell_commands") is True
    model_id = req.get("model")
    system_instructions = req.get("system_instructions") or ""
    prompt = req.get("prompt") or ""

    kwargs = {
        "system_instructions": system_instructions,
    }
    kwargs["capabilities"] = agent_capabilities(writable, allow_shell)

    # Pass model parameter if supported by installed LocalAgentConfig version
    try:
        if model_id:
            cfg = LocalAgentConfig(model=model_id, **kwargs)
        else:
            cfg = LocalAgentConfig(**kwargs)
    except TypeError:
        cfg = LocalAgentConfig(**kwargs)

    if not allow_shell and getattr(cfg, "capabilities", None) != kwargs["capabilities"]:
        raise RuntimeError("当前 SDK 未应用工具权限，请更新 SDK 或切换通道。")
    full_chunks: list[str] = []

    async with Agent(cfg) as agent:
        response = await agent.chat(prompt)

        async def pump_thoughts():
            if hasattr(response, "thoughts"):
                async for thought in response.thoughts:
                    emit({"type": "thought", "text": str(thought)})

        async def pump_tools():
            if hasattr(response, "tool_calls"):
                async for call in response.tool_calls:
                    emit({
                        "type": "tool_call",
                        "name": getattr(call, "name", "tool"),
                        "args": getattr(call, "args", {}),
                    })

        thought_task = asyncio.create_task(pump_thoughts())
        tool_task = asyncio.create_task(pump_tools())

        async for token in response:
            text = str(token)
            full_chunks.append(text)
            emit({"type": "delta", "text": text})

        await asyncio.gather(thought_task, tool_task, return_exceptions=True)

    emit({"type": "done", "final_text": "".join(full_chunks)})


def main() -> None:
    raw = sys.stdin.read()
    if not raw.strip():
        emit({"type": "error", "message": "Empty stdin request payload"})
        sys.exit(1)
    req = json.loads(raw)
    try:
        asyncio.run(run_agent(req))
    except Exception as exc:  # noqa: BLE001
        emit({"type": "error", "message": str(exc)})
        sys.exit(1)


if __name__ == "__main__":
    main()
