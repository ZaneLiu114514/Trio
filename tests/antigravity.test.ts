import assert from 'node:assert/strict';
import childProcess, { type SpawnOptionsWithoutStdio } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { downloadAgyCli, probeAntigravity, selectAgyCli } from '../electron/core/antigravity.ts';
import { DEFAULT_CREDENTIALS } from '../electron/core/defaults.ts';
import { runAntigravityBridgeDriver } from '../electron/core/drivers/agyBridgeDriver.ts';
import { agyArguments } from '../electron/core/drivers/agyCliDriver.ts';
import { isVisibleTimelineEvent } from '../src/constants/ui.ts';
import type { DriverInvokeContext } from '../electron/core/drivers/codexCliDriver.ts';

function folder(context: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trio agy 测试-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function request(root: string): DriverInvokeContext {
  return {
    cwd: root, credentials: { ...DEFAULT_CREDENTIALS, agyCliPath: process.execPath },
    modelId: 'gemini-4-neon-high', thinkingLevel: 'high', writable: false, allowShellCommands: false,
    systemPrompt: '独立审查', userPrompt: '核对离线变更\n和重复提交。',
  };
}

test('SDK 单独传递终端权限，仅读和限定目录时关闭终端', async context => {
  const root = folder(context);
  const ctx = request(root);
  ctx.credentials = { ...ctx.credentials, pythonPath: process.execPath, antigravityMode: 'sdk' };
  const script = path.join(root, 'permissions.cjs');
  fs.writeFileSync(script, `
    const {writable,allow_shell_commands} = JSON.parse(require('node:fs').readFileSync(0,'utf8'));
    console.log(JSON.stringify({type:'done',final_text:JSON.stringify([writable,allow_shell_commands])}));
  `);
  const read = async () => JSON.parse((await runAntigravityBridgeDriver(ctx, script)).finalText);
  assert.deepEqual(await read(), [false, false]);
  ctx.writable = true;
  assert.deepEqual(await read(), [true, false]);
  ctx.allowShellCommands = true;
  assert.deepEqual(await read(), [true, true]);
  ctx.blockedWritePrefixes = ['src'];
  assert.deepEqual(await read(), [true, false]);
});

test('SDK 仅接受成功退出且有完成信号的回复，异常退出仍可观察到部分文本', async context => {
  const root = folder(context);
  const ctx = request(root);
  ctx.credentials = { ...ctx.credentials, pythonPath: process.execPath, antigravityMode: 'sdk' };
  const script = path.join(root, 'bridge.cjs');
  const deltas: string[] = [];
  ctx.onDelta = text => deltas.push(text);
  const invoke = (done: boolean, code: number) => {
    fs.writeFileSync(script, [
      'require("node:fs").readFileSync(0);',
      'console.log(JSON.stringify({type:"delta",text:"partial"}));',
      done ? 'console.log(JSON.stringify({type:"done",final_text:"complete"}));' : '',
      'process.exitCode=' + code,
    ].join('\n'));
    return runAntigravityBridgeDriver(ctx, script);
  };
  await assert.rejects(invoke(false, 1), /未收到完整结果/);
  await assert.rejects(invoke(true, 1), /未收到完整结果/);
  await assert.rejects(invoke(false, 0), /未收到完整结果/);
  assert.equal((await invoke(true, 0)).finalText, 'complete');
  assert.deepEqual(deltas, Array(4).fill('partial'));
});

test('explicit CLI, invalid path, SDK override and environment probe', async context => {
  const { credentials } = request(folder(context));
  assert.equal(selectAgyCli(credentials), process.execPath);
  assert.equal((await probeAntigravity(credentials)).available, true);
  assert.equal(selectAgyCli({ ...credentials, antigravityMode: 'sdk' }), undefined);
  assert.throws(() => selectAgyCli({ ...credentials, agyCliPath: './agy.exe' }), /路径无效/);
  assert.throws(() => selectAgyCli({ ...credentials, agyCliPath: process.execPath + '-missing.exe' }), /路径无效/);
});

test('read-only requests deny edits and commands; scoped writes still deny commands', context => {
  const ctx = request(folder(context));
  const permissions = () => {
    const args = agyArguments(ctx);
    assert.equal(args.includes('--dangerously-skip-permissions'), false);
    return JSON.parse(args[args.indexOf('--settings') + 1]).permissions.deny;
  };
  assert.ok(permissions().includes('write_file(*)'));
  assert.ok(permissions().includes('command(*)'));
  ctx.writable = true;
  ctx.allowShellCommands = true;
  assert.ok(!permissions().includes('write_file(*)'));
  assert.ok(!permissions().includes('command(*)'));
  ctx.allowedWritePrefixes = ['frontend'];
  assert.ok(permissions().includes('command(*)'));
});

test('hide empty read_file cards in graph and legacy timelines without hiding errors or real paths', () => {
  const visible = (content: string, title = 'Carbon 顶层规划') => isVisibleTimelineEvent({ kind: 'tool_call', title, content });
  assert.equal(visible('read_file:  '), false);
  assert.equal(visible('read_file: {"path":""}'), false);
  assert.equal(visible('{}', 'Carbon 探查仓库: read_file'), false);
  assert.equal(visible('read_file: src/App.tsx'), true);
  assert.equal(visible('{"path":"说明.md"}', 'Carbon 探查仓库: read_file'), true);
  assert.equal(visible('read_file: File not found'), true);
  assert.equal(visible('list_directory: '), true);
  assert.equal(isVisibleTimelineEvent({ kind: 'error', title: 'read_file', content: '' }), true);
});

test('CLI receives one stdin turn; only a complete successful result counts', async context => {
  const ctx = request(folder(context));
  const fixture = path.join(ctx.cwd, 'fixture.cjs');
  fs.writeFileSync(fixture, `
    const fs = require('node:fs');
    const prompt = JSON.parse(fs.readFileSync(0,'utf8'));
    const args = process.argv.slice(2);
    const response = JSON.stringify({prompt, args, cwd: process.cwd()});
    console.log(JSON.stringify({event:'step_update',step_update:{step_type:'tool',state:'DONE',tool_name:'view_file'}}));
    console.log(JSON.stringify({event:'step_update',step_update:{step_type:'tool',state:'DONE',tool_name:'read_file',tool_input:{path:'src/App.tsx'}}}));
    const usage = {input_tokens:100,output_tokens:20,cache_read_tokens:40,thinking_tokens:3,total_tokens:120};
    const status = process.env.FIXTURE_STATUS || 'SUCCESS';
    if (status !== 'EMPTY') console.log(JSON.stringify({event:'result',result:{response,status,usage,error:'authentication required'}}));
    process.exitCode=Number(process.env.FIXTURE_EXIT || 0);
  `);
  const spawn = childProcess.spawn;
  context.mock.method(childProcess, 'spawn', (cli: string, args: string[], options: SpawnOptionsWithoutStdio) => {
    assert.equal(cli, process.execPath);
    return spawn(cli, [fixture, ...args], options);
  });
  syncBuiltinESMExports();
  context.after(() => {
    context.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const call = async (extra: Record<string, string> = {}) => {
    ctx.extraEnv = extra;
    return runAntigravityBridgeDriver(ctx, 'missing-bridge');
  };
  const tools: string[] = [];
  ctx.onToolCall = (name, detail) => tools.push([name, detail].filter(Boolean).join(': '));
  const result = await call();
  const output = JSON.parse(result.finalText);
  assert.deepEqual(output.prompt, { event: 'user', message: { content: ctx.systemPrompt + '\n\n---\n\n' + ctx.userPrompt } });
  assert.equal(fs.realpathSync.native(output.cwd), fs.realpathSync.native(ctx.cwd));
  assert.equal(output.args[output.args.indexOf('--model') + 1], ctx.modelId);
  assert.deepEqual(tools, ['view_file', 'read_file: src/App.tsx']);
  assert.equal(result.usage?.totalTokens, 120);
  assert.equal(result.usage?.cachedInputTokens, 40);
  await assert.rejects(call({ FIXTURE_STATUS: 'ERROR' }), /请在.*登录/);
  await assert.rejects(call({ FIXTURE_STATUS: 'EMPTY' }), /未收到完整结果/);
  await assert.rejects(call({ FIXTURE_EXIT: '1' }), /调用失败/);
  ctx.signal = AbortSignal.abort();
  await assert.rejects(call(), { name: 'AbortError' });
});

test('download checks official storage path, content and SHA-512', async context => {
  const root = folder(context);
  const url = 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.30-1234/windows-x64/cli_windows_x64.exe';
  const data = Buffer.from('test download');
  const sha512 = createHash('sha512').update(data).digest('hex');
  const fetcher = (target: string, digest: string) => async (address: string) => address === url
    ? new Response(data) : Response.json({ url: target, sha512: digest });
  const target = path.join(root, 'file');
  await downloadAgyCli(fetcher(url, sha512), target);
  assert.deepEqual(fs.readFileSync(target), data);
  await assert.rejects(downloadAgyCli(fetcher(url, '0'.repeat(128)), path.join(root, 'bad')), /SHA-512/);
  await assert.rejects(downloadAgyCli(fetcher('https://example.invalid/agy.exe', sha512), target), /下载信息/);
});
