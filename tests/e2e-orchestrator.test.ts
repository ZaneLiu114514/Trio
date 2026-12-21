import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { register } from 'node:module';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import ssh2 from 'ssh2';
import { HubDatabase } from '../electron/core/db.ts';
import { CATALOG, routeWorkflow } from '../electron/core/workflowCatalog.ts';
import { selectWorkflow } from '../electron/core/workflowRouter.ts';
import { canAutoMerge } from '../electron/core/deliveryEvidence.ts';
import { assertRunnableWorkflow } from '../electron/core/graphEngine.ts';
import { localBaseUrl, makeLocalModel, listLocalModels } from '../electron/core/localModels.ts';
import {
  applyStageConfigPatch,
  countEnabledStages,
  createDefaultRoleBindings,
  DEFAULT_AUTOMATION_SWITCHES,
  DEFAULT_CREDENTIALS,
  DEFAULT_NOTIFICATION_SETTINGS,
  normalizeStageConfig,
  STAGE_PRESETS,
  TOPOLOGY_PRESETS,
} from '../electron/core/defaults.ts';
import { runApiHarnessDriver } from '../electron/core/drivers/apiHarnessDriver.ts';
import { runDshCliDriver } from '../electron/core/drivers/dshCliDriver.ts';
import { invokeRoleAgent, resolveCliModelWithThinking } from '../electron/core/drivers/index.ts';
import { executeSandboxTool, getToolDeclarations } from '../electron/core/drivers/sandboxTools.ts';
import { GitWorktreeManager, runGit, runShellVerification } from '../electron/core/gitWorktree.ts';
import { McpClientManager } from '../electron/core/mcpManager.ts';
import { ControlPlaneOrchestrator, scanStubsInChangedFiles } from '../electron/core/orchestrator.ts';
import {
  getNodeSockets, exportShareableNode, importShareableNode, WORKFLOW_TIER_CATALOG, autoLayoutWorkflowGraph, BUILTIN_WORKFLOW_TEMPLATES, exportShareableWorkflow, importShareableWorkflow,
  makeWorkflowNode, normalizeWorkflowGraph, type WorkflowGraph,
} from '../electron/core/workflowGraph.ts';
import { buildQqPassiveReadPsScript, buildQqRelaunchAccessiblePsScript, QqInboundRemoteController } from '../electron/core/qqInboundPoller.ts';
import type { QqInboundSnapshot } from '../electron/core/qqInboundPoller.ts';
import { buildQqDesktopPsScript, formatRemoteCommandReply, sendRemoteCommandReply, sendToPhoneOrChannel } from '../electron/core/qqBridge.ts';
import { buildProjectMemoryPromptBlock, listRepoFiles } from '../electron/core/repoMemory.ts';
import {
  exportSopToSkillMarkdown,
  matchWorkflowSop,
  parseSkillMarkdownToSop,
  synthesizeSopFromRun,
} from '../electron/core/sopEngine.ts';
import { SopScheduler } from '../electron/core/sopScheduler.ts';
import { resolveSecretRef } from '../electron/core/sshExecutor.ts';
import type {
  DesktopToastPayload,
  McpServerConfig,
  NotificationSettings,
  RunStatus,
  SopPlaybook,
  TaskRun,
} from '../electron/core/types.ts';

async function waitForDeliveryFailure(db: HubDatabase, runId: string) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const run = db.getRun(runId);
    if (run?.deliveryFailures?.length) return run.deliveryFailures[0];
    if (run?.status === 'failed') throw new Error(run.errorMessage);
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error(`No delivery prompt for ${runId}: ${db.getRun(runId)?.status}`);
}

