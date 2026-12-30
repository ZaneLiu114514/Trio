import type { WorkflowRuntime } from './graphEngine.ts';
import type { WorkflowGraph, WorkflowNodeRunState } from './workflowGraph.ts';

export type WorkflowTopology = 'scheme_a' | 'scheme_b';

export type StagePresetId =
  | 'full_rigor'
  | 'standard_dev'
  | 'fast_single'
  | 'express_direct'
  | 'custom';

export type ExecutionStyle = 'collaborative' | 'lead_only' | 'builder_only';

export interface SessionStageConfig {
  presetId: StagePresetId;
  enablePlanning: boolean;          // Stage 1A: Carbon 规划
  enablePlanAudit: boolean;         // Stage 1B: Claude × Gemini × GPT 方案共识严审
  enableAutoChore?: boolean;        // 兼容旧记录，归一化为 false
  enableMainExecution: boolean;     // Stage 2: 主体编码
  executionStyle: ExecutionStyle;   // 协同(A/B) | 仅Neon直出 | 仅Astra直出
  enableArchReview: boolean;        // Stage 3A: Carbon 架构盲审
  enableAlgoReview: boolean;        // Stage 3B: Astra 核心与算法盲审
  enableClaudeReview: boolean;      // Stage 3C: Claude 工程与安全盲审
  enableFinalAudit: boolean;        // Stage 4: Astra 终局签发审计
}

export type RoleSlotId =
  | 'planner'
  | 'auto_chore'
  | 'executor_lead'
  | 'backend_builder'
  | 'reviewer_arch'
  | 'auditor_algo_core'
  | 'reviewer_claude';

/** cli_sdk / api_harness are accepted for older runs and shared graphs. */
export type ChannelMode = 'model' | 'cli_sdk' | 'api_harness' | 'dry_run_sim';

export type ApiProtocol = 'gemini_native' | 'openai_compatible' | 'anthropic_native';

export interface ModelService {
  id: string;
  name: string;
  provider: string;
  protocol: ApiProtocol;
  baseUrl: string;
  apiKey: string;
  local?: boolean;
}

export interface Capabilities {
  text?: boolean;
  images?: boolean;
  video?: boolean;
  tools?: boolean;
  structured?: boolean;
  thinking?: string[];
  context?: number;
  inputPrice?: number;
  outputPrice?: number;
  specialties?: string[];
}

export interface ModelLibrary {
  services: ModelService[];
  profiles: Record<string, { manual?: Capabilities; failover?: boolean }>;
}
export interface ModelMeasurement {
  modelId: string;
  purpose: string;
  attempts: number;
  successes: number;
  elapsedMs: number;
  requests: number;
}
export interface ServiceModel { id: string; declared?: Capabilities }

/** Private machine settings. Graphs reference only the model ID. */
export type ModelRoute =
  | { kind: 'cli'; driver?: CliDriverKind; modelId?: string }
  | { kind: 'service'; serviceId: string; modelId: string; declared?: Capabilities }
  | { kind: 'provider' }
  | { kind: 'api'; protocol: ApiProtocol; baseUrl: string; apiKey: string; modelId?: string };
export type ModelRoutes = Partial<Record<string, ModelRoute[]>>;

export type CliDriverKind = 'codex_cli' | 'antigravity_sdk' | 'dsh_cli' | 'custom_cli' | 'claude_cli' | 'gemini_cli';

export const THINKING_LEVEL_PRESETS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
] as const;

export type ThinkingLevel = string;

export interface ModelSpec {
  id: string;
  managed?: boolean;
  displayName: string;
  vendor: 'google' | 'openai' | 'anthropic' | 'deepseek' | 'custom' | 'local';
  localTools?: boolean;
  familyBadge: string;
  /** Model identifier passed to CLI/SDK channel */
  cliModelId: string;
  /** Model identifier passed to API channel */
  apiModelId: string;
  preferredCliDriver: CliDriverKind;
  preferredApiProtocol: ApiProtocol;
  defaultThinking: ThinkingLevel;
  description: string;
  /** Optional per-model API Base URL override (falls back to global credentials when empty) */
  customBaseUrl?: string;
  /** Optional per-model API Key override (falls back to global credentials when empty) */
  customApiKey?: string;
}

export interface ImageAttachment {
  id: string;
  name: string;
  mimeType: string;
  dataUrl: string;
}

export type MidRunSendMode = 'queue' | 'steer';

