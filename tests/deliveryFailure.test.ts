import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HubDatabase } from '../electron/core/db.ts';
import { createDefaultRoleBindings, DEFAULT_AUTOMATION_SWITCHES } from '../electron/core/defaults.ts';
import { invokeRoleAgent, type RoleTurnOptions } from '../electron/core/drivers/index.ts';
import { GitWorktreeManager } from '../electron/core/gitWorktree.ts';
import { ControlPlaneOrchestrator } from '../electron/core/orchestrator.ts';
import { makeWorkflowNode } from '../electron/core/workflowGraph.ts';

function temporary(context: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'trio-delivery-'));
  context.after(() => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(tmpdir()));
    assert.match(path.basename(root), /^trio-delivery-/);
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });
  return root;
}

function request(context: TestContext, responses: Response[], requests?: any[]): RoleTurnOptions {
  const db = new HubDatabase(':memory:');
  context.after(() => db.close());
  db.saveConfig({ modelRoutes: { fable: [{ kind: 'provider' }], astra: [{ kind: 'provider' }], neon: [{ kind: 'provider' }] },
    credentials: { ...db.getConfig().credentials, openaiApiKey: 'fixture',
    anthropicApiKey: 'fixture', geminiApiKey: 'fixture' } });
  context.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    requests?.push(JSON.parse(String(init.body)));
    const next = responses.shift();
    if (!next) throw new Error('unexpected request');
    return next;
  });
  return { db, agyBridgeScriptPath: '', slotId: 'backend_builder',
    binding: createDefaultRoleBindings('api_harness').backend_builder,
    purposeTag: 'single_direct_exec', cwd: process.cwd(), systemPrompt: 'test', userPrompt: 'fixture',
    writable: false, allowShellCommands: false, allowMcpTools: false };
}

test('带图请求的所有兼容重试保留图片，通道拒收时明确失败', async context => {
  const requests: any[] = [];
  const opts = request(context, Array.from({ length: 4 }, () => new Response(null, { status: 400 })), requests);
  opts.binding.modelSpecId = 'astra';
  opts.binding.thinkingLevel = 'high';
  const dataUrl = 'data:image/png;base64,dGVzdA==';
  opts.attachments = [{ id: '1', name: 'test.png', mimeType: 'image/png', dataUrl }];
  await assert.rejects(invokeRoleAgent(opts), /带图请求/);
  assert.equal(requests.length, 4);
  for (const req of requests) assert.equal(req.messages[1].content[1].image_url.url, dataUrl);
  assert.equal(requests.at(-1).stream, false);
  opts.attachments[0].dataUrl = '';
  await assert.rejects(invokeRoleAgent(opts), /图片附件/);
  assert.equal(requests.length, 4);
});

test('兼容性重试先检查预算，预算耗尽后不再发包', async context => {
  const requests: unknown[] = [];
  const opts = request(context, [new Response(null, { status: 400 }), new Response(null, { status: 400 })], requests);
  opts.binding.modelSpecId = 'astra';
  let count = 0;
  opts.onBeforeInvoke = () => {
    if (count === 2) throw new Error('limit reached');
    count++;
  };
  opts.onDeliveryFailure = async () => assert.fail('不应触发失败处理');
  await assert.rejects(invokeRoleAgent(opts), /limit reached/);
  assert.equal(count, 2);
  assert.equal(requests.length, 2);
});

