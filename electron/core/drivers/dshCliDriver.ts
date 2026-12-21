import { UsageTracker } from './usage.ts';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { defaultDshArgs, dshCommand, resolveDshCli } from '../dsh.ts';
import { stopCliProcess } from '../platform.ts';
import type { DriverInvokeContext, DriverInvokeResult } from './codexCliDriver.ts';
import { executeSandboxTool, type SandboxPermissionPolicy } from './sandboxTools.ts';

export function extractDshFileBlocks(text: string): Array<{ filePath: string; content: string }> {
  const blocks: Array<{ filePath: string; content: string }> = [];
  const regex = /<file\s+path=["']([^"']+)["']\s*>([\s\S]*?)<\/file>/gi;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    const filePath = match[1].trim();
    if (!filePath) continue;
    let content = match[2];
    if (content.startsWith('\r\n')) {
      content = content.slice(2);
    } else if (content.startsWith('\n')) {
      content = content.slice(1);
    }
    blocks.push({ filePath, content });
  }

  return blocks;
}

function tokenizeArgsTemplate(template: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < template.length; i++) {
    const ch = template[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function buildDshMissingError(dshBin: string, rawDetail?: string): Error {
  return new Error(
    `未找到 DeepSeek CLI「${dshBin}」。请安装 DeepSeek Harness，或在「通道与凭据」清空自定义路径以自动检测。\n` +
      `也可以将 DeepSeek 节点切换到 API 通道。` +
      (rawDetail ? `\n\n[原始诊断]: ${rawDetail.slice(0, 400)}` : ''),
  );
}

function isCommandNotFoundStderr(stderr: string, code: number | null): boolean {
  if (code === 9009 || code === 127) return true;
  const lower = stderr.toLowerCase();
  return (
    lower.includes('is not recognized as an internal or external command') ||
    lower.includes('command not found') ||
    lower.includes('enoent') ||
    stderr.includes('不是内部或外部命令') ||
    stderr.includes('无法将')
  );
}

export async function runDshCliDriver(ctx: DriverInvokeContext): Promise<DriverInvokeResult> {
  ctx.signal?.throwIfAborted();
  const configured = ctx.credentials.dshCliPath?.trim() || 'dsh';
  const dshBin = resolveDshCli(configured);
  if (!dshBin) throw buildDshMissingError(configured);

  const template = ctx.credentials.dshArgsTemplate?.trim() || '';
  const combinedPrompt = `${ctx.systemPrompt}\n\n---\n\n${ctx.userPrompt}`;

  const usesPromptArg = template.includes('{prompt}');
  const rawTokens = template ? tokenizeArgsTemplate(template) : defaultDshArgs(dshBin);
  const args = rawTokens.map((tok) =>
    tok
      .replaceAll('{model}', ctx.modelId)
      .replaceAll('{thinking}', ctx.thinkingLevel || '')
      .replaceAll('{cwd}', ctx.cwd)
      .replaceAll('{prompt}', combinedPrompt),
  );

  ctx.onThought?.(
    `[DeepSeek dsh CLI] 正在调用 ${dshBin} (${ctx.modelId}, think=${ctx.thinkingLevel || 'default'}) 执行常规自动化任务...`,
  );

  const effectiveApiKey = ctx.customApiKey?.trim() || ctx.credentials.deepseekApiKey;
  const effectiveBaseUrl = ctx.customBaseUrl?.trim() || ctx.credentials.deepseekBaseUrl;

  // Stock headless uses its own model alias. A per-invocation profile overlay keeps
  // the selected model paired with Trio's DeepSeek provider without editing dsh's settings.
  if (!template && args[0] === 'headless' && effectiveApiKey && /^deepseek-[\w.-]+$/.test(ctx.modelId)) {
    const dir = await mkdtemp(path.join(tmpdir(), 'trio-dsh-'));
    try {
      const file = path.join(dir, 'model.yml');
      await writeFile(file, JSON.stringify([{ id: 'agent-default-model',
        config: { provider: 'deepseek-official', model: ctx.modelId } }]), { flag: 'wx' });
      ctx.signal?.throwIfAborted();
      return await invokeDsh(ctx, dshBin, ['headless', '--patch', file, '-'], effectiveApiKey, effectiveBaseUrl, combinedPrompt);
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  return invokeDsh(ctx, dshBin, args, effectiveApiKey, effectiveBaseUrl, usesPromptArg ? '' : combinedPrompt);
}

function invokeDsh(ctx: DriverInvokeContext, dshBin: string, args: string[], effectiveApiKey: string,
  effectiveBaseUrl: string, input: string): Promise<DriverInvokeResult> {
  const launch = dshCommand(dshBin, args);
  const usage = new UsageTracker();
  return new Promise<DriverInvokeResult>((resolve, reject) => {
    const child = spawn(launch.bin, launch.args, {
      cwd: ctx.cwd,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
      windowsHide: true,
      env: {
        ...process.env,
        ...(ctx.extraEnv || {}),
        ...(ctx.thinkingLevel ? { DEEPSEEK_THINKING_LEVEL: ctx.thinkingLevel } : {}),
        ...(effectiveApiKey ? { DEEPSEEK_API_KEY: effectiveApiKey } : {}),
        ...(effectiveBaseUrl ? { DEEPSEEK_BASE_URL: effectiveBaseUrl } : {}),
      },
    });

    let stdoutBuf = '';
    let stderrBuf = '';

    // The Windows launcher can keep the sandbox open after its worker exits.
    let stopping: Promise<void> | undefined;
    const onAbort = () => { stopping ??= stopCliProcess(child); };
    if (ctx.signal?.aborted) onAbort();
    else ctx.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.setEncoding('utf8').on('data', (text: string) => {
      if (ctx.signal?.aborted) return;
      usage.text(text);
      stdoutBuf += text;
      ctx.onDelta?.(text);
    });

    child.stderr.setEncoding('utf8').on('data', (text: string) => {
      stderrBuf = (stderrBuf + text).slice(-2000);
    });

    child.stdin.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE' && !stopping) reject(error);
    });
    child.stdin.end(input, 'utf8');

    child.on('error', (err: NodeJS.ErrnoException) => {
      ctx.signal?.removeEventListener('abort', onAbort);
      if (err.code === 'ENOENT') {
        reject(buildDshMissingError(dshBin, err.message));
        return;
      }
      reject(new Error(`启动 DeepSeek dsh CLI 失败 (${dshBin}): ${err.message}`));
    });

    child.on('close', async (code) => {
      ctx.signal?.removeEventListener('abort', onAbort);
      if (stopping) {
        await stopping;
        return reject(new Error('Task cancelled or paused by user.'));
      }
      const finalText = stdoutBuf.trim();

      if (code !== 0 || !finalText) {
        if (/\bMISSING_CREDENTIAL\b/i.test(stderrBuf)) {
          reject(new Error(
            '已找到 dsh，但 DeepSeek Harness 的 headless 模式缺少凭据。请在 Harness 中配置凭据，无需更改路径。' +
            '也可在 Trio「通道与凭据」填写 DeepSeek API Key，并将节点切换到 API 通道。',
          ));
          return;
        }
        if (isCommandNotFoundStderr(stderrBuf, code)) {
          reject(buildDshMissingError(dshBin, stderrBuf.trim()));
          return;
        }
        reject(
          new Error(
            `DeepSeek dsh CLI ${code === 0 ? '未返回有效内容' : `退出码 ${code}`}。\n${
              stderrBuf.slice(-2000).trim() ||
              '请检查 dsh 参数模板，或将该槽位热切换至「API 通道」使用 DeepSeek API Key 运行。'
            }`,
          ),
        );
        return;
      }

      const finalize = async (): Promise<DriverInvokeResult> => {
        if (ctx.writable && finalText) {
          const fileBlocks = extractDshFileBlocks(finalText);
          if (fileBlocks.length > 0) {
            const policy: SandboxPermissionPolicy = {
              writable: ctx.writable,
              allowShellCommands: ctx.allowShellCommands,
              allowedWritePrefixes: ctx.allowedWritePrefixes,
              blockedWritePrefixes: ctx.blockedWritePrefixes,
            };

            const applied: string[] = [];
            const rejected: string[] = [];

            for (const block of fileBlocks) {
              ctx.signal?.throwIfAborted();
              ctx.onToolCall?.('write_file', block.filePath);
              const writeRes = await executeSandboxTool(ctx.cwd, policy, 'write_file', {
                path: block.filePath,
                content: block.content,
              });
              if (writeRes.isError) {
                rejected.push(`${block.filePath}: ${writeRes.result}`);
                ctx.onThought?.(`[DeepSeek dsh 沙箱拦截] ${block.filePath} -> ${writeRes.result}`);
              } else {
                applied.push(block.filePath);
              }
            }

            const summaryParts: string[] = [];
            if (applied.length > 0) {
              summaryParts.push(`已安全落地 ${applied.length} 个文件: ${applied.join(', ')}`);
            }
            if (rejected.length > 0) {
              summaryParts.push(`沙箱拦截 ${rejected.length} 项越权写入: ${rejected.join('；')}`);
            }
            const suffix = summaryParts.length > 0 ? `\n\n[dsh 文件落地回执] ${summaryParts.join(' | ')}` : '';
            return {
              finalText: `${finalText}${suffix}`,
            };
          }
        }

        return {
          finalText,
        };
      };

      finalize().then((result) => {
        usage.estimate(ctx.systemPrompt + '\n\n---\n\n' + ctx.userPrompt, stdoutBuf);
        resolve({ ...result, usage: usage.finish() });
      }, reject);
    });
  });
}
