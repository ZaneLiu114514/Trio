import { useDelivery } from './useDelivery';
import { finalAuditRows } from '../../electron/core/workflowCatalog.ts';
import { PlanConsensusDetails } from './PlanConsensusDetails';
import { RunBudgetControl } from './RunBudgetControl';
import type { WorkflowGraph, WorkflowNodeRunState } from '../../electron/core/workflowGraph.ts';
import { SandboxOpenMenu } from './SandboxOpenMenu';
import React, { useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  Check,
  CheckCircle2,
  GitPullRequest,
  History,
  Loader2,
  RotateCcw,
  Smartphone,
  Terminal,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import {
  activeReviewReports,
  CHANNEL_LABELS,
  REVIEWER_BADGES,
  REVIEWER_BY_SLOT,
  CATEGORY_LABEL,
  InspectorTab,
  SEVERITY_META,
  SLOT_SHORT_LABELS,
} from '../constants/ui';
import type {
  DualCrossReviewResult,
  ReviewFinding,
  TaskRun,
} from '../types/ipc';

interface InspectorDrawerProps {
  activeTab: InspectorTab;
  run: TaskRun | null;
  repoPath: string;
  graph: WorkflowGraph;
  maxAgentCallsPerRun: number;
  onChangeTab: (tab: InspectorTab) => void;
  onClose: () => void;
  onOpenMemory: () => void;
  onOpenGraphSplit: () => void;
  onOpenGraphEditor: () => void;
  onBudgetChange: (value: number) => void;
  onRerunCheckpoint: (stageKey: string) => void;
}

const TABS: Array<{ id: InspectorTab; label: string }> = [
  { id: 'diff', label: 'Diff' },
  { id: 'audit', label: '交叉审计' },
  { id: 'plan', label: '架构契约' },
  { id: 'nodes', label: '工作流与检查点' },
];

const nodeStatusLabels: Record<WorkflowNodeRunState['status'], string> = {
  pending: '待运行', running: '运行中', passed: '已通过', failed: '有阻断项',
  skipped: '未执行验证', waived: '人工豁免',
  bypassed: '已旁路', waiting: '待确认', reworking: '返工中',
};

function unquoteGitPath(value: string) {
  if (!value.startsWith('"')) return value;
  try { return JSON.parse(value) as string; } catch { return ''; }
}

// An unquoted path can itself contain " b/". Only renames/copies have
// different source and destination names; Git supplies their path separately.
function diffSectionPath(section: string): string {
  const moved = section.match(/^(?:rename|copy) to (.+)$/m);
  if (moved) return unquoteGitPath(moved[1]);
  const header = section.split(/\r?\n/, 1)[0].replace(/^diff --git /, '');
  const middle = (header.length - 1) / 2;
  if (Number.isInteger(middle) && header[middle] === ' ') {
    const left = unquoteGitPath(header.slice(0, middle));
    const right = unquoteGitPath(header.slice(middle + 1));
    if (left === right) return right; // Older snapshots without prefixes.
    if (left.startsWith('a/') && right === 'b/' + left.slice(2)) return right.slice(2);
  }
  return '';
}

function diffSections(patch: string) {
  return patch.split(/\r?\n(?=diff --git )/).filter(section => section.startsWith('diff --git '));
}

function diffFileNames(patch: string): string[] {
  return [...new Set(diffSections(patch).map(diffSectionPath).filter(Boolean))];
}

const UnifiedDiffViewer: React.FC<{ patch: string; filterFile: string | null }> = ({
  patch,
  filterFile,
}) => {
  const lines = useMemo(() => {
    if (!filterFile) return (patch || '').split(/\r?\n/);
    return diffSections(patch).filter(section => diffSectionPath(section) === filterFile)
      .flatMap(section => section.split(/\r?\n/));
  }, [patch, filterFile]);

  if (!patch.trim()) {
    return (
      <div className="py-12 text-center text-[12px] text-zinc-500">暂无 Unified Diff 补丁内容</div>
    );
  }

  return (
    <div className="font-mono-code text-[11px] leading-[1.45] overflow-x-auto select-text">
      {lines.map((line, idx) => {
        let rowCls = 'text-zinc-400';
        if (line.startsWith('diff --git ')) {
          rowCls = 'bg-white/[0.05] text-zinc-100 font-semibold border-y border-white/[0.06] py-1';
        } else if (line.startsWith('+++') || line.startsWith('---')) {
          rowCls = 'bg-white/[0.02] text-zinc-500';
        } else if (line.startsWith('@@')) {
          rowCls = 'bg-sky-500/[0.08] text-sky-300';
        } else if (line.startsWith('+')) {
          rowCls = 'bg-emerald-500/[0.1] text-emerald-200';
        } else if (line.startsWith('-')) {
          rowCls = 'bg-rose-500/[0.1] text-rose-200';
        }
        return (
          <div key={idx} className={`flex px-2.5 whitespace-pre ${rowCls}`}>
            <span className="w-8 shrink-0 text-right pr-3 text-zinc-600 select-none">
              {idx + 1}
            </span>
            <span>{line || ' '}</span>
          </div>
        );
      })}
    </div>
  );
};

const FindingRow: React.FC<{ f: ReviewFinding; repoPath?: string; modelName: string }> = ({ f, repoPath, modelName }) => {
  const [promoted, setPromoted] = useState(false);
  const [promoting, setPromoting] = useState(false);
  const sev = SEVERITY_META[f.severity] || SEVERITY_META.minor;
  const reviewer = REVIEWER_BADGES[f.reviewer];

  const handlePromote = async () => {
    if (!repoPath || promoting || promoted || !window.aiHub?.addRepoMemory) return;
    setPromoting(true);
    try {
      await window.aiHub.addRepoMemory(
        repoPath,
        `${f.title}：${f.suggestedFix || f.detail}`,
        'audit_promoted',
      );
      setPromoted(true);
    } finally {
      setPromoting(false);
    }
  };

  return (
    <div className="p-2.5 rounded-xl bg-[#0c0c0e] border border-white/[0.06] space-y-1.5">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-1.5">
          <span className={`px-1.5 py-0.5 rounded text-[10px] font-semibold border ${sev.cls}`}>
            {sev.label}
          </span>
          {reviewer && (
            <span className={`px-1.5 py-0.5 rounded border text-[10px] ${reviewer.color}`}>{modelName || reviewer.name}</span>
          )}
          <span className="text-[10.5px] text-zinc-500">
            {CATEGORY_LABEL[f.category] || f.category}
          </span>
        </div>
        <span className="text-[10.5px] font-mono-code text-zinc-400 truncate max-w-[200px]">
          {f.file}
          {f.lineHint ? `:${f.lineHint}` : ''}
        </span>
      </div>
      <div className="text-[12px] font-medium text-zinc-200">{f.title}</div>
      {f.detail && <p className="text-[11.5px] text-zinc-400 leading-relaxed">{f.detail}</p>}
      {f.suggestedFix && (
        <div className="text-[11px] px-2.5 py-1.5 rounded-lg bg-white/[0.03] border border-white/[0.06] text-zinc-300">
          <span className="text-zinc-500">建议：</span>
          {f.suggestedFix}
        </div>
      )}
      {repoPath && (
        <div className="pt-0.5 flex items-center justify-end">
          {promoted ? (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-500/10 border border-emerald-500/25 text-[10.5px] text-emerald-300">
              <Check className="w-3 h-3" />
              已沉淀
            </span>
          ) : (
            <button
              type="button"
              disabled={promoting}
              onClick={() => void handlePromote()}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10.5px] bg-white/[0.04] hover:bg-white/[0.09] disabled:opacity-40 border border-white/[0.07] text-zinc-400 hover:text-zinc-100 transition-colors"
            >
              📌 {promoting ? '沉淀中...' : '沉淀为项目红线'}
            </button>
          )}
        </div>
      )}
    </div>
  );
};