test('failure defaults survive restart, stay project-local and reset to ask', context => {
  const root = temporary(context);
  const file = path.join(root, 'state.sqlite');
  const first = path.join(root, 'one');
  const second = path.join(root, 'two');
  const initial = new HubDatabase(file);
  try {
    assert.equal(initial.getFailurePolicy(first), 'ask');
    initial.setFailurePolicy(first, 'retry');
    initial.setFailurePolicy(second, 'pause');
  } finally { initial.close(); }
  const reopened = new HubDatabase(file);
  try {
    assert.equal(reopened.getFailurePolicy(first + path.sep), 'retry');
    if (process.platform === 'win32') assert.equal(reopened.getFailurePolicy(first.toUpperCase()), 'retry');
    assert.equal(reopened.getFailurePolicy(second), 'pause');
    assert.equal(reopened.getFailurePolicy(root), 'ask');
    assert.throws(() => reopened.setFailurePolicy('', 'auto'));
    assert.throws(() => reopened.setFailurePolicy(first, 'unknown' as never));
    reopened.setFailurePolicy(first, 'ask');
    assert.equal(reopened.getFailurePolicy(first), 'ask');
    assert.equal(reopened.getFailurePolicy(second), 'pause');
  } finally { reopened.close(); }
});

function stream(...events: unknown[]) {
  return new Response(events.map(event => 'data: ' + (typeof event === 'string' ? event : JSON.stringify(event)) + '\r\n\r\n').join(''),
    { headers: { 'Content-Type': 'text/event-stream' } });
}

test('三种协议的残缺流不能交付或调用工具，正常结束和带用量的结束帧可用', async context => {
  const text = { choices: [{ delta: { content: 'output' } }] };
  const call = (index: number, args: string) => ({ index, id: 'call' + index, function: { name: 'read_file', arguments: args } });
  const incomplete = { choices: [{ delta: { tool_calls: [call(0, '{}')] } }] };
  const bad = { choices: [{ delta: { tool_calls: [call(0, '{}'), call(1, '{')] } }] };
  const replies = [stream(text), stream(incomplete), stream(bad, '[DONE]'), stream(text, '{'),
    stream({ candidates: [{ content: { parts: [{ text: 'partial' }] } }] }),
    stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'partial' } }),
    stream(text, '[DONE]'), stream(text, { choices: [{ finish_reason: 'stop' }] }, { usage: { total_tokens: 17 } })];
  const opts = request(context, replies);
  let tools = 0;
  opts.onToolCall = () => tools++;
  for (const model of ['astra', 'astra', 'astra', 'astra', 'neon', 'fable']) {
    opts.binding.modelSpecId = model;
    await assert.rejects(invokeRoleAgent(opts), /未收到完整结果/);
  }
  assert.equal(tools, 0);
  opts.binding.modelSpecId = 'astra';
  assert.equal((await invokeRoleAgent(opts)).finalText, 'output');
  assert.equal((await invokeRoleAgent(opts)).usage?.totalTokens, 17);
  assert.equal(replies.length, 0);
});

test('工具回传失败、预算熔断和流提前结束都保留已报告用量，成功时不重复计入', async context => {
  const usage = { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 };
  const tool = () => Response.json({ usage, choices: [{ message: { tool_calls: [
    { id: 'read', function: { name: 'list_directory', arguments: '{"path":"."}' } },
  ] } }] });
  const done = () => Response.json({ usage, choices: [{ message: { content: 'done' } }] });
  const replies = [tool(), tool(), new Response(null, { status: 503 }), tool(),
    stream({ choices: [{ delta: { content: 'partial' } }], usage: { total_tokens: 20 } }, { usage }),
    tool(), tool(), done()];
  const opts = request(context, replies);
  opts.cwd = temporary(context);
  opts.binding.modelSpecId = 'astra';
  const totals: number[] = [];
  opts.onUsage = data => totals.push(data.totalTokens);
  await assert.rejects(invokeRoleAgent(opts), /503/);
  assert.deepEqual(totals, [60]);
  let granted = false;
  await assert.rejects(invokeRoleAgent({ ...opts, onBeforeInvoke: () => {
    if (granted) throw new Error('limit reached');
    granted = true;
  } }), /limit reached/);
  assert.deepEqual(totals, [60, 30]);
  await assert.rejects(invokeRoleAgent(opts), /提前结束/);
  assert.deepEqual(totals, [60, 30, 30]);
  const result = await invokeRoleAgent(opts);
  assert.equal(result.requestCount, 3);
  assert.equal(result.usage?.totalTokens, 90);
  assert.deepEqual(totals, [60, 30, 30, 90]);
});

