import type { HubDatabase } from './db.ts';
import type { ControlPlaneOrchestrator } from './orchestrator.ts';
import fs from 'node:fs';
import type { RunStatus, SopLibraryEdit, SopPlaybook } from './types.ts';
import { sopProjectKey } from './sopEngine.ts';

export function scheduleRepoPath(db: HubDatabase, sop: SopPlaybook): string {
  const configured = sop.schedule?.targetRepoPath?.trim();
  if (!sop.projectKey) return configured || '';
  const original = !configured && sop.sourceRunId ? db.getRun(sop.sourceRunId)?.repoPath : undefined;
  const repo = configured || (original && sopProjectKey(original) === sop.projectKey ? original
    : db.listRepositoryPaths().find(value => value && sopProjectKey(value) === sop.projectKey));
  if (!repo || sopProjectKey(repo) !== sop.projectKey || !fs.statSync(repo, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('此 SOP 仅适用于提炼它的项目，请填写有效的原项目仓库路径。');
  }
  return repo;
}

// A modal can outlive one or more scheduler ticks. Apply only its intended
// edit to the latest row and never copy counters, timestamps or traces back.
export function saveLibrarySop(db: HubDatabase, edit: SopLibraryEdit, now = new Date()) {
  const { sop } = edit;
  const current = db.getSopPlaybook(sop.id);
  if (edit.kind === 'create') {
    if (current) throw new Error('此 SOP 已存在，请刷新后重试。');
    return db.upsertSopPlaybook(sop);
  }
  if (!current) throw new Error('此 SOP 已删除，请重新打开技能库。');
  const definition = (item: SopPlaybook) => JSON.stringify([item.projectKey, item.version, item.name, item.steps, item.pitfallsAndGuards]);
  if ((edit.kind !== 'authorization' || edit.enabled) && definition(current) !== definition(sop))
    throw new Error('此 SOP 已变更，请核对最新步骤后重试。');

  if (edit.kind === 'authorization') {
    current.authorizedForDeepseek = edit.enabled;
    current.ignoredByUser = false;
    if (edit.enabled && current.evolutionStage === 'candidate') current.evolutionStage = 'captured';
  } else if (edit.kind === 'schedule') {
    const fields = (value?: SopPlaybook['schedule']) => value && JSON.stringify([
      value.enabled, value.intervalMinutes, value.defaultInstruction, value.targetRepoPath,
    ]);
    const previous = current.schedule;
    if (fields(previous) !== fields(sop.schedule)) throw new Error('定时配置已变更，请核对最新设置后重试。');
    const { enabled, intervalMinutes, defaultInstruction, targetRepoPath } = edit.schedule;
    if (!Number.isSafeInteger(intervalMinutes) || intervalMinutes < 1 || (enabled && !defaultInstruction.trim()))
      throw new Error('请核对触发周期和定时指令。');
    const next = { enabled, intervalMinutes, defaultInstruction, targetRepoPath };
    if (fields(previous) !== fields(next)) {
      current.schedule = { ...next, lastTriggeredAt: previous?.lastTriggeredAt,
        nextTriggerAt: enabled ? new Date(now.getTime() + intervalMinutes * 60_000).toISOString() : undefined };
    }
  } else throw new Error('无法识别的 SOP 操作。');
  if (current.schedule?.enabled && current.authorizedForDeepseek && !current.ignoredByUser)
    scheduleRepoPath(db, current);
  return db.upsertSopPlaybook(current);
}

const ACTIVE_RUN_STATUSES = new Set<RunStatus>([
  'queued',
  'planning',
  'executing_round',
  'cross_reviewing',
  'final_auditing',
  'waiting_plan_approval',
  'waiting_human_input',
  'waiting_human_arbitration',
]);

export class SopScheduler {
  private db: HubDatabase;
  private orchestrator: ControlPlaneOrchestrator;
  private pollIntervalMs: number;
  private timer: NodeJS.Timeout | null = null;
  private inFlightSopIds = new Set<string>();

  constructor(opts: {
    db: HubDatabase;
    orchestrator: ControlPlaneOrchestrator;
    pollIntervalMs?: number;
  }) {
    this.db = opts.db;
    this.orchestrator = opts.orchestrator;
    this.pollIntervalMs = Math.max(5_000, opts.pollIntervalMs ?? 30_000);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tickNow();
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Checks all enabled SOP schedules, prevents overlapping executions of the same SOP,
   * dispatches due SOPs via orchestrator.createAndStartRun, and persists timestamps.
   */
  async tickNow(now = new Date()): Promise<string[]> {
    const triggeredRunIds: string[] = [];
    const sops = this.db.listSopPlaybooks();

    for (const { id } of sops) {
      const sop = this.db.getSopPlaybook(id);
      if (!sop) continue;
      const sched = sop.schedule;
      if (!sched || !sched.enabled || !sop.authorizedForDeepseek || sop.ignoredByUser) continue;
      const instruction = (sched.defaultInstruction || '').trim();
      const intervalMinutes = Math.max(1, Number(sched.intervalMinutes || 0));
      if (!instruction || !Number.isFinite(intervalMinutes)) continue;

      const isDue =
        !sched.nextTriggerAt ||
        Number.isNaN(new Date(sched.nextTriggerAt).getTime()) ||
        new Date(sched.nextTriggerAt).getTime() <= now.getTime();
      if (!isDue) continue;

      if (this.inFlightSopIds.has(sop.id)) continue;
      // A paused or failed high-risk run may still own an external operation,
      // including runs from versions that did not store receipts.
      const active = [...ACTIVE_RUN_STATUSES];
      if (sop.steps.some(step => step.isDestructive)) active.push('paused', 'failed');
      if (this.db.hasActiveSopRun(sop.id, active)) continue;

      this.inFlightSopIds.add(sop.id);
      try {
        const lastTriggeredAt = now.toISOString();
        const nextTriggerAt = new Date(now.getTime() + intervalMinutes * 60_000).toISOString();

        const cfg = this.db.getConfig();
        const run = await this.orchestrator.createAndStartRun({
          instruction,
          repoPath: scheduleRepoPath(this.db, sop),
          topology: cfg.defaultTopology,
          roleBindings: cfg.defaultRoleBindings,
          switches: cfg.defaultSwitches,
          explicitSopId: sop.id,
          rememberDefaults: false,
        });
        triggeredRunIds.push(run.id);
        // Dispatch can overlap an edit or deletion. Never restore the old record.
        const current = this.db.getSopPlaybook(sop.id);
        if (current && JSON.stringify(current.schedule) === JSON.stringify(sched)) {
          this.db.upsertSopPlaybook({
            ...current,
            schedule: { ...sched, intervalMinutes, lastTriggeredAt, nextTriggerAt },
          });
        }
      } catch {
        // Preserve the due time after a failed dispatch and keep checking the other schedules.
      } finally {
        this.inFlightSopIds.delete(sop.id);
      }
    }

    return triggeredRunIds;
  }
}
