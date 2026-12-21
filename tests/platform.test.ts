import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HubDatabase } from '../electron/core/db.ts';
import { DEFAULT_CREDENTIALS } from '../electron/core/defaults.ts';
import { runCodexCliDriver } from '../electron/core/drivers/codexCliDriver.ts';
import { runShellVerification } from '../electron/core/gitWorktree.ts';
import { powerShellUtf8, shellCommand } from '../electron/core/platform.ts';

test('新安装不推送，保存其他设置不会改变用户的通知选择', () => {
  const db = new HubDatabase(':memory:');
  try {
    const settings = db.getConfig().notificationSettings;
    assert.equal(settings.enabled, false);
    assert.equal(settings.enableTwoWayRemote, false);
    db.saveConfig({ notificationSettings: { ...settings, enabled: true } });
    db.saveConfig({ minimizeToTray: false });
    assert.equal(db.getConfig().notificationSettings.enabled, true);
  } finally {
    db.close();
  }
});

test('select the host shell without expanding the command or the working directory', () => {
  const input = 'echo "hello world"';
  assert.deepEqual(shellCommand(input, 'win32'), ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', powerShellUtf8 + input]]);
  for (const platform of ['darwin', 'linux'] as const) {
    assert.deepEqual(shellCommand(input, platform), ['/bin/sh', ['-c', input]]);
  }
});

test('launch a native Codex executable without splitting the workspace or executable path', async context => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'Trio 本地 CLI-'));
  context.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 4 }));
  fs.writeFileSync(path.join(cwd, 'exec'), `
    process.stdin.resume();
    process.stdin.once('end', () => {
      const text = JSON.stringify(process.argv.slice(2));
      console.log(JSON.stringify({item: {type: 'agent_message', text}}));
    });
  `);
  const invoke = (writable: boolean, allowShellCommands: boolean, allowedWritePrefixes?: string[]) => runCodexCliDriver({
    credentials: { ...DEFAULT_CREDENTIALS, codexCliPath: process.execPath, openaiApiKey: '' },
    cwd, modelId: 'fixture', thinkingLevel: 'low', writable, allowShellCommands, allowedWritePrefixes,
    systemPrompt: 'offline', userPrompt: 'test',
  });
  for (const [writable, shell, scope] of [[false, false], [true, false], [true, true, ['src']], [true, true]] as
    Array<[boolean, boolean, string[]?]>) {
    const args: string[] = JSON.parse((await invoke(writable, shell, scope)).finalText);
    assert.equal(args[args.indexOf('-C') + 1], cwd);
    assert.equal(args[args.indexOf('-s') + 1], writable ? 'workspace-write' : 'read-only');
    const disabled = args.filter((_, i) => args[i - 1] === '--disable');
    assert.deepEqual(disabled, writable && shell && !scope ? [] : ['shell_tool', 'unified_exec', 'multi_agent']);
  }
});

for (const mode of ['abort', 'timeout']) {
  test('验证停止后子进程不能继续写入 ' + mode, async context => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-stop-'));
    context.after(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 4 }));
    const started = path.join(folder, 'started');
    const late = path.join(folder, 'late');
    fs.writeFileSync(path.join(folder, 'mark.cjs'), [
      "const fs = require('node:fs');",
      "fs.writeFileSync('started', String(Date.now()));",
      "setTimeout(() => fs.writeFileSync('late','failed'), 4500);",
    ].join('\n'));
    const controller = new AbortController();
    const result = runShellVerification(['node mark.cjs'], folder, mode === 'abort' ? 15000 : 3000, controller.signal);
    for (let i = 0; i < 180 && !fs.existsSync(started); i++) await delay(25);
    assert.ok(fs.existsSync(started), '子进程已启动');
    if (mode === 'abort') {
      controller.abort();
      await assert.rejects(result, { name: 'AbortError' });
    } else {
      const check = await result;
      assert.equal(check.passed, false);
      assert.ok(check.interrupted);
      assert.match(check.combinedOutput, /TIMEOUT/);
    }
    await delay(Math.max(0, Number(fs.readFileSync(started, 'utf8')) + 4800 - Date.now()));
    assert.equal(fs.existsSync(late), false);
  });
}

test('run verification in a non-ASCII directory and stop after a failure', async context => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'Trio 验收 & test-'));
  context.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  fs.writeFileSync(path.join(folder, 'probe.txt'), 'valid');
  const command = `node -p "require('fs').readFileSync('probe.txt','utf8')"`;
  const success = await runShellVerification([command], folder);
  assert.equal(success.passed, true);
  assert.match(success.combinedOutput, /valid/);
  const failure = await runShellVerification(['exit 7', 'echo not-run'], folder);
  assert.equal(failure.passed, false);
  assert.equal(failure.attempted, 1);
  assert.match(failure.combinedOutput, /exit=7/);
  assert.doesNotMatch(failure.combinedOutput, /not-run/);
});

test('Windows 终端校验保留中文标准输出和错误内容', { skip: process.platform !== 'win32' }, async () => {
  const result = await runShellVerification([
    "Write-Output ('中文' + '通过'); [Console]::Error.WriteLine('中文' + '错误'); exit 3",
  ], process.cwd());
  assert.equal(result.passed, false);
  assert.match(result.combinedOutput, /中文通过/);
  assert.match(result.combinedOutput, /中文错误/);
  assert.match(result.combinedOutput, /exit=3/);
});
