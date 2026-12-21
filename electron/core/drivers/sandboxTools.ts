import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_NOTIFICATION_SETTINGS } from '../defaults.ts';
import { shellCommand } from '../platform.ts';
import { sendToPhoneOrChannel } from '../qqBridge.ts';
import { sftpDownload, sftpUpload, sshExec } from '../sshExecutor.ts';
import type { NotificationSettings } from '../types.ts';

export type DeepseekToolDelegateFn = (args: {
  task: string;
  targetPaths?: string[];
  readOnly?: boolean;
}) => Promise<string>;

export interface SandboxPermissionPolicy {
  invokeDeepseekTool?: DeepseekToolDelegateFn;
  workflowToolDelegates?: Record<string, DeepseekToolDelegateFn>;
  workflowToolDescriptions?: Record<string, string>;
  writable: boolean;
  allowShellCommands: boolean;
  /** Optional prefix allowlist for Scheme B scoped ownership (empty = any path inside worktree) */
  allowedWritePrefixes?: string[];
  /** Optional prefix denylist (e.g. prevent Neon general phase from overwriting Astra backend paths) */
  blockedWritePrefixes?: string[];
  /** Optional in-memory secret environment variables injected into shell commands */
  extraEnv?: Record<string, string>;
  /** Notification / QQ bridge settings for qq_send_to_phone tool */
  notificationSettings?: NotificationSettings;
}

export interface ToolExecutionRecord {
  name: string;
  args: Record<string, unknown>;
  result: string;
  isError?: boolean;
}

function normalizeRel(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/^\/+/, '');
}

export function resolveSafePath(worktreeRoot: string, targetRelPath: string): { fullPath: string; rel: string } {
  const rootResolved = path.resolve(worktreeRoot);
  const candidate = path.resolve(rootResolved, targetRelPath || '.');
  const relRaw = path.relative(rootResolved, candidate);
  if (relRaw === '..' || relRaw.startsWith(`..${path.sep}`) || path.isAbsolute(relRaw)) {
    throw new Error(`Path traversal blocked: "${targetRelPath}" escapes sandbox root`);
  }
  const rel = normalizeRel(relRaw);
  return { fullPath: candidate, rel };
}

