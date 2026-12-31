import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type GitWorktreeManager, runGit, runShellVerification } from './gitWorktree.ts';
import type { DeliveryEvidence, TaskRun } from './types.ts';
import { allCodeGatesPassed, hasPlanOverride, hasSkippedChecks } from './workflowCatalog.ts';

const checkDirectory = /(^|\/)(?:__tests__|__snapshots__|tests?|specs?|qa|checks?|verification|acceptance|e2e|cypress|\.github\/workflows|\.circleci|testdata|fixtures)\//i;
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
  // Package managers accept options before, within and after the command,
  // with values in separate tokens. Resolve candidates against actual script
  // names instead of guessing which positional argument is the subcommand.
  for (const word of new Set(words)) {
    if (exe === 'npm' && ['t', 'tst'].includes(word)) enqueue(directory, 'test', selectors);
    enqueue(directory, word, selectors);
  }
  return directory;
}

// Read literal script operands without evaluating any shell expressions.
function scriptReferences(command: string | string[], directory: string, files: Set<string>, enqueue: ScriptTask, depth = 0) {
  const tokens = Array.isArray(command) ? command : command.match(/(?:[^\s"';&|]+|"[^"]*"|'[^']*')+|[;&|]+/g) ?? [];
  const add = (file: string) => files.add(scriptKey(relativeTo(directory, file)));
  const directories: string[] = [];
  let words: string[] = [];
  for (const token of [...tokens, null]) {
    if (token !== null && Array.isArray(command)) {
      words.push(token);
      continue;
    }
    if (token !== null && !/^[;&|]+$/.test(token)) {
      // Preserve JS string boundaries inside a shell-quoted Node expression.
      const expression = /^(?:-e|-p|--eval|--print|-(?:[a-z]*c|command)|\/c|\/k)$/i.test(words.at(-1) ?? '')
        || /^(?:--eval|--print)=/.test(token);
      words.push(expression ? token.replace(/^((?:--(?:eval|print)=)?)(['"])(.*)\2$/, '$1$3') : token.replace(/["']/g, ''));
      continue;
    }
    if (!words.length) continue;
    // Strip environment assignments and simple cross-platform launchers.
    while (words.length > 1 && (/^[a-z_]\w*=/i.test(words[0]) ||
      /^(?:env|cross-env|call|exec|command|source|\.)$/i.test(words[0]))) words.shift();
    const [entry, ...args] = words;
    words = [];
    const exe = path.posix.basename(entry.replace(/\\/g, '/')).replace(/\.(exe|cmd)$/i, '').toLowerCase();
    if (['popd', 'pop-location'].includes(exe)) {
      directory = directories.pop() ?? directory;
      continue;
    }
    const push = ['pushd', 'push-location'].includes(exe);
    if ((push || ['cd', 'chdir', 'set-location', 'sl'].includes(exe)) && args.length) {
      if (push) directories.push(directory);
      directory = relativeTo(directory, args.at(-1)!);
      continue;
    }
    // Check literal script operands for every launcher, including package
    // managers that can run either a named task or an arbitrary command.
    const manager = ['npm', 'yarn', 'pnpm'].includes(exe);
    const workingDir = manager ? packageTask(exe, args, directory, enqueue) : directory;
    if (manager && depth < 12) {
      const exec = args.indexOf('exec');
      const operands = args.slice(exec + 1);
      if (exec >= 0 && operands.length) {
        if (exe === 'npm') {
          const call = operands.findIndex(arg => arg === '-c' || arg === '--call' || arg.startsWith('--call='));
          if (call >= 0 && !operands.slice(0, call).includes('--') && operands.slice(0, call).every(arg => arg.startsWith('-'))) {
            const inner = operands[call].startsWith('--call=') ? operands[call].slice(7) : operands[call + 1];
            if (inner) scriptReferences(inner, workingDir, files, enqueue, depth + 1);
            continue;
          }
        }
        // Preserve quoting in paths and nested expressions when delegating to an interpreter.
        const first = operands.findIndex(arg => !arg.startsWith('-'));
        if (first >= 0) {
          scriptReferences(operands.slice(first), workingDir, files, enqueue, depth + 1);
          continue;
        }
      }
    }
    const syntaxOnly = exe === 'node' && args.some(arg => arg === '--check' || arg === '-c');
    const inspectsSource = ['git', 'eslint', 'prettier', 'tsc', 'ruff', 'black', 'shellcheck'].includes(exe);
    if (!syntaxOnly && !inspectsSource) {
      for (const arg of args) {
        const file = arg.replace(/^[-\w.]+=/, '');
        if (/\.(?:[cm]?[jt]sx?|pyw?|ps1|[cm]?sh|bash|zsh|bat|cmd|rb|php|pl|lua|r|groovy)$/i.test(file)) {
          add(file);
          if (workingDir !== directory) files.add(scriptKey(relativeTo(workingDir, file)));
        }
      }
    }
    if (manager) continue;
    // A shell passed a command string runs another command line. Inspect
    // that string with the same rules, without running it or expanding variables.
    const flag = /^(?:powershell|pwsh)$/.test(exe) ? /^[-/](?:c|co|com|comm|comma|comman|command)$/i
      : exe === 'cmd' ? /^\/[ck]$/i : /^(?:bash|sh|dash|zsh|ksh)$/.test(exe) ? /^-[a-z]*c$/ : undefined;
    const nested = flag ? args.findIndex(arg => flag.test(arg)) : -1;
    if (nested >= 0 && depth < 12) {
      const inner = args.slice(nested + 1).join(' ');
      if (inner) scriptReferences(inner, directory, files, enqueue, depth + 1);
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
    const python = /^(?:python(?:3(?:\.\d+)?)?|py)$/.test(exe);
    const module = (name: string) => {
      // Both package initializers and the final module run under python -m.
      // unittest also accepts a dotted module followed by a class or method.
      const parts = name.split('.');
      for (let i = 1; i <= parts.length; i++) {
        const folder = parts.slice(0, i).join('/');
        add(folder + '/__init__.py');
        add(folder + '.py');
        if (i === parts.length) add(folder + '/__main__.py');
      }
    };
    let multiple = false;
    let possibleValue = false;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (python && (arg === '-m' || /^-m[^-]/.test(arg))) {
        const name = arg.slice(2) || args[++i];
        if (!name) break;
        module(name);
        if (name === 'unittest') {
          for (const item of args.slice(i + 1)) {
            if (item.startsWith('-') || item === 'discover') continue;
            if (/^[\w.]+$/.test(item) && !item.endsWith('.py')) module(item);
            else add(item);
          }
        }
        break;
      }
      if (exe === 'node') {
        if (arg === '--run' || arg.startsWith('--run=')) {
          const name = arg === '--run' ? args[++i] : arg.slice('--run='.length);
          if (name) enqueue(directory, name, []);
          break;
        }
        if (/^(?:-e|-p|--eval|--print)(?:=|$)/.test(arg)) {
          // Read the quoted module specifier itself. A binding may be a name,
          // destructuring pattern, or a static ESM import. A value compared
          // directly in the expression is usually business data, not a check.
          const source = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : args[i + 1];
          const loads = /\b(?:require|import)\s*\(\s*(['"`])(\.{1,2}\/[^'"`\r\n]+?)\1\s*\)(?!\s*(?:[!=]=|[<>]))/g;
          const imports = /\b(?:from|import)\s*(['"])(\.{1,2}\/[^'"\r\n]+?)\1/g;
          for (const pattern of [loads, imports]) {
            for (const [, , file] of source?.matchAll(pattern) ?? []) operand(file);
          }
          break;
        }
      }
      if (['-e', '-c', '-p', '--check', '--eval', '--print', '-Command'].includes(arg)) break;
      if (arg === '--test') multiple = true;
      const preload = /^(?:-r|--require|--import|--loader|--experimental-loader)(?:=(.*))?$/.exec(arg);
      if (preload) {
        const file = preload[1] ?? args[++i];
        if (file) operand(file);
        continue;
      }
      if (/^(?:-X|-W|--test-name-pattern|--test-reporter|--conditions|-C|--title|--env-file|--env-file-if-exists|-ExecutionPolicy)$/.test(arg)) {
        if (args[i + 1]) {
          const value = args[++i];
          if (arg.startsWith('--env-file')) add(value);
        }
        continue;
      }
      if (arg.startsWith('-')) {
        // An unknown switch may consume a separate value. In that case the
        // next word and the word following it are both possible entry points.
        possibleValue = arg !== '--' && !arg.includes('=');
        continue;
      }
      operand(arg);
      if (!multiple && !possibleValue) break;
      possibleValue = false;
    }
  }
}

// An acceptance command can delegate to a project script, and a separate
// workflow gate may have run a different check on the same delivery.
function verificationCommands(run: TaskRun, command: string) {
  const commands = new Set([command]);
  for (const node of run.workflowGraph?.nodes ?? []) {
    if (node.bypassed || !['passed', 'waived'].includes(run.nodeStates?.[node.id]?.status ?? '')) continue;
    for (const post of node.config.postVerifyCommands ?? []) commands.add(post);
    if (node.kind !== 'shell_verify') continue;
    for (const fixed of node.config.commands ?? []) commands.add(fixed);
    if (node.config.usePlanVerificationCommands) {
      for (const round of run.plan?.rounds ?? []) {
        for (const planned of round.verificationCommands ?? []) commands.add(planned);
      }
    }
  }
  return commands;
}

async function acceptanceScripts(commands: Set<string>, cwd: string, sha: string) {
  const files = new Set<string>();
  const requests = new Map<string, { directory: string; task: string; selectors: string[] }>();
  const enqueue: ScriptTask = (directory, task, selectors) => {
    const key = JSON.stringify([directory, task, selectors]);
    if (!requests.has(key)) requests.set(key, { directory, task, selectors });
  };
  for (const command of commands) scriptReferences(command, '.', files, enqueue);
  if (!requests.size) return files;
  // Resolve each workspace by its manifest, even if the changed check is a
  // shared script outside the workspace. Read each manifest at most once.
  // Both the list and the contents must come from the original commit, even
  // if the delivery deleted a manifest or replaced the package entry point.
  const manifestPaths = new Map<string, string>();
  for (const file of (await runGit(['ls-tree', '-r', '--name-only', '-z', sha], cwd)).split('\0')) {
    if (path.posix.basename(file) === 'package.json') manifestPaths.set(scriptKey(path.posix.dirname(file)), file);
  }
  type Manifest = { name?: string; scripts?: Record<string, unknown>; workspaces?: unknown };
  const manifests = new Map<string, Manifest>();
  const readManifest = async (key: string): Promise<Manifest> => {
    if (!manifests.has(key)) {
      const raw = await runGit(['show', sha + ':' + manifestPaths.get(key)!], cwd);
      try { manifests.set(key, JSON.parse(raw.replace(/^\uFEFF/, '')) ?? {}); }
      catch { manifests.set(key, {}); }
    }
    return manifests.get(key)!;
  };
  const visited = new Set<string>();
  for (const { directory, task, selectors } of requests.values()) {
    // npm and node --run can be started below the package. A nested package
    // shadows its parent, even if it doesn't define the requested script.
    const start = scriptKey(directory);
    if (start === '..' || start.startsWith('../') || path.posix.isAbsolute(start)) continue;
    const ancestors: string[] = [];
    for (let key = start; ; key = path.posix.dirname(key)) {
      if (manifestPaths.has(key)) ancestors.push(key);
      if (key === '.') break;
    }
    let base = ancestors[0] ?? start;
    if (selectors.length) {
      // A selector issued inside a workspace may address a sibling package.
      for (const parent of ancestors.slice(1)) {
        const { workspaces } = await readManifest(parent);
        const patterns = Array.isArray(workspaces) ? workspaces : (workspaces as { packages?: unknown })?.packages;
        if (Array.isArray(patterns) && patterns.some(pattern => typeof pattern === 'string'
          && path.posix.matchesGlob(base, scriptKey(relativeTo(parent, pattern))))) {
          base = parent;
          break;
        }
      }
    }
    for (const key of selectors.length ? manifestPaths.keys() : [base]) {
      const file = manifestPaths.get(key);
      if (!file || (base !== '.' && key !== base && !key.startsWith(base + '/'))) continue;
      const id = JSON.stringify([key, task]);
      if (visited.has(id)) continue;
      const { name, scripts } = await readManifest(key);
      if (selectors.length && !selectors.some(value => value === '*' || value === name
        || scriptKey(relativeTo(directory, value)) === key || scriptKey(relativeTo(base, value)) === key)) continue;
      const folder = path.posix.dirname(file);
      visited.add(id);
      for (const step of ['pre' + task, task, 'post' + task]) {
        const definition = scripts?.[step];
        if (typeof definition === 'string') scriptReferences(definition, folder, files, enqueue);
      }
    }
  }
  return files;
}

// Keep only in-tree assertion locations. Node puts the innermost frame
// first after the error, Python puts it last before the error.
function failedAssertions(output: string, cwd: string) {
  const files = new Set<string>();
  const relativeFile = (file: string) => {
    if (file.startsWith('file:')) {
      try { file = fileURLToPath(file); }
      catch { return; }
    }
    if (!path.isAbsolute(file)) return;
    const relative = path.relative(cwd, file);
    if (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..') return relative.split(path.sep).join('/');
  };
  let pending = false;
  let python: string | undefined;
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith('Traceback ')) python = undefined;
    const location = /^\s*File "(.+)", line \d+/.exec(line);
    if (location) python = relativeFile(location[1]);
    if (/^AssertionError\b/.test(line) && python) {
      files.add(python);
      python = undefined;
      continue;
    }
    if (/\bAssertionError\b/.test(line)) pending = true;
    if (!pending) continue;
    const frame = /(?:^|\s)at (?:.*? \()?((?:file:\/\/\/|[a-z]:[\\/]|\/).+):\d+:\d+\)?\s*$/i.exec(line);
    const file = frame && relativeFile(frame[1]);
    if (file) {
      files.add(file);
      pending = false;
    }
  }
  return [...files];
}

// Inspect original sources, including deleted files and scripts loaded by
// wrappers. Look for framework imports and native Python assertions.
async function originalCheckModules(cwd: string, sha: string, paths: string[]) {
  const checks = new Set<string>();
  const imports = [
    String.raw`(require|import|from)[[:space:]]*[(]?[[:space:]]*['"]((node:)?(assert(/strict)?|test)|vitest|mocha|@jest/globals|@playwright/test|chai)['"]`,
    String.raw`^[[:space:]]*(from|import)[[:space:]]+(pytest|unittest)([.[:space:]]|$)`,
  ].join('|');
  // Check the original files independently of how an interpreter, package
  // manager or wrapper dispatched them. Include scripts without an extension.
  const groups = [
    { matches: /\.pyw?$/i, pattern: '^[[:space:]]*assert[[:space:](]|(raise[[:space:]]+(SystemExit|AssertionError)|sys[.]exit)[[:space:]]*[(]' },
    { matches: /\.[cm]?[jt]sx?$/i, pattern: 'process[.](exit[[:space:]]*[(]|exitCode[[:space:]]*=)|^if[[:space:]]*[(].*[)][[:space:]]*[{]?[[:space:]]*throw[[:space:]]' },
    { matches: /\.(?:ps1|psm1|bat|cmd|sh|bash|zsh|fish|ksh|rb|php|pl|lua|r|groovy)$/i,
      pattern: '(^|[^[:alnum:]_])(exit|exitCode|Exit|EXIT|throw|Throw|THROW|assert|abort|die|raise|fail|Write-Error)([^[:alnum:]_]|$)' },
    { matches: /(?:^|\/)[^.\/]+$/, pattern: '^#!' },
  ];
  // Bound the argument list on Windows. Git returns <tree>:<path> separated by NULs.
  for (const rule of groups) {
    const group = paths.filter(file => rule.matches.test(file));
    const pattern = imports + '|' + rule.pattern;
    for (let i = 0; i < group.length;) {
      const batch: string[] = [];
      let size = 0;
      do {
        const file = group[i++];
        batch.push(file);
        size += file.length + 3;
      } while (i < group.length && size + group[i].length < 16000);
      const matches = await runGit(['grep', '-IlzE', '-e', pattern, sha, '--', ...batch], cwd,
        { GIT_LITERAL_PATHSPECS: '1' });
      for (const match of matches.split('\0')) if (match.startsWith(sha + ':')) checks.add(match.slice(sha.length + 1));
    }
  }
  return checks;
}

export async function runAcceptanceCheck(run: TaskRun, git: GitWorktreeManager, signal: AbortSignal,
  scrub: (value: string) => string, sha: string): Promise<NonNullable<DeliveryEvidence['baseline']>> {
  const copy = await git.createChildWorktree(run.repoPath, run.id, 'acceptance', sha);
  try {
    // Node and Python can expand different parts of a short path or a junction.
    // Run and interpret stack frames against the same physical worktree root.
    const cwd = await realpath(copy.worktreePath);
    const result = await runShellVerification([run.acceptance!.command], cwd, 90_000, signal);
    const clean = await runGit(['rev-parse', 'HEAD'], cwd) === sha
      && !await runGit(['status', '--porcelain', '--untracked-files=no'], cwd);
    const invalid = !clean || result.skipped || result.interrupted;
    const output = (clean ? '' : '校验期间已跟踪文件发生变化，结果无效。\n') + scrub(result.combinedOutput).slice(0, 8000);
    const assertionFiles = invalid || result.passed ? [] : failedAssertions(result.combinedOutput, cwd);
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
  const scripts = command && paths.length
    ? await acceptanceScripts(verificationCommands(run, command), cwd, run.baselineSha) : new Set<string>();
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
    for (const file of await originalCheckModules(cwd, run.baselineSha, paths.filter(file => !known.has(file)))) known.add(file);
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
