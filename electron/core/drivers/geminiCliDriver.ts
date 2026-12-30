import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stopCliProcess } from '../platform.ts';
import type { DriverInvokeContext, DriverInvokeResult } from './codexCliDriver.ts';
import { UsageTracker } from './usage.ts';

/** Gemini sees an empty directory. All project access goes through Trio's tool bridge. */
export async function runGeminiCliDriver(ctx: DriverInvokeContext): Promise<DriverInvokeResult> {
  if (!/^[a-z0-9][a-z0-9_.:/@-]{0,255}$/i.test(ctx.modelId)) throw new Error('Gemini CLI 模型 ID 无效。');
  ctx.signal?.throwIfAborted();
  const cwd = await mkdtemp(join(tmpdir(), 'trio-gemini-'));
  const usage = new UsageTracker();
  try {
    await writeFile(join(cwd, 'policy.toml'), '[[rule]]\ntoolName = "*"\ndecision = "deny"\npriority = 999\n');
    const args = ['--model', ctx.modelId, '--policy', './policy.toml', '--extensions', 'none',
      '--allowed-mcp-server-names', 'trio-none', '--output-format', 'json', '--prompt', 'Continue'];
    const prompt = ctx.systemPrompt + '\n\n' + ctx.userPrompt;
    const windows = process.platform === 'win32';
    ctx.signal?.throwIfAborted();
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawn(windows ? 'cmd.exe' : 'gemini', windows ? ['/d','/c','gemini', ...args] : args,
        { cwd, windowsHide: true, detached: !windows });
      const stop = () => { void stopCliProcess(child, !windows); };
      ctx.signal?.addEventListener('abort', stop, { once:true });
      let output = '';
      child.stdin.on('error', () => {});
      child.stdin.end(prompt);
      child.stdout.setEncoding('utf8').on('data', chunk => {
        if (output.length < 4_000_000) output += chunk;
        if (output.length >= 4_000_000) stop();
      });
      child.stderr.resume();
      child.once('error', reject);
      child.once('close', code => {
        ctx.signal?.removeEventListener('abort', stop);
        if (ctx.signal?.aborted) reject(ctx.signal.reason);
        else if (code || output.length >= 4_000_000) reject(new Error('Gemini CLI 调用失败，请检查登录、版本和模型 ID。'));
        else resolve(output);
      });
    });
    let text: string;
    try {
      const data = JSON.parse(stdout);
      if (data.error || typeof data.response !== 'string' || !data.response.trim()) throw new Error();
      text = data.response.trim();
    } catch { throw new Error('Gemini CLI 未返回有效内容。'); }
    usage.text(text);
    usage.estimate(prompt, text);
    ctx.onDelta?.(text);
    return { finalText: text, usage: usage.finish() };
  } finally {
    await rm(cwd, { recursive:true, force:true, maxRetries:3 }).catch(() => {});
  }
}
