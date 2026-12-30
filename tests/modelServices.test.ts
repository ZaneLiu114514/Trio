import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import { HubDatabase } from '../electron/core/db.ts';
import { BUILTIN_MODELS } from '../electron/core/defaults.ts';
import { connectModels, removeService, saveService, serviceConfig } from '../electron/core/modelServices.ts';
import { modelBudget } from '../electron/core/modelBudget.ts';
import { SCENARIOS } from '../electron/core/workflowCatalog.ts';
import { discoverModels, probeConnection } from '../electron/core/modelDiscovery.ts';
import { availableRouters, resolveRoutes } from '../electron/core/routingModels.ts';
import { invokeRoleAgent } from '../electron/core/drivers/index.ts';
import { selectWorkflow } from '../electron/core/workflowRouter.ts';
import type { ModelService, ApiProtocol } from '../electron/core/types.ts';

async function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'trio-models-'));
  const db = new HubDatabase(join(cwd, 'test.db'));
  const calls: { url: string; key: string; body: any }[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = req.url!;
    const body = raw && JSON.parse(raw);
    const key = String(req.headers.authorization || req.headers['x-api-key'] || req.headers['x-goog-api-key'] || '');
    calls.push({ url, key, body });
    if (url.startsWith('/busy')) return res.writeHead(429).end('private');
    if (url.startsWith('/redirect')) return res.writeHead(307, { Location: '/wrong' }).end();
    res.setHeader('Content-Type', 'application/json');
    const json = (value: unknown) => res.end(JSON.stringify(value));
    if (req.method === 'GET') {
      if (req.headers['x-api-key']) return json({ data: [{ id: url.includes('after_id=next') ? 'two' : 'one' }],
        has_more: !url.includes('?'), last_id: 'next' });
      if (req.headers['x-goog-api-key']) return json({ models: [{ name: url.includes('pageToken=a%2Fb') ? 'models/two' : 'models/one', inputTokenLimit: 128 }],
        nextPageToken: url.includes('?') ? undefined : 'a/b' });
      if (url.includes('broken')) return res.end('{private response');
      return json({ data: [{ id: 'new', pricing: { prompt: '0.000002', completion: '0.000003' },
        context_length: 1024, architecture: { input_modalities: ['text','image'] }, supported_parameters: ['tools'] },
        { id: 'new' }, { id: 'next' }, {}, { id: '' }] });
    }
    const text = raw.includes('TRIO_OK') ? 'TRIO_OK' : JSON.stringify({ id: 'reproduce', risk: 'normal', confidence: 0.95 });
    if (req.headers['x-api-key']) return json({ type: 'message', content: [{type:'text',text}], stop_reason:'end_turn' });
    if (req.headers['x-goog-api-key']) return json({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] });
    return json({ choices: [{ message: { content: text }, finish_reason: 'stop' }] });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    db.close();
    rmSync(cwd, {recursive:true, force:true, maxRetries:3});
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const service = (id: string, protocol: ApiProtocol = 'openai_compatible'): ModelService => ({
    id, name: id, provider: 'custom', protocol, baseUrl: 'http://127.0.0.1:' + addr.port + '/' + id + '/v1', apiKey: 'mock-' + id,
  });
  return { db, service, calls, cwd, signal: new AbortController().signal };
}