export interface QueuedUserMessage {
  id: string;
  createdAt: string;
  prompt: string;
  attachments?: ImageAttachment[];
  pinnedFiles?: string[];
  mode: MidRunSendMode;
}

export interface FollowUpEntry {
  id: string;
  timestamp: string;
  prompt: string;
  attachments?: ImageAttachment[];
  pinnedFiles?: string[];
  roundIndex: number;
}

export interface RepoMemoryRule {
  id: string;
  content: string;
  source: 'manual' | 'audit_promoted';
  createdAt: string;
}

export interface SopScheduleConfig {
  enabled: boolean;
  intervalMinutes: number;
  defaultInstruction: string;
  targetRepoPath?: string;
  lastTriggeredAt?: string;
  nextTriggerAt?: string;
}

export interface RoleBinding {
  slotId: RoleSlotId;
  modelSpecId: string;
  channel: ChannelMode;
  thinkingLevel: ThinkingLevel;
  /** Optional custom override for model ID string */
  customModelOverride?: string;
  /** Quota/429 automatic failover target model */
  fallbackModelSpecId?: string;
  /** Quota/429 automatic failover target channel */
  fallbackChannel?: ChannelMode;
}

export interface AutomationSwitches {
  /** Carbon 出完顶层方案后是否先暂停等待人工确认 */
  requirePlanApproval: boolean;
  /** 简单可自动化子任务（脚手架/配置/文档/基础测试桩）是否自动路由给 DeepSeek (dsh/API) 处理 */
  enableDeepseekAutoChore: boolean;
  /** 严格门禁：true = BLOCKER + MAJOR 均打回返工；false = 仅 BLOCKER 打回 */
  strictMajorBlock: boolean;
  /** 当 Carbon 与 Astra 评审建议冲突时是否自动触发交叉复核对齐 */
  enableCrossRebuttal: boolean;
  /** 全部轮次及终局算法审计通过后是否自动合并回主分支 */
  autoMergeOnPass: boolean;
  /** 每轮实现后是否自动运行验证/测试命令 */
  runVerificationCommands: boolean;
  /** 单轮 Diff 最大自动打回整改次数（超限暂停交人工裁决） */
  maxReviewLoopsPerRound: number;
  /** 命中已授权 SOP 时自动跳过重型规划直派 DeepSeek 执行 */
  enableAutoSopRouting?: boolean;
  /** 同类任务重复达到 N 次自动提醒转交 DeepSeek */
  sopRepeatThreshold?: number;
  /** Paperclip 单任务最大 Agent 调用次数熔断上限，防止异常循环烧配额 */
  maxAgentCallsPerRun?: number;
  /** 遇 429/配额耗尽/超时/CLI缺失时自动故障转移至备选模型或通道 */
  enableAutoFailover?: boolean;
}

export type SopEvolutionStage = 'candidate' | 'captured' | 'fix' | 'derived';

export interface SopTraceRecord {
  runId: string;
  instruction: string;
  actionPrimitives: string[];
  changedPathPatterns: string[];
  auditPitfalls: string[];
  timestamp: string;
}

export interface SopSlotDef {
  key: string;
  label: string;
  description?: string;
  defaultValue?: string;
  isSecret?: boolean;
  required?: boolean;
}

export interface SopPhaseStep {
  id: string;
  title: string;
  action: string;
  isDestructive?: boolean;
  artifactCheckPaths?: string[];
}

export interface SopPlaybook {
  id: string;
  projectKey?: string;
  version: number;
  evolutionStage: SopEvolutionStage;
  name: string;
  fingerprint: string;
  skeleton?: string;
  keywords: string[];
  description: string;
  authorizedForDeepseek: boolean;
  occurrenceCount: number;
  ignoredByUser: boolean;
  slots: SopSlotDef[];
  steps: SopPhaseStep[];
  pitfallsAndGuards: string[];
  stats: {
    successCount: number;
    failCount: number;
    savedFlagshipCalls: number;
  };
  recentTraces: SopTraceRecord[];
  schedule?: SopScheduleConfig;
  createdAt: string;
  updatedAt: string;
  sourceRunId?: string;
}

export type SopLibraryEdit =
  | { kind: 'create'; sop: SopPlaybook }
  | { kind: 'authorization'; sop: SopPlaybook; enabled: boolean }
  | { kind: 'schedule'; sop: SopPlaybook; schedule: Omit<SopScheduleConfig, 'lastTriggeredAt' | 'nextTriggerAt'> };

