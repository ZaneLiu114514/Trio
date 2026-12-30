import type {
  ChannelMode,
  DualCrossReviewResult,
  SingleReviewerReport,
  FindingSeverity,
  ReviewFinding,
  RoleSlotId,
  RunStatus,
  TelemetryEvent,
} from '../types/ipc';

export function isVisibleTimelineEvent(event: Pick<TelemetryEvent, 'kind' | 'title' | 'content'>): boolean {
  if (event.kind !== 'tool_call') return true;
  const content = event.content.trim();
  const inline = /^read_?file\s*(?:[:：]\s*([\s\S]*))?$/i.exec(content);
  if (!inline && !/(?:^|[:：]\s*)read_?file\s*[:：]?$/i.test(event.title.trim())) return true;
  const detail = inline ? inline[1]?.trim() : content;
  return Boolean(detail && !/^(?:\{\s*\}|\[\s*\]|null|undefined|""|\{\s*"path"\s*:\s*"\s*"\s*\})$/i.test(detail));
}

export const CHANNEL_LABELS: Record<ChannelMode, string> = {
  model: '按模型',
  cli_sdk: '按模型',
  api_harness: '按模型',
  dry_run_sim: '演练',
};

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

export const SLOT_SHORT_LABELS: Record<
  RoleSlotId,
  { code: string; name: string; role: string }
> = {
  planner: { code: 'S1', name: 'Carbon', role: '架构规划' },
  auto_chore: { code: 'TOOL', name: 'DeepSeek', role: '按需自动化工具' },
  executor_lead: { code: 'S2A', name: 'Neon', role: '主执行 / 指挥官' },
  backend_builder: { code: 'S2B', name: 'Astra', role: '后端 / 全量施工' },
  reviewer_claude: { code: 'S1B/3C', name: 'Claude', role: '工程与安全盲审' },
  reviewer_arch: { code: 'S3A', name: 'Carbon', role: '架构盲审' },
  auditor_algo_core: { code: 'S3B/4', name: 'Astra', role: '核心与算法审计' },
};

export const REVIEWER_BADGES: Record<ReviewFinding['reviewer'], { name: string; color: string }> = {
  carbon_arch: { name: 'Carbon · Gemini', color: 'border-violet-400/25 bg-violet-400/10 text-violet-200' },
  astra_algo: { name: 'Astra · GPT', color: 'border-amber-400/25 bg-amber-400/10 text-amber-200' },
  claude_eng: { name: 'Claude', color: 'border-orange-400/25 bg-orange-400/10 text-orange-200' },
};

export const REVIEWER_BY_SLOT: Record<SingleReviewerReport['reviewerRole'], ReviewFinding['reviewer']> = {
  reviewer_arch: 'carbon_arch',
  auditor_algo_core: 'astra_algo',
  reviewer_claude: 'claude_eng',
};

export function activeReviewReports(review: DualCrossReviewResult): SingleReviewerReport[] {
  return (review.workflowReports ?? [review.carbonReport, review.astraReport, review.claudeReport]).filter(
    (report): report is SingleReviewerReport => Boolean(report && !report.skipped &&
      report.summary !== '（本会话已按配置跳过该评审环节）'),
  );
}

export function runStatusMeta(run: { status: RunStatus; mergedCommitSha?: string }) {
  const meta = RUN_STATUS_META[run.status] || RUN_STATUS_META.queued;
  return run.status === 'completed_merged' && !run.mergedCommitSha ? { ...meta, label: '已完成' } : meta;
}

export const RUN_STATUS_META: Record<
  RunStatus,
  { label: string; dot: string; pulse?: boolean }
> = {
  queued: { label: '排队中', dot: 'bg-zinc-500' },
  planning: { label: '方案规划中', dot: 'bg-sky-400', pulse: true },
  waiting_plan_approval: { label: '待方案确认', dot: 'bg-amber-400' },
  waiting_human_input: { label: '待人工输入', dot: 'bg-amber-400' },
  executing_round: { label: '编码执行中', dot: 'bg-sky-400', pulse: true },
  cross_reviewing: { label: '交叉盲审中', dot: 'bg-sky-400', pulse: true },
  waiting_human_arbitration: { label: '待人工裁决', dot: 'bg-amber-400' },
  final_auditing: { label: '终局审计中', dot: 'bg-sky-400', pulse: true },
  ready_to_merge: { label: '待合并主分支', dot: 'bg-emerald-400' },
  completed_merged: { label: '已合并', dot: 'bg-emerald-400' },
  reverted: { label: '已撤销合并', dot: 'bg-amber-400' },
  paused: { label: '已暂停', dot: 'bg-zinc-500' },
  failed: { label: '执行中断', dot: 'bg-rose-400' },
  cancelled: { label: '已取消', dot: 'bg-zinc-600' },
};

export const SEVERITY_META: Record<FindingSeverity, { label: string; cls: string }> = {
  blocker: {
    label: 'BLOCKER',
    cls: 'text-rose-300 bg-rose-500/10 border-rose-500/30',
  },
  major: {
    label: 'MAJOR',
    cls: 'text-amber-300 bg-amber-500/10 border-amber-500/30',
  },
  minor: {
    label: 'MINOR',
    cls: 'text-sky-300 bg-sky-500/10 border-sky-500/25',
  },
  nit: {
    label: 'NIT',
    cls: 'text-zinc-400 bg-white/[0.04] border-white/[0.08]',
  },
};

export const CATEGORY_LABEL: Record<ReviewFinding['category'], string> = {
  architecture: '架构一致性',
  contract_mismatch: '契约不匹配',
  algorithm_complexity: '算法复杂度',
  edge_case: '边界退化',
  concurrency_safety: '并发安全',
  security: '安全风险',
  correctness: '核心正确性',
};

export type InspectorTab = 'diff' | 'audit' | 'plan' | 'nodes';

export function getRepoBasename(repoPath: string): string {
  if (!repoPath) return '';
  return repoPath.split(/[/\\]/).filter(Boolean).pop() || repoPath;
}
