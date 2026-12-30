import type { UpdateAction, UpdateState } from '../../electron/core/updater.ts';
import type { FailureAction, FailurePolicy } from '../../electron/core/deliveryFailure.ts';
import type {
  ArchitecturePlan,
  AutomationSwitches,
  ChannelMode,
  CliDriverKind,
  DesktopToastPayload,
  DualCrossReviewResult,
  ExecutionStyle,
  FinalAuditReport,
  FindingSeverity,
  FollowUpEntry,
  GlobalCredentials,
  ImageAttachment,
  McpServerConfig,
  MidRunSendMode,
  ModelSpec,
  NotificationSettings,
  PlanAuditIteration,
  PrBundleResult,
  QueuedUserMessage,
  RepoMemoryRule,
  ReviewFinding,
  RoleBinding,
  RoleSlotId,
  RoundExecutionRecord,
  RoundSpec,
  RunStatus,
  RunUsageMetrics,
  SandboxOpenMode,
  SessionStageConfig,
  SingleReviewerReport,
  SopEvolutionStage,
  SopPhaseStep,
  SopLibraryEdit,
  SopPlaybook,
  SopScheduleConfig,
  SopSlotDef,
  SopTraceRecord,
  StageCheckpoint,
  StagePresetId,
  TaskRun,
  TelemetryEvent,
  ThinkingLevel,
  WorkflowTopology,
} from '../../electron/core/types';
import type { AppPersistedConfig } from '../../electron/core/db';
import type { McpServerStatus, McpToolInfo } from '../../electron/core/mcpManager';
import type { QqInboundProbeResult, QqInboundSnapshot, QqRelaunchResult, RemoteCommandResult } from '../../electron/core/qqInboundPoller';
import type { QqSendResult } from '../../electron/core/qqBridge';
import type { CliToolStatus } from '../../electron/ipc';
import type { ChannelId, ModelProbe, ChannelTestResult } from '../../electron/core/channelTests';
import type { NodeSkill, PortableNodeBinding, WorkflowGraph, WorkflowNode, WorkflowShareMeta, WorkflowShareResources } from '../../electron/core/workflowGraph';

export type {
  AppPersistedConfig,
  ArchitecturePlan,
  AutomationSwitches,
  ChannelMode,
  CliDriverKind,
  CliToolStatus,
  DesktopToastPayload,
  DualCrossReviewResult,
  ExecutionStyle,
  FinalAuditReport,
  FindingSeverity,
  FollowUpEntry,
  GlobalCredentials,
  ImageAttachment,
  McpServerConfig,
  McpServerStatus,
  McpToolInfo,
  MidRunSendMode,
  ModelSpec,
  NotificationSettings,
  PlanAuditIteration,
  PrBundleResult,
  QueuedUserMessage,
  QqInboundProbeResult,
  QqInboundSnapshot,
  QqRelaunchResult,
  QqSendResult,
  RemoteCommandResult,
  RepoMemoryRule,
  ReviewFinding,
  RoleBinding,
  RoleSlotId,
  RoundExecutionRecord,
  RoundSpec,
  RunStatus,
  RunUsageMetrics,
  SandboxOpenMode,
  SessionStageConfig,
  SingleReviewerReport,
  SopEvolutionStage,
  SopPhaseStep,
  SopLibraryEdit,
  SopPlaybook,
  SopScheduleConfig,
  SopSlotDef,
  SopTraceRecord,
  StageCheckpoint,
  StagePresetId,
  TaskRun,
  TelemetryEvent,
  ThinkingLevel,
  WorkflowTopology,
};

export interface RoleSlotMetaItem {
  title: string;
  schemeASubtitle: string;
  schemeBSubtitle: string;
  badgeColor: string;
}

export interface TopologyPresetMeta {
  id: WorkflowTopology;
  name: string;
  shortTag: string;
  description: string;
}

export interface BootstrapPayload {
  config: AppPersistedConfig;
  builtinModels: ModelSpec[];
  allModels: ModelSpec[];
  roleSlotMeta: Record<RoleSlotId, RoleSlotMetaItem>;
  topologyPresets: Record<WorkflowTopology, TopologyPresetMeta>;
  cliStatuses: CliToolStatus[];
  runs: TaskRun[];
  sops: SopPlaybook[];
}