export interface GlobalCredentials {
  /** OpenAI / 兼容中转 API 配置 (用于 GPT-6.3 Astra 或其他兼容模型 API 通道) */
  openaiApiKey: string;
  openaiBaseUrl: string;
  /** Google Gemini API 配置 (用于 Carbon / Neon 等 API 通道) */
  geminiApiKey: string;
  geminiBaseUrl: string;
  /** DeepSeek API 配置 (用于常规自动化任务 / DeepSeek API 通道) */
  deepseekApiKey: string;
  deepseekBaseUrl: string;
  anthropicApiKey: string;
  anthropicBaseUrl: string;
  /** 本地 CLI / SDK 路径配置 */
  codexCliPath: string;
  claudeCliPath: string;
  antigravityMode: 'auto' | 'cli' | 'sdk';
  agyCliPath: string;
  dshCliPath: string;
  dshArgsTemplate: string;
  pythonPath: string;
  customCliTemplate: string;
}

export interface RoundSpec {
  roundIndex: number;
  title: string;
  objective: string;
  /** 简单可自动化子任务（脚手架/配置/格式化脚本/样板类型与文档/基础测试桩，路由给 DeepSeek） */
  deepseekAutoTasks: string[];
  /** 方案 A 下 Neon 负责的前端/通用/集成任务，或方案 B 下 Neon 督导的总目标 */
  neonTasks: string[];
  /** 方案 A 下 Astra 负责的后端模块任务，或方案 B 下 Astra 的重点施工项 */
  solBackendTasks: string[];
  /** 本轮重点关注的算法复杂度/边界/并发核心路径（供 Astra 专项审计） */
  algorithmAuditFocus: string[];
  /** 本轮完成后执行的自动化校验命令 */
  verificationCommands: string[];
  /** Sisyphus 完备度验收清单（确保非半成品交付） */
  acceptanceChecklist?: string[];
}

export interface ArchitecturePlan {
  summary: string;
  architectureMarkdown: string;
  /** 前后端与模块间接口契约定义（路由、数据结构、函数签名） */
  interfaceContract: string;
  /** 方案 A 下的文件所有权边界前缀 */
  scopeBoundaries: {
    backendPaths: string[];
    generalPaths: string[];
    sharedReadOnlyPaths: string[];
  };
  rounds: RoundSpec[];
  globalRisksAndInvariants: string[];
}

export type FindingSeverity = 'blocker' | 'major' | 'minor' | 'nit';

export interface ReviewFinding {
  id: string;
  reviewer: 'carbon_arch' | 'astra_algo' | 'claude_eng';
  severity: FindingSeverity;
  category:
    | 'architecture'
    | 'contract_mismatch'
    | 'algorithm_complexity'
    | 'edge_case'
    | 'concurrency_safety'
    | 'security'
    | 'correctness';
  file: string;
  lineHint?: string;
  title: string;
  detail: string;
  suggestedFix: string;
}

export interface SingleReviewerReport {
  workflowNodeId?: string;
  workflowNodeTitle?: string;
  reviewerRole: 'reviewer_arch' | 'auditor_algo_core' | 'reviewer_claude';
  skipped?: boolean;
  modelDisplayName: string;
  channelUsed: ChannelMode;
  approved: boolean;
  summary: string;
  /** Astra 专项算法与复杂度评估摘要 */
  complexityAndBoundsAnalysis?: string;
  findings: ReviewFinding[];
  rawText?: string;
}

export interface DualCrossReviewResult {
  workflowGateId?: string;
  waived?: boolean;
  workflowReports?: SingleReviewerReport[];
  attempt: number;
  timestamp: string;
  diffPatch: string;
  changedFiles: string[];
  verificationOutput: string;
  carbonReport: SingleReviewerReport;
  astraReport: SingleReviewerReport;
  claudeReport?: SingleReviewerReport;
  conflictResolutionNote?: string;
  consolidatedActionItems: ReviewFinding[];
  gatePassed: boolean;
  blockingCount: number;
  gitCheckpointSha?: string;
}

