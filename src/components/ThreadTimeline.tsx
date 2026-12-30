import { useDelivery } from './useDelivery';
import { PlanConsensusDetails } from './PlanConsensusDetails';
import { HumanInputCard } from './HumanInputCard';
import { canLearnWorkflowSop, finalAuditRows, finalAuditWaived } from '../../electron/core/workflowCatalog.ts';
import { TokenTelemetryBar } from './TokenTelemetryBar';
import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  ChevronRight,
  FileCode2,
  GitBranch,
  GitMerge,
  GitPullRequest,
  Loader2,
  Lock,
  MessageSquarePlus,
  Pencil,
  RefreshCcw,
  Scale,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Square,
  Terminal,
  Undo2,
  Wrench,
  X,
  Zap,
} from 'lucide-react';
import {
  activeReviewReports,
  getRepoBasename,
  isVisibleTimelineEvent,
  REVIEWER_BADGES,
  REVIEWER_BY_SLOT,
  InspectorTab,
  runStatusMeta,
  SLOT_SHORT_LABELS,
} from '../constants/ui';
import type { AiHubApi, ImageAttachment, MidRunSendMode, TaskRun, TelemetryEvent } from '../types/ipc';
import {
  AtFileAutocompletePopover,
  ComposerAttachActions,
  ComposerChipsRow,
  useComposerContext,
} from './ComposerContextBar';

const QUEUE_ICON_BUTTON = 'rounded-md p-1 text-zinc-400 hover:bg-white/10 hover:text-white disabled:opacity-25 disabled:hover:bg-transparent';

interface ThreadTimelineProps {
  run: TaskRun;
  events: TelemetryEvent[];
  workflowName: string;
  onOpenWorkflowSplit: () => void;
  onApprovePlan: (opts?: { replan?: boolean; feedback?: string }) => void;
  onResolveArbitration: (
    decision: 'force_pass_round' | 'retry_more_loops',
    extraGuidance?: string,
  ) => void;
  onMergeRun: () => void;
  onRevertRun: () => void;
  onStopRun: () => void;
  onSendMessage: (payload: Parameters<AiHubApi['sendRunMessage']>[1]) => Promise<boolean>;
  onUpdateQueuedMessage: (messageId: string, patch: Parameters<AiHubApi['updateQueuedMessage']>[2]) => Promise<boolean>;
  onRemoveQueuedMessage: (messageId: string) => Promise<boolean>;
  onSteerQueuedMessage: (messageId: string) => Promise<boolean>;
  onOpenInspector: (tab: InspectorTab) => void;
  onPromoteRunToSop: () => void;
  onAuthorizeSopSuggestion: () => void;
  onDismissSopSuggestion: (ignoreForever?: boolean) => void;
  onUpgradeSopVersion: () => void;
}

