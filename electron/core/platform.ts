import { execFile, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const defaultPython = process.platform === 'win32' ? 'python' : 'python3';

export function toolEnvironment() {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'WINDIR', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR',
    'APPDATA', 'LOCALAPPDATA', 'LANG', 'LC_ALL', 'COMSPEC', 'PROGRAMFILES', 'PROGRAMDATA']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

export function nodePackageCommand(name: 'npm' | 'npx') {
  if (process.platform !== 'win32') return { bin: name, args: [] as string[] };
  for (const folder of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(folder)) continue;
    const cli = path.join(folder, 'node_modules/npm/bin/' + name + '-cli.js');
    if (fs.statSync(cli, { throwIfNoEntry:false })?.isFile()) return { bin: 'node', args:[cli] };
  }
  throw new Error('未找到 ' + name + '，请先安装 Node.js。');
}

export function cliLaunch(command: string) {
  const bin = command.trim();
  if (process.platform !== 'win32') return { bin, shell: false };
  const executable = bin.replace(/^"(.+\.exe)"$/i, '$1');
  return { bin: executable, shell: !/\.exe$/i.test(executable) };
}

export async function stopCliProcess(child: ChildProcess, ownGroup = false): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform !== 'win32') {
    if (ownGroup) {
      try { process.kill(-child.pid, 'SIGKILL'); return; }
      catch { /* The group may have exited concurrently. */ }
    }
    child.kill();
    return;
  }
  const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
  const pid = child.pid;
  await new Promise<void>(resolve => {
    execFile(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, error => {
      if (error && child.exitCode === null && child.signalCode === null) child.kill();
      resolve();
    });
  });
}

export const powerShellUtf8 = '[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n'
  + '$OutputEncoding = [Console]::OutputEncoding\n';

export function shellCommand(command: string, platform = process.platform): [string, string[]] {
  return platform === 'win32'
    ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', powerShellUtf8 + command]]
    : ['/bin/sh', ['-c', command]];
}

export function extendCliPath() {
  const home = os.homedir();
  const windows = process.platform === 'win32';
  const folders = windows ? [
    process.env.APPDATA && path.join(process.env.APPDATA, 'npm'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'cmd'),
  ] : [
    '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/snap/bin',
    path.join(home, '.npm-global', 'bin'), path.join(home, '.volta', 'bin'),
    path.join(home, '.bun', 'bin'), path.join(home, '.agy', 'bin'),
    path.join(home, '.antigravity', 'bin'),
  ];
  folders.push(path.join(home, '.local', 'bin'));
  const entries = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const normalize = (folder: string) => windows ? path.normalize(folder).toLowerCase() : path.normalize(folder);
  const known = new Set(entries.map(normalize));
  for (const folder of folders) {
    if (!folder || !path.isAbsolute(folder) || known.has(normalize(folder))) continue;
    if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) continue;
    entries.push(folder);
    known.add(normalize(folder));
  }
  process.env.PATH = entries.join(path.delimiter);
}