export interface RoundExecutionRecord {
  verificationSources?: ('workflow' | 'plan')[];
  /** Explicit skips only. A graph with no checks can also have status "skipped". */
  skippedVerificationNodes?: string[];
  verificationStatus?: 'passed' | 'failed' | 'skipped' | 'waived';
  verificationSummary?: string;
  roundIndex: number;
  title: string;
  status: 'pending' | 'executing' | 'cross_reviewing' | 'reworking' | 'passed' | 'paused_escalation';
  baseCommitSha: string;
  latestCommitSha?: string;
  commanderDispatches?: Array<{
    workflowNodeId?: string;
    step: number;
    neonDirective: string;
    solSummary: string;
    approvedByCommander: boolean;
  }>;
  schemeASummaries?: {
    solBackendSummary: string;
    neonGeneralSummary: string;
    neonIntegrationSummary: string;
  };
  directExecSummary?: string;
  autoChoreSummary?: string;
  crossReviews: DualCrossReviewResult[];
  diffPreview?: string;
  changedFiles?: string[];
}

export interface FinalAuditReport {
  timestamp: string;
  auditorModel: string;
  passed: boolean;
  executiveSummary: string;
  algorithmicComplexityVerdict: string;
  securityAndConcurrencyVerdict: string;
  residualRisks: string[];
}

export type RunStatus =
  | 'queued'
  | 'planning'
  | 'waiting_plan_approval'
  | 'waiting_human_input'
  | 'executing_round'
  | 'cross_reviewing'
  | 'waiting_human_arbitration'
  | 'final_auditing'
  | 'ready_to_merge'
  | 'completed_merged'
  | 'reverted'
  | 'paused'
  | 'failed'
  | 'cancelled';

export interface StageCheckpoint {
  stageKey: string;
  label: string;
  gitSha: string;
  roundIndex?: number;
  timestamp: string;
}

export interface StageLatencyItem {
  stage: string;
  agent: string;
  startedAtMs?: number;
  durationMs: number;
  ttftMs?: number | null;
  outputTokens?: number;
  tokPerSec?: number | null;
}

export interface DriverUsageMetrics {
  ttftMs?: number | null;
  durationMs?: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  tokPerSec?: number | null;
  cacheHitPct?: number | null;
  contextUsedPct?: number | null;
  contextWindowTokens?: number;
  tokenSource?: 'reported' | 'estimated' | 'simulated' | 'mixed';
}

export interface RunUsageMetrics extends DriverUsageMetrics {
  stages?: StageLatencyItem[];
  updatedAt: string;
}

export type SandboxOpenMode = 'vscode' | 'explorer' | 'terminal';

export interface PlanAuditIteration {
  workflowGateId?: string;
  waived?: boolean;
  workflowReports?: SingleReviewerReport[];
  iteration: number;
  astraApproved: boolean;
  astraSummary: string;
  claudeApproved: boolean;
  claudeSummary: string;
  claudeFindings?: ReviewFinding[];
  findings: ReviewFinding[];
  carbonRevised?: boolean;
  carbonConfirmedReady: boolean;
  carbonSummary?: string;
  consensusPassed: boolean;
  timestamp: string;
}

export interface AcceptanceSpec {
  privateCriteria?: boolean;
  compareBaseline?: boolean;
  criteria: string;
  command: string;
}

export interface DeliveryEvidence {
  baseline?: { sha: string; status: 'passed' | 'failed' | 'invalid'; output: string; assertionFiles?: string[] };
  sha: string;
  changedChecks: string[];
  commandStatus: 'passed' | 'failed' | 'blocked' | 'absent';
  output?: string;
  decision: 'pending' | 'accepted' | 'waived' | 'not_required';
}

