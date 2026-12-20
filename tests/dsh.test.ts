import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DEFAULT_CREDENTIALS } from '../electron/core/defaults.ts';
import { testChannel } from '../electron/core/channelProbe.ts';
import { probeDshCli, resolveDshCli } from '../electron/core/dsh.ts';
import { runDshCliDriver } from '../electron/core/drivers/dshCliDriver.ts';

const windows = process.platform === 'win32';

function fixture(context: TestContext) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'trio dsh 测试-'));
  context.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 4 }));
  const install = (dir: string) => {
    fs.mkdirSync(dir, { recursive: true });
    const cli = path.join(dir, windows ? 'dsh.cmd' : 'dsh');
    const script = path.join(dir, 'fixture.cjs');
    fs.writeFileSync(script, `
      const args = process.argv.slice(2);
      if (args[0] === '--version') console.log('fixture-version');
      else if (args[0] === 'headless' && args[1] === '--patch') {
        const fs = require('node:fs');
        const patch = JSON.parse(fs.readFileSync(args[2], 'utf8'));
        console.log(JSON.stringify({ args, patch, input: fs.readFileSync(0, 'utf8') }));
      }
      else if (args[0] === 'connectivity') {
        const fs = require('node:fs');
        const isolated = fs.readdirSync('.').length === 0 && process.env.DSH_PERMISSION_MODE === 'read-only';
        const matched = process.env.DEEPSEEK_API_KEY === 'draft' && process.env.DEEPSEEK_BASE_URL === 'https://example.invalid';
        console.log(isolated && matched && fs.readFileSync(0, 'utf8').includes('TRIO_OK') ? 'TRIO_OK' : 'failed');
      }
      else if (args[0] === 'wait') { console.log(process.pid); setTimeout(() => process.exit(), 6000); }
      else if (args[0] === 'fail') { console.log('partial output'); process.exitCode = 1; }
      else if (args[0] === 'missing') { console.error('dsh: MISSING_CREDENTIAL: llm-deepseek: fixture-detail'); process.exitCode = 1; }
      else if (args[0] !== 'empty') console.log(JSON.stringify({args, input: require('node:fs').readFileSync(0, 'utf8')}));
    `);
    fs.writeFileSync(cli, windows ? `@echo off\r\n"${process.execPath}" "%~dp0fixture.cjs" %*\r\n` :
      `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
    return cli;
  };
  const bundled = install(windows ? path.join(home, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin')
    : path.join(home, '.dsh', 'bin'));
  const request = {
    credentials: { ...DEFAULT_CREDENTIALS, dshCliPath: bundled }, cwd: home, modelId: 'fixture', thinkingLevel: 'low',
    writable: false, allowShellCommands: false, systemPrompt: '只读', userPrompt: '中文 & (test) %PATH%\n第二行',
  };
  return { home, install, bundled, request };
}

test('find the bundled dsh outside PATH and respect explicit choices and PATH precedence', context => {
  const { home, install, bundled } = fixture(context);
  const env = { HOME: home, USERPROFILE: home, LOCALAPPDATA: home, PATH: '.' };
  assert.equal(resolveDshCli('', env), bundled);
  assert.equal(resolveDshCli('dsh', env), bundled);
  const standalone = install(path.join(home, 'another bin'));
  env.PATH = path.dirname(standalone);
  assert.equal(resolveDshCli('dsh', env), standalone);
  assert.equal(resolveDshCli(`"${bundled}"`, env), bundled);
  assert.equal(resolveDshCli(path.join(home, 'missing'), env), undefined);
  assert.equal(resolveDshCli('not-a-dsh-command', env), undefined);
});

test('probe and invoke dsh through a spaced path with a single stdin turn and optional custom flags', async context => {
  const { bundled, request } = fixture(context);
  const probe = await probeDshCli(bundled);
  assert.equal(probe.available, true);
  assert.equal(probe.version, 'fixture-version');
  assert.equal(probe.resolvedPath, bundled);
  const result = await runDshCliDriver(request);
  assert.deepEqual(JSON.parse(result.finalText), {
    args: ['headless', '-'], input: request.systemPrompt + '\n\n---\n\n' + request.userPrompt,
  });
  request.credentials.dshArgsTemplate = '--model {model} --effort {thinking}';
  assert.deepEqual(JSON.parse((await runDshCliDriver(request)).finalText).args, ['--model', 'fixture', '--effort', 'low']);
});

test('dsh uses the requested DeepSeek model on the configured provider for this invocation only', async context => {
  const { request } = fixture(context);
  request.credentials.deepseekApiKey = 'test-only';
  request.modelId = 'deepseek-v4.1-flash-1017';
  const result = JSON.parse((await runDshCliDriver(request)).finalText);
  assert.deepEqual(result.patch, [{ id:'agent-default-model', config:{ provider:'deepseek-official', model:request.modelId } }]);
  assert.deepEqual(result.args, ['headless', '--patch', result.args[2], '-']);
  assert.equal(fs.existsSync(result.args[2]), false);
  assert.ok(result.input.includes(request.userPrompt));
  request.credentials.dshArgsTemplate = 'headless -';
  assert.deepEqual(JSON.parse((await runDshCliDriver(request)).finalText).args, ['headless', '-']);
  request.credentials.dshArgsTemplate = '';
  request.credentials.deepseekApiKey = '';
  assert.deepEqual(JSON.parse((await runDshCliDriver(request)).finalText).args, ['headless', '-']);
});

test('do not treat empty or failed dsh output as a successful model response', async context => {
  const { request } = fixture(context);
  request.credentials.dshArgsTemplate = 'empty';
  await assert.rejects(runDshCliDriver(request), /未返回有效内容/);
  request.credentials.dshArgsTemplate = 'fail';
  await assert.rejects(runDshCliDriver(request), /退出码 1/);
  await assert.rejects(runDshCliDriver({ ...request, signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('distinguish missing headless credentials from a missing dsh launcher without echoing raw diagnostics', async context => {
  const { request } = fixture(context);
  request.credentials.dshArgsTemplate = 'missing';
  await assert.rejects(runDshCliDriver(request), (error: Error) => {
    assert.match(error.message, /已找到 dsh.*headless.*缺少凭据/);
    assert.doesNotMatch(error.message, /fixture-detail|未找到 DeepSeek CLI/);
    return true;
  });
});

test('channel test runs the chosen dsh from an empty directory with the draft key and endpoint', async context => {
  const { request } = fixture(context);
  const draft = { ...request.credentials, deepseekApiKey: 'draft', deepseekBaseUrl: 'https://example.invalid', dshArgsTemplate: 'connectivity' };
  const result = await testChannel('dsh', draft, '', new AbortController().signal);
  assert.equal(result.status, 'passed', result.message);
});

test('stopping dsh also stops the process behind its launcher', async context => {
  const { request } = fixture(context);
  request.credentials.dshArgsTemplate = 'wait';
  const controller = new AbortController();
  let workerPid = 0;
  await assert.rejects(runDshCliDriver({
    ...request, signal: controller.signal,
    onDelta: text => {
      workerPid = Number(text.trim());
      controller.abort();
    },
  }), /cancelled|aborted/i);
  assert.ok(Number.isInteger(workerPid) && workerPid > 0);
  for (let attempt = 0; attempt < 50; attempt++) {
    try { process.kill(workerPid, 0); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
      throw error;
    }
    await delay(50);
  }
  assert.fail('dsh worker is still running after stop');
});
