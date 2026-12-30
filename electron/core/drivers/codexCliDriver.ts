import type { DeepseekToolDelegateFn } from './sandboxTools.ts';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { cliLaunch, stopCliProcess } from '../platform.ts';
import { tokenCount, UsageTracker } from './usage.ts';
import type {
  DriverUsageMetrics,
  GlobalCredentials,
  ImageAttachment,
  McpServerConfig,
  NotificationSettings,
  ThinkingLevel,
} from '../types.ts';

export interface DriverInvokeContext {
  localTools?: boolean;
  invokeDeepseekTool?: DeepseekToolDelegateFn;
  workflowToolDelegates?: Record<string, DeepseekToolDelegateFn>;
  workflowToolDescriptions?: Record<string, string>;
  cwd: string;
  modelId: string;
  thinkingLevel: ThinkingLevel;
  systemPrompt: string;
  userPrompt: string;
  writable: boolean;
  allowShellCommands: boolean;
  allowedWritePrefixes?: string[];
  blockedWritePrefixes?: string[];
  ephemeralCleanRoom?: boolean;
  connectivityTest?: boolean;
  resumeSessionId?: string;
  attachments?: ImageAttachment[];
  credentials: GlobalCredentials;
  notificationSettings?: NotificationSettings;
  mcpServers?: McpServerConfig[];
  mcpBindings?: import('../workflowGraph.ts').NodeMcpBinding[];
  declaredMcpTools?: Set<string>;
  skillTools?: import('./nodeTools.ts').SkillTool[];
  confirmNodeAccess?: () => void;
  beforeRequest?: () => void;
  onPartialUsage?: (usage: DriverUsageMetrics) => void;
  customBaseUrl?: string;
  customApiKey?: string;
  extraEnv?: Record<string, string>;
  signal?: AbortSignal;
  onThought?: (text: string) => void;
  onToolCall?: (name: string, detail: string) => void;
  onDelta?: (text: string) => void;
}

export interface DriverInvokeResult {
  finalText: string;
  observedModelId?: string;
  attempts?: string[];
  requestCount?: number;
  toolTurns?: number;
  truncated?: boolean;
  sessionId?: string;
  usage?: DriverUsageMetrics;
}

function materializeImageAttachments(attachments?: ImageAttachment[]): string[] {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  const tempPaths: string[] = [];
  for (let i = 0; i < attachments.length; i++) {
    const att = attachments[i];
    if (!att?.dataUrl) continue;
    const match = att.dataUrl.match(/^data:([^;]+);base64,(.+)$/s);
    if (!match) continue;
    const mime = (match[1] || att.mimeType || 'image/png').toLowerCase();
    const ext = mime.includes('jpeg') || mime.includes('jpg')
      ? '.jpg'
      : mime.includes('webp')
        ? '.webp'
        : mime.includes('gif')
          ? '.gif'
          : '.png';
    const tmpPath = path.join(
      os.tmpdir(),
      `ai-hub-img-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 7)}${ext}`,
    );
    try {
      fs.writeFileSync(tmpPath, Buffer.from(match[2], 'base64'));
      tempPaths.push(tmpPath);
    } catch {
      // Verify the full set below before launching the CLI.
    }
  }
  if (tempPaths.length !== attachments.length) {
    for (const file of tempPaths) fs.rmSync(file, { force: true });
    throw new Error('无法准备全部图片附件，请重新选择图片。');
  }
  return tempPaths;
}

export function permitsTerminal(ctx: DriverInvokeContext) {
  return ctx.writable && ctx.allowShellCommands && !ctx.connectivityTest &&
    !ctx.allowedWritePrefixes?.length && !ctx.blockedWritePrefixes?.length;
}

