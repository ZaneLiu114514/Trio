import { spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { selectAgyCli } from '../antigravity.ts';
import { defaultPython, shellCommand } from '../platform.ts';
import { runAgyCli } from './agyCliDriver.ts';
import { UsageTracker } from './usage.ts';
import { permitsTerminal, type DriverInvokeContext, type DriverInvokeResult } from './codexCliDriver.ts';

export async function runAntigravityBridgeDriver(
  ctx: DriverInvokeContext,
  bridgeScriptPath: string,
  useCustomCli = false,
): Promise<DriverInvokeResult> {
  if (useCustomCli && ctx.credentials.customCliTemplate.trim()) {
    if (!permitsTerminal(ctx)) throw new Error('自定义 CLI 模板无法限制终端命令，请选择支持该权限的通道。');
    return runCustomTemplateCli(ctx);
  }

  const cli = selectAgyCli(ctx.credentials);
  if (cli) return runAgyCli(ctx, cli);
  const pythonBin = ctx.credentials.pythonPath.trim() || defaultPython;
  const payload = JSON.stringify({
    model: ctx.modelId,
    thinking_level: ctx.thinkingLevel,
    cwd: ctx.cwd,
    system_instructions: ctx.systemPrompt,
    prompt: ctx.userPrompt,
    writable: ctx.writable,
    allow_shell_commands: permitsTerminal(ctx),
  });

  const usage = new UsageTracker();
  return new Promise<DriverInvokeResult>((resolve, reject) => {
    const child = spawn(pythonBin, [path.resolve(bridgeScriptPath)], {
      cwd: ctx.cwd,
      windowsHide: true,
      env: {
        ...process.env,
        ...(ctx.extraEnv || {}),
        PYTHONIOENCODING: 'utf-8',
      },
    });

    let finalText = '';
    let completed = false;
    let bridgeError = '';

    const onAbort = () => {
      child.kill();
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
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const evt = JSON.parse(trimmed) as Record<string, unknown>;
        if (evt.type === 'thought' && typeof evt.text === 'string') {
          usage.text(evt.text, true);
          ctx.onThought?.(evt.text);
        } else if (evt.type === 'tool_call') {
          ctx.onToolCall?.(String(evt.name || 'tool'), JSON.stringify(evt.args || {}));
        } else if (evt.type === 'delta' && typeof evt.text === 'string') {
          if (completed) { bridgeError = '未收到完整结果，SDK 结束后仍发送内容。'; return; }
          usage.text(evt.text);
          ctx.onDelta?.(evt.text);
        } else if (evt.type === 'done' && typeof evt.final_text === 'string') {
          if (completed) { bridgeError = '未收到完整结果，SDK 重复发送结束事件。'; return; }
          completed = true;
          finalText = evt.final_text;
        } else if (evt.type === 'error') {
          bridgeError = typeof evt.message === 'string' && evt.message || '未收到完整结果，SDK 报告错误。';
        }
      } catch {
        // Ignore non-protocol status lines. Only a done event can deliver a result.
      }
    });

    child.stderr.resume();

    child.stdin.on('error', error => {
      if ((error as NodeJS.ErrnoException).code !== 'EPIPE') reject(error);
    });
    child.stdin.end(payload, 'utf-8');

    child.on('error', (err) => {
      ctx.signal?.removeEventListener('abort', onAbort);
      reject(new Error(`无法启动 Antigravity SDK。可在「设置 → 通道与凭据」安装官方 CLI，无需 Python。${err.message}`));
    });

    child.on('close', (code) => {
      ctx.signal?.removeEventListener('abort', onAbort);
      if (bridgeError || code !== 0 || !completed || !finalText.trim()) {
        reject(new Error(bridgeError || `未收到完整结果，Antigravity SDK 退出码 ${code}，请检查完成事件。`));
        return;
      }
      usage.estimate(ctx.systemPrompt + '\n' + ctx.userPrompt, finalText);
      resolve({ finalText: finalText.trim(), usage: usage.finish() });
    });
  });
}

async function runCustomTemplateCli(ctx: DriverInvokeContext): Promise<DriverInvokeResult> {
  const cmdLine = ctx.credentials.customCliTemplate
    .replaceAll('{model}', ctx.modelId)
    .replaceAll('{thinking}', ctx.thinkingLevel || '')
    .replaceAll('{cwd}', ctx.cwd);

  const combined = `${ctx.systemPrompt}\n\n---\n\n${ctx.userPrompt}`;

  const usage = new UsageTracker();
  return new Promise<DriverInvokeResult>((resolve, reject) => {
    const child = spawn(...shellCommand(cmdLine), {
      cwd: ctx.cwd,
      windowsHide: true,
      env: {
        ...process.env,
        ...(ctx.extraEnv || {}),
        ...(ctx.thinkingLevel
          ? {
              DEEPSEEK_THINKING_LEVEL: ctx.thinkingLevel,
              AI_HUB_THINKING_LEVEL: ctx.thinkingLevel,
            }
          : {}),
      },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => {
      const t = d.toString();
      usage.text(t);
      out += t;
      ctx.onDelta?.(t);
    });
    child.stderr.on('data', (d) => {
      err += d.toString();
    });
    child.once('error', reject);
    child.stdin.on('error', error => {
      if ((error as NodeJS.ErrnoException).code !== 'EPIPE') reject(error);
    });
    child.stdin.write(combined, 'utf-8');
    child.stdin.end();
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`Custom CLI failed (exit ${code}): ${err}`));
        return;
      }
      usage.estimate(combined, out);
      resolve({ finalText: out.trim(), usage: usage.finish() });
    });
  });
}