test('三种模型列表协议、分页、去重、声明与独立连通性测试', async t => {
  const { db, calls, service, signal } = await fixture(t);
  for (const protocol of ['openai_compatible', 'gemini_native', 'anthropic_native'] as const) {
    const draft = service(protocol, protocol);
    calls.length = 0;
    const items = await discoverModels(draft, signal);
    assert.deepEqual(items.map(row => row.id), protocol === 'openai_compatible' ? ['new','next'] : ['one','two']);
    if (protocol === 'openai_compatible') assert.deepEqual(items[0].declared,
      { text:true, images:true, video:false, tools:true, context:1024, inputPrice:2, outputPrice:3 });
    if (protocol === 'gemini_native') assert.equal(items[0].declared?.context, 128);
    const probe = await probeConnection({ service:draft }, items[0].id, '', signal);
    assert.equal(probe.status, 'passed', JSON.stringify(probe));
    assert.ok(calls.every(call => call.key.endsWith(draft.apiKey) && !call.url.includes(draft.apiKey)));
    assert.equal(calls.at(-1)?.body.tools, undefined);
  }
  assert.deepEqual(db.modelMeasurements(), []);
  await assert.rejects(discoverModels(service('broken'), signal), /JSON/);
  await assert.rejects(discoverModels(service('redirect'), signal), /307/);
  assert.ok(!calls.some(call => call.url === '/wrong'));
  for (const baseUrl of ['http://example.com', 'https://user@example.com', 'https://example.com/?x', 'https://{WorkspaceId}.example.com'])
    assert.throws(() => serviceConfig({ ...service('invalid'), baseUrl }));
});

test('批量绑定、独立密钥、服务轮换、执行与分类切换和实测数据', async t => {
  const { db, service, cwd, calls } = await fixture(t);
  const primary = service('busy');
  const backup = service('backup');
  const first = connectModels(db.getConfig(), BUILTIN_MODELS, { service: primary }, [{id:'one'}, {id:'two'}]);
  const id = first.ids.get('one')!;
  const second = connectModels(first.settings, BUILTIN_MODELS, {service:backup}, [{id:'deployment',bindTo:id}]);
  const third = connectModels(second.settings, BUILTIN_MODELS, {service:backup}, [{id:'deployment',bindTo:id}]);
  third.settings.modelLibrary.profiles[id] = { manual:{ specialties:['界面'], tools:false }, failover:true };
  db.saveConfig({ ...third.settings, routingModelId:id });
  const config = db.getConfig();
  assert.equal(config.customModels.length, 2);
  assert.equal(JSON.stringify(config).split('mock-busy').length, 2);
  assert.equal(config.modelRoutes?.[id]?.length, 2);
  assert.equal(config.routingModelId, id);
  assert.equal(config.modelLibrary?.profiles[id].manual?.tools, false);
  const model = db.resolveModelSpec(id);
  const options = { db, cwd, slotId:'executor_lead' as const, agyBridgeScriptPath:'', writable:false, allowShellCommands:false,
    allowMcpTools:false, binding:{ ...config.defaultRoleBindings.executor_lead, modelSpecId:id }, purposeTag:'test', systemPrompt:'test', userPrompt:'task' };
  const reply = await invokeRoleAgent(options);
  assert.equal(reply.requestCount, 2);
  assert.deepEqual(calls.map(call => [call.key,call.body.model]), [['Bearer mock-busy','one'],['Bearer mock-backup','deployment']]);
  assert.equal(db.modelMeasurements()[0].attempts, 2);
  assert.equal(db.modelMeasurements()[0].successes, 1);
  const routed = await selectWorkflow({instruction:'task', budget:10},'task',model,false,config.credentials,
    {routes:config.modelRoutes,library:config.modelLibrary});
  assert.equal(routed.calls,2);
  assert.equal(routed.decision.source,'model');
  config.modelLibrary!.profiles[id].failover = false;
  db.saveConfig({modelLibrary:config.modelLibrary});
  calls.length = 0;
  await assert.rejects(invokeRoleAgent(options),/429/);
  assert.equal(calls.length,1);
  const next = removeService(config, primary.id);
  next.modelLibrary!.services[0].apiKey = 'rotated';
  db.saveConfig(next);
  await invokeRoleAgent(options);
  assert.equal(calls.at(-1)!.key, 'Bearer rotated');
  db.saveConfig(removeService(next, backup.id));
  assert.throws(() => db.resolveModelSpec(id), /已移除/);
  assert.equal(db.getConfig().routingModelId,'');
});

