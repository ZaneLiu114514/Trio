import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { HubDatabase } from '../electron/core/db.ts';
import { createDefaultRoleBindings, DEFAULT_CREDENTIALS } from '../electron/core/defaults.ts';
import { DatabaseSync } from 'node:sqlite';
import { testModelPriority } from '../electron/core/channelProbe.ts';
import { invokeRoleAgent, type RoleTurnOptions } from '../electron/core/drivers/index.ts';
import { makeLocalModel } from '../electron/core/localModels.ts';
import { resolveRoutes } from '../electron/core/routingModels.ts';
import type { ModelRoute } from '../electron/core/types.ts';
import { selectWorkflow } from '../electron/core/workflowRouter.ts';

const verdict = JSON.stringify({ id: 'reproduce', risk: 'normal', confidence: 0.96 });

async function fixture(context: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'trio-route-test-'));
  const log = join(dir, 'calls');
  const bridge = join(dir, 'fake.cjs');
  const dbFile = join(dir, 'trio.db');
  const db = new HubDatabase(dbFile);
  const fake = (success = false, write = false) => writeFileSync(bridge, [
    'const fs = require("node:fs");',
    'const input = JSON.parse(fs.readFileSync(0, "utf8"));',
    'fs.appendFileSync(' + JSON.stringify(log) + ', JSON.stringify(input) + "\\n");',
    write ? 'fs.writeFileSync("changed.txt","done");' : '',
    'console.log(JSON.stringify(' + JSON.stringify(success
      ? { type: 'done', final_text: verdict } : { type: 'error', message: 'HTTP 429' }) + '));',
  ].join('\n'));
  fake();
  const calls: { url: string; auth?: string; body: any; gemini?: string }[] = [];
  const server = createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += String(chunk);
    const url = req.url!;
    calls.push({ url, auth: req.headers.authorization, body: JSON.parse(data), gemini: String(req.headers['x-goog-api-key'] ?? '') });
    if (url.startsWith('/busy/')) return res.writeHead(429).end('private-error-text');
    if (url.startsWith('/redirect/')) return res.writeHead(307, { Location: '/wrong' }).end();
    if (url.startsWith('/fail/')) return res.writeHead(503).end('private-error-text');
    const toolName = url.match(/^\/tool-([a-z_]+)\//)?.[1];
    if (toolName) {
      if (calls.at(-1)!.body.messages.at(-1).role === 'tool') return res.writeHead(503).end();
      const args = { path: toolName === 'list_directory' ? '.' : 'sample.txt', query: 'fixture', content: 'written' };
      const call = { id: 'fixture', type: 'function', function: { name: toolName, arguments: JSON.stringify(args) } };
      return res.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ choices: [{ message: { role: 'assistant', tool_calls: [call] } }] }));
    }
    const reply = url.startsWith('/probe/') ? 'TRIO_OK' : url.startsWith('/invalid/') ? 'invalid' : verdict;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(url.includes(':') ? { candidates: [{ content: { parts: [{ text: reply }] } }] }
      : { choices: [{ message: { content: reply } }] }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  context.after(() => {
    server.closeAllConnections();
    server.close();
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  const api = (name: string, native = false): ModelRoute => ({ kind: 'api',
    baseUrl: base + '/' + name, apiKey: 'fixture-' + name, modelId: name + '-deployment',
    protocol: native ? 'gemini_native' : 'openai_compatible' });
  const credentials = { ...DEFAULT_CREDENTIALS, antigravityMode: 'sdk' as const, pythonPath: process.execPath,
    geminiApiKey: 'never-share', geminiBaseUrl: base + '/wrong' };
  const save = (...neon: ModelRoute[]) => db.saveConfig({ credentials, modelRoutes: { neon } });
  const config = save({ kind: 'cli' }, api('busy'), api('second', true));
  const opts: RoleTurnOptions = { db, cwd: dir, agyBridgeScriptPath: bridge, slotId: 'executor_lead',
    binding: createDefaultRoleBindings().executor_lead, purposeTag: 'test', userPrompt: 'fixture', systemPrompt: 'test',
    writable: false, allowShellCommands: false, allowMcpTools: false };
  const classify = (budget = 20) => selectWorkflow({ instruction: 'private', pinnedFiles: ['private/file'], budget },
    'masked', db.resolveModelSpec('neon'), false, credentials, { bridgePath: bridge, routes: db.getConfig().modelRoutes });
  return { calls, opts, classify, api, save, log, fake, config, dbFile, db, dir };
}

test('Codex 关闭终端后仍可通过 Trio 读取当前项目，不向只读节点提供写工具', async context => {
  const { opts, db, dir } = await fixture(context);
  const model = db.getAllModels().find(m => m.preferredCliDriver === 'codex_cli')!;
  db.saveConfig({ credentials: { ...db.getConfig().credentials, codexCliPath: process.execPath },
    modelRoutes: { [model.id]: [{ kind: 'cli' }] } });
  writeFileSync(join(dir, 'example.txt'), 'known value');
  writeFileSync(join(dir, 'exec'), `
    const prompt = require('node:fs').readFileSync(0, 'utf8');
    if (!prompt.includes('read_file') || prompt.includes('write_file') || !process.argv.includes('shell_tool'))
      process.exit(1);
    const text = prompt.includes('known value') ? 'verified' :
      JSON.stringify({trioTool:{name:'read_file',arguments:{path:'example.txt'}}});
    console.log(JSON.stringify({item:{type:'agent_message',text}}));
  `);
  let spent = 0;
  const result = await invokeRoleAgent({ ...opts, binding: { ...opts.binding, modelSpecId: model.id },
    onBeforeInvoke: () => spent++ });
  assert.equal(result.finalText, 'verified');
  assert.equal(spent, 2);
});

test('带图时本地跳过不兼容的 CLI，最后一次预算仍可用于 API', async context => {
  const { opts, save, api, calls, log } = await fixture(context);
  const dataUrl = ['data','image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='].join(':');
  opts.attachments = [{ id: 'dot', name: 'dot.png', mimeType: 'image/png', dataUrl }];
  let used = 0;
  opts.onBeforeInvoke = () => { if (used >= 1) throw Error('budget'); used++; };
  save({ kind: 'cli' });
  await assert.rejects(invokeRoleAgent(opts), /图片附件/);
  assert.equal(used, 0);
  save({ kind: 'cli' }, api('image'));
  const result = await invokeRoleAgent(opts);
  assert.equal(result.requestCount, 1);
  assert.equal(used, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.messages[1].content[1].image_url.url, dataUrl);
  assert.equal(existsSync(log), false);
});

test('Neon classification and execution share CLI → 429 → native API with separate credentials', async context => {
  const { calls, opts, classify, log, dbFile, config, db } = await fixture(context);
  const reopened = new HubDatabase(dbFile);
  try { assert.deepEqual(reopened.getConfig().modelRoutes, JSON.parse(JSON.stringify(config.modelRoutes))); }
  finally { reopened.close(); }
  const selection = await classify();
  assert.equal(selection.calls, 3);
  assert.equal(selection.decision.source, 'model');
  assert.equal(selection.graph.id, 'reproduce');
  const payload = JSON.parse(readFileSync(log, 'utf8'));
  assert.equal(payload.writable, false);
  assert.ok(!existsSync(payload.cwd));
  assert.equal(JSON.parse(payload.prompt).task, 'masked');
  assert.doesNotMatch(payload.prompt, /private/);
  const switches: string[][] = [];
  let spent = 0;
  const result = await invokeRoleAgent({ ...opts, binding: { ...opts.binding, channel: 'api_harness' },
    onBeforeInvoke: () => { spent++; }, onFailover: (...info) => switches.push(info),
    onDeliveryFailure: async () => assert.fail('must not prompt before exhausting the chain') });
  assert.equal(result.finalText, verdict);
  assert.equal(spent, 3);
  assert.equal(switches.length, 2);
  assert.deepEqual(selection.decision.attempts, ['CLI / SDK', 'API #1', 'API #2']);
  assert.deepEqual(result.attempts, selection.decision.attempts);
  assert.equal(calls.length, 4);
  for (const i of [0, 2]) {
    assert.equal(calls[i].auth, 'Bearer fixture-busy');
    assert.equal(calls[i].body.model, 'busy-deployment');
    assert.equal(calls[i].url, '/busy/chat/completions');
    assert.match(calls[i + 1].url, /^\/second\/models\/second-deployment:/);
    assert.equal(calls[i + 1].gemini, 'fixture-second');
    assert.equal(calls[i + 1].auth, undefined);
  }
  assert.doesNotMatch(JSON.stringify([selection, result, switches]), /fixture-|never-share|private-error|127\.0\.0/);
  assert.doesNotMatch(JSON.stringify(db.getConfig().defaultRoleBindings), /fixture-/);
});

test('first success stops, explicitly reordered API wins, invalid classifier output and redirects fall through', async context => {
  const { fake, classify, calls, opts, api, save } = await fixture(context);
  fake(true);
  assert.equal((await classify()).calls, 1);
  assert.equal((await invokeRoleAgent(opts)).finalText, verdict);
  assert.equal(calls.length, 0);
  save(api('good'), { kind: 'cli' });
  assert.equal((await classify()).calls, 1);
  assert.deepEqual((await invokeRoleAgent(opts)).attempts, ['API #1']);
  save(api('redirect'), api('invalid'), api('good'));
  assert.equal((await classify()).calls, 3);
  save(api('redirect'), api('good'));
  assert.equal((await invokeRoleAgent(opts)).attempts?.length, 2);
  assert.ok(calls.every(item => !item.url.startsWith('/wrong')));
});

test('budget, abort, simulation and previous writes stop retries', async context => {
  const { classify, calls, opts, fake, dir } = await fixture(context);
  assert.equal((await classify(4)).calls, 1);
  let count = 0;
  await assert.rejects(invokeRoleAgent({ ...opts, onBeforeInvoke: () => { if (++count > 1) throw Error('budget'); } }), /budget/);
  await assert.rejects(invokeRoleAgent({ ...opts, signal: AbortSignal.abort() }), /abort/i);
  await invokeRoleAgent({ ...opts, binding: { ...opts.binding, channel: 'dry_run_sim' }, purposeTag: 'single_direct_exec' });
  fake(false, true);
  await assert.rejects(invokeRoleAgent({ ...opts, writable: true, onDeliveryFailure: async failure => {
    assert.equal(failure.irreversible, true);
    return 'pause';
  } }), /429/);
  assert.ok(existsSync(join(dir, 'changed.txt')));
  assert.equal(calls.length, 0);
});

test('exhaustion asks once, irreversible operations never switch, error text stays private', async context => {
  const { calls, save, api, opts } = await fixture(context);
  save(api('busy'), api('fail'));
  let prompts = 0;
  await assert.rejects(invokeRoleAgent({ ...opts, onDeliveryFailure: async failure => {
    prompts++;
    assert.equal(calls.length, 2);
    assert.doesNotMatch(JSON.stringify(failure), /private-error|fixture-/);
    return 'pause';
  } }), /^Error: OpenAI Compatible API HTTP 503$/);
  assert.equal(prompts, 1);
  await assert.rejects(invokeRoleAgent({ ...opts, purposeTag: 'sop_execute_destructive' }), /429/);
  assert.equal(calls.length, 3);
});

test('只读文件工具后允许切换通道，写入及未知工具后暂停', async context => {
  const { opts, calls, save, api, dir } = await fixture(context);
  writeFileSync(join(dir, 'sample.txt'), 'fixture');
  for (const name of ['list_directory', 'search_code', 'read_file', 'write_file', 'unknown']) {
    calls.length = 0;
    save(api('tool-' + name), api('good'));
    let paused = false;
    const pending = invokeRoleAgent({ ...opts, writable: true, onDeliveryFailure: async failure => {
      assert.equal(failure.irreversible, true);
      paused = true;
      return 'pause';
    } });
    if (name === 'write_file' || name === 'unknown') {
      await assert.rejects(pending, /503/);
      assert.equal(paused, true);
      assert.equal(calls.length, 2);
      assert.equal(readFileSync(join(dir, 'sample.txt'), 'utf8'), 'written');
    } else {
      assert.equal((await pending).finalText, verdict);
      assert.equal(paused, false);
      assert.equal(calls.length, 3);
      assert.match(calls[2].url, /^\/good\//);
    }
  }
});

test('invalid addresses and missing independent keys are rejected, local models never inherit cloud routes', async context => {
  const { save, api, config } = await fixture(context);
  const target = api('good');
  if (target.kind !== 'api') assert.fail();
  for (const baseUrl of ['http://remote.invalid', 'https://user@example.org', 'https://example.org/?key=x', '']) {
    assert.throws(() => save({ ...target, baseUrl }), /无效/);
  }
  assert.throws(() => save({ ...target, apiKey: ' ' }), /无效/);
  assert.throws(() => save(), /至少/);
  const model = makeLocalModel('http://127.0.0.1:1234/v1', 'local');
  const resolved = resolveRoutes(model, config.credentials, { [model.id]: [target, { kind: 'cli' }] });
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].label, '本机');
  assert.ok(resolved[0].kind === 'api' && resolved[0].key === undefined);
});

test('manual model test uses draft priority without saving data, exposing errors, or requesting tools', async context => {
  const { db, config, opts, api, calls } = await fixture(context);
  const model = db.resolveModelSpec('neon');
  const probe = (signal: AbortSignal) => testModelPriority(model, [{ kind: 'cli' }, api('busy'), api('probe'), api('fail')],
    config.credentials, opts.agyBridgeScriptPath, signal);
  const reply = await probe(new AbortController().signal);
  assert.equal(reply.status, 'passed');
  assert.match(reply.message, /CLI.*API #1.*API #2.*TRIO_OK/);
  assert.doesNotMatch(reply.message, /fixture-|private-error|127\.0\.0/);
  assert.equal((await probe(AbortSignal.abort())).status, 'cancelled');
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => !call.body.tools && JSON.stringify(call.body).includes('TRIO_OK')));
  assert.equal(JSON.stringify(db.getConfig().modelRoutes), JSON.stringify(config.modelRoutes));
});

