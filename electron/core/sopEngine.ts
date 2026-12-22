import crypto from 'node:crypto';
import path from 'node:path';
import { routeWorkflow, supportsWorkflowSop } from './workflowCatalog.ts';
import type { HubDatabase } from './db.ts';
import type {
  SopEvolutionStage,
  SopPhaseStep,
  SopPlaybook,
  SopSlotDef,
  SopTraceRecord,
  TaskRun,
} from './types.ts';

const PASS_STOPWORDS = new Set([
  'the',
  'to',
  'on',
  'in',
  'for',
  'at',
  'by',
  'of',
  'all',
  'audit',
  'gate',
  'test',
  'tests',
  'round',
  'ok',
  'true',
  'false',
  'through',
  'and',
  'or',
  'is',
  'as',
]);

/**
 * Technical / protocol keywords that belong to the invariant workflow structure
 * rather than variable domain entity identifiers (like `orders` / `users`).
 */
const INVARIANT_TECH_WORDS = new Set([
  'rest',
  'crud',
  'api',
  'apis',
  'http',
  'https',
  'json',
  'yaml',
  'yml',
  'xml',
  'sql',
  'nosql',
  'sqlite',
  'postgres',
  'mysql',
  'redis',
  'graphql',
  'grpc',
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'typescript',
  'javascript',
  'python',
  'node',
  'react',
  'vue',
  'vite',
  'electron',
  'tailwind',
  'css',
  'html',
  'git',
  'ssh',
  'scp',
  'sftp',
  'cli',
  'sdk',
  'ci',
  'cd',
  'db',
  'orm',
  'jwt',
  'oauth',
  'e2e',
  'ui',
  'ux',
  'dom',
  'ipc',
  'docker',
  'k8s',
  'npm',
  'pnpm',
  'yarn',
  'pip',
  'readme',
  'changelog',
  'lint',
  'eslint',
  'prettier',
  'vitest',
  'jest',
  'pytest',
  'etl',
  'csv',
  'parquet',
  'rclone',
  'oss',
  'cos',
  's3',
  'gpu',
  'cuda',
  'train',
  'finetune',
  'eval',
  'checkpoint',
  'autodl',
  'deepseek',
  'carbon',
  'neon',
  'sol',
  'astra',
  'sop',
  'skill',
  'sim',
  'sync',
  'incomplete',
  'env',
  'error',
  'password',
  'passwd',
  'pass',
  'token',
  'secret',
  'push',
  'publish',
  'release',
  'drop',
  'truncate',
  'delete',
  'shutdown',
  'poweroff',
  'rm',
]);

export const DESTRUCTIVE_ACTION_REGEX =
  /git\s+push|\bpublish\b|\brelease\b|\bdrop\b|\btruncate\b|\bdelete\b|\brm\s+-rf?\b|\bshutdown\b|\bpoweroff\b|销毁|删除|关闭实例|关机|释放实例|覆盖|推送线上|发布线上|停机/i;

/**
 * Strict in-memory secret vault:
 * Raw passwords / tokens are NEVER persisted to SQLite or telemetry logs.
 * They live only in RAM keyed by runId, get injected into child process env as
 * HUB_SECRET_1..N, and are scrubbed from all logs & wiped once the run completes.
 */
export class SecretVault {
  private secretsByRun = new Map<string, Map<string, string>>();