export interface AiHubApi {
  readonly platform: NodeJS.Platform;
  readonly supportsAgyInstall: boolean;
  updateApp: (action: UpdateAction) => Promise<UpdateState>;
  onUpdateState: (callback: (state: UpdateState) => void) => () => void;
  sendRunMessage: (
    runId: string,
    payload: { prompt: string; attachments?: ImageAttachment[]; pinnedFiles?: string[]; mode?: MidRunSendMode },
  ) => Promise<TaskRun>;
  updateQueuedMessage: (
    runId: string, messageId: string, patch: { prompt?: string; direction?: 'up' | 'down' },
  ) => Promise<TaskRun>;
  removeQueuedMessage: (runId: string, messageId: string) => Promise<TaskRun>;
  steerQueuedMessage: (runId: string, messageId: string) => Promise<TaskRun>;
  testDesktopToast: () => Promise<{ ok: true; payload: DesktopToastPayload }>;
  onToastClicked: (cb: (payload: DesktopToastPayload) => void) => () => void;
  chooseRepo: () => Promise<string | null>;
  discoverModels: (service: import('../../electron/core/types').ModelService) => Promise<import('../../electron/core/types').ServiceModel[]>;
  probeConnection: (connection: import('../../electron/core/modelServices').Connection, id: string) => Promise<ChannelTestResult>;
  modelMeasurements: () => Promise<import('../../electron/core/types').ModelMeasurement[]>;
  probeClis: () => Promise<CliToolStatus[]>;
  testChannel: (id: ChannelId | 'model', credentials: GlobalCredentials, request?: ModelProbe) => Promise<ChannelTestResult>;
  cancelChannelTests: () => Promise<void>;
  antigravity: (action: 'install' | 'login', useInstalled?: boolean) => Promise<string>;
  listLocalModels: (url: string, key?: string) => Promise<string[]>;
  getBootstrap: () => Promise<BootstrapPayload>;
  getConfig: () => Promise<{ config: AppPersistedConfig; allModels: ModelSpec[] }>;
  saveConfig: (
    partial: Partial<AppPersistedConfig>,
  ) => Promise<{ config: AppPersistedConfig; allModels: ModelSpec[]; warning?: string }>;
  exportWorkflowNode: (node: WorkflowNode, meta?: WorkflowShareMeta) =>
    Promise<{ canceled?: boolean; filePath?: string; json: string; shareCode: string }>;
  importWorkflowNode: (request?: { fromFile?: boolean; raw?: string; enableSharedAccess?:boolean;
    installSharedDependencies?:boolean }) =>
    Promise<{ canceled?: boolean; node?: WorkflowNode; warnings?: string[]; sharePreview?: WorkflowShareResources; shareBindings?: PortableNodeBinding[] }>;
  pushWorkflowNodeToQq: (node: WorkflowNode,meta?:WorkflowShareMeta) => Promise<QqSendResult>;
  exportWorkflowPackage: (graph: WorkflowGraph, meta?: WorkflowShareMeta) =>
    Promise<{ canceled?: boolean; filePath?: string; json: string; shareCode: string }>;
  importWorkflowPackage: (request?: { fromFile?: boolean; raw?: string; enableSharedAccess?:boolean;
    installSharedDependencies?:boolean }) =>
    Promise<{ canceled?: boolean; graph?: WorkflowGraph; warnings?: string[]; sharePreview?: WorkflowShareResources; shareBindings?: PortableNodeBinding[] }>;
  confirmWorkflowUntrustedShell: (graphId?: string, nodeId?: string) => Promise<AppPersistedConfig>;
  pushWorkflowToQq: (graph: WorkflowGraph,meta?:WorkflowShareMeta) => Promise<QqSendResult>;

  listRuns: (limit?: number, before?: Pick<TaskRun, 'createdAt' | 'id'>) => Promise<TaskRun[]>;
  getRun: (runId: string) => Promise<TaskRun | null>;
  deleteRun: (runId: string) => Promise<{ ok: boolean }>;
  listEvents: (runId: string, limit?: number) => Promise<TelemetryEvent[]>;

  startPractice: () => Promise<TaskRun>;
  createRun: (payload: {
    instruction: string;
    repoPath?: string;
    topology: WorkflowTopology;
    roleBindings: Record<RoleSlotId, RoleBinding>;
    switches: AutomationSwitches;
    stageConfig?: Partial<SessionStageConfig>;
    explicitSopId?: string;
    attachments?: ImageAttachment[];
    pinnedFiles?: string[];
    workflowGraph?: WorkflowGraph;
    autoRoute?: { fileCount: number; skipSop?: boolean };
    acceptance?: TaskRun['acceptance'];
  }) => Promise<TaskRun>;

  updateRoleBinding: (
    runId: string,
    slotId: RoleSlotId,
    patch: Partial<RoleBinding>,
  ) => Promise<TaskRun>;

