import { extractJsonObject } from './jsonExtract.ts';
import type { FinalAuditReport } from './types.ts';

type AuditVerdict = Pick<FinalAuditReport, 'passed'> &
  Partial<Omit<FinalAuditReport, 'passed' | 'timestamp' | 'auditorModel'>>;

function validVerdict(value: unknown): value is AuditVerdict {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return typeof row.passed === 'boolean'
    && ['executiveSummary', 'algorithmicComplexityVerdict', 'securityAndConcurrencyVerdict']
      .every(key => row[key] === undefined || typeof row[key] === 'string')
    && (row.residualRisks === undefined ||
      (Array.isArray(row.residualRisks) && row.residualRisks.every(item => typeof item === 'string')));
}

export function parseFinalAudit(text: string): AuditVerdict {
  const value = extractJsonObject<unknown>(text, undefined);
  if (!validVerdict(value)) throw new Error('终审回复缺少有效结构');
  return value;
}

// Old records may contain raw model JSON. Preserve readable details without certifying malformed reports.
export function normalizeStoredFinalAudit(value: FinalAuditReport): FinalAuditReport {
  const text = (field: unknown) => typeof field === 'string' ? field : '';
  const valid = validVerdict(value);
  const summary = text(value.executiveSummary);
  return {
    timestamp: text(value.timestamp),
    auditorModel: text(value.auditorModel),
    passed: valid && value.passed,
    executiveSummary: valid ? summary : ['历史终审记录格式异常，请重新核验。', summary].filter(Boolean).join(' '),
    algorithmicComplexityVerdict: text(value.algorithmicComplexityVerdict),
    securityAndConcurrencyVerdict: text(value.securityAndConcurrencyVerdict),
    residualRisks: Array.isArray(value.residualRisks) ? value.residualRisks.filter(item => typeof item === 'string') : [],
  };
}