test('quota waits for explicit auto before using the configured fallback, redacts provider text', async context => {
  const replies = [new Response('private-token-in-body', { status: 429 }),
    Response.json({ candidates: [{ content: { parts: [{ text: 'done' }] } }] })];
  const opts = request(context, replies);
  opts.binding.fallbackModelSpecId = 'neon';
  let calls = 0;
  opts.onBeforeInvoke = () => { calls++; };
  let approve!: () => void;
  const gate = new Promise<'auto'>(resolve => { approve = () => resolve('auto'); });
  opts.onDeliveryFailure = async failure => {
    assert.equal(failure.automatic, 'fallback');
    assert.match(failure.fallback!, /Neon/);
    assert.doesNotMatch(JSON.stringify(failure), /private-token/);
    return gate;
  };
  const pending = invokeRoleAgent(opts);
  await delay(30);
  assert.equal(calls, 1);
  assert.equal(replies.length, 1);
  approve();
  assert.equal((await pending).finalText, 'done');
  assert.equal(calls, 2);
});

test('truncated replies, empty text and malformed verdicts do not count as delivery', async context => {
  const replies = [Response.json({ choices: [{ message: { content: 'partial' }, finish_reason: 'length' }] }),
    Response.json({ stop_reason: 'max_tokens', content: [{ type: 'text', text: 'partial' }] }),
    Response.json({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'partial' }] } }] }),
    ...[' ', '{}', '{}', '{}', 'null', '{}', '{"passed":false}'].map(content => Response.json({ choices: [{ message: { content } }] }))];
  const opts = request(context, replies);
  let requests = 0;
  opts.onDeliveryFailure = async failure => {
    assert.equal(failure.automatic, 'retry');
    requests++;
    return 'pause';
  };
  for (const model of ['astra', 'fable', 'neon']) {
    opts.binding.modelSpecId = model;
    await assert.rejects(invokeRoleAgent(opts), /截断/);
  }
  opts.binding.modelSpecId = 'astra';
  await assert.rejects(invokeRoleAgent(opts), /空回复/);
  for (const purposeTag of ['stage1_plan', 'cross_review_carbon', 'final_audit_astra', 'sop_pre_destructive_audit', 'sop_post_audit_carbon']) {
    await assert.rejects(invokeRoleAgent({ ...opts, purposeTag }), /缺少有效结构/);
  }
  const rejected = await invokeRoleAgent({ ...opts, purposeTag: 'final_audit_astra' });
  assert.equal(rejected.finalText, '{"passed":false}');
  assert.equal(requests, 9);
});

test('终审文本与风险列表类型错误进入交付故障处理，可选字段缺省可正常交付', async context => {
  const cases = [
    { passed: true, residualRisks: 'none' },
    { passed: true, residualRisks: ['text', 12] },
    { passed: false, executiveSummary: { text: 'review' } },
    { passed: true, algorithmicComplexityVerdict: null },
    { passed: true, securityAndConcurrencyVerdict: {} },
    { approved: true, executiveSummary: [] },
  ];
  const opts = request(context, [...cases, { passed: true }].map(item =>
    Response.json({ choices: [{ message: { content: JSON.stringify(item) } }] })));
  opts.binding.modelSpecId = 'astra';
  let failures = 0;
  opts.onDeliveryFailure = async failure => {
    assert.equal(failure.automatic, 'retry');
    failures++;
    return 'pause';
  };
  for (const [index, item] of cases.entries()) {
    const purposeTag = 'approved' in item ? 'sop_post_audit_carbon' : index % 2 ? 'sop_post_audit_astra' : 'final_audit_astra';
    await assert.rejects(invokeRoleAgent({ ...opts, purposeTag }), /缺少有效结构/);
  }
  assert.equal(failures, cases.length);
  const valid = await invokeRoleAgent({ ...opts, purposeTag: 'final_audit_astra' });
  assert.equal(valid.finalText, '{"passed":true}');
});

