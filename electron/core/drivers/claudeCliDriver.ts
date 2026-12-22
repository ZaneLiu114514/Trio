import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { providerStop } from '../deliveryFailure.ts';
import { stopCliProcess } from '../platform.ts';
import type { DriverInvokeContext, DriverInvokeResult } from './codexCliDriver.ts';
import { tokenCount, UsageTracker } from './usage.ts';

interface ClaudeCliResult {
  type?: string;
  result?: string;
  session_id?: string;
  is_error?: boolean;
  stop_reason?: string;
  errors?: string[];
  usage?: {
    input_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
    output_tokens?: number;
  };
}

function resolveWindowsClaude(command: string): string | undefined {
  const dirs = /[\\/]/.test(command)
    ? [path.dirname(path.resolve(command))]
    : (process.env.PATH ?? '').split(path.delimiter).map((dir) => dir.replace(/^"|"$/g, '')).filter(Boolean);
  const name = path.basename(command);
  const names = path.extname(name) ? [name] : [name + '.exe', name + '.cmd', name + '.bat', name];
  for (const dir of dirs) {
    for (const candidate of names) {
      const file = path.join(dir, candidate);
      if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
    }
  }
  return undefined;
}

export async function runClaudeCliDriver(ctx: DriverInvokeContext): Promise<DriverInvokeResult | null> {
  ctx.signal?.throwIfAborted();
  const command = ctx.credentials.claudeCliPath.trim() || 'claude';
  const executable = process.platform === 'win32' ? resolveWindowsClaude(command) : command;
  if (!executable) return null;

  const args = ['-p', '--output-format', 'json'];
  if (ctx.modelId) args.push('--model', ctx.modelId);
  const effort = ctx.thinkingLevel === 'ultra' ? 'max'
    : ctx.thinkingLevel === 'minimal' ? 'low' : ctx.thinkingLevel;
  if (['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) args.push('--effort', effort);
  if (ctx.connectivityTest) {
    args.push('--safe-mode', '--strict-mcp-config', '--permission-mode', 'dontAsk', '--tools', '');
  } else if (!ctx.writable) {
    args.push('--safe-mode', '--strict-mcp-config', '--permission-mode', 'dontAsk',
      '--tools', 'Read,Glob,Grep', '--allowedTools', 'Read,Glob,Grep');
  } else {
    args.push('--permission-mode', 'acceptEdits', '--tools', 'default');
    if (!ctx.allowShellCommands) args.push('--disallowedTools', 'Bash,PowerShell');
  }
  if (ctx.ephemeralCleanRoom) args.push('--no-session-persistence');
  else if (ctx.resumeSessionId) args.push('--resume', ctx.resumeSessionId);

  const key = ctx.customApiKey?.trim() || ctx.credentials.anthropicApiKey.trim();
  const base = (ctx.customBaseUrl?.trim() || ctx.credentials.anthropicBaseUrl.trim())
    .replace(/\/+$/, '').replace(/\/v1$/, '');
  const env = {
    ...process.env,
    ...ctx.extraEnv,
    ...(key ? { ANTHROPIC_API_KEY: key } : {}),
    ...(base && base !== 'https://api.anthropic.com' ? { ANTHROPIC_BASE_URL: base } : {}),
  };
  const prompt = ctx.systemPrompt + '\n\n---\n\n' + ctx.userPrompt;
  const usage = new UsageTracker();

  let bin = executable;
  let spawnArgs = args;
  const windowsShim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(executable);
  if (windowsShim) {
    if (/[%!"\r\n]/.test(executable) || args.some((arg) => !/^[a-z0-9_.:,/@-]*$/i.test(arg))) {
      throw new Error('Claude CLI 参数与 Windows 批处理启动器不兼容，请配置 Claude 原生可执行文件。');
    }
    bin = 'cmd.exe';
    spawnArgs = ['/d', '/s', '/c', '""' + executable + '" ' + args.map(arg => arg || '""').join(' ') + '"'];
  }
  return new Promise((resolve, reject) => {
    const stopTree = windowsShim && ctx.connectivityTest ? ctx.signal : undefined;
    const child = spawn(bin, spawnArgs, {
      cwd: ctx.cwd, env, windowsHide: true, windowsVerbatimArguments: windowsShim, signal: stopTree ? undefined : ctx.signal,
    });
    const onAbort = () => {
      stopCliProcess(child);
      reject(stopTree?.reason);
    };
    stopTree?.addEventListener('abort', onAbort, { once: true });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.stdin.on('error', (error) => {
      if ((error as NodeJS.ErrnoException).code !== 'EPIPE') reject(error);
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      stopTree?.removeEventListener('abort', onAbort);
      if (error.code === 'ENOENT' && !windowsShim && fs.existsSync(ctx.cwd)) resolve(null);
      else reject(error);
    });
    child.on('close', (code) => {
      stopTree?.removeEventListener('abort', onAbort);
      if (ctx.signal?.aborted) {
        reject(ctx.signal.reason);
        return;
      }
      let response: ClaudeCliResult | undefined;
      try {
        const parsed = JSON.parse(stdout) as ClaudeCliResult | null;
        if (parsed?.type === 'result' || typeof parsed?.result === 'string') response = parsed;
      } catch {
        // Plain text is also supported by Claude-compatible CLI wrappers.
      }
      const finalText = (response?.result ?? stdout).trim();
      if (code !== 0 || response?.is_error || !finalText) {
        const detail = response?.errors?.join('\n') || stderr || response?.result || stdout;
        reject(new Error('Claude CLI 退出码 ' + code + ': ' + detail.trim().slice(-2000)));
        return;
      }
      const reported = response?.usage;
      if (reported) {
        const cached = tokenCount(reported.cache_read_input_tokens);
        usage.record({
          inputTokens: tokenCount(reported.input_tokens) + tokenCount(reported.cache_creation_input_tokens) + cached,
          cachedInputTokens: cached,
          outputTokens: tokenCount(reported.output_tokens),
          reasoningTokens: 0,
        }, 'reported');
      } else {
        usage.estimate(prompt, finalText);
      }
      const stop = providerStop('anthropic_native', response?.stop_reason);
      if (stop === 'invalid' || stop === 'tools') {
        ctx.onPartialUsage?.(usage.finish());
        reject(new Error('未收到完整结果，Claude CLI 返回异常结束标记。'));
        return;
      }
      ctx.onDelta?.(finalText);
      resolve({ finalText, sessionId: response?.session_id, truncated: stop === 'truncated', usage: usage.finish() });
    });
    child.stdin.end(prompt, 'utf8');
  });
}