export const InspectorDrawer: React.FC<InspectorDrawerProps> = ({
  activeTab,
  run,
  repoPath,
  graph,
  maxAgentCallsPerRun,
  onChangeTab,
  onClose,
  onOpenMemory,
  onOpenGraphSplit,
  onOpenGraphEditor,
  onBudgetChange,
  onRerunCheckpoint,
}) => {
  const [selectedRoundIdx, setSelectedRoundIdx] = useState(0);
  const [selectedAttemptIdx, setSelectedAttemptIdx] = useState(-1);
  const [diffMode, setDiffMode] = useState<'round' | 'full'>('round');
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [discarding, setDiscarding] = useState(false);
  const [discardError, setDiscardError] = useState('');
  const { busy, deliver, deliveryBanner } = useDelivery(run);

  useEffect(() => {
    setSelectedFile(null);
    setDiscardError('');
    setDiffMode(run?.finalDiffSha ? 'full' : 'round');
    setSelectedRoundIdx(0);
    setSelectedAttemptIdx(-1);
  }, [run?.id, run?.finalDiffSha]);

  const rounds = run?.rounds || [];
  const safeRoundIdx = Math.min(selectedRoundIdx, Math.max(0, rounds.length - 1));
  const activeRound = rounds[safeRoundIdx];
  const reviews = activeRound?.crossReviews || [];
  const effectiveAttemptIdx =
    selectedAttemptIdx >= 0 && selectedAttemptIdx < reviews.length
      ? selectedAttemptIdx
      : reviews.length - 1;
  const activeReview: DualCrossReviewResult | undefined =
    effectiveAttemptIdx >= 0 ? reviews[effectiveAttemptIdx] : undefined;

  const reviewReports = activeReview ? activeReviewReports(activeReview) : [];

  const showFull = diffMode === 'full' || !activeRound;
  const missingRoundDiff = !showFull && !activeReview && activeRound?.diffPreview == null;
  const showRoundPreview = selectedAttemptIdx < 0 && activeRound?.diffPreview != null;
  const displayedDiff = showFull
    ? run?.finalDiffPatch ?? ''
    : showRoundPreview ? activeRound?.diffPreview ?? '' : activeReview?.diffPatch ?? '';
  const displayedFiles = showFull
    ? run?.finalChangedFiles ?? diffFileNames(displayedDiff)
    : showRoundPreview ? activeRound?.changedFiles ?? diffFileNames(displayedDiff) : activeReview?.changedFiles ?? [];
  const activeFile = selectedFile && displayedFiles.includes(selectedFile) ? selectedFile : null;
  const displayedSha = showFull ? run?.finalDiffSha ?? run?.deliveryEvidence?.sha
    : showRoundPreview && safeRoundIdx === (run?.currentRoundIndex ?? -1)
      ? run?.workflowRuntime?.intermediateSha : undefined;
  const canDiscard = Boolean(displayedSha && run?.worktreePath && run.baselineSha && !['completed_merged', 'reverted'].includes(run.status)
    && !['queued', 'planning', 'executing_round', 'cross_reviewing', 'final_auditing'].includes(run.status));

  const discardFile = async () => {
    if (!run || !activeFile || !canDiscard || !displayedSha || discarding) return;
    setDiscarding(true);
    setDiscardError('');
    try {
      await window.aiHub.discardRunFile(run.id, activeFile, displayedSha);
      setDiffMode('full');
      setSelectedFile(null);
    } catch (error) {
      setDiscardError(error instanceof Error ? error.message : String(error));
    } finally {
      setDiscarding(false);
    }
  };

  const hasDiffOrAudit = Boolean(
    run && (run.finalDiffPatch || run.finalAudit || activeReview?.diffPatch || reviews.length > 0),
  );

  return (
    <aside className="w-[500px] shrink-0 h-full bg-[#0e0e11] border-l border-white/[0.07] flex flex-col overflow-hidden">
      {/* Drawer Header & Tabs */}
      <div className="px-3 pt-2.5 pb-2 border-b border-white/[0.06] flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-0.5">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => onChangeTab(t.id)}
              className={`px-2.5 py-1 rounded-lg text-[12px] font-medium transition-colors ${
                activeTab === t.id
                  ? 'bg-white/[0.09] text-zinc-100'
                  : 'text-zinc-500 hover:text-zinc-200 hover:bg-white/[0.04]'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1">
          {run?.worktreePath && <SandboxOpenMenu key={run.id} targetPath={run.worktreePath} compact />}
        <button
          type="button"
          onClick={onClose}
          title="关闭详情面板"
          className="p-1 rounded-md text-zinc-500 hover:text-zinc-200 hover:bg-white/[0.06]"
        >
          <X className="w-3.5 h-3.5" />
        </button>
        </div>
      </div>

      {/* Round / Attempt Strip for Diff & Audit */}
      {(activeTab === 'diff' || activeTab === 'audit') && run && rounds.length > 0 && (
        <div className="px-3 py-2 border-b border-white/[0.06] flex items-center justify-between gap-2 flex-wrap shrink-0 bg-[#0c0c0f]">
          <div className="flex items-center gap-1 flex-wrap">
            {rounds.map((r, idx) => (
              <button
                key={r.roundIndex}
                type="button"
                onClick={() => {
                  setSelectedRoundIdx(idx);
                  if (activeTab === 'diff') setDiffMode('round');
                  setSelectedAttemptIdx(-1);
                  setSelectedFile(null);
                }}
                className={`px-2 py-0.5 rounded-md text-[11px] font-medium transition-colors ${
                  safeRoundIdx === idx
                    ? 'bg-white/[0.1] text-zinc-100'
                    : 'text-zinc-500 hover:text-zinc-200 hover:bg-white/[0.04]'
                }`}
              >
                R{r.roundIndex}
              </button>
            ))}

            {reviews.length > 0 && (
              <div className="flex items-center gap-1 pl-1.5 ml-1 border-l border-white/[0.07]">
                {reviews.map((rev, idx) => (
                  <button
                    key={rev.attempt}
                    type="button"
                    onClick={() => {
                      setSelectedAttemptIdx(idx);
                      setDiffMode('round');
                      setSelectedFile(null);
                    }}
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] transition-colors ${
                      effectiveAttemptIdx === idx && diffMode === 'round'
                        ? 'bg-white/[0.1] text-zinc-100'
                        : 'text-zinc-500 hover:text-zinc-200'
                    }`}
                  >
                    {rev.gatePassed ? (
                      <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                    ) : (
                      <XCircle className="w-3 h-3 text-rose-400" />
                    )}
                    #{rev.attempt}{rev.waived && ' · 人工放行'}
                  </button>
                ))}
              </div>
            )}
          </div>

          {activeTab === 'diff' && run.finalDiffPatch != null && (
            <div className="inline-flex items-center p-0.5 rounded-md bg-white/[0.04] text-[10.5px]">
              <button
                type="button"
                onClick={() => {
                  setSelectedAttemptIdx(-1);
                  setDiffMode('round');
                }}
                className={`px-2 py-0.5 rounded ${
                  diffMode === 'round' ? 'bg-white/[0.12] text-zinc-100' : 'text-zinc-500'
                }`}
              >
                本轮
              </button>
              <button
                type="button"
                onClick={() => setDiffMode('full')}
                className={`px-2 py-0.5 rounded ${
                  diffMode === 'full' ? 'bg-white/[0.12] text-zinc-100' : 'text-zinc-500'
                }`}
              >
                全量
              </button>
            </div>
          )}
        </div>
      )}

      {/* Tab Body */}
      <div className="flex-1 min-h-0 overflow-hidden flex flex-col">
        {/* TAB 1: DIFF */}
        {activeTab === 'diff' && (
          <div className="flex-1 min-h-0 flex flex-col">
            {displayedFiles.length > 0 && (
              <div className="px-3 py-2 border-b border-white/[0.06] flex items-center gap-1 flex-wrap shrink-0">
                <button
                  type="button"
                  onClick={() => setSelectedFile(null)}
                  className={`px-2 py-0.5 rounded text-[10.5px] font-mono-code ${
                    activeFile === null
                      ? 'bg-white/[0.12] text-zinc-100'
                      : 'text-zinc-500 hover:text-zinc-200'
                  }`}
                >
                  全部 ({displayedFiles.length})
                </button>
                {displayedFiles.map((f) => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => setSelectedFile(f)}
                    className={`px-2 py-0.5 rounded text-[10.5px] font-mono-code truncate max-w-[160px] ${
                      activeFile === f
                        ? 'bg-white/[0.12] text-zinc-100'
                        : 'text-zinc-500 hover:text-zinc-200'
                    }`}
                  >
                    {f}
                  </button>
                ))}
              </div>
            )}

            {(activeFile && canDiscard || discardError) && (
              <div className="flex items-center justify-between gap-2 border-b border-white/[0.06] px-3 py-1.5 text-[11px]">
                {discardError
                  ? <span role="alert" className="min-w-0 break-words text-rose-300">{discardError}</span>
                  : <span className="min-w-0 truncate text-zinc-500">{activeFile}</span>}
                {activeFile && canDiscard && (
                  <button type="button" disabled={discarding} onClick={() => void discardFile()}
                    title="将此文件恢复到任务基线并提交"
                    className="inline-flex shrink-0 items-center gap-1 rounded-md border border-white/[0.08] px-2 py-1 text-zinc-400 hover:bg-white/[0.07] hover:text-zinc-100 disabled:opacity-50">
                    {discarding ? <Loader2 className="h-3 w-3 animate-spin" /> : <Trash2 className="h-3 w-3" />}
                    {discarding ? '正在剔除…' : '剔除此文件'}
                  </button>
                )}
              </div>
            )}

            <div className="flex-1 overflow-auto bg-[#0a0a0c]">
              {missingRoundDiff
                ? <p className="p-4 text-xs text-zinc-400">本轮暂无差异记录。{run?.finalDiffPatch != null && '请切换到「全量」查看交付变更。'}</p>
                : <UnifiedDiffViewer patch={displayedDiff} filterFile={activeFile} />}
            </div>

            {activeReview?.verificationOutput && (
              <div className="border-t border-white/[0.06] bg-[#0c0c0f] px-3 py-2 max-h-36 overflow-y-auto shrink-0">
                <div className="flex items-center gap-1.5 text-[10.5px] font-medium text-zinc-400 mb-1">
                  <Terminal className="w-3 h-3 text-zinc-500" />
                  自动化验证命令回执
                </div>
                <pre className="font-mono-code text-[10.5px] text-zinc-400 whitespace-pre-wrap leading-relaxed">
                  {activeReview.verificationOutput}
                </pre>
              </div>
            )}
          </div>
        )}

        {/* TAB 2: DUAL BLIND AUDIT */}
        {activeTab === 'audit' && (
          <div className="flex-1 overflow-y-auto p-3.5 space-y-3">
            {hasDiffOrAudit && (
              <div className="rounded-xl bg-[#131317] border border-white/[0.07] p-2.5 space-y-2">
                <div className="flex items-center gap-2 flex-wrap">
                  <button
                    type="button"
                    disabled={!!busy}
                    onClick={() => void deliver('export')}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11.5px] font-medium bg-white/[0.06] hover:bg-white/[0.11] disabled:opacity-40 text-zinc-200 border border-white/[0.08] transition-colors"
                  >
                    {busy === 'export' ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <GitPullRequest className="w-3 h-3" />
                    )}
                    导出审计包
                  </button>
                  {run && !run.practice && ['ready_to_merge', 'completed_merged'].includes(run.status) && (
                    <button type="button" disabled={!!busy} onClick={() => void deliver('publish')}
                      className="inline-flex items-center gap-1 rounded-lg border border-white/10 px-2.5 py-1 text-[11.5px] text-zinc-200 hover:bg-white/10 disabled:opacity-40">
                      {busy === 'publish' ? <Loader2 className="h-3 w-3 animate-spin" /> : <GitPullRequest className="h-3 w-3" />}
                      推送并创建 PR
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={!!busy}
                    onClick={() => void deliver('qq')}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11.5px] font-medium bg-white/[0.06] hover:bg-white/[0.11] disabled:opacity-40 text-zinc-200 border border-white/[0.08] transition-colors"
                  >
                    {busy === 'qq' ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <Smartphone className="w-3 h-3" />
                    )}
                    发至我的手机 (QQ)
                  </button>
                </div>
                {deliveryBanner && (
                  <div
                    className={`px-2.5 py-1 rounded-lg border text-[11px] ${
                      deliveryBanner.ok
                        ? 'bg-emerald-500/[0.08] border-emerald-500/25 text-emerald-200'
                        : 'bg-rose-500/[0.08] border-rose-500/25 text-rose-200'
                    }`}
                  >
                    {deliveryBanner.text}
                  </div>
                )}
              </div>
            )}

            {run && finalAuditRows(run).map(({ nodeId, title, report, waived, label }) => (
              <div key={nodeId} className="rounded-xl bg-[#151519] border border-white/[0.08] p-3.5 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12px] font-semibold text-zinc-100">
                    {title || 'Stage 4'} · {report.auditorModel} 终局审计
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded text-[10px] font-semibold ${
                      waived ? 'bg-amber-500/15 text-amber-300' : report.passed
                        ? 'bg-emerald-500/15 text-emerald-300'
                        : 'bg-rose-500/15 text-rose-300'
                    }`}
                  >
                    {label}
                  </span>
                </div>
                <p className="text-[12px] text-zinc-300 leading-relaxed">
                  {report.executiveSummary}
                  {report.residualRisks.length > 0 && <span className="block text-amber-200">剩余风险 · {report.residualRisks.join('、')}</span>}
                </p>
                <div className="text-[11px] text-zinc-400 space-y-1 pt-1 border-t border-white/[0.06]">
                  <div>
                    <span className="text-zinc-500">算法复杂度：</span>
                    {report.algorithmicComplexityVerdict}
                  </div>
                  <div>
                    <span className="text-zinc-500">并发与安全：</span>
                    {report.securityAndConcurrencyVerdict}
                  </div>
                </div>
              </div>
            ))}

            {!activeReview ? (
              <div className="py-12 text-center text-[12px] text-zinc-500">
                暂无交叉审计报告，执行层产出 Diff 后将自动呈现
              </div>
            ) : (
              <>
                {activeReview.conflictResolutionNote && (
                  <div className="p-3 rounded-xl bg-white/[0.03] border border-white/[0.07] text-[11.5px] text-zinc-300">
                    <span className="font-medium text-zinc-100">交叉复核：</span>
                    {activeReview.conflictResolutionNote}
                  </div>
                )}

                {reviewReports.map((report) => {
                  const reviewer = REVIEWER_BADGES[REVIEWER_BY_SLOT[report.reviewerRole]];
                  return (
                    <div key={report.workflowNodeId ?? report.reviewerRole} className="rounded-xl bg-[#141418] border border-white/[0.07] p-3.5 space-y-2.5">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 space-y-1">
                          <span className={`inline-block rounded border px-1.5 py-0.5 text-[10px] ${reviewer.color}`}>
                            {report.workflowNodeTitle ?? `${reviewer.name} · ${SLOT_SHORT_LABELS[report.reviewerRole].role}`}
                          </span>
                          <div className="text-[11px] text-zinc-400">{report.modelDisplayName} · {CHANNEL_LABELS[report.channelUsed]}</div>
                        </div>
                        <span className={`px-2 py-0.5 rounded text-[10px] font-semibold shrink-0 ${
                          report.approved ? 'bg-emerald-500/15 text-emerald-300' : 'bg-rose-500/15 text-rose-300'
                        }`}>
                          {report.approved ? 'PASS' : 'REJECT'}
                        </span>
                      </div>
                      <p className="text-[12px] text-zinc-400 leading-relaxed">{report.summary}</p>
                      {report.complexityAndBoundsAnalysis && (
                        <p className="rounded-lg bg-[#0c0c0e] border border-white/[0.06] p-2.5 text-[11.5px] text-zinc-300">
                          {report.complexityAndBoundsAnalysis}
                        </p>
                      )}
                      {report.findings.map((finding) => (
                        <FindingRow key={finding.id} f={finding} repoPath={run?.repoPath} modelName={report.modelDisplayName} />
                      ))}
                    </div>
                  );
                })}
              </>
            )}
          </div>
        )}

        {/* TAB 3: ARCHITECTURE PLAN & CONTRACT */}
        {activeTab === 'plan' && (
          <div className="flex-1 overflow-y-auto p-3.5 space-y-3.5">
            {!run?.plan ? (
              <div className="py-12 text-center text-[12px] text-zinc-500">
                Carbon 生成顶层架构方案与接口契约后将在此呈现
              </div>
            ) : (
              <>
                <PlanConsensusDetails run={run} />
                <div className="rounded-xl bg-[#141418] border border-white/[0.07] p-3.5 space-y-2">
                  <div className="text-[11.5px] font-medium text-zinc-400">架构设计摘要</div>
                  <p className="text-[12.5px] font-medium text-zinc-100 leading-relaxed">
                    {run.plan.summary}
                  </p>
                  <pre className="text-[11.5px] text-zinc-400 whitespace-pre-wrap leading-relaxed font-sans pt-1">
                    {run.plan.architectureMarkdown}
                  </pre>
                </div>

                <div className="rounded-xl bg-[#141418] border border-white/[0.07] p-3.5 space-y-2">
                  <div className="text-[11.5px] font-medium text-zinc-400">接口契约</div>
                  <pre className="p-2.5 rounded-lg bg-[#0a0a0c] border border-white/[0.06] font-mono-code text-[11px] text-zinc-300 whitespace-pre-wrap overflow-x-auto leading-relaxed">
                    {run.plan.interfaceContract}
                  </pre>
                </div>

                <div className="rounded-xl bg-[#141418] border border-white/[0.07] p-3.5 space-y-2 text-[11.5px]">
                  <div className="font-medium text-zinc-400">作用域边界与安全红线</div>
                  <div className="text-zinc-300">
                    <span className="text-zinc-500">后端节点路径：</span>
                    <span className="font-mono-code">
                      {run.plan.scopeBoundaries.backendPaths.join(', ') || '(全仓)'}
                    </span>
                  </div>
                  <div className="text-zinc-300">
                    <span className="text-zinc-500">前端与通用路径：</span>
                    <span className="font-mono-code">
                      {run.plan.scopeBoundaries.generalPaths.join(', ') || '(全仓)'}
                    </span>
                  </div>
                  {run.plan.globalRisksAndInvariants.length > 0 && (
                    <ul className="list-disc pl-4 space-y-1 text-zinc-400 pt-1 border-t border-white/[0.06]">
                      {run.plan.globalRisksAndInvariants.map((risk, i) => (
                        <li key={i}>{risk}</li>
                      ))}
                    </ul>
                  )}
                </div>

                <div className="space-y-2">
                  <div className="text-[11.5px] font-medium text-zinc-400">
                    分轮次里程碑 ({run.plan.rounds.length})
                  </div>
                  {run.plan.rounds.map((r, idx) => {
                    const rec = run.rounds[idx];
                    return (
                      <div
                        key={r.roundIndex}
                        className="rounded-xl bg-[#141418] border border-white/[0.07] p-3.5 space-y-2 text-[11.5px]"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-zinc-100">{r.title}</span>
                          {rec && (
                            <span className="text-[10px] font-mono-code text-zinc-500">
                              {rec.status}
                            </span>
                          )}
                        </div>
                        <p className="text-zinc-400">{r.objective}</p>

                        {r.deepseekAutoTasks && r.deepseekAutoTasks.length > 0 && (
                          <div className="pt-1.5 border-t border-white/[0.05]">
                            <div className="text-[10.5px] text-zinc-500 mb-1">
                              待选 DeepSeek 自动化工具任务
                            </div>
                            <ul className="list-disc pl-4 space-y-0.5 text-zinc-300">
                              {r.deepseekAutoTasks.map((t, i) => (
                                <li key={i}>{t}</li>
                              ))}
                            </ul>
                          </div>
                        )}

                        <div className="pt-1.5 border-t border-white/[0.05]">
                          <div className="text-[10.5px] text-zinc-500 mb-1">
                            前端、通用与集成任务
                          </div>
                          <ul className="list-disc pl-4 space-y-0.5 text-zinc-300">
                            {r.neonTasks.map((t, i) => (
                              <li key={i}>{t}</li>
                            ))}
                          </ul>
                        </div>

                        <div className="pt-1.5 border-t border-white/[0.05]">
                          <div className="text-[10.5px] text-zinc-500 mb-1">
                            后端、算法与核心任务
                          </div>
                          <ul className="list-disc pl-4 space-y-0.5 text-zinc-300">
                            {r.solBackendTasks.map((t, i) => (
                              <li key={i}>{t}</li>
                            ))}
                          </ul>
                        </div>

                        {rec?.commanderDispatches && rec.commanderDispatches.length > 0 && (
                          <div className="pt-1.5 border-t border-white/[0.05] space-y-1">
                            <div className="text-[10.5px] text-zinc-500">指挥节点工单</div>
                            {rec.commanderDispatches.map((d) => (
                              <div
                                key={d.step}
                                className="p-2 rounded-lg bg-[#0c0c0e] border border-white/[0.05] text-[11px] space-y-0.5"
                              >
                                <div className="text-zinc-200">
                                  #{d.step} {d.neonDirective}
                                </div>
                                <div className="text-zinc-500">执行回执: {d.solSummary}</div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        )}

        {activeTab === 'nodes' && (
          <div className="flex-1 overflow-y-auto p-3.5 space-y-4">
            <section aria-label="节点工作流概览" className="space-y-2.5 rounded-xl border border-white/[0.07] bg-[#141418] p-3">
              <div>
                <h3 className="text-[13px] font-semibold text-zinc-100">{graph.name}</h3>
                <p className="mt-0.5 text-[11px] text-zinc-400">{graph.nodes.length} 个节点 · {graph.edges.length} 条连线</p>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <button type="button" onClick={onOpenGraphSplit}
                  className="rounded-md bg-violet-400/15 px-2 py-1 text-[11px] text-violet-200 hover:bg-violet-400/25">分屏联动查看</button>
                <button type="button" onClick={onOpenGraphEditor}
                  className="rounded-md bg-white/5 px-2 py-1 text-[11px] text-zinc-200 hover:bg-white/10">进入节点设计画布</button>
              </div>
              {run?.nodeStates && <ul className="space-y-1.5 border-t border-white/10 pt-2">
                {graph.nodes.map((node) => {
                  const state = run.nodeStates?.[node.id];
                  const status = state?.status ?? (node.bypassed ? 'bypassed' : 'pending');
                  return <li key={node.id} className="flex items-center justify-between gap-2 text-[11px]" title={state?.summary}>
                    <span className="truncate text-zinc-300">{node.title}</span>
                    <span className={status === 'running' ? 'shrink-0 text-violet-300'
                      : status === 'failed' || status === 'waiting' ? 'shrink-0 text-amber-300' : 'shrink-0 text-zinc-400'}>
                      {nodeStatusLabels[status]}
                    </span>
                  </li>;
                })}
              </ul>}
            </section>
            <button type="button" disabled={!repoPath.trim()} onClick={onOpenMemory}
              className="inline-flex items-center gap-1.5 rounded-md border border-white/10 px-2.5 py-1.5 text-[11px] text-zinc-200 hover:bg-white/10 disabled:opacity-40">
              <BookOpen size={14} />管理项目长期记忆与红线
            </button>

            {/* Checkpoints */}
            {run && !['completed_merged', 'reverted'].includes(run.status) && run.checkpoints.length > 0 && (
              <div className="space-y-1.5 pt-2 border-t border-white/[0.06]">
                <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-zinc-400">
                  <History className="w-3.5 h-3.5" />
                  Git 检查点时间旅行
                </div>
                {run.checkpoints.map((cp) => (
                  <div
                    key={`${cp.stageKey}-${cp.gitSha}`}
                    className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[#141418] border border-white/[0.06]"
                  >
                    <div className="min-w-0">
                      <div className="text-[12px] text-zinc-200 truncate">{cp.label}</div>
                      <div className="text-[10.5px] font-mono-code text-zinc-500">
                        {cp.gitSha.slice(0, 10)} ·{' '}
                        {new Date(cp.timestamp).toLocaleTimeString('zh-CN')}
                      </div>
                    </div>
                    <button
                      type="button"
                      title="在新任务分支重跑，保留原分支。沙箱有未提交修改时会停止。"
                      onClick={() => onRerunCheckpoint(cp.stageKey)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium bg-white/[0.06] hover:bg-white/[0.12] text-zinc-200 shrink-0"
                    >
                      <RotateCcw className="w-3 h-3" />
                      重跑
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div className="border-t border-white/10 pt-3">
              <RunBudgetControl value={maxAgentCallsPerRun} used={run?.agentCallCount ?? 0} onChange={onBudgetChange} />
            </div>
          </div>
        )}
      </div>
    </aside>
  );
};
