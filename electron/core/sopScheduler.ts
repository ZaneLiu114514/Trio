import type { HubDatabase } from './db.ts';
import type { ControlPlaneOrchestrator } from './orchestrator.ts';
import type { RunStatus } from './types.ts';

const ACTIVE_RUN_STATUSES = new Set<RunStatus>([
  'queued',
  'planning',
  'executing_round',
  'cross_reviewing',
  'final_auditing',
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
    const recentRuns = this.db.listRuns(50);

    for (const sop of sops) {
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
      const alreadyRunning = recentRuns.some(
        (r) => r.matchedSopId === sop.id && ACTIVE_RUN_STATUSES.has(r.status),
      );
      if (alreadyRunning) continue;

      this.inFlightSopIds.add(sop.id);
      try {
        const lastTriggeredAt = now.toISOString();
        const nextTriggerAt = new Date(now.getTime() + intervalMinutes * 60_000).toISOString();

        this.db.upsertSopPlaybook({
          ...sop,
          schedule: {
            ...sched,
            intervalMinutes,
            lastTriggeredAt,
            nextTriggerAt,
          },
        });

        const cfg = this.db.getConfig();
        const run = await this.orchestrator.createAndStartRun({
          instruction,
          repoPath: sched.targetRepoPath || '',
          topology: cfg.defaultTopology,
          roleBindings: cfg.defaultRoleBindings,
          switches: cfg.defaultSwitches,
          explicitSopId: sop.id,
        });
        triggeredRunIds.push(run.id);
      } catch {
        // Swallow individual schedule dispatch failure so other SOP schedules still tick
      } finally {
        this.inFlightSopIds.delete(sop.id);
      }
    }

    return triggeredRunIds;
  }
}
