import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HubDatabase } from '../electron/core/db.ts';
import { BUILTIN_MODELS, DEFAULT_CREDENTIALS, createDefaultRoleBindings, DEFAULT_AUTOMATION_SWITCHES } from '../electron/core/defaults.ts';
import { ControlPlaneOrchestrator } from '../electron/core/orchestrator.ts';
import { GitWorktreeManager } from '../electron/core/gitWorktree.ts';
import { routingEndpoint } from '../electron/core/routingModels.ts';
import { selectWorkflow } from '../electron/core/workflowRouter.ts';
import { modelWorkflow } from '../electron/core/workflowCatalog.ts';

const model = (id: string) => BUILTIN_MODELS.find(item => item.id === id)!;
const intent = { instruction: '对齐表三的指标', pinnedFiles: ['private.txt'], attachments: 2, fileCount: 93 };

test('模型选择的高风险流程在预算不足时仍保留完整复核', () => {
  for (const id of ['quick_edit', 'trio_full_rigor']) {
    const route = modelWorkflow(id, 'high', 4)!;
    assert.equal(route.label, '三方全审');
    assert.ok(route.warning);
    assert.equal(route.graph.nodes.find(node => node.kind === 'delivery_output')?.config.requireVerification, true);
  }
  assert.equal(modelWorkflow('quick_edit', 'normal', 4)?.label, '独立复核');
});

test('不同站点的自定义模型必须自带密钥，删除配置后清除路由', () => {
  const db = new HubDatabase(':memory:');
  try {
    assert.equal(db.getConfig().routingModelId, 'neon');
    db.saveConfig({ routingModelId: '' });
    assert.equal(db.getConfig().routingModelId, '');
    db.saveConfig({ routingModelId: 'neon' });
    assert.equal(db.getConfig().routingModelId, 'neon');
    const credentials = { ...DEFAULT_CREDENTIALS, openaiBaseUrl: 'https://one.example/v1', openaiApiKey: 'fixture' };
    const custom = { ...model('astra'), id: 'small', customBaseUrl: 'https://two.example/v1' };
    assert.equal(routingEndpoint(custom, credentials), undefined);
    assert.equal(routingEndpoint({ ...custom, customBaseUrl: 'http://two.example', customApiKey: 'fixture' }, credentials), undefined);
    assert.equal(routingEndpoint({ ...custom, id: 'local:small', customApiKey: 'fixture' }, credentials), undefined);
    assert.equal(db.saveConfig({ credentials, routingModelId: 'small', customModels: [custom] }).routingModelId, '');
    db.saveConfig({ routingModelId: 'small', customModels: [{ ...custom, customApiKey: 'independent' }] });
    assert.equal(db.getConfig().routingModelId, 'small');
    assert.equal(db.saveConfig({ customModels: [] }).routingModelId, '');
    assert.equal(db.saveConfig({ routingModelId: 'sol' }).routingModelId, 'astra');
    assert.equal(db.saveConfig({ credentials: { ...credentials, openaiApiKey: '' } }).routingModelId, 'astra');
  } finally {
    db.close();
  }
});

