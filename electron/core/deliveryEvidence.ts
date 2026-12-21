import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

function scriptKey(file: string) {
  const key = path.posix.normalize(file.replace(/\\/g, '/'));
  return process.platform === 'win32' || process.platform === 'darwin' ? key.toLowerCase() : key;
}

type ScriptTask = (directory: string, name: string, workspaces: string[]) => void;

function relativeTo(directory: string, file: string) {
  return path.posix.join(directory, file.replace(/\\/g, '/'), '.');
}

function packageTask(exe: string, args: string[], directory: string, enqueue: ScriptTask) {
  const words: string[] = [], selectors: string[] = [];
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    const item = args[i];
    const [option, inline] = item.split('=', 2);
    if (['--prefix', '--cwd', '--dir', '-C'].includes(option)) {
      directory = relativeTo(directory, inline ?? args[++i] ?? '.');
    } else if (['--workspace', '-w', '--filter', '-F'].includes(option) || (exe === 'yarn' && item === 'workspace')) {
      selectors.push(inline ?? args[++i] ?? '*');
    } else if (item === '--workspaces' || item === '--recursive' || item === '-r') {
      selectors.push('*');
    } else if (!item.startsWith('-')) words.push(item);
  }
  const [action, name] = words;
  if (action === 'test' || (exe === 'npm' && (action === 't' || action === 'tst'))) enqueue(directory, 'test', selectors);
  else if (action === 'run' || action === 'run-script') {
    if (name) enqueue(directory, name, selectors);
  } else if (exe !== 'npm' && action) enqueue(directory, action, selectors);
}