test('legacy API bindings migrate once and aliases use the saved model preference', async context => {
  const { dbFile, db, config, api } = await fixture(context);
  const storage = new DatabaseSync(dbFile);
  try {
    const defaultRoleBindings = createDefaultRoleBindings('cli_sdk');
    defaultRoleBindings.executor_lead.channel = 'api_harness';
    defaultRoleBindings.backend_builder.modelSpecId = 'sol';
    defaultRoleBindings.backend_builder.channel = 'api_harness';
    storage.prepare('UPDATE kv_settings SET value = ? WHERE key = ?')
      .run(JSON.stringify({ defaultRoleBindings, credentials: config.credentials }), 'app_config');
  } finally { storage.close(); }
  assert.deepEqual(db.getConfig().modelRoutes, { neon: [{ kind: 'provider' }], astra: [{ kind: 'provider' }] });
  db.saveConfig({ modelRoutes: { neon: [{ kind: 'cli' }, api('new')] } });
  assert.equal(db.getConfig().modelRoutes?.neon?.[0].kind, 'cli');
  assert.equal(db.getConfig().modelRoutes?.astra, undefined);
  assert.equal(db.resolveModelSpec('sol').id, 'astra');
});

test('审核通道的结构校验允许中间委派请求，最终结论仍须有效', async context => {
  const { opts, save } = await fixture(context);
  save({ kind: 'cli' });
  const reply = (data: object) => writeFileSync(opts.agyBridgeScriptPath,
    "require('node:fs').readFileSync(0); console.log(" + JSON.stringify(JSON.stringify({
      type: 'done', final_text: JSON.stringify(data),
    })) + ");");
  const call = (purposeTag: string, connected: boolean) => invokeRoleAgent({ ...opts, purposeTag,
    workflowToolDelegates: connected ? { query_docs: async () => 'ok' } : undefined,
    onDeliveryFailure: async () => 'pause' });
  for (const tag of ['stage1_plan_audit_astra', 'cross_review_carbon']) {
    const request = { workflowToolCalls: [{ name: 'query_docs', task: '核对' }] };
    reply(request);
    assert.deepEqual(JSON.parse((await call(tag, true)).finalText), request);
    await assert.rejects(call(tag, false), /审查回复缺少有效结构/);
    reply({ summary: 'incomplete' });
    await assert.rejects(call(tag, true), /审查回复缺少有效结构/);
    reply({ approved: true, findings: [] });
    assert.equal(JSON.parse((await call(tag, true)).finalText).approved, true);
  }
});