test('三种协议按服务商发送最少信息，保留预算、复核底线和规则回退', async context => {
  const requests: { url: string; headers: IncomingHttpHeaders; body: string }[] = [];
  let answer = JSON.stringify({ id: 'reproduce', risk: 'normal', confidence: 0.96 });
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const url = request.url!;
    requests.push({ url, headers: request.headers, body: Buffer.concat(chunks).toString() });
    if (answer === 'redirect') {
      response.writeHead(307, { Location: '/unexpected' });
      response.end();
      return;
    }
    const payload = url.endsWith('/messages') ? { content: [{ type: 'text', text: answer }] }
      : url.endsWith(':generateContent') ? { candidates: [{ content: { parts: [{ thought: true, text: 'omit' }, { text: answer }] } }] }
      : { choices: [{ message: { content: answer } }] };
    response.end(JSON.stringify(payload));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  context.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const credentials = { ...DEFAULT_CREDENTIALS, openaiBaseUrl: base + '/v1', openaiApiKey: 'astra-fixture',
    geminiBaseUrl: base + '/v1beta/', geminiApiKey: 'neon-fixture', anthropicBaseUrl: base + '/v1/',
    anthropicApiKey: 'fable-fixture', deepseekBaseUrl: base + '/v1', deepseekApiKey: 'deepseek-fixture' };
  for (const id of ['astra', 'neon', 'fable', 'deepseek']) {
    const selected = await selectWorkflow(intent, '遮蔽后的正文', model(id), false, credentials);
    assert.equal(selected.decision.source, 'model');
    assert.equal(selected.decision.cloud, true);
    assert.equal(selected.calls, 1);
    assert.equal(selected.graph.id, 'reproduce');
    const request = requests.at(-1)!;
    const body = JSON.parse(request.body);
    if (id === 'astra') assert.equal(body.model, 'gpt-6.3-astra');
    assert.doesNotMatch(request.body, /private\.txt|对齐表三|fixture|"tools"/);
    assert.equal(request.url, id === 'neon' ? `/v1beta/models/${model(id).apiModelId}:generateContent`
      : id === 'fable' ? '/v1/messages' : '/v1/chat/completions');
    if (id === 'neon') assert.equal(request.headers['x-goog-api-key'], 'neon-fixture');
    else if (id === 'fable') assert.equal(request.headers['x-api-key'], 'fable-fixture');
    else assert.equal(request.headers.authorization, `Bearer ${id}-fixture`);
    const task = id === 'neon' ? body.contents[0].parts[0].text : body.messages.at(-1).content;
    assert.deepEqual(JSON.parse(task), { task: '遮蔽后的正文', pinnedCount: 1, imageCount: 2, fileCount: 93 });
  }
  const astra = model('astra');
  assert.equal((await selectWorkflow(intent, '', astra, true, credentials)).calls, 0);
  assert.equal((await selectWorkflow({ ...intent, budget: 3 }, '', astra, false, credentials)).calls, 0);
  assert.equal((await selectWorkflow(intent, '', astra, false, { ...credentials, openaiApiKey: '' })).calls, 0);
  assert.equal(requests.length, 4);
  answer = JSON.stringify({ id: 'quick_edit', risk: 'high', confidence: 0.97 });
  const guarded = await selectWorkflow({ instruction: '重构支付权限' }, '重构支付权限', astra, false, credentials);
  assert.equal(guarded.decision.source, 'model');
  assert.equal(guarded.graph.nodes.find(node => node.kind === 'delivery_output')?.config.requireVerification, true);
  answer = JSON.stringify({ id: 'quick_edit', risk: 'low', confidence: 0.97 });
  const copy = '只纠正 README 的“支付权限”错别字';
  const light = await selectWorkflow({ instruction: copy, budget: 5 }, copy, model('neon'), false, credentials);
  assert.equal(light.decision.source, 'model');
  assert.equal(light.graph.id, 'quick_edit');
  for (answer of ['redirect', 'invalid', '{"id":"unknown","confidence":1}', '{"id":"reproduce","confidence":0.4}']) {
    const result = await selectWorkflow(intent, '', astra, false, credentials);
    assert.equal(result.decision.source, 'fallback');
    assert.equal(result.calls, 1);
  }
  assert.equal(requests.length, 10);
  const db = new HubDatabase(':memory:');
  context.after(() => db.close());
  answer = JSON.stringify({ id: 'reproduce', risk: 'normal', confidence: 0.96 });
  db.saveConfig({ credentials, modelRoutes: { neon: [{ kind: 'provider' }] } });
  // The checkout may be a detached tag. Keep routing and Git setup inside the test fixture.
  const root = mkdtempSync(join(tmpdir(), 'trio-routing-'));
  context.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const gitMgr = new GitWorktreeManager(join(root, 'worktrees'));
  context.mock.method(gitMgr, 'createRunSandbox', async () => { throw new Error('stop-before-execution'); });
  const orchestrator = new ControlPlaneOrchestrator({ db, gitMgr, agyBridgeScriptPath: '' });
  const params = { instruction: '对齐表三 token=private-value', repoPath: join(root, 'project'), topology: 'scheme_a' as const,
    roleBindings: createDefaultRoleBindings(), switches: DEFAULT_AUTOMATION_SWITCHES, autoRoute: { fileCount: 1 },
    acceptance: { criteria: '正确识别 密码：private-other', command: 'echo private-command' } };
  await assert.rejects(orchestrator.createAndStartRun(params), /stop-before-execution/);
  assert.equal(requests.length, 11);
  assert.match(requests.at(-1)!.url, /gemini-4-neon:generateContent/);
  assert.match(requests.at(-1)!.body, /正确识别/);
  assert.doesNotMatch(requests.at(-1)!.body, /private-/);
  await assert.rejects(orchestrator.createAndStartRun({ ...params, acceptance: { ...params.acceptance, privateCriteria: true } }), /stop-before-execution/);
  assert.doesNotMatch(requests.at(-1)!.body, /正确识别|private-/);
  await assert.rejects(orchestrator.createAndStartRun({ ...params, workflowGraph: guarded.graph }), /stop-before-execution/);
  await assert.rejects(orchestrator.createAndStartRun({ ...params, roleBindings: createDefaultRoleBindings('dry_run_sim') }), /stop-before-execution/);
  assert.equal(requests.length, 12);
});

test('分类 API 明确截断时拒绝残留 JSON，备用通道与离线规则均保持复核', async context => {
  const requests: string[] = [];
  const server = createServer(async (request, response) => {
    for await (const _ of request) { /* drain */ }
    const url = request.url!;
    requests.push(url);
    const partial = url.startsWith('/partial');
    const text = JSON.stringify({ id:'quick_edit',risk:partial ? 'low' : 'high',confidence:0.98 });
    const payload = url.endsWith('/messages')
      ? {stop_reason:partial ? 'max_tokens' : 'end_turn',content:[{type:'text',text}]}
      : url.endsWith(':generateContent')
        ? {candidates:[{finishReason:partial ? 'MAX_TOKENS' : 'STOP',content:{parts:[{text}]}}]}
        : {choices:[{finish_reason:partial ? 'length' : 'stop',message:{content:text}}]};
    response.end(JSON.stringify(payload));
  });
  await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
  context.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  const input = {instruction:'重构支付权限', budget:20};
  for (const id of ['astra','neon','fable']) {
    const protocol = model(id).preferredApiProtocol;
    const routes = ['partial','complete'].map(name => ({kind:'api' as const, protocol, baseUrl:base+'/'+name, apiKey:'fixture'}));
    const selected = await selectWorkflow(input,input.instruction,model(id),false,DEFAULT_CREDENTIALS,{routes:{[id]:routes}});
    assert.equal(selected.calls,2,id);
    assert.equal(selected.decision.source,'model');
    assert.equal(selected.graph.id,modelWorkflow('quick_edit','high',18)!.graph.id);
    const fallback = await selectWorkflow(input,input.instruction,model(id),false,DEFAULT_CREDENTIALS,{routes:{[id]:routes.slice(0,1)}});
    assert.equal(fallback.calls,1);
    assert.equal(fallback.decision.source,'fallback');
    assert.notEqual(fallback.graph.id,'quick_edit');
  }
  assert.equal(requests.length,9);
});
