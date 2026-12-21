import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import { nodePackageCommand, toolEnvironment } from './platform.ts';
import type { McpServerConfig } from './types.ts';

export interface McpToolInfo {
  serverId: string;
  serverName: string;
  toolName: string;
  qualifiedName: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpServerStatus {
  serverId: string;
  serverName: string;
  connected: boolean;
  tools: McpToolInfo[];
  error?: string;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface McpRawTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

const MCP_PROTOCOL_VERSION = '2024-11-05';
const MCP_CLIENT_INFO = { name: 'ai-coding-control-plane', version: '1.0.0' };

export function sanitizeMcpServerId(id: string): string {
  return (id || 'mcp').replace(/[^a-zA-Z0-9_-]/g, '_');
}

export function formatMcpQualifiedToolName(serverId: string, toolName: string): string {
  return `mcp__${sanitizeMcpServerId(serverId)}__${toolName}`;
}

export function parseMcpQualifiedToolName(
  qualifiedName: string,
): { serverId: string; toolName: string } | null {
  if (!qualifiedName.startsWith('mcp__')) return null;
  const rest = qualifiedName.slice('mcp__'.length);
  const sepIdx = rest.indexOf('__');
  if (sepIdx <= 0 || sepIdx + 2 >= rest.length) return null;
  return {
    serverId: rest.slice(0, sepIdx),
    toolName: rest.slice(sepIdx + 2),
  };
}

class StdioMcpSession {
  readonly config: McpServerConfig;
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();
  private initialized = false;
  private initPromise: Promise<void> | null = null;

  constructor(config: McpServerConfig) {
    this.config = config;
  }

  private ensureProcess(): void {
    if (this.child && !this.child.killed && this.child.exitCode === null) return;
    if (!this.config.command?.trim()) {
      throw new Error(`MCP stdio server "${this.config.name}" is missing command`);
    }

    const command = this.config.command;
    const launcher = process.platform === 'win32' && /^(?:npm|npx)(?:\.cmd)?$/i.test(command)
      ? nodePackageCommand(command.toLowerCase().startsWith('npx') ? 'npx' : 'npm') : { bin: command, args: [] };
    const child = spawn(launcher.bin, [...launcher.args, ...(this.config.args ?? [])], {
      windowsHide: true,
      env: {
        ...(this.config.nodeOnly ? toolEnvironment() : process.env),
        ...(this.config.env || {}),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.child = child;
    this.initialized = false;

    child.stderr.resume();
    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (rawLine) => {
      const line = rawLine.trim();
      if (!line || !line.startsWith('{')) return;
      try {
        const msg = JSON.parse(line) as JsonRpcResponse;
        if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          } else {
            entry.resolve(msg.result);
          }
        }
      } catch {
        // Ignore non-JSON log lines
      }
    });

    child.on('exit', (code) => {
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`MCP stdio server "${this.config.name}" exited (code=${code ?? 'null'})`));
      }
      this.pending.clear();
      this.child = null;
      this.initialized = false;
      this.initPromise = null;
    });

