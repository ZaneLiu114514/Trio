import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrateRepositoryKeys, repositoryKey } from './repoIdentity.ts';
import { normalizeStoredFinalAudit } from './finalAudit.ts';
import { canonicalModelId, normalizeModelBinding } from './modelAliases.ts';
import { isFailureAction, type FailurePolicy } from './deliveryFailure.ts';
import { availableRouters, validModelRoutes } from './routingModels.ts';
import { validateLibrary } from './modelServices.ts';
import type { ModelLibrary, ModelMeasurement, ModelRoutes } from './types.ts';
import { normalizeWorkflowGraph, normalizeWorkflowNode, type WorkflowNode, type WorkflowGraph } from './workflowGraph.ts';
import {
  BUILTIN_MODELS,
  createDefaultRoleBindings,
  DEFAULT_AUTOMATION_SWITCHES,
  DEFAULT_CREDENTIALS,
  DEFAULT_GLOBAL_WAKE_SHORTCUT,
  normalizeNotifications,
  DEFAULT_NOTIFICATION_SETTINGS,
  DEFAULT_STAGE_CONFIG,
  normalizeStageConfig,
} from './defaults.ts';
import type {
  AutomationSwitches,
  GlobalCredentials,
  McpServerConfig,
  ModelSpec,
  NotificationSettings,
  RepoMemoryRule,
  RoleBinding,
  RoleSlotId,
  RunStatus,
  SessionStageConfig,
  SopPlaybook,
  TaskRun,
  TelemetryEvent,
  WorkflowTopology,
} from './types.ts';

export interface AppPersistedConfig {
  credentials: GlobalCredentials;
  customModels: ModelSpec[];
  defaultTopology: WorkflowTopology;
  defaultRoleBindings: Record<RoleSlotId, RoleBinding>;
  defaultSwitches: AutomationSwitches;
  defaultStageConfig: SessionStageConfig;
  lastRepoPath: string;
  minimizeToTray?: boolean;
  globalWakeShortcut?: string;
  notificationSettings: NotificationSettings;
  mcpServers: McpServerConfig[];
  activeWorkflowGraph?: WorkflowGraph;
  workflowRouting?: 'auto' | 'manual';
  routingModelId?: string;
  modelRoutes?: ModelRoutes;
  modelLibrary?: ModelLibrary;
  savedCustomNodes?: WorkflowNode[];
  savedWorkflowGraphs?: WorkflowGraph[];
}

function routingId(config: Pick<AppPersistedConfig, 'customModels' | 'credentials' | 'routingModelId' | 'modelRoutes' | 'modelLibrary'>) {
  if (config.routingModelId === undefined || config.routingModelId === 'neon') return 'neon';
  if (!config.routingModelId) return '';
  const id = canonicalModelId(config.routingModelId);
  return availableRouters([...BUILTIN_MODELS, ...config.customModels], config.credentials, config.modelRoutes, config.modelLibrary)
    .find(model => model.id === id)?.id ?? '';
}

function loadWorkflowGraph(value: unknown): WorkflowGraph | undefined {
  if (!value) return undefined;
  try {
    const graph = normalizeWorkflowGraph(value);
    if (graph.id === 'trio_full_rigor' && graph.name === 'Trio 全流程三方共审 · 默认') {
      for (const node of graph.nodes) {
        if (node.kind !== 'reviewer' || node.config.modelSpecId !== 'claude-opus-5-5') continue;
        if (node.title === 'Claude 方案审' || node.title === 'Claude Opus 工程安全审') {
          node.title = node.title === 'Claude 方案审' ? 'Fable 方案审' : 'Claude Fable 工程安全审';
          node.config.modelSpecId = 'fable';
        }
      }
    }
    return graph;
  } catch { return undefined; }
}

const MAX_LIBRARY_NODES = 256;
const MAX_LIBRARY_GRAPHS = 100;

function loadCustomNodes(value: unknown): WorkflowNode[] {
  const nodes = new Map<string, WorkflowNode>();
  if (Array.isArray(value)) for (const item of value.slice(0, MAX_LIBRARY_NODES)) {
    try { const node = normalizeWorkflowNode(item); nodes.set(node.id, node); }
    catch { /* Recover valid entries from a partially damaged library. */ }
  }
  return [...nodes.values()];
}

