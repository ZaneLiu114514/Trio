import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { repositoryKey } from './repoIdentity.ts';
import { shellCommand, stopCliProcess } from './platform.ts';

const execFileAsync = promisify(execFile);

export interface GitCommandResult {
  stdout: string;
  stderr: string;
  code: number;
}

// Git for Windows can observe a sibling's half-created commondir during concurrent worktree add.
const worktreeWrites = new Map<string, Promise<void>>();

export async function runGit(args: string[], cwd: string, env?: NodeJS.ProcessEnv): Promise<string> {
  if (args[0] !== 'worktree' || !['add', 'prune', 'remove'].includes(args[1])) return executeGit(args, cwd, env);
  const key = repositoryKey(cwd);
  const previous = worktreeWrites.get(key);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  worktreeWrites.set(key, pending);
  try {
    await previous;
    return await executeGit(args, cwd, env);
  } finally {
    release();
    if (worktreeWrites.get(key) === pending) worktreeWrites.delete(key);
  }
}

async function executeGit(args: string[], cwd: string, env?: NodeJS.ProcessEnv): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd,
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
      env: {
        ...process.env,
        LC_ALL: 'C.UTF-8',
        ...env,
      },
    });
    return stdout.trimEnd();
  } catch (err: unknown) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    // A successful scan with no matching paths is normal for git grep.
    if (args[0] === 'grep' && e.code === 1 && !e.stderr && !e.stdout) return '';
    throw new Error(`git ${args.join(' ')} failed: ${e.stderr || e.stdout || e.message}`);
  }
}

export async function runShellVerification(
  commands: string[],
  cwd: string,
  timeoutMs = 90_000,
  signal?: AbortSignal,
): Promise<{ passed: boolean; skipped: boolean; attempted: number; interrupted?: boolean; combinedOutput: string }> {
  if (!commands.some(command => command.trim())) {
    return { passed: false, skipped: true, attempted: 0, combinedOutput: '（本轮未配置额外验证命令，跳过执行）' };
  }

  const logs: string[] = [];
  let allPassed = true;
  let interrupted = false;

  for (const cmd of commands) {
    signal?.throwIfAborted();
    const trimmed = cmd.trim();
    if (!trimmed) continue;

    const single = await new Promise<{ code: number; output: string }>((resolve) => {
      const child = spawn(...shellCommand(trimmed), {
        cwd,
        windowsHide: true,
        detached: process.platform !== 'win32',
        env: { ...process.env, CI: 'true' },
      });

      let buf = '';
      let stopping: Promise<void> | undefined;
      const onAbort = () => {
        interrupted = true;
        stopping ??= stopCliProcess(child, true);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => {
        if (stopping) return;
        onAbort();
        buf += `\n[TIMEOUT after ${timeoutMs}ms]`;
      }, timeoutMs);

      child.stdout.setEncoding('utf8').on('data', (d) => {
        buf += d;
      });
      child.stderr.setEncoding('utf8').on('data', (d) => {
        buf += d;
      });
      child.on('close', async (code) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        await stopping;
        resolve({ code: interrupted ? 1 : code ?? 1, output: buf.trim() });
      });
      child.on('error', (err) => {
        interrupted = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve({ code: 1, output: String(err) });
      });
    });

    signal?.throwIfAborted();
    logs.push(`$ ${trimmed}\n[exit=${single.code}]\n${single.output || '(no output)'}`);
    if (single.code !== 0) {
      allPassed = false;
      break;
    }
  }

  return {
    passed: allPassed,
    skipped: false,
    attempted: logs.length,
    ...(interrupted ? { interrupted } : {}),
    combinedOutput: logs.join('\n\n'),
  };
}

export class MainMergeConflict extends Error {
  snapshot?: string;
  constructor(message: string, snapshot?: string, options?: ErrorOptions) {
    super(message, options);
    this.snapshot = snapshot;
  }
}

function validateRelativeFile(relativePath: string) {
  const relative = relativePath.replaceAll('\\', '/');
  const parts = relative.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || /^\.git$/i.test(part)
    || /[:\x00-\x1f]/.test(part) || (process.platform === 'win32' && /[. ]$/.test(part)))) {
    throw new Error('无效的沙箱文件路径。');
  }
  return relative;
}