test('budget and cancellation bypass the decision path, irreversible steps never auto-retry', async context => {
  const replies = [new Response('', { status: 503 })];
  const opts = request(context, replies);
  let prompts = 0;
  opts.onDeliveryFailure = async failure => {
    prompts++;
    assert.equal(failure.irreversible, true);
    assert.equal(failure.automatic, 'pause');
    return 'auto';
  };
  await assert.rejects(invokeRoleAgent({ ...opts, signal: AbortSignal.abort() }), /abort/i);
  await assert.rejects(invokeRoleAgent({ ...opts, onBeforeInvoke: () => { throw Error('budget'); } }), /budget/);
  assert.equal(prompts, 0);
  await assert.rejects(invokeRoleAgent({ ...opts, purposeTag: 'sop_execute_destructive' }), /503/);
  assert.equal(prompts, 1);
});

test('graph waits, remembers retry only for this repo, asks again then clears the stale decision on pause', async context => {
  const root = temporary(context);
  const db = new HubDatabase(':memory:');
  const gitMgr = new GitWorktreeManager(path.join(root, 'worktrees'));
  const controller = new ControlPlaneOrchestrator({ db, gitMgr, agyBridgeScriptPath: '' });
  const repoPath = path.join(root, 'repo');
  const start = (parallel = false) => controller.createAndStartRun({ repoPath, topology: 'scheme_a',
    instruction: '[SIM_PRIMARY_429] 演练暂停', roleBindings: createDefaultRoleBindings('dry_run_sim'),
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, enableAutoSopRouting: false },
    workflowGraph: { id: 'delivery', name: 'delivery', nodes: [makeWorkflowNode('task_input', 'task'),
      makeWorkflowNode('coder', 'worker'), makeWorkflowNode('delivery_output', 'done'),
      ...(parallel ? [makeWorkflowNode('coder', 'second', 0, 0, '另一模型', { modelSpecId: 'claude-opus-5-5' })] : [])],
    edges: [{ id: 'start', source: 'task', sourcePort: 'task', target: 'worker', targetPort: 'task' },
      { id: 'end', source: 'worker', sourcePort: 'workspace', target: 'done', targetPort: 'workspace' },
      ...(parallel ? [{ id: 'second-start', source: 'task', sourcePort: 'task', target: 'second', targetPort: 'task' },
        { id: 'second-end', source: 'second', sourcePort: 'workspace', target: 'done', targetPort: 'workspace' }] : [])] } });
  const wait = async (runId: string, waiting: boolean, count = 1) => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const run = db.getRun(runId)!;
      if (waiting ? run.deliveryFailures?.length === count : run.status === 'paused' && !controller.isBusyForUpdate()) return run;
      if (run.status === 'failed') throw Error(run.errorMessage);
      await delay(20);
    }
    throw Error(`Timed out: ${db.getRun(runId)?.status}`);
  };
  try {
    const run = await start();
    const first = await wait(run.id, true);
    assert.equal(first.agentCallCount, 1);
    const prompt = first.deliveryFailures![0];
    assert.equal(prompt.canRemember, true);
    controller.resolveDeliveryFailure(run.id, prompt.id, 'retry', true);
    const again = await wait(run.id, true);
    assert.equal(again.agentCallCount, 2);
    assert.equal(again.deliveryFailures![0].repeated, true);
    assert.equal(again.deliveryFailures![0].canRemember, false);
    controller.resolveDeliveryFailure(run.id, again.deliveryFailures![0].id, 'pause', false);
    assert.equal((await wait(run.id, false)).deliveryFailures, undefined);
    assert.equal(db.getFailurePolicy(repoPath), 'retry');
    const next = await start();
    const repeated = await wait(next.id, true);
    assert.equal(repeated.agentCallCount, 2);
    controller.pauseRun(next.id);
    await wait(next.id, false);
    assert.throws(() => controller.resolveDeliveryFailure(next.id, repeated.deliveryFailures![0].id, 'auto', false));
    db.setFailurePolicy(repoPath, 'pause');
    const paused = await wait((await start()).id, false);
    assert.equal(paused.agentCallCount, 1);
    assert.equal(paused.deliveryFailures, undefined);
    db.setFailurePolicy(repoPath, 'ask');
    const pair = await start(true);
    const both = await wait(pair.id, true, 2);
    const [left, right] = both.deliveryFailures!;
    assert.notEqual(left.id, right.id);
    controller.resolveDeliveryFailure(pair.id, left.id, 'retry', false);
    const pending = await wait(pair.id, true, 2);
    assert.ok(pending.deliveryFailures?.some(item => item.id === right.id));
    assert.ok(pending.deliveryFailures?.some(item => item.id !== left.id && item.repeated));
    controller.resolveDeliveryFailure(pair.id, right.id, 'pause', false);
    assert.equal((await wait(pair.id, false)).deliveryFailures, undefined);
    assert.equal(db.getFailurePolicy(repoPath), 'ask');
  } finally { db.close(); }
});