  updateTopology: (runId: string, topology: WorkflowTopology) => Promise<TaskRun>;
  updateSwitches: (runId: string, patch: Partial<AutomationSwitches>) => Promise<TaskRun>;
  updateStageConfig: (runId: string, patch: Partial<SessionStageConfig>) => Promise<TaskRun>;
  approvePlan: (
    runId: string,
    opts?: { replan?: boolean; feedback?: string },
  ) => Promise<TaskRun>;
  getFailurePolicy: (repoPath: string) => Promise<FailurePolicy>;
  setFailurePolicy: (repoPath: string, policy: FailurePolicy) => Promise<FailurePolicy>;
  resolveDeliveryFailure: (runId: string, requestId: string, action: FailureAction, remember: boolean) => Promise<void>;
  pauseRun: (runId: string) => Promise<TaskRun>;
  resumeRun: (runId: string) => Promise<TaskRun>;
  rerunNode: (runId: string, nodeId: string) => Promise<TaskRun>;
  rerunCheckpoint: (runId: string, stageKey: string) => Promise<TaskRun>;
  submitHumanInput: (runId: string, requestId: string, response: string) => Promise<TaskRun>;
  resolveArbitration: (
    runId: string,
    decision: 'force_pass_round' | 'retry_more_loops',
    extraGuidance?: string,
  ) => Promise<TaskRun>;
  mergeRun: (runId: string, displayedSha: string) => Promise<TaskRun>;
  discardRunFile: (runId: string, path: string, displayedSha: string) => Promise<{ ok: true; run: TaskRun }>;
  openSandbox: (targetPath: string, mode: SandboxOpenMode) => Promise<{ ok: true }>;
  execRemoteCommand: (text: string, pushReplyToQq?: boolean) => Promise<RemoteCommandResult>;
  probeQqInbound: () => Promise<QqInboundProbeResult>;
  relaunchQqAccessible: () => Promise<QqRelaunchResult>;
  revertRun: (runId: string) => Promise<TaskRun>;
  submitFollowUp: (
    runId: string,
    payload: {
      prompt: string;
      attachments?: ImageAttachment[];
      pinnedFiles?: string[];
    },
  ) => Promise<TaskRun>;

  listRepoFiles: (repoPath: string, query?: string, limit?: number) => Promise<string[]>;
  getRepoMemory: (repoPath: string) => Promise<RepoMemoryRule[]>;
  addRepoMemory: (
    repoPath: string,
    content: string,
    source?: 'manual' | 'audit_promoted',
  ) => Promise<RepoMemoryRule[]>;
  removeRepoMemory: (repoPath: string, ruleId: string) => Promise<RepoMemoryRule[]>;

  listSops: () => Promise<SopPlaybook[]>;
  upsertSop: (edit: SopLibraryEdit) => Promise<SopPlaybook>;
  deleteSop: (sopId: string) => Promise<{ ok: boolean }>;
  previewSopMatch: (instruction: string, repoPath: string, criteria?: string) => Promise<string | undefined>;
  previewWorkflowSop: (runId: string) => Promise<SopPlaybook>;
  promoteRunToSop: (runId: string, options?: { name: string; checks: number[] }) => Promise<{ sop: SopPlaybook; run: TaskRun }>;
  authorizeSopSuggestion: (runId: string) => Promise<{ sop: SopPlaybook; run: TaskRun }>;
  dismissSopSuggestion: (runId: string, ignoreForever?: boolean) => Promise<TaskRun>;
  upgradeSopVersion: (runId: string, note?: string) => Promise<{ sop: SopPlaybook; run: TaskRun }>;
  exportSopSkill: (sopId: string) => Promise<string>;
  importSopSkill: (markdown: string) => Promise<SopPlaybook>;

  cleanupWorktrees: () => Promise<{ removedCount: number; freedBytes: number; skippedCount: number }>;
  sendQqPayload: (payload: {
    message?: string;
    filePaths?: string[];
    targetName?: string;
    title?: string;
  }) => Promise<QqSendResult>;
  testNotification: (overrideSettings?: Partial<NotificationSettings>) => Promise<QqSendResult>;
  nodeCatalog: (repoPath: string) => Promise<{ skills: NodeSkill[]; servers: Pick<McpServerConfig, 'id' | 'name' | 'enabled'>[] }>;
  importNodeSkillDirectory: () => Promise<NodeSkill | undefined>;
  installNodeSkill: (id: string, digest: string) => Promise<NodeSkill>;
  tryNodeScript: (id: string, digest: string, script: string, args: string[], input: string) => Promise<string | undefined>;
  importNodeSkill: (markdown: string) => Promise<NodeSkill>;
  deleteNodeSkill: (id: string) => Promise<void>;
  probeMcpTools: (draft: McpServerConfig[]) => Promise<{ tools: McpToolInfo[]; statuses: McpServerStatus[] }>;
  listMcpTools: (serverId?: string) => Promise<{ tools: McpToolInfo[]; statuses: McpServerStatus[] }>;
  exportPrBundle: (runId: string) => Promise<PrBundleResult>;
  publishPr: (runId: string) => Promise<PrBundleResult | null>;

  onRunUpdated: (cb: (run: TaskRun) => void) => () => void;
  onTelemetry: (cb: (evt: TelemetryEvent) => void) => () => void;
  onAttentionNeeded: (
    cb: (payload: { runId: string; title: string; body: string }) => void,
  ) => () => void;
}

declare global {
  interface Window {
    aiHub: AiHubApi;
  }
}
