import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { HubDatabase } from './db.ts';
import type { SkillTool } from './drivers/nodeTools.ts';
import { NodeAccessError } from './nodeAccess.ts';
import { defaultPython, stopCliProcess, nodePackageCommand, powerShellUtf8, toolEnvironment } from './platform.ts';
import { runtimePath, skillPackages } from './skillPackage.ts';
import type { NodeSkill, NodeSkillRef } from './workflowGraph.ts';

const windows = process.platform === 'win32';
const installing = new Set<string>();

function resolvePackage(db: HubDatabase, ref: NodeSkillRef) {
  const skill = skillPackages(db, ref.id)[0];
  if (!skill || skill.digest !== ref.digest) throw new NodeAccessError('技能已删除或内容已变更。');
  return { skill, root: runtimePath(db, skill.id, skill.digest) };
}

async function materialize(skill: NodeSkill, folder: string) {
  for (const file of skill.files!) {
    const location = path.resolve(folder, file.path);
    if (!location.startsWith(folder + path.sep)) throw new Error('技能文件位置无效。');
    await fs.promises.mkdir(path.dirname(location), { recursive:true });
    // Windows PowerShell 5 reads scripts without a BOM using the system ANSI code page.
    const bom = windows && file.path.endsWith('.ps1') && !file.text.startsWith('\uFEFF');
    await fs.promises.writeFile(location, bom ? '\uFEFF' + file.text : file.text, { flag:'wx', encoding:'utf8' });
  }
}

function execute(bin: string, args: string[], cwd: string, timeout: number, signal?: AbortSignal, stdin = '',
  extraEnv: NodeJS.ProcessEnv = {}): Promise<string> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env:{ ...toolEnvironment(), PYTHONIOENCODING:'utf-8',
      PYTHONNOUSERSITE:'1', PIP_DISABLE_PIP_VERSION_CHECK:'1', ...extraEnv }, windowsHide:true, shell:false });
    let stdout = '', stderr = '', reason = '', bytes = 0;
    const stop = (message: string) => {
      if (reason) return;
      reason = message;
      stopCliProcess(child);
    };
    const abort = () => stop('已取消脚本运行。');
    const timer = setTimeout(() => stop('技能操作超时。'), timeout);
    signal?.addEventListener('abort', abort, { once:true });
    child.stdout.setEncoding('utf8').on('data', text => {
      bytes += Buffer.byteLength(text);
      if (bytes > 65536) stop('技能输出超过 64 KiB。');
      else stdout += text;
    });
    child.stderr.setEncoding('utf8').on('data', text => { stderr = (stderr + text).slice(-2000); });
    child.once('error', () => { reason = '无法启动 ' + path.basename(bin) + '，请检查本机运行环境。'; });
    child.stdin.on('error', () => {});
    child.stdin.end(stdin, 'utf8');
    child.once('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (reason || code !== 0) reject(new Error(reason || (path.basename(bin) + ' 退出码 ' + code + ' ' + stderr.slice(-600))));
      else resolve(stdout.trim() || '执行成功，无标准输出。');
    });
  });
}

const venvPython = (root: string) => path.join(root, '.venv', windows ? 'Scripts/python.exe' : 'bin/python');
const python = (db: HubDatabase) => db.getConfig().credentials.pythonPath.trim() || defaultPython;

