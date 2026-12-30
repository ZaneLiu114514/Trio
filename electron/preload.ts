import { contextBridge, ipcRenderer } from 'electron';
import type { AiHubApi } from '../src/types/ipc';
import type { AppPersistedConfig } from './core/db.ts';
import type { McpServerStatus, McpToolInfo } from './core/mcpManager.ts';
import type { QqInboundProbeResult, QqRelaunchResult, RemoteCommandResult } from './core/qqInboundPoller.ts';
import type { QqSendResult } from './core/qqBridge.ts';
import type { WorkflowGraph, WorkflowShareMeta } from './core/workflowGraph.ts';
import type {
  DesktopToastPayload,
  AutomationSwitches,
  ImageAttachment,
  NotificationSettings,
  PrBundleResult,
  RepoMemoryRule,
  RoleBinding,
  RoleSlotId,
  SandboxOpenMode,
  SessionStageConfig,
  SopLibraryEdit,
  SopPlaybook,
  TaskRun,
  TelemetryEvent,
  WorkflowTopology,
} from './core/types.ts';

const api = {
  platform: process.platform,
  supportsAgyInstall: process.platform === 'win32' && process.arch === 'x64',
  updateApp: (action: Parameters<AiHubApi['updateApp']>[0]) => ipcRenderer.invoke('hub:update', action),
  onUpdateState: (callback: Parameters<AiHubApi['onUpdateState']>[0]) => {
    const listener = (_event: Electron.IpcRendererEvent, state: Parameters<typeof callback>[0]) => callback(state);
    ipcRenderer.on('hub:update-state', listener);
    return () => ipcRenderer.removeListener('hub:update-state', listener);
  },
  sendRunMessage: (runId: string, payload: Parameters<AiHubApi['sendRunMessage']>[1]): Promise<TaskRun> =>
    ipcRenderer.invoke('hub:send-run-message', runId, payload),
  updateQueuedMessage: (runId: string, messageId: string, patch: Parameters<AiHubApi['updateQueuedMessage']>[2]): Promise<TaskRun> =>
    ipcRenderer.invoke('hub:update-queued-message', runId, messageId, patch),
  removeQueuedMessage: (runId: string, messageId: string): Promise<TaskRun> =>
    ipcRenderer.invoke('hub:remove-queued-message', runId, messageId),
  steerQueuedMessage: (runId: string, messageId: string): Promise<TaskRun> =>
    ipcRenderer.invoke('hub:steer-queued-message', runId, messageId),
  testDesktopToast: (): ReturnType<AiHubApi['testDesktopToast']> => ipcRenderer.invoke('hub:test-desktop-toast'),
  onToastClicked: (cb: (payload: DesktopToastPayload) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: DesktopToastPayload) => cb(payload);
    ipcRenderer.on('hub:toast-clicked', listener);
    return () => ipcRenderer.removeListener('hub:toast-clicked', listener);
  },
  chooseRepo: (): Promise<string | null> => ipcRenderer.invoke('hub:choose-repo'),
  discoverModels: (...args: Parameters<AiHubApi['discoverModels']>) => ipcRenderer.invoke('hub:discover-models', ...args),
  probeConnection: (...args: Parameters<AiHubApi['probeConnection']>) => ipcRenderer.invoke('hub:probe-connection', ...args),
  modelMeasurements: () => ipcRenderer.invoke('hub:model-measurements'),
  probeClis: () => ipcRenderer.invoke('hub:probe-clis'),
  testChannel: (...args: Parameters<AiHubApi['testChannel']>) => ipcRenderer.invoke('hub:test-channel', ...args),
  cancelChannelTests: () => ipcRenderer.invoke('hub:cancel-channel-tests'),
  antigravity: (action: 'install' | 'login', useInstalled?: boolean) => ipcRenderer.invoke('hub:antigravity', action, useInstalled),
  listLocalModels: (url: string, key?: string) => ipcRenderer.invoke('hub:list-local-models', url, key),
  getBootstrap: () => ipcRenderer.invoke('hub:get-bootstrap'),
  getConfig: () => ipcRenderer.invoke('hub:get-config'),
  saveConfig: (partial: Partial<AppPersistedConfig>) =>
    ipcRenderer.invoke('hub:save-config', partial),
  exportWorkflowNode: (...args: Parameters<AiHubApi['exportWorkflowNode']>) => ipcRenderer.invoke('hub:export-node', ...args),
  importWorkflowNode: (...args: Parameters<AiHubApi['importWorkflowNode']>) => ipcRenderer.invoke('hub:import-node', ...args),
  pushWorkflowNodeToQq: (...args: Parameters<AiHubApi['pushWorkflowNodeToQq']>) => ipcRenderer.invoke('hub:push-node-qq', ...args),
  exportWorkflowPackage: (...args: Parameters<AiHubApi['exportWorkflowPackage']>) =>
    ipcRenderer.invoke('hub:export-workflow', ...args),
  importWorkflowPackage: (...args: Parameters<AiHubApi['importWorkflowPackage']>) =>
    ipcRenderer.invoke('hub:import-workflow', ...args),
  confirmWorkflowUntrustedShell: (...args: Parameters<AiHubApi['confirmWorkflowUntrustedShell']>) =>
    ipcRenderer.invoke('hub:confirm-workflow-shell', ...args),
  pushWorkflowToQq: (graph: WorkflowGraph,meta?:WorkflowShareMeta) => ipcRenderer.invoke('hub:push-workflow-qq', graph,meta),

  listRuns: (limit?: number, before?: Pick<TaskRun, 'createdAt' | 'id'>): Promise<TaskRun[]> =>
    ipcRenderer.invoke('hub:list-runs', limit, before),
  getRun: (runId: string): Promise<TaskRun | null> => ipcRenderer.invoke('hub:get-run', runId),
  deleteRun: (runId: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('hub:delete-run', runId),
  listEvents: (runId: string, limit?: number): Promise<TelemetryEvent[]> =>
    ipcRenderer.invoke('hub:list-events', runId, limit),

  startPractice: (): Promise<TaskRun> => ipcRenderer.invoke('hub:start-practice'),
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
  }): Promise<TaskRun> => ipcRenderer.invoke('hub:create-run', payload),

  updateRoleBinding: (
    runId: string,
    slotId: RoleSlotId,
    patch: Partial<RoleBinding>,
  ): Promise<TaskRun> => ipcRenderer.invoke('hub:update-role-binding', runId, slotId, patch),

  updateTopology: (runId: string, topology: WorkflowTopology): Promise<TaskRun> =>
    ipcRenderer.invoke('hub:update-topology', runId, topology),

  updateSwitches: (runId: string, patch: Partial<AutomationSwitches>): Promise<TaskRun> =>
    ipcRenderer.invoke('hub:update-switches', runId, patch),

  updateStageConfig: (runId: string, patch: Partial<SessionStageConfig>): Promise<TaskRun> =>
    ipcRenderer.invoke('hub:update-stage-config', runId, patch),

  approvePlan: (
    runId: string,
    opts?: { replan?: boolean; feedback?: string },
  ): Promise<TaskRun> => ipcRenderer.invoke('hub:approve-plan', runId, opts),

  getFailurePolicy: (...args: Parameters<AiHubApi['getFailurePolicy']>) => ipcRenderer.invoke('hub:get-failure-policy', ...args),
  setFailurePolicy: (...args: Parameters<AiHubApi['setFailurePolicy']>) => ipcRenderer.invoke('hub:set-failure-policy', ...args),
  resolveDeliveryFailure: (...args: Parameters<AiHubApi['resolveDeliveryFailure']>) => ipcRenderer.invoke('hub:resolve-delivery-failure', ...args),
  pauseRun: (runId: string): Promise<TaskRun> => ipcRenderer.invoke('hub:pause-run', runId),
  resumeRun: (runId: string): Promise<TaskRun> => ipcRenderer.invoke('hub:resume-run', runId),

  rerunNode: (runId: string, nodeId: string): Promise<TaskRun> => ipcRenderer.invoke('hub:rerun-node', runId, nodeId),
  rerunCheckpoint: (runId: string, stageKey: string): Promise<TaskRun> =>
    ipcRenderer.invoke('hub:rerun-checkpoint', runId, stageKey),

  submitHumanInput: (...args: Parameters<AiHubApi['submitHumanInput']>) => ipcRenderer.invoke('hub:submit-human-input', ...args),
  resolveArbitration: (
    runId: string,
    decision: 'force_pass_round' | 'retry_more_loops',
    extraGuidance?: string,
  ): Promise<TaskRun> =>
    ipcRenderer.invoke('hub:resolve-arbitration', runId, decision, extraGuidance),

  mergeRun: (runId: string, displayedSha: string): Promise<TaskRun> => ipcRenderer.invoke('hub:merge-run', runId, displayedSha),
  discardRunFile: (runId: string, path: string, displayedSha: string): Promise<{ ok: true; run: TaskRun }> =>
    ipcRenderer.invoke('hub:discard-run-file', runId, path, displayedSha),
  openSandbox: (targetPath: string, mode: SandboxOpenMode): Promise<{ ok: true }> =>
    ipcRenderer.invoke('hub:open-sandbox', targetPath, mode),
  execRemoteCommand: (text: string, pushReplyToQq?: boolean): Promise<RemoteCommandResult> =>
    ipcRenderer.invoke('hub:exec-remote-command', text, pushReplyToQq),
  probeQqInbound: (): Promise<QqInboundProbeResult> => ipcRenderer.invoke('hub:probe-qq-inbound'),
  relaunchQqAccessible: (): Promise<QqRelaunchResult> => ipcRenderer.invoke('hub:relaunch-qq-accessible'),
  revertRun: (runId: string): Promise<TaskRun> => ipcRenderer.invoke('hub:revert-run', runId),
  submitFollowUp: (
    runId: string,
    payload: {
      prompt: string;
      attachments?: ImageAttachment[];
      pinnedFiles?: string[];
    },
  ): Promise<TaskRun> => ipcRenderer.invoke('hub:submit-follow-up', runId, payload),

  listRepoFiles: (repoPath: string, query?: string, limit?: number): Promise<string[]> =>
    ipcRenderer.invoke('hub:list-repo-files', repoPath, query, limit),
  getRepoMemory: (repoPath: string): Promise<RepoMemoryRule[]> =>
    ipcRenderer.invoke('hub:get-repo-memory', repoPath),
  addRepoMemory: (
    repoPath: string,
    content: string,
    source?: 'manual' | 'audit_promoted',
  ): Promise<RepoMemoryRule[]> => ipcRenderer.invoke('hub:add-repo-memory', repoPath, content, source),
  removeRepoMemory: (repoPath: string, ruleId: string): Promise<RepoMemoryRule[]> =>
    ipcRenderer.invoke('hub:remove-repo-memory', repoPath, ruleId),

  listSops: (): Promise<SopPlaybook[]> => ipcRenderer.invoke('hub:list-sops'),
  upsertSop: (edit: SopLibraryEdit): Promise<SopPlaybook> => ipcRenderer.invoke('hub:upsert-sop', edit),
  deleteSop: (sopId: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('hub:delete-sop', sopId),
  previewSopMatch: (instruction: string, repoPath: string, criteria?: string): Promise<string | undefined> => ipcRenderer.invoke('hub:preview-sop-match', instruction, repoPath, criteria),
  previewWorkflowSop: (runId: string): Promise<SopPlaybook> => ipcRenderer.invoke('hub:preview-workflow-sop', runId),
  promoteRunToSop: (runId: string, options?: { name: string; checks: number[] }): Promise<{ sop: SopPlaybook; run: TaskRun }> =>
    ipcRenderer.invoke('hub:promote-run-to-sop', runId, options),
  authorizeSopSuggestion: (runId: string): Promise<{ sop: SopPlaybook; run: TaskRun }> =>
    ipcRenderer.invoke('hub:authorize-sop-suggestion', runId),
  dismissSopSuggestion: (runId: string, ignoreForever?: boolean): Promise<TaskRun> =>
    ipcRenderer.invoke('hub:dismiss-sop-suggestion', runId, ignoreForever),
  upgradeSopVersion: (runId: string, note?: string): Promise<{ sop: SopPlaybook; run: TaskRun }> =>
    ipcRenderer.invoke('hub:upgrade-sop-version', runId, note),
  exportSopSkill: (sopId: string): Promise<string> =>
    ipcRenderer.invoke('hub:export-sop-skill', sopId),
  importSopSkill: (markdown: string): Promise<SopPlaybook> =>
    ipcRenderer.invoke('hub:import-sop-skill', markdown),

  cleanupWorktrees: (): Promise<{ removedCount: number; freedBytes: number; skippedCount: number }> =>
    ipcRenderer.invoke('hub:cleanup-worktrees'),
  sendQqPayload: (payload: {
    message?: string;
    filePaths?: string[];
    targetName?: string;
    title?: string;
  }): Promise<QqSendResult> => ipcRenderer.invoke('hub:send-qq-payload', payload),
  testNotification: (
    overrideSettings?: Partial<NotificationSettings>,
  ): Promise<QqSendResult> => ipcRenderer.invoke('hub:test-notification', overrideSettings),
  nodeCatalog: (repoPath: string) => ipcRenderer.invoke('hub:node-catalog', repoPath),
  importNodeSkillDirectory: () => ipcRenderer.invoke('hub:import-node-skill-directory'),
  installNodeSkill: (id: string, digest: string) => ipcRenderer.invoke('hub:install-node-skill', id, digest),
  tryNodeScript: (...args: Parameters<AiHubApi['tryNodeScript']>) => ipcRenderer.invoke('hub:try-node-script', ...args),
  importNodeSkill: (markdown: string) => ipcRenderer.invoke('hub:import-node-skill', markdown),
  deleteNodeSkill: (id: string) => ipcRenderer.invoke('hub:delete-node-skill', id),
  probeMcpTools: (draft: Parameters<AiHubApi['probeMcpTools']>[0]) => ipcRenderer.invoke('hub:probe-mcp-tools', draft),
  listMcpTools: (serverId?: string): Promise<{ tools: McpToolInfo[]; statuses: McpServerStatus[] }> =>
    ipcRenderer.invoke('hub:list-mcp-tools', serverId),
  exportPrBundle: (runId: string): Promise<PrBundleResult> =>
    ipcRenderer.invoke('hub:export-pr-bundle', runId),
  publishPr: (runId: string): Promise<PrBundleResult | null> =>
    ipcRenderer.invoke('hub:publish-pr', runId),

  onRunUpdated: (cb: (run: TaskRun) => void): (() => void) => {
    const listener = (_evt: Electron.IpcRendererEvent, run: TaskRun) => cb(run);
    ipcRenderer.on('hub:run-updated', listener);
    return () => ipcRenderer.removeListener('hub:run-updated', listener);
  },

  onTelemetry: (cb: (evt: TelemetryEvent) => void): (() => void) => {
    const listener = (_evt: Electron.IpcRendererEvent, data: TelemetryEvent) => cb(data);
    ipcRenderer.on('hub:telemetry', listener);
    return () => ipcRenderer.removeListener('hub:telemetry', listener);
  },

  onAttentionNeeded: (
    cb: (payload: { runId: string; title: string; body: string }) => void,
  ): (() => void) => {
    const listener = (
      _evt: Electron.IpcRendererEvent,
      payload: { runId: string; title: string; body: string },
    ) => cb(payload);
    ipcRenderer.on('hub:attention-needed', listener);
    return () => ipcRenderer.removeListener('hub:attention-needed', listener);
  },
};

contextBridge.exposeInMainWorld('aiHub', api);