test('本机禁止跨域回退，同名云端模型独立绑定，预设与 CLI 可共同使用', async t => {
  const { db, service, signal, calls } = await fixture(t);
  const draft = { ...service('local'), local:true, apiKey:'' };
  const name = BUILTIN_MODELS[0].apiModelId;
  const local = connectModels(db.getConfig(), BUILTIN_MODELS, {service:draft}, [{id:name}]);
  const id = local.ids.get(name)!;
  assert.ok(id.startsWith('local:'));
  assert.throws(() => connectModels(local.settings, BUILTIN_MODELS, {service:service('bad')}, [{id:name, bindTo:id}]));
  const cloud = connectModels(local.settings, BUILTIN_MODELS, {service:service('cloud')}, [{id:name}]);
  const builtin = cloud.ids.get(name)!;
  assert.equal(builtin, BUILTIN_MODELS[0].id);
  const { settings } = connectModels(cloud.settings, BUILTIN_MODELS, {driver:'gemini_cli'}, [{id:'alt',bindTo:builtin}]);
  const cfg = db.saveConfig(settings);
  const routes = resolveRoutes(db.resolveModelSpec(builtin), cfg.credentials, cfg.modelRoutes, cfg.modelLibrary);
  assert.deepEqual(routes.map(route => route.kind), ['api','cli']);
  assert.equal(routes[1].model.preferredCliDriver, 'gemini_cli');
  assert.equal(routes[1].model.cliModelId, 'alt');
  assert.ok(availableRouters(db.getAllModels(),cfg.credentials,cfg.modelRoutes,cfg.modelLibrary).some(item => item.id === id));
  assert.equal((await probeConnection({service:draft}, name, '', signal)).status,'passed');
  assert.equal(calls[0].key,'');
  assert.throws(() => db.saveConfig({ modelRoutes:{...cfg.modelRoutes, [id]:[{kind:'cli'}]} }));
});

test('预算按首选来源估计，手动价格覆盖声明，换地址后不沿用原声明', async t => {
  const {db,service} = await fixture(t);
  const declared = { inputPrice:1, outputPrice:2 };
  const draft = service('gateway');
  const {settings} = connectModels(db.getConfig(), BUILTIN_MODELS, { service:draft }, [
    {id:'fast',bindTo:'neon',declared}, {id:'slow',bindTo:'astra',declared},
  ]);
  const cost = () => modelBudget(SCENARIOS[0],'abcd',db.getAllModels(),db.getConfig());
  db.saveConfig(settings);
  assert.equal(cost().amount,2001/1e6);
  settings.modelLibrary.profiles.neon = {manual:{outputPrice:4}};
  db.saveConfig(settings);
  assert.equal(cost().amount,4001/1e6);
  db.saveConfig(saveService(settings,{...draft,baseUrl:service('other').baseUrl}));
  assert.equal(cost().priced,0);
  const other = db.getConfig().modelRoutes?.astra?.[0];
  assert.ok(other?.kind === 'service' && !other.declared);
});

test('Gemini CLI 使用独立目录和工具策略，通过标准输入发送任务', async t => {
  const {cwd,signal} = await fixture(t);
  const script = join(cwd,'client.cjs');
  writeFileSync(script, [
    'const fs = require("node:fs");',
    'const input = fs.readFileSync(0,"utf8");',
    'const policy = fs.readFileSync("policy.toml","utf8");',
    'if (!policy.includes("deny") || !input.includes("TRIO_OK") || !process.argv.includes("sample-v1")) process.exit(1);',
    'console.log(JSON.stringify({response:"TRIO_OK"}));',
  ].join('\n'));
  const win = process.platform === 'win32';
  writeFileSync(join(cwd,win ? 'gemini.cmd' : 'gemini'), win
    ? '@echo off\r\n"' + process.execPath + '" "' + script + '" %*\r\n'
    : '#!/bin/sh\nexec "' + process.execPath + '" "' + script + '" "$@"\n', {mode:0o755});
  const previous = process.env.PATH;
  process.env.PATH = cwd + delimiter + previous;
  t.after(() => {process.env.PATH = previous;});
  const probe = await probeConnection({driver:'gemini_cli'},'sample-v1','',signal);
  assert.equal(probe.status,'passed',probe.message);
  const invalid = await probeConnection({driver:'gemini_cli'},'invalid argument','',signal);
  assert.equal(invalid.status,'failed');
});