export const ThreadTimeline: React.FC<ThreadTimelineProps> = ({
  run,
  events: rawEvents,
  workflowName,
  onOpenWorkflowSplit,
  onApprovePlan,
  onResolveArbitration,
  onMergeRun,
  onRevertRun,
  onStopRun,
  onSendMessage,
  onUpdateQueuedMessage,
  onRemoveQueuedMessage,
  onSteerQueuedMessage,
  onOpenInspector,
  onPromoteRunToSop,
  onAuthorizeSopSuggestion,
  onDismissSopSuggestion,
  onUpgradeSopVersion,
}) => {
  const events = React.useMemo(() => rawEvents.filter(isVisibleTimelineEvent), [rawEvents]);
  const [planFeedback, setPlanFeedback] = useState('');
  const [replanMode, setReplanMode] = useState(false);
  const [arbGuidance, setArbGuidance] = useState('');
  const accepting = run.workflowRuntime?.waiting?.kind === 'acceptance';
  const waiting = run.workflowRuntime?.waiting;
  const humanNode = run.status === 'waiting_human_input' && waiting?.kind === 'human'
    ? run.workflowGraph?.nodes.find(node => node.id === waiting.nodeId) : undefined;
  const signedOff = run.finalAudit?.passed && !finalAuditWaived(run);
  const evidence = run.deliveryEvidence;
  const failedAcceptance = evidence?.commandStatus === 'failed' || evidence?.commandStatus === 'blocked';

  // Follow-up composer state
  const [followUpPrompt, setFollowUpPrompt] = useState('');
  const [followUpAttachments, setFollowUpAttachments] = useState<ImageAttachment[]>([]);
  const [followUpPinnedFiles, setFollowUpPinnedFiles] = useState<string[]>([]);
  const [submittingFollowUp, setSubmittingFollowUp] = useState(false);
  const [queueEdit, setQueueEdit] = useState<{ id: string; prompt: string } | null>(null);
  const [savingQueueEdit, setSavingQueueEdit] = useState(false);

  // 1-Click PR Export & Send-to-Phone (QQ) state
  const { busy, canPublish, deliver, deliveryBanner } = useDelivery(run);

  const bottomRef = useRef<HTMLDivElement | null>(null);

  const followUpCtx = useComposerContext({
    repoPath: run.repoPath || '',
    text: followUpPrompt,
    onChangeText: setFollowUpPrompt,
    attachments: followUpAttachments,
    onChangeAttachments: setFollowUpAttachments,
    pinnedFiles: followUpPinnedFiles,
    onChangePinnedFiles: setFollowUpPinnedFiles,
  });

  // Reset follow-up draft when switching to a different run
  useEffect(() => {
    setFollowUpPrompt('');
    setFollowUpAttachments([]);
    setFollowUpPinnedFiles([]);
    setSubmittingFollowUp(false);
    followUpCtx.closeAutocomplete();
  }, [run.id]);

  const st = runStatusMeta(run);
  const repoName = getRepoBasename(run.repoPath);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [events.length, run.status, run.followUps?.length]);

  const isRunning = [
    'queued',
    'planning',
    'executing_round',
    'cross_reviewing',
    'final_auditing',
  ].includes(run.status);

  const isMidRunQueueMode = isRunning || run.status === 'waiting_plan_approval';
  const queue = run.pendingQueue ?? [];
  const canSendFollowUp = !submittingFollowUp && Boolean(followUpPrompt.trim());
  const showSendActions = !isRunning || Boolean(followUpPrompt.trim()) || submittingFollowUp;
  const composerPlaceholder = run.status === 'waiting_plan_approval'
    ? '方案待确认：输入补充指令…（Enter 加入队列，Ctrl+Shift+Enter 立即反馈并重规划）'
    : isRunning
      ? '任务运行中：输入补充指令…（Enter 加入队列排队执行，Ctrl+Shift+Enter 立即插话转向）'
      : ['paused', 'failed'].includes(run.status) && (!run.plan || run.rounds.some(round => round.status !== 'passed'))
        ? '发送后继续未完成的计划，补充要求将在原计划之后执行…'
        : '基于当前工作区继续追问或补充修改指令…（Enter 发送，支持粘贴截图与 @文件）';
  const canRevert =
    run.status === 'completed_merged' && !!run.mergedCommitSha && !!run.mergeParents && !run.revertedCommitSha;

  const handleSendFollowUp = async (mode: MidRunSendMode) => {
    const prompt = followUpPrompt.trim();
    if (!prompt || submittingFollowUp) return;
    setSubmittingFollowUp(true);
    try {
      const sent = await onSendMessage({
        prompt,
        mode,
        attachments: followUpAttachments.length ? followUpAttachments : undefined,
        pinnedFiles: followUpPinnedFiles.length ? followUpPinnedFiles : undefined,
      });
      if (!sent) return;
      setFollowUpPrompt('');
      setFollowUpAttachments([]);
      setFollowUpPinnedFiles([]);
      followUpCtx.closeAutocomplete();
    } finally {
      setSubmittingFollowUp(false);
    }
  };

  const saveQueuedPrompt = async () => {
    if (!queueEdit?.prompt.trim() || savingQueueEdit) return;
    setSavingQueueEdit(true);
    try {
      if (await onUpdateQueuedMessage(queueEdit.id, { prompt: queueEdit.prompt })) {
        setQueueEdit((current) => current?.id === queueEdit.id ? null : current);
      }
    } finally {
      setSavingQueueEdit(false);
    }
  };

  return (
    <div className="h-full flex flex-col overflow-hidden">
      <div className="flex-1 min-h-0 overflow-y-auto">
        <div className="max-w-3xl mx-auto py-6 px-6 space-y-4">
        {/* User Instruction Bubble */}
        <div className="rounded-2xl bg-[#18181c] border border-white/[0.08] px-4 py-3.5 space-y-2.5">
          <div className="flex items-start justify-between gap-3">
            <p className="text-[14px] font-medium text-zinc-100 leading-relaxed whitespace-pre-wrap">
              {run.instruction}
            </p>
            <button
              type="button"
              onClick={onOpenWorkflowSplit}
              title={workflowName} data-thread-workflow-trigger
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] bg-white/[0.05] hover:bg-white/[0.09] border border-white/[0.07] text-zinc-300 shrink-0 transition-colors"
            >
              <GitBranch className="w-3 h-3 text-zinc-400" />
              <span className="max-w-[180px] truncate">节点工作流 · {run.sopExecution && !run.followUps?.length ? 'SOP 执行' : workflowName}</span>
            </button>
          </div>

          {run.sopExecution && <div data-sop-match className="rounded-xl border border-emerald-300/20 bg-emerald-300/[0.06] px-4 py-3 text-emerald-100">
            <div className="flex items-center gap-2 text-sm font-semibold"><Zap size={16}/>已匹配 SOP · {run.matchedSopName}</div>
            <p className="mt-1.5 text-[12px] text-emerald-200/80">{run.sopExecution.modelName} · {run.sopExecution.steps.length} 步 · {run.sopExecution.pitfallsAndGuards.length} 条检查点 · 保留原流程验收</p>
          </div>}
          {run.routingDecision && <p className="text-[11px] text-zinc-400" data-routing-decision>
            {({ rules: '本地规则', model: run.routingDecision.cloud ? '云端分类' : '本机分类', fallback: '回退到规则' })[run.routingDecision.source]}
            {run.routingDecision.modelName && ` · ${run.routingDecision.modelName}`}
            {!!run.routingDecision.attempts?.length && ' · ' + run.routingDecision.attempts.join(' → ')} · {run.routingDecision.reason}
            {' · 预计至少 '}{run.routingDecision.minimum} 次调用 {run.routingDecision.warning}
          </p>}
          {run.acceptance?.criteria && <div className="text-xs text-zinc-300 whitespace-pre-wrap break-words">
            <span className="text-zinc-500">你指定的验收条件 · </span>{run.acceptance.criteria}
          </div>}
          {((run.attachments && run.attachments.length > 0) ||
            (run.pinnedFiles && run.pinnedFiles.length > 0)) && (
            <div className="flex items-center gap-1.5 flex-wrap">
              {run.attachments?.map((img) => (
                <div
                  key={img.id}
                  title={img.name}
                  className="h-10 rounded-lg border border-white/10 bg-[#0d0d0f] overflow-hidden inline-flex items-center pr-2 pl-1 gap-1.5 max-w-[160px]"
                >
                  <img
                    src={img.dataUrl}
                    alt={img.name}
                    className="h-8 w-8 rounded object-cover shrink-0 bg-black/40"
                  />
                  <span className="text-[10.5px] font-mono-code text-zinc-400 truncate">
                    {img.name}
                  </span>
                </div>
              ))}
              {run.pinnedFiles?.map((filePath) => (
                <span
                  key={filePath}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white/[0.04] border border-white/[0.08] font-mono-code text-[10.5px] text-zinc-300 max-w-[220px]"
                >
                  <FileCode2 className="w-3 h-3 text-zinc-500 shrink-0" />
                  <span className="truncate">@{filePath}</span>
                </span>
              ))}
            </div>
          )}

          <div className="flex items-center justify-between gap-3 flex-wrap pt-2 border-t border-white/[0.05] text-[11px] text-zinc-500">
            <div className="flex items-center gap-2 flex-wrap min-w-0">
              <span className="inline-flex items-center gap-1.5 text-zinc-300">
                <span
                  className={`w-1.5 h-1.5 rounded-full ${st.dot} ${st.pulse ? 'animate-pulse' : ''}`}
                />
                {st.label}
              </span>
              {run.executionMode === 'deepseek_sop' && run.matchedSopName && (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white/[0.06] border border-white/[0.08] text-[10.5px] text-zinc-200">
                  <Zap className="w-2.5 h-2.5 text-zinc-300" />
                  {run.matchedSopName}
                </span>
              )}
              {(run.maskedSecretsCount ?? 0) > 0 && (
                <span
                  title="原始密码/密钥仅在内存中作为环境变量注入底层执行器，不落盘 SQLite 与日志"
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/25 text-[10.5px] text-emerald-300"
                >
                  <Lock className="w-2.5 h-2.5" />
                  已内存脱敏 {run.maskedSecretsCount} 项凭据
                </span>
              )}
              <span className="text-zinc-700">·</span>
              <span className="font-mono-code truncate">{repoName}</span>
              <span className="text-zinc-700">·</span>
              <span className="font-mono-code text-zinc-400 truncate">
                {run.integrationBranch}
              </span>
            </div>

            {run.statusMessage && (
              <span className="text-zinc-400 truncate max-w-[320px]">{run.statusMessage}</span>
            )}
          </div>
        </div>

        {/* Inline SOP Escalation Recovery Card */}
        {run.sopEscalatedFromDeepseek && (
          <div className="rounded-2xl bg-[#16161a] border border-amber-500/30 p-3.5 flex items-center justify-between gap-3 flex-wrap">
            <div className="min-w-0 space-y-0.5">
              <div className="flex items-center gap-1.5 text-[12px] font-semibold text-zinc-100">
                <Sparkles className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                DeepSeek SOP 执行遇阻，已由 Carbon × Neon 接管排障恢复
              </div>
              <p className="text-[11px] text-zinc-400 truncate max-w-[480px]">
                原因：{run.sopEscalatedFromDeepseek.reason}
              </p>
            </div>
            {run.sopEscalatedFromDeepseek.upgradedToVersion ? (
              <span className="px-2.5 py-1 rounded-lg bg-emerald-500/10 border border-emerald-500/25 text-[11px] text-emerald-300 shrink-0">
                已更新至 SOP v{run.sopEscalatedFromDeepseek.upgradedToVersion}
              </span>
            ) : (
              <button
                type="button"
                onClick={onUpgradeSopVersion}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11.5px] font-medium bg-zinc-100 hover:bg-white text-zinc-950 transition-colors shrink-0"
              >
                <Zap className="w-3.5 h-3.5" />
                一键固化修复方案至 SOP FIX 新版本
              </button>
            )}
          </div>
        )}

        {/* Inline Repetition Trigger SOP Suggestion Card */}
        {run.sopSuggestion && !run.sopSuggestion.dismissed && (run.executionMode !== 'workflow_graph' || canLearnWorkflowSop(run)) && (
          <div className="rounded-2xl bg-[#16161a] border border-white/[0.12] p-4 space-y-2.5">
            <div className="flex items-center gap-2 text-[12.5px] font-semibold text-zinc-100">
              <Zap className="w-4 h-4 text-zinc-200 shrink-0" />
              发现重复任务模式（第 {run.sopSuggestion.occurrenceCount} 次）：{run.sopSuggestion.sopName}
            </div>
            <p className="text-[11.5px] text-zinc-400 leading-relaxed">
              {run.executionMode === 'workflow_graph' ? '把这次的步骤和审查结论存下来，下次在这个项目用自动安排复查。' : '已提炼参数槽位与历史防坑护栏，授权后同类任务可由 DeepSeek 执行。'}
            </p>
            <div className="flex items-center gap-2 flex-wrap pt-0.5">
              <button
                type="button"
                onClick={onAuthorizeSopSuggestion}
                className="px-3.5 py-1.5 rounded-lg text-[12px] font-medium bg-zinc-100 hover:bg-white text-zinc-950 transition-colors"
              >
                {run.executionMode === 'workflow_graph' ? '预览并授权 SOP' : '授权 DeepSeek 执行'}
              </button>
              <button
                type="button"
                onClick={() => onDismissSopSuggestion(false)}
                className="px-3 py-1.5 rounded-lg text-[12px] font-medium bg-white/[0.05] hover:bg-white/[0.09] text-zinc-300 border border-white/[0.08]"
              >
                暂不
              </button>
              <button
                type="button"
                onClick={() => onDismissSopSuggestion(true)}
                className="px-3 py-1.5 rounded-lg text-[12px] text-zinc-500 hover:text-zinc-300"
              >
                不再提示此类
              </button>
            </div>
          </div>
        )}

        {/* Stage 1 plan and approval */}
        {run.plan && (run.status === 'waiting_plan_approval' || Boolean(run.planAuditHistory?.length)) && (
          <div className={`rounded-2xl bg-[#16161a] border p-4 space-y-3 ${
            run.status === 'waiting_plan_approval' ? 'border-amber-500/30' : 'border-white/[0.08]'
          }`}>
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2 text-[12.5px] font-semibold text-zinc-100">
                <span className="w-2 h-2 rounded-full bg-amber-400" />
                {run.status === 'waiting_plan_approval' ? '架构方案与接口契约待确认' : '架构方案与接口契约'}
              </div>
              <button
                type="button"
                onClick={() => onOpenInspector('plan')}
                className="inline-flex items-center gap-1 text-[11.5px] text-zinc-400 hover:text-zinc-100 transition-colors"
              >
                查看完整契约
                <ArrowRight className="w-3 h-3" />
              </button>
            </div>

            <p className="text-[12.5px] text-zinc-300 leading-relaxed bg-[#0f0f12] border border-white/[0.06] rounded-xl px-3 py-2.5">
              {run.plan.summary}
            </p>

            <div className="flex items-center gap-3 text-[11px] text-zinc-500">
              <span>共拆分 {run.plan.rounds.length} 轮执行里程碑</span>
            </div>

            <PlanConsensusDetails run={run} />

            {run.status === 'waiting_plan_approval' && replanMode && (
              <textarea
                rows={2}
                value={planFeedback}
                onChange={(e) => setPlanFeedback(e.target.value)}
                placeholder="输入你对架构方案、接口契约或任务拆分的修改意见..."
                autoFocus
                className="w-full px-3 py-2 rounded-xl text-[12px] bg-[#0d0d0f] border border-white/[0.09] text-zinc-100 placeholder-zinc-500 focus:outline-none focus:border-white/25 resize-none"
              />
            )}

            {run.status === 'waiting_plan_approval' && (
              <div className="flex items-center gap-2 flex-wrap pt-0.5">
                <button
                  type="button"
                  onClick={() => {
                    onApprovePlan({ replan: false, feedback: planFeedback });
                    setPlanFeedback('');
                    setReplanMode(false);
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-[12px] font-medium bg-zinc-100 hover:bg-white text-zinc-950 transition-colors"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  批准并继续执行
                </button>

                {!replanMode ? (
                  <button
                    type="button"
                    onClick={() => setReplanMode(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[12px] font-medium bg-white/[0.05] hover:bg-white/[0.09] text-zinc-200 border border-white/[0.08] transition-colors"
                  >
                    <RefreshCcw className="w-3.5 h-3.5" />
                    输入修改意见重排
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      onApprovePlan({ replan: true, feedback: planFeedback });
                      setPlanFeedback('');
                      setReplanMode(false);
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[12px] font-medium bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-500/35 transition-colors"
                  >
                    <RefreshCcw className="w-3.5 h-3.5" />
                    提交意见并让 Carbon 重排
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {run.rounds.flatMap((round) => round.crossReviews.map((review) => {
          const reports = activeReviewReports(review);
          return (
            <section key={`${round.roundIndex}-${review.workflowGateId ?? 'legacy'}-${review.attempt}`}
              className="rounded-2xl border border-white/[0.08] bg-[#151519] p-4 space-y-2.5">
              <div className="flex flex-wrap justify-between gap-2 text-[12px]">
                <h3 className="font-medium text-zinc-100">
                  {round.title} · 第 {review.attempt} 次{reports.length === 3 ? '三方盲审' : '交叉审计'}
                </h3>
                <button type="button" className="text-zinc-400 hover:text-white"
                  onClick={() => onOpenInspector('audit')}>查看审计</button>
              </div>
              <div className={`grid grid-cols-1 gap-2 ${reports.length === 3 ? 'md:grid-cols-3' : reports.length === 2 ? 'md:grid-cols-2' : ''}`}>
                {reports.map((report) => {
                  const reviewer = REVIEWER_BADGES[REVIEWER_BY_SLOT[report.reviewerRole]];
                  return (
                    <div key={report.workflowNodeId ?? report.reviewerRole} className="min-w-0 rounded-lg border border-white/[0.08] p-2 space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-1 text-[10px]">
                        <span className={`rounded border px-1.5 py-0.5 ${reviewer.color}`}>{report.workflowNodeTitle ?? reviewer.name}</span>
                        <span className={report.approved ? 'text-emerald-300' : 'text-rose-300'}>
                          {report.approved ? '通过' : '退回'}
                        </span>
                      </div>
                      <p className="text-[11px] text-zinc-400 break-words">{report.summary}</p>
                    </div>
                  );
                })}
              </div>
            </section>
          );
        }))}

        {run.rounds.filter(round => round.verificationStatus).map(round => <details key={'verify-' + round.roundIndex}
          className="border-b border-white/10 pb-2 text-xs text-zinc-400">
          <summary className="cursor-pointer">第 {round.roundIndex} 轮 · 终端验证
            <span className={round.verificationStatus === 'passed' ? 'ml-2 text-emerald-300' : 'ml-2 text-amber-300'}>
              {({ passed: '通过', failed: '失败', skipped: '未执行', waived: '人工豁免' })[round.verificationStatus!]}
            </span>
          </summary>
          {round.verificationSources?.length ? <p className="mt-2">依据：{round.verificationSources.map(source =>
            source === 'workflow' ? '工作流预置命令' : '规划模型自拟命令').join('、')}</p> : null}
          <pre className="mt-2 whitespace-pre-wrap break-words">{round.verificationSummary}</pre>
        </details>)}
        {evidence && <div data-delivery-evidence
          className="space-y-2 rounded-xl border border-white/10 bg-white/[0.02] px-4 py-3 text-xs text-zinc-300">
          <div className="flex flex-wrap items-center gap-2 font-medium">
            交付验收 <code className="text-zinc-500">{evidence.sha.slice(0, 8)}</code>
            <span className={evidence.decision === 'accepted' ? 'text-emerald-300' : 'text-amber-300'}>
              {({ accepted: '用户已确认', waived: '人工豁免，未通过', pending: '等待你确认', not_required: '' })[evidence.decision]}
            </span>
          </div>
          {run.acceptance?.criteria && <p className="whitespace-pre-wrap break-words">{run.acceptance.criteria}</p>}
          {!run.acceptance?.command && <p className="text-zinc-400">未设置独立验收命令。工作流检查和模型意见供参考，请自行核对差异。</p>}
          {evidence.baseline && <details>
            <summary className="cursor-pointer">原版 {evidence.baseline.sha.slice(0, 8)} · {({ passed: '通过，未复现', failed: '失败', invalid: '结果无效' })[evidence.baseline.status]}</summary>
            <pre className="mt-2 whitespace-pre-wrap break-words">{evidence.baseline.output}</pre>
          </details>}
          {evidence.changedChecks.length > 0 && <details className="text-amber-200">
            <summary className="cursor-pointer">{evidence.changedChecks.length} 个原有测试或检查配置发生变化，请核对差异</summary>
            <pre className="mt-2 whitespace-pre-wrap break-words">{evidence.changedChecks.join('\n')}</pre>
          </details>}
          {run.acceptance?.command && <details open={failedAcceptance}>
            <summary className="cursor-pointer">你的预设命令 · 独立工作树 · <span className={failedAcceptance ? 'text-amber-300' : 'text-emerald-300'}>
              {({ passed: '通过', failed: '失败', blocked: '已拦截', absent: '未指定' })[evidence.commandStatus]}</span></summary>
            <pre className="mt-2 max-h-52 overflow-y-auto whitespace-pre-wrap break-words">{evidence.output}</pre>
          </details>}
        </div>}

        {/* Inline Gate Card 2: Waiting Human Arbitration */}
        {run.status === 'waiting_human_arbitration' && (
          <div className="rounded-2xl bg-[#16161a] border border-amber-500/35 p-4 space-y-3">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2 text-[12.5px] font-semibold text-zinc-100">
                <Scale className="w-4 h-4 text-amber-400" />
                {run.executionMode === 'deepseek_sop'
                  ? '⚠️ 高危/不可逆步骤前置审计已拦截 — 等待人工裁决'
                  : run.executionMode === 'workflow_graph' ? run.statusMessage : '交叉盲审达到返工上限，等待人工裁决'}
              </div>
              <button
                type="button"
                onClick={() => onOpenInspector('audit')}
                className="inline-flex items-center gap-1 text-[11.5px] text-zinc-400 hover:text-zinc-100 transition-colors"
              >
                查看 Diff 与审计报告
                <ArrowRight className="w-3 h-3" />
              </button>
            </div>

            {run.executionMode === 'deepseek_sop' && (
              <p className="text-[12px] text-amber-200/90 leading-relaxed">{run.statusMessage}</p>
            )}

            <input
              type="text"
              value={arbGuidance}
              onChange={(e) => setArbGuidance(e.target.value)}
              placeholder={
                accepting ? '写明哪里还不符合要求即可打回返工；留空只重新校验'
                  : run.workflowRuntime?.waiting?.kind === 'verify' ? '填写意见后返工当前轮；留空只重试校验'
                  : run.workflowRuntime?.waiting?.kind === 'final' ? '填写意见后重新执行最后一轮；留空只重新终审'
                  : run.executionMode === 'deepseek_sop'
                  ? '输入补充修复指令（重新校验前置产物与状态后再次审计）...'
                  : '输入补充指导意见（将作为最高优先级指令注入下一轮返工）...'
              }
              className="w-full px-3 py-2 rounded-xl text-[12px] bg-[#0d0d0f] border border-white/[0.09] text-zinc-100 placeholder-zinc-500 focus:outline-none focus:border-white/25"
            />

            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => {
                  onResolveArbitration('retry_more_loops', arbGuidance);
                  setArbGuidance('');
                }}
                className="px-3.5 py-1.5 rounded-lg text-[12px] font-medium bg-zinc-100 hover:bg-white text-zinc-950 transition-colors"
              >
                {accepting ? (arbGuidance.trim() ? '打回返工' : '重新验收')
                  : run.workflowRuntime?.waiting?.kind === 'final' && !arbGuidance.trim() ? '重新终审'
                  : run.workflowRuntime?.waiting?.kind === 'verify' ? (arbGuidance.trim() ? '打回返工' : '重试校验') : run.executionMode === 'deepseek_sop' ? '重新执行并再次前置审计' : '附指导意见继续返工'}
              </button>
              <button
                type="button"
                onClick={() => {
                  onResolveArbitration('force_pass_round', run.executionMode === 'deepseek_sop' ? arbGuidance : undefined);
                  setArbGuidance('');
                }}
                disabled={accepting && (!evidence || Boolean(arbGuidance.trim()))}
                className="px-3 py-1.5 rounded-lg text-[12px] font-medium bg-white/[0.06] hover:bg-white/[0.1] text-zinc-200 border border-white/[0.08] transition-colors"
              >
                {accepting ? (failedAcceptance ? '豁免未通过的验收' : '确认符合条件') : run.workflowRuntime?.waiting?.kind === 'verify' ? '人工豁免本轮验证' : run.executionMode === 'deepseek_sop' ? '人工确认强制放行高危步骤' : '强制放行本轮'}
              </button>
            </div>
          </div>
        )}

        {/* Inline Gate Card 3: Ready to Merge / Final Sign-Off */}
        {run.status === 'ready_to_merge' && run.finalAudit && (
          <div className={`rounded-2xl bg-[#16161a] border p-4 space-y-3 ${signedOff ? 'border-emerald-500/30' : 'border-amber-500/35'}`}>
            {finalAuditRows(run).map(({ nodeId, title, report, label, waived }) => (
              <div key={nodeId} className="space-y-2">
                <div className="flex items-center gap-2 text-[12.5px] font-semibold text-zinc-100">
                  {report.passed && !waived ? <ShieldCheck className="w-4 h-4 text-emerald-400" /> : <AlertTriangle className="w-4 h-4 text-amber-400" />}
                  {title && title + ' · '}{report.auditorModel} {label}
                </div>
                <p className="text-[12.5px] text-zinc-300 leading-relaxed">{report.executiveSummary}</p>
                {report.residualRisks.length > 0 && <p className="text-[12px] text-amber-200">剩余风险 · {report.residualRisks.join('、')}</p>}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11.5px] text-zinc-400">
                  <div>算法复杂度 · {report.algorithmicComplexityVerdict}</div>
                  <div>并发与安全 · {report.securityAndConcurrencyVerdict}</div>
                </div>
              </div>
            ))}

            <div className="pt-0.5 flex items-center gap-2 flex-wrap">
              <button type="button" onClick={() => onOpenInspector('diff')}
                className="inline-flex items-center gap-1 text-[11.5px] text-zinc-400 hover:text-zinc-100">
                查看全量 Diff <ArrowRight className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={onMergeRun}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-[12px] font-semibold bg-emerald-500/90 hover:bg-emerald-400 text-zinc-950 transition-colors"
              >
                <GitMerge className="w-3.5 h-3.5" />
                合并到 {run.sourceBranch}
              </button>
              <button
                type="button"
                disabled={!!busy}
                onClick={() => void deliver('export')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[12px] font-medium bg-white/[0.06] hover:bg-white/[0.11] disabled:opacity-40 text-zinc-200 border border-white/[0.09] transition-colors"
              >
                {busy === 'export' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <GitPullRequest className="w-3.5 h-3.5" />
                )}
                导出审计包
              </button>
              {canPublish && (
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
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[12px] font-medium bg-white/[0.06] hover:bg-white/[0.11] disabled:opacity-40 text-zinc-200 border border-white/[0.09] transition-colors"
              >
                {busy === 'qq' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Smartphone className="w-3.5 h-3.5" />
                )}
                发至我的手机 (QQ)
              </button>
              {(run.executionMode === 'workflow_graph' ? canLearnWorkflowSop(run) : run.executionMode !== 'deepseek_sop' && !run.matchedSopId) && (
                <button
                  type="button"
                  onClick={onPromoteRunToSop}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[12px] font-medium bg-white/[0.05] hover:bg-white/[0.09] text-zinc-200 border border-white/[0.08] transition-colors"
                >
                  <Zap className="w-3.5 h-3.5" />
                  提炼为 DeepSeek SOP
                </button>
              )}
            </div>

            {deliveryBanner && (
              <div
                className={`px-3 py-1.5 rounded-lg border text-[11.5px] ${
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

        {/* Merged Confirmation */}
        {run.status === 'completed_merged' && (
          <div className="rounded-xl bg-[#16161a] border border-white/[0.08] px-4 py-3 space-y-2.5">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2 text-[12px] text-zinc-200">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                <span>
                  {run.executionMode === 'deepseek_sop'
                    ? `SOP「${run.matchedSopName || '自动化流程'}」已闭环完成`
                    : run.mergedCommitSha ? `已成功合并回 ${run.sourceBranch}`
                      : run.finalChangedFiles?.length === 0 ? '已完成，无文件变更' : '任务已完成'}
                </span>
                {run.mergedCommitSha && (
                  <span className="font-mono-code text-[11px] text-zinc-500">
                    {run.mergedCommitSha.slice(0, 8)}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  disabled={!!busy}
                  onClick={() => void deliver('export')}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11.5px] font-medium bg-white/[0.05] hover:bg-white/[0.1] disabled:opacity-40 text-zinc-200 border border-white/[0.08] transition-colors"
                >
                  {busy === 'export' ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <GitPullRequest className="w-3 h-3" />
                  )}
                  导出审计包
                </button>
                {canPublish && (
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
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11.5px] font-medium bg-white/[0.05] hover:bg-white/[0.1] disabled:opacity-40 text-zinc-200 border border-white/[0.08] transition-colors"
                >
                  {busy === 'qq' ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <Smartphone className="w-3 h-3" />
                  )}
                  发至我的手机 (QQ)
                </button>
                {canRevert && (
                  <button
                    type="button"
                    onClick={onRevertRun}
                    title="通过安全的 git revert 撤销此次合并提交，保留完整 Git 历史"
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11.5px] font-medium bg-white/[0.05] hover:bg-amber-500/15 text-zinc-300 hover:text-amber-200 border border-white/[0.08] hover:border-amber-500/30 transition-colors"
                  >
                    <Undo2 className="w-3 h-3" />
                    撤销合并 (Revert)
                  </button>
                )}
                {(run.executionMode === 'workflow_graph' ? canLearnWorkflowSop(run) : run.executionMode !== 'deepseek_sop' && !run.matchedSopId) && (
                  <button
                    type="button"
                    onClick={onPromoteRunToSop}
                    className="inline-flex items-center gap-1 text-[11.5px] text-zinc-300 hover:text-white transition-colors"
                  >
                    <Zap className="w-3 h-3" />
                    提炼为 DeepSeek SOP
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onOpenInspector('audit')}
                  className="inline-flex items-center gap-1 text-[11.5px] text-zinc-400 hover:text-zinc-100"
                >
                  查看 Diff 与审计报告
                  <ArrowRight className="w-3 h-3" />
                </button>
              </div>
            </div>

            {deliveryBanner && (
              <div
                className={`px-3 py-1.5 rounded-lg border text-[11.5px] ${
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

        {/* Reverted Confirmation */}
        {run.status === 'reverted' && (
          <div className="rounded-xl bg-[#16161a] border border-amber-500/25 px-4 py-3 flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2 text-[12px] text-amber-200">
              <Undo2 className="w-4 h-4 text-amber-400 shrink-0" />
              <span>已通过 git revert 安全撤销合并提交</span>
              {run.revertedCommitSha && (
                <span className="font-mono-code text-[11px] text-zinc-400">
                  {run.revertedCommitSha.slice(0, 8)}
                </span>
              )}
            </div>
            <span className="text-[11px] text-zinc-500">
              可在下方继续追问以开启新一轮增量修复
            </span>
          </div>
        )}

        {/* Follow-Up Turns */}
        {run.followUps && run.followUps.length > 0 && (
          <div className="space-y-2">
            {run.followUps.map((fu, idx) => (
              <div
                key={fu.id}
                className="rounded-2xl bg-[#17171b] border border-white/[0.08] px-4 py-3 space-y-2"
              >
                <div className="flex items-center justify-between gap-2 text-[11px] text-zinc-500">
                  <span className="inline-flex items-center gap-1.5 text-zinc-300 font-medium">
                    <MessageSquarePlus className="w-3.5 h-3.5 text-zinc-400" />
                    追问 Follow-up #{idx + 1}
                    <span className="font-mono-code text-[10.5px] text-zinc-500">
                      · Round {fu.roundIndex}
                    </span>
                  </span>
                  <span className="font-mono-code text-[10px] text-zinc-600">
                    {new Date(fu.timestamp).toLocaleTimeString('zh-CN', {
                      hour12: false,
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit',
                    })}
                  </span>
                </div>

                <p className="text-[13px] text-zinc-100 leading-relaxed whitespace-pre-wrap">
                  {fu.prompt}
                </p>

                {((fu.attachments && fu.attachments.length > 0) ||
                  (fu.pinnedFiles && fu.pinnedFiles.length > 0)) && (
                  <div className="flex items-center gap-1.5 flex-wrap pt-1">
                    {fu.attachments?.map((img) => (
                      <div
                        key={img.id}
                        title={img.name}
                        className="h-10 rounded-lg border border-white/10 bg-[#0d0d0f] overflow-hidden inline-flex items-center pr-2 pl-1 gap-1.5 max-w-[160px]"
                      >
                        <img
                          src={img.dataUrl}
                          alt={img.name}
                          className="h-8 w-8 rounded object-cover shrink-0 bg-black/40"
                        />
                        <span className="text-[10.5px] font-mono-code text-zinc-400 truncate">
                          {img.name}
                        </span>
                      </div>
                    ))}
                    {fu.pinnedFiles?.map((filePath) => (
                      <span
                        key={filePath}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white/[0.04] border border-white/[0.08] font-mono-code text-[10.5px] text-zinc-300 max-w-[220px]"
                      >
                        <FileCode2 className="w-3 h-3 text-zinc-500 shrink-0" />
                        <span className="truncate">@{filePath}</span>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}

        {/* Activity Timeline Stream */}
        <div className="space-y-2 pt-1">
          {events.length === 0 ? (
            <div className="py-12 text-center text-[12px] text-zinc-500 flex items-center justify-center gap-2">
              {isRunning && <Loader2 className="w-3.5 h-3.5 animate-spin text-zinc-400" />}
              <span>{isRunning ? '正在调度多模型沙箱执行...' : '暂无活动记录'}</span>
            </div>
          ) : (
            events.map((evt, idx) => {
              const key = evt.id ?? `${evt.timestamp}-${idx}`;
              const slotName = evt.modelName || (evt.slotId ? SLOT_SHORT_LABELS[evt.slotId]?.name : null);
              const timeStr = new Date(evt.timestamp).toLocaleTimeString('zh-CN', {
                hour12: false,
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
              });

              // Collapsible thought
              if (evt.kind === 'thought') {
                return (
                  <details
                    key={key}
                    className="group rounded-xl bg-white/[0.02] border border-white/[0.05] px-3 py-2"
                  >
                    <summary className="cursor-pointer list-none flex items-center justify-between gap-2 text-[12px] text-zinc-400 hover:text-zinc-200 select-none">
                      <span className="flex items-center gap-1.5 min-w-0">
                        <ChevronRight className="w-3.5 h-3.5 text-zinc-600 transition-transform group-open:rotate-90 shrink-0" />
                        <span className="truncate">
                          💭 思考过程 · {evt.title}
                        </span>
                        {slotName && (
                          <span className="text-[10.5px] text-zinc-500 shrink-0">({slotName})</span>
                        )}
                      </span>
                      <span className="text-[10px] font-mono-code text-zinc-600 shrink-0">
                        {timeStr}
                      </span>
                    </summary>
                    {evt.content && (
                      <pre className="mt-2 pt-2 border-t border-white/[0.05] font-mono-code text-[11px] text-zinc-400 whitespace-pre-wrap break-words max-h-56 overflow-y-auto leading-relaxed">
                        {evt.content}
                      </pre>
                    )}
                  </details>
                );
              }

              // Compact single-line monospace pill for tool_call & command
              if (evt.kind === 'tool_call' || evt.kind === 'command') {
                const Icon = evt.kind === 'command' ? Terminal : Wrench;
                return (
                  <details key={key} className="group">
                    <summary className="cursor-pointer list-none inline-flex items-center gap-2 max-w-full px-2.5 py-1 rounded-lg bg-white/[0.025] hover:bg-white/[0.05] border border-white/[0.06] text-[11px] font-mono-code text-zinc-400 hover:text-zinc-200 transition-colors">
                      <Icon className="w-3 h-3 text-zinc-500 shrink-0" />
                      {slotName && <span className="text-zinc-500 shrink-0">{slotName}</span>}
                      <span className="truncate">{evt.title}</span>
                      <span className="text-[10px] text-zinc-600 shrink-0">{timeStr}</span>
                    </summary>
                    {evt.content && (
                      <pre className="mt-1.5 ml-2 p-2.5 rounded-lg bg-[#0d0d0f] border border-white/[0.06] font-mono-code text-[11px] text-zinc-400 whitespace-pre-wrap break-words max-h-52 overflow-y-auto leading-relaxed">
                        {evt.content}
                      </pre>
                    )}
                  </details>
                );
              }

              // Clean audit verdict card
              if (evt.kind === 'audit') {
                const passed =
                  evt.title.includes('通过') ||
                  evt.title.includes('PASS') ||
                  evt.content.includes('PASS');
                return (
                  <div
                    key={key}
                    className="rounded-xl bg-[#16161a] border border-white/[0.08] p-3.5 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                            passed ? 'bg-emerald-400' : 'bg-amber-400'
                          }`}
                        />
                        <span className="text-[12.5px] font-medium text-zinc-100 truncate">
                          {evt.title}
                        </span>
                        {evt.modelName && (
                          <span className="text-[10.5px] font-mono-code text-zinc-500">
                            {evt.modelName}
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => onOpenInspector('audit')}
                        className="inline-flex items-center gap-1 text-[11.5px] text-zinc-300 hover:text-white transition-colors shrink-0"
                      >
                        查看 Diff 与审计报告
                        <ArrowRight className="w-3 h-3" />
                      </button>
                    </div>
                    {evt.content && (
                      <p className="text-[12px] text-zinc-400 whitespace-pre-wrap leading-relaxed line-clamp-4">
                        {evt.content}
                      </p>
                    )}
                  </div>
                );
              }

              // Warning / Error
              if (evt.kind === 'warning' || evt.kind === 'error') {
                const isErr = evt.kind === 'error';
                return (
                  <div
                    key={key}
                    className={`rounded-xl border px-3.5 py-2.5 space-y-1 ${
                      isErr
                        ? 'bg-rose-500/[0.06] border-rose-500/25 text-rose-200'
                        : 'bg-amber-500/[0.05] border-amber-500/25 text-amber-200'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 text-[12px] font-medium">
                        {isErr ? (
                          <AlertCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                        ) : (
                          <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                        )}
                        <span>{evt.title}</span>
                      </div>
                      <span className="text-[10px] font-mono-code opacity-60 shrink-0">
                        {timeStr}
                      </span>
                    </div>
                    {evt.content && (
                      <pre className="font-mono-code text-[11px] opacity-85 whitespace-pre-wrap break-words max-h-40 overflow-y-auto">
                        {evt.content}
                      </pre>
                    )}
                  </div>
                );
              }

              // Phase / Delta default card
              return (
                <div
                  key={key}
                  className="rounded-xl bg-[#151519] border border-white/[0.06] px-3.5 py-2.5 space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="w-1.5 h-1.5 rounded-full bg-zinc-400 shrink-0" />
                      {slotName && !evt.modelName && (
                        <span className="text-[11px] font-medium text-zinc-400 shrink-0">
                          {slotName}
                        </span>
                      )}
                      <span className="text-[12.5px] font-medium text-zinc-200 truncate">
                        {evt.title}
                      </span>
                      {evt.modelName && (
                        <span className="text-[10.5px] font-mono-code text-zinc-500 truncate">
                          {evt.modelName}
                        </span>
                      )}
                    </div>
                    <span className="text-[10px] font-mono-code text-zinc-600 shrink-0">
                      {timeStr}
                    </span>
                  </div>
                  {evt.content && (
                    <p className="text-[12px] text-zinc-400 whitespace-pre-wrap break-words leading-relaxed">
                      {evt.content}
                    </p>
                  )}
                </div>
              );
            })
          )}

          {isRunning && events.length > 0 && (
            <div className="flex items-center gap-2 px-2 py-2 text-[11.5px] text-zinc-500">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-zinc-400" />
              <span>{run.statusMessage || '正在执行中...'}</span>
            </div>
          )}
        </div>

        <div ref={bottomRef} />
        </div>
      </div>

      {/* Sticky Bottom Follow-Up Composer (outside scroll container) */}
      {humanNode && waiting?.kind === 'human' ? (
        <div className="min-h-0 shrink overflow-y-auto px-4 py-3">
          <div className="max-w-3xl mx-auto">
            <HumanInputCard key={waiting.requestId} node={humanNode} requestId={waiting.requestId} run={run} />
          </div>
        </div>
      ) : <div className="shrink-0 border-t border-white/[0.07] bg-[#121215]/95 backdrop-blur-sm px-6 py-3">
          <div className="max-w-3xl mx-auto">
            {queue.length > 0 && (
              <section className="rounded-xl bg-[#16161a] border border-white/[0.09] mb-2.5 p-2.5 space-y-1.5">
                <h3 className="text-xs font-semibold text-zinc-200">待执行消息队列 ({queue.length})</h3>
                <ol className="max-h-[min(25vh,12rem)] space-y-1 overflow-y-auto">
                  {queue.map((message, index) => (
                    <li key={message.id} className="flex min-w-0 items-center gap-2 rounded-lg bg-white/[0.04] px-2 py-1.5 text-xs">
                      <span className="shrink-0 tabular-nums text-zinc-500">#{index + 1}</span>
                      {queueEdit?.id === message.id ? (
                        <>
                          <textarea
                            autoFocus
                            aria-label="编辑排队消息"
                            rows={1}
                            value={queueEdit.prompt}
                            disabled={savingQueueEdit}
                            onChange={(event) => setQueueEdit({ ...queueEdit, prompt: event.target.value })}
                            onKeyDown={(event) => {
                              if (event.nativeEvent.isComposing) return;
                              if (event.key === 'Escape') setQueueEdit(null);
                              if (event.key === 'Enter' && !event.shiftKey) {
                                event.preventDefault();
                                void saveQueuedPrompt();
                              }
                            }}
                            className="min-w-0 flex-1 resize-y rounded-md border border-white/15 bg-black/25 px-2 py-1 text-zinc-100"
                          />
                          <button type="button" disabled={!queueEdit.prompt.trim() || savingQueueEdit} onClick={() => void saveQueuedPrompt()} className={QUEUE_ICON_BUTTON}>保存</button>
                          <button type="button" onClick={() => setQueueEdit(null)} className={QUEUE_ICON_BUTTON}>取消</button>
                        </>
                      ) : (
                        <>
                          <button type="button" onClick={() => setQueueEdit({ id: message.id, prompt: message.prompt })} title={message.prompt} className="min-w-0 flex-1 truncate text-left text-zinc-200 hover:text-white">
                            {message.prompt}
                          </button>
                          <div className="flex shrink-0 items-center gap-0.5">
                            <button type="button" aria-label="编辑消息" title="编辑消息" onClick={() => setQueueEdit({ id: message.id, prompt: message.prompt })} className={QUEUE_ICON_BUTTON}>
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                            {queue.length > 1 && (
                              <>
                                <button type="button" aria-label="上移消息" title="上移消息" disabled={index === 0} onClick={() => void onUpdateQueuedMessage(message.id, { direction: 'up' })} className={QUEUE_ICON_BUTTON}><ArrowUp className="h-3.5 w-3.5" /></button>
                                <button type="button" aria-label="下移消息" title="下移消息" disabled={index === queue.length - 1} onClick={() => void onUpdateQueuedMessage(message.id, { direction: 'down' })} className={QUEUE_ICON_BUTTON}><ArrowDown className="h-3.5 w-3.5" /></button>
                              </>
                            )}
                            {isMidRunQueueMode && (
                              <button type="button" onClick={() => void onSteerQueuedMessage(message.id)} className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-amber-300 hover:bg-amber-400/10">
                                <Zap className="h-3.5 w-3.5" />立即插话
                              </button>
                            )}
                            <button type="button" aria-label="删除排队消息" title="删除排队消息" onClick={() => void onRemoveQueuedMessage(message.id)} className={QUEUE_ICON_BUTTON}><X className="h-3.5 w-3.5" /></button>
                          </div>
                        </>
                      )}
                    </li>
                  ))}
                </ol>
              </section>
            )}
            <div role="group" aria-label="对话输入框" className="relative rounded-2xl bg-[#18181c] border border-white/[0.09] focus-within:border-white/20 shadow-xl shadow-black/40 p-2.5 transition-colors">
              <AtFileAutocompletePopover
                open={followUpCtx.isAutocompleteOpen}
                query={followUpCtx.activeQuery}
                candidates={followUpCtx.candidates}
                loading={followUpCtx.loadingFiles}
                activeIndex={followUpCtx.activeIndex}
                placement="top"
                onHoverIndex={followUpCtx.setActiveIndex}
                onSelect={followUpCtx.handleSelectFile}
                onClose={followUpCtx.closeAutocomplete}
              />

              <ComposerChipsRow
                attachments={followUpAttachments}
                pinnedFiles={followUpPinnedFiles}
                onRemoveAttachment={followUpCtx.removeAttachment}
                onRemovePinnedFile={followUpCtx.removePinnedFile}
              />

              <textarea
                ref={followUpCtx.textareaRef}
                rows={2}
                value={followUpPrompt}
                readOnly={submittingFollowUp}
                onChange={followUpCtx.handleTextChange}
                onPaste={(e) => void followUpCtx.handlePaste(e)}
                onClick={(e) =>
                  followUpCtx.syncAtFromElement(followUpPrompt, e.currentTarget.selectionStart)
                }
                onKeyDown={(e) =>
                  followUpCtx.handleKeyDown(e, () => void handleSendFollowUp('queue'), canSendFollowUp,
                    isMidRunQueueMode ? () => void handleSendFollowUp('steer') : undefined)
                }
                placeholder={composerPlaceholder}
                className="w-full bg-transparent text-[13px] leading-relaxed text-zinc-100 placeholder-zinc-500 resize-none focus:outline-none px-1 py-0.5"
              />

              <div className="mt-2 pt-2 border-t border-white/[0.06] flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1 min-w-0">
                  <ComposerAttachActions
                    hasRepo={Boolean(run.repoPath?.trim())}
                    imageCount={followUpAttachments.length}
                    pinnedCount={followUpPinnedFiles.length}
                    fileInputRef={followUpCtx.fileInputRef}
                    onFileInputChange={(e) => void followUpCtx.handleFileInputChange(e)}
                    onOpenImagePicker={followUpCtx.openImagePicker}
                    onTriggerAt={followUpCtx.triggerAtButton}
                  />
                </div>

                <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
                {showSendActions && isMidRunQueueMode && (
                  <button type="button" disabled={!canSendFollowUp} onClick={() => void handleSendFollowUp('steer')}
                    title="立即插话 (Ctrl+Shift+Enter)" className="inline-flex h-7 items-center gap-1 rounded-full border border-amber-400/25 px-2.5 text-xs text-amber-300 hover:bg-amber-400/10 disabled:opacity-30">
                    <Zap className="h-3.5 w-3.5" />立即插话
                  </button>
                )}
                {showSendActions && <button
                  type="button"
                  onClick={() => void handleSendFollowUp('queue')}
                  disabled={!canSendFollowUp}
                  title={isMidRunQueueMode ? '加入队列 (Enter)' : '发送消息 (Enter)'}
                  aria-label={isMidRunQueueMode ? '加入队列' : '发送消息'}
                  className="h-7 min-w-7 gap-1 px-2 rounded-full bg-zinc-100 text-xs text-zinc-950 hover:bg-white disabled:opacity-30 disabled:cursor-not-allowed flex items-center justify-center transition-all shrink-0"
                >
                  {submittingFollowUp ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <ArrowUp className="w-3.5 h-3.5 stroke-[2.25]" />
                  )}
                  {isMidRunQueueMode && '加入队列'}
                </button>}
                {isRunning && (
                  <button type="button" onClick={onStopRun} aria-label="停止任务" title="停止当前任务，保留进度以便继续"
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-zinc-100 text-zinc-950 transition-colors hover:bg-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-400">
                    <Square className="h-3.5 w-3.5" fill="currentColor" aria-hidden="true" />
                  </button>
                )}
                </div>
              </div>
            </div>
            <div className="px-2 pt-2.5 flex justify-center">
              <TokenTelemetryBar metrics={run.usageMetrics} />
            </div>
          </div>
        </div>}
    </div>
  );
};
