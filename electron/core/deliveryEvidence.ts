import path from 'node:path';
import { type GitWorktreeManager, runGit, runShellVerification } from './gitWorktree.ts';
import type { DeliveryEvidence, TaskRun } from './types.ts';
import { allCodeGatesPassed, hasPlanOverride, hasSkippedChecks } from './workflowCatalog.ts';

const checkDirectory = /(^|\/)(?:__tests__|__snapshots__|tests?|specs?|e2e|cypress|\.github\/workflows|\.circleci|testdata|fixtures)\//i;
const checkConfig = /^(?:package(?:-lock)?\.json|yarn\.lock|pnpm-lock\.yaml|tsconfig(?:\..+)?\.json|conftest\.py|setup\.cfg|requirements.*\.txt|pyproject\.toml|pytest\.ini|tox\.ini|pom\.xml|build\.gradle(?:\.kts)?|Cargo\.toml|Makefile|(?:jest|vitest|playwright|cypress)\.config\..+|\.gitlab-ci\.yml)$/i;

function checkPath(file: string) {
  const name = file.slice(file.lastIndexOf('/') + 1);
  // A bare camel-case Test suffix is case-sensitive: latest.ts and contest.ts are not tests.
  return checkDirectory.test(file) || checkConfig.test(name)
    || /^(?:tests?|specs?)[._-]|[._-](?:specs?|tests?|cy|e2e)\./i.test(name)
    || /(?:Tests?|Specs?)\.[^.]+$/.test(name) || /^test.*\.py$/i.test(name);
}

// Also protect directly invoked checks with project-specific names. Only take
// the script operand, never source files mentioned in -e, --check or other args.
function scriptKey(file: string) {
  const key = path.posix.normalize(file.replace(/\\/g, '/'));
  return process.platform === 'win32' || process.platform === 'darwin' ? key.toLowerCase() : key;
}

function acceptanceScript(command: string) {
  const call = /^\s*(?:node|python(?:3(?:\.\d+)?)?|bash|sh|ruby|php|pwsh|powershell)(?:\.exe)?\s+(?:(?:--test|-File)\s+)?(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/i.exec(command);
  const file = call?.[1] ?? call?.[2] ?? call?.[3];
  if (!file || file.startsWith('-')) return;
  return scriptKey(file);
}

export async function runAcceptanceCheck(run: TaskRun, git: GitWorktreeManager, signal: AbortSignal,
  scrub: (value: string) => string, sha: string): Promise<NonNullable<DeliveryEvidence['baseline']>> {
  const copy = await git.createChildWorktree(run.repoPath, run.id, 'acceptance', sha);
  try {
    const result = await runShellVerification([run.acceptance!.command], copy.worktreePath, 90_000, signal);
    const clean = await runGit(['rev-parse', 'HEAD'], copy.worktreePath) === sha
      && !await runGit(['status', '--porcelain', '--untracked-files=no'], copy.worktreePath);
    const invalid = !clean || result.skipped || result.interrupted;
    const output = (clean ? '' : '校验期间已跟踪文件发生变化，结果无效。\n') + scrub(result.combinedOutput).slice(0, 8000);
    return { sha, status: invalid ? 'invalid' : result.passed ? 'passed' : 'failed', output };
  } finally {
    await git.removeChildWorktree(run.repoPath, copy.worktreePath, copy.branchName);
  }
}

export async function collectDeliveryEvidence(run: TaskRun, git: GitWorktreeManager, signal: AbortSignal,
  scrub: (value: string) => string, freshBaselineSha?: string): Promise<DeliveryEvidence> {
  const cwd = run.worktreePath;
  const sha = await runGit(['rev-parse', 'HEAD'], cwd);
  const changes = await runGit(['diff', '--no-renames', '--name-only', '--diff-filter=MDT', '-z', run.baselineSha, sha], cwd);
  const script = acceptanceScript(run.acceptance?.command ?? '');
  const changedChecks = changes.split('\0').filter(file => checkPath(file) || (script && scriptKey(file) === script));
  const evidence: DeliveryEvidence = { sha, baseline: run.acceptanceBaseline, changedChecks, commandStatus: 'absent',
    decision: run.acceptance?.criteria ? 'pending' : 'not_required' };
  if (!run.acceptance?.command) return evidence;
  if (changedChecks.length) {
    evidence.commandStatus = 'blocked';
    evidence.output = '原有测试或运行配置已修改，未执行预设命令。请核对差异或要求返工。';
  } else {
    // An unchanged commit does not imply the same installed tools or environment.
    // Pair a new delivery check with a baseline from this execution only.
    if (run.acceptance.compareBaseline && freshBaselineSha !== run.baselineSha) {
      run.acceptanceBaseline = await runAcceptanceCheck(run, git, signal, scrub, run.baselineSha);
      evidence.baseline = run.acceptanceBaseline;
    }
    const result = await runAcceptanceCheck(run, git, signal, scrub, sha);
    evidence.commandStatus = result.status === 'passed' ? 'passed' : 'failed';
    evidence.output = result.output;
    if (run.acceptance.compareBaseline &&
      (evidence.baseline?.sha !== run.baselineSha || evidence.baseline.status !== 'failed')) {
      evidence.commandStatus = 'blocked';
      evidence.output = '未在原版复现失败，不能证明本次改动修复了问题。请检查命令和两次输出。\n' + result.output;
    }
  }
  if (evidence.commandStatus !== 'passed') evidence.decision = 'pending';
  return evidence;
}

export function canAutoMerge(run: TaskRun) {
  const evidence = run.deliveryEvidence;
  return !run.practice && !hasSkippedChecks(run) && !hasPlanOverride(run) && run.finalAudit?.passed !== false && evidence && evidence.commandStatus === 'passed' && !!run.acceptance?.command && evidence.decision === 'not_required' && !evidence.changedChecks.length
    && evidence.sha === run.rounds.at(-1)?.latestCommitSha
    && !run.workflowRuntime?.finalForced?.length && run.rounds.length > 0
    && run.rounds.every(record => record.status === 'passed' && record.verificationStatus === 'passed' && allCodeGatesPassed(record));
}
