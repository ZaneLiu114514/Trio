import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { testChannel } from '../electron/core/channelProbe.ts';
import { CHANNEL_GROUPS } from '../electron/core/channelTests.ts';
import { DEFAULT_CREDENTIALS } from '../electron/core/defaults.ts';

async function gateway(context: TestContext, handle: http.RequestListener) {
  const server = http.createServer(handle);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test('each API uses its own draft credentials and protocol, sends one short request and no tools', async context => {
  const received: Array<{ path: string; key: string; body: string }> = [];
  const endpoint = await gateway(context, async (request, response) => {
    const url = new URL(request.url!, 'http://localhost');
    let body = '';
    for await (const chunk of request) body += chunk;
    assert.equal(url.searchParams.has('key'), false);
    const key = String(request.headers['x-api-key'] ?? request.headers['x-goog-api-key'] ?? request.headers.authorization);
    received.push({ path: url.pathname, key, body });
    if (url.pathname.endsWith('/messages')) {
      response.end(JSON.stringify({ content: [{ type: 'text', text: 'TRIO_OK' }] }));
    } else if (url.pathname.includes(':streamGenerateContent')) {
      response.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'TRIO_OK' }] } }] }));
    } else {
      response.setHeader('Content-Type', 'text/event-stream');
      for (const content of ['TRIO_', 'OK']) response.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
      response.end('data: [DONE]\n\n');
    }
  });
  for (const { api } of CHANNEL_GROUPS) {
    const draft = { ...DEFAULT_CREDENTIALS, [`${api}BaseUrl`]: endpoint + '/v1', [`${api}ApiKey`]: 'test-' + api };
    const result = await testChannel(api, draft, '', new AbortController().signal);
    assert.equal(result.status, 'passed', `${api}: ${result.message}`);
    assert.ok(result.elapsedMs >= 0);
    const request = received.at(-1)!;
    assert.equal(request.key, (['openai', 'deepseek'].includes(api) ? 'Bearer ' : '') + 'test-' + api);
    assert.match(request.body, /TRIO_OK/);
    assert.doesNotMatch(request.body, /"tools"|"tool_choice"|"cwd"|test-/);
  }
  assert.equal(received.length, 4);
  assert.equal(received[0].path, '/v1/chat/completions');
  assert.equal(JSON.parse(received[0].body).model, 'gpt-6.3-astra');
  assert.equal(received[1].path, '/v1/messages');
  assert.match(received[2].path, /^\/v1\/models\/.+:streamGenerateContent$/);
  assert.equal(received[3].path, '/v1/chat/completions');
});

test('skip missing credentials, reject unsafe addresses and never borrow another provider or CLI', async () => {
  const draft = { ...DEFAULT_CREDENTIALS, openaiApiKey: 'test-openai', anthropicApiKey: '  ',
    openaiBaseUrl: 'https://user:pass@example.invalid/v1', claudeCliPath: 'trio-nonexistent-claude-test-executable' };
  const signal = new AbortController().signal;
  assert.equal((await testChannel('anthropic', draft, '', signal)).status, 'skipped');
  assert.equal((await testChannel('openai', draft, '', signal)).status, 'failed');
  assert.equal((await testChannel('claude', { ...draft, anthropicBaseUrl: '' }, '', signal)).status, 'skipped');
  assert.equal((await testChannel('codex', draft, '', AbortSignal.abort())).status, 'cancelled');
});

test('Claude tests disable tools and persistence, and stopping also ends the launched worker', async context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trio claude-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const windows = process.platform === 'win32';
  const shim = path.join(root, windows ? 'check.cmd' : 'check');
  const script = path.join(root, 'worker.cjs');
  const started = path.join(root, 'pid');
  fs.writeFileSync(shim, windows ? `@echo off\r\n"${process.execPath}" "%~dp0worker.cjs" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(script, `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    const prompt = fs.readFileSync(0, 'utf8');
    if (!args.includes('--no-session-persistence') || args[args.indexOf('--tools') + 1] !== '' ||
        !prompt.includes('TRIO_OK') || fs.readdirSync('.').length) process.exit(1);
    if (process.env.ANTHROPIC_API_KEY === 'wait') {
      fs.writeFileSync(require('node:path').join(__dirname, 'pid'), String(process.pid));
      setTimeout(() => process.exit(1), 8000);
    } else console.log(JSON.stringify({ type: 'result', result: 'TRIO_OK' }));
  `);
  const draft = { ...DEFAULT_CREDENTIALS, claudeCliPath: shim, anthropicBaseUrl: 'https://example.invalid', anthropicApiKey: 'test' };
  const controller = new AbortController();
  const result = await testChannel('claude', draft, '', controller.signal);
  assert.equal(result.status, 'passed', result.message);
  const pending = testChannel('claude', { ...draft, anthropicApiKey: 'wait' }, '', controller.signal);
  for (let attempt = 0; attempt < 200 && !fs.existsSync(started); attempt++) await delay(25);
  controller.abort();
  assert.equal((await pending).status, 'cancelled');
  const workerPid = Number(fs.readFileSync(started, 'utf8'));
  assert.ok(Number.isInteger(workerPid) && workerPid > 0);
  for (let attempt = 0; attempt < 50; attempt++) {
    try { process.kill(workerPid, 0); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
      throw error;
    }
    await delay(50);
  }
  assert.fail('Claude worker still running after cancellation');
});

test('reject redirects, raw provider errors, wrong content and tool requests without retrying or leaking diagnostics', async context => {
  const replies = [302, 400, 401, 429, 503, 200, 200, 200];
  let attempts = 0;
  const endpoint = await gateway(context, (_request, response) => {
    const status = replies[attempts++];
    if (status === 302) response.setHeader('Location', '/no-redirects');
    response.statusCode = status || 500;
    const message = attempts === 8 ? { tool_calls: [{ id: 'fixture', function: { name: 'read_file', arguments: '{}' } }] }
      : { content: attempts === 7 ? '' : 'private-test-response' };
    response.end(JSON.stringify({ choices: [{ message }], reason: 'private-test-response' }));
  });
  const draft = { ...DEFAULT_CREDENTIALS, openaiApiKey: 'private-test-key', openaiBaseUrl: endpoint };
  for (const pattern of [/重定向/, /400/, /401/, /额度/, /503/, /不符/, /不符/, /工具/]) {
    const result = await testChannel('openai', draft, '', new AbortController().signal);
    assert.equal(result.status, 'failed');
    assert.match(result.message, pattern);
    assert.doesNotMatch(JSON.stringify(result), /private-test|127\.0\.0\.1/);
  }
  assert.equal(attempts, replies.length);
});

test('HTTP 200 without a complete reply times out; cancellation interrupts an open stream', async context => {
  let stop: AbortController | undefined;
  const endpoint = await gateway(context, (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write('data: {"choices":[{"delta":{"content":"TRIO_OK"}}]}\n\n');
    stop?.abort();
  });
  const draft = { ...DEFAULT_CREDENTIALS, deepseekApiKey: 'test-fixture', deepseekBaseUrl: endpoint };
  const result = await testChannel('deepseek', draft, '', new AbortController().signal, 180);
  assert.equal(result.status, 'failed');
  assert.match(result.message, /超时/);
  stop = new AbortController();
  assert.equal((await testChannel('deepseek', draft, '', stop.signal, 3000)).status, 'cancelled');
});
