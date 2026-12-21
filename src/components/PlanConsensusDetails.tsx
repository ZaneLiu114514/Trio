import { REVIEWER_BADGES } from '../constants/ui';
import type { TaskRun } from '../types/ipc';

export function PlanConsensusDetails({ run }: { run: TaskRun }) {
  const history = run.planAuditHistory;
  if (!history?.length) return null;

  const passed = run.planConsensusPassed;
  const graphReports = history.at(-1)?.workflowReports;
  const reviewName = graphReports ? `方案会审（${graphReports.length} 位审计员）` : typeof history.at(-1)?.claudeApproved === 'boolean'
    ? 'Claude × Gemini × GPT 三方方案共审'
    : 'Carbon × Astra 方案会审';
  const badge = history.some(entry => entry.waived)
    ? { label: `${reviewName}存在人工放行的阻断项`, color: 'border-amber-500/25 bg-amber-500/10 text-amber-200' }
    : passed === true
    ? { label: `${reviewName}已通过 (${history.length} 轮会审)`, color: 'border-emerald-500/25 bg-emerald-500/10 text-emerald-200' }
    : passed === false
      ? { label: `${reviewName}经 ${history.length} 轮会审未完全收敛，待人工裁决`, color: 'border-amber-500/25 bg-amber-500/10 text-amber-200' }
      : { label: `${reviewName}进行中 (已完成 ${history.length} 轮)`, color: 'border-white/10 text-zinc-300' };

  return (
    <details className="space-y-2 text-[11px]">
      <summary title="展开逐轮会审记录" className={`w-fit cursor-pointer rounded-md border px-2.5 py-1 ${badge.color}`}>
        {badge.label}
      </summary>
      <ol className="space-y-1.5">
        {history.map((entry, index) => (
          <li key={`${entry.timestamp}-${index}`} className="space-y-1 rounded-lg border border-white/[0.07] px-2.5 py-2 text-zinc-400">
            <p className="font-medium text-zinc-200">第 {entry.iteration} 轮{entry.waived ? ' · 未通过，人工放行' : ''}</p>
            {entry.workflowReports ? entry.workflowReports.map((report) =>
              <p key={report.workflowNodeId}>{report.workflowNodeTitle} · {report.approved ? '通过' : '退回'} · {report.summary}</p>
            ) : <>
              <p>Astra (GPT) · {entry.astraApproved ? '通过' : '退回'} · {entry.astraSummary}</p>
              {typeof entry.claudeApproved === 'boolean' && (
                <p>Claude · {entry.claudeApproved ? '通过' : '退回'} · {entry.claudeSummary}</p>
              )}
            </>}
            <p>
              Carbon (Gemini) · {entry.carbonConfirmedReady ? '确认就绪' : '待修订'}
              {entry.carbonRevised && ' · 已提交修订'}
              {entry.carbonSummary && ' · ' + entry.carbonSummary}
            </p>
            {entry.findings.map((finding) => (
              <div key={finding.id} className="pl-2 pt-1">
                <span className="text-zinc-300">
                  {REVIEWER_BADGES[finding.reviewer]?.name} · {finding.severity.toUpperCase()} · {finding.title}
                </span>
                {finding.detail && <p>{finding.detail}</p>}
                {finding.suggestedFix && <p>修订建议 · {finding.suggestedFix}</p>}
              </div>
            ))}
          </li>
        ))}
      </ol>
    </details>
  );
}
