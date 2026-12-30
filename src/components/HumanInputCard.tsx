import { useMemo, useState } from 'react';
import { ArrowRight, Loader2, UserRound } from 'lucide-react';
import { MAX_HUMAN_REPLY, type WorkflowNode } from '../../electron/core/workflowGraph.ts';
import type { TaskRun } from '../types/ipc';

function upstreamContext(run: TaskRun, node: WorkflowNode) {
  const graph = run.workflowGraph!;
  const round = run.rounds[run.currentRoundIndex];
  const lines: string[] = [];
  let workspace = false;
  for (const edge of graph.edges.filter(item => item.target === node.id)) {
    const source = run.workflowRuntime?.outputs[edge.source];
    const label = graph.nodes.find(item => item.id === edge.source)?.title;
    const plan = source?.plan;
    let text: string | undefined;
    if (edge.targetPort === 'task') text = source?.task;
    if (edge.targetPort === 'directive') text = source?.directive;
    if (edge.targetPort === 'plan' && plan) {
      text = [plan.summary, plan.interfaceContract, ...plan.rounds.map(item => item.objective)].filter(Boolean).join('\n');
    }
    if (edge.targetPort === 'workspace') {
      workspace = true;
      const logs = source?.workspace?.verifications.map(log => log.text) ?? [];
      text = [...new Set([run.nodeStates?.[edge.source]?.summary, ...logs])].filter(Boolean).join('\n');
    }
    if (source?.humanReply && (edge.targetPort === 'task' || edge.targetPort === 'plan'))
      text = [text, '人工回复：' + source.humanReply].filter(Boolean).join('\n');
    if (text) lines.push(label + '\n' + text);
  }
  if (workspace && round) {
    lines.push(round.changedFiles?.length ? '本轮文件变更\n' + round.changedFiles.join('\n') : '本轮暂无文件变更');
    if (round.diffPreview) lines.push(round.diffPreview);
  }
  return lines.join('\n\n');
}

export function HumanInputCard({ run, requestId, node }: { run: TaskRun; requestId: string; node: WorkflowNode }) {
  const [reply, setReply] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const required = node.config.requireHumanReply !== false;
  const context = useMemo(() => upstreamContext(run, node), [run, node]);
  const canSubmit = !pending && (!required || !!reply.trim());
  const submit = async () => {
    if (!canSubmit) return;
    setPending(true);
    setError('');
    try {
      await window.aiHub.submitHumanInput(run.id, requestId, reply);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPending(false);
    }
  };
  return (
    <section data-human-input aria-label="人类节点" className="max-h-[58vh] overflow-y-auto rounded-xl border border-amber-300/25 bg-[#1c1917] p-3.5 text-xs">
      <div className="flex items-center gap-2 text-amber-200">
        <UserRound size={15} className="shrink-0" />
        <strong className="truncate" title={node.title}>{node.title}</strong>
        <span className="ml-auto shrink-0 text-[11px] text-amber-200/80">
          {run.rounds.length ? `第 ${run.currentRoundIndex + 1} 轮` : '规划阶段'} · {required ? '待回复' : '待确认'}
        </span>
      </div>
      <p className="mt-2 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-zinc-100">
        {node.config.humanPrompt?.trim() || (required ? '请填写下一步的处理意见。' : '请核对上游结果，确认后继续。')}
      </p>
      {context && <details className="mt-2 text-zinc-400">
        <summary className="cursor-pointer hover:text-zinc-100">查看上游内容</summary>
        <pre className="mt-2 max-h-44 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-black/25 p-2.5 text-[11.5px] text-zinc-300">{context}</pre>
      </details>}
      <textarea aria-label="人工回复" required={required} disabled={pending} maxLength={MAX_HUMAN_REPLY}
        className="mt-3 w-full resize-y rounded-lg border border-white/10 bg-[#121215] p-2.5 text-[13px] text-zinc-100 outline-none focus:border-amber-300/60"
        rows={3} value={reply} placeholder={required ? '输入回复…' : '可补充意见，留空直接确认…'}
        onChange={e => setReply(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void submit();
          }
        }} />
      {error && <p role="alert" className="mt-1 text-red-300">{error}</p>}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] text-zinc-400">回复将发送给下游模型，请勿填写密钥。</span>
        <button type="button" data-human-submit disabled={!canSubmit} onClick={() => void submit()}
          className="ml-auto inline-flex items-center gap-1.5 rounded-lg bg-amber-200 px-3 py-2 font-medium text-zinc-950 hover:bg-amber-100 disabled:opacity-40">
          {pending ? '提交中…' : required || reply.trim() ? '提交回复并继续' : '确认继续'}
          {pending ? <Loader2 size={14} className="animate-spin" /> : <ArrowRight size={14} />}
        </button>
      </div>
    </section>
  );
}
