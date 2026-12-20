import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeArchitecturePlan } from '../electron/core/architecturePlan.ts';
import { HubDatabase } from '../electron/core/db.ts';
import { BUILTIN_MODELS, createDefaultRoleBindings } from '../electron/core/defaults.ts';
import { resolveCliModelWithThinking } from '../electron/core/drivers/index.ts';
import { buildSingleDirectExecPrompts, buildStage1PlanRevisionPrompts } from '../electron/core/prompts.ts';
import { CATALOG, routeWorkflow } from '../electron/core/workflowCatalog.ts';
import { importShareableNode, importShareableWorkflow, makeWorkflowNode, WORKFLOW_TIER_CATALOG } from '../electron/core/workflowGraph.ts';

test('DeepSeek offers only Flash and V4 Pro with matching CLI and API model names', () => {
  const models = BUILTIN_MODELS.filter(model => model.vendor === 'deepseek');
  assert.deepEqual(models.map(model => model.id), ['deepseek', 'deepseek-v4-pro']);
  assert.equal(createDefaultRoleBindings().auto_chore.modelSpecId, 'deepseek');
  assert.equal(models[1].displayName, 'DeepSeek V4 Pro');
  assert.equal(models[1].defaultThinking, 'high');
  for (const model of models) {
    assert.equal(model.preferredCliDriver, 'dsh_cli');
    assert.equal(model.cliModelId, model.apiModelId);
  }
  assert.equal(models[1].apiModelId, 'deepseek-v4-pro');
});

test('only GPT-6.3 Astra is offered; CLI, API, default roles and legacy aliases agree', () => {
  const db = new HubDatabase(':memory:');
  try {
    const models = BUILTIN_MODELS.filter(model => model.vendor === 'openai');
    assert.deepEqual(models.map(model => model.id), ['astra']);
    assert.equal(resolveCliModelWithThinking(models[0].cliModelId, 'max', 'openai'), 'gpt-6.3-astra');
    for (const id of ['sol', 'terra', 'astra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra']) {
      assert.equal(db.resolveModelSpec(id).apiModelId, 'gpt-6.3-astra');
    }
    const defaults = createDefaultRoleBindings();
    assert.equal(defaults.backend_builder.modelSpecId, 'astra');
    assert.equal(defaults.auditor_algo_core.modelSpecId, 'astra');
    assert.equal(makeWorkflowNode('coder', 'new').config.modelSpecId, 'astra');
    for (const graph of CATALOG) {
      assert.doesNotMatch(JSON.stringify(graph), /\b(?:sol|terra)\b|gpt-6\.[12]/i);
    }
  } finally { db.close(); }
});

test('migrate saved bindings, imports and final audit without changing graph connections or custom choices', () => {
  const db = new HubDatabase(':memory:');
  try {
    const graph = structuredClone(WORKFLOW_TIER_CATALOG.tier2.fable[2]);
    const worker = graph.nodes.find(node => node.id === 'astra')!;
    worker.id = 'sol';
    worker.title = '我的后端';
    Object.assign(worker.config, { modelSpecId: 'sol', customModelOverride: 'gpt-6.2-sol', customPrompt: '仅改 server/' });
    for (const edge of graph.edges) {
      if (edge.source === 'astra') edge.source = 'sol';
      if (edge.target === 'astra') edge.target = 'sol';
    }
    graph.nodes.find(node => node.id === 'delivery')!.config.finalAuditorModelSpecId = 'terra';
    const bindings = createDefaultRoleBindings();
    Object.assign(bindings.backend_builder, { modelSpecId: 'terra', fallbackModelSpecId: 'sol', customModelOverride: 'my-deployment' });
    const local = makeWorkflowNode('coder', 'local', 0, 0, '本机', { modelSpecId: 'local:sol', customModelOverride: 'local-model' });
    db.saveConfig({ defaultRoleBindings: bindings, activeWorkflowGraph: graph, savedWorkflowGraphs: [graph], savedCustomNodes: [worker, local] });
    const saved = db.getConfig();
    assert.deepEqual(saved.defaultRoleBindings.backend_builder, { ...bindings.backend_builder, modelSpecId: 'astra', fallbackModelSpecId: 'astra' });
    assert.equal(saved.savedCustomNodes![1].config.modelSpecId, 'local:sol');
    assert.equal(saved.savedCustomNodes![1].config.customModelOverride, 'local-model');
    const shared = importShareableWorkflow(JSON.stringify({ format: 'trio.workflow.v1', graph })).graph;
    const single = importShareableNode(JSON.stringify({ format: 'trio.node.v1', node: worker })).node;
    assert.equal(single.config.modelSpecId, 'astra');
    assert.equal(single.config.customModelOverride, undefined);
    assert.equal(single.title, '我的后端');
    assert.equal(single.config.customPrompt, '仅改 server/');
    assert.deepEqual(saved.savedCustomNodes![0], single);
    for (const migrated of [shared, saved.activeWorkflowGraph!, saved.savedWorkflowGraphs![0]]) {
      assert.deepEqual(migrated.edges, graph.edges);
      assert.deepEqual(migrated.nodes.find(node => node.id === 'sol'), single);
      assert.equal(migrated.nodes.find(node => node.id === 'delivery')!.config.finalAuditorModelSpecId, 'astra');
    }
  } finally { db.close(); }
});