  extractAndMask(
    runId: string,
    text: string,
  ): { maskedText: string; secretCount: number; envKeys: string[] } {
    if (!text) return { maskedText: text, secretCount: 0, envKeys: [] };

    let runMap = this.secretsByRun.get(runId);
    if (!runMap) {
      runMap = new Map<string, string>();
    }

    const valueToKey = new Map<string, string>();
    for (const [k, v] of runMap.entries()) {
      valueToKey.set(v, k);
    }

    const registerSecret = (rawVal: string): string => {
      const cleaned = rawVal;
      if (!cleaned || /^\$HUB_SECRET_\d+$/.test(cleaned)) {
        return rawVal;
      }
      const existing = valueToKey.get(cleaned);
      if (existing) {
        return `$${existing}`;
      }
      const nextIndex = runMap!.size + 1;
      const envKey = `HUB_SECRET_${nextIndex}`;
      runMap!.set(envKey, cleaned);
      valueToKey.set(cleaned, envKey);
      return `$${envKey}`;
    };

    // Parse the key and the complete value together. A value can contain
    // spaces, separators, escaped quotes or labels of its own.
    const label = /(?:\b(?:[a-z0-9]+[_-])*(?:password|passwd|token|api[_-]?key|secret|pass)\b["'`”’]?(?:[ \t]*(?:[:=：]|is\b)[ \t]*|[ \t]+)|(?:密码|密钥)["'`”’]?[ \t]*[:：=是为]?[ \t]*|\bBearer[ \t]+)/gi;
    const quotes: Record<string, string> = { '"':'"', "'":"'", '`':'`', '“':'”', '‘':'’' };
    let masked = '';
    let cursor = 0;
    for (let match; (match = label.exec(text)) !== null;) {
      const prefix = match[0];
      const start = label.lastIndex;
      const closing = quotes[text[start]];
      // Assignment, quoted values and Bearer tokens always take priority.
      // A bare label may instead be part of a UI requirement. Keep scanning
      // that phrase, since it can contain a second label with a real value.
      const prose = !closing && text[match.index - 1] !== '-' &&
        /^(?:密码|密钥|password|passwd|token|api[_-]?key|secret|pass)\s*$/i.test(prefix);
      if (prose) {
        const tail = text.slice(start, start + 48);
        if (/^(?:密码|密钥)$/.test(prefix) && /^\p{Script=Han}/u.test(tail)) continue;
        if (/^(?:计数|统计|数目|预算|用量|消耗|输入|重置|管理|校验|验证|显示|隐藏|页面|字段|长度|格式|过期|刷新|有效期)/.test(tail)
          || /^(?:field|input|visibility|reset|manager|management|policy|validation|strength|confirmation|recovery|button|toggle|rules?|length|form|page|requirements?|change|indicator|count(?:er|ing)?|usage|budget|limit|cost|expiry|expiration|refresh|rotation|storage|settings?)(?=$|[\s,，;；。]|[.!?](?:\s|$))/i.test(tail)) continue;
        if (/^pass\b/i.test(prefix) && PASS_STOPWORDS.has(tail.split(/\s/, 1)[0].toLowerCase())) continue;
      }
      let end = start;
      if (closing) {
        end++;
        while (end < text.length && text[end] !== closing && !/[\n\r]/.test(text[end])) {
          if (text[end] === '\\' && end + 1 < text.length) end++;
          end++;
        }
      } else {
        while (end < text.length && !/[\s,，;；"'`“”‘’()（）}\]]/.test(text[end])) end++;
      }
      const valueStart = start + (closing ? 1 : 0);
      const value = text.slice(valueStart, end);
      label.lastIndex = end + (closing && text[end] === closing ? 1 : 0);
      if (!value) continue;
      const raw = closing ? value.replaceAll('\\' + closing, closing) : value;
      masked += text.slice(cursor, valueStart) + registerSecret(raw);
      cursor = end;
    }
    masked += text.slice(cursor);

    if (runMap.size > 0) {
      this.secretsByRun.set(runId, runMap);
    }

    return {
      maskedText: masked,
      secretCount: runMap.size,
      envKeys: [...runMap.keys()],
    };
  }

  getEnvForRun(runId: string): Record<string, string> {
    const runMap = this.secretsByRun.get(runId);
    if (!runMap || runMap.size === 0) return {};
    const env: Record<string, string> = {};
    for (const [k, v] of runMap.entries()) {
      env[k] = v;
    }
    return env;
  }

  scrubText(runId: string, text: string): string {
    if (!text) return text;
    const runMap = this.secretsByRun.get(runId);
    if (!runMap || runMap.size === 0) return text;
    let out = text;
    for (const [envKey, rawVal] of runMap.entries()) {
      if (rawVal.length >= 2 && out.includes(rawVal)) {
        out = out.split(rawVal).join(`$${envKey}`);
      }
    }
    return out;
  }

  clearRun(runId: string): void {
    this.secretsByRun.delete(runId);
  }
}

export const secretVault = new SecretVault();

export interface ExtractedVar {
  placeholder: '<URL>' | '<PATH>' | '<HOST>' | '<VER>' | '<IDENT>' | '<NUM>' | '<SECRET>';
  value: string;
}

export interface StructuralAnalysis {
  skeleton: string;
  tokens: string[];
  extractedVars: ExtractedVar[];
}

export interface IntentSignature {
  fingerprint: string;
  skeleton: string;
  actions: string[];
  keywords: string[];
  extractedVars: ExtractedVar[];
  suggestedName: string;
  hasDestructiveStep: boolean;
}

/**
 * Domain-agnostic universal action primitives covering coding, testing,
 * release engineering, database migrations, data pipelines, and remote/DevOps tasks.
 */
const ACTION_PRIMITIVE_PATTERNS: Array<{ tag: string; label: string; regex: RegExp; keywords: string[] }> = [
  {
    tag: 'scaffold_module',
    label: '模块脚手架生成',
    regex: /脚手架|初始化|新增.*模块|生成.*模块|创建.*模块|scaffold|boilerplate|\bcrud\b/i,
    keywords: ['模块', 'crud', '脚手架', 'scaffold'],
  },
  {
    tag: 'api_endpoint',
    label: '接口与控制器开发',
    regex: /接口|控制器|controller|endpoint|router|路由|\brest\b|graphql|\bapi\b/i,
    keywords: ['接口', '控制器', 'rest', 'api'],
  },
  {
    tag: 'unit_test',
    label: '参数校验与单测编写',
    regex: /单测|单元测试|参数校验|测试|spec|\btest\b|jest|vitest|pytest|e2e/i,
    keywords: ['单测', '参数校验', '测试', 'test'],
  },
  {
    tag: 'refactor_clean',
    label: '代码重构与整理',
    regex: /重构|优化|清理|refactor|cleanup|lint|格式化/i,
    keywords: ['重构', '优化', 'refactor'],
  },
  {
    tag: 'build_release',
    label: '版本构建与发布',
    regex: /打包|构建|发布|changelog|版本|release|\bbuild\b|publish|git\s+push/i,
    keywords: ['打包', '发布', 'changelog', 'release'],
  },
  {
    tag: 'db_migration',
    label: '数据库迁移与校验',
    regex: /数据库|迁移|schema|migration|\bsql\b|表结构|索引|\bdrop\b|\btruncate\b/i,
    keywords: ['数据库', '迁移', 'migration', 'schema'],
  },
  {
    tag: 'data_pipeline',
    label: '数据处理与实验流水线',
    regex: /数据清洗|转换脚本|\betl\b|csv|parquet|批处理|pipeline|训练|\btrain\b|微调|finetune/i,
    keywords: ['数据清洗', '脚本', 'pipeline', '训练'],
  },
  {
    tag: 'remote_exec',
    label: '远程环境执行',
    regex: /\bssh\b|远程|服务器|主机|算力|实例|容器|docker|k8s|部署|deploy/i,
    keywords: ['ssh', '远程', '部署', '实例'],
  },
  {
    tag: 'artifact_sync',
    label: '产物拉取与同步校验',
    regex: /拉取|拉回|回传|回收|同步|上传|下载|备份|rclone|bypy|oss|s3|artifact|checkpoint|权重/i,
    keywords: ['拉取', '同步', '回传', '产物'],
  },
  {
    tag: 'destructive_cleanup',
    label: '高危/不可逆变更与清理',
    regex: DESTRUCTIVE_ACTION_REGEX,
    keywords: ['清理', '覆盖', '发布', '关机', '删除'],
  },
];

/**
 * Replaces concrete entities (URLs, paths, hosts, versions, domain identifiers,
 * quoted strings, numbers, and secret placeholders) with typed placeholders so
 * structural patterns across different modules/targets align cleanly.
 */
export function extractStructuralSkeleton(instruction: string): StructuralAnalysis {
  const extractedVars: ExtractedVar[] = [];
  let s = (instruction || '').trim();

  // Strip test simulation tags when computing structural similarity
  s = s.replace(/\[SIM_[A-Z0-9_]+\]/g, ' ').trim();

  // 1. Secret placeholders
  s = s.replace(/\$HUB_SECRET_\d+/g, (m) => {
    extractedVars.push({ placeholder: '<SECRET>', value: m });
    return ' <SECRET> ';
  });

  // 2. URLs
  s = s.replace(/https?:\/\/[^\s,，;；]+/gi, (m) => {
    extractedVars.push({ placeholder: '<URL>', value: m });
    return ' <URL> ';
  });

  // 3. File paths (POSIX / Windows)
  s = s.replace(/(?:[a-zA-Z]:\\[^\s,，;；]+|(?:[\w.-]+\/)+[\w.-]+)/g, (m) => {
    extractedVars.push({ placeholder: '<PATH>', value: m });
    return ' <PATH> ';
  });

  // 4. Hosts / IPv4 / user@host
  s = s.replace(/(?:\b[\w.-]+@[\w.-]+\b|\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b)/g, (m) => {
    extractedVars.push({ placeholder: '<HOST>', value: m });
    return ' <HOST> ';
  });

  // 5. Semantic versions (e.g. v1.2.3, 2.0.1)
  s = s.replace(/\bv?\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?\b/gi, (m) => {
    extractedVars.push({ placeholder: '<VER>', value: m });
    return ' <VER> ';
  });

  // 6. Quoted literals
  s = s.replace(/["'`]([^"'`]{1,64})["'`]|「([^」]{1,64})」/g, (_full, g1?: string, g2?: string) => {
    const val = (g1 || g2 || '').trim();
    if (val) {
      extractedVars.push({ placeholder: '<IDENT>', value: val });
    }
    return ' <IDENT> ';
  });

  // 7. Standalone numbers
  s = s.replace(/\b\d+\b/g, (m) => {
    extractedVars.push({ placeholder: '<NUM>', value: m });
    return ' <NUM> ';
  });

  // 8. Domain entity identifiers (Latin identifiers not in invariant tech keyword set)
  s = s.replace(/\b[A-Za-z][A-Za-z0-9_-]{1,40}\b/g, (word) => {
    if (INVARIANT_TECH_WORDS.has(word.toLowerCase())) {
      return word.toLowerCase();
    }
    extractedVars.push({ placeholder: '<IDENT>', value: word });
    return '<IDENT>';
  });

  const skeleton = s.replace(/\s+/g, ' ').trim();
  const tokens = tokenizeForSimilarity(skeleton);
  return { skeleton, tokens, extractedVars };
}

function tokenizeForSimilarity(skeleton: string): string[] {
  const tokenSet = new Set<string>();
  const lower = skeleton.toLowerCase();

  // Extract ASCII words & placeholders like <ident>, <path>
  const asciiMatches = lower.match(/<[a-z]+>|[a-z0-9_]+/g) || [];
  for (const t of asciiMatches) {
    if (t.length >= 2) tokenSet.add(t);
  }

  // Extract CJK character bigrams so Chinese structural patterns match accurately
  const cjkSegments = lower.match(/[\u4e00-\u9fff]+/g) || [];
  for (const seg of cjkSegments) {
    if (seg.length === 1) {
      tokenSet.add(seg);
    } else {
      for (let i = 0; i < seg.length - 1; i++) {
        tokenSet.add(seg.slice(i, i + 2));
      }
    }
  }

  return [...tokenSet];
}

export function computeStructuralSimilarity(a: string, b: string): number {
  const tokensA = new Set(tokenizeForSimilarity(a));
  const tokensB = new Set(tokenizeForSimilarity(b));
  if (tokensA.size === 0 || tokensB.size === 0) return 0;

  let intersection = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) intersection++;
  }
  const union = tokensA.size + tokensB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function computeIntentFingerprint(instruction: string): IntentSignature {
  const analysis = extractStructuralSkeleton(instruction);
  const actions: string[] = [];
  const actionLabels: string[] = [];
  const keywords = new Set<string>();

  for (const p of ACTION_PRIMITIVE_PATTERNS) {
    if (p.regex.test(instruction)) {
      actions.push(p.tag);
      actionLabels.push(p.label);
      for (const kw of p.keywords) {
        if (instruction.toLowerCase().includes(kw.toLowerCase())) {
          keywords.add(kw);
        }
      }
      keywords.add(p.keywords[0]);
    }
  }

  const hasDestructiveStep = actions.includes('destructive_cleanup');
  const sortedActions = [...new Set(actions)].sort();

  let fingerprint: string;
  let suggestedName: string;

  if (sortedActions.length > 0) {
    fingerprint = `workflow:${sortedActions.join('+')}`;
    const topLabels = [...new Set(actionLabels)].slice(0, 2).join('与');
    suggestedName = `${topLabels} SOP`;
  } else {
    const hash = crypto
      .createHash('sha1')
      .update(analysis.skeleton || instruction.slice(0, 80))
      .digest('hex')
      .slice(0, 10);
    fingerprint = `pattern:${hash}`;
    suggestedName = `通用自动化 SOP · ${instruction.slice(0, 18)}`;
  }

  return {
    fingerprint,
    skeleton: analysis.skeleton,
    actions: sortedActions,
    keywords: [...keywords],
    extractedVars: analysis.extractedVars,
    suggestedName,
    hasDestructiveStep,
  };
}

const PLACEHOLDER_META: Record<
  ExtractedVar['placeholder'],
  { baseKey: string; label: string; isSecret?: boolean }
> = {
  '<IDENT>': { baseKey: 'target_ident', label: '目标模块 / 实体标识' },
  '<PATH>': { baseKey: 'target_path', label: '目标文件路径' },
  '<URL>': { baseKey: 'target_url', label: '外部地址 URL' },
  '<HOST>': { baseKey: 'target_host', label: '目标主机 / 节点' },
  '<VER>': { baseKey: 'target_version', label: '版本号' },
  '<NUM>': { baseKey: 'param_num', label: '数值参数' },
  '<SECRET>': { baseKey: 'secret_ref', label: '敏感凭据 (内存脱敏注入)', isSecret: true },
};

/**
 * Multi-Trace Variable Slot Crystallizer (Trace2Skill / EvoSkill inspired):
 * Compares extracted typed variables across >=2 traces and promotes any
 * position whose concrete value varies across traces into a reusable SopSlotDef.
 */
export function diffTracesToSlots(traces: SopTraceRecord[]): SopSlotDef[] {
  if (traces.length === 0) return [];

  const analyses = traces.map((t) => extractStructuralSkeleton(t.instruction));
  const byType = new Map<ExtractedVar['placeholder'], Array<string[]>>();

  for (const a of analyses) {
    const grouped = new Map<ExtractedVar['placeholder'], string[]>();
    for (const v of a.extractedVars) {
      const list = grouped.get(v.placeholder) || [];
      if (!list.includes(v.value)) list.push(v.value);
      grouped.set(v.placeholder, list);
    }
    for (const [ph, vals] of grouped.entries()) {
      const matrix = byType.get(ph) || [];
      matrix.push(vals);
      byType.set(ph, matrix);
    }
  }

  const slots: SopSlotDef[] = [];
  for (const [ph, matrix] of byType.entries()) {
    const meta = PLACEHOLDER_META[ph];
    const maxPos = Math.max(...matrix.map((row) => row.length));
    for (let idx = 0; idx < maxPos; idx++) {
      const observed = [...new Set(matrix.map((row) => row[idx]).filter(Boolean))];
      if (observed.length === 0) continue;
      const variesAcrossTraces = observed.length >= 2;
      if (traces.length >= 2 && !variesAcrossTraces && ph !== '<SECRET>') {
        continue;
      }
      const key = idx === 0 ? meta.baseKey : `${meta.baseKey}_${idx + 1}`;
      slots.push({
        key,
        label: idx === 0 ? meta.label : `${meta.label} #${idx + 1}`,
        description: `从轨迹自动提炼，示例取值: ${observed.slice(0, 4).join(', ')}`,
        defaultValue: observed[observed.length - 1],
        isSecret: Boolean(meta.isSecret),
        required: true,
      });
    }
  }

  return slots;
}

export function sopProjectKey(repoPath: string): string {
  const resolved = path.resolve(repoPath);
  return crypto.createHash('sha256').update(process.platform === 'win32' ? resolved.toLowerCase() : resolved).digest('hex');
}

function triggerText(text: string) {
  return text.trim().replace(/^(?:请|帮我|再跑一次|再跑一遍|执行一下|执行|运行一下|运行)\s*/u, '')
    .replace(/[。！？!]+$/u, '').replace(/\s+/g, ' ').trim();
}

function sameRoutine(first: string, second: string) {
  const original = triggerText(first);
  const current = triggerText(second);
  if (original === current) return true;
  const template = (text: string) => text.replace(/\bv?\d+\.\d+(?:\.\d+)?\b/gi, '<version>');
  return original.length >= 10 && /版本|发版前|回归|测试|检查|\bversion\b/i.test(original)
    && template(original) === template(current);
}

export const unsafeWorkflowSopText = (text: string) => DESTRUCTIVE_ACTION_REGEX.test(text) || /\$HUB_SECRET_|上线|部署|清空|强制|推送|发版|\bdeploy\b/i.test(text);

export function matchWorkflowSop(db: HubDatabase, instruction: string, repoPath: string): SopPlaybook | null {
  const key = sopProjectKey(repoPath);
  const task = triggerText(instruction);
  if (task.length < 4 || unsafeWorkflowSopText(instruction)) return null;
  const matches = db.listSopPlaybooks().filter(sop => {
    if (!sop.authorizedForDeepseek || sop.ignoredByUser || !sop.steps.length || sop.projectKey !== key) return false;
    if (triggerText(sop.name) !== task && !sop.recentTraces.some(trace => sameRoutine(trace.instruction, instruction))) return false;
    if (sop.steps.some(step => step.isDestructive || unsafeWorkflowSopText(`${step.title} ${step.action}`))) return false;
    return sop.recentTraces.every(trace => !unsafeWorkflowSopText(trace.instruction) && supportsWorkflowSop(routeWorkflow({ instruction: trace.instruction }).graph));
  });
  return matches.length === 1 ? matches[0] : null;
}

function reviewText(run: TaskRun, value: string) {
  const scratch = crypto.randomUUID();
  try {
    const clean = secretVault.scrubText(run.id, value.replace(/\s+/g, ' ').trim());
    return secretVault.extractAndMask(scratch, clean).maskedText.replace(/\$HUB_SECRET_\d+/g, '[已脱敏]').slice(0, 180);
  } finally {
    secretVault.clearRun(scratch);
  }
}

function extractTraceFromRun(run: TaskRun): SopTraceRecord {
  const sig = computeIntentFingerprint(run.instruction);
  const changedPaths = new Set<string>();
  const auditPitfalls = new Set<string>();
  const checks = new Set<string>();

  if (run.executionMode === 'workflow_graph') {
    for (const audit of run.planAuditHistory ?? []) {
      for (const item of audit.findings) auditPitfalls.add(reviewText(run, `方案 · ${item.title} → ${item.suggestedFix || item.detail}`));
    }
  }

  for (const round of run.rounds || []) {
    for (const rev of round.crossReviews || []) {
      for (const f of rev.changedFiles || []) {
        changedPaths.add(f);
      }
      if (rev.workflowReports?.length) {
        for (const report of rev.workflowReports) {
          if (report.skipped) continue;
          const reviewer = report.workflowNodeTitle || report.modelDisplayName;
          for (const item of report.findings) {
            const decision = rev.consolidatedActionItems?.find(result => result.id === item.id);
            auditPitfalls.add(reviewText(run, `${reviewer} · ${item.title} → ${decision?.suggestedFix || item.suggestedFix || item.detail}`));
          }
          if (rev.gatePassed && report.approved && report.summary.trim()) checks.add(reviewText(run, `${reviewer} · ${report.summary}`));
        }
        continue;
      }
      for (const item of rev.consolidatedActionItems || []) {
        if (item.file === '(verification)') continue;
        const note = `[${item.category}] ${item.title}${item.suggestedFix ? ` → ${item.suggestedFix}` : ''}`;
        auditPitfalls.add(reviewText(run, note));
      }
    }
  }

  return {
    runId: run.id,
    instruction: run.instruction,
    actionPrimitives: sig.actions,
    changedPathPatterns: [...changedPaths].slice(0, 12),
    auditPitfalls: [...auditPitfalls].slice(0, 8).concat([...checks].slice(-4)),
    timestamp: new Date().toISOString(),
  };
}

export function synthesizeSopFromRun(run: TaskRun, authorized = false): SopPlaybook {
  const sig = computeIntentFingerprint(run.instruction);
  const trace = extractTraceFromRun(run);
  const now = new Date().toISOString();

  const steps: SopPhaseStep[] = [];
  if (run.plan && run.plan.rounds.length > 0) {
    for (let i = 0; i < run.plan.rounds.length; i++) {
      const r = run.plan.rounds[i];
      steps.push({
        id: `step-${i + 1}`,
        title: r.title,
        action: r.objective,
        isDestructive: DESTRUCTIVE_ACTION_REGEX.test(`${r.title} ${r.objective}`),
      });
    }
  } else {
    // Synthesize clean universal steps from detected action primitives
    let idx = 1;
    const nonDestructivePrims = sig.actions.filter((a) => a !== 'destructive_cleanup');
    if (nonDestructivePrims.length > 0) {
      const labelMap = new Map(ACTION_PRIMITIVE_PATTERNS.map((p) => [p.tag, p.label]));
      for (const prim of nonDestructivePrims) {
        steps.push({
          id: `step-${idx++}`,
          title: labelMap.get(prim) || prim,
          action: `按标准模板执行「${labelMap.get(prim) || prim}」并保留退出码与产物校验日志`,
          isDestructive: false,
          ...(prim === 'artifact_sync'
            ? {
                artifactCheckPaths: [
                  'ops-artifacts/output_manifest.json',
                  'ops-artifacts/deliverable_bundle.bin',
                ],
              }
            : {}),
        });
      }
    } else {
      steps.push({
        id: `step-${idx++}`,
        title: '执行标准化核心步骤与自检',
        action: run.instruction.slice(0, 200),
        isDestructive: false,
      });
    }
  }

  // Ensure any detected destructive / irreversible intent is separated into a guarded trailing step
  if (sig.hasDestructiveStep && !steps.some((s) => s.isDestructive)) {
    // Attach prerequisite artifact check on the previous non-destructive step if sync/release related
    if (
      sig.actions.includes('artifact_sync') &&
      steps.length > 0 &&
      !steps[steps.length - 1].artifactCheckPaths?.length
    ) {
      steps[steps.length - 1].artifactCheckPaths = [
        'ops-artifacts/output_manifest.json',
        'ops-artifacts/deliverable_bundle.bin',
      ];
    }
    steps.push({
      id: `step-${steps.length + 1}`,
      title: '执行高危/不可逆收尾操作',
      action: '经 Astra 高危步骤前置审计确认前置产物与状态完整后，安全执行最终不可逆操作。',
      isDestructive: true,
    });
  }

  const slots = diffTracesToSlots([trace]);
  const graph = run.executionMode === 'workflow_graph' ? run.workflowGraph : undefined;
  if (graph) {
    for (const step of steps) {
      step.title = reviewText(run, step.title);
      step.action = reviewText(run, step.action);
    }
  }

  return {
    id: `sop-${crypto.randomUUID().slice(0, 8)}`,
    version: 1,
    evolutionStage: authorized ? 'captured' : 'candidate',
    projectKey: graph ? sopProjectKey(run.repoPath) : undefined,
    name: graph ? reviewText(run, run.instruction).slice(0, 48) : sig.suggestedName,
    fingerprint: sig.fingerprint,
    skeleton: sig.skeleton,
    keywords: sig.keywords,
    description: graph ? `提炼自「${reviewText(run, graph.name)}」· 仅当前项目` : `自动提炼的通用标准作业程序（结构骨架：${sig.skeleton.slice(0, 90)}）`,
    authorizedForDeepseek: authorized,
    occurrenceCount: 1,
    ignoredByUser: false,
    slots,
    steps,
    pitfallsAndGuards: trace.auditPitfalls,
    stats: {
      successCount: 0,
      failCount: 0,
      savedFlagshipCalls: 0,
    },
    recentTraces: [trace],
    createdAt: now,
    updatedAt: now,
    sourceRunId: run.id,
  };
}

function findMatchingSopCandidate(
  sops: SopPlaybook[],
  sig: IntentSignature,
): SopPlaybook | null {
  // 1. Exact fingerprint match (must also have reasonable structural similarity or shared actions)
  const exact = sops.find((s) => s.fingerprint === sig.fingerprint);
  if (exact) return exact;

  // 2. Domain-agnostic structural skeleton Jaccard similarity (>= 0.45) or shared primitives (>=2 + sim >=0.30)
  let best: { sop: SopPlaybook; score: number } | null = null;
  for (const sop of sops) {
    const candidateSkeletons = [
      sop.skeleton || '',
      ...(sop.recentTraces || []).map((t) => extractStructuralSkeleton(t.instruction).skeleton),
    ].filter(Boolean);

    let maxSim = 0;
    for (const sk of candidateSkeletons) {
      const sim = computeStructuralSimilarity(sig.skeleton, sk);
      if (sim > maxSim) maxSim = sim;
    }

    const sopActions = sop.fingerprint.startsWith('workflow:')
      ? sop.fingerprint.slice('workflow:'.length).split('+').filter(Boolean)
      : [];
    const sharedActions = sig.actions.filter((a) => sopActions.includes(a)).length;

    const matched = maxSim >= 0.45 || (sharedActions >= 2 && maxSim >= 0.3);
    if (matched) {
      const score = maxSim + sharedActions * 0.12;
      if (!best || score > best.score) {
        best = { sop, score };
      }
    }
  }

  return best ? best.sop : null;
}

export function recordRunAndCheckSopTrigger(
  db: HubDatabase,
  run: TaskRun,
): TaskRun['sopSuggestion'] | undefined {
  const sig = computeIntentFingerprint(run.instruction);
  const trace = extractTraceFromRun(run);
  const projectKey = run.executionMode === 'workflow_graph' ? sopProjectKey(run.repoPath) : undefined;
  const allSops = db.listSopPlaybooks().filter(item => item.projectKey === projectKey);
  let sop = projectKey ? allSops.find(item => item.recentTraces.some(previous =>
    sameRoutine(previous.instruction, run.instruction))) : findMatchingSopCandidate(allSops, sig);
  if (projectKey && sop && (sop.authorizedForDeepseek || sop.ignoredByUser)) return;
  if (sop?.recentTraces.some(previous => previous.runId === run.id)) return run.sopSuggestion;

  if (!sop) {
    sop = synthesizeSopFromRun(run, false);
    sop = db.upsertSopPlaybook(sop);
  } else {
    const nextTraces = [...(sop.recentTraces || []), trace].slice(-5);
    const crystallizedSlots = diffTracesToSlots(nextTraces);
    const mergedPitfalls = [
      ...new Set([...trace.auditPitfalls, ...(sop.pitfallsAndGuards || [])]),
    ].slice(0, 12);
    const mergedKeywords = [...new Set([...(sop.keywords || []), ...sig.keywords])].slice(0, 14);

    sop = db.upsertSopPlaybook({
      ...sop,
      steps: projectKey ? synthesizeSopFromRun(run).steps : sop.steps,
      occurrenceCount: sop.occurrenceCount + 1,
      skeleton: sop.skeleton || sig.skeleton,
      keywords: mergedKeywords,
      slots: crystallizedSlots.length > 0 ? crystallizedSlots : sop.slots,
      pitfallsAndGuards: mergedPitfalls,
      recentTraces: nextTraces,
      sourceRunId: run.id,
    });
  }

  if (projectKey) run.sopCandidateId = sop.id;
  const threshold = Math.max(1, Number(run.switches.sopRepeatThreshold ?? 2));
  if (!sop.authorizedForDeepseek && !sop.ignoredByUser && sop.occurrenceCount >= threshold) {
    return {
      sopId: sop.id,
      sopName: sop.name,
      fingerprint: sop.fingerprint,
      occurrenceCount: sop.occurrenceCount,
    };
  }

  return undefined;
}

export function matchAuthorizedSop(db: HubDatabase, instruction: string): SopPlaybook | null {
  const authorized = db
    .listSopPlaybooks()
    .filter((s) => !s.projectKey && s.authorizedForDeepseek && !s.ignoredByUser);
  if (authorized.length === 0) return null;

  const sig = computeIntentFingerprint(instruction);
  const structuralMatch = findMatchingSopCandidate(authorized, sig);
  if (structuralMatch) return structuralMatch;

  // Fallback keyword overlap for manually imported SKILL.md SOPs
  const lower = instruction.toLowerCase();
  let best: { sop: SopPlaybook; hits: number } | null = null;
  for (const sop of authorized) {
    const hits = sop.keywords.filter((kw) => kw && lower.includes(kw.toLowerCase())).length;
    if (hits >= 3 && (!best || hits > best.hits)) {
      best = { sop, hits };
    }
  }
  return best ? best.sop : null;
}

/**
 * Exports a SopPlaybook into portable SKILL.md format (OpenSpace / Antigravity interop).
 */
export function exportSopToSkillMarkdown(sop: SopPlaybook): string {
  const lines: string[] = [
    '---',
    `name: ${sop.name}`,
    `description: ${sop.description.replace(/\r?\n/g, ' ')}`,
    `version: ${sop.version}`,
    `stage: ${sop.evolutionStage}`,
    `fingerprint: ${sop.fingerprint}`,
    `authorized: ${sop.authorizedForDeepseek ? 'true' : 'false'}`,
    '---',
    '',
    '## 触发条件',
    `- 指纹: \`${sop.fingerprint}\``,
    `- 关键词: ${sop.keywords.join(', ') || '(无)'}`,
    ...(sop.skeleton ? [`- 结构骨架: \`${sop.skeleton}\``] : []),
    '',
    '## 参数槽位',
    ...(sop.slots.length > 0
      ? sop.slots.map(
          (sl) =>
            `- \`{{${sl.key}}}\` (${sl.label}): ${sl.description || '动态参数'}${sl.isSecret ? ' [secret]' : ''}`,
        )
      : ['- (无显式可变槽位)']),
    '',
    '## 标准步骤',
    ...sop.steps.map((st, idx) => {
      const tag = st.isDestructive ? '[高危/不可逆 · 需前置审计]' : '[常规步骤]';
      const checks = st.artifactCheckPaths?.length
        ? ` (产物校验: ${st.artifactCheckPaths.join(', ')})`
        : '';
      return `${idx + 1}. **${tag}** ${st.title}: ${st.action.replace(/\r?\n/g, ' ')}${checks}`;
    }),
    '',
    '## 防坑护栏',
    ...(sop.pitfallsAndGuards.length > 0
      ? sop.pitfallsAndGuards.map((g) => `- ${g}`)
      : ['- 严格执行验收清单，禁止遗留 TODO / 未实现占位代码']),
    '',
  ];
  return lines.join('\n');
}

/**
 * Parses a SKILL.md document back into a valid SopPlaybook.
 */
export function parseSkillMarkdownToSop(markdown: string): SopPlaybook {
  const raw = (markdown || '').trim();
  const now = new Date().toISOString();

  const meta: Record<string, string> = {};
  let body = raw;
  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (fmMatch) {
    for (const line of fmMatch[1].split(/\r?\n/)) {
      const idx = line.indexOf(':');
      if (idx > 0) {
        const k = line.slice(0, idx).trim().toLowerCase();
        const v = line.slice(idx + 1).trim();
        meta[k] = v;
      }
    }
    body = fmMatch[2];
  }

  const sections = new Map<string, string[]>();
  let currentSec = '';
  for (const line of body.split(/\r?\n/)) {
    const h = line.match(/^##\s+(.+)$/);
    if (h) {
      currentSec = h[1].trim();
      sections.set(currentSec, []);
    } else if (currentSec) {
      sections.get(currentSec)!.push(line);
    }
  }

  let fingerprint = meta.fingerprint || '';
  let skeleton = '';
  const keywords: string[] = [];
  for (const line of sections.get('触发条件') || []) {
    const fp = line.match(/指纹[:：]\s*`?([^`\s]+)`?/);
    if (fp && !fingerprint) fingerprint = fp[1].trim();
    const sk = line.match(/结构骨架[:：]\s*`([^`]+)`/);
    if (sk) skeleton = sk[1].trim();
    const kw = line.match(/关键词[:：]\s*(.+)$/);
    if (kw) {
      for (const item of kw[1].split(/[,，]/)) {
        const c = item.trim();
        if (c && c !== '(无)') keywords.push(c);
      }
    }
  }

  const slots: SopSlotDef[] = [];
  for (const line of sections.get('参数槽位') || []) {
    const m = line.match(/\{\{([^}]+)\}\}`?\s*\(([^)]+)\)\s*[:：]?\s*(.*)$/);
    if (m) {
      const descRaw = m[3].trim();
      const isSecret = /\[secret\]/i.test(descRaw);
      slots.push({
        key: m[1].trim(),
        label: m[2].trim(),
        description: descRaw.replace(/\[secret\]/gi, '').trim(),
        isSecret,
        required: true,
      });
    }
  }

  const steps: SopPhaseStep[] = [];
  let stepIdx = 1;
  for (const line of sections.get('标准步骤') || []) {
    const trimmed = line.trim();
    if (!/^\d+\.\s+/.test(trimmed)) continue;
    const isDestructive =
      /高危|不可逆|destructive/i.test(trimmed) || DESTRUCTIVE_ACTION_REGEX.test(trimmed);
    const cleaned = trimmed
      .replace(/^\d+\.\s+/, '')
      .replace(/\*\*\[[^\]]+\]\*\*\s*/, '')
      .trim();
    const artifactMatch = cleaned.match(/\(产物校验[:：]\s*([^)]+)\)\s*$/);
    const artifactCheckPaths = artifactMatch
      ? artifactMatch[1]
          .split(/[,，]/)
          .map((x) => x.trim())
          .filter(Boolean)
      : undefined;
    const withoutCheck = artifactMatch ? cleaned.slice(0, artifactMatch.index).trim() : cleaned;
    const sepIdx = withoutCheck.search(/[:：]/);
    const title = sepIdx > 0 ? withoutCheck.slice(0, sepIdx).trim() : withoutCheck;
    const action = sepIdx > 0 ? withoutCheck.slice(sepIdx + 1).trim() : withoutCheck;

    steps.push({
      id: `step-${stepIdx++}`,
      title: title || `步骤 ${stepIdx - 1}`,
      action: action || title,
      isDestructive,
      ...(artifactCheckPaths?.length ? { artifactCheckPaths } : {}),
    });
  }

  const pitfallsAndGuards: string[] = [];
  for (const line of sections.get('防坑护栏') || []) {
    const m = line.trim().match(/^[-*]\s+(.+)$/);
    if (m && m[1].trim()) {
      pitfallsAndGuards.push(m[1].trim());
    }
  }

  const name = meta.name || '导入的 SKILL 剧本';
  const validStages: SopEvolutionStage[] = ['candidate', 'captured', 'fix', 'derived'];
  const parsedStage = validStages.includes(meta.stage as SopEvolutionStage)
    ? (meta.stage as SopEvolutionStage)
    : 'derived';
  const version = Math.max(1, Number.parseInt(meta.version || '1', 10) || 1);

  if (!fingerprint) {
    fingerprint = computeIntentFingerprint(`${name} ${keywords.join(' ')}`).fingerprint;
  }

  return {
    id: `sop-skill-${crypto.randomUUID().slice(0, 8)}`,
    version,
    evolutionStage: parsedStage,
    name,
    fingerprint,
    skeleton: skeleton || undefined,
    keywords: keywords.length > 0 ? keywords : [name],
    description: meta.description || `通过 SKILL.md 导入的通用 SOP：${name}`,
    authorizedForDeepseek: false,
    occurrenceCount: 1,
    ignoredByUser: false,
    slots,
    steps:
      steps.length > 0
        ? steps
        : [
            {
              id: 'step-1',
              title: name,
              action: meta.description || name,
              isDestructive: false,
            },
          ],
    pitfallsAndGuards,
    stats: {
      successCount: 0,
      failCount: 0,
      savedFlagshipCalls: 0,
    },
    recentTraces: [],
    createdAt: now,
    updatedAt: now,
  };
}
