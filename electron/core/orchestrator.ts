import { compareSopArtifacts, describeSopStep, inspectSopArtifacts } from './sopArtifacts.ts';
import { normalizeArchitecturePlan } from './architecturePlan.ts';
import { selectWorkflow } from './workflowRouter.ts';
import { SCENARIOS, allCodeGatesPassed, canLearnWorkflowSop, publishableCommit, finalAuditRows, supportsWorkflowSop, hasPlanOverride, hasSkippedChecks } from './workflowCatalog.ts';
import { activeModelNodes, assertRunnableWorkflow, executeWorkflowGraphRun, invalidateWorkspaceChecks, prepareNodeReplay, restartWorkflowExecution, workflowConflictTurns, workflowHasPlanner, workflowModelKey } from './graphEngine.ts';
import { checkNodeAccess, nodeSkillCatalog } from './nodeAccess.ts';
import { buildGraphFromLegacyConfig, MAX_HUMAN_REPLY, normalizeWorkflowGraph, type WorkflowGraph } from './workflowGraph.ts';
import { activeCodeReviewSlots, codeReviewLabel } from './stageConfig.ts';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { isFailureAction, SopDiagnosisRequested, type DeliveryFailure, type FailureAction, type FailureHandler } from './deliveryFailure.ts';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { runCleanRoomDualCrossReview } from './crossReview.ts';
import { type HubDatabase, normalizeRoleBindings } from './db.ts';
import { normalizeModelBinding } from './modelAliases.ts';
import {
  applyStageConfigPatch,
  createDefaultRoleBindings,
  DEFAULT_AUTOMATION_SWITCHES,
  countEnabledStages,
  normalizeStageConfig,
  STAGE_PRESETS,
} from './defaults.ts';
import { invokeRoleAgent, type DeepseekToolFactory, type RoleTurnOptions, type RoleUsageObserver } from './drivers/index.ts';
import { assertWriteAllowed, resolveSafePath } from './drivers/sandboxTools.ts';
import { aggregateRunUsage } from './drivers/usage.ts';
import { type GitWorktreeManager, MainMergeConflict, matchesWorktreeVersion, runGit, runShellVerification } from './gitWorktree.ts';
import { extractJsonObject } from './jsonExtract.ts';
import { parseFinalAudit } from './finalAudit.ts';
import {
  buildDeepseekAutoChorePrompts,
  buildFinalAstraAuditPrompts,
  buildPlannerPrompts,
  buildSingleDirectExecPrompts,
  taskGuidance,
  buildStage1PlanAuditPrompts,
  buildStage1PlanRevisionPrompts,
} from './prompts.ts';
import { buildProjectMemoryPromptBlock } from './repoMemory.ts';
import {
  exportSopToSkillMarkdown,
  matchAuthorizedSop,
  matchWorkflowSop,
  parseSkillMarkdownToSop,
  recordRunAndCheckSopTrigger,
  secretVault,
  sopProjectKey,
  synthesizeSopFromRun,
} from './sopEngine.ts';
import { executeTopologyARound } from './topologyA.ts';
import { executeTopologyBRound } from './topologyB.ts';
import type {
  ArchitecturePlan,
  AutomationSwitches,
  ImageAttachment,
  MidRunSendMode,
  PlanAuditIteration,
  PrBundleResult,
  QueuedUserMessage,
  ReviewFinding,
  RoleBinding,
  RoleSlotId,
  RoundSpec,
  RunStatus,
  SessionStageConfig,
  SingleReviewerReport,
  SopPhaseStep,
  SopPlaybook,
  TaskRun,
  TelemetryEvent,
  WorkflowTopology,
} from './types.ts';

const execFileAsync = promisify(execFile);

const FOLLOW_UP_STATUSES = new Set<RunStatus>([
  'ready_to_merge', 'completed_merged', 'reverted', 'paused', 'failed', 'cancelled',
]);

const uncertainSopMessage = '高危步骤可能已经执行，尚无可核实的回执。为避免重复操作，已停止自动重试。请核对外部状态后按需新建任务。';

function sopStepsDigest(sop: SopPlaybook) {
  return crypto.createHash('sha256').update(JSON.stringify([sop.steps, sop.pitfallsAndGuards])).digest('hex');
}

class BudgetExceededError extends Error {
  readonly limit: number;
  constructor(limit: number) {
    super(`已触发单任务调用预算熔断上限 (${limit} 次)，防止异常循环消耗配额；可调高上限后点击继续`);
    this.name = 'BudgetExceededError';
    this.limit = limit;
  }
}