export async function runCodexCliDriver(ctx: DriverInvokeContext): Promise<DriverInvokeResult> {
  ctx.signal?.throwIfAborted();
  const tmpOutFile = path.join(
    os.tmpdir(),
    `ai-hub-codex-out-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`,
  );
  const tmpImageFiles = materializeImageAttachments(ctx.attachments);
  const cleanupTemps = () => {
    fs.rmSync(tmpOutFile, { force: true });
    for (const imgPath of tmpImageFiles) {
      fs.rmSync(imgPath, { force: true });
    }
  };

  const sandboxMode = ctx.writable ? 'workspace-write' : 'read-only';
  const args: string[] = ['exec'];
  if (!permitsTerminal(ctx)) {
    args.push('--disable', 'shell_tool', '--disable', 'unified_exec', '--disable', 'multi_agent');
  }

  if (ctx.modelId) {
    args.push('-m', ctx.modelId);
  }
  const trimmedThinking = (ctx.thinkingLevel || '').trim();
  if (trimmedThinking && trimmedThinking.toLowerCase() !== 'none') {
    args.push('-c', `model_reasoning_effort="${trimmedThinking}"`);
  }

  args.push('-s', sandboxMode);
  args.push('-C', ctx.cwd);
  args.push('--skip-git-repo-check');
  args.push('--json');
  args.push('-o', tmpOutFile);

  for (const imgPath of tmpImageFiles) {
    args.push('-i', imgPath);
  }

  if (ctx.ephemeralCleanRoom && !ctx.resumeSessionId) {
    args.push('--ephemeral');
  }

  if (ctx.resumeSessionId) {
    args.push('resume', ctx.resumeSessionId, '-');
  } else {
    args.push('-');
  }

  const combinedPrompt = `${ctx.systemPrompt}\n\n---\n\n${ctx.userPrompt}`;
  const { bin: codexBin, shell } = cliLaunch(ctx.credentials.codexCliPath?.trim() || 'codex');

  const usage = new UsageTracker();
  let reportedUsage = false;
  return new Promise<DriverInvokeResult>((resolve, reject) => {
    const child = spawn(codexBin, args, {
      cwd: ctx.cwd,
      shell,
      windowsHide: true,
      env: {
        ...process.env,
        ...(ctx.extraEnv || {}),
        ...(ctx.credentials.openaiApiKey ? { OPENAI_API_KEY: ctx.credentials.openaiApiKey } : {}),
      },
    });

    let capturedSessionId: string | undefined = ctx.resumeSessionId;
    let streamedAgentMsg = '';
    let stderrBuf = '';

    const onAbort = () => {
      stopCliProcess(child);
      reject(new Error('Task cancelled or paused by user.'));
    };
    if (ctx.signal) {
      if (ctx.signal.aborted) {
        onAbort();
        return;
      }
      ctx.signal.addEventListener('abort', onAbort, { once: true });
    }

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      if (ctx.signal?.aborted) return;
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const evt = JSON.parse(trimmed) as Record<string, unknown>;
        if (evt.type === 'thread.started' && typeof evt.thread_id === 'string') {
          capturedSessionId = evt.thread_id;
        }
        const reported = evt.usage as Record<string, unknown> | undefined;
        if (evt.type === 'turn.completed' && reported) {
          reportedUsage = true;
          usage.record({
            inputTokens: tokenCount(reported.input_tokens),
            cachedInputTokens: tokenCount(reported.cached_input_tokens),
            outputTokens: tokenCount(reported.output_tokens),
            reasoningTokens: tokenCount(reported.reasoning_tokens ?? reported.reasoning_output_tokens),
            totalTokens: tokenCount(reported.total_tokens),
          }, 'reported');
        }
        const item = evt.item as Record<string, unknown> | undefined;
        if (typeof evt.delta === 'string' && /(?:text|reasoning|message).*delta/.test(String(evt.type))) {
          usage.text(evt.delta, String(evt.type).includes('reasoning'));
        }
        if (item && typeof item.type === 'string') {
          if (item.type === 'reasoning' && typeof item.text === 'string') {
            usage.text(item.text, true);
            ctx.onThought?.(item.text);
          } else if (item.type === 'command_execution') {
            ctx.onToolCall?.('shell', String(item.command || ''));
          } else if (item.type === 'file_change' || item.type === 'mcp_tool_call') {
            ctx.onToolCall?.(item.type, '');
          } else if (item.type === 'agent_message' && typeof item.text === 'string') {
            usage.text(item.text);
            streamedAgentMsg = item.text;
            ctx.onDelta?.(item.text);
          }
        }
      } catch {
        // Non-JSON status output line
        ctx.onDelta?.(`${trimmed}\n`);
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString();
    });

    child.stdin.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') reject(error);
    });
    child.stdin.end(combinedPrompt, 'utf8');

    child.on('error', (err) => {
      ctx.signal?.removeEventListener('abort', onAbort);
      cleanupTemps();
      reject(new Error(`启动 Codex CLI 失败 (${codexBin}): ${err.message}`));
    });

    child.on('close', (code) => {
      ctx.signal?.removeEventListener('abort', onAbort);
      let fileText = '';
      if (fs.existsSync(tmpOutFile)) {
        fileText = fs.readFileSync(tmpOutFile, 'utf-8');
      }
      cleanupTemps();
      const finalText = (fileText || streamedAgentMsg).trim();
      if (code !== 0) {
        reject(
          new Error(
            `Codex CLI 退出码 ${code}。\n${stderrBuf.slice(-2000) || '请检查模型名称或切换为 API 通道。'}`,
          ),
        );
        return;
      }
      if (!reportedUsage) usage.estimate(combinedPrompt, finalText);
      resolve({
        finalText,
        sessionId: capturedSessionId,
        usage: usage.finish(),
      });
    });
  });
}
