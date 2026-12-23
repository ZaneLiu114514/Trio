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
  const id = sanitizeMcpServerId(serverId);
  // Reserve an empty first component for length-prefixed server IDs. This
  // distinguishes "reports_" + "count" from "reports" + "_count".
  if (id.endsWith('_') || id.includes('__')) return 'mcp____' + id.length + '_' + id + '__' + toolName;
  return 'mcp__' + id + '__' + toolName;
}

export function parseMcpQualifiedToolName(
  qualifiedName: string,
): { serverId: string; toolName: string } | null {
  if (!qualifiedName.startsWith('mcp__')) return null;
  const rest = qualifiedName.slice('mcp__'.length);
  if (rest.startsWith('__')) {
    const prefix = /^__(\d+)_/.exec(rest);
    if (!prefix) return null;
    const start = prefix[0].length, end = start + Number(prefix[1]);
    if (end <= start || end + 2 >= rest.length || rest.slice(end, end + 2) !== '__') return null;
    const serverId = rest.slice(start, end), toolName = rest.slice(end + 2);
    return formatMcpQualifiedToolName(serverId, toolName) === qualifiedName ? { serverId, toolName } : null;
  }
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
      if (this.child !== child || !line.startsWith('{')) return;
      try {
        const msg = JSON.parse(line) as JsonRpcResponse & { method?: string };
        // The two peers have independent request IDs. A reverse request
        // can share the exact same ID as a still-pending outbound call.
        if ('method' in msg) {
          if (typeof msg.id === 'string' || typeof msg.id === 'number') {
            this.sendRaw({ jsonrpc: '2.0', id: msg.id, ...(msg.method === 'ping'
              ? { result: {} } : { error: { code: -32601, message: 'Method not found' } }) });
          }
          return;
        }
        if (typeof msg.id === 'number' && this.pending.has(msg.id) && matchesResponse(msg, msg.id)) {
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

    const disconnect = (err: Error) => {
      if (this.child !== child) return;
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      this.pending.clear();
      this.child = null;
      this.initialized = false;
      this.initPromise = null;
      if (child.exitCode === null && !child.killed) child.kill();
    };
    child.on('exit', code => disconnect(new Error(`MCP stdio server "${this.config.name}" exited (code=${code ?? 'null'})`)));
    child.on('error', disconnect);
    child.stdin.on('error', disconnect);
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

    const init = (async () => {
      await this.request('initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: MCP_CLIENT_INFO,
      });
      this.notify('notifications/initialized', {});
      this.initialized = true;
    })();

    this.initPromise = init;
    try {
      await init;
    } finally {
      if (this.initPromise === init) this.initPromise = null;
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

class ExpiredMcpSession extends Error {}

function matchesResponse(message: unknown, id: unknown): message is JsonRpcResponse {
  return !!message && typeof message === 'object' && 'id' in message && message.id === id
    && !('method' in message) && ('result' in message || ('error' in message && !!message.error));
}

// Each SSE event can span multiple data fields, UTF-8 chunks and transport lines.
// Stop as soon as we receive this request's reply, even if the stream stays open.
async function readMcpEvents(resp: Response, id: unknown): Promise<JsonRpcResponse | undefined> {
  const reader = resp.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let pending = '';
  let skipLF = false;
  const fields: string[] = [];
  const dispatch = () => {
    const data = fields.splice(0).join('\n').trim();
    if (!data.startsWith('{')) return;
    const packet: unknown = JSON.parse(data);
    if (matchesResponse(packet, id)) return packet;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      const chunk = decoder.decode(value, { stream: !done });
      for (const character of chunk) {
        if (skipLF && character === '\n') { skipLF = false; continue; }
        skipLF = character === '\r';
        if (!skipLF && character !== '\n') {
          pending += character;
          continue;
        }
        if (pending === '') {
          const reply = dispatch();
          if (reply) return reply;
        } else if (pending === 'data' || pending.startsWith('data:')) {
          fields.push(pending.slice(5).replace(/^ /, ''));
        }
        pending = '';
      }
      if (done) {
        if (pending.startsWith('data:')) fields.push(pending.slice(5));
        return dispatch();
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

class HttpMcpSession {
  readonly config: McpServerConfig;
  private nextId = 1;
  private sessionId?: string;
  private initialized = false;
  private initPromise?: Promise<void>;
  private generation = 0;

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
    const generation = this.generation;
    const sentSession = this.sessionId;
    if (sentSession) headers['mcp-session-id'] = sentSession;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (resp.status === 404 && sentSession) {
        if (this.generation === generation && this.sessionId === sentSession) this.close();
        await resp.body?.cancel().catch(() => {});
        throw new ExpiredMcpSession('MCP HTTP 404: 会话已失效，请重新连接。');
      }
      if (!resp.ok) {
        const errBody = await resp.text().catch(() => '');
        throw new Error(`MCP HTTP ${resp.status}: ${errBody.slice(0, 400)}`);
      }
      if (!expectResponse) {
        await resp.body?.cancel().catch(() => {});
        return;
      }

      const contentType = (resp.headers.get('content-type') || '').toLowerCase();
      const parsed: unknown = contentType.includes('text/event-stream')
        ? await readMcpEvents(resp, payload.id) : await resp.json();
      if (!matchesResponse(parsed, payload.id)) throw new Error('MCP HTTP 未收到与请求 ID 匹配的响应。');
      if (parsed.error) {
        throw new Error(parsed.error.message || JSON.stringify(parsed.error));
      }
      const returnedSession = resp.headers.get('mcp-session-id');
      if (returnedSession && generation === this.generation && this.sessionId === sentSession) {
        this.sessionId = returnedSession;
      }
      return parsed.result;
    } finally {
      clearTimeout(timer);
    }
  }

  async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;
    const generation = this.generation;
    const init = (async () => {
      await this.request('initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: MCP_CLIENT_INFO,
      });
      await this.postJsonRpc({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, false);
      if (generation !== this.generation) throw new ExpiredMcpSession('MCP 会话已关闭。');
      this.initialized = true;
    })();
    this.initPromise = init;
    try {
      await init;
    } catch (err) {
      if (this.generation === generation) this.close();
      throw err;
    } finally {
      if (this.initPromise === init) this.initPromise = undefined;
    }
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
    this.generation++;
    this.initPromise = undefined;
    this.initialized = false;
    this.sessionId = undefined;
  }
}

// Keep both the context and the final verdict, without splitting a surrogate pair.
export function limitToolResult(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const marker = '\n…[Trio 已截断中间内容]…\n';
  const size = Math.floor((limit - marker.length) / 2);
  return text.slice(0, size).replace(/[\uD800-\uDBFF]$/, '') + marker
    + text.slice(-size).replace(/^[\uDC00-\uDFFF]/, '');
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

  async listServerTools(server: McpServerConfig, retryExpired = true): Promise<McpServerStatus> {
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
      // Restart pagination once. Never replay tools/call, which may have side effects.
      if (retryExpired && err instanceof ExpiredMcpSession) return this.listServerTools(server, false);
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
      const raw = await session.request(
        'tools/call',
        {
          name: parsed.toolName,
          arguments: args || {},
        },
        60_000,
      );
      if (raw == null) throw new Error('MCP 工具未返回有效结果。');
      const obj = raw as {
        content?: Array<{ text?: string }>;
        structuredContent?: unknown;
        isError?: boolean;
      };
      const structured = obj.structuredContent === undefined ? '' : JSON.stringify(obj.structuredContent);
      const content = Array.isArray(obj.content)
        ? obj.content.map(c => typeof c?.text === 'string' ? c.text : JSON.stringify(c)).join('\n')
        : structured ? '' : typeof raw === 'string' ? raw : JSON.stringify(raw);
      const text = structured && structured !== content ? [content, structured].filter(Boolean).join('\n') : content;
      return {
        result: limitToolResult(text, 32_000) || '(empty MCP tool response)',
        isError: Boolean(obj.isError),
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

// Drafts can reuse an active server's id with a different transport or URL.
// A settings probe must not interrupt that session or keep a new one alive.
export async function probeMcpTools(draft: McpServerConfig[]) {
  const probe = new McpClientManager();
  try {
    return await probe.listAllTools(draft);
  } finally {
    probe.closeAll();
  }
}

export const mcpManager = new McpClientManager();
