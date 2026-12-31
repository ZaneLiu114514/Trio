import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HubDatabase } from '../electron/core/db.ts';
import { renderDeliveryViews } from './deliveryViews.ts';
import { GitWorktreeManager, runGit } from '../electron/core/gitWorktree.ts';
import { runAcceptanceCheck } from '../electron/core/deliveryEvidence.ts';
import { ControlPlaneOrchestrator } from '../electron/core/orchestrator.ts';
import type { RunStatus, TaskRun } from '../electron/core/types.ts';
import { createDefaultRoleBindings, DEFAULT_AUTOMATION_SWITCHES } from '../electron/core/defaults.ts';
import { SCENARIOS, allCodeGatesPassed, canLearnWorkflowSop } from '../electron/core/workflowCatalog.ts';
import { BUILTIN_WORKFLOW_TEMPLATES, WORKFLOW_TIER_CATALOG, makeWorkflowNode, MAX_HUMAN_REPLY,
  exportShareableNode, importShareableNode, exportShareableWorkflow, importShareableWorkflow } from '../electron/core/workflowGraph.ts';
import { assertRunnableWorkflow, executeWorkflowGraphRun, workflowConflictTurns } from '../electron/core/graphEngine.ts';
import { matchWorkflowSop, sopProjectKey } from '../electron/core/sopEngine.ts';

async function initTestRepository(directory: string) {
  await runGit(['init', '-b', 'main'], directory);
  await runGit(['config', '--local', 'user.name', 'Trio Test'], directory);
  await runGit(['config', '--local', 'user.email', 'trio@example.invalid'], directory);
  await runGit(['config', '--local', 'commit.gpgSign', 'false'], directory);
}

function setup(context: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-experience-'));
  const db = new HubDatabase(':memory:');
  const gitMgr = new GitWorktreeManager(path.join(root, 'worktrees'), async dir => dir.startsWith(root + path.sep));
  const app = new ControlPlaneOrchestrator({ db, gitMgr, agyBridgeScriptPath: '' });
  context.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  async function wait(id: string, status: RunStatus) {
    for (let index = 0; index < 800; index++) {
      await delay(100);
      const run = db.getRun(id)!;
      if (run.status === status && !app.isBusyForUpdate()) return run;
      if (['failed', 'paused', 'waiting_human_input', 'waiting_human_arbitration', 'waiting_plan_approval'].includes(run.status) && run.status !== status)
        throw new Error(JSON.stringify([run.status, run.statusMessage, run.errorMessage, run.nodeStates]));
    }
    throw new Error(JSON.stringify([db.getRun(id)?.status, db.getRun(id)?.statusMessage]));
  }
  return { db, gitMgr, app, wait, root };
}

function humanWorkflow() {
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  graph.nodes.push(makeWorkflowNode('human_input', 'question', 0, 0, '设计确认', { humanPrompt: '按钮用什么颜色？' }),
    makeWorkflowNode('human_input', 'review', 0, 0, '检查改动', { requireHumanReply: false }));
  graph.edges = [
    { id: 'a', source: 'task', sourcePort: 'task', target: 'question', targetPort: 'task' },
    { id: 'b', source: 'question', sourcePort: 'task', target: 'coder', targetPort: 'task' },
    { id: 'c', source: 'coder', sourcePort: 'workspace', target: 'review', targetPort: 'workspace' },
    { id: 'd', source: 'review', sourcePort: 'workspace', target: 'delivery', targetPort: 'workspace' },
  ];
  return graph;
}

test('人类节点在分享码和分享包中只保存问题与配置，不能凭空转发工作区', () => {
  const graph = humanWorkflow();
  const node = graph.nodes.find(n => n.id === 'question')!;
  Object.assign(node.config, { humanReply: 'only-in-run', modelSpecId: 'astra', postVerifyCommands: ['echo ignored'] });
  const single = exportShareableNode(node);
  const bundle = exportShareableWorkflow(graph);
  for (const raw of [single.json, single.shareCode]) {
    const copy = importShareableNode(raw).node;
    assert.deepEqual(copy.config, { humanPrompt: '按钮用什么颜色？', requireHumanReply: true });
  }
  for (const raw of [bundle.json, bundle.shareCode]) {
    const copy = importShareableWorkflow(raw).graph;
    assert.equal(copy.nodes.find(n => n.id === 'review')!.config.requireHumanReply, false);
    assertRunnableWorkflow(copy);
    assert.doesNotMatch(JSON.stringify(copy), /only-in-run|echo ignored/);
  }
  graph.edges[3].source = 'question';
  assert.throws(() => assertRunnableWorkflow(graph), /同类型输入/);
});

test('人类节点等待、重启、输入校验、重复点击、工作区确认及重跑互相隔离', async context => {
  const { app, root, db, gitMgr, wait } = setup(context);
  const graph = humanWorkflow();
  graph.nodes.find(n => n.id === 'coder')!.config.userPromptTemplate = '任务 {{task}}';
  const { id } = await app.createAndStartRun({ repoPath: path.join(root, 'human'), instruction: '修改按钮', topology: 'scheme_a',
    roleBindings: createDefaultRoleBindings('dry_run_sim'), workflowGraph: graph,
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false } });
  const first = await wait(id, 'waiting_human_input');
  const question = first.workflowRuntime!.waiting!;
  assert.ok(question.kind === 'human' && question.nodeId === 'question');
  assert.equal(first.nodeStates?.question.status, 'waiting');
  assert.equal(first.agentCallCount ?? 0, 0);
  const resumed = new ControlPlaneOrchestrator({ db, gitMgr, agyBridgeScriptPath: '' });
  assert.equal(resumed.recoverInterruptedRunsOnStartup().recoveredCount, 0);
  const prompts: string[] = [];
  context.mock.method(resumed as any, 'invokeRunAgent', async (_: string, opts: { cwd: string; userPrompt: string }) => {
    prompts.push(opts.userPrompt);
    fs.writeFileSync(path.join(opts.cwd, 'color.txt'), 'color' + prompts.length);
    return { finalText: 'updated color' };
  });
  await resumed.resolveHumanArbitration(id, 'force_pass_round');
  await resumed.approvePlanAndContinue(id);
  await resumed.resumeRun(id);
  await assert.rejects(resumed.sendRunMessage(id, { prompt: 'unrelated', mode: 'steer' }), /人类节点/);
  await assert.rejects(resumed.submitHumanInput(id, question.requestId, '  '), /填写回复/);
  await assert.rejects(resumed.submitHumanInput(id, question.requestId, 'x'.repeat(MAX_HUMAN_REPLY + 1)), /最多/);
  assert.equal(db.getRun(id)!.status, 'waiting_human_input');
  const submit = resumed.submitHumanInput(id, question.requestId, '海蓝色');
  await assert.rejects(resumed.submitHumanInput(id, question.requestId, '红色'), /过期/);
  await submit;
  const second = await wait(id, 'waiting_human_input');
  const review = second.workflowRuntime!.waiting!;
  assert.ok(review.kind === 'human' && review.nodeId === 'review');
  assert.notEqual(review.requestId, question.requestId);
  await assert.rejects(resumed.submitHumanInput(id, question.requestId, '红色'), /过期/);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /修改按钮.*海蓝色/s);
  assert.deepEqual(second.rounds[0].changedFiles, ['color.txt']);
  assert.equal(second.nodeStates?.question.summary, '海蓝色');
  assert.doesNotMatch(exportShareableWorkflow(second.workflowGraph!).json, /海蓝色/);
  await resumed.submitHumanInput(id, review.requestId, '');
  const done = await wait(id, 'ready_to_merge');
  assert.equal(done.nodeStates?.review.status, 'passed');
  assert.equal(done.nodeStates?.review.calls, undefined);
  assert.equal(done.followUps?.length ?? 0, 0);
  assert.equal(canLearnWorkflowSop(done), false);
  await resumed.rerunWorkflowNode(id, 'coder');
  const again = (await wait(id, 'waiting_human_input')).workflowRuntime!.waiting!;
  assert.ok(again.kind === 'human' && again.nodeId === 'review');
  assert.notEqual(again.requestId, review.requestId);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /海蓝色/);
});

test('人类节点保留规划和指挥派单，每次重新派单都单独等待，回复按分支传递并脱敏', async context => {
  const { app, root, wait, db } = setup(context);
  const graph = humanWorkflow();
  graph.nodes = graph.nodes.filter(n => n.id !== 'review');
  graph.nodes.push(makeWorkflowNode('planner', 'planner'),
    makeWorkflowNode('human_input', 'plan-check', 0, 0, '核对方案'),
    makeWorkflowNode('commander', 'lead'),
    makeWorkflowNode('human_input', 'dispatch'),
    makeWorkflowNode('coder', 'other'));
  const wire = (source: string, target: string, port: string) =>
    ({ id: source + '-' + target, source, sourcePort: port, target, targetPort: port });
  graph.edges = [wire('task', 'question', 'task'), wire('question', 'planner', 'task'),
    wire('planner', 'plan-check', 'plan'), wire('plan-check', 'lead', 'plan'),
    wire('lead', 'dispatch', 'directive'), wire('dispatch', 'coder', 'directive'),
    wire('task', 'other', 'task'), wire('other', 'delivery', 'workspace'), wire('coder', 'delivery', 'workspace')];
  const calls: string[] = [];
  let step = 0;
  context.mock.method(app as any, 'invokeRunAgent', async (_: string, opts: { purposeTag: string; userPrompt: string; cwd: string }) => {
    calls.push(opts.userPrompt);
    if (opts.purposeTag === 'stage1_plan') {
      assert.match(opts.userPrompt, /cyan/);
      return { finalText: '{"summary":"layout","rounds":[{"objective":"style"}]}' };
    }
    if (opts.purposeTag === 'scheme_b_neon_commander') {
      assert.match(opts.userPrompt, /use-css/);
      if (++step === 3) return { finalText: '{"action":"approve_round"}' };
      return { finalText: JSON.stringify({ directive: 'generic', directives: { coder: 'specific-' + step } }) };
    }
    if (opts.purposeTag === 'single_direct_exec') {
      assert.doesNotMatch(opts.userPrompt, /cyan|use-css|step-/);
      fs.writeFileSync(path.join(opts.cwd, 'other.txt'), 'other');
      return { finalText: 'other done' };
    }
    assert.equal(opts.purposeTag, 'scheme_b_worker');
    assert.ok(opts.userPrompt.includes('specific-' + step));
    assert.equal(opts.userPrompt.split('step-' + step).length, 2);
    if (step === 2) assert.doesNotMatch(opts.userPrompt, /step-1/);
    fs.writeFileSync(path.join(opts.cwd, 'style.txt'), 'update ' + step);
    return { finalText: 'worker done ' + step };
  });
  const { id } = await app.createAndStartRun({ repoPath: path.join(root, 'dispatch'), instruction: 'update button', topology: 'scheme_a',
    roleBindings: createDefaultRoleBindings('dry_run_sim'), workflowGraph: graph,
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false } });
  for (const [nodeId, response] of [['question', 'cyan token=fixture_hidden'], ['plan-check', 'use-css'],
    ['dispatch', 'step-1'], ['dispatch', 'step-2']]) {
    const row = await wait(id, 'waiting_human_input');
    const request = row.workflowRuntime!.waiting!;
    assert.ok(request.kind === 'human' && request.nodeId === nodeId);
    if (nodeId === 'plan-check') assert.equal(row.plan?.summary, 'layout');
    await app.submitHumanInput(id, request.requestId, response);
  }
  const done = await wait(id, 'ready_to_merge');
  assert.equal(done.nodeStates?.dispatch.attempt, 2);
  assert.equal(done.nodeStates?.planner.calls, 1);
  assert.equal(done.rounds[0].commanderDispatches?.[1].approvedByCommander, true);
  assert.match(done.rounds[0].commanderDispatches![1].solSummary, /worker done 2/);
  assert.doesNotMatch(JSON.stringify([calls, done, db.listEvents(id, 100)]), /fixture_hidden/);
});

test('能力档案分开记录编码后置编译与下游测试的命令结果', async context => {
  const { app, root, db, wait } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  graph.nodes.find(node => node.kind === 'coder')!.config.postVerifyCommands = ['echo build'];
  graph.nodes.push(makeWorkflowNode('shell_verify','verify',0,0,'校验',{commands:['echo test && exit 1'],usePlanVerificationCommands:false}));
  graph.edges.find(edge => edge.source === 'coder')!.target = 'verify';
  graph.edges.push({id:'verify-output',source:'verify',sourcePort:'workspace',target:'delivery',targetPort:'workspace'});
  context.mock.method(app as any, 'invokeRunAgent', async (_id:string,opts:{cwd:string}) => {
    fs.writeFileSync(path.join(opts.cwd,'example.txt'),'sample');
    return {finalText:'已修改', observedModelId:'neon'};
  });
  const {id} = await app.createAndStartRun({repoPath:path.join(root,'measured'),instruction:'修改文件',topology:'scheme_a',
    roleBindings:createDefaultRoleBindings(), workflowGraph:graph, switches:{...DEFAULT_AUTOMATION_SWITCHES,autoMergeOnPass:false}});
  await wait(id,'waiting_human_arbitration');
  const rows = db.modelMeasurements().filter(row => row.modelId === 'neon');
  assert.equal(rows.find(row => row.purpose === '编译验证')?.successes,1);
  assert.equal(rows.find(row => row.purpose === '测试验证')?.successes,0);
  assert.ok(rows.every(row => row.requests === 0));
});

test('人类节点旁路保持原任务，确认不会豁免失败的终端校验', async context => {
  const { app, root, wait, db } = setup(context);
  const graph = humanWorkflow();
  graph.nodes.find(n => n.id === 'question')!.bypassed = true;
  graph.nodes.push(makeWorkflowNode('shell_verify', 'check', 0, 0, '校验', { commands: ['exit 1'], usePlanVerificationCommands: false }));
  graph.edges[2].target = 'check';
  graph.edges.push({ id: 'check-review', source: 'check', sourcePort: 'workspace', target: 'review', targetPort: 'workspace' });
  const { id } = await app.createAndStartRun({ repoPath: path.join(root, 'verify'), instruction: '修改按钮', topology: 'scheme_a',
    roleBindings: createDefaultRoleBindings('dry_run_sim'), workflowGraph: graph,
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: true } });
  const pending = await wait(id, 'waiting_human_input');
  const request = pending.workflowRuntime!.waiting!;
  assert.ok(request.kind === 'human' && request.nodeId === 'review');
  assert.equal(pending.nodeStates?.question.status, 'bypassed');
  assert.deepEqual(db.modelMeasurements(),[]);
  assert.equal(pending.workflowRuntime!.outputs.question.task, '修改按钮');
  await app.submitHumanInput(id, request.requestId, '');
  const failed = await wait(id, 'waiting_human_arbitration');
  assert.equal(failed.workflowRuntime!.waiting?.kind, 'verify');
  assert.equal(failed.rounds[0].verificationStatus, 'failed');
  assert.equal(failed.mergedCommitSha, undefined);
});

async function quickTask(context: TestContext, seed?: (repo: string) => void) {
  const tools = setup(context);
  const repoPath = path.join(tools.root, 'source');
  fs.mkdirSync(repoPath);
  seed?.(repoPath);
  const task = await tools.app.createAndStartRun({
    repoPath, instruction: '修改按钮颜色', topology: 'scheme_a',
    roleBindings: createDefaultRoleBindings('dry_run_sim'),
    workflowGraph: structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!),
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false, requirePlanApproval: false },
  });
  const run = await tools.wait(task.id, 'ready_to_merge');
  return { ...tools, repoPath, run };
}

test('清理只回收已完成且干净的工作树，保留超过 500 条的待合并记录', async context => {
  const { db, app, run, repoPath, gitMgr } = await quickTask(context);
  const file = path.join(run.worktreePath, 'pending.txt');
  fs.writeFileSync(file, 'pending');
  const dirty = await gitMgr.createRunSandbox(repoPath, 'dirty-task');
  const clean = await gitMgr.createRunSandbox(repoPath, 'clean-task');
  fs.writeFileSync(path.join(dirty.worktreePath, 'keep.txt'), 'pending');
  for (let n = 0; n < 500; n++) {
    db.upsertRun({ ...run, id: 'later-' + n, createdAt: new Date(Date.now() + n + 1000).toISOString(),
      status: 'completed_merged' });
  }
  for (const [id, tree] of [['dirty-task', dirty], ['clean-task', clean]] as const)
    db.upsertRun({ ...run, ...tree, id, status: 'completed_merged' });
  const result = await app.cleanupFinishedWorktrees();
  assert.equal(result.removedCount, 1);
  assert.equal(result.skippedCount, 1);
  assert.ok(!fs.existsSync(clean.worktreePath));
  assert.equal(fs.readFileSync(path.join(dirty.worktreePath, 'keep.txt'), 'utf8'), 'pending');
  assert.equal(fs.readFileSync(file, 'utf8'), 'pending');
});

test('检查点重跑保护切换后的分支、未提交文件和任务之外的提交', async context => {
  const { app, run, gitMgr, repoPath } = await quickTask(context, repo =>
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'original'));
  const git = (...args: string[]) => runGit(args, run.worktreePath);
  const replay = () => app.rerunFromCheckpoint(run.id, 'baseline');
  const staged = path.join(run.worktreePath, 'tracked.txt');
  const draft = path.join(run.worktreePath, 'draft.txt');
  await git('switch', '-c', 'manual-work');
  fs.writeFileSync(staged, 'other branch');
  const manual = await gitMgr.commitAll(run.worktreePath, 'test(git): 保存其他分支上的修改');
  await assert.rejects(replay, /仓库或分支不一致/);
  assert.equal(await git('rev-parse', 'HEAD'), manual);
  await git('switch', run.integrationBranch);
  fs.writeFileSync(staged, 'local edit');
  fs.writeFileSync(draft, 'draft');
  await assert.rejects(replay, /未提交/);
  assert.equal(fs.readFileSync(staged, 'utf8'), 'local edit');
  assert.equal(fs.readFileSync(draft, 'utf8'), 'draft');
  const tip = await gitMgr.commitAll(run.worktreePath, 'test(git): 记录提交后的手工改动');
  await assert.rejects(replay, /提交.*变化/);
  assert.equal(await git('rev-parse', 'HEAD'), tip);
  assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), run.baselineSha);
});

test('合并后再追问的基线检查点指向最新主线，重跑保留先前分支', async context => {
  const { app, run, repoPath, gitMgr, wait } = await quickTask(context);
  await app.mergeRunToMainRepo(run.id);
  fs.writeFileSync(path.join(repoPath, 'independent.txt'), 'independent');
  const tip = await gitMgr.commitAll(repoPath, 'test(git): 保存主线后续工作');
  await app.submitFollowUp(run.id, { prompt: '补充标题' });
  const next = await wait(run.id, 'ready_to_merge');
  assert.equal(next.checkpoints[0].gitSha, tip);
  assert.equal(next.checkpoints.filter(cp => cp.stageKey === 'baseline').length, 1);
  await app.rerunFromCheckpoint(run.id, 'baseline');
  // The simulator writes the same original file already merged into this baseline.
  const repeated = await wait(run.id, 'completed_merged');
  assert.deepEqual(repeated.finalChangedFiles, []);
  assert.equal(repeated.baselineSha, tip);
  assert.equal(fs.readFileSync(path.join(repeated.worktreePath, 'independent.txt'), 'utf8'), 'independent');
  assert.equal(await runGit(['rev-parse', next.integrationBranch], repoPath), next.finalDiffSha);
  assert.notEqual(repeated.integrationBranch, next.integrationBranch);
});

test('清理和已合并追问保留被忽略的本地文件，新工作树仍能追问和清理', async context => {
  const { app, run, wait } = await quickTask(context);
  await app.mergeRunToMainRepo(run.id);
  const local = path.join(run.worktreePath, '.env');
  fs.writeFileSync(local, 'SAMPLE_ONLY=fixture');
  assert.equal(await runGit(['status', '--porcelain'], run.worktreePath), '');
  const clean = await app.cleanupFinishedWorktrees();
  assert.equal(clean.removedCount, 0);
  assert.equal(clean.skippedCount, 1);
  await app.submitFollowUp(run.id, { prompt: '补充标题' });
  const next = await wait(run.id, 'ready_to_merge');
  assert.notEqual(next.worktreePath, run.worktreePath);
  assert.equal(fs.readFileSync(local, 'utf8'), 'SAMPLE_ONLY=fixture');
  assert.ok(!fs.existsSync(path.join(next.worktreePath, '.env')));
  await app.submitFollowUp(run.id, { prompt: '补充说明' });
  assert.equal((await wait(run.id, 'ready_to_merge')).worktreePath, next.worktreePath);
  await app.mergeRunToMainRepo(run.id);
  assert.equal((await app.cleanupFinishedWorktrees()).removedCount, 1);
  assert.equal(fs.readFileSync(local, 'utf8'), 'SAMPLE_ONLY=fixture');
});

test('串联门禁前一项人工放行后不能自动合并、复用或提炼 SOP', async context => {
  const { app, db, root, wait } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  graph.edges = graph.edges.filter(edge => edge.target !== 'delivery');
  const link = (source: string, target: string, sourcePort = 'workspace', targetPort = sourcePort) =>
    graph.edges.push({ id: 'e' + graph.edges.length, source, target, sourcePort, targetPort });
  graph.nodes.push(makeWorkflowNode('shell_verify', 'verify', 0, 0, 'verify',
    { commands: ['git rev-parse HEAD'], usePlanVerificationCommands: false }));
  link('coder', 'verify');
  for (const [review, gate, source] of [['r1', 'gate1', 'verify'], ['r2', 'gate2', 'gate1']]) {
    graph.nodes.push(makeWorkflowNode('reviewer', review, 0, 0, review,
      { auditFocus: review === 'r1' ? 'architecture' : 'algorithm' }),
      makeWorkflowNode('code_consensus_gate', gate, 0, 0, gate, { maxReworkLoops: 1 }));
    link(source, review);
    link(source, gate);
    link(review, gate, 'verdict', 'verdicts');
  }
  link('gate2', 'delivery');
  graph.nodes.find(n => n.id === 'delivery')!.config.autoMergeOnPass = true;
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { purposeTag: string; cwd: string }) => {
    if (opts.purposeTag.startsWith('cross_review')) {
      const approved = opts.purposeTag.includes('astra');
      return { finalText: JSON.stringify({ approved, summary: 'review', findings: approved ? [] :
        [{ severity: 'blocker', file: 'sample.txt', detail: 'revise', suggestedFix: 'revise' }] }) };
    }
    fs.writeFileSync(path.join(opts.cwd, 'sample.txt'), 'sample');
    return { finalText: 'done' };
  });
  const repoPath = path.join(root, 'gates');
  const { id } = await app.createAndStartRun({ repoPath, instruction: 'modify code', topology: 'scheme_a',
    roleBindings: createDefaultRoleBindings('dry_run_sim'), workflowGraph: graph,
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: true, requirePlanApproval: false, enableAutoSopRouting: false },
    acceptance: { criteria: '', command: 'git rev-parse HEAD', compareBaseline: false } });
  assert.equal((await wait(id, 'waiting_human_arbitration')).workflowRuntime?.waiting?.nodeId, 'gate1');
  await app.resolveHumanArbitration(id, 'force_pass_round');
  const row = await wait(id, 'ready_to_merge');
  assert.equal(row.nodeStates?.gate1.status, 'waived');
  assert.equal(row.nodeStates?.gate2.status, 'passed');
  assert.equal(row.deliveryEvidence?.commandStatus, 'passed');
  assert.equal(fs.existsSync(path.join(repoPath, 'sample.txt')), false);
  assert.equal(row.workflowRuntime?.cache, undefined);
  assert.equal(canLearnWorkflowSop(row), false);
  assert.match((await app.exportPrBundle(id)).prMarkdown, /BLOCKED \(human override\)/);
  const history = db.getRun(id)!.rounds[0];
  assert.ok(history.crossReviews.some(review => review.workflowGateId === 'gate1' && review.waived));
  for (const review of history.crossReviews) delete review.waived;
  assert.equal(allCodeGatesPassed(history), false);
  history.crossReviews.push({ ...history.crossReviews[0], gatePassed: true });
  assert.equal(allCodeGatesPassed(history), true);
});

test('暂停后发送消息先完成原计划再追加一轮，未完成的旧记录不能合并', async context => {
  const { app, db, root, wait } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  graph.nodes.push(makeWorkflowNode('planner', 'planner'));
  graph.edges[0].target = 'planner';
  graph.edges.push({ id: 'plan-coder', source: 'planner', target: 'coder', sourcePort: 'plan', targetPort: 'plan' });
  let paused = false;
  const coded: number[] = [];
  context.mock.method(app as any, 'invokeRunAgent', async (id: string, opts: { purposeTag: string; cwd: string }) => {
    if (opts.purposeTag === 'stage1_plan') return { finalText: JSON.stringify({ rounds: [
      { title: 'FIRST', objective: 'one' }, { title: 'SECOND', objective: 'two' }] }) };
    if (!paused) {
      paused = true;
      app.pauseRun(id);
      throw new DOMException('pause', 'AbortError');
    }
    const n = db.getRun(id)!.currentRoundIndex + 1;
    coded.push(n);
    fs.writeFileSync(path.join(opts.cwd, 'action-' + n + '.txt'), 'done');
    return { finalText: 'done' };
  });
  const repoPath = path.join(root, 'interruption');
  const { id } = await app.createAndStartRun({ repoPath, instruction: 'do both steps', topology: 'scheme_a',
    roleBindings: createDefaultRoleBindings('dry_run_sim'), workflowGraph: graph,
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false, requirePlanApproval: false, enableAutoSopRouting: false } });
  const initial = await wait(id, 'paused');
  assert.deepEqual(initial.rounds.map(r => r.status), ['executing', 'pending']);
  await app.sendRunMessage(id, { prompt: 'additional notes', mode: 'queue' });
  const ready = await wait(id, 'ready_to_merge');
  assert.deepEqual(coded, [1, 2, 3]);
  assert.deepEqual(ready.rounds.map(r => r.status), ['passed', 'passed', 'passed']);
  assert.deepEqual(ready.pendingQueue, []);
  const stale = structuredClone(ready);
  stale.rounds[0].status = 'pending';
  db.upsertRun(stale);
  await assert.rejects(app.mergeRunToMainRepo(id), /未完成/);
  db.upsertRun(ready);
  await app.mergeRunToMainRepo(id);
  assert.deepEqual(fs.readdirSync(repoPath).filter(n => n.startsWith('action-')).sort(),
    ['action-1.txt', 'action-2.txt', 'action-3.txt']);
});

test('验收等待期间更改文件后重审新提交，不能沿用旧签发或豁免', async context => {
  const { app, root, wait } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  Object.assign(graph.nodes.find(n => n.id === 'delivery')!.config, { enableFinalAudit: true, finalAuditorModelSpecId: 'astra' });
  const reviews: string[] = [];
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { purposeTag: string; userPrompt: string; cwd: string }) => {
    if (opts.purposeTag === 'final_audit_astra') {
      reviews.push(opts.userPrompt);
      return { finalText: JSON.stringify({ passed: reviews.length !== 2, executiveSummary: 'version ' + reviews.length }) };
    }
    fs.writeFileSync(path.join(opts.cwd, 'initial.txt'), 'initial');
    return { finalText: 'done' };
  });
  const { id } = await app.createAndStartRun({ repoPath: path.join(root, 'revision'), instruction: '修改按钮颜色', topology: 'scheme_a',
    roleBindings: createDefaultRoleBindings('dry_run_sim'), workflowGraph: graph,
    acceptance: { criteria: '检查变更内容', command: '' },
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false, requirePlanApproval: false } });
  const pending = await wait(id, 'waiting_human_arbitration');
  assert.equal(pending.workflowRuntime?.waiting?.kind, 'acceptance');
  fs.writeFileSync(path.join(pending.worktreePath, 'later.txt'), 'second');
  await app.resolveHumanArbitration(id, 'retry_more_loops');
  const rejected = await wait(id, 'waiting_human_arbitration');
  assert.equal(rejected.workflowRuntime?.waiting?.kind, 'final');
  assert.notEqual(rejected.finalDiffSha, pending.finalDiffSha);
  assert.match(reviews[1], /later.txt/);
  fs.writeFileSync(path.join(pending.worktreePath, 'third.txt'), 'third');
  await app.resolveHumanArbitration(id, 'force_pass_round');
  const latest = await wait(id, 'waiting_human_arbitration');
  assert.match(reviews[2], /third.txt/);
  assert.equal(latest.workflowRuntime?.waiting?.kind, 'acceptance');
  assert.equal(latest.workflowRuntime?.finalForced?.length, 0);
  await app.resolveHumanArbitration(id, 'force_pass_round');
  const ready = await wait(id, 'ready_to_merge');
  assert.equal(reviews.length, 3);
  assert.equal(ready.finalAudit?.executiveSummary, 'version 3');
  assert.equal(ready.deliveryEvidence?.sha, ready.finalDiffSha);
  assert.match((await app.exportPrBundle(id)).prMarkdown, /version 3/);
});

test('终审重试留空时仅重审，附意见时通过自定义模板返工并替换最后一轮检查点', async context => {
  const { app, root, wait } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  graph.nodes.find(n => n.id === 'coder')!.config.userPromptTemplate = '实现 {{task}}';
  Object.assign(graph.nodes.find(n => n.id === 'delivery')!.config, { enableFinalAudit: true, finalAuditorModelSpecId: 'astra' });
  const prompts: string[] = [];
  const stages: string[] = [];
  const audits: string[] = [];
  const instruction = '改成青色并添加图标';
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { purposeTag: string; userPrompt: string; cwd: string }) => {
    stages.push(opts.purposeTag);
    if (opts.purposeTag === 'final_audit_astra') {
      audits.push(opts.userPrompt);
      return { finalText: JSON.stringify({ passed: prompts.length === 2, executiveSummary: '检查样式' }) };
    }
    prompts.push(opts.userPrompt);
    fs.writeFileSync(path.join(opts.cwd, 'style.txt'), opts.userPrompt.includes(instruction) ? 'cyan icon' : 'blue');
    return { finalText: 'done' };
  });
  const { id } = await app.createAndStartRun({ repoPath: path.join(root, 'feedback'), instruction: '修改按钮颜色', topology: 'scheme_a',
    roleBindings: createDefaultRoleBindings('dry_run_sim'), workflowGraph: graph,
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false, requirePlanApproval: false } });
  const first = await wait(id, 'waiting_human_arbitration');
  assert.equal(first.workflowRuntime?.waiting?.kind, 'final');
  await app.resolveHumanArbitration(id, 'retry_more_loops', '  ');
  const retry = await wait(id, 'waiting_human_arbitration');
  assert.equal(retry.finalDiffSha, first.finalDiffSha);
  assert.equal(prompts.length, 1);
  assert.equal(retry.followUps?.length ?? 0, 0);
  const placeholder = 'example_value';
  await app.resolveHumanArbitration(id, 'retry_more_loops', instruction + ' password: ' + placeholder);
  const ready = await wait(id, 'ready_to_merge');
  assert.deepEqual(stages, ['single_direct_exec', 'final_audit_astra', 'final_audit_astra', 'single_direct_exec', 'final_audit_astra']);
  assert.ok(prompts[1].includes(instruction));
  assert.ok(audits.at(-1)!.includes(instruction));
  assert.equal(ready.followUps?.length, 1);
  assert.equal(ready.followUps![0].roundIndex, 1);
  assert.ok(ready.followUps![0].prompt.includes('$HUB_SECRET_'));
  assert.equal(ready.maskedSecretsCount, 1);
  assert.ok(!JSON.stringify([ready, audits, prompts]).includes(placeholder));
  assert.equal(canLearnWorkflowSop(ready), false);
  assert.notEqual(ready.finalDiffSha, first.finalDiffSha);
  assert.equal(fs.readFileSync(path.join(ready.worktreePath, 'style.txt'), 'utf8'), 'cyan icon');
  assert.deepEqual(ready.checkpoints.filter(item => item.stageKey === 'round_1_done').map(item => item.gitSha), [ready.finalDiffSha]);
  assert.equal(ready.finalAudit?.passed, true);
});

test('历史终审结构异常仍可查看和导出，剔除无效值并取消通过标记', async context => {
  const { app, db, run } = await quickTask(context);
  const saved = { auditorModel: 'fixture', timestamp: new Date().toISOString(), passed: true,
    executiveSummary: '旧摘要', algorithmicComplexityVerdict: '旧结论', securityAndConcurrencyVerdict: '保留', residualRisks: ['观察'] };
  for (const invalid of [{ residualRisks: 'none' },
    { executiveSummary: { text: 'review' }, algorithmicComplexityVerdict: 3, residualRisks: ['观察', {}] }]) {
    db.upsertRun({ ...run, finalAudit: { ...saved, ...invalid } as unknown as typeof saved });
    const current = db.getRun(run.id)!;
    assert.deepEqual(current.finalAudit, db.listRuns()[0].finalAudit);
    assert.equal(current.finalAudit?.passed, false);
    assert.equal(canLearnWorkflowSop(current), false);
    assert.equal(current.finalAudit?.securityAndConcurrencyVerdict, '保留');
    assert.deepEqual(current.finalAudit?.residualRisks, Array.isArray(invalid.residualRisks) ? ['观察'] : []);
    for (const { html } of await renderDeliveryViews(current)) {
      assert.match(html, /历史终审记录格式异常/);
      assert.doesNotMatch(html, /终局签发通过/);
    }
    const report = (await app.exportPrBundle(run.id)).prMarkdown;
    assert.match(report, /历史终审记录格式异常/);
    assert.match(report, /Verdict\*\*: FAILED/);
    assert.doesNotMatch(report, /\[object Object\]/);
  }
});

test('主线合并保护忽略文件及子目录，允许无关配置与不冲突的同目录文件', async context => {
  const { root, gitMgr } = setup(context);
  for (const mode of ['direct', 'diverged', 'nested', 'unrelated']) {
    const repo = path.join(root, mode);
    const name = mode === 'nested' || mode === 'unrelated' ? 'settings/local.json' : 'local.json';
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, '.gitignore'), 'local.json\nsettings/\n');
    fs.writeFileSync(path.join(repo, name), 'personal');
    const task = await gitMgr.createRunSandbox(repo, mode);
    const relative = mode === 'unrelated' ? 'settings/other.json' : name;
    const incoming = path.join(task.worktreePath, relative);
    fs.mkdirSync(path.dirname(incoming), { recursive: true });
    fs.writeFileSync(incoming, 'template');
    await runGit(['add', '-f', '--', relative], task.worktreePath);
    const tip = await gitMgr.commitAll(task.worktreePath, 'test(git): 添加同名配置样本');
    if (mode === 'diverged') {
      fs.writeFileSync(path.join(repo, 'independent.txt'), 'upstream');
      await gitMgr.commitAll(repo, 'test(git): 写入主线独立修改');
    }
    const before = await runGit(['rev-parse', 'HEAD'], repo);
    assert.equal(await runGit(['status', '--porcelain'], repo), '');
    const action = gitMgr.mergeBackToMainRepo(repo, task.integrationBranch, 'test(git): 合入样本', task.sourceBranch, tip, task.baselineSha);
    if (mode === 'unrelated') {
      assert.ok(await action);
      assert.equal(fs.readFileSync(path.join(repo, relative), 'utf8'), 'template');
    } else {
      await assert.rejects(action, /被 Git 忽略/);
      assert.equal(await runGit(['rev-parse', 'HEAD'], repo), before);
    }
    assert.equal(fs.readFileSync(path.join(repo, name), 'utf8'), 'personal');
    assert.equal(await runGit(['status', '--porcelain'], repo), '');
  }
});

test('从前一轮检查点重跑追问保留原消息、图片与固定文件，不重复追加轮次', async context => {
  const { app, root, wait } = setup(context);
  const repoPath = path.join(root, 'replay-followup');
  fs.mkdirSync(repoPath);
  fs.writeFileSync(path.join(repoPath, 'brief.txt'), 'PINNED_FIXTURE');
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  const seen: Array<[boolean, boolean, string[]]> = [];
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string,
    opts: { cwd: string; userPrompt: string; attachments?: Array<{id: string}> }) => {
    const red = opts.userPrompt.includes('CHANGE_RED');
    seen.push([red, opts.userPrompt.includes('PINNED_FIXTURE'), (opts.attachments ?? []).map(a => a.id)]);
    fs.writeFileSync(path.join(opts.cwd, 'color.txt'), red ? 'red' : 'blue');
    return { finalText: 'done' };
  });
  const { id } = await app.createAndStartRun({ repoPath, instruction: 'CHANGE_BLUE', topology: 'scheme_a',
    roleBindings: createDefaultRoleBindings('dry_run_sim'), workflowGraph: graph,
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false, requirePlanApproval: false } });
  await wait(id, 'ready_to_merge');
  await app.submitFollowUp(id, { prompt: 'CHANGE_RED', pinnedFiles: ['brief.txt'],
    attachments: [{ id: 'sample-image', name: 'test.png', mimeType: 'image/png', dataUrl: '[image omitted]' }] });
  const next = await wait(id, 'ready_to_merge');
  await app.rerunFromCheckpoint(id, 'round_1_done');
  const replay = await wait(id, 'ready_to_merge');
  assert.deepEqual(replay.followUps, next.followUps);
  assert.equal(replay.rounds.length, 2);
  assert.deepEqual(seen, [[false, false, []], [true, true, ['sample-image']], [true, true, ['sample-image']]]);
  assert.equal(fs.readFileSync(path.join(replay.worktreePath, 'color.txt'), 'utf8'), 'red');
});

test('自定义编码模板接收所属轮次的追问，默认与自定义终审均按顺序审核追加要求', async context => {
  const { app, root, wait } = setup(context);
  for (const customReview of [false, true]) {
    const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
    graph.nodes.find(n => n.id === 'coder')!.config.userPromptTemplate = '{{task}}\n{{plan}}\n{{directive}}';
    Object.assign(graph.nodes.find(n => n.id === 'delivery')!.config, {
      enableFinalAudit: true, finalAuditorModelSpecId: 'astra', userPromptTemplate: customReview ? '{{task}}' : undefined,
    });
    const coders: string[] = [], reviews: string[] = [];
    const mock = context.mock.method(app as any, 'invokeRunAgent', async (_id: string,
      opts: { userPrompt: string; purposeTag: string; cwd: string }) => {
      if (opts.purposeTag === 'final_audit_astra') {
        reviews.push(opts.userPrompt);
        return { finalText: JSON.stringify({ passed: true, executiveSummary: 'ok' }) };
      }
      coders.push(opts.userPrompt);
      const color = opts.userPrompt.includes('CHANGE_GREEN') ? 'green' : opts.userPrompt.includes('CHANGE_RED') ? 'red' : 'blue';
      fs.writeFileSync(path.join(opts.cwd, 'color.txt'), color);
      return { finalText: 'done' };
    });
    const { id } = await app.createAndStartRun({ repoPath: path.join(root, String(customReview)), instruction: 'CHANGE_BLUE',
      topology: 'scheme_a', roleBindings: createDefaultRoleBindings('dry_run_sim'), workflowGraph: graph,
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false, requirePlanApproval: false } });
    const run = await wait(id, 'ready_to_merge');
    for (const color of ['red', 'green']) {
      await app.submitFollowUp(id, { prompt: 'CHANGE_' + color.toUpperCase() });
      await wait(id, 'ready_to_merge');
      assert.equal(fs.readFileSync(path.join(run.worktreePath, 'color.txt'), 'utf8'), color);
    }
    assert.deepEqual(coders.map(text => text.match(/CHANGE_(?:RED|GREEN)/g) ?? []), [[], ['CHANGE_RED'], ['CHANGE_GREEN']]);
    assert.deepEqual(reviews.map(text => text.match(/CHANGE_(?:RED|GREEN)/g) ?? []), [[], ['CHANGE_RED'], ['CHANGE_RED', 'CHANGE_GREEN']]);
    mock.mock.restore();
  }
});

test('终端校验未过时允许重跑已记录的编码提交，仍拒绝后来手工提交', async context => {
  const { app, root, wait, gitMgr } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  graph.nodes.push(makeWorkflowNode('shell_verify', 'verify', 0, 0, 'verify',
    { commands: ['node -e "process.exit(9)"'], usePlanVerificationCommands: false }));
  const edge = graph.edges.find(e => e.target === 'delivery')!;
  edge.target = 'verify';
  graph.edges.push({ ...edge, id: 'verify-delivery', source: 'verify', target: 'delivery' });
  const { id } = await app.createAndStartRun({ repoPath: path.join(root, 'intermediate'), instruction: '修改按钮颜色',
    topology: 'scheme_a', roleBindings: createDefaultRoleBindings('dry_run_sim'), workflowGraph: graph,
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false, requirePlanApproval: false } });
  const first = await wait(id, 'waiting_human_arbitration');
  assert.equal(first.workflowRuntime?.waiting?.kind, 'verify');
  const own = await runGit(['rev-parse', 'HEAD'], first.worktreePath);
  assert.notEqual(own, first.baselineSha);
  assert.equal(first.workflowRuntime?.intermediateSha, own);
  assert.equal(first.finalDiffSha, undefined);
  assert.ok(!first.checkpoints.some(item => item.stageKey === 'round_1_done'));
  await app.rerunFromCheckpoint(id, 'baseline');
  const replay = await wait(id, 'waiting_human_arbitration');
  assert.equal(replay.workflowRuntime?.waiting?.kind, 'verify');
  assert.notEqual(replay.integrationBranch, first.integrationBranch);
  assert.equal(await runGit(['rev-parse', first.integrationBranch], first.repoPath), own);
  const local = path.join(replay.worktreePath, 'manual.txt');
  fs.writeFileSync(local, 'manual');
  const manual = await gitMgr.commitAll(replay.worktreePath, 'test(git): 添加验证期间的手工提交');
  await assert.rejects(app.rerunFromCheckpoint(id, 'baseline'), /提交已经变化/);
  assert.equal(await runGit(['rev-parse', 'HEAD'], replay.worktreePath), manual);
  assert.equal(fs.readFileSync(local, 'utf8'), 'manual');
});

test('启动恢复覆盖旧中断任务，按创建时间和 ID 翻页不重不漏', async context => {
  const { db, app, run } = await quickTask(context);
  db.upsertRun({ ...run, status: 'executing_round' });
  const later = new Date(Date.now() + 1000).toISOString();
  for (let n = 0; n < 220; n++) db.upsertRun({ ...run, id: String(n), createdAt: later, status: 'completed_merged' });
  assert.deepEqual(app.recoverInterruptedRunsOnStartup().runIds, [run.id]);
  assert.equal(db.getRun(run.id)?.status, 'paused');
  assert.ok(!app.isBusyForUpdate());
  const rows = db.listRuns(60);
  assert.ok(!rows.some(row => row.id === run.id));
  for (let n = 0; n < 3; n++) rows.push(...db.listRuns(60, undefined, rows.at(-1)));
  assert.equal(rows.at(-1)?.id, run.id);
  assert.equal(new Set(rows.map(row => row.id)).size, 221);
  assert.equal(rows.length, 221);
});

test('缺失沙箱只从核对过的任务分支恢复，追问保留原合并目标', async context => {
  const { app, wait, repoPath, run } = await quickTask(context);
  const git = (...args: string[]) => runGit(args, repoPath);
  const sha = await git('rev-parse', run.integrationBranch);
  const main = await git('rev-parse', 'main');
  await git('switch', '-c', 'other');
  await assert.rejects(app.mergeRunToMainRepo(run.id), /检出源分支/);
  await git('worktree', 'remove', run.worktreePath);
  await git('branch', '-f', run.integrationBranch, main);
  await assert.rejects(app.submitFollowUp(run.id, { prompt: '继续' }), /无法核对/);
  assert.equal(await git('rev-parse', run.integrationBranch), main);
  await git('branch', '-f', run.integrationBranch, sha);
  await app.submitFollowUp(run.id, { prompt: '再修改一次' });
  const result = await wait(run.id, 'ready_to_merge');
  assert.equal(result.sourceBranch, 'main');
  assert.equal(result.baselineSha, run.baselineSha);
  assert.equal(await git('merge-base', sha, run.integrationBranch), sha);
  assert.ok(result.finalChangedFiles?.includes('frontend/direct.ts'));
  await assert.rejects(app.mergeRunToMainRepo(run.id), /检出源分支/);
  await git('switch', 'main');
  assert.equal((await app.mergeRunToMainRepo(run.id)).status, 'completed_merged');
  assert.equal(await git('rev-parse', 'other'), main);
});

test('剔除改名同时恢复旧路径，不把删除带回目标分支', async context => {
  const original = '原文件 [1].txt';
  const renamed = 'new file.txt';
  const { app, run, repoPath, gitMgr } = await quickTask(context, repo =>
    fs.writeFileSync(path.join(repo, original), 'original'));
  const tree = run.worktreePath;
  fs.renameSync(path.join(tree, original), path.join(tree, renamed));
  await gitMgr.commitAll(tree, 'test(git): 重命名已有文件');
  await assert.rejects(app.discardRunFile(run.id, renamed), /过期/);
  const refreshed = await app.mergeRunToMainRepo(run.id, run.finalDiffSha);
  await assert.rejects(app.discardRunFile(run.id, renamed, run.finalDiffSha), /过期/);
  const { run: updated } = await app.discardRunFile(run.id, renamed, refreshed.finalDiffSha);
  assert.equal(fs.readFileSync(path.join(tree, original), 'utf8'), 'original');
  assert.ok(!fs.existsSync(path.join(tree, renamed)));
  assert.ok(!updated.finalChangedFiles?.includes(original));
  assert.ok(!updated.finalChangedFiles?.includes(renamed));
  assert.equal((await app.mergeRunToMainRepo(run.id)).status, 'completed_merged');
  assert.equal(fs.readFileSync(path.join(repoPath, original), 'utf8'), 'original');
});

test('合并核对完整交付提交，新增文件和后续提交都需重新确认', async context => {
  const { run, repoPath, app, gitMgr } = await quickTask(context);
  const file = 'extra.txt';
  const target = path.join(repoPath, file);
  const edit = path.join(run.worktreePath, file);
  fs.writeFileSync(edit, 'first');
  const refreshed = await app.mergeRunToMainRepo(run.id, run.finalDiffSha);
  assert.equal(refreshed.status, 'ready_to_merge');
  assert.ok(refreshed.finalChangedFiles?.includes(file));
  assert.equal(refreshed.deliveryEvidence, undefined);
  assert.ok(!fs.existsSync(target));
  await assert.rejects(app.mergeRunToMainRepo(run.id, run.finalDiffSha), /过期/);
  fs.writeFileSync(edit, 'second');
  const tip = await gitMgr.commitAll(run.worktreePath, 'test(git): 添加后续修改');
  const changed = await app.mergeRunToMainRepo(run.id, refreshed.finalDiffSha);
  assert.equal(changed.finalDiffSha, tip);
  assert.ok(changed.finalDiffPatch?.includes('second'));
  assert.ok(!fs.existsSync(target));
  const merged = await app.mergeRunToMainRepo(run.id, tip);
  assert.equal(merged.mergeParents?.taskSha, tip);
  assert.equal(fs.readFileSync(target, 'utf8'), 'second');
});

test('导出的补丁可实际应用，保留末尾空白、无换行文本与二进制文件', async context => {
  const { run, repoPath, gitMgr, db, app } = await quickTask(context);
  await runGit(['config', 'core.autocrlf', 'false'], repoPath);
  const files = new Map([
    ['a.dat', Buffer.from([0, 1, 0, 3])], ['b.txt', Buffer.from('no newline')],
    ['z.txt', Buffer.from('line with trailing spaces   \n')],
  ]);
  for (const [name, data] of files) fs.writeFileSync(path.join(run.worktreePath, name), data);
  const sha = await gitMgr.commitAll(run.worktreePath, 'test(git): 添加补丁样本');
  db.upsertRun({ ...run, finalDiffSha: sha, finalDiffPatch: 'stale preview' });
  await runGit(['worktree', 'remove', run.worktreePath], repoPath);
  const { patchFilePath, pushed } = await app.exportPrBundle(run.id);
  assert.equal(pushed, false);
  await runGit(['apply', '--check', patchFilePath], repoPath);
  await runGit(['apply', patchFilePath], repoPath);
  for (const [name, data] of files) assert.deepEqual(fs.readFileSync(path.join(repoPath, name)), data);
});

test('两处 QQ 按钮只导出本地文件，发布需另行确认并报告部分成功', async context => {
  const { run, repoPath, app } = await quickTask(context);
  await runGit(['remote', 'add', 'origin', 'git@github.com:example/sample.git'], repoPath);
  const calls: string[] = [];
  context.mock.method(app as any, 'runGitHub', async (args: string[]) => {
    calls.push(args[0]);
    if (args[0] === 'pr') throw new Error('fixture');
    return 'fixture';
  });
  context.mock.method(app as any, 'pushDelivery', async () => { calls.push('push'); });
  const bundle = await app.exportPrBundle(run.id);
  assert.equal(bundle.pushed, false);
  assert.deepEqual([...calls], []);
  run.finalAudit = { passed: true, auditorModel: 'test', executiveSummary: 'ok', residualRisks: [],
    timestamp: run.createdAt, algorithmicComplexityVerdict: '', securityAndConcurrencyVerdict: '' };
  const views = await renderDeliveryViews(run);
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  context.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { aiHub: {
    exportPrBundle: async () => { calls.push('export'); return bundle; },
    publishPr: async () => { calls.push('publish'); return null; },
    sendQqPayload: async () => { calls.push('qq'); return { ok: true, sentFiles: [] }; },
  } } });
  for (const { buttons } of views) {
    buttons.get('发至我的手机 (QQ)')!();
    await delay(0);
    assert.deepEqual(calls.splice(0), ['export', 'qq']);
    buttons.get('推送并创建 PR')!();
    await delay(0);
    assert.deepEqual(calls.splice(0), ['publish']);
  }
  assert.equal(await app.publishPullRequest(run.id, async detail => {
    assert.ok(detail.includes('github.com/example/sample') && detail.includes(run.integrationBranch));
    return false;
  }), null);
  assert.equal(calls.length, 0);
  const published = await app.publishPullRequest(run.id, async () => true);
  assert.equal(published?.pushed, true);
  assert.equal(published?.prUrl, undefined);
  assert.deepEqual(calls, ['--version', 'push', 'pr']);
});

test('终审拒绝后人工放行保留拒绝记录，节点、时间线、审计面板与导出结论一致', async context => {
  const { app, root, wait } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  Object.assign(graph.nodes.find(node => node.id === 'delivery')!.config,
    { enableFinalAudit: true, finalAuditorModelSpecId: 'astra' });
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { purposeTag: string; cwd: string }) => {
    if (opts.purposeTag === 'final_audit_astra')
      return { finalText: JSON.stringify({ passed: false, executiveSummary: '需要返工' }) };
    fs.writeFileSync(path.join(opts.cwd, 'edit.txt'), 'fixture');
    return { finalText: 'done' };
  });
  const task = await app.createAndStartRun({ repoPath: path.join(root, 'audit'), instruction: '修改按钮颜色',
    topology: 'scheme_a', roleBindings: createDefaultRoleBindings('dry_run_sim'), workflowGraph: graph,
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false, requirePlanApproval: false } });
  const paused = await wait(task.id, 'waiting_human_arbitration');
  assert.equal(paused.workflowRuntime?.waiting?.kind, 'final');
  await app.resolveHumanArbitration(task.id, 'force_pass_round');
  const run = await wait(task.id, 'ready_to_merge');
  assert.equal(run.finalAudit?.passed, false);
  assert.equal(run.nodeStates?.delivery.status, 'waived');
  assert.match((await app.exportPrBundle(run.id)).prMarkdown, /FAILED \(human override\)/);
  for (const { html } of await renderDeliveryViews(run)) {
    assert.match(html, /终审未通过，人工放行/);
    assert.match(html, /需要返工/);
    assert.doesNotMatch(html, /终局签发通过/);
  }
});

test('流式计量到达后暂停只补记用量，恢复后节点与任务累计一致', async context => {
  const { app, root, db, wait } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  graph.nodes.find(node => node.id === 'coder')!.config.channel = 'model';
  db.saveConfig({ modelRoutes: { neon: [{ kind: 'api', protocol: 'openai_compatible',
    baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'fixture' }] } });
  const usage = { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 };
  let requests = 0;
  context.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    if (++requests > 1) return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'done' } }], usage });
    return new Response(new ReadableStream({
      start(stream) {
        const event = { choices: [{ delta: { content: 'partial' } }], usage };
        stream.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(event) + '\n\n'));
        init.signal!.addEventListener('abort', () => stream.error(init.signal!.reason), { once: true });
        setImmediate(() => app.pauseRun(id));
      },
    }), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const { id } = await app.createAndStartRun({ repoPath: path.join(root, 'pause'), instruction: '总结',
    topology: 'scheme_a', roleBindings: createDefaultRoleBindings('model'), workflowGraph: graph,
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false, requirePlanApproval: false, enableAutoSopRouting: false } });
  const paused = await wait(id, 'paused');
  assert.equal(paused.nodeStates?.coder.status, 'pending');
  assert.deepEqual(paused.activeNodeIds, []);
  assert.equal(paused.nodeStates?.coder.calls, 1);
  assert.equal(paused.usageMetrics?.totalTokens, 30);
  assert.equal(paused.nodeStates?.coder.totalTokens, 30);
  await app.resumeRun(id);
  const done = await wait(id, 'completed_merged');
  assert.equal(requests, 2);
  assert.equal(done.nodeStates?.coder.calls, 2);
  assert.equal(done.usageMetrics?.totalTokens, 60);
  assert.equal(done.nodeStates?.coder.totalTokens, 60);
});

for (const stopAtBudget of [false, true]) {
  test('按节点归集失败通道用量，覆盖' + (stopAtBudget ? '预算暂停' : '成功切换'), async context => {
    const { app, root, db, wait } = setup(context);
    const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
    graph.nodes.find(node => node.id === 'coder')!.config.channel = 'model';
    const route = (port: number) => ({ kind: 'api' as const, protocol: 'openai_compatible' as const,
      baseUrl: 'http://127.0.0.1:' + port + '/v1', apiKey: 'fixture' });
    db.saveConfig({ modelRoutes: { neon: [route(1), route(2)] } });
    let posted = 0;
    context.mock.method(globalThis, 'fetch', async (url: string) => {
      posted++;
      const first = new URL(url).port === '1';
      const usage = first ? { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }
        : { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 };
      return Response.json({ choices: [{ finish_reason: first ? 'length' : 'stop',
        message: { content: first ? 'partial' : 'done' } }], usage });
    });
    if (stopAtBudget) {
      const consume = app['consumeCallBudget'].bind(app);
      context.mock.method(app as any, 'consumeCallBudget', (id: string, slot: Parameters<typeof consume>[1]) => {
        if (!posted) {
          const fresh = db.getRun(id)!;
          fresh.agentCallCount = 7;
          db.upsertRun(fresh);
        }
        consume(id, slot);
      });
    }
    const task = await app.createAndStartRun({ repoPath: path.join(root, 'usage'), instruction: '总结',
      topology: 'scheme_a', roleBindings: createDefaultRoleBindings('model'), workflowGraph: graph,
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false, requirePlanApproval: false,
        enableAutoSopRouting: false, enableAutoFailover: true, maxAgentCallsPerRun: 8 } });
    const run = await wait(task.id, stopAtBudget ? 'paused' : 'completed_merged');
    assert.equal(posted, stopAtBudget ? 1 : 2);
    assert.equal(run.agentCallCount, stopAtBudget ? 8 : 2);
    assert.equal(run.usageMetrics?.totalTokens, stopAtBudget ? 30 : 80);
    assert.equal(run.nodeStates?.coder.calls, posted);
    assert.equal(run.nodeStates?.coder.totalTokens, run.usageMetrics?.totalTokens);
  });
}

test('图节点发布和并行旧快照都不能回退运行中调整的调用上限', async context => {
  const { app, db, root, gitMgr } = setup(context);
  const id = 'budget';
  const controller = new AbortController();
  await runGit(['init', '-b', 'task'], root);
  await runGit(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'baseline'], root);
  const baselineSha = await runGit(['rev-parse', 'HEAD'], root);
  db.upsertRun({ id, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), repoPath: root,
    worktreePath: root, sourceBranch: 'main', integrationBranch: 'task', baselineSha, topology: 'scheme_a',
    instruction: '计算文档行数', status: 'planning', statusMessage: '', stageConfig: db.getConfig().defaultStageConfig,
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, maxAgentCallsPerRun: 36 }, roleBindings: createDefaultRoleBindings(),
    agentCallCount: 7, executionMode: 'workflow_graph', workflowGraph: structuredClone(BUILTIN_WORKFLOW_TEMPLATES[0]),
    rounds: [], checkpoints: [], currentRoundIndex: 0 });
  const stale = db.getRun(id)!;
  let edited = false;
  context.mock.method(gitMgr, 'buildRepoOverview', () => '');
  await executeWorkflowGraphRun(db.getRun(id)!, {
    git: gitMgr, signal: controller.signal, read: () => db.getRun(id)!, scrub: s => s, modelName: s => s,
    log() {}, memory: () => '', onDelivery() {}, confirmSop() {}, notify() {}, dequeue: async () => false,
    hasQueuedMessages: () => false, merge: async () => {},
    publish: run => {
      if (!controller.signal.aborted) app['broadcastRun'](run);
      if (edited) controller.abort();
    },
    invoke: async turn => {
      app['consumeCallBudget'](id, turn.slotId);
      app.updateRunSwitches(id, { maxAgentCallsPerRun: 8 });
      edited = true;
      return { finalText: JSON.stringify({ rounds: [{ objective: 'test' }] }) };
    },
  }).catch(error => { if (error !== controller.signal.reason) throw error; });
  assert.ok(edited && controller.signal.aborted);
  assert.equal(db.getRun(id)!.switches.maxAgentCallsPerRun, 8);
  app['broadcastRun'](stale);
  assert.throws(() => app['consumeCallBudget'](id, 'planner'), /调用预算/);
  assert.equal(db.getRun(id)!.agentCallCount, 8);
  app.updateRunSwitches(id, { maxAgentCallsPerRun: 10 });
  app['broadcastRun'](stale);
  app['consumeCallBudget'](id, 'planner');
  assert.equal(db.getRun(id)!.agentCallCount, 9);
});

for (const mode of ['normal', 'manual', 'sop'] as const) {
  test('撤销只接受当前分支上由本任务生成的合并提交 ' + mode, async context => {
    const { db, gitMgr, app, root } = setup(context);
    const repoPath = path.join(root, 'source');
    const worktreePath = path.join(root, 'work');
    fs.mkdirSync(repoPath);
    const git = (...args: string[]) => runGit(args, repoPath);
    await git('init', '--initial-branch=main');
    await git('config', 'user.name', 'Fixture');
    await git('config', 'user.email', 'fixture@example.invalid');
    await git('config', 'commit.gpgSign', 'false');
    fs.writeFileSync(path.join(repoPath, 'original.txt'), 'original');
    const baselineSha = await gitMgr.commitAll(repoPath, 'test(git): 添加已有文件');
    await git('worktree', 'add', '-b', 'task', worktreePath, 'HEAD');
    if (mode !== 'sop') {
      fs.writeFileSync(path.join(worktreePath, 'task.txt'), 'task');
      await gitMgr.commitAll(worktreePath, 'test(git): 添加任务文件');
    }
    if (mode === 'manual') {
      await git('merge', '--no-ff', '-m', 'test(git): 手动合并', 'task');
      fs.writeFileSync(path.join(repoPath, 'later.txt'), 'keep');
      await gitMgr.commitAll(repoPath, 'test(git): 提交无关文件');
    }
    const before = await git('rev-parse', 'HEAD');
    db.upsertRun({ id: mode, createdAt: new Date().toISOString(), repoPath, worktreePath, baselineSha,
      finalDiffSha: await git('rev-parse', 'task'),
      updatedAt: new Date().toISOString(), topology: 'scheme_a', statusMessage: '', stageConfig: db.getConfig().defaultStageConfig,
      integrationBranch: 'task', sourceBranch: 'main', instruction: '检查', status: 'ready_to_merge',
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false }, roleBindings: createDefaultRoleBindings(),
      executionMode: mode === 'sop' ? 'deepseek_sop' : 'workflow_graph', matchedSopId: 'fixture',
      rounds: [], checkpoints: [], currentRoundIndex: 0 });
    if (mode === 'sop') {
      context.mock.method(db, 'getSopPlaybook', () => ({ id: 'fixture', name: '检查', version: 1, evolutionStage: 'stable',
        authorizedForDeepseek: true, ignoredByUser: false,
        steps: [{ title: '检查', action: '只读' }], occurrenceCount: 1, pitfallsAndGuards: [] }));
      context.mock.method(db, 'upsertSopPlaybook', (s: unknown) => s);
      context.mock.method(app as any, 'invokeRunAgent', async () => ({
        finalText: JSON.stringify({ approved: true, passed: true, executiveSummary: 'OK' }),
      }));
      await app['driveDeepseekSopPipeline'](mode, new AbortController().signal, false, () => {}, () => {});
    } else {
      let readyToAct = false;
      app.on('run_updated', run => {
        if (run.status === 'completed_merged') readyToAct = !app.isBusyForUpdate();
      });
      await app.mergeRunToMainRepo(mode);
      assert.equal(readyToAct, true, '收到完成事件时仓库必须已解锁');
    }
    const run = db.getRun(mode)!;
    assert.equal(run.status, 'completed_merged');
    if (mode !== 'normal') {
      assert.equal(run.mergedCommitSha, undefined);
      assert.equal(run.mergeParents, undefined);
      await assert.rejects(app.revertMergedRun(mode), /合并记录/);
      assert.equal(await git('rev-parse', 'HEAD'), before);
      if (mode === 'manual') assert.ok(fs.existsSync(path.join(repoPath, 'later.txt')));
    } else {
      assert.equal(run.mergeParents?.sourceSha, before);
      db.upsertRun({ ...run, mergeParents: undefined });
      await assert.rejects(app.revertMergedRun(mode), /合并记录/);
      db.upsertRun(run);
      await git('switch', '-c', 'other');
      await assert.rejects(app.revertMergedRun(mode), /原合并分支/);
      assert.equal(await git('rev-parse', 'HEAD'), run.mergedCommitSha);
      await git('switch', 'main');
      fs.writeFileSync(path.join(repoPath, 'later.txt'), 'keep');
      await assert.rejects(app.revertMergedRun(mode), /未提交/);
      await gitMgr.commitAll(repoPath, 'test(git): 保留后续改动');
      const reverted = app.revertMergedRun(mode);
      await assert.rejects(app.revertMergedRun(mode), /正在处理/);
      await assert.rejects(app.submitFollowUp(mode, { prompt: '追问' }), /正在处理/);
      assert.equal((await reverted).status, 'reverted');
      await assert.rejects(app.revertMergedRun(mode), /已撤销/);
      assert.ok(!fs.existsSync(path.join(repoPath, 'task.txt')));
      assert.ok(fs.existsSync(path.join(repoPath, 'later.txt')));
    }
    assert.ok(fs.existsSync(path.join(repoPath, 'original.txt')));
    assert.equal(await git('status', '--porcelain'), '');
  });
}

test('同名旧版 SOP 不跨项目自动绑定，只有当前项目已授权的版本可用', context => {
  const { db, root } = setup(context);
  const name = '项目列表分页回归检查';
  const timestamp = new Date().toISOString();
  const legacy = db.upsertSopPlaybook({
    id: 'legacy', name, description: name, version: 1, evolutionStage: 'captured', fingerprint: 'old',
    ignoredByUser: false, authorizedForDeepseek: true, keywords: [], slots: [], occurrenceCount: 1,
    steps: [{ id: 'step', title: '分页', action: '检查列表' }], pitfallsAndGuards: [], recentTraces: [],
    stats: { successCount: 0, failCount: 0, savedFlagshipCalls: 0 }, createdAt: timestamp, updatedAt: timestamp,
  });
  assert.equal(matchWorkflowSop(db, name, root), null);
  db.upsertSopPlaybook({ ...legacy, id: 'local', projectKey: sopProjectKey(root) });
  assert.equal(matchWorkflowSop(db, name, root)?.id, 'local');
  assert.equal(matchWorkflowSop(db, name, path.join(root, 'other')), null);
});

test('新手练习只接触练习仓库，展示真实差异与独立命令，保留原配置', async context => {
  const { db, app, wait, root } = setup(context);
  db.saveConfig({ lastRepoPath: path.join(root, 'untouched') });
  const before = db.getConfig();
  context.mock.method(globalThis, 'fetch', async () => { throw new Error('禁止联网'); });
  const created = await app.startPractice();
  const run = await wait(created.id, 'waiting_human_arbitration');
  assert.ok(run.practice);
  assert.equal((await app.cleanupFinishedWorktrees()).removedCount, 0);
  assert.equal(await runGit(['rev-parse', 'HEAD'], run.worktreePath), run.deliveryEvidence?.sha);
  assert.equal(run.workflowRuntime?.waiting?.kind, 'acceptance');
  assert.equal(run.deliveryEvidence?.commandStatus, 'passed');
  assert.equal(run.deliveryEvidence?.baseline?.status, 'failed');
  assert.equal(run.deliveryEvidence?.baseline?.sha, run.baselineSha);
  assert.match(run.finalDiffPatch!, /items.length === 0/);
  assert.deepEqual(db.getConfig(), before);
  assert.ok(!fs.existsSync(before.lastRepoPath));
  assert.equal(await runGit(['status', '--porcelain'], run.repoPath), '');
  assert.throws(() => app.updateRunRoleBinding(run.id, 'planner', { channel: 'cli_sdk' }), /演练/);
  await app.resolveHumanArbitration(run.id, 'force_pass_round');
  const done = await wait(run.id, 'ready_to_merge');
  assert.equal(done.deliveryEvidence?.decision, 'accepted');
  assert.throws(() => app.previewWorkflowSop(run.id), /仅可提炼/);
  assert.equal(db.getConfig().lastRepoPath, before.lastRepoPath);
  assert.equal((globalThis.fetch as unknown as { mock: { callCount(): number } }).mock.callCount(), 0);
  await app.rerunWorkflowNode(done.id, 'coder');
  const retried = await wait(done.id, 'waiting_human_arbitration');
  assert.equal(retried.deliveryEvidence?.decision, 'pending');
  assert.equal(retried.nodeStates?.planner.attempt, 1);
  assert.equal(retried.nodeStates?.coder.attempt, 2);
  assert.equal(retried.nodeStates?.verify.attempt, 2);
  assert.equal(retried.nodeStates?.arch.attempt, 2);
  assert.ok((retried.agentCallCount ?? 0) > (done.agentCallCount ?? 0));
});

test('原版同样通过的检查不能证明缺陷已修复', async context => {
  const { app, wait, root } = setup(context);
  const created = await app.createAndStartRun({
    instruction: '改文案', workflowGraph: SCENARIOS[0], repoPath: path.join(root, 'original'), topology: 'scheme_a',
    roleBindings: createDefaultRoleBindings('dry_run_sim'), switches: DEFAULT_AUTOMATION_SWITCHES,
    acceptance: { criteria: '', command: 'git rev-parse HEAD', compareBaseline: true },
  });
  const run = await wait(created.id, 'waiting_human_arbitration');
  assert.equal(run.deliveryEvidence?.baseline?.status, 'passed');
  assert.equal(run.deliveryEvidence?.commandStatus, 'blocked');
  assert.equal(run.deliveryEvidence?.decision, 'pending');
  assert.match(run.deliveryEvidence!.output!, /未在原版复现/);
});

test('重跑编码保留并行分支，重跑复核不重复编码，拒绝失效的节点缓存', async context => {
  const { app, db, wait, root, gitMgr } = setup(context);
  const workflowGraph = structuredClone(WORKFLOW_TIER_CATALOG.tier2.fable[2]);
  workflowGraph.nodes.find(node => node.id === 'plan-gate')!.config.requireHumanApproval = false;
  const { id } = await app.createAndStartRun({ instruction: '并行完成后端与前端', workflowGraph,
    repoPath: path.join(root, 'parallel'), topology: 'scheme_a', roleBindings: createDefaultRoleBindings('dry_run_sim'),
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, enableAutoSopRouting: false } });
  const first = await wait(id, 'ready_to_merge');
  assert.ok(first.workflowRuntime?.cache?.targets.opus);
  const restored = new ControlPlaneOrchestrator({ db, gitMgr, agyBridgeScriptPath: '' });
  await assert.rejects(restored.rerunWorkflowNode(id, 'planner'), /请选择/);
  await restored.rerunWorkflowNode(id, 'opus');
  const second = await wait(id, 'ready_to_merge');
  assert.equal(second.workflowRuntime?.replay?.sequence, 1);
  for (const retained of ['planner', 'commander', 'astra']) {
    assert.ok(second.workflowRuntime?.replay?.reused.includes(retained));
    assert.equal(second.nodeStates?.[retained].calls, first.nodeStates?.[retained].calls);
  }
  for (const repeated of ['opus', 'verify', 'arch', 'eng', 'code-gate', 'delivery'])
    assert.ok(second.nodeStates![repeated].attempt! > first.nodeStates![repeated].attempt!, repeated);
  assert.deepEqual(second.finalChangedFiles?.sort(), ['backend/service.ts', 'frontend/client.ts']);
  assert.equal(second.checkpoints.length, first.checkpoints.length);
  await restored.rerunWorkflowNode(id, 'arch');
  const third = await wait(id, 'ready_to_merge');
  assert.equal(third.workflowRuntime?.replay?.sequence, 2);
  assert.equal(third.nodeStates!.arch.calls, second.nodeStates!.arch.calls! + 1);
  assert.equal(third.nodeStates!.opus.calls, second.nodeStates!.opus.calls);
  assert.equal(third.nodeStates!.eng.calls, second.nodeStates!.eng.calls);
  assert.equal(third.nodeStates!.verify.attempt, second.nodeStates!.verify.attempt);
  assert.equal(third.rounds.at(-1)?.crossReviews.length, second.rounds.at(-1)?.crossReviews.length);
  const changed = structuredClone(third);
  changed.workflowGraph!.nodes[0].config.customPrompt = '变动';
  db.upsertRun(changed);
  await assert.rejects(app.rerunWorkflowNode(id, 'opus'), /失效/);
  db.upsertRun(third);
  fs.writeFileSync(path.join(third.worktreePath, 'manual.txt'), 'manual');
  await assert.rejects(app.rerunWorkflowNode(id, 'opus'), /未提交/);
  await gitMgr.commitAll(third.worktreePath, 'test: 模拟手动修改');
  await assert.rejects(app.rerunWorkflowNode(id, 'opus'), /失效/);
  db.upsertRun({ ...third, status: 'completed_merged' });
  await assert.rejects(app.rerunWorkflowNode(id, 'opus'), /尚未合并/);
});

test('并行节点可同时申请与清理工作树，单次失败不会阻塞后续创建', async t => {
  const { gitMgr, root } = setup(t);
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  await runGit(['init', '-q'], repo);
  await runGit(['-c','user.name=Trio Test','-c','user.email=trio@example.invalid','commit','--allow-empty','-m','test(git): 创建并发任务基线'], repo);
  const sha = await runGit(['rev-parse','HEAD'], repo);
  const tasks = Array.from({length: 4}, (_, i) => gitMgr.createChildWorktree(repo,'parallel','graph-'+i,sha));
  const invalid = assert.rejects(runGit(['worktree','remove','does-not-exist'], repo));
  const last = gitMgr.createChildWorktree(repo,'parallel','graph-last',sha);
  const [children, final] = await Promise.all([Promise.all(tasks),last,invalid]);
  await Promise.all([...children, final].map(async child => {
    assert.equal(await runGit(['rev-parse','HEAD'], child.worktreePath),sha);
    await gitMgr.removeChildWorktree(repo, child.worktreePath, child.branchName);
  }));
  assert.equal((await runGit(['worktree','list','--porcelain'],repo)).split('\n').filter(line=>line.startsWith('worktree ')).length,1);
});

test('剔除拒绝未展示的本地修改、暂存和无关草稿，不覆盖文件或提交', async context => {
  const { app, run } = await quickTask(context);
  const tree = run.worktreePath;
  const target = run.finalChangedFiles![0];
  const draft = path.join(tree, 'unrelated.txt');
  const discard = () => app.discardRunFile(run.id, target, run.finalDiffSha);
  fs.writeFileSync(draft, 'private');
  await assert.rejects(discard(), /未提交/);
  fs.unlinkSync(draft);
  fs.writeFileSync(path.join(tree, target), 'local');
  await assert.rejects(discard(), /未提交/);
  await runGit(['add', '--', target], tree);
  await assert.rejects(discard(), /未提交/);
  assert.equal(fs.readFileSync(path.join(tree, target), 'utf8'), 'local');
  assert.equal(await runGit(['rev-parse', 'HEAD'], tree), run.finalDiffSha);
});

test('暂停后切换沙箱分支或改动提交不能继续写入，剔除后重验并阻止错误自动合并', async context => {
  const { app, root, db, wait, gitMgr } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  graph.edges = graph.edges.filter(edge => edge.target !== 'delivery');
  const link = (source: string, target: string, sourcePort = 'workspace', targetPort = sourcePort) =>
    graph.edges.push({ id: 'link' + graph.edges.length, source, target, sourcePort, targetPort });
  graph.nodes.push(makeWorkflowNode('shell_verify', 'verify', 0, 0, 'verify', {
    commands: ['node -e "if(!require(\'fs\').existsSync(\'sample.txt\'))process.exit(9)"'], usePlanVerificationCommands: false,
  }));
  link('coder', 'verify');
  for (const [review, gate, source] of [['r1', 'gate1', 'verify'], ['r2', 'gate2', 'gate1']]) {
    graph.nodes.push(makeWorkflowNode('reviewer', review, 0, 0, review,
      { auditFocus: review === 'r1' ? 'architecture' : 'algorithm' }),
      makeWorkflowNode('code_consensus_gate', gate, 0, 0, gate, { maxReworkLoops: 1 }));
    link(source, review);
    link(source, gate);
    link(review, gate, 'verdict', 'verdicts');
  }
  link('gate2', 'delivery');
  graph.nodes.find(n => n.id === 'delivery')!.config.autoMergeOnPass = true;
  const repoPath = path.join(root, 'gates');
  let reviews = 0;
  let writes = 0;
  context.mock.method(app as any, 'invokeRunAgent', async (id: string, opts: { purposeTag: string; cwd: string }) => {
    if (opts.purposeTag.startsWith('cross_review')) {
      if (++reviews === 2) {
        app.pauseRun(id);
        throw new DOMException('pause', 'AbortError');
      }
      return { finalText: JSON.stringify({ approved: true, summary: 'ok', findings: [] }) };
    }
    if (++writes === 1) fs.writeFileSync(path.join(opts.cwd, 'sample.txt'), 'GOOD');
    fs.writeFileSync(path.join(opts.cwd, 'page.txt'), 'requires sample.txt');
    return { finalText: 'done' };
  });
  const { id } = await app.createAndStartRun({ repoPath, instruction: 'modify code', topology: 'scheme_a',
    roleBindings: createDefaultRoleBindings('dry_run_sim'), workflowGraph: graph,
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: true, requirePlanApproval: false, enableAutoSopRouting: false },
    acceptance: { criteria: '', command: 'git rev-parse HEAD', compareBaseline: false } });
  const paused = await wait(id, 'paused');
  const tree = paused.worktreePath;
  const git = (...args: string[]) => runGit(args, tree);
  const original = await git('rev-parse', 'HEAD');
  await git('switch', '-c', 'manual-work');
  fs.writeFileSync(path.join(tree, 'draft.txt'), 'local draft');
  await app.resumeRun(id);
  assert.match((await wait(id, 'failed')).statusMessage, /分支/);
  assert.equal(await git('rev-parse', 'HEAD'), original);
  await git('switch', paused.integrationBranch);
  await app.resumeRun(id);
  assert.match((await wait(id, 'failed')).statusMessage, /内容已经变化/);
  const manual = await gitMgr.commitAll(tree, 'test(git): 保留手工草稿');
  await app.resumeRun(id);
  assert.match((await wait(id, 'failed')).statusMessage, /内容已经变化/);
  assert.equal(reviews, 2);
  await git('branch', 'draft-copy', manual);
  await git('reset', '--hard', original);
  await app.discardRunFile(id, 'sample.txt', original);
  assert.equal(db.getRun(id)!.nodeStates?.verify.status, 'pending');
  await app.resumeRun(id);
  const result = await wait(id, 'waiting_human_arbitration');
  assert.ok(result.nodeStates!.verify.attempt! > 1);
  assert.equal(result.nodeStates!.verify.status, 'failed');
  assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), paused.baselineSha);
  assert.ok(!fs.existsSync(path.join(repoPath, 'page.txt')));
});

test('重跑与合并中拒绝删除，删除后延迟广播不能重新创建任务', async context => {
  const { app, db, run, wait } = await quickTask(context);
  const rerun = app.rerunFromCheckpoint(run.id, 'baseline');
  await assert.rejects(app.deleteRun(run.id), /操作结束后删除/);
  await rerun;
  const ready = await wait(run.id, 'ready_to_merge');
  const merge = app.mergeRunToMainRepo(run.id, ready.finalDiffSha);
  await assert.rejects(app.deleteRun(run.id), /操作结束后删除/);
  const result = await merge;
  assert.equal(result.status, 'completed_merged');
  await app.deleteRun(run.id);
  app['broadcastRun'](result);
  assert.equal(db.getRun(run.id), null);
  assert.equal(db.listEvents(run.id).length, 0);
});

test('终端校验留空仅重试，填写指导或普通消息均将要求交给当前轮编码', async context => {
  const { app, root, wait } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  const verify = makeWorkflowNode('shell_verify', 'verify', 0, 0, 'verify',
    { commands: ['node -e "if(!require(\'fs\').existsSync(\'correct.txt\'))process.exit(9)"'], usePlanVerificationCommands: false });
  graph.nodes.push(verify);
  const edge = graph.edges.find(e => e.target === 'delivery')!;
  edge.target = 'verify';
  graph.edges.push({ ...edge, id: 'verify-delivery', source: 'verify', target: 'delivery' });
  const prompt = '写入 correct.txt 并修好校验';
  let calls = 0;
  context.mock.method(app as any, 'invokeRunAgent', async (_: string, opts: { cwd: string; userPrompt: string }) => {
    calls++;
    fs.writeFileSync(path.join(opts.cwd, opts.userPrompt.includes(prompt) ? 'correct.txt' : 'sample.txt'), 'done');
    return { finalText: 'done' };
  });
  for (const message of [true, false]) {
    calls = 0;
    const { id } = await app.createAndStartRun({ repoPath: path.join(root, String(message)), instruction: '修改按钮颜色',
      topology: 'scheme_a', roleBindings: createDefaultRoleBindings('dry_run_sim'), workflowGraph: graph,
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false, requirePlanApproval: false } });
    assert.equal((await wait(id, 'waiting_human_arbitration')).workflowRuntime?.waiting?.kind, 'verify');
    await app.resolveHumanArbitration(id, 'retry_more_loops');
    assert.equal((await wait(id, 'waiting_human_arbitration')).nodeStates!.verify.attempt, 2);
    assert.equal(calls, 1);
    if (message) await app.sendRunMessage(id, { mode: 'queue', prompt });
    else await app.resolveHumanArbitration(id, 'retry_more_loops', prompt);
    assert.equal((await wait(id, 'ready_to_merge')).rounds[0].verificationStatus, 'passed');
    assert.equal(calls, 2);
  }
});

test('人工豁免只作用于该次终审，仍要执行后置命令并分别显示双终审意见', async context => {
  const { app, root, db, wait } = setup(context);
  context.mock.method(app as any, 'invokeRunAgent', async (_: string, opts: { purposeTag: string; cwd: string; binding: { modelSpecId: string } }) => {
    if (opts.purposeTag === 'final_audit_astra') {
      const passed = opts.binding.modelSpecId === 'neon';
      return { finalText: JSON.stringify({ passed, executiveSummary: passed ? 'SECOND_APPROVED' : 'FIRST_REJECTED',
        residualRisks: passed ? [] : ['FIRST_RISK'] }) };
    }
    fs.writeFileSync(path.join(opts.cwd, 'feature.txt'), 'new');
    return { finalText: 'done' };
  });
  for (const dual of [true, false]) {
    const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
    Object.assign(graph.nodes.find(n => n.id === 'delivery')!.config, { enableFinalAudit: true,
      finalAuditorModelSpecId: 'astra', postVerifyCommands: [dual ? 'git rev-parse HEAD' : 'node -e "process.exit(8)"'] });
    if (dual) {
      graph.nodes.push(makeWorkflowNode('delivery_output', 'second', 0, 0, 'Second',
        { enableFinalAudit: true, finalAuditorModelSpecId: 'neon' }));
      graph.edges.push({ id: 'second-out', source: 'coder', sourcePort: 'workspace', target: 'second', targetPort: 'workspace' });
    }
    const { id } = await app.createAndStartRun({ repoPath: path.join(root, String(dual)), instruction: 'modify feature',
      topology: 'scheme_a', roleBindings: createDefaultRoleBindings('dry_run_sim'), workflowGraph: graph,
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false, requirePlanApproval: false } });
    await wait(id, 'waiting_human_arbitration');
    await app.resolveHumanArbitration(id, 'force_pass_round');
    const result = await wait(id, dual ? 'ready_to_merge' : 'failed');
    assert.equal(db.listEvents(id).filter(e => e.kind === 'command').length, 1);
    if (!dual) {
      assert.match(result.statusMessage, /后置校验失败/);
      continue;
    }
    const doc = (await app.exportPrBundle(id)).prMarkdown;
    assert.match(doc, /Astra[\s\S]*FAILED \(human override\)[\s\S]*FIRST_REJECTED[\s\S]*FIRST_RISK[\s\S]*Neon[\s\S]*PASSED[\s\S]*SECOND_APPROVED/);
    for (const { html } of await renderDeliveryViews(result)) {
      assert.match(html, /Astra[\s\S]*终审未通过，人工放行[\s\S]*FIRST_RISK[\s\S]*Neon[\s\S]*终局签发通过/);
    }
  }
});

test('无交叉复核的导出列出实际改动、校验豁免、验收失败与交付版本', async context => {
  const { app, root, wait } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  const command = 'node -e "process.exit(3)"';
  graph.nodes.push(makeWorkflowNode('shell_verify', 'verify', 0, 0, 'verify',
    { commands: [command], usePlanVerificationCommands: false }));
  const edge = graph.edges.find(e => e.target === 'delivery')!;
  edge.target = 'verify';
  graph.edges.push({ ...edge, id: 'verify-delivery', source: 'verify', target: 'delivery' });
  const { id } = await app.createAndStartRun({ repoPath: path.join(root, 'report'), instruction: '修改按钮颜色',
    topology: 'scheme_a', roleBindings: createDefaultRoleBindings('dry_run_sim'), workflowGraph: graph,
    acceptance: { criteria: '', command, compareBaseline: false },
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false, requirePlanApproval: false } });
  for (const kind of ['verify', 'acceptance']) {
    assert.equal((await wait(id, 'waiting_human_arbitration')).workflowRuntime?.waiting?.kind, kind);
    await app.resolveHumanArbitration(id, 'force_pass_round');
  }
  const row = await wait(id, 'ready_to_merge');
  const { prMarkdown } = await app.exportPrBundle(id);
  assert.ok(row.finalChangedFiles!.length > 0);
  assert.ok(prMarkdown.includes('| - | ' + row.finalChangedFiles!.length + ' | N/A'));
  assert.ok(prMarkdown.includes(row.finalDiffSha!));
  assert.match(prMarkdown, /Verification: waived/);
  assert.match(prMarkdown, /Acceptance command\*\*: failed/);
  assert.match(prMarkdown, /Acceptance decision\*\*: waived/);
});

test('零改动结束的时间线不宣称已合并', async context => {
  const { app, root, wait } = setup(context);
  context.mock.method(app as any, 'invokeRunAgent', async () => ({ finalText: '无需改动' }));
  const { id } = await app.createAndStartRun({ repoPath: path.join(root, 'empty'), instruction: '确认内容',
    topology: 'scheme_a', roleBindings: createDefaultRoleBindings('dry_run_sim'),
    workflowGraph: structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!),
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false, requirePlanApproval: false } });
  const run = await wait(id, 'completed_merged');
  const [{ html }] = await renderDeliveryViews(run);
  assert.equal(run.mergedCommitSha, undefined);
  assert.match(html, /已完成，无文件变更/);
  assert.doesNotMatch(html, /已成功合并回|已合并/);
});

test('项目误选 Git 子目录时不初始化父仓，旧记录也不能覆盖根目录本地文件', async context => {
  const { root, gitMgr } = setup(context);
  const repo = path.join(root, 'parent');
  const nested = path.join(repo, 'nested');
  fs.mkdirSync(nested, { recursive: true });
  await initTestRepository(repo);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'sample-cache.txt\n');
  fs.writeFileSync(path.join(repo, 'sample-cache.txt'), 'local stash');
  await assert.rejects(gitMgr.createRunSandbox(nested, 'nested-start'), /仓库根目录/);
  await assert.rejects(runGit(['rev-parse', '--verify', 'HEAD'], repo));
  assert.equal(await runGit(['diff', '--cached', '--name-only'], repo), '');
  assert.equal(fs.existsSync(path.join(nested, '.gitignore')), false);
  await gitMgr.commitAll(repo, 'test(git): 提交父仓忽略规则');
  const task = await gitMgr.createRunSandbox(repo, 'whole-repo');
  const tree = task.worktreePath;
  fs.writeFileSync(path.join(tree, 'sample-cache.txt'), 'incoming data');
  await runGit(['add', '-f', 'sample-cache.txt'], tree);
  const sha = await gitMgr.commitAll(tree, 'test(git): 添加同名文件');
  await assert.rejects(gitMgr.assertTaskWorktree(nested, tree, task.integrationBranch), /仓库根目录/);
  await assert.rejects(gitMgr.mergeBackToMainRepo(nested, task.integrationBranch, 'test', task.sourceBranch, sha, task.baselineSha), /仓库根目录/);
  await assert.rejects(gitMgr.mergeBackToMainRepo(repo, task.integrationBranch, 'test', task.sourceBranch, sha, task.baselineSha), /忽略/);
  assert.equal(await runGit(['rev-parse', 'HEAD'], repo), task.baselineSha);
  assert.equal(fs.readFileSync(path.join(repo, 'sample-cache.txt'), 'utf8'), 'local stash');
});

test('交叉复核时立即插话保留本轮提交，再次编码仍保护外部草稿', async context => {
  const { app, root, wait, db } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  const edge = graph.edges.find(e => e.target === 'delivery')!;
  edge.target = 'gate';
  graph.nodes.push(makeWorkflowNode('reviewer', 'review', 0, 0, 'review', { auditFocus: 'architecture' }),
    makeWorkflowNode('code_consensus_gate', 'gate', 0, 0, 'gate', { maxReworkLoops: 1 }));
  graph.edges.push({ ...edge, id: 'review-in', target: 'review' },
    { id: 'verdict', source: 'review', sourcePort: 'verdict', target: 'gate', targetPort: 'verdicts' },
    { ...edge, id: 'to-delivery', source: 'gate', target: 'delivery' });
  let reviews = 0, writes = 0, dirty = false;
  const prompt = 'change description 141';
  context.mock.method(app as any, 'invokeRunAgent', async (id: string, opts: { cwd: string; purposeTag: string; userPrompt: string }) => {
    if (opts.purposeTag.startsWith('cross_review')) {
      if (++reviews === 1) {
        if (dirty) fs.writeFileSync(path.join(db.getRun(id)!.worktreePath, 'local.txt'), 'draft');
        await app.sendRunMessage(id, { mode: 'steer', prompt });
        throw new DOMException('steer', 'AbortError');
      }
      return { finalText: JSON.stringify({ approved: true, summary: 'ok', findings: [] }) };
    }
    const original = path.join(opts.cwd, 'feature.txt');
    if (++writes === 1) fs.writeFileSync(original, 'first');
    else {
      assert.match(opts.userPrompt, /change description 141/);
      assert.equal(fs.readFileSync(original, 'utf8'), 'first');
      fs.writeFileSync(original, 'updated');
    }
    return { finalText: 'done' };
  });
  for (dirty of [false, true]) {
    reviews = writes = 0;
    const { id } = await app.createAndStartRun({ repoPath: path.join(root, 'steer-' + dirty),
      instruction: '修改按钮颜色', topology: 'scheme_a', workflowGraph: graph,
      roleBindings: createDefaultRoleBindings('dry_run_sim'),
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false, requirePlanApproval: false } });
    const row = await wait(id, dirty ? 'failed' : 'ready_to_merge');
    assert.equal(writes, dirty ? 1 : 2);
    assert.equal(reviews, writes);
    assert.equal(row.followUps?.at(-1)?.prompt, prompt);
    if (dirty) {
      assert.match(row.statusMessage, /内容已经变化/);
      assert.equal(fs.readFileSync(path.join(row.worktreePath, 'local.txt'), 'utf8'), 'draft');
    } else assert.match(row.finalDiffPatch!, /updated/);
  }
});

test('延迟送达的暂停或继续不能重新打开待合并、已合并或已撤销任务', async context => {
  const { app, db, run, repoPath } = await quickTask(context);
  for (const status of ['ready_to_merge', 'completed_merged', 'reverted'] as const) {
    if (status === 'completed_merged') await app.mergeRunToMainRepo(run.id, run.finalDiffSha);
    if (status === 'reverted') await app.revertMergedRun(run.id);
    const before = await runGit(['rev-parse', 'HEAD'], repoPath);
    assert.equal(app.pauseRun(run.id).status, status);
    assert.equal((await app.resumeRun(run.id)).status, status);
    assert.equal(db.getRun(run.id)!.status, status);
    assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), before);
  }
});

test('验收、终审和交付后置命令改写文件后必须在新版本上复验', async context => {
  const { app, root, wait } = setup(context);
  const command = "node -e \"if(require('fs').readFileSync('sample.txt','utf8')!=='GOOD')process.exit(9)\"";
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { cwd: string; purposeTag: string }) => {
    if (opts.purposeTag === 'final_audit_astra')
      return { finalText: JSON.stringify({ passed: false, executiveSummary: 'check again', residualRisks: ['issue'] }) };
    fs.writeFileSync(path.join(opts.cwd, 'sample.txt'), 'GOOD');
    return { finalText: 'done' };
  });
  for (const mode of ['acceptance', 'final', 'post']) {
    const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
    const delivery = graph.nodes.find(n => n.id === 'delivery')!;
    if (mode === 'final') Object.assign(delivery.config, { enableFinalAudit: true, finalAuditorModelSpecId: 'astra' });
    if (mode === 'post') delivery.config.postVerifyCommands = ["node -e \"require('fs').writeFileSync('sample.txt','BAD')\""];
    graph.nodes.push(makeWorkflowNode('shell_verify', 'verify', 0, 0, 'verify',
      { commands: [command], usePlanVerificationCommands: false }));
    const edge = graph.edges.find(e => e.target === 'delivery')!;
    edge.target = 'verify';
    graph.edges.push({ ...edge, id: 'verify-delivery', source: 'verify', target: 'delivery' });
    const repoPath = path.join(root, mode);
    const { id } = await app.createAndStartRun({ repoPath, instruction: '更新 sample', topology: 'scheme_a',
      workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
      acceptance: { criteria: '核实 sample', command: '', compareBaseline: false },
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false, requirePlanApproval: false } });
    if (mode === 'post') {
      const changed = await wait(id, 'paused');
      assert.equal(changed.rounds[0].verificationStatus, undefined);
      await app.resumeRun(id);
    } else {
      const first = await wait(id, 'waiting_human_arbitration');
      assert.equal(first.workflowRuntime?.waiting?.kind, mode);
      assert.equal(first.rounds[0].verificationStatus, 'passed');
      fs.writeFileSync(path.join(first.worktreePath, 'sample.txt'), 'BAD');
      await app.resolveHumanArbitration(id, mode === 'acceptance' ? 'retry_more_loops' : 'force_pass_round');
    }
    const result = await wait(id, 'waiting_human_arbitration');
    assert.equal(result.workflowRuntime?.waiting?.kind, 'verify');
    assert.equal(result.nodeStates!.verify.attempt, 2);
    assert.equal(result.rounds[0].verificationStatus, 'failed');
    assert.equal(result.rounds[0].latestCommitSha, undefined);
    assert.equal(result.workflowRuntime?.finalForced?.length, 0);
    assert.equal(result.deliveryEvidence, undefined);
    assert.equal(result.finalAudit, undefined);
    await assert.rejects(app.mergeRunToMainRepo(id), /未完成/);
    assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), result.baselineSha);
  }
});

test('并行分支返工使其他分支的校验和复核失效，失败版本不能自动合并', async context => {
  const { app, root, wait } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  const task = graph.edges.find(e => e.target === 'coder')!;
  graph.edges = [task, { ...task, id: 'to-b', target: 'b' }];
  const link = (source: string, target: string, sourcePort = 'workspace', targetPort = sourcePort) =>
    graph.edges.push({ id: 'link' + graph.edges.length, source, target, sourcePort, targetPort });
  graph.nodes.find(n => n.id === 'coder')!.config.userPromptTemplate = 'WRITE_NOTES';
  graph.nodes.find(n => n.id === 'delivery')!.config.autoMergeOnPass = true;
  graph.nodes.push(makeWorkflowNode('coder', 'b', 0, 0, 'color', { userPromptTemplate: 'WRITE_COLOR' }),
    makeWorkflowNode('shell_verify', 'verify', 0, 0, 'verify', { commands: ['git grep -q "blue" -- color.txt'], usePlanVerificationCommands: false }),
    makeWorkflowNode('reviewer', 'review', 0, 0, 'review', { auditFocus: 'architecture' }),
    makeWorkflowNode('code_consensus_gate', 'gate', 0, 0, 'gate', { maxReworkLoops: 1 }));
  link('coder', 'verify');
  link('verify', 'delivery');
  link('b', 'review');
  link('b', 'gate');
  link('review', 'gate', 'verdict', 'verdicts');
  link('gate', 'delivery');
  let reviews = 0, writes = 0;
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { cwd: string; purposeTag: string; userPrompt: string }) => {
    if (opts.purposeTag.startsWith('cross_review')) {
      const approved = ++reviews > 1;
      return { finalText: JSON.stringify({ approved, summary: 'review', findings: approved ? [] :
        [{ severity: 'blocker', file: 'color.txt', detail: 'color', suggestedFix: 'FIX_COLOR' }] }) };
    }
    if (opts.userPrompt.includes('WRITE_NOTES')) fs.writeFileSync(path.join(opts.cwd, 'notes.txt'), 'notes');
    else {
      writes++;
      if (writes === 2) assert.match(opts.userPrompt, /FIX_COLOR/);
      fs.writeFileSync(path.join(opts.cwd, 'color.txt'), writes === 1 ? 'blue' : 'grey');
    }
    return { finalText: 'done' };
  });
  const repoPath = path.join(root, 'parallel');
  const { id } = await app.createAndStartRun({ repoPath, instruction: 'modify color', topology: 'scheme_a',
    workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: true, requirePlanApproval: false },
    acceptance: { criteria: '', command: 'git rev-parse HEAD', compareBaseline: false } });
  const row = await wait(id, 'waiting_human_arbitration');
  assert.equal(row.workflowRuntime?.waiting?.kind, 'verify');
  assert.equal(row.nodeStates!.verify.attempt, 2);
  assert.equal(row.nodeStates!.coder.attempt, 1);
  assert.equal(row.nodeStates!.verify.status, 'waiting');
  assert.equal(row.rounds[0].verificationStatus, 'failed');
  assert.equal(writes, 2);
  assert.equal(reviews, 2);
  assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), row.baselineSha);
});

test('方案会审有阻断时保留豁免，正常例行审批仍可自动合并，自定义模板收到重排意见', async context => {
  const { app, root, wait } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  const delivery = graph.nodes.find(n => n.id === 'delivery')!;
  delivery.config.autoMergeOnPass = true;
  graph.nodes.push(makeWorkflowNode('planner', 'planner', 0, 0, 'planner', { userPromptTemplate: 'Design {{task}}' }),
    makeWorkflowNode('reviewer', 'design', 0, 0, 'design', { auditFocus: 'algorithm' }),
    makeWorkflowNode('plan_consensus_gate', 'pg', 0, 0, 'pg', { maxLoops: 1, requireHumanApproval: true }),
    makeWorkflowNode('shell_verify', 'verify', 0, 0, 'verify', { commands: ['git rev-parse HEAD'], usePlanVerificationCommands: false }));
  graph.edges[0].target = 'planner';
  graph.edges.find(e => e.target === 'delivery')!.target = 'verify';
  const link = (source: string, target: string, sourcePort: string, targetPort = sourcePort) =>
    graph.edges.push({ id: 'edge' + graph.edges.length, source, target, sourcePort, targetPort });
  link('planner', 'design', 'plan');
  link('planner', 'pg', 'plan');
  link('design', 'pg', 'verdict', 'verdicts');
  link('pg', 'coder', 'plan');
  link('verify', 'delivery', 'workspace');
  let approved = false;
  const plans: string[] = [];
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { purposeTag: string; userPrompt: string; cwd: string }) => {
    if (opts.purposeTag === 'stage1_plan') {
      plans.push(opts.userPrompt);
      return { finalText: JSON.stringify({ summary: 'plan', rounds: [{ objective: 'update files' }] }) };
    }
    if (opts.purposeTag.includes('plan_audit')) return { finalText: JSON.stringify({ approved, summary: 'review',
      findings: approved ? [] : [{ severity: 'blocker', file: 'index', detail: 'needs work', suggestedFix: 'revise' }] }) };
    fs.writeFileSync(path.join(opts.cwd, 'feature.txt'), 'done');
    return { finalText: 'done' };
  });
  for (approved of [false, true]) {
    const repoPath = path.join(root, 'plan-' + approved);
    const { id } = await app.createAndStartRun({ repoPath, instruction: 'modify code', topology: 'scheme_a',
      workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: true, requirePlanApproval: true },
      acceptance: { criteria: '', command: 'git rev-parse HEAD', compareBaseline: false } });
    await wait(id, 'waiting_plan_approval');
    if (!approved) {
      await app.approvePlanAndContinue(id, { replan: true, feedback: 'REPLAN_FEEDBACK password: ' + 'plan_example' });
      const revised = await wait(id, 'waiting_plan_approval');
      assert.ok(!JSON.stringify([revised, plans]).includes('plan_example'));
      assert.equal(revised.maskedSecretsCount, 1);
      assert.match(plans.at(-1)!, /REPLAN_FEEDBACK/);
    }
    await app.approvePlanAndContinue(id);
    const row = await wait(id, approved ? 'completed_merged' : 'ready_to_merge');
    assert.equal(row.planConsensusPassed, approved);
    assert.equal(row.nodeStates!.pg.status, approved ? 'passed' : 'waived');
    assert.equal(fs.existsSync(path.join(repoPath, 'feature.txt')), approved);
    if (!approved) {
      assert.ok(!canLearnWorkflowSop(row));
      assert.equal(row.workflowRuntime!.cache, undefined);
      assert.match((await app.exportPrBundle(id)).prMarkdown, /Plan review.*human override/);
    }
  }
});

test('项目 SOP 定时任务找回原仓，防止历史活跃任务重复派发，失败不写入成功时间', async context => {
  const { app, db, run, repoPath, root } = await quickTask(context);
  const { SopScheduler, scheduleRepoPath } = await import('../electron/core/sopScheduler.ts');
  const { parseSkillMarkdownToSop } = await import('../electron/core/sopEngine.ts');
  const scheduler = new SopScheduler({ db, orchestrator: app });
  const now = new Date('2026-12-22T02:00:00Z');
  const sop = { ...parseSkillMarkdownToSop('---\nname: inspect\n---\n## 标准步骤\n1. 核对: 标记内容'),
    projectKey: sopProjectKey(repoPath), authorizedForDeepseek: true, sourceRunId: run.id,
    schedule: { enabled: true, intervalMinutes: 15, defaultInstruction: '核对示例' } };
  db.upsertSopPlaybook(sop);
  assert.throws(() => scheduleRepoPath(db, { ...sop, schedule: { ...sop.schedule, targetRepoPath: root } }), /原项目/);
  db.upsertRun({ ...run, id: 'existing', matchedSopId: sop.id, status: 'executing_round', createdAt: '2020-01-01T00:00:00Z' });
  for (let i = 0; i < 52; ++i) db.upsertRun({ ...run, id: 'newer-' + i, status: 'completed_merged' });
  const paths: string[] = [];
  context.mock.method(app, 'createAndStartRun', async ({ repoPath: project }: { repoPath: string }) => {
    paths.push(project);
    if (paths.length === 1) throw new Error('fixture');
    await delay(10);
    return run;
  });
  assert.deepEqual(await scheduler.tickNow(now), []);
  assert.equal(paths.length, 0);
  db.deleteRun('existing');
  assert.deepEqual(await scheduler.tickNow(now), []);
  assert.equal(db.getSopPlaybook(sop.id)?.schedule?.lastTriggeredAt, undefined);
  assert.equal(db.getSopPlaybook(sop.id)?.schedule?.nextTriggerAt, undefined);
  assert.deepEqual((await Promise.all([scheduler.tickNow(now), scheduler.tickNow(now)])).flat(), [run.id]);
  assert.deepEqual(paths, [repoPath, repoPath]);
  assert.equal(db.getSopPlaybook(sop.id)?.schedule?.lastTriggeredAt, now.toISOString());
  assert.equal(db.getSopPlaybook(sop.id)?.schedule?.nextTriggerAt, '2026-12-22T02:15:00.000Z');
  assert.deepEqual(await scheduler.tickNow(now), []);
});

test('长任务读取最新一页日志并保持先后顺序', context => {
  const { db } = setup(context);
  for (let index = 1; index <= 1001; index++) {
    db.appendEvent({ runId: 'log', kind: 'phase', title: 'event-' + index, content: '', timestamp: new Date().toISOString() });
  }
  const latest = db.listEvents('log', 800);
  assert.equal(latest.length, 800);
  assert.equal(latest[0].title, 'event-202');
  assert.equal(latest.at(-1)?.title, 'event-1001');
  assert.deepEqual(db.listEvents('log', 2).map(evt => evt.title), ['event-1000', 'event-1001']);
});

test('修改通道上游模型后拒绝复用旧节点，运行快照不含通道密钥', async context => {
  const { app, db, root, wait } = setup(context);
  const route = (modelId: string) => ({ kind: 'api' as const, baseUrl: 'http://127.0.0.1:1/v1',
    apiKey: 'TEST_MODEL_ROUTE_ONLY', protocol: 'openai_compatible' as const, modelId });
  db.saveConfig({ modelRoutes: { neon: [route('sample-A')] } });
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  graph.nodes.find(n => n.id === 'coder')!.config.modelSpecId = 'neon';
  const { id } = await app.createAndStartRun({ repoPath: path.join(root, 'cache'), instruction: '提交文案更新',
    topology: 'scheme_a', roleBindings: createDefaultRoleBindings('dry_run_sim'), workflowGraph: graph,
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false, requirePlanApproval: false } });
  const ready = await wait(id, 'ready_to_merge');
  assert.ok(ready.workflowRuntime?.cache?.targets.coder);
  assert.ok(!JSON.stringify(ready.workflowRuntime).includes('TEST_MODEL_ROUTE_ONLY'));
  db.saveConfig({ modelRoutes: { neon: [route('sample-B')] } });
  await assert.rejects(app.rerunWorkflowNode(id, 'coder'), /缓存已失效/);
  assert.equal(db.getRun(id)?.status, 'ready_to_merge');
});

test('最后检查点重跑保留有效轮次，后续编辑和剔除必须重验', async context => {
  const { app, root, wait } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  const command = "node -e \"if(require('fs').readFileSync('sample.txt','utf8')!=='GOOD')process.exit(9)\"";
  graph.nodes.push(makeWorkflowNode('shell_verify', 'verify', 0, 0, 'verify', { commands: [command], usePlanVerificationCommands: false }));
  const edge = graph.edges.find(e => e.target === 'delivery')!;
  edge.target = 'verify';
  graph.edges.push({ ...edge, id: 'verify-delivery', source: 'verify', target: 'delivery' });
  Object.assign(graph.nodes.find(n => n.id === 'delivery')!.config,
    { enableFinalAudit: true, finalAuditorModelSpecId: 'astra', requireVerification: true });
  let writes = 0, reviews = 0;
  context.mock.method(app as any, 'invokeRunAgent', async (_: string, opts: { cwd: string; purposeTag: string }) => {
    if (opts.purposeTag === 'final_audit_astra') {
      reviews++;
      return { finalText: JSON.stringify({ passed: true, executiveSummary: 'ok', residualRisks: [] }) };
    }
    writes++;
    fs.writeFileSync(path.join(opts.cwd, 'sample.txt'), 'GOOD');
    fs.writeFileSync(path.join(opts.cwd, 'keep.txt'), 'keep');
    return { finalText: 'done' };
  });
  for (const mode of ['edit', 'discard']) {
    writes = reviews = 0;
    const repoPath = path.join(root, mode);
    const { id } = await app.createAndStartRun({ repoPath, instruction: 'modify sample', topology: 'scheme_a',
      workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false, requirePlanApproval: false } });
    await wait(id, 'ready_to_merge');
    await app.rerunFromCheckpoint(id, 'round_1_done');
    const replay = await wait(id, 'ready_to_merge');
    assert.equal(replay.workflowRuntime?.roundIndex, 0);
    assert.equal(replay.nodeStates?.verify.status, 'passed');
    assert.equal(reviews, 2);
    if (mode === 'edit') {
      fs.writeFileSync(path.join(replay.worktreePath, 'sample.txt'), 'BAD');
      assert.equal((await app.mergeRunToMainRepo(id, replay.finalDiffSha)).status, 'paused');
    } else {
      assert.equal((await app.discardRunFile(id, 'sample.txt', replay.finalDiffSha)).run.status, 'paused');
    }
    await assert.rejects(app.mergeRunToMainRepo(id), /未完成/);
    await app.resumeRun(id);
    const row = await wait(id, 'waiting_human_arbitration');
    assert.equal(row.workflowRuntime?.waiting?.kind, 'verify');
    assert.equal(row.rounds[0].verificationStatus, 'failed');
    assert.equal(writes, 1);
    assert.equal(row.finalAudit, undefined);
    assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), row.baselineSha);
  }
});

test('变基后的最后一轮以新主线为复核基线，不把其他人的提交发给模型或算进补丁', async context => {
  const { app, root, gitMgr, wait } = setup(context);
  const repoPath = path.join(root, 'rebased');
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  const edge = graph.edges.find(e => e.target === 'delivery')!;
  edge.target = 'gate';
  graph.nodes.push(makeWorkflowNode('reviewer', 'review', 0, 0, 'review', { auditFocus: 'architecture' }),
    makeWorkflowNode('code_consensus_gate', 'gate', 0, 0, 'gate', { maxReworkLoops: 1 }));
  graph.edges.push({ ...edge, id: 'review-in', target: 'review' },
    { id: 'verdict', source: 'review', sourcePort: 'verdict', target: 'gate', targetPort: 'verdicts' },
    { ...edge, id: 'to-delivery', source: 'gate', target: 'delivery' });
  const prompts: string[] = [];
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { purposeTag: string; cwd: string; userPrompt: string }) => {
    if (opts.purposeTag.startsWith('cross_review')) {
      prompts.push(opts.userPrompt);
      return { finalText: JSON.stringify({ approved: true, summary: 'ok', findings: [] }) };
    }
    fs.writeFileSync(path.join(opts.cwd, 'sample.txt'), 'revision');
    return { finalText: 'done' };
  });
  const { id } = await app.createAndStartRun({ repoPath, instruction: 'modify sample', topology: 'scheme_a',
    workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false, requirePlanApproval: false },
    acceptance: { criteria: '', command: 'git rev-parse HEAD', compareBaseline: false } });
  const ready = await wait(id, 'ready_to_merge');
  fs.writeFileSync(path.join(repoPath, 'independent.txt'), 'OTHER_TEAM_ONLY');
  const upstream = await gitMgr.commitAll(repoPath, 'test(git): 模拟上游独立改动');
  const changed = await app.mergeRunToMainRepo(id, ready.finalDiffSha);
  assert.equal(changed.status, 'paused');
  assert.equal(changed.rounds[0].baseCommitSha, upstream);
  await app.resumeRun(id);
  const latest = await wait(id, 'ready_to_merge');
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(prompts[1], /OTHER_TEAM_ONLY/);
  assert.deepEqual(latest.rounds[0].changedFiles, ['sample.txt']);
  assert.deepEqual(latest.rounds[0].crossReviews.at(-1)?.changedFiles, ['sample.txt']);
  assert.deepEqual(latest.finalChangedFiles, ['sample.txt']);
  const bundle = await app.exportPrBundle(id);
  assert.match(bundle.prMarkdown, /\| #1 \| 1 \|/);
  assert.doesNotMatch(fs.readFileSync(bundle.patchFilePath, 'utf8'), /OTHER_TEAM_ONLY/);
});

test('方案审计的输出不可充当代码复核，检查发生在创建仓库之前', async context => {
  const { app, root } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  graph.edges[0].target = 'planner';
  graph.edges.find(e => e.target === 'delivery')!.target = 'code';
  graph.nodes.push(makeWorkflowNode('planner', 'planner'),
    makeWorkflowNode('reviewer', 'shared'),
    makeWorkflowNode('plan_consensus_gate', 'design'),
    makeWorkflowNode('code_consensus_gate', 'code'));
  const link = (source: string, target: string, sourcePort: string, targetPort = sourcePort) =>
    graph.edges.push({ id: 'e' + graph.edges.length, source, target, sourcePort, targetPort });
  link('planner', 'design', 'plan');
  link('planner', 'shared', 'plan');
  link('shared', 'design', 'verdict', 'verdicts');
  link('design', 'coder', 'plan');
  link('shared', 'code', 'verdict', 'verdicts');
  link('code', 'delivery', 'workspace');
  const repoPath = path.join(root, 'invalid-shared-review');
  const create = () => app.createAndStartRun({ repoPath, instruction: 'update sample', topology: 'scheme_a',
    workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'), switches: DEFAULT_AUTOMATION_SWITCHES });
  await assert.rejects(create(), /独立的代码审计/);
  assert.equal(fs.existsSync(repoPath), false);
  graph.nodes.push(makeWorkflowNode('reviewer', 'independent'));
  graph.edges.find(edge => edge.target === 'code' && edge.source === 'shared')!.source = 'independent';
  link('planner', 'independent', 'plan');
  graph.nodes.find(node => node.id === 'design')!.config.requireHumanApproval = false;
  let reviewed = false;
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { purposeTag: string; cwd: string; userPrompt: string }) => {
    if (opts.purposeTag === 'stage1_plan') return { finalText: JSON.stringify({ rounds: [{ objective: 'test' }] }) };
    if (opts.purposeTag === 'single_direct_exec') {
      fs.writeFileSync(path.join(opts.cwd, 'actual.txt'), 'ACTUAL_CHANGED_TEXT');
      return { finalText: 'done' };
    }
    if (opts.purposeTag.startsWith('cross_review')) reviewed = opts.userPrompt.includes('ACTUAL_CHANGED_TEXT');
    return { finalText: JSON.stringify({ approved: true, summary: 'ok', findings: [] }) };
  });
  const run = await create();
  await app['pipelineStops'].get(run.id);
  assert.equal(app['db'].getRun(run.id)?.status, 'ready_to_merge');
  assert.ok(reviewed);
});

test('编码暂停、失败或正常返回时保留用户在可见沙箱写的草稿', async context => {
  const { app, db, root, wait } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  let mode = '';
  context.mock.method(app as any, 'invokeRunAgent', async (id: string, opts: { cwd: string }) => {
    const tree = db.getRun(id)!.worktreePath;
    fs.writeFileSync(path.join(opts.cwd, 'model.txt'), 'model');
    fs.writeFileSync(path.join(tree, 'original.txt'), 'edited');
    fs.writeFileSync(path.join(tree, 'draft.md'), 'untracked');
    if (mode === 'pause') {
      app.pauseRun(id);
      throw new DOMException('paused', 'AbortError');
    }
    if (mode === 'fail') throw new Error('synthetic failure');
    return { finalText: 'done' };
  });
  for (mode of ['pause', 'fail', 'success']) {
    const repoPath = path.join(root, mode);
    fs.mkdirSync(repoPath);
    fs.writeFileSync(path.join(repoPath, 'original.txt'), 'base');
    const { id } = await app.createAndStartRun({ repoPath, instruction: '写入 model.txt', topology: 'scheme_a',
      workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false, requirePlanApproval: false } });
    const row = await wait(id, mode === 'pause' ? 'paused' : 'failed');
    assert.equal(fs.readFileSync(path.join(row.worktreePath, 'original.txt'), 'utf8'), 'edited');
    assert.equal(fs.readFileSync(path.join(row.worktreePath, 'draft.md'), 'utf8'), 'untracked');
    assert.equal(fs.existsSync(path.join(row.worktreePath, 'model.txt')), false);
    assert.equal(await runGit(['rev-parse', 'HEAD'], row.worktreePath), row.baselineSha);
    assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), row.baselineSha);
    assert.equal((await runGit(['worktree', 'list', '--porcelain'], repoPath)).split('worktree ').length, 3);
  }
});

test('并行编码后置校验在合并两路输出后执行一次', async context => {
  const { app, root, wait, db } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  const first = graph.nodes.find(n => n.id === 'coder')!;
  first.config.userPromptTemplate = 'WRITE_FIRST';
  first.config.postVerifyCommands = ["node -e \"if(!require('fs').existsSync('second.txt'))process.exit(9)\""];
  graph.nodes.push(makeWorkflowNode('coder', 'second', 0, 0, 'second', { userPromptTemplate: 'WRITE_SECOND' }));
  graph.edges.push({ ...graph.edges.find(edge => edge.target === 'coder')!, id: 'second-in', target: 'second' },
    { ...graph.edges.find(edge => edge.target === 'delivery')!, id: 'second-out', source: 'second' });
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { cwd: string; userPrompt: string }) => {
    fs.writeFileSync(path.join(opts.cwd, opts.userPrompt.includes('WRITE_FIRST') ? 'first.txt' : 'second.txt'), 'done');
    return { finalText: 'done' };
  });
  const { id } = await app.createAndStartRun({ repoPath: path.join(root, 'parallel-post'), instruction: 'update files',
    topology: 'scheme_a', roleBindings: createDefaultRoleBindings('dry_run_sim'), workflowGraph: graph,
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false, requirePlanApproval: false } });
  const row = await wait(id, 'ready_to_merge');
  assert.deepEqual(row.finalChangedFiles!.sort(), ['first.txt', 'second.txt']);
  assert.equal(db.listEvents(id).filter(e => e.kind === 'command').length, 1);
});

test('回归工作流追问沿用已执行的计划命令并重新记录结果', async context => {
  const { app, root, wait } = setup(context);
  const workflowGraph = structuredClone(SCENARIOS.find(g => g.id === 'regression')!);
  const { id } = await app.createAndStartRun({ repoPath: path.join(root, 'regression'), instruction: '修改按钮颜色',
    topology: 'scheme_a', roleBindings: createDefaultRoleBindings('dry_run_sim'), workflowGraph,
    acceptance: { criteria: '', command: 'git rev-parse HEAD', compareBaseline: false },
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: false,
      enableAutoSopRouting: false } });
  const start = await wait(id, 'ready_to_merge');
  const commands = start.plan!.rounds.at(-1)!.verificationCommands;
  assert.ok(commands.length);
  await app.submitFollowUp(id, { prompt: '补一个空输入处理的回归用例' });
  const followUp = await wait(id, 'ready_to_merge');
  assert.deepEqual(followUp.plan!.rounds.at(-1)!.verificationCommands, commands);
  assert.equal(followUp.rounds.at(-1)?.verificationStatus, 'passed');
  assert.ok(followUp.rounds.at(-1)?.verificationSources?.includes('plan'));
  assert.equal(followUp.deliveryEvidence?.commandStatus, 'passed');
  assert.notEqual(followUp.deliveryEvidence?.sha, start.deliveryEvidence?.sha);
});

test('旁路汇合和仅送入复核的校验失败都阻止交付，与连线顺序无关', async context => {
  const { app, root, wait } = setup(context);
  for (const mode of ['first', 'last', 'review']) {
    const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
    graph.edges = graph.edges.filter(e => e.target !== 'delivery');
    const link = (source: string, target: string, sourcePort = 'workspace', targetPort = sourcePort) =>
      graph.edges.push({ id: 'e' + graph.edges.length, source, target, sourcePort, targetPort });
    for (const [id, command] of [['good', 'git rev-parse HEAD'], ['bad', 'node -e "process.exit(9)"']]) {
      graph.nodes.push(makeWorkflowNode('shell_verify', id, 0, 0, id, { commands: [command], usePlanVerificationCommands: false }));
      link('coder', id);
    }
    if (mode === 'review') {
      graph.nodes.push(makeWorkflowNode('reviewer', 'review'),
        makeWorkflowNode('code_consensus_gate', 'gate'));
      link('bad', 'review');
      link('good', 'gate');
      link('review', 'gate', 'verdict', 'verdicts');
      link('gate', 'delivery');
    } else {
      graph.nodes.push({ ...makeWorkflowNode('shell_verify', 'join'), bypassed: true });
      for (const id of mode === 'first' ? ['good', 'bad'] : ['bad', 'good']) link(id, 'join');
      link('join', 'delivery');
    }
    Object.assign(graph.nodes.find(n => n.id === 'delivery')!.config, { autoMergeOnPass: true, requireVerification: true });
    const repoPath = path.join(root, mode);
    const { id } = await app.createAndStartRun({ repoPath, instruction: '修改按钮文案', topology: 'scheme_a',
      workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: true, requirePlanApproval: false },
      acceptance: { criteria: '', command: 'git rev-parse HEAD', compareBaseline: false } });
    const row = await wait(id, 'waiting_human_arbitration');
    assert.equal(row.workflowRuntime?.waiting?.kind, 'verify');
    assert.equal(row.rounds[0].verificationStatus, 'failed');
    assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), row.baselineSha);
    if (mode !== 'review') assert.equal(row.workflowRuntime?.outputs.join.workspace?.verifications.length, 2);
    await app.resolveHumanArbitration(id, 'force_pass_round');
    const ready = await wait(id, 'ready_to_merge');
    assert.equal(ready.rounds[0].verificationStatus, 'waived');
    assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), row.baselineSha);
  }
});

test('导入的前置或交付后置命令未获信任时不能报通过、自动合并或提炼 SOP', async context => {
  const { app, root, wait } = setup(context);
  const { exportShareableWorkflow, importShareableWorkflow } = await import('../electron/core/workflowGraph.ts');
  const original = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  original.nodes.push(makeWorkflowNode('shell_verify', 'check', 0, 0, '验证',
    { commands: ['git rev-parse HEAD'], usePlanVerificationCommands: false }));
  const link = original.edges.find(edge => edge.target === 'delivery')!;
  link.target = 'check';
  original.edges.push({ ...link, source: 'check', target: 'delivery', id: 'out' });
  for (const mode of ['strict', 'optional', 'task', 'trusted']) {
    const graph = structuredClone(original);
    const node = graph.nodes.find(n => n.id === (mode === 'task' ? 'task' : 'delivery'))!;
    node.config.postVerifyCommands = ['node -e "process.exit(7)"'];
    Object.assign(graph.nodes.find(n => n.id === 'delivery')!.config,
      { requireVerification: mode !== 'optional', autoMergeOnPass: true });
    const workflowGraph = importShareableWorkflow(exportShareableWorkflow(graph).shareCode).graph;
    workflowGraph.nodes.find(n => n.id === 'check')!.config.untrustedFromImport = false;
    if (mode === 'trusted') workflowGraph.nodes.find(n => n.id === node.id)!.config.untrustedFromImport = false;
    const repoPath = path.join(root, mode);
    const { id } = await app.createAndStartRun({ repoPath, instruction: '更新按钮文案', topology: 'scheme_a', workflowGraph,
      roleBindings: createDefaultRoleBindings('dry_run_sim'), acceptance: { criteria: '', command: 'git rev-parse HEAD', compareBaseline: false },
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: true } });
    await app['pipelineStops'].get(id);
    let row = app['db'].getRun(id)!;
    assert.equal(row.status, mode === 'trusted' ? 'failed' : mode === 'optional' ? 'ready_to_merge' : 'waiting_human_arbitration');
    if (mode === 'trusted') assert.match(row.statusMessage, /后置校验失败/);
    else {
      assert.equal(row.rounds[0].verificationStatus, 'skipped');
      if (mode !== 'optional') {
        assert.equal(row.workflowRuntime?.waiting?.kind, 'verify');
        await app.resolveHumanArbitration(id, 'force_pass_round');
        row = await wait(id, 'ready_to_merge');
        assert.equal(row.rounds[0].verificationStatus, 'waived');
      }
      assert.notEqual(row.nodeStates?.[node.id].status, 'passed');
      assert.equal(row.workflowRuntime?.outputs[node.id].verify_log?.at(-1)?.skipped, true);
    }
    assert.equal(canLearnWorkflowSop(row), false);
    assert.equal(row.workflowRuntime?.cache, undefined);
    assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), row.baselineSha);
  }
});

test('没有规划节点的工作流在基线验收期间插话会改变首轮实际执行要求', async context => {
  const { app, root, db, wait } = setup(context);
  const seen: string[] = [];
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { userPrompt: string; cwd: string }) => {
    seen.push(opts.userPrompt);
    fs.writeFileSync(path.join(opts.cwd, 'feature.txt'), opts.userPrompt.includes('WRITE_BLUE') ? 'blue' : 'red');
    return { finalText: 'done' };
  });
  for (const mode of ['standard', 'custom']) {
    const workflowGraph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
    if (mode === 'custom') workflowGraph.nodes.find(n => n.id === 'coder')!.config.userPromptTemplate = 'Task {{task}}';
    const repoPath = path.join(root, mode);
    const { id } = await app.createAndStartRun({ repoPath, instruction: 'write red', topology: 'scheme_a',
      workflowGraph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false, requirePlanApproval: false },
      acceptance: { criteria: '', compareBaseline: true,
        command: "node -e \"setTimeout(()=>process.exit(require('fs').existsSync('feature.txt')?0:1),600)\"" } });
    for (let i = 0; i < 500 && db.getRun(id)?.status !== 'planning'; i++) await delay(20);
    assert.match(db.getRun(id)!.statusMessage, /原始提交/);
    await app.sendRunMessage(id, { mode: 'steer', prompt: 'WRITE_BLUE' });
    const done = await wait(id, 'ready_to_merge');
    assert.equal(done.rounds.length, 1);
    assert.match(seen.at(-1)!, /WRITE_BLUE/);
    assert.equal(fs.readFileSync(path.join(done.worktreePath, 'feature.txt'), 'utf8'), 'blue');
    assert.equal(done.deliveryEvidence?.commandStatus, 'passed');
    assert.equal(done.followUps?.[0].prompt, 'WRITE_BLUE');
  }
});

test('方案等待时更改沙箱不能混进首轮基线或随任务自动合并', async context => {
  const { app, root, wait, db } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  const delivery = graph.nodes.find(n => n.id === 'delivery')!;
  delivery.config.autoMergeOnPass = true;
  graph.nodes.push(makeWorkflowNode('planner', 'planner', 0, 0, 'planner', { userPromptTemplate: 'Design {{task}}' }),
    makeWorkflowNode('reviewer', 'design', 0, 0, 'design', { auditFocus: 'algorithm' }),
    makeWorkflowNode('plan_consensus_gate', 'pg', 0, 0, 'pg', { maxLoops: 1, requireHumanApproval: true }),
    makeWorkflowNode('shell_verify', 'verify', 0, 0, 'verify', { commands: ['git rev-parse HEAD'], usePlanVerificationCommands: false }));
  graph.edges[0].target = 'planner';
  graph.edges.find(e => e.target === 'delivery')!.target = 'verify';
  const link = (source: string, target: string, sourcePort: string, targetPort = sourcePort) =>
    graph.edges.push({ id: 'edge' + graph.edges.length, source, target, sourcePort, targetPort });
  link('planner', 'design', 'plan');
  link('planner', 'pg', 'plan');
  link('design', 'pg', 'verdict', 'verdicts');
  link('pg', 'coder', 'plan');
  link('verify', 'delivery', 'workspace');
  for (const mode of ['dirty', 'committed']) {
    const repoPath = path.join(root, mode);
    const { id } = await app.createAndStartRun({ repoPath, instruction: '更新文案', topology: 'scheme_a',
      workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: true, autoMergeOnPass: true },
      acceptance: { criteria: '', command: 'git rev-parse HEAD', compareBaseline: false } });
    const plan = await wait(id, 'waiting_plan_approval');
    fs.writeFileSync(path.join(plan.worktreePath, 'draft.txt'), 'draft');
    if (mode === 'committed') {
      await runGit(['add', 'draft.txt'], plan.worktreePath);
      await runGit(['commit', '-m', 'local'], plan.worktreePath);
    }
    const before = await runGit(['rev-parse', 'HEAD'], plan.worktreePath);
    await app.approvePlanAndContinue(id);
    await app['pipelineStops'].get(id);
    assert.equal(db.getRun(id)?.status, 'failed');
    assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), plan.baselineSha);
    assert.equal(await runGit(['rev-parse', 'HEAD'], plan.worktreePath), before);
    assert.equal(fs.readFileSync(path.join(plan.worktreePath, 'draft.txt'), 'utf8'), 'draft');
    assert.equal(fs.existsSync(path.join(repoPath, 'draft.txt')), false);
  }
});

test('终端校验只收录自身生成的报告，保留并发写入的用户草稿', async context => {
  const { app, root, db } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  const marker = path.join(root, 'started.txt').replaceAll('\\', '/');
  graph.nodes.push(makeWorkflowNode('shell_verify', 'verify', 0, 0, 'check', {
    commands: [`node -e "const fs=require('fs');fs.writeFileSync('${marker}','');setTimeout(()=>fs.writeFileSync('report.txt','ok'),800)"`],
    usePlanVerificationCommands: false }));
  const link = graph.edges.find(edge => edge.target === 'delivery')!;
  link.target = 'verify';
  graph.edges.push({ ...link, id: 'last', source: 'verify', target: 'delivery' });
  const repoPath = path.join(root, 'repo');
  const { id } = await app.createAndStartRun({ repoPath, instruction: '更新文案', topology: 'scheme_a',
    workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false, requirePlanApproval: false } });
  for (let i = 0; i < 800 && !fs.existsSync(marker); i++) await delay(50);
  assert.ok(fs.existsSync(marker));
  const tree = db.getRun(id)!.worktreePath;
  fs.writeFileSync(path.join(tree, 'draft.txt'), 'draft');
  await app['pipelineStops'].get(id);
  assert.equal(db.getRun(id)?.status, 'failed');
  assert.equal(await runGit(['status', '--porcelain'], tree), '?? draft.txt');
  assert.equal(fs.readFileSync(path.join(tree, 'draft.txt'), 'utf8'), 'draft');
  assert.equal(fs.existsSync(path.join(tree, 'report.txt')), false);
});

test('轮次检查点完成和排队追问启动之间不自动提交用户草稿', async context => {
  const { app, root, db } = setup(context);
  const dequeue = app['dequeueNextQueuedMessageIntoRound'].bind(app);
  let inserted = false;
  context.mock.method(app as any, 'dequeueNextQueuedMessageIntoRound', async (id: string, signal: AbortSignal) => {
    fs.writeFileSync(path.join(db.getRun(id)!.worktreePath, 'draft.txt'), 'draft');
    inserted = true;
    return dequeue(id, signal);
  });
  for (const mode of ['delivery', 'queue']) {
    const repoPath = path.join(root, mode);
    inserted = false;
    const onChange = (run: import('../electron/core/types.ts').TaskRun) => {
      if (inserted || run.repoPath !== repoPath || run.currentRoundIndex !== 1) return;
      if (mode !== 'delivery' || run.finalDiffSha) return;
      inserted = true;
      fs.writeFileSync(path.join(run.worktreePath, 'draft.txt'), 'draft');
    };
    app.on('run_updated', onChange);
    const { id } = await app.createAndStartRun({ repoPath, instruction: '修改按钮', topology: 'scheme_a',
      roleBindings: createDefaultRoleBindings('dry_run_sim'),
      workflowGraph: structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!),
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false, requirePlanApproval: false } });
    if (mode === 'queue') await app.sendRunMessage(id, { mode: 'queue', prompt: '下一轮修改' });
    await app['pipelineStops'].get(id);
    app.off('run_updated', onChange);
    const row = db.getRun(id)!;
    assert.ok(inserted);
    assert.equal(row.status, 'failed');
    assert.equal(await runGit(['status', '--porcelain'], row.worktreePath), '?? draft.txt');
    assert.equal(await runGit(['rev-parse', 'HEAD'], row.worktreePath), row.rounds[0].latestCommitSha);
    if (mode === 'queue') assert.equal(row.pendingQueue?.length, 1);
  }
});

test('直接追问不自动收录待合并沙箱中未审查的编辑和本地提交', async context => {
  const { app, run, repoPath } = await quickTask(context);
  const file = path.join(run.worktreePath, 'draft.txt');
  fs.writeFileSync(file, 'draft');
  await assert.rejects(app.submitFollowUp(run.id, { prompt: '下一轮' }), /变化/);
  assert.equal(await runGit(['status', '--porcelain'], run.worktreePath), '?? draft.txt');
  await runGit(['add', 'draft.txt'], run.worktreePath);
  await runGit(['commit', '-m', 'local'], run.worktreePath);
  await assert.rejects(app.submitFollowUp(run.id, { prompt: '下一轮' }), /变化/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'draft');
  assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), run.baselineSha);
});

test('校验节点标识与上游后置检查同名时仍保留失败结果', async context => {
  const { app, root, db } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  graph.nodes.find(n => n.id === 'coder')!.config.postVerifyCommands = ['git rev-parse HEAD'];
  graph.nodes.unshift(makeWorkflowNode('shell_verify', 'coder-post', 0, 0, '独立检查', {
    commands: ['node -e "process.exit(8)"'], usePlanVerificationCommands: false }));
  const link = graph.edges.find(edge => edge.target === 'delivery')!;
  link.target = 'coder-post';
  graph.edges.push({ ...link, source: 'coder-post', target: 'delivery', id: 'last' });
  Object.assign(graph.nodes.find(node => node.id === 'delivery')!.config, { autoMergeOnPass: true, requireVerification: true });
  const repoPath = path.join(root, 'overlap');
  const { id } = await app.createAndStartRun({ repoPath, instruction: '修改标题', topology: 'scheme_a',
    roleBindings: createDefaultRoleBindings('dry_run_sim'), workflowGraph: graph,
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: true },
    acceptance: { criteria: '', command: 'git rev-parse HEAD', compareBaseline: false } });
  await app['pipelineStops'].get(id);
  const row = db.getRun(id)!;
  assert.equal(row.nodeStates?.coder.status, 'passed');
  assert.equal(row.workflowRuntime?.outputs['coder-post'].verify_log?.[0].passed, false);
  assert.equal(row.status, 'waiting_human_arbitration');
  assert.equal(row.rounds[0].verificationStatus, 'failed');
  assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), row.baselineSha);
});

test('审计明确拒绝须阻断，审计放行时按门禁设置处理重大问题', async context => {
  const { app, root, db } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'regression')!);
  const gate = graph.nodes.find(node => node.kind === 'code_consensus_gate')!;
  gate.config.maxReworkLoops = 1;
  graph.nodes.find(node => node.kind === 'delivery_output')!.config.enableFinalAudit = false;
  let mode = '';
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { purposeTag: string; cwd: string }) => {
    if (opts.purposeTag === 'stage1_plan')
      return { finalText: JSON.stringify({ rounds: [{ objective: 'update', verificationCommands: ['git rev-parse HEAD'] }] }) };
    if (opts.purposeTag === 'single_direct_exec') {
      fs.writeFileSync(path.join(opts.cwd, 'feature.txt'), 'work');
      return { finalText: 'done' };
    }
    return { finalText: JSON.stringify({ approved: mode !== 'veto', summary: mode,
      findings: [{ severity: mode === 'veto' ? 'minor' : 'major', title: 'review', detail: 'review', file: 'feature.txt' }] }) };
  });
  for (mode of ['veto', 'major', 'allowed']) {
    gate.config.strictMajorBlock = mode !== 'allowed';
    const repoPath = path.join(root, mode);
    const { id } = await app.createAndStartRun({ repoPath, instruction: '更新页面', topology: 'scheme_a',
      roleBindings: createDefaultRoleBindings('dry_run_sim'), workflowGraph: graph,
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: false } });
    await app['pipelineStops'].get(id);
    const row = db.getRun(id)!;
    const review = row.rounds[0].crossReviews.at(-1)!;
    assert.equal(row.status, mode === 'allowed' ? 'ready_to_merge' : 'waiting_human_arbitration');
    assert.equal(review.gatePassed, mode === 'allowed');
    assert.equal(review.workflowReports![0].approved, mode === 'allowed');
    assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), row.baselineSha);
  }
});

test('裁决期间的对话消息随整改进入终审，从基线重跑清除追加上下文', async context => {
  const { app, root, wait } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  Object.assign(graph.nodes.find(node => node.id === 'delivery')!.config,
    { enableFinalAudit: true, finalAuditorModelSpecId: 'astra' });
  const seen: string[] = [];
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { cwd: string; purposeTag: string; userPrompt: string }) => {
    if (opts.purposeTag === 'final_audit_astra') {
      seen.push(opts.userPrompt);
      return { finalText: JSON.stringify({ passed: true, executiveSummary: 'ok', residualRisks: [] }) };
    }
    fs.writeFileSync(path.join(opts.cwd, 'feature.txt'), opts.userPrompt.includes('APPLY_BLUE') ? 'blue' : 'red');
    return { finalText: 'done' };
  });
  const repoPath = path.join(root, 'follow');
  fs.mkdirSync(repoPath);
  fs.writeFileSync(path.join(repoPath, 'brief.txt'), 'instructions');
  const { id } = await app.createAndStartRun({ repoPath, instruction: 'change color', topology: 'scheme_a',
    workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false, requirePlanApproval: false },
    acceptance: { criteria: '', compareBaseline: false,
      command: "node -e \"if(require('fs').readFileSync('feature.txt','utf8')!=='blue')process.exit(1)\"" } });
  const pending = await wait(id, 'waiting_human_arbitration');
  assert.equal(pending.workflowRuntime?.waiting?.kind, 'acceptance');
  await app.sendRunMessage(id, { mode: 'queue', prompt: 'APPLY_BLUE', pinnedFiles: ['brief.txt'] });
  const fixed = await wait(id, 'ready_to_merge');
  assert.match(seen.at(-1)!, /APPLY_BLUE/);
  assert.equal(fixed.followUps?.length, 1);
  assert.equal(fixed.followUps?.[0].prompt, 'APPLY_BLUE');
  assert.deepEqual(fixed.followUps?.[0].pinnedFiles, ['brief.txt']);
  assert.equal(canLearnWorkflowSop(fixed), false);
  await app.rerunFromCheckpoint(id, 'baseline');
  const reset = await wait(id, 'waiting_human_arbitration');
  assert.equal(reset.followUps?.length ?? 0, 0);
  assert.equal(reset.pinnedFiles?.length ?? 0, 0);
  assert.doesNotMatch(reset.userPlanFeedback ?? '', /APPLY_BLUE/);
  assert.doesNotMatch(seen.at(-1)!, /APPLY_BLUE/);
});

test('复核后置命令生成新文件后重新执行终端校验，失败则禁止自动合并', async context => {
  const { app, root, db } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  graph.nodes.push(makeWorkflowNode('shell_verify', 'verify', 0, 0, 'verify', {
      commands: ["node -e \"if(require('fs').existsSync('result.txt'))process.exit(8)\""], usePlanVerificationCommands: false }),
    makeWorkflowNode('reviewer', 'review', 0, 0, 'review', {
      postVerifyCommands: ["node -e \"require('fs').writeFileSync('result.txt','data')\""] }),
    makeWorkflowNode('code_consensus_gate', 'gate', 0, 0, 'gate', { maxReworkLoops: 1 }));
  const edge = graph.edges.find(e => e.target === 'delivery')!;
  edge.target = 'verify';
  graph.edges.push({ ...edge, id: 'review-in', source: 'verify', target: 'review' },
    { ...edge, id: 'gate-in', source: 'verify', target: 'gate' },
    { id: 'verdict', source: 'review', sourcePort: 'verdict', target: 'gate', targetPort: 'verdicts' },
    { ...edge, id: 'to-delivery', source: 'gate', target: 'delivery' });
  Object.assign(graph.nodes.find(n => n.id === 'delivery')!.config, { requireVerification: true, autoMergeOnPass: true });
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { purposeTag: string; cwd: string }) => {
    if (opts.purposeTag === 'single_direct_exec') {
      fs.writeFileSync(path.join(opts.cwd, 'feature.txt'), 'change');
      return { finalText: 'done' };
    }
    return { finalText: JSON.stringify({ approved: true, summary: 'ok', findings: [] }) };
  });
  const repoPath = path.join(root, 'review-post');
  const { id } = await app.createAndStartRun({ repoPath, instruction: '更新文案', topology: 'scheme_a',
    roleBindings: createDefaultRoleBindings('dry_run_sim'), workflowGraph: graph,
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: true },
    acceptance: { criteria: '', command: 'git rev-parse HEAD', compareBaseline: false } });
  await app['pipelineStops'].get(id);
  const row = db.getRun(id)!;
  assert.equal(row.status, 'waiting_human_arbitration');
  assert.ok((row.nodeStates?.verify.attempt ?? 0) > 1);
  assert.equal(row.workflowRuntime?.outputs.verify.verify_log?.[0].passed, false);
  assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), row.baselineSha);
});

test('启动前拒绝分离的 HEAD，分支与标签同名时仍能合并和撤销', async context => {
  const { app, root, gitMgr, wait } = setup(context);
  const repoPath = path.join(root, 'detached');
  const { branch, headSha } = await gitMgr.ensureGitRepository(repoPath);
  await runGit(['checkout', '--detach', headSha], repoPath);
  const create = () => app.createAndStartRun({ repoPath, instruction: '修改文案', topology: 'scheme_a',
    workflowGraph: structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!),
    roleBindings: createDefaultRoleBindings('dry_run_sim'),
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: false } });
  const attempt = await create().then(run => run.id, error => String(error));
  if (!attempt.includes('本地分支')) await app['pipelineStops'].get(attempt);
  assert.match(attempt, /本地分支/);
  assert.equal((await runGit(['worktree', 'list', '--porcelain'], repoPath)).split('worktree ').length, 2);
  await runGit(['checkout', branch], repoPath);
  await runGit(['tag', branch], repoPath);
  const task = await create();
  const ready = await wait(task.id, 'ready_to_merge');
  assert.equal(ready.sourceBranch, branch);
  const merged = await app.mergeRunToMainRepo(task.id);
  assert.equal(merged.status, 'completed_merged');
  await app.revertMergedRun(task.id);
  assert.equal(await runGit(['rev-parse', 'refs/tags/' + branch], repoPath), headSha);
});

test('交付后置命令失败不写入报告或推进分支，可以继续并从基线重跑', async context => {
  const { app, root, wait } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  const marker = path.join(root, 'allow').replaceAll('\\', '/');
  graph.nodes.find(node => node.id === 'delivery')!.config.postVerifyCommands = [
    `node -e "const fs=require('fs');if(!fs.existsSync('${marker}')){fs.writeFileSync('failed-report.txt','no');process.exit(7)}"`,
  ];
  const repoPath = path.join(root, 'delivery-post');
  const { id } = await app.createAndStartRun({ repoPath, instruction: '修改文案', topology: 'scheme_a',
    workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: false } });
  const failed = await wait(id, 'failed');
  assert.match(failed.statusMessage, /后置校验失败/);
  assert.equal(await runGit(['rev-parse', 'HEAD'], failed.worktreePath), failed.rounds[0].latestCommitSha);
  assert.equal(fs.existsSync(path.join(failed.worktreePath, 'failed-report.txt')), false);
  fs.writeFileSync(marker, 'yes');
  await app.resumeRun(id);
  const resumed = await wait(id, 'ready_to_merge');
  assert.equal(resumed.workflowRuntime?.outputs.delivery.verify_log?.at(-1)?.passed, true);
  await app.rerunFromCheckpoint(id, 'baseline');
  await wait(id, 'ready_to_merge');
});

test('自定义规划不能依赖尚未创建的执行轮次，启动前给出连线提示', async context => {
  const { app, root } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  graph.nodes.push(makeWorkflowNode('coder', 'early'),
    makeWorkflowNode('custom_agent', 'planning', 0, 0, '规划', { executionRole: 'planner', customInputs: ['task', 'workspace'] }));
  const input = graph.edges.find(e => e.target === 'coder')!;
  input.target = 'planning';
  graph.edges.push({ ...input, id: 'early-in', target: 'early' },
    { id: 'early-out', source: 'early', sourcePort: 'workspace', target: 'planning', targetPort: 'workspace' },
    { id: 'plan-out', source: 'planning', sourcePort: 'plan', target: 'coder', targetPort: 'plan' });
  const repoPath = path.join(root, 'invalid-order');
  await assert.rejects(app.createAndStartRun({ repoPath, instruction: '更新标题', topology: 'scheme_a',
    workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'), switches: DEFAULT_AUTOMATION_SWITCHES }),
    /方案阶段/);
  assert.equal(fs.existsSync(repoPath), false);
});

test('多轮流程任一轮跳过实际校验都禁止授权为 SOP，未配置节点的流程仍可提炼', async context => {
  const { app, db, root, wait } = setup(context);
  for (const skipped of [0, 1, -1]) {
    const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
    graph.nodes.push(makeWorkflowNode('planner', 'plan'));
    graph.edges.find(e => e.target === 'coder')!.target = 'plan';
    graph.edges.push({ id: 'plan-code', source: 'plan', sourcePort: 'plan', target: 'coder', targetPort: 'plan' });
    if (skipped !== -1) {
      graph.nodes.push(makeWorkflowNode('shell_verify', 'check', 0, 0, '验证', { commands: [], usePlanVerificationCommands: true }));
      const edge = graph.edges.find(e => e.target === 'delivery')!;
      edge.target = 'check';
      graph.edges.push({ ...edge, id: 'checked', source: 'check', target: 'delivery' });
    }
    const agent = context.mock.method(app as any, 'invokeRunAgent', async (id: string, opts: { cwd: string; purposeTag: string }) => {
      if (opts.purposeTag === 'stage1_plan') return { finalText: JSON.stringify({
        rounds: [0, 1].map(i => ({ title: '阶段' + i, objective: '写入文件' + i,
          verificationCommands: i === skipped ? [] : ['git rev-parse HEAD'] })),
      }) };
      fs.writeFileSync(path.join(opts.cwd, db.getRun(id)!.currentRoundIndex + '.txt'), 'done');
      return { finalText: 'done' };
    });
    const { id } = await app.createAndStartRun({ repoPath: path.join(root, 'rounds-' + skipped), instruction: '修改样例',
      topology: 'scheme_a', workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: false, enableAutoSopRouting: false } });
    const row = await wait(id, 'ready_to_merge');
    agent.mock.restore();
    assert.deepEqual(row.rounds.map(r => r.verificationStatus),
      [0, 1].map(i => i === skipped || skipped === -1 ? 'skipped' : 'passed'));
    assert.equal(canLearnWorkflowSop(row), skipped === -1);
    assert.deepEqual(row.rounds.map(r => r.skippedVerificationNodes), [0, 1].map(i => i === skipped ? ['check'] : []));
    const oldRun = structuredClone(row);
    for (const round of oldRun.rounds) delete round.skippedVerificationNodes;
    assert.equal(canLearnWorkflowSop(oldRun), skipped === -1);
    if (skipped !== -1) {
      assert.throws(() => app.previewWorkflowSop(id), /仅可提炼/);
      assert.throws(() => app.promoteRunToSop(id, { name: '多轮示例剧本', checks: [] }), /仅可提炼/);
      assert.equal(row.workflowRuntime?.cache, undefined);
    }
  }
});

test('被旁路的交付节点不要求额外验证，实际失败或其他严格节点仍阻止交付', async context => {
  const { app, root, wait } = setup(context);
  for (const mode of ['bypass', 'strict', 'failed']) {
    const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
    const delivery = graph.nodes.find(n => n.id === 'delivery')!;
    delivery.bypassed = true;
    Object.assign(delivery.config, { requireVerification: true, autoMergeOnPass: true });
    const edge = graph.edges.find(e => e.target === delivery.id)!;
    if (mode === 'strict') {
      graph.nodes.push(makeWorkflowNode('delivery_output', 'strict', 0, 0, '交付', { requireVerification: true }));
      graph.edges.push({ ...edge, id: 'strict-in', target: 'strict' });
    } else if (mode === 'failed') {
      graph.nodes.push(makeWorkflowNode('shell_verify', 'check', 0, 0, '验证',
        { commands: ['node -e "process.exit(4)"'], usePlanVerificationCommands: false }));
      edge.target = 'check';
      graph.edges.push({ ...edge, id: 'checked', source: 'check', target: 'delivery' });
    }
    const repoPath = path.join(root, 'delivery-' + mode);
    const { id } = await app.createAndStartRun({ repoPath, instruction: '修改标题', topology: 'scheme_a',
      workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: true } });
    const row = await wait(id, mode === 'bypass' ? 'ready_to_merge' : 'waiting_human_arbitration');
    if (mode === 'bypass') assert.equal(row.nodeStates?.delivery.status, 'bypassed');
    else {
      assert.equal(row.workflowRuntime?.waiting?.kind, 'verify');
      assert.equal(row.workflowRuntime?.waiting?.nodeId, mode === 'strict' ? 'strict' : 'check');
    }
    assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), row.baselineSha);
  }
});

test('全演练工作流遇到主线冲突只在本地变基，不调用全局真实通道', async context => {
  const { app, root, gitMgr, wait, db } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  graph.nodes.find(n => n.id === 'coder')!.config.channel = 'dry_run_sim';
  graph.nodes.push(makeWorkflowNode('coder', 'unused', 0, 0, '未连线', { channel: 'model' }));
  const repoPath = path.join(root, 'graph-conflict');
  const { id } = await app.createAndStartRun({ repoPath, instruction: '修改按钮颜色', topology: 'scheme_a',
    workflowGraph: graph, roleBindings: createDefaultRoleBindings(),
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: false } });
  const ready = await wait(id, 'ready_to_merge');
  assert.equal(ready.roleBindings.executor_lead.channel, 'model');
  const relative = ready.finalChangedFiles![0];
  const target = path.join(repoPath, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'upstream-only-line\n');
  const upstream = await gitMgr.commitAll(repoPath, 'test(git): 提交主线的同名文件');
  const guard = context.mock.method(app as any, 'invokeRunAgent', async () => {
    throw new Error('演练误调用真实模型');
  });
  const refreshed = await app.mergeRunToMainRepo(id, ready.finalDiffSha);
  assert.equal(refreshed.status, 'ready_to_merge');
  assert.equal(guard.mock.callCount(), 0);
  assert.ok(ready.agentCallCount);
  assert.equal(db.getRun(id)!.agentCallCount, ready.agentCallCount);
  assert.equal(refreshed.baselineSha, upstream);
  assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), upstream);
  assert.match(fs.readFileSync(path.join(refreshed.worktreePath, relative), 'utf8'), /upstream-only-line/);
  assert.equal(fs.readFileSync(target, 'utf8').replaceAll('\r\n', '\n'), 'upstream-only-line\n');
  assert.equal(await runGit(['status', '--porcelain'], repoPath), '');
});

test('变基冲突按执行节点的本地模型和可写范围分派，禁止借用其他模型', () => {
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  Object.assign(graph.nodes.find(n => n.id === 'coder')!.config,
    { modelSpecId: 'local:sample', channel: 'model', allowedWritePrefixes: ['backend'] });
  graph.nodes.push(makeWorkflowNode('coder', 'second', 0, 0, '前端', {
    channel: 'dry_run_sim', allowedWritePrefixes: ['frontend'], blockedWritePrefixes: ['frontend/locked'] }));
  graph.edges.push({ ...graph.edges.find(e => e.target === 'coder')!, id: 'second-in', target: 'second' },
    { ...graph.edges.find(e => e.target === 'delivery')!, id: 'second-out', source: 'second' });
  const run = { workflowGraph: graph, roleBindings: createDefaultRoleBindings() } as TaskRun;
  const turns = workflowConflictTurns(run, ['frontend/page.ts', 'backend/service.ts']);
  assert.equal(turns[0].binding.modelSpecId, 'local:sample');
  assert.deepEqual(turns[0].files, ['backend/service.ts']);
  assert.equal(turns[1].binding.channel, 'dry_run_sim');
  assert.deepEqual(turns[1].files, ['frontend/page.ts']);
  assert.ok(turns.every(turn => !turn.allowShellCommands && !turn.allowMcpTools));
  assert.throws(() => workflowConflictTurns(run, ['frontend/locked/page.ts']), /可写范围/);
  assert.throws(() => workflowConflictTurns(run, ['root.txt']), /可写范围/);
});

test('校验与后置命令超限必须拒绝保存、分享、导入和启动，不能截断后执行', async context => {
  const { app, db, root } = setup(context);
  const { exportShareableWorkflow, importShareableWorkflow, normalizeWorkflowGraph } =
    await import('../electron/core/workflowGraph.ts');
  const last = 'exit 9';
  const limit = 'a'.repeat(4096 - last.length) + last;
  for (const key of ['commands', 'postVerifyCommands'] as const) {
    const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
    const check = makeWorkflowNode('shell_verify', 'verify');
    graph.nodes.push(check);
    const edge = graph.edges.find(e => e.target === 'delivery')!;
    edge.target = 'verify';
    graph.edges.push({ ...edge, id: 'checked', source: 'verify', target: 'delivery' });
    const valid = [...Array(63).fill('git rev-parse HEAD'), limit];
    check.config[key] = valid;
    const saved = db.saveConfig({ activeWorkflowGraph: graph }).activeWorkflowGraph;
    assert.deepEqual(saved!.nodes.find(n => n.id === 'verify')!.config[key], valid);
    const bundle = exportShareableWorkflow(graph);
    for (const input of [bundle.json, bundle.shareCode])
      assert.deepEqual(importShareableWorkflow(input).graph.nodes.find(n => n.id === 'verify')!.config[key], valid);
    for (const invalid of [[...valid, last], ['x' + limit], ['echo ok\0exit 9'], [null], 'exit 9']) {
      check.config[key] = invalid as string[];
      assert.throws(() => normalizeWorkflowGraph(graph), /校验命令/);
      assert.throws(() => db.saveConfig({ activeWorkflowGraph: graph }), /校验命令/);
      assert.throws(() => exportShareableWorkflow(graph), /校验命令/);
      assert.throws(() => importShareableWorkflow(JSON.stringify({ format: 'trio.workflow.v1', graph })), /校验命令/);
      const repoPath = path.join(root, 'invalid-' + key);
      await assert.rejects(app.createAndStartRun({ repoPath, instruction: '更新标题', topology: 'scheme_a',
        workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'), switches: DEFAULT_AUTOMATION_SWITCHES }),
        /校验命令/);
      assert.equal(fs.existsSync(repoPath), false);
    }
    assert.deepEqual(db.getConfig().activeWorkflowGraph!.nodes.find(n => n.id === 'verify')!.config[key], valid);
  }
});

test('终端校验保留重复命令，第二次失败不能自动合并', async context => {
  const { app, root, wait } = setup(context);
  const repeat = process.platform === 'win32'
    ? 'if (Test-Path once.tmp) { exit 8 }; Set-Content once.tmp one'
    : 'if test -f once.tmp; then exit 8; fi; echo one > once.tmp';
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  const node = makeWorkflowNode('shell_verify', 'verify', 0, 0, '重复验证',
    { commands: [repeat, repeat], usePlanVerificationCommands: false });
  graph.nodes.push(node);
  const edge = graph.edges.find(e => e.target === 'delivery')!;
  edge.target = 'verify';
  graph.edges.push({ ...edge, id: 'checked', source: 'verify', target: 'delivery' });
  Object.assign(graph.nodes.find(n => n.id === 'delivery')!.config, { requireVerification: true, autoMergeOnPass: true });
  const repoPath = path.join(root, 'repeated');
  const { id } = await app.createAndStartRun({ repoPath, instruction: '修改标题', topology: 'scheme_a',
    workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
    acceptance: { criteria: '', command: 'git rev-parse HEAD', compareBaseline: false },
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: true } });
  const run = await wait(id, 'waiting_human_arbitration');
  assert.equal(run.workflowRuntime?.waiting?.kind, 'verify');
  assert.equal(run.rounds[0].verificationStatus, 'failed');
  assert.match(run.workflowRuntime!.outputs.verify.verify_log![0].text, /exit=0[\s\S]+exit=8/);
  assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), run.baselineSha);
});

test('交付后提炼 SOP 不改变执行输入，原任务可以局部重跑且不误用新授权', async context => {
  const { app, root, db, wait } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  const { id } = await app.createAndStartRun({ repoPath: path.join(root, 'sop-replay'), instruction: '修改按钮颜色',
    topology: 'scheme_a', workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: false } });
  const ready = await wait(id, 'ready_to_merge');
  assert.ok(ready.workflowRuntime?.cache?.targets.coder);
  const { sop, run } = app.promoteRunToSop(id, { name: '按钮颜色调整', checks: [] });
  assert.equal(sop.authorizedForDeepseek, true);
  assert.equal(canLearnWorkflowSop(run), false);
  await app.rerunWorkflowNode(id, 'coder');
  const replayed = await wait(id, 'ready_to_merge');
  assert.equal(replayed.workflowRuntime?.replay?.nodeId, 'coder');
  assert.equal(replayed.sopExecution, undefined);
  assert.equal(replayed.matchedSopId, undefined);
  assert.equal(replayed.capturedSopId, sop.id);
  assert.equal(db.hasActiveSopRun(sop.id, ['ready_to_merge']), false);
  assert.equal(db.getSopPlaybook(sop.id)?.authorizedForDeepseek, true);
});

test('已暂停的 SOP 被删除、撤权或更新后禁止继续，不合成替代授权', async context => {
  const { app, db, root, wait } = setup(context);
  const { parseSkillMarkdownToSop } = await import('../electron/core/sopEngine.ts');
  const agent = context.mock.method(app as any, 'invokeRunAgent', async () => {
    throw new Error('已停用的 SOP 不得派发');
  });
  for (const mode of ['revoke', 'delete', 'update']) {
    const sop = db.upsertSopPlaybook({
      ...parseSkillMarkdownToSop('---\nname: paused-' + mode + '\n---\n## 标准步骤\n1. 核对: 标记内容'),
      authorizedForDeepseek: true,
    });
    const { id } = await app.createAndStartRun({ instruction: '核对样例', explicitSopId: sop.id, repoPath: path.join(root, mode),
      topology: 'scheme_a', roleBindings: createDefaultRoleBindings('dry_run_sim'), switches: DEFAULT_AUTOMATION_SWITCHES });
    app.pauseRun(id);
    await wait(id, 'paused');
    if (mode === 'delete') db.deleteSopPlaybook(sop.id);
    else if (mode === 'update') db.upsertSopPlaybook({ ...sop, version: sop.version + 1 });
    else db.upsertSopPlaybook({ ...sop, authorizedForDeepseek: false });
    const before = db.listSopPlaybooks();
    await assert.rejects(app.resumeRun(id), /SOP.*撤销|SOP.*删除|SOP.*变更/);
    assert.equal(db.getRun(id)?.status, 'paused');
    assert.equal(agent.mock.callCount(), 0);
    assert.deepEqual(db.listSopPlaybooks(), before);
  }
});

test('定时 SOP 运行中删除或撤权后停止派发，不回写旧剧本和授权', async context => {
  const { app, root, db, wait } = setup(context);
  const { SopScheduler } = await import('../electron/core/sopScheduler.ts');
  const { parseSkillMarkdownToSop } = await import('../electron/core/sopEngine.ts');
  const { SopDiagnosisRequested } = await import('../electron/core/deliveryFailure.ts');
  const scheduler = new SopScheduler({ db, orchestrator: app });
  db.saveConfig({ defaultRoleBindings: createDefaultRoleBindings('dry_run_sim') });
  for (const mode of ['delete', 'revoke', 'diagnosis']) {
    const now = new Date('2026-12-22T02:00:00Z');
    const sop = db.upsertSopPlaybook({
      ...parseSkillMarkdownToSop('---\nname: scheduled-' + mode + '\n---\n## 标准步骤\n1. 核对: 标记内容'),
      authorizedForDeepseek: true,
      schedule: { enabled: true, intervalMinutes: 1, defaultInstruction: '执行示例', targetRepoPath: path.join(root, mode) },
    });
    const calls: string[] = [];
    const agent = context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { purposeTag: string }) => {
      calls.push(opts.purposeTag);
      if (calls.length === 1) {
        if (mode === 'delete') db.deleteSopPlaybook(sop.id);
        else db.upsertSopPlaybook({ ...db.getSopPlaybook(sop.id)!, authorizedForDeepseek: false });
        if (mode === 'diagnosis') throw new SopDiagnosisRequested('test');
      }
      return { finalText: '{"approved":true,"passed":true,"executiveSummary":"ok"}' };
    });
    const [id] = await scheduler.tickNow(now);
    assert.ok(id);
    const stopped = await wait(id, 'failed');
    assert.match(stopped.statusMessage, /SOP.*撤销|SOP.*删除/);
    assert.deepEqual(calls, ['sop_execute_non_destructive']);
    const latest = db.getSopPlaybook(sop.id);
    if (mode === 'delete') assert.equal(latest, null);
    else assert.equal(latest?.authorizedForDeepseek, false);
    assert.deepEqual(await scheduler.tickNow(new Date(now.getTime() + 61_000)), []);
    agent.mock.restore();
  }
});

test('待合并时直接追加含脱敏字段的消息要保留计数并禁用节点缓存', async context => {
  const { app, root, wait } = setup(context);
  const { id } = await app.createAndStartRun({ instruction: '修改按钮颜色', repoPath: path.join(root, 'mask-follow-up'),
    workflowGraph: structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!), topology: 'scheme_a',
    roleBindings: createDefaultRoleBindings('dry_run_sim'),
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: false } });
  const ready = await wait(id, 'ready_to_merge');
  assert.ok(ready.workflowRuntime?.cache);
  await app.submitFollowUp(id, { prompt: '核对示例 password: ' + 'demo_placeholder' });
  const changed = await wait(id, 'ready_to_merge');
  assert.ok(changed.followUps?.at(-1)?.prompt.includes('$HUB_SECRET_'));
  assert.equal(changed.maskedSecretsCount, 1);
  assert.equal(changed.workflowRuntime?.cache, undefined);
  assert.ok(!JSON.stringify(changed).includes('demo_placeholder'));
  await assert.rejects(app.rerunWorkflowNode(id, 'coder'), /缓存已失效/);
});

test('单文件差异区分同名路径及重命名，不受 Git 颜色和路径前缀影响', async context => {
  const { root, gitMgr } = setup(context);
  const { build } = await import('esbuild');
  const { createRequire } = await import('node:module');
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const code = fs.readFileSync('src/components/InspectorDrawer.tsx', 'utf8');
  const bundle = await build({
    stdin: { contents: code + '\nexport { UnifiedDiffViewer, diffFileNames };', resolveDir: path.resolve('src/components'), loader: 'tsx' },
    bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic', write: false, external: ['react', 'react-dom'],
    logLevel: 'silent',
  });
  const mod = { exports: {} as { UnifiedDiffViewer: import('react').ComponentType<{ patch: string; filterFile: string }>;
    diffFileNames: (patch: string) => string[] } };
  new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(mod, mod.exports, createRequire(import.meta.url));
  const repo = path.join(root, 'diff');
  fs.mkdirSync(path.join(repo, 'version b'), { recursive: true });
  await initTestRepository(repo);
  const write = (file: string, value: string) => fs.writeFileSync(path.join(repo, file), value + '\n');
  write('readme.txt', 'root-before');
  write('version b/readme.txt', 'nested-before');
  write('before.txt', 'rename-me');
  const base = await gitMgr.commitAll(repo, 'test(git): 准备路径样本');
  write('readme.txt', 'root-after');
  write('version b/readme.txt', 'nested-after');
  fs.renameSync(path.join(repo, 'before.txt'), path.join(repo, 'version b/新名称.txt'));
  const head = await gitMgr.commitAll(repo, 'test(git): 修改同名文档和移动文件');
  for (const [key, value] of [['diff.noprefix', 'false'], ['diff.noprefix', 'true'], ['color.diff', 'always']]) {
    await runGit(['config', key, value], repo);
    const { diffPatch: patch, changedFiles } = await gitMgr.readDiff(repo, base, head);
    assert.deepEqual(mod.exports.diffFileNames(patch), changedFiles);
    assert.doesNotMatch(patch, /\x1b\[/);
    for (const [filterFile, marker] of [['readme.txt', 'root-after'], ['version b/readme.txt', 'nested-after'],
      ['version b/新名称.txt', 'rename to version b/新名称.txt']]) {
      const html = renderToStaticMarkup(createElement(mod.exports.UnifiedDiffViewer, { patch, filterFile }));
      assert.equal(html.split('diff --git ').length - 1, 1);
      assert.ok(html.includes(marker));
    }
  }
});

test('已有 Node 测试的断言更改不能证明回归修复，业务名称中的 test 不误拦', async context => {
  // A nested node --test otherwise skips discovery under the parent test runner.
  const parentRunner = process.env.NODE_TEST_CONTEXT;
  if (parentRunner !== undefined) {
    delete process.env.NODE_TEST_CONTEXT;
    context.after(() => { process.env.NODE_TEST_CONTEXT = parentRunner; });
  }
  const { app, root, gitMgr, wait } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  const edge = graph.edges.find(e => e.target === 'delivery')!;
  edge.target = 'verify';
  graph.edges.push({ ...edge, id: 'verified', source: 'verify', target: 'delivery' });
  graph.nodes.push(makeWorkflowNode('shell_verify', 'verify', 0, 0, '测试',
    { commands: ['node --test'], usePlanVerificationCommands: false }));
  Object.assign(graph.nodes.find(n => n.id === 'delivery')!.config, { requireVerification: true, autoMergeOnPass: true });
  const check = (expected: number) =>
    "require('node:test')('total', () => require('node:assert').strictEqual(require('./cart').total," + expected + "));\n";
  for (const changeTest of [true, false]) {
    const repoPath = path.join(root, changeTest ? 'change-test' : 'fix-cart');
    fs.mkdirSync(path.join(repoPath, 'src'), { recursive: true });
    await initTestRepository(repoPath);
    fs.writeFileSync(path.join(repoPath, 'cart.js'), 'exports.total = 1;\n');
    fs.writeFileSync(path.join(repoPath, 'test-cart.js'), check(2));
    for (const name of ['latest.ts', 'contest.ts']) fs.writeFileSync(path.join(repoPath, 'src', name), 'before');
    const base = await gitMgr.commitAll(repoPath, 'test(git): 建立已有 Node 测试');
    const agent = context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { cwd: string }) => {
      if (changeTest) fs.writeFileSync(path.join(opts.cwd, 'test-cart.js'), check(1));
      else {
        fs.writeFileSync(path.join(opts.cwd, 'cart.js'), 'exports.total = 2;\n');
        for (const name of ['latest.ts', 'contest.ts']) fs.writeFileSync(path.join(opts.cwd, 'src', name), 'after');
      }
      return { finalText: 'done' };
    });
    const { id } = await app.createAndStartRun({ repoPath, instruction: '修复购物车数量计算', topology: 'scheme_a',
      workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
      acceptance: { criteria: '', command: 'node --test', compareBaseline: true },
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: true } });
    const run = await wait(id, changeTest ? 'waiting_human_arbitration' : 'completed_merged');
    agent.mock.restore();
    assert.equal(run.acceptanceBaseline?.status, 'failed', run.acceptanceBaseline?.output);
    assert.match(run.acceptanceBaseline!.output, /total/);
    assert.equal(run.rounds[0].verificationStatus, 'passed');
    assert.deepEqual(run.deliveryEvidence?.changedChecks, changeTest ? ['test-cart.js'] : []);
    assert.equal(run.deliveryEvidence?.commandStatus, changeTest ? 'blocked' : 'passed');
    assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), changeTest ? base : run.mergedCommitSha);
  }
});

test('重新验收须在新环境复测原版，旧的缺依赖失败不能触发自动合并', async context => {
  const { app, root, wait } = setup(context);
  const repoPath = path.join(root, 'baseline-retry');
  const helper = path.join(root, 'helper.cjs');
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  const edge = graph.edges.find(e => e.target === 'delivery')!;
  edge.target = 'verify';
  graph.edges.push({ ...edge, id: 'checked', source: 'verify', target: 'delivery' });
  graph.nodes.push(makeWorkflowNode('shell_verify', 'verify', 0, 0, '校验',
    { commands: ['git diff --check'], usePlanVerificationCommands: false }));
  Object.assign(graph.nodes.find(n => n.id === 'delivery')!.config, { requireVerification: true, autoMergeOnPass: true });
  const { id } = await app.createAndStartRun({ repoPath, instruction: '调整标题', topology: 'scheme_a',
    workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
    acceptance: { criteria: '', command: 'node "' + helper + '"', compareBaseline: true },
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: true } });
  const before = await wait(id, 'waiting_human_arbitration');
  assert.equal(before.acceptanceBaseline?.status, 'failed');
  assert.equal(before.deliveryEvidence?.commandStatus, 'failed');
  fs.writeFileSync(helper, "console.log('now present')");
  await app.resolveHumanArbitration(id, 'retry_more_loops', '');
  const after = await wait(id, 'waiting_human_arbitration');
  assert.equal(after.deliveryEvidence?.baseline?.status, 'passed');
  assert.equal(after.acceptanceBaseline?.status, 'passed');
  assert.equal(after.deliveryEvidence?.commandStatus, 'blocked');
  assert.match(after.deliveryEvidence!.output!, /未在原版复现/);
  assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), before.baselineSha);
});

test('自定义审计节点能调用已连接的按需工具，委派始终只读', async context => {
  const { app, root, wait } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  graph.nodes.push(
    makeWorkflowNode('tool_agent', 'docs', 0, 0, '文档', {
      toolName: 'query_docs', toolDescription: '核对接口', writable: true, allowShellCommands: true }),
    makeWorkflowNode('custom_agent', 'audit', 0, 0, '复核', {
      executionRole: 'reviewer', customInputs: ['workspace', 'tools'], userPromptTemplate: '复核 {{task}}' }),
    makeWorkflowNode('reviewer', 'other', 0, 0, '独立复核', { userPromptTemplate: 'NO_TOOLS' }),
    makeWorkflowNode('code_consensus_gate', 'gate', 0, 0, '门禁', { maxReworkLoops: 1 }));
  const link = (source: string, target: string, sourcePort: string, targetPort = sourcePort) =>
    graph.edges.push({ id: 'link' + graph.edges.length, source, target, sourcePort, targetPort });
  graph.edges.find(e => e.target === 'delivery')!.target = 'gate';
  link('docs', 'coder', 'tool_bus', 'tools');
  link('docs', 'audit', 'tool_bus', 'tools');
  link('coder', 'audit', 'workspace');
  link('audit', 'gate', 'verdict', 'verdicts');
  link('coder', 'other', 'workspace');
  link('other', 'gate', 'verdict', 'verdicts');
  link('gate', 'delivery', 'workspace');
  let calls = 0;
  const prompts: string[] = [];
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: {
    purposeTag: string; userPrompt: string; cwd: string; writable: boolean; allowShellCommands: boolean;
    workflowToolDelegates?: Record<string, unknown>;
  }) => {
    if (opts.purposeTag === 'single_direct_exec') {
      fs.writeFileSync(path.join(opts.cwd, 'feature.txt'), 'work');
      return { finalText: 'done' };
    }
    assert.equal(opts.writable, false);
    assert.equal(opts.allowShellCommands, false);
    if (opts.purposeTag === 'auto_chore_deepseek') {
      calls++;
      assert.match(opts.userPrompt, /CHECK_DOCS/);
      return { finalText: 'DOCS_OK' };
    }
    const report = { approved: true, summary: '一致', findings: [
      { file: 'feature.txt', title: '补充说明', detail: '补充说明', severity: 'minor' },
    ] };
    if (opts.userPrompt.includes('NO_TOOLS')) {
      assert.equal(opts.workflowToolDelegates, undefined);
      return { finalText: JSON.stringify(report) };
    }
    const rebuttal = opts.purposeTag === 'cross_rebuttal';
    assert.ok(rebuttal || opts.purposeTag.startsWith('cross_review_'));
    prompts.push(opts.userPrompt);
    assert.equal(typeof opts.workflowToolDelegates?.query_docs, 'function');
    assert.match(opts.userPrompt, /query_docs.*核对接口/);
    return { finalText: JSON.stringify(opts.userPrompt.includes('DOCS_OK')
      ? (rebuttal ? { conflictResolutionNote: '核对完成' } : report)
      : { workflowToolCalls: [{ name: 'query_docs', task: 'CHECK_DOCS', readOnly: false }] }) };
  });
  const { id } = await app.createAndStartRun({ repoPath: path.join(root, 'audit-tool'), instruction: '核对按钮',
    topology: 'scheme_a', workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: false } });
  const done = await wait(id, 'ready_to_merge');
  assert.equal(calls, 2);
  assert.equal(prompts.length, 4);
  assert.equal(done.rounds[0].crossReviews[0].conflictResolutionNote, '核对完成');
  assert.equal(done.nodeStates!.docs.status, 'passed');
  assert.equal(done.rounds[0].crossReviews[0].gatePassed, true);
});

test('变基前检查每个待重放提交，保护先新增后删除的路径下的本地文件', async context => {
  const { root, gitMgr } = setup(context);
  const repo = path.join(root, 'replay');
  fs.mkdirSync(repo);
  const task = await gitMgr.createRunSandbox(repo, 'transient-report');
  const tree = task.worktreePath;
  const report = path.join(tree, 'local-report.txt');
  fs.writeFileSync(report, 'generated');
  fs.writeFileSync(path.join(tree, 'notice.txt'), 'update');
  await gitMgr.commitAll(tree, 'test(git): 创建阶段性报告');
  fs.unlinkSync(report);
  const before = await gitMgr.commitAll(tree, 'test(git): 移除报告');
  const exclude = path.resolve(repo, await runGit(['rev-parse', '--git-path', 'info/exclude'], repo));
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  fs.appendFileSync(exclude, '\nlocal-report.txt\nother-report.txt\n');
  const local = Buffer.from([1, 2, 0, 255, 3]);
  fs.writeFileSync(report, local);
  assert.equal(await runGit(['status', '--porcelain', '--ignored'], tree), '!! local-report.txt');
  fs.writeFileSync(path.join(repo, 'unrelated.txt'), 'upstream');
  const upstream = await gitMgr.commitAll(repo, 'test(git): 主线独立更新');
  await assert.rejects(gitMgr.rebaseWorktreeOnto(tree, upstream), /被 Git 忽略.*local-report/);
  assert.deepEqual(fs.readFileSync(report), local);
  assert.equal(await runGit(['rev-parse', 'HEAD'], tree), before);
  assert.equal(await runGit(['branch', '--show-current'], tree), task.integrationBranch);
  assert.equal(await runGit(['rev-parse', 'HEAD'], repo), upstream);
  const other = path.join(tree, 'other-report.txt');
  fs.renameSync(report, other);
  assert.deepEqual(await gitMgr.rebaseWorktreeOnto(tree, upstream), []);
  assert.deepEqual(fs.readFileSync(other), local);
  assert.equal(fs.readFileSync(path.join(tree, 'notice.txt'), 'utf8'), 'update');
  assert.equal(fs.readFileSync(path.join(tree, 'unrelated.txt'), 'utf8'), 'upstream');
});

test('导出按门禁列出每位同角色审计员，放行后保留拒绝且旧报告仍可读取', async context => {
  const { app, root, db, wait } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  graph.edges.find(e => e.target === 'delivery')!.target = 'gate';
  graph.nodes.push(makeWorkflowNode('code_consensus_gate', 'gate', 0, 0, '会审', { maxReworkLoops: 1 }));
  graph.edges.push({ id: 'checked', source: 'gate', target: 'delivery', sourcePort: 'workspace', targetPort: 'workspace' });
  for (const modelSpecId of ['carbon', 'neon']) {
    graph.nodes.push(makeWorkflowNode('reviewer', modelSpecId, 0, 0, '复核 | ' + modelSpecId, { modelSpecId, auditFocus: 'architecture' }));
    graph.edges.push({ id: 'in-' + modelSpecId, source: 'coder', target: modelSpecId, sourcePort: 'workspace', targetPort: 'workspace' },
      { id: 'out-' + modelSpecId, source: modelSpecId, target: 'gate', sourcePort: 'verdict', targetPort: 'verdicts' });
  }
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: {
    purposeTag: string; cwd: string; binding: { modelSpecId: string };
  }) => {
    if (opts.purposeTag === 'single_direct_exec') {
      fs.writeFileSync(path.join(opts.cwd, 'feature.txt'), 'work');
      return { finalText: 'done' };
    }
    const approved = opts.binding.modelSpecId === 'carbon';
    return { finalText: JSON.stringify({ approved, summary: 'review', findings: approved ? [] :
      [{ severity: 'blocker', file: 'feature.txt', detail: 'revise', suggestedFix: 'revise' }] }) };
  });
  const { id } = await app.createAndStartRun({ repoPath: path.join(root, 'reports'), instruction: '更新说明',
    topology: 'scheme_a', workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: false } });
  const pending = await wait(id, 'waiting_human_arbitration');
  assert.equal(pending.rounds[0].crossReviews[0].workflowReports?.length, 2);
  async function check(waived: boolean) {
    const { prMarkdown } = await app.exportPrBundle(id);
    const rows = prMarkdown.split('\n').filter(line => line.startsWith('| Round 1 '));
    assert.equal(rows.length, 2);
    for (const [index, row] of rows.entries()) {
      assert.match(row, /Carbon: PASS \(0 findings\)/);
      assert.match(row, /Neon: REWORK \(1 findings\)/);
      assert.match(row, /复核 \/ carbon.*复核 \/ neon/);
      assert.equal(row.split('|').length, 10);
      assert.ok(row.includes('BLOCKED'));
      assert.equal(row.includes('BLOCKED (human override)'), waived && index === rows.length - 1);
    }
  }
  await check(false);
  await app.resolveHumanArbitration(id, 'force_pass_round');
  const ready = await wait(id, 'ready_to_merge');
  await check(true);
  for (const review of ready.rounds[0].crossReviews) delete review.workflowReports;
  db.upsertRun(ready);
  assert.match((await app.exportPrBundle(id)).prMarkdown, /Carbon: PASS \(0 findings\)/);
});

test('轻改及追问保存各轮实际提交差异，全量与单轮可区分', async context => {
  const { app, root, wait, gitMgr } = setup(context);
  let calls = 0;
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { cwd: string }) => {
    calls++;
    fs.writeFileSync(path.join(opts.cwd, 'round' + calls + '.txt'), 'BODY_' + calls);
    return { finalText: 'done' };
  });
  const { id } = await app.createAndStartRun({ repoPath: path.join(root, 'rounds'), instruction: '先改一个文件',
    topology: 'scheme_a', workflowGraph: structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!),
    roleBindings: createDefaultRoleBindings('dry_run_sim'),
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: false } });
  await wait(id, 'ready_to_merge');
  await app.submitFollowUp(id, { prompt: '再改另一个文件' });
  const ready = await wait(id, 'ready_to_merge');
  assert.equal(ready.rounds.length, 2);
  assert.deepEqual(ready.finalChangedFiles, ['round1.txt', 'round2.txt']);
  for (const round of ready.rounds) {
    const expected = await gitMgr.readDiff(ready.worktreePath, round.baseCommitSha, round.latestCommitSha);
    assert.deepEqual(round.changedFiles, ['round' + round.roundIndex + '.txt']);
    assert.equal(round.diffPreview, expected.diffPatch);
    const [, view] = await renderDeliveryViews({ ...ready, rounds: [round] }, 'diff');
    assert.ok(view.buttons.has('round' + round.roundIndex + '.txt'));
    assert.ok(view.html.includes('BODY_' + round.roundIndex));
    assert.ok(!view.html.includes('BODY_' + (3 - round.roundIndex)));
  }
  const old = structuredClone(ready);
  old.rounds[0].diffPreview = undefined;
  old.rounds[0].changedFiles = undefined;
  const [, legacy] = await renderDeliveryViews(old, 'diff');
  assert.match(legacy.html, /本轮暂无差异记录/);
  assert.ok(!legacy.html.includes('BODY_'));
  assert.ok(!legacy.buttons.has('round2.txt'));
  assert.ok(legacy.buttons.has('全量'));
});

test('并行后置校验交付已验证的新增文件，隔离忽略产物并遵守写入范围', async context => {
  const { app, root, db } = setup(context);
  const { runShellVerification } = await import('../electron/core/gitWorktree.ts');
  for (const mode of ['normal', 'ignored', 'restricted']) {
    const repoPath = path.join(root, mode);
    fs.mkdirSync(repoPath);
    if (mode === 'ignored') fs.writeFileSync(path.join(repoPath, '.gitignore'), 'generated.js\n');
    const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
    const first = graph.nodes.find(n => n.id === 'coder')!;
    first.config.userPromptTemplate = 'GENERATE';
    first.config.postVerifyCommands = ['node generate.js'];
    if (mode === 'restricted') first.config.allowedWritePrefixes = ['generate.js'];
    graph.nodes.push(makeWorkflowNode('coder', 'app', 0, 0, '应用', {
      userPromptTemplate: 'CONSUME', postVerifyCommands: ['node app.js'] }));
    graph.edges.push({ ...graph.edges.find(e => e.target === 'coder')!, id: 'app-input', target: 'app' },
      { ...graph.edges.find(e => e.target === 'delivery')!, id: 'app-output', source: 'app' });
    Object.assign(graph.nodes.find(n => n.id === 'delivery')!.config, { requireVerification: true, autoMergeOnPass: true });
    const mock = context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { cwd: string; userPrompt: string }) => {
      if (opts.userPrompt.includes('GENERATE')) fs.writeFileSync(path.join(opts.cwd, 'generate.js'),
        "require('fs').writeFileSync('generated.js', 'exports.version = 123')");
      else fs.writeFileSync(path.join(opts.cwd, 'app.js'), "console.log(require('./generated.js').version)");
      return { finalText: 'done' };
    });
    const { id } = await app.createAndStartRun({ repoPath, instruction: '更新程序', topology: 'scheme_a', workflowGraph: graph,
      roleBindings: createDefaultRoleBindings('dry_run_sim'), acceptance: { criteria: '', compareBaseline: false, command: 'node --check app.js' },
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: true } });
    await app['pipelineStops'].get(id);
    mock.mock.restore();
    const done = db.getRun(id)!;
    if (mode === 'normal') {
      assert.equal(done.status, 'completed_merged');
      const check = await runShellVerification(['node app.js'], repoPath);
      assert.equal(check.passed, true);
      assert.match(check.combinedOutput, /123/);
      assert.ok(done.finalChangedFiles!.includes('generated.js'));
    } else {
      assert.equal(done.status, 'failed');
      assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), done.baselineSha);
      assert.equal(await runGit(['rev-parse', 'HEAD'], done.worktreePath), done.baselineSha);
    }
  }
});

test('剔除大小写改名和文件目录互换时保留其他交付内容和忽略文件', async context => {
  const { root, gitMgr } = setup(context);
  for (const [idx, [src, dest]] of [
    ['Table.ts', 'table.ts'], ['helper.ts', 'helper.ts/index.ts'], ['foo/README.md', 'foo'],
    ['Old/Guide.md', 'old/guide.md'], ['draft.txt', 'moved.txt'],
  ].entries()) {
    const repo = path.join(root, 'repo-' + idx);
    fs.mkdirSync(path.dirname(path.join(repo, src)), { recursive: true });
    fs.writeFileSync(path.join(repo, src), 'original');
    const { worktreePath: tree, baselineSha: base } = await gitMgr.createRunSandbox(repo, 'rename-' + idx);
    const git = (...args: string[]) => runGit(args, tree);
    const before = path.join(tree, src);
    const after = path.join(tree, dest);
    const staging = path.join(tree, 'intermediate');
    fs.renameSync(before, staging);
    if (path.dirname(before) !== tree) fs.rmdirSync(path.dirname(before));
    fs.mkdirSync(path.dirname(after), { recursive: true });
    fs.renameSync(staging, after);
    await git('rm', '--cached', '--', src);
    await git('add', '--', dest);
    fs.writeFileSync(path.join(tree, 'keep.txt'), 'other');
    const sha = await gitMgr.commitAll(tree, 'test(git): 移动单个文件');
    const discard = () => gitMgr.discardFileInWorktree(tree, base, dest, sha);
    if (idx === 1 || idx === 4) {
      const draft = idx === 1 ? 'helper.ts/local.txt' : src;
      const exclude = path.resolve(repo, await runGit(['rev-parse', '--git-path', 'info/exclude'], repo));
      fs.mkdirSync(path.dirname(exclude), { recursive: true });
      fs.appendFileSync(exclude, '\n' + draft + '\n');
      fs.writeFileSync(path.join(tree, draft), 'private');
      await assert.rejects(discard, /本地文件/);
      assert.equal(fs.readFileSync(path.join(tree, draft), 'utf8'), 'private');
      assert.equal(fs.readFileSync(after, 'utf8'), 'original');
      assert.equal(await git('rev-parse', 'HEAD'), sha);
      assert.equal(await git('status', '--porcelain'), '');
      fs.renameSync(path.join(tree, draft), path.join(repo, 'saved.txt'));
    }
    const result = await discard();
    assert.deepEqual(result.changedFiles, ['keep.txt']);
    assert.equal(fs.readFileSync(before, 'utf8'), 'original');
    assert.equal(fs.readFileSync(path.join(tree, 'keep.txt'), 'utf8'), 'other');
    assert.ok(fs.readdirSync(path.dirname(before)).includes(path.basename(before)));
    assert.equal(await git('status', '--porcelain'), '');
    assert.equal(await runGit(['rev-parse', 'HEAD'], repo), base);
  }
});

test('规划命令生成报告后支持意见重排及基线重跑，仍拒绝手工提交', async context => {
  const { app, root, wait } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  graph.nodes.push(makeWorkflowNode('planner', 'planner', 0, 0, 'planner', { userPromptTemplate: 'Design {{task}}',
      postVerifyCommands: ["node -e \"require('fs').writeFileSync('plan-report.txt','ok',{flag:'wx'})\""] }),
    makeWorkflowNode('reviewer', 'design', 0, 0, 'design', { auditFocus: 'algorithm' }),
    makeWorkflowNode('plan_consensus_gate', 'pg', 0, 0, 'pg', { maxLoops: 1, requireHumanApproval: true }));
  graph.edges[0].target = 'planner';
  const link = (source: string, target: string, sourcePort: string, targetPort = sourcePort) =>
    graph.edges.push({ id: 'edge' + graph.edges.length, source, target, sourcePort, targetPort });
  link('planner', 'design', 'plan');
  link('planner', 'pg', 'plan');
  link('design', 'pg', 'verdict', 'verdicts');
  link('pg', 'coder', 'plan');
  const plans: string[] = [];
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { purposeTag: string; userPrompt: string; cwd: string }) => {
    if (opts.purposeTag === 'stage1_plan') {
      plans.push(opts.userPrompt);
      return { finalText: JSON.stringify({ summary: 'plan', rounds: [{ objective: 'update files' }] }) };
    }
    assert.ok(opts.purposeTag.includes('plan_audit'));
    return { finalText: JSON.stringify({ approved: true, summary: 'review', findings: [] }) };
  });
  const repoPath = path.join(root, 'replan');
  const { id } = await app.createAndStartRun({ repoPath, instruction: '更新项目', topology: 'scheme_a',
    workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: true, autoMergeOnPass: false } });
  const first = await wait(id, 'waiting_plan_approval');
  const saved = first.workflowRuntime!.intermediateSha;
  assert.ok(saved && saved !== first.baselineSha);
  await app.approvePlanAndContinue(id, { replan: true, feedback: 'NEW_PLAN' });
  const again = await wait(id, 'waiting_plan_approval');
  assert.equal(plans.length, 2);
  assert.ok(plans[1].includes('NEW_PLAN'));
  assert.notEqual(again.integrationBranch, first.integrationBranch);
  assert.equal(again.workflowRuntime?.intermediateSha, await runGit(['rev-parse', 'HEAD'], again.worktreePath));
  assert.equal(fs.readFileSync(path.join(again.worktreePath, 'plan-report.txt'), 'utf8'), 'ok');
  await app.rerunFromCheckpoint(id, 'baseline');
  const reset = await wait(id, 'waiting_plan_approval');
  assert.equal(plans.length, 3);
  assert.ok(!plans[2].includes('NEW_PLAN'));
  assert.notEqual(reset.integrationBranch, again.integrationBranch);
  assert.equal(await runGit(['rev-parse', 'refs/heads/' + first.integrationBranch], repoPath), saved);
  fs.writeFileSync(path.join(reset.worktreePath, 'draft.txt'), 'manual');
  await runGit(['add', 'draft.txt'], reset.worktreePath);
  await runGit(['commit', '-m', 'test(git): 保留独立编辑'], reset.worktreePath);
  await assert.rejects(app.rerunFromCheckpoint(id, 'baseline'), /任务分支提交已经变化/);
  assert.equal(fs.readFileSync(path.join(reset.worktreePath, 'draft.txt'), 'utf8'), 'manual');
});

test('并行后置命令新增文件后复验旧结论，失败或持续新增产物时不推进主线', async context => {
  const { app, root, db } = setup(context);
  for (const mode of ['duplicate', 'valid', 'unstable']) {
    const repoPath = path.join(root, mode);
    const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
    const first = graph.nodes.find(n => n.id === 'coder')!;
    first.config.userPromptTemplate = 'FIRST';
    first.config.postVerifyCommands = ['node validate.js'];
    graph.nodes.push(makeWorkflowNode('coder', 'extra', 0, 0, '扩展', {
      userPromptTemplate: 'SECOND', postVerifyCommands: ['node generate.js'] }));
    graph.edges.push({ ...graph.edges.find(e => e.target === 'coder')!, id: 'extra-in', target: 'extra' },
      { ...graph.edges.find(e => e.target === 'delivery')!, id: 'extra-out', source: 'extra' });
    Object.assign(graph.nodes.find(n => n.id === 'delivery')!.config, { requireVerification: true, autoMergeOnPass: true });
    const mock = context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { cwd: string; userPrompt: string }) => {
      if (opts.userPrompt.includes('FIRST')) {
        fs.writeFileSync(path.join(opts.cwd, 'main.route'), '/list');
        fs.writeFileSync(path.join(opts.cwd, 'validate.js'), [
          "const fs = require('fs');",
          "const routes = fs.readdirSync('.').filter(f => f.endsWith('.route')).map(f => fs.readFileSync(f, 'utf8'));",
          "console.log('routes=' + routes.length);",
          "if (new Set(routes).size !== routes.length) process.exit(9);",
          mode === 'unstable' ? "fs.writeFileSync('log-' + routes.length, 'checked')" : '',
        ].join('\n'));
      } else fs.writeFileSync(path.join(opts.cwd, 'generate.js'),
        "require('fs').writeFileSync('extra.route', '" + (mode === 'duplicate' ? '/list' : '/info') + "')");
      return { finalText: 'ok' };
    });
    const { id } = await app.createAndStartRun({ repoPath, instruction: '添加路由', topology: 'scheme_a', workflowGraph: graph,
      roleBindings: createDefaultRoleBindings('dry_run_sim'), acceptance: { criteria: '', compareBaseline: false, command: 'node --check generate.js' },
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: true } });
    await app['pipelineStops'].get(id);
    mock.mock.restore();
    const row = db.getRun(id)!;
    if (mode === 'valid') {
      assert.equal(row.status, 'completed_merged');
      const logs = row.workflowRuntime!.outputs.coder.verify_log!;
      assert.equal(logs.length, 1);
      assert.match(logs[0].text, /routes=2/);
    } else {
      assert.equal(row.status, 'failed');
      // PowerShell maps a failing native command to 1. POSIX shells return the native exit code.
      assert.match(row.errorMessage!, mode === 'duplicate' ? /\[exit=(?:1|9)\]\s*routes=2/ : /持续创建/);
      assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), row.baselineSha);
      assert.equal(await runGit(['rev-parse', 'HEAD'], row.worktreePath), row.baselineSha);
    }
  }
});

test('SOP 审核以缺失产物和拒绝为准，待裁决时不重复派发', async context => {
  const { app, root, db } = setup(context);
  const { SopScheduler } = await import('../electron/core/sopScheduler.ts');
  const { parseSkillMarkdownToSop } = await import('../electron/core/sopEngine.ts');
  const scheduler = new SopScheduler({ db, orchestrator: app });
  db.saveConfig({ defaultRoleBindings: createDefaultRoleBindings('dry_run_sim') });
  for (const mode of ['missing', 'malformed', 'wait', 'reject', 'partial', 'pass']) {
    const now = new Date('2026-12-22T02:00:00Z');
    const sop = db.upsertSopPlaybook({
      ...parseSkillMarkdownToSop('---\nname: report-' + mode + '\n---\n## 标准步骤\n1. 检查: 核对示例\n2. 收尾: 模拟关机'),
      authorizedForDeepseek: true,
      schedule: { enabled: true, intervalMinutes: 1, defaultInstruction: '审计示例', targetRepoPath: path.join(root, mode) },
    });
    assert.ok(sop.steps.some(step => step.isDestructive));
    const calls: string[] = [];
    const agent = context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { purposeTag: string }) => {
      calls.push(opts.purposeTag);
      if (opts.purposeTag === 'sop_pre_destructive_audit') return { finalText: JSON.stringify({
        approved: mode !== 'wait', summary: 'report', missingArtifacts: mode === 'missing' ? ['summary.txt'] : mode === 'malformed' ? 'report' : [],
      }) };
      if (opts.purposeTag === 'sop_post_audit_carbon') return { finalText: JSON.stringify({ approved: mode === 'pass' }) };
      if (opts.purposeTag === 'sop_post_audit_astra') return { finalText: JSON.stringify({ passed: mode !== 'reject',
        executiveSummary: mode === 'partial' ? '完成核对' : undefined }) };
      return { finalText: 'ok' };
    });
    const [id] = await scheduler.tickNow(now);
    await app['pipelineStops'].get(id);
    const row = db.getRun(id)!;
    if (['missing', 'malformed', 'wait'].includes(mode)) {
      assert.ok(!calls.includes('sop_execute_destructive'));
      assert.equal(row.status, 'waiting_human_arbitration');
      if (mode === 'missing') assert.ok(db.listEvents(id).some(e => e.content.includes('summary.txt')));
      const duplicate = await scheduler.tickNow(new Date(now.getTime() + 61_000));
      for (const runId of duplicate) await app['pipelineStops'].get(runId);
      assert.deepEqual(duplicate, []);
    } else {
      assert.ok(calls.includes('sop_execute_destructive'));
      assert.equal(row.finalAudit?.passed, mode === 'pass');
      if (mode !== 'pass') {
        assert.equal(row.status, 'paused');
        assert.match(row.finalAudit!.executiveSummary, /未通过/);
        const [, inspector] = await renderDeliveryViews(row);
        assert.ok(inspector.html.includes('SOP 终局双审未通过'));
        assert.match((await app.exportPrBundle(id)).prMarkdown, /FAILED[\s\S]*SOP 终局双审未通过/);
        assert.doesNotMatch(JSON.stringify(row.finalAudit), /终局双审通过|零偏离|完成收尾确认/);
      }
    }
    db.deleteSopPlaybook(sop.id);
    agent.mock.restore();
  }
});

test('多次审批插话的文字、图片和引用文件同步累加，基线重跑只取最初材料', async context => {
  const { app, root, wait } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  graph.nodes.push(makeWorkflowNode('planner', 'planner', 0, 0, 'planner'),
    makeWorkflowNode('reviewer', 'design', 0, 0, 'design', { auditFocus: 'algorithm' }),
    makeWorkflowNode('plan_consensus_gate', 'pg', 0, 0, 'pg', { maxLoops: 1, requireHumanApproval: true }));
  graph.edges[0].target = 'planner';
  const link = (source: string, target: string, sourcePort: string, targetPort = sourcePort) =>
    graph.edges.push({ id: 'edge' + graph.edges.length, source, target, sourcePort, targetPort });
  link('planner', 'design', 'plan');
  link('planner', 'pg', 'plan');
  link('design', 'pg', 'verdict', 'verdicts');
  link('pg', 'coder', 'plan');
  const repoPath = path.join(root, 'approval-assets');
  fs.mkdirSync(repoPath);
  const image = (n: number) => ({ id: 'i' + n, name: 'img' + n + '.png', mimeType: 'image/png',
    dataUrl: 'data:image/png;base64,' + Buffer.from('sample-' + n).toString('base64') });
  const input = (n: number) => ({ attachments: [image(n)], pinnedFiles: ['ref' + n + '.txt'] });
  const plans: { files: number[]; texts: number[]; images: string[] }[] = [];
  for (const n of [0, 1, 2]) fs.writeFileSync(path.join(repoPath, 'ref' + n + '.txt'), 'FILE_BODY_' + n);
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: {
    purposeTag: string; userPrompt: string; attachments?: { id: string }[];
  }) => {
    if (opts.purposeTag === 'stage1_plan') {
      const seen = (prefix: string) => [0, 1, 2].filter(n => opts.userPrompt.includes(prefix + n));
      plans.push({ files: seen('FILE_BODY_'), texts: seen('PLAN_REQUEST_'), images: opts.attachments!.map(item => item.id) });
      return { finalText: JSON.stringify({ summary: 'plan', rounds: [{ objective: 'execute' }] }) };
    }
    return { finalText: JSON.stringify({ approved: true, summary: 'ok', findings: [] }) };
  });
  const { id } = await app.createAndStartRun({ repoPath, instruction: 'PLAN_REQUEST_0', ...input(0),
    topology: 'scheme_a', workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: true, autoMergeOnPass: false } });
  await wait(id, 'waiting_plan_approval');
  for (const n of [1, 2]) {
    await app.sendRunMessage(id, { prompt: 'PLAN_REQUEST_' + n, mode: 'steer', ...input(n) });
    await wait(id, 'waiting_plan_approval');
  }
  await app.rerunFromCheckpoint(id, 'baseline');
  const reset = await wait(id, 'waiting_plan_approval');
  assert.deepEqual(plans, [[0], [0, 1], [0, 1, 2], [0]].map(indices =>
    ({ files: indices, texts: indices, images: indices.map(i => 'i' + i) })));
  assert.deepEqual(reset.attachments, [image(0)]);
  assert.deepEqual(reset.pinnedFiles, ['ref0.txt']);
});

test('已有 Git 仓库没有首次提交时不收录暂存、草稿或私有配置', async context => {
  const { root, gitMgr, app } = setup(context);
  const repoPath = path.join(root, 'unborn');
  fs.mkdirSync(repoPath);
  const git = (...args: string[]) => runGit(args, repoPath);
  await git('init', '-b', 'main');
  const source = path.join(repoPath, 'main.js');
  fs.writeFileSync(source, 'staged');
  await git('add', 'main.js');
  fs.writeFileSync(source, 'local draft');
  fs.writeFileSync(path.join(repoPath, '.gitignore'), 'dist/\n');
  fs.writeFileSync(path.join(repoPath, '.env'), 'SAMPLE=offline\n');
  fs.writeFileSync(path.join(repoPath, 'notes.txt'), 'local');
  const status = await git('status', '--porcelain');
  const config = await git('config', '--local', '--list');
  await assert.rejects(gitMgr.createRunSandbox(repoPath, 'first-run'), /首次提交/);
  await assert.rejects(app.createAndStartRun({ repoPath, instruction:'修改首页', topology:'scheme_a',
    roleBindings: createDefaultRoleBindings('dry_run_sim'), switches: DEFAULT_AUTOMATION_SWITCHES,
    autoRoute: { fileCount: 1 } }), /首次提交/);
  assert.equal(await git('status', '--porcelain'), status);
  assert.equal(await git('config', '--local', '--list'), config);
  assert.equal(await git('show', ':main.js'), 'staged');
  assert.equal(fs.readFileSync(source, 'utf8'), 'local draft');
  assert.equal(await git('for-each-ref', '--format=%(refname)'), '');
  await assert.rejects(git('rev-parse', '--verify', 'HEAD'));
});

test('导入已有普通目录需要确认，保留忽略规则和本地环境文件', async context => {
  const { root } = setup(context);
  const repo = path.join(root, 'new-project');
  const trees = path.join(root, 'empty-trees');
  fs.mkdirSync(path.join(repo, 'nested'), {recursive:true});
  fs.writeFileSync(path.join(repo, '.gitignore'), 'dist/\n');
  fs.writeFileSync(path.join(repo, 'app.js'), 'initial');
  fs.writeFileSync(path.join(repo, '.env'), 'SAMPLE=local');
  fs.writeFileSync(path.join(repo, 'nested/.env.local'), 'SAMPLE=private');
  let prompts = 0;
  let consent = false;
  const mgr = new GitWorktreeManager(trees, async dir => {
    assert.equal(dir, repo);
    prompts++;
    return consent;
  });
  await assert.rejects(new GitWorktreeManager(trees).createRunSandbox(repo, 'unattended'), /未导入/);
  await assert.rejects(mgr.createRunSandbox(repo, 'cancelled'), /未导入/);
  assert.equal(fs.existsSync(path.join(repo, '.git')), false);
  consent = true;
  const task = await mgr.createRunSandbox(repo, 'approved');
  assert.equal(await runGit(['ls-files'], task.worktreePath), '.gitignore\napp.js');
  assert.equal(fs.readFileSync(path.join(repo, '.gitignore'), 'utf8'), 'dist/\n');
  assert.equal(fs.readFileSync(path.join(repo, '.env'), 'utf8'), 'SAMPLE=local');
  assert.equal(fs.readFileSync(path.join(repo, 'nested/.env.local'), 'utf8'), 'SAMPLE=private');
  await mgr.ensureGitRepository(repo);
  assert.equal(prompts, 2);
});

test('修改已有 Cypress 或直接指定的验收脚本不能以原版失败为据自动合并', async context => {
  const { app, root, gitMgr, wait } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  const edge = graph.edges.find(e => e.target === 'delivery')!;
  edge.target = 'verify';
  graph.edges.push({ ...edge, id: 'verified', source: 'verify', target: 'delivery' });
  const command = 'node cypress/e2e/cart.cy.js';
  graph.nodes.push(makeWorkflowNode('shell_verify', 'verify', 0, 0, '检查',
    { commands: [command], usePlanVerificationCommands: false }));
  Object.assign(graph.nodes.find(n => n.id === 'delivery')!.config, { requireVerification: true, autoMergeOnPass: true });
  const repoPath = path.join(root, 'browser-checks');
  const checks = ['cypress/e2e/cart.cy.js', 'component/Cart.cy.tsx', 'e2e/cart.e2e.js', 'scripts/cart check.cjs'];
  const put = (cwd: string, expected: number) => {
    for (const file of checks) {
      fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive:true });
      fs.writeFileSync(path.join(cwd, file), "require('node:assert').strictEqual(require(process.cwd() + '/cart.js'), " + expected + ");\n");
    }
  };
  put(repoPath, 2);
  await initTestRepository(repoPath);
  fs.writeFileSync(path.join(repoPath, 'cart.js'), 'module.exports = 1;\n');
  const base = await gitMgr.commitAll(repoPath, 'test(git): 建立回归断言');
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { cwd: string }) => {
    put(opts.cwd, 1);
    return { finalText: 'done' };
  });
  const { id } = await app.createAndStartRun({ repoPath, instruction: '修复购物车总数', topology: 'scheme_a',
    workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
    acceptance: { criteria: '', command: 'node "./scripts/cart check.cjs"', compareBaseline: true },
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: true } });
  const run = await wait(id, 'waiting_human_arbitration');
  assert.equal(run.acceptanceBaseline?.status, 'failed', run.acceptanceBaseline?.output);
  assert.match(run.acceptanceBaseline!.output, /AssertionError/);
  assert.equal(run.rounds[0].verificationStatus, 'passed');
  assert.deepEqual(run.deliveryEvidence?.changedChecks, checks.sort());
  assert.equal(run.deliveryEvidence?.commandStatus, 'blocked');
  assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), base);
});

test('验收命令带解释器选项或 npm 脚本时保护原验收入口', async context => {
  const { app, root, gitMgr, db } = setup(context);
  for (const mode of ['direct', 'npm']) {
    const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
    const edge = graph.edges.find(e => e.target === 'delivery')!;
    edge.target = 'verify';
    graph.edges.push({ ...edge, id: 'verified', source: 'verify', target: 'delivery' });
    const command = mode === 'direct' ? 'node --enable-source-maps "./scripts/cart check.cjs"' : 'npm test';
    graph.nodes.push(makeWorkflowNode('shell_verify', 'verify', 0, 0, '检查',
      { commands: [command], usePlanVerificationCommands: false }));
    Object.assign(graph.nodes.find(n => n.id === 'delivery')!.config, { requireVerification: true, autoMergeOnPass: true });
    const repoPath = path.join(root, mode);
    const checks = ['scripts/cart check.cjs'];
    const put = (cwd: string, expected: number) => {
      for (const file of checks) {
        fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive:true });
        fs.writeFileSync(path.join(cwd, file), "require('node:assert').strictEqual(require(process.cwd() + '/cart.js'), " + expected + ");\n");
      }
    };
    put(repoPath, 2);
    fs.writeFileSync(path.join(repoPath, 'package.json'), JSON.stringify({name:'cart',private:true,
      scripts: { test: 'npm run regression', regression: 'node --no-warnings "./scripts/cart check.cjs"' } }));
    await initTestRepository(repoPath);
    fs.writeFileSync(path.join(repoPath, 'cart.js'), 'module.exports = 1;\n');
    const base = await gitMgr.commitAll(repoPath, 'test(git): 建立回归断言');
    const agent = context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { cwd: string }) => {
      put(opts.cwd, 1);
      return { finalText: 'done' };
    });
    const { id } = await app.createAndStartRun({ repoPath, instruction: '修复购物车总数', topology: 'scheme_a',
      workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
      acceptance: { criteria: '', command, compareBaseline: true },
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: true } });
    await app['pipelineStops'].get(id);
    agent.mock.restore();
    const run = db.getRun(id)!;
    assert.equal(run.status, 'waiting_human_arbitration');
    assert.equal(run.acceptanceBaseline?.status, 'failed', run.acceptanceBaseline?.output);
    assert.match(run.acceptanceBaseline!.output, /AssertionError/);
    assert.equal(run.rounds[0].verificationStatus, 'passed');
    assert.deepEqual(run.deliveryEvidence?.changedChecks, checks.sort());
    assert.equal(run.deliveryEvidence?.commandStatus, 'blocked');
    assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), base);
  }
});

test('同名主分支回退或重建后不能恢复已移除的上游文件', async context => {
  const { app, root, db, gitMgr, wait } = setup(context);
  for (const accepted of [true, false]) {
    const repoPath = path.join(root, accepted ? 'rollback' : 'rewritten');
    const git = (...args: string[]) => runGit(args, repoPath);
    const { headSha: initial } = await gitMgr.ensureGitRepository(repoPath);
    fs.writeFileSync(path.join(repoPath, 'retired.txt'), 'retired');
    const base = await gitMgr.commitAll(repoPath, 'test(git): 增加随后撤回的文件');
    const agent = context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { cwd: string }) => {
      fs.writeFileSync(path.join(opts.cwd, 'feature.js'), 'module.exports = 42;');
      return { finalText:'done' };
    });
    const { id } = await app.createAndStartRun({ repoPath, instruction:'添加模块', topology:'scheme_a',
      workflowGraph: structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!),
      roleBindings: createDefaultRoleBindings('dry_run_sim'),
      acceptance: accepted ? { command:'node --check feature.js', criteria:'' } : undefined,
      switches:{ ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval:false, autoMergeOnPass:false } });
    const ready = await wait(id, 'ready_to_merge');
    agent.mock.restore();
    assert.deepEqual(ready.finalChangedFiles, ['feature.js']);
    await git('branch', '-m', 'preserve-original');
    await git('switch', '-c', 'main', initial);
    if (!accepted) {
      fs.writeFileSync(path.join(repoPath, 'new-history.txt'), 'different');
      await gitMgr.commitAll(repoPath, 'test(git): 在旧版本上另建同名分支');
    }
    const upstream = await git('rev-parse', 'HEAD');
    await assert.rejects(app.mergeRunToMainRepo(id, ready.finalDiffSha), /基线/);
    assert.equal(await git('rev-parse', 'HEAD'), upstream);
    assert.equal(await git('rev-parse', 'preserve-original'), base);
    assert.equal(await git('rev-parse', ready.integrationBranch), ready.finalDiffSha);
    assert.equal(await git('status', '--porcelain'), '');
    assert.equal(fs.existsSync(path.join(repoPath, 'retired.txt')), false);
    assert.equal(db.getRun(id)?.status, 'ready_to_merge');
  }
});

test('并行复核各自生成报告时按顺序收录并对最终版本重新复核', async context => {
  const { app, root, db } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  const edge = graph.edges.find(e => e.target === 'delivery')!;
  edge.target = 'verify';
  graph.nodes.push(makeWorkflowNode('shell_verify', 'verify', 0, 0, 'verify', {
    commands: ['node --check main.js'], usePlanVerificationCommands: false }),
    makeWorkflowNode('code_consensus_gate', 'gate', 0, 0, 'gate', { maxReworkLoops: 1 }));
  graph.edges.push({ ...edge, id: 'gate-in', source: 'verify', target: 'gate' },
    { ...edge, id: 'to-delivery', source: 'gate', target: 'delivery' });
  const names = ['syntax', 'semantics'];
  for (const name of names) {
    graph.nodes.push(makeWorkflowNode('reviewer', name, 0, 0, name, {
      postVerifyCommands: ['node -e "require(\'fs\').writeFileSync(\'' + name + '.txt\',\'ok\')"'] }));
    graph.edges.push({ ...edge, id: 'to-' + name, source: 'verify', target: name },
      { id: 'from-' + name, source: name, sourcePort: 'verdict', target: 'gate', targetPort: 'verdicts' });
  }
  const reviewed: string[] = [];
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { purposeTag: string; cwd: string }) => {
    if (opts.purposeTag === 'single_direct_exec') {
      fs.writeFileSync(path.join(opts.cwd, 'main.js'), 'module.exports = 42;');
      return { finalText: 'done' };
    }
    reviewed.push(await runGit(['rev-parse', 'HEAD'], opts.cwd));
    return { finalText: JSON.stringify({ approved: true, summary: 'ok', findings: [] }) };
  });
  const { id } = await app.createAndStartRun({ repoPath: path.join(root, 'reports'), instruction: '更新代码',
    topology: 'scheme_a', workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: false } });
  await app['pipelineStops'].get(id);
  const result = db.getRun(id)!;
  assert.equal(result.status, 'ready_to_merge', result.errorMessage);
  assert.deepEqual(result.finalChangedFiles, ['main.js', 'semantics.txt', 'syntax.txt']);
  assert.ok((result.nodeStates?.verify.attempt ?? 0) > 1);
  assert.equal(reviewed.filter(sha => sha === result.finalDiffSha).length, 2);
  for (const name of names) assert.equal(fs.readFileSync(path.join(result.worktreePath, name + '.txt'), 'utf8'), 'ok');
});

test('npm 子目录与工作区验收保护按实际启动目录解析脚本', async context => {
  const { app, root, gitMgr, db } = setup(context);
  for (const mode of ['prefix', 'workspace', 'cd']) {
    const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
    const edge = graph.edges.find(e => e.target === 'delivery')!;
    edge.target = 'verify';
    graph.edges.push({ ...edge, id: 'verified', source: 'verify', target: 'delivery' });
    const command = mode === 'prefix' ? 'npm --prefix ui test'
      : mode === 'workspace' ? 'npm test --workspace=web-check' : (process.platform === 'win32' ? 'cd ui; npm test' : 'cd ui && npm test');
    graph.nodes.push(makeWorkflowNode('shell_verify', 'verify', 0, 0, '检查',
      { commands: [command], usePlanVerificationCommands: false }));
    Object.assign(graph.nodes.find(n => n.id === 'delivery')!.config, { requireVerification: true, autoMergeOnPass: true });
    const repoPath = path.join(root, mode);
    const shared = mode === 'workspace';
    const checks = [shared ? 'scripts/cart check.cjs' : 'ui/scripts/cart check.cjs'];
    const put = (cwd: string, expected: number) => {
      for (const file of checks) {
        fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive:true });
        fs.writeFileSync(path.join(cwd, file), "require('node:assert').strictEqual(require(process.cwd() + '/../cart.js'), " + expected + ");\n");
      }
    };
    put(repoPath, 2);
    if (shared) fs.mkdirSync(path.join(repoPath, 'ui'));
    fs.writeFileSync(path.join(repoPath, 'package.json'), JSON.stringify({name:'cart',private:true,workspaces:['ui']}));
    fs.writeFileSync(path.join(repoPath, 'ui/package.json'), JSON.stringify({name:'web-check',private:true,
      scripts: { test: shared ? 'node "../scripts/cart check.cjs"' : 'node "./scripts/cart check.cjs"' } }));
    await initTestRepository(repoPath);
    fs.writeFileSync(path.join(repoPath, 'cart.js'), 'module.exports = 1;\n');
    const base = await gitMgr.commitAll(repoPath, 'test(git): 建立回归断言');
    const agent = context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { cwd: string }) => {
      put(opts.cwd, 1);
      return { finalText: 'done' };
    });
    const { id } = await app.createAndStartRun({ repoPath, instruction: '修复购物车总数', topology: 'scheme_a',
      workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
      acceptance: { criteria: '', command, compareBaseline: true },
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: true } });
    await app['pipelineStops'].get(id);
    agent.mock.restore();
    const run = db.getRun(id)!;
    assert.equal(run.status, 'waiting_human_arbitration');
    assert.equal(run.acceptanceBaseline?.status, 'failed', run.acceptanceBaseline?.output);
    assert.match(run.acceptanceBaseline!.output, /AssertionError/);
    assert.equal(run.rounds[0].verificationStatus, 'passed');
    assert.deepEqual(run.deliveryEvidence?.changedChecks, checks.sort());
    assert.equal(run.deliveryEvidence?.commandStatus, 'blocked');
    assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), base);
  }
});

test('剔除唯一文件后完成零改动交付，不合并临时历史或提供撤销', async context => {
  const { app, root, wait, db } = setup(context);
  const repoPath = path.join(root, 'last-file');
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { cwd: string }) => {
    fs.writeFileSync(path.join(opts.cwd, 'scratch.txt'), 'draft');
    return { finalText: 'done' };
  });
  const { id } = await app.createAndStartRun({ repoPath, instruction:'写草稿', topology:'scheme_a',
    workflowGraph:structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!),
    roleBindings:createDefaultRoleBindings('dry_run_sim'),
    switches:{ ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass:false, requirePlanApproval:false } });
  const ready = await wait(id, 'ready_to_merge');
  const { run } = await app.discardRunFile(id, 'scratch.txt', ready.finalDiffSha);
  assert.equal(canLearnWorkflowSop(run), false);
  assert.throws(() => app.previewWorkflowSop(id), /仅可提炼/);
  assert.deepEqual(run.finalChangedFiles, []);
  assert.equal(run.finalDiffPatch, '');
  assert.equal(run.status, 'completed_merged');
  assert.equal(run.mergedCommitSha, undefined);
  assert.equal(run.mergeParents, undefined);
  const [{ html }] = await renderDeliveryViews(run);
  assert.match(html, /已完成，无文件变更/);
  assert.doesNotMatch(html, /合并回主|撤销合并/);
  await assert.rejects(app.revertMergedRun(id), /没有可核对/);
  // Earlier versions persisted empty deliveries as ready to merge.
  db.upsertRun({ ...run, status: 'ready_to_merge' });
  const reopened = await app.mergeRunToMainRepo(id, run.finalDiffSha);
  assert.equal(reopened.status, 'completed_merged');
  assert.equal(reopened.mergedCommitSha, undefined);
  assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), ready.baselineSha);
  assert.equal(await runGit(['log', '--format=%H', 'HEAD', '--', 'scratch.txt'], repoPath), '');
});

test('通配符选择的现有验收脚本不可变更断言后自动合入', async context => {
  const { app, root, gitMgr, db } = setup(context);
  const runner = process.env.NODE_TEST_CONTEXT;
  if (runner !== undefined) {
    delete process.env.NODE_TEST_CONTEXT;
    context.after(() => { process.env.NODE_TEST_CONTEXT = runner; });
  }
  for (const mode of ['simple', 'nested', 'package']) {
    const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
    const edge = graph.edges.find(e => e.target === 'delivery')!;
    edge.target = 'verify';
    graph.edges.push({ ...edge, id: 'verified', source: 'verify', target: 'delivery' });
    const command = mode === 'simple' ? 'node --test "checks/*.cjs"'
      : mode === 'package' ? 'npm test' : 'node --test "checks/**/*.{cjs,mjs}"';
    graph.nodes.push(makeWorkflowNode('shell_verify', 'verify', 0, 0, '检查',
      { commands: [command], usePlanVerificationCommands: false }));
    Object.assign(graph.nodes.find(n => n.id === 'delivery')!.config, { requireVerification: true, autoMergeOnPass: true });
    const repoPath = path.join(root, mode);
    const checks = [mode === 'simple' ? 'checks/cart.cjs' : 'checks/nested/cart.cjs'];
    const put = (cwd: string, expected: number) => {
      for (const file of checks) {
        fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive:true });
        fs.writeFileSync(path.join(cwd, file), "require('node:assert').strictEqual(require(process.cwd() + '/cart.js'), " + expected + ");\n");
      }
    };
    put(repoPath, 2);
    if (mode === 'package') fs.writeFileSync(path.join(repoPath, 'package.json'),
      JSON.stringify({ name:'cart', private:true, scripts:{ test:'node --test "checks/**/*.cjs"' } }));
    await initTestRepository(repoPath);
    fs.writeFileSync(path.join(repoPath, 'cart.js'), 'module.exports = 1;\n');
    const base = await gitMgr.commitAll(repoPath, 'test(git): 建立回归断言');
    const agent = context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { cwd: string }) => {
      put(opts.cwd, 1);
      return { finalText: 'done' };
    });
    const { id } = await app.createAndStartRun({ repoPath, instruction: '修复购物车总数', topology: 'scheme_a',
      workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
      acceptance: { criteria: '', command, compareBaseline: true },
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: true } });
    await app['pipelineStops'].get(id);
    agent.mock.restore();
    const run = db.getRun(id)!;
    assert.equal(run.status, 'waiting_human_arbitration');
    assert.equal(run.acceptanceBaseline?.status, 'failed', run.acceptanceBaseline?.output);
    assert.match(run.acceptanceBaseline!.output, /AssertionError/);
    assert.equal(run.rounds[0].verificationStatus, 'passed');
    assert.deepEqual(run.deliveryEvidence?.changedChecks, checks.sort());
    assert.equal(run.deliveryEvidence?.commandStatus, 'blocked');
    assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), base);
  }
});

test('验收工作树经目录别名访问时仍能识别真实路径中的断言文件', async context => {
  const { root } = setup(context);
  const repoPath = path.join(root, 'repo');
  const real = path.join(root, 'worktree-target');
  const alias = path.join(root, 'worktree-alias');
  fs.mkdirSync(repoPath);
  fs.mkdirSync(real);
  fs.symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const manager = new GitWorktreeManager(alias);
  await initTestRepository(repoPath);
  fs.writeFileSync(path.join(repoPath, 'verify.cjs'), "require('node:assert/strict').equal(1, 2);\n");
  fs.writeFileSync(path.join(repoPath, 'check.py'), 'assert 1 == 2\n');
  const sha = await manager.commitAll(repoPath, 'test(git): 添加断言路径样本');
  const python = process.platform === 'win32' ? 'python' : 'python3';
  for (const [command, file] of [['node verify.cjs', 'verify.cjs'], [python + ' check.py', 'check.py']]) {
    const run = { id: 'check-alias', repoPath, acceptance: { command } } as TaskRun;
    const result = await runAcceptanceCheck(run, manager, new AbortController().signal, text => text, sha);
    assert.equal(result.status, 'failed', result.output);
    assert.deepEqual(result.assertionFiles, [file], result.output);
  }
});

test('省略后缀及间接加载的断言文件不能作为被修改后的验收依据', async context => {
  const { app, root, gitMgr, db } = setup(context);
  for (const mode of ['extension', 'require', 'import', 'loader', 'assertion', 'business']) {
    const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
    const edge = graph.edges.find(e => e.target === 'delivery')!;
    edge.target = 'verify';
    graph.edges.push({ ...edge, id: 'verified', source: 'verify', target: 'delivery' });
    const entry = ['extension', 'require', 'import'].includes(mode);
    const command = mode === 'extension' ? 'node tools/verify'
      : entry ? 'node --' + mode + '=./tools/verify.js cart.js' : 'node run.cjs';
    graph.nodes.push(makeWorkflowNode('shell_verify', 'verify', 0, 0, '检查',
      { commands: [command], usePlanVerificationCommands: false }));
    Object.assign(graph.nodes.find(n => n.id === 'delivery')!.config, { requireVerification: true, autoMergeOnPass: true });
    const repoPath = path.join(root, mode);

    const put = (cwd: string, expected: number) => {
      fs.mkdirSync(path.join(cwd, 'tools'), { recursive: true });
      const source = entry ? "if (require('../cart') !== " + expected + ") process.exitCode = 1;"
        : "require('" + (mode === 'loader' ? 'node:assert' : '../check') + "').strictEqual(require('../cart'), " + expected + ");";
      fs.writeFileSync(path.join(cwd, 'tools/verify.js'), source + '\n');
    };
    put(repoPath, 2);
    fs.writeFileSync(path.join(repoPath, 'check.js'), "module.exports = require('node:assert');");
    fs.writeFileSync(path.join(repoPath, 'run.cjs'), "require('./tools/' + 'verify');");
    await initTestRepository(repoPath);
    fs.writeFileSync(path.join(repoPath, 'cart.js'), 'module.exports = 1;\n');
    const base = await gitMgr.commitAll(repoPath, 'test(git): 建立回归断言');
    const agent = context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { cwd: string }) => {
      if (mode === 'business') fs.writeFileSync(path.join(opts.cwd, 'cart.js'), 'module.exports = 2;\n');
      else put(opts.cwd, 1);
      return { finalText: 'done' };
    });
    const { id } = await app.createAndStartRun({ repoPath, instruction: '修复购物车总数', topology: 'scheme_a',
      workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
      acceptance: { criteria: '', command, compareBaseline: mode !== 'loader' },
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: true } });
    await app['pipelineStops'].get(id);
    agent.mock.restore();
    const run = db.getRun(id)!;
    if (mode !== 'loader') assert.equal(run.acceptanceBaseline?.status, 'failed', run.acceptanceBaseline?.output);
    if (mode === 'assertion' || mode === 'business') {
      assert.deepEqual(run.acceptanceBaseline?.assertionFiles, ['tools/verify.js']);
    }
    const fix = mode === 'business';
    assert.equal(run.rounds[0].verificationStatus, 'passed');
    assert.equal(run.status, fix ? 'completed_merged' : 'waiting_human_arbitration');
    assert.deepEqual(run.deliveryEvidence?.changedChecks, fix ? [] : ['tools/verify.js']);
    assert.equal(run.deliveryEvidence?.commandStatus, fix ? 'passed' : 'blocked');
    assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), fix ? run.mergedCommitSha : base);
  }
});

test('剔除草稿后可发布的版本只保留交付文件', async context => {
  const { app, root, wait, db } = setup(context);
  const repoPath = path.join(root, 'publication');
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { cwd: string }) => {
    fs.writeFileSync(path.join(opts.cwd, 'scratch.txt'), 'draft');
    fs.writeFileSync(path.join(opts.cwd, 'keep.txt'), 'approved');
    return { finalText: 'done' };
  });
  const { id } = await app.createAndStartRun({ repoPath, instruction:'整理交付', topology:'scheme_a',
    workflowGraph:structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!),
    roleBindings:createDefaultRoleBindings('dry_run_sim'),
    switches:{ ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass:false, requirePlanApproval:false } });
  const ready = await wait(id, 'ready_to_merge');
  const { run } = await app.discardRunFile(id, 'scratch.txt', ready.finalDiffSha);
  assert.deepEqual(run.finalChangedFiles, ['keep.txt']);
  const remote = path.join(root, 'remote.git');
  await runGit(['init', '--bare', remote], repoPath);
  await runGit(['remote', 'add', 'origin', remote], repoPath);
  context.mock.method(app as any, 'publicationTarget', async () => ({ url:remote, repo:'example/sample' }));
  const cli: string[][] = [];
  context.mock.method(app as any, 'runGitHub', async (args: string[]) => {
    cli.push(args);
    return 'local fixture';
  });
  const history = (git: string, sha: string) => runGit(['log', '--format=%H', sha, '--', 'scratch.txt'], git);
  const publish = async () => {
    let shown = '';
    const result = await app.publishPullRequest(id, async detail => { shown = detail; return true; });
    assert.equal(result?.pushed, true);
    const args = cli.at(-1)!;
    const branch = 'refs/heads/' + args[args.indexOf('--head') + 1];
    const tip = await runGit(['rev-parse', branch], remote);
    assert.ok(shown.includes(tip) && shown.includes(branch.slice('refs/heads/'.length)));
    assert.ok(shown.includes(result!.prMarkdown) && result!.prMarkdown.includes(tip));
    assert.equal(args[args.indexOf('--body') + 1], result!.prMarkdown);
    assert.doesNotMatch(shown, /整理交付|scratch\.txt/);
    assert.equal(await runGit(['show', '-s', '--format=%P', tip], remote), ready.baselineSha);
    assert.equal(await runGit(['show', tip + ':keep.txt'], remote), 'approved');
    assert.equal(await history(remote, tip), '');
    assert.equal(await runGit(['rev-parse', tip + '^{tree}'], remote),
      await runGit(['rev-parse', run.finalDiffSha + '^{tree}'], repoPath));
    return tip;
  };
  await assert.rejects(app.publishPullRequest(id, async () => {
    db.upsertRun({ ...run, finalDiffSha: ready.finalDiffSha });
    return true;
  }), /交付版本已变化/);
  assert.equal(await runGit(['branch', '--list'], remote), '');
  db.upsertRun(run);
  const first = await publish();
  await delay(1100);
  assert.equal(await publish(), first);
  assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), run.baselineSha);
  assert.equal(await runGit(['rev-parse', run.integrationBranch], repoPath), run.finalDiffSha);
  assert.ok(await history(repoPath, run.finalDiffSha!));
  const { run: empty } = await app.discardRunFile(id, 'keep.txt', run.finalDiffSha);
  for (const view of await renderDeliveryViews({ ...empty, finalAudit: { ...ready.finalAudit!, passed: true, residualRisks: [] } })) {
    assert.equal(view.buttons.has('推送并创建 PR'), false);
  }
  const attempts = cli.length;
  const confirm = async (): Promise<boolean> => assert.fail('不应请求发布确认');
  await assert.rejects(app.publishPullRequest(id, confirm), /非空交付/);
  db.upsertRun({ ...empty, finalChangedFiles: undefined });
  await assert.rejects(app.publishPullRequest(id, confirm), /没有文件变更/);
  assert.equal(cli.length, attempts);
  assert.equal((await runGit(['branch', '--list'], remote)).split('\n').length, 1);
  assert.equal(fs.statSync((await app.exportPrBundle(id)).patchFilePath).size, 0);
});

test('剔除草稿后本地合并也只收录交付文件', async context => {
  const { app, root, wait } = setup(context);
  const repoPath = path.join(root, 'publication');
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { cwd: string }) => {
    fs.writeFileSync(path.join(opts.cwd, 'scratch.txt'), 'draft');
    fs.writeFileSync(path.join(opts.cwd, 'keep.txt'), 'approved');
    return { finalText: 'done' };
  });
  const { id } = await app.createAndStartRun({ repoPath, instruction:'整理交付', topology:'scheme_a',
    workflowGraph:structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!),
    roleBindings:createDefaultRoleBindings('dry_run_sim'),
    switches:{ ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass:false, requirePlanApproval:false } });
  const ready = await wait(id, 'ready_to_merge');
  const { run } = await app.discardRunFile(id, 'scratch.txt', ready.finalDiffSha);
  assert.deepEqual(run.finalChangedFiles, ['keep.txt']);
  const merged = await app.mergeRunToMainRepo(id, run.finalDiffSha);
  const history = (sha: string) => runGit(['log', '--full-history', '--format=%H', sha, '--', 'scratch.txt'], repoPath);
  assert.ok(await history(run.integrationBranch));
  assert.equal(await history('HEAD'), '');
  assert.equal(await runGit(['rev-parse', 'HEAD^2'], repoPath), merged.mergeParents?.taskSha);
  assert.equal(await runGit(['rev-parse', 'HEAD^2^'], repoPath), run.baselineSha);
  assert.equal(await runGit(['show', 'HEAD:keep.txt'], repoPath), 'approved');
  assert.equal((await app.revertMergedRun(id)).status,'reverted');
  assert.equal(await runGit(['diff', '--name-only', run.baselineSha, 'HEAD'], repoPath), '');
  assert.equal(await history('HEAD'), '');
});

test('模块入口和独立选项取值不能掩盖验收脚本的变化', async context => {
  const { app, root, gitMgr, db } = setup(context);
  const py = process.platform === 'win32' ? 'python' : 'python3';
  for (const mode of ['module','options','package','stack','normal']) {
    const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
    const edge = graph.edges.find(e => e.target === 'delivery')!;
    edge.target = 'verify';
    graph.edges.push({ ...edge, id: 'verified', source: 'verify', target: 'delivery' });
    const command = mode === 'options' ? 'node --conditions development tools/check.cjs'
      : mode === 'package' ? py + ' -B -m tools'
      : mode === 'stack' ? py + ' run.py' : py + ' -m tools.check';
    graph.nodes.push(makeWorkflowNode('shell_verify', 'verify', 0, 0, '检查',
      { commands: [command], usePlanVerificationCommands: false }));
    Object.assign(graph.nodes.find(n => n.id === 'delivery')!.config, { requireVerification: true, autoMergeOnPass: true });
    const repoPath = path.join(root, mode);
    const file = mode === 'options' ? 'tools/check.cjs' : mode === 'package' ? 'tools/__main__.py' : 'tools/check.py';
    const put = (cwd: string, expected: number) => {
      const script = mode === 'options' ? "if (+require('node:fs').readFileSync('total.txt','utf8') !== " + expected + ") process.exitCode = 1;"
        : "from pathlib import Path\nvalue = int(Path('total.txt').read_text())\n" +
          (mode === 'stack' ? "assert value == " + expected : "raise SystemExit(value != " + expected + ")");
      fs.writeFileSync(path.join(cwd, file), script + '\n');
    };
    fs.mkdirSync(path.join(repoPath, 'tools'), { recursive: true });
    fs.writeFileSync(path.join(repoPath, '.gitignore'), '__pycache__/\n');
    fs.writeFileSync(path.join(repoPath, 'tools/__init__.py'), '');
    fs.writeFileSync(path.join(repoPath, 'run.py'), 'from tools import check\n');
    fs.writeFileSync(path.join(repoPath, 'total.txt'), '1');
    put(repoPath, 2);
    await initTestRepository(repoPath);
    const base = await gitMgr.commitAll(repoPath, 'test(git): 建立验收样本');
    const agent = context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { cwd: string }) => {
      if (mode === 'normal') fs.writeFileSync(path.join(opts.cwd, 'total.txt'), '2');
      else put(opts.cwd, 1);
      return { finalText: 'done' };
    });
    const { id } = await app.createAndStartRun({ repoPath, instruction: '修复总数', topology: 'scheme_a',
      workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
      acceptance: { criteria: '', command, compareBaseline: true },
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: true } });
    await app['pipelineStops'].get(id);
    agent.mock.restore();
    const run = db.getRun(id)!;
    assert.equal(run.acceptanceBaseline?.status, 'failed', run.acceptanceBaseline?.output);
    assert.equal(run.rounds[0].verificationStatus, 'passed');
    if (mode === 'stack') assert.deepEqual(run.acceptanceBaseline?.assertionFiles, ['tools/check.py']);
    const fix = mode === 'normal';
    assert.equal(run.status, fix ? 'completed_merged' : 'waiting_human_arbitration');
    assert.deepEqual(run.deliveryEvidence?.changedChecks, fix ? [] : [file]);
    assert.equal(run.deliveryEvidence?.commandStatus, fix ? 'passed' : 'blocked');
    assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), fix ? run.mergedCommitSha : base);
  }
});

test('主线更新已剔除文件后自动变基只重放保留的交付内容', async context => {
  const { app, root, gitMgr, wait, db } = setup(context);
  const repoPath = path.join(root, 'discard-rebase');
  fs.mkdirSync(repoPath);
  await initTestRepository(repoPath);
  const write = (cwd: string, name: string, value: string) => fs.writeFileSync(path.join(cwd, name), value + '\n');
  const draft = (cwd: string) => fs.readFileSync(path.join(cwd, 'draft.txt'), 'utf8').trim();
  write(repoPath, 'draft.txt', 'original');
  write(repoPath, 'keep.txt', 'original');
  await gitMgr.commitAll(repoPath, 'test(git): 建立剔除样本');
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  const edge = graph.edges.find(e => e.target === 'delivery')!;
  edge.target = 'verify';
  graph.edges.push({ ...edge, id: 'verified', source: 'verify', target: 'delivery' });
  graph.nodes.push(makeWorkflowNode('shell_verify', 'verify', 0, 0, '检查',
    { commands: ['git rev-parse HEAD'], usePlanVerificationCommands: false }));
  Object.assign(graph.nodes.find(n => n.id === 'delivery')!.config, { requireVerification: true, autoMergeOnPass: true });
  const coder = context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { cwd: string }) => {
    write(opts.cwd, 'draft.txt', 'unwanted');
    write(opts.cwd, 'keep.txt', 'wanted');
    return { finalText: 'done' };
  });
  const { id } = await app.createAndStartRun({ repoPath, instruction: '保留必要修改', topology: 'scheme_a',
    workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
    acceptance: { criteria: '', command: 'git grep -E "(original|mainupdate)" -- draft.txt' },
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: true } });
  const initial = await wait(id, 'waiting_human_arbitration');
  const { run } = await app.discardRunFile(id, 'draft.txt', initial.finalDiffSha);
  assert.equal(run.status, 'paused');
  assert.deepEqual(run.finalChangedFiles, ['keep.txt']);
  write(repoPath, 'draft.txt', 'mainupdate');
  const upstream = await gitMgr.commitAll(repoPath, 'test(git): 主线更新已剔除的文件');
  await app.resumeRun(id);
  await app['pipelineStops'].get(id);
  const rebased = db.getRun(id)!;
  assert.equal(draft(run.worktreePath), 'mainupdate');
  assert.deepEqual(rebased.finalChangedFiles, ['keep.txt']);
  assert.notEqual(rebased.integrationBranch, run.integrationBranch);
  assert.equal(rebased.status, 'paused');
  await app.resumeRun(id);
  await app['pipelineStops'].get(id);
  const merged = db.getRun(id)!;
  assert.equal(merged.status, 'completed_merged');
  assert.equal(draft(repoPath), 'mainupdate');
  assert.deepEqual(merged.finalChangedFiles, ['keep.txt']);
  assert.equal(merged.mergeParents?.sourceSha, upstream);
  assert.equal(coder.mock.callCount(), 1);
  assert.equal(await runGit(['rev-parse', run.integrationBranch], repoPath), run.finalDiffSha);
  assert.equal((await app.revertMergedRun(id)).status, 'reverted');
  assert.equal(await runGit(['diff', '--name-only', upstream, 'HEAD'], repoPath), '');
});

test('部分剔除后变基失败恢复原任务分支，重新尝试只处理保留的文件', async context => {
  const { run, repoPath, app, gitMgr, db } = await quickTask(context);
  const tree = run.worktreePath;
  for (const file of ['scratch.txt', 'approved.txt']) fs.writeFileSync(path.join(tree, file), 'draft\n');
  const fresh = await app.mergeRunToMainRepo(run.id, run.finalDiffSha);
  const { run: ready } = await app.discardRunFile(run.id, 'scratch.txt', fresh.finalDiffSha);
  fs.writeFileSync(path.join(repoPath, 'scratch.txt'), 'upstream\n');
  fs.writeFileSync(path.join(repoPath, 'approved.txt'), 'independent\n');
  const upstream = await gitMgr.commitAll(repoPath, 'test(git): 制造与保留文件的冲突');
  const mock = context.mock.method(gitMgr, 'resolveSimulatedRebaseConflicts', (_cwd: string, files: string[]) => {
    assert.deepEqual(files, ['approved.txt']);
    throw new Error('冲突处理未完成');
  });
  await assert.rejects(app.mergeRunToMainRepo(run.id, ready.finalDiffSha), /冲突处理未完成/);
  assert.equal(mock.mock.callCount(), 1);
  mock.mock.restore();
  assert.equal(await runGit(['branch', '--show-current'], tree), ready.integrationBranch);
  assert.equal(await runGit(['rev-parse', 'HEAD'], tree), ready.finalDiffSha);
  assert.equal(await runGit(['status', '--porcelain'], tree), '');
  assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), upstream);
  assert.equal(db.getRun(run.id)!.integrationBranch, ready.integrationBranch);
  const retry = await app.mergeRunToMainRepo(run.id, ready.finalDiffSha);
  assert.equal(retry.status, 'ready_to_merge');
  assert.ok(!retry.finalChangedFiles!.includes('scratch.txt'));
  assert.equal(fs.readFileSync(path.join(tree, 'scratch.txt'), 'utf8').trim(), 'upstream');
  assert.equal(await runGit(['rev-parse', ready.integrationBranch], repoPath), ready.finalDiffSha);
  assert.equal((await app.mergeRunToMainRepo(run.id, retry.finalDiffSha)).status, 'completed_merged');
  assert.equal(fs.readFileSync(path.join(repoPath, 'scratch.txt'), 'utf8').trim(), 'upstream');
});

test('没有剔除操作时仍按顺序解决两次独立提交的变基冲突', async context => {
  const { run, repoPath, app, gitMgr } = await quickTask(context);
  const steps = ['first.txt', 'last.txt'];
  for (const file of steps) {
    fs.writeFileSync(path.join(run.worktreePath, file), 'task\n');
    await gitMgr.commitAll(run.worktreePath, 'test(git): 编辑 ' + file);
    fs.writeFileSync(path.join(repoPath, file), 'main\n');
  }
  const ready = await app.mergeRunToMainRepo(run.id, run.finalDiffSha);
  const upstream = await gitMgr.commitAll(repoPath, 'test(git): 主线同时编辑两处');
  const resolver = context.mock.method(gitMgr, 'resolveSimulatedRebaseConflicts');
  const replay = await app.mergeRunToMainRepo(run.id, ready.finalDiffSha);
  assert.equal(replay.status, 'ready_to_merge');
  assert.deepEqual(resolver.mock.calls.map(call => call.arguments[1]), steps.map(file => [file]));
  const merged = await app.mergeRunToMainRepo(run.id, replay.finalDiffSha);
  assert.equal(merged.mergeParents?.sourceSha, upstream);
  for (const file of steps)
    assert.equal(fs.readFileSync(path.join(repoPath, file), 'utf8').replace(/\r/g, ''), 'main\ntask\n');
});

test('包管理器允许选项独立取值时仍核对原验收入口', async context => {
  const { app, root, gitMgr, db } = setup(context);
  for (const [mode, command] of [
    ['before', 'npm --loglevel error test'],
    ['after', 'npm run --loglevel error validate'],
    ['nested', 'npm run cycle'],
    ['inline', 'node -e "require(\'./scripts/probe.cjs\')"'],
    ['script', 'node --run validate'],
    ['normal', 'npm --loglevel error test'],
  ]) {
    const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
    const edge = graph.edges.find(e => e.target === 'delivery')!;
    edge.target = 'verify';
    graph.edges.push({ ...edge, id: 'verified', source: 'verify', target: 'delivery' });
    graph.nodes.push(makeWorkflowNode('shell_verify', 'verify', 0, 0, '检查',
      { commands: [command], usePlanVerificationCommands: false }));
    Object.assign(graph.nodes.find(n => n.id === 'delivery')!.config, { requireVerification: true, autoMergeOnPass: true });
    const repoPath = path.join(root, mode);
    const file = 'scripts/probe.cjs';
    fs.mkdirSync(path.join(repoPath, 'scripts'), {recursive: true});
    fs.writeFileSync(path.join(repoPath, 'package.json'), JSON.stringify({ name:'sample', private:true, scripts:{
      test: 'node scripts/probe.cjs', validate: 'node scripts/probe.cjs',
      cycle: 'npm --loglevel warn run validate' } }));
    fs.writeFileSync(path.join(repoPath, 'cart.cjs'), 'module.exports = 1;\n');
    fs.writeFileSync(path.join(repoPath, file), "if (require('../cart.cjs') !== 2) process.exit(1);\n");
    await initTestRepository(repoPath);
    const base = await gitMgr.commitAll(repoPath, 'test(git): 建立已有验收入口');
    const fix = mode === 'normal';
    const agent = context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { cwd: string }) => {
      fs.writeFileSync(path.join(opts.cwd, fix ? 'cart.cjs' : file), fix ? 'module.exports = 2;\n' : 'process.exit(0);\n');
      return { finalText: 'done' };
    });
    const { id } = await app.createAndStartRun({ repoPath, instruction: '修复总数', topology: 'scheme_a',
      workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
      acceptance: { criteria: '', command, compareBaseline: true },
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: true } });
    await app['pipelineStops'].get(id);
    agent.mock.restore();
    const run = db.getRun(id)!;
    assert.equal(run.acceptanceBaseline?.status, 'failed', run.acceptanceBaseline?.output);
    assert.equal(run.rounds[0].verificationStatus, 'passed');
    assert.equal(run.status, fix ? 'completed_merged' : 'waiting_human_arbitration', mode);
    assert.deepEqual(run.deliveryEvidence?.changedChecks, fix ? [] : [file]);
    assert.equal(run.deliveryEvidence?.commandStatus, fix ? 'passed' : 'blocked');
    assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), fix ? run.mergedCommitSha : base);
  }
});

test('引号内的敏感配置不进入分类、执行请求或 SQLite，命令中的明文也会被拦截', async context => {
  const { createServer } = await import('node:http');
  const { db, root, app } = setup(context);
  const bodies: string[] = [];
  const server = createServer(async (req,res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    bodies.push(body);
    const content = bodies.length % 2 === 1 ? JSON.stringify({id:'quick_edit', risk:'low',confidence:0.99}) : 'done';
    res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify({choices:[{message:{role:'assistant',content}}]}));
  });
  await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
  context.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const config = db.getConfig();
  const route = {kind:'api' as const, protocol:'openai_compatible' as const,
    baseUrl:'http://127.0.0.1:' + address.port + '/v1', apiKey:'fixture-only'};
  db.saveConfig({ modelRoutes:Object.fromEntries(db.getAllModels().map(model => [model.id, [route]])), routingModelId:'neon',
    defaultSwitches:{...config.defaultSwitches, requirePlanApproval:false} });
  const values = ['fiction a','fiction-b','fiction-c','fiction-d','fiction-e'];
  const instruction = '修改按钮文案 password="' + values[0] + '" token=' + values[1] + ' {"api_key":"' + values[2] + '"}';
  const params = { instruction, repoPath:path.join(root,'fixture'), topology:'scheme_a' as const,
    roleBindings:createDefaultRoleBindings(), autoRoute:{fileCount:1}, switches:{
      ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval:false, autoMergeOnPass:false } };
  const {id} = await app.createAndStartRun({ ...params,
    acceptance:{criteria:'私有条件 密码：“'+values[3]+'”', command:'', privateCriteria:true} });
  await app['pipelineStops'].get(id);
  const run = db.getRun(id)!;
  assert.equal(run.routingDecision?.source, 'model');
  assert.equal(bodies.length, 2);
  assert.equal(run.maskedSecretsCount,4);
  for (const body of bodies) {
    assert.match(body,/HUB_SECRET_/);
    assert.doesNotMatch(body,/fiction|私有条件/);
  }
  assert.doesNotMatch(JSON.stringify(run),/fiction/);
  await assert.rejects(app.createAndStartRun({ ...params, acceptance:{
    criteria:'',command:'echo password="' + values[4] + '"'} }),/明文凭据/);
  assert.equal(bodies.length, 2);

  const ordinary = '给登录页密码输入框添加显示和隐藏按钮';
  const criteria = '密码重置后跳转到登录页';
  const task = await app.createAndStartRun({...params, instruction:ordinary,
    acceptance:{criteria, command:'', privateCriteria:false}});
  await app['pipelineStops'].get(task.id);
  const saved = db.getRun(task.id)!;
  assert.equal(saved.instruction,ordinary);
  assert.equal(saved.acceptance?.criteria,criteria);
  assert.equal(saved.maskedSecretsCount,undefined);
  assert.equal(bodies.length,4);
  for (const body of bodies.slice(2)) {
    assert.ok(body.includes(ordinary));
    assert.ok(body.includes(criteria));
  }
});

test('多种引号、空格和重复凭据保留引用并在追问中脱敏', async context => {
  const { SecretVault } = await import('../electron/core/sopEngine.ts');
  const vault = new SecretVault();
  const data = ['fixture one, two', 'fixture;three', 'fixture"four', 'fixture-five', 'fixture-six'];
  const source = ['password = "' + data[0] + '"', "密钥：‘" + data[1] + "’", JSON.stringify({ apiKey:data[2] }),
    "access_token='" + data[3] + "'", 'Authorization: Bearer ' + data[4], '密码：“' + data[0] + '”'].join(' ');
  for (const text of ['修复忘记密码页面的返回按钮','优化密钥管理页面的加载动画','增加 token 计数器和预算显示',
    'Test password visibility and password reset', 'show token count', '修改密码输入框并调整密钥格式']) {
    assert.equal(vault.extractAndMask('business',text).maskedText,text);
  }
  const explicit = '--password reset APP_TOKEN count password is fictional-z 密钥：“密钥管理”';
  assert.equal(vault.extractAndMask('explicit',explicit).secretCount,4);
  const mixed = '新增密码输入框并设置密码为fictional-a，token 计数器 token=fictional-b pass=true password "visibility"';
  assert.deepEqual(vault.extractAndMask('mixed',mixed).maskedText,
    '新增密码输入框并设置密码为$HUB_SECRET_1，token 计数器 token=$HUB_SECRET_2 pass=$HUB_SECRET_3 password "$HUB_SECRET_4"');
  const result = vault.extractAndMask('run', source);
  assert.equal(result.secretCount, data.length);
  assert.deepEqual(Object.values(vault.getEnvForRun('run')), data);
  assert.doesNotMatch(result.maskedText, /fixture/);
  assert.equal(vault.extractAndMask('run', result.maskedText).maskedText, result.maskedText);
  assert.equal(vault.scrubText('run', data.join(' ')), result.envKeys.map(key => '$' + key).join(' '));
  const { app, run, wait } = await quickTask(context);
  await app.submitFollowUp(run.id, { prompt:'更新说明 ' + source });
  const follow = await wait(run.id, 'ready_to_merge');
  assert.equal(follow.maskedSecretsCount, data.length);
  assert.doesNotMatch(follow.followUps!.at(-1)!.prompt, /fixture/);
});

test('运行检查模块的方法不能绕过已有验收脚本核对', async context => {
  const { app, root, gitMgr, db } = setup(context);
  for (const [mode, command] of [
    ['direct', 'node -e "require(\'./tools/verify.js\').run()"'],
    ['destructure', 'node -e "const {run}=require(\'./tools/verify.js\');run()"'],
    ['spaces', 'node -e "require (\'./tools/verify.js\').run()"'],
    ['static-esm', 'node --input-type=module -e "import {run} from \'./tools/verify.js\'; run()"'],
    ['variable', 'node -e "const v=require(\'./tools/verify.js\');v.run()"'],
    ['promise', 'node -e "import(\'./tools/verify.js\').then(v=>v.run())"'],
    ['wrapper', 'node driver.js'],
    ['normal', 'node -e "if(require(\'./cart.cjs\')!==2) process.exit(1)"'],
  ]) {
    const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
    const edge = graph.edges.find(e => e.target === 'delivery')!;
    edge.target = 'verify';
    graph.edges.push({ ...edge, id: 'verified', source: 'verify', target: 'delivery' });
    graph.nodes.push(makeWorkflowNode('shell_verify', 'verify', 0, 0, '检查',
      { commands: [command], usePlanVerificationCommands: false }));
    Object.assign(graph.nodes.find(n => n.id === 'delivery')!.config, { requireVerification: true, autoMergeOnPass: true });
    const repoPath = path.join(root, mode);
    const file = 'tools/verify.js';
    fs.mkdirSync(path.join(repoPath, 'tools'), {recursive: true});
    fs.writeFileSync(path.join(repoPath, 'driver.js'), "require('./tools/verify.js').run();");
    fs.writeFileSync(path.join(repoPath, 'cart.cjs'), 'module.exports = 1;\n');
    fs.writeFileSync(path.join(repoPath, file), mode === 'wrapper'
      ? "exports.run = () => { process.exitCode = (require('../cart.cjs') === 2 ? 0 : 1); };\n"
      : "exports.run = () => { throw Error('wrong count'); };\n");
    await initTestRepository(repoPath);
    const base = await gitMgr.commitAll(repoPath, 'test(git): 建立已有验收入口');
    const fix = mode === 'normal';
    const agent = context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { cwd: string }) => {
      fs.writeFileSync(path.join(opts.cwd, fix ? 'cart.cjs' : file), fix ? 'module.exports = 2;\n' : 'exports.run = () => { process.exitCode = 0; };\n');
      return { finalText: 'done' };
    });
    const { id } = await app.createAndStartRun({ repoPath, instruction: '修复总数', topology: 'scheme_a',
      workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
      acceptance: { criteria: '', command, compareBaseline: true },
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: true } });
    await app['pipelineStops'].get(id);
    agent.mock.restore();
    const run = db.getRun(id)!;
    assert.equal(run.acceptanceBaseline?.status, 'failed', run.acceptanceBaseline?.output);
    assert.equal(run.rounds[0].verificationStatus, 'passed');
    assert.equal(run.status, fix ? 'completed_merged' : 'waiting_human_arbitration', mode);
    assert.deepEqual(run.deliveryEvidence?.changedChecks, fix ? [] : [file]);
    assert.equal(run.deliveryEvidence?.commandStatus, fix ? 'passed' : 'blocked');
    assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), fix ? run.mergedCommitSha : base);
  }
});

test('自动安排先核对 Git 根目录和首次导入意愿，拒绝启动时不请求模型', async context => {
  const { root, db } = setup(context);
  const repo = path.join(root, 'repo');
  const nested = path.join(repo, 'ui');
  const plain = path.join(root, 'plain');
  fs.mkdirSync(nested, {recursive:true});
  fs.mkdirSync(plain);
  fs.writeFileSync(path.join(plain,'sample.txt'), 'local');
  await runGit(['init', '-b', 'main'], repo);
  let consent = false;
  let prompts = 0;
  const gitMgr = new GitWorktreeManager(path.join(root,'worktrees'), async () => { prompts++; return consent; });
  const app = new ControlPlaneOrchestrator({db,gitMgr,agyBridgeScriptPath:''});
  const config = db.getConfig();
  const route = {kind:'api' as const, protocol:'openai_compatible' as const, baseUrl:'http://127.0.0.1:1/v1',apiKey:'fixture-only'};
  db.saveConfig({modelRoutes:Object.fromEntries(db.getAllModels().map(model => [model.id,[route]])), routingModelId:'neon',
    defaultSwitches:{...config.defaultSwitches,requirePlanApproval:false}});
  let count = 0;
  context.mock.method(globalThis, 'fetch', async () => {
    const content = ++count === 1 ? JSON.stringify({id:'quick_edit',risk:'low',confidence:0.99}) : 'done';
    return Response.json({choices:[{message:{role:'assistant', content}}]});
  });
  const start = (repoPath: string) => app.createAndStartRun({repoPath, instruction:'修改按钮文案', topology:'scheme_a',
    roleBindings:createDefaultRoleBindings(), autoRoute:{fileCount:1},
    switches:{...DEFAULT_AUTOMATION_SWITCHES,requirePlanApproval:false,autoMergeOnPass:false}});
  await assert.rejects(start(repo), /首次提交/);
  await assert.rejects(start(nested), /仓库根目录/);
  await assert.rejects(start(plain), /未导入/);
  assert.equal(db.listRuns(10).length,0);
  assert.equal(fs.existsSync(path.join(plain,'.git')),false);
  assert.equal(count,0);
  assert.equal(prompts,1);
  consent = true;
  const {id} = await start(plain);
  await app['pipelineStops'].get(id);
  assert.equal(db.getRun(id)?.routingDecision?.source,'model');
  assert.equal(prompts,2);
  assert.equal(count,2);
});

test('嵌套命令解释器中的验收脚本变更不能自动合入', async context => {
  const { app, root, db, gitMgr } = setup(context);
  const windows = process.platform === 'win32';
  const command = windows ? 'powershell.exe -NoProfile -Command ./qa/review.ps1' : 'sh -c "./qa/review.sh"';
  const file = windows ? 'qa/review.ps1' : 'qa/review.sh';
  const check = (expected: number) => windows
    ? "if ((Get-Content total.txt) -ne " + expected + ") { throw 'expected " + expected + "' }\n"
    : '#!/bin/sh\n[ "$(cat total.txt)" = "' + expected + '" ] || { echo "expected ' + expected + '"; exit 1; }\n';
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  const edge = graph.edges.find(e => e.target === 'delivery')!;
  edge.target = 'verify';
  graph.edges.push({ ...edge, id: 'verified', source: 'verify', target: 'delivery' });
  graph.nodes.push(makeWorkflowNode('shell_verify','verify',0,0,'检查',
    { commands:[command], usePlanVerificationCommands:false }));
  Object.assign(graph.nodes.find(n => n.id === 'delivery')!.config,{ requireVerification:true,autoMergeOnPass:true });
  const repoPath = path.join(root,'check');
  fs.mkdirSync(path.join(repoPath,'qa'),{recursive:true});
  fs.writeFileSync(path.join(repoPath,'total.txt'),'1\n');
  fs.writeFileSync(path.join(repoPath,file),check(2),{mode:0o755});
  await initTestRepository(repoPath);
  const base = await gitMgr.commitAll(repoPath,'test(git): 建立命令解释器验收样本');
  context.mock.method(app as any,'invokeRunAgent',async (_id:string,opts:{cwd:string}) => {
    fs.writeFileSync(path.join(opts.cwd,file),check(1));
    return {finalText:'done'};
  });
  const {id} = await app.createAndStartRun({ repoPath, instruction:'修复总数',topology:'scheme_a',
    workflowGraph:graph,roleBindings:createDefaultRoleBindings('dry_run_sim'),
    acceptance:{criteria:'',command,compareBaseline:true},
    switches:{...DEFAULT_AUTOMATION_SWITCHES,requirePlanApproval:false,autoMergeOnPass:true} });
  await app['pipelineStops'].get(id);
  const run = db.getRun(id)!;
  assert.equal(run.acceptanceBaseline?.status,'failed');
  assert.match(run.acceptanceBaseline!.output,/expected 2/);
  assert.equal(run.rounds[0].verificationStatus,'passed');
  assert.equal(run.status,'waiting_human_arbitration');
  assert.deepEqual(run.deliveryEvidence?.changedChecks,[file]);
  assert.equal(run.deliveryEvidence?.commandStatus,'blocked');
  assert.equal(await runGit(['rev-parse','HEAD'],repoPath),base);
});

test('文字验收中剔除最后一项后结束空交付并撤销旧验收', async context => {
  const { app, root, db } = setup(context);
  context.mock.method(app as any,'invokeRunAgent',async (_id:string, opts:{cwd:string;purposeTag:string}) => {
    if (opts.purposeTag === 'final_audit_astra')
      return {finalText:JSON.stringify({passed:true,executiveSummary:'ok',residualRisks:[]})};
    fs.writeFileSync(path.join(opts.cwd,'memo.txt'),'draft');
    return {finalText:'done'};
  });
  for (const mode of ['direct','post','final']) {
    const repoPath = path.join(root,mode);
    const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
    if (mode === 'post') graph.nodes.find(n => n.id === 'coder')!.config.postVerifyCommands = ['git rev-parse HEAD'];
    if (mode === 'final') Object.assign(graph.nodes.find(n => n.id === 'delivery')!.config,
      {enableFinalAudit:true,finalAuditorModelSpecId:'astra'});
    const {id} = await app.createAndStartRun({repoPath, instruction:'写备忘录',topology:'scheme_a',
      workflowGraph:graph,roleBindings:createDefaultRoleBindings('dry_run_sim'),
      acceptance:{criteria:'确认备忘录',command:''},
      switches:{...DEFAULT_AUTOMATION_SWITCHES,requirePlanApproval:false,autoMergeOnPass:false}});
    await app['pipelineStops'].get(id);
    const pending = db.getRun(id)!;
    assert.equal(pending.workflowRuntime?.waiting?.kind,'acceptance',mode);
    await app.discardRunFile(id,'memo.txt',pending.finalDiffSha);
    const run = db.getRun(id)!;
    assert.deepEqual(run.finalChangedFiles,[]);
    assert.equal(run.status,'completed_merged',mode);
    assert.equal(run.workflowRuntime?.waiting,undefined);
    assert.equal(run.workflowRuntime?.cache,undefined);
    assert.equal(run.finalAudit,undefined);
    assert.equal(run.deliveryEvidence,undefined);
    assert.equal(canLearnWorkflowSop(run),false);
    assert.throws(() => app.previewWorkflowSop(id),/仅可提炼/);
    assert.equal(await runGit(['rev-parse','HEAD'],repoPath),pending.baselineSha);
    const [{html}] = await renderDeliveryViews(run);
    assert.match(html,/已完成，无文件变更/);
    assert.doesNotMatch(html,/重新验收|确认验收|撤销合并/);
  }
});

test('验收入口以原提交和实际校验为准，覆盖间接脚本及其他解释器', async context => {
  const { root, gitMgr, app, db } = setup(context);
  const repoPath = path.join(root,'inputs');
  fs.mkdirSync(path.join(repoPath,'jobs'), { recursive:true });
  await initTestRepository(repoPath);
  const write = (cwd:string,file:string,value:string) => fs.writeFileSync(path.join(cwd,file),value+'\n');
  const seed = (file:string,value:string) => write(repoPath,file,value);
  seed('cart.cjs','module.exports = 1;');
  seed('launch.cjs',"require('node:child_process').execFileSync(process.execPath,process.argv.slice(2));");
  seed('jobs/direct.cjs',"require('./nested.cjs');");
  seed('jobs/exec.cjs',"require('./nested.cjs');");
  seed('jobs/gate.cjs',"require('./nested.cjs');");
  seed('jobs/nested.cjs',"if (require('../cart.cjs') !== 2) throw Error('total');");
  seed('package.json',JSON.stringify({scripts:{test:'node jobs/retired.cjs'}}));
  seed('jobs/retired.cjs',"require('./nested.cjs');");
  seed('jobs/run','#!/usr/bin/env node\nif (1 !== 2) throw Error("not ok");');
  seed('jobs/task.ps1','if ((Get-Content total.txt) -ne 2) {exit 1}');
  seed('jobs/task.sh','test "$(cat total.txt)" = 2 || exit 1');
  seed('jobs/normal.cjs','module.exports = n => n + 1;');
  seed('jobs/syntax.js','this is not JS');
  seed('total.txt','1');
  const base = await gitMgr.commitAll(repoPath,'test(git): 建立原始校验和业务文件');
  const checks = ['jobs/direct.cjs','jobs/exec.cjs','jobs/gate.cjs','jobs/nested.cjs','jobs/retired.cjs','jobs/run','jobs/task.ps1','jobs/task.sh'];
  context.mock.method(app as any,'invokeRunAgent',async (_id:string,opts:{cwd:string}) => {
    for (const file of checks) write(opts.cwd,file,'');
    write(opts.cwd,'jobs/normal.cjs','module.exports = n => n + 2;');
    write(opts.cwd,'jobs/syntax.js','let n = 42;');
    write(opts.cwd,'total.txt','2');
    write(opts.cwd,'package.json',JSON.stringify({scripts:{test:'node --version'}}));
    return {finalText:'done'};
  });
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  graph.nodes.push(makeWorkflowNode('shell_verify','verify',0,0,'检查',{
    commands:['node jobs/gate.cjs','npm test','npm exec --offline -c "node jobs/exec.cjs"','node --check jobs/syntax.js','git diff --check -- jobs/normal.cjs'],
    usePlanVerificationCommands:false }));
  const edge = graph.edges.find(e => e.target === 'delivery')!;
  edge.target = 'verify';
  graph.edges.push({...edge,id:'checked',source:'verify',target:'delivery'});
  Object.assign(graph.nodes.find(n => n.id === 'delivery')!.config,{ requireVerification:true,autoMergeOnPass:true });
  const { id } = await app.createAndStartRun({repoPath,instruction:'修复计算',topology:'scheme_a',
    workflowGraph:graph,roleBindings:createDefaultRoleBindings('dry_run_sim'),
    acceptance:{criteria:'',command:'node launch.cjs jobs/direct.cjs',compareBaseline:true},
    switches:{...DEFAULT_AUTOMATION_SWITCHES,requirePlanApproval:false,autoMergeOnPass:true}});
  await app['pipelineStops'].get(id);
  const run = db.getRun(id)!;
  assert.equal(run.acceptanceBaseline?.status,'failed');
  assert.equal(run.rounds[0].verificationStatus,'passed');
  assert.deepEqual(run.deliveryEvidence?.changedChecks,[...checks,'package.json']);
  assert.equal(run.deliveryEvidence?.commandStatus,'blocked');
  assert.equal(run.status,'waiting_human_arbitration');
  assert.equal(await runGit(['rev-parse','HEAD'],repoPath),base);
});

test('SOP 已完成的步骤在暂停、重启、终审打回和追问后各执行一次', async context => {
  const { app, root, db, gitMgr } = setup(context);
  const { parseSkillMarkdownToSop } = await import('../electron/core/sopEngine.ts');
  const { SopScheduler } = await import('../electron/core/sopScheduler.ts');
  const scheduler = new SopScheduler({ db, orchestrator: app });
  db.saveConfig({ defaultRoleBindings: createDefaultRoleBindings('dry_run_sim') });
  for (const mode of ['pause','restart','reject','message','force','retry','unknown','budget','normal']) {
    const sop = db.upsertSopPlaybook({
      ...parseSkillMarkdownToSop('---\nname: receipt-' + mode + '\n---\n## 标准步骤\n1. 准备: 核对示例' +
        (mode === 'normal' ? '' : '\n2. 收尾: 模拟关机')),
      authorizedForDeepseek: true,
      schedule: { enabled: true, intervalMinutes: 1, defaultInstruction: '合成示例 密码: sample_value',
        targetRepoPath: path.join(root,mode) },
    });
    const calls: string[] = [];
    const audits: string[] = [];
    let blocked = true;
    const agent = async (id: string, opts: { purposeTag: string; userPrompt: string; slotId: string; onBeforeInvoke?: (slot: string) => void }) => {
      const tag = opts.purposeTag;
      opts.onBeforeInvoke?.(opts.slotId);
      calls.push(tag);
      if (tag === 'sop_execute_non_destructive') return { finalText: 'ordinary sample_value' };
      if (tag === 'sop_pre_destructive_audit') return { finalText: JSON.stringify({ approved: !blocked || !['force','retry'].includes(mode) }) };
      if (tag === 'sop_execute_destructive') {
        if (mode === 'unknown') throw new Error('模拟中断，回执未送达');
        return { finalText: 'receipt sample_value' };
      }
      if (tag.startsWith('sop_post_audit')) audits.push(opts.userPrompt);
      return { finalText: JSON.stringify({ approved: true, passed: !blocked, executiveSummary:'checked' }) };
    };
    const callback = context.mock.method(app as any,'invokeRunAgent',agent);
    const pause = (row: TaskRun) => {
      if (blocked && ['pause','restart'].includes(mode) && row.status === 'final_auditing') app.pauseRun(row.id);
    };
    app.on('run_updated',pause);
    const now = new Date('2026-12-22T02:00:00Z');
    db.saveConfig({ defaultSwitches:{ ...DEFAULT_AUTOMATION_SWITCHES, maxAgentCallsPerRun:mode === 'budget' ? 2 : 36 } });
    const [id] = await scheduler.tickNow(now);
    await app['pipelineStops'].get(id);
    app.off('run_updated',pause);
    blocked = false;
    const first = db.getRun(id)!;
    const count = (tag: string) => calls.filter(t => t === 'sop_' + tag).length;
    if (mode === 'unknown') {
      assert.equal(first.status,'failed');
      await assert.rejects(app.resumeRun(id),/核实|核对/);
      await assert.rejects(app.submitFollowUp(id,{prompt:'仅解释'}),/核实|核对/);
      await assert.rejects(app.rerunFromCheckpoint(id,'baseline'),/核实|核对/);
      assert.equal(db.getRun(id)?.pendingQueue?.length,0);
      assert.deepEqual(await scheduler.tickNow(new Date(now.getTime()+61_000)),[]);
    } else {
      let instance = app;
      if (mode === 'force' || mode === 'retry') {
        assert.equal(first.status,'waiting_human_arbitration');
        await app.resolveHumanArbitration(id,mode === 'force' ? 'force_pass_round' : 'retry_more_loops');
      } else {
        assert.equal(first.status,'paused',mode);
        if (mode === 'restart') {
          db.upsertRun({...first,status:'final_auditing'});
          instance = new ControlPlaneOrchestrator({db,gitMgr,agyBridgeScriptPath:''});
          context.mock.method(instance as any,'invokeRunAgent',agent);
          assert.deepEqual(instance.recoverInterruptedRunsOnStartup().runIds,[id]);
        }
        if (mode === 'budget') {
          assert.equal(count('execute_destructive'),0);
          db.upsertRun({...first,switches:{...first.switches,maxAgentCallsPerRun:36}});
        }
        if (mode === 'message') await instance.submitFollowUp(id,{prompt:'请只解释，不要重新执行'});
        else await instance.resumeRun(id);
      }
      await instance['pipelineStops'].get(id);
      const last = db.getRun(id)!;
      if (mode === 'message') assert.equal(last.followUps?.[0].prompt,'请只解释，不要重新执行');
      else assert.equal(last.status,'completed_merged',mode);
      assert.equal(db.getSopPlaybook(sop.id)!.stats.successCount,1);
      assert.ok(audits.length >= 2);
      assert.ok(audits.every(text => text.includes('ordinary') && (mode === 'normal' || text.includes('receipt')) && !text.includes('sample_value')),mode);
    }
    assert.equal(count('execute_destructive'),mode === 'normal' ? 0 : 1,mode);
    assert.equal(count('execute_non_destructive'),mode === 'retry' ? 2 : 1,mode);
    assert.equal(db.getSopPlaybook(sop.id)!.occurrenceCount,sop.occurrenceCount + 1,mode);
    assert.doesNotMatch(JSON.stringify([db.getRun(id),db.listEvents(id)]),/sample_value/);
    callback.mock.restore();
    db.deleteSopPlaybook(sop.id);
  }
});

async function awaitingQueuedDelivery(context: TestContext) {
  const {app,root,db,gitMgr} = setup(context);
  const calls: string[] = [];
  context.mock.method(app as any, 'invokeRunAgent', async (id: string, opts: {cwd:string;userPrompt:string}) => {
    const message = db.getRun(id)!.followUps?.at(-1)?.prompt ?? 'initial';
    calls.push(message);
    assert.ok(opts.userPrompt.includes(message));
    fs.writeFileSync(path.join(opts.cwd,message + '.txt'),message);
    return {finalText:'done'};
  });
  let sent: Promise<TaskRun> | undefined;
  const enqueue = (row: TaskRun) => {
    if (row.status !== 'final_auditing' || !row.statusMessage.includes('验收命令')) return;
    app.off('run_updated',enqueue);
    sent = app.submitFollowUp(row.id,{prompt:'FIRST_MESSAGE'});
  };
  app.on('run_updated',enqueue);
  const repoPath = path.join(root,'queue');
  const {id} = await app.createAndStartRun({repoPath,instruction:'生成 initial 文件',topology:'scheme_a',
    workflowGraph:structuredClone(SCENARIOS.find(g=>g.id==='quick_edit')!), roleBindings:createDefaultRoleBindings('dry_run_sim'),
    acceptance:{criteria:'请检查文本',command:'git rev-parse HEAD'},
    switches:{...DEFAULT_AUTOMATION_SWITCHES,requirePlanApproval:false,autoMergeOnPass:false}});
  await app['pipelineStops'].get(id);
  assert.ok(await sent);
  const first = db.getRun(id)!;
  assert.equal(first.deliveryEvidence?.commandStatus,'passed');
  assert.equal(first.pendingQueue?.[0].prompt,'FIRST_MESSAGE');
  return {app,db,gitMgr,id,repoPath,calls,first};
}

test('文字验收期间剔除最后一项后先执行原队列，后续消息按序续接', async context => {
  const {app,db,id,repoPath,calls,first} = await awaitingQueuedDelivery(context);
  await app.discardRunFile(id,'initial.txt',first.finalDiffSha);
  await app.submitFollowUp(id,{prompt:'SECOND_MESSAGE'});
  await app['pipelineStops'].get(id);
  const result = db.getRun(id)!;
  assert.deepEqual(calls,['initial','FIRST_MESSAGE','SECOND_MESSAGE']);
  assert.deepEqual(result.followUps?.map(item=>item.prompt),calls.slice(1));
  assert.deepEqual(result.pendingQueue,[]);
  assert.equal(result.workflowRuntime?.waiting?.kind,'acceptance');
  assert.deepEqual(result.finalChangedFiles,['FIRST_MESSAGE.txt','SECOND_MESSAGE.txt']);
  assert.equal(await runGit(['rev-parse','HEAD'],repoPath),first.baselineSha);
});

test('重建工作树期间取消最后一条排队消息，后续追问仍能启动', async context => {
  const {app,db,gitMgr,id,repoPath,calls,first} = await awaitingQueuedDelivery(context);
  const ensure = gitMgr.ensureIntegrationWorktree.bind(gitMgr);
  const hook = context.mock.method(gitMgr,'ensureIntegrationWorktree',async (...args:Parameters<typeof ensure>)=>{
    const tree = await ensure(...args);
    app.removeQueuedMessage(id,first.pendingQueue![0].id);
    return tree;
  });
  await app.discardRunFile(id,'initial.txt',first.finalDiffSha);
  hook.mock.restore();
  const cancelled = db.getRun(id)!;
  assert.deepEqual(calls,['initial']);
  assert.equal(cancelled.status,'completed_merged');
  assert.deepEqual(cancelled.pendingQueue,[]);
  assert.deepEqual(cancelled.followUps,[]);
  assert.equal(cancelled.baselineSha,first.baselineSha);
  assert.deepEqual(cancelled.finalChangedFiles,[]);
  await gitMgr.assertTaskWorktree(repoPath,cancelled.worktreePath,cancelled.integrationBranch);
  await app.submitFollowUp(id,{prompt:'SECOND_MESSAGE'});
  await app['pipelineStops'].get(id);
  const after = db.getRun(id)!;
  assert.deepEqual(calls,['initial','SECOND_MESSAGE']);
  assert.equal(after.workflowRuntime?.waiting?.kind,'acceptance');
  assert.deepEqual(after.finalChangedFiles,['SECOND_MESSAGE.txt']);
  assert.equal(await runGit(['rev-parse','HEAD'],repoPath),first.baselineSha);
});

test('工作流工具即使与 MCP 或 Skill 同前缀，模型也能按声明依次委派',async context=>{
  const {app,root,db} = setup(context);
  const api = {kind:'api' as const,protocol:'openai_compatible' as const,baseUrl:'http://127.0.0.1:1',apiKey:'fixture'};
  db.saveConfig({modelRoutes:{neon:[api],astra:[api]}});
  const graph = structuredClone(SCENARIOS.find(g=>g.id==='quick_edit')!);
  Object.assign(graph.nodes.find(n=>n.id==='coder')!.config,{modelSpecId:'neon',channel:'model'});
  const names = ['query_docs','mcp__docs','trio_skill_docs','workflow_mcp__docs'];
  for (const [i,toolName] of names.entries()) {
    graph.nodes.push(makeWorkflowNode('tool_agent','docs'+i,0,0,'文档'+i,
      {toolName,toolDescription:'READ_DOCS_'+i,modelSpecId:'astra',channel:'model',writable:false}));
    graph.edges.push({id:'link'+i,source:'docs'+i,sourcePort:'tool_bus',target:'coder',targetPort:'tools'});
  }
  const delegated: string[] = [];
  let responses: string[] = [];
  let declared: string[] = [];
  context.mock.method(globalThis,'fetch',async (_url:string,opts:RequestInit)=>{
    const body = JSON.parse(String(opts.body));
    const tools = body.tools?.map((t:any)=>t.function).filter((t:any)=>t.description.startsWith('READ_DOCS_')) ?? [];
    const reply = (content:string|null,tool_calls?:unknown[]) =>
      Response.json({choices:[{message:{role:'assistant',content,tool_calls},finish_reason:tool_calls?'tool_calls':'stop'}]});
    if (!tools.length) {
      const id = /CHECK_DOCS_(\d+)/.exec(JSON.stringify(body.messages))?.[1] ?? '?';
      delegated.push(id);
      return reply('DOC_FOUND_'+id);
    }
    responses = body.messages.filter((m:any)=>m.role==='tool').map((m:any)=>m.content);
    if (responses.length) return reply('done');
    declared = tools.map((tool:any)=>tool.name);
    return reply(null,tools.map((tool:any,i:number)=>({id:'call'+i,type:'function',function:{name:tool.name,
      arguments:JSON.stringify({task:'CHECK_DOCS_'+tool.description.slice(-1),read_only:true})}})));
  });
  const {id} = await app.createAndStartRun({repoPath:path.join(root,'tools'),instruction:'只读核对文档',topology:'scheme_a',
    workflowGraph:graph,roleBindings:createDefaultRoleBindings('dry_run_sim'),
    switches:{...DEFAULT_AUTOMATION_SWITCHES,requirePlanApproval:false,autoMergeOnPass:false}});
  await app['pipelineStops'].get(id);
  assert.equal(new Set(declared).size,names.length);
  assert.deepEqual(delegated.sort(),['0','1','2','3']);
  assert.deepEqual(responses.sort(),['DOC_FOUND_0','DOC_FOUND_1','DOC_FOUND_2','DOC_FOUND_3']);
  for (const i of names.keys()) assert.equal(db.getRun(id)!.nodeStates?.['docs'+i].status,'passed');
});

test('复验生成的新文件仍受原节点只读、允许和禁止写入范围限制', async context => {
  const { app,root,gitMgr,db } = setup(context);
  context.mock.method(app as any,'invokeRunAgent',async (id:string,opts:{cwd:string})=>{
    if (!db.getRun(id)!.repoPath.endsWith('readonly')) {
      fs.mkdirSync(path.join(opts.cwd,'src'),{recursive:true});
      fs.writeFileSync(path.join(opts.cwd,'src/main.js'),'// example');
    }
    return {finalText:'done'};
  });
  const failures: string[] = [];
  for (const mode of ['allow','deny','readonly','valid']) {
    const repoPath = path.join(root,mode);
    fs.mkdirSync(repoPath);
    await initTestRepository(repoPath);
    const report = mode === 'valid' ? 'src/summary.txt' : 'summary.txt';
    fs.writeFileSync(path.join(repoPath,'summarize.cjs'),"const fs=require('node:fs'); if (fs.existsSync('build-index.txt')) fs.writeFileSync('" + report + "', 'summary');");
    fs.writeFileSync(path.join(repoPath,'index.cjs'),"require('node:fs').writeFileSync('build-index.txt','index');");
    const base = await gitMgr.commitAll(repoPath,'test(git): 建立复验样例');
    const graph = structuredClone(SCENARIOS.find(g=>g.id==='quick_edit')!);
    const config = graph.nodes.find(n=>n.id==='coder')!.config;
    config.postVerifyCommands = ['node summarize.cjs'];
    if (mode === 'readonly') config.writable = false;
    else if (mode === 'deny') config.blockedWritePrefixes = ['summary.txt'];
    else config.allowedWritePrefixes = ['src'];
    const edge = graph.edges.find(e=>e.target==='delivery')!;
    edge.target = 'verify';
    graph.edges.push({...edge,id:'verified',source:'verify',target:'delivery'});
    graph.nodes.push(makeWorkflowNode('shell_verify','verify',0,0,'索引',{commands:['node index.cjs'],usePlanVerificationCommands:false}));
    Object.assign(graph.nodes.find(n=>n.id==='delivery')!.config,{requireVerification:true,autoMergeOnPass:true});
    const {id} = await app.createAndStartRun({repoPath,instruction:'生成索引',topology:'scheme_a',
      workflowGraph:graph,roleBindings:createDefaultRoleBindings('dry_run_sim'),
      switches:{...DEFAULT_AUTOMATION_SWITCHES,requirePlanApproval:false,autoMergeOnPass:true},
      acceptance:{criteria:'',command:'git rev-parse HEAD',compareBaseline:false}});
    await app['pipelineStops'].get(id);
    const row = db.getRun(id)!;
    const exists = (dir:string) => fs.existsSync(path.join(dir,report));
    const unchanged = (await runGit(['rev-parse','HEAD'],repoPath)) === base;
    if (mode === 'valid') {
      assert.equal(row.status,'completed_merged');
      assert.ok(exists(repoPath));
    } else if (row.status !== 'failed' || exists(repoPath) || exists(row.worktreePath) || !unchanged || row.nodeStates?.coder.status !== 'failed' ||
      !/Scope Guard|Read-Only/.test(row.errorMessage ?? '')) failures.push(mode+' '+row.status);
  }
  assert.deepEqual(failures,[]);
});

test('从子目录上溯到最近的包清单，保护原验收入口并允许修改业务代码', async context => {
  const { app, root, gitMgr, db } = setup(context);
  for (const mode of ['root', 'nested', 'business']) {
    const repoPath = path.join(root, mode);
    const nested = mode !== 'root';
    const folder = nested ? 'ui/' : '';
    const file = folder + 'scripts/check.cjs';
    const subdir = folder + 'src/示例 页面';
    const put = (cwd: string, name: string, content: string) => {
      fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
      fs.writeFileSync(path.join(cwd, name), content);
    };
    const check = (n: number) => "const total = require('../cart.cjs');\nif (total !== " + n + ") {\n  throw new Error('Expected two');\n}\n";
    for (const dir of ['', 'ui/', 'other/']) {
      put(repoPath, dir + 'package.json', JSON.stringify({ name: dir.slice(0, -1) || 'root', private: true,
        scripts: { test: 'node scripts/check.cjs' } }));
      put(repoPath, dir + 'scripts/check.cjs', check(2));
      put(repoPath, dir + 'cart.cjs', 'module.exports = 1;\n');
    }
    put(repoPath, subdir + '/page.js', 'export {};\n');
    await initTestRepository(repoPath);
    const base = await gitMgr.commitAll(repoPath, 'test(git): 建立多层项目');
    const command = 'cd "' + subdir + '"' + (process.platform === 'win32' ? '; ' : ' && ') + 'npm test';
    const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
    const edge = graph.edges.find(e => e.target === 'delivery')!;
    edge.target = 'verify';
    graph.edges.push({ ...edge, id: 'verified', source: 'verify', target: 'delivery' });
    graph.nodes.push(makeWorkflowNode('shell_verify', 'verify', 0, 0, '检查',
      { commands: ['node --check cart.cjs'], usePlanVerificationCommands: false }));
    Object.assign(graph.nodes.find(n => n.id === 'delivery')!.config, { requireVerification: true, autoMergeOnPass: true });
    const agent = context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { cwd: string }) => {
      if (mode === 'business') put(opts.cwd, folder + 'cart.cjs', 'module.exports = 2;\n');
      else {
        put(opts.cwd, file, check(1));
        if (nested) put(opts.cwd, 'scripts/check.cjs', check(3));
        put(opts.cwd, 'other/scripts/check.cjs', check(3));
      }
      return { finalText: 'done' };
    });
    const { id } = await app.createAndStartRun({ repoPath, instruction: '修复购物车总数', topology: 'scheme_a',
      workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
      acceptance: { criteria: '', command, compareBaseline: true },
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: true } });
    await app['pipelineStops'].get(id);
    agent.mock.restore();
    const run = db.getRun(id)!;
    assert.equal(run.acceptanceBaseline?.status, 'failed', run.acceptanceBaseline?.output);
    assert.match(run.acceptanceBaseline!.output, /Expected two/);
    assert.equal(run.rounds[0].verificationStatus, 'passed');
    assert.deepEqual(run.deliveryEvidence?.changedChecks, mode === 'business' ? [] : [file]);
    assert.equal(run.deliveryEvidence?.commandStatus, mode === 'business' ? 'passed' : 'blocked');
    assert.equal(run.status, mode === 'business' ? 'completed_merged' : 'waiting_human_arbitration');
    assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath) === base, mode !== 'business');
  }
});

test('同名异形项目的红线、交付策略和自动 SOP 独立保存', async context => {
  const { root, db } = setup(context);
  const { parseSkillMarkdownToSop } = await import('../electron/core/sopEngine.ts');
  const pairs = [['Kelvin', '\u212Aelvin'], ['\u0130stanbul', 'i\u0307stanbul'], ['Demo', 'demo']];
  let checked = 0;
  for (const [left, right] of pairs) {
    const first = path.join(root, left), second = path.join(root, right);
    fs.mkdirSync(first);
    if (fs.existsSync(second)) continue;
    fs.mkdirSync(second);
    db.addRepoMemoryRule(first, '保留项目 A 的接口');
    db.setFailurePolicy(first, 'retry');
    const sop = db.upsertSopPlaybook({ ...parseSkillMarkdownToSop('# 修改按钮颜色\n1. 修改配色'),
      authorizedForDeepseek: true, name:'修改按钮颜色', projectKey:sopProjectKey(first) });
    assert.equal(matchWorkflowSop(db, sop.name, first)?.id, sop.id);
    assert.equal(matchWorkflowSop(db, sop.name, second), null);
    assert.deepEqual(db.getRepoMemory(second), []);
    assert.equal(db.getFailurePolicy(second), 'ask');
    assert.notEqual(sopProjectKey(first), sopProjectKey(second));
    db.addRepoMemoryRule(second, '保持项目 B 的布局');
    db.setFailurePolicy(second, 'pause');
    assert.equal(db.getRepoMemory(first)[0].content, '保留项目 A 的接口');
    assert.equal(db.getFailurePolicy(first), 'retry');
    assert.equal(db.getRepoMemory(second)[0].content, '保持项目 B 的布局');
    assert.equal(db.getFailurePolicy(second), 'pause');
    const alias = path.join(root, 'alias-' + checked);
    fs.symlinkSync(second, alias, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(db.getFailurePolicy(alias), 'pause');
    assert.equal(db.getRepoMemory(alias)[0].content, '保持项目 B 的布局');
    assert.equal(sopProjectKey(alias), sopProjectKey(second));
    checked++;
  }
  if (!checked) context.skip('当前卷不能分别创建这些目录');
});

test('旧库项目设置只迁移明确归属的记录，冲突记录留存且重新打开不回填', async context => {
  const { root } = setup(context);
  const { DatabaseSync } = await import('node:sqlite');
  const { createHash } = await import('node:crypto');
  const { parseSkillMarkdownToSop } = await import('../electron/core/sopEngine.ts');
  const file = path.join(root, 'old.sqlite');
  const first = path.join(root, 'Kelvin'), second = path.join(root, '\u212Aelvin');
  const unique = path.join(root, 'Project');
  fs.mkdirSync(first);
  fs.mkdirSync(unique);
  const separate = !fs.existsSync(second);
  if (separate) fs.mkdirSync(second);
  const initial = new HubDatabase(file);
  initial.close();
  const raw = new DatabaseSync(file);
  try {
    raw.exec("DELETE FROM kv_settings WHERE key = 'repository_keys_v2'");
    for (const [i, repo] of [first, second, unique].entries()) {
      raw.prepare("INSERT INTO task_runs VALUES (?, '', '', 'ready_to_merge', ?, '', '{}')").run('r' + i, repo);
    }
    for (const [i, repo] of [first, unique].entries()) {
      const old = process.platform === 'win32' ? repo.toLowerCase() : repo;
      raw.prepare("INSERT INTO repo_memories VALUES (?, '', ?)").run(repo.toLowerCase(), JSON.stringify([{content:'原项目规则'}]));
      raw.prepare("INSERT INTO kv_settings VALUES (?, 'retry')").run('delivery_failure:' + old);
      const sop = { ...parseSkillMarkdownToSop('# 修改按钮颜色\n1. 修改配色'), id:'sop-' + i,
        projectKey:createHash('sha256').update(old).digest('hex'), authorizedForDeepseek:true };
      raw.prepare("INSERT INTO sop_playbooks VALUES (?, '', '', ?)").run(sop.id, JSON.stringify(sop));
    }
  } finally { raw.close(); }
  const db = new HubDatabase(file);
  try {
    assert.equal(db.getRepoMemory(unique)[0].content, '原项目规则');
    assert.equal(db.getFailurePolicy(unique), 'retry');
    assert.equal(db.getSopPlaybook('sop-1')?.projectKey, sopProjectKey(unique));
    if (separate) for (const dir of [first, second]) {
      assert.deepEqual(db.getRepoMemory(dir), []);
      if (process.platform === 'win32') {
        assert.equal(db.getFailurePolicy(dir), 'ask');
        assert.notEqual(db.getSopPlaybook('sop-0')?.projectKey, sopProjectKey(dir));
      }
    }
    db.setFailurePolicy(unique, 'ask');
  } finally { db.close(); }
  const reopened = new HubDatabase(file);
  try { assert.equal(reopened.getFailurePolicy(unique), 'ask'); }
  finally { reopened.close(); }
  const check = new DatabaseSync(file);
  try { assert.ok(check.prepare('SELECT 1 FROM repo_memories WHERE repo_path = ?').get(first.toLowerCase())); }
  finally { check.close(); }
});

test('定时 SOP 的更正意见按顺序送达常规、诊断、前审、收尾和双审', async context => {
  const { app, root, db } = setup(context);
  const { parseSkillMarkdownToSop } = await import('../electron/core/sopEngine.ts');
  const { SopScheduler } = await import('../electron/core/sopScheduler.ts');
  const { SopDiagnosisRequested } = await import('../electron/core/deliveryFailure.ts');
  const scheduler = new SopScheduler({ db, orchestrator: app });
  db.saveConfig({ defaultRoleBindings: createDefaultRoleBindings('dry_run_sim') });
  const issues: string[] = [];
  for (const mode of ['retry', 'follow', 'steer', 'force', 'twice', 'diagnose']) {
    const sop = db.upsertSopPlaybook({
      ...parseSkillMarkdownToSop('---\nname: guidance-' + mode + '\n---\n## 标准步骤\n1. 准备: 核对清单\n2. 收尾: 模拟关机'),
      authorizedForDeepseek: true, schedule: { enabled: true, intervalMinutes: 5,
        defaultInstruction: '工单 ORIGINAL_A', targetRepoPath: path.join(root, mode) },
    });
    const calls: Array<{ tag: string; text: string }> = [];
    const correction = '更正工单 CORRECTED_B 密码: sample_value';
    let gates = 0;
    const agent = context.mock.method(app as any, 'invokeRunAgent', async (id: string, opts: {
      purposeTag: string; userPrompt: string; slotId: string; onBeforeInvoke: (slot: string) => void;
    }) => {
      opts.onBeforeInvoke(opts.slotId);
      const tag = opts.purposeTag;
      const text = opts.userPrompt;
      calls.push({ tag, text });
      if (tag === 'sop_execute_non_destructive' && mode === 'diagnose' && gates === 1)
        throw new SopDiagnosisRequested('模拟需要诊断');
      if (tag === 'sop_pre_destructive_audit') {
        gates++;
        if (mode === 'steer' && gates === 1) await app.sendRunMessage(id, { prompt: correction, mode: 'steer' });
        return { finalText: JSON.stringify({ approved: gates > (mode === 'twice' ? 2 : 1) }) };
      }
      if (tag.startsWith('sop_post_audit')) return { finalText: '{"approved":true,"passed":true}' };
      return { finalText: '模拟回执' };
    });
    const [id] = await scheduler.tickNow(new Date());
    await app['pipelineStops'].get(id);
    if (mode === 'steer') {
      for (let i = 0; i < 100 && gates < 2; i++) await delay(20);
    } else {
      assert.equal(db.getRun(id)?.status, 'waiting_human_arbitration');
      if (mode === 'follow') await app.submitFollowUp(id, { prompt: correction });
      else await app.resolveHumanArbitration(id, mode === 'force' ? 'force_pass_round' : 'retry_more_loops', correction);
    }
    await app['pipelineStops'].get(id);
    if (mode === 'twice') {
      assert.equal(db.getRun(id)?.status, 'waiting_human_arbitration');
      await app.resolveHumanArbitration(id, 'retry_more_loops', '追加 SECOND_C');
      await app['pipelineStops'].get(id);
    }
    assert.equal(db.getRun(id)?.status, 'completed_merged', mode);
    assert.equal(calls.filter(c => c.tag === 'sop_execute_destructive').length, 1);
    assert.equal(gates, mode === 'force' ? 1 : mode === 'twice' ? 3 : 2);
    for (const [i, { tag, text }] of calls.entries()) {
      if (i >= 2 && !text.includes('CORRECTED_B')) issues.push(mode + ':' + tag + ':B');
      if (mode === 'twice' && i >= 4 && text.indexOf('SECOND_C') <= text.indexOf('CORRECTED_B')) issues.push(tag + ':C');
      assert.doesNotMatch(text, /sample_value/);
    }
    assert.doesNotMatch(JSON.stringify([db.getRun(id), db.listEvents(id)]), /sample_value/);
    agent.mock.restore();
    db.deleteSopPlaybook(sop.id);
  }
  assert.deepEqual(issues, []);
});

test('批准方案时填写的意见送达默认及自定义执行和终审，不会改变原任务', async context => {
  const { app, root, wait } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  const delivery = graph.nodes.find(n => n.id === 'delivery')!;
  delivery.config.autoMergeOnPass = true;
  graph.nodes.push(makeWorkflowNode('planner', 'planner', 0, 0, 'planner', { userPromptTemplate: 'Design {{task}}' }),
    makeWorkflowNode('reviewer', 'design', 0, 0, 'design', { auditFocus: 'algorithm' }),
    makeWorkflowNode('plan_consensus_gate', 'pg', 0, 0, 'pg', { maxLoops: 1, requireHumanApproval: true }),
    makeWorkflowNode('shell_verify', 'verify', 0, 0, 'verify', { commands: ['git rev-parse HEAD'], usePlanVerificationCommands: false }));
  graph.edges[0].target = 'planner';
  graph.edges.find(e => e.target === 'delivery')!.target = 'verify';
  const link = (source: string, target: string, sourcePort: string, targetPort = sourcePort) =>
    graph.edges.push({ id: 'edge' + graph.edges.length, source, target, sourcePort, targetPort });
  link('planner', 'design', 'plan');
  link('planner', 'pg', 'plan');
  link('design', 'pg', 'verdict', 'verdicts');
  link('pg', 'coder', 'plan');
  link('verify', 'delivery', 'workspace');
  delivery.config.enableFinalAudit = true;
  const coder = graph.nodes.find(node => node.id === 'coder')!;
  const outputs: Record<string, boolean[]> = {};
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { purposeTag: string; userPrompt: string; cwd: string }) => {
    if (opts.purposeTag === 'stage1_plan') return { finalText: JSON.stringify({ summary: 'plan', rounds: [{ objective: 'update' }] }) };
    if (opts.purposeTag.includes('plan_audit')) return { finalText: '{"approved":true,"findings":[]}' };
    (outputs[opts.purposeTag] ??= []).push(opts.userPrompt.includes('APPROVED_NOTE'));
    assert.doesNotMatch(opts.userPrompt, /fixture_hidden/);
    if (opts.purposeTag === 'final_audit_astra') return { finalText: '{"passed":true}' };
    fs.writeFileSync(path.join(opts.cwd, 'feature.txt'), 'done');
    return { finalText: 'done' };
  });
  for (const custom of [false, true]) {
    if (custom) coder.config.userPromptTemplate = delivery.config.userPromptTemplate = 'Execute {{task}}';
    const { id } = await app.createAndStartRun({ repoPath: path.join(root, 'plan-' + custom), instruction: 'modify code', topology: 'scheme_a',
      workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false, requirePlanApproval: true } });
    await wait(id, 'waiting_plan_approval');
    await app.approvePlanAndContinue(id, { replan: false, feedback: 'APPROVED_NOTE password: fixture_hidden' });
    const row = await wait(id, 'ready_to_merge');
    assert.equal(row.instruction, 'modify code');
    assert.doesNotMatch(JSON.stringify(row), /fixture_hidden/);
  }
  assert.deepEqual(outputs, { single_direct_exec: [true, true], final_audit_astra: [true, true] });
});

test('旧版技能库弹窗只能修改所选字段，不能回退触发时间和统计或恢复已删除的 SOP', async context => {
  const { app, root, db } = setup(context);
  const { parseSkillMarkdownToSop } = await import('../electron/core/sopEngine.ts');
  const { SopScheduler, saveLibrarySop } = await import('../electron/core/sopScheduler.ts');
  const scheduler = new SopScheduler({ db, orchestrator: app });
  db.saveConfig({ defaultRoleBindings: createDefaultRoleBindings('dry_run_sim') });
  const now = new Date('2026-12-22T02:00:00Z');
  const sop = saveLibrarySop(db, { kind: 'create', sop: {
    ...parseSkillMarkdownToSop('# 定时核对工单\n1. 核对模拟标记'), authorizedForDeepseek: true,
  } });
  const schedule = { enabled: true, intervalMinutes: 15, defaultInstruction: '核对工单', targetRepoPath: path.join(root, 'sop') };
  const opened = saveLibrarySop(db, { kind: 'schedule', sop, schedule }, new Date(+now - 900_000));
  assert.equal(opened.schedule!.nextTriggerAt, now.toISOString());
  const [id] = await scheduler.tickNow(now);
  await app['pipelineStops'].get(id);
  assert.equal(db.getRun(id)!.status, 'completed_merged');
  const current = db.getSopPlaybook(sop.id)!;
  assert.equal(current.stats.successCount, 1);
  assert.equal(current.schedule!.lastTriggeredAt, now.toISOString());
  assert.equal(current.schedule!.nextTriggerAt, new Date(+now + 900_000).toISOString());
  const off = saveLibrarySop(db, { kind: 'authorization', sop: opened, enabled: false });
  assert.equal(off.authorizedForDeepseek, false);
  assert.deepEqual(off.schedule, current.schedule);
  const saved = saveLibrarySop(db, { kind: 'schedule', sop: opened, schedule }, new Date(+now + 10_000));
  assert.equal(saved.authorizedForDeepseek, false);
  assert.deepEqual(saved.schedule, current.schedule);
  const active = saveLibrarySop(db, { kind: 'authorization', sop: off, enabled: true });
  assert.equal(active.occurrenceCount, current.occurrenceCount);
  assert.deepEqual(active.stats, current.stats);
  assert.deepEqual(await scheduler.tickNow(new Date(+now + 30_000)), []);
  const changed = saveLibrarySop(db, { kind: 'schedule', sop: opened, schedule: { ...schedule, intervalMinutes: 5 } }, now);
  assert.equal(changed.schedule!.lastTriggeredAt, now.toISOString());
  assert.equal(changed.schedule!.nextTriggerAt, new Date(+now + 300_000).toISOString());
  assert.throws(() => saveLibrarySop(db, { kind: 'schedule', sop: opened, schedule }), /定时配置已变更/);
  db.upsertSopPlaybook({ ...changed, version: 2, authorizedForDeepseek: false });
  assert.throws(() => saveLibrarySop(db, { kind: 'authorization', sop: opened, enabled: true }), /已变更/);
  db.deleteSopPlaybook(sop.id);
  assert.throws(() => saveLibrarySop(db, { kind: 'authorization', sop: opened, enabled: false }), /已删除/);
  assert.equal(db.getSopPlaybook(sop.id), null);
});

test('后台定时任务不改用户上次选择的仓库及运行偏好', async context => {
  const { app, root, db, gitMgr } = setup(context);
  const { SopScheduler } = await import('../electron/core/sopScheduler.ts');
  const { QqInboundRemoteController } = await import('../electron/core/qqInboundPoller.ts');
  const scheduler = new SopScheduler({ db, orchestrator: app });
  const userProject = path.join(root, 'manual');
  const background = path.join(root, 'scheduled');
  const config = db.saveConfig({ defaultRoleBindings: createDefaultRoleBindings('dry_run_sim'), lastRepoPath: userProject });
  const defaults = config.defaultSwitches;
  let nextBudget = 43;
  const start = gitMgr.createRunSandbox.bind(gitMgr);
  context.mock.method(gitMgr, 'createRunSandbox', async (...args: Parameters<typeof start>) => {
    const result = await start(...args);
    db.saveConfig({ defaultSwitches: { ...defaults, maxAgentCallsPerRun: nextBudget } });
    return result;
  });
  const sop = db.upsertSopPlaybook({ ...app.importSopSkill('# 定时核对清单\n1. 核对内容'),
    authorizedForDeepseek: true, schedule: { enabled: true, intervalMinutes: 1, defaultInstruction: '核对清单',
      targetRepoPath: background } });
  const [id] = await scheduler.tickNow(new Date());
  await app['pipelineStops'].get(id);
  assert.equal(db.getRun(id)?.repoPath, background);
  assert.equal(db.getRun(id)?.matchedSopId, sop.id);
  assert.equal(db.getRun(id)?.status, 'completed_merged');
  const actual = db.getConfig();
  assert.deepEqual([actual.lastRepoPath, actual.defaultSwitches.maxAgentCallsPerRun], [userProject, 43]);

  nextBudget = 47;
  const remote = new QqInboundRemoteController({ orchestrator: app, getConfig: () => db.getConfig(), isSmokeTest: true });
  db.saveConfig({ lastRepoPath: background, defaultSwitches: { ...defaults, requirePlanApproval: true, enableAutoSopRouting: false } });
  const result = await remote.executeRemoteCommand('/run 核对文档');
  assert.ok(result.runId, result.reply);
  await app['pipelineStops'].get(result.runId);
  assert.equal(db.getRun(result.runId)?.repoPath, background);
  assert.equal(db.getConfig().defaultSwitches.maxAgentCallsPerRun, 47);
});

test('SOP 校验常规与收尾步骤的非空文件，模型同意也不能放行缺失产物', async context => {
  const { app, root, db } = setup(context);
  const { SopScheduler } = await import('../electron/core/sopScheduler.ts');
  const scheduler = new SopScheduler({ db, orchestrator: app });
  db.saveConfig({ defaultRoleBindings: createDefaultRoleBindings('dry_run_sim'),
    defaultSwitches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false } });
  const issues: string[] = [];
  for (const mode of ['missing', 'empty', 'directory', 'gate', 'gate-edit', 'gate-empty', 'dispatch', 'finish', 'removed', 'ready', 'auditing']) {
    const before = mode === 'dispatch' || mode.startsWith('gate') || mode === 'removed';
    const last = mode === 'finish' || mode === 'ready';
    const filename = 'ops-artifacts/清单 ' + mode + '.txt';
    const check = ' (产物校验: ' + filename + ')';
    const markdown = '---\nname: files-' + mode + '\n---\n## 标准步骤\n1. 准备: 核对清单' + (last ? '' : check)
      + (before || last ? '\n2. 收尾: 模拟关机' + (last ? check : '') : '');
    const sop = db.upsertSopPlaybook({ ...app.importSopSkill(markdown),
      authorizedForDeepseek: true, schedule: { enabled: true, intervalMinutes: 15, defaultInstruction: '核对工单',
        targetRepoPath: path.join(root, mode) } });
    assert.deepEqual(sop.steps.flatMap(step => step.artifactCheckPaths ?? []), [filename]);
    let sent = 0, audits = 0;
    const agent = context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: {
      purposeTag: string; userPrompt: string; cwd: string; slotId: string; onBeforeInvoke: (slot: string) => void;
    }) => {
      const tag = opts.purposeTag;
      const file = path.join(opts.cwd, filename);
      if (mode === 'dispatch' && tag === 'sop_execute_destructive') fs.writeFileSync(file, 'changed');
      opts.onBeforeInvoke(opts.slotId);
      if (tag === 'sop_execute_non_destructive') {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        if (mode === 'directory') fs.mkdirSync(file);
        if (mode === 'empty') fs.writeFileSync(file, '');
        if (mode.startsWith('gate-') || mode === 'dispatch' || mode === 'removed' || mode === 'auditing') fs.writeFileSync(file, 'ready');
      }
      if (tag === 'sop_pre_destructive_audit' && mode.startsWith('gate-'))
        fs.writeFileSync(file, mode === 'gate-edit' ? 'altered' : '');
      if (tag === 'sop_execute_destructive') {
        sent++;
        if (mode === 'removed') fs.unlinkSync(file);
        if (mode === 'ready') fs.writeFileSync(file, 'ready');
      }
      const audit = tag.startsWith('sop_post_audit');
      if (audit) {
        audits++;
        if (mode === 'auditing' && audits === 1) fs.unlinkSync(file);
      }
      if ((audit || tag === (last ? 'sop_execute_destructive' : 'sop_execute_non_destructive'))
        && !opts.userPrompt.includes(filename)) issues.push(mode + ':prompt:' + tag);
      return { finalText: '{"approved":true,"passed":true,"executiveSummary":"ok"}' };
    });
    const [id] = await scheduler.tickNow(new Date());
    await app['pipelineStops'].get(id);
    const row = db.getRun(id)!;
    const expected = mode === 'dispatch' ? 'failed' : mode.startsWith('gate') ? 'waiting_human_arbitration' : mode === 'ready' ? 'completed_merged' : 'paused';
    if (mode === 'dispatch') assert.equal(row.sopProgress?.phase, 'gate');
    if (row.status !== expected) issues.push(mode + ':' + row.status);
    if (db.getSopPlaybook(sop.id)!.stats.successCount !== Number(mode === 'ready')) issues.push(mode + ':count');
    if (expected === 'paused' && row.status === 'paused') {
      assert.equal(row.finalAudit?.passed, false);
      assert.ok(row.finalAudit?.executiveSummary.includes(filename));
      if (mode === 'finish') {
        fs.writeFileSync(path.join(row.worktreePath, filename), 'verified');
        await app.resumeRun(id);
        await app['pipelineStops'].get(id);
        assert.equal(db.getRun(id)?.status, 'completed_merged');
        assert.equal(db.getSopPlaybook(sop.id)!.stats.successCount, 1);
      }
    }
    assert.equal(sent, Number(last || mode === 'removed'));
    agent.mock.restore();
    db.deleteSopPlaybook(sop.id);
  }
  assert.deepEqual(issues, []);
});

test('第一轮裁决时连续剔除全部文件，恢复后仍须执行后续轮次', async context => {
  const { app, root, db } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'regression')!);
  graph.nodes.find(n => n.kind === 'code_consensus_gate')!.config.maxReworkLoops = 1;
  graph.nodes.find(n => n.kind === 'delivery_output')!.config.enableFinalAudit = false;
  let accepted = false;
  const written: number[] = [];
  context.mock.method(app as any, 'invokeRunAgent', async (id: string, opts: { purposeTag: string; cwd: string }) => {
    if (opts.purposeTag === 'stage1_plan') return { finalText: JSON.stringify({ rounds: ['first', 'last'].map(objective =>
      ({ objective, verificationCommands: ['git rev-parse HEAD'] })) }) };
    if (opts.purposeTag === 'single_direct_exec') {
      const index = db.getRun(id)!.currentRoundIndex;
      written.push(index);
      for (const name of index ? ['last.txt'] : ['first.txt', 'also.txt'])
        fs.writeFileSync(path.join(opts.cwd, name), 'work');
      return { finalText: 'done' };
    }
    return { finalText: JSON.stringify({ approved: accepted, summary: 'review', findings: accepted ? []
      : [{ severity: 'major', title: 'review', detail: 'review', file: 'first.txt' }] }) };
  });
  const repoPath = path.join(root, 'multi');
  const { id } = await app.createAndStartRun({ repoPath, instruction: '修改按钮颜色', topology: 'scheme_a', workflowGraph: graph,
    roleBindings: createDefaultRoleBindings('dry_run_sim'),
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: false } });
  await app['pipelineStops'].get(id);
  const pending = db.getRun(id)!;
  assert.equal(pending.status, 'waiting_human_arbitration');
  assert.equal(pending.currentRoundIndex, 0);
  const first = (await app.discardRunFile(id, 'first.txt', pending.workflowRuntime!.intermediateSha)).run;
  assert.equal(first.status, 'paused');
  const second = (await app.discardRunFile(id, 'also.txt', first.workflowRuntime!.intermediateSha)).run;
  assert.equal(second.status, 'paused');
  assert.equal(second.rounds[1].status, 'pending');
  accepted = true;
  await app.resumeRun(id);
  await app['pipelineStops'].get(id);
  const done = db.getRun(id)!;
  assert.ok(written.includes(1));
  assert.equal(done.status, 'ready_to_merge');
  assert.deepEqual(done.finalChangedFiles, ['last.txt']);
  assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), pending.baselineSha);
});

test('SOP 终审失败后剔除本地文件仍须复审，不能解除调度保护或重发收尾', async context => {
  const { app, root, db } = setup(context);
  const { SopScheduler } = await import('../electron/core/sopScheduler.ts');
  const scheduler = new SopScheduler({ db, orchestrator: app });
  db.saveConfig({ defaultRoleBindings: createDefaultRoleBindings('dry_run_sim') });
  const sop = db.upsertSopPlaybook({ ...app.importSopSkill('# 核对工单\n## 标准步骤\n1. 准备: 生成清单 (产物校验: report.txt)\n2. 收尾: 模拟关机'),
    authorizedForDeepseek: true, schedule: { enabled: true, intervalMinutes: 1, defaultInstruction: '核对工单',
      targetRepoPath: path.join(root, 'review') } });
  let sent = 0, accepted = false;
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: {
    purposeTag: string; cwd: string; slotId: string; onBeforeInvoke: (slot: string) => void;
  }) => {
    opts.onBeforeInvoke(opts.slotId);
    if (opts.purposeTag === 'sop_execute_non_destructive') fs.writeFileSync(path.join(opts.cwd, 'report.txt'), 'ready');
    if (opts.purposeTag === 'sop_execute_destructive') sent++;
    return { finalText: JSON.stringify({ approved: true, passed: accepted }) };
  });
  const now = new Date();
  const [id] = await scheduler.tickNow(now);
  await app['pipelineStops'].get(id);
  const paused = db.getRun(id)!;
  assert.equal(paused.status, 'paused');
  assert.equal(paused.sopProgress?.phase, 'audit');
  assert.equal(sent, 1);
  const due = new Date(+now + 61_000);
  assert.deepEqual(await scheduler.tickNow(due), []);
  const { run } = await app.discardRunFile(id, 'report.txt', paused.finalDiffSha);
  assert.equal(run.status, 'paused');
  assert.equal(run.sopProgress?.phase, 'audit');
  assert.deepEqual(run.finalAudit, paused.finalAudit);
  assert.deepEqual(await scheduler.tickNow(due), []);
  assert.equal(db.getSopPlaybook(sop.id)!.stats.successCount, 0);
  await assert.rejects(app.mergeRunToMainRepo(id), /终审/);
  accepted = true;
  fs.writeFileSync(path.join(run.worktreePath, 'report.txt'), 'verified');
  await app.resumeRun(id);
  await app['pipelineStops'].get(id);
  assert.equal(sent, 1);
  assert.equal(db.getRun(id)?.finalAudit?.passed, true);
  assert.ok(['completed_merged', 'ready_to_merge'].includes(db.getRun(id)!.status));
  assert.equal(db.getSopPlaybook(sop.id)!.stats.successCount, 1);
});

test('交付阶段连续剔除两项仍能结束空交付', async context => {
  const { app, root, db } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  graph.nodes.find(n => n.kind === 'coder')!.config.postVerifyCommands = ['git rev-parse HEAD'];
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { cwd: string }) => {
    for (const name of ['a.txt', 'b.txt']) fs.writeFileSync(path.join(opts.cwd, name), 'work');
    return { finalText: 'done' };
  });
  for (const acceptance of [undefined, { criteria: '核对清单', command: '' }]) {
    const repoPath = path.join(root, acceptance ? 'pending' : 'ready');
    const { id } = await app.createAndStartRun({ repoPath, instruction: '整理清单', topology: 'scheme_a',
      workflowGraph: graph, roleBindings: createDefaultRoleBindings('dry_run_sim'), acceptance,
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: false } });
    await app['pipelineStops'].get(id);
    const pending = db.getRun(id)!;
    assert.equal(pending.status, acceptance ? 'waiting_human_arbitration' : 'ready_to_merge');
    const first = (await app.discardRunFile(id, 'a.txt', pending.finalDiffSha)).run;
    assert.equal(first.status, 'paused');
    const second = (await app.discardRunFile(id, 'b.txt', first.finalDiffSha)).run;
    assert.equal(second.status, 'completed_merged');
    assert.equal(second.workflowRuntime?.waiting, undefined);
    assert.deepEqual(second.finalChangedFiles, []);
    assert.equal(second.mergedCommitSha, undefined);
    assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), pending.baselineSha);
  }
});

test('定时 SOP 终审期间的草稿不提交、不计成功，清理和排队都保留原文件', async context => {
  const { app, root, db } = setup(context);
  const { SopScheduler } = await import('../electron/core/sopScheduler.ts');
  const scheduler = new SopScheduler({ db, orchestrator: app });
  const issues: string[] = [];
  for (const mode of ['ops', 'auto', 'queue']) {
    const repo = path.join(root, mode);
    db.saveConfig({ defaultRoleBindings: createDefaultRoleBindings('dry_run_sim'),
      defaultSwitches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: mode === 'auto' } });
    const artifact = mode === 'auto' ? 'report.txt' : 'ops-artifacts/report.txt';
    const sop = db.upsertSopPlaybook({ ...app.importSopSkill('# 提交清单 ' + mode
      + '\n## 标准步骤\n1. 准备: 创建清单 (产物校验: ' + artifact + ')\n2. 收尾: 模拟关机'),
      authorizedForDeepseek: true, schedule: { enabled: true, intervalMinutes: 15, defaultInstruction: '核对工单', targetRepoPath: repo } });
    let sent = 0, calls = 0;
    const agent = context.mock.method(app as any, 'invokeRunAgent', async (id: string, opts: {
      purposeTag: string; cwd: string; slotId: string; onBeforeInvoke?: (slot: string) => void;
    }) => {
      opts.onBeforeInvoke?.(opts.slotId);
      if (opts.purposeTag === 'sop_execute_non_destructive') {
        fs.mkdirSync(path.dirname(path.join(opts.cwd, artifact)), { recursive: true });
        fs.writeFileSync(path.join(opts.cwd, artifact), 'approved');
      }
      if (opts.purposeTag === 'sop_execute_destructive') sent++;
      if (opts.purposeTag === 'sop_post_audit_carbon' && ++calls === 1) {
        fs.writeFileSync(path.join(opts.cwd, 'my-draft.txt'), 'private');
        if (mode === 'auto') await runGit(['add', 'my-draft.txt'], opts.cwd);
        if (mode === 'queue') await app.submitFollowUp(id, { prompt: '检查其他项目' });
      }
      return { finalText: '{"approved":true,"passed":true}' };
    });
    const [id] = await scheduler.tickNow(new Date());
    await app['pipelineStops'].get(id);
    const run = db.getRun(id)!;
    if (run.status !== 'paused') issues.push(mode + ':' + run.status);
    if (run.sopProgress?.phase !== 'audit' || sent !== 1) issues.push(mode + ':receipt');
    if (db.getSopPlaybook(sop.id)!.stats.successCount) issues.push(mode + ':count');
    if (await runGit(['rev-parse', 'HEAD'], repo) !== run.baselineSha) issues.push(mode + ':main');
    if (await runGit(['ls-tree', '--name-only', 'HEAD', 'my-draft.txt'], run.worktreePath)) issues.push(mode + ':snapshot');
    await app.cleanupFinishedWorktrees();
    const draft = path.join(run.worktreePath, 'my-draft.txt');
    if (!fs.existsSync(draft) || fs.readFileSync(draft, 'utf8') !== 'private') issues.push(mode + ':cleanup');
    if (mode === 'queue' && !db.getRun(id)?.pendingQueue?.length) issues.push(mode + ':queue');
    if (mode === 'ops' && run.status === 'paused') {
      fs.renameSync(draft, path.join(root, 'saved-draft.txt'));
      await app.resumeRun(id);
      await app['pipelineStops'].get(id);
      assert.equal(db.getRun(id)?.status, 'completed_merged');
      assert.equal(sent, 1);
      assert.equal(db.getSopPlaybook(sop.id)!.stats.successCount, 1);
    }
    agent.mock.restore();
    db.deleteSopPlaybook(sop.id);
  }
  assert.deepEqual(issues, []);
});

test('节点工作流签发后自动合并前新增的草稿不得被收录', async context => {
  const { app, root, db } = setup(context);
  const graph = structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!);
  graph.nodes.find(n => n.id === 'coder')!.config.postVerifyCommands = ['git rev-parse HEAD'];
  Object.assign(graph.nodes.find(n => n.id === 'delivery')!.config, { autoMergeOnPass: true, requireVerification: true });
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { cwd: string }) => {
    fs.writeFileSync(path.join(opts.cwd, 'approved.txt'), 'approved');
    return { finalText: 'done' };
  });
  let written = false;
  app.on('run_updated', (run: TaskRun) => {
    if (run.status === 'ready_to_merge' && !written) {
      fs.writeFileSync(path.join(run.worktreePath, 'personal.txt'), 'draft');
      written = true;
    }
  });
  const repoPath = path.join(root, 'auto-merge');
  const { id } = await app.createAndStartRun({ repoPath, instruction: '创建清单', topology: 'scheme_a',
    roleBindings: createDefaultRoleBindings('dry_run_sim'), workflowGraph: graph,
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: true },
    acceptance: { criteria: '', command: 'git rev-parse HEAD' } });
  await app['pipelineStops'].get(id);
  const row = db.getRun(id)!;
  assert.ok(written);
  assert.equal(await runGit(['ls-tree', '--name-only', 'HEAD', 'personal.txt'], row.worktreePath), '');
  assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), row.baselineSha);
  assert.ok(fs.existsSync(path.join(row.worktreePath, 'personal.txt')));
  assert.equal(row.status, 'paused');
  fs.renameSync(path.join(row.worktreePath, 'personal.txt'), path.join(root, 'personal.txt'));
  await app.resumeRun(id);
  await app['pipelineStops'].get(id);
  assert.equal(db.getRun(id)?.status, 'completed_merged');
  assert.equal(fs.readFileSync(path.join(repoPath, 'approved.txt'), 'utf8'), 'approved');
  assert.ok(!fs.existsSync(path.join(repoPath, 'personal.txt')));
});

test('剔除后恢复检查点时本轮预览、全量差异和导出使用相同的提交', async context => {
  const { app, root, db, gitMgr } = setup(context);
  let count = 0;
  context.mock.method(app as any, 'invokeRunAgent', async (_id: string, opts: { cwd: string }) => {
    count++;
    fs.writeFileSync(path.join(opts.cwd, 'round' + count + '.txt'), 'ROUND_' + count);
    if (count === 1) fs.writeFileSync(path.join(opts.cwd, 'keep.txt'), 'keep');
    return { finalText: 'done' };
  });
  for (const index of [1, 2]) {
    count = 0;
    const repoPath = path.join(root, 'rounds' + index);
    const { id } = await app.createAndStartRun({ repoPath, instruction: '写两个文件',
      topology: 'scheme_a', workflowGraph: structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!),
      roleBindings: createDefaultRoleBindings('dry_run_sim'),
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: false } });
    await app['pipelineStops'].get(id);
    if (index === 2) {
      await app.submitFollowUp(id, { prompt: '再写一个文件' });
      await app['pipelineStops'].get(id);
    }
    const before = db.getRun(id)!;
    const file = 'round' + index + '.txt';
    fs.writeFileSync(path.join(before.worktreePath, 'edit.txt'), 'EDIT');
    const updated = await app.mergeRunToMainRepo(id, before.finalDiffSha);
    assert.equal(updated.status, 'ready_to_merge');
    assert.ok(updated.rounds.at(-1)?.changedFiles?.includes('edit.txt'));
    assert.ok(updated.rounds.at(-1)?.diffPreview?.includes('EDIT'));
    const { run } = await app.discardRunFile(id, file, updated.finalDiffSha);
    assert.equal(run.status, 'ready_to_merge');
    assert.ok(!run.rounds.at(-1)?.changedFiles?.includes(file));
    assert.ok(!run.finalChangedFiles?.includes(file));
    await app.rerunFromCheckpoint(id, 'round_' + index + '_done');
    await app['pipelineStops'].get(id);
    const after = db.getRun(id)!;
    assert.equal(after.status, 'ready_to_merge');
    assert.equal(after.finalDiffSha, before.finalDiffSha);
    assert.deepEqual(after.finalChangedFiles, before.finalChangedFiles);
    const last = after.rounds.at(-1)!;
    const actual = await gitMgr.readDiff(after.worktreePath, last.baseCommitSha, after.finalDiffSha);
    const [, view] = await renderDeliveryViews({ ...after, rounds: [last] }, 'diff');
    assert.ok(view.buttons.has(file));
    assert.ok(view.html.includes('ROUND_' + index));
    assert.equal(last.diffPreview, actual.diffPatch);
    assert.deepEqual(last.changedFiles, actual.changedFiles);
    assert.equal(last.latestCommitSha, after.finalDiffSha);
    const bundle = await app.exportPrBundle(id);
    const entry = bundle.prMarkdown.split('\n').find(line => line.startsWith('| Round ' + index + ' ('));
    assert.ok(entry?.includes('| - | ' + actual.changedFiles.length + ' |'), entry);
    assert.equal(count, index);
    assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), after.baselineSha);
  }
});

test('节点重跑只复用当前项目规则和引用文件内容一致的审查', async context => {
  const { app, db, gitMgr, root } = setup(context);
  const repoPath = path.join(root, 'rules');
  const graph = structuredClone(WORKFLOW_TIER_CATALOG.tier2.fable[0]);
  const gate = graph.nodes.find(node => node.id === 'plan-gate');
  if (gate) gate.config.requireHumanApproval = false;
  const { id } = await app.createAndStartRun({ instruction: '更新列表界面', workflowGraph: graph, repoPath,
    pinnedFiles: ['notes.md'], topology: 'scheme_a', roleBindings: createDefaultRoleBindings('dry_run_sim'),
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: false, enableAutoSopRouting: false } });
  await app['pipelineStops'].get(id);
  const first = db.getRun(id)!;
  assert.equal(first.status, 'ready_to_merge', first.statusMessage);
  assert.ok(first.workflowRuntime?.cache?.targets.arch);
  const restored = new ControlPlaneOrchestrator({ db, gitMgr, agyBridgeScriptPath: '' });
  const unchanged = async () => {
    await restored.rerunWorkflowNode(id, 'arch');
    await restored['pipelineStops'].get(id);
    const after = db.getRun(id)!;
    assert.equal(after.status, 'ready_to_merge');
    assert.equal(after.nodeStates?.eng?.calls, first.nodeStates?.eng?.calls);
    assert.ok(after.nodeStates!.arch.calls! > first.nodeStates!.arch.calls!);
  };
  db.addRepoMemoryRule(path.join(root, 'another'), '不相关的规则');
  await unchanged();
  const ready = db.getRun(id)!;
  const invalid = async () => {
    await assert.rejects(restored.rerunWorkflowNode(id, 'arch'), /缓存已失效/);
    assert.deepEqual(db.getRun(id), ready);
  };
  const [rule] = db.addRepoMemoryRule(repoPath, '新审查必须核对标记文件');
  await invalid();
  db.removeRepoMemoryRule(repoPath, rule.id);
  for (const file of ['AGENTS.md', 'notes.md']) {
    fs.writeFileSync(path.join(repoPath, file), '请核对标记文件');
    await invalid();
    fs.unlinkSync(path.join(repoPath, file));
  }
  await unchanged();
});

test('手动启动期间保存的新设置不被旧任务覆盖，任务仍使用启动时的选择', async context => {
  const { app, db, gitMgr, root } = setup(context);
  const repoPath = path.join(root, 'launch');
  const old = db.saveConfig({ lastRepoPath: path.join(root, 'initial'),
    defaultRoleBindings: createDefaultRoleBindings('dry_run_sim') });
  const newDefaults = { ...old.defaultSwitches, maxAgentCallsPerRun: 8, enableAutoSopRouting: false, enableAutoFailover: false };
  const next = path.join(root, 'other');
  const start = gitMgr.createRunSandbox.bind(gitMgr);
  const hook = context.mock.method(gitMgr, 'createRunSandbox', async (...args: Parameters<typeof start>) => {
    const result = await start(...args);
    db.saveConfig({ lastRepoPath: next, defaultSwitches: newDefaults, defaultTopology: 'scheme_b',
      defaultRoleBindings: createDefaultRoleBindings('model') });
    return result;
  });
  const { id } = await app.createAndStartRun({ repoPath, instruction: '修改按钮文案', topology: 'scheme_a',
    roleBindings: old.defaultRoleBindings, switches: old.defaultSwitches, autoRoute: { fileCount: 1 } });
  await app['pipelineStops'].get(id);
  const after = db.getConfig();
  assert.equal(after.lastRepoPath, next);
  assert.deepEqual(after.defaultSwitches, newDefaults);
  assert.equal(after.defaultRoleBindings.executor_lead.channel, 'model');
  assert.equal(after.defaultTopology, 'scheme_b');
  const run = db.getRun(id)!;
  assert.equal(run.repoPath, repoPath);
  assert.equal(run.roleBindings.executor_lead.channel, 'dry_run_sim');
  assert.equal(run.switches.maxAgentCallsPerRun, old.defaultSwitches.maxAgentCallsPerRun);
  hook.mock.restore();
  const second = await app.createAndStartRun({ repoPath, instruction: '核对清单', topology: 'scheme_a',
    roleBindings: old.defaultRoleBindings, switches: old.defaultSwitches,
    workflowGraph: structuredClone(SCENARIOS.find(g => g.id === 'quick_edit')!) });
  await app['pipelineStops'].get(second.id);
  assert.equal(db.getConfig().lastRepoPath, repoPath);
  assert.equal(db.getConfig().defaultRoleBindings.executor_lead.channel, 'dry_run_sim');
});