    child.on('error', (err) => {
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      this.pending.clear();
      this.child = null;
      this.initialized = false;
      this.initPromise = null;
    });
  }

  private sendRaw(payload: Record<string, unknown>): void {
    if (!this.child || !this.child.stdin.writable) {
      throw new Error(`MCP stdio server "${this.config.name}" stdin is not writable`);
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  request(method: string, params?: Record<string, unknown>, timeoutMs = 15_000): Promise<unknown> {
    this.ensureProcess();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.sendRaw({
          jsonrpc: '2.0',
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    if (!this.child || !this.child.stdin.writable) return;
    this.sendRaw({
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  async ensureInitialized(): Promise<void> {
    if (this.initialized && this.child && this.child.exitCode === null) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      await this.request('initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: MCP_CLIENT_INFO,
      });
      this.notify('notifications/initialized', {});
      this.initialized = true;
    })();

    try {
      await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  close(): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('MCP session closed'));
    }
    this.pending.clear();
    if (this.child) {
      try {
        this.child.kill();
      } catch {
        // ignore
      }
      this.child = null;
    }
    this.initialized = false;
    this.initPromise = null;
  }
}

class HttpMcpSession {
  readonly config: McpServerConfig;
  private nextId = 1;
  private sessionId?: string;
  private initialized = false;

  constructor(config: McpServerConfig) {
    this.config = config;
  }

  private async postJsonRpc(
    payload: Record<string, unknown>,
    expectResponse: boolean,
    timeoutMs = 15_000,
  ): Promise<unknown> {
    const url = (this.config.url || '').trim();
    if (!url) {
      throw new Error(`MCP HTTP server "${this.config.name}" is missing url`);
    }
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (this.sessionId) {
      headers['mcp-session-id'] = this.sessionId;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      const returnedSession = resp.headers.get('mcp-session-id');
      if (returnedSession) {
        this.sessionId = returnedSession;
      }

      if (!resp.ok) {
        const errBody = await resp.text().catch(() => '');
        throw new Error(`MCP HTTP ${resp.status}: ${errBody.slice(0, 400)}`);
      }
      if (!expectResponse) return undefined;

      const contentType = (resp.headers.get('content-type') || '').toLowerCase();
      const rawText = await resp.text();
      if (!rawText.trim()) return undefined;

      let parsed: JsonRpcResponse | null = null;
      if (contentType.includes('text/event-stream')) {
        const lines = rawText.split(/\r?\n/);
        for (const l of lines) {
          if (l.startsWith('data:')) {
            const candidate = l.slice(5).trim();
            if (candidate.startsWith('{')) {
              parsed = JSON.parse(candidate) as JsonRpcResponse;
            }
          }
        }
      } else {
        parsed = JSON.parse(rawText) as JsonRpcResponse;
      }

      if (!parsed) return undefined;
      if (parsed.error) {
        throw new Error(parsed.error.message || JSON.stringify(parsed.error));
      }
      return parsed.result;
    } finally {
      clearTimeout(timer);
    }
  }

  async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    await this.request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: MCP_CLIENT_INFO,
    });
    await this.postJsonRpc(
      {
        jsonrpc: '2.0',
        method: 'notifications/initialized',
        params: {},
      },
      false,
    ).catch(() => {});
    this.initialized = true;
  }

  request(method: string, params?: Record<string, unknown>, timeoutMs = 15_000): Promise<unknown> {
    const id = this.nextId++;
    return this.postJsonRpc(
      {
        jsonrpc: '2.0',
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      },
      true,
      timeoutMs,
    );
  }

  close(): void {
    this.initialized = false;
    this.sessionId = undefined;
  }
}

export class McpClientManager {
  private sessions = new Map<string, { fingerprint: string; session: StdioMcpSession | HttpMcpSession }>();

  private configFingerprint(server: McpServerConfig): string {
    return JSON.stringify({
      transport: server.transport,
      command: server.command || '',
      args: server.args || [],
      env: server.env || {},
      url: server.url || '',
      nodeOnly: !!server.nodeOnly,
    });
  }

  private getOrCreateSession(server: McpServerConfig): StdioMcpSession | HttpMcpSession {
    const key = sanitizeMcpServerId(server.id);
    const fp = this.configFingerprint(server);
    const existing = this.sessions.get(key);
    if (existing && existing.fingerprint === fp) {
      return existing.session;
    }
    if (existing) {
      existing.session.close();
      this.sessions.delete(key);
    }
    const session =
      server.transport === 'http' ? new HttpMcpSession(server) : new StdioMcpSession(server);
    this.sessions.set(key, { fingerprint: fp, session });
    return session;
  }