// Read literal script operands without evaluating any shell expressions.
function scriptReferences(command: string, directory: string, files: Set<string>, enqueue: ScriptTask) {
  const tokens = command.match(/(?:[^\s"';&|]+|"[^"]*"|'[^']*')+|[;&|]+/g) ?? [];
  const add = (file: string) => files.add(scriptKey(relativeTo(directory, file)));
  let words: string[] = [];
  for (const token of [...tokens, ';']) {
    if (!/^[;&|]+$/.test(token)) {
      words.push(token.replace(/["']/g, ''));
      continue;
    }
    if (!words.length) continue;
    const [entry, ...args] = words;
    words = [];
    const exe = path.posix.basename(entry.replace(/\\/g, '/')).replace(/\.(exe|cmd)$/i, '').toLowerCase();
    if (['cd', 'chdir', 'set-location'].includes(exe) && args.length) {
      directory = relativeTo(directory, args.at(-1)!);
      continue;
    }
    if (['npm', 'yarn', 'pnpm'].includes(exe)) {
      packageTask(exe, args, directory, enqueue);
      continue;
    }
    // Test runners can receive multiple file/directory patterns. Preserve the
    // patterns even when the host shell expands them only at execution time.
    const runner = /^(?:pytest|mocha|jest|vitest|playwright|cypress)$/i;
    const runnerArgs = exe === 'npx' || (exe.startsWith('python') && args[0] === '-m')
      ? args.findIndex(arg => runner.test(arg)) : -1;
    if (runner.test(exe) || runnerArgs >= 0) {
      for (const arg of args.slice(runnerArgs + 1)) {
        if (arg.startsWith('-') || ['run', 'test'].includes(arg)) continue;
        add(arg.split('::')[0]);
      }
      continue;
    }
    if (!/^(?:node|python(?:3(?:\.\d+)?)?|py|bash|sh|ruby|php|pwsh|powershell|tsx|ts-node|bun|deno)$/.test(exe)) {
      add(entry);
      continue;
    }
    const operand = (file: string) => {
      add(file);
      // Node's CommonJS resolver also tries these suffixes for extensionless paths.
      if (exe === 'node' && !path.posix.extname(file)) {
        for (const suffix of ['.js', '.json', '.node']) add(file + suffix);
      }
    };
    let multiple = false;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (['-e', '-c', '-p', '--check', '--eval', '--print', '-Command'].includes(arg)) break;
      if (arg === '--test') multiple = true;
      const preload = /^(?:-r|--require|--import|--loader|--experimental-loader)(?:=(.*))?$/.exec(arg);
      if (preload) {
        const file = preload[1] ?? args[++i];
        if (file) operand(file);
        continue;
      }
      if (/^(?:-X|-W|--test-name-pattern|--test-reporter|-ExecutionPolicy)$/i.test(arg)) {
        i++;
        continue;
      }
      if (arg.startsWith('-')) continue;
      operand(arg);
      if (!multiple) break;
    }
  }
}

async function acceptanceScripts(command: string, cwd: string, sha: string) {
  const files = new Set<string>();
  const requests = new Map<string, { directory: string; task: string; selectors: string[] }>();
  const enqueue: ScriptTask = (directory, task, selectors) => {
    const key = JSON.stringify([directory, task, selectors]);
    if (!requests.has(key)) requests.set(key, { directory, task, selectors });
  };
  scriptReferences(command, '.', files, enqueue);
  if (!requests.size) return files;
  // Resolve each workspace by its manifest, even if the changed check is a
  // shared script outside the workspace. Read each manifest at most once.
  const manifestPaths = (await runGit(['ls-files', '--cached', '-z', '--', 'package.json', '*/package.json'], cwd))
    .split('\0').filter(Boolean);
  const manifests = new Map<string, { name?: string; scripts?: Record<string, unknown> }>();
  const visited = new Set<string>();
  for (const { directory, task, selectors } of requests.values()) {
    const base = scriptKey(directory);
    for (const file of manifestPaths) {
      const folder = path.posix.dirname(file);
      const key = scriptKey(folder);
      if (selectors.length) {
        if (base !== '.' && key !== base && !key.startsWith(base + '/')) continue;
      } else if (key !== base) continue;
      const id = JSON.stringify([key, task]);
      if (visited.has(id)) continue;
      if (!manifests.has(key)) {
        const raw = await runGit(['show', sha + ':' + file], cwd);
        try { manifests.set(key, JSON.parse(raw.replace(/^\uFEFF/, '')) ?? {}); }
        catch { continue; }
      }
      const { name, scripts } = manifests.get(key)!;
      if (selectors.length && !selectors.some(value => value === '*' || value === name
        || scriptKey(relativeTo(directory, value)) === key)) continue;
      visited.add(id);
      for (const step of ['pre' + task, task, 'post' + task]) {
        const definition = scripts?.[step];
        if (typeof definition === 'string') scriptReferences(definition, folder, files, enqueue);
      }
    }
  }
  return files;
}

// A wrapper may select a script dynamically. Keep the first in-tree frame
// of each assertion failure, never the temporary worktree or callers.
function failedAssertions(output: string, cwd: string) {
  const files = new Set<string>();
  let pending = false;
  for (const line of output.split(/\r?\n/)) {
    if (/\bAssertionError\b/.test(line)) pending = true;
    if (!pending) continue;
    const frame = /(?:^|\s)at (?:.*? \()?((?:file:\/\/\/|[a-z]:[\\/]|\/).+):\d+:\d+\)?\s*$/i.exec(line);
    if (!frame) continue;
    let file = frame[1];
    if (file.startsWith('file:')) {
      try { file = fileURLToPath(file); }
      catch { continue; }
    }
    const relative = path.relative(cwd, file);
    if (path.isAbsolute(relative) || relative.split(path.sep)[0] === '..') continue;
    files.add(relative.split(path.sep).join('/'));
    pending = false;
  }
  return [...files];
}

// Inspect original sources, including deleted files and scripts loaded by
// wrappers. Only explicit framework imports count here, not arbitrary text
// containing "test" or an application helper named "assert".
async function originalCheckModules(cwd: string, sha: string, paths: string[]) {
  const checks = new Set<string>();
  const imports = [
    String.raw`(require|import|from)[[:space:]]*[(]?[[:space:]]*['"]((node:)?(assert(/strict)?|test)|vitest|mocha|@jest/globals|@playwright/test|chai)['"]`,
    String.raw`^[[:space:]]*(from|import)[[:space:]]+(pytest|unittest)([.[:space:]]|$)`,
  ].join('|');
  // Bound the argument list on Windows. Git returns <tree>:<path> separated by NULs.
  for (let i = 0; i < paths.length;) {
    const batch: string[] = [];
    let size = 0;
    do {
      const file = paths[i++];
      batch.push(file);
      size += file.length + 3;
    } while (i < paths.length && size + paths[i].length < 16000);
    const matches = await runGit(['grep', '-IlzE', '-e', imports, sha, '--', ...batch], cwd,
      { GIT_LITERAL_PATHSPECS: '1' });
    for (const match of matches.split('\0')) if (match.startsWith(sha + ':')) checks.add(match.slice(sha.length + 1));
  }
  return checks;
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
    const assertionFiles = invalid || result.passed ? [] : failedAssertions(result.combinedOutput, copy.worktreePath);
    return { sha, status: invalid ? 'invalid' : result.passed ? 'passed' : 'failed', output,
      ...(assertionFiles.length ? { assertionFiles } : {}) };
  } finally {
    await git.removeChildWorktree(run.repoPath, copy.worktreePath, copy.branchName);
  }
}

export async function collectDeliveryEvidence(run: TaskRun, git: GitWorktreeManager, signal: AbortSignal,
  scrub: (value: string) => string, freshBaselineSha?: string): Promise<DeliveryEvidence> {
  const cwd = run.worktreePath;
  const sha = await runGit(['rev-parse', 'HEAD'], cwd);
  const changes = await runGit(['diff', '--no-renames', '--name-only', '--diff-filter=MDT', '-z', run.baselineSha, sha], cwd);
  const paths = changes.split('\0').filter(Boolean);
  const command = run.acceptance?.command;
  // An unchanged commit does not imply the same installed tools or environment.
  // Pair a new delivery check with a baseline from this execution only.
  if (command && run.acceptance?.compareBaseline &&
      (freshBaselineSha !== run.baselineSha || run.acceptanceBaseline?.sha !== run.baselineSha)) {
    run.acceptanceBaseline = await runAcceptanceCheck(run, git, signal, scrub, run.baselineSha);
  }
  const scripts = command && paths.length ? await acceptanceScripts(command, cwd, sha) : new Set<string>();
  if (run.acceptance?.compareBaseline && run.acceptanceBaseline?.sha === run.baselineSha) {
    for (const file of run.acceptanceBaseline.assertionFiles ?? []) scripts.add(scriptKey(file));
  }
  const selectors = [...scripts];
  const known = new Set(paths.filter(file => {
    const key = scriptKey(file);
    return checkPath(file) || scripts.has(key) || selectors.some(pattern =>
      key.startsWith(pattern + '/') || path.posix.matchesGlob(key, pattern));
  }));
  if (command) {
    const candidates = paths.filter(file => !known.has(file) && /(?:\.[cm]?[jt]sx?|\.py|^[^.]+)$/i.test(file));
    for (const file of await originalCheckModules(cwd, run.baselineSha, candidates)) known.add(file);
  }
  const changedChecks = paths.filter(file => known.has(file));
  const evidence: DeliveryEvidence = { sha, baseline: run.acceptanceBaseline, changedChecks, commandStatus: 'absent',
    decision: run.acceptance?.criteria ? 'pending' : 'not_required' };
  if (!run.acceptance?.command) return evidence;
  if (changedChecks.length) {
    evidence.commandStatus = 'blocked';
    evidence.output = '原有测试或运行配置已修改，未执行预设命令。请核对差异或要求返工。';
  } else {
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