function normalizeScopePath(relPath: string): string {
  const normalized = normalizeRel(relPath).replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function assertWriteAllowed(rel: string, policy: SandboxPermissionPolicy): void {
  if (!policy.writable) {
    throw new Error('Write operation rejected: current stage runs in strict Clean-Room Read-Only mode.');
  }
  const norm = normalizeScopePath(rel);
  if (policy.blockedWritePrefixes?.length) {
    for (const blocked of policy.blockedWritePrefixes) {
      const b = normalizeScopePath(blocked);
      if (b === '.' || (b && (norm === b || norm.startsWith(`${b}/`)))) {
        throw new Error(
          `Scope Guard blocked write to "${norm}": path belongs to peer specialist scope (${b}).`,
        );
      }
    }
  }
  if (policy.allowedWritePrefixes?.length) {
    const matched = policy.allowedWritePrefixes.some((prefix) => {
      const p = normalizeScopePath(prefix);
      return !p || p === '.' || norm === p || norm.startsWith(`${p}/`);
    });
    if (!matched) {
      throw new Error(
        `Scope Guard blocked write to "${norm}": allowed prefixes for this role are [${policy.allowedWritePrefixes.join(', ')}].`,
      );
    }
  }
}

const readOnlyFileTools = { list: 'list_directory', read: 'read_file', search: 'search_code' };

export function isReadOnlyFileTool(name: string) {
  return Object.values(readOnlyFileTools).includes(name);
}

export function getToolDeclarations(policy: SandboxPermissionPolicy) {
  const tools: Array<{
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  }> = [
    {
      name: readOnlyFileTools.list,
      description: 'List files and subdirectories inside a relative directory of the repository.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative directory path (use "." for root).' },
        },
        required: ['path'],
      },
    },
    {
      name: readOnlyFileTools.read,
      description: 'Read UTF-8 text content of a file inside the repository.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path of file to read.' },
          start_line: { type: 'integer', description: 'Optional 1-based start line.' },
          end_line: { type: 'integer', description: 'Optional 1-based end line.' },
        },
        required: ['path'],
      },
    },
    {
      name: readOnlyFileTools.search,
      description: 'Search for a text or regex pattern across repository source files.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Substring or regex pattern to search for.' },
        },
        required: ['query'],
      },
    },
  ];

  if (policy.writable) {
    tools.push(
      {
        name: 'write_file',
        description: 'Create or overwrite a file in the repository (creates parent directories automatically).',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative file path.' },
            content: { type: 'string', description: 'Full file content.' },
          },
          required: ['path', 'content'],
        },
      },
      {
        name: 'edit_file',
        description: 'Replace an exact string block inside an existing file.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative file path.' },
            target: { type: 'string', description: 'Exact existing text to replace.' },
            replacement: { type: 'string', description: 'Replacement text.' },
          },
          required: ['path', 'target', 'replacement'],
        },
      },
    );
  }

  const delegationNames = policy.workflowToolDelegates ? Object.keys(policy.workflowToolDelegates)
    : policy.invokeDeepseekTool ? ['delegate_deepseek_chore'] : [];
  for (const name of delegationNames) {
    tools.push({
      name,
      description: policy.workflowToolDescriptions?.[name] || 'Delegate a focused subtask to a connected tool agent. Use target_paths to scope the request and read_only for inspection.',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string' },
          target_paths: { type: 'array', items: { type: 'string' } },
          read_only: { type: 'boolean' },
        },
        required: ['task'],
      },
    });
  }

  if (policy.allowShellCommands) {
    tools.push(
      {
        name: 'run_command',
        description: 'Execute a shell command (e.g., unit tests, build, typecheck) inside the worktree.',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: process.platform === 'win32' ? 'PowerShell command to execute.' : 'POSIX /bin/sh command to execute.' },
          },
          required: ['command'],
        },
      },
      {
        name: 'ssh_exec',
        description:
          'Execute a non-interactive command on a remote server via native SSH2. Supports masked password refs ($HUB_SECRET_N) kept strictly in RAM.',
        parameters: {
          type: 'object',
          properties: {
            host: { type: 'string', description: 'Remote SSH host or IP.' },
            port: { type: 'integer', description: 'SSH port (default 22).' },
            username: { type: 'string', description: 'SSH username.' },
            password: {
              type: 'string',
              description: 'Optional password or $HUB_SECRET_N placeholder resolved from RAM.',
            },
            private_key_path: { type: 'string', description: 'Optional local private key file path.' },
            command: { type: 'string', description: 'Remote shell command to execute.' },
            timeout_ms: { type: 'integer', description: 'Optional timeout in milliseconds (default 120000).' },
          },
          required: ['host', 'username', 'command'],
        },
      },
      {
        name: 'sftp_upload',
        description:
          'Upload a local file inside the worktree to a remote server via native SFTP. Supports $HUB_SECRET_N password refs.',
        parameters: {
          type: 'object',
          properties: {
            host: { type: 'string', description: 'Remote SSH host or IP.' },
            port: { type: 'integer', description: 'SSH port (default 22).' },
            username: { type: 'string', description: 'SSH username.' },
            password: { type: 'string', description: 'Optional password or $HUB_SECRET_N placeholder.' },
            private_key_path: { type: 'string', description: 'Optional local private key path.' },
            local_rel_path: { type: 'string', description: 'Relative path inside the worktree to upload.' },
            remote_path: { type: 'string', description: 'Destination path on remote host.' },
            timeout_ms: { type: 'integer', description: 'Optional timeout in ms (default 120000).' },
          },
          required: ['host', 'username', 'local_rel_path', 'remote_path'],
        },
      },
      {
        name: 'sftp_download',
        description:
          'Download a file from a remote server into the worktree via native SFTP and verify it exists locally.',
        parameters: {
          type: 'object',
          properties: {
            host: { type: 'string', description: 'Remote SSH host or IP.' },
            port: { type: 'integer', description: 'SSH port (default 22).' },
            username: { type: 'string', description: 'SSH username.' },
            password: { type: 'string', description: 'Optional password or $HUB_SECRET_N placeholder.' },
            private_key_path: { type: 'string', description: 'Optional local private key path.' },
            remote_path: { type: 'string', description: 'Source file path on remote host.' },
            local_rel_path: { type: 'string', description: 'Relative destination path inside worktree.' },
            timeout_ms: { type: 'integer', description: 'Optional timeout in ms (default 120000).' },
          },
          required: ['host', 'username', 'remote_path', 'local_rel_path'],
        },
      },
      {
        name: 'qq_send_to_phone',
        description:
          'Send text messages, images (.png/.jpg/.webp/.gif), videos (.mp4/.mov/.mkv), and arbitrary files (.zip/.pdf/.patch/.csv/.pt) directly to QQ "我的手机" or the configured notification channel.',
        parameters: {
          type: 'object',
          properties: {
            message: { type: 'string', description: 'Optional text message body.' },
            file_paths: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional list of worktree-relative or existing file paths to send.',
            },
            target_name: {
              type: 'string',
              description: 'Optional override target name (default "我的手机" or configured target).',
            },
          },
        },
      },
    );
  }

  return tools;
}