function waitForRunStatus(
  orchestrator: ControlPlaneOrchestrator,
  db: HubDatabase,
  runId: string,
  targetStatuses: RunStatus[],
  timeoutMs = 30_000,
): Promise<TaskRun> {
  return new Promise((resolve, reject) => {
    const check = (run: TaskRun | null) => {
      if (!run || run.id !== runId) return false;
      if (targetStatuses.includes(run.status)) {
        cleanup();
        resolve(run);
        return true;
      }
      if (run.status === 'failed') {
        cleanup();
        reject(new Error(`Run ${runId} failed unexpectedly: ${run.errorMessage}`));
        return true;
      }
      return false;
    };

    const onUpdated = (run: TaskRun) => {
      check(run);
    };

    const timer = setTimeout(() => {
      cleanup();
      const latest = db.getRun(runId);
      reject(
        new Error(
          `Timed out waiting for [${targetStatuses.join(', ')}]; current status=${latest?.status} (${latest?.statusMessage})`,
        ),
      );
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      orchestrator.off('run_updated', onUpdated);
    };

    orchestrator.on('run_updated', onUpdated);
    check(db.getRun(runId));
  });
}

async function testSchemeBParallelFullLoop(): Promise<void> {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-e2e-scheme-b-'));
  const repoPath = path.join(tmpRoot, 'sample-repo');
  const dbPath = path.join(tmpRoot, 'state.sqlite');
  const wtDir = path.join(tmpRoot, 'worktrees');
  fs.mkdirSync(repoPath, { recursive: true });

  const db = new HubDatabase(dbPath);
  const gitMgr = new GitWorktreeManager(wtDir);
  const orchestrator = new ControlPlaneOrchestrator({
    db,
    gitMgr,
    agyBridgeScriptPath: path.resolve('resources/agy_bridge.py'),
  });

  try {
    const bindings = createDefaultRoleBindings('dry_run_sim');
    assert.equal(Object.keys(bindings).length, 7);
    assert.deepEqual(bindings.reviewer_claude, {
      slotId: 'reviewer_claude', modelSpecId: 'claude-opus-5-5', channel: 'dry_run_sim', thinkingLevel: 'high',
    });
    assert.equal(DEFAULT_AUTOMATION_SWITCHES.maxAgentCallsPerRun, 36);
    assert.equal(bindings.auto_chore.modelSpecId, 'deepseek', 'auto_chore should default to deepseek');

    const created = await orchestrator.createAndStartRun({
      instruction: '实现带优先级打分与输入边界防护的全栈任务管理模块，并生成配置与基础测试桩',
      repoPath,
      topology: 'scheme_b',
      roleBindings: bindings,
      switches: {
        ...DEFAULT_AUTOMATION_SWITCHES,
        requirePlanApproval: true,
        enableDeepseekAutoChore: true,
        strictMajorBlock: true,
        autoMergeOnPass: false,
        runVerificationCommands: true,
        maxReviewLoopsPerRound: 3,
      },
    });

    // 1. Wait for Stage 1 Carbon Plan to pause at plan approval gate
    const waitingPlan = await waitForRunStatus(orchestrator, db, created.id, [
      'waiting_plan_approval',
    ]);
    assert.ok(waitingPlan.plan, 'Carbon plan should be generated');
    assert.ok(
      waitingPlan.plan.rounds[0].deepseekAutoTasks.length > 0,
      'Carbon plan should separate simple automatable tasks into deepseekAutoTasks',
    );

    // 2. Approve plan and wait until Dual Cross-Review rework loop + Astra Final Audit finish
    await orchestrator.approvePlanAndContinue(created.id);
    const readyRun = await waitForRunStatus(orchestrator, db, created.id, ['ready_to_merge']);

    assert.equal(readyRun.rounds.length, 1);
    const round1 = readyRun.rounds[0];
    assert.equal(round1.status, 'passed');
    assert.ok(round1.autoChoreSummary, 'DeepSeek auto_chore summary should be recorded');
    assert.ok(round1.schemeASummaries, 'Scheme B summaries should be recorded');
    assert.equal(
      round1.crossReviews.length,
      2,
      'Round 1 should reject initial zero-division bug on Attempt 1 and pass rework on Attempt 2',
    );
    assert.equal(round1.crossReviews[0].gatePassed, false, 'Attempt 1 must be rejected');
    assert.equal(round1.crossReviews[0].astraReport.approved, false, 'Astra must catch zero-division');
    assert.equal(round1.crossReviews[0].carbonReport.approved, false, 'Carbon must catch contract/invariant issue');
    assert.equal(round1.crossReviews[1].gatePassed, true, 'Attempt 2 must pass dual review');
    assert.equal(readyRun.finalAudit?.passed, true, 'Stage 4 Astra final audit must pass');

    // 3. Merge verified branch back to main repository
    const mergedRun = await orchestrator.mergeRunToMainRepo(created.id);
    assert.equal(mergedRun.status, 'completed_merged');
    assert.ok(mergedRun.mergedCommitSha, 'Merged commit SHA should be saved');

    // 4. Assert files from DeepSeek + Astra + Neon exist in main repo with the zero-division fix
    assert.ok(fs.existsSync(path.join(repoPath, 'README.md')), 'DeepSeek README.md missing in main repo');
    assert.ok(
      fs.existsSync(path.join(repoPath, 'config', 'app.config.json')),
      'DeepSeek config/app.config.json missing in main repo',
    );
    assert.ok(
      fs.existsSync(path.join(repoPath, 'tests', 'priority.smoke.mjs')),
      'DeepSeek tests/priority.smoke.mjs missing in main repo',
    );
    assert.ok(
      fs.existsSync(path.join(repoPath, 'backend', 'service.ts')),
      'Astra backend/service.ts missing in main repo',
    );
    assert.ok(
      fs.existsSync(path.join(repoPath, 'frontend', 'client.ts')),
      'Neon frontend/client.ts missing in main repo',
    );
    const svcContent = fs.readFileSync(path.join(repoPath, 'backend', 'service.ts'), 'utf-8');
    assert.ok(
      svcContent.includes('items.length === 0') && svcContent.includes('Number.isFinite'),
      'Merged backend/service.ts must contain zero-division & finite bounds fix',
    );

    const events = db.listEvents(created.id, 500);
    assert.ok(
      events.some((e) => e.slotId === 'auto_chore'),
      'Telemetry must include DeepSeek auto_chore events',
    );

    console.log('[E2E] PASS: Scheme B full loop (Plan consensus -> Parallel Neon∥Astra + on-demand DeepSeek -> Reject -> Rework -> Tri-Party PASS -> Final Audit -> Merge)');
  } finally {
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function testSchemeACommanderWithHotSwap(): Promise<void> {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-e2e-scheme-a-'));
  const repoPath = path.join(tmpRoot, 'sample-repo-b');
  const dbPath = path.join(tmpRoot, 'state-b.sqlite');
  const wtDir = path.join(tmpRoot, 'worktrees-b');
  fs.mkdirSync(repoPath, { recursive: true });

  const db = new HubDatabase(dbPath);
  const gitMgr = new GitWorktreeManager(wtDir);
  const orchestrator = new ControlPlaneOrchestrator({
    db,
    gitMgr,
    agyBridgeScriptPath: path.resolve('resources/agy_bridge.py'),
  });

  try {
    const bindings = createDefaultRoleBindings('dry_run_sim');
    const created = await orchestrator.createAndStartRun({
      instruction: '方案 A 演练：Neon 指挥 Astra 全栈施工，按需委派简单任务给 DeepSeek',
      repoPath,
      topology: 'scheme_a',
      roleBindings: bindings,
      switches: {
        ...DEFAULT_AUTOMATION_SWITCHES,
        requirePlanApproval: true,
        enableDeepseekAutoChore: true,
        autoMergeOnPass: true,
        runVerificationCommands: true,
      },
    });

    await waitForRunStatus(orchestrator, db, created.id, ['waiting_plan_approval']);

    // Hot-swap the automation model and reviewer thinking level at runtime.
    const swapped = orchestrator.updateRunRoleBinding(created.id, 'auto_chore', {
      modelSpecId: 'deepseek-v4-pro',
      thinkingLevel: 'high',
    });
    assert.equal(swapped.roleBindings.auto_chore.modelSpecId, 'deepseek-v4-pro');

    // Approve plan and let autoMergeOnPass drive all the way to completed_merged
    await orchestrator.approvePlanAndContinue(created.id);
    const mergedRun = await waitForRunStatus(orchestrator, db, created.id, ['completed_merged']);

    const round1 = mergedRun.rounds[0];
    assert.ok(round1.autoChoreSummary, 'DeepSeek auto_chore should run in Scheme A');
    assert.ok(
      (round1.commanderDispatches?.length || 0) >= 2,
      'Neon commander should dispatch Astra for initial build and rework',
    );
    assert.equal(round1.crossReviews.length, 2, 'Scheme A should enforce tri-party rework');
    assert.equal(round1.crossReviews[1].gatePassed, true);

    const cfgJson = JSON.parse(
      fs.readFileSync(path.join(repoPath, 'config', 'app.config.json'), 'utf-8'),
    ) as { generatedBy: string };
    assert.equal(
      cfgJson.generatedBy,
      'deepseek-v4-pro',
      'Hot-swapped DeepSeek V4 Pro should have executed auto_chore',
    );

    const svcContent = fs.readFileSync(path.join(repoPath, 'backend', 'service.ts'), 'utf-8');
    assert.ok(svcContent.includes('items.length === 0'), 'Scheme A Astra rework fix must be merged');

    console.log('[E2E] PASS: Scheme A full loop + runtime DeepSeek hot-swap + auto-merge');
  } finally {
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function testDshMissingActionableError(): Promise<void> {
  await assert.rejects(
    async () => {
      await runDshCliDriver({
        cwd: process.cwd(),
        modelId: 'deepseek-chat',
        thinkingLevel: 'medium',
        systemPrompt: 'sys',
        userPrompt: 'hello',
        writable: false,
        allowShellCommands: false,
        credentials: {
          ...DEFAULT_CREDENTIALS,
          dshCliPath: 'dsh-definitely-not-installed-xyz-999',
        },
      });
    },
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.ok(msg.includes('dsh'), 'Error should mention dsh');
      assert.ok(msg.includes('API 通道'), 'Error should instruct user they can hot-swap to API channel');
      return true;
    },
  );
  console.log('[E2E] PASS: DeepSeek dsh CLI missing-binary actionable error verified');
}

async function testDshFileBlockMaterializationAndSandboxGuard(): Promise<void> {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-e2e-dsh-files-'));
  const sandboxDir = path.join(tmpRoot, 'sandbox');
  fs.mkdirSync(sandboxDir, { recursive: true });

  const mockScriptJs = path.join(tmpRoot, 'mock-dsh.mjs');
  const mockWrapperCmd = path.join(tmpRoot, process.platform === 'win32' ? 'mock-dsh.cmd' : 'mock-dsh');

  fs.writeFileSync(
    mockScriptJs,
    `process.stdin.resume();\n` +
      `process.stdin.on('end', () => {\n` +
      `  process.stdout.write(\n` +
      `    '已完成自动生成：\\n' +\n` +
      `    '<file path="chore/generated.txt">hello dsh</file>\\n' +\n` +
      `    '<file path="../outside.txt">should be blocked</file>\\n'\n` +
      `  );\n` +
      `});\n`,
    'utf-8',
  );
  fs.writeFileSync(mockWrapperCmd, process.platform === 'win32'
    ? `@echo off\r\nnode "${mockScriptJs}"\r\n`
    : `#!/bin/sh\nexec node "${mockScriptJs}"\n`, { mode: 0o755 });

  const toolCalls: Array<{ name: string; detail: string }> = [];

  try {
    const res = await runDshCliDriver({
      cwd: sandboxDir,
      modelId: 'deepseek-chat',
      thinkingLevel: 'medium',
      systemPrompt: 'sys',
      userPrompt: 'generate chore file',
      writable: true,
      allowShellCommands: false,
      credentials: {
        ...DEFAULT_CREDENTIALS,
        dshCliPath: mockWrapperCmd,
      },
      onToolCall: (name, detail) => {
        toolCalls.push({ name, detail });
      },
    });

    const createdFile = path.join(sandboxDir, 'chore', 'generated.txt');
    const escapedFile = path.join(tmpRoot, 'outside.txt');

    assert.ok(fs.existsSync(createdFile), 'Expected chore/generated.txt to be materialized by dsh driver');
    assert.equal(
      fs.readFileSync(createdFile, 'utf-8'),
      'hello dsh',
      'chore/generated.txt content should match <file> block',
    );
    assert.equal(
      fs.existsSync(escapedFile),
      false,
      'Path traversal ../outside.txt MUST be blocked by executeSandboxTool',
    );
    assert.ok(
      toolCalls.some((c) => c.name === 'write_file' && c.detail === 'chore/generated.txt'),
      'onToolCall should report write_file for chore/generated.txt',
    );
    assert.ok(
      res.finalText.includes('chore/generated.txt') && res.finalText.includes('沙箱拦截'),
      'finalText should include materialization & sandbox rejection receipt',
    );

    console.log('[E2E] PASS: DeepSeek dsh <file> block materialization & path-traversal sandbox guard verified');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function testCustomModelsAndExpandedThinkingLevels(): Promise<void> {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-e2e-models-'));
  const dbPath = path.join(tmpRoot, 'state-models.sqlite');
  const db = new HubDatabase(dbPath);

  try {
    // 1. Default DeepSeek built-in model must resolve to deepseek-v4.1-flash-1017
    const deepseekSpec = db.resolveModelSpec('deepseek');
    assert.equal(deepseekSpec.displayName, 'DeepSeek V4.1 Flash');
    assert.equal(deepseekSpec.cliModelId, 'deepseek-v4.1-flash-1017');
    assert.equal(deepseekSpec.apiModelId, 'deepseek-v4.1-flash-1017');
    assert.equal(deepseekSpec.defaultThinking, 'medium');

    // 2. Persist a custom model with independent BaseURL/ApiKey and custom thinking level
    db.saveConfig({
      customModels: [
        {
          id: 'my-ultra-coder',
          displayName: 'My Ultra Coder',
          vendor: 'custom',
          familyBadge: 'my-ultra-coder',
          cliModelId: 'my-ultra-coder',
          apiModelId: 'my-ultra-coder-api',
          preferredCliDriver: 'codex_cli',
          preferredApiProtocol: 'openai_compatible',
          defaultThinking: 'ultra',
          description: 'Custom test model',
          customBaseUrl: 'https://relay.example.com/v1',
          customApiKey: 'sk-custom-test-key',
        },
      ],
      defaultRoleBindings: {
        ...createDefaultRoleBindings('cli_sdk'),
        auditor_algo_core: {
          slotId: 'auditor_algo_core',
          modelSpecId: 'astra',
          channel: 'cli_sdk',
          thinkingLevel: 'max',
        },
        executor_lead: {
          slotId: 'executor_lead',
          modelSpecId: 'my-ultra-coder',
          channel: 'api_harness',
          thinkingLevel: 'custom-tier',
        },
      },
    });

    const reloaded = db.getConfig();
    assert.equal(reloaded.defaultRoleBindings.auditor_algo_core.thinkingLevel, 'max');
    assert.equal(reloaded.defaultRoleBindings.executor_lead.thinkingLevel, 'custom-tier');

    const resolvedCustom = db.resolveModelSpec('my-ultra-coder');
    assert.equal(resolvedCustom.apiModelId, 'my-ultra-coder-api');
    assert.equal(resolvedCustom.defaultThinking, 'ultra');
    assert.equal(resolvedCustom.customBaseUrl, 'https://relay.example.com/v1');
    assert.equal(resolvedCustom.customApiKey, 'sk-custom-test-key');

    // 3. Verify CLI model thinking mapping for max / ultra / none / custom tiers
    assert.equal(resolveCliModelWithThinking('gemini-4-neon-high', 'max', 'google'), 'gemini-4-neon-xhigh');
    assert.equal(resolveCliModelWithThinking('gemini-4-neon-high', 'ultra', 'google'), 'gemini-4-neon-xhigh');
    assert.equal(resolveCliModelWithThinking('gemini-4-carbon-high', 'ultra', 'google'), 'gemini-4-carbon-high');
    assert.equal(resolveCliModelWithThinking('gemini-4-neon-high', 'none', 'google'), 'gemini-4-neon-low');
    assert.equal(
      resolveCliModelWithThinking('deepseek-v4.1-flash-1017', 'custom-tier', 'deepseek'),
      'deepseek-v4.1-flash-1017',
    );

    console.log('[E2E] PASS: DeepSeek v4.1-flash-1017 default + custom model persistence + max/ultra/custom thinking verified');
  } finally {
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function testUniversalSopCrystallizationSkillMdAndBudget(): Promise<void> {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-e2e-universal-sop-'));
  const repo1 = path.join(tmpRoot, 'coding-repo-1');
  const repo2 = path.join(tmpRoot, 'coding-repo-2');
  const repo3 = path.join(tmpRoot, 'coding-repo-3');
  const repoBudget = path.join(tmpRoot, 'coding-repo-budget');
  const opsRepo1 = path.join(tmpRoot, 'ops-repo-1');
  const opsRepo2 = path.join(tmpRoot, 'ops-repo-2');
  const dbPath = path.join(tmpRoot, 'state-universal.sqlite');
  const wtDir = path.join(tmpRoot, 'worktrees-universal');
  for (const r of [repo1, repo2, repo3, repoBudget, opsRepo1, opsRepo2]) {
    fs.mkdirSync(r, { recursive: true });
  }

  const db = new HubDatabase(dbPath);
  const gitMgr = new GitWorktreeManager(wtDir);
  const orchestrator = new ControlPlaneOrchestrator({
    db,
    gitMgr,
    agyBridgeScriptPath: path.resolve('resources/agy_bridge.py'),
  });

  const bindings = createDefaultRoleBindings('dry_run_sim');
  const switches = {
    ...DEFAULT_AUTOMATION_SWITCHES,
    requirePlanApproval: false,
    enableDeepseekAutoChore: true,
    enableAutoSopRouting: true,
    sopRepeatThreshold: 2,
    autoMergeOnPass: true,
    runVerificationCommands: true,
    maxAgentCallsPerRun: 24,
  };

  try {
    // -------------------------------------------------------------------------
    // 1. Universal Coding SOP Crystallization (Multi-Trace Diff: orders vs users)
    // -------------------------------------------------------------------------
    const codingRun1 = await orchestrator.createAndStartRun({
      instruction: '为 orders 模块生成标准 REST CRUD 控制器与参数校验单测',
      repoPath: repo1,
      topology: 'scheme_a',
      roleBindings: bindings,
      switches,
    });
    const doneCode1 = await waitForRunStatus(orchestrator, db, codingRun1.id, ['completed_merged']);
    assert.equal(doneCode1.executionMode, 'standard');
    assert.ok((doneCode1.agentCallCount ?? 0) > 0, 'Agent call ledger must track calls');

    const codingRun2 = await orchestrator.createAndStartRun({
      instruction: '为 users 模块生成标准 REST CRUD 控制器与参数校验单测',
      repoPath: repo2,
      topology: 'scheme_a',
      roleBindings: bindings,
      switches,
    });
    const doneCode2 = await waitForRunStatus(orchestrator, db, codingRun2.id, ['completed_merged']);
    assert.ok(doneCode2.sopSuggestion, '2nd similar coding task must trigger sopSuggestion');
    assert.equal(doneCode2.sopSuggestion.occurrenceCount, 2);

    const crystallizedSop = db.getSopPlaybook(doneCode2.sopSuggestion.sopId);
    assert.ok(crystallizedSop, 'Crystallized coding SOP should exist in SQLite');
    assert.ok(
      crystallizedSop.slots.some(
        (s) =>
          s.key.startsWith('target_ident') &&
          (s.description || '').includes('orders') &&
          (s.description || '').includes('users'),
      ),
      'Multi-trace diffing must extract <IDENT> slot varying across orders and users',
    );
    assert.ok(
      crystallizedSop.pitfallsAndGuards.length > 0,
      'Historical cross-review findings must be consolidated into pitfallsAndGuards',
    );

    // Authorize coding SOP -> 3rd coding task ("inventory") auto-routes to DeepSeek SOP & tracks saved calls!
    const authCode = orchestrator.authorizeSopSuggestion(doneCode2.id);
    assert.equal(authCode.sop.authorizedForDeepseek, true);
    assert.equal(authCode.sop.evolutionStage, 'captured');

    const codingRun3 = await orchestrator.createAndStartRun({
      instruction: '为 inventory 模块生成标准 REST CRUD 控制器与参数校验单测',
      repoPath: repo3,
      topology: 'scheme_a',
      roleBindings: bindings,
      switches,
    });
    const doneCode3 = await waitForRunStatus(orchestrator, db, codingRun3.id, ['completed_merged']);
    assert.equal(doneCode3.executionMode, 'deepseek_sop', '3rd similar coding task must auto-route to deepseek_sop');
    const sopAfterRun3 = db.getSopPlaybook(authCode.sop.id)!;
    assert.ok(sopAfterRun3.stats.successCount >= 1, 'SOP stats.successCount must increment');
    assert.ok(sopAfterRun3.stats.savedFlagshipCalls >= 3, 'SOP stats.savedFlagshipCalls must record saved flagship calls');
    console.log('[E2E] PASS: Universal Coding SOP multi-trace diffing (orders vs users -> {{target_ident}}) + auto-route verified');

    // -------------------------------------------------------------------------
    // 2. SKILL.md Export & Import Roundtrip
    // -------------------------------------------------------------------------
    const exportedMd = exportSopToSkillMarkdown(sopAfterRun3);
    assert.ok(exportedMd.includes('---\nname:'), 'Exported SKILL.md must contain YAML frontmatter');
    assert.ok(exportedMd.includes('## 参数槽位') && exportedMd.includes('## 防坑护栏'));
    const reimported = parseSkillMarkdownToSop(exportedMd);
    assert.equal(reimported.name, sopAfterRun3.name);
    assert.equal(reimported.version, sopAfterRun3.version);
    assert.ok(reimported.slots.length >= 1, 'Reimported SKILL.md must preserve variable slots');
    assert.ok(reimported.pitfallsAndGuards.length >= 1, 'Reimported SKILL.md must preserve pitfallsAndGuards');
    const savedImported = orchestrator.importSopSkill(exportedMd);
    assert.ok(db.getSopPlaybook(savedImported.id), 'Imported SKILL.md SOP must persist in SQLite');
    console.log('[E2E] PASS: SKILL.md export/import roundtrip verified');

    // -------------------------------------------------------------------------
    // 3. Universal Pre-Destructive Gate (PASS & HARD-BLOCK) + SecretVault + Escalation -> FIX
    // -------------------------------------------------------------------------
    const secret1 = 'MySuperSecretPass123!';
    const opsRun1 = await orchestrator.createAndStartRun({
      instruction: `使用 SSH 登录服务器 10.0.0.8，密码: ${secret1}，同步产物后执行发布线上并关闭实例`,
      repoPath: opsRepo1,
      topology: 'scheme_a',
      roleBindings: bindings,
      switches,
    });
    const doneOps1 = await waitForRunStatus(orchestrator, db, opsRun1.id, ['completed_merged']);
    assert.equal(doneOps1.maskedSecretsCount, 1);
    assert.ok(doneOps1.instruction.includes('$HUB_SECRET_1'));

    const opsRun2 = await orchestrator.createAndStartRun({
      instruction: `使用 SSH 登录服务器 10.0.0.9 password=${secret1}，同步产物后执行发布线上并关闭实例`,
      repoPath: opsRepo2,
      topology: 'scheme_a',
      roleBindings: bindings,
      switches,
    });
    const doneOps2 = await waitForRunStatus(orchestrator, db, opsRun2.id, ['completed_merged']);
    assert.ok(doneOps2.sopSuggestion, '2nd similar ops task must trigger sopSuggestion');

    // Zero raw secret leakage check across entire DB
    for (const r of db.listRuns(30)) {
      assert.equal(JSON.stringify(r).includes(secret1), false, 'Raw secret leaked into task_runs');
      const evts = db.listEvents(r.id, 500);
      assert.equal(JSON.stringify(evts).includes(secret1), false, 'Raw secret leaked into telemetry_events');
    }

    const authOps = orchestrator.authorizeSopSuggestion(doneOps2.id);

    // Gate A PASS
    const opsRun3 = await orchestrator.createAndStartRun({
      instruction: `使用 SSH 登录服务器 10.0.0.10 密码: ${secret1}，同步产物后执行发布线上并关闭实例`,
      repoPath: '',
      topology: 'scheme_a',
      roleBindings: bindings,
      switches,
    });
    const doneOps3 = await waitForRunStatus(orchestrator, db, opsRun3.id, ['completed_merged']);
    assert.equal(doneOps3.executionMode, 'deepseek_sop');
    assert.equal(doneOps3.matchedSopId, authOps.sop.id);
    assert.ok(
      fs.existsSync(path.join(doneOps3.worktreePath, 'ops-artifacts', 'destructive_receipt.json')),
      'Destructive step receipt must exist after Astra pre-action gate passed',
    );

    // Gate A HARD-BLOCK on incomplete prerequisite artifact
    const opsRun4 = await orchestrator.createAndStartRun({
      instruction: `[SIM_SYNC_INCOMPLETE] 使用 SSH 登录服务器 10.0.0.11 密码: ${secret1}，同步产物后执行发布线上并关闭实例`,
      repoPath: '',
      topology: 'scheme_a',
      roleBindings: bindings,
      switches,
    });
    const blockedOps4 = await waitForRunStatus(orchestrator, db, opsRun4.id, [
      'waiting_human_arbitration',
    ]);
    assert.ok(
      blockedOps4.statusMessage.includes('高危/不可逆步骤前置审计拦截'),
      'Pre-destructive gate must clearly report interception',
    );
    assert.equal(
      fs.existsSync(path.join(blockedOps4.worktreePath, 'ops-artifacts', 'destructive_receipt.json')),
      false,
      'Irreversible step MUST NOT execute when Astra pre-action gate blocks',
    );

    // Fallback Escalation -> Carbon + Neon -> Upgrade to FIX v2
    const opsRun5 = await orchestrator.createAndStartRun({
      instruction: `[SIM_SOP_ENV_ERROR] 使用 SSH 登录服务器 10.0.0.12 密码: ${secret1}，同步产物后执行发布线上并关闭实例`,
      repoPath: '',
      topology: 'scheme_a',
      roleBindings: bindings,
      switches,
    });
    const sopFailure = await waitForDeliveryFailure(db, opsRun5.id);
    assert.equal(sopFailure.automatic, 'diagnose');
    assert.equal(sopFailure.canRemember, true);
    orchestrator.resolveDeliveryFailure(opsRun5.id, sopFailure.id, 'auto', false);
    const doneOps5 = await waitForRunStatus(orchestrator, db, opsRun5.id, ['completed_merged']);
    assert.equal(db.getFailurePolicy(doneOps5.repoPath), 'ask');
    assert.ok(doneOps5.sopEscalatedFromDeepseek, 'Must record escalation from DeepSeek');
    const upgraded = orchestrator.upgradeSopVersion(doneOps5.id);
    assert.equal(upgraded.sop.version, 2);
    assert.equal(upgraded.sop.evolutionStage, 'fix', 'Upgraded SOP must transition to FIX evolution stage');
    assert.ok(
      upgraded.sop.pitfallsAndGuards.some((g) => g.includes('v2 FIX')),
      'Upgraded SOP must append failure lesson to pitfallsAndGuards',
    );
    console.log('[E2E] PASS: Universal Pre-Destructive Gate (PASS & BLOCK) + SecretVault + Escalation -> FIX v2 verified');

    // -------------------------------------------------------------------------
    // 4. Sisyphus Anti-Half-Baked Stub Guard
    // -------------------------------------------------------------------------
    const stubDir = path.join(tmpRoot, 'stub-check');
    fs.mkdirSync(stubDir, { recursive: true });
    fs.writeFileSync(
      path.join(stubDir, 'halfBaked.ts'),
      `export function calc() {\n  // TODO: implement scoring\n  throw new Error('Not implemented');\n}\n`,
      'utf-8',
    );
    const stubHits = scanStubsInChangedFiles(stubDir, ['halfBaked.ts']);
    assert.ok(stubHits.length >= 2, 'Sisyphus guard must detect TODO: implement and Not implemented stubs');
    console.log('[E2E] PASS: Sisyphus Anti-Half-Baked Completion Guard verified');

    // -------------------------------------------------------------------------
    // 5. Paperclip Per-Run Agent Call Budget Circuit Breaker
    // -------------------------------------------------------------------------
    const budgetRun = await orchestrator.createAndStartRun({
      instruction: '触发单任务调用预算熔断上限验证',
      repoPath: repoBudget,
      topology: 'scheme_a',
      roleBindings: bindings,
      switches: {
        ...switches,
        enableAutoSopRouting: false,
        maxAgentCallsPerRun: 2,
      },
    });
    const pausedBudget = await waitForRunStatus(orchestrator, db, budgetRun.id, ['paused']);
    assert.equal(pausedBudget.agentCallCount, 2, 'Run must pause immediately upon hitting maxAgentCallsPerRun=2');
    assert.ok(
      pausedBudget.statusMessage.includes('调用预算熔断上限'),
      'Paused statusMessage must explain call budget circuit breaker',
    );
    console.log('[E2E] PASS: Paperclip Per-Run Agent Call Budget circuit breaker (2/2 -> paused) verified');
  } finally {
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function testFiveStage1BackendEnhancements(): Promise<void> {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-e2e-stage1-five-'));
  const repoPath = path.join(tmpRoot, 'enhancements-repo');
  const failoverRepo = path.join(tmpRoot, 'failover-repo');
  const dbPath = path.join(tmpRoot, 'state-stage1.sqlite');
  const wtDir = path.join(tmpRoot, 'worktrees-stage1');
  fs.mkdirSync(repoPath, { recursive: true });
  fs.mkdirSync(failoverRepo, { recursive: true });

  // Seed AGENTS.md and a sample file for @pinnedFiles & listRepoFiles
  fs.writeFileSync(
    path.join(repoPath, 'AGENTS.md'),
    '# Project Rules\n- Always validate numeric weights with Number.isFinite.\n',
    'utf-8',
  );
  fs.mkdirSync(path.join(repoPath, 'docs'), { recursive: true });
  fs.writeFileSync(
    path.join(repoPath, 'docs', 'spec.md'),
    'Pinned Spec Marker: SPEC_ALPHA_9981\n',
    'utf-8',
  );

  const db = new HubDatabase(dbPath);
  const gitMgr = new GitWorktreeManager(wtDir, async dir => dir === repoPath);
  const orchestrator = new ControlPlaneOrchestrator({
    db,
    gitMgr,
    agyBridgeScriptPath: path.resolve('resources/agy_bridge.py'),
  });

  const bindings = createDefaultRoleBindings('dry_run_sim');
  const switches = {
    ...DEFAULT_AUTOMATION_SWITCHES,
    requirePlanApproval: false,
    enableDeepseekAutoChore: true,
    enableAutoSopRouting: false,
    enableAutoFailover: true,
    autoMergeOnPass: true,
    runVerificationCommands: true,
    maxAgentCallsPerRun: 30,
  };

  try {
    // -------------------------------------------------------------------------
    // 1. Project Memory (AGENTS.md + persistent repo_memories + @pinnedFiles)
    // -------------------------------------------------------------------------
    const rulesAfterAdd = db.addRepoMemoryRule(
      repoPath,
      '严禁在生产路径出现除零或未捕获 Promise 拒绝',
      'audit_promoted',
    );
    assert.equal(rulesAfterAdd.length, 1);
    assert.equal(db.getRepoMemory(repoPath).length, 1);

    const listedFiles = listRepoFiles(repoPath, 'spec');
    assert.ok(listedFiles.includes('docs/spec.md'), 'listRepoFiles must find docs/spec.md');

    const memBlock = buildProjectMemoryPromptBlock(db, repoPath, repoPath, ['docs/spec.md']);
    assert.ok(memBlock.includes('## 项目专属规范与红线记忆'), 'Must render project memory header');
    assert.ok(memBlock.includes('Always validate numeric weights'), 'Must read AGENTS.md');
    assert.ok(memBlock.includes('严禁在生产路径出现除零'), 'Must include persisted repo_memories rule');
    assert.ok(memBlock.includes('SPEC_ALPHA_9981'), 'Must include @pinnedFiles content');

    // Run initial task with pinnedFiles & verify telemetry confirms memory + pinned injection
    const initialRun = await orchestrator.createAndStartRun({
      instruction: '实现核心任务打分模块与边界校验',
      repoPath,
      topology: 'scheme_a',
      roleBindings: bindings,
      switches,
      pinnedFiles: ['docs/spec.md'],
    });
    const mergedInitial = await waitForRunStatus(orchestrator, db, initialRun.id, ['completed_merged']);
    assert.ok(mergedInitial.mergedCommitSha, 'Initial run must merge cleanly');
    const initialEvents = db.listEvents(initialRun.id, 500);
    assert.ok(
      initialEvents.some((e) => e.content.includes('[已加载项目红线记忆]') && e.content.includes('[已注入@PinnedFiles]')),
      'Project memory & pinned files must be injected into live agent turns',
    );

    const rulesAfterRemove = db.removeRepoMemoryRule(repoPath, rulesAfterAdd[0].id);
    assert.equal(rulesAfterRemove.length, 0);
    console.log('[E2E] PASS: Project Memory (AGENTS.md + SQLite redlines + @pinnedFiles + listRepoFiles) verified');

    // -------------------------------------------------------------------------
    // 2. In-Thread Follow-Up on already-merged run -> Incremental Round 2 -> Merge
    // -------------------------------------------------------------------------
    const followUpStarted = await orchestrator.submitFollowUp(initialRun.id, {
      prompt: '补充 Follow-up 增量权重调节器 backend/followup.ts 并做好空输入防护',
      pinnedFiles: ['docs/spec.md'],
    });
    assert.equal(followUpStarted.rounds.length, 2, 'Follow-up must append incremental Round 2');
    assert.equal(followUpStarted.followUps?.length, 1);

    const mergedFollowUp = await waitForRunStatus(orchestrator, db, initialRun.id, ['completed_merged']);
    assert.ok(mergedFollowUp.mergedCommitSha, 'Follow-up Round 2 must merge cleanly');
    assert.ok(
      fs.existsSync(path.join(repoPath, 'backend', 'followup.ts')),
      'Merged main repo must contain backend/followup.ts from incremental Round 2',
    );
    console.log('[E2E] PASS: In-Thread Follow-Up on merged run -> incremental Round 2 -> merge verified');

    // -------------------------------------------------------------------------
    // 3. Safe Post-Merge git revert (`revertMergedRun`)
    // -------------------------------------------------------------------------
    const revertedRun = await orchestrator.revertMergedRun(initialRun.id);
    assert.equal(revertedRun.status, 'reverted');
    assert.ok(revertedRun.revertedCommitSha, 'revertedCommitSha must be persisted');
    assert.equal(
      fs.existsSync(path.join(repoPath, 'backend', 'followup.ts')),
      false,
      'Reverting Round 2 merge commit must cleanly remove backend/followup.ts from main repo',
    );
    console.log('[E2E] PASS: Safe post-merge git revert (status=reverted, file reverted) verified');

    // -------------------------------------------------------------------------
    // 4. Quota / 429 Auto-Failover Chain (`[SIM_PRIMARY_429]` -> fallback model)
    // -------------------------------------------------------------------------
    const failoverBindings = createDefaultRoleBindings('dry_run_sim');
    failoverBindings.planner = {
      ...failoverBindings.planner,
      fallbackModelSpecId: 'hydrogen',
      fallbackChannel: 'dry_run_sim',
    };
    failoverBindings.auto_chore = {
      ...failoverBindings.auto_chore,
      fallbackModelSpecId: 'deepseek-v4-pro',
      fallbackChannel: 'dry_run_sim',
    };
    failoverBindings.executor_lead = {
      ...failoverBindings.executor_lead,
      fallbackModelSpecId: 'hydrogen',
      fallbackChannel: 'dry_run_sim',
    };
    failoverBindings.backend_builder = {
      ...failoverBindings.backend_builder,
      fallbackModelSpecId: 'claude-sonnet-5-5',
      fallbackChannel: 'dry_run_sim',
    };
    failoverBindings.reviewer_arch = {
      ...failoverBindings.reviewer_arch,
      fallbackModelSpecId: 'claude-opus-5-5',
      fallbackChannel: 'dry_run_sim',
    };
    failoverBindings.auditor_algo_core = {
      ...failoverBindings.auditor_algo_core,
      fallbackModelSpecId: 'carbon',
      fallbackChannel: 'dry_run_sim',
    };
    failoverBindings.reviewer_claude = {
      ...failoverBindings.reviewer_claude,
      fallbackModelSpecId: 'claude-sonnet-5-5',
      fallbackChannel: 'dry_run_sim',
    };
    const failoverRun = await orchestrator.createAndStartRun({
      instruction: '[SIM_PRIMARY_429] 验证主模型触发 429 配额耗尽时自动故障转移至备选模型',
      repoPath: failoverRepo,
      topology: 'scheme_a',
      roleBindings: failoverBindings,
      switches: { ...switches, maxAgentCallsPerRun: 60 },
    });
    const quotaFailure = await waitForDeliveryFailure(db, failoverRun.id);
    assert.equal(quotaFailure.automatic, 'fallback');
    assert.equal(db.getFailurePolicy(failoverRepo), 'ask');
    assert.equal(db.listEvents(failoverRun.id, 500).some(event => event.title.includes('故障自动转移')), false);
    assert.throws(() => orchestrator.resolveDeliveryFailure('other', quotaFailure.id, 'auto', true));
    orchestrator.resolveDeliveryFailure(failoverRun.id, quotaFailure.id, 'auto', true);
    assert.throws(() => orchestrator.resolveDeliveryFailure(failoverRun.id, quotaFailure.id, 'auto', false));
    assert.equal(db.getFailurePolicy(failoverRepo), 'auto');
    const completedFailover = await waitForRunStatus(orchestrator, db, failoverRun.id, [
      'completed_merged',
    ]);
    assert.equal(completedFailover.status, 'completed_merged');
    const failoverEvents = db.listEvents(failoverRun.id, 500);
    const switchesUsed = failoverEvents.filter(event => event.title.includes('故障自动转移')).length;
    assert.ok((completedFailover.agentCallCount ?? 0) >= 2 * switchesUsed, 'Charge both attempts per switch');
    assert.ok(
      failoverEvents.some(
        (e) =>
          e.kind === 'warning' &&
          e.title.includes('故障自动转移') &&
          e.title.includes('Gemini 4 Hydrogen'),
      ),
      'Failover warning telemetry must record switch from primary to fallback model',
    );
    assert.ok(failoverEvents.some((event) => event.slotId === 'reviewer_claude' &&
      event.kind === 'warning' && event.title.includes('Claude Sonnet 5.5')));
    console.log('[E2E] PASS: Quota/429 automatic failover chain + warning telemetry verified');

    // -------------------------------------------------------------------------
    // 5. SOP Cron Scheduler (`SopScheduler.tickNow()`)
    // -------------------------------------------------------------------------
    db.saveConfig({
      defaultRoleBindings: bindings,
      defaultSwitches: {
        ...switches,
        enableAutoSopRouting: true,
      },
    });
    const nowIso = new Date().toISOString();
    const scheduledSop: SopPlaybook = {
      id: 'sop-cron-daily-check',
      version: 1,
      evolutionStage: 'captured',
      name: '定时巡检与报告生成 SOP',
      fingerprint: 'workflow:cron_check',
      keywords: ['巡检', '报告'],
      description: '周期性运行环境与产物健康巡检',
      authorizedForDeepseek: true,
      occurrenceCount: 1,
      ignoredByUser: false,
      slots: [],
      steps: [
        {
          id: 'step-1',
          title: '执行巡检脚本并生成产物清单',
          action: '运行常规检查并写入 output_manifest.json',
          isDestructive: false,
        },
      ],
      pitfallsAndGuards: [],
      stats: { successCount: 0, failCount: 0, savedFlagshipCalls: 0 },
      recentTraces: [],
      schedule: {
        enabled: true,
        intervalMinutes: 30,
        defaultInstruction: '执行定时健康巡检并输出产物清单',
      },
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    db.upsertSopPlaybook(scheduledSop);

    const scheduler = new SopScheduler({ db, orchestrator });
    const triggered = await scheduler.tickNow(new Date());
    assert.equal(triggered.length, 1, 'SopScheduler.tickNow() must dispatch due scheduled SOP');

    const sopAfterTick = db.getSopPlaybook(scheduledSop.id)!;
    assert.ok(sopAfterTick.schedule?.lastTriggeredAt, 'lastTriggeredAt must be recorded');
    assert.ok(sopAfterTick.schedule?.nextTriggerAt, 'nextTriggerAt must be computed');
    assert.ok(
      new Date(sopAfterTick.schedule!.nextTriggerAt!).getTime() >
        new Date(sopAfterTick.schedule!.lastTriggeredAt!).getTime(),
      'nextTriggerAt must be strictly after lastTriggeredAt',
    );

    const scheduledDone = await waitForRunStatus(orchestrator, db, triggered[0], ['completed_merged']);
    assert.equal(scheduledDone.executionMode, 'deepseek_sop');
    assert.equal(scheduledDone.matchedSopId, scheduledSop.id);
    console.log('[E2E] PASS: SOP Cron Scheduler tickNow() dispatch + timestamp persistence verified');
  } finally {
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function testSshSftpLoopbackAndSecretRef(): Promise<void> {
  assert.equal(
    resolveSecretRef('$HUB_SECRET_1', { HUB_SECRET_1: 'alpha-pass' }),
    'alpha-pass',
  );
  assert.equal(
    resolveSecretRef('${HUB_SECRET_2}', { HUB_SECRET_2: 'beta-pass' }),
    'beta-pass',
  );
  assert.equal(
    resolveSecretRef('HUB_SECRET_3', { HUB_SECRET_3: 'gamma-pass' }),
    'gamma-pass',
  );

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-e2e-ssh-'));
  const worktreeDir = path.join(tmpRoot, 'wt');
  fs.mkdirSync(worktreeDir, { recursive: true });

  const expectedPass = 'Loopback$SshSecret#2026';
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });

  const remoteFiles = new Map<string, Buffer>();
  const openHandles = new Map<string, { filename: string; chunks: Buffer[]; isWrite: boolean }>();
  let handleSeq = 1;

  const { Server, utils } = ssh2;
  const STATUS_CODE = utils.sftp.STATUS_CODE;
  const OPEN_MODE = utils.sftp.OPEN_MODE;

  const server = new Server({ hostKeys: [privateKey] }, (client) => {
    client.on('authentication', (ctx) => {
      if (
        ctx.method === 'password' &&
        ctx.username === 'deploy' &&
        ctx.password === expectedPass
      ) {
        ctx.accept();
      } else {
        ctx.reject(['password']);
      }
    });

    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();

        session.on('exec', (acceptExec, _rejectExec, info) => {
          const stream = acceptExec();
          stream.write(`REMOTE_OK:${info.command}\n`);
          stream.exit(0);
          stream.end();
        });

        session.on('sftp', (acceptSftp) => {
          const sftp = acceptSftp();

          sftp.on('OPEN', (reqid, filename, flags) => {
            const isWrite = Boolean(flags & (OPEN_MODE.WRITE | OPEN_MODE.CREAT | OPEN_MODE.TRUNC));
            if (!isWrite && !remoteFiles.has(filename)) {
              sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE);
              return;
            }
            const id = `h${handleSeq++}`;
            openHandles.set(id, {
              filename,
              chunks: [],
              isWrite,
            });
            sftp.handle(reqid, Buffer.from(id));
          });

          sftp.on('WRITE', (reqid, handle, offset, data) => {
            const id = handle.toString();
            const entry = openHandles.get(id);
            if (!entry) {
              sftp.status(reqid, STATUS_CODE.FAILURE);
              return;
            }
            const prev = remoteFiles.get(entry.filename) || Buffer.alloc(0);
            const needed = offset + data.length;
            const next = Buffer.alloc(Math.max(prev.length, needed));
            prev.copy(next, 0);
            data.copy(next, offset);
            remoteFiles.set(entry.filename, next);
            sftp.status(reqid, STATUS_CODE.OK);
          });

          const sendStat = (reqid: number, filename: string) => {
            const buf = remoteFiles.get(filename);
            if (!buf) {
              sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE);
              return;
            }
            const nowSec = Math.floor(Date.now() / 1000);
            sftp.attrs(reqid, {
              mode: 0o100644,
              uid: 1000,
              gid: 1000,
              size: buf.length,
              atime: nowSec,
              mtime: nowSec,
            });
          };

          sftp.on('STAT', sendStat);
          sftp.on('LSTAT', sendStat);
          sftp.on('FSTAT', (reqid, handle) => {
            const entry = openHandles.get(handle.toString());
            if (!entry) {
              sftp.status(reqid, STATUS_CODE.FAILURE);
              return;
            }
            sendStat(reqid, entry.filename);
          });

          sftp.on('READ', (reqid, handle, offset, length) => {
            const entry = openHandles.get(handle.toString());
            if (!entry) {
              sftp.status(reqid, STATUS_CODE.FAILURE);
              return;
            }
            const buf = remoteFiles.get(entry.filename) || Buffer.alloc(0);
            if (offset >= buf.length) {
              sftp.status(reqid, STATUS_CODE.EOF);
              return;
            }
            const slice = buf.subarray(offset, Math.min(buf.length, offset + length));
            sftp.data(reqid, slice);
          });

          sftp.on('CLOSE', (reqid, handle) => {
            openHandles.delete(handle.toString());
            sftp.status(reqid, STATUS_CODE.OK);
          });
        });
      });
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;

  try {
    const policy = {
      writable: true,
      allowShellCommands: true,
    };
    const extraEnv = { HUB_SECRET_1: expectedPass };

    // 1. ssh_exec using $HUB_SECRET_1
    const execRec = await executeSandboxTool(
      worktreeDir,
      policy,
      'ssh_exec',
      {
        host: '127.0.0.1',
        port,
        username: 'deploy',
        password: '$HUB_SECRET_1',
        command: 'uname -a && echo ok',
      },
      extraEnv,
    );
    assert.equal(execRec.isError, false, `ssh_exec failed: ${execRec.result}`);
    assert.ok(execRec.result.includes('REMOTE_OK:uname -a && echo ok'));

    // 2. sftp_upload
    const payloadContent = 'AI-Hub SFTP artifact payload v1\nline2=42\n';
    fs.writeFileSync(path.join(worktreeDir, 'upload.txt'), payloadContent, 'utf-8');
    const upRec = await executeSandboxTool(
      worktreeDir,
      policy,
      'sftp_upload',
      {
        host: '127.0.0.1',
        port,
        username: 'deploy',
        password: '${HUB_SECRET_1}',
        local_rel_path: 'upload.txt',
        remote_path: '/remote/upload.txt',
      },
      extraEnv,
    );
    assert.ok(!upRec.isError, `sftp_upload failed: ${upRec.result}`);
    assert.equal(remoteFiles.get('/remote/upload.txt')?.toString('utf-8'), payloadContent);

    // 3. sftp_download
    const downRec = await executeSandboxTool(
      worktreeDir,
      policy,
      'sftp_download',
      {
        host: '127.0.0.1',
        port,
        username: 'deploy',
        password: 'HUB_SECRET_1',
        remote_path: '/remote/upload.txt',
        local_rel_path: 'downloads/fetched.txt',
      },
      extraEnv,
    );
    assert.ok(!downRec.isError, `sftp_download failed: ${downRec.result}`);
    assert.equal(
      fs.readFileSync(path.join(worktreeDir, 'downloads', 'fetched.txt'), 'utf-8'),
      payloadContent,
    );

    // 4. Path traversal guard
    const badDownload = await executeSandboxTool(
      worktreeDir,
      policy,
      'sftp_download',
      {
        host: '127.0.0.1',
        port,
        username: 'deploy',
        password: '$HUB_SECRET_1',
        remote_path: '/remote/upload.txt',
        local_rel_path: '../escape.txt',
      },
      extraEnv,
    );
    assert.equal(badDownload.isError, true, 'Path traversal in sftp_download must be blocked');
    console.log('[E2E] PASS: Real ssh2.Server loopback ($HUB_SECRET_1 ssh_exec + sftp_upload + sftp_download)');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function testCrashRecoveryAndWorktreeCleaner(): Promise<void> {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-e2e-recovery-'));
  const repoPath = path.join(tmpRoot, 'repo');
  const dbPath = path.join(tmpRoot, 'state.sqlite');
  const wtDir = path.join(tmpRoot, 'worktrees');
  fs.mkdirSync(repoPath, { recursive: true });

  const db = new HubDatabase(dbPath);
  const gitMgr = new GitWorktreeManager(wtDir);
  const orchestrator = new ControlPlaneOrchestrator({
    db,
    gitMgr,
    agyBridgeScriptPath: path.resolve('resources/agy_bridge.py'),
  });

  try {
    const bindings = createDefaultRoleBindings('dry_run_sim');
    const switches = { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: true };

    // Create a completed run so we have a real git worktree to clean
    const completedRun = await orchestrator.createAndStartRun({
      instruction: '创建简单配置用于验证 worktree 自动清理',
      repoPath,
      topology: 'scheme_a',
      roleBindings: bindings,
      switches,
    });
    await waitForRunStatus(orchestrator, db, completedRun.id, ['completed_merged']);

    // Simulate two stuck runs left by sudden process crash
    const now = new Date().toISOString();
    const stuckRunId = 'stuck-run-crash-01';
    const stuckWt = path.join(wtDir, stuckRunId, 'integration');
    fs.mkdirSync(stuckWt, { recursive: true });
    fs.writeFileSync(path.join(stuckWt, 'wip.txt'), 'in-progress', 'utf-8');
    db.upsertRun({
      ...completedRun,
      id: stuckRunId,
      createdAt: now,
      updatedAt: now,
      worktreePath: stuckWt,
      status: 'executing_round',
      activeStageSlot: 'executor_lead',
      statusMessage: '正在执行 Round 1...',
    });

    const recovered = orchestrator.recoverInterruptedRunsOnStartup();
    assert.equal(recovered.recoveredCount, 1);
    assert.deepEqual(recovered.runIds, [stuckRunId]);

    const afterRecover = db.getRun(stuckRunId)!;
    assert.equal(afterRecover.status, 'paused');
    assert.equal(afterRecover.activeStageSlot, undefined);
    assert.equal(
      afterRecover.statusMessage,
      '上次客户端异常退出导致中断，已自动保护现场；点击继续或从检查点即可续跑',
    );
    const recoverEvents = db.listEvents(stuckRunId, 50);
    assert.ok(recoverEvents.some((e) => e.kind === 'warning' && e.content.includes('上次客户端异常退出')));

    // Add an orphan worktree folder belonging to a deleted run + ensure ops-workspace is preserved
    const orphanDir = path.join(wtDir, 'deleted-orphan-run');
    fs.mkdirSync(orphanDir, { recursive: true });
    fs.writeFileSync(path.join(orphanDir, 'blob.bin'), Buffer.alloc(4096, 7));
    const opsDir = gitMgr.getOpsWorkspacePath();
    fs.writeFileSync(path.join(opsDir, 'keep.txt'), 'keep-me', 'utf-8');

    const cleaned = await orchestrator.cleanupFinishedWorktrees();
    assert.equal(cleaned.removedCount, 1, 'Only the clean, completed worktree is owned by this run');
    assert.ok(cleaned.freedBytes > 0);
    assert.equal(fs.existsSync(path.join(wtDir, completedRun.id)), false);
    assert.equal(fs.statSync(path.join(orphanDir, 'blob.bin')).size, 4096);
    assert.equal(fs.existsSync(path.join(wtDir, stuckRunId)), true, 'Paused run worktree must be kept');
    assert.equal(fs.existsSync(path.join(opsDir, 'keep.txt')), true, 'ops-workspace must never be deleted');

    console.log('[E2E] PASS: recoverInterruptedRunsOnStartup() + cleanupFinishedWorktrees() verified');
  } finally {
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 });
  }
}

function testQqDesktopAutomationScriptHardening(): void {
  const desktop = buildQqDesktopPsScript({
    targetName: '我的手机', sendKey: 'enter', message: 'hi', filePaths: ["QQ test ' clip.png", 'clip.mp4', 'export.zip'],
  });
  const passive = buildQqPassiveReadPsScript('我的手机');
  for (const script of [desktop, passive]) {
    assert.match(script, /'@\r?\n\[void\]\[QqWin32\]::SetProcessDPIAware\(\)/);
    const dpiCall = script.indexOf('[void][QqWin32]::SetProcessDPIAware()');
    assert.ok(dpiCall < script.indexOf('::RootElement') && dpiCall < script.indexOf('.BoundingRectangle'));
    assert.match(script, /GetDpiForWindow\(\$Hwnd\)[\s\S]+return \(\$dpi \/ 96\.0\)[\s\S]+return 1\.0/);
    assert.match(script, /struct QqRect[\s\S]+GetWindowRect\(IntPtr hWnd, out QqRect lpRect\)/);
    assert.match(script, /DwmGetWindowAttribute\(\$Hwnd, 9, \[ref\]\$rect,[^\n]+\n[\s\S]+if \(-not \$hasVisibleBounds -and -not \[QqWin32\]::GetWindowRect/);
    assert.match(script, /SendMessageTimeout\(hwnd, 0x003D, UIntPtr\.Zero, new IntPtr\(-4\), 0x0002, 1000/);
    assert.match(script, /AccessibleObjectFromWindow\(hwnd, 0xFFFFFFFCu/);
    assert.match(script, /using System\.Reflection;[\s\S]+InvokeMember\("accChildCount"[\s\S]+InvokeMember\("accName"[\s\S]+Marshal\.ReleaseComObject\(accessible\)/);
    assert.match(script, /WakeWindow\(topHwnd\)[\s\S]+EnumChildWindows\(topHwnd[\s\S]+Chrome_RenderWidgetHostHWND[\s\S]+Chrome_RenderWidgetWin[\s\S]+WakeWindow\(child\)/);
    assert.match(script, /\$attempt -lt 4[\s\S]+Start-Sleep -Milliseconds 250[\s\S]+::WakeChromiumAccessibility\(\[IntPtr\]\$WinEl\.Current\.NativeWindowHandle\)[\s\S]+FindAll\(\[System\.Windows\.Automation\.TreeScope\]::Descendants[\s\S]+\$els\.Count -gt 20/);
  }

  assert.match(desktop, /extern bool IsZoomed\(IntPtr hWnd\)/);
  assert.match(desktop, /keybd_event\(0x12, 0, 0[\s\S]+keybd_event\(0x12, 0, 2/);
  assert.match(desktop, /if \(\[QqWin32\]::IsIconic\(\$Hwnd\)\) \{\s+\[void\]\[QqWin32\]::ShowWindowAsync\(\$Hwnd, 9\)[^\n]*\n\s+\} else \{\s+\[void\]\[QqWin32\]::ShowWindowAsync\(\$Hwnd, 5\)/);
  assert.match(desktop, /SetForegroundWindow\(\$Hwnd\)\s+Start-Sleep -Milliseconds 300/);
  assert.match(desktop, /Focus-QqWindow -Hwnd \$hwnd\s+\$bounds = Get-QqWindowBounds -Hwnd \$hwnd\s+\$dpiScale = Get-QqDpiScale -Hwnd \$hwnd/);
  assert.match(desktop, /Test-NameMatchesTarget -Name \$wName -Target \$target/);
  assert.match(desktop, /Test-NameMatchesTarget -Name \$fbName -Target \$target/);
  assert.doesNotMatch(desktop, /Set-Clipboard -Value \$target|SendWait\('\^a\{BACKSPACE\}'\)|SendWait\('\{DOWN\}'\)|\$search(?:X|Y|HasFocus|Bottom)/);

  const twoClicks = desktop.slice(desktop.indexOf('function Invoke-QqPhoneTwoClickNav'), desktop.indexOf('function Invoke-QqVisibleSessionNav'));
  assert.match(twoClicks, /Get-QqWindowBounds -Hwnd \$hwnd[\s\S]+手机\|设备\|传文件\|My\\s\*Phone[\s\S]+Invoke-PhysicalClick -X \$phoneX -Y \$phoneY\s+Start-Sleep -Milliseconds 420/);
  assert.match(twoClicks, /::Edit\) \{ continue \}[\s\S]+Test-NameMatchesTarget[\s\S]+Invoke-PhysicalClick -X \$popupX -Y \$popupY\s+Start-Sleep -Milliseconds 450/);
  assert.equal([...twoClicks.matchAll(/Invoke-PhysicalClick -X/g)].length, 2);
  const calibration = {
    phoneIconDx: 31, phoneIconDy: 70, popupItemDx: 133, popupItemDy: 84, inputDy: 110,
    sendBtnDxFromRight: 94, sendBtnDyFromBottom: 33,
  };
  for (const [name, value] of Object.entries(calibration)) {
    assert.ok(desktop.includes('$' + name + ' = ' + value + '\n'), name);
    assert.ok(desktop.includes('[Math]::Round($' + name + ' * $dpiScale)'), name);
  }
  const sendButton = desktop.slice(desktop.indexOf('function Invoke-QqClickSendButton'), desktop.indexOf('# Window-relative'));
  assert.match(sendButton, /::Button -or\s+\$current\.Name -ne '发送'[\s\S]+\$r\.Left \+ \$r\.Width \* 0\.35[\s\S]+Invoke-PhysicalClick -X \$sendX -Y \$sendY/);

  assert.match(desktop, /::GetForegroundWindow\(\) -ne \$hwnd[\s\S]+QQ_TARGET_NOT_VERIFIED'\s+exit 3/);
  const paste = desktop.slice(desktop.indexOf('$savedClipboardText = $null'));
  assert.match(paste, /Get-Clipboard -Raw[\s\S]+\$clipboardTouched = \$false[\s\S]+try \{/);
  assert.deepEqual(
    [...paste.matchAll(/\$clipboardTouched = \$true\s+(Set-Clipboard [^\r\n]+)/g)].map((match) => match[1]),
    ['Set-Clipboard -Value $message', 'Set-Clipboard -LiteralPath $f'],
  );
  assert.equal([...paste.matchAll(/SendWait\('\^v'\)[\s\S]+?Invoke-QqClickSendButton/g)].length, 2);
  assert.match(paste, /} finally \{\s+if \(\$clipboardTouched -and -not \[string\]::IsNullOrEmpty\(\$savedClipboardText\)\) \{\s+Start-Sleep -Milliseconds 250\s+try \{ Set-Clipboard -Value \$savedClipboardText/);

  assert.doesNotMatch(passive, /SetForegroundWindow|ShowWindowAsync|SetCursorPos|Set-Clipboard|SendKeys|mouse_event|keybd_event/);
  assert.match(passive, /\$isMainWindow = \$name -eq 'QQ'[\s\S]+Test-NameMatchesTarget -Name \$name -Target \$target/);
  assert.match(passive, /Get-QqRightHeaderState -Descendants \$descendants[\s\S]+\$headerState -eq 'match' -and \$type -in \$chatTypes/);
  assert.match(passive, /\$node\.IsOffscreen -or \$type -eq \$control::Edit[\s\S]+\$r\.Bottom -lt \(\$winRect\.Bottom - 135 \* \$dpiScale\)/);
  assert.match(passive, /TryGetCurrentPattern\(\[System\.Windows\.Automation\.ValuePattern\]::Pattern[\s\S]+\$vp\.Current\.Value/);
  assert.match(passive, /ConvertTo-Json -InputObject \$snapshot -Compress -Depth 4/);
  assert.equal(buildQqPassiveReadPsScript(), passive);
  const customTarget = "QA's [手机]";
  assert.ok(buildQqPassiveReadPsScript(customTarget).includes("FromBase64String('" + Buffer.from(customTarget, 'utf8').toString('base64') + "')"));
  const relaunch = buildQqRelaunchAccessiblePsScript();
  assert.match(relaunch, /\.CloseMainWindow\(\)[\s\S]+\.AddSeconds\(4\)[\s\S]+Stop-Process -Id \$p\.Id -Force[\s\S]+Start-Process -FilePath \$qqExePath -ArgumentList '--force-renderer-accessibility'/);

  if (process.platform !== 'win32') return;
  const verifyScript = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$script = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($script, [ref]$tokens, [ref]$errors)
if ($errors.Count -ne 0) { throw ($errors | ForEach-Object { $_.ToString() } | Out-String) }
if ($script -match "Start-Process -FilePath .+force-renderer-accessibility") {
  Write-Output 'PARSE_ERRORS=0'
  exit 0
}

# Compile the actual embedded C# without invoking native input or changing the clipboard.
$addType = $ast.Find({
  param($node)
  $node -is [System.Management.Automation.Language.CommandAst] -and
    $node.GetCommandName() -eq 'Add-Type' -and $node.Extent.Text.StartsWith('Add-Type -TypeDefinition')
}, $true)
& ([ScriptBlock]::Create($addType.Extent.Text))
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
if ([Runtime.InteropServices.Marshal]::SizeOf((New-Object QqRect)) -ne 16) { throw 'Unexpected Win32 RECT size' }

$getLines = $ast.Find({
  param($node)
  $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Get-QqCommandLines'
}, $true)
if ($null -ne $getLines) {
  . ([ScriptBlock]::Create($getLines.Extent.Text))
  $getChat = $ast.Find({
    param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Get-QqOrderedChatCommands'
  }, $true)
  . ([ScriptBlock]::Create($getChat.Extent.Text))
  $fake = [pscustomobject]@{}
  Add-Member -InputObject $fake -MemberType ScriptMethod -Name TryGetCurrentPattern -Value {
    param($pattern, [ref]$provider)
    $provider.Value = @{ Current = @{ Value = "/status$([char]10) #pause" } }
    return $true
  }
  $lines = @(Get-QqCommandLines -Item $fake -Name ("  /status{0}普通文本{0}/status" -f [char]10))
  if (($lines -join '|') -cne '/status|#pause') { throw "Unexpected UIA name/value lines: $lines" }

  $bubbles = @(
    [pscustomobject]@{ Line = '/status'; Left = 300; Right = 500; Top = 140; Bottom = 180; Area = 8000; Priority = 1 },
    [pscustomobject]@{ Line = '/status'; Left = 320; Right = 450; Top = 145; Bottom = 160; Area = 1950; Priority = 0 },
    [pscustomobject]@{ Line = '/status'; Left = 360; Right = 500; Top = 210; Bottom = 230; Area = 2800; Priority = 0 },
    [pscustomobject]@{ Line = '#pause'; Left = 315; Right = 360; Top = 210; Bottom = 230; Area = 900; Priority = 0 }
  )
  $ordered = @(Get-QqOrderedChatCommands -Candidates $bubbles)
  if (($ordered -join '|') -cne '/status|#pause|/status') { throw "Unexpected UIA bubble order/counts: $ordered" }
  Write-Output 'UIA_BUBBLE_CASES_PASSED'
}

foreach ($functionName in @('Test-NameMatchesTarget', 'Get-QqRightHeaderState', 'Test-QqChatHeader')) {
  $definition = $ast.Find({
    param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $functionName
  }, $true)
  if ($null -eq $definition) { throw "Missing function $functionName" }
  . ([ScriptBlock]::Create($definition.Extent.Text))
}

foreach ($name in @('我的手机', '我的Android手机', '我的 Android 手机', '我的iPhone', '我的 iPhone',
                    '我的iPhone手机', '我的iPad', '我的Harmony手机', '我的鸿蒙手机')) {
  if (-not (Test-NameMatchesTarget $name '我的手机')) { throw "Expected phone name match: $name" }
}
foreach ($name in @('张三', '文件传输助手', '产品群', '工作手机群', '', '  ')) {
  if (Test-NameMatchesTarget $name '我的手机') { throw "Unexpected phone name match: $name" }
}
if (-not (Test-NameMatchesTarget "QA's [手机] - QQ" "qa's [手机]")) { throw 'Custom name must match literally and case insensitively' }
if (Test-NameMatchesTarget '我的iPhone' '我的 Android 手机') { throw 'Aliases only apply to the default target' }
if (Test-NameMatchesTarget '我的手机' ' ') { throw 'Blank targets must not match' }

function Assert-Header {
  param([string]$Expected, $Items, [string]$Target = '我的手机')
  $state = Get-QqRightHeaderState -Descendants $Items -Bounds $winRect -DpiScale $scale -Target $Target
  if ($state -ne $Expected) { throw "Expected state $Expected, got $state at DPI scale $scale" }
  $isMatch = Test-QqChatHeader $Items $winRect $scale $Target
  if ($isMatch -ne ($Expected -eq 'match')) { throw "Passive header check diverges at DPI scale $scale" }
}
function Get-QqDescendants { return ,@($header) }
$winRect = [System.Windows.Rect]::new(100, 200, 1400, 800)
$control = [System.Windows.Automation.ControlType]
foreach ($scale in @(1.0, 1.25, 1.5, 2.0)) {
  $header = [pscustomobject]@{ Current = [pscustomobject]@{
    Name = '我的Android手机'
    IsOffscreen = $false
    ControlType = $control::Text
    BoundingRectangle = [System.Windows.Rect]::new(100 + 270 * $scale, 200 + 100 * $scale, 120, 24)
  } }
  Assert-Header -Expected 'unknown' -Items @()
  Assert-Header -Expected 'match' -Items @($header)
  if ((Get-QqRightHeaderState -Bounds $winRect -DpiScale $scale -Target '我的手机') -ne 'match') {
    throw "Default header scan did not use Get-QqDescendants at DPI scale $scale"
  }

  $header.Current.ControlType = $control::Edit
  Assert-Header 'unknown' @($header)
  $header.Current.ControlType = $control::Text
  $header.Current.IsOffscreen = $true
  Assert-Header 'unknown' @($header)
  $header.Current.IsOffscreen = $false

  $header.Current.BoundingRectangle = [System.Windows.Rect]::new(99 + 270 * $scale, 200 + 100 * $scale, 120, 24)
  Assert-Header 'unknown' @($header)
  $header.Current.BoundingRectangle = [System.Windows.Rect]::new(100 + 270 * $scale, 201 + 100 * $scale, 120, 24)
  Assert-Header 'unknown' @($header)

  $header.Current.BoundingRectangle = [System.Windows.Rect]::new(100 + 620 * $scale, 200 + 32 * $scale, 120, 24)
  $header.Current.Name = '产品群'
  Assert-Header 'mismatch' @($header)
  Assert-Header 'match' @($header) '产品群'
  $otherTitle = [pscustomobject]@{ Current = $header.Current.PSObject.Copy() }
  foreach ($name in @('QQ', '最小化', '最大化', '还原', '关闭', '置顶', '更多', '聊天记录',
                    '语音通话', '视频通话', '发起群聊', '分享屏幕', '搜索', '窗口置顶', '设置', '  ')) {
    $header.Current.Name = $name
    Assert-Header 'unknown' @($header)
  }

  $header.Current.Name = '导入手机相册（我的设备）'
  Assert-Header 'unknown' @($header) '自定义会话'
  Assert-Header 'match' @($otherTitle, $header)
  $header.Current.ControlType = $control::Button
  $header.Current.BoundingRectangle = [System.Windows.Rect]::new(100 + 640 * $scale, 200 + 32 * $scale, 120, 24)
  Assert-Header 'match' @($header)
  $header.Current.ControlType = $control::Text
  $header.Current.Name = '产品群'
  Assert-Header 'unknown' @($header)
  $header.Current.BoundingRectangle = [System.Windows.Rect]::new(100 + 270 * $scale, 199 + 32 * $scale, 120, 24)
  Assert-Header 'unknown' @($header)
}

$navGate = $ast.Find({
  param($node)
  $node -is [System.Management.Automation.Language.IfStatementAst] -and
    $node.Clauses[0].Item1.Extent.Text -eq '-not $isDirectTarget'
}, $true)
if ($null -ne $navGate) {
  # Replay the actual gate with synthetic states and a catchable stand-in for exit.
  $abort = "Write-Output 'QQ_TARGET_NOT_VERIFIED'\s+exit 3"
  if ($navGate.Extent.Text -notmatch $abort) { throw 'Missing navigation failure exit 3' }
  $gate = [ScriptBlock]::Create(($navGate.Extent.Text -replace $abort, "throw 'QQ_TARGET_NOT_VERIFIED'"))
  function Get-QqRightHeaderState { return $states.Dequeue() }
  function Get-QqWindowBounds { return $winRect }
  function Invoke-QqPhoneTwoClickNav { $navCalls.Count++ }
  function Assert-PhoneNav {
    param($InputStates, [int]$ExpectedClicks, [bool]$HasError = $false, [bool]$isDirectTarget = $false)
    $states = [System.Collections.Generic.Queue[string]]::new()
    foreach ($state in $InputStates) { $states.Enqueue($state) }
    $navCalls = @{ Count = 0 }
    $isPhoneTarget = $true
    $aborted = $false
    try { & $gate } catch {
      if ($_.Exception.Message -ne 'QQ_TARGET_NOT_VERIFIED') { throw }
      $aborted = $true
    }
    if ($aborted -ne $HasError -or $navCalls.Count -ne $ExpectedClicks -or $states.Count -ne 0) {
      throw "Unexpected navigation clicks/abort for ($InputStates)"
    }
  }
  Assert-PhoneNav @() 0 $false $true
  Assert-PhoneNav @('match') 0
  Assert-PhoneNav @('unknown', 'unknown') 1
  Assert-PhoneNav @('mismatch', 'match') 1
  Assert-PhoneNav @('unknown', 'mismatch', 'unknown') 2
  Assert-PhoneNav @('unknown', 'mismatch', 'mismatch') 2 $true
  Write-Output 'PHONE_NAV_CASES_PASSED'
}
Write-Output 'PARSE_ERRORS=0 CS_COMPILED NAME_AND_HEADER_CASES_PASSED'
`;
  // Windows PowerShell compiles the embedded C# and replays the UIA cases in a fresh process.
  for (const [label, script] of [['desktop', desktop], ['passive', passive], ['relaunch', relaunch]]) {
    const { status, stderr, stdout, error } = spawnSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(verifyScript, 'utf16le').toString('base64'),
    ], { encoding: 'utf8', input: Buffer.from(script, 'utf8').toString('base64'), windowsHide: true, timeout: 90_000 });
    assert.ifError(error);
    assert.equal(status, 0, `${label} PowerShell validation failed: ${stderr || stdout}`);
    assert.deepEqual(stdout.trim().split(/\r?\n/), label === 'relaunch' ? ['PARSE_ERRORS=0'] : [
      ...(label === 'desktop' ? ['PHONE_NAV_CASES_PASSED'] : []),
      ...(label === 'passive' ? ['UIA_BUBBLE_CASES_PASSED'] : []),
      'PARSE_ERRORS=0 CS_COMPILED NAME_AND_HEADER_CASES_PASSED',
    ]);
    console.log(`[E2E] PASS: QQ ${label} ${stdout.trim().replace(/\r?\n/g, ' ')}`);
  }
}

async function testQqBridgeOneBotAndSandboxTool(): Promise<void> {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-e2e-qq-'));
  const wtDir = path.join(tmpRoot, 'wt');
  fs.mkdirSync(wtDir, { recursive: true });

  const imgFile = path.join(wtDir, 'chart.png');
  const vidFile = path.join(wtDir, 'demo.mp4');
  const zipFile = path.join(wtDir, 'artifacts.zip');
  fs.writeFileSync(imgFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(vidFile, Buffer.from('fake-mp4-bytes'));
  fs.writeFileSync(zipFile, Buffer.from('PK\x03\x04fake-zip'));

  const received: Array<{ path: string; auth?: string; body: Record<string, unknown> }> = [];
  let onebotReceipt = { status: 'ok', retcode: 0, wording: '' };
  const mockServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c.toString();
    });
    req.on('end', () => {
      received.push({
        path: req.url || '',
        auth: req.headers.authorization,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(onebotReceipt));
    });
  });

  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
  const port = (mockServer.address() as AddressInfo).port;

  try {
    const onebotSettings: NotificationSettings = {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      enabled: true,
      channel: 'qq_onebot',
      onebotHttpUrl: `http://127.0.0.1:${port}`,
      onebotAccessToken: 'secret-ob-token',
      onebotTargetQq: '123456789',
    };

    // 1. Direct qqBridge multi-media call (text + png + mp4 + zip)
    const directRes = await sendToPhoneOrChannel({
      settings: onebotSettings,
      message: '实验完成，附上曲线图、演示视频与打包产物',
      filePaths: [imgFile, vidFile, zipFile],
    });
    assert.equal(directRes.ok, true, `OneBot send failed: ${directRes.reason}`);
    assert.equal(directRes.sentFiles.length, 3);
    assert.equal(received.length, 2, 'Expected 1 /send_private_msg + 1 /upload_private_file');

    const msgReq = received.find((r) => r.path === '/send_private_msg')!;
    assert.equal(msgReq.auth, 'Bearer secret-ob-token');
    assert.equal(msgReq.body.user_id, 123456789);
    const segs = msgReq.body.message as Array<{ type: string; data: Record<string, string> }>;
    assert.equal(segs.length, 3);
    assert.equal(segs[0].type, 'text');
    assert.equal(segs[1].type, 'image');
    assert.ok(segs[1].data.file.startsWith('file:///'));
    assert.equal(segs[2].type, 'video');
    assert.ok(segs[2].data.file.startsWith('file:///'));

    const fileReq = received.find((r) => r.path === '/upload_private_file')!;
    assert.equal(fileReq.body.user_id, 123456789);
    assert.equal(fileReq.body.name, 'artifacts.zip');
    assert.equal(fileReq.body.file, path.resolve(zipFile));

    // 2. Sandbox agent tool `qq_send_to_phone`
    received.length = 0;
    const toolRec = await executeSandboxTool(
      wtDir,
      {
        writable: true,
        allowShellCommands: true,
        notificationSettings: onebotSettings,
      },
      'qq_send_to_phone',
      {
        message: 'Agent 主动发送测试产物到手机',
        file_paths: ['chart.png', 'artifacts.zip'],
      },
    );
    assert.ok(!toolRec.isError, `qq_send_to_phone failed: ${toolRec.result}`);
    assert.equal(received.length, 2);
    assert.ok(received.some((r) => r.path === '/send_private_msg'));
    assert.ok(received.some((r) => r.path === '/upload_private_file'));
    const commandReply = '/status\n  #merge\n正常行';
    const formatted = formatRemoteCommandReply(commandReply);
    assert.equal(formatted, '【Trio】\n· /status\n  · #merge\n正常行');
    assert.doesNotMatch(formatted, /^\s*[/#]/m);
    assert.equal(formatRemoteCommandReply('\r\n  '), '【Trio】');
    assert.equal(formatRemoteCommandReply(' \r\n' + formatted + '\n '), formatted);
    assert.doesNotMatch(formatRemoteCommandReply('【Trio】\r\n\t/status\r #merge\u2028 /pause'), /^\s*[/#]/m);
    received.length = 0;
    assert.equal((await sendRemoteCommandReply(onebotSettings, commandReply)).ok, true);
    assert.deepEqual(received[0]?.body.message, [{ type: 'text', data: { text: formatted } }]);
    onebotReceipt = { status: 'failed', retcode: 100, wording: '模拟 OneBot 拒绝发送' };
    const failedReply = await sendRemoteCommandReply(onebotSettings, commandReply);
    assert.equal(failedReply.ok, false);
    assert.equal(failedReply.reason, onebotReceipt.wording);
    console.log('[E2E] PASS: qqBridge OneBot multi-media routing + qq_send_to_phone sandbox tool verified');
  } finally {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function testMcpStdioAndPrBundleExport(): Promise<void> {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-e2e-mcp-pr-'));
  const repoPath = path.join(tmpRoot, 'repo');
  const dbPath = path.join(tmpRoot, 'state.sqlite');
  const wtDir = path.join(tmpRoot, 'worktrees');
  fs.mkdirSync(repoPath, { recursive: true });

  // 1. Mock Stdio MCP server (JSON-RPC 2.0)
  const mcpServerScript = path.join(tmpRoot, 'mock-mcp-server.mjs');
  fs.writeFileSync(
    mcpServerScript,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-mcp', version: '1.0.0' },
      },
    }) + '\\n');
  } else if (req.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        tools: [{
          name: 'add_numbers',
          description: 'Add two integers together',
          inputSchema: {
            type: 'object',
            properties: { a: { type: 'number' }, b: { type: 'number' } },
            required: ['a', 'b'],
          },
        }],
      },
    }) + '\\n');
  } else if (req.method === 'tools/call') {
    const a = Number(req.params?.arguments?.a ?? 0);
    const b = Number(req.params?.arguments?.b ?? 0);
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        content: [{ type: 'text', text: String(a + b) }],
      },
    }) + '\\n');
  }
});
`.trim(),
    'utf-8',
  );

  const mgr = new McpClientManager();
  const db = new HubDatabase(dbPath);
  const gitMgr = new GitWorktreeManager(wtDir);
  const orchestrator = new ControlPlaneOrchestrator({
    db,
    gitMgr,
    agyBridgeScriptPath: path.resolve('resources/agy_bridge.py'),
  });

  try {
    const servers: McpServerConfig[] = [
      {
        id: 'calc_srv',
        name: 'Local Calc MCP',
        enabled: true,
        transport: 'stdio',
        command: process.execPath,
        args: [mcpServerScript],
      },
    ];

    const listed = await mgr.listAllTools(servers);
    assert.equal(listed.statuses.length, 1);
    assert.equal(listed.statuses[0].connected, true, `MCP connect failed: ${listed.statuses[0].error}`);
    assert.equal(listed.tools.length, 1);
    assert.equal(listed.tools[0].qualifiedName, 'mcp__calc_srv__add_numbers');

    const callRes = await mgr.callTool(servers, 'mcp__calc_srv__add_numbers', { a: 19, b: 23 });
    assert.equal(callRes.isError, false);
    assert.equal(callRes.result.trim(), '42');
    console.log('[E2E] PASS: Stdio MCP server handshake (tools/list + tools/call) verified');

    // 2. 1-Click PR / Audit Bundle export
    const bindings = createDefaultRoleBindings('dry_run_sim');
    const switches = { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, autoMergeOnPass: false };
    const run = await orchestrator.createAndStartRun({
      instruction: '实现订单限流与监控模块用于 PR 审计报告导出验证',
      repoPath,
      topology: 'scheme_a',
      roleBindings: bindings,
      switches,
    });
    const ready = await waitForRunStatus(orchestrator, db, run.id, ['ready_to_merge']);
    const bundle = await orchestrator.exportPrBundle(ready.id);

    assert.equal(bundle.pushed, false, 'Local repo without origin remote must not push');
    assert.ok(bundle.prTitle.includes('[AI-Hub]'));
    assert.ok(bundle.prMarkdown.includes('## 2. Carbon Architecture Summary'));
    assert.ok(bundle.prMarkdown.includes('## 3. Per-Round Cross-Review Table'));
    assert.ok(bundle.prMarkdown.includes('Claude Engineering & Security'));
    assert.ok(bundle.prMarkdown.includes('## 4. Final Holistic Audit'));
    assert.ok(fs.existsSync(bundle.reportFilePath), 'pr-audit-report.md must exist on disk');
    assert.ok(fs.existsSync(bundle.patchFilePath), 'changes.patch must exist on disk');
    assert.ok(fs.readFileSync(bundle.patchFilePath, 'utf-8').length > 0, 'Unified patch must be non-empty');
    console.log('[E2E] PASS: exportPrBundle() Markdown report + unified .patch bundle verified');
  } finally {
    mgr.closeAll();
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function testStageConfigAndPresets(): Promise<void> {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-e2e-stages-'));
  const expressRepo = path.join(tmpRoot, 'repo-express');
  const fullRepo = path.join(tmpRoot, 'repo-full');
  const fastRepo = path.join(tmpRoot, 'repo-fast');
  const standardRepo = path.join(tmpRoot, 'repo-standard');
  const planOnlyRepo = path.join(tmpRoot, 'repo-plan-only');
  const dbPath = path.join(tmpRoot, 'state-stages.sqlite');
  const wtDir = path.join(tmpRoot, 'worktrees-stages');

  for (const r of [expressRepo, fullRepo, fastRepo, standardRepo, planOnlyRepo]) {
    fs.mkdirSync(r, { recursive: true });
  }

  const db = new HubDatabase(dbPath);
  const gitMgr = new GitWorktreeManager(wtDir);
  const orchestrator = new ControlPlaneOrchestrator({
    db,
    gitMgr,
    agyBridgeScriptPath: path.resolve('resources/agy_bridge.py'),
  });

  const bindings = createDefaultRoleBindings('dry_run_sim');
  const baseSwitches = {
    ...DEFAULT_AUTOMATION_SWITCHES,
    requirePlanApproval: true,
    enableAutoSopRouting: false,
    autoMergeOnPass: false,
    runVerificationCommands: true,
    maxAgentCallsPerRun: 24,
  };

  try {
    assert.equal(db.getConfig().defaultTopology, 'scheme_a');
    // -------------------------------------------------------------------------
    // 1. Express 1-Stage Session (`express_direct`) + Follow-Up + Per-Session Isolation
    // -------------------------------------------------------------------------
    const expressCreated = await orchestrator.createAndStartRun({
      instruction: '极速直出：实现 frontend/direct.ts 优先级汇总工具',
      repoPath: expressRepo,
      topology: 'scheme_a',
      roleBindings: bindings,
      switches: baseSwitches,
      stageConfig: STAGE_PRESETS.express_direct.config,
    });

    const expressReady = await waitForRunStatus(orchestrator, db, expressCreated.id, [
      'ready_to_merge',
    ]);
    assert.equal(expressReady.stageConfig.presetId, 'express_direct');
    assert.equal(
      expressReady.agentCallCount,
      1,
      `express_direct must run in exactly 1 agent call, got ${expressReady.agentCallCount}`,
    );
    assert.equal(expressReady.callsBySlot?.executor_lead, 1, 'Only executor_lead (Neon) should run');
    assert.equal(expressReady.callsBySlot?.planner, undefined, 'Stage 1 planner must be skipped');
    assert.equal(expressReady.callsBySlot?.auto_chore, undefined, 'No DeepSeek tool call without delegation');
    assert.equal(expressReady.callsBySlot?.backend_builder, undefined, 'Astra must be skipped in lead_only');
    assert.equal(expressReady.callsBySlot?.reviewer_arch, undefined, 'Stage 3A Carbon review must be skipped');
    assert.equal(expressReady.callsBySlot?.auditor_algo_core, undefined, 'Stage 3B & 4 Astra must be skipped');
    assert.equal(expressReady.rounds.length, 1);
    assert.equal(expressReady.rounds[0].crossReviews.length, 0, 'Stage 3 crossReviews must be empty');
    assert.equal(expressReady.finalAudit, undefined, 'Stage 4 finalAudit must be skipped');
    assert.ok(expressReady.finalDiffPatch && expressReady.finalDiffPatch.includes('frontend/direct.ts'));

    const expressMerged = await orchestrator.mergeRunToMainRepo(expressReady.id);
    assert.equal(expressMerged.status, 'completed_merged');
    assert.ok(
      fs.existsSync(path.join(expressRepo, 'frontend', 'direct.ts')),
      'frontend/direct.ts must be merged into expressRepo',
    );

    // Follow-Up in the express_direct session must ALSO run in exactly 1 call!
    await orchestrator.submitFollowUp(expressMerged.id, {
      prompt: '补充 Follow-up 增量聚合函数 frontend/direct-followup.ts',
    });
    const expressFollowUpReady = await waitForRunStatus(orchestrator, db, expressMerged.id, [
      'ready_to_merge',
    ]);
    assert.equal(
      expressFollowUpReady.agentCallCount,
      2,
      `Follow-up in express_direct must add exactly 1 call (total 2), got ${expressFollowUpReady.agentCallCount}`,
    );
    assert.equal(expressFollowUpReady.callsBySlot?.executor_lead, 2);
    assert.equal(expressFollowUpReady.rounds.length, 2);
    assert.equal(expressFollowUpReady.rounds[1].crossReviews.length, 0);
    await orchestrator.mergeRunToMainRepo(expressFollowUpReady.id);
    assert.ok(
      fs.existsSync(path.join(expressRepo, 'frontend', 'direct-followup.ts')),
      'Follow-up file frontend/direct-followup.ts must be merged cleanly',
    );

    // Create a second `full_rigor` session in the SAME DB and verify complete per-session isolation!
    const fullCreated = await orchestrator.createAndStartRun({
      instruction: '全流程严审：实现带边界防护的全栈任务模块',
      repoPath: fullRepo,
      topology: 'scheme_a',
      roleBindings: bindings,
      switches: baseSwitches,
      stageConfig: STAGE_PRESETS.full_rigor.config,
    });
    const fullWaitingPlan = await waitForRunStatus(orchestrator, db, fullCreated.id, [
      'waiting_plan_approval',
    ]);
    assert.equal(fullWaitingPlan.stageConfig.presetId, 'full_rigor');
    assert.equal(fullWaitingPlan.stageConfig.enablePlanAudit, true);
    assert.equal(fullWaitingPlan.stageConfig.enableAutoChore, false);
    assert.equal(fullWaitingPlan.planConsensusPassed, true);
    assert.equal(fullWaitingPlan.planAuditHistory?.length, 1);
    await orchestrator.approvePlanAndContinue(fullCreated.id);
    const fullReady = await waitForRunStatus(orchestrator, db, fullCreated.id, ['ready_to_merge']);
    assert.ok((fullReady.agentCallCount ?? 0) >= 8, 'full_rigor session must run full multi-stage pipeline');
    assert.ok(fullReady.finalAudit?.passed, 'full_rigor session must execute Stage 4 Astra final audit');
    assert.equal(
      db.getRun(expressCreated.id)?.stageConfig.presetId,
      'express_direct',
      'Creating a full_rigor session must NOT alter the express_direct session persisted stageConfig',
    );
    // Mutating express session stages via updateRunStageConfig must NOT affect full_rigor session
    const updatedExpress = orchestrator.updateRunStageConfig(expressCreated.id, {
      enableAlgoReview: true,
    });
    assert.equal(updatedExpress.stageConfig.presetId, 'fast_single');
    assert.equal(db.getRun(fullCreated.id)?.stageConfig.presetId, 'full_rigor');

    // Guardrail: cannot disable the last remaining enabled stage
    const stillExpress = orchestrator.updateRunStageConfig(expressCreated.id, {
      presetId: 'express_direct',
    });
    assert.equal(stillExpress.stageConfig.presetId, 'express_direct');
    const guarded = orchestrator.updateRunStageConfig(expressCreated.id, {
      enableMainExecution: false,
    });
    assert.equal(
      guarded.stageConfig.enableMainExecution,
      true,
      'updateRunStageConfig must keep at least 1 stage enabled',
    );
    console.log(
      '[E2E] PASS: Express 1-stage session (1 call + 1-call Follow-Up) & per-session isolation vs full_rigor verified',
    );

    // -------------------------------------------------------------------------
    // 2. Fast Single-Reviewer Session (`fast_single`)
    // -------------------------------------------------------------------------
    const fastCreated = await orchestrator.createAndStartRun({
      instruction: '轻量快跑：单模型 Neon 直出 + Astra 核心算法单盲审',
      repoPath: fastRepo,
      topology: 'scheme_a',
      roleBindings: bindings,
      switches: baseSwitches,
      stageConfig: STAGE_PRESETS.fast_single.config,
    });
    const fastReady = await waitForRunStatus(orchestrator, db, fastCreated.id, ['ready_to_merge']);
    assert.equal(fastReady.stageConfig.presetId, 'fast_single');
    assert.equal(fastReady.agentCallCount, 2, 'fast_single must take exactly 2 calls (Neon + Astra)');
    assert.equal(fastReady.callsBySlot?.executor_lead, 1);
    assert.equal(fastReady.callsBySlot?.auditor_algo_core, 1);
    assert.equal(fastReady.callsBySlot?.planner, undefined);
    assert.equal(fastReady.callsBySlot?.reviewer_arch, undefined, 'Carbon arch review must NOT be invoked');
    assert.equal(fastReady.rounds[0].crossReviews.length, 1);
    assert.equal(fastReady.rounds[0].crossReviews[0].gatePassed, true);
    assert.equal(fastReady.rounds[0].crossReviews[0].carbonReport.approved, true);
    assert.ok(
      fastReady.rounds[0].crossReviews[0].carbonReport.summary.includes('跳过'),
      'Skipped Carbon reviewer report must carry skipped summary stub',
    );
    assert.equal(fastReady.rounds[0].crossReviews[0].astraReport.approved, true);
    assert.equal(fastReady.rounds[0].crossReviews[0].claudeReport?.skipped, true);
    assert.equal(fastReady.callsBySlot?.reviewer_claude, undefined);
    assert.equal(fastReady.finalAudit, undefined, 'fast_single must skip Stage 4 final audit');
    console.log('[E2E] PASS: Fast single-reviewer session (fast_single: 1 Neon + 1 Astra, stubbed Carbon) verified');

    // -------------------------------------------------------------------------
    // 3. Standard Dev: planning + round reviews, without Stage 1B or final audit
    const standardCreated = await orchestrator.createAndStartRun({
      instruction: '标准研发：实现全栈任务模块',
      repoPath: standardRepo,
      topology: 'scheme_a',
      roleBindings: bindings,
      switches: { ...baseSwitches, requirePlanApproval: false, enableDeepseekAutoChore: false },
      stageConfig: STAGE_PRESETS.standard_dev.config,
    });
    const standardReady = await waitForRunStatus(orchestrator, db, standardCreated.id, ['ready_to_merge']);
    assert.equal(standardReady.stageConfig.presetId, 'standard_dev');
    assert.equal(standardReady.stageConfig.enablePlanAudit, false);
    assert.deepEqual(standardReady.planAuditHistory, []);
    assert.equal(standardReady.planConsensusPassed, undefined);
    assert.equal(standardReady.finalAudit, undefined);
    assert.equal(standardReady.callsBySlot?.auto_chore, undefined);
    assert.equal(standardReady.rounds[0].autoChoreSummary, undefined);
    assert.ok(standardReady.rounds[0].commanderDispatches?.length);
    assert.equal(standardReady.rounds[0].crossReviews.length, 2);

    // -------------------------------------------------------------------------
    // 4. Plan-Only Session + Legacy Normalizer Back-Compat Check
    // -------------------------------------------------------------------------
    const planOnlyCreated = await orchestrator.createAndStartRun({
      instruction: '仅输出架构方案与接口契约，不执行编码',
      repoPath: planOnlyRepo,
      topology: 'scheme_a',
      roleBindings: bindings,
      switches: { ...baseSwitches, requirePlanApproval: false },
      stageConfig: {
        presetId: 'custom',
        enablePlanning: true,
        enablePlanAudit: false,
        enableAutoChore: false,
        enableMainExecution: false,
        executionStyle: 'collaborative',
        enableArchReview: false,
        enableAlgoReview: false,
        enableClaudeReview: false,
        enableFinalAudit: false,
      },
    });
    const planOnlyDone = await waitForRunStatus(orchestrator, db, planOnlyCreated.id, [
      'completed_merged',
    ]);
    assert.equal(planOnlyDone.agentCallCount, 1, 'Plan-only session must invoke only Stage 1 planner');
    assert.equal(planOnlyDone.callsBySlot?.planner, 1);
    assert.ok(planOnlyDone.plan, 'Plan-only session must produce ArchitecturePlan');

    const legacyCfg = normalizeStageConfig(undefined, { enableDeepseekAutoChore: false });
    assert.equal(legacyCfg.enablePlanning, true);
    assert.equal(legacyCfg.enableAutoChore, false);
    assert.equal(legacyCfg.enableMainExecution, true);
    assert.equal(legacyCfg.enableFinalAudit, true);
    assert.equal(legacyCfg.enablePlanAudit, true);
    assert.deepEqual(Object.keys(STAGE_PRESETS), ['full_rigor', 'standard_dev', 'fast_single', 'express_direct']);
    assert.equal(countEnabledStages({ ...STAGE_PRESETS.full_rigor.config, enableAutoChore: true }), 7);
    const noPlanning = applyStageConfigPatch(STAGE_PRESETS.full_rigor.config, { enablePlanning: false, enableAutoChore: true });
    assert.equal(noPlanning.enablePlanAudit, false);
    assert.equal(noPlanning.enableAutoChore, false);
    const invalid = normalizeStageConfig({ ...STAGE_PRESETS.express_direct.config, enableMainExecution: false, enablePlanAudit: true });
    assert.equal(invalid.enablePlanAudit, false);
    assert.equal(invalid.enableMainExecution, true);
    const oldStorage = new DatabaseSync(dbPath);
    try {
      const { enablePlanAudit: _omitted, ...legacyFullRigor } = STAGE_PRESETS.full_rigor.config;
      const updateLegacyConfig = oldStorage.prepare('UPDATE kv_settings SET value = ? WHERE key = ?');
      updateLegacyConfig.run(JSON.stringify({
        defaultTopology: 'scheme_a',
        defaultSwitches: { enableDeepseekAutoChore: false },
        defaultStageConfig: { ...legacyFullRigor, enableAutoChore: true },
      }), 'app_config');
      const migrated = db.getConfig();
      assert.equal(migrated.defaultTopology, 'scheme_a');
      assert.equal(TOPOLOGY_PRESETS[migrated.defaultTopology].shortTag, '方案 A：Neon 指挥 Astra');
      assert.equal(migrated.defaultSwitches.enableDeepseekAutoChore, false);
      assert.deepEqual(migrated.defaultStageConfig, STAGE_PRESETS.full_rigor.config);

      updateLegacyConfig.run(JSON.stringify({
        defaultStageConfig: { presetId: 'deepseek_quick', enableAutoChore: true, enableMainExecution: false },
      }), 'app_config');
      assert.deepEqual(db.getConfig().defaultStageConfig, STAGE_PRESETS.express_direct.config);
    } finally {
      oldStorage.close();
    }
    console.log('[E2E] PASS: Four presets, plan-only session, Stage 1B dependency and SQLite migration');
  } finally {
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function testOnDemandDeepseekTool(): Promise<void> {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-e2e-delegate-'));
  const db = new HubDatabase(path.join(tmpRoot, 'state.sqlite'));
  const orchestrator = new ControlPlaneOrchestrator({
    db,
    gitMgr: new GitWorktreeManager(path.join(tmpRoot, 'worktrees')),
    agyBridgeScriptPath: path.resolve('resources/agy_bridge.py'),
  });
  const toolName = 'delegate_deepseek_chore';
  const readOnlyPolicy = { writable: false, allowShellCommands: false };
  const delegated: Array<{ task: string; targetPaths?: string[]; readOnly?: boolean }> = [];
  const invokeDeepseekTool = async (args: (typeof delegated)[number]) => {
    delegated.push(args);
    return 'DeepSeek delegation receipt';
  };

  try {
    const policy = { ...readOnlyPolicy, invokeDeepseekTool };
    assert.ok(getToolDeclarations(policy).some((tool) => tool.name === toolName));
    assert.ok(getToolDeclarations(readOnlyPolicy).every((tool) => tool.name !== toolName));
    const toolArgs = { task: '生成配置', target_paths: ['config/app.config.json'], read_only: true };
    const allowed = await executeSandboxTool(tmpRoot, policy, toolName, toolArgs);
    assert.equal(allowed.result, 'DeepSeek delegation receipt');
    assert.deepEqual(delegated, [{ task: '生成配置', targetPaths: ['config/app.config.json'], readOnly: true }]);
    const disabled = await executeSandboxTool(tmpRoot, readOnlyPolicy, toolName, toolArgs);
    assert.equal(disabled.isError, true);
    assert.match(disabled.result, /disabled for this role or run/);
    assert.equal((await executeSandboxTool(tmpRoot, policy, toolName, { task: '  ' })).isError, true);
    assert.equal((await executeSandboxTool(tmpRoot, policy, toolName, { task: '生成配置', target_paths: 'config' })).isError, true);
    assert.equal(delegated.length, 1);

    for (const [presetId, enabled] of [
      ['standard_dev', true], ['standard_dev', false], ['express_direct', true], ['express_direct', false],
    ] as const) {
      const repoPath = path.join(tmpRoot, `${presetId}-${enabled}`);
      fs.mkdirSync(repoPath);
      const created = await orchestrator.createAndStartRun({
        instruction: '[USE_DEEPSEEK_TOOL] 实现项目并按需生成 README 和配置',
        repoPath,
        topology: 'scheme_a',
        roleBindings: createDefaultRoleBindings('dry_run_sim'),
        switches: {
          ...DEFAULT_AUTOMATION_SWITCHES,
          requirePlanApproval: presetId === 'standard_dev',
          enableDeepseekAutoChore: presetId === 'standard_dev' ? !enabled : enabled,
          enableAutoSopRouting: false,
        },
        stageConfig: STAGE_PRESETS[presetId].config,
      });
      assert.equal(created.switches.enableDeepseekAutoChore, presetId === 'standard_dev' ? !enabled : enabled);
      if (presetId === 'standard_dev') {
        const waiting = await waitForRunStatus(orchestrator, db, created.id, ['waiting_plan_approval']);
        assert.equal(waiting.callsBySlot?.auto_chore, undefined, 'Planning cannot invoke a Stage 2 chore');
        const toggled = orchestrator.updateRunSwitches(created.id, { enableDeepseekAutoChore: enabled });
        assert.deepEqual(toggled.stageConfig, waiting.stageConfig);
        const presetUpdated = orchestrator.updateRunStageConfig(created.id, { presetId });
        assert.equal(presetUpdated.switches.enableDeepseekAutoChore, enabled);
        await orchestrator.approvePlanAndContinue(created.id);
      }
      const ready = await waitForRunStatus(orchestrator, db, created.id, ['ready_to_merge']);
      const shouldDelegate = enabled;
      assert.equal(ready.stageConfig.enableAutoChore, false);
      assert.equal(ready.callsBySlot?.auto_chore ?? 0, shouldDelegate ? 1 : 0);
      assert.equal(Boolean(ready.rounds[0].autoChoreSummary), shouldDelegate);
      for (const file of ['README.md', 'config/app.config.json', 'tests/priority.smoke.mjs']) {
        assert.equal(fs.existsSync(path.join(ready.worktreePath, file)), shouldDelegate, file);
      }
      const events = db.listEvents(ready.id, 500);
      const delegateEvent = events.find((event) => event.title.includes('主环节按需触发 DeepSeek 自动化工具'));
      assert.equal(Boolean(delegateEvent), shouldDelegate);
      if (delegateEvent) {
        assert.equal(delegateEvent.slotId, 'auto_chore');
        assert.equal(delegateEvent.kind, 'tool_call');
        if (presetId === 'standard_dev') {
          assert.ok(events.some((event) => event.title.includes('方案 A 主从指挥启动')));
        }
      }
    }
    console.log('[E2E] PASS: DeepSeek declaration, dispatch guard, live switch isolation and commander/direct Stage 2 delegation');
  } finally {
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function testApiDeepseekToolDispatch(): Promise<void> {
  const toolName = 'delegate_deepseek_chore';
  const args = { task: '核对配置契约', target_paths: ['config/app.config.json'], read_only: true };
  const receipt = 'DeepSeek 已核对配置契约';
  const calls: unknown[] = [];
  const server = http.createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      const usesGemini = Boolean(body.contents);
      const declarations = usesGemini ? body.tools[0].functionDeclarations : body.tools.map((tool: { function: unknown }) => tool.function);
      assert.ok(declarations.some((tool: { name: string }) => tool.name === toolName));

      let payload: unknown;
      if (usesGemini) {
        const response = body.contents.at(-1).parts[0].functionResponse;
        if (response) assert.deepEqual(response.response, { result: receipt, isError: false });
        const part = response ? { text: receipt } : { functionCall: { name: toolName, args } };
        payload = { candidates: [{ content: { role: 'model', parts: [part] } }] };
      } else {
        const last = body.messages.at(-1);
        if (last.role === 'tool') assert.equal(last.content, receipt);
        const message = last.role === 'tool' ? { role: 'assistant', content: receipt } : {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'delegate', type: 'function', function: { name: toolName, arguments: JSON.stringify(args) } }],
        };
        payload = { choices: [{ message }] };
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(payload));
    } catch (error) {
      res.writeHead(500).end(String(error));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const ctx = {
      cwd: process.cwd(),
      modelId: 'provider-mock',
      thinkingLevel: 'none',
      systemPrompt: 'Delegate a read-only chore.',
      userPrompt: args.task,
      writable: false,
      allowShellCommands: false,
      credentials: { ...DEFAULT_CREDENTIALS, openaiApiKey: 'local-fixture', geminiApiKey: 'local-fixture' },
      customBaseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
      invokeDeepseekTool: async (task: unknown) => {
        calls.push(task);
        return receipt;
      },
    };
    for (const protocol of ['openai_compatible', 'gemini_native'] as const) {
      assert.equal((await runApiHarnessDriver(ctx, protocol)).finalText, receipt);
    }
    const expected = { task: args.task, targetPaths: args.target_paths, readOnly: true };
    assert.deepEqual(calls, [expected, expected]);
    console.log('[E2E] PASS: OpenAI and Gemini tool loops declare DeepSeek and return delegation receipts');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function testStage1PlanConsensus(): Promise<void> {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-e2e-plan-consensus-'));
  const dbPath = path.join(tmpRoot, 'state.sqlite');
  const repoPath = path.join(tmpRoot, 'repo');
  fs.mkdirSync(repoPath);
  const db = new HubDatabase(dbPath);
  const orchestrator = new ControlPlaneOrchestrator({
    db,
    gitMgr: new GitWorktreeManager(path.join(tmpRoot, 'worktrees')),
    agyBridgeScriptPath: path.resolve('resources/agy_bridge.py'),
  });
  const bindings = createDefaultRoleBindings('dry_run_sim');
  const switches = {
    ...DEFAULT_AUTOMATION_SWITCHES,
    requirePlanApproval: false,
    enableDeepseekAutoChore: false,
    enableAutoSopRouting: false,
    maxAgentCallsPerRun: 48, // A baseline rerun shares the original run’s cumulative call ledger.
  };

  try {
    const created = await orchestrator.createAndStartRun({
      instruction: '[SIM_PLAN_REJECT_ONCE] 实现全栈任务模块，验收并发与空输入',
      repoPath,
      topology: 'scheme_a',
      roleBindings: bindings,
      switches,
      stageConfig: STAGE_PRESETS.full_rigor.config,
    });
    const stage2Start = await waitForRunStatus(orchestrator, db, created.id, ['executing_round']);
    assert.equal(stage2Start.callsBySlot?.executor_lead, undefined);
    assert.equal(stage2Start.callsBySlot?.planner, 2);
    assert.equal(stage2Start.callsBySlot?.auditor_algo_core, 2);
    assert.equal(stage2Start.planConsensusPassed, true);
    assert.equal(stage2Start.planAuditHistory?.length, 2);
    const [first, second] = stage2Start.planAuditHistory!;
    assert.equal(first.astraApproved, false);
    assert.equal(first.claudeApproved, false);
    assert.deepEqual(first.findings.map((finding) => [finding.reviewer, finding.severity]),
      [['astra_algo', 'major'], ['claude_eng', 'blocker']]);
    assert.equal(first.carbonRevised, true);
    assert.equal(first.carbonConfirmedReady, true);
    assert.equal(first.consensusPassed, false);
    assert.equal(second.astraApproved, true);
    assert.equal(second.claudeApproved, true);
    assert.equal(second.consensusPassed, true);
    assert.match(stage2Start.plan!.interfaceContract, /幂等防重与并发锁不变量/);
    assert.ok(stage2Start.plan!.globalRisksAndInvariants.some((risk) => risk.includes('幂等防重与并发锁不变量')));
    await waitForRunStatus(orchestrator, db, created.id, ['ready_to_merge']);

    const reopened = new HubDatabase(dbPath);
    try {
      assert.deepEqual(reopened.getRun(created.id)?.planAuditHistory, stage2Start.planAuditHistory);
    } finally {
      reopened.close();
    }
    const rerun = await orchestrator.rerunFromCheckpoint(created.id, 'baseline');
    assert.deepEqual(rerun.planAuditHistory, []);
    assert.equal(rerun.planConsensusPassed, undefined);
    const repeated = await waitForRunStatus(orchestrator, db, created.id, ['ready_to_merge']);
    assert.equal(repeated.planAuditHistory?.length, 2);
    assert.equal(repeated.planConsensusPassed, true);
    console.log('[E2E] PASS: Stage 1B reject, revise and re-audit before implementation; SQLite persistence and baseline rerun');
  } finally {
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function testPlanAuditHumanArbitration(): Promise<void> {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-e2e-plan-arbitration-'));
  const repoPath = path.join(tmpRoot, 'repo');
  fs.mkdirSync(repoPath);
  const db = new HubDatabase(path.join(tmpRoot, 'state.sqlite'));
  const orchestrator = new ControlPlaneOrchestrator({
    db,
    gitMgr: new GitWorktreeManager(path.join(tmpRoot, 'worktrees')),
    agyBridgeScriptPath: path.resolve('resources/agy_bridge.py'),
  });
  let auditRequests = 0;
  const server = http.createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw) as { tools: Array<{ function: { name: string } }> };
      assert.ok(body.tools.length > 0);
      assert.ok(body.tools.every((tool) => ['list_directory', 'read_file', 'search_code'].includes(tool.function.name)));
      auditRequests++;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: {
        role: 'assistant',
        content: JSON.stringify({
          approved: true,
          summary: '仍有未明确的接入方验收契约。',
          findings: [{
            severity: 'major',
            category: 'contract_mismatch',
            file: 'ARCHITECTURE_PLAN',
            title: '接入方验收契约未定',
            detail: '验收方尚未确认错误码。',
            suggestedFix: '补齐错误码。',
          }],
        }),
      } }] }));
    } catch (error) {
      res.writeHead(500).end(String(error));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    db.saveConfig({ modelRoutes: { astra: [{ kind: 'provider' }] }, credentials: {
      ...DEFAULT_CREDENTIALS,
      openaiApiKey: 'local-fixture',
      openaiBaseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
    } });
    const bindings = createDefaultRoleBindings('dry_run_sim');
    bindings.auditor_algo_core.channel = 'api_harness';
    const run = await orchestrator.createAndStartRun({
      instruction: '[SIM_PLAN_CONFLICT] 实现最小可用任务服务',
      repoPath,
      topology: 'scheme_a',
      roleBindings: bindings,
      switches: {
        ...DEFAULT_AUTOMATION_SWITCHES,
        requirePlanApproval: false,
        strictMajorBlock: true,
        enableDeepseekAutoChore: false,
        enableAutoSopRouting: false,
        maxReviewLoopsPerRound: 2,
      },
      stageConfig: applyStageConfigPatch(STAGE_PRESETS.express_direct.config, {
        enablePlanning: true,
        enablePlanAudit: true,
      }),
    });
    const blocked = await waitForRunStatus(orchestrator, db, run.id, ['waiting_plan_approval']);
    assert.equal(blocked.planConsensusPassed, false);
    assert.equal(blocked.planAuditHistory?.length, 2);
    assert.ok(blocked.planAuditHistory?.every((iteration) => !iteration.astraApproved));
    assert.equal(blocked.callsBySlot?.executor_lead, undefined);
    assert.equal((await orchestrator.resumeRun(run.id)).status, 'waiting_plan_approval');

    const replanning = await orchestrator.approvePlanAndContinue(run.id, { replan: true, feedback: '补齐接入方错误码契约' });
    assert.deepEqual(replanning.planAuditHistory, []);
    assert.equal(replanning.planConsensusPassed, undefined);
    const reblocked = await waitForRunStatus(orchestrator, db, run.id, ['waiting_plan_approval']);
    assert.equal(reblocked.planAuditHistory?.length, 2);
    assert.equal(reblocked.planConsensusPassed, false);
    assert.equal(reblocked.callsBySlot?.executor_lead, undefined);

    await orchestrator.approvePlanAndContinue(run.id);
    const completed = await waitForRunStatus(orchestrator, db, run.id, ['ready_to_merge']);
    assert.equal(completed.planConsensusPassed, false);
    assert.equal(completed.callsBySlot?.executor_lead, 1);
    assert.equal(auditRequests, 4);
    console.log('[E2E] PASS: Strict major gate, forced Stage 1 pause, replan history reset and explicit human release');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 });
  }
}

function testRemoteReplyNotificationSettingsPersistence(): void {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-e2e-remote-reply-settings-'));
  const dbPath = path.join(tmpRoot, 'state.sqlite');
  const db = new HubDatabase(dbPath);

  try {
    assert.equal(db.getConfig().notificationSettings.pushRemoteReplyToQq, false);

    // Use non-default values to verify the whole notification configuration round-trips.
    const notificationSettings: NotificationSettings = {
      ...db.getConfig().notificationSettings,
      enabled: false,
      channel: 'qq_onebot',
      qqTargetName: '测试会话',
      qqSendKey: 'ctrl_enter',
      onebotHttpUrl: 'http://127.0.0.1:3001',
      onebotAccessToken: 'test-token',
      onebotTargetQq: '123456789',
      webhookUrl: 'http://127.0.0.1:3002/webhook',
      notifyOnAttention: false,
      notifyOnComplete: false,
      notifyOnFail: false,
      enableTwoWayRemote: true,
      remotePollIntervalSec: 15,
      onebotReversePort: 38911,
    };

    for (const enabled of [true, false]) {
      db.saveConfig({ notificationSettings: { ...notificationSettings, pushRemoteReplyToQq: enabled } });
      const expected = { ...notificationSettings, pushRemoteReplyToQq: enabled };
      assert.deepEqual(db.getConfig().notificationSettings, expected);

      const reopened = new HubDatabase(dbPath);
      try {
        assert.deepEqual(reopened.getConfig().notificationSettings, expected);
      } finally {
        reopened.close();
      }
    }

    console.log('[E2E] PASS: QQ remote reply checkbox and notification settings persist across SQLite reloads');
  } finally {
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function testMilestoneFiveRemoteMergeDiscardAndUsage(): Promise<void> {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-e2e-m5-'));
  const repoPath = path.join(tmpRoot, 'repo');
  const dbPath = path.join(tmpRoot, 'state.sqlite');
  const db = new HubDatabase(dbPath);
  const gitMgr = new GitWorktreeManager(path.join(tmpRoot, 'worktrees'));
  const orchestrator = new ControlPlaneOrchestrator({ db, gitMgr, agyBridgeScriptPath: path.resolve('resources/agy_bridge.py') });
  const remote = new QqInboundRemoteController({ orchestrator, getConfig: () => db.getConfig(), isSmokeTest: true });
  const write = (root: string, file: string, content: string) => fs.writeFileSync(path.join(root, file), content);
  const read = (root: string, file: string) => fs.readFileSync(path.join(root, file), 'utf8').replaceAll('\r', '');

  try {
    const defaults = db.getConfig();
    assert.equal(defaults.globalWakeShortcut, 'Alt+Shift+Space');
    assert.equal(defaults.notificationSettings.enableTwoWayRemote, false);
    assert.equal(defaults.notificationSettings.remotePollIntervalSec, 8);
    assert.equal(defaults.notificationSettings.onebotReversePort, 38910);

    assert.equal((await remote.executeRemoteCommand('   /bogus ')).handled, false);
    db.saveConfig({ lastRepoPath: path.join(tmpRoot, 'does-not-exist') });
    const missingRepo = await remote.executeRemoteCommand('/run 找不到仓库');
    assert.equal(missingRepo.ok, false);
    assert.match(missingRepo.reply, /最近使用的仓库目录无效/);
    assert.equal((await remote.executeRemoteCommand('/run')).reply, '请在 /执行 后填写任务内容。');
    assert.equal((await remote.executeRemoteCommand(' #状态 ')).reply, '暂无任务。');

    const { branch } = await gitMgr.ensureGitRepository(repoPath);
    assert.equal(branch, 'main');
    write(repoPath, 'conflict.txt', '原第一行\n稳定分隔 A\n稳定分隔 B\n稳定分隔 C\n稳定分隔 D\n稳定分隔 E\n原最后一行\n');
    write(repoPath, 'restore me.txt', '基线\n');
    await gitMgr.commitAll(repoPath, '测试基线');

    db.saveConfig({
      lastRepoPath: repoPath,
      defaultTopology: 'scheme_b',
      defaultRoleBindings: createDefaultRoleBindings('dry_run_sim'),
      defaultSwitches: {
        ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: true, enableDeepseekAutoChore: false,
        autoMergeOnPass: false, enableAutoSopRouting: false, runVerificationCommands: false,
      },
      defaultStageConfig: {
        ...db.getConfig().defaultStageConfig, presetId: 'custom', executionStyle: 'lead_only',
        enablePlanAudit: false, enableAutoChore: false, enableArchReview: false, enableAlgoReview: false, enableClaudeReview: false, enableFinalAudit: false,
      },
    });

    const launched = await remote.executeRemoteCommand('  /run 增加本地任务统计\n保留仓库原有文件  ');
    assert.equal(launched.ok, true, launched.reply);
    assert.ok(launched.runId);
    assert.match(launched.reply, /增加本地任务统计/);
    assert.match(launched.reply, new RegExp(launched.runId));
    const runId = launched.runId;
    const waiting = await waitForRunStatus(orchestrator, db, runId, ['waiting_plan_approval']);
    assert.equal(waiting.topology, 'scheme_b');
    assert.equal(waiting.stageConfig.executionStyle, 'lead_only');
    assert.equal(waiting.roleBindings.planner.channel, 'dry_run_sim');
    assert.equal(waiting.usageMetrics?.stages?.[0].stage, 'stage1_plan');
    assert.equal(waiting.usageMetrics?.ttftMs, 420);
    assert.match((await remote.executeRemoteCommand('/status')).reply, /待放行方案.*planner/);
    assert.equal((await remote.executeRemoteCommand('/approve nonexistent')).ok, false);
    assert.equal((await remote.executeRemoteCommand('#放行')).runId, runId);
    const run = await waitForRunStatus(orchestrator, db, runId, ['ready_to_merge']);

    const usage = run.usageMetrics;
    assert.ok(usage);
    for (const metric of [
      usage.ttftMs, usage.durationMs, usage.tokPerSec, usage.cacheHitPct, usage.contextUsedPct,
      usage.inputTokens, usage.cachedInputTokens, usage.outputTokens, usage.reasoningTokens,
    ]) assert.ok(typeof metric === 'number' && metric > 0);
    assert.equal(usage.totalTokens, usage.inputTokens + usage.outputTokens + usage.reasoningTokens);
    assert.equal(usage.cacheHitPct, usage.cachedInputTokens / usage.inputTokens * 100);
    assert.deepEqual(usage.stages?.map((item) => item.stage), [
      'stage1_plan', ...run.rounds.map(() => 'single_direct_exec'),
    ]);
    assert.ok((usage.stages ?? []).every((item) => item.ttftMs === 420 && item.durationMs > item.ttftMs));
    const reopened = new HubDatabase(dbPath);
    try {
      assert.deepEqual(reopened.getRun(runId)?.usageMetrics, usage);
    } finally {
      reopened.close();
    }

    write(run.worktreePath, 'new-only.txt', '剔除此新增文件\n');
    write(run.worktreePath, 'keep [data].txt', '保留新增文件\n');
    write(run.worktreePath, 'restore me.txt', '剔除此已跟踪文件的变更\n');
    const edited = await gitMgr.commitAll(run.worktreePath, 'test(git): 添加三个测试文件变更');
    assert.equal((await orchestrator.mergeRunToMainRepo(runId, run.finalDiffSha)).finalDiffSha, edited);
    await assert.rejects(orchestrator.discardRunFile(runId, '../outside.txt'), /无效/);
    await assert.rejects(orchestrator.discardRunFile(runId, '.git'), /无效/);
    const outside = path.join(tmpRoot, 'outside');
    fs.mkdirSync(outside);
    write(outside, 'outside.txt', '安全边界\n');
    const link = path.join(run.worktreePath, 'linked-folder');
    if (process.platform === 'win32') {
      const junction = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        'New-Item -ItemType Junction -Path $env:TRIO_TEST_LINK -Target $env:TRIO_TEST_TARGET -ErrorAction Stop | Out-Null'],
        { env: { ...process.env, TRIO_TEST_LINK: link, TRIO_TEST_TARGET: outside }, encoding: 'utf8', windowsHide: true });
      if (junction.error) throw junction.error;
      assert.equal(junction.status, 0, junction.stderr);
    } else {
      fs.symlinkSync(outside, link, 'dir');
    }
    try {
      assert.ok(fs.lstatSync(link).isSymbolicLink());
      assert.equal(fs.realpathSync.native(link), fs.realpathSync.native(outside));
      await assert.rejects(orchestrator.discardRunFile(runId, 'linked-folder/outside.txt'), /链接/);
      assert.equal(read(outside, 'outside.txt'), '安全边界\n');
    } finally {
      fs.unlinkSync(link);
    }
    write(run.worktreePath, 'untracked-only.txt', '只存在于沙箱工作区\n');
    await assert.rejects(orchestrator.discardRunFile(runId, 'untracked-only.txt'), /未提交/);
    assert.equal(read(run.worktreePath, 'untracked-only.txt'), '只存在于沙箱工作区\n');
    fs.unlinkSync(path.join(run.worktreePath, 'untracked-only.txt'));
    assert.equal((await orchestrator.discardRunFile(runId, 'new-only.txt')).ok, true);
    const discarded = await orchestrator.discardRunFile(runId, 'restore me.txt');
    assert.equal(read(run.worktreePath, 'restore me.txt'), '基线\n');
    assert.equal(fs.existsSync(path.join(run.worktreePath, 'new-only.txt')), false);
    assert.ok(discarded.run.finalChangedFiles?.includes('keep [data].txt'));
    assert.ok(!discarded.run.finalChangedFiles?.includes('restore me.txt'));
    assert.doesNotMatch(discarded.run.finalDiffPatch ?? '', /new-only|restore me/);
    assert.ok(discarded.run.rounds.at(-1)?.changedFiles?.includes('keep [data].txt'));
    assert.equal(await runGit(['status', '--porcelain'], run.worktreePath), '');

    const baseline = read(repoPath, 'conflict.txt');
    const taskFirst = baseline.replace('原第一行', '任务第一行');
    write(run.worktreePath, 'conflict.txt', taskFirst);
    await gitMgr.commitAll(run.worktreePath, '任务修改文件第一行');
    write(run.worktreePath, 'conflict.txt', taskFirst.replace('原最后一行', '任务最后一行'));
    await gitMgr.commitAll(run.worktreePath, '任务修改文件最后一行');
    const stale = await remote.executeRemoteCommand('/merge ' + runId);
    assert.equal(stale.ok, false);
    assert.match(stale.reply, /交付内容已变化/);
    assert.ok(db.getRun(runId)?.finalChangedFiles?.includes('conflict.txt'));
    assert.equal(read(repoPath, 'conflict.txt'), baseline);

    write(repoPath, 'dirty-main.txt', '保留用户未跟踪文件\n');
    const blocked = await remote.executeRemoteCommand('/merge ' + runId);
    assert.equal(blocked.ok, false);
    assert.match(blocked.reply, /未提交/);
    assert.equal(read(repoPath, 'dirty-main.txt'), '保留用户未跟踪文件\n');
    fs.unlinkSync(path.join(repoPath, 'dirty-main.txt'));
    const upstream = baseline.replace('原第一行', '主分支第一行').replace('原最后一行', '主分支最后一行');
    write(repoPath, 'conflict.txt', upstream);
    write(repoPath, 'only-on-main.txt', '并行提交\n');
    const upstreamSha = await gitMgr.commitAll(repoPath, '用户并行修改同文件两行');

    let cleanAtRebaseStart = false;
    let conflictStops = 0;
    orchestrator.on('telemetry', (event) => {
      if (event.title === '主仓库合并已撤销，正在沙箱内变基') {
        cleanAtRebaseStart = !fs.existsSync(path.join(repoPath, '.git', 'MERGE_HEAD'))
          && read(repoPath, 'conflict.txt') === upstream;
      }
      if (event.title === '处理沙箱变基冲突') conflictStops++;
    });
    const rebased = await remote.executeRemoteCommand('/merge');
    assert.equal(rebased.ok, false);
    assert.match(rebased.reply, /交付内容已变化/);
    assert.equal(await runGit(['rev-parse', 'HEAD'], repoPath), upstreamSha);
    const merged = await remote.executeRemoteCommand('/merge');
    assert.equal(merged.ok, true, merged.reply);
    assert.equal(merged.runId, runId);
    assert.ok(cleanAtRebaseStart, 'Main tree must be restored before attempting rebase');
    assert.equal(conflictStops, 1, 'Both hunks must be resolved in one net delivery after discarding files');
    assert.equal(await runGit(['log', '--full-history', '--format=%H', upstreamSha + '..HEAD', '--',
      'new-only.txt', 'restore me.txt'], repoPath), '');
    assert.equal(await runGit(['rev-parse', 'HEAD^2^'], repoPath), upstreamSha);
    const contents = read(repoPath, 'conflict.txt');
    for (const line of ['主分支第一行', '任务第一行', '主分支最后一行', '任务最后一行']) assert.ok(contents.includes(line));
    assert.doesNotMatch(contents, /<<<<<<[<]|======[=]|>>>>>>[>]/);
    assert.equal(read(repoPath, 'keep [data].txt'), '保留新增文件\n');
    assert.equal(await runGit(['status', '--porcelain'], repoPath), '');
    assert.equal(await runGit(['status', '--porcelain'], run.worktreePath), '');
    assert.equal(await runGit(['rev-parse', 'HEAD^1'], repoPath), upstreamSha);
    const final = db.getRun(runId);
    assert.equal(final?.status, 'completed_merged');
    assert.match(final?.finalDiffPatch ?? '', /conflict\.txt/);
    assert.doesNotMatch(final?.finalDiffPatch ?? '', /only-on-main\.txt/);
    await assert.rejects(orchestrator.discardRunFile(runId, 'keep [data].txt'), /没有可剔除/);
    assert.equal((await remote.executeRemoteCommand('/merge ' + runId)).ok, false);

    const next = await remote.executeRemoteCommand('/执行 第二个任务');
    assert.ok(next.runId);
    const paused = await remote.executeRemoteCommand('#暂停 ' + next.runId);
    assert.equal(paused.ok, true, paused.reply);
    await waitForRunStatus(orchestrator, db, next.runId, ['paused']);
    await new Promise((resolve) => setTimeout(resolve, 180)); // Let the simulated planner observe its abort.

    db.saveConfig({ lastRepoPath: '' });
    const opsRun = await remote.executeRemoteCommand('/run 在默认工作区执行');
    assert.equal(opsRun.ok, true, opsRun.reply);
    assert.ok(opsRun.runId);
    const opsWaiting = await waitForRunStatus(orchestrator, db, opsRun.runId, ['waiting_plan_approval']);
    assert.equal(opsWaiting.repoPath, gitMgr.getOpsWorkspacePath());
    assert.equal(db.getConfig().lastRepoPath, '');
    console.log('[E2E] PASS: QQ commands, two-hunk rebase, single-file discard, persisted run usage');
  } finally {
    remote.stop();
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function testMilestoneFiveOneBotAndPassivePolling(): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-e2e-m5-qq-'));
  const db = new HubDatabase(path.join(tmp, 'state.sqlite'));
  const orchestrator = new ControlPlaneOrchestrator({
    db, gitMgr: new GitWorktreeManager(path.join(tmp, 'worktrees')), agyBridgeScriptPath: '',
  });
  const delivered: string[] = [];
  let visible = ['/状态'];
  let reads = 0;
  const pollWait = async (condition: () => boolean) => {
    for (let count = 0; count < 200; count++) {
      if (condition()) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(condition(), 'Timed out waiting for QQ listeners');
  };
  const allocatePort = async () => {
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return port;
  };
  const remote = new QqInboundRemoteController({
    orchestrator, getConfig: () => db.getConfig(),
    sendReply: async (_settings, text) => { delivered.push(text); },
    readVisible: async () => { reads++; return visible; },
  });
  try {
    const port = await allocatePort();
    const notificationSettings = {
      ...DEFAULT_NOTIFICATION_SETTINGS, enableTwoWayRemote: true,
      onebotReversePort: port, remotePollIntervalSec: 1, onebotTargetQq: '101',
    };
    db.saveConfig({ notificationSettings });
    remote.configure();
    const post = (p: number, event: object) => fetch('http://127.0.0.1:' + p, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(event),
    });
    const sample = { post_type: 'message', message_type: 'private', user_id: 101, self_id: 101 };
    await pollWait(() => reads >= 1);
    assert.equal(delivered.length, 0, 'Visible history must be seeded and ignored');
    assert.deepEqual(await (await post(port, { ...sample, message_id: 11, raw_message: '/status' })).json(), { status: 'ok' });
    await post(port, { ...sample, post_type: 'message_sent', message_id: 11, raw_message: '/status' });
    await post(port, { ...sample, post_type: 'message_sent', message_id: 17, raw_message: '/status' });
    await post(port, { ...sample, message_id: 12, user_id: 999, raw_message: '/status' });
    await post(port, { ...sample, post_type: 'message_sent', message_id: 13, message_type: 'group', raw_message: '/status' });
    await post(port, { ...sample, self_id: 202, message_id: 14, message: [{ type: 'text', data: { text: '#暂停' } }] });
    await post(port, { ...sample, post_type: 'message_sent', message_id: 18, raw_message: formatRemoteCommandReply('/status') });
    await pollWait(() => delivered.length >= 3);
    assert.deepEqual(delivered, ['暂无任务。', '暂无任务。', '暂无符合该指令的任务。']);
    visible = ['/状态', '/status', '#暂停', '/merge'];
    await pollWait(() => reads >= 2 && delivered.length >= 4);
    assert.equal(delivered.length, 4, 'UIA must skip old messages and messages already handled by OneBot');
    await post(port, { ...sample, message_id: 15, raw_message: '/merge' });
    await post(port, { ...sample, raw_message: '/放行' });
    await post(port, { ...sample, raw_message: '/放行' });
    await pollWait(() => reads >= 3 && delivered.length >= 5);
    assert.equal(delivered.length, 5, 'Repeat polls and OneBot retries must not dispatch twice');

    const readsBeforeTargetChange = reads;
    visible = ['/执行 旧消息'];
    db.saveConfig({ notificationSettings: { ...notificationSettings, qqTargetName: '另一台设备' } });
    remote.configure();
    await pollWait(() => reads > readsBeforeTargetChange);
    assert.equal(delivered.length, 5, 'Switching the target must seed the new chat history without dispatching it');
    visible = [...visible, '#状态'];
    await pollWait(() => delivered.length === 6);

    const newPort = await allocatePort();
    db.saveConfig({ notificationSettings: { ...notificationSettings, onebotReversePort: newPort } });
    remote.configure();
    await assert.rejects(post(port, sample));
    assert.deepEqual(await (await post(newPort, { ...sample, message_id: 16, raw_message: '/status' })).json(), { status: 'ok' });
    await pollWait(() => delivered.length === 7);
    db.saveConfig({ notificationSettings: { ...notificationSettings, enableTwoWayRemote: false } });
    remote.configure();
    await assert.rejects(post(newPort, sample));
    console.log('[E2E] PASS: OneBot loopback intake, private sender, cross-listener dedup, polling seed and reconfigure');
  } finally {
    remote.stop();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function testQqInboundSnapshotDeltasAndSimulation(): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-e2e-qq-inbound-'));
  const db = new HubDatabase(path.join(tmp, 'state.sqlite'));
  const orchestrator = new ControlPlaneOrchestrator({
    db, gitMgr: new GitWorktreeManager(path.join(tmp, 'worktrees')), agyBridgeScriptPath: '',
  });
  type Visible = string[] | QqInboundSnapshot | null;
  let resolveRead: ((value: Visible) => void) | undefined;
  let reads = 0;
  let delivery: 'success' | 'failure' | 'no-reason' | 'throw' = 'success';
  const delivered: string[] = [];
  const getConfig = () => {
    const config = db.getConfig();
    return {
      ...config,
      notificationSettings: {
        ...config.notificationSettings, enableTwoWayRemote: true,
        onebotReversePort: 0, remotePollIntervalSec: 0.01,
      },
    };
  };
  const deps = {
    orchestrator, getConfig,
    sendReply: async (_settings: NotificationSettings, text: string) => {
      delivered.push(text);
      if (delivery === 'throw') throw new Error('发送服务不可用');
      return {
        ok: delivery === 'success', channel: 'qq_onebot' as const, target: '101',
        sentText: delivery === 'success', sentFiles: [],
        ...(delivery === 'failure' ? { reason: '发送被拒绝' } : {}),
      };
    },
    readVisible: (signal: AbortSignal) => new Promise<Visible>((resolve) => {
      reads++;
      const abort = () => resolve(null);
      signal.addEventListener('abort', abort, { once: true });
      resolveRead = (value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      };
    }),
  };
  const remote = new QqInboundRemoteController(deps);
  const poll = async (visible: Visible, expected: number) => {
    assert.ok(resolveRead);
    const previousReads = reads;
    resolveRead(visible);
    for (let attempt = 0; reads === previousReads && attempt < 200; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(reads, previousReads + 1);
    assert.equal(delivered.length, expected);
  };
  const snapshot: QqInboundSnapshot = {
    qqRunning: true, qqPids: [42], qqExePath: null, hasAccessibilityFlag: true,
    windowFound: true, descendantCount: 50, accessibilityReady: true,
    activeHeaderState: 'match', chatCommands: [], previewCommand: null,
  };
  try {
    remote.configure();
    await poll(null, 0);
    await poll({ ...snapshot, qqRunning: false, windowFound: false }, 0);
    await poll({ ...snapshot, windowFound: false }, 0);
    await poll({ ...snapshot, chatCommands: ['/status'] }, 0);
    await poll(['/status', '/status'], 1);
    await poll(['/status', ' /status ', '/status'], 2);
    await poll(['/status', '/status', '/status'], 2);
    await poll({ ...snapshot, chatCommands: ['/status'], previewCommand: '/status' }, 2);
    await poll({ ...snapshot, activeHeaderState: 'mismatch' }, 2);
    await poll({ ...snapshot, previewCommand: formatRemoteCommandReply('/status') }, 2);
    await poll({ ...snapshot, previewCommand: '/status' }, 3);
    await poll({ ...snapshot, previewCommand: '/status' }, 3);
    await poll({ ...snapshot, previewCommand: null }, 3);
    await poll({ ...snapshot, previewCommand: '/status' }, 4);
    await poll({ ...snapshot, qqRunning: false, windowFound: false }, 4);
    await poll({ ...snapshot, chatCommands: ['/status', '/status'] }, 4);
    remote.stop();

    const simulated = await remote.executeRemoteCommand('/status', { testMode: true });
    assert.equal(simulated.reply, '暂无任务。');
    assert.equal(delivered.length, 4);
    const options = { testMode: true, forceSendReply: true };
    assert.match((await remote.executeRemoteCommand('/status', options)).reply, /\[已回推至 QQ\]$/);
    delivery = 'failure';
    assert.match((await remote.executeRemoteCommand('/status', options)).reply, /\[回推 QQ 失败：发送被拒绝\]$/);
    delivery = 'no-reason';
    assert.match((await remote.executeRemoteCommand('/status', options)).reply, /\[回推 QQ 失败：请检查 QQ 配置\]$/);
    delivery = 'throw';
    assert.match((await remote.executeRemoteCommand('/status', options)).reply, /\[回推 QQ 失败：发送服务不可用\]$/);
    assert.equal(delivered.length, 8);

    const smoke = new QqInboundRemoteController({ ...deps, isSmokeTest: true });
    const test = new QqInboundRemoteController({ ...deps, testMode: true });
    for (const controller of [smoke, test]) {
      assert.equal((await controller.executeRemoteCommand('/status', options)).reply, simulated.reply);
      assert.match((await controller.relaunchQqAccessible()).message, /已安全跳过/);
    }
    const probe = await smoke.probeInboundStatus();
    assert.equal(probe.listenerActive, false);
    assert.equal(probe.targetName, '我的手机');
    assert.deepEqual(probe.snapshot.chatCommands, []);
    assert.deepEqual(probe.snapshot.qqPids, []);
    assert.equal(probe.snapshot.windowFound, false);
    assert.equal(delivered.length, 8);
    console.log('[E2E] PASS: QQ snapshot counts, preview reset, simulated delivery results and smoke guards');
  } finally {
    remote.stop();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function testMilestoneFiveProviderTelemetry(): Promise<void> {
  const toolsSeen: string[] = [];
  let openAiCalls = 0;
  const server = http.createServer(async (req, res) => {
    try {
      let body = '';
      for await (const chunk of req) body += chunk.toString();
      const request = JSON.parse(body);
      const send = (data: object) => res.write('data: ' + JSON.stringify(data) + '\n\n');
      if (req.url?.startsWith('/models/')) {
        assert.match(req.url, /:streamGenerateContent\?alt=sse/);
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        send({ candidates: [{ content: { parts: [{ text: '思考', thought: true }] } }] });
        await new Promise((resolve) => setTimeout(resolve, 65));
        send({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '输出' }] } }],
          usageMetadata: { promptTokenCount: 1100, cachedContentTokenCount: 700, candidatesTokenCount: 30,
            thoughtsTokenCount: 12, totalTokenCount: 1142 } });
      } else {
        assert.equal(request.stream, true);
        assert.equal(request.stream_options.include_usage, true);
        openAiCalls++;
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        if (openAiCalls === 1) {
          send({ choices: [{ delta: { reasoning_content: '思考' } }] });
          send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'list_files', arguments: '{' } }] } }] });
          send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '}' } }] } }] });
        } else {
          assert.equal(request.messages.at(-1).tool_call_id, 'call_1');
          send({ choices: [{ delta: { content: '结' } }] });
          await new Promise((resolve) => setTimeout(resolve, 65));
          send({ choices: [{ delta: { content: '果' } }] });
        }
        send({ choices: [], usage: { prompt_tokens: openAiCalls * 1000,
          prompt_tokens_details: { cached_tokens: openAiCalls * 400 },
          completion_tokens: 35, completion_tokens_details: { reasoning_tokens: 7 } } });
        res.write('data: [DONE]\n\n');
      }
      res.end();
    } catch (error) {
      if (!res.headersSent) res.writeHead(500);
      res.end(String(error));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  try {
    const ctx = {
      cwd: process.cwd(), modelId: 'provider-mock', thinkingLevel: 'none',
      systemPrompt: 'system prompt', userPrompt: 'user prompt', writable: false, allowShellCommands: false,
      credentials: { ...DEFAULT_CREDENTIALS, openaiApiKey: 'local-fixture', geminiApiKey: 'local-fixture' },
      customBaseUrl: base,
      onToolCall: (name: string) => toolsSeen.push(name),
    };
    const openAi = await runApiHarnessDriver(ctx, 'openai_compatible');
    assert.equal(openAi.finalText, '结果');
    assert.deepEqual(toolsSeen, ['list_files']);
    assert.equal(openAi.usage?.inputTokens, 3000);
    assert.equal(openAi.usage?.cachedInputTokens, 1200);
    assert.equal(openAi.usage?.outputTokens, 70);
    assert.equal(openAi.usage?.reasoningTokens, 14);
    assert.equal(openAi.usage?.totalTokens, 3070);
    assert.equal(openAi.usage?.cacheHitPct, 40);

    const gemini = await runApiHarnessDriver(ctx, 'gemini_native');
    assert.equal(gemini.finalText, '输出');
    assert.equal(gemini.usage?.inputTokens, 1100);
    assert.equal(gemini.usage?.cachedInputTokens, 700);
    assert.equal(gemini.usage?.outputTokens, 30);
    assert.equal(gemini.usage?.reasoningTokens, 12);
    assert.equal(gemini.usage?.totalTokens, 1142);
    for (const result of [openAi, gemini]) {
      const usage = result.usage;
      assert.equal(usage?.tokenSource, 'reported');
      assert.ok(usage?.ttftMs != null && usage.durationMs != null && usage.durationMs - usage.ttftMs >= 40);
      assert.ok((usage?.tokPerSec ?? 0) > 0 && (usage?.contextUsedPct ?? 0) > 0);
    }
    console.log('[E2E] PASS: OpenAI and Gemini SSE first-token timing, exact usage and tool-turn accounting');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function testClaudeCliAndSdkFallback(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-claude-cli-'));
  const db = new HubDatabase(path.join(root, 'state.sqlite'));
  const shimScript = path.join(root, 'cli-fixture.cjs');
  const shim = path.join(root, process.platform === 'win32' ? 'claude-test.cmd' : 'claude-test');
  const bridge = path.join(root, 'bridge-fixture.cjs');
  try {
    fs.writeFileSync(shimScript, [
      'const fs = require("node:fs");',
      'const prompt = fs.readFileSync(0, "utf8");',
      'const result = JSON.stringify({ prompt, args: process.argv.slice(2), cwd: process.cwd() });',
      'console.log(JSON.stringify({ type: "result", result, session_id: "local-session",',
      '  usage: { input_tokens: 20, cache_read_input_tokens: 8, output_tokens: 6 } }));',
    ].join('\n'));
    fs.writeFileSync(shim, process.platform === 'win32'
      ? '@echo off\r\n"' + process.execPath + '" "' + shimScript + '" %*\r\n'
      : '#!/bin/sh\nexec "' + process.execPath + '" "' + shimScript + '" "$@"\n', { mode: 0o755 });
    fs.writeFileSync(bridge, [
      'const payload = JSON.parse(require("node:fs").readFileSync(0, "utf8"));',
      'console.log(JSON.stringify({ type: "done", final_text: JSON.stringify(payload) }));',
    ].join('\n'));
    db.saveConfig({ credentials: { ...DEFAULT_CREDENTIALS, claudeCliPath: shim, pythonPath: process.execPath, antigravityMode: 'sdk' } });
    const opts = {
      db, agyBridgeScriptPath: bridge,
      slotId: 'reviewer_claude' as const, binding: createDefaultRoleBindings('cli_sdk').reviewer_claude,
      purposeTag: 'cross_review_claude', cwd: root, systemPrompt: '只读审计', userPrompt: '查看工程质量',
      writable: false, allowShellCommands: false, allowMcpTools: false, ephemeralCleanRoom: true,
    };
    const throughCli = await invokeRoleAgent(opts);
    const result = JSON.parse(throughCli.finalText);
    assert.equal(result.prompt, '只读审计\n\n---\n\n查看工程质量');
    assert.equal(fs.realpathSync.native(result.cwd), fs.realpathSync.native(root));
    assert.deepEqual(result.args.slice(0, 7),
      ['-p', '--output-format', 'json', '--model', 'claude-opus-5-5', '--effort', 'high']);
    assert.equal(result.args[result.args.indexOf('--tools') + 1], 'Read,Glob,Grep');
    assert.ok(result.args.includes('--no-session-persistence') && result.args.includes('--strict-mcp-config'));
    assert.equal(throughCli.sessionId, 'local-session');
    assert.equal(throughCli.usage?.inputTokens, 28);
    assert.equal(throughCli.usage?.cachedInputTokens, 8);
    assert.equal(throughCli.usage?.outputTokens, 6);

    db.saveConfig({ credentials: { ...db.getConfig().credentials, claudeCliPath: path.join(root, 'missing-claude') } });
    const fallback = JSON.parse((await invokeRoleAgent(opts)).finalText);
    assert.equal(fallback.model, 'claude-opus-5-5-high');
    assert.equal(fallback.writable, false);
    assert.equal(fallback.prompt, '查看工程质量');
    console.log('[E2E] PASS: Claude CLI stdin, read-only flags, reported usage, and missing-binary SDK fallback');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function testAnthropicMessagesToolLoop(): Promise<void> {
  const toolsSeen: Array<[string, unknown]> = [];
  const thoughts: string[] = [];
  const text: string[] = [];
  let calls = 0;
  let serverError: unknown;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-anthropic-sse-'));
  fs.writeFileSync(path.join(root, 'proof.txt'), 'fixture read through sandbox tool');
  const server = http.createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/messages');
      assert.equal(req.headers['x-api-key'], 'local-anthropic');
      assert.equal(req.headers['authorization'], 'Bearer local-anthropic');
      assert.equal(req.headers['anthropic-version'], '2023-06-01');
      assert.equal(request.system, '只读审核');
      assert.equal(request.messages[0].content[0].text, '检查 proof.txt');
      assert.ok(request.tools.some((tool: { name: string; input_schema: { type: string } }) =>
        tool.name === 'read_file' && tool.input_schema.type === 'object'));
      assert.ok(request.tools.every((tool: { name: string }) =>
        !['write_file', 'run_command'].includes(tool.name)));
      assert.equal(request.stream, true);
      calls++;
      const events: object[] = [{
        type: 'message_start',
        message: { content: [], usage: { input_tokens: 90 * calls,
          cache_read_input_tokens: 50 * calls, cache_creation_input_tokens: 15, output_tokens: 1 } },
      }];
      if (calls === 1) {
        events.push(
          { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '检查上下文' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'fixture-signature' } },
          { type: 'content_block_stop', index: 0 },
          { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: {} } },
          { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"pro' } },
          { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: 'of.txt"}' } },
          { type: 'content_block_stop', index: 1 },
        );
      } else {
        assert.equal(calls, 2);
        assert.deepEqual(request.messages[1], { role: 'assistant', content: [
          { type: 'thinking', thinking: '检查上下文', signature: 'fixture-signature' },
          { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'proof.txt' } },
        ] });
        const [result] = request.messages[2].content;
        assert.equal(request.messages[2].role, 'user');
        assert.equal(result.type, 'tool_result');
        assert.equal(result.tool_use_id, 'toolu_1');
        assert.equal(result.is_error, false);
        assert.match(result.content, /fixture read through sandbox tool/);
        events.push(
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '审计' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '通过' } },
          { type: 'content_block_stop', index: 0 },
        );
      }
      events.push(
        { type: 'message_delta', delta: { stop_reason: calls === 1 ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 17 * calls } },
        { type: 'message_stop' },
      );
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      const payload = Buffer.from(events.map((event) => 'data: ' + JSON.stringify(event) + '\r\n\r\n').join(''));
      const splitAt = payload.indexOf(Buffer.from(calls === 1 ? '检查上下文' : '审计')) + 1;
      res.write(payload.subarray(0, splitAt));
      await new Promise((resolve) => setTimeout(resolve, 20));
      res.end(payload.subarray(splitAt));
    } catch (error) {
      serverError = error;
      if (!res.headersSent) res.writeHead(500);
      res.end(String(error));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const result = await runApiHarnessDriver({
      cwd: root, modelId: 'claude-opus-5-5', thinkingLevel: 'high',
      systemPrompt: '只读审核', userPrompt: '检查 proof.txt', writable: false, allowShellCommands: false,
      credentials: { ...DEFAULT_CREDENTIALS, anthropicApiKey: 'local-anthropic',
        anthropicBaseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1/' },
      onToolCall: (name, args) => toolsSeen.push([name, JSON.parse(args)]),
      onThought: (chunk) => thoughts.push(chunk),
      onDelta: (chunk) => text.push(chunk),
    }, 'anthropic_native', 'anthropic');
    assert.ifError(serverError);
    assert.equal(calls, 2);
    assert.equal(result.finalText, '审计通过');
    assert.deepEqual(text, ['审计', '通过']);
    assert.deepEqual(thoughts, ['检查上下文']);
    assert.deepEqual(toolsSeen, [['read_file', { path: 'proof.txt' }]]);
    assert.equal(result.usage?.tokenSource, 'reported');
    assert.equal(result.usage?.inputTokens, 450);
    assert.equal(result.usage?.cachedInputTokens, 150);
    assert.equal(result.usage?.outputTokens, 51);
    assert.equal(result.usage?.totalTokens, 501);
    assert.ok(result.usage?.ttftMs != null);
    console.log('[E2E] PASS: Anthropic /v1/messages SSE, signed thinking replay, tool loop, and exact usage');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function testTriPartyAudit(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-e2e-audit-'));
  const dbPath = path.join(root, 'state.sqlite');
  const db = new HubDatabase(dbPath);
  const orchestrator = new ControlPlaneOrchestrator({
    db,
    gitMgr: new GitWorktreeManager(path.join(root, 'worktrees')),
    agyBridgeScriptPath: path.resolve('resources/agy_bridge.py'),
  });
  const latest = new Map<string, number>();
  const firstCompletions = new Map<string, Array<TaskRun['callsBySlot']>>();
  // When the first provider completes, its peers must already have entered the call ledger.
  orchestrator.on('run_updated', (run: TaskRun) => {
    const stages = run.usageMetrics?.stages ?? [];
    const current = stages.length;
    if (current <= (latest.get(run.id) ?? 0)) return;
    latest.set(run.id, current);
    const phase = stages.at(-1)?.stage;
    if (!phase?.startsWith('stage1_plan_audit_') && !phase?.startsWith('cross_review_')) return;
    const group = phase.startsWith('stage1') ? 'plan' : 'code';
    const key = run.id + ':' + group;
    const snapshots = firstCompletions.get(key) ?? [];
    snapshots.push(run.callsBySlot);
    firstCompletions.set(key, snapshots);
  });

  try {
    for (const preset of ['full_rigor', 'standard_dev'] as const) {
      const repoPath = path.join(root, preset);
      fs.mkdirSync(repoPath);
      const created = await orchestrator.createAndStartRun({
        instruction: '[SIM_CLAUDE_PLAN_REJECT_ONCE] 实现全栈任务模块与输入防护',
        repoPath, topology: 'scheme_a',
        roleBindings: createDefaultRoleBindings('dry_run_sim'),
        switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: false, enableDeepseekAutoChore: false },
        stageConfig: STAGE_PRESETS[preset].config,
      });
      const ready = await waitForRunStatus(orchestrator, db, created.id, ['ready_to_merge']);
      assert.equal(ready.stageConfig.enableClaudeReview, true);
      if (preset === 'full_rigor') {
        const history = ready.planAuditHistory!;
        assert.equal(history.length, 2);
        assert.deepEqual(history.map((round) => [round.astraApproved, round.claudeApproved, round.consensusPassed]),
          [[true, false, false], [true, true, true]]);
        assert.equal(history[0].carbonRevised, true);
        assert.equal(history[0].carbonConfirmedReady, true);
        assert.equal(history[0].claudeFindings?.[0].reviewer, 'claude_eng');
        assert.deepEqual(history[0].findings, history[0].claudeFindings);
        assert.equal(ready.planConsensusPassed, true);
        const plan = firstCompletions.get(ready.id + ':plan')!;
        assert.equal(plan.length, 4);
        for (const [index, calls] of plan.entries()) {
          const round = Math.floor(index / 2) + 1;
          assert.equal(calls?.auditor_algo_core, round);
          assert.equal(calls?.reviewer_claude, round);
          assert.equal(calls?.executor_lead, undefined);
        }
        console.log('[E2E] PASS: Claude-only Stage 1B rejection triggers Carbon revision and parallel three-way sign-off');
      } else {
        assert.deepEqual(ready.planAuditHistory, []);
      }
      const [first, second] = ready.rounds[0].crossReviews;
      assert.equal(ready.rounds[0].crossReviews.length, 2);
      assert.equal(first.gatePassed, false);
      assert.deepEqual([first.carbonReport.approved, first.astraReport.approved, first.claudeReport?.approved],
        [false, false, false]);
      assert.equal(first.claudeReport?.findings[0]?.reviewer, 'claude_eng');
      assert.ok(first.consolidatedActionItems.some((finding) => finding.reviewer === 'claude_eng'));
      assert.equal(second.gatePassed, true);
      assert.deepEqual([second.carbonReport.approved, second.astraReport.approved, second.claudeReport?.approved],
        [true, true, true]);
      const code = firstCompletions.get(ready.id + ':code')!;
      assert.equal(code.length, 6);
      for (const [index, calls] of code.entries()) {
        const attempt = Math.floor(index / 3) + 1;
        const planCalls = preset === 'full_rigor' ? 2 : 0;
        assert.equal(calls?.reviewer_arch, attempt);
        assert.equal(calls?.auditor_algo_core, attempt + planCalls);
        assert.equal(calls?.reviewer_claude, attempt + planCalls);
      }
      console.log('[E2E] PASS: Stage 3 parallel Carbon/Astra/Claude rejection and approval in ' + preset);

      const { reviewer_claude: _role, ...oldBindings } = createDefaultRoleBindings('dry_run_sim');
      oldBindings.reviewer_arch.channel = 'api_harness';
      const { enableClaudeReview: _stage, ...oldStages } = STAGE_PRESETS[preset].config;
      const storage = new DatabaseSync(dbPath);
      try {
        storage.prepare('UPDATE kv_settings SET value = ? WHERE key = ?').run(JSON.stringify({
          defaultRoleBindings: oldBindings, defaultStageConfig: oldStages,
          credentials: { openaiApiKey: 'legacy-fixture-key' },
        }), 'app_config');
        storage.prepare('UPDATE task_runs SET payload_json = ? WHERE id = ?')
          .run(JSON.stringify({ ...ready, roleBindings: oldBindings, stageConfig: oldStages }), ready.id);
      } finally {
        storage.close();
      }
      const migrated = db.getConfig();
      assert.equal(migrated.defaultStageConfig.enableClaudeReview, true);
      assert.equal(migrated.defaultStageConfig.presetId, preset);
      assert.equal(migrated.defaultRoleBindings.reviewer_claude.channel, 'api_harness');
      assert.equal(Object.keys(migrated.defaultRoleBindings).length, 7);
      assert.equal(migrated.credentials.openaiApiKey, 'legacy-fixture-key');
      assert.equal(migrated.credentials.claudeCliPath, 'claude');
      const migratedRun = db.getRun(ready.id)!;
      assert.equal(migratedRun.stageConfig.enableClaudeReview, true);
      assert.equal(migratedRun.roleBindings.reviewer_claude.channel, 'api_harness');
    }
    console.log('[E2E] PASS: Legacy SQLite run and settings migration preserves credentials and enables the Claude slot');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function testLiveMessageQueueAndSteer(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-e2e-message-queue-'));
  const db = new HubDatabase(path.join(root, 'state.sqlite'));
  const orchestrator = new ControlPlaneOrchestrator({
    db,
    gitMgr: new GitWorktreeManager(path.join(root, 'worktrees')),
    agyBridgeScriptPath: path.resolve('resources/agy_bridge.py'),
  });
  const create = (name: string, instruction: string, overrides?: Partial<Parameters<typeof orchestrator.createAndStartRun>[0]>) => {
    const repoPath = path.join(root, name);
    fs.mkdirSync(repoPath);
    return orchestrator.createAndStartRun({
      instruction,
      repoPath,
      topology: 'scheme_a',
      roleBindings: createDefaultRoleBindings('dry_run_sim'),
      stageConfig: STAGE_PRESETS.full_rigor.config,
      switches: {
        ...DEFAULT_AUTOMATION_SWITCHES,
        requirePlanApproval: false,
        autoMergeOnPass: false,
        enableDeepseekAutoChore: false,
      },
      ...overrides,
    });
  };

  try {
    const queueRun = await create('queue', '实现优先级评分，提供空数组保护');
    await waitForRunStatus(orchestrator, db, queueRun.id, ['planning', 'executing_round']);
    const first = await orchestrator.sendRunMessage(queueRun.id, { prompt: '添加缓存指标', mode: 'queue' });
    const second = await orchestrator.sendRunMessage(queueRun.id, { prompt: '添加批次指标', mode: 'queue' });
    const [firstId, secondId] = second.pendingQueue!.map((message) => message.id);
    assert.equal(first.pendingQueue?.[0].id, firstId);
    orchestrator.updateQueuedMessage(queueRun.id, secondId, { prompt: '添加批次指标并覆盖空输入' });
    const reordered = orchestrator.updateQueuedMessage(queueRun.id, secondId, { direction: 'up' });
    assert.deepEqual(reordered.pendingQueue?.map((message) => message.id), [secondId, firstId]);
    assert.deepEqual(db.getRun(queueRun.id)?.pendingQueue, reordered.pendingQueue);

    const queuedReady = await waitForRunStatus(orchestrator, db, queueRun.id, ['ready_to_merge']);
    assert.deepEqual(queuedReady.pendingQueue, []);
    assert.deepEqual(queuedReady.followUps?.map((entry) => [entry.roundIndex, entry.prompt]), [
      [2, '添加批次指标并覆盖空输入'],
      [3, '添加缓存指标'],
    ]);
    assert.deepEqual(queuedReady.rounds.slice(1).map((round) => round.title), [
      'Round 2 · 队列续接指令', 'Round 3 · 队列续接指令',
    ]);
    const round2 = queuedReady.rounds[1];
    const round3 = queuedReady.rounds[2];
    assert.ok(round2.crossReviews.at(-1)?.gatePassed && round3.crossReviews.at(-1)?.gatePassed);
    assert.notEqual(round2.baseCommitSha, round2.latestCommitSha);
    assert.notEqual(round3.baseCommitSha, round3.latestCommitSha);
    assert.match(queuedReady.finalDiffPatch ?? '', /computeFollowUpAdjustmentRound2[\s\S]*computeFollowUpAdjustmentRound3/);
    console.log('[E2E] PASS: Live queue persists edits and reorder, drains rounds 2 and 3 with reviewed diffs');

    const statuses: RunStatus[] = [];
    const steerRun = await create('steer', '[SIM_SLOW_TURN] 实现优先级评分');
    const capture = (run: TaskRun) => { if (run.id === steerRun.id) statuses.push(run.status); };
    orchestrator.on('run_updated', capture);
    try {
      // Planning starts before the asynchronous Git check and first model request finish.
      await waitForRunStatus(orchestrator, db, steerRun.id, ['planning']);
      const deadline = Date.now() + 10_000;
      while (!db.listEvents(steerRun.id, 100).some(evt => evt.kind === 'thought' && evt.content.includes('(stage1_plan)'))
        && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 15));
      const inFlight = db.getRun(steerRun.id)!;
      assert.equal(inFlight.status, 'planning');
      assert.equal(inFlight.callsBySlot?.planner, 1);
      assert.ok(db.listEvents(steerRun.id, 100).some((event) => event.kind === 'thought' && event.content.includes('(stage1_plan)')));
      const discarded = await orchestrator.sendRunMessage(steerRun.id, { prompt: '删除这条排队消息', mode: 'queue' });
      const removed = orchestrator.removeQueuedMessage(steerRun.id, discarded.pendingQueue![0].id);
      assert.deepEqual(removed.pendingQueue, []);
      const steer = '立即调整方案，优先覆盖评分边界';
      await orchestrator.sendRunMessage(steerRun.id, { prompt: steer, mode: 'steer' });

      await waitForRunStatus(orchestrator, db, steerRun.id, ['final_auditing']);
      const staged = await orchestrator.sendRunMessage(steerRun.id, { prompt: '将批次边界纳入交付', mode: 'queue' });
      await orchestrator.promoteQueuedMessageToSteer(steerRun.id, staged.pendingQueue![0].id);
      const ready = await waitForRunStatus(orchestrator, db, steerRun.id, ['ready_to_merge']);
      assert.deepEqual(ready.pendingQueue, []);
      assert.equal(ready.userPlanFeedback, steer);
      assert.deepEqual(ready.followUps?.map((entry) => [entry.roundIndex, entry.prompt]), [[2, '将批次边界纳入交付']]);
      assert.match(ready.plan!.rounds[1].objective, /\[中途插话转向\]/);
      assert.equal(ready.callsBySlot?.planner, 2);
      assert.ok(!statuses.includes('failed') && !statuses.includes('paused'));
      const events = db.listEvents(steerRun.id, 500);
      const applied = events.filter((event) => event.title.includes('已中断当前子调用并实时转向'));
      assert.deepEqual(applied.map((event) => event.content), [steer, '将批次边界纳入交付']);
      assert.equal(events.filter((event) => event.title.includes('已输出顶层架构与契约')).length, 1);
      assert.equal(events.filter((event) => event.title.includes('出具终局算法与核心安全签发报告')).length, 1);
      console.log('[E2E] PASS: Immediate steer aborts planning and final audit, promotes queue item, and restarts cleanly');
    } finally {
      orchestrator.off('run_updated', capture);
    }

    const finalRun = await create('late-audit', '实现空数组保护');
    await waitForRunStatus(orchestrator, db, finalRun.id, ['final_auditing']);
    await orchestrator.sendRunMessage(finalRun.id, { prompt: '在终审期间排队补充聚合功能' });
    const finalReady = await waitForRunStatus(orchestrator, db, finalRun.id, ['ready_to_merge']);
    assert.deepEqual(finalReady.pendingQueue, []);
    assert.equal(finalReady.rounds[1].status, 'passed');
    const finalEvents = db.listEvents(finalRun.id, 500);
    assert.equal(finalEvents.filter((event) => event.title.includes('出具终局算法与核心安全签发报告')).length, 2);

    const planOnly = await create('plan-only', '先制定评分方案', {
      stageConfig: {
        enablePlanning: true,
        enablePlanAudit: false,
        enableMainExecution: false,
        executionStyle: 'lead_only',
        enableArchReview: false,
        enableAlgoReview: false,
        enableClaudeReview: false,
        enableFinalAudit: false,
      },
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, requirePlanApproval: true, autoMergeOnPass: false },
    });
    await waitForRunStatus(orchestrator, db, planOnly.id, ['waiting_plan_approval']);
    const waiting = await orchestrator.sendRunMessage(planOnly.id, { prompt: '确认后实现增量汇总' });
    assert.equal(waiting.status, 'waiting_plan_approval');
    assert.equal(waiting.pendingQueue?.length, 1);
    await orchestrator.approvePlanAndContinue(planOnly.id);
    const planReady = await waitForRunStatus(orchestrator, db, planOnly.id, ['ready_to_merge']);
    assert.deepEqual(planReady.pendingQueue, []);
    assert.deepEqual(planReady.finalChangedFiles, ['frontend/direct-followup.ts']);
    console.log('[E2E] PASS: Queue drains after Stage 4 with a fresh audit and at the plan-only approval gate');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function testDesktopToastSmokeNoOp(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-e2e-toast-smoke-'));
  const electronStub = `data:text/javascript,${encodeURIComponent(`
    export const calls = [];
    const recordCall = (name) => () => { calls.push(name); };
    export const app = { get isPackaged() { calls.push('app.isPackaged'); return true; } };
    export const nativeImage = { createFromBitmap: recordCall('nativeImage.createFromBitmap') };
    export const shell = { writeShortcutLink: recordCall('shell.writeShortcutLink') };
    export class Notification {
      static isSupported() { calls.push('Notification.isSupported'); return true; }
      constructor() { calls.push('Notification'); }
    }
  `)}`;
  try {
    register(`data:text/javascript,${encodeURIComponent(`
      export function resolve(specifier, context, nextResolve) {
        if (specifier === 'electron' && context.parentURL?.endsWith('/electron/desktopToast.ts')) {
          return { url: ${JSON.stringify(electronStub)}, shortCircuit: true };
        }
        return nextResolve(specifier, context);
      }
    `)}`);
    const { DesktopToastManager } = await import('../electron/desktopToast.ts');
    const { calls } = await import(electronStub) as { calls: string[] };
    const manager = new DesktopToastManager({
      isSmokeTest: true,
      dataRoot: root,
      getTray: () => { calls.push('getTray'); return null; },
      onToastClick: () => { calls.push('onToastClick'); },
    });
    const payload: DesktopToastPayload = {
      id: 'smoke-toast',
      kind: 'success',
      title: '系统通知连通性测试',
      body: '烟雾测试',
      timestamp: new Date().toISOString(),
    };

    manager.show(payload);
    manager.handleBalloonClick();
    manager.destroy();
    manager.show(payload);
    manager.handleBalloonClick();

    assert.deepEqual(calls, []);
    assert.deepEqual(fs.readdirSync(root), []);
    console.log('[E2E] PASS: DesktopToastManager smoke mode skips OS notification, registration, and tray calls');
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

function testDesktopToastSettingsPersistence(): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-e2e-toast-settings-'));
  const dbPath = path.join(root, 'state.sqlite');
  const db = new HubDatabase(dbPath);
  const readReopenedSettings = () => {
    const reopened = new HubDatabase(dbPath);
    try {
      return reopened.getConfig().notificationSettings;
    } finally {
      reopened.close();
    }
  };
  try {
    assert.equal(db.getConfig().notificationSettings.enableDesktopToast, true);
    db.saveConfig({ notificationSettings: { ...DEFAULT_NOTIFICATION_SETTINGS, enabled: false } });
    const storage = new DatabaseSync(dbPath);
    try {
      const { enableDesktopToast: _omitted, ...legacySettings } = db.getConfig().notificationSettings;
      storage.prepare('UPDATE kv_settings SET value = ? WHERE key = ?').run(
        JSON.stringify({ notificationSettings: legacySettings }), 'app_config',
      );
    } finally {
      storage.close();
    }
    const legacyDefaults = readReopenedSettings();
    assert.equal(legacyDefaults.enableDesktopToast, true);
    for (const enableDesktopToast of [false, true]) {
      db.saveConfig({ notificationSettings: { ...db.getConfig().notificationSettings, enableDesktopToast } });
      assert.deepEqual(readReopenedSettings(), { ...legacyDefaults, enableDesktopToast });
    }
    console.log('[E2E] PASS: Desktop toast defaults on for legacy SQLite rows and persists independently of QQ push');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

function minimalWorkflow(): WorkflowGraph {
  return { id: 'minimal', name: '单节点基线', nodes: [makeWorkflowNode('task_input', 'task'),
    makeWorkflowNode('coder', 'neon', 0, 0, 'Neon', { modelSpecId: 'neon' }),
    makeWorkflowNode('delivery_output', 'delivery', 0, 0, '交付', { enableFinalAudit: false })],
    edges: [{ id: 'task-neon', source: 'task', sourcePort: 'task', target: 'neon', targetPort: 'task' },
      { id: 'neon-delivery', source: 'neon', sourcePort: 'workspace', target: 'delivery', targetPort: 'workspace' }] };
}

function testWorkflowShareCodec(): void {
  const graph = structuredClone(BUILTIN_WORKFLOW_TEMPLATES[0]);
  graph.id = 'custom-workflow';
  graph.name = '跨端工作流 / α';
  const coder = graph.nodes.find((node) => node.id === 'astra')!;
  const verify = graph.nodes.find((node) => node.id === 'verify')!;
  coder.x += 73;
  coder.y -= 21;
  coder.bypassed = true;
  coder.config.customPrompt = '仅实现中文任务；保留接口与 Unicode ✨。';
  verify.config.commands = ['Write-Output "验证成功"'];
  const injected = Object.assign(graph, { repoPath: 'C:\\secret-workspace', token: 'private-token-top' });
  Object.assign(coder.config, { customApiKey: 'private-model-key', customBaseUrl: 'https://private.invalid' });
  const bundle = exportShareableWorkflow(injected, { author: '本地作者' });
  assert.match(bundle.shareCode, /^TRIO1:[\w-]+$/);
  assert.doesNotMatch(bundle.json, /(?:private-(?:token|model)|private\.invalid|secret-workspace|customApiKey|customBaseUrl|repoPath)/);
  const expected = normalizeWorkflowGraph(graph);
  expected.nodes.find((node) => node.id === 'verify')!.config.untrustedFromImport = true;
  for (const raw of [bundle.json, bundle.shareCode]) {
    const { graph: imported, warnings } = importShareableWorkflow(raw);
    assert.deepEqual(imported, expected);
    assert.match(warnings.join(' '), /外部终端命令/);
  }
  const cyclic = JSON.parse(bundle.json);
  cyclic.graph.nodes.push(makeWorkflowNode('code_consensus_gate', 'cycle-peer'));
  cyclic.graph.edges.push(
    { id: 'cycle-a', source: 'code-gate', sourcePort: 'workspace', target: 'cycle-peer', targetPort: 'workspace' },
    { id: 'cycle-b', source: 'cycle-peer', sourcePort: 'workspace', target: 'code-gate', targetPort: 'workspace' },
  );
  assert.throws(() => importShareableWorkflow(JSON.stringify(cyclic)), /循环/);
  assert.throws(() => importShareableWorkflow('TRIO1:++?'), /无法读取/);
  for (const template of BUILTIN_WORKFLOW_TEMPLATES) {
    assert.deepEqual(autoLayoutWorkflowGraph(normalizeWorkflowGraph(template)).edges, template.edges);
  }
  // Also exercise content embedded in a field that genuinely belongs to the shared format.
  assert.doesNotMatch(exportShareableWorkflow(graph, {
    description: 'api_key="inline-secret" 路径 C:\\private\\repo 和 /home/test/repo',
  }).json, /inline-secret|private\\\\repo|\/home\/test/);
  console.log('[E2E] PASS: Tiered workflow templates, TRIO1/JSON roundtrip, secret stripping, shell trust and cycle rejection');
}

async function testWorkflowCatalogAndLocalModels(): Promise<void> {
  assert.equal(CATALOG.length, 19);
  for (const preset of CATALOG) {
    const copy = importShareableWorkflow(exportShareableWorkflow(preset).shareCode).graph;
    assertRunnableWorkflow(copy);
    assert.equal(copy.id, preset.id);
  }
  assert.equal(routeWorkflow({ instruction: '修改按钮颜色' }).graph.id, 'quick_edit');
  assert.equal(routeWorkflow({ instruction: '修改登录按钮颜色' }).graph.id, 'quick_edit');
  assert.equal(routeWorkflow({ instruction: '修改登录按钮颜色并更改鉴权逻辑' }).label, '三方全审');
  assert.equal(routeWorkflow({ instruction: '修复空列表崩溃' }).graph.id, 'regression');
  assert.equal(routeWorkflow({ instruction: '新增前后端接口' }).graph.id, 'fullstack');
  assert.equal(routeWorkflow({ instruction: '按论文复现算法' }).graph.id, 'reproduce');
  assert.equal(routeWorkflow({ instruction: '写一个 STM32F4 采集固件' }).graph.id, 'embedded');
  assert.equal(routeWorkflow({ instruction: '跨模块重构' }).graph.id, 'refactor');
  assert.equal(routeWorkflow({ instruction: '修改支付回调' }).label, '三方全审');
  assert.equal(routeWorkflow({ instruction: '新增功能' }).label, '双审');
  const high = routeWorkflow({ instruction: '数据库迁移和支付权限变更', budget: 2 });
  assert.equal(high.label, '三方全审');
  assert.equal(high.graph.nodes.find(node => node.kind === 'delivery_output')?.config.requireVerification, true);
  const empty = await runShellVerification([' ', ''], process.cwd());
  assert.equal(empty.skipped, true);
  assert.equal(empty.passed, false);
  assert.ok(high.warning);
  assert.equal(routeWorkflow({ instruction: '重构', fileCount: 520 }).label, '三方全审');
  assert.equal(routeWorkflow({ instruction: '修改样式', pinnedFiles: ['a', 'b'] }).label, '独立复核');
  assert.equal(localBaseUrl('http://localhost:11434'), 'http://127.0.0.1:11434/v1');
  assert.throws(() => localBaseUrl('https://example.org/v1'), /回环/);
  const db = new HubDatabase(':memory:');
  const requests: { auth?: string; url?: string; payload: Record<string, unknown> }[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const payload = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    requests.push({ url: req.url, auth: req.headers.authorization, payload });
    res.writeHead(payload.model === 'busy' ? 503 : 200, { 'Content-Type': 'application/json' });
    const write = payload.model === 'local-writer' && payload.messages.at(-1).role !== 'tool';
    const message = write ? { role: 'assistant', content: '', tool_calls: [{ id: 'write-1', type: 'function',
      function: { name: 'write_file', arguments: JSON.stringify({ path: 'local.txt', content: 'local-only' }) } }] }
      : { role: 'assistant', content: 'local-ok' };
    if (payload.model === 'router') message.content = JSON.stringify({ id: 'reproduce', risk: JSON.stringify(payload.messages).includes('支付权限变更') ? 'high' : 'normal', confidence: 0.96 });
    if (payload.model === 'unsure') message.content = JSON.stringify({ id: 'reproduce', confidence: 0.35 });
    if (payload.model === 'bad-id') message.content = JSON.stringify({ id: 'imported', confidence: 1 });
    res.end(JSON.stringify(req.method === 'GET' ? { data: [{ id: 'deepseek-local:8b' }] } : { choices: [{ message }] }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const [slug] = await listLocalModels(url);
    const spec = makeLocalModel(url, slug, '', false);
    const keySpec = makeLocalModel(url, 'test-local', 'local-fixture');
    db.saveConfig({ customModels: [spec, keySpec], workflowRouting: 'auto',
      credentials: { ...DEFAULT_CREDENTIALS, deepseekApiKey: 'other-fixture', openaiApiKey: 'other-fixture' } });
    assert.equal(db.getConfig().workflowRouting, 'auto');
    const call = (modelSpecId: string, customModelOverride?: string, writable = false) => invokeRoleAgent({
      db, cwd: process.cwd(), slotId: 'planner', agyBridgeScriptPath: '', purposeTag: 'local-test',
      systemPrompt: 'test', userPrompt: 'hello', writable, allowShellCommands: false,
      binding: { ...createDefaultRoleBindings('cli_sdk').planner, modelSpecId, customModelOverride,
        fallbackModelSpecId: 'astra', fallbackChannel: 'dry_run_sim' },
    });
    assert.equal((await call(spec.id)).finalText, 'local-ok');
    assert.equal(requests[0].url, '/v1/models');
    assert.equal(requests[1].url, '/v1/chat/completions');
    assert.equal(requests[1].payload.model, 'deepseek-local:8b');
    assert.equal(requests[1].auth, undefined);
    assert.equal(requests[1].payload.tools, undefined);
    assert.equal(requests[1].payload.reasoning_effort, undefined);
    await call(keySpec.id);
    assert.equal(requests[2].auth, 'Bearer local-fixture');
    assert.ok(Array.isArray(requests[2].payload.tools));
    await assert.rejects(call(spec.id, undefined, true), /已禁用工具/);
    await assert.rejects(call(spec.id, 'busy'), /503/);
    await assert.rejects(call('local:unbound'), /未绑定/);
    const router = makeLocalModel(url, 'router');
    db.saveConfig({ routingModelId: router.id, customModels: [spec, keySpec, router] });
    assert.equal(db.getConfig().routingModelId, router.id);
    const intent = { instruction: '对齐表三的指标', pinnedFiles: ['private.txt'] };
    const before = requests.length;
    assert.equal((await selectWorkflow(intent, intent.instruction, router, true)).calls, 0);
    assert.equal((await selectWorkflow({ ...intent, budget: 3 }, intent.instruction, router)).calls, 0);
    assert.equal(requests.length, before);
    const routed = await selectWorkflow(intent, '已脱敏任务', router);
    assert.equal(routed.graph.id, 'reproduce');
    assert.equal(routed.decision.source, 'model');
    assert.equal(routed.calls, 1);
    assert.equal(requests.length, before + 1);
    assert.doesNotMatch(JSON.stringify(requests.at(-1)?.payload), /private\.txt|对齐表三/);
    assert.equal(requests.at(-1)?.payload.tools, undefined);
    for (const name of ['unsure', 'bad-id', 'busy', 'invalid-json']) {
      const fallback = await selectWorkflow(intent, intent.instruction, makeLocalModel(url, name));
      assert.equal(fallback.decision.source, 'fallback');
      assert.equal(fallback.graph.id, 'tier1_1');
    }
    const protectedRoute = await selectWorkflow({ instruction: '支付权限变更' }, '支付权限变更', router);
    assert.equal(protectedRoute.decision.source, 'model');
    assert.equal(protectedRoute.graph.nodes.find(node => node.kind === 'delivery_output')?.config.requireVerification, true);
    const graph = structuredClone(CATALOG[0]);
    const coder = graph.nodes.find(node => node.kind === 'coder')!;
    coder.config.modelSpecId = spec.id;
    coder.config.customModelOverride = slug;
    const bundle = exportShareableWorkflow(graph);
    assert.ok(!bundle.json.includes(slug) && !bundle.json.includes(spec.id));
    assertRunnableWorkflow(graph, new Set([spec.id]));
    assert.throws(() => assertRunnableWorkflow(importShareableWorkflow(bundle.json).graph, new Set([spec.id])), /未绑定可用的本地模型/);
    const imported = importShareableNode(exportShareableNode(coder).json);
    assert.equal(imported.node.config.modelSpecId, 'local:unbound');
    assert.match(imported.warnings.join(''), /本地模型/);
    const writer = makeLocalModel(url, 'local-writer');
    db.saveConfig({ customModels: [writer] });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-local-writer-'));
    try {
      const gitMgr = new GitWorktreeManager(path.join(root, 'worktrees'));
      const orchestrator = new ControlPlaneOrchestrator({ db, gitMgr, agyBridgeScriptPath: '' });
      const routing = routeWorkflow({ instruction: '修正文案' });
      routing.graph.nodes.find(node => node.kind === 'coder')!.config.modelSpecId = writer.id;
      const created = await orchestrator.createAndStartRun({ instruction: '修正文案', repoPath: path.join(root, 'repo'),
        workflowGraph: routing.graph, topology: 'scheme_a', roleBindings: createDefaultRoleBindings('cli_sdk'),
        switches: DEFAULT_AUTOMATION_SWITCHES });
      const ready = await waitForRunStatus(orchestrator, db, created.id, ['ready_to_merge']);
      assert.equal(ready.rounds[0].verificationStatus, 'skipped');
      assert.equal(fs.readFileSync(path.join(ready.worktreePath, 'local.txt'), 'utf8'), 'local-only');
      assert.equal(fs.existsSync(path.join(root, 'repo', 'local.txt')), false);
      assert.ok(db.listEvents(created.id).some(event => event.kind === 'tool_call' && event.modelName === writer.displayName));
      assert.equal(requests.filter(request => request.payload.model === 'local-writer').length, 2);
    } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
    console.log('[E2E] PASS: Workflow routing, catalog, local discovery, key isolation, no cloud failover and portable node bindings');
  } finally { server.close(); db.close(); }
}

async function testWorkflowSop(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-sop-graph-'));
  const db = new HubDatabase(path.join(root, 'state.sqlite'));
  const orchestrator = new ControlPlaneOrchestrator({ db, gitMgr: new GitWorktreeManager(path.join(root, 'trees')), agyBridgeScriptPath: '' });
  const repoPath = path.join(root, 'board');
  const instruction = '核对白板重连后的便签状态';
  const switches = { ...DEFAULT_AUTOMATION_SWITCHES, enableAutoSopRouting: true, sopRepeatThreshold: 2, autoMergeOnPass: false };
  const params = { repoPath, instruction, switches, roleBindings: createDefaultRoleBindings('dry_run_sim'), topology: 'scheme_a' as const };
  const ready = (id: string) => waitForRunStatus(orchestrator, db, id, ['ready_to_merge'], 60000);
  try {
    const first = await ready((await orchestrator.createAndStartRun({ ...params, workflowGraph: minimalWorkflow() })).id);
    assert.ok(first.sopCandidateId);
    assert.equal(first.sopSuggestion, undefined);
    assert.equal(matchWorkflowSop(db, instruction, repoPath), null);
    const second = await ready((await orchestrator.createAndStartRun({ ...params, autoRoute: { fileCount: 3 } })).id);
    assert.equal(second.sopSuggestion?.occurrenceCount, 2);
    assert.equal(second.sopSuggestion?.sopId, first.sopCandidateId);
    const preview = orchestrator.previewWorkflowSop(second.id);
    assert.match(preview.pitfallsAndGuards.join(' '), /边界防护/);
    const rejected = structuredClone(second);
    const attempt = structuredClone(rejected.rounds[0].crossReviews[0]);
    attempt.gatePassed = false;
    const report = attempt.workflowReports![0];
    report.approved = false;
    report.findings = [{ id: 'duplicate', reviewer: 'carbon_arch', severity: 'major', category: 'edge_case', file: 'board.ts',
      title: '已删除的便签复活', detail: 'token=fixture-board-only', suggestedFix: '忽略失效移动 token=fixture-board-only' }];
    rejected.rounds[0].crossReviews.unshift(attempt, attempt);
    const checks = synthesizeSopFromRun(rejected).pitfallsAndGuards;
    assert.equal(checks.filter(item => item.includes('忽略失效移动')).length, 1);
    assert.ok(!checks.join('').includes('fixture-board-only'));
    const name = '白板重连回归检查';
    const { sop } = orchestrator.promoteRunToSop(second.id, { name, checks: [0] });
    assert.equal(sop.id, first.sopCandidateId);
    assert.equal(matchWorkflowSop(db, `请${name}`, repoPath)?.id, sop.id);
    assert.equal(matchWorkflowSop(db, instruction, repoPath)?.id, sop.id);
    assert.match(orchestrator.previewSopMatch(name, repoPath, '两端内容一致') ?? '', /DeepSeek/);
    assert.equal(orchestrator.previewSopMatch(name, repoPath, 'token=sample-only'), undefined);
    const variant = { ...sop, id: 'board-version', name: '按版本执行检查', recentTraces: [{ ...sop.recentTraces[0], instruction: '白板版本 v1.0.2 回归测试' }] };
    db.upsertSopPlaybook(variant);
    assert.equal(matchWorkflowSop(db, '白板版本 v1.0.3 回归测试', repoPath)?.id, variant.id);
    db.upsertSopPlaybook({ ...variant, recentTraces: [{ ...variant.recentTraces[0], instruction: '修改支付权限' }] });
    assert.equal(matchWorkflowSop(db, variant.name, repoPath), null);
    db.upsertSopPlaybook({ ...variant, name });
    assert.equal(matchWorkflowSop(db, name, repoPath), null);
    db.deleteSopPlaybook(variant.id);
    assert.equal(matchWorkflowSop(db, name, root), null);
    assert.equal(matchWorkflowSop(db, `${name}并清空数据库`, repoPath), null);
    assert.equal(matchWorkflowSop(db, '核对日历重连后的会议状态', repoPath), null);
    const portable = orchestrator.exportSopSkill(sop.id);
    assert.ok(!portable.includes(repoPath));
    assert.equal(orchestrator.importSopSkill(portable).authorizedForDeepseek, false);
    const resumed = await orchestrator.createAndStartRun({ ...params, instruction: name, autoRoute: { fileCount: 3 },
      acceptance: { criteria: '两端内容一致', command: 'node -e "process.exit(0)"' } });
    assert.equal(resumed.matchedSopId, sop.id);
    assert.equal(resumed.executionMode, 'workflow_graph');
    assert.equal(resumed.sopExecution?.pitfallsAndGuards.length, 1);
    assert.ok(!exportShareableWorkflow(resumed.workflowGraph!).json.includes(sop.pitfallsAndGuards[0]));
    const pending = await waitForRunStatus(orchestrator, db, resumed.id, ['waiting_human_arbitration'], 60000);
    assert.equal(pending.workflowRuntime?.waiting?.kind, 'acceptance');
    assert.equal(pending.deliveryEvidence?.commandStatus, 'passed');
    assert.equal(pending.callsBySlot?.auto_chore, 1);
    assert.ok(pending.callsBySlot?.reviewer_arch);
    assert.equal(pending.rounds[0].crossReviews.at(-1)?.gatePassed, true);
    assert.equal(db.getSopPlaybook(sop.id)?.stats.successCount, 0);
    assert.throws(() => orchestrator.previewWorkflowSop(pending.id), /已通过/);
    await orchestrator.resolveHumanArbitration(resumed.id, 'force_pass_round');
    await ready(resumed.id);
    assert.equal(db.getSopPlaybook(sop.id)?.stats.successCount, 1);
    const skipped = await ready((await orchestrator.createAndStartRun({ ...params, instruction: name,
      autoRoute: { fileCount: 3, skipSop: true } })).id);
    assert.equal(skipped.sopExecution, undefined);
    assert.equal(db.getConfig().defaultSwitches.enableAutoSopRouting, true);
    const fixed = await ready((await orchestrator.createAndStartRun({ ...params, workflowGraph: minimalWorkflow() })).id);
    assert.equal(fixed.matchedSopId, undefined);
    const disabled = await ready((await orchestrator.createAndStartRun({ ...params, autoRoute: { fileCount: 3 },
      switches: { ...switches, enableAutoSopRouting: false } })).id);
    assert.equal(disabled.matchedSopId, undefined);
    db.upsertSopPlaybook({ ...sop, authorizedForDeepseek: false });
    assert.equal(matchWorkflowSop(db, name, repoPath), null);
    await assert.rejects(orchestrator.createAndStartRun({ ...params, explicitSopId: sop.id }), /未授权/);
    console.log('[E2E] PASS: Graph SOP capture, approval, scoped match, real graph review, independent acceptance and revocation');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function testIndependentDelivery(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-acceptance-'));
  const db = new HubDatabase(path.join(root, 'state.sqlite'));
  const gitMgr = new GitWorktreeManager(path.join(root, 'worktrees'), async dir => dir.startsWith(root + path.sep));
  const orchestrator = new ControlPlaneOrchestrator({ db, gitMgr, agyBridgeScriptPath: '' });
  const create = (name: string, criteria: string, command: string, graph?: WorkflowGraph) => orchestrator.createAndStartRun({
    instruction: '修改按钮颜色', repoPath: path.join(root, name), topology: 'scheme_a',
    autoRoute: { fileCount: 2 }, workflowGraph: graph, acceptance: { criteria, command },
    roleBindings: createDefaultRoleBindings('dry_run_sim'), switches: DEFAULT_AUTOMATION_SWITCHES,
  });
  try {
    const task = await create('human', '页面上的按钮应为蓝色',
      `node -e "const fs=require('node:fs'); if (!fs.existsSync('frontend/direct.ts')) process.exit(2); fs.writeFileSync('checked.tmp','ok')"`);
    const pending = await waitForRunStatus(orchestrator, db, task.id, ['waiting_human_arbitration']);
    assert.equal(pending.workflowRuntime?.waiting?.kind, 'acceptance');
    assert.equal(pending.routingDecision?.source, 'rules');
    assert.equal(pending.deliveryEvidence?.commandStatus, 'passed');
    assert.equal(pending.deliveryEvidence?.decision, 'pending');
    assert.ok(!fs.existsSync(path.join(pending.worktreePath, 'checked.tmp')));
    assert.equal(pending.deliveryEvidence?.sha, await runGit(['rev-parse', 'HEAD'], pending.worktreePath));
    await assert.rejects(orchestrator.mergeRunToMainRepo(task.id), /交付验收/);
    await orchestrator.resolveHumanArbitration(task.id, 'force_pass_round');
    const approved = await waitForRunStatus(orchestrator, db, task.id, ['ready_to_merge']);
    assert.equal(approved.deliveryEvidence?.decision, 'accepted');
    assert.equal(canAutoMerge(approved), false);
    fs.writeFileSync(path.join(approved.worktreePath, 'new-change.txt'), 'changed');
    const stale = await orchestrator.mergeRunToMainRepo(task.id);
    assert.equal(stale.status, 'waiting_human_arbitration');
    assert.equal(stale.deliveryEvidence, undefined);
    await orchestrator.resolveHumanArbitration(task.id, 'retry_more_loops');
    const refreshed = await waitForRunStatus(orchestrator, db, task.id, ['waiting_human_arbitration']);
    assert.notEqual(refreshed.deliveryEvidence?.sha, approved.deliveryEvidence?.sha);
    assert.equal(refreshed.deliveryEvidence?.decision, 'pending');
    await orchestrator.resolveHumanArbitration(task.id, 'retry_more_loops', '请重新核对配色');
    const reworked = await waitForRunStatus(orchestrator, db, task.id, ['waiting_human_arbitration']);
    assert.equal(reworked.deliveryEvidence?.decision, 'pending');
    assert.equal(reworked.nodeStates?.coder.attempt, 2);
    await orchestrator.resolveHumanArbitration(task.id, 'force_pass_round');
    await waitForRunStatus(orchestrator, db, task.id, ['ready_to_merge']);
    assert.equal((await orchestrator.mergeRunToMainRepo(task.id)).status, 'completed_merged');

    const bad = await create('bad', '', 'exit 9', minimalWorkflow());
    const failed = await waitForRunStatus(orchestrator, db, bad.id, ['waiting_human_arbitration']);
    assert.equal(failed.routingDecision, undefined);
    assert.equal(failed.deliveryEvidence?.commandStatus, 'failed');
    await orchestrator.resolveHumanArbitration(bad.id, 'force_pass_round');
    const waived = await waitForRunStatus(orchestrator, db, bad.id, ['ready_to_merge']);
    assert.equal(waived.deliveryEvidence?.decision, 'waived');
    assert.equal(waived.deliveryEvidence?.commandStatus, 'failed');
    assert.equal(canAutoMerge(waived), false);

    const repo = path.join(root, 'drift');
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(repo, 'existing.test.ts'), 'original');
    const edited = minimalWorkflow();
    edited.nodes[1].config.postVerifyCommands = [`node -e "require('node:fs').writeFileSync('existing.test.ts','changed')"`];
    const changed = await create('drift', '', 'exit 0', edited);
    const blocked = await waitForRunStatus(orchestrator, db, changed.id, ['waiting_human_arbitration']);
    assert.equal(blocked.deliveryEvidence?.commandStatus, 'blocked');
    assert.deepEqual(blocked.deliveryEvidence?.changedChecks, ['existing.test.ts']);
    assert.deepEqual(blocked.rounds[0].verificationSources, ['workflow']);
    assert.equal(canAutoMerge(blocked), false);
    assert.equal(fs.readFileSync(path.join(repo, 'existing.test.ts'), 'utf8'), 'original');
    await assert.rejects(create('credential', '', 'token=fixture-secret'), /明文凭据/);
    console.log('[E2E] PASS: Locked delivery criteria, clean checkout, evidence drift, rework, waivers and merge protection');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function testExecutableWorkflowGraphs(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-workflow-e2e-'));
  const db = new HubDatabase(path.join(root, 'state.sqlite'));
  const gitMgr = new GitWorktreeManager(path.join(root, 'worktrees'));
  const orchestrator = new ControlPlaneOrchestrator({ db, gitMgr, agyBridgeScriptPath: '' });
  const create = (graph: WorkflowGraph, instruction: string, name: string) => orchestrator.createAndStartRun({
    instruction, workflowGraph: graph, repoPath: path.join(root, name), topology: 'scheme_a',
    roleBindings: createDefaultRoleBindings('dry_run_sim'), switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false },
  });
  try {
    assert.equal(BUILTIN_WORKFLOW_TEMPLATES.length, 12);
    assert.equal(BUILTIN_WORKFLOW_TEMPLATES[0].id, 'trio_full_rigor');
    for (const [index, group] of [WORKFLOW_TIER_CATALOG.tier1, WORKFLOW_TIER_CATALOG.tier2.astra,
      WORKFLOW_TIER_CATALOG.tier2.fable, WORKFLOW_TIER_CATALOG.tier3].entries()) {
      for (const [branch, preset] of group.entries()) {
        normalizeWorkflowGraph(preset);
        assert.equal(preset.nodes.filter((n) => n.kind === 'coder').length, branch === 2 ? 2 : 1);
        assert.equal(preset.nodes.filter((n) => n.kind === 'reviewer').length, [1, 3, 3, 5][index]);
        assert.equal(preset.nodes.find((n) => n.id === 'planner')?.config.modelSpecId, 'carbon');
        for (const n of preset.nodes.filter((n) => ['coder', 'commander'].includes(n.kind))) {
          assert.ok(preset.edges.some((e) => e.source === 'tools' && e.target === n.id && e.targetPort === 'tools'));
        }
      }
    }
    assert.equal(db.resolveModelSpec('fable').displayName, 'Claude Fable 5.2');
    assert.equal(db.resolveModelSpec('terra').cliModelId, 'gpt-6.3-astra');
    const split = structuredClone(WORKFLOW_TIER_CATALOG.tier2.fable[2]);
    split.nodes.find((n) => n.id === 'plan-gate')!.config.requireHumanApproval = false;
    const dispatched = await create(split, '并行完成后端与前端', 'dispatch');
    const merged = await waitForRunStatus(orchestrator, db, dispatched.id, ['ready_to_merge'], 90000);
    assert.equal(merged.finalAudit?.auditorModel, 'Claude Fable 5.2');
    assert.deepEqual(merged.rounds[0].verificationSources, ['plan']);
    assert.equal(canAutoMerge(merged), false);
    assert.deepEqual(merged.finalChangedFiles?.sort(), ['backend/service.ts', 'frontend/client.ts']);
    for (const id of ['astra', 'opus']) assert.equal(merged.nodeStates?.[id].status, 'passed');
    console.log('[E2E] PASS: 12 tier presets, Fable final audit and independent Astra/Opus worktree dispatch');

    const design = routeWorkflow({ instruction: '新增仪表盘页面' }).graph;
    design.nodes.find(node => node.id === 'plan-gate')!.config.requireHumanApproval = false;
    const designRun = await create(design, '新增仪表盘页面', 'design');
    const delivered = await waitForRunStatus(orchestrator, db, designRun.id, ['ready_to_merge'], 60_000);
    assert.deepEqual(delivered.finalChangedFiles, ['frontend/direct.ts']);
    assert.match(delivered.finalDiffPatch ?? '', /claude-opus-5-5/);
    assert.equal(delivered.finalAudit?.auditorModel, 'GPT-6.3 Astra');
    console.log('[E2E] PASS: Opus implements the UI and GPT-6.3 Astra performs final review');

    const custom = minimalWorkflow();
    const advisor = makeWorkflowNode('custom_agent', 'advisor', 0, 0, '分析顾问', {
      customInputs: ['task'], customPrompt: '精确分析输入。', promptMode: 'override',
      userPromptTemplate: '模板任务={{task}}', postVerifyCommands: [`node -e "require('fs').writeFileSync('post.txt','ok')"`],
    });
    assert.deepEqual(getNodeSockets(advisor).inputs.map((p) => p.id), ['task']);
    const oldTool = makeWorkflowNode('custom_agent', 'saved-tool', 0, 0, '旧版按需工具', {
      executionRole: 'tool', customInputs: ['task', 'tools'],
    });
    const restoredTool = importShareableNode(exportShareableNode(oldTool).shareCode).node;
    assert.deepEqual(getNodeSockets(restoredTool).inputs, []);
    assert.deepEqual(getNodeSockets(restoredTool).outputs.map((p) => p.id), ['tool_bus']);
    assert.throws(() => normalizeWorkflowGraph({ ...custom, nodes: [...custom.nodes, restoredTool],
      edges: [...custom.edges, { id: 'invalid-tool-input', source: 'task', sourcePort: 'task', target: oldTool.id, targetPort: 'task' }],
    }), /端口/);
    const nodeBundle = exportShareableNode(advisor);
    assert.match(nodeBundle.shareCode, /^TRIONODE1:/);
    for (const raw of [nodeBundle.json, nodeBundle.shareCode]) {
      const decoded = importShareableNode(raw);
      assert.equal(decoded.node.config.untrustedFromImport, true);
      assert.deepEqual(decoded.node, { ...advisor, config: { ...advisor.config, untrustedFromImport: true } });
      assert.equal(decoded.warnings.length, 1);
    }
    assert.throws(() => exportShareableNode({ ...advisor, config: { blockedWritePrefixes: ['../parent'] } }), /相对路径/);
    custom.nodes.push(advisor);
    custom.edges[0].target = 'advisor';
    custom.edges.push({ id: 'advisor-worker', source: 'advisor', sourcePort: 'directive', target: 'neon', targetPort: 'directive' });
    const importedCustom = importShareableWorkflow(exportShareableWorkflow(custom).json).graph;
    const secretNode = exportShareableNode({ ...advisor, title: '顾问 fixtures-only-key', config: {
      ...advisor.config, subtitle: '位置 C:\\private\\project', toolDescription: 'fixtures-only-key' } }, {}, ['fixtures-only-key']);
    assert.doesNotMatch(secretNode.json, /fixtures-only-key|private/);
    const oldDefault = structuredClone(BUILTIN_WORKFLOW_TEMPLATES[0]);
    oldDefault.name = 'Trio 全流程三方共审 · 默认';
    const oldEng = oldDefault.nodes.find((n) => n.id === 'eng')!;
    oldEng.title = 'Claude Opus 工程安全审';
    oldEng.config = { ...oldEng.config, modelSpecId: 'claude-opus-5-5', customPrompt: '我的安全规则', thinkingLevel: 'max', channel: 'api_harness' };
    db.saveConfig({ activeWorkflowGraph: oldDefault, savedCustomNodes: [advisor, advisor] });
    const restored = db.getConfig();
    assert.equal(restored.savedCustomNodes?.length, 1);
    assert.deepEqual(restored.activeWorkflowGraph?.nodes.find((n) => n.id === 'eng')?.config, { ...oldEng.config, modelSpecId: 'fable' });
    const trial = await create(importedCustom, '输入标记', 'advisor');
    const trialDone = await waitForRunStatus(orchestrator, db, trial.id, ['ready_to_merge']);
    assert.match(trialDone.workflowRuntime?.outputs.advisor.directive ?? '', /模板任务=输入标记/);
    assert.equal(fs.existsSync(path.join(trialDone.worktreePath, 'post.txt')), false);
    assert.match(trialDone.workflowRuntime?.outputs.advisor.verify_log?.[0].text ?? '', /尚未确认信任/);
    // Capture the actual API envelope, including the explicit system override and the attached tool declaration.
    let request: { model: string; messages: Array<{ role: string; content: string }>;
      tools: Array<{ function: { name: string; description: string } }> } | undefined;
    const provider = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '仅负责前端：完成界面。' } }] }));
    });
    await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
    try {
      db.saveConfig({ credentials: { ...db.getConfig().credentials, openaiApiKey: 'fixture-key',
        openaiBaseUrl: 'http://127.0.0.1:' + (provider.address() as AddressInfo).port } });
      const confirmed = importedCustom.nodes.find((n) => n.id === 'advisor')!;
      Object.assign(confirmed.config, { untrustedFromImport: false, writable: true, blockedWritePrefixes: ['secrets'],
        channel: 'api_harness', customModelOverride: 'advisor-override', customInputs: ['task', 'tools'], allowMcpTools: true });
      importedCustom.nodes.push(makeWorkflowNode('custom_agent', 'advice-tool', 0, 0, '检查契约',
        { executionRole: 'tool', toolName: 'inspect_contract', toolDescription: '仅检查公开契约' }));
      importedCustom.edges.push({ id: 'advice-tools', source: 'advice-tool', sourcePort: 'tool_bus', target: 'advisor', targetPort: 'tools' });
      const actual = await create(importedCustom, '回环验收', 'advisor-api');
      const done = await waitForRunStatus(orchestrator, db, actual.id, ['ready_to_merge']);
      assert.equal(request?.model, 'advisor-override');
      assert.equal(request?.messages[0].content, '精确分析输入。');
      assert.match(request?.messages[1].content ?? '', /模板任务=回环验收/);
      assert.equal(request?.tools.find((t) => t.function.name === 'inspect_contract')?.function.description, '仅检查公开契约');
      assert.ok(!request?.tools.some((t) => t.function.name === 'run_command'));
      assert.match(fs.readFileSync(path.join(done.worktreePath, 'post.txt'), 'utf8'), /ok/);
      assert.equal(done.workflowRuntime?.outputs.advisor.workspace?.verifications.at(-1)?.passed, true);
    } finally { provider.close(); }
    const denied = minimalWorkflow();
    denied.nodes[1].config.blockedWritePrefixes = ['secrets'];
    const forbidden = await create(denied, '[SIM_WRITE_BLOCKED]', 'deny');
    const failed = await waitForRunStatus(orchestrator, db, forbidden.id, ['failed']);
    assert.match(failed.nodeStates?.neon.summary ?? '', /Scope Guard/);
    assert.equal(fs.existsSync(path.join(failed.worktreePath, 'secrets/blocked.txt')), false);
    denied.nodes[1].config.blockedWritePrefixes = ['frontend'];
    const escaped = await create(denied, '验证提交前的实际文件范围', 'deny-native-write');
    const rolledBack = await waitForRunStatus(orchestrator, db, escaped.id, ['failed']);
    assert.match(rolledBack.nodeStates?.neon.summary ?? '', /Scope Guard/);
    assert.equal(fs.existsSync(path.join(rolledBack.worktreePath, 'frontend/direct.ts')), false);
    console.log('[E2E] PASS: Custom advisor and reviewer roles, API prompt override, scoped tools, verified node imports and sandbox rollback');
    const graph = structuredClone(BUILTIN_WORKFLOW_TEMPLATES[0]);
    graph.id = 'custom-4-reviewers';
    graph.nodes.push(makeWorkflowNode('custom_agent', 'sql', 0, 0, '自定义第 4 位 · SQL 专项',
      { executionRole: 'reviewer', modelSpecId: 'fable', auditFocus: 'custom' }));
    for (const edge of graph.edges.filter((edge) => edge.source === 'eng' || edge.target === 'eng')) {
      graph.edges.push({ ...edge, id: edge.id + '-sql', source: edge.source === 'eng' ? 'sql' : edge.source,
        target: edge.target === 'eng' ? 'sql' : edge.target });
    }
    graph.nodes.find((node) => node.id === 'verify')!.config.commands = ['echo "graph verification marker"'];
    const saved = db.saveConfig({ activeWorkflowGraph: graph, savedWorkflowGraphs: [graph, graph] });
    assert.equal(saved.savedWorkflowGraphs?.length, 1);
    assert.deepEqual(db.getConfig().activeWorkflowGraph, normalizeWorkflowGraph(graph));
    const activeCounts = new Map<string, number>();
    const states = new Map<string, Set<string>>();
    const observe = (run: TaskRun) => {
      activeCounts.set(run.id, Math.max(activeCounts.get(run.id) ?? 0, run.activeNodeIds?.length ?? 0));
      for (const [id, state] of Object.entries(run.nodeStates ?? {})) {
        const seen = states.get(id) ?? new Set<string>();
        seen.add(state.status);
        states.set(id, seen);
      }
    };
    orchestrator.on('run_updated', observe);
    const created = await create(graph, '构建有边界处理的任务评分服务 [SIM_PLAN_REJECT_ONCE]', 'rigorous');
    const waiting = await waitForRunStatus(orchestrator, db, created.id, ['waiting_plan_approval'], 60_000);
    assert.equal(waiting.executionMode, 'workflow_graph');
    assert.equal(waiting.planConsensusPassed, true);
    assert.equal(waiting.planAuditHistory?.length, 2);
    assert.equal(waiting.planAuditHistory[0].consensusPassed, false);
    assert.equal(waiting.planAuditHistory[1].workflowReports?.length, 2);
    assert.equal(waiting.nodeStates?.['plan-gate'].status, 'waiting');
    assert.equal(waiting.nodeStates?.astra.status, 'pending');
    await orchestrator.approvePlanAndContinue(created.id);
    const result = await waitForRunStatus(orchestrator, db, created.id, ['ready_to_merge'], 90_000);
    orchestrator.off('run_updated', observe);
    const reviews = result.rounds[0].crossReviews;
    assert.equal(reviews.length, 2);
    assert.deepEqual(reviews.map((review) => review.gatePassed), [false, true]);
    assert.equal(reviews[1].workflowReports?.length, 4);
    assert.ok(reviews[0].workflowReports?.every((report) => !report.approved));
    assert.ok(reviews[1].workflowReports?.every((report) => report.approved));
    assert.equal(reviews[1].workflowReports?.find((report) => report.workflowNodeId === 'sql')?.workflowNodeTitle, '自定义第 4 位 · SQL 专项');
    assert.match(reviews[1].verificationOutput, /graph verification marker/);
    assert.ok((activeCounts.get(created.id) ?? 0) >= 4, 'Four review nodes should run concurrently');
    assert.ok(states.get('code-gate')?.has('reworking'));
    assert.ok(states.get('tools')?.has('running'));
    assert.equal(result.nodeStates?.tools.status, 'passed');
    assert.ok((result.nodeStates?.tools.calls ?? 0) >= 1);
    assert.match(result.rounds[0].autoChoreSummary ?? '', /DeepSeek/);
    assert.ok(result.nodeStates?.delivery.durationMs !== undefined);
    assert.deepEqual(result.activeNodeIds, []);
    assert.equal(result.finalAudit?.passed, true);
    assert.ok(result.finalChangedFiles?.includes('backend/service.ts'));
    assert.equal(fs.existsSync(path.join(result.repoPath, 'backend/service.ts')), false);

    const bypassed: WorkflowGraph = { id: 'bypass-graph', name: '直通分支', nodes: [
      makeWorkflowNode('task_input', 'task'), { ...makeWorkflowNode('planner', 'plan'), bypassed: true },
      makeWorkflowNode('coder', 'coder'), makeWorkflowNode('reviewer', 'review'),
      { ...makeWorkflowNode('code_consensus_gate', 'gate'), bypassed: true },
      makeWorkflowNode('delivery_output', 'delivery', 0, 0, undefined, { enableFinalAudit: false }),
    ], edges: [
      { id: '1', source: 'task', sourcePort: 'task', target: 'plan', targetPort: 'task' },
      { id: '2', source: 'plan', sourcePort: 'plan', target: 'coder', targetPort: 'plan' },
      { id: '3', source: 'coder', sourcePort: 'workspace', target: 'gate', targetPort: 'workspace' },
      { id: '4', source: 'gate', sourcePort: 'workspace', target: 'delivery', targetPort: 'workspace' },
      { id: '5', source: 'coder', sourcePort: 'workspace', target: 'review', targetPort: 'workspace' },
      { id: '6', source: 'review', sourcePort: 'verdict', target: 'gate', targetPort: 'verdicts' },
    ] };
    const fast = await create(bypassed, '直通实现中文需求', 'bypass');
    const fastReady = await waitForRunStatus(orchestrator, db, fast.id, ['ready_to_merge']);
    assert.equal(fastReady.agentCallCount, 1);
    assert.equal(fastReady.nodeStates?.plan.status, 'bypassed');
    assert.equal(fastReady.nodeStates?.gate.status, 'bypassed');
    assert.equal(fastReady.nodeStates?.coder.status, 'passed');
    assert.equal(fastReady.nodeStates?.review.calls, undefined);

    const external = minimalWorkflow();
    external.nodes.push(makeWorkflowNode('shell_verify', 'verify', 0, 0, '验证脚本', {
      commands: [`node -e "require('fs').writeFileSync('workflow-test-marker.txt','confirmed')"`], usePlanVerificationCommands: false,
    }));
    external.edges[1].target = 'verify';
    external.edges.push({ id: 'verify-out', source: 'verify', sourcePort: 'workspace', target: 'delivery', targetPort: 'workspace' });
    const imported = importShareableWorkflow(exportShareableWorkflow(external).shareCode).graph;
    const blocked = await create(imported, '验证导入权限', 'blocked');
    // Enqueue while the initial model turn is active; drain through the same connected subgraph.
    await orchestrator.sendRunMessage(blocked.id, { prompt: '继续实现增量功能', mode: 'queue' });
    const blockedReady = await waitForRunStatus(orchestrator, db, blocked.id, ['ready_to_merge']);
    assert.equal(blockedReady.executionMode, 'workflow_graph');
    assert.equal(blockedReady.rounds.length, 2);
    assert.deepEqual(blockedReady.pendingQueue, []);
    assert.equal(fs.existsSync(path.join(blockedReady.worktreePath, 'workflow-test-marker.txt')), false);
    assert.match(blockedReady.nodeStates?.verify.summary ?? '', /尚未确认信任/);
    assert.equal(blockedReady.nodeStates?.verify.status, 'skipped');
    assert.deepEqual(blockedReady.rounds.map(record => record.verificationStatus), ['skipped', 'skipped']);
    const strict = structuredClone(imported);
    Object.assign(strict.nodes.find(node => node.id === 'delivery')!.config, { requireVerification: true, autoMergeOnPass: true });
    const noTests = await create(strict, '等待人工豁免', 'unverified');
    const missing = await waitForRunStatus(orchestrator, db, noTests.id, ['waiting_human_arbitration']);
    assert.equal(missing.rounds[0].verificationStatus, 'skipped');
    assert.equal(missing.workflowRuntime?.waiting?.kind, 'verify');
    await orchestrator.resolveHumanArbitration(noTests.id, 'force_pass_round');
    const waived = await waitForRunStatus(orchestrator, db, noTests.id, ['ready_to_merge']);
    assert.equal(waived.rounds[0].verificationStatus, 'waived');
    assert.throws(() => orchestrator.previewWorkflowSop(waived.id), /豁免/);
    assert.equal(waived.nodeStates?.verify.status, 'waived');
    assert.equal(fs.existsSync(path.join(waived.worktreePath, 'workflow-test-marker.txt')), false);
    console.log('[E2E] PASS: Skipped verification is not a pass, strict delivery pauses and waived checks do not auto-merge');
    imported.nodes.find((node) => node.id === 'verify')!.config.untrustedFromImport = false;
    const trusted = await create(imported, '验证人工确认', 'trusted');
    const trustedReady = await waitForRunStatus(orchestrator, db, trusted.id, ['ready_to_merge']);
    assert.equal(trustedReady.rounds[0].verificationStatus, 'passed');
    assert.match(fs.readFileSync(path.join(trustedReady.worktreePath, 'workflow-test-marker.txt'), 'utf8'), /confirmed/);
    const verifier = imported.nodes.find((node) => node.id === 'verify')!;
    verifier.config.commands = ['exit 9'];
    const needsArbitration = await create(imported, '验证失败时等待人工处理', 'arbitration');
    const fault = await waitForRunStatus(orchestrator, db, needsArbitration.id, ['waiting_human_arbitration']);
    assert.equal(fault.workflowRuntime?.waiting?.kind, 'verify');
    assert.equal(fault.rounds[0].verificationStatus, 'failed');
    await orchestrator.resolveHumanArbitration(needsArbitration.id, 'retry_more_loops');
    const secondFault = await waitForRunStatus(orchestrator, db, needsArbitration.id, ['waiting_human_arbitration']);
    assert.equal(secondFault.nodeStates?.verify.attempt, 2);
    await orchestrator.resolveHumanArbitration(needsArbitration.id, 'force_pass_round');
    const accepted = await waitForRunStatus(orchestrator, db, needsArbitration.id, ['ready_to_merge']);
    assert.equal(accepted.nodeStates?.verify.summary, '人工确认放行');
    assert.equal(accepted.rounds[0].verificationStatus, 'waived');

    const parallel = minimalWorkflow();
    const neon = parallel.nodes.find((node) => node.id === 'neon')!;
    neon.config.allowedWritePrefixes = ['frontend'];
    parallel.nodes.push(makeWorkflowNode('coder', 'astra', 350, 500, '并行后端', {
      allowedWritePrefixes: ['backend'], isolatedWorktree: true,
    }));
    parallel.edges.push(
      { id: 'astra-task', source: 'task', sourcePort: 'task', target: 'astra', targetPort: 'task' },
      { id: 'astra-work', source: 'astra', sourcePort: 'workspace', target: 'delivery', targetPort: 'workspace' },
    );
    orchestrator.on('run_updated', observe);
    const dual = await create(parallel, '并行落地前端与后端', 'dual');
    const dualReady = await waitForRunStatus(orchestrator, db, dual.id, ['ready_to_merge']);
    orchestrator.off('run_updated', observe);
    assert.ok((activeCounts.get(dual.id) ?? 0) >= 2);
    assert.deepEqual(dualReady.finalChangedFiles?.sort(), ['backend/service.ts', 'frontend/direct.ts']);
    assert.match(await runGit(['log', '-2', '--merges', '--format=%s'], dualReady.worktreePath), /并行后端/);
    console.log('[E2E] PASS: Graph plan approval, four concurrent reviewers, rework, tool node, bypass, imported shell trust, queue drain, arbitration, and parallel Git worktrees');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function testGraphFinalAuditSteerAndQueue(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-graph-steer-'));
  const db = new HubDatabase(path.join(root, 'state.sqlite'));
  const orchestrator = new ControlPlaneOrchestrator({
    db, gitMgr: new GitWorktreeManager(path.join(root, 'worktrees')), agyBridgeScriptPath: '',
  });
  try {
    const graph = minimalWorkflow();
    graph.nodes.find((node) => node.id === 'delivery')!.config.enableFinalAudit = true;
    graph.nodes.push(makeWorkflowNode('shell_verify', 'verify', 0, 0, '验证增量轮次', {
      commands: ['echo "audit92-verify"'], usePlanVerificationCommands: false,
    }));
    graph.edges[1].target = 'verify';
    graph.edges.push({ id: 'verify-delivery', source: 'verify', sourcePort: 'workspace', target: 'delivery', targetPort: 'workspace' });
    const created = await orchestrator.createAndStartRun({
      instruction: '[SIM_SLOW_TURN] 实现汇总功能',
      workflowGraph: graph, repoPath: path.join(root, 'repo'), topology: 'scheme_a',
      roleBindings: createDefaultRoleBindings('dry_run_sim'),
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false },
    });
    await orchestrator.sendRunMessage(created.id, { prompt: '排队增加批次统计', mode: 'queue' });
    const auditing = await waitForRunStatus(orchestrator, db, created.id, ['final_auditing']);
    assert.equal(auditing.nodeStates?.delivery.status, 'running');
    await orchestrator.sendRunMessage(created.id, { prompt: '立即补充空值防护', mode: 'steer' });
    const result = await waitForRunStatus(orchestrator, db, created.id, [
      'ready_to_merge', 'waiting_plan_approval', 'waiting_human_arbitration',
    ], 60_000);
    assert.equal(result.executionMode, 'workflow_graph', 'Final-audit steer and dequeue must keep graph execution mode');
    assert.equal(result.status, 'ready_to_merge');
    assert.equal(result.workflowRuntime?.roundIndex, 2);
    assert.deepEqual(result.followUps?.map((entry) => [entry.roundIndex, entry.prompt]), [
      [2, '立即补充空值防护'], [3, '排队增加批次统计'],
    ]);
    assert.deepEqual(result.pendingQueue, []);
    assert.equal(result.rounds[1].title, 'Round 2 · 中途插话转向');
    assert.equal(result.rounds[2].title, 'Round 3 · 队列续接指令');
    assert.match(result.finalDiffPatch ?? '', /computeDirectFollowUpRound2[\s\S]*computeDirectFollowUpRound3/);
    assert.equal(db.listEvents(created.id, 150).filter((event) =>
      event.kind === 'command' && event.title === '验证增量轮次').length, 3);
    assert.equal(result.nodeStates?.delivery.status, 'passed');
    assert.equal(result.finalAudit?.passed, true);
    console.log('[E2E] PASS: Workflow graph mode, coder, verification and delivery survive final-audit steer and queue drain');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function testGraphCommanderBypassAndFollowUps(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-graph-bypass-followup-'));
  const db = new HubDatabase(path.join(root, 'state.sqlite'));
  const orchestrator = new ControlPlaneOrchestrator({
    db, gitMgr: new GitWorktreeManager(path.join(root, 'worktrees')), agyBridgeScriptPath: '',
  });
  const create = (graph: WorkflowGraph, repo: string) => orchestrator.createAndStartRun({
    instruction: '实现带空输入防护的优先级服务', workflowGraph: graph,
    repoPath: path.join(root, repo), topology: 'scheme_a', roleBindings: createDefaultRoleBindings('dry_run_sim'),
    switches: { ...DEFAULT_AUTOMATION_SWITCHES, autoMergeOnPass: false },
  });
  try {
    const graph = structuredClone(BUILTIN_WORKFLOW_TEMPLATES[0]);
    graph.nodes.find((node) => node.id === 'commander')!.bypassed = true;
    // Route the plan through the bypassed directive source, and keep one code reviewer on a separate plan branch.
    graph.edges = graph.edges.filter((edge) => !(edge.target === 'astra' && edge.targetPort === 'plan') &&
      !(edge.target === 'eng' && edge.source === 'verify'));
    const created = await create(graph, 'commander-bypassed');
    await waitForRunStatus(orchestrator, db, created.id, ['waiting_plan_approval']);
    await orchestrator.approvePlanAndContinue(created.id);
    const ready = await waitForRunStatus(orchestrator, db, created.id, ['ready_to_merge', 'waiting_human_arbitration'], 60_000);
    assert.equal(ready.nodeStates?.commander.status, 'bypassed');
    assert.equal(ready.nodeStates?.commander.calls, undefined);
    assert.equal(ready.nodeStates?.astra.status, 'passed', 'A bypassed commander must not bypass its coder');
    assert.equal(ready.status, 'ready_to_merge');
    assert.equal(ready.executionMode, 'workflow_graph');
    assert.ok(fs.existsSync(path.join(ready.worktreePath, 'backend/service.ts')));
    assert.match(ready.rounds[0].crossReviews.at(-1)?.verificationOutput ?? '', /smoke verification ok/);

    const pending = await orchestrator.sendRunMessage(created.id, { prompt: '补充增量统计' });
    assert.equal(pending.executionMode, 'workflow_graph', 'Follow-up on ready_to_merge must keep graph execution mode');
    const followUp = await waitForRunStatus(orchestrator, db, created.id, ['ready_to_merge'], 60_000);
    assert.equal(followUp.executionMode, 'workflow_graph');
    assert.equal(followUp.workflowRuntime?.roundIndex, 1);
    assert.equal(followUp.followUps?.[0].roundIndex, 2);
    assert.equal(followUp.callsBySlot?.planner, ready.callsBySlot?.planner);
    assert.equal(followUp.nodeStates?.astra.status, 'passed');
    assert.equal(followUp.rounds[0].verificationStatus, 'passed');
    assert.equal(followUp.nodeStates?.verify.status, 'passed');
    assert.equal(followUp.rounds[1].verificationStatus, 'passed');
    assert.deepEqual(followUp.rounds[1].verificationSources, ['plan']);
    assert.notEqual(followUp.nodeStates?.verify.startedAt, ready.nodeStates?.verify.startedAt);
    assert.match(followUp.nodeStates?.verify.summary ?? '', /smoke verification ok/);
    assert.equal(followUp.nodeStates?.delivery.status, 'passed');
    assert.notEqual(followUp.nodeStates?.eng.startedAt, ready.nodeStates?.eng.startedAt);
    assert.equal(followUp.rounds[1].crossReviews.at(-1)?.workflowReports?.length, 3);
    assert.match(followUp.finalDiffPatch ?? '', /computeFollowUpAdjustmentFollowUp1/);

    const merged = await orchestrator.mergeRunToMainRepo(created.id);
    assert.equal(merged.status, 'completed_merged');
    await orchestrator.sendRunMessage(created.id, { prompt: '合并后补充指标' });
    const afterMerge = await waitForRunStatus(orchestrator, db, created.id, ['ready_to_merge'], 60_000);
    assert.equal(afterMerge.executionMode, 'workflow_graph');
    assert.equal(afterMerge.baselineSha, merged.mergedCommitSha);
    assert.equal(afterMerge.rounds[2].crossReviews.at(-1)?.workflowGateId, 'code-gate');
    assert.equal(afterMerge.rounds[2].verificationStatus, 'passed');
    assert.match(afterMerge.rounds[2].crossReviews.at(-1)?.verificationOutput ?? '', /smoke verification ok/);
    assert.match(afterMerge.finalDiffPatch ?? '', /computeFollowUpAdjustmentFollowUp2/);

    const noCoder = minimalWorkflow();
    noCoder.nodes.find((node) => node.id === 'neon')!.bypassed = true;
    const skipped = await create(noCoder, 'coder-bypassed');
    const skippedResult = await waitForRunStatus(orchestrator, db, skipped.id, ['completed_merged']);
    assert.equal(skippedResult.agentCallCount ?? 0, 0);
    assert.equal(skippedResult.nodeStates?.neon.status, 'bypassed');
    assert.equal(skippedResult.nodeStates?.neon.summary, '上游数据已直通');
    console.log('[E2E] PASS: Bypassed commander forwards its plan, direct coder bypass passes through, and graph follow-ups re-run after readiness and merge');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function main(): Promise<void> {
  await testWorkflowSop();
  await testWorkflowCatalogAndLocalModels();
  await testIndependentDelivery();
  await testGraphFinalAuditSteerAndQueue();
  await testGraphCommanderBypassAndFollowUps();
  testWorkflowShareCodec();
  await testExecutableWorkflowGraphs();
  await testClaudeCliAndSdkFallback();
  await testAnthropicMessagesToolLoop();
  await testTriPartyAudit();
  await testDesktopToastSmokeNoOp();
  testDesktopToastSettingsPersistence();
  await testLiveMessageQueueAndSteer();
  testQqDesktopAutomationScriptHardening();
  testRemoteReplyNotificationSettingsPersistence();
  await testMilestoneFiveRemoteMergeDiscardAndUsage();
  await testMilestoneFiveOneBotAndPassivePolling();
  await testQqInboundSnapshotDeltasAndSimulation();
  await testMilestoneFiveProviderTelemetry();
  await testSchemeBParallelFullLoop();
  await testSchemeACommanderWithHotSwap();
  await testDshMissingActionableError();
  await testDshFileBlockMaterializationAndSandboxGuard();
  await testCustomModelsAndExpandedThinkingLevels();
  await testUniversalSopCrystallizationSkillMdAndBudget();
  await testFiveStage1BackendEnhancements();
  await testSshSftpLoopbackAndSecretRef();
  await testCrashRecoveryAndWorktreeCleaner();
  await testQqBridgeOneBotAndSandboxTool();
  await testMcpStdioAndPrBundleExport();
  await testStageConfigAndPresets();
  await testOnDemandDeepseekTool();
  await testApiDeepseekToolDispatch();
  await testStage1PlanConsensus();
  await testPlanAuditHumanArbitration();
  console.log('[E2E] ALL ORCHESTRATOR TESTS PASSED');
}

main().catch((err) => {
  console.error('[E2E] FAILED:', err);
  process.exit(1);
});