test('拒答、过滤和异常结束不能签发终审或执行工具，兼容正常结束及缺省标记', async context => {
  const text = '{"passed":true,"executiveSummary":"fixture"}';
  const replies: Response[] = [];
  const opts = request(context,replies);
  opts.purposeTag = 'final_audit_astra';
  let failures = 0;
  let calls = 0;
  opts.onToolCall = () => calls++;
  opts.onDeliveryFailure = async () => { failures++; return 'pause'; };
  const tool = {id:'check',index:0,type:'function',function:{name:'read_file',arguments:'{"path":"package.json"}'}};
  const open = {choices:[{delta:{content:text}}]};
  const gemini = {candidates:[{content:{parts:[{text}]}}]};
  const anthropic = {content:[{type:'text',text}]};
  const cases: [string,Response][] = [
    ['astra',stream(open,{choices:[{finish_reason:'content_filter'}]},'[DONE]')],
    ['astra',Response.json({choices:[{message:{content:text,refusal:'blocked'},finish_reason:'stop'}]})],
    ['astra',stream({choices:[{delta:{refusal:'blocked'}}]},open,'[DONE]')],
    ['astra',Response.json({choices:[{message:{content:text},finish_reason:'tool_calls'}]})],
    ['astra',stream({choices:[{delta:{tool_calls:[tool]}}]},{choices:[{finish_reason:'content_filter'}]})],
    ['neon',stream(gemini,{candidates:[{finishReason:'SAFETY'}]})],
    ['neon',Response.json({...gemini,promptFeedback:{blockReason:'SAFETY'}})],
    ['neon',Response.json({candidates:[{finishReason:'OTHER',content:{parts:[{text}]}}]})],
    ['neon',Response.json({candidates:[{finishReason:'MALFORMED_FUNCTION_CALL',content:{parts:[{functionCall:{name:'read_file',args:{path:'package.json'}}}]}}]})],
    ['fable',stream(anthropic,{type:'message_delta',delta:{stop_reason:'refusal'}},{type:'message_stop'})],
    ['fable',Response.json({...anthropic,stop_reason:'pause_turn'})],
    ['fable',Response.json({...anthropic,stop_reason:'tool_use'})],
    ['fable',Response.json({stop_reason:'refusal',content:[{type:'tool_use',name:'read_file',id:'abc',input:{path:'package.json'}}]})],
  ];
  for (const [model,response] of cases) {
    replies.push(response);
    opts.binding.modelSpecId = model;
    await assert.rejects(invokeRoleAgent(opts),/未收到完整结果/);
  }
  assert.equal(calls,0);
  assert.equal(failures,cases.length);
  for (const model of ['astra','neon','fable']) {
    opts.binding.modelSpecId = model;
    replies.push(model === 'astra' ? stream(open,{choices:[{finish_reason:'stop'}]}) :
      model === 'neon' ? Response.json(gemini) : Response.json({...anthropic,stop_reason:'stop_sequence'}));
    assert.equal((await invokeRoleAgent(opts)).finalText,text);
  }
  assert.equal(replies.length,0);
});