export interface TaskRun {
  practice?: boolean;
  acceptance?: AcceptanceSpec;
  deliveryEvidence?: DeliveryEvidence;
  acceptanceBaseline?: DeliveryEvidence['baseline'];
  routingDecision?: { source: 'rules' | 'model' | 'fallback'; reason: string; minimum: number; warning: string; modelName?: string; cloud?: boolean; attempts?: string[] };
  title?: string;
  repoName?: string;
  usageMetrics?: RunUsageMetrics;
  id: string;
  createdAt: string;
  updatedAt: string;
  instruction: string;
  repoPath: string;
  sourceBranch: string;
  integrationBranch: string;
  worktreePath: string;
  baselineSha: string;
  topology: WorkflowTopology;
  status: RunStatus;
  deliveryFailures?: import('./deliveryFailure.ts').DeliveryFailure[];
  activeStageSlot?: RoleSlotId;
  statusMessage: string;
  errorMessage?: string;
  roleBindings: Record<RoleSlotId, RoleBinding>;
  switches: AutomationSwitches;
  switchesRevision?: number;
  stageConfig: SessionStageConfig;
  plan?: ArchitecturePlan;
  planAuditHistory?: PlanAuditIteration[];
  planConsensusPassed?: boolean;
  userPlanFeedback?: string;
  currentRoundIndex: number;
  rounds: RoundExecutionRecord[];
  finalDiffPatch?: string;
  /** Commit used for the displayed delivery diff, including after user edits or a rebase. */
  finalDiffSha?: string;
  finalChangedFiles?: string[];
  finalAudit?: FinalAuditReport;
  mergedCommitSha?: string;
  mergeParents?: { sourceBranch: string; sourceSha: string; taskSha: string };
  revertedCommitSha?: string;
  checkpoints: StageCheckpoint[];
  /** Multimodal image attachments & explicit @pinned file context */
  attachments?: ImageAttachment[];
  pinnedFiles?: string[];
  /** Prefix lengths before the first approval/steering addition, for a baseline replay. */
  originalInputCounts?: { attachments: number; pinnedFiles: number };
  followUps?: FollowUpEntry[];
  pendingQueue?: QueuedUserMessage[];
  /** SOP & Secret Masking extensions */
  executionMode?: 'standard' | 'deepseek_sop' | 'workflow_graph';
  workflowGraph?: WorkflowGraph;
  nodeMcpDigests?: Record<string, string>;
  nodeStates?: Record<string, WorkflowNodeRunState>;
  activeNodeIds?: string[];
  workflowRuntime?: WorkflowRuntime;
  sopCandidateId?: string;
  /** SOP saved from the completed workflow, not an input to execution. */
  capturedSopId?: string;
  sopExecution?: Pick<SopPlaybook, 'version' | 'steps' | 'pitfallsAndGuards'> & {
    nodeId: string;
    modelName: string;
    recorded?: boolean;
  };
  /** Direct SOP progress survives client restarts. Only scrubbed receipts are persisted. */
  sopProgress?: {
    phase: 'new' | 'routine' | 'gate' | 'dispatching' | 'audit';
    stepsDigest: string;
    destructive: boolean;
    output?: string;
    recorded?: boolean;
  };
  matchedSopId?: string;
  matchedSopVersion?: number;
  matchedSopName?: string;
  maskedSecretsCount?: number;
  sopSuggestion?: {
    sopId: string;
    sopName: string;
    fingerprint: string;
    occurrenceCount: number;
    dismissed?: boolean;
  };
  sopEscalatedFromDeepseek?: {
    reason: string;
    upgradedToVersion?: number;
  };
  /** Paperclip per-run agent call budget ledger */
  agentCallCount?: number;
  callsBySlot?: Partial<Record<RoleSlotId, number>>;
}

export interface DesktopToastPayload {
  id: string;
  runId?: string;
  kind: 'attention' | 'success' | 'error' | 'info';
  title: string;
  body: string;
  actionLabel?: string;
  inspectorTab?: 'plan' | 'audit' | 'diff';
  timestamp: string;
}

export interface NotificationSettings {
  enabled: boolean;
  enableDesktopToast?: boolean;
  channel: 'qq_desktop' | 'qq_onebot' | 'webhook';
  qqTargetName: string;
  qqSendKey: 'enter' | 'ctrl_enter';
  onebotHttpUrl: string;
  onebotAccessToken: string;
  onebotTargetQq: string;
  webhookUrl: string;
  notifyOnAttention: boolean;
  notifyOnComplete: boolean;
  notifyOnFail: boolean;
  enableTwoWayRemote?: boolean;
  pushRemoteReplyToQq?: boolean;
  remotePollIntervalSec?: number;
  onebotReversePort?: number;
}

export interface McpServerConfig {
  id: string;
  name: string;
  enabled: boolean;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  setupRequired?: boolean;
  nodeOnly?: boolean;
}

export interface PrBundleResult {
  pushed: boolean;
  prUrl?: string;
  prTitle: string;
  prMarkdown: string;
  reportFilePath: string;
  patchFilePath: string;
}

export interface TelemetryEvent {
  id?: number;
  runId: string;
  timestamp: string;
  slotId?: RoleSlotId;
  modelName?: string;
  kind: 'phase' | 'thought' | 'tool_call' | 'delta' | 'command' | 'audit' | 'warning' | 'error';
  title: string;
  content: string;
}
