import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HubDatabase } from '../electron/core/db.ts';
import { GitWorktreeManager, runGit } from '../electron/core/gitWorktree.ts';
import { ControlPlaneOrchestrator } from '../electron/core/orchestrator.ts';
import type { RunStatus } from '../electron/core/types.ts';
import { createDefaultRoleBindings, DEFAULT_AUTOMATION_SWITCHES } from '../electron/core/defaults.ts';
import { SCENARIOS } from '../electron/core/workflowCatalog.ts';

function setup(context: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-experience-'));
  const db = new HubDatabase(':memory:');
  const gitMgr = new GitWorktreeManager(path.join(root, 'worktrees'));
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
      if (['failed', 'paused', 'waiting_human_arbitration', 'waiting_plan_approval'].includes(run.status) && run.status !== status)
        throw new Error(JSON.stringify([run.status, run.statusMessage, run.errorMessage, run.nodeStates]));
    }
    throw new Error(JSON.stringify([db.getRun(id)?.status, db.getRun(id)?.statusMessage]));
  }
  return { db, gitMgr, app, wait, root };
}

test('新手练习只接触练习仓库，展示真实差异与独立命令，保留原配置', async context => {
  const { db, app, wait, root } = setup(context);
  db.saveConfig({ lastRepoPath: path.join(root, 'untouched') });
  const before = db.getConfig();
  context.mock.method(globalThis, 'fetch', async () => { throw new Error('禁止联网'); });
  const created = await app.startPractice();
  const run = await wait(created.id, 'waiting_human_arbitration');
  assert.ok(run.practice);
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