function loadWorkflowLibrary(value: unknown): WorkflowGraph[] {
  if (!Array.isArray(value)) return [];
  const entries = new Map<string, WorkflowGraph>();
  for (const item of value.slice(0, MAX_LIBRARY_GRAPHS)) {
    const graph = loadWorkflowGraph(item);
    if (graph && !entries.has(graph.id)) entries.set(graph.id, graph);
  }
  return [...entries.values()];
}

export function normalizeRoleBindings(
  bindings?: Partial<Record<RoleSlotId, RoleBinding>>,
): Record<RoleSlotId, RoleBinding> {
  const channel = bindings?.reviewer_arch?.channel ?? bindings?.auditor_algo_core?.channel ?? 'model';
  const defaults = createDefaultRoleBindings();
  defaults.reviewer_claude.channel = channel;
  for (const slot of Object.keys(defaults) as RoleSlotId[]) {
    const binding = bindings?.[slot];
    if (binding) defaults[slot] = normalizeModelBinding(binding);
  }
  return defaults;
}

export class HubDatabase {
  private db: DatabaseSync;
  readonly skillRoot: string;

  constructor(dbFilePath: string) {
    this.skillRoot = path.resolve(path.dirname(dbFilePath), 'skill-runtimes');
    fs.mkdirSync(path.dirname(dbFilePath), { recursive: true });
    this.db = new DatabaseSync(dbFilePath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.initSchema();
    migrateRepositoryKeys(this.db);
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS model_measurements (
        modelId TEXT NOT NULL, purpose TEXT NOT NULL, attempts INTEGER NOT NULL,
        successes INTEGER NOT NULL, elapsedMs INTEGER NOT NULL, requests INTEGER NOT NULL,
        PRIMARY KEY (modelId, purpose)
      );
      CREATE TABLE IF NOT EXISTS kv_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS node_skills (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        markdown TEXT NOT NULL UNIQUE
      );

      CREATE TABLE IF NOT EXISTS skill_packages (
        id TEXT PRIMARY KEY,
        digest TEXT NOT NULL UNIQUE,
        payload TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS task_runs (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        status TEXT NOT NULL,
        repo_path TEXT NOT NULL,
        instruction TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS telemetry_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        slot_id TEXT,
        model_name TEXT,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_events_run_id ON telemetry_events(run_id, id);

      CREATE TABLE IF NOT EXISTS sop_playbooks (
        id TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sop_fingerprint ON sop_playbooks(fingerprint);

      CREATE TABLE IF NOT EXISTS repo_memories (
        repo_path TEXT PRIMARY KEY,
        updated_at TEXT NOT NULL,
        rules_json TEXT NOT NULL
      );
    `);
  }

  private normalizeRepoKey(repoPath: string): string {
    const trimmed = (repoPath || '').trim();
    if (!trimmed) return '__global__';
    return repositoryKey(trimmed);
  }

  private failureKey(repoPath: string): string {
    if (typeof repoPath !== 'string' || !path.isAbsolute(repoPath.trim()) || repoPath.includes('\0')) {
      throw new Error('请先选择项目目录。');
    }
    return 'delivery_failure:' + repositoryKey(repoPath.trim());
  }

  getFailurePolicy(repoPath: string): FailurePolicy {
    const row = this.db.prepare('SELECT value FROM kv_settings WHERE key = ?').get(this.failureKey(repoPath));
    return isFailureAction(row?.value) ? row.value : 'ask';
  }

  setFailurePolicy(repoPath: string, value: FailurePolicy): FailurePolicy {
    const key = this.failureKey(repoPath);
    if (value === 'ask') this.db.prepare('DELETE FROM kv_settings WHERE key = ?').run(key);
    else if (isFailureAction(value)) this.db.prepare('INSERT OR REPLACE INTO kv_settings (key, value) VALUES (?, ?)').run(key, value);
    else throw new Error('无效的交付失败处理方式。');
    return value;
  }

  getAutoUpdateCheck(): boolean {
    const row = this.db.prepare('SELECT value FROM kv_settings WHERE key = ?').get('auto_update_check');
    return row?.value !== 'false';
  }

  setAutoUpdateCheck(enabled: boolean): void {
    this.db.prepare('INSERT OR REPLACE INTO kv_settings (key, value) VALUES (?, ?)')
      .run('auto_update_check', String(enabled));
  }

  getConfig(): AppPersistedConfig {
    const row = this.db
      .prepare('SELECT value FROM kv_settings WHERE key = ?')
      .get('app_config') as { value: string } | undefined;

    const fallback: AppPersistedConfig = {
      credentials: { ...DEFAULT_CREDENTIALS },
      customModels: [],
      defaultTopology: 'scheme_a',
      defaultRoleBindings: createDefaultRoleBindings(),
      defaultSwitches: { ...DEFAULT_AUTOMATION_SWITCHES },
      defaultStageConfig: { ...DEFAULT_STAGE_CONFIG },
      lastRepoPath: '',
      minimizeToTray: true,
      globalWakeShortcut: DEFAULT_GLOBAL_WAKE_SHORTCUT,
      notificationSettings: { ...DEFAULT_NOTIFICATION_SETTINGS },
      routingModelId: 'neon',
      mcpServers: [],
    };

    if (!row) {
      return fallback;
    }

    try {
      const parsed = JSON.parse(row.value) as Partial<AppPersistedConfig>;
      const mergedSwitches = {
        ...fallback.defaultSwitches,
        ...(parsed.defaultSwitches || {}),
      };
      const credentials = { ...fallback.credentials, ...(parsed.credentials || {}) };
      const customModels = Array.isArray(parsed.customModels) ? parsed.customModels : [];
      // Preserve an existing API-only preference once per model, never per call.
      const modelRoutes: ModelRoutes = parsed.modelRoutes ?? {};
      if (parsed.modelRoutes === undefined) {
        for (const binding of Object.values(parsed.defaultRoleBindings ?? {})) {
          if (binding?.channel === 'api_harness' && !binding.modelSpecId.startsWith('local:')) {
            modelRoutes[canonicalModelId(binding.modelSpecId)] = [{ kind: 'provider' }];
          }
        }
      }
      return {
        credentials, customModels,
        defaultTopology: parsed.defaultTopology || fallback.defaultTopology,
        defaultRoleBindings: normalizeRoleBindings(parsed.defaultRoleBindings),
        defaultSwitches: mergedSwitches,
        defaultStageConfig: normalizeStageConfig(parsed.defaultStageConfig, mergedSwitches),
        lastRepoPath: parsed.lastRepoPath || '',
        minimizeToTray: parsed.minimizeToTray ?? true,
        globalWakeShortcut: typeof parsed.globalWakeShortcut === 'string'
          ? parsed.globalWakeShortcut.trim() : DEFAULT_GLOBAL_WAKE_SHORTCUT,
        notificationSettings: normalizeNotifications({
          ...fallback.notificationSettings,
          ...(parsed.notificationSettings || {}),
        }),
        mcpServers: Array.isArray(parsed.mcpServers) ? parsed.mcpServers : [],
        activeWorkflowGraph: loadWorkflowGraph(parsed.activeWorkflowGraph),
        workflowRouting: parsed.workflowRouting === 'auto' || parsed.workflowRouting === 'manual' ? parsed.workflowRouting : undefined,
        modelLibrary: parsed.modelLibrary,
        routingModelId: routingId({ modelLibrary: parsed.modelLibrary, modelRoutes, credentials, customModels, routingModelId: parsed.routingModelId }),
        modelRoutes,
        savedCustomNodes: loadCustomNodes(parsed.savedCustomNodes),
        savedWorkflowGraphs: loadWorkflowLibrary(parsed.savedWorkflowGraphs),
      };
    } catch {
      return fallback;
    }
  }

  saveConfig(partial: Partial<AppPersistedConfig>): AppPersistedConfig {
    // Reject before changing the active workflow or any other setting. The
    // bounded, tolerant readers are for recovery, never for truncating saves.
    if ((partial.savedCustomNodes?.length ?? 0) > MAX_LIBRARY_NODES)
      throw new Error('节点库最多保存 ' + MAX_LIBRARY_NODES + ' 个节点，请移除不需要的节点后重试。');
    if ((partial.savedWorkflowGraphs?.length ?? 0) > MAX_LIBRARY_GRAPHS)
      throw new Error('工作流库最多保存 ' + MAX_LIBRARY_GRAPHS + ' 个工作流，请移除不需要的工作流后重试。');
    const current = this.getConfig();
    const mergedSwitches = {
      ...current.defaultSwitches,
      ...(partial.defaultSwitches || {}),
    };
    const merged: AppPersistedConfig = {
      ...current,
      ...partial,
      credentials: {
        ...current.credentials,
        ...(partial.credentials || {}),
      },
      defaultRoleBindings: normalizeRoleBindings({
        ...current.defaultRoleBindings,
        ...(partial.defaultRoleBindings || {}),
      }),
      defaultSwitches: mergedSwitches,
      defaultStageConfig: partial.defaultStageConfig
        ? normalizeStageConfig(partial.defaultStageConfig, mergedSwitches)
        : current.defaultStageConfig,
      customModels: partial.customModels ?? current.customModels,
      globalWakeShortcut: typeof partial.globalWakeShortcut === 'string'
        ? partial.globalWakeShortcut.trim() : current.globalWakeShortcut,
      notificationSettings: normalizeNotifications({
        ...current.notificationSettings,
        ...(partial.notificationSettings || {}),
      }),
      mcpServers: partial.mcpServers ?? current.mcpServers,
      activeWorkflowGraph: Object.hasOwn(partial, 'activeWorkflowGraph')
        ? (partial.activeWorkflowGraph ? normalizeWorkflowGraph(partial.activeWorkflowGraph) : undefined)
        : current.activeWorkflowGraph,
      savedCustomNodes: partial.savedCustomNodes ? loadCustomNodes(partial.savedCustomNodes.map(normalizeWorkflowNode)) : current.savedCustomNodes,
      savedWorkflowGraphs: partial.savedWorkflowGraphs
        ? loadWorkflowLibrary(partial.savedWorkflowGraphs.map(normalizeWorkflowGraph))
        : current.savedWorkflowGraphs,
    };

    const models = [...BUILTIN_MODELS, ...merged.customModels];
    if (merged.modelLibrary) merged.modelLibrary = validateLibrary(merged.modelLibrary, models);
    merged.modelRoutes = validModelRoutes(models, merged.modelRoutes, merged.modelLibrary);
    merged.routingModelId = routingId(merged);
    this.db
      .prepare(
        `INSERT INTO kv_settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run('app_config', JSON.stringify(merged));

    return merged;
  }

  recordModelUse(id: string, purpose: string, success: boolean, elapsedMs: number, requests: number) {
    this.db.prepare(`INSERT INTO model_measurements VALUES (?, ?, 1, ?, ?, ?)
      ON CONFLICT(modelId,purpose) DO UPDATE SET attempts=attempts+1, successes=successes+excluded.successes,
      elapsedMs=elapsedMs+excluded.elapsedMs, requests=requests+excluded.requests`)
      .run(id, purpose, Number(success), elapsedMs, requests);
  }

  modelMeasurements(): ModelMeasurement[] {
    return this.db.prepare('SELECT * FROM model_measurements').all() as unknown as ModelMeasurement[];
  }

  getAllModels(): ModelSpec[] {
    const cfg = this.getConfig();
    return [...BUILTIN_MODELS, ...cfg.customModels];
  }

  resolveModelSpec(modelSpecId: string): ModelSpec {
    const all = this.getAllModels();
    const id = canonicalModelId(modelSpecId);
    const found = all.find((m) => m.id === id);
    if (found) return found;
    if (id.startsWith('service:')) throw new Error('模型已移除，请在工作流中重新选择模型。');
    return {
      id: modelSpecId,
      displayName: modelSpecId,
      vendor: 'custom',
      familyBadge: 'Custom Model',
      cliModelId: modelSpecId,
      apiModelId: modelSpecId,
      preferredCliDriver: 'codex_cli',
      preferredApiProtocol: 'openai_compatible',
      defaultThinking: 'high',
      description: '自定义模型标识符',
    };
  }

  private normalizeRun(raw: TaskRun): TaskRun {
    if (raw.finalAudit != null) raw.finalAudit = normalizeStoredFinalAudit(raw.finalAudit);
    if (raw.workflowRuntime?.finalAudits != null) {
      const entries = raw.workflowRuntime.finalAudits;
      raw.workflowRuntime.finalAudits = Array.isArray(entries) ? entries.flatMap(entry =>
        entry?.report && typeof entry.nodeId === 'string' && typeof entry.sha === 'string'
          ? [{ nodeId: entry.nodeId, sha: entry.sha, report: normalizeStoredFinalAudit(entry.report) }] : []) : [];
    }
    raw.roleBindings = normalizeRoleBindings(raw.roleBindings);
    for (const node of raw.workflowGraph?.nodes ?? []) node.config = normalizeModelBinding(node.config);
    raw.stageConfig = normalizeStageConfig(raw.stageConfig, raw.switches);
    return raw;
  }

  upsertRun(run: TaskRun): void {
    run.updatedAt = new Date().toISOString();
    run.stageConfig = normalizeStageConfig(run.stageConfig, run.switches);
    this.db
      .prepare(
        `INSERT INTO task_runs (id, created_at, updated_at, status, repo_path, instruction, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           updated_at = excluded.updated_at,
           status = excluded.status,
           payload_json = excluded.payload_json`,
      )
      .run(
        run.id,
        run.createdAt,
        run.updatedAt,
        run.status,
        run.repoPath,
        run.instruction,
        JSON.stringify(run),
      );
  }

  getRun(runId: string): TaskRun | null {
    const row = this.db
      .prepare('SELECT payload_json FROM task_runs WHERE id = ?')
      .get(runId) as { payload_json: string } | undefined;
    if (!row) return null;
    return this.normalizeRun(JSON.parse(row.payload_json) as TaskRun);
  }

  listRuns(limit = 50, statuses?: RunStatus[], before?: Pick<TaskRun, 'createdAt' | 'id'>): TaskRun[] {
    if (statuses?.length === 0) return [];
    const terms = statuses ? ['status IN (' + statuses.map(() => '?').join(', ') + ')'] : [];
    if (before) terms.push('(created_at, id) < (?, ?)');
    const where = terms.length ? 'WHERE ' + terms.join(' AND ') : '';
    const rows = this.db
      .prepare('SELECT payload_json FROM task_runs ' + where + ' ORDER BY created_at DESC, id DESC LIMIT ?')
      .all(...(statuses ?? []), ...(before ? [before.createdAt, before.id] : []), limit) as Array<{ payload_json: string }>;
    return rows.map((r) => this.normalizeRun(JSON.parse(r.payload_json) as TaskRun));
  }

  hasActiveSopRun(id: string, statuses: RunStatus[]): boolean {
    return !!this.db.prepare(`SELECT 1 FROM task_runs WHERE status IN (${statuses.map(() => '?').join(', ')})
      AND json_extract(payload_json, '$.matchedSopId') = ? LIMIT 1`).get(...statuses, id);
  }

  interruptedRunIds(statuses: RunStatus[]): string[] {
    const rows = this.db.prepare(`SELECT id FROM task_runs WHERE status IN (${statuses.map(() => '?').join(', ')})
      OR json_array_length(payload_json, '$.deliveryFailures') > 0`).all(...statuses) as { id: string }[];
    return rows.map(row => row.id);
  }

  listRepositoryPaths(): string[] {
    const rows = this.db.prepare('SELECT DISTINCT repo_path FROM task_runs').all() as { repo_path: string }[];
    return rows.map(row => row.repo_path);
  }

  deleteRun(runId: string): void {
    this.db.prepare('DELETE FROM telemetry_events WHERE run_id = ?').run(runId);
    this.db.prepare('DELETE FROM task_runs WHERE id = ?').run(runId);
  }

  appendEvent(evt: TelemetryEvent): TelemetryEvent {
    const info = this.db
      .prepare(
        `INSERT INTO telemetry_events (run_id, timestamp, slot_id, model_name, kind, title, content)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        evt.runId,
        evt.timestamp,
        evt.slotId ?? null,
        evt.modelName ?? null,
        evt.kind,
        evt.title,
        evt.content,
      );
    return {
      ...evt,
      id: Number(info.lastInsertRowid),
    };
  }

  listEvents(runId: string, limit = 500): TelemetryEvent[] {
    const rows = this.db
      .prepare(
        `SELECT id, run_id as runId, timestamp, slot_id as slotId, model_name as modelName, kind, title, content
         FROM telemetry_events
         WHERE run_id = ?
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(runId, limit) as unknown as TelemetryEvent[];
    return rows.reverse();
  }

  private normalizeSop(raw: Partial<SopPlaybook>): SopPlaybook {
    const now = new Date().toISOString();
    return {
      id: raw.id || `sop-${Date.now().toString(36)}`,
      projectKey: raw.projectKey,
      version: typeof raw.version === 'number' && raw.version >= 1 ? raw.version : 1,
      evolutionStage: raw.evolutionStage || (raw.authorizedForDeepseek ? 'captured' : 'candidate'),
      name: raw.name || '未命名 SOP',
      fingerprint: raw.fingerprint || 'general:unknown',
      skeleton: raw.skeleton,
      keywords: Array.isArray(raw.keywords) ? raw.keywords : [],
      description: raw.description || '',
      authorizedForDeepseek: Boolean(raw.authorizedForDeepseek),
      occurrenceCount: typeof raw.occurrenceCount === 'number' ? raw.occurrenceCount : 1,
      ignoredByUser: Boolean(raw.ignoredByUser),
      slots: Array.isArray(raw.slots) ? raw.slots : [],
      steps: Array.isArray(raw.steps) ? raw.steps : [],
      pitfallsAndGuards: Array.isArray(raw.pitfallsAndGuards) ? raw.pitfallsAndGuards : [],
      stats: {
        successCount: raw.stats?.successCount ?? 0,
        failCount: raw.stats?.failCount ?? 0,
        savedFlagshipCalls: raw.stats?.savedFlagshipCalls ?? 0,
      },
      recentTraces: Array.isArray(raw.recentTraces) ? raw.recentTraces.slice(-5) : [],
      schedule: raw.schedule
        ? {
            enabled: Boolean(raw.schedule.enabled),
            intervalMinutes: Math.max(1, Number(raw.schedule.intervalMinutes || 60)),
            defaultInstruction: raw.schedule.defaultInstruction || '',
            targetRepoPath: raw.schedule.targetRepoPath,
            lastTriggeredAt: raw.schedule.lastTriggeredAt,
            nextTriggerAt: raw.schedule.nextTriggerAt,
          }
        : undefined,
      createdAt: raw.createdAt || now,
      updatedAt: raw.updatedAt || now,
      sourceRunId: raw.sourceRunId,
    };
  }

  listNodeSkills(): Array<{ id: string; name: string; markdown: string }> {
    return this.db.prepare('SELECT id, name, markdown FROM node_skills ORDER BY rowid DESC').all() as
      Array<{ id: string; name: string; markdown: string }>;
  }

  getNodeSkill(id: string) {
    return this.db.prepare('SELECT name, markdown FROM node_skills WHERE id = ?').get(id) as
      { name: string; markdown: string } | undefined;
  }

  addNodeSkill(name: string, markdown: string) {
    const existing = this.db.prepare('SELECT id FROM node_skills WHERE markdown = ?').get(markdown);
    if (existing) return String(existing.id);
    const id = 'md-' + crypto.randomUUID();
    this.db.prepare('INSERT INTO node_skills (id, name, markdown) VALUES (?, ?, ?)').run(id, name, markdown);
    return id;
  }

  addSkillPackage(digest: string, payload: string) {
    const id = 'pkg-' + crypto.randomUUID();
    this.db.prepare('INSERT OR IGNORE INTO skill_packages (id,digest,payload) VALUES (?,?,?)').run(id,digest,payload);
    return String(this.db.prepare('SELECT id FROM skill_packages WHERE digest=?').get(digest)!.id);
  }

  skillPackages(id?: string) {
    const rows = id === undefined ? this.db.prepare('SELECT * FROM skill_packages ORDER BY rowid DESC').all()
      : this.db.prepare('SELECT * FROM skill_packages WHERE id=?').all(id);
    return rows as { id: string; digest: string; payload: string }[];
  }

  importResources<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  deleteNodeSkill(id: string) {
    this.db.prepare('DELETE FROM skill_packages WHERE id = ?').run(id);
    this.db.prepare('DELETE FROM node_skills WHERE id = ?').run(id);
  }

  listSopPlaybooks(): SopPlaybook[] {
    const rows = this.db
      .prepare('SELECT payload_json FROM sop_playbooks ORDER BY updated_at DESC')
      .all() as Array<{ payload_json: string }>;
    return rows.map((r) => this.normalizeSop(JSON.parse(r.payload_json) as Partial<SopPlaybook>));
  }

  getSopPlaybook(id: string): SopPlaybook | null {
    const row = this.db
      .prepare('SELECT payload_json FROM sop_playbooks WHERE id = ?')
      .get(id) as { payload_json: string } | undefined;
    if (!row) return null;
    return this.normalizeSop(JSON.parse(row.payload_json) as Partial<SopPlaybook>);
  }

  findSopByFingerprint(fingerprint: string): SopPlaybook | null {
    const row = this.db
      .prepare('SELECT payload_json FROM sop_playbooks WHERE fingerprint = ? ORDER BY updated_at DESC LIMIT 1')
      .get(fingerprint) as { payload_json: string } | undefined;
    if (!row) return null;
    return this.normalizeSop(JSON.parse(row.payload_json) as Partial<SopPlaybook>);
  }

  upsertSopPlaybook(sop: SopPlaybook): SopPlaybook {
    const updated = this.normalizeSop({
      ...sop,
      recentTraces: (sop.recentTraces || []).slice(-5),
      updatedAt: new Date().toISOString(),
    });
    this.db
      .prepare(
        `INSERT INTO sop_playbooks (id, fingerprint, updated_at, payload_json)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           fingerprint = excluded.fingerprint,
           updated_at = excluded.updated_at,
           payload_json = excluded.payload_json`,
      )
      .run(updated.id, updated.fingerprint, updated.updatedAt, JSON.stringify(updated));
    return updated;
  }

  deleteSopPlaybook(id: string): void {
    this.db.prepare('DELETE FROM sop_playbooks WHERE id = ?').run(id);
  }

  getRepoMemory(repoPath: string): RepoMemoryRule[] {
    const key = this.normalizeRepoKey(repoPath);
    const row = this.db
      .prepare('SELECT rules_json FROM repo_memories WHERE repo_path = ?')
      .get(key) as { rules_json: string } | undefined;
    if (!row) return [];
    try {
      const parsed = JSON.parse(row.rules_json);
      return Array.isArray(parsed) ? (parsed as RepoMemoryRule[]) : [];
    } catch {
      return [];
    }
  }

  addRepoMemoryRule(
    repoPath: string,
    content: string,
    source: 'manual' | 'audit_promoted' = 'manual',
  ): RepoMemoryRule[] {
    const trimmed = (content || '').trim();
    const existing = this.getRepoMemory(repoPath);
    if (!trimmed) return existing;

    // Avoid exact duplicates
    if (existing.some((r) => r.content.trim() === trimmed)) {
      return existing;
    }

    const next: RepoMemoryRule[] = [
      ...existing,
      {
        id: `mem-${crypto.randomUUID().slice(0, 8)}`,
        content: trimmed,
        source,
        createdAt: new Date().toISOString(),
      },
    ];
    this.saveRepoMemory(repoPath, next);
    return next;
  }

  removeRepoMemoryRule(repoPath: string, ruleId: string): RepoMemoryRule[] {
    const existing = this.getRepoMemory(repoPath);
    const next = existing.filter((r) => r.id !== ruleId);
    this.saveRepoMemory(repoPath, next);
    return next;
  }

  private saveRepoMemory(repoPath: string, rules: RepoMemoryRule[]): void {
    const key = this.normalizeRepoKey(repoPath);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO repo_memories (repo_path, updated_at, rules_json)
         VALUES (?, ?, ?)
         ON CONFLICT(repo_path) DO UPDATE SET
           updated_at = excluded.updated_at,
           rules_json = excluded.rules_json`,
      )
      .run(key, now, JSON.stringify(rules));
  }

  close(): void {
    this.db.close();
  }
}