test('route by task, keep review independent of the main writer and honor budget and risk', () => {
  const route = (instruction: string, budget?: number) => routeWorkflow({ instruction, budget }).graph.nodes;
  const writers = (instruction: string, budget?: number) => route(instruction, budget).filter(node => node.kind === 'coder').map(node => node.config.modelSpecId);
  assert.deepEqual(writers('改 README 文案'), ['neon']);
  assert.deepEqual(writers('优化排序算法'), ['astra']);
  assert.deepEqual(writers('新增仪表盘页面'), ['claude-opus-5-5']);
  assert.deepEqual(writers('新增前后端接口'), ['astra', 'claude-opus-5-5']);
  assert.deepEqual(writers('新增前后端接口', 8), ['astra']);
  for (const request of ['新增前后端接口', '跨模块重构', '对全项目进行分阶段改造']) {
    const nodes = route(request);
    assert.equal(nodes.find(node => node.kind === 'commander')?.config.modelSpecId, 'carbon', request);
    assert.equal(nodes.find(node => node.id === 'arch')?.config.modelSpecId, 'neon', request);
  }
  for (const [request, reviewer] of [['新增搜索接口', 'fable'], ['开发前端界面', 'astra']]) {
    const graph = route(request);
    assert.deepEqual(graph.filter(node => node.kind === 'reviewer' && !node.id.startsWith('plan-')).map(node => node.config.modelSpecId), ['carbon', reviewer]);
    assert.equal(graph.find(node => node.kind === 'delivery_output')?.config.finalAuditorModelSpecId, reviewer);
  }
  const risk = routeWorkflow({ instruction: '实现支付界面及权限校验' });
  assert.equal(risk.label, '三方全审');
  assert.equal(risk.graph.nodes.find(node => node.kind === 'delivery_output')?.config.finalAuditorModelSpecId, 'fable');
});

test('Carbon coordinates multi-step work, Neon checks contracts and saved commanders keep their model', () => {
  assert.equal(makeWorkflowNode('commander', 'lead').config.modelSpecId, 'carbon');
  const coordinated = CATALOG.filter(graph => graph.nodes.some(node => node.kind === 'commander'));
  assert.ok(coordinated.some(graph => graph.id === 'fullstack'));
  assert.ok(coordinated.some(graph => graph.id === 'refactor'));
  assert.match(coordinated.find(graph => graph.id === 'fullstack')!.nodes.find(node => node.id === 'arch')!.config.customPrompt!, /失败重试/);
  for (const graph of coordinated) {
    const commander = graph.nodes.find(node => node.kind === 'commander')!;
    assert.equal(commander.config.modelSpecId, 'carbon', graph.id);
    assert.match(commander.title, /Carbon/);
    const review = graph.nodes.find(node => node.id === 'arch')!;
    assert.equal(review.config.modelSpecId, 'neon', graph.id);
    assert.match(review.config.customPrompt!, /独立对照/);
    assert.ok(graph.nodes.filter(node => node.kind === 'reviewer').every(node => node.config.modelSpecId !== 'carbon'));
  }
  const graph = structuredClone(coordinated[0]);
  const saved = graph.nodes.find(node => node.kind === 'commander')!;
  Object.assign(saved.config, { modelSpecId: 'neon', customPrompt: '只拆 UI' });
  const restored = importShareableWorkflow(JSON.stringify({ format: 'trio.workflow.v1', graph }));
  assert.deepEqual(restored.graph.nodes.find(node => node.id === saved.id), saved);
});

test('a single coder receives both task lists, including old saved plans', () => {
  for (const round of [{ generalTasks: ['布局'], backendTasks: ['排序'] }, { neonTasks: ['布局'], solBackendTasks: ['排序'] }]) {
    const plan = normalizeArchitecturePlan(JSON.stringify({ rounds: [round] }), '实现搜索');
    const params = { instruction: '实现搜索', plan, round: plan.rounds[0], targetSlot: 'backend_builder' } as const;
    const solo = buildSingleDirectExecPrompts(params).userPrompt;
    assert.match(solo, /布局/);
    assert.match(solo, /排序/);
    const parallel = buildSingleDirectExecPrompts({ ...params, includeAllTasks: false }).userPrompt;
    assert.match(parallel, /排序/);
    assert.doesNotMatch(parallel, /布局/);
  }
});

test('only actual reviewers are credited and quick edits do not invent extra work', () => {
  const instruction = '调整按钮文案';
  const plan = normalizeArchitecturePlan('', instruction);
  const direct = buildSingleDirectExecPrompts({ instruction, plan, round: plan.rounds[0], targetSlot: 'executor_lead' });
  assert.doesNotMatch(direct.userPrompt, /后端服务|前端与通用胶水模块/);
  const revision = buildStage1PlanRevisionPrompts({ instruction, plan, findings: [], astraSummary: '', claudeSummary: '',
    workflowReports: [{ workflowNodeTitle: 'Fable 方案审', modelDisplayName: 'Claude Fable', summary: '补全契约' }] });
  assert.match(revision.userPrompt, /Fable 方案审：补全契约/);
  assert.doesNotMatch(revision.userPrompt, /Astra|solBackendTasks|neonTasks/);
});