function validateNpmFiles(skill: NodeSkill) {
  function checkDependencies(manifest: Record<string, unknown>) {
    if (manifest.overrides !== undefined || manifest.workspaces !== undefined)
      throw new Error('技能 Node 依赖暂不支持 overrides 或 workspaces。');
    for (const field of ['dependencies', 'optionalDependencies', 'devDependencies', 'peerDependencies']) {
      const list = manifest[field];
      if (list === undefined) continue;
      if (!list || typeof list !== 'object' || Array.isArray(list)) throw new Error('package.json 依赖格式无效。');
      for (const [name, version] of Object.entries(list)) {
        if (!/^(?:@[a-z\d][a-z\d._-]*\/)?[a-z\d][a-z\d._-]*$/i.test(name) || typeof version !== 'string' ||
            !/^[a-z\d.*^~<>=|+ -]+$/i.test(version))
          throw new Error('Node 依赖只支持 npm registry 中的包名和版本范围。');
      }
    }
  }
  for (const file of skill.files ?? []) {
    if (file.path.endsWith('package.json')) checkDependencies(JSON.parse(file.text));
    if (file.path.endsWith('package-lock.json')) {
      const lock = JSON.parse(file.text);
      if (![2, 3].includes(lock?.lockfileVersion) || !lock.packages || typeof lock.packages !== 'object')
        throw new Error('请提供 npm lockfileVersion 2 或 3 的依赖清单。');
      for (const [name, entry] of Object.entries(lock.packages as Record<string, Record<string, unknown>>)) {
        if (name && (!/^(?:node_modules\/(?:@[\w.-]+\/)?[\w.-]+\/?)+$/.test(name) ||
            name.split('/').some(segment => segment === '..' || segment === '.') || entry.link))
          throw new Error('package-lock.json 不支持本机路径和链接依赖。');
        if (entry.resolved !== undefined && (typeof entry.resolved !== 'string' ||
            !/^https:\/\/registry\.npmjs\.org\//i.test(entry.resolved)))
          throw new Error('package-lock.json 只能从 npmjs.org 读取包。');
        checkDependencies(entry);
      }
    }
  }
}

export async function installSkill(db: HubDatabase, ref: NodeSkillRef, signal?: AbortSignal) {
  const { skill, root } = resolvePackage(db, ref);
  if (skill.installed) return skill;
  if (installing.has(root)) throw new Error('该技能正在安装。');
  installing.add(root);
  try {
    signal?.throwIfAborted();
    await fs.promises.mkdir(db.skillRoot, { recursive:true });
    validateNpmFiles(skill);
    // Only clean the private version directory of this skill after an interrupted installation.
    if (path.dirname(root) !== db.skillRoot || fs.lstatSync(root, { throwIfNoEntry:false })?.isSymbolicLink())
      throw new Error('技能运行目录无效。');
    await fs.promises.rm(root, { recursive:true, force:true });
    await fs.promises.mkdir(root);
    await materialize(skill, root);
    const requirements = skill.dependencies!.filter(p => p.endsWith('requirements.txt'));
    if (requirements.length) {
      for (const p of requirements) {
        const lines = skill.files!.find(f => f.path === p)!.text.split(/\r?\n/);
        if (lines.some(line => line.trim() && !line.trim().startsWith('#') &&
            !/^[\da-z][\w.-]*(?:\[[\w.,-]+\])?(?:\s*(?:===?|[<>!~]=?|<|>)\s*[\w.*+-]+(?:\s*,\s*(?:===?|[<>!~]=?)\s*[\w.*+-]+)*)?\s*(?:#.*)?$/i.test(line.trim())))
          throw new Error('仅支持包名和版本范围形式的 requirements.txt。');
      }
      await execute(python(db), ['-I','-m','venv',path.join(root,'.venv')], root, 120_000, signal);
      await execute(venvPython(root), ['-I','-m','pip','--isolated','install','--disable-pip-version-check','--no-input',
        '--only-binary=:all:','--index-url','https://pypi.org/simple', ...requirements.flatMap(p => ['-r', p])],
      root, 180_000, signal);
    }
    for (const manifest of skill.dependencies!.filter(p => p.endsWith('package.json'))) {
      const folder = path.dirname(path.join(root, manifest));
      const npm = nodePackageCommand('npm');
      const command = fs.existsSync(path.join(folder, 'package-lock.json')) ? 'ci' : 'install';
      const config=path.join(root,'.trio-npmrc');
      await fs.promises.writeFile(config,'registry=https://registry.npmjs.org/\n', {flag:'w',encoding:'utf8'});
      await execute(npm.bin, [...npm.args, command, '--ignore-scripts', '--no-fund', '--no-audit', '--loglevel=error',
        '--userconfig',config,'--globalconfig',path.join(root,'.trio-global-npmrc'),'--registry','https://registry.npmjs.org/',
        '--prefix', folder], folder, 180_000, signal);
    }
    resolvePackage(db, ref);
    await fs.promises.writeFile(path.join(root, '.ready-' + skill.digest), '', {flag:'wx'});
    return resolvePackage(db, ref).skill;
  } finally { installing.delete(root); }
}

export async function runSkill(db: HubDatabase, ref: NodeSkillRef, name: string, args: unknown = [],
  input: unknown = '', signal?: AbortSignal) {
  const { skill, root } = resolvePackage(db, ref);
  if (!ref.scripts?.includes(name) || !skill.entries?.includes(name)) throw new NodeAccessError('请选择此版本已包含的脚本。');
  if (!skill.installed) throw new NodeAccessError('请先安装技能依赖。');
  if (!Array.isArray(args) || args.length > 32 || args.some(a => typeof a !== 'string' || a.length > 2048 || a.includes('\0'))
      || typeof input !== 'string' || input.length > 32_000) throw new Error('脚本参数需为字符串数组，标准输入限 32,000 字符。');
  await fs.promises.mkdir(path.join(root,'scripts'), { recursive:true });
  const work = await fs.promises.mkdtemp(path.join(root, 'scripts', '.run-'));
  try {
    await materialize(skill, work);
    const script = path.join(work, name);
    const ext = path.extname(script);
    const py = skill.dependencies?.some(p => p.endsWith('requirements.txt')) ? venvPython(root) : python(db);
    const [bin, prefix]: [string,string[]] = ext === '.py' ? [py, ['-B']] :
      ext === '.ps1' ? [windows ? 'powershell.exe' : 'pwsh', ['-NoProfile','-NonInteractive','-File']] :
      ext === '.sh' ? [windows ? 'bash.exe' : '/bin/sh', []] : ['node', []];
    resolvePackage(db, ref);
    if (windows && ext === '.ps1') {
      // Keep the script and its arguments out of command text. A separate file also
      // preserves the original param block, #requires and $PSScriptRoot.
      const launcher = path.join(work, '.trio-utf8.ps1');
      await fs.promises.writeFile(launcher, [
        powerShellUtf8,
        '& $env:TRIO_SKILL_ENTRY @args',
        'if (!$?) { if ($LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 } }',
      ].join('\r\n'), {flag:'wx'});
      return await execute(bin, [...prefix, launcher, ...args], work, 60_000, signal, input,
        { TRIO_SKILL_ENTRY:script, NODE_PATH: path.join(root, 'scripts', 'node_modules') });
    }
    // Windows may resolve bash.exe to WSL. Both WSL and Git Bash understand a path relative to cwd.
    const entry = windows && ext === '.sh' ? './' + name : script;
    return await execute(bin, [...prefix, entry, ...args], work, 60_000, signal, input,
      { NODE_PATH: path.join(root, 'scripts', 'node_modules') });
  } finally {
    if (path.dirname(work) === path.join(root,'scripts')) await fs.promises.rm(work, {recursive:true,force:true,maxRetries:3});
  }
}

export async function removeSkillPackage(db: HubDatabase, id: string) {
  if (!/^pkg-[a-f0-9-]{36}$/.test(id)) return;
  const row=db.skillPackages(id)[0];
  if(row) {
    const root=runtimePath(db,row.id,row.digest);
    if (installing.has(root)) throw new Error('该技能正在安装，完成后再删除。');
    if(path.dirname(root)===path.resolve(db.skillRoot) && !fs.lstatSync(root,{throwIfNoEntry:false})?.isSymbolicLink())
      await fs.promises.rm(root,{recursive:true,force:true,maxRetries:3});
  }
}

export function nodeScriptTools(db: HubDatabase, refs: NodeSkillRef[], signal?: AbortSignal): SkillTool[] {
  const tools: SkillTool[] = [];
  for (const ref of refs) {
    if (!ref.scripts?.length) continue;
    const { skill } = resolvePackage(db, ref);
    if (!skill.installed) throw new NodeAccessError('请先为「' + skill.name + '」安装依赖。');
    for (const script of ref.scripts) {
      if (!skill.entries?.includes(script)) throw new NodeAccessError('Skill 脚本授权无效。');
      tools.push({
        name: 'trio_skill_' + (tools.length + 1),
        description: '运行已授权的 ' + skill.name + ' / ' + script + '。args 为命令行参数数组，stdin 为标准输入，返回标准输出。',
        parameters: { type: 'object', properties: { args: { type: 'array', items:{type:'string'} }, stdin:{type:'string'} } },
        async run({ args, stdin }) {
          try { return { result: (await runSkill(db, ref, script, args, stdin, signal)).slice(0, 32_000) }; }
          catch (error) {
            signal?.throwIfAborted();
            if (error instanceof NodeAccessError) throw error;
            return { result:'脚本执行失败，请在节点面板中检查参数和本机环境。', isError:true };
          }
        },
      });
    }
  }
  return tools;
}