const STUB_PLACEHOLDER_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'TODO: implement', regex: /TODO\s*[:：]?\s*implement/i },
  { label: 'FIXME', regex: /\bFIXME\b/ },
  { label: 'Not implemented error', regex: /throw\s+new\s+Error\s*\(\s*['"`]Not implemented/i },
  { label: 'pass # TODO', regex: /\bpass\s*#\s*TODO/i },
  { label: 'unimplemented!()', regex: /\b(?:unimplemented|todo)!\s*\(/ },
];

export class ControlPlaneOrchestrator extends EventEmitter {
  private db: HubDatabase;
  private gitMgr: GitWorktreeManager;
  private agyBridgeScriptPath: string;
  private activeAborts = new Map<string, AbortController>();
  private readonly pipelineStops = new Map<string, Promise<void>>();
  private readonly pendingQueues = new Map<string, QueuedUserMessage[]>();
  private readonly failureRequests = new Map<string, {
    runId: string; failure: DeliveryFailure; resolve: (action: FailureAction) => void;
  }>();
  private readonly steeringRunIds = new Set<string>();
  private readonly pendingSteers = new Map<string, QueuedUserMessage[]>();
  private readonly startingFollowUps = new Set<string>();
  private readonly mergingRepos = new Set<string>();
  private readonly editingSandboxes = new Set<string>();

  isBusyForUpdate(): boolean {
    return Boolean(this.activeAborts.size || this.pipelineStops.size || this.startingFollowUps.size ||
      this.mergingRepos.size || this.editingSandboxes.size || this.steeringRunIds.size ||
      this.listRemoteRuns(['queued', 'planning', 'executing_round', 'cross_reviewing', 'final_auditing'], 1).length);
  }

  listRemoteRuns(statuses?: RunStatus[], limit = 5): TaskRun[] {
    return this.db.listRuns(limit, statuses);
  }

  getRemoteRun(runId: string): TaskRun | null {
    return this.db.getRun(runId);
  }

  constructor(opts: {
    db: HubDatabase;
    gitMgr: GitWorktreeManager;
    agyBridgeScriptPath: string;
  }) {
    super();
    this.db = opts.db;
    this.gitMgr = opts.gitMgr;
    this.agyBridgeScriptPath = opts.agyBridgeScriptPath;
  }

  private broadcastRun(run: TaskRun, creating = false): void {
    run.instruction = secretVault.scrubText(run.id, run.instruction);
    run.statusMessage = secretVault.scrubText(run.id, run.statusMessage);
    if (run.errorMessage) {
      run.errorMessage = secretVault.scrubText(run.id, run.errorMessage);
    }
    const persisted = this.db.getRun(run.id);
    // Only the initial publication may insert. Late callbacks must not revive deleted tasks.
    if (!persisted && !creating) return;
    // Parallel nodes can finish with snapshots taken before the user edited the run.
    if (persisted && (persisted.switchesRevision ?? 0) > (run.switchesRevision ?? 0)) {
      run.switches = persisted.switches;
      run.switchesRevision = persisted.switchesRevision;
    }
    const persistedUsage = persisted?.usageMetrics;
    if ((persistedUsage?.stages?.length ?? 0) > (run.usageMetrics?.stages?.length ?? 0)) {
      run.usageMetrics = persistedUsage;
    }
    if ((persisted?.maskedSecretsCount ?? 0) > (run.maskedSecretsCount ?? 0)) {
      run.maskedSecretsCount = persisted?.maskedSecretsCount;
    }
    if ((persisted?.agentCallCount ?? 0) > (run.agentCallCount ?? 0)) {
      run.agentCallCount = persisted?.agentCallCount;
      run.callsBySlot = persisted?.callsBySlot;
    }
    run.pendingQueue = [...this.getRunQueue(run.id)];
    const failures = [...this.failureRequests.values()].filter(item => item.runId === run.id);
    run.deliveryFailures = failures.length ? failures.map(item => item.failure) : undefined;
    this.db.upsertRun(run);
    this.emit('run_updated', run);
  }

  private getRunQueue(runId: string): QueuedUserMessage[] {
    const cached = this.pendingQueues.get(runId);
    if (cached) return cached;
    const queue = this.db.getRun(runId)?.pendingQueue ?? [];
    this.pendingQueues.set(runId, queue);
    return queue;
  }

  private setRunQueue(runId: string, nextQueue: QueuedUserMessage[]): void {
    this.pendingQueues.set(runId, nextQueue);
  }

  private readonly deletingRuns = new Set<string>();

  async deleteRun(runId: string): Promise<void> {
    if (this.editingSandboxes.has(runId) || this.startingFollowUps.has(runId))
      throw new Error('沙箱正在重跑、合并或处理其他变更，请在操作结束后删除。');
    if (!this.db.getRun(runId)) return;
    this.editingSandboxes.add(runId);
    this.deletingRuns.add(runId);
    try {
      const stopped = this.pipelineStops.get(runId);
      if (stopped) {
        this.pauseRun(runId);
        await stopped;
      }
      this.db.deleteRun(runId);
      this.cleanupRunState(runId);
    } finally {
      this.deletingRuns.delete(runId);
      this.editingSandboxes.delete(runId);
    }
  }

  private cleanupRunState(runId: string): void {
    this.activeAborts.get(runId)?.abort();
    this.pendingQueues.delete(runId);
    this.steeringRunIds.delete(runId);
    this.pendingSteers.delete(runId);
    secretVault.clearRun(runId);
  }

  private emitTelemetry(
    run: TaskRun,
    slotId: RoleSlotId | undefined,
    kind: TelemetryEvent['kind'],
    title: string,
    content: string,
    nodeModelName?: string,
  ): void {
    const modelName = nodeModelName ?? (
      slotId && run.roleBindings[slotId]
        ? this.db.resolveModelSpec(run.roleBindings[slotId].modelSpecId).displayName
        : undefined);
    const safeTitle = secretVault.scrubText(run.id, title);
    const safeContent = secretVault.scrubText(run.id, content).slice(0, 12_000);
    const saved = this.db.appendEvent({
      runId: run.id,
      timestamp: new Date().toISOString(),
      slotId,
      modelName,
      kind,
      title: safeTitle,
      content: safeContent,
    });
    this.emit('telemetry', saved);
  }

  async startPractice(): Promise<TaskRun> {
    const repoPath = fs.mkdtempSync(path.join(this.gitMgr.getWorktreesBaseDir(), 'practice-'));
    await runGit(['init', '-b', 'main'], repoPath);
    await runGit(['config', 'user.name', 'Trio'], repoPath);
    await runGit(['config', 'user.email', 'practice@trio.invalid'], repoPath);
    fs.mkdirSync(path.join(repoPath, 'backend'));
    fs.writeFileSync(path.join(repoPath, 'backend/service.ts'),
      'export interface TaskInput { title: string; priority: number; }\nexport function computePriorityScore(items: TaskInput[]): number {\n  return items.reduce((sum, item) => sum + item.priority, 0) / items.length;\n}\n');
    await runGit(['add', '--', 'backend/service.ts'], repoPath);
    await runGit(['commit', '-m', 'test(practice): 准备新手练习项目'], repoPath);
    const workflowGraph = structuredClone(SCENARIOS.find(graph => graph.id === 'regression')!);
    workflowGraph.name = '新手体验 · 修复空列表';
    workflowGraph.nodes = workflowGraph.nodes.filter(node => node.kind !== 'tool_agent');
    workflowGraph.edges = workflowGraph.edges.filter(edge => workflowGraph.nodes.some(node => node.id === edge.source));
    for (const node of workflowGraph.nodes) {
      if (node.kind === 'shell_verify') {
        node.config.commands = ['git diff --check HEAD~1 HEAD'];
        node.config.usePlanVerificationCommands = false;
      }
      if (node.kind === 'delivery_output') node.config.autoMergeOnPass = false;
    }
    return this.createAndStartRun({
      repoPath, instruction: '任务列表为空时，平均优先级应显示 0，修复目前的 NaN。', topology: 'scheme_a',
      workflowGraph, roleBindings: createDefaultRoleBindings('dry_run_sim'),
      switches: { ...DEFAULT_AUTOMATION_SWITCHES, enableAutoFailover: false, enableAutoSopRouting: false,
        enableDeepseekAutoChore: false, requirePlanApproval: false, autoMergeOnPass: false },
      acceptance: { compareBaseline: true, privateCriteria: true, criteria: '打开文件差异，确认空列表在计算平均值前直接返回 0。',
        command: 'git grep -F "items.length === 0) return 0;" -- backend/service.ts' },
    }, true);
  }

  async createAndStartRun(params: {
    instruction: string;
    repoPath?: string;
    topology: WorkflowTopology;
    roleBindings: Record<RoleSlotId, RoleBinding>;
    switches: AutomationSwitches;
    stageConfig?: Partial<SessionStageConfig>;
    explicitSopId?: string;
    rememberDefaults?: boolean;
    attachments?: ImageAttachment[];
    pinnedFiles?: string[];
    workflowGraph?: WorkflowGraph;
    autoRoute?: { fileCount: number; skipSop?: boolean };
    acceptance?: TaskRun['acceptance'];
  }, practice = false): Promise<TaskRun> {
    const runId = crypto.randomUUID();
    const rawInstruction = params.instruction.trim();
    const command = params.acceptance?.command.trim() ?? '';
    const criteria = params.acceptance?.criteria.trim() ?? '';
    const privateCriteria = params.acceptance?.privateCriteria === true;
    const compareBaseline = Boolean(command) && params.acceptance?.compareBaseline === true;
    if (command.length > 2000 || /[\r\n\0]/.test(command) || criteria.length > 2000) throw new Error('验收条件或命令过长，命令仅支持单行。');
    if ((command || criteria) && !params.autoRoute && !params.workflowGraph) throw new Error('预设验收需要节点工作流。');

    const { maskedText } = secretVault.extractAndMask(runId, rawInstruction);
    const maskedCriteria = secretVault.extractAndMask(runId, criteria).maskedText;
    const { maskedText: safeCommand } = secretVault.extractAndMask(runId, command);
    if (safeCommand !== command || secretVault.scrubText(runId, command) !== command) {
      secretVault.clearRun(runId);
      throw new Error('验收命令不能包含明文凭据，请在本机配置环境变量。');
    }
    const secretCount = Object.keys(secretVault.getEnvForRun(runId)).length;
    const task = [rawInstruction, privateCriteria ? undefined : criteria].filter(Boolean).join('\n');
    const config = this.db.getConfig();
    const local = config.customModels.filter(model => model.vendor === 'local');
    const hasExplicitRepo = Boolean(params.repoPath && params.repoPath.trim());
    const effectiveRepoPath = hasExplicitRepo
      ? params.repoPath!.trim()
      : this.gitMgr.getOpsWorkspacePath();
    // Routing can spend a model call. Check the repository (including
    // subdirectories and consent to the initial import) before that request.
    // Sandbox creation checks the current branch again after routing.
    if (params.autoRoute && !params.workflowGraph) {
      await this.gitMgr.ensureGitRepository(effectiveRepoPath).catch(error => {
        secretVault.clearRun(runId);
        throw error;
      });
    }
    const routed = params.autoRoute && !params.workflowGraph ? await selectWorkflow({
      instruction: task, fileCount: params.autoRoute.fileCount, pinnedFiles: params.pinnedFiles,
      attachments: params.attachments?.length, budget: params.switches.maxAgentCallsPerRun,
    }, secretVault.scrubText(runId, [maskedText, privateCriteria ? undefined : maskedCriteria].filter(Boolean).join('\n')),
    config.routingModelId ? this.db.resolveModelSpec(config.routingModelId) : undefined,
    practice || Object.values(params.roleBindings).some(binding => binding.channel === 'dry_run_sim'), config.credentials,
    { routes: config.modelRoutes, library: config.modelLibrary, bridgePath: this.agyBridgeScriptPath }) : undefined;
    const selected = params.workflowGraph ?? routed?.graph;
    const workflowGraph = selected ? normalizeWorkflowGraph(selected) : undefined;
    if (workflowGraph) assertRunnableWorkflow(workflowGraph, new Set(local.map(model => model.id)));

    let nodeMcpDigests: TaskRun['nodeMcpDigests'];
    try {
      if (workflowGraph) nodeMcpDigests = checkNodeAccess(this.db,
        activeModelNodes(workflowGraph, params.roleBindings, practice), effectiveRepoPath);
    } catch (error) {
      secretVault.clearRun(runId);
      throw error;
    }

    const effectiveStageConfig = normalizeStageConfig(params.stageConfig, params.switches);
    const effectiveSwitches: AutomationSwitches = {
      ...params.switches,
    };

    // Determine whether this run matches an authorized DeepSeek SOP
    const autoSopEnabled = effectiveSwitches.enableAutoSopRouting !== false;
    let matchedSop: SopPlaybook | null = null;
    let sopExecution: TaskRun['sopExecution'];
    if (params.explicitSopId) {
      matchedSop = this.db.getSopPlaybook(params.explicitSopId);
      if (workflowGraph || !matchedSop?.authorizedForDeepseek || matchedSop.ignoredByUser ||
        (matchedSop.projectKey && matchedSop.projectKey !== sopProjectKey(effectiveRepoPath))) {
        secretVault.clearRun(runId);
        throw new Error('SOP 未授权、项目不符或与指定工作流冲突。');
      }
    } else if (autoSopEnabled && !params.autoRoute?.skipSop && routed && workflowGraph && !params.attachments?.length && !secretCount
      && supportsWorkflowSop(workflowGraph)) {
      const worker = workflowGraph.nodes.find(node => node.kind === 'coder');
      const chore = params.roleBindings.auto_chore;
      const consistentMode = Object.values(params.roleBindings).every(binding => (binding.channel === 'dry_run_sim') === (chore.channel === 'dry_run_sim'));
      if (worker && consistentMode) {
        matchedSop = matchWorkflowSop(this.db, maskedText, effectiveRepoPath);
        if (matchedSop) {
          const { version, steps, pitfallsAndGuards } = matchedSop;
          sopExecution = { version, steps, pitfallsAndGuards, nodeId: worker.id,
            modelName: chore.customModelOverride || this.db.resolveModelSpec(chore.modelSpecId).displayName };
        }
      }
    } else if (!workflowGraph && autoSopEnabled) {
      matchedSop = matchAuthorizedSop(this.db, maskedText);
    }
    const sandbox = await this.gitMgr.createRunSandbox(effectiveRepoPath, runId).catch(error => {
      secretVault.clearRun(runId);
      throw error;
    });

    // Keep the submitted bindings for this run. A slow launch may finish
    // after the user saves a different project, channel or automation policy.
    const defaultRoleBindings = normalizeRoleBindings(params.roleBindings);
    if (!practice && params.rememberDefaults !== false) {
      const current = this.db.getConfig();
      const samePolicy = isDeepStrictEqual(current.defaultSwitches, config.defaultSwitches)
        && isDeepStrictEqual(current.defaultStageConfig, config.defaultStageConfig);
      this.db.saveConfig({
        ...(hasExplicitRepo && current.lastRepoPath === config.lastRepoPath ? { lastRepoPath: effectiveRepoPath } : {}),
        ...(current.defaultTopology === config.defaultTopology ? { defaultTopology: params.topology } : {}),
        ...(isDeepStrictEqual(current.defaultRoleBindings, config.defaultRoleBindings) ? { defaultRoleBindings } : {}),
        ...(samePolicy ? { defaultSwitches: effectiveSwitches } : {}),
        ...(samePolicy && params.stageConfig ? { defaultStageConfig: effectiveStageConfig } : {}),
      });
    }

    const stageLabel =
      effectiveStageConfig.presetId !== 'custom'
        ? STAGE_PRESETS[effectiveStageConfig.presetId].name
        : `自定义 ${countEnabledStages(effectiveStageConfig)} 步`;

    const now = new Date().toISOString();
    const run: TaskRun = {
      id: runId,
      practice: practice || undefined,
      createdAt: now,
      updatedAt: now,
      instruction: maskedText,
      acceptance: criteria || command ? { criteria: maskedCriteria, command, privateCriteria, compareBaseline } : undefined,
      repoPath: effectiveRepoPath,
      sourceBranch: sandbox.sourceBranch,
      integrationBranch: sandbox.integrationBranch,
      worktreePath: sandbox.worktreePath,
      baselineSha: sandbox.baselineSha,
      topology: params.topology,
      status: 'queued',
      statusMessage: workflowGraph ? `准备执行工作流「${workflowGraph.name}」…` : matchedSop
        ? `命中已授权 SOP「${matchedSop.name} (v${matchedSop.version})」，直派 DeepSeek 执行...`
        : effectiveStageConfig.enablePlanning
          ? '已创建隔离 Git Worktree 沙箱，准备启动 Stage 1 顶层方案设计...'
          : `已创建隔离 Git Worktree 沙箱，按【${stageLabel}】配置跳过规划直接执行...`,
      roleBindings: structuredClone(defaultRoleBindings),
      switches: effectiveSwitches,
      stageConfig: effectiveStageConfig,
      currentRoundIndex: 0,
      rounds: [],
      checkpoints: [
        {
          stageKey: 'baseline',
          label: '仓库初始基线快照',
          gitSha: sandbox.baselineSha,
          timestamp: now,
        },
      ],
      attachments: params.attachments?.length ? params.attachments : undefined,
      pinnedFiles: params.pinnedFiles?.length ? params.pinnedFiles : undefined,
      followUps: [],
      pendingQueue: [],
      executionMode: workflowGraph ? 'workflow_graph' : matchedSop ? 'deepseek_sop' : 'standard',
      nodeMcpDigests,
      workflowGraph: workflowGraph ?? buildGraphFromLegacyConfig(effectiveStageConfig, params.topology, defaultRoleBindings, effectiveSwitches),
      matchedSopId: matchedSop?.id,
      matchedSopVersion: matchedSop?.version,
      matchedSopName: matchedSop?.name,
      sopExecution,
      sopProgress: matchedSop && !workflowGraph ? {
        phase: 'new', stepsDigest: sopStepsDigest(matchedSop), destructive: matchedSop.steps.some(step => step.isDestructive),
      } : undefined,
      maskedSecretsCount: secretCount > 0 ? secretCount : undefined,
      routingDecision: routed?.decision,
      agentCallCount: routed?.calls ?? 0,
      callsBySlot: {},
    };

    this.broadcastRun(run, true);

    if (secretCount > 0) {
      this.emitTelemetry(
        run,
        undefined,
        'phase',
        `🔒 凭据保险箱已脱敏 ${secretCount} 项敏感密码/密钥（仅在底层执行器内存注入）`,
        `已自动将原始敏感凭据替换为 $HUB_SECRET_1..${secretCount}，不会写入 SQLite 或任何日志文本。`,
      );
    }

    if (matchedSop) {
      this.emitTelemetry(
        run,
        'auto_chore',
        'phase',
        `⚡ 命中已授权 SOP：${matchedSop.name} (v${matchedSop.version})`,
        sopExecution ? `执行节点交给 ${sopExecution.modelName}，复用 ${sopExecution.steps.length} 步和 ${sopExecution.pitfallsAndGuards.length} 条检查点。保留原工作流的复核与验收。`
          : `已跳过重型架构规划，自动路由至 DeepSeek SOP 执行管线（共 ${matchedSop.steps.length} 步，高危/不可逆步骤将强制经过 Astra 前置审计门禁）。`,
      );
    } else {
      this.emitTelemetry(
        run,
        undefined,
        'phase',
        '任务沙箱已就绪',
        `源分支: ${run.sourceBranch} (${run.baselineSha.slice(0, 8)}) → 隔离分支: ${run.integrationBranch}\n拓扑模式: ${
          run.topology === 'scheme_a'
            ? '方案 A (Neon 指挥 Astra 全包)'
            : '方案 B (Neon + Astra 并行分治)'
        }`,
      );
    }

    // Kick off pipeline asynchronously
    void this.drivePipeline(run.id);
    return run;
  }

  previewSopMatch(instruction: string, repoPath: string, criteria = ''): string | undefined {
    const config = this.db.getConfig();
    if (config.defaultSwitches.enableAutoSopRouting === false || !instruction.trim()) return;
    const chore = config.defaultRoleBindings.auto_chore;
    if (Object.values(config.defaultRoleBindings).some(binding => (binding.channel === 'dry_run_sim') !== (chore.channel === 'dry_run_sim'))) return;
    const scratch = crypto.randomUUID();
    const { secretCount } = secretVault.extractAndMask(scratch, [instruction, criteria].join('\n'));
    secretVault.clearRun(scratch);
    if (secretCount) return;
    const sop = matchWorkflowSop(this.db, instruction, repoPath.trim() || this.gitMgr.getOpsWorkspacePath());
    if (sop) return `${sop.name} · ${chore.customModelOverride || this.db.resolveModelSpec(chore.modelSpecId).displayName}`;
  }

  previewWorkflowSop(runId: string): SopPlaybook {
    const run = this.mustGetRun(runId);
    if (!canLearnWorkflowSop(run)) throw new Error('仅可提炼已通过且没有豁免或追加任务的节点工作流。');
    const candidate = run.sopCandidateId && this.db.getSopPlaybook(run.sopCandidateId);
    if (candidate && !candidate.authorizedForDeepseek && candidate.sourceRunId === run.id) return candidate;
    return synthesizeSopFromRun(run);
  }

  promoteRunToSop(runId: string, options?: { name: string; checks: number[] }): { sop: SopPlaybook; run: TaskRun } {
    const run = this.mustGetRun(runId);
    const graph = run.executionMode === 'workflow_graph';
    const existing = graph ? this.previewWorkflowSop(runId) : run.sopSuggestion?.sopId
      ? this.db.getSopPlaybook(run.sopSuggestion.sopId)
      : null;
    if (options && existing && graph) {
      const name = options.name.trim();
      if (name.length < 4 || name.length > 80 || /[\r\n]/.test(name)) throw new Error('请填写 4 到 80 个字的 SOP 名称。');
      const scratch = crypto.randomUUID();
      const masked = secretVault.extractAndMask(scratch, name).maskedText;
      secretVault.clearRun(scratch);
      if (masked !== name) throw new Error('SOP 名称不能包含敏感凭据。');
      existing.name = name;
      existing.pitfallsAndGuards = existing.pitfallsAndGuards.filter((_, index) => options.checks.includes(index));
    }

    const sop = existing
      ? this.db.upsertSopPlaybook({
          ...existing,
          evolutionStage: existing.evolutionStage === 'candidate' ? 'captured' : existing.evolutionStage,
          authorizedForDeepseek: true,
          ignoredByUser: false,
          sourceRunId: run.id,
        })
      : this.db.upsertSopPlaybook(synthesizeSopFromRun(run, true));

    if (run.sopSuggestion) {
      run.sopSuggestion = { ...run.sopSuggestion, sopId: sop.id, dismissed: true };
    }
    if (graph) {
      // Capturing the result does not retroactively change what the coder ran.
      run.capturedSopId = sop.id;
    } else {
      run.matchedSopId = sop.id;
      run.matchedSopName = sop.name;
    }
    this.emitTelemetry(
      run,
      'auto_chore',
      'phase',
      `⚡ 已提炼并授权 DeepSeek SOP：${sop.name} (v${sop.version} · ${sop.evolutionStage.toUpperCase()})`,
      graph ? '在当前项目使用自动安排，输入 SOP 名称或原任务即可匹配。高风险或复杂任务仍按原工作流执行。'
        : `后续同类任务命中指纹 [${sop.fingerprint}] 时将自动直派 DeepSeek 执行并受 Astra 高危步骤前置审计护航。`,
    );
    this.broadcastRun(run);
    return { sop, run };
  }

  authorizeSopSuggestion(runId: string): { sop: SopPlaybook; run: TaskRun } {
    return this.promoteRunToSop(runId);
  }

  dismissSopSuggestion(runId: string, ignoreForever = false): TaskRun {
    const run = this.mustGetRun(runId);
    if (run.sopSuggestion) {
      if (ignoreForever) {
        const existing = this.db.getSopPlaybook(run.sopSuggestion.sopId);
        if (existing) {
          this.db.upsertSopPlaybook({
            ...existing,
            ignoredByUser: true,
            authorizedForDeepseek: false,
          });
        }
      }
      run.sopSuggestion = { ...run.sopSuggestion, dismissed: true };
      this.broadcastRun(run);
    }
    return run;
  }

  upgradeSopVersion(runId: string, note?: string): { sop: SopPlaybook; run: TaskRun } {
    const run = this.mustGetRun(runId);
    const sopId = run.matchedSopId ?? run.capturedSopId;
    const existing = sopId ? this.db.getSopPlaybook(sopId) : null;
    const baseSop = existing || synthesizeSopFromRun(run, true);
    const nextVersion = baseSop.version + 1;
    const recoveryNote =
      note?.trim() ||
      run.sopEscalatedFromDeepseek?.reason ||
      '已纳入 Carbon + Neon 异常排障恢复策略与前置依赖校验';

    const upgradedSteps: SopPhaseStep[] = baseSop.steps.map((s, idx) =>
      idx === 0
        ? {
            ...s,
            action: `${s.action}\n[v${nextVersion} FIX 增强校验]: ${recoveryNote}`,
          }
        : s,
    );

    const nextGuards = [
      ...new Set([
        ...(baseSop.pitfallsAndGuards || []),
        `[v${nextVersion} FIX] ${recoveryNote}`,
      ]),
    ].slice(0, 15);

    const sop = this.db.upsertSopPlaybook({
      ...baseSop,
      version: nextVersion,
      evolutionStage: 'fix',
      authorizedForDeepseek: true,
      steps: upgradedSteps,
      pitfallsAndGuards: nextGuards,
      sourceRunId: run.id,
    });

    if (run.sopEscalatedFromDeepseek) {
      run.sopEscalatedFromDeepseek = {
        ...run.sopEscalatedFromDeepseek,
        upgradedToVersion: nextVersion,
      };
    }
    this.emitTelemetry(
      run,
      'planner',
      'phase',
      `✅ SOP「${sop.name}」已演进至 v${nextVersion} (FIX)`,
      `已将本次 Carbon + Neon 的异常经验沉淀入防坑护栏，后续 DeepSeek 执行将自动规避该问题。`,
    );
    this.broadcastRun(run);
    return { sop, run };
  }

  listNodeSkills(repoPath: string) {
    return nodeSkillCatalog(this.db, repoPath.trim() || this.gitMgr.getOpsWorkspacePath());
  }

  exportSopSkill(sopId: string): string {
    const sop = this.db.getSopPlaybook(sopId);
    if (!sop) {
      throw new Error(`SOP not found: ${sopId}`);
    }
    return exportSopToSkillMarkdown(sop);
  }

  importSopSkill(markdown: string): SopPlaybook {
    const parsed = parseSkillMarkdownToSop(markdown);
    return this.db.upsertSopPlaybook(parsed);
  }

  /**
   * Hot-swaps a role's bound model, channel, or thinking level at any time!
   */
  updateRunRoleBinding(
    runId: string,
    slotId: RoleSlotId,
    patch: Partial<RoleBinding>,
  ): TaskRun {
    const run = this.mustGetRun(runId);
    if (run.practice) throw new Error('新手体验固定为离线演练，不能切换通道。');
    run.roleBindings[slotId] = normalizeModelBinding({
      ...run.roleBindings[slotId],
      ...patch,
      slotId,
    });
    const spec = this.db.resolveModelSpec(run.roleBindings[slotId].modelSpecId);
    this.emitTelemetry(
      run,
      slotId,
      'phase',
      `节点模型已热切换 → ${spec.displayName}`,
      `槽位 [${slotId}] 已切换为 ${spec.displayName} (通道: ${run.roleBindings[slotId].channel}, 思考强度: ${run.roleBindings[slotId].thinkingLevel})。`,
    );
    this.broadcastRun(run);
    return run;
  }

  /**
   * Hot-swaps execution topology between Scheme A and Scheme B!
   */
  updateRunTopology(runId: string, topology: WorkflowTopology): TaskRun {
    const run = this.mustGetRun(runId);
    run.topology = topology;
    this.emitTelemetry(
      run,
      undefined,
      'phase',
      `编排拓扑已切换 → ${topology === 'scheme_a' ? '方案 A' : '方案 B'}`,
      topology === 'scheme_a'
        ? '后续轮次将采用方案 A (Neon 指挥 Astra 全包)。'
        : '后续轮次将采用方案 B (Neon + Astra 并行分治)。',
    );
    this.broadcastRun(run);
    return run;
  }

  /**
   * Live toggles automation gate switches on an active or paused run!
   */
  updateRunSwitches(runId: string, patch: Partial<AutomationSwitches>): TaskRun {
    const run = this.mustGetRun(runId);
    run.switches = {
      ...run.switches,
      ...patch,
    };
    run.switchesRevision = (run.switchesRevision ?? 0) + 1;
    this.broadcastRun(run);
    return run;
  }

  /**
   * Updates per-session pipeline stages strictly for this TaskRun!
   */
  updateRunStageConfig(runId: string, patch: Partial<SessionStageConfig>): TaskRun {
    const run = this.mustGetRun(runId);
    const current = normalizeStageConfig(run.stageConfig, run.switches);

    const next = applyStageConfigPatch(current, patch);
    if (next === current) return run;
    run.stageConfig = next;

    const label =
      next.presetId !== 'custom'
        ? STAGE_PRESETS[next.presetId].name
        : `自定义 (${countEnabledStages(next)} 步)`;

    this.emitTelemetry(
      run,
      undefined,
      'phase',
      `本会话执行环节已更新 → ${label}`,
      `规划:${next.enablePlanning ? '开' : '关'} | 方案严审:${next.enablePlanAudit ? '开' : '关'} | 主体执行:${
        next.enableMainExecution ? next.executionStyle : '关'
      } | 架构审:${next.enableArchReview ? '开' : '关'} | 算法审:${
        next.enableAlgoReview ? '开' : '关'
      } | Claude 审:${next.enableClaudeReview ? '开' : '关'} | 终局审计:${next.enableFinalAudit ? '开' : '关'}`,
    );
    this.broadcastRun(run);
    return run;
  }

  resolveDeliveryFailure(runId: string, requestId: string, action: FailureAction, remember: boolean): void {
    const pending = this.failureRequests.get(requestId);
    if (!pending || pending.runId !== runId || !isFailureAction(action) || typeof remember !== 'boolean') {
      throw new Error('处理请求无效或已结束。');
    }
    const run = this.mustGetRun(runId);
    if (remember) {
      if (!pending.failure.canRemember || this.db.getFailurePolicy(run.repoPath) !== 'ask') {
        throw new Error('项目默认选项已变更，请取消勾选或在项目设置中修改。');
      }
      this.db.setFailurePolicy(run.repoPath, action);
    }
    pending.resolve(action);
  }

  private handleFailure(runId: string, signal: AbortSignal): FailureHandler {
    return async details => {
      signal.throwIfAborted();
      const run = this.mustGetRun(runId);
      const policy = this.db.getFailurePolicy(run.repoPath);
      const failure = { ...details, id: crypto.randomUUID(), canRemember: policy === 'ask' && !details.irreversible };
      const summary = `${failure.model}：${failure.reason}`;
      this.emitTelemetry(run, failure.slot, 'warning', '模型交付失败', summary, failure.model);
      let action: FailureAction;
      if (policy === 'ask' || failure.repeated || failure.irreversible) {
        action = await new Promise<FailureAction>((resolve, reject) => {
          const abort = () => {
            this.failureRequests.delete(failure.id);
            reject(signal.reason);
          };
          this.failureRequests.set(failure.id, { runId, failure, resolve: choice => {
            signal.removeEventListener('abort', abort);
            this.failureRequests.delete(failure.id);
            this.broadcastRun(this.mustGetRun(runId));
            resolve(choice);
          } });
          signal.addEventListener('abort', abort, { once: true });
          this.broadcastRun(run);
          this.emit('attention_needed', { runId, title: '模型交付失败', body: summary });
        });
      } else action = policy;
      signal.throwIfAborted();
      const decision = action === 'auto' ? failure.automatic : action;
      const labels = { pause: '暂停任务', retry: '重试原模型', fallback: '切换至已配置的备选', diagnose: '转入 SOP 排障' };
      this.emitTelemetry(run, failure.slot, 'phase', action === 'auto' ? '自动判断' : '交付失败处理', labels[decision], failure.model);
      if (decision === 'pause') {
        this.pauseRun(runId, `${summary}。已暂停，请检查后继续。`);
        signal.throwIfAborted();
      }
      return action;
    };
  }

  pauseRun(runId: string, message?: string): TaskRun {
    const run = this.mustGetRun(runId);
    if (FOLLOW_UP_STATUSES.has(run.status) || run.status === 'waiting_plan_approval' || run.status === 'waiting_human_input' ||
      run.status === 'waiting_human_arbitration') return run;
    this.activeAborts.get(runId)?.abort();
    this.steeringRunIds.delete(runId);
    const pendingSteers = this.pendingSteers.get(runId);
    if (pendingSteers?.length) {
      this.setRunQueue(runId, [...pendingSteers, ...this.getRunQueue(runId)]);
      this.pendingSteers.delete(runId);
    }
    run.status = 'paused';
    if (run.executionMode === 'workflow_graph') {
      run.activeNodeIds = [];
      for (const state of Object.values(run.nodeStates ?? {})) if (state.status === 'running') state.status = 'pending';
    }
    run.statusMessage = run.sopProgress?.phase === 'dispatching' ? uncertainSopMessage
      : message ?? (run.sopProgress?.phase === 'audit' && run.executionMode === 'deepseek_sop'
        ? '已暂停 SOP，继续时仅重试终审，已完成的步骤不会重发。'
        : '已暂停流水线（可切换任意阶段模型后点击继续或从检查点重跑）');
    this.broadcastRun(run);
    return run;
  }

  async approvePlanAndContinue(
    runId: string,
    opts?: { replan?: boolean; feedback?: string },
  ): Promise<TaskRun> {
    const run = this.mustGetRun(runId);
    if (run.status !== 'waiting_plan_approval') return run;
    if (opts?.feedback?.trim()) {
      const feedback = this.maskMessagePrompt(run, opts.feedback);
      run.userPlanFeedback = [run.userPlanFeedback, feedback].filter(Boolean).join('\n\n');
    }
    if (opts?.replan) {
      if (run.executionMode === 'workflow_graph') restartWorkflowExecution(run, true);
      run.plan = undefined;
      run.planAuditHistory = [];
      run.planConsensusPassed = undefined;
      run.checkpoints = run.checkpoints.filter((checkpoint) => checkpoint.stageKey === 'baseline');
      run.rounds = [];
      run.currentRoundIndex = 0;
      run.status = 'queued';
      run.statusMessage = '正在根据你的反馈意见重新生成顶层方案...';
      this.broadcastRun(run);
      if (run.executionMode === 'workflow_graph') await this.pipelineStops.get(runId);
      void this.drivePipeline(runId);
      return run;
    }

    if (run.workflowRuntime?.waiting?.kind === 'plan') run.workflowRuntime.decision = 'approve';
    if (run.planConsensusPassed === false) {
      this.markPlanReady(run);
    }
    run.status = 'executing_round';
    run.statusMessage = '顶层方案已确认，开始进入研发执行与交叉审核循环...';
    this.broadcastRun(run);
    if (run.executionMode === 'workflow_graph') await this.pipelineStops.get(runId);
    void this.drivePipeline(runId);
    return run;
  }

  async submitHumanInput(runId: string, requestId: string, response: string): Promise<TaskRun> {
    if (this.editingSandboxes.has(runId)) throw new Error('沙箱正在处理其他变更，请稍后重试。');
    const run = this.mustGetRun(runId);
    const waiting = run.workflowRuntime?.waiting;
    if (run.executionMode !== 'workflow_graph' || run.status !== 'waiting_human_input' ||
        waiting?.kind !== 'human' || !requestId || waiting.requestId !== requestId || waiting.response !== undefined) {
      throw new Error('此问题已处理或已过期，请查看当前人类节点。');
    }
    const node = run.workflowGraph?.nodes.find(item => item.id === waiting.nodeId);
    if (node?.kind !== 'human_input' || node.bypassed) throw new Error('找不到等待回复的人类节点。');
    if (typeof response !== 'string' || response.includes('\0') || response.length > MAX_HUMAN_REPLY)
      throw new Error(`回复须为有效文本，最多 ${MAX_HUMAN_REPLY} 个字符。`);
    if (node.config.requireHumanReply !== false && !response.trim()) throw new Error('请填写回复后继续。');
    // Consume this request synchronously. A second click cannot answer the next node or a rerun.
    waiting.response = response.trim() ? this.maskMessagePrompt(run, response) : '';
    run.status = run.rounds.length ? 'executing_round' : 'queued';
    run.statusMessage = '已收到人工回复，正在继续工作流。';
    this.broadcastRun(run);
    await this.pipelineStops.get(runId);
    void this.drivePipeline(runId);
    return run;
  }

  private async resumeWorkflowArbitration(run: TaskRun, decision: 'approve' | 'retry', item?: QueuedUserMessage) {
    const runtime = run.workflowRuntime;
    if (run.status !== 'waiting_human_arbitration' || !runtime?.waiting || runtime.waiting.kind === 'human') return run;
    if (item) {
      const round = run.rounds[run.currentRoundIndex] ?? run.rounds.at(-1);
      if (round) this.recordFollowUp(run, item, round.roundIndex);
      else this.mergeMessageContext(run, [item]);
    }
    runtime.decision = decision;
    runtime.guidance = item?.prompt;
    run.status = 'executing_round';
    run.statusMessage = decision === 'approve' ? '已记录人工放行。' : '正在重新执行待裁决节点。';
    this.broadcastRun(run);
    await this.pipelineStops.get(run.id);
    void this.drivePipeline(run.id);
    return run;
  }

  async resolveHumanArbitration(
    runId: string,
    decision: 'force_pass_round' | 'retry_more_loops',
    extraGuidance?: string,
  ): Promise<TaskRun> {
    const run = this.mustGetRun(runId);

    if (run.executionMode === 'workflow_graph') {
      if (run.status !== 'waiting_human_arbitration' || !run.workflowRuntime?.waiting) return run;
      if (decision === 'force_pass_round') return this.resumeWorkflowArbitration(run, 'approve');
      return this.resumeWorkflowArbitration(run, 'retry', extraGuidance?.trim() ? {
        id: crypto.randomUUID(), createdAt: new Date().toISOString(), mode: 'queue',
        prompt: this.maskMessagePrompt(run, extraGuidance),
      } : undefined);
    }

    // Handle DeepSeek SOP Pre-Shutdown Audit arbitration
    if (run.executionMode === 'deepseek_sop') {
      if (run.status !== 'waiting_human_arbitration') return run;
      this.checkSopResume(run);
      if (extraGuidance?.trim()) {
        extraGuidance = this.maskMessagePrompt(run, extraGuidance);
        run.userPlanFeedback = [run.userPlanFeedback, extraGuidance].filter(Boolean).join('\n\n');
      }
      if (decision === 'force_pass_round') {
        run.status = 'executing_round';
        run.statusMessage = '人工已确认放行高危关机步骤，继续执行收尾与终审...';
        this.emitTelemetry(
          run,
          'auto_chore',
          'phase',
          '人工裁决放行高危步骤',
          extraGuidance?.trim() || '操作员已人工确认并放行被拦截的高危/关机步骤。',
        );
        this.broadcastRun(run);
        void this.drivePipeline(runId, { forceAllowDestructive: true });
        return run;
      }

      run.status = 'executing_round';
      if (run.sopProgress) {
        run.sopProgress.phase = 'routine';
        run.sopProgress.output = undefined;
      }
      run.statusMessage = '正在按人工补充意见重新执行 SOP 常规步骤与前置审计...';
      this.broadcastRun(run);
      void this.drivePipeline(runId);
      return run;
    }

    const activeRound = run.rounds[run.currentRoundIndex];
    if (!activeRound) return run;

    if (decision === 'force_pass_round') {
      const sha = await this.gitMgr.commitAll(
        run.worktreePath,
        `feat(round-${activeRound.roundIndex}): human arbitration approved checkpoint`,
      );
      activeRound.status = 'passed';
      activeRound.latestCommitSha = sha;
      run.checkpoints.push({
        stageKey: `round_${activeRound.roundIndex}_done`,
        label: `Round ${activeRound.roundIndex} 人工放行快照`,
        gitSha: sha,
        roundIndex: activeRound.roundIndex,
        timestamp: new Date().toISOString(),
      });
      run.currentRoundIndex += 1;
      run.status = 'executing_round';
      this.emitTelemetry(run, undefined, 'phase', '人工裁决放行本轮', '已记录快照并推进至下一阶段。');
      this.broadcastRun(run);
      void this.drivePipeline(runId);
      return run;
    }

    // Retry with extra guidance
    if (extraGuidance?.trim() && activeRound.crossReviews.length > 0) {
      const guidance = this.maskMessagePrompt(run, extraGuidance);
      const latestRev = activeRound.crossReviews[activeRound.crossReviews.length - 1];
      latestRev.consolidatedActionItems.unshift({
        id: `human-${Date.now()}`,
        reviewer: 'carbon_arch',
        severity: 'blocker',
        category: 'correctness',
        file: '(human-directive)',
        title: '人工裁决补充整改指令',
        detail: guidance,
        suggestedFix: guidance,
      });
    }
    run.switches.maxReviewLoopsPerRound += 2;
    run.switchesRevision = (run.switchesRevision ?? 0) + 1;
    run.status = 'executing_round';
    this.broadcastRun(run);
    void this.drivePipeline(runId);
    return run;
  }

  private workflowContextKey(run: TaskRun) {
    // Hash the prompt text, including fallback files outside the task checkout.
    // Keep follow-up pins separate to respect each round's context limit.
    const context = (pins: string[]) => buildProjectMemoryPromptBlock(this.db, run.worktreePath,
      run.repoPath, [...new Set([...(run.pinnedFiles ?? []), ...pins])]);
    const extra = new Map<number, string[]>();
    for (const entry of run.followUps ?? []) {
      if (entry.pinnedFiles?.length && entry.roundIndex != null)
        extra.set(entry.roundIndex, [...(extra.get(entry.roundIndex) ?? []), ...entry.pinnedFiles]);
    }
    return workflowModelKey(run, this.db.getConfig(), run.practice ? [] : [context([]), ...[...extra.values()].map(context)]);
  }

  async rerunWorkflowNode(runId: string, nodeId: string): Promise<TaskRun> {
    if (this.activeAborts.has(runId) || this.editingSandboxes.has(runId) || this.startingFollowUps.has(runId)) {
      throw new Error('任务正在执行或合并，请稍后重试。');
    }
    this.editingSandboxes.add(runId);
    try {
      const initial = this.mustGetRun(runId);
      if (initial.executionMode !== 'workflow_graph' || initial.status !== 'ready_to_merge') {
        throw new Error('仅可重跑尚未合并且已通过验收的工作流。');
      }
      const [head, branch, dirty] = await Promise.all([
        runGit(['rev-parse', 'HEAD'], initial.worktreePath),
        runGit(['branch', '--show-current'], initial.worktreePath),
        runGit(['status', '--porcelain', '--untracked-files=all'], initial.worktreePath),
      ]);
      if (dirty || branch !== initial.integrationBranch) throw new Error('隔离工作树有未提交改动或已切换分支，请先核对。');
      const run = this.mustGetRun(runId);
      if (this.activeAborts.has(runId) || run.status !== initial.status || this.getRunQueue(runId).length) {
        throw new Error('任务状态已改变，请刷新后重试。');
      }
      if (run.sopExecution) {
        const sop = run.matchedSopId && this.db.getSopPlaybook(run.matchedSopId);
        if (!sop || sop.projectKey !== sopProjectKey(run.repoPath) || sop.version !== run.sopExecution.version || sop.ignoredByUser || !sop.authorizedForDeepseek)
          throw new Error('原 SOP 已变更或撤销，请启动新任务。');
      }
      checkNodeAccess(this.db, activeModelNodes(run.workflowGraph!, run.roleBindings, run.practice), run.repoPath, run.nodeMcpDigests ?? {});
      prepareNodeReplay(run, nodeId, head, this.workflowContextKey(run));
      this.broadcastRun(run);
      this.emitTelemetry(run, undefined, 'phase', run.statusMessage,
        '沿用交付提交 ' + head.slice(0, 8) + '，从「' + run.workflowGraph!.nodes.find(node => node.id === nodeId)!.title + '」增量执行。');
      void this.drivePipeline(runId);
      return run;
    } finally {
      this.editingSandboxes.delete(runId);
    }
  }

  /**
   * Resets worktree to a saved stage checkpoint SHA and re-runs from there (ideal after swapping models!).
   */
  async rerunFromCheckpoint(runId: string, stageKey: string): Promise<TaskRun> {
    if (this.editingSandboxes.has(runId) || this.startingFollowUps.has(runId))
      throw new Error('正在处理其他沙箱操作，请稍后重试。');
    const initial = this.mustGetRun(runId);
    if (initial.executionMode === 'deepseek_sop') this.checkSopResume(initial, true);
    this.editingSandboxes.add(runId);
    try {
      if (this.activeAborts.has(runId)) this.pauseRun(runId);
      await this.pipelineStops.get(runId);
      return await this.restartCheckpoint(this.mustGetRun(runId), stageKey);
    } finally {
      this.editingSandboxes.delete(runId);
    }
  }

  private resetBaseline(run: TaskRun, sha: string) {
    run.baselineSha = sha;
    run.checkpoints = [{ stageKey: 'baseline', label: '当前任务基线快照', gitSha: sha, timestamp: new Date().toISOString() }];
    run.acceptanceBaseline = undefined;
  }

  private async restartCheckpoint(run: TaskRun, stageKey: string) {
    const runId = run.id;
    if (run.status === 'completed_merged' || run.status === 'reverted')
      throw new Error('任务已合并或撤销，请从当前主线发起追问。');
    if (run.executionMode === 'deepseek_sop') this.checkSopResume(run, true);
    if (run.checkpoints.find(cp => cp.stageKey === 'baseline')?.gitSha !== run.baselineSha)
      throw new Error('旧检查点与当前任务基线不一致，请从当前主线新建任务。');
    const cpIndex = run.checkpoints.map(c => c.stageKey).lastIndexOf(stageKey);
    if (cpIndex === -1) {
      throw new Error(`Checkpoint not found: ${stageKey}`);
    }
    const cp = run.checkpoints[cpIndex];
    // Discarding or editing a delivery changes the displayed round, but the
    // checkpoint still points to the original commit. Read it before switching.
    const retained = cp.roundIndex ? run.rounds[cp.roundIndex - 1] : undefined;
    await this.refreshRoundPreview(run, retained, cp.gitSha);
    const runtime = run.workflowRuntime;
    const intermediate = runtime?.roundIndex === -1 ? runtime.replanFromSha ?? runtime.intermediateSha
      : runtime?.roundIndex === run.currentRoundIndex ? runtime.intermediateSha : undefined;
    const expected = run.finalDiffSha ?? run.deliveryEvidence?.sha ?? intermediate ?? run.checkpoints.at(-1)?.gitSha ?? run.baselineSha;
    run.integrationBranch = await this.gitMgr.startCheckpointBranch(run.repoPath, run.worktreePath,
      run.integrationBranch, expected, run.baselineSha, cp.gitSha, run.id);
    if (run.executionMode === 'deepseek_sop' && run.sopProgress && run.sopProgress.phase !== 'new') {
      run.sopProgress.phase = 'routine';
      run.sopProgress.output = undefined;
    }
    run.checkpoints = run.checkpoints.slice(0, cpIndex + 1);
    run.deliveryEvidence = undefined;
    run.errorMessage = undefined;
    run.finalAudit = undefined;
    run.finalDiffPatch = undefined;
    run.finalDiffSha = undefined;
    run.finalChangedFiles = undefined;

    if (stageKey === 'baseline') {
      // A non-baseline replay keeps and reruns later plan rounds with their original inputs.
      run.followUps = [];
      run.userPlanFeedback = undefined;
      const counts = run.originalInputCounts;
      if (counts) {
        run.attachments = counts.attachments ? run.attachments?.slice(0, counts.attachments) : undefined;
        run.pinnedFiles = counts.pinnedFiles ? run.pinnedFiles?.slice(0, counts.pinnedFiles) : undefined;
        run.originalInputCounts = undefined;
      }
      run.plan = undefined;
      run.planAuditHistory = [];
      run.planConsensusPassed = undefined;
      run.rounds = [];
      run.currentRoundIndex = 0;
      run.status = 'queued';
    } else {
      const targetRoundIdx = cp.roundIndex ? cp.roundIndex : 0;
      run.currentRoundIndex = targetRoundIdx;
      run.rounds.forEach((r, idx) => {
        if (idx >= targetRoundIdx) {
          r.status = 'pending';
          r.crossReviews = [];
          r.commanderDispatches = [];
          r.schemeASummaries = undefined;
          r.autoChoreSummary = undefined;
          r.baseCommitSha = cp.gitSha;
          r.latestCommitSha = undefined;
          r.changedFiles = undefined;
          r.diffPreview = undefined;
          r.verificationStatus = undefined;
          r.verificationSources = undefined;
          r.verificationSummary = undefined;
          r.skippedVerificationNodes = undefined;
        }
      });
      run.status = 'executing_round';
    }
    if (run.executionMode === 'workflow_graph') restartWorkflowExecution(run, stageKey === 'baseline', true);

    this.emitTelemetry(
      run,
      undefined,
      'phase',
      `已回滚至断点 [${cp.label}] 并使用当前模型配置重跑`,
      `Git Worktree 已重置至 ${cp.gitSha.slice(0, 8)}。`,
    );
    this.broadcastRun(run);
    void this.drivePipeline(runId);
    return run;
  }

  async resumeRun(runId: string): Promise<TaskRun> {
    if (this.editingSandboxes.has(runId)) throw new Error('沙箱正在处理其他变更，请稍后重试。');
    if (this.activeAborts.get(runId)?.signal.aborted) await this.pipelineStops.get(runId);
    const run = this.mustGetRun(runId);
    if (run.status !== 'paused' && run.status !== 'failed') return run;
    if (run.executionMode === 'deepseek_sop') this.checkSopResume(run);
    if (this.editingSandboxes.has(runId) || this.startingFollowUps.has(runId)) throw new Error('沙箱正在处理其他变更，请稍后重试。');
    run.errorMessage = undefined;
    run.status = run.plan ? 'executing_round' : 'queued';
    this.broadcastRun(run);
    void this.drivePipeline(runId);
    return run;
  }

  async mergeRunToMainRepo(runId: string, displayedSha?: string): Promise<TaskRun> {
    return this.mergeDelivery(runId, false, displayedSha);
  }

  private async mergeDelivery(runId: string, automatic: boolean, displayedSha?: string): Promise<TaskRun> {
    const initial = this.mustGetRun(runId);
    if (displayedSha !== undefined && displayedSha !== (initial.finalDiffSha ?? initial.deliveryEvidence?.sha ?? ''))
      throw new Error('显示的交付版本已过期，请重新查看差异。');
    if (initial.executionMode === 'workflow_graph' && initial.rounds.some(round => round.status !== 'passed'))
      throw new Error('原计划仍有未完成轮次，请先完成原计划或从检查点重跑。');
    if (initial.executionMode === 'workflow_graph' && initial.status !== 'ready_to_merge') {
      throw new Error('该工作流尚未完成交付验收，不能直接合并。');
    }
    if (initial.executionMode === 'deepseek_sop') {
      this.checkSopResume(initial);
      if (!initial.finalAudit?.passed || !['ready_to_merge', 'final_auditing'].includes(initial.status))
        throw new Error('SOP 尚未通过终审，请先完成终审。');
    }
    if (!initial.worktreePath || initial.status === 'completed_merged') {
      throw new Error('此任务没有可合并的沙箱分支。');
    }
    const repoKey = fs.realpathSync.native(initial.repoPath);
    if (this.mergingRepos.has(repoKey) || this.editingSandboxes.has(runId) || this.startingFollowUps.has(runId)) {
      throw new Error('仓库或沙箱正在处理其他变更，请稍后重试。');
    }
    this.mergingRepos.add(repoKey);
    this.editingSandboxes.add(runId);
    let result: TaskRun;
    try {
      result = await this.mergeSandbox(initial, automatic);
    } finally {
      this.mergingRepos.delete(repoKey);
      this.editingSandboxes.delete(runId);
    }
    // Completion listeners may synchronously start a follow-up or undo the merge.
    if (result.status === 'completed_merged') {
      this.broadcastRun(result);
      return this.continueDeliveryQueue(result);
    }
    return result;
  }

  private requestFreshAcceptance(run: TaskRun) {
    const delivery = run.workflowGraph?.nodes.find(node => node.kind === 'delivery_output');
    if (!delivery || !run.workflowRuntime) throw new Error('缺少交付节点，请重新启动工作流。');
    run.deliveryEvidence = undefined;
    run.workflowRuntime.waiting = { nodeId: delivery.id, kind: 'acceptance' };
    run.status = 'waiting_human_arbitration';
    run.statusMessage = '交付内容已变化，原验收记录失效，请重新验收。';
    this.broadcastRun(run);
    return run;
  }

  private async refreshRoundPreview(run: TaskRun, round: TaskRun['rounds'][number] | undefined, sha: string,
    full?: { changedFiles: string[]; diffPatch: string }) {
    if (!round?.baseCommitSha) return;
    const diff = full && round.baseCommitSha === run.baselineSha ? full
      : await this.gitMgr.readDiff(run.repoPath, round.baseCommitSha, sha);
    round.changedFiles = diff.changedFiles;
    round.diffPreview = diff.diffPatch;
    if (round.status === 'passed') round.latestCommitSha = sha;
  }

  private async refreshDelivery(run: TaskRun, sha: string, discardedDelivery = false) {
    const diff = await this.gitMgr.readDiff(run.worktreePath, run.baselineSha, sha);
    run.finalDiffSha = sha;
    run.finalChangedFiles = diff.changedFiles;
    run.finalDiffPatch = diff.diffPatch;
    const last = run.rounds.at(-1);
    await this.refreshRoundPreview(run, last, sha, diff);
    if (run.executionMode !== 'deepseek_sop' || run.finalAudit?.passed !== false) run.finalAudit = undefined;
    run.deliveryEvidence = undefined;
    if (run.executionMode === 'deepseek_sop') {
      // Editing a local diff cannot resolve a rejected remote receipt. Keep
      // the phase and scheduler hold until an explicit resume rechecks it.
      run.status = 'paused';
      run.activeStageSlot = undefined;
      run.statusMessage = run.sopProgress?.phase === 'dispatching' ? uncertainSopMessage
        : run.sopProgress?.phase === 'audit' ? 'SOP 交付内容已变更，请核对后继续终审。已完成的步骤不会重发。'
        : 'SOP 交付内容已变更，请核对后继续未完成的步骤。';
      this.broadcastRun(run);
      return run;
    }
    const emptyDelivery = !diff.changedFiles.length && (run.status === 'ready_to_merge' || discardedDelivery);
    const runtime = run.workflowRuntime;
    if (runtime) {
      runtime.cache = undefined;
      for (const node of run.workflowGraph?.nodes ?? []) {
        if (node.kind !== 'delivery_output') continue;
        delete runtime.outputs[node.id];
        runtime.finalForced = runtime.finalForced?.filter(id => id !== node.id);
        const state = run.nodeStates?.[node.id];
        if (state) Object.assign(state, emptyDelivery
          ? { status: 'skipped', summary: '无文件变更，无需验收。' }
          : { status: 'pending', summary: '交付内容已变化，旧签发失效。' });
      }
    }
    if (emptyDelivery) {
      if (runtime) {
        runtime.waiting = undefined;
        runtime.decision = undefined;
        runtime.guidance = undefined;
        runtime.deliveryReviewSha = undefined;
        runtime.editingDeliverySha = undefined;
        runtime.finalAudits = undefined;
        runtime.pendingPostChecks = [];
      }
      run.status = 'completed_merged';
      run.activeStageSlot = undefined;
      run.activeNodeIds = [];
      run.mergedCommitSha = undefined;
      run.mergeParents = undefined;
      run.sopSuggestion = undefined;
      run.statusMessage = '已完成，无文件变更。未向主分支合入提交。';
      this.broadcastRun(run);
      return run;
    }
    if (invalidateWorkspaceChecks(run, sha)) {
      this.broadcastRun(run);
      return run;
    }
    if (run.acceptance) return this.requestFreshAcceptance(run);
    run.status = 'ready_to_merge';
    run.activeStageSlot = undefined;
    run.statusMessage = '交付内容已变化，尚未合并。请查看最新完整差异，确认后再次合并。';
    this.broadcastRun(run);
    return run;
  }

  private async mergeSandbox(run: TaskRun, automatic: boolean): Promise<TaskRun> {
    await this.gitMgr.assertTaskWorktree(run.repoPath, run.worktreePath, run.integrationBranch);
    // Manual merge can present a new snapshot for confirmation. Automatic
    // delivery must never stage a draft created after review.
    const sha = automatic ? run.finalDiffSha
      : await this.gitMgr.commitAll(run.worktreePath, 'chore(final): finalize ' + run.id.slice(0, 8));
    if (!sha || (automatic && !await matchesWorktreeVersion(run.worktreePath, run.integrationBranch, sha))) {
      run.status = 'paused';
      run.activeStageSlot = undefined;
      run.statusMessage = '自动合并前沙箱已变化。已保留本地改动，请核对并恢复已审查的版本后继续。';
      this.broadcastRun(run);
      return run;
    }
    if (run.finalChangedFiles?.length === 0 || sha !== (run.finalDiffSha ?? run.deliveryEvidence?.sha) ||
        (run.deliveryEvidence && run.deliveryEvidence.sha !== sha)) return this.refreshDelivery(run, sha);
    if (run.acceptance && (run.deliveryEvidence?.sha !== sha || run.deliveryEvidence.decision === 'pending')) {
      return this.requestFreshAcceptance(run);
    }
    let merged: Awaited<ReturnType<GitWorktreeManager['mergeBackToMainRepo']>>;
    try {
      merged = await this.gitMgr.mergeBackToMainRepo(
        run.repoPath, run.integrationBranch, 'feat(ai-hub): ' + run.instruction.slice(0, 72), run.sourceBranch,
        sha, run.baselineSha, Boolean(run.acceptance),
      );
    } catch (error) {
      if (!(error instanceof MainMergeConflict)) throw error;
      const upstream = await runGit(['rev-parse', 'refs/heads/' + run.sourceBranch], run.repoPath);
      await this.gitMgr.assertDeliveryBase(run.repoPath, run.baselineSha, upstream, sha);
      this.emitTelemetry(run, 'executor_lead', 'phase', '主仓库合并已撤销，正在沙箱内变基',
        '将任务分支变基到 ' + run.sourceBranch + ' (' + upstream.slice(0, 8) + ')。');
      if (error.snapshot) {
        await this.gitMgr.detachDeliverySnapshot(run.repoPath, run.worktreePath, run.integrationBranch, sha, error.snapshot);
      }
      let rebasedBranch: string | undefined;
      try {
        let files = await this.gitMgr.rebaseWorktreeOnto(run.worktreePath, upstream);
        while (files.length) {
          this.emitTelemetry(run, 'executor_lead', 'phase', '处理沙箱变基冲突', files.join('\n'));
          const turns = run.executionMode === 'workflow_graph'
            ? workflowConflictTurns(run, files)
            : [{ slotId: 'executor_lead' as const, binding: run.roleBindings.executor_lead,
              writable: true, allowShellCommands: true, files }];
          for (const { files: assigned, ...turn } of turns) {
            if (run.practice || turn.binding.channel === 'dry_run_sim') {
              this.gitMgr.resolveSimulatedRebaseConflicts(run.worktreePath, assigned);
              continue;
            }
            await this.invokeRunAgent(run.id, {
              db: this.db,
              agyBridgeScriptPath: this.agyBridgeScriptPath,
              ...turn,
              purposeTag: 'merge_rebase_conflict',
              enableAutoFailover: run.switches.enableAutoFailover !== false,
              cwd: run.worktreePath,
              signal: this.activeAborts.get(run.id)?.signal,
              systemPrompt: '负责解决沙箱内 Git 变基冲突。保留上游和任务的有效修改，确保文件可构建。不要自行提交、继续或中止变基。',
              userPrompt: '仅解决下列冲突文件，移除冲突标记并运行相关验证：\n' + assigned.join('\n'),
              onBeforeInvoke: (slotId) => this.consumeCallBudget(run.id, slotId),
            });
          }
          files = await this.gitMgr.completeRebaseAfterResolve(run.worktreePath, files);
        }
        if (error.snapshot) {
          rebasedBranch = 'ai-hub/task-' + run.id.slice(0, 8) + '-' + crypto.randomUUID().slice(0, 8);
          await runGit(['switch', '--no-overwrite-ignore', '-c', rebasedBranch], run.worktreePath);
        }
      } catch (rebaseError) {
        await this.gitMgr.abortRebase(run.worktreePath);
        if (error.snapshot && await runGit(['rev-parse', 'HEAD'], run.worktreePath) === error.snapshot &&
            await runGit(['rev-parse', 'refs/heads/' + run.integrationBranch], run.repoPath) === sha) {
          await runGit(['switch', '--no-overwrite-ignore', run.integrationBranch], run.worktreePath);
        }
        if (rebaseError instanceof Error && rebaseError.name === 'AbortError') {
          const latest = this.mustGetRun(run.id);
          if (latest.status === 'paused') return latest;
        }
        this.emitTelemetry(run, 'executor_lead', 'warning', '沙箱变基已撤销', String(rebaseError));
        throw rebaseError;
      }
      run = this.mustGetRun(run.id);
      if (rebasedBranch) run.integrationBranch = rebasedBranch;
      this.resetBaseline(run, upstream);
      // The old per-round commits no longer describe the rebased history. Keep
      // prior rounds as history and recheck the whole delivery against upstream.
      const record = run.rounds.at(-1);
      if (record) {
        record.baseCommitSha = upstream;
        record.changedFiles = undefined;
        record.diffPreview = undefined;
      }
      return this.refreshDelivery(run, await runGit(['rev-parse', 'HEAD'], run.worktreePath));
    }
    run.mergedCommitSha = merged?.sha;
    run.mergeParents = merged?.parents;
    run.revertedCommitSha = undefined;
    run.status = 'completed_merged';
    run.activeStageSlot = undefined;
    if (!merged) {
      run.statusMessage = '任务分支已在主仓库中，本次未生成合并提交。';
      return run;
    }
    const mergedSha = merged.sha;
    run.statusMessage = `已成功合入主仓库分支 ${run.sourceBranch} (${mergedSha.slice(0, 8)})`;
    this.emitTelemetry(
      run,
      undefined,
      'phase',
      '已合并回主分支',
      `隔离分支 ${run.integrationBranch} 已无损合并入 ${run.sourceBranch}，最新 Commit: ${mergedSha}`,
    );
    return run;
  }

  async discardRunFile(runId: string, relFilePath: string, displayedSha?: string): Promise<{ ok: true; run: TaskRun }> {
    const run = this.mustGetRun(runId);
    if (['completed_merged', 'reverted'].includes(run.status) || !run.worktreePath || !run.baselineSha) {
      throw new Error('此任务没有可剔除变更的沙箱。');
    }
    const expected = run.finalDiffSha ?? run.deliveryEvidence?.sha ?? run.workflowRuntime?.intermediateSha ?? '';
    if (displayedSha !== undefined && displayedSha !== expected) throw new Error('显示的差异版本已过期，请刷新。');
    if (this.activeAborts.has(runId) || this.editingSandboxes.has(runId) || this.startingFollowUps.has(runId)) {
      throw new Error('沙箱正在执行任务，请等待当前操作结束。');
    }
    this.editingSandboxes.add(runId);
    try {
      await this.gitMgr.assertTaskWorktree(run.repoPath, run.worktreePath, run.integrationBranch);
      const diff = await this.gitMgr.discardFileInWorktree(run.worktreePath, run.baselineSha, relFilePath, expected);
      const latest = this.mustGetRun(runId);
      const sha = await runGit(['rev-parse', 'HEAD'], run.worktreePath);
      latest.finalDiffSha = sha;
      if (latest.executionMode !== 'deepseek_sop') latest.finalAudit = undefined;
      latest.finalDiffPatch = diff.diffPatch;
      latest.finalChangedFiles = diff.changedFiles;
      latest.deliveryEvidence = undefined;
      // A diff SHA can also describe intermediate work. Remember whether the
      // first removal actually started at delivery, until execution resumes.
      const runtime = latest.workflowRuntime;
      const reviewingDelivery = latest.rounds.length > 0 && latest.currentRoundIndex === latest.rounds.length
        && latest.rounds.every(record => record.status === 'passed')
        && (runtime?.deliveryReviewSha === expected || run.deliveryEvidence?.sha === expected);
      const delivery = latest.status === 'ready_to_merge' || (latest.executionMode === 'workflow_graph'
        && !!expected && (runtime?.editingDeliverySha === expected || reviewingDelivery));
      if (runtime) runtime.editingDeliverySha = delivery ? sha : undefined;
      if (latest.executionMode === 'deepseek_sop' || latest.status === 'ready_to_merge' || (delivery && !diff.changedFiles.length))
        await this.refreshDelivery(latest, sha, delivery);
      else {
        const round = latest.rounds[latest.currentRoundIndex] ?? latest.rounds.at(-1);
        await this.refreshRoundPreview(latest, round, sha, diff);
        invalidateWorkspaceChecks(latest, sha);
        this.broadcastRun(latest);
      }
      return { ok: true, run: await this.continueDeliveryQueue(latest) };
    } finally {
      this.editingSandboxes.delete(runId);
    }
  }

  /**
   * Safely reverts a previously merged commit in the user's primary repository via `git revert`.
   */
  async revertMergedRun(runId: string): Promise<TaskRun> {
    const run = this.mustGetRun(runId);
    if (run.status !== 'completed_merged' || run.revertedCommitSha || !run.mergedCommitSha ||
        !run.mergeParents || run.mergeParents.sourceBranch !== run.sourceBranch) {
      throw new Error('没有可核对的本次合并记录，或任务已撤销。请检查 Git 历史。');
    }
    const key = fs.realpathSync.native(run.repoPath);
    if (this.mergingRepos.has(key) || this.editingSandboxes.has(runId) ||
        this.startingFollowUps.has(runId) || this.getRunQueue(runId).length)
      throw new Error('仓库或沙箱正在处理其他变更，请稍后重试。');
    this.mergingRepos.add(key);
    this.editingSandboxes.add(runId);
    let revertedSha: string;
    try {
      revertedSha = await this.gitMgr.revertMergedCommit(run.repoPath, run.mergedCommitSha, run.mergeParents);
    } finally {
      this.mergingRepos.delete(key);
      this.editingSandboxes.delete(runId);
    }
    run.revertedCommitSha = revertedSha;
    run.status = 'reverted';
    run.activeStageSlot = undefined;
    run.statusMessage = `已安全撤销合并提交 (${run.mergedCommitSha.slice(0, 8)} → revert ${revertedSha.slice(0, 8)})`;
    this.emitTelemetry(
      run,
      undefined,
      'phase',
      '已安全撤销主分支合并提交 (git revert)',
      `原合并提交: ${run.mergedCommitSha}\n撤销提交: ${revertedSha}`,
    );
    this.broadcastRun(run);
    return run;
  }

  async submitFollowUp(
    runId: string,
    payload: Omit<Parameters<ControlPlaneOrchestrator['sendRunMessage']>[1], 'mode'>,
  ): Promise<TaskRun> {
    return this.sendRunMessage(runId, { ...payload, mode: 'queue' });
  }

  async sendRunMessage(
    runId: string,
    payload: { prompt: string; attachments?: ImageAttachment[]; pinnedFiles?: string[]; mode?: MidRunSendMode },
  ): Promise<TaskRun> {
    const run = this.mustGetRun(runId);
    if (run.status === 'waiting_human_input') throw new Error('请先在人类节点提交回复或确认。');
    if (FOLLOW_UP_STATUSES.has(run.status) && this.editingSandboxes.has(runId))
      throw new Error('仓库或沙箱正在处理其他变更，请稍后重试。');
    if (run.executionMode === 'deepseek_sop' && (run.status === 'paused' || run.status === 'failed')) this.checkSopResume(run);
    const item: QueuedUserMessage = {
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      prompt: this.maskMessagePrompt(run, payload.prompt),
      ...(payload.attachments?.length ? { attachments: payload.attachments } : {}),
      ...(payload.pinnedFiles?.length ? { pinnedFiles: payload.pinnedFiles } : {}),
      mode: payload.mode ?? 'queue',
    };

    if (['paused', 'failed', 'cancelled'].includes(run.status) &&
        (!run.plan || run.currentRoundIndex < run.plan.rounds.length || run.rounds.some(round => round.status !== 'passed'))) {
      if (run.status === 'cancelled') throw new Error('任务已取消，请从检查点重跑或新建任务。');
      this.setRunQueue(runId, [...this.getRunQueue(runId), item]);
      this.broadcastRun(run);
      await this.pipelineStops.get(runId);
      return this.resumeRun(runId);
    }
    if (FOLLOW_UP_STATUSES.has(run.status) && !this.startingFollowUps.has(runId)) {
      return this.startIncrementalFollowUpRound(run, item);
    }
    if (run.status === 'waiting_plan_approval' && item.mode === 'steer') {
      this.mergeMessageContext(run, [item]);
      this.broadcastRun(run);
      return this.approvePlanAndContinue(runId, { replan: true, feedback: item.prompt });
    }
    if (run.status === 'waiting_human_arbitration') {
      if (run.executionMode === 'workflow_graph') return this.resumeWorkflowArbitration(run, 'retry', item);
      this.mergeMessageContext(run, [item]);
      this.broadcastRun(run);
      return this.resolveHumanArbitration(runId, 'retry_more_loops', item.prompt);
    }
    if (item.mode === 'steer') {
      if (run.executionMode === 'deepseek_sop' && run.sopProgress?.phase === 'dispatching')
        throw new Error('高危步骤正在执行，无法中断并重发。请改为排队或暂停后核对外部状态。');
      this.broadcastRun(run);
      return this.triggerMidRunSteer(runId, item);
    }

    const queue = [...this.getRunQueue(runId), item];
    this.setRunQueue(runId, queue);
    this.emitTelemetry(run, undefined, 'phase', `📥 消息已加入待执行队列 (排队第 ${queue.length} 条)`, item.prompt);
    this.broadcastRun(run);
    return run;
  }

  updateQueuedMessage(runId: string, messageId: string, patch: { prompt?: string; direction?: 'up' | 'down' }): TaskRun {
    const run = this.mustGetRun(runId);
    const queue = [...this.getRunQueue(runId)];
    const index = queue.findIndex((item) => item.id === messageId);
    if (index < 0) throw new Error('该消息已离开待执行队列。');
    if (patch.prompt !== undefined) {
      queue[index] = { ...queue[index], prompt: this.maskMessagePrompt(run, patch.prompt) };
    }
    if (patch.direction) {
      const target = index + (patch.direction === 'up' ? -1 : 1);
      if (target >= 0 && target < queue.length) {
        [queue[index], queue[target]] = [queue[target], queue[index]];
      }
    }
    this.setRunQueue(runId, queue);
    this.broadcastRun(run);
    return run;
  }

  removeQueuedMessage(runId: string, messageId: string): TaskRun {
    const run = this.mustGetRun(runId);
    this.setRunQueue(runId, this.getRunQueue(runId).filter((item) => item.id !== messageId));
    this.broadcastRun(run);
    return run;
  }

  async promoteQueuedMessageToSteer(runId: string, messageId: string): Promise<TaskRun> {
    const item = this.getRunQueue(runId).find((message) => message.id === messageId);
    if (!item) throw new Error('该消息已离开待执行队列。');
    this.removeQueuedMessage(runId, messageId);
    try {
      return await this.sendRunMessage(runId, { ...item, mode: 'steer' });
    } catch (error) {
      const run = this.db.getRun(runId);
      if (run) {
        this.setRunQueue(runId, [item, ...this.getRunQueue(runId)]);
        this.broadcastRun(run);
      }
      throw error;
    }
  }

  private maskMessagePrompt(run: TaskRun, prompt: string): string {
    const rawPrompt = (prompt || '').trim();
    if (!rawPrompt) {
      throw new Error('消息内容不能为空。');
    }

    const { maskedText: maskedPrompt, secretCount } = secretVault.extractAndMask(run.id, rawPrompt);
    if (secretCount > 0) {
      run.maskedSecretsCount = Math.max(run.maskedSecretsCount ?? 0, secretCount);
    }
    return maskedPrompt;
  }

  private async prepareIncrementalWorktree(run: TaskRun): Promise<string> {
    const recreateFromMain = run.status === 'completed_merged' || run.status === 'reverted';

    const wt = await this.gitMgr.ensureIntegrationWorktree(
      run.repoPath,
      run.id,
      run.integrationBranch,
      run.sourceBranch,
      run.worktreePath,
      recreateFromMain,
      run.finalDiffSha ?? run.deliveryEvidence?.sha ?? run.rounds.at(-1)?.latestCommitSha,
    );
    const previous = this.mustGetRun(run.id);
    // Recreating a tree has already switched the branch on disk. Persist just
    // the new location even if the queue is emptied or the pipeline is paused
    // before a follow-up starts. Keep the original delivery and undo history.
    if (previous.worktreePath !== wt.worktreePath || previous.integrationBranch !== wt.integrationBranch) {
      previous.worktreePath = wt.worktreePath;
      previous.integrationBranch = wt.integrationBranch;
      this.db.upsertRun(previous);
    }

    if (wt.worktreePath !== run.worktreePath)
      this.emitTelemetry(run, undefined, 'phase', '已为追问新建沙箱', '含有本地文件的旧工作树已保留在 ' + run.worktreePath);
    run.integrationBranch = wt.integrationBranch;
    run.worktreePath = wt.worktreePath;
    if (recreateFromMain) {
      this.resetBaseline(run, wt.headSha);
      run.finalDiffPatch = undefined;
      run.finalChangedFiles = undefined;
      run.mergedCommitSha = undefined;
      run.mergeParents = undefined;
      run.revertedCommitSha = undefined;
    }
    return wt.headSha;
  }

  private appendIncrementalRound(run: TaskRun, item: QueuedUserMessage, baseCommitSha: string, title: string): RoundSpec {
    run.deliveryEvidence = undefined;
    run.finalDiffSha = undefined;
    if (!run.plan) {
      run.plan = {
        summary: `增量演进计划：${run.instruction.slice(0, 60)}`,
        architectureMarkdown: '基于当前代码基线执行增量迭代与交叉验证。',
        interfaceContract: '严格保持既有模块接口兼容性与类型安全。',
        scopeBoundaries: {
          backendPaths: ['backend', 'server', 'api'],
          generalPaths: ['frontend', 'client', 'src', 'shared'],
          sharedReadOnlyPaths: [],
        },
        rounds: [],
        globalRisksAndInvariants: [
          '所有外部输入必须进行空值与边界校验',
          '保持与既有代码契约完全兼容',
        ],
      };
    }

    if (run.executionMode !== 'workflow_graph') {
      run.executionMode = 'standard';
      run.sopProgress = undefined;
    }

    // When a workflow uses plan commands for its verification node, re-run
    // the latest applicable checks on the new round instead of copying a verdict.
    const previousChecks = run.executionMode === 'workflow_graph' &&
      run.workflowGraph?.nodes.some(node => node.kind === 'shell_verify' && !node.bypassed && node.config.usePlanVerificationCommands)
      ? run.plan.rounds.findLast(round => round.verificationCommands?.some(cmd => cmd.trim()))?.verificationCommands
      : undefined;
    const followUpSpec: RoundSpec = {
      roundIndex: run.plan.rounds.length + 1,
      title,
      objective: item.prompt,
      deepseekAutoTasks: [],
      neonTasks: [`在既有代码基础上落实前端/胶水增量改动：${item.prompt}`],
      solBackendTasks: [`在既有代码基础上落实后端模块增量改动：${item.prompt}`],
      algorithmAuditFocus: ['本次增量变更的边界条件、复杂度退化与对既有功能的回归风险'],
      verificationCommands: [...(previousChecks ?? [])],
      acceptanceChecklist: ['完整交付本次追问增量需求，禁止遗留 TODO/FIXME/Not implemented 占位代码'],
    };

    run.plan.rounds.push(followUpSpec);
    run.rounds.push({
      roundIndex: followUpSpec.roundIndex,
      title: followUpSpec.title,
      status: 'pending',
      baseCommitSha,
      crossReviews: [],
    });

    run.currentRoundIndex = run.plan.rounds.length - 1;
    run.errorMessage = undefined;
    run.finalAudit = undefined;
    run.status = 'executing_round';
    run.activeStageSlot = run.stageConfig.enableMainExecution && run.stageConfig.executionStyle === 'builder_only'
      ? 'backend_builder'
      : 'executor_lead';
    return followUpSpec;
  }

  private recordFollowUp(run: TaskRun, item: QueuedUserMessage, roundIndex: number): void {
    (run.followUps ??= []).push({
      id: item.id,
      timestamp: new Date().toISOString(),
      prompt: item.prompt,
      attachments: item.attachments,
      pinnedFiles: item.pinnedFiles,
      roundIndex,
    });
  }

  // A manual delivery can finish after the graph has stopped at acceptance.
  // When a pipeline is still active it owns the dequeue at its next boundary.
  private async continueDeliveryQueue(run: TaskRun) {
    const id = run.id;
    if (run.status !== 'completed_merged' || !this.getRunQueue(id).length ||
      this.pipelineStops.has(id) || this.startingFollowUps.has(id)) return run;
    try {
      return await this.startIncrementalFollowUpRound(run);
    } catch (error) {
      const latest = this.mustGetRun(id);
      latest.statusMessage = '交付已结束，排队消息尚未启动。请检查工作区后重试。';
      this.emitTelemetry(latest, undefined, 'warning', latest.statusMessage, String(error));
      this.broadcastRun(latest);
      return latest;
    }
  }

  private async startIncrementalFollowUpRound(run: TaskRun, item?: QueuedUserMessage): Promise<TaskRun> {
    const runId = run.id;
    // The new prompt was masked on this in-memory copy before the pipeline stopped.
    const maskedCount = run.maskedSecretsCount ?? 0;
    // Queued items may survive a restart or an earlier workspace error.
    const fromQueue = !item || (item.mode === 'queue' && this.getRunQueue(runId).length > 0);
    this.startingFollowUps.add(runId);
    try {
      await this.pipelineStops.get(runId);
      run = this.mustGetRun(runId);
      if (maskedCount > (run.maskedSecretsCount ?? 0)) run.maskedSecretsCount = maskedCount;
      const base = await this.prepareIncrementalWorktree(run);
      if (fromQueue) {
        const [head, ...rest] = this.getRunQueue(runId);
        if (head) {
          if (item) rest.push(item);
          item = head;
          this.setRunQueue(runId, rest);
        }
      }
      if (!item) {
        const current = this.mustGetRun(runId);
        this.broadcastRun(current);
        return current;
      }
      const followUpNum = (run.followUps?.length ?? 0) + 1;
      const round = this.appendIncrementalRound(run, item, base, `Follow-up #${followUpNum} · 增量迭代`);
      this.recordFollowUp(run, item, round.roundIndex);
      if (run.executionMode === 'workflow_graph') restartWorkflowExecution(run, false);
      run.statusMessage = `💬 收到 Follow-up #${followUpNum} 追问，正在启动增量迭代 Round ${round.roundIndex}...`;
      this.emitTelemetry(run, undefined, 'phase', `💬 任务内追问 Follow-up #${followUpNum} (Round ${round.roundIndex})`, item.prompt);
      this.broadcastRun(run);
    } finally {
      this.startingFollowUps.delete(runId);
    }
    if (this.steeringRunIds.has(runId)) return this.applyPendingSteersAndRestart(runId);
    void this.drivePipeline(runId);
    return this.mustGetRun(runId);
  }

  private async dequeueNextQueuedMessageIntoRound(runId: string, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    if (this.getRunQueue(runId).length === 0) return false;
    const initial = this.mustGetRun(runId);
    const fromMain = initial.status === 'completed_merged';
    const base = fromMain || initial.executionMode === 'workflow_graph' || initial.finalDiffSha
      ? await this.prepareIncrementalWorktree(initial)
      : await this.gitMgr.commitAll(initial.worktreePath, 'chore: snapshot before queued follow-up');
    signal.throwIfAborted();

    // Re-read after Git I/O so edits, reordering and removals apply until the round starts.
    const [item, ...remaining] = this.getRunQueue(runId);
    if (!item) {
      if (fromMain) this.broadcastRun(this.mustGetRun(runId));
      return false;
    }
    const run = fromMain ? initial : this.mustGetRun(runId);
    const round = this.appendIncrementalRound(run, item, base, `Round ${(run.plan?.rounds.length ?? 0) + 1} · 队列续接指令`);
    this.recordFollowUp(run, item, round.roundIndex);
    run.statusMessage = `${round.title} · 正在开始执行排队消息...`;
    this.setRunQueue(runId, remaining);
    this.emitTelemetry(run, undefined, 'phase', `📤 自动出队执行下一条排队消息 (剩余 ${remaining.length} 条)`, item.prompt);
    this.broadcastRun(run);
    return true;
  }

  private mergeMessageContext(run: TaskRun, items: QueuedUserMessage[]): void {
    const attachments = items.flatMap((item) => item.attachments ?? []);
    const pinnedFiles = [...new Set(items.flatMap((item) => item.pinnedFiles ?? []))]
      .filter(file => !run.pinnedFiles?.includes(file));
    if (!attachments.length && !pinnedFiles.length) return;
    run.originalInputCounts ??= { attachments: run.attachments?.length ?? 0, pinnedFiles: run.pinnedFiles?.length ?? 0 };
    if (attachments.length) run.attachments = [...(run.attachments ?? []), ...attachments];
    if (pinnedFiles.length) run.pinnedFiles = [...(run.pinnedFiles ?? []), ...pinnedFiles];
  }

  private async triggerMidRunSteer(runId: string, item: QueuedUserMessage): Promise<TaskRun> {
    const run = this.mustGetRun(runId);
    this.pendingSteers.set(runId, [...(this.pendingSteers.get(runId) ?? []), item]);
    this.steeringRunIds.add(runId);
    this.emitTelemetry(run, undefined, 'phase', '⚡ 收到中途插话指令，正在中断当前子调用并实时转向', item.prompt);
    const active = this.activeAborts.get(runId);
    if (active) active.abort();
    else if (!this.startingFollowUps.has(runId)) return this.applyPendingSteersAndRestart(runId);
    return this.mustGetRun(runId);
  }

  private async applyPendingSteersAndRestart(runId: string): Promise<TaskRun> {
    this.steeringRunIds.delete(runId);
    const steers = this.pendingSteers.get(runId) ?? [];
    this.pendingSteers.delete(runId);
    const run = this.mustGetRun(runId);
    if (!steers.length) return run;

    const combined: QueuedUserMessage = {
      ...steers[0],
      prompt: steers.map((item) => item.prompt).join('\n\n'),
      attachments: steers.flatMap((item) => item.attachments ?? []),
      pinnedFiles: [...new Set(steers.flatMap((item) => item.pinnedFiles ?? []))],
    };
    this.emitTelemetry(run, undefined, 'phase', '⚡ 收到中途插话指令，已中断当前子调用并实时转向', combined.prompt);
    if (FOLLOW_UP_STATUSES.has(run.status)) return this.startIncrementalFollowUpRound(run, combined);

    run.errorMessage = undefined;
    run.finalAudit = undefined;
    const restartGraphPlanning = !run.plan || run.status === 'planning' || run.status === 'waiting_plan_approval';
    if (run.executionMode === 'deepseek_sop' || !run.plan || run.status === 'planning' ||
      (run.executionMode === 'workflow_graph' && run.status === 'waiting_plan_approval')) {
      if (run.executionMode === 'workflow_graph' && run.workflowGraph && !workflowHasPlanner(run.workflowGraph)) {
        this.recordFollowUp(run, combined, 1);
      } else {
        run.userPlanFeedback = [run.userPlanFeedback, combined.prompt].filter(Boolean).join('\n\n');
        this.mergeMessageContext(run, [combined]);
      }
      if (run.executionMode === 'deepseek_sop') {
        run.status = 'executing_round';
        if (run.sopProgress?.phase === 'gate') {
          run.sopProgress.phase = 'routine';
          run.sopProgress.output = undefined;
        }
        run.statusMessage = '⚡ 已按中途插话指令继续 SOP 执行...';
      } else {
        run.plan = undefined;
        run.planAuditHistory = [];
        run.planConsensusPassed = undefined;
        run.checkpoints = run.checkpoints.filter((checkpoint) => checkpoint.stageKey === 'baseline');
        run.rounds = [];
        run.currentRoundIndex = 0;
        run.status = 'planning';
        run.statusMessage = '⚡ 已按中途插话指令重启顶层规划...';
      }
    } else {
      if (run.currentRoundIndex >= run.plan.rounds.length) {
        const lastSha = run.rounds.at(-1)?.latestCommitSha ?? run.baselineSha;
        this.appendIncrementalRound(run, combined, lastSha, `Round ${run.plan.rounds.length + 1} · 中途插话转向`);
      }
      const spec = run.plan.rounds[run.currentRoundIndex];
      const record = run.rounds[run.currentRoundIndex];
      spec.objective += `\n[中途插话转向]: ${combined.prompt}`;
      spec.neonTasks.push(`中途插话转向指令：${combined.prompt}`);
      spec.solBackendTasks.push(`中途插话转向指令：${combined.prompt}`);
      this.recordFollowUp(run, combined, spec.roundIndex);
      const latestReview = record.crossReviews.at(-1);
      if (latestReview) {
        latestReview.consolidatedActionItems.unshift({
          id: `steer-${combined.id}`, reviewer: 'carbon_arch', severity: 'blocker', category: 'correctness',
          file: '(human-directive)', title: '中途插话转向指令', detail: combined.prompt, suggestedFix: combined.prompt,
        });
        run.switches.maxReviewLoopsPerRound += 1;
        run.switchesRevision = (run.switchesRevision ?? 0) + 1;
      }
      record.status = 'executing';
      run.status = 'executing_round';
      run.statusMessage = '⚡ 已中断当前调用并注入中途插话转向指令，继续执行...';
    }
    if (run.executionMode === 'workflow_graph') {
      // Steering rewrites this round's instructions, but keeps the integrated work of its writers.
      const previous = run.workflowRuntime;
      const committed = previous?.roundIndex === run.currentRoundIndex ? previous.intermediateSha : undefined;
      const replay = previous?.roundIndex === run.currentRoundIndex ? previous.replay : undefined;
      restartWorkflowExecution(run, restartGraphPlanning);
      if (run.workflowRuntime) {
        run.workflowRuntime.intermediateSha = committed;
        run.workflowRuntime.replay = replay;
      }
    }
    this.broadcastRun(run);
    void this.drivePipeline(runId);
    return this.mustGetRun(runId);
  }

  private setDraftPlan(run: TaskRun, plan: ArchitecturePlan): void {
    run.plan = plan;
    run.rounds = plan.rounds.map((round) => ({
      roundIndex: round.roundIndex,
      title: round.title,
      status: 'pending',
      baseCommitSha: run.baselineSha,
      crossReviews: [],
    }));
    run.currentRoundIndex = 0;
  }

  private markPlanReady(run: TaskRun): void {
    run.checkpoints.push({
      stageKey: 'plan_ready',
      label: 'Stage 1 方案制定完成',
      gitSha: run.baselineSha,
      timestamp: new Date().toISOString(),
    });
  }

  private async auditPlanUntilConsensus(
    runId: string,
    signal: AbortSignal,
    budgetHook: NonNullable<RoleTurnOptions['onBeforeInvoke']>,
    failoverHook: (slotId: RoleSlotId, fromDesc: string, toDesc: string, errMsg: string) => void,
  ): Promise<boolean> {
    let run = this.mustGetRun(runId);
    const maxPlanLoops = Math.max(2, run.switches.maxReviewLoopsPerRound || 3);
    const priorIteration = run.planAuditHistory?.at(-1);
    let carbonConfirmedReady = priorIteration?.carbonConfirmedReady ?? true;
    let latestCarbonSummary = priorIteration?.carbonSummary ?? run.plan!.summary;

    const invokePlanRole = (
      slotId: 'auditor_algo_core' | 'reviewer_claude' | 'planner',
      purposeTag: string,
      prompts: { systemPrompt: string; userPrompt: string },
    ) => this.invokeRunAgent(runId, {
      db: this.db,
      agyBridgeScriptPath: this.agyBridgeScriptPath,
      slotId,
      binding: run.roleBindings[slotId],
      purposeTag,
      cwd: run.worktreePath,
      ...prompts,
      userPrompt: prompts.userPrompt + taskGuidance(run.userPlanFeedback),
      writable: false,
      allowShellCommands: false,
      allowMcpTools: false,
      ephemeralCleanRoom: slotId !== 'planner',
      enableAutoFailover: run.switches.enableAutoFailover !== false,
      onBeforeInvoke: budgetHook,
      onFailover: (fromDesc, toDesc, error) => failoverHook(slotId, fromDesc, toDesc, error),
      signal,
    });

    for (let iteration = (priorIteration?.iteration ?? 0) + 1; iteration <= maxPlanLoops; iteration++) {
      run.status = 'planning';
      run.activeStageSlot = 'auditor_algo_core';
      run.statusMessage = `Astra × Claude 正在并行严审 Carbon 的顶层方案 (第 ${iteration} 轮)...`;
      this.broadcastRun(run);

      const promptInputs = {
        instruction: run.instruction,
        plan: run.plan!,
        iteration,
        carbonConfirmedReady,
        carbonSummary: latestCarbonSummary,
      };
      const audits = await Promise.allSettled([
        invokePlanRole('auditor_algo_core', 'stage1_plan_audit_astra', buildStage1PlanAuditPrompts(promptInputs)),
        invokePlanRole('reviewer_claude', 'stage1_plan_audit_claude', buildStage1PlanAuditPrompts({
          ...promptInputs, reviewer: 'Claude',
        })),
      ]);
      signal.throwIfAborted();
      run = this.mustGetRun(runId);
      const parseVerdict = (
        audit: typeof audits[number],
        reviewer: 'astra_algo' | 'claude_eng',
        name: string,
      ) => {
        if (audit.status === 'rejected') throw audit.reason;
        const verdict = extractJsonObject<Partial<{
          approved: boolean;
          summary: string;
          findings: ReviewFinding[];
        }> | null>(secretVault.scrubText(runId, audit.value.finalText), null);
        const validFindings = Array.isArray(verdict?.findings) &&
          verdict.findings.every((finding) => finding && ['blocker', 'major', 'minor', 'nit'].includes(finding.severity));
        const findings: ReviewFinding[] = validFindings
          ? verdict!.findings!.map((finding, index) => ({
              ...finding,
              id: `plan-audit-${reviewer}-${iteration}-${index + 1}`,
              reviewer,
            }))
          : [];
        const blocking = findings.some((finding) => finding.severity === 'blocker' ||
          (run.switches.strictMajorBlock && finding.severity === 'major'));
        return {
          findings,
          approved: validFindings && verdict?.approved === true && !blocking,
          summary: typeof verdict?.summary === 'string' ? verdict.summary : name + ' 未返回有效的方案审计结论。',
        };
      };
      const astra = parseVerdict(audits[0], 'astra_algo', 'Astra');
      const claude = parseVerdict(audits[1], 'claude_eng', 'Claude');
      const findings = [...astra.findings, ...claude.findings];
      const consensusPassed = astra.approved && claude.approved && carbonConfirmedReady;
      const auditSummary = `Astra: ${astra.summary}\nClaude: ${claude.summary}`;
      const entry: PlanAuditIteration = {
        iteration,
        astraApproved: astra.approved,
        astraSummary: astra.summary,
        claudeApproved: claude.approved,
        claudeSummary: claude.summary,
        claudeFindings: claude.findings,
        findings,
        carbonConfirmedReady,
        carbonSummary: latestCarbonSummary,
        consensusPassed,
        timestamp: new Date().toISOString(),
      };

      if (consensusPassed) {
        entry.carbonRevised = iteration > 1;
        run.planAuditHistory!.push(entry);
        run.planConsensusPassed = true;
        this.emitTelemetry(run, 'auditor_algo_core', 'phase',
          `✅ Claude × Gemini × GPT 三方方案共审达成一致，准予放行 (共 ${iteration} 轮)`, auditSummary);
        this.broadcastRun(run);
        return true;
      }

      if (iteration < maxPlanLoops) {
        this.emitTelemetry(run, 'auditor_algo_core', 'audit',
          `第 ${iteration} 轮方案严审未达成一致，退回 Carbon 修订`, auditSummary);
        const plannerSpec = this.db.resolveModelSpec(run.roleBindings.planner.modelSpecId);
        run.activeStageSlot = 'planner';
        run.statusMessage = `${plannerSpec.displayName} 正在根据 Astra 与 Claude 的审计意见修订顶层方案 (第 ${iteration} 轮)...`;
        this.broadcastRun(run);

        const revision = await invokePlanRole('planner', 'stage1_plan_revision_carbon', buildStage1PlanRevisionPrompts({
          instruction: run.instruction,
          plan: run.plan!,
          astraSummary: astra.summary,
          claudeSummary: claude.summary,
          findings,
        }));
        signal.throwIfAborted();
        run = this.mustGetRun(runId);
        const revisionText = secretVault.scrubText(runId, revision.finalText);
        const revised = extractJsonObject<Partial<ArchitecturePlan> & {
          carbonConfirmedReady?: boolean;
          revisionSummary?: string;
        } | null>(revisionText, null);
        const validPlan = typeof revised?.summary === 'string' && typeof revised.architectureMarkdown === 'string' &&
          typeof revised.interfaceContract === 'string' && Array.isArray(revised.scopeBoundaries?.backendPaths) &&
          Array.isArray(revised.scopeBoundaries.generalPaths) && Array.isArray(revised.scopeBoundaries.sharedReadOnlyPaths) &&
          Array.isArray(revised.globalRisksAndInvariants) && Array.isArray(revised.rounds) &&
          revised.rounds.length > 0 && revised.rounds.every((round) => round && typeof round === 'object');
        if (validPlan) this.setDraftPlan(run, normalizeArchitecturePlan(revisionText, run.instruction));
        carbonConfirmedReady = validPlan && revised?.carbonConfirmedReady === true;
        latestCarbonSummary = validPlan
          ? typeof revised?.revisionSummary === 'string' ? revised.revisionSummary : run.plan!.summary
          : 'Carbon 未返回完整的修订方案，保留上一版方案待复审。';
        entry.carbonRevised = validPlan;
        entry.carbonConfirmedReady = carbonConfirmedReady;
        entry.carbonSummary = latestCarbonSummary;
        this.emitTelemetry(run, 'planner', 'phase',
          validPlan ? 'Carbon 已提交方案修订，等待 Astra 与 Claude 复审' : 'Carbon 修订未生成完整方案',
          latestCarbonSummary);
      }

      run.planAuditHistory!.push(entry);
      this.broadcastRun(run);
    }

    return false;
  }

  private async drivePipeline(
    runId: string,
    opts?: { forceAllowDestructive?: boolean },
  ): Promise<void> {
    if (this.activeAborts.has(runId) || this.deletingRuns.has(runId) || !this.db.getRun(runId)) {
      return;
    }

    const abortController = new AbortController();
    this.activeAborts.set(runId, abortController);
    let resolveStopped!: () => void;
    const stopped = new Promise<void>((resolve) => { resolveStopped = resolve; });
    this.pipelineStops.set(runId, stopped);
    const signal = abortController.signal;
    const budgetHook = (slotId: RoleSlotId) => this.consumeCallBudget(runId, slotId);
    const failoverHook = (
      slotId: RoleSlotId,
      fromDesc: string,
      toDesc: string,
      errMsg: string,
    ) => {
      const latest = this.db.getRun(runId);
      if (!latest) return;
      this.emitTelemetry(
        latest,
        slotId,
        'warning',
        `🔄 故障自动转移：${fromDesc} → ${toDesc}`,
        `上次调用未完成（${errMsg.slice(0, 300)}），正在按设置重试。`,
      );
    };

    try {
      let run = this.mustGetRun(runId);
      if (run.worktreePath) {
        await this.gitMgr.assertTaskWorktree(run.repoPath, run.worktreePath, run.integrationBranch);
        signal.throwIfAborted();
        run = this.mustGetRun(runId);
      }
      if (run.executionMode === 'workflow_graph') {
        checkNodeAccess(this.db, activeModelNodes(run.workflowGraph!, run.roleBindings, run.practice), run.repoPath, run.nodeMcpDigests ?? {});
        await executeWorkflowGraphRun(run, {
          modelConfigKey: () => this.workflowContextKey(run),
          git: this.gitMgr, signal,
          onDelivery: snapshot => {
            if (snapshot.practice || snapshot.workflowRuntime?.replay) return;
            if (snapshot.sopExecution && !snapshot.sopExecution.recorded && snapshot.matchedSopId) {
              const used = this.db.getSopPlaybook(snapshot.matchedSopId);
              if (used && !hasSkippedChecks(snapshot) && !hasPlanOverride(snapshot) && !snapshot.followUps?.length && snapshot.deliveryEvidence?.decision !== 'waived'
                && !snapshot.workflowRuntime?.finalForced?.length && snapshot.rounds.every(round => round.verificationStatus !== 'waived' && allCodeGatesPassed(round))) {
                this.db.upsertSopPlaybook({ ...used, occurrenceCount: used.occurrenceCount + 1,
                  stats: { ...used.stats, successCount: used.stats.successCount + 1 } });
              }
              snapshot.sopExecution.recorded = true;
            } else if (snapshot.switches.enableAutoSopRouting !== false && canLearnWorkflowSop(snapshot)) {
              snapshot.sopSuggestion = recordRunAndCheckSopTrigger(this.db, snapshot);
            }
          },
          confirmSop: snapshot => {
            const current = snapshot.matchedSopId && this.db.getSopPlaybook(snapshot.matchedSopId);
            if (!current || current.projectKey !== sopProjectKey(snapshot.repoPath)
              || !current.authorizedForDeepseek || current.ignoredByUser || current.version !== snapshot.sopExecution?.version) {
              throw new Error('SOP 已撤销或变更，请重新启动任务。');
            }
          },
          publish: (snapshot) => { if (!signal.aborted) this.broadcastRun(snapshot); },
          recordInterruptedUsage: (nodeId, calls, tokens) => {
            // Apply the last usage delta without restoring a running snapshot after cancellation.
            const latest = this.db.getRun(runId);
            const node = latest?.nodeStates?.[nodeId];
            if (!latest || !node) return;
            node.calls = (node.calls ?? 0) + calls;
            node.totalTokens = (node.totalTokens ?? 0) + tokens;
            this.broadcastRun(latest);
          },
          read: () => this.mustGetRun(runId),
          invoke: (turn) => this.invokeRunAgent(runId, {
            ...turn, db: this.db, agyBridgeScriptPath: this.agyBridgeScriptPath, onBeforeInvoke: budgetHook,
            ...(run.practice ? { purposeTag: 'practice_' + turn.purposeTag,
              binding: { ...turn.binding, channel: 'dry_run_sim' as const, fallbackChannel: undefined, fallbackModelSpecId: undefined },
              allowShellCommands: false } : {}),
            onFailover: (from, to, error) => failoverHook(turn.slotId, from, to, error),
          }),
          modelName: (id) => this.db.resolveModelSpec(id).displayName,
          recordCheck: (modelId,purpose,passed) => this.db.recordModelUse(modelId,purpose,passed,0,0),
          memory: (snapshot, extraPinned) => snapshot.practice ? '' : buildProjectMemoryPromptBlock(this.db, snapshot.worktreePath,
            snapshot.repoPath, [...new Set([...(snapshot.pinnedFiles ?? []), ...(extraPinned ?? [])])]),
          log: (slot, kind, title, content, model) => this.emitTelemetry(this.mustGetRun(runId), slot, kind, title, content, model),
          notify: (title, body) => this.emit('attention_needed', { runId, title, body }),
          dequeue: () => this.dequeueNextQueuedMessageIntoRound(runId, signal),
          hasQueuedMessages: () => this.getRunQueue(runId).length > 0,
          merge: () => this.mergeDelivery(runId, true),
          scrub: (value) => secretVault.scrubText(runId, value),
        });
        return;
      }

      // Route authorized SOP runs directly to the DeepSeek SOP Execution Pipeline
      if (run.executionMode === 'deepseek_sop') {
        const hasFollowUp = await this.driveDeepseekSopPipeline(
          runId,
          signal,
          Boolean(opts?.forceAllowDestructive),
          budgetHook,
          failoverHook,
        );
        if (!hasFollowUp) return;
        run = this.mustGetRun(runId);
      }

      // =========================================================================
      // STAGE 1: Carbon Top-Level Architecture & Interface Contract Planning
      // =========================================================================
      const initialStageCfg = normalizeStageConfig(run.stageConfig, run.switches);
      if (!run.plan) {
        if (!initialStageCfg.enablePlanning) {
          const passThroughPlan: ArchitecturePlan = {
            summary: `直通执行计划：${run.instruction.slice(0, 80)}`,
            architectureMarkdown: '本会话已按配置跳过 Stage 1 顶层规划，直接进入执行环节。',
            interfaceContract: '严格遵循用户任务指令与项目既有代码契约。',
            scopeBoundaries: {
              backendPaths: ['backend', 'server', 'api'],
              generalPaths: ['frontend', 'client', 'src', 'shared'],
              sharedReadOnlyPaths: [],
            },
            rounds: [
              {
                roundIndex: 1,
                title: 'Round 1 · 直通执行',
                objective: run.instruction,
                deepseekAutoTasks: [],
                neonTasks: [run.instruction],
                solBackendTasks: [run.instruction],
                algorithmAuditFocus: ['核心逻辑正确性、边界条件与时间/空间复杂度'],
                verificationCommands: [],
                acceptanceChecklist: ['完整交付任务目标，禁止遗留 TODO/FIXME/Not implemented 占位代码'],
              },
            ],
            globalRisksAndInvariants: ['保持输入边界校验与代码契约完整性'],
          };
          run.plan = passThroughPlan;
          run.rounds = passThroughPlan.rounds.map((r) => ({
            roundIndex: r.roundIndex,
            title: r.title,
            status: 'pending',
            baseCommitSha: run.baselineSha,
            crossReviews: [],
          }));
          run.currentRoundIndex = 0;
          this.emitTelemetry(
            run,
            undefined,
            'phase',
            '已按本会话配置跳过 Stage 1 顶层规划（直通模式）',
            `已直接生成 1 轮直通任务单，跳过规划与方案确认门禁。`,
          );
          this.broadcastRun(run);
        } else {
          run.status = 'planning';
          run.activeStageSlot = 'planner';
          const plannerSpec = this.db.resolveModelSpec(run.roleBindings.planner.modelSpecId);
          run.statusMessage = `${plannerSpec.displayName} 正在扫描代码仓并制定顶层架构与接口契约...`;
          this.broadcastRun(run);

          const repoTree = this.gitMgr.buildRepoOverview(run.worktreePath);
          const plannerMemoryBlock = buildProjectMemoryPromptBlock(
            this.db,
            run.worktreePath,
            run.repoPath,
            run.pinnedFiles,
          );
          const plannerPrompts = buildPlannerPrompts({
            instruction: run.instruction,
            topology: run.topology,
            repoTree,
            userFeedback: run.userPlanFeedback,
            projectMemoryBlock: plannerMemoryBlock,
          });

          const planRes = await this.invokeRunAgent(runId, {
            db: this.db,
            agyBridgeScriptPath: this.agyBridgeScriptPath,
            slotId: 'planner',
            binding: run.roleBindings.planner,
            purposeTag: 'stage1_plan',
            cwd: run.worktreePath,
            systemPrompt: plannerPrompts.systemPrompt,
            userPrompt: plannerPrompts.userPrompt,
            writable: false,
            allowShellCommands: false,
            attachments: run.attachments,
            enableAutoFailover: run.switches.enableAutoFailover !== false,
            onBeforeInvoke: budgetHook,
            onFailover: (fromDesc, toDesc, errMsg) =>
              failoverHook('planner', fromDesc, toDesc, errMsg),
            signal,
            onThought: (t) =>
              this.emitTelemetry(run, 'planner', 'thought', `${plannerSpec.displayName} 架构思考`, t),
            onToolCall: (n, d) =>
              this.emitTelemetry(run, 'planner', 'tool_call', `${plannerSpec.displayName} 探查仓库: ${n}`, d),
          });

          signal.throwIfAborted();
          run = this.mustGetRun(runId);
          const parsedPlan = normalizeArchitecturePlan(secretVault.scrubText(runId, planRes.finalText), run.instruction);
          run.planAuditHistory = [];
          run.planConsensusPassed = undefined;
          this.setDraftPlan(run, parsedPlan);

          this.emitTelemetry(
            run,
            'planner',
            'phase',
            `${plannerSpec.displayName} 已输出顶层架构与契约 (共 ${parsedPlan.rounds.length} 轮里程碑)`,
            `${parsedPlan.summary}\n\n契约预览:\n${parsedPlan.interfaceContract.slice(0, 800)}`,
          );

          this.broadcastRun(run);
        }
      }

      const pendingPlanGate = initialStageCfg.enablePlanning && run.planAuditHistory !== undefined
        && !run.checkpoints.some((checkpoint) => checkpoint.stageKey === 'plan_ready');
      if (pendingPlanGate) {
        if (initialStageCfg.enablePlanAudit && run.planConsensusPassed !== true) {
          const passed = await this.auditPlanUntilConsensus(runId, signal, budgetHook, failoverHook);
          signal.throwIfAborted();
          run = this.mustGetRun(runId);
          if (!passed) {
            run.planConsensusPassed = false;
            run.status = 'waiting_plan_approval';
            run.activeStageSlot = 'auditor_algo_core';
            run.statusMessage = `Carbon、Astra 与 Claude 经 ${run.planAuditHistory!.length} 轮方案严审仍未完全达成一致，已暂停请人工裁决放行或反馈重规划`;
            this.broadcastRun(run);
            this.emit('attention_needed', {
              runId,
              title: 'Stage 1B 方案会审待人工裁决',
              body: run.statusMessage,
            });
            return;
          }
        }

        this.markPlanReady(run);

        if (run.switches.requirePlanApproval) {
          run.status = 'waiting_plan_approval';
          run.activeStageSlot = 'planner';
          run.statusMessage = '顶层方案已就绪，等待人工确认放行（也可关闭“方案确认门禁”实现全自动直通）';
          this.broadcastRun(run);
          this.emit('attention_needed', {
            runId: run.id,
            title: 'Stage 1 架构方案待确认',
            body: run.plan!.summary,
          });
          return;
        }
        this.broadcastRun(run);
      }

      // If Plan-Only session (enablePlanning=true and ALL downstream stages disabled), finish cleanly!
      run = this.mustGetRun(runId);
      const postPlanStageCfg = normalizeStageConfig(run.stageConfig, run.switches);
      const planOnly =
        postPlanStageCfg.enablePlanning &&
        !postPlanStageCfg.enableMainExecution &&
        !postPlanStageCfg.enableArchReview &&
        !postPlanStageCfg.enableAlgoReview &&
        !postPlanStageCfg.enableClaudeReview &&
        !postPlanStageCfg.enableFinalAudit;
      if (planOnly && !run.followUps?.length) {
        signal.throwIfAborted();
        if (!this.getRunQueue(runId).length || !await this.dequeueNextQueuedMessageIntoRound(runId, signal)) {
          run.status = 'completed_merged';
          run.activeStageSlot = undefined;
          run.statusMessage = '仅规划模式已完成：Stage 1 顶层架构方案与契约已生成（已跳过后续编码与审计环节）。';
          this.emitTelemetry(
            run,
            'planner',
            'phase',
            '仅规划模式已完成',
            '本会话仅开启了 Stage 1 规划环节，架构方案与契约已产出，流水线正常结束。',
          );
          this.broadcastRun(run);
          return;
        }
      }

      // =========================================================================
      // STAGE 2 & STAGE 3: Round-by-Round Execution + Optional Cross-Review
      // =========================================================================
      run = this.mustGetRun(runId);
      while (true) {
        signal.throwIfAborted();
        while (run.currentRoundIndex < run.plan!.rounds.length) {
          run = this.mustGetRun(runId);
          const roundStageCfg = normalizeStageConfig(run.stageConfig, run.switches);
          const roundSpec = run.plan!.rounds[run.currentRoundIndex];
          let roundRec = run.rounds[run.currentRoundIndex];

          if (
            !planOnly && !roundStageCfg.enableMainExecution &&
            activeCodeReviewSlots(roundStageCfg).length === 0
          ) {
            roundRec.status = 'passed';
            run.currentRoundIndex += 1;
            this.broadcastRun(run);
            continue;
          }

          const roundStartSha = await this.gitMgr.commitAll(
            run.worktreePath,
            `chore: baseline before round ${roundSpec.roundIndex}`,
          );
          signal.throwIfAborted();
          if (roundRec.status === 'pending' && roundRec.crossReviews.length === 0) {
            roundRec.baseCommitSha = roundStartSha;
            this.broadcastRun(run);
          }

          let roundConverged = false;
          const startAttempt = roundRec.crossReviews.length + 1;

          for (
            let attempt = startAttempt;
            attempt <= run.switches.maxReviewLoopsPerRound;
            attempt++
          ) {
            run = this.mustGetRun(runId);
            const attemptStageCfg = normalizeStageConfig(run.stageConfig, run.switches);
            roundRec = run.rounds[run.currentRoundIndex];
            const previousReview =
              roundRec.crossReviews.length > 0
                ? roundRec.crossReviews[roundRec.crossReviews.length - 1]
                : undefined;
            const reworkFindings: ReviewFinding[] | undefined =
              previousReview && (!previousReview.gatePassed ||
                previousReview.consolidatedActionItems.some((finding) => finding.id.startsWith('steer-')))
                ? previousReview.consolidatedActionItems
                : undefined;

            const execModeDesc = !attemptStageCfg.enableMainExecution
              ? '仅审核模式'
              : attemptStageCfg.executionStyle === 'lead_only'
                ? '仅 Neon 单模型直出'
                : attemptStageCfg.executionStyle === 'builder_only'
                  ? '仅 Astra 单模型直出'
                  : run.topology === 'scheme_a'
                    ? '方案 A: Neon 指挥 Astra'
                    : '方案 B (Neon + Astra 并行分治)';

            run.status = 'executing_round';
            roundRec.status = reworkFindings ? 'reworking' : 'executing';
            run.activeStageSlot = attemptStageCfg.enableMainExecution && attemptStageCfg.executionStyle === 'builder_only'
              ? 'backend_builder'
              : 'executor_lead';
            run.statusMessage = reworkFindings
              ? `${roundSpec.title} · 第 ${attempt} 轮整改修复中 (${execModeDesc})...`
              : `${roundSpec.title} · 正在编码执行 (${execModeDesc})...`;
            this.broadcastRun(run);

            const logAdapter = (
              slotId: RoleSlotId,
              kind: TelemetryEvent['kind'],
              title: string,
              content: string,
            ) => {
              const latest = this.mustGetRun(runId);
              latest.activeStageSlot = slotId;
              this.emitTelemetry(latest, slotId, kind, title, content);
            };

            const activeFollowUps = (run.followUps ?? []).filter(
              (f) => f.roundIndex === roundSpec.roundIndex,
            );
            const attachments = [...(run.attachments ?? []), ...activeFollowUps.flatMap((f) => f.attachments ?? [])];
            const roundAttachments = attachments.length ? attachments : undefined;
            const roundPinnedFiles = [...new Set([
              ...(run.pinnedFiles ?? []),
              ...activeFollowUps.flatMap((f) => f.pinnedFiles ?? []),
            ])];
            const roundMemoryBlock = buildProjectMemoryPromptBlock(
              this.db,
              run.worktreePath,
              run.repoPath,
              roundPinnedFiles,
            ) + taskGuidance(run.userPlanFeedback);

            const createOnDemandDeepseekTool: DeepseekToolFactory | undefined =
              run.switches.enableDeepseekAutoChore !== false && run.roleBindings.auto_chore
                ? (caller) => async ({ task, targetPaths, readOnly }) => {
                    signal.throwIfAborted();
                    const latest = this.mustGetRun(runId);
                    const binding = latest.roleBindings.auto_chore;
                    if (latest.switches.enableDeepseekAutoChore === false || !binding) {
                      throw new Error('DeepSeek automation tool is disabled for this role or run.');
                    }

                    const writable = caller.writable && !readOnly;
                    const allowShellCommands = caller.allowShellCommands && !readOnly;
                    const targets = targetPaths?.map((target) => {
                      if (!target.trim() || path.isAbsolute(target)) {
                        throw new Error('DeepSeek target paths must be relative to the current worktree.');
                      }
                      const { rel } = resolveSafePath(caller.cwd, target.trim());
                      if (!rel) throw new Error('DeepSeek target paths must name a file or directory below the worktree root.');
                      if (writable) assertWriteAllowed(rel, caller);
                      return rel;
                    });
                    const allowedWritePrefixes = targets?.length ? targets : caller.allowedWritePrefixes;
                    const blockedWritePrefixes = caller.blockedWritePrefixes;
                    const chorePrompts = buildDeepseekAutoChorePrompts({
                      plan: latest.plan!,
                      round: roundSpec,
                      task,
                      writable,
                      allowedWritePrefixes,
                      blockedWritePrefixes,
                    });

                    const title = '⚡ 主环节按需触发 DeepSeek 自动化工具';
                    this.emitTelemetry(latest, 'auto_chore', 'tool_call', title, task);
                    const choreRes = await this.invokeRunAgent(runId, {
                      db: this.db,
                      agyBridgeScriptPath: this.agyBridgeScriptPath,
                      slotId: 'auto_chore',
                      binding,
                      purposeTag: 'auto_chore_deepseek',
                      cwd: caller.cwd,
                      ...chorePrompts,
                      writable,
                      allowShellCommands,
                      allowedWritePrefixes,
                      blockedWritePrefixes,
                      attachments: roundAttachments,
                      enableAutoFailover: latest.switches.enableAutoFailover !== false,
                      onBeforeInvoke: budgetHook,
                      onFailover: (fromDesc, toDesc, errMsg) => failoverHook('auto_chore', fromDesc, toDesc, errMsg),
                      signal,
                      onThought: (t) => this.emitTelemetry(latest, 'auto_chore', 'thought', 'DeepSeek 自动化思考', t),
                      onToolCall: (n, d) => this.emitTelemetry(latest, 'auto_chore', 'tool_call', `DeepSeek 工具: ${n}`, d),
                    });

                    signal.throwIfAborted();
                    const updated = this.mustGetRun(runId);
                    const receipt = secretVault.scrubText(runId, choreRes.finalText);
                    const record = updated.rounds.find((item) => item.roundIndex === roundSpec.roundIndex)!;
                    record.autoChoreSummary = [record.autoChoreSummary, receipt].filter(Boolean).join('\n\n');
                    this.emitTelemetry(updated, 'auto_chore', 'phase', 'DeepSeek 自动化工具已完成', receipt);
                    this.broadcastRun(updated);
                    return receipt;
                  }
                : undefined;

            if (attemptStageCfg.enableMainExecution || (planOnly && activeFollowUps.length > 0)) {
              const directScope = { cwd: run.worktreePath, writable: true, allowShellCommands: true };
              if (attemptStageCfg.executionStyle === 'collaborative') {
                if (run.topology === 'scheme_a') {
                  await executeTopologyBRound({
                    invokeDeepseekTool: createOnDemandDeepseekTool?.(directScope),
                    onUsage: this.observeRunUsage(runId),
                    run,
                    round: roundSpec,
                    roundRecord: roundRec,
                    reworkFindings,
                    projectMemoryBlock: roundMemoryBlock,
                    attachments: roundAttachments,
                    db: this.db,
                    gitMgr: this.gitMgr,
                    agyBridgeScriptPath: this.agyBridgeScriptPath,
                    onBeforeInvoke: budgetHook,
                    onFailover: failoverHook,
                    onDeliveryFailure: this.handleFailure(runId, signal),
                    signal,
                    emitLog: logAdapter,
                  });
                } else {
                  await executeTopologyARound({
                    createOnDemandDeepseekTool,
                    onUsage: this.observeRunUsage(runId),
                    run,
                    round: roundSpec,
                    roundRecord: roundRec,
                    reworkFindings,
                    projectMemoryBlock: roundMemoryBlock,
                    attachments: roundAttachments,
                    db: this.db,
                    gitMgr: this.gitMgr,
                    agyBridgeScriptPath: this.agyBridgeScriptPath,
                    onBeforeInvoke: budgetHook,
                    onFailover: failoverHook,
                    onDeliveryFailure: this.handleFailure(runId, signal),
                    signal,
                    emitLog: logAdapter,
                  });
                }
              } else {
                // Single-model direct execution: lead_only (Neon) or builder_only (Astra)
                const targetSlot: 'executor_lead' | 'backend_builder' =
                  attemptStageCfg.executionStyle === 'builder_only'
                    ? 'backend_builder'
                    : 'executor_lead';
                const targetBinding = run.roleBindings[targetSlot];
                const targetSpec = this.db.resolveModelSpec(targetBinding.modelSpecId);
                run.activeStageSlot = targetSlot;
                run.statusMessage = reworkFindings
                  ? `${roundSpec.title} · ${targetSpec.displayName} 单模型直出整改中...`
                  : `${roundSpec.title} · ${targetSpec.displayName} 单模型直出编码中...`;
                this.broadcastRun(run);

                const directPrompts = buildSingleDirectExecPrompts({
                  instruction: run.instruction,
                  plan: run.plan!,
                  round: roundSpec,
                  targetSlot,
                  enableDeepseekTool: Boolean(createOnDemandDeepseekTool),
                  reworkFindings,
                  projectMemoryBlock: roundMemoryBlock,
                });

                const directRes = await this.invokeRunAgent(runId, {
                  db: this.db,
                  agyBridgeScriptPath: this.agyBridgeScriptPath,
                  slotId: targetSlot,
                  binding: targetBinding,
                  purposeTag: 'single_direct_exec',
                  ...directScope,
                  invokeDeepseekTool: createOnDemandDeepseekTool?.(directScope),
                  systemPrompt: directPrompts.systemPrompt,
                  userPrompt: directPrompts.userPrompt,
                  attachments: roundAttachments,
                  extraEnv: secretVault.getEnvForRun(run.id),
                  enableAutoFailover: run.switches.enableAutoFailover !== false,
                  onBeforeInvoke: budgetHook,
                  onFailover: (fromDesc, toDesc, errMsg) =>
                    failoverHook(targetSlot, fromDesc, toDesc, errMsg),
                  signal,
                  onThought: (t) =>
                    logAdapter(targetSlot, 'thought', `${targetSpec.displayName} 直出编码思考`, t),
                  onToolCall: (n, d) =>
                    logAdapter(targetSlot, 'tool_call', `${targetSpec.displayName} 工具: ${n}`, d),
                });

                this.emitTelemetry(
                  run,
                  targetSlot,
                  'phase',
                  `${targetSpec.displayName} 单模型直出已完成`,
                  directRes.finalText.slice(0, 1200),
                );

                roundRec.directExecSummary = directRes.finalText;
              }
            }

            signal.throwIfAborted();
            // Persist Scheme A/B/Direct execution summaries while preserving any live user binding/switch edits
            const capturedSchemeA = roundRec.schemeASummaries;
            const capturedDispatches = roundRec.commanderDispatches;
            const capturedDirect = roundRec.directExecSummary;
            run = this.mustGetRun(runId);
            roundRec = run.rounds[run.currentRoundIndex];
            if (capturedSchemeA) roundRec.schemeASummaries = capturedSchemeA;
            if (capturedDispatches) roundRec.commanderDispatches = capturedDispatches;
            if (capturedDirect) roundRec.directExecSummary = capturedDirect;
            this.broadcastRun(run);

            // Optional Automated Verification Commands
            let verificationOutput = '（自动验证开关已关闭）';
            if (run.switches.runVerificationCommands && roundSpec.verificationCommands.length > 0) {
              const ver = await runShellVerification(
                roundSpec.verificationCommands,
                run.worktreePath,
              );
              signal.throwIfAborted();
              verificationOutput = ver.combinedOutput;
              this.emitTelemetry(
                run,
                'executor_lead',
                ver.passed ? 'command' : 'warning',
                ver.passed ? '本轮本地构建/测试校验通过' : '本轮验证命令返回非零退出码',
                verificationOutput,
              );
            }

            // Sisyphus Anti-Half-Baked Completion Guard: scan changed files for unimplemented stubs
            const { changedFiles: roundChangedFiles } = await this.gitMgr.captureDiffAgainst(
              run.worktreePath,
              roundRec.baseCommitSha,
            );
            signal.throwIfAborted();
            const stubHits = scanStubsInChangedFiles(run.worktreePath, roundChangedFiles);
            if (stubHits.length > 0) {
              const stubReport =
                `[SISYPHUS COMPLETION GUARD] 检测到 ${stubHits.length} 处未实现占位/存根代码（严格门禁下禁止半成品放行）：\n` +
                stubHits.map((h) => `- ${h}`).join('\n');
              verificationOutput = `${verificationOutput}\n\n${stubReport}`;
              this.emitTelemetry(
                run,
                'executor_lead',
                'warning',
                `⚠️ Sisyphus 完备度检查发现 ${stubHits.length} 处未实现占位代码`,
                stubReport,
              );
            }

            // STAGE 3: Configurable Clean-Room Cross-Review (Carbon × Astra / Single / Skipped)
            run = this.mustGetRun(runId);
            const reviewStageCfg = normalizeStageConfig(run.stageConfig, run.switches);
            roundRec = run.rounds[run.currentRoundIndex];

            const reviewSlots = activeCodeReviewSlots(reviewStageCfg);
            if (reviewSlots.length === 0) {
              const checkpointSha = await this.gitMgr.commitAll(
                run.worktreePath,
                `feat(round-${roundSpec.roundIndex}): direct checkpoint (Stage 3 review skipped)`,
              );
              signal.throwIfAborted();
              roundRec.status = 'passed';
              roundRec.latestCommitSha = checkpointSha;
              run.checkpoints.push({
                stageKey: `round_${roundSpec.roundIndex}_done`,
                label: `Round ${roundSpec.roundIndex} 执行完成快照`,
                gitSha: checkpointSha,
                roundIndex: roundSpec.roundIndex,
                timestamp: new Date().toISOString(),
              });
              this.emitTelemetry(
                run,
                undefined,
                'phase',
                `Round ${roundSpec.roundIndex} 已按本会话配置跳过 Stage 3 交叉会审`,
                `已自动提交本轮工作区检查点 (${checkpointSha.slice(0, 8)}) 并推进至下一阶段。`,
              );
              this.broadcastRun(run);
              roundConverged = true;
              break;
            }

            run.status = 'cross_reviewing';
            roundRec.status = 'cross_reviewing';
            run.activeStageSlot = reviewSlots.includes('auditor_algo_core') ? 'auditor_algo_core' : reviewSlots[0];
            run.statusMessage = `${roundSpec.title} · 正在净室评审本轮 Diff（${codeReviewLabel(reviewSlots)}）...`;
            this.broadcastRun(run);

            const crossReview = await runCleanRoomDualCrossReview({
              onUsage: this.observeRunUsage(runId),
              run,
              round: roundSpec,
              attempt,
              baseSha: roundRec.baseCommitSha,
              verificationOutput,
              projectMemoryBlock: roundMemoryBlock,
              enableArchReview: reviewStageCfg.enableArchReview,
              enableAlgoReview: reviewStageCfg.enableAlgoReview,
              enableClaudeReview: reviewStageCfg.enableClaudeReview,
              db: this.db,
              gitMgr: this.gitMgr,
              agyBridgeScriptPath: this.agyBridgeScriptPath,
              onBeforeInvoke: budgetHook,
              onFailover: failoverHook,
              onDeliveryFailure: this.handleFailure(runId, signal),
              signal,
              emitLog: logAdapter,
            });
            signal.throwIfAborted();

            // Reload latest run in case user toggled switches mid-review
            run = this.mustGetRun(runId);
            const liveRecord = run.rounds[run.currentRoundIndex];
            liveRecord.crossReviews.push(crossReview);

            if (crossReview.gatePassed) {
              const reviewerLabel = [crossReview.carbonReport, crossReview.astraReport, crossReview.claudeReport]
                .flatMap((report) => report && !report.skipped ? [report.modelDisplayName] : []).join(' & ');
              const approvedSha = await this.gitMgr.commitAll(
                run.worktreePath,
                `feat(round-${roundSpec.roundIndex}): reviewed by ${reviewerLabel}`,
              );
              signal.throwIfAborted();
              crossReview.gitCheckpointSha = approvedSha;
              liveRecord.status = 'passed';
              liveRecord.latestCommitSha = approvedSha;
              run.checkpoints.push({
                stageKey: `round_${roundSpec.roundIndex}_done`,
                label: `Round ${roundSpec.roundIndex} ${codeReviewLabel(reviewSlots)}通过快照`,
                gitSha: approvedSha,
                roundIndex: roundSpec.roundIndex,
                timestamp: new Date().toISOString(),
              });
              this.broadcastRun(run);
              roundConverged = true;
              break;
            }

            this.broadcastRun(run);
          }

          if (!roundConverged) {
            run = this.mustGetRun(runId);
            run.rounds[run.currentRoundIndex].status = 'paused_escalation';
            run.status = 'waiting_human_arbitration';
            run.statusMessage = `${roundSpec.title} 连续 ${run.switches.maxReviewLoopsPerRound} 轮交叉审核仍存在阻断分歧，已挂起等待人工拍板或切换模型重试`;
            this.broadcastRun(run);
            this.emit('attention_needed', {
              runId: run.id,
              title: '交叉审核未收敛，等待人工裁决',
              body: run.statusMessage,
            });
            return;
          }

          run = this.mustGetRun(runId);
          run.currentRoundIndex += 1;
          this.broadcastRun(run);
        }

        if (this.getRunQueue(runId).length && await this.dequeueNextQueuedMessageIntoRound(runId, signal)) {
          run = this.mustGetRun(runId);
          continue;
        }

        // =========================================================================
        // STAGE 4: Optional Final Holistic Core & Algorithm Release Audit (Astra)
        // =========================================================================
        run = this.mustGetRun(runId);
        const finalStageCfg = normalizeStageConfig(run.stageConfig, run.switches);
        const finalDiffSha = await this.gitMgr.commitAll(run.worktreePath, 'chore: snapshot before delivery');
        const { diffPatch: fullDiff, changedFiles: finalChangedFiles } =
          await this.gitMgr.readDiff(run.worktreePath, run.baselineSha, finalDiffSha);
        signal.throwIfAborted();
        run.finalDiffSha = finalDiffSha;
        run.finalDiffPatch = fullDiff;
        run.finalChangedFiles = finalChangedFiles;

        if (!finalStageCfg.enableFinalAudit) {
          if (this.getRunQueue(runId).length && await this.dequeueNextQueuedMessageIntoRound(runId, signal)) {
            run = this.mustGetRun(runId);
            continue;
          }
          this.emitTelemetry(
            run,
            undefined,
            'phase',
            '已按本会话配置跳过 Stage 4 终局审计',
            `累计变更 ${finalChangedFiles.length} 个文件，直接进入交付结算阶段。`,
          );

          const sopSuggestion = recordRunAndCheckSopTrigger(this.db, run);
          if (sopSuggestion) {
            run.sopSuggestion = sopSuggestion;
            this.emitTelemetry(
              run,
              'auto_chore',
              'phase',
              `💡 检测到重复任务模式（第 ${sopSuggestion.occurrenceCount} 次）：${sopSuggestion.sopName}`,
              `该类任务已重复出现 ${sopSuggestion.occurrenceCount} 次，中台已通过多轨迹对比自动提炼通用参数槽位与历史防坑护栏；可在界面一键授权后续直派 DeepSeek 执行。`,
            );
          }

          if (finalChangedFiles.length === 0) {
            run.status = 'completed_merged';
            run.activeStageSlot = undefined;
            run.statusMessage = '已按本会话配置执行完毕（工作区无新增文件变更）。';
            this.broadcastRun(run);
          } else if (run.switches.autoMergeOnPass) {
            this.broadcastRun(run);
            if ((await this.mergeDelivery(run.id, true)).status !== 'completed_merged') return;
            signal.throwIfAborted();
            this.emit('attention_needed', {
              runId: run.id,
              title: '任务已按本会话配置自动闭环并合并！',
              body: run.instruction.slice(0, 80),
            });
          } else {
            run.status = 'ready_to_merge';
            run.activeStageSlot = undefined;
            run.statusMessage =
              '本会话已按配置完成（已跳过 Stage 4 终局审计）！请审阅最终变更并点击「一键合并回主分支」。';
            this.broadcastRun(run);
            this.emit('attention_needed', {
              runId: run.id,
              title: '本会话执行完成，待合并确认',
              body: run.instruction.slice(0, 80),
            });
          }
          if (this.getRunQueue(runId).length && await this.dequeueNextQueuedMessageIntoRound(runId, signal)) {
            run = this.mustGetRun(runId);
            continue;
          }
          break;
        }

        run.status = 'final_auditing';
        run.activeStageSlot = 'auditor_algo_core';
        const finalAuditorSpec = this.db.resolveModelSpec(
          run.roleBindings.auditor_algo_core.modelSpecId,
        );
        run.statusMessage = `${finalAuditorSpec.displayName} 正在执行全量累计 Diff 终局核心与算法签发审计...`;
        this.broadcastRun(run);

        const finalMemoryBlock = buildProjectMemoryPromptBlock(
          this.db,
          run.worktreePath,
          run.repoPath,
          run.pinnedFiles,
        ) + taskGuidance(run.userPlanFeedback);
        const finalPrompts = buildFinalAstraAuditPrompts({
          instruction: run.instruction,
          followUps: run.followUps,
          plan: run.plan!,
          fullDiffPatch: fullDiff,
          projectMemoryBlock: finalMemoryBlock,
        });

        const finalAuditRes = await this.invokeRunAgent(runId, {
          db: this.db,
          agyBridgeScriptPath: this.agyBridgeScriptPath,
          slotId: 'auditor_algo_core',
          binding: run.roleBindings.auditor_algo_core,
          purposeTag: 'final_audit_astra',
          cwd: run.worktreePath,
          systemPrompt: finalPrompts.systemPrompt,
          userPrompt: finalPrompts.userPrompt,
          writable: false,
          allowShellCommands: false,
          ephemeralCleanRoom: true,
          enableAutoFailover: run.switches.enableAutoFailover !== false,
          onBeforeInvoke: budgetHook,
          onFailover: (fromDesc, toDesc, errMsg) =>
            failoverHook('auditor_algo_core', fromDesc, toDesc, errMsg),
          signal,
          onThought: (t) =>
            this.emitTelemetry(
              run,
              'auditor_algo_core',
              'thought',
              `${finalAuditorSpec.displayName} 终局审计思考`,
              t,
            ),
        });
        signal.throwIfAborted();

        const parsedFinal = parseFinalAudit(finalAuditRes.finalText);

        run = this.mustGetRun(runId);
        run.finalDiffSha = finalDiffSha;
        run.finalDiffPatch = fullDiff;
        run.finalChangedFiles = finalChangedFiles;
        run.finalAudit = {
          timestamp: new Date().toISOString(),
          auditorModel: finalAuditorSpec.displayName,
          passed: parsedFinal.passed === true,
          executiveSummary: parsedFinal.executiveSummary || '终局审计完成',
          algorithmicComplexityVerdict:
            parsedFinal.algorithmicComplexityVerdict || '复杂度与性能边界符合架构预期',
          securityAndConcurrencyVerdict:
            parsedFinal.securityAndConcurrencyVerdict || '未发现高危并发与安全隐患',
          residualRisks: Array.isArray(parsedFinal.residualRisks) ? parsedFinal.residualRisks : [],
        };

        this.emitTelemetry(
          run,
          'auditor_algo_core',
          'audit',
          `${finalAuditorSpec.displayName} 出具终局算法与核心安全签发报告`,
          run.finalAudit.executiveSummary,
        );
        signal.throwIfAborted();
        if (this.getRunQueue(runId).length && await this.dequeueNextQueuedMessageIntoRound(runId, signal)) {
          run = this.mustGetRun(runId);
          continue;
        }

        // Record intent fingerprint & check repetition trigger for standard runs
        const sopSuggestion = recordRunAndCheckSopTrigger(this.db, run);
        if (sopSuggestion) {
          run.sopSuggestion = sopSuggestion;
          this.emitTelemetry(
            run,
            'auto_chore',
            'phase',
            `💡 检测到重复任务模式（第 ${sopSuggestion.occurrenceCount} 次）：${sopSuggestion.sopName}`,
            `该类任务已重复出现 ${sopSuggestion.occurrenceCount} 次，中台已通过多轨迹对比自动提炼通用参数槽位与历史防坑护栏；可在界面一键授权后续直派 DeepSeek 执行。`,
          );
        }

        // Check Toggle Switch: autoMergeOnPass
        if (run.switches.autoMergeOnPass && run.finalAudit.passed) {
          this.broadcastRun(run);
          if ((await this.mergeDelivery(run.id, true)).status !== 'completed_merged') return;
          signal.throwIfAborted();
          this.emit('attention_needed', {
            runId: run.id,
            title: '任务全自动闭环完成并已合并！',
            body: run.instruction.slice(0, 80),
          });
        } else {
          run.status = 'ready_to_merge';
          run.activeStageSlot = undefined;
          run.statusMessage = run.finalAudit.passed
            ? '全流程交叉审核与终局算法审计已通过！请审阅最终变更并点击「一键合并回主分支」。'
            : '终局审计未通过，未自动合并。请核对审计意见与交付内容。';
          this.broadcastRun(run);
          this.emit('attention_needed', {
            runId: run.id,
            title: run.finalAudit.passed ? '研发与双审全部通过，待合并确认' : '终局审计未通过，待人工核对',
            body: run.finalAudit.executiveSummary,
          });
        }
        if (this.getRunQueue(runId).length && await this.dequeueNextQueuedMessageIntoRound(runId, signal)) {
          run = this.mustGetRun(runId);
          continue;
        }
        break;
      }
    } catch (err: unknown) {
      if (signal.aborted) return;
      const latest = this.db.getRun(runId);
      if (!latest) return;
      if (latest.executionMode === 'deepseek_sop' && latest.sopProgress?.phase === 'dispatching') {
        latest.status = 'failed';
        latest.statusMessage = uncertainSopMessage;
        latest.errorMessage = err instanceof Error ? err.message : String(err);
        this.emitTelemetry(latest, latest.activeStageSlot, 'error', uncertainSopMessage, latest.errorMessage);
        this.broadcastRun(latest);
        this.emit('attention_needed', { runId, title: '请核对高危步骤执行结果', body: uncertainSopMessage });
        return;
      }
      if (err instanceof BudgetExceededError) {
        latest.status = 'paused';
        latest.errorMessage = undefined;
        latest.statusMessage = err.message;
        this.emitTelemetry(
          latest,
          latest.activeStageSlot,
          'warning',
          `🛡️ 单任务调用预算熔断 (${latest.agentCallCount ?? 0}/${err.limit})`,
          err.message,
        );
        this.broadcastRun(latest);
        this.emit('attention_needed', {
          runId: latest.id,
          title: '触发单任务调用预算熔断上限',
          body: err.message,
        });
        return;
      }
      if (latest.status === 'paused' || latest.status === 'cancelled') {
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      latest.status = 'failed';
      latest.errorMessage = msg;
      latest.statusMessage = `执行中断：${msg.slice(0, 140)}`;
      this.emitTelemetry(latest, latest.activeStageSlot, 'error', '阶段执行异常中断', msg);
      this.broadcastRun(latest);
    } finally {
      if (this.activeAborts.get(runId) === abortController) this.activeAborts.delete(runId);
      if (this.pipelineStops.get(runId) === stopped) this.pipelineStops.delete(runId);
      resolveStopped();
      if (this.steeringRunIds.has(runId)) {
        queueMicrotask(() => {
          if (!this.steeringRunIds.has(runId)) return;
          void this.applyPendingSteersAndRestart(runId).catch((error: unknown) => {
            const run = this.db.getRun(runId);
            if (run) this.emitTelemetry(run, undefined, 'error', '中途插话恢复失败', String(error));
          });
        });
        return;
      }
      try {
        const finalRun = this.db.getRun(runId);
        if (
          !finalRun ||
          (!this.startingFollowUps.has(runId) && !this.getRunQueue(runId).length &&
            ['completed_merged', 'failed', 'cancelled', 'reverted'].includes(finalRun.status))
        ) {
          secretVault.clearRun(runId);
        }
      } catch {
        // DB may already be closed during app/test teardown
        secretVault.clearRun(runId);
      }
    }
  }

  private observeRunUsage(runId: string): RoleUsageObserver {
    return (usage, agent, stage, startedAtMs) => {
      const run = this.db.getRun(runId);
      if (!run) return;
      run.usageMetrics = aggregateRunUsage(run.usageMetrics, usage, {
        stage, agent, startedAtMs, durationMs: usage.durationMs ?? 0,
        ttftMs: usage.ttftMs, outputTokens: usage.outputTokens, tokPerSec: usage.tokPerSec,
      });
      this.broadcastRun(run);
    };
  }

  private requireAuthorizedSop(run: TaskRun): SopPlaybook {
    const current = run.matchedSopId && this.db.getSopPlaybook(run.matchedSopId);
    if (!current || !current.authorizedForDeepseek || current.ignoredByUser ||
        (run.matchedSopVersion !== undefined && current.version !== run.matchedSopVersion) ||
        (run.sopProgress && run.sopProgress.stepsDigest !== sopStepsDigest(current)) ||
        (current.projectKey && current.projectKey !== sopProjectKey(run.repoPath))) {
      throw new Error('SOP 已删除、撤销授权或发生变更，请核对后启动新任务。');
    }
    return current;
  }

  private checkSopResume(run: TaskRun, rewind = false) {
    const sop = this.requireAuthorizedSop(run);
    const progress = run.sopProgress;
    // Old clients did not persist receipts. Never infer safety from a missing log.
    if (progress?.phase === 'dispatching' || (!progress && sop.steps.some(step => step.isDestructive)))
      throw new Error(uncertainSopMessage);
    if (rewind && progress?.destructive && progress.phase === 'audit')
      throw new Error('高危步骤已有回执，不能回滚重发。请继续终审或核对外部状态后新建任务。');
    return sop;
  }

  private async invokeRunAgent(runId: string, opts: RoleTurnOptions) {
    const active = opts.signal ?? this.activeAborts.get(runId)?.signal;
    const standalone = active ? undefined : new AbortController();
    if (standalone) this.activeAborts.set(runId, standalone);
    const signal = active ?? standalone!.signal;
    try {
      return await invokeRoleAgent({ ...opts, signal, onUsage: this.observeRunUsage(runId),
        onDeliveryFailure: this.handleFailure(runId, signal) });
    } finally {
      if (standalone && this.activeAborts.get(runId) === standalone) this.activeAborts.delete(runId);
    }
  }

  private consumeCallBudget(runId: string, slotId: RoleSlotId): void {
    const run = this.mustGetRun(runId);
    const maxCap = Math.max(1, Number(run.switches.maxAgentCallsPerRun ?? 36));
    const currentCount = run.agentCallCount ?? 0;
    if (currentCount >= maxCap) {
      throw new BudgetExceededError(maxCap);
    }
    run.agentCallCount = currentCount + 1;
    run.callsBySlot = {
      ...(run.callsBySlot || {}),
      [slotId]: (run.callsBySlot?.[slotId] ?? 0) + 1,
    };
    this.broadcastRun(run);
  }

  /**
   * Universal DeepSeek SOP Execution Pipeline:
   * 2) Gate A: Mandatory Astra Pre-Action Verification Gate before ANY irreversible/destructive step.
   * 3) Destructive/irreversible step execution only after Astra approves (or human force-passes).
   * 4) Gate B: Carbon × Astra Post-SOP Dual Audit verifying completeness, guards & cleanup, updating SOP stats.
   */
  private async driveDeepseekSopPipeline(
    runId: string,
    signal: AbortSignal,
    forceAllowDestructive: boolean,
    budgetHook: (slotId: RoleSlotId) => void,
    failoverHook: (slotId: RoleSlotId, fromDesc: string, toDesc: string, errMsg: string) => void,
  ): Promise<boolean> {
    let run = this.mustGetRun(runId);
    let sop = this.checkSopResume(run);
    const progress: NonNullable<TaskRun['sopProgress']> = run.sopProgress ?? {
      phase: 'new', stepsDigest: sopStepsDigest(sop), destructive: false,
    };
    const saveProgress = (phase: typeof progress.phase, output = progress.output) => {
      signal.throwIfAborted();
      run = this.mustGetRun(runId);
      progress.phase = phase;
      progress.output = output;
      run.sopProgress = progress;
      this.broadcastRun(run);
      signal.throwIfAborted();
    };
    // Recheck between steps and provider retries. The user may change the
    // playbook while the current turn is in flight.
    let gateEvidence: ReturnType<typeof inspectSopArtifacts> | undefined;
    const invokeAuthorized = async (options: RoleTurnOptions) => {
      signal.throwIfAborted();
      this.requireAuthorizedSop(run);
      const result = await this.invokeRunAgent(runId, {
        ...options,
        userPrompt: options.userPrompt + taskGuidance(run.userPlanFeedback),
        onBeforeInvoke: slot => {
          this.requireAuthorizedSop(run);
          budgetHook(slot);
          // Mark the first actual request after budget admission and before dispatch.
          if (options.purposeTag === 'sop_execute_destructive' && progress.phase !== 'dispatching') {
            if (gateEvidence) {
              const checked = compareSopArtifacts(gateEvidence, inspectSopArtifacts(run.worktreePath, nonDestructiveSteps));
              if (!checked.ok) throw new Error('收尾前核对产物失败。' + checked.report);
            }
            saveProgress('dispatching');
          }
          signal.throwIfAborted();
        },
      });
      signal.throwIfAborted();
      this.requireAuthorizedSop(run);
      return result;
    };

    if (progress.phase === 'new') {
      sop = this.db.upsertSopPlaybook({
        ...sop,
        occurrenceCount: Math.max(1, sop.occurrenceCount) + 1,
      });
      saveProgress('routine');
    }

    const nonDestructiveSteps = sop.steps.filter((s) => !s.isDestructive);
    const destructiveSteps = sop.steps.filter((s) => Boolean(s.isDestructive));
    const secretEnv = secretVault.getEnvForRun(run.id);

    const choreBinding = run.roleBindings.auto_chore;
    const choreSpec = this.db.resolveModelSpec(choreBinding.modelSpecId);
    const astraSpec = this.db.resolveModelSpec(run.roleBindings.auditor_algo_core.modelSpecId);
    const carbonSpec = this.db.resolveModelSpec(run.roleBindings.reviewer_arch.modelSpecId);

    let phase1Output = progress.output ?? '';
    let hadEscalation = !!run.sopEscalatedFromDeepseek;

    // =========================================================================
    // PHASE 1: Non-Destructive SOP Steps via DeepSeek
    // =========================================================================
    if (!forceAllowDestructive && progress.phase === 'routine') {
      run.status = 'executing_round';
      run.activeStageSlot = 'auto_chore';
      run.statusMessage = `⚡ DeepSeek (${choreSpec.displayName}) 正在按 SOP v${sop.version} 执行常规步骤...`;
      this.broadcastRun(run);

      const pitfallsSection =
        sop.pitfallsAndGuards && sop.pitfallsAndGuards.length > 0
          ? `历史防坑护栏（必须严格遵守，禁止重犯）：\n${sop.pitfallsAndGuards.map((g, i) => `${i + 1}. ${g}`).join('\n')}`
          : '';

      const sopMemoryBlock = buildProjectMemoryPromptBlock(
        this.db,
        run.worktreePath,
        run.repoPath,
        run.pinnedFiles,
      );
      const nonDestructivePrompt = [
        `你正在执行已授权的通用标准作业程序 (SOP)：${sop.name} (v${sop.version} · ${sop.evolutionStage.toUpperCase()})`,
        `用户任务指令（敏感凭据已脱敏为 $HUB_SECRET_* 环境变量）：\n${run.instruction}`,
        sopMemoryBlock,
        pitfallsSection,
        `本阶段仅执行以下常规/可逆步骤（严禁提前执行高危/不可逆收尾操作）：`,
        ...nonDestructiveSteps.map((step, i) => (i + 1) + '. ' + describeSopStep(step)),
      ]
        .filter(Boolean)
        .join('\n\n');

      let lastErr: Error | null = null;
      try {
        const res = await invokeAuthorized({
          db: this.db,
          agyBridgeScriptPath: this.agyBridgeScriptPath,
          slotId: 'auto_chore',
          binding: choreBinding,
          purposeTag: 'sop_execute_non_destructive',
          cwd: run.worktreePath,
          systemPrompt:
            '你是 Trio的 DeepSeek 通用 SOP 执行引擎。严格按常规步骤和历史防坑护栏执行，使用内存环境变量 $HUB_SECRET_* 访问凭据，禁止打印明文密码，禁止越权执行高危/不可逆步骤。',
          userPrompt: nonDestructivePrompt,
          writable: true,
          allowShellCommands: true,
          attachments: run.attachments,
          extraEnv: secretEnv,
          enableAutoFailover: run.switches.enableAutoFailover !== false,
          onFailover: (fromDesc, toDesc, errMsg) =>
            failoverHook('auto_chore', fromDesc, toDesc, errMsg),
          signal,
          onThought: (t) =>
            this.emitTelemetry(run, 'auto_chore', 'thought', `${choreSpec.displayName} SOP 思考`, t),
          onToolCall: (n, d) =>
            this.emitTelemetry(run, 'auto_chore', 'tool_call', `${choreSpec.displayName} 执行: ${n}`, d),
        });
        phase1Output = secretVault.scrubText(runId, res.finalText);
        saveProgress(progress.destructive ? 'gate' : 'audit', phase1Output);
      } catch (err) {
        if (signal.aborted || !(err instanceof SopDiagnosisRequested)) throw err;
        lastErr = err;
      }

      if (lastErr) {
        hadEscalation = true;
        sop = this.requireAuthorizedSop(run);
        sop = this.db.upsertSopPlaybook({
          ...sop,
          stats: {
            ...sop.stats,
            failCount: (sop.stats?.failCount ?? 0) + 1,
          },
        });

        const reason = secretVault.scrubText(runId, lastErr.message);
        run = this.mustGetRun(runId);
        run.sopEscalatedFromDeepseek = { reason };
        run.activeStageSlot = 'planner';
        run.statusMessage = `⚠️ DeepSeek SOP 遇阻，已暂停高危步骤并升级至 Carbon + Neon 排障恢复...`;
        this.emitTelemetry(
          run,
          'auto_chore',
          'warning',
          '⚠️ DeepSeek SOP 执行遇阻，已紧急暂停后续高危步骤并升级至 Carbon + Neon 排障',
          reason,
        );
        this.broadcastRun(run);

        const plannerSpec = this.db.resolveModelSpec(run.roleBindings.planner.modelSpecId);
        const diagRes = await invokeAuthorized({
          db: this.db,
          agyBridgeScriptPath: this.agyBridgeScriptPath,
          slotId: 'planner',
          binding: run.roleBindings.planner,
          purposeTag: 'sop_escalation_diagnose',
          cwd: run.worktreePath,
          systemPrompt: '你是 Carbon 架构与工程诊断专家。分析 DeepSeek SOP 失败根因并给出最小恢复方案。',
          userPrompt: `SOP: ${sop.name} (v${sop.version})\n任务: ${run.instruction}\nDeepSeek 报错: ${reason}`,
          writable: false,
          allowShellCommands: false,
          extraEnv: secretEnv,
          enableAutoFailover: run.switches.enableAutoFailover !== false,
          onFailover: (fromDesc, toDesc, errMsg) =>
            failoverHook('planner', fromDesc, toDesc, errMsg),
          signal,
        });
        this.emitTelemetry(
          run,
          'planner',
          'phase',
          `${plannerSpec.displayName} 已完成异常根因诊断`,
          diagRes.finalText,
        );

        run = this.mustGetRun(runId);
        run.activeStageSlot = 'executor_lead';
        const neonSpec = this.db.resolveModelSpec(run.roleBindings.executor_lead.modelSpecId);
        run.statusMessage = `${neonSpec.displayName} 正在按 Carbon 诊断方案修复并恢复执行...`;
        this.broadcastRun(run);

        const recoverRes = await invokeAuthorized({
          db: this.db,
          agyBridgeScriptPath: this.agyBridgeScriptPath,
          slotId: 'executor_lead',
          binding: run.roleBindings.executor_lead,
          purposeTag: 'sop_escalation_recover',
          cwd: run.worktreePath,
          systemPrompt: '你是 Neon 主执行引擎。按 Carbon 的诊断方案修复并完成常规 SOP 步骤，禁止跳过前置审计执行高危步骤。',
          userPrompt: `任务: ${run.instruction}\n常规步骤与产物要求\n${nonDestructiveSteps.map(describeSopStep).join('\n')}\nCarbon 诊断方案:\n${diagRes.finalText}`,
          writable: true,
          allowShellCommands: true,
          extraEnv: secretEnv,
          enableAutoFailover: run.switches.enableAutoFailover !== false,
          onFailover: (fromDesc, toDesc, errMsg) =>
            failoverHook('executor_lead', fromDesc, toDesc, errMsg),
          signal,
          onToolCall: (n, d) =>
            this.emitTelemetry(run, 'executor_lead', 'tool_call', `${neonSpec.displayName} 排障: ${n}`, d),
        });
        phase1Output = secretVault.scrubText(runId, `[Escalated & Recovered by Carbon + Neon]\n${diagRes.finalText}\n\n${recoverRes.finalText}`);
        saveProgress(progress.destructive ? 'gate' : 'audit', phase1Output);
        this.emitTelemetry(
          run,
          'executor_lead',
          'phase',
          `${neonSpec.displayName} 已完成异常排障与常规步骤恢复`,
          recoverRes.finalText,
        );
      } else {
        this.emitTelemetry(
          run,
          'auto_chore',
          'phase',
          `${choreSpec.displayName} 已完成 SOP 常规步骤`,
          phase1Output,
        );
      }
    }

    // =========================================================================
    // GATE A: Universal Pre-Side-Effect / Pre-Destructive Audit Gate (Astra)
    // =========================================================================
    if (destructiveSteps.length > 0 && progress.phase !== 'audit') {
      if (!forceAllowDestructive) {
        run = this.mustGetRun(runId);
        run.status = 'cross_reviewing';
        run.activeStageSlot = 'auditor_algo_core';
        run.statusMessage = `🛡️ ${astraSpec.displayName} 正在执行高危/不可逆步骤前置审计（核验前置产物与执行状态）...`;
        this.broadcastRun(run);

        gateEvidence = inspectSopArtifacts(run.worktreePath, nonDestructiveSteps);
        let deterministicReport = gateEvidence.report;

        const preAuditRes = await invokeAuthorized({
          db: this.db,
          agyBridgeScriptPath: this.agyBridgeScriptPath,
          slotId: 'auditor_algo_core',
          binding: run.roleBindings.auditor_algo_core,
          purposeTag: 'sop_pre_destructive_audit',
          cwd: run.worktreePath,
          systemPrompt:
            '你是 Astra 高危/不可逆步骤前置审计官（只读净室）。在允许执行任何不可逆或外部副作用操作前，必须确认前置步骤退出正常且必需产物完整。仅返回 JSON: { "approved": boolean, "summary": string, "missingArtifacts": string[] }',
          userPrompt: `任务指令:\n${run.instruction}\n\n待放行的高危/不可逆步骤:\n${destructiveSteps
            .map(describeSopStep)
            .join('\n')}\n\n确定性前置产物校验:\n${deterministicReport}\n\nPhase 1 执行日志:\n${phase1Output}`,
          writable: false,
          allowShellCommands: false,
          ephemeralCleanRoom: true,
          enableAutoFailover: run.switches.enableAutoFailover !== false,
          onFailover: (fromDesc, toDesc, errMsg) =>
            failoverHook('auditor_algo_core', fromDesc, toDesc, errMsg),
          signal,
        });

        const parsedPre = extractJsonObject<{
          approved?: boolean;
          summary?: string;
          missingArtifacts?: string[];
        }>(preAuditRes.finalText, {
          approved: false,
          summary: preAuditRes.finalText.slice(0, 400),
        });

        const reported = parsedPre.missingArtifacts;
        const clear = reported === undefined || (Array.isArray(reported) && reported.length === 0);
        const preCheck = compareSopArtifacts(gateEvidence, inspectSopArtifacts(run.worktreePath, nonDestructiveSteps));
        deterministicReport = preCheck.report;
        const prePassed = parsedPre.approved === true && clear && preCheck.ok;

        if (!prePassed) {
          run = this.mustGetRun(runId);
          run.status = 'waiting_human_arbitration';
          run.activeStageSlot = 'auditor_algo_core';
          run.statusMessage =
            '⚠️ 高危/不可逆步骤前置审计拦截：前置产物或校验未达标，已阻断后续不可逆操作！';
          this.emitTelemetry(
            run,
            'auditor_algo_core',
            'warning',
            '⚠️ 高危/不可逆步骤前置审计拦截：已阻断后续不可逆操作！',
            [parsedPre.summary || '检测到前置产物缺失或校验异常',
              !clear && (Array.isArray(reported) && reported.every(path => typeof path === 'string')
                ? '审核报告缺失产物：' + reported.join(', ') : '审核返回的缺失产物列表无效。'),
              '确定性检查: ' + deterministicReport].filter(Boolean).join('\n'),
          );
          this.broadcastRun(run);
          this.emit('attention_needed', {
            runId: run.id,
            title: '⚠️ 高危/不可逆步骤前置审计已阻断后续操作',
            body: run.statusMessage,
          });
          return false;
        }

        this.emitTelemetry(
          run,
          'auditor_algo_core',
          'audit',
          '🛡️ Astra 高危步骤前置审计通过：确认前置产物与执行状态均达标，放行后续操作',
          `${parsedPre.summary || '前置核验通过'}\n${deterministicReport}`,
        );
      }

      run = this.mustGetRun(runId);
      run.status = 'executing_round';
      run.activeStageSlot = 'auto_chore';
      run.statusMessage = `⚡ ${choreSpec.displayName} 正在执行已放行的高危/不可逆收尾步骤...`;
      this.broadcastRun(run);

      const destructiveRes = await invokeAuthorized({
        db: this.db,
        agyBridgeScriptPath: this.agyBridgeScriptPath,
        slotId: 'auto_chore',
        binding: choreBinding,
        purposeTag: 'sop_execute_destructive',
        cwd: run.worktreePath,
        systemPrompt:
          '你是 DeepSeek SOP 执行引擎。' + (forceAllowDestructive ? '操作员已人工放行。' : 'Astra 前置审计已放行。') +
          '只执行本次已放行的收尾步骤并汇报状态回执。如补充条件与授权范围冲突，请停止并说明原因。',
        userPrompt: `任务: ${run.instruction}\n执行以下已放行的高危/不可逆步骤:\n${destructiveSteps
          .map(describeSopStep)
          .join('\n')}`,
        writable: true,
        allowShellCommands: true,
        extraEnv: secretEnv,
        enableAutoFailover: run.switches.enableAutoFailover !== false,
        onFailover: (fromDesc, toDesc, errMsg) =>
          failoverHook('auto_chore', fromDesc, toDesc, errMsg),
        signal,
        onToolCall: (n, d) =>
          this.emitTelemetry(run, 'auto_chore', 'tool_call', `${choreSpec.displayName} 收尾执行: ${n}`, d),
      });

      phase1Output = secretVault.scrubText(runId, `${phase1Output}\n\n[Destructive Step Output]\n${destructiveRes.finalText}`);
      saveProgress('audit', phase1Output);
      this.emitTelemetry(
        run,
        'auto_chore',
        'phase',
        `${choreSpec.displayName} 已完成高危/不可逆收尾步骤`,
        destructiveRes.finalText,
      );
    }

    // =========================================================================
    // GATE B: Post-SOP Dual Audit (Carbon × Astra)
    // =========================================================================
    run = this.mustGetRun(runId);
    signal.throwIfAborted();
    await this.gitMgr.assertTaskWorktree(run.repoPath, run.worktreePath, run.integrationBranch);
    signal.throwIfAborted();
    const finalDiffSha = await this.gitMgr.commitAll(run.worktreePath, 'chore: snapshot before SOP audit');
    const { diffPatch: fullDiff, changedFiles } = await this.gitMgr.readDiff(
      run.worktreePath,
      run.baselineSha,
      finalDiffSha,
    );
    signal.throwIfAborted();
    run = this.mustGetRun(runId);
    run.finalDiffSha = finalDiffSha;
    run.finalDiffPatch = fullDiff;
    run.finalChangedFiles = changedFiles;
    run.finalAudit = undefined;
    run.status = 'final_auditing';
    run.activeStageSlot = 'auditor_algo_core';
    run.statusMessage = `${carbonSpec.displayName} × ${astraSpec.displayName} 正在执行 SOP 执行后双盲合规与收尾终审...`;
    this.broadcastRun(run);

    signal.throwIfAborted();
    const evidence = inspectSopArtifacts(run.worktreePath, sop.steps);
    const auditContext = ['SOP 步骤和产物要求', ...sop.steps.map(describeSopStep), evidence.report,
      '执行日志', phase1Output].join('\n');
    const [carbonPost, astraPost] = await Promise.allSettled([
      invokeAuthorized({
        db: this.db,
        agyBridgeScriptPath: this.agyBridgeScriptPath,
        slotId: 'reviewer_arch',
        binding: run.roleBindings.reviewer_arch,
        purposeTag: 'sop_post_audit_carbon',
        cwd: run.worktreePath,
        systemPrompt: '你是 Carbon SOP 合规审计官。核验交付完整性与历史防坑护栏是否全部遵守。返回 JSON，含 approved 布尔值和 executiveSummary。',
        userPrompt: `SOP: ${sop.name} (v${sop.version})\n指令: ${run.instruction}\n防坑护栏: ${sop.pitfallsAndGuards.join('；') || '无'}\n${auditContext}`,
        writable: false,
        allowShellCommands: false,
        ephemeralCleanRoom: true,
        enableAutoFailover: run.switches.enableAutoFailover !== false,
        onFailover: (fromDesc, toDesc, errMsg) =>
          failoverHook('reviewer_arch', fromDesc, toDesc, errMsg),
        signal,
      }),
      invokeAuthorized({
        db: this.db,
        agyBridgeScriptPath: this.agyBridgeScriptPath,
        slotId: 'auditor_algo_core',
        binding: run.roleBindings.auditor_algo_core,
        purposeTag: 'sop_post_audit_astra',
        cwd: run.worktreePath,
        systemPrompt:
          '你是 Astra 终局收尾与安全审计官。确认全部步骤退出码 0、交付物完整且外部状态/资源收尾干净。返回 JSON，含 passed 布尔值和 executiveSummary。',
        userPrompt: `SOP: ${sop.name} (v${sop.version})\n指令: ${run.instruction}\n${auditContext}`,
        writable: false,
        allowShellCommands: false,
        ephemeralCleanRoom: true,
        enableAutoFailover: run.switches.enableAutoFailover !== false,
        onFailover: (fromDesc, toDesc, errMsg) =>
          failoverHook('auditor_algo_core', fromDesc, toDesc, errMsg),
        signal,
      }),
    ]);
    signal.throwIfAborted();
    if (carbonPost.status === 'rejected') throw carbonPost.reason;
    if (astraPost.status === 'rejected') throw astraPost.reason;
    const carbonPostRes = carbonPost.value;
    const astraPostRes = astraPost.value;

    const parsedCarbonPost = extractJsonObject<{ approved?: boolean; executiveSummary?: string }>(
      carbonPostRes.finalText,
      { approved: false },
    );
    const parsedAstraPost = parseFinalAudit(astraPostRes.finalText);
    const unchanged = await matchesWorktreeVersion(run.worktreePath, run.integrationBranch, finalDiffSha);
    signal.throwIfAborted();
    const artifacts = compareSopArtifacts(evidence, inspectSopArtifacts(run.worktreePath, sop.steps));
    const passed = unchanged && artifacts.ok && parsedAstraPost.passed && parsedCarbonPost.approved === true;
    const details = [
      { name: carbonSpec.displayName, ok: parsedCarbonPost.approved, summary: parsedCarbonPost.executiveSummary },
      { name: astraSpec.displayName, ok: parsedAstraPost.passed, summary: parsedAstraPost.executiveSummary },
    ].map(({ name, ok, summary }) => `${name} ${ok === true ? '通过' : '未通过'}${typeof summary === 'string' && summary.trim() ? ' · ' + summary : ''}`);

    run = this.mustGetRun(runId);
    const draftWarning = '终审期间沙箱已变化，已保留本地改动。请先移走个人草稿，核对后继续复审当前内容。';
    if (!unchanged) details.push(draftWarning);
    if (!artifacts.ok) details.push(artifacts.report);
    run.finalDiffSha = finalDiffSha;
    run.finalDiffPatch = fullDiff;
    run.finalChangedFiles = changedFiles;
    run.finalAudit = {
      timestamp: new Date().toISOString(),
      auditorModel: `${carbonSpec.displayName} × ${astraSpec.displayName}`,
      passed,
      executiveSummary: [passed ? 'SOP 终局双审通过。' : 'SOP 终局双审未通过。', ...details].join('\n'),
      algorithmicComplexityVerdict: parsedAstraPost.algorithmicComplexityVerdict || '未提供专项结论',
      securityAndConcurrencyVerdict: parsedAstraPost.securityAndConcurrencyVerdict || '未提供专项结论',
      residualRisks: Array.isArray(parsedAstraPost.residualRisks)
        ? parsedAstraPost.residualRisks
        : [],
    };

    if (!run.finalAudit.passed) {
      run.status = 'paused';
      run.activeStageSlot = undefined;
      run.statusMessage = (!unchanged ? draftWarning : '') + (artifacts.ok ? '' : artifacts.report + '。') + 'SOP 终审未通过，未自动合并。继续时仅重试终审，已完成的步骤不会重发。';
      this.broadcastRun(run);
      this.emit('attention_needed', { runId, title: 'SOP 终审未通过', body: run.statusMessage });
      return false;
    }
    const latestSop = this.requireAuthorizedSop(run);
    if (!progress.recorded) {
      this.db.upsertSopPlaybook({
        ...latestSop,
        stats: {
          successCount: (latestSop.stats?.successCount ?? 0) + 1,
          failCount: latestSop.stats?.failCount ?? 0,
          savedFlagshipCalls:
            (latestSop.stats?.savedFlagshipCalls ?? 0) + (hadEscalation ? 1 : 3),
        },
      });
      progress.recorded = true;
      run.sopProgress = progress;
    }
    this.broadcastRun(run);

    this.emitTelemetry(
      run,
      'auditor_algo_core',
      'audit',
      `🛡️ ${run.finalAudit.auditorModel} SOP 执行后双盲合规终审通过`,
      run.finalAudit.executiveSummary,
    );
    signal.throwIfAborted();
    if (this.getRunQueue(runId).length && await this.dequeueNextQueuedMessageIntoRound(runId, signal)) return true;

    const isOpsWorkspace =
      path.resolve(run.repoPath) === path.resolve(this.gitMgr.getOpsWorkspacePath());
    const hasNonOpsRepoChanges = changedFiles.some((f) => !f.startsWith('ops-artifacts/'));

    if (isOpsWorkspace || !hasNonOpsRepoChanges || run.switches.autoMergeOnPass) {
      if (!isOpsWorkspace && hasNonOpsRepoChanges) {
        this.requireAuthorizedSop(run);
        this.broadcastRun(run);
        if ((await this.mergeDelivery(run.id, true)).status !== 'completed_merged') return false;
        signal.throwIfAborted();
      } else {
        run.mergedCommitSha = undefined;
        run.mergeParents = undefined;
        run.status = 'completed_merged';
        run.activeStageSlot = undefined;
        run.statusMessage = `⚡ SOP「${sop.name} (v${sop.version})」已闭环完成并通过终局审计！`;
        this.broadcastRun(run);
      }
      this.emit('attention_needed', {
        runId: run.id,
        title: 'DeepSeek SOP 自动化任务已完成！',
        body: run.finalAudit.executiveSummary,
      });
    } else {
      run.status = 'ready_to_merge';
      run.activeStageSlot = undefined;
      run.statusMessage = `⚡ SOP「${sop.name}」执行与终审通过，可合并变更回 ${run.sourceBranch}`;
      this.broadcastRun(run);
    }
    return this.getRunQueue(runId).length > 0 && await this.dequeueNextQueuedMessageIntoRound(runId, signal);
  }

  /**
   * Scans persisted runs on startup and safely parks any active run left mid-flight
   * by an unexpected client crash or OS reboot.
   */
  recoverInterruptedRunsOnStartup(): { recoveredCount: number; runIds: string[] } {
    const interrupted = this.db.interruptedRunIds([
      'queued',
      'planning',
      'executing_round',
      'cross_reviewing',
      'final_auditing',
    ]);
    const recoveredIds: string[] = [];

    for (const id of interrupted) {
      if (this.activeAborts.has(id)) continue;
      const run = this.db.getRun(id);
      if (!run) continue;

      run.status = 'paused';
      run.activeStageSlot = undefined;
      run.statusMessage = run.sopProgress?.phase === 'dispatching' ? uncertainSopMessage
        : run.sopProgress?.phase === 'audit' ? '上次客户端异常退出，SOP 执行回执已保存，继续时仅重试终审。'
        : '上次客户端异常退出导致中断，已自动保护现场；点击继续或从检查点即可续跑';
      this.broadcastRun(run);
      this.emitTelemetry(
        run,
        undefined,
        'warning',
        '客户端重启自动保护中断现场',
        run.statusMessage,
      );
      recoveredIds.push(run.id);
    }

    return { recoveredCount: recoveredIds.length, runIds: recoveredIds };
  }

  async cleanupFinishedWorktrees() {
    const baseDir = this.gitMgr.getWorktreesBaseDir();
    let removedCount = 0, freedBytes = 0, skippedCount = 0;
    const terminal = new Set<RunStatus>(['completed_merged', 'reverted', 'cancelled']);
    const repos = this.db.listRepositoryPaths().map(repo => {
      try { return fs.realpathSync(repo); } catch { return path.resolve(repo); }
    });
    for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || ['ops-workspace', 'pr-bundles'].includes(entry.name)) continue;
      const id = entry.name;
      // Completion listeners can request cleanup before the pipeline has released its resources.
      const stopping = this.pipelineStops.get(id);
      const finishing = stopping && this.db.getRun(id);
      if (finishing && terminal.has(finishing.status)) await stopping;
      const run = this.db.getRun(id);
      // A directory missing from history is not proof that it belongs to a finished task.
      if (!run || !terminal.has(run.status)
        || this.activeAborts.has(id) || this.pipelineStops.has(id) || this.startingFollowUps.has(id)
        || this.editingSandboxes.has(id) || this.getRunQueue(id).length) continue;
      this.editingSandboxes.add(id);
      try {
        const folder = fs.realpathSync(path.join(baseDir, id));
        if (repos.some(repo => {
          const rel = path.relative(folder, repo);
          return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
        })) { skippedCount++; continue; }
        const bytes = await this.gitMgr.cleanupFinishedSandbox(run);
        if (bytes === undefined) { skippedCount++; continue; }
        removedCount++;
        freedBytes += bytes;
      } catch {
        skippedCount++;
      } finally {
        this.editingSandboxes.delete(id);
      }
    }
    return { removedCount, freedBytes, skippedCount };
  }

  /** Local export only. Phone delivery must never opt into publishing a branch. */
  async exportPrBundle(runId: string): Promise<PrBundleResult> {
    const run = this.mustGetRun(runId);
    if (run.practice) throw new Error('新手体验不会创建或发布 PR。');

    // The preview is trimmed text, never a source for an applicable patch.
    const commit = run.finalDiffSha ?? run.deliveryEvidence?.sha ?? run.mergeParents?.taskSha;
    const live = !commit && fs.existsSync(run.worktreePath);
    if (live) await this.gitMgr.assertTaskWorktree(run.repoPath, run.worktreePath, run.integrationBranch);
    const patch = await this.gitMgr.exportPatch(live ? run.worktreePath : run.repoPath, run.baselineSha,
      live ? undefined : commit ?? 'refs/heads/' + run.integrationBranch);

    const shortInstruction = run.instruction.replace(/\s+/g, ' ').trim().slice(0, 72);
    const prTitle = `[AI-Hub] ${shortInstruction || run.id.slice(0, 8)}`;

    const crossReviewRows: string[] = [];
    const cell = (value: string) => value.replace(/\|/g, '/').replace(/[\r\n]+/g, ' ')
      .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const verdict = (report?: SingleReviewerReport) => {
      if (!report || report.skipped || report.summary === '（本会话已按配置跳过该评审环节）') return 'N/A';
      const node = [report.workflowNodeTitle, report.workflowNodeId].filter(Boolean).join(' · ');
      return `${node ? cell(node) + ' — ' : ''}${cell(report.modelDisplayName)}: ${report.approved ? 'PASS' : 'REWORK'} (${report.findings.length} findings)`;
    };
    for (const round of run.rounds || []) {
      const title = `Round ${round.roundIndex} (${cell(round.title)})`;
      if (!round.crossReviews?.length) {
        const tip = round === run.rounds.at(-1) ? commit ?? round.latestCommitSha : round.latestCommitSha;
        let count = round.changedFiles?.length;
        if (round.baseCommitSha && tip) {
          const names = await runGit(['diff', '--find-renames', '--name-only', '-z', round.baseCommitSha, tip], run.repoPath)
            .catch(() => undefined);
          if (names !== undefined) count = names.split('\0').filter(Boolean).length;
        }
        crossReviewRows.push(`| ${title} | - | ${count ?? 'N/A'} | N/A | N/A | N/A | N/A | N/A |`);
        continue;
      }
      for (const cr of round.crossReviews) {
        const gate = cr.waived ? 'BLOCKED (human override)' : cr.gatePassed ? 'PASSED' : 'BLOCKED';
        const byRole = (role: SingleReviewerReport['reviewerRole'], legacy?: SingleReviewerReport) =>
          cr.workflowReports?.length
            ? cr.workflowReports.filter(report => report.reviewerRole === role).map(verdict).join('<br>') || 'N/A'
            : verdict(legacy);
        const columns = [byRole('reviewer_arch', cr.carbonReport), byRole('auditor_algo_core', cr.astraReport),
          byRole('reviewer_claude', cr.claudeReport)];
        crossReviewRows.push(
          `| ${title} | #${cr.attempt} | ${cr.changedFiles.length} | ${columns.join(' | ')} | ${cr.blockingCount} | ${gate} |`,
        );
      }
    }

    const prLines: string[] = [
      `# ${prTitle}`,
      '',
      '## 1. Task Overview',
      `- **Run ID**: \`${run.id}\``,
      `- **Topology**: \`${run.topology}\``,
      `- **Source Branch**: \`${run.sourceBranch}\``,
      `- **Integration Branch**: \`${run.integrationBranch}\``,
      `- **Status**: \`${run.status}\``,
      `- **Instruction**: ${run.instruction}`,
      '',
      '## 2. Carbon Architecture Summary',
      ...(hasPlanOverride(run) ? [`- **Plan review**: BLOCKED${run.planAuditHistory?.some(entry => entry.waived) ? ' (human override)' : ''}`] : []),
      run.plan
        ? [
            `**Summary**: ${run.plan.summary}`,
            '',
            run.plan.architectureMarkdown,
            '',
            '### Interface Contract',
            run.plan.interfaceContract,
            '',
            '### Global Risks & Invariants',
            ...run.plan.globalRisksAndInvariants.map((r) => `- ${r}`),
          ].join('\n')
        : '_No multi-round architecture plan recorded (e.g. direct SOP execution)._',
      '',
      '## 3. Per-Round Cross-Review Table',
      run.rounds.some(round => round.crossReviews?.some(review => review.workflowReports?.length))
        ? '| Round | Attempt | Changed Files | Architecture Review | Core & Algo Audit | Engineering & Security | Blockers | Gate |'
        : '| Round | Attempt | Changed Files | Carbon Architecture Review | Astra Core & Algo Audit | Claude Engineering & Security | Blockers | Gate |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
      ...(crossReviewRows.length > 0
        ? crossReviewRows
        : ['| - | - | 0 | N/A | N/A | N/A | 0 | N/A |']),
      '',
      '### Delivery Evidence',
      `- **Baseline**: ${run.baselineSha}`,
      `- **Delivery commit**: ${commit ?? 'uncommitted'}`,
      ...run.rounds.map(round => `- **Round ${round.roundIndex}**: ${round.status} · Verification: ${round.verificationStatus ?? 'not recorded'}`),
      `- **Acceptance command**: ${run.deliveryEvidence?.commandStatus ?? 'not recorded'}`,
      `- **Acceptance decision**: ${run.deliveryEvidence?.decision ?? 'not recorded'}`,
      '',
      '## 4. Final Holistic Audit',
      ...(run.finalAudit ? finalAuditRows(run).flatMap(({ title, nodeId, report, waived }) => [
        ...(nodeId ? [`### ${title} (${nodeId})`] : []),
        `- **Auditor**: ${report.auditorModel}`,
        `- **Verdict**: ${waived ? 'FAILED (human override)' : report.passed ? 'PASSED' : 'FAILED'}`,
        `- **Executive Summary**: ${report.executiveSummary}`,
        `- **Algorithmic Complexity Verdict**: ${report.algorithmicComplexityVerdict}`,
        `- **Security & Concurrency Verdict**: ${report.securityAndConcurrencyVerdict}`,
        `- **Residual Risks**: ${report.residualRisks.join('; ') || 'None'}`,
        '',
      ]) : ['_Final audit has not completed yet._']),
      '',
    ];

    return this.writePrBundle(run, prTitle, prLines.join('\n'), patch);
  }

  private writePrBundle(run: TaskRun, prTitle: string, prMarkdown: string, patch: Buffer, snapshot = ''): PrBundleResult {
    const bundleDir = path.join(this.gitMgr.getWorktreesBaseDir(), 'pr-bundles', run.id, snapshot);
    fs.mkdirSync(bundleDir, { recursive: true });
    const reportFilePath = path.join(bundleDir, 'pr-audit-report.md');
    const patchFilePath = path.join(bundleDir, 'changes.patch');
    fs.writeFileSync(reportFilePath, prMarkdown, 'utf-8');
    fs.writeFileSync(patchFilePath, patch);

    return { pushed: false, prTitle, prMarkdown, reportFilePath, patchFilePath };
  }

  private async publicationTarget(run: TaskRun) {
    const url = await runGit(['remote', 'get-url', '--push', '--all', 'origin'], run.repoPath).catch(() => '');
    // Never pass credentials from a remote URL to the renderer or the GitHub CLI.
    const match = url.match(/^(?:(?:https?|ssh):\/\/(?:[^/@\r\n]+@)?|(?:[^@/\r\n]+@)?)([\w.-]+)[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?$/);
    if (!match || /[\r\n]/.test(url)) throw new Error('请为 origin 设置单一 GitHub 仓库推送地址。');
    return { url, repo: match.slice(1).join('/') };
  }

  private async runGitHub(args: string[], cwd: string) {
    const { stdout } = await execFileAsync('gh', args, {
      cwd, windowsHide: true, timeout: 30_000, env: { ...process.env, GH_PROMPT_DISABLED: '1' },
    });
    return stdout;
  }

  private async pushDelivery(run: TaskRun, sha: string, branch: string) {
    await runGit(['push', '--no-follow-tags', '--recurse-submodules=no', 'origin', sha + ':refs/heads/' + branch], run.repoPath);
  }

  async publishPullRequest(runId: string, confirm: (detail: string) => Promise<boolean>): Promise<PrBundleResult | null> {
    const run = this.mustGetRun(runId);
    const sha = publishableCommit(run);
    if (!sha) throw new Error('请先完成任务并核对非空交付版本。');
    if (this.editingSandboxes.has(runId) || this.startingFollowUps.has(runId))
      throw new Error('任务正在更新，请稍后重试。');
    this.editingSandboxes.add(runId);
    try {
      const verify = async () => {
        const latest = this.mustGetRun(runId);
        if (latest.status !== run.status || latest.integrationBranch !== run.integrationBranch ||
            latest.sourceBranch !== run.sourceBranch || latest.repoPath !== run.repoPath ||
            latest.baselineSha !== run.baselineSha || publishableCommit(latest) !== sha ||
            await runGit(['rev-parse', '--verify', 'refs/heads/' + run.integrationBranch], run.repoPath) !== sha)
          throw new Error('发布目标或交付版本已变化，请重新确认。');
        const source = await runGit(['rev-parse', '--verify', 'refs/heads/' + run.sourceBranch], run.repoPath);
        await this.gitMgr.assertDeliveryBase(run.repoPath, run.baselineSha, source, sha);
      };
      await verify();
      const snapshot = await this.gitMgr.deliverySnapshot(run.repoPath, run.baselineSha, sha);
      const target = await this.publicationTarget(run);
      const branch = run.integrationBranch + '-pr-' + snapshot.slice(0, 12);
      const prTitle = '[Trio] 交付 ' + snapshot.slice(0, 12);
      const prMarkdown = [
        '- **Baseline**: ' + run.baselineSha,
        '- **Delivery commit**: ' + snapshot,
        '- **Acceptance command**: ' + (run.deliveryEvidence?.commandStatus ?? 'not recorded'),
        '- **Acceptance decision**: ' + (run.deliveryEvidence?.decision ?? 'not recorded'),
      ].join('\n');
      const detail = [
        '目标仓库  ' + target.repo, '推送分支  ' + branch, '合入分支  ' + run.sourceBranch,
        '将推送基线历史和一个交付快照。任务中间提交、任务说明与完整审计报告保留在本机。',
        '推送成功后，即使创建 PR 失败，远端也会保留分支。', '', prTitle, prMarkdown,
      ].join('\n');
      if (!await confirm(detail)) return null;
      await this.runGitHub(['--version'], run.repoPath).catch(() => {
        throw new Error('无法启动 GitHub CLI，尚未推送。');
      });
      const patch = await this.gitMgr.exportPatch(run.repoPath, run.baselineSha, snapshot);
      const bundle = this.writePrBundle(run, prTitle, prMarkdown, patch, snapshot);
      await verify();
      if ((await this.publicationTarget(run)).url !== target.url)
        throw new Error('发布目标或交付版本已变化，请重新确认。');
      await this.pushDelivery(run, snapshot, branch).catch(() => {
        throw new Error('推送未成功确认，请核对 origin 和分支状态。未调用创建 PR。');
      });
      bundle.pushed = true;
      try {
        const stdout = await this.runGitHub(['pr', 'create', '--repo', target.repo, '--title', prTitle,
          '--body', prMarkdown, '--base', run.sourceBranch, '--head', branch], run.repoPath);
        bundle.prUrl = stdout.match(/https?:\/\/\S+/)?.[0];
      } catch { /* The push already succeeded. Preserve that result independently of PR creation. */ }
      return bundle;
    } finally {
      this.editingSandboxes.delete(runId);
    }
  }

  private mustGetRun(runId: string): TaskRun {
    const run = this.db.getRun(runId);
    if (!run) {
      throw new Error(`Run not found: ${runId}`);
    }
    return run;
  }
}

/**
 * Sisyphus Anti-Half-Baked Completion Guard:
 * Scans changed source files for leftover stub markers so half-baked implementations
 * are caught immediately before Stage 3 cross-review.
 */
export function scanStubsInChangedFiles(worktreePath: string, changedFiles: string[]): string[] {
  const hits: string[] = [];
  for (const rel of changedFiles) {
    const fullPath = path.join(worktreePath, rel);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) continue;
    if (fs.statSync(fullPath).size > 512_000) continue;
    const text = fs.readFileSync(fullPath, 'utf-8');
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const pat of STUB_PLACEHOLDER_PATTERNS) {
        if (pat.regex.test(line)) {
          hits.push(`${rel}:${i + 1} [${pat.label}] ${line.trim().slice(0, 100)}`);
          if (hits.length >= 20) return hits;
          break;
        }
      }
    }
  }
  return hits;
}