  async listServerTools(server: McpServerConfig): Promise<McpServerStatus> {
    const serverId = sanitizeMcpServerId(server.id);
    try {
      const session = this.getOrCreateSession(server);
      await session.ensureInitialized();
      const rawTools: McpRawTool[] = [];
      const cursors = new Set<string>();
      const names = new Set<string>();
      let cursor: string | undefined;
      for (;;) {
        if (cursors.size >= 100) throw new Error('MCP 工具列表超过 100 页。');
        const page = await session.request('tools/list', cursor === undefined ? {} : { cursor }) as
          { tools?: McpRawTool[]; nextCursor?: unknown } | undefined;
        if (!Array.isArray(page?.tools)) throw new Error('MCP 工具列表格式无效。');
        if (rawTools.length + page.tools.length > 4096) throw new Error('MCP 工具列表超过 4096 项。');
        for (const tool of page.tools) {
          if (typeof tool?.name !== 'string' || !tool.name.trim() || names.has(tool.name))
            throw new Error('MCP 工具名称无效或重复。');
          names.add(tool.name);
          rawTools.push(tool);
        }
        if (page.nextCursor == null) break;
        if (typeof page.nextCursor !== 'string' || !page.nextCursor || cursors.has(page.nextCursor))
          throw new Error('MCP 工具列表分页游标无效或重复。');
        cursor = page.nextCursor;
        cursors.add(cursor);
      }
      const tools: McpToolInfo[] = rawTools.map((t) => ({
        serverId,
        serverName: server.name || server.id,
        toolName: t.name,
        qualifiedName: formatMcpQualifiedToolName(serverId, t.name),
        description: t.description || `MCP tool ${t.name} from ${server.name || server.id}`,
        inputSchema:
          t.inputSchema && typeof t.inputSchema === 'object'
            ? t.inputSchema
            : { type: 'object', properties: {} },
      }));
      return {
        serverId,
        serverName: server.name || server.id,
        connected: true,
        tools,
      };
    } catch (err: unknown) {
      return {
        serverId,
        serverName: server.name || server.id,
        connected: false,
        tools: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async listAllTools(
    servers: McpServerConfig[],
  ): Promise<{ tools: McpToolInfo[]; statuses: McpServerStatus[] }> {
    const enabledServers = (servers || []).filter((s) => s && s.enabled);
    const statuses = await Promise.all(enabledServers.map((s) => this.listServerTools(s)));
    const tools = statuses.flatMap((st) => st.tools);
    return { tools, statuses };
  }

  async callTool(
    servers: McpServerConfig[],
    qualifiedName: string,
    args: Record<string, unknown>,
  ): Promise<{ result: string; isError?: boolean }> {
    const parsed = parseMcpQualifiedToolName(qualifiedName);
    if (!parsed) {
      return { result: `Invalid MCP tool name: ${qualifiedName}`, isError: true };
    }

    const server = (servers || []).find(
      (s) => s.enabled && sanitizeMcpServerId(s.id) === parsed.serverId,
    );
    if (!server) {
      return {
        result: `Enabled MCP server "${parsed.serverId}" not found for tool "${qualifiedName}"`,
        isError: true,
      };
    }

    try {
      const session = this.getOrCreateSession(server);
      await session.ensureInitialized();
      const raw = (await session.request(
        'tools/call',
        {
          name: parsed.toolName,
          arguments: args || {},
        },
        60_000,
      )) as
        | {
            content?: Array<{ type?: string; text?: string; [k: string]: unknown }>;
            isError?: boolean;
          }
        | unknown;

      if (raw && typeof raw === 'object' && Array.isArray((raw as { content?: unknown[] }).content)) {
        const obj = raw as {
          content: Array<{ type?: string; text?: string; [k: string]: unknown }>;
          isError?: boolean;
        };
        const text = obj.content
          .map((c) => (typeof c.text === 'string' ? c.text : JSON.stringify(c)))
          .join('\n');
        return {
          result: text.slice(0, 32_000) || '(empty MCP tool response)',
          isError: Boolean(obj.isError),
        };
      }

      return {
        result: typeof raw === 'string' ? raw : JSON.stringify(raw ?? ''),
        isError: false,
      };
    } catch (err: unknown) {
      return {
        result: err instanceof Error ? err.message : String(err),
        isError: true,
      };
    }
  }

  closeAll(): void {
    for (const [, entry] of this.sessions) {
      entry.session.close();
    }
    this.sessions.clear();
  }
}

export const mcpManager = new McpClientManager();