function validatedWorktreeFile(worktreePath: string, relativePath: string): { absolute: string; relative: string } {
  const relative = validateRelativeFile(relativePath);
  const parts = relative.split('/');
  const root = fs.realpathSync(worktreePath);
  let directory = root;
  for (const part of parts.slice(0, -1)) {
    directory = path.join(directory, part);
    const entry = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (entry && (!entry.isDirectory() || entry.isSymbolicLink())) {
      throw new Error('文件路径经过沙箱中的链接或非目录项。');
    }
  }
  const absolute = path.join(root, ...parts);
  if (fs.lstatSync(absolute, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('请选择单个文件。');
  }
  return { absolute, relative };
}

export async function matchesWorktreeVersion(tree: string, branch: string, expected: string) {
  const [head, changes, ref] = await Promise.all([
    runGit(['rev-parse', 'HEAD'], tree),
    runGit(['status', '--porcelain', '--untracked-files=all'], tree),
    runGit(['symbolic-ref', '--quiet', 'HEAD'], tree).catch(() => ''),
  ]);
  return head === expected && !changes && ref === 'refs/heads/' + branch;
}

export class GitWorktreeManager {
  private worktreesBaseDir: string;
  private confirmInitialImport?: (directory: string) => Promise<boolean>;

  constructor(worktreesBaseDir: string, confirmInitialImport?: (directory: string) => Promise<boolean>) {
    this.worktreesBaseDir = worktreesBaseDir;
    this.confirmInitialImport = confirmInitialImport;
    fs.mkdirSync(this.worktreesBaseDir, { recursive: true });
  }

  getWorktreesBaseDir(): string {
    return this.worktreesBaseDir;
  }

  getOpsWorkspacePath(): string {
    const opsDir = path.join(this.worktreesBaseDir, 'ops-workspace');
    fs.mkdirSync(opsDir, { recursive: true });
    return opsDir;
  }

  private integrationPath(id: string, recordedPath: string) {
    const name = path.basename(recordedPath);
    const tree = path.join(this.worktreesBaseDir, id, name);
    if (!/^integration(?:-[0-9a-f]{8})?$/.test(name) || path.resolve(recordedPath) !== path.resolve(tree))
      throw new Error('任务沙箱目录与记录不一致。');
    return tree;
  }

  private async assertRepositoryRoot(repoPath: string) {
    // A worktree always exposes the whole repository. A subdirectory would also
    // make Git omit ignored files outside it when checking merge destinations.
    if (await runGit(['rev-parse', '--show-prefix'], repoPath))
      throw new Error('所选文件夹属于另一个 Git 工作树，请选择该项目的 Git 仓库根目录。');
  }

  private async hasLocalFiles(tree: string) {
    // Git will happily remove ignored files such as a user's .env with a clean worktree.
    return Boolean(await runGit(['status', '--porcelain', '--untracked-files=normal', '--ignored=matching'], tree));
  }

  /** Git merges can overwrite ignored files even with --no-overwrite-ignore on the ort path. */
  private async protectIgnoredFiles(tree: string, from: string, to: string, replayCommits = false) {
    await this.assertRepositoryRoot(tree);
    const ignored = await runGit(['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], tree);
    if (!ignored) return;
    const key = (file: string) => process.platform === 'win32' || process.platform === 'darwin'
      ? file.normalize('NFC').toLowerCase() : file;
    const local = new Set(ignored.split('\0').filter(Boolean).map(key));
    const changed = await runGit(['diff', '--name-only', '-z', '--no-renames', '--diff-filter=AMT', from, to, '--'], tree);
    const incoming = new Set(changed.split('\0').filter(Boolean));
    if (replayCommits) {
      // A path absent at both tips can be checked out and deleted by an intermediate commit.
      // Include side branches and merge diffs, retaining literal paths and directory collisions.
      const paths = await runGit(['log', '--no-show-signature', '--format=', '--no-renames', '--root', '-m',
        '--name-only', '-z', `${to}..${from}`, '--'], tree);
      for (const file of paths.split('\0')) if (file) incoming.add(file);
    }
    const collision = (name: string): never => {
      throw new Error('操作会覆盖被 Git 忽略的本地文件，请先另行保存并移开：' + name);
    };
    const ancestors = (name: string) => name.split('/').slice(0, -1)
      .map((_, i, dirs) => dirs.slice(0, i + 1).join('/'));
    const targets = new Set([...incoming].map(key));
    for (const file of local) {
      if (targets.has(file.replace(/\/$/, '')) || ancestors(file).some(dir => targets.has(dir))) collision(file);
    }
    for (const name of incoming) {
      // Git collapses ignored directories. Check only affected paths within them, without walking dependency caches.
      let insideIgnored = false;
      for (const dir of ancestors(name)) {
        if (local.has(key(dir))) collision(dir);
        insideIgnored ||= local.has(key(dir) + '/');
        if (insideIgnored) {
          const entry = fs.lstatSync(path.join(tree, dir), { throwIfNoEntry: false });
          if (entry && !entry.isDirectory()) collision(dir);
        }
      }
      if (insideIgnored && fs.lstatSync(path.join(tree, name), { throwIfNoEntry: false })) collision(name);
    }
  }

  async cleanupFinishedSandbox(run: {
    id: string; worktreePath: string; repoPath: string; integrationBranch: string;
  }): Promise<number | undefined> {
    const folder = path.join(this.worktreesBaseDir, run.id);
    const tree = this.integrationPath(run.id, run.worktreePath);
    if (!fs.lstatSync(tree, { throwIfNoEntry: false })?.isDirectory()) return;
    if (!fs.lstatSync(path.join(tree, '.git'), { throwIfNoEntry: false })?.isFile()) return;

    const calcDirSize = (dirPath: string): number => {
      let total = 0;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dirPath, { withFileTypes: true });
      } catch {
        return 0;
      }
      for (const entry of entries) {
        const full = path.join(dirPath, entry.name);
        try {
          if (entry.isDirectory()) {
            total += calcDirSize(full);
          } else if (entry.isFile() || entry.isSymbolicLink()) {
            total += fs.lstatSync(full).size;
          }
        } catch {
          // ignore unreadable entries
        }
      }
      return total;
    };

    // Let Git verify ownership and cleanliness again at removal. Never fall back to recursive deletion.
    if (await runGit(['symbolic-ref', '--quiet', 'HEAD'], tree) !== 'refs/heads/' + run.integrationBranch) return;
    if (await this.hasLocalFiles(tree)) return;
    const bytes = calcDirSize(tree);
    await runGit(['worktree', 'remove', tree], run.repoPath);
    try { fs.rmdirSync(folder); } catch { /* Never remove new contents that appeared during cleanup. */ }
    return bytes;
  }

  async currentSourceBranch(repoPath: string): Promise<string> {
    const ref = await runGit(['symbolic-ref', '--quiet', 'HEAD'], repoPath).catch(() => '');
    if (!ref.startsWith('refs/heads/')) throw new Error('当前项目未检出本地分支。请先创建或切换到要接收改动的本地分支。');
    return ref.slice('refs/heads/'.length);
  }

  async existingSource(repoPath: string) {
    await this.assertRepositoryRoot(repoPath);
    const branch = await this.currentSourceBranch(repoPath);
    const headSha = await runGit(['rev-parse', '--verify', 'HEAD^{commit}'], repoPath).catch(() => {
      throw new Error('当前 Git 分支没有可用的提交。请先核对暂存和忽略文件，完成首次提交或切换到已有提交的分支。');
    });
    return { branch, headSha };
  }

  async ensureGitRepository(repoPath: string): Promise<{ branch: string; headSha: string }> {
    if (!fs.existsSync(repoPath)) {
      fs.mkdirSync(repoPath, { recursive: true });
    }

    const inside = await runGit(['rev-parse', '--is-inside-work-tree'], repoPath).catch(error => {
      if (!String(error).includes('not a git repository')) throw error;
      return undefined;
    });
    if (inside === 'false') throw new Error('请选择非裸 Git 仓库根目录，不能直接使用 Git 元数据目录。');
    const source = inside === 'true' ? await this.existingSource(repoPath) : undefined;
    if (!source) {
      const populated = fs.readdirSync(repoPath).length > 0;
      if (populated && !await this.confirmInitialImport?.(repoPath))
        throw new Error('未导入已有文件。请检查忽略规则并完成首次提交，或确认导入后重试。');
      if (fs.existsSync(path.join(repoPath, '.git'))) throw new Error('项目的 Git 状态已改变，请重新选择。');
      await runGit(['init', '-b', 'main'], repoPath).catch(async () => {
        await runGit(['init'], repoPath);
      });
      await runGit(['config', 'user.name', 'AI-Hub-Orchestrator'], repoPath);
      await runGit(['config', 'user.email', 'ai-hub@local.dev'], repoPath);
      await runGit(['config', 'core.longpaths', 'true'], repoPath);
      const gitignorePath = path.join(repoPath, '.gitignore');
      if (!fs.existsSync(gitignorePath)) {
        fs.writeFileSync(gitignorePath, 'node_modules/\ndist/\n.env\n.env.*\n', { flag: 'wx' });
      }
      // An empty project authorizes only the generated ignore file. Never stage
      // unrelated files arriving during initialization or local environment files.
      if (populated) await runGit(['add', '-A', '--', '.', ':(glob,exclude,icase)**/.env*'], repoPath);
      else await runGit(['add', '--', '.gitignore'], repoPath);
      await runGit(['commit', '--allow-empty', '-m', 'chore: 初始化项目基线'], repoPath);
      return this.existingSource(repoPath);
    }

    // Ensure local git user identity exists for commits if global config lacks one
    await runGit(['config', 'user.name'], repoPath).catch(async () => {
      await runGit(['config', 'user.name', 'AI-Hub-Orchestrator'], repoPath);
      await runGit(['config', 'user.email', 'ai-hub@local.dev'], repoPath);
    });

    return source;
  }

  async createRunSandbox(
    repoPath: string,
    runId: string,
  ): Promise<{
    sourceBranch: string;
    integrationBranch: string;
    worktreePath: string;
    baselineSha: string;
  }> {
    const { branch: sourceBranch, headSha: baselineSha } = await this.ensureGitRepository(repoPath);
    const shortId = runId.slice(0, 8);
    const integrationBranch = `ai-hub/task-${shortId}`;
    const worktreePath = path.join(this.worktreesBaseDir, runId, 'integration');

    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
    await runGit(['worktree', 'prune'], repoPath).catch(() => {});
    await runGit(['worktree', 'add', '-b', integrationBranch, worktreePath, baselineSha], repoPath);

    return {
      sourceBranch,
      integrationBranch,
      worktreePath,
      baselineSha,
    };
  }

  /**
   * Creates an isolated secondary Git worktree for Astra Backend Specialist in Scheme A.
   */
  async createChildWorktree(
    repoPath: string,
    runId: string,
    label: string,
    baseSha: string,
  ): Promise<{ branchName: string; worktreePath: string }> {
    const branchName = `ai-hub/${runId.slice(0, 8)}-${label}-${Date.now().toString(36)}`;
    const wtPath = path.join(this.worktreesBaseDir, runId, label);

    if (fs.existsSync(wtPath)) {
      await runGit(['worktree', 'remove', '--force', wtPath], repoPath).catch(() => {
        fs.rmSync(wtPath, { recursive: true, force: true });
      });
      await runGit(['worktree', 'prune'], repoPath).catch(() => {});
    }

    fs.mkdirSync(path.dirname(wtPath), { recursive: true });
    await runGit(['worktree', 'add', '-b', branchName, wtPath, baseSha], repoPath);
    return { branchName, worktreePath: wtPath };
  }

  async removeChildWorktree(repoPath: string, worktreePath: string, branchName?: string): Promise<void> {
    if (fs.existsSync(worktreePath)) {
      await runGit(['worktree', 'remove', '--force', worktreePath], repoPath).catch(() => {
        fs.rmSync(worktreePath, { recursive: true, force: true });
      });
      await runGit(['worktree', 'prune'], repoPath).catch(() => {});
    }
    if (branchName) {
      await runGit(['branch', '-D', branchName], repoPath).catch(() => {});
    }
  }

  /**
   * Captures Unified Diff (including newly created untracked files!) against baseSha.
   */
  async captureDiffAgainst(
    worktreePath: string,
    baseSha: string,
  ): Promise<{ diffPatch: string; changedFiles: string[] }> {
    // Intent-to-add untracked files so git diff includes brand-new files without committing
    await runGit(['add', '-N', '.'], worktreePath).catch(() => {});

    return this.readDiff(worktreePath, baseSha);
  }

  async exportPatch(repoPath: string, baselineSha: string, headSha?: string): Promise<Buffer> {
    if (!headSha) await runGit(['add', '-N', '.'], repoPath);
    const revisions = headSha ? [baselineSha, headSha] : [baselineSha];
    const { stdout } = await execFileAsync('git', [
      'diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-color',
      '--src-prefix=a/', '--dst-prefix=b/', '--unified=4', ...revisions, '--',
    ], { cwd: repoPath, encoding: 'buffer', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  }

  async readDiff(worktreePath: string, baseSha: string, headSha?: string) {
    const range = headSha ? [baseSha, headSha] : [baseSha];
    const args = ['diff', '--find-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/'];
    const diffPatch = await runGit([...args, '--unified=4', ...range, '--'], worktreePath);
    const namesRaw = await runGit([...args, '--name-only', '-z', ...range, '--'], worktreePath);
    const changedFiles = namesRaw.split('\0').filter(Boolean);

    return { diffPatch, changedFiles };
  }

  /**
   * Reads full content of modified files (capped safely) for clean-room cross-review context.
   */
  readChangedFileSnapshots(worktreePath: string, changedFiles: string[], maxTotalChars = 48_000): string {
    const sections: string[] = [];
    let used = 0;

    for (const rel of changedFiles) {
      const fullPath = path.join(worktreePath, rel);
      if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
        sections.push(`### [DELETED] ${rel}`);
        continue;
      }
      const content = fs.readFileSync(fullPath, 'utf-8');
      const snippet =
        content.length > 10_000 ? `${content.slice(0, 10_000)}\n... [truncated]` : content;
      if (used + snippet.length > maxTotalChars) {
        sections.push(`### ${rel}\n[Omitted full text due to context cap; inspect Unified Diff]`);
        continue;
      }
      used += snippet.length;
      sections.push(`### FILE: ${rel}\n\`\`\`\n${snippet}\n\`\`\``);
    }

    return sections.join('\n\n');
  }

  /**
   * Commits all changes in a worktree as an immutable stage checkpoint.
   */
  async commitAll(worktreePath: string, message: string): Promise<string> {
    await runGit(['add', '-A'], worktreePath);
    const status = await runGit(['status', '--porcelain'], worktreePath);
    if (status.trim().length > 0) {
      await runGit(['commit', '-m', message], worktreePath);
    }
    return (await runGit(['rev-parse', 'HEAD'], worktreePath)).trim();
  }

  /**
   * Merges a child branch (e.g. Astra's backend branch) into the main integration worktree.
   */
  async mergeBranchIntoWorktree(
    integrationWorktreePath: string,
    sourceBranchName: string,
    commitMsg: string,
  ): Promise<{ conflicted: boolean; conflictSummary?: string }> {
    // Commit pending work in integration worktree first so merge is clean
    await this.commitAll(integrationWorktreePath, 'chore: pre-merge snapshot');
    await this.protectIgnoredFiles(integrationWorktreePath, 'HEAD', sourceBranchName);

    try {
      await runGit(['merge', '--no-ff', '-m', commitMsg, sourceBranchName], integrationWorktreePath);
      return { conflicted: false };
    } catch (err: unknown) {
      // Leave conflict markers or resolve via integration agent!
      const status = await runGit(['status', '--short'], integrationWorktreePath).catch(() => '');
      return {
        conflicted: true,
        conflictSummary: `${String(err)}\n${status}`,
      };
    }
  }

  /**
   * Rolls back the integration worktree to a specific checkpoint commit SHA (for model hot-swap rerun).
   */
  async resetWorktreeToSha(worktreePath: string, targetSha: string): Promise<void> {
    await runGit(['merge', '--abort'], worktreePath).catch(() => {});
    await runGit(['reset', '--hard', targetSha], worktreePath);
    await runGit(['clean', '-fd'], worktreePath);
  }

  async assertTaskWorktree(repoPath: string, worktreePath: string, branch: string) {
    await this.assertRepositoryRoot(repoPath);
    const common = async (cwd: string) => fs.realpathSync(await runGit(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd));
    if (!fs.lstatSync(path.join(worktreePath, '.git'), { throwIfNoEntry: false })?.isFile()
      || await common(repoPath) !== await common(worktreePath)
      || await runGit(['symbolic-ref', '--quiet', 'HEAD'], worktreePath) !== 'refs/heads/' + branch) {
      throw new Error('沙箱与原任务仓库或分支不一致，请先核对工作树。');
    }
  }

  async applyWorkflowOutput(repoPath: string, tree: string, branch: string, base: string, next: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (next !== base) await this.protectIgnoredFiles(tree, base, next);
    await this.assertTaskWorktree(repoPath, tree, branch);
    if (await runGit(['rev-parse', 'HEAD'], tree) !== base ||
        await runGit(['status', '--porcelain', '--untracked-files=all'], tree)) {
      throw new Error('沙箱提交或工作区内容已经变化。已保留本地修改，请先核对并恢复任务版本。');
    }
    signal.throwIfAborted();
    if (next !== base) await runGit(['merge', '--ff-only', '--no-overwrite-ignore', next], tree);
  }

  async startCheckpointBranch(repoPath: string, tree: string, branch: string, expected: string,
    baseline: string, checkpoint: string, runId: string) {
    await this.assertTaskWorktree(repoPath, tree, branch);
    if (await runGit(['status', '--porcelain', '--untracked-files=all'], tree))
      throw new Error('沙箱有未提交修改，请先保存，再从检查点重跑。');
    if (await runGit(['rev-parse', 'HEAD'], tree) !== expected)
      throw new Error('任务分支提交已经变化，请先核对手工提交。');
    if (await runGit(['merge-base', baseline, checkpoint], tree) !== baseline ||
        await runGit(['merge-base', checkpoint, expected], tree) !== checkpoint)
      throw new Error('检查点不属于当前任务基线，请重新核对。');
    // The original task branch stays reachable, including commits made after the checkpoint.
    const next = 'ai-hub/task-' + runId.slice(0, 8) + '-' + crypto.randomUUID().slice(0, 8);
    await runGit(['switch', '--no-overwrite-ignore', '-c', next, checkpoint], tree);
    return next;
  }

  async ensureIntegrationWorktree(
    repoPath: string, runId: string, integrationBranch: string, sourceBranch: string,
    recordedPath: string, recreateFromMainHead: boolean, expectedSha?: string,
  ) {
    let worktreePath = this.integrationPath(runId, recordedPath);
    const exists = fs.existsSync(worktreePath);
    if (exists) await this.assertTaskWorktree(repoPath, worktreePath, integrationBranch);
    else await this.assertRepositoryRoot(repoPath);

    if (recreateFromMainHead) {
      if (await runGit(['symbolic-ref', '--quiet', 'HEAD'], repoPath) !== 'refs/heads/' + sourceBranch)
        throw new Error('请先在主仓库检出原任务分支 ' + sourceBranch + '，再开始下一轮。');
      const headSha = await runGit(['rev-parse', 'HEAD'], repoPath);
      // Keep the previous task ref intact even if a user added commits after delivery.
      const nextBranch = 'ai-hub/task-' + runId.slice(0, 8) + '-' + crypto.randomUUID().slice(0, 8);
      if (exists && await this.hasLocalFiles(worktreePath)) {
        worktreePath = path.join(path.dirname(worktreePath), 'integration-' + crypto.randomUUID().slice(0, 8));
      } else if (exists) {
        await runGit(['worktree', 'remove', worktreePath], repoPath);
      } else await runGit(['worktree', 'prune'], repoPath);
      fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
      await runGit(['worktree', 'add', '-b', nextBranch, worktreePath, headSha], repoPath);
      return { integrationBranch: nextBranch, worktreePath, headSha };
    }

    if (!exists) {
      const tip = await runGit(['rev-parse', '--verify', 'refs/heads/' + integrationBranch], repoPath).catch(() => '');
      if (!expectedSha || !tip || tip !== expectedSha)
        throw new Error('沙箱缺失，无法核对原任务分支与交付提交。已保留分支，请先恢复原工作树。');
      await runGit(['worktree', 'prune'], repoPath);
      fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
      await runGit(['worktree', 'add', worktreePath, integrationBranch], repoPath);
      if (await runGit(['rev-parse', 'HEAD'], worktreePath) !== tip)
        throw new Error('恢复期间任务分支发生变化，请先核对工作树。');
      return { integrationBranch, worktreePath, headSha: tip };
    }
    const headSha = await runGit(['rev-parse', 'HEAD'], worktreePath);
    if ((expectedSha && expectedSha !== headSha) || await runGit(['status', '--porcelain', '--untracked-files=all'], worktreePath)) {
      throw new Error('沙箱提交或工作区内容已经变化。请保存本地改动并恢复已审查的版本，再发起追问。');
    }
    return { integrationBranch, worktreePath, headSha };
  }

  /** A deterministic one-commit delivery keeps unpublished task drafts off the destination ref. */
  async deliverySnapshot(repoPath: string, baseline: string, tip: string) {
    const [tree, date] = (await runGit(['show', '--no-show-signature', '-s', '--format=%T%n%cI', tip], repoPath)).split(/\r?\n/);
    if (tree === await runGit(['rev-parse', baseline + '^{tree}'], repoPath))
      throw new Error('交付没有文件变更，无法发布。');
    return runGit(['commit-tree', tree, '-p', baseline, '-m', 'feat(delivery): 收录已核对的交付差异'], repoPath,
      { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  }

  async assertDeliveryBase(repoPath: string, baseline: string, sourceSha: string, taskSha: string) {
    // A branch can be replaced without changing its name. Neither merge nor
    // ordinary rebase may replay upstream history missing from the displayed diff.
    for (const tip of new Set([sourceSha, taskSha])) {
      if (tip === baseline) continue;
      await runGit(['merge-base', '--is-ancestor', baseline, tip], repoPath).catch(() => {
        throw new Error('当前源分支或任务分支已不包含原任务基线。已停止合并并保留沙箱，请核对历史或基于最新主线新建任务。');
      });
    }
  }

  /**
   * Merges the verified integration branch back into the user's primary repository workspace.
   */
  async mergeBackToMainRepo(
    repoPath: string,
    integrationBranch: string,
    summary: string,
    sourceBranch: string,
    expectedTaskSha: string,
    baselineSha: string,
    requireAcceptance = false,
  ) {
    await this.assertRepositoryRoot(repoPath);
    const checkedOut = await this.currentSourceBranch(repoPath);
    if (!sourceBranch || checkedOut !== sourceBranch) {
      throw new Error('请先在主仓库检出源分支 ' + sourceBranch + '。');
    }
    if (await runGit(['status', '--porcelain'], repoPath) || await this.hasGitState(repoPath, 'MERGE_HEAD')) {
      throw new Error('主仓库有未提交内容或正在合并，请先处理后重试。');
    }
    const sourceSha = await runGit(['rev-parse', 'HEAD'], repoPath);
    let taskSha = await runGit(['rev-parse', '--verify', 'refs/heads/' + integrationBranch], repoPath);
    if (taskSha !== expectedTaskSha) throw new Error('任务分支已变化，请核对沙箱后重新合并。');
    await this.assertDeliveryBase(repoPath, baselineSha, sourceSha, taskSha);
    const needsRecheck = requireAcceptance && await runGit(['merge-base', sourceSha, taskSha], repoPath) !== sourceSha;
    // A discard restores the tree by appending a commit. Merging that entire
    // branch would leave discarded drafts reachable from the source branch.
    const discarded = await runGit(['log', '-1', '--format=%H', '--grep=^chore: discard ', baselineSha + '..' + taskSha], repoPath);
    if (discarded) {
      if (await runGit(['merge-base', sourceSha, taskSha], repoPath) === taskSha) return;
      taskSha = await this.deliverySnapshot(repoPath, baselineSha, taskSha);
    }
    const snapshot = discarded ? taskSha : undefined;
    if (needsRecheck) throw new MainMergeConflict('主分支已更新，需要重新验收。', snapshot);
    await this.protectIgnoredFiles(repoPath, sourceSha, taskSha);
    if (await this.currentSourceBranch(repoPath) !== sourceBranch || await runGit(['rev-parse', 'HEAD'], repoPath) !== sourceSha)
      throw new Error('主分支在合并检查期间发生变化，请核对后重试。');
    try {
      await runGit(['merge', '--no-ff', '-m', summary, taskSha], repoPath);
    } catch (error) {
      if (await this.hasGitState(repoPath, 'MERGE_HEAD')) {
        let conflicts: string[] = [];
        try {
          conflicts = await this.listConflictedFiles(repoPath);
        } finally {
          await runGit(['merge', '--abort'], repoPath);
        }
        if (conflicts.length) throw new MainMergeConflict(conflicts.join('\n'), snapshot, { cause: error });
      }
      throw error;
    }
    const sha = await runGit(['rev-parse', 'HEAD'], repoPath);
    // An already integrated branch returns success without creating a commit.
    if (sha === sourceSha) return;
    if (await runGit(['show', '-s', '--format=%P', sha], repoPath) !== sourceSha + ' ' + taskSha)
      throw new Error('无法确认本次合并的父提交，请检查主仓库历史。');
    return { sha, parents: { sourceBranch: checkedOut, sourceSha, taskSha } };
  }

  private async hasGitState(worktreePath: string, name: string): Promise<boolean> {
    const statePath = await runGit(['rev-parse', '--git-path', name], worktreePath);
    return fs.existsSync(path.resolve(worktreePath, statePath));
  }

  private async listConflictedFiles(worktreePath: string): Promise<string[]> {
    return (await runGit(['diff', '--name-only', '--diff-filter=U', '-z'], worktreePath))
      .split('\0').filter(Boolean);
  }

  private async rebaseStep(worktreePath: string, args: string[]): Promise<string[]> {
    try {
      await runGit(['-c', 'core.editor=true', ...args], worktreePath, { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' });
      return [];
    } catch (error) {
      const conflicts = await this.listConflictedFiles(worktreePath);
      if (conflicts.length) return conflicts;
      throw error;
    }
  }

  async detachDeliverySnapshot(repo: string, tree: string, branch: string, expected: string, snapshot: string) {
    await this.assertTaskWorktree(repo, tree, branch);
    if (await runGit(['rev-parse', 'HEAD'], tree) !== expected ||
        await runGit(['status', '--porcelain', '--untracked-files=all'], tree) ||
        await runGit(['rev-parse', expected + '^{tree}'], tree) !== await runGit(['rev-parse', snapshot + '^{tree}'], tree))
      throw new Error('沙箱版本已变化，不能变基交付快照。请核对后重试。');
    // Rebase only the net changes. Retain the old task ref, including drafts.
    await runGit(['switch', '--no-overwrite-ignore', '--detach', snapshot], tree);
  }

  async rebaseWorktreeOnto(worktreePath: string, upstreamSha: string): Promise<string[]> {
    await this.protectIgnoredFiles(worktreePath, 'HEAD', upstreamSha, true);
    return this.rebaseStep(worktreePath, ['rebase', '--rebase-merges', upstreamSha]);
  }

  async completeRebaseAfterResolve(worktreePath: string, files: string[]): Promise<string[]> {
    for (const relative of files) {
      const { absolute } = validatedWorktreeFile(worktreePath, relative);
      if (fs.lstatSync(absolute, { throwIfNoEntry: false })?.isFile()
        && /^(?:<{7,} |={7,}$|>{7,} |\|{7,} )/m.test(fs.readFileSync(absolute, 'utf8').replace(/\r/g, ''))) {
        throw new Error('文件仍有冲突标记：' + relative);
      }
    }
    await runGit(['add', '-A'], worktreePath);
    if (!await runGit(['diff', '--cached', '--name-only'], worktreePath)
      && !await this.hasGitState(worktreePath, 'MERGE_HEAD')) {
      return this.rebaseStep(worktreePath, ['rebase', '--skip']);
    }
    return this.rebaseStep(worktreePath, ['rebase', '--continue']);
  }

  async abortRebase(worktreePath: string): Promise<void> {
    if (await this.hasGitState(worktreePath, 'rebase-merge') || await this.hasGitState(worktreePath, 'rebase-apply')) {
      await runGit(['rebase', '--abort'], worktreePath);
    }
  }

  resolveSimulatedRebaseConflicts(worktreePath: string, files: string[]): void {
    for (const relative of files) {
      const { absolute } = validatedWorktreeFile(worktreePath, relative);
      if (!fs.lstatSync(absolute, { throwIfNoEntry: false })?.isFile()) {
        throw new Error('模拟变基仅支持文本冲突：' + relative);
      }
      const contents = fs.readFileSync(absolute, 'utf8');
      const merged = contents.replace(
        /^<{7,} [^\r\n]*\r?\n([\s\S]*?)(?:^\|{7,} [^\r\n]*\r?\n[\s\S]*?)?^={7,}\r?\n([\s\S]*?)^>{7,} [^\r\n]*(?:\r?\n|$)/gm,
        (_block, upstream: string, task: string) => upstream === task ? upstream : upstream + task,
      );
      if (merged === contents) throw new Error('模拟变基没有找到文本冲突标记：' + relative);
      fs.writeFileSync(absolute, merged, 'utf8');
    }
  }

  async discardFileInWorktree(
    worktreePath: string,
    baselineSha: string,
    relFilePath: string,
    expectedSha: string,
  ): Promise<{ diffPatch: string; changedFiles: string[] }> {
    const { relative } = validatedWorktreeFile(worktreePath, relFilePath);
    if (!expectedSha || await runGit(['rev-parse', 'HEAD'], worktreePath) !== expectedSha)
      throw new Error('显示的差异版本已过期，请先刷新交付。');
    if (await runGit(['status', '--porcelain', '--untracked-files=all'], worktreePath))
      throw new Error('沙箱含未提交的修改或草稿，剔除前请先保留并核对。');
    const baseline = await runGit(['rev-parse', '--verify', baselineSha + '^{commit}'], worktreePath);
    const renames = (await runGit(['diff', '--find-renames', '--diff-filter=R', '--name-status', '-z', baseline, expectedSha], worktreePath)).split('\0');
    let original: string | undefined;
    for (let i = 0; i + 2 < renames.length; i += 3) {
      if (renames[i + 2] === relative) {
        original = validateRelativeFile(renames[i + 1]);
        break;
      }
    }
    const files = original ? [original, relative] : [relative];
    const changed = (await runGit(['--literal-pathspecs', 'diff', '--no-renames', '--name-only', '-z',
      baseline, expectedSha, '--', ...files], worktreePath)).split('\0');
    if (original) {
      // A case-only rename may alias the original path. A directory swap can also
      // make the old path an ancestor of the new file. Restore in a clean checkout.
      const branch = await runGit(['branch', '--show-current'], worktreePath);
      const child = await this.createChildWorktree(worktreePath, crypto.randomUUID(), 'discard', expectedSha);
      try {
        await runGit(['--literal-pathspecs', 'rm', '--', relative], child.worktreePath);
        validatedWorktreeFile(child.worktreePath, original);
        await runGit(['--literal-pathspecs', 'restore', '--source=' + baseline, '--staged', '--worktree', '--', original],
          child.worktreePath);
        const next = await this.commitAll(child.worktreePath, 'chore: discard ' + relative);
        const affected = (await runGit(['diff', '--no-renames', '--name-only', '-z', expectedSha, next, '--'],
          child.worktreePath)).split('\0').filter(Boolean);
        if (affected.length !== 2 || !files.every(file => changed.includes(file) && affected.includes(file)))
          throw new Error('剔除改名会影响其他文件，请先核对目录变更。');
        await this.applyWorkflowOutput(worktreePath, worktreePath, branch, expectedSha, next, new AbortController().signal);
        return this.readDiff(worktreePath, baseline, next);
      } finally {
        await this.removeChildWorktree(worktreePath, child.worktreePath, child.branchName);
      }
    }
    if (!changed.includes(relative)) throw new Error('该文件不在当前交付差异中。');
    // A deleted path may have been replaced by an ignored local file.
    const exists = await runGit(['--literal-pathspecs', 'ls-tree', '-z', expectedSha, '--', relative], worktreePath);
    if (!exists && fs.lstatSync(validatedWorktreeFile(worktreePath, relative).absolute, { throwIfNoEntry: false }))
      throw new Error('原路径已有本地文件，无法安全剔除。');
    await runGit(['--literal-pathspecs', 'restore', '--source=' + baseline, '--staged', '--worktree', '--', ...files], worktreePath);
    await runGit(['--literal-pathspecs', 'commit', '--only', '-m', 'chore: discard ' + relative, '--', ...files], worktreePath);
    return this.captureDiffAgainst(worktreePath, baseline);
  }

  async revertMergedCommit(repoPath: string, mergedSha: string,
    parents: { sourceBranch: string; sourceSha: string; taskSha: string }): Promise<string> {
    if (!parents || ![mergedSha, parents.sourceSha, parents.taskSha].every(sha => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)))
      throw new Error('缺少可核对的合并记录。');
    if (await runGit(['symbolic-ref', '--quiet', 'HEAD'], repoPath) !== 'refs/heads/' + parents.sourceBranch)
      throw new Error('请先在主仓库检出原合并分支 ' + parents.sourceBranch + '。');
    if (await runGit(['status', '--porcelain'], repoPath) ||
        (await Promise.all(['MERGE_HEAD', 'REVERT_HEAD', 'CHERRY_PICK_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer']
          .map(name => this.hasGitState(repoPath, name)))).some(Boolean))
      throw new Error('主仓库有未提交内容或未结束的 Git 操作，请先处理后重试。');
    if (await runGit(['show', '-s', '--format=%P', mergedSha], repoPath) !== parents.sourceSha + ' ' + parents.taskSha ||
        await runGit(['merge-base', mergedSha, 'HEAD'], repoPath) !== mergedSha)
      throw new Error('无法确认此任务的合并提交属于当前分支，已停止撤销。');
    await this.protectIgnoredFiles(repoPath, mergedSha, parents.sourceSha);
    try {
      await runGit(['revert', '-m', '1', '--no-edit', mergedSha], repoPath);
    } catch (error) {
      if (await this.hasGitState(repoPath, 'REVERT_HEAD')) await runGit(['revert', '--abort'], repoPath);
      throw error;
    }
    return (await runGit(['rev-parse', 'HEAD'], repoPath)).trim();
  }

  /**
   * Builds a concise repository file tree snapshot for Stage 1 Carbon Planner.
   */
  buildRepoOverview(worktreePath: string, maxFiles = 220): string {
    const ignored = new Set(['.git', 'node_modules', 'dist', 'dist-electron', '__pycache__', '.venv', 'venv', 'target', 'build']);
    const files: string[] = [];

    const walk = (dir: string, relPrefix = '') => {
      if (files.length >= maxFiles) return;
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (ignored.has(entry.name)) continue;
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, rel);
        } else {
          files.push(rel);
          if (files.length >= maxFiles) break;
        }
      }
    };

    walk(worktreePath);
    if (files.length === 0) {
      return '(Empty repository — ready for greenfield project scaffolding)';
    }
    return files.join('\n');
  }
}