export async function executeSandboxTool(
  worktreeRoot: string,
  policy: SandboxPermissionPolicy,
  toolName: string,
  args: Record<string, unknown>,
  extraEnv?: Record<string, string>,
): Promise<ToolExecutionRecord> {
  const mergedEnv: Record<string, string> = {
    ...(policy.extraEnv || {}),
    ...(extraEnv || {}),
  };
  try {
    const delegate = policy.workflowToolDelegates
      ? (Object.hasOwn(policy.workflowToolDelegates, toolName) ? policy.workflowToolDelegates[toolName] : undefined)
      : toolName === 'delegate_deepseek_chore' ? policy.invokeDeepseekTool : undefined;
    if (delegate) {
      const task = typeof args.task === 'string' ? args.task.trim() : '';
      if (!task) throw new Error('DeepSeek delegation requires a non-empty task.');
      const targetPaths = args.target_paths ?? args.targetPaths;
      if (targetPaths !== undefined &&
          (!Array.isArray(targetPaths) || !targetPaths.every((item) => typeof item === 'string' && item.trim()))) {
        throw new Error('DeepSeek target paths must be an array of non-empty strings.');
      }
      const readOnly = Boolean(args.read_only ?? args.readOnly);
      const result = await delegate({ task, targetPaths, readOnly });
      return { name: toolName, args, result };
    }
    if (toolName === 'delegate_deepseek_chore') {
      return { name: toolName, args, isError: true, result: 'DeepSeek automation tool is disabled for this role or run.' };
    }
    switch (toolName) {
      case 'list_directory': {
        const { fullPath } = resolveSafePath(worktreeRoot, String(args.path || '.'));
        if (!fs.existsSync(fullPath)) {
          return { name: toolName, args, result: `Directory does not exist: ${args.path}`, isError: true };
        }
        const entries = fs.readdirSync(fullPath, { withFileTypes: true });
        const formatted = entries
          .filter((e) => e.name !== '.git' && e.name !== 'node_modules')
          .map((e) => (e.isDirectory() ? `[DIR]  ${e.name}/` : `[FILE] ${e.name}`))
          .join('\n');
        return { name: toolName, args, result: formatted || '(empty directory)' };
      }

      case 'read_file': {
        const { fullPath } = resolveSafePath(worktreeRoot, String(args.path || ''));
        if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
          return { name: toolName, args, result: `File not found: ${args.path}`, isError: true };
        }
        const raw = fs.readFileSync(fullPath, 'utf-8');
        const lines = raw.split(/\r?\n/);
        const start = Math.max(1, Number(args.start_line || 1));
        const end = Math.min(lines.length, Number(args.end_line || Math.min(lines.length, start + 399)));
        const numbered = lines
          .slice(start - 1, end)
          .map((line, idx) => `${start + idx}: ${line}`)
          .join('\n');
        return { name: toolName, args, result: numbered || '(empty file)' };
      }

      case 'search_code': {
        const query = String(args.query || '');
        if (!query) return { name: toolName, args, result: 'Empty query', isError: true };
        const regex = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        const hits: string[] = [];

        const walk = (dir: string, relBase = '') => {
          if (hits.length >= 60) return;
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (['.git', 'node_modules', 'dist', 'dist-electron'].includes(entry.name)) continue;
            const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
              walk(full, rel);
            } else if (fs.statSync(full).size < 512_000) {
              const text = fs.readFileSync(full, 'utf-8');
              const lines = text.split(/\r?\n/);
              lines.forEach((line, i) => {
                if (hits.length < 60 && regex.test(line)) {
                  hits.push(`${rel}:${i + 1}: ${line.trim().slice(0, 160)}`);
                }
              });
            }
          }
        };
        walk(worktreeRoot);
        return { name: toolName, args, result: hits.join('\n') || 'No matches found.' };
      }

      case 'write_file': {
        const { fullPath, rel } = resolveSafePath(worktreeRoot, String(args.path || ''));
        assertWriteAllowed(rel, policy);
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, String(args.content ?? ''), 'utf-8');
        return { name: toolName, args: { path: rel }, result: `Wrote ${rel} successfully.` };
      }

      case 'edit_file': {
        const { fullPath, rel } = resolveSafePath(worktreeRoot, String(args.path || ''));
        assertWriteAllowed(rel, policy);
        if (!fs.existsSync(fullPath)) {
          return { name: toolName, args: { path: rel }, result: `File not found: ${rel}`, isError: true };
        }
        const existing = fs.readFileSync(fullPath, 'utf-8');
        const target = String(args.target ?? '');
        const replacement = String(args.replacement ?? '');
        if (!target || !existing.includes(target)) {
          return {
            name: toolName,
            args: { path: rel },
            result: `Target snippet not found in ${rel}. Read the file first to verify exact text.`,
            isError: true,
          };
        }
        const updated = existing.split(target).join(replacement);
        fs.writeFileSync(fullPath, updated, 'utf-8');
        return { name: toolName, args: { path: rel }, result: `Updated ${rel} successfully.` };
      }

      case 'run_command': {
        if (!policy.allowShellCommands) {
          throw new Error('Shell execution is disabled for this read-only role.');
        }
        const cmd = String(args.command || '');
        const output = await new Promise<string>((resolve) => {
          const child = spawn(...shellCommand(cmd), {
            cwd: worktreeRoot,
            windowsHide: true,
            env: {
              ...process.env,
              ...mergedEnv,
            },
          });
          let buf = '';
          const timer = setTimeout(() => {
            child.kill();
            buf += '\n[Command timed out after 60s]';
          }, 60_000);
          child.stdout.on('data', (d) => {
            buf += d.toString();
          });
          child.stderr.on('data', (d) => {
            buf += d.toString();
          });
          child.on('close', (code) => {
            clearTimeout(timer);
            resolve(`[exit=${code ?? 1}]\n${buf.slice(0, 12_000)}`);
          });
          child.on('error', (e) => {
            clearTimeout(timer);
            resolve(`[spawn error] ${String(e)}`);
          });
        });
        return { name: toolName, args, result: output };
      }

      case 'ssh_exec': {
        if (!policy.allowShellCommands) {
          throw new Error('SSH execution is disabled for this read-only role.');
        }
        const res = await sshExec({
          host: String(args.host || ''),
          port: args.port !== undefined ? Number(args.port) : 22,
          username: String(args.username || ''),
          password: args.password !== undefined ? String(args.password) : undefined,
          privateKeyPath:
            args.private_key_path !== undefined
              ? String(args.private_key_path)
              : args.privateKeyPath !== undefined
                ? String(args.privateKeyPath)
                : undefined,
          command: String(args.command || ''),
          timeoutMs:
            args.timeout_ms !== undefined
              ? Number(args.timeout_ms)
              : args.timeoutMs !== undefined
                ? Number(args.timeoutMs)
                : 120_000,
          extraEnv: mergedEnv,
        });
        const formatted = [
          `[ssh exit=${res.exitCode}${res.timedOut ? ' TIMED_OUT' : ''}]`,
          res.stdout ? `STDOUT:\n${res.stdout}` : '',
          res.stderr ? `STDERR:\n${res.stderr}` : '',
        ]
          .filter(Boolean)
          .join('\n');
        return {
          name: toolName,
          args: { host: args.host, port: args.port ?? 22, username: args.username, command: args.command },
          result: formatted,
          isError: res.exitCode !== 0,
        };
      }

      case 'sftp_upload': {
        if (!policy.allowShellCommands) {
          throw new Error('SFTP upload is disabled for this read-only role.');
        }
        const localRel = String(args.local_rel_path ?? args.localRelPath ?? '');
        const remotePath = String(args.remote_path ?? args.remotePath ?? '');
        const res = await sftpUpload({
          host: String(args.host || ''),
          port: args.port !== undefined ? Number(args.port) : 22,
          username: String(args.username || ''),
          password: args.password !== undefined ? String(args.password) : undefined,
          privateKeyPath:
            args.private_key_path !== undefined
              ? String(args.private_key_path)
              : args.privateKeyPath !== undefined
                ? String(args.privateKeyPath)
                : undefined,
          worktreeRoot,
          localRelPath: localRel,
          remotePath,
          timeoutMs:
            args.timeout_ms !== undefined
              ? Number(args.timeout_ms)
              : args.timeoutMs !== undefined
                ? Number(args.timeoutMs)
                : 120_000,
          extraEnv: mergedEnv,
        });
        return {
          name: toolName,
          args: { host: args.host, local_rel_path: res.localRelPath, remote_path: res.remotePath },
          result: `SFTP uploaded ${res.localRelPath} -> ${res.remotePath} (${res.bytes} bytes)`,
        };
      }

      case 'sftp_download': {
        if (!policy.allowShellCommands) {
          throw new Error('SFTP download is disabled for this read-only role.');
        }
        const localRel = String(args.local_rel_path ?? args.localRelPath ?? '');
        const remotePath = String(args.remote_path ?? args.remotePath ?? '');
        const { rel } = resolveSafePath(worktreeRoot, localRel);
        assertWriteAllowed(rel, policy);
        const res = await sftpDownload({
          host: String(args.host || ''),
          port: args.port !== undefined ? Number(args.port) : 22,
          username: String(args.username || ''),
          password: args.password !== undefined ? String(args.password) : undefined,
          privateKeyPath:
            args.private_key_path !== undefined
              ? String(args.private_key_path)
              : args.privateKeyPath !== undefined
                ? String(args.privateKeyPath)
                : undefined,
          worktreeRoot,
          remotePath,
          localRelPath: rel,
          timeoutMs:
            args.timeout_ms !== undefined
              ? Number(args.timeout_ms)
              : args.timeoutMs !== undefined
                ? Number(args.timeoutMs)
                : 120_000,
          extraEnv: mergedEnv,
        });
        return {
          name: toolName,
          args: { host: args.host, remote_path: res.remotePath, local_rel_path: res.localRelPath },
          result: `SFTP downloaded ${res.remotePath} -> ${res.localRelPath} (${res.bytes} bytes)`,
        };
      }

      case 'qq_send_to_phone': {
        if (!policy.allowShellCommands) {
          throw new Error('qq_send_to_phone is disabled for this read-only role.');
        }
        const rawList = Array.isArray(args.file_paths)
          ? args.file_paths
          : Array.isArray(args.filePaths)
            ? args.filePaths
            : [];
        const resolvedFiles: string[] = [];
        for (const item of rawList) {
          const pStr = String(item || '').trim();
          if (!pStr) continue;
          if (path.isAbsolute(pStr) && fs.existsSync(pStr)) {
            resolvedFiles.push(pStr);
          } else {
            const { fullPath } = resolveSafePath(worktreeRoot, pStr);
            resolvedFiles.push(fullPath);
          }
        }
        const settings = policy.notificationSettings || DEFAULT_NOTIFICATION_SETTINGS;
        const sendRes = await sendToPhoneOrChannel({
          settings,
          message: args.message !== undefined ? String(args.message) : undefined,
          filePaths: resolvedFiles,
          overrideTargetName:
            args.target_name !== undefined
              ? String(args.target_name)
              : args.targetName !== undefined
                ? String(args.targetName)
                : undefined,
        });
        return {
          name: toolName,
          args,
          result: sendRes.ok
            ? `Sent via ${sendRes.channel} to "${sendRes.target}" (text=${sendRes.sentText}, files=${sendRes.sentFiles.length})`
            : `Send failed (${sendRes.channel}): ${sendRes.reason || 'unknown error'}`,
          isError: !sendRes.ok,
        };
      }

      default:
        return { name: toolName, args, result: `Unknown tool: ${toolName}`, isError: true };
    }
  } catch (err: unknown) {
    return {
      name: toolName,
      args,
      result: err instanceof Error ? err.message : String(err),
      isError: true,
    };
  }
}
