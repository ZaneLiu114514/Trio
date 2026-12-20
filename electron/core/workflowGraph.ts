import type { AutomationSwitches, ChannelMode, RoleBinding, RoleSlotId, SessionStageConfig, WorkflowTopology } from './types.ts';
import { normalizeModelBinding } from './modelAliases.ts';

export const WORKFLOW_PORTS = {
  task: { label: '任务', color: '#10b981' },
  plan: { label: '方案', color: '#818cf8' },
  directive: { label: '指令', color: '#22d3ee' },
  workspace: { label: '工作区', color: '#2dd4bf' },
  verify_log: { label: '校验日志', color: '#38bdf8' },
  verdict: { label: '审计结论', color: '#f59e0b' },
  tool_bus: { label: '工具', color: '#e879f9' },
} as const;

export type WorkflowPortType = keyof typeof WORKFLOW_PORTS;
export type WorkflowAuditFocus = 'architecture' | 'algorithm' | 'engineering_security' | 'custom';

export const EXECUTION_ROLES = ['advisor', 'coder', 'commander', 'reviewer', 'planner', 'tool'] as const;
export type ExecutionRole = typeof EXECUTION_ROLES[number];
export const CUSTOM_INPUTS = ['task', 'plan', 'directive', 'workspace', 'verify_log', 'verdicts', 'tools'] as const;
export type CustomInput = typeof CUSTOM_INPUTS[number];

export interface SkillFile { path: string; text: string }
export interface NodeSkillRef { id: string; digest: string; scripts?: string[] }
export interface NodeSkill extends NodeSkillRef {
  name: string;
  markdown: string;
  source: 'markdown' | 'sop' | 'directory';
  files?: SkillFile[];
  entries?: string[];
  dependencies?: string[];
  installed?: boolean;
  portableDigest?: string;
}
// No tools field grants the whole server. An empty array grants nothing.
export interface NodeMcpBinding { serverId: string; tools?: string[] }

export interface WorkflowNodeConfig {
  subtitle?: string;
  accentColor?: WorkflowPortType;
  executionRole?: ExecutionRole;
  customInputs?: CustomInput[];
  customModelOverride?: string;
  promptMode?: 'append' | 'override';
  userPromptTemplate?: string;
  writable?: boolean;
  allowShellCommands?: boolean;
  /** v1.5 reads true as an unrestricted grant. Never persist true with a scoped rule. */
  allowMcpTools?: boolean;
  mcpBindings?: NodeMcpBinding[];
  skillRefs?: NodeSkillRef[];
  rebindSkills?: boolean;
  rebindMcp?: boolean;
  blockedWritePrefixes?: string[];
  postVerifyCommands?: string[];
  toolDescription?: string;
  modelSpecId?: string;
  channel?: ChannelMode;
  thinkingLevel?: string;
  customPrompt?: string;
  maxLoops?: number;
  strictMajorBlock?: boolean;
  requireHumanApproval?: boolean;
  maxSteps?: number;
  allowedWritePrefixes?: string[];
  isolatedWorktree?: boolean;
  toolName?: string;
  commands?: string[];
  usePlanVerificationCommands?: boolean;
  untrustedFromImport?: boolean;
  auditFocus?: WorkflowAuditFocus;
  enableCrossRebuttal?: boolean;
  maxReworkLoops?: number;
  enableFinalAudit?: boolean;
  finalAuditorModelSpecId?: string;
  finalAuditorChannel?: ChannelMode;
  finalAuditorThinking?: string;
  autoMergeOnPass?: boolean;
  requireVerification?: boolean;
}

export interface WorkflowSocket {
  id: string;
  type: WorkflowPortType;
  multi?: boolean;
}

const port = (type: WorkflowPortType, id: string = type, multi = false): WorkflowSocket => ({ id, type, multi });
const tools = port('tool_bus', 'tools', true);
const verdicts = port('verdict', 'verdicts', true);
const workspace = port('workspace', 'workspace', true);
const task = port('task');
const plan = port('plan');
const directive = port('directive');
const log = port('verify_log', 'verify_log', true);
export const CUSTOM_INPUT_SOCKETS = { task, plan, directive, workspace, verify_log: log, verdicts, tools } satisfies Record<CustomInput, WorkflowSocket>;
const model = (modelSpecId: string, channel?: ChannelMode) =>
  ({ modelSpecId, channel, thinkingLevel: '', customPrompt: '' });
const define = (
  label: string, category: string, color: WorkflowPortType, inputs: WorkflowSocket[],
  outputs: WorkflowSocket[], config: WorkflowNodeConfig,
) => ({ label, category, color, inputs, outputs, config });

export const WORKFLOW_NODES = {
  custom_agent: define('自定义智能体节点', '自定义', 'directive', [task, plan, tools], [directive, plan, task],
    { ...model('astra'), executionRole: 'advisor' }),
  task_input: define('任务起点', '任务', 'task', [], [task], {}),
  planner: define('架构规划节点', '规划', 'plan', [task, tools], [plan], model('carbon')),
  plan_consensus_gate: define('方案共审门禁', '规划', 'plan', [plan, verdicts], [plan],
    { maxLoops: 3, strictMajorBlock: true, requireHumanApproval: true }),
  commander: define('指挥官节点 · Tech Lead', '执行', 'directive', [task, plan, tools], [directive, workspace],
    { ...model('carbon'), maxSteps: 4 }),
  coder: define('编码执行节点 · Builder', '执行', 'workspace', [task, plan, directive, tools], [workspace],
    { ...model('astra'), allowedWritePrefixes: [], isolatedWorktree: false }),
  tool_agent: define('按需工具节点', '执行', 'tool_bus', [], [port('tool_bus')],
    { ...model('deepseek'), toolName: 'delegate_deepseek_chore' }),
  shell_verify: define('终端校验节点', '校验与审计', 'verify_log', [workspace], [workspace, log],
    { commands: [], usePlanVerificationCommands: true, untrustedFromImport: false }),
  reviewer: define('净室审计节点', '校验与审计', 'verdict', [plan, workspace, log], [port('verdict')],
    { ...model('carbon'), auditFocus: 'architecture' }),
  code_consensus_gate: define('代码会审与返工门禁', '校验与审计', 'verdict', [workspace, log, verdicts], [workspace],
    { strictMajorBlock: true, enableCrossRebuttal: true, maxReworkLoops: 3 }),
  delivery_output: define('终局签发与交付', '交付', 'workspace', [workspace], [],
    { enableFinalAudit: true, finalAuditorModelSpecId: 'astra', finalAuditorChannel: undefined,
      finalAuditorThinking: 'max', autoMergeOnPass: false, requireVerification: false }),
};

export type WorkflowNodeKind = keyof typeof WORKFLOW_NODES;

export interface WorkflowNode {
  id: string;
  kind: WorkflowNodeKind;
  title: string;
  x: number;
  y: number;
  bypassed?: boolean;
  collapsed?: boolean;
  config: WorkflowNodeConfig;
}

export function executionKind(node: WorkflowNode) {
  if (node.kind !== 'custom_agent') return node.kind;
  const role = node.config.executionRole ?? 'advisor';
  return role === 'tool' ? 'tool_agent' : role;
}

export function getNodeSockets(node: WorkflowNode): { inputs: WorkflowSocket[]; outputs: WorkflowSocket[] } {
  if (node.kind !== 'custom_agent') return WORKFLOW_NODES[node.kind];
  const role = executionKind(node);
  if (role === 'tool_agent') return WORKFLOW_NODES.tool_agent;
  const defaults = WORKFLOW_NODES[role === 'advisor' ? 'custom_agent' : role];
  return { inputs: node.config.customInputs?.map((key) => CUSTOM_INPUT_SOCKETS[key]) ?? defaults.inputs, outputs: defaults.outputs };
}

export interface WorkflowEdge {
  id: string;
  source: string;
  sourcePort: string;
  target: string;
  targetPort: string;
}

export interface WorkflowGraph {
  id: string;
  name: string;
  description?: string;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
}

export interface WorkflowNodeRunState {
  status: 'pending' | 'running' | 'passed' | 'failed' | 'bypassed' | 'waiting' | 'reworking' | 'skipped' | 'waived';
  startedAt?: string;
  durationMs?: number;
  attempt?: number;
  summary?: string;
  calls?: number;
  routeAttempts?: string[];
  totalTokens?: number;
}

export interface TrioWorkflowSharePackage {
  format: 'trio.workflow.v1' | 'trio.workflow.v2';
  name: string;
  description: string;
  author?: string;
  exportedAt: string;
  nodeCount: number;
  edgeCount: number;
  graph: WorkflowGraph;
  resources?: WorkflowShareResources;
  bindings?: PortableNodeBinding[];
}

export interface WorkflowShareResources {
  skills: NodeSkill[];
  servers: import('./types.ts').McpServerConfig[];
}
export interface PortableNodeBinding {
  nodeId: string;
  skillRefs: Pick<NodeSkillRef,'digest'|'scripts'>[];
  mcpBindings: NodeMcpBinding[];
}
export interface WorkflowShareMeta {
  name?: string; description?: string; author?: string; saveToFile?: boolean; includeResources?: boolean; repoPath?: string;
}

const MAX_NODES = 256;
const MAX_EDGES = 2048;
export const MAX_WORKFLOW_SHARE_SIZE = 4 * 1024 * 1024;
const ID = /^(?!__proto__$|constructor$|prototype$)[\w.-]{1,96}$/;
const MODEL_ID = /^[\w][\w./:@+ -]{0,159}$/;
const CHANNELS = new Set(['model', 'cli_sdk', 'api_harness', 'dry_run_sim']);
const FOCUS = new Set(['architecture', 'algorithm', 'engineering_security', 'custom']);
const LOOP_FIELDS = new Set(['maxLoops', 'maxSteps', 'maxReworkLoops']);

export function makeWorkflowNode(kind: WorkflowNodeKind, id: string, x = 0, y = 0, title?: string,
  config?: WorkflowNodeConfig): WorkflowNode {
  return { id, kind, title: title || WORKFLOW_NODES[kind].label, x, y, bypassed: false, collapsed: false,
    config: normalizeModelBinding({ ...structuredClone(WORKFLOW_NODES[kind].config), ...config }) };
}

export function portCompatible(output: WorkflowSocket, input: WorkflowSocket): boolean {
  return output.type === input.type;
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function safeString(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && !value.includes('\0') ? value.slice(0, max) : undefined;
}

function safePrefix(value: string): boolean {
  const path = value.trim();
  return Boolean(path) && !/^[\\/]|[:\x00-\x1f]/.test(path) &&
    !path.split(/[\\/]/).some((segment) => segment === '..' || segment.toLowerCase() === '.git' ||
      (segment !== '.' && /[. ]$/.test(segment)));
}

function normalizeNodeAccess(source: Record<string, unknown>): WorkflowNodeConfig {
  const fields: WorkflowNodeConfig = {};
  if (source.rebindSkills === true) fields.rebindSkills = true;
  if (source.rebindMcp === true) fields.rebindMcp = true;
  if (source.skillRefs !== undefined) {
    const refs = source.skillRefs;
    if (!Array.isArray(refs) || refs.length > 16) throw new Error('单个节点最多绑定 16 个 Skill。');
    const ids = new Set<string>();
    fields.skillRefs = refs.map(ref => {
      const { id, digest, scripts } = object(ref);
      if (typeof id !== 'string' || !/^[\w.:-]{1,200}$/.test(id) || ids.has(id)
        || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('节点 Skill 引用无效或重复。');
      ids.add(id);
      if (scripts === undefined) return { id, digest };
      if (!Array.isArray(scripts) || scripts.length > 64 || scripts.some(file =>
        typeof file !== 'string' || !file.startsWith('scripts/') || file.length > 180 || file.includes('..') || /[\\\x00-\x1f]/.test(file)))
        throw new Error('节点 Skill 脚本列表无效。');
      return { id, digest, scripts: [...new Set<string>(scripts)] };
    });
  }
  if (source.mcpBindings !== undefined) {
    const rules = source.mcpBindings;
    if (!Array.isArray(rules) || rules.length > 64) throw new Error('节点 MCP 服务列表无效或超过 64 项。');
    const ids = new Set<string>();
    fields.mcpBindings = rules.map(rule => {
      const { serverId, tools } = object(rule);
      if (typeof serverId !== 'string' || !/^[\w-]{1,160}$/.test(serverId) || serverId.includes('__') || ids.has(serverId))
        throw new Error('节点 MCP 服务标识无效或重复。');
      ids.add(serverId);
      if (tools === undefined) return { serverId };
      if (!Array.isArray(tools) || tools.length > 256 || tools.some(name => typeof name !== 'string'
        || !name.trim() || name.length > 256 || /[\x00-\x1f]/.test(name))) throw new Error('节点 MCP 工具列表无效。');
      return { serverId, tools: [...new Set<string>(tools)] };
    });
  }
  return fields;
}

export function normalizeWorkflowNode(value: unknown): WorkflowNode {
  const entry = object(value);
  const nodeId = safeString(entry.id, 200);
  const kind = entry.kind as WorkflowNodeKind;
  if (!nodeId || !ID.test(nodeId) || nodeId in Object.prototype || typeof kind !== 'string' || !Object.hasOwn(WORKFLOW_NODES, kind)
    || typeof entry.x !== 'number' || !Number.isFinite(entry.x) || Math.abs(entry.x) > 100_000
    || typeof entry.y !== 'number' || !Number.isFinite(entry.y) || Math.abs(entry.y) > 100_000) {
    throw new Error('节点标识、类型或坐标无效。');
  }
  const node = makeWorkflowNode(kind, nodeId, entry.x, entry.y, safeString(entry.title, 160));
  node.bypassed = entry.bypassed === true;
  node.collapsed = entry.collapsed === true;
  const source = object(entry.config);
  const config = node.config as Record<string, unknown>;
  const strings: Record<string, number> = { subtitle: 160, toolDescription: 2000, customPrompt: 16000, userPromptTemplate: 16000 };
  for (const [key, limit] of Object.entries(strings)) {
    if (typeof source[key] === 'string') config[key] = safeString(source[key], limit);
  }
  if (typeof source.customModelOverride === 'string' && /^[\w][\w./:@+-]{0,159}$/.test(source.customModelOverride) && !source.customModelOverride.includes('://'))
    config.customModelOverride = source.customModelOverride;
  if (typeof source.accentColor === 'string' && Object.hasOwn(WORKFLOW_PORTS, source.accentColor)) config.accentColor = source.accentColor;
  if (source.promptMode === 'override' || source.promptMode === 'append') config.promptMode = source.promptMode;
  if (kind === 'custom_agent') {
    if (EXECUTION_ROLES.includes(source.executionRole as ExecutionRole)) config.executionRole = source.executionRole;
    if (Array.isArray(source.customInputs)) config.customInputs = [...new Set(source.customInputs.filter((key) => CUSTOM_INPUTS.includes(key)))];
    const role = executionKind(node);
    if (role !== 'advisor') Object.assign(config, { ...structuredClone(WORKFLOW_NODES[role].config), ...config });
  }
  for (const key of ['writable', 'allowShellCommands', 'allowMcpTools', 'untrustedFromImport', 'isolatedWorktree']) {
    if (source[key] !== undefined && typeof source[key] !== 'boolean') throw new Error('节点权限开关须为布尔值。');
    if (typeof source[key] === 'boolean') config[key] = source[key];
  }
  for (const key of ['allowedWritePrefixes', 'blockedWritePrefixes', 'postVerifyCommands']) {
    if (source[key] !== undefined && !Array.isArray(source[key])) throw new Error('路径范围与校验命令须为数组。');
    if (Array.isArray(source[key])) config[key] = [];
  }
  for (const key of Object.keys(config)) {
    if (!Object.hasOwn(source, key)) continue;
    const value = source[key];
    if (typeof config[key] === 'boolean' && typeof value === 'boolean') config[key] = value;
    if (LOOP_FIELDS.has(key) && typeof value === 'number' && Number.isFinite(value)) {
      config[key] = Math.max(1, Math.min(12, Math.floor(value)));
    }
    if (key !== 'customInputs' && Array.isArray(config[key]) && Array.isArray(value)) {
      const entries = value.slice(0, 64).flatMap((item) => {
        const str = safeString(item, 4096)?.trim();
        return str && (!key.endsWith('WritePrefixes') || safePrefix(str)) ? [str] : [];
      });
      // Invalid scope entries must never silently turn into unrestricted writes.
      if (key.endsWith('WritePrefixes') && (value.length > 64 || value.some((item) => typeof item !== 'string' || (item.trim() && (!safePrefix(item) || item.length > 4096))))) {
        throw new Error(`「${node.title}」的写入范围须使用工作区内的相对路径。`);
      }
      config[key] = key.endsWith('WritePrefixes')
        ? entries.map((prefix) => prefix.split(/[\\/]/).filter((segment) => segment && segment !== '.').join('/') || '.') : entries;
    }
    if (typeof value !== 'string') continue;
    if (key.toLowerCase().endsWith('channel') && CHANNELS.has(value)) config[key] = value;
    if (key === 'auditFocus' && FOCUS.has(value)) config[key] = value;
    if (/modelspecid$/i.test(key) && MODEL_ID.test(value) && !value.includes('://')) config[key] = value;
    if (key === 'customPrompt' || /thinking/i.test(key)) config[key] = safeString(value, key === 'customPrompt' ? 16_000 : 96);
    if (key === 'toolName' && /^[a-zA-Z_][\w-]{0,63}$/.test(value)) config[key] = value;
  }
  node.config = normalizeModelBinding(node.config);
  if (kind === 'coder' && node.config.modelSpecId === 'astra' && ['Sol 编码执行', 'Sol 后端与服务模块'].includes(node.title)) {
    node.title = node.title.replace(/^Sol /, 'Astra ');
  }
  Object.assign(node.config, normalizeNodeAccess(source));
  if (node.config.mcpBindings) {
    if (node.config.allowMcpTools === false) delete node.config.mcpBindings;
    else delete node.config.allowMcpTools;
  }
  return node;
}

/** Shared graph shape validation. A draft may contain disconnected nodes. */
export function normalizeWorkflowGraph(value: unknown): WorkflowGraph {
  const raw = object(value);
  const id = safeString(raw.id, 200);
  const name = safeString(raw.name, 160);
  if (!id || !ID.test(id) || id in Object.prototype || !name?.trim() || !Array.isArray(raw.nodes) || !Array.isArray(raw.edges)
    || raw.nodes.length > MAX_NODES || raw.edges.length > MAX_EDGES) {
    throw new Error('工作流结构无效或超过节点/连线数量限制。');
  }
  const nodes = raw.nodes.map(normalizeWorkflowNode);
  const edges: WorkflowEdge[] = raw.edges.map((value) => {
    const entry = object(value);
    const keys = ['id', 'source', 'sourcePort', 'target', 'targetPort'] as const;
    if (keys.some((key) => typeof entry[key] !== 'string' || !ID.test(entry[key] as string))) {
      throw new Error('连线标识无效。');
    }
    return { id: entry.id as string, source: entry.source as string, sourcePort: entry.sourcePort as string,
      target: entry.target as string, targetPort: entry.targetPort as string };
  });
  const graph = { id, name, description: safeString(raw.description, 2000), nodes, edges };
  if (/^(?:tier[123](?:_astra|_fable)?_[123]|trio_full_rigor)$/.test(id) && nodes.some(node => node.id === 'sol' && node.config.modelSpecId === 'astra')) {
    graph.name = graph.name.replace(/( · [23] Neon (?:指挥|分派) )Sol(?= \+ Opus$|$)/, '$1Astra');
    graph.description = graph.description?.replace(/^(Carbon 规划，Neon (?:指挥|分派) )Sol(?=，| \+ Opus，)/, '$1Astra');
  }
  validateWorkflowGraph(graph);
  return graph;
}

export function workflowLevels(graph: WorkflowGraph): WorkflowNode[][] {
  const next = new Map<string, string[]>();
  const degrees = new Map(graph.nodes.map((node) => [node.id, 0]));
  for (const edge of graph.edges) {
    degrees.set(edge.target, (degrees.get(edge.target) ?? 0) + 1);
    const targets = next.get(edge.source) ?? [];
    targets.push(edge.target);
    next.set(edge.source, targets);
  }
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const levels: WorkflowNode[][] = [];
  let ready = graph.nodes.filter((node) => degrees.get(node.id) === 0);
  let visited = 0;
  while (ready.length) {
    levels.push(ready);
    visited += ready.length;
    const upcoming: WorkflowNode[] = [];
    for (const node of ready) {
      for (const target of next.get(node.id) ?? []) {
        const remaining = degrees.get(target)! - 1;
        degrees.set(target, remaining);
        if (remaining === 0) upcoming.push(nodes.get(target)!);
      }
    }
    ready = upcoming;
  }
  if (visited !== graph.nodes.length) throw new Error('工作流包含循环连线。请通过会审门禁配置返工。');
  return levels;
}

export function validateWorkflowGraph(graph: WorkflowGraph): void {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  if (nodes.size !== graph.nodes.length) throw new Error('工作流含有重复节点标识。');
  const ids = new Set<string>();
  const links = new Set<string>();
  const occupied = new Set<string>();
  for (const edge of graph.edges) {
    const source = nodes.get(edge.source);
    const target = nodes.get(edge.target);
    const output = source && getNodeSockets(source).outputs.find((p) => p.id === edge.sourcePort);
    const input = target && getNodeSockets(target).inputs.find((p) => p.id === edge.targetPort);
    const targetKey = `${edge.target}:${edge.targetPort}`;
    const connection = `${edge.source}:${edge.sourcePort}>${targetKey}`;
    if (!output || !input || !portCompatible(output, input)) throw new Error('存在缺失或类型不兼容的端口。');
    if (ids.has(edge.id) || links.has(connection)) throw new Error('工作流含有重复连线。');
    if (!input.multi && occupied.has(targetKey)) throw new Error('单输入端口已有连线。');
    ids.add(edge.id);
    links.add(connection);
    occupied.add(targetKey);
  }
  workflowLevels(graph);
}

export function autoLayoutWorkflowGraph(graph: WorkflowGraph): WorkflowGraph {
  const positions = new Map<string, { x: number; y: number }>();
  const levels = workflowLevels(graph);
  const widest = Math.max(1, ...levels.map((level) => level.length));
  levels.forEach((level, col) => {
    level.forEach((node, row) => positions.set(node.id, {
      x: 60 + col * 340,
      y: 70 + (row + (widest - level.length) / 2) * 360,
    }));
  });
  return { ...graph, nodes: graph.nodes.map((node) => ({ ...node, ...positions.get(node.id) })) };
}

function redact(text: string): string {
  return text
    .replace(/(["'])(?:[a-z]:[\\/]|\\\\|file:\/\/\/|\/(?:home|Users|mnt|private|tmp|var|opt|workspaces?|repos?|root|code)\/)[^"'\r\n]+\1/gi, '$1[已移除本地路径]$1')
    .replace(/\b(?:sk-(?:proj-)?[\w-]{12,}|AIza[\w-]{20,}|(?:gh[pousr]_|github_pat_)[\w-]{16,}|xox[baprs]-[\w-]{12,}|AKIA[A-Z0-9]{16})\b/g, '[已移除凭据]')
    .replace(/\beyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{12,}\b/g, '[已移除凭据]')
    .replace(/\b(Bearer)\s+[\w.\-+/=]{8,}/gi, '$1 [已移除凭据]')
    .replace(/((?:["']?\b[\w.-]*(?:api[_-]?key|token|password|secret|base[_-]?url)["']?\s*[:=]\s*))(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '$1[已移除敏感值]')
    .replace(/(?<![\w:/])(?:[a-z]:[\\/]|\\\\|file:\/\/\/|\/(?:home|Users|mnt|private|tmp|var|opt|workspaces?|repos?|root|code)\/)[^\s"'<>|;,]+/gi, '[已移除本地路径]');
}

function shareRedactor(sensitiveValues: string[]) {
  return (value: string) => {
    for (const secret of sensitiveValues) if (secret.length >= 4) value = value.replaceAll(secret, '[已移除敏感值]');
    return redact(value);
  };
}

function removeLocalAccess({ config }: WorkflowNode) {
  if (config.skillRefs?.length) config.rebindSkills = true;
  if (config.allowMcpTools || config.mcpBindings) config.rebindMcp = true;
  delete config.skillRefs;
  delete config.mcpBindings;
  if (config.allowMcpTools) delete config.allowMcpTools;
}

function redactNode(node: WorkflowNode, clean: (text: string) => string) {
  removeLocalAccess(node);
  for (const field of ['modelSpecId', 'finalAuditorModelSpecId'] as const) {
    if (node.config[field]?.startsWith('local:')) {
      node.config[field] = 'local:unbound';
      delete node.config.customModelOverride;
    }
  }
  node.title = clean(node.title);
  const config = node.config as Record<string, unknown>;
  for (const [key, value] of Object.entries(config)) {
    if (typeof value === 'string') config[key] = clean(value);
    if (Array.isArray(value)) config[key] = value.map(clean);
  }
}

function portableBindings(nodes: WorkflowNode[], resources: WorkflowShareResources): PortableNodeBinding[] {
  return nodes.filter(node => node.config.skillRefs?.length ||
    node.config.mcpBindings?.length || node.config.allowMcpTools).map(node => {
    const refs = node.config.skillRefs ?? [];
    for (const ref of refs) if (!resources.skills.some(skill => skill.digest === ref.digest))
      throw new Error('无法在分享包中找到节点引用的 Skill：' + ref.id);
    const mcp = node.config.mcpBindings ?? (node.config.allowMcpTools
      ? resources.servers.filter(server => server.enabled).map(server => ({ serverId: server.id })) : []);
    if (mcp.some(rule => !resources.servers.some(server => server.id === rule.serverId)))
      throw new Error('无法在分享包中找到节点授权的 MCP 服务。');
    return { nodeId: node.id, skillRefs: refs.map(ref => structuredClone(ref)),
      mcpBindings: mcp.map(rule => structuredClone(rule)) };
  });
}

function cleanResources(input: WorkflowShareResources, clean: (text: string) => string): WorkflowShareResources {
  if (!input || !Array.isArray(input.skills) || input.skills.length > 64 ||
      !Array.isArray(input.servers) || input.servers.length > 64)
    throw new Error('分享资源无效。');
  let total = 0;
  const sourceDigests = new Set<string>();
  const skills = input.skills.map(skill => {
    if (!skill || typeof skill !== 'object' || typeof skill.digest !== 'string' ||
        !/^[a-f0-9]{64}$/.test(skill.digest) || typeof skill.name !== 'string' ||
        !['markdown', 'directory', 'sop'].includes(skill.source)) throw new Error('Skill 分享资源无效。');
    const sourceDigest = skill.portableDigest ?? skill.digest;
    if (typeof sourceDigest !== 'string' || !/^[a-f0-9]{64}$/.test(sourceDigest) || sourceDigests.has(sourceDigest))
      throw new Error('Skill 分享内容含重复或无效的版本摘要。');
    sourceDigests.add(sourceDigest);
    const sourceFiles = skill.files ?? [{ path: 'SKILL.md', text: skill.markdown }];
    if (!Array.isArray(sourceFiles) || !sourceFiles.length || sourceFiles.length > 100)
      throw new Error('Skill 文件列表无效。');
    const paths = new Set<string>();
    let skillTotal = 0;
    const files = sourceFiles.map(file => {
      if (!file || typeof file.path !== 'string' || typeof file.text !== 'string' ||
          !/^(?:SKILL\.md|package(?:-lock)?\.json|requirements\.txt|(?:scripts|references|assets|templates)\/.+\.(?:py|js|mjs|cjs|ps1|sh|txt|md|json|ya?ml|csv|tsv|toml|css|html|svg|j2))$/i.test(file.path) ||
          (/(?:^|\/)(?:package(?:-lock)?\.json|requirements\.txt)$/i.test(file.path) &&
            !/^(?:scripts\/)?(?:package(?:-lock)?\.json|requirements\.txt)$/i.test(file.path)) ||
          file.path.split('/').some(part => !part || part === '.' || part === '..' || part.startsWith('.') ||
            /[\\:*?"<>|\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(part)) ||
          paths.has(file.path.normalize().toLowerCase()))
        throw new Error('Skill 文件路径无效。');
      paths.add(file.path.normalize().toLowerCase());
      const size = new TextEncoder().encode(file.text).length;
      skillTotal += size;
      total += size;
      if (skillTotal > 1_500_000 || total > 2_500_000)
        throw new Error('分享包内 Skill 文件超过大小限制。');
      return { path: file.path, text: clean(file.text) };
    });
    const markdown = files.find(file => file.path === 'SKILL.md')?.text;
    if (!markdown?.trim()) throw new Error('Skill 分享内容缺少 SKILL.md。');
    const entries = files.map(file => file.path).filter(file => /^scripts\/.+\.(?:py|js|mjs|cjs|ps1|sh)$/i.test(file));
    const dependencies = files.map(file => file.path).filter(file => /^(?:scripts\/)?(?:requirements\.txt|package(?:-lock)?\.json)$/.test(file));
    return { id: 'portable-' + sourceDigest.slice(0, 24), source: 'directory' as const, portableDigest: sourceDigest,
      name: clean(skill.name), markdown, digest: skill.digest, files, entries, dependencies, installed: false };
  });
  if (input.servers.some(server => !server || typeof server !== 'object' || typeof server.id !== 'string'))
    throw new Error('MCP 服务配置无效。');
  const serverIds = new Set(input.servers.map(server => server.id));
  if (serverIds.size !== input.servers.length || [...serverIds].some(id => !/^[\w-]{1,160}$/.test(id) || id.includes('__')))
    throw new Error('MCP 服务数量或标识无效。');
  const servers = input.servers.map(server => {
    if (!server || typeof server !== 'object' || typeof server.id !== 'string' || typeof server.name !== 'string' ||
        typeof server.enabled !== 'boolean' || typeof server.transport !== 'string' ||
        (server.command !== undefined && typeof server.command !== 'string') ||
        (server.url !== undefined && typeof server.url !== 'string') ||
        (server.args !== undefined && (!Array.isArray(server.args) || server.args.length > 64 ||
          server.args.some(arg => typeof arg !== 'string' || arg.length > 1024))) ||
        (server.env !== undefined && (!server.env || typeof server.env !== 'object' || Array.isArray(server.env))))
      throw new Error('MCP 服务配置无效。');
    if (!server.name || server.name.length > 128) throw new Error('MCP 服务名称无效。');
    const env: Record<string,string> = {};
    for (const [key,value] of Object.entries(server.env ?? {})) {
      if (!/^[\w.-]{1,120}$/.test(key) || ['__proto__','prototype','constructor'].includes(key) ||
          typeof value !== 'string' || value.length > 8000) continue;
      if (!/(?:secret|token|password|passwd|api.?key|auth|credential|private.?key|client.?secret)/i.test(key))
        env[key] = clean(value);
    }
    let url = '';
    let setupRequired = !!server.setupRequired || Object.keys(env).length !== Object.keys(server.env ?? {}).length;
    if (server.transport === 'http') {
      try {
        const parsed = new URL(server.url ?? '');
        const local = ['127.0.0.1','localhost','::1'].includes(parsed.hostname);
        if (!['http:','https:'].includes(parsed.protocol) || parsed.username || parsed.password ||
            (parsed.protocol === 'http:' && !local)) throw new Error('unsupported');
        setupRequired ||= [...parsed.searchParams.keys()].length > 0;
        url = parsed.origin + parsed.pathname;
      } catch { throw new Error('分享中的 MCP HTTP 服务地址无效或包含敏感信息。'); }
    } else if (server.transport === 'stdio') {
      setupRequired ||= /[\\/]|\s/.test(server.command ?? '');
    } else throw new Error('MCP 服务传输协议无效。');
    const command = server.transport === 'stdio' ? (server.command ?? '').split(/[\\/]/).at(-1) ?? '' : '';
    const args = (server.args ?? []).filter(arg => !/(?:api.?key|token|password|secret|authorization)/i.test(arg))
      .map(arg => clean(arg)).filter(arg => arg.length <= 1024);
    if (args.length !== (server.args ?? []).length || args.some((arg, index) => arg !== server.args?.[index])) setupRequired = true;
    return { ...server, name: clean(server.name), command: clean(command), url: clean(url), setupRequired,
      args, env };
  });
  return { skills, servers };
}

export function exportShareableWorkflow(value: WorkflowGraph, meta: WorkflowShareMeta = {},
  sensitiveValues: string[] = [], resources?: WorkflowShareResources): { json: string; shareCode: string } {
  const clean = shareRedactor(sensitiveValues);
  const graph = normalizeWorkflowGraph(value);
  if (meta.includeResources && !resources) throw new Error('无法读取工作流引用的 Skill 和 MCP 服务。');
  const portable = meta.includeResources ? portableBindings(graph.nodes, resources!) : undefined;
  graph.nodes.forEach((node) => redactNode(node, clean));
  // IDs are data too. Remap any identifier that contains a known sensitive value.
  const remap = (id: string, replacement: string) => clean(id) === id ? id : replacement;
  const originalIds = new Set(graph.nodes.map((node) => node.id));
  const nextId = (prefix: string, index: number, ids: Set<string>) => {
    let candidate = `shared-${prefix}-${index}`;
    while (ids.has(candidate)) candidate += '-';
    ids.add(candidate);
    return candidate;
  };
  const nodeIds = new Map(graph.nodes.map((node, i) => [node.id, remap(node.id, nextId('node', i, originalIds))]));
  const edgeIds = new Set(graph.edges.map((edge) => edge.id));
  graph.id = remap(graph.id, 'shared-workflow');
  for (const node of graph.nodes) node.id = nodeIds.get(node.id)!;
  const portableShared = portable?.map(binding => ({ ...binding, nodeId: nodeIds.get(binding.nodeId) ?? binding.nodeId }));
  graph.edges = graph.edges.map((edge, i) => ({ ...edge, id: remap(edge.id, nextId('edge', i, edgeIds)),
    source: nodeIds.get(edge.source)!, target: nodeIds.get(edge.target)! }));
  graph.name = clean(safeString(meta.name, 160)?.trim() || graph.name);
  graph.description = clean(safeString(meta.description, 2000) ?? graph.description ?? '');
  const bundle: TrioWorkflowSharePackage = { format: meta.includeResources ? 'trio.workflow.v2' : 'trio.workflow.v1', name: graph.name,
    description: graph.description, author: meta.author ? clean(safeString(meta.author, 160) ?? '') : undefined,
    exportedAt: new Date().toISOString(), nodeCount: graph.nodes.length, edgeCount: graph.edges.length, graph,
    ...(meta.includeResources ? { resources: cleanResources(resources!, clean), bindings: portableShared } : {}) };
  return encodeBundle(bundle, 'TRIO1:');
}

function encodeBundle(bundle: TrioWorkflowSharePackage | TrioNodeSharePackage, prefix: string) {
  const compact = JSON.stringify(bundle);
  const bytes = new TextEncoder().encode(compact);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  const shareCode = prefix + btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  const json = JSON.stringify(bundle, null, 2);
  if (shareCode.length > MAX_WORKFLOW_SHARE_SIZE || new TextEncoder().encode(json).length > MAX_WORKFLOW_SHARE_SIZE) {
    throw new Error('工作流分享包超过大小限制。');
  }
  return { json, shareCode };
}

function decodeBundle(raw: string, prefix: string) {
  if (typeof raw !== 'string' || raw.length > MAX_WORKFLOW_SHARE_SIZE) throw new Error('工作流分享包无效或过大。');
  let value = raw.trim();
  let bundle: Record<string, unknown>;
  try {
    if (value.startsWith(prefix)) {
      const encoded = value.slice(prefix.length);
      if (!/^[\w-]+$/.test(encoded)) throw new Error('invalid base64url');
      const decoded = atob(encoded.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - encoded.length % 4) % 4));
      value = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(decoded, (ch) => ch.charCodeAt(0)));
    }
    bundle = object(JSON.parse(value));
  } catch {
    throw new Error('无法读取工作流分享码或 JSON 文件。');
  }
  return bundle;
}

export interface TrioNodeSharePackage {
  format: 'trio.node.v1' | 'trio.node.v2'; name: string; description: string; author?: string; exportedAt: string;
  node: WorkflowNode; resources?: WorkflowShareResources; bindings?: PortableNodeBinding[];
}

export function exportShareableNode(node: WorkflowNode, meta: WorkflowShareMeta = {}, sensitiveValues: string[] = [],
  resources?: WorkflowShareResources) {
  const clean = shareRedactor(sensitiveValues);
  const shared = normalizeWorkflowNode(node);
  if (meta.includeResources && !resources) throw new Error('无法读取此节点引用的 Skill 和 MCP 服务。');
  const portable = meta.includeResources ? portableBindings([shared], resources!) : undefined;
  redactNode(shared, clean);
  const portableShared = portable?.map(binding => ({ ...binding, nodeId: clean(shared.id) !== shared.id ? 'shared-node' : binding.nodeId }));
  if (clean(shared.id) !== shared.id) shared.id = 'shared-node';
  return encodeBundle({ format: meta.includeResources ? 'trio.node.v2' : 'trio.node.v1',
    name: clean(safeString(meta.name, 160)?.trim() || shared.title),
    description: clean(safeString(meta.description, 2000) ?? ''), author: meta.author && clean(safeString(meta.author, 160) ?? ''),
    exportedAt: new Date().toISOString(), node: shared,
    ...(meta.includeResources ? { resources: cleanResources(resources!, clean), bindings: portableShared } : {}) }, 'TRIONODE1:');
}

function flagExternalCommands(node: WorkflowNode, warnings: string[]) {
  // Also strip grants in legacy packages and manually edited JSON.
  removeLocalAccess(node);
  if (node.config.rebindSkills || node.config.rebindMcp) {
    const names = [node.config.rebindSkills && 'Skill', node.config.rebindMcp && 'MCP'].filter(Boolean).join(' 和 ');
    warnings.push('「' + node.title + '」未启用 ' + names + '，请在本机重新选择。');
  }
  for (const field of ['modelSpecId', 'finalAuditorModelSpecId'] as const) {
    if (node.config[field]?.startsWith('local:')) {
      node.config[field] = 'local:unbound';
      warnings.push(`「${node.title}」需要重新选择本地模型。`);
    }
  }
  if (node.config.commands?.length || node.config.postVerifyCommands?.length) {
    node.config.untrustedFromImport = true;
    warnings.push('「' + node.title + '」含外部终端命令。请先审阅并确认信任。');
  }
}

function readPortable(bundle: Record<string, unknown>, nodes: WorkflowNode[]) {
  if (bundle.resources === undefined && bundle.bindings === undefined) return {};
  const resources = cleanResources(object(bundle.resources) as unknown as WorkflowShareResources, value => value);
  if (!Array.isArray(bundle.bindings) || bundle.bindings.length > nodes.length)
    throw new Error('分享包的节点授权无效。');
  const ids = new Set<string>();
  const bindings = bundle.bindings.map(value => {
    const input = object(value);
    const nodeId = typeof input.nodeId === 'string' ? input.nodeId : '';
    const node = nodes.find(item => item.id === nodeId);
    if (!node || ids.has(nodeId) || !Array.isArray(input.skillRefs) ||
        input.skillRefs.length > 16 || !Array.isArray(input.mcpBindings))
      throw new Error('分享包的节点授权无效。');
    ids.add(nodeId);
    const skillRefs=(input.skillRefs as unknown[]).map(value=> {
      const ref=object(value);
      const skill=resources.skills.find(item=>(item.portableDigest??item.digest)===ref.digest);
      if(!skill||typeof ref.digest!=='string'||(ref.scripts!==undefined&&(!Array.isArray(ref.scripts)||
         ref.scripts.length>64||ref.scripts.some(file=>typeof file!=='string'||!/^scripts\/.+\.(?:py|js|mjs|cjs|ps1|sh)$/i.test(file)||
           file.includes('..')||file.includes('\\'))))) throw new Error('分享包的 Skill 脚本授权无效。');
      return {digest:ref.digest,scripts:Array.isArray(ref.scripts)?[...ref.scripts as string[]]:undefined};
    });
    const mcpBindings = normalizeNodeAccess({mcpBindings:input.mcpBindings}).mcpBindings ?? [];
    if (mcpBindings.some(rule => !resources.servers.some(server => server.id === rule.serverId)))
      throw new Error('分享包的节点授权引用缺失的 MCP 服务。');
    return { nodeId, skillRefs, mcpBindings };
  });
  return { resources, bindings };
}

export function importShareableNode(raw: string) {
  const bundle = decodeBundle(raw, 'TRIONODE1:');
  if (bundle.format !== 'trio.node.v1' && bundle.format !== 'trio.node.v2') throw new Error('不支持的 Trio 节点格式。');
  const node = normalizeWorkflowNode(bundle.node);
  const warnings: string[] = [];
  flagExternalCommands(node, warnings);
  if (bundle.resources) warnings.push('分享码包含 Skill 文件与 MCP 服务配置。勾选信任选项后才会恢复授权。');
  return { node, warnings, ...readPortable(bundle, [node]) };
}

export function importShareableWorkflow(raw: string) {
  const bundle = decodeBundle(raw, 'TRIO1:');
  if (bundle.format !== 'trio.workflow.v1' && bundle.format !== 'trio.workflow.v2') throw new Error('不支持的 Trio 工作流格式。');
  const graph = normalizeWorkflowGraph(bundle.graph);
  const warnings: string[] = [];
  graph.nodes.forEach((node) => flagExternalCommands(node, warnings));
  if (bundle.resources) warnings.push('分享包包含 Skill 文件与 MCP 服务配置。勾选信任选项后才会恢复授权。');
  return { graph, warnings, ...readPortable(bundle, graph.nodes) };
}

type TemplateLink = [source: string, port: string, target: string, input?: string];

function connect(links: TemplateLink[]): WorkflowEdge[] {
  return links.map(([source, sourcePort, target, targetPort], i) =>
    ({ id: `edge-${i + 1}`, source, sourcePort, target, targetPort: targetPort ?? sourcePort }));
}

function template(id: string, name: string, description: string, nodes: WorkflowNode[], links: TemplateLink[]): WorkflowGraph {
  return autoLayoutWorkflowGraph({ id, name, description, nodes, edges: connect(links) });
}

const n = (id: string, kind: WorkflowNodeKind, title: string, config?: WorkflowNodeConfig) =>
  makeWorkflowNode(kind, id, 0, 0, title, config);
const planReviewers = [
  n('plan-astra', 'reviewer', 'Astra 方案审', { modelSpecId: 'astra', auditFocus: 'algorithm' }),
  n('plan-claude', 'reviewer', 'Claude 方案审', { modelSpecId: 'claude-opus-5-5', auditFocus: 'engineering_security' }),
];
const codeReviewers = [
  n('arch', 'reviewer', 'Gemini Carbon 架构审'),
  n('algo', 'reviewer', 'GPT Astra 算法审', { modelSpecId: 'astra', auditFocus: 'algorithm' }),
  n('eng', 'reviewer', 'Claude Opus 工程安全审', { modelSpecId: 'claude-opus-5-5', auditFocus: 'engineering_security' }),
];

type Partner = 'astra' | 'fable';
function tierTemplate(tier: 1 | 2 | 3, branch: number, partner?: Partner): WorkflowGraph {
  const id = tier === 3 && branch === 2 ? 'trio_full_rigor' : ['tier' + tier, partner, branch].filter(Boolean).join('_');
  const partners: Partner[] = tier === 3 ? ['astra', 'fable'] : partner ? [partner] : [];
  const group = ['一 · 核心直驱', '二 · 双强共审', '三 · 三方全审'][tier - 1];
  const mode = ['Astra 直接编码', 'Carbon 指挥 Astra', 'Carbon 分派 Astra + Opus'][branch - 1];
  const finalAuditor = tier === 3 ? 'fable' : partner ?? 'astra';
  const nodes = [n('task', 'task_input', '任务起点'), n('planner', 'planner', 'Carbon 顶层规划'),
    n('tools', 'tool_agent', 'DeepSeek 按需工具'), n('verify', 'shell_verify', '终端自动校验'),
    branch === 1 ? n('arch', 'reviewer', 'Carbon 架构验收审')
      : n('arch', 'reviewer', 'Neon 契约复核', { modelSpecId: 'neon',
        customPrompt: '独立对照原始需求、接口契约与实际改动，逐项检查遗漏、边界和验证证据；不要把派单说明当成通过依据。' }),
    n('code-gate', 'code_consensus_gate', '代码会审与返工门禁'),
    n('delivery', 'delivery_output', '终局签发与交付', { enableFinalAudit: tier > 1,
      finalAuditorModelSpecId: finalAuditor, finalAuditorThinking: finalAuditor === 'fable' ? 'high' : 'max' })];
  const links: TemplateLink[] = [['task', 'task', 'planner'], ['verify', 'workspace', 'code-gate'],
    ['verify', 'verify_log', 'code-gate'], ['code-gate', 'workspace', 'delivery']];
  const context = partners.length ? 'plan-gate' : 'planner';
  const reviewers = ['arch'];
  if (partners.length) {
    nodes.push(n(context, 'plan_consensus_gate', '方案共审门禁'));
    links.push(['planner', 'plan', context]);
  }
  for (const auditor of partners) {
    const astra = auditor === 'astra';
    const audit = { modelSpecId: auditor, auditFocus: astra ? 'algorithm' : 'engineering_security' } as const;
    const planId = 'plan-' + auditor;
    const codeId = astra ? 'algo' : 'eng';
    nodes.push(n(planId, 'reviewer', (astra ? 'Astra' : 'Fable') + ' 方案审', audit),
      n(codeId, 'reviewer', astra ? 'GPT Astra 算法审' : 'Claude Fable 工程安全审', audit));
    links.push(['planner', 'plan', planId], [planId, 'verdict', context, 'verdicts']);
    reviewers.push(codeId);
  }
  if (branch !== 1) {
    nodes.push(n('commander', 'commander', branch === 2 ? 'Carbon 拆单指挥' : 'Carbon 前后端分派',
      { customPrompt: branch === 3
        ? '先检查依赖、遗漏场景和接口边界，通过 JSON directives 对象分别为 "astra" 后端和 "opus" 前端独立派单，明确文件归属与验收条件。'
        : '先检查跨模块依赖和遗漏场景，按依赖顺序拆分本轮任务，为每一步明确文件范围、完成条件和验证方法。' }));
    links.push([context, 'plan', 'commander'], ['tools', 'tool_bus', 'commander', 'tools']);
  }
  const workers = branch !== 3 ? [n(branch === 1 ? 'coder' : 'astra', 'coder', 'Astra 编码执行')]
    : [n('astra', 'coder', 'Astra 后端与服务模块', { isolatedWorktree: true, customPrompt: '负责后端、数据与核心算法，遵循协定接口，覆盖边界与异常。' }),
      n('opus', 'coder', 'Opus 前端与交互模块', { isolatedWorktree: true, modelSpecId: 'claude-opus-5-5',
        customPrompt: '负责前端与交互模块，遵循协定接口，检查视觉层级、桌面与手机布局、错误恢复。' })];
  nodes.push(...workers);
  for (const worker of workers) {
    links.push([context, 'plan', worker.id], ['tools', 'tool_bus', worker.id, 'tools'], [worker.id, 'workspace', 'verify']);
    if (branch !== 1) links.push(['commander', 'directive', worker.id]);
  }
  for (const reviewer of reviewers) links.push([context, 'plan', reviewer], ['verify', 'workspace', reviewer],
    ['verify', 'verify_log', reviewer], [reviewer, 'verdict', 'code-gate', 'verdicts']);
  return template(id, `${group}${partner ? ' + ' + (partner === 'astra' ? 'Astra' : 'Fable') : ''} · ${branch} ${mode}`,
    (branch === 1 ? 'Carbon 规划，' + mode : mode + '，Neon 复核契约') + '，' + reviewers.length + ' 方代码验收。', nodes, links);
}

const branches = [1, 2, 3];
export const WORKFLOW_TIER_CATALOG = {
  tier1: branches.map((branch) => tierTemplate(1, branch)),
  tier2: { astra: branches.map((branch) => tierTemplate(2, branch, 'astra')),
    fable: branches.map((branch) => tierTemplate(2, branch, 'fable')) },
  tier3: branches.map((branch) => tierTemplate(3, branch)),
};
const { tier1, tier2, tier3 } = WORKFLOW_TIER_CATALOG;
export const BUILTIN_WORKFLOW_TEMPLATES: readonly WorkflowGraph[] =
  [tier3[1], tier3[0], tier3[2], ...tier2.astra, ...tier2.fable, ...tier1];

/** A visual snapshot for legacy runs. The legacy scheduler retains its own behavior. */
export function buildGraphFromLegacyConfig(stage: SessionStageConfig, topology: WorkflowTopology = 'scheme_a',
  bindings?: Record<RoleSlotId, RoleBinding>, switches?: AutomationSwitches): WorkflowGraph {
  const nodes = [n('task', 'task_input', '任务起点')];
  const links: TemplateLink[] = [];
  const config = (slot: RoleSlotId): WorkflowNodeConfig =>
    bindings?.[slot] ? { modelSpecId: bindings[slot].modelSpecId, channel: bindings[slot].channel,
      thinkingLevel: bindings[slot].thinkingLevel } : {};
  let context = 'task';
  if (stage.enablePlanning) {
    nodes.push(n('planner', 'planner', '顶层规划', config('planner')));
    links.push(['task', 'task', 'planner']);
    context = 'planner';
    if (stage.enablePlanAudit) {
      nodes.push(n('plan-gate', 'plan_consensus_gate', '方案共审门禁'));
      links.push(['planner', 'plan', 'plan-gate']);
      for (const reviewer of planReviewers) {
        const slot = reviewer.id === 'plan-astra' ? 'auditor_algo_core' : 'reviewer_claude';
        nodes.push({ ...reviewer, config: { ...reviewer.config, ...config(slot) } });
        links.push(['planner', 'plan', reviewer.id], [reviewer.id, 'verdict', 'plan-gate', 'verdicts']);
      }
      context = 'plan-gate';
    }
  }
  const contextPort = context === 'task' ? 'task' : 'plan';
  const workers: string[] = [];
  if (stage.enableMainExecution) {
    const collaborative = stage.executionStyle === 'collaborative';
    const leadOnly = stage.executionStyle === 'lead_only';
    if (collaborative && topology === 'scheme_a') {
      nodes.push(n('commander', 'commander', '指挥官节点', { modelSpecId: 'neon', ...config('executor_lead') }));
      links.push([context, contextPort, 'commander'], ['commander', 'directive', 'astra']);
    }
    if (leadOnly || (collaborative && topology === 'scheme_b')) {
      workers.push('neon');
      nodes.push(n('neon', 'coder', '通用编码', { modelSpecId: 'neon', ...config('executor_lead') }));
      links.push([context, contextPort, 'neon']);
    }
    if (!leadOnly) {
      workers.push('astra');
      nodes.push(n('astra', 'coder', '沙箱编码', config('backend_builder')));
      links.push([context, contextPort, 'astra']);
    }
    if (switches?.enableDeepseekAutoChore !== false) {
      nodes.push(n('tools', 'tool_agent', '按需工具', config('auto_chore')));
      for (const target of [...workers, ...(collaborative && topology === 'scheme_a' ? ['commander'] : [])]) {
        links.push(['tools', 'tool_bus', target, 'tools']);
      }
    }
    nodes.push(n('verify', 'shell_verify', '终端校验'));
    for (const worker of workers) links.push([worker, 'workspace', 'verify']);
  }
  let previous = workers.length ? 'verify' : undefined;
  const enabled = [stage.enableArchReview, stage.enableAlgoReview, stage.enableClaudeReview];
  const slots: RoleSlotId[] = ['reviewer_arch', 'auditor_algo_core', 'reviewer_claude'];
  for (const [index, reviewer] of codeReviewers.entries()) {
    if (!enabled[index]) continue;
    nodes.push({ ...reviewer, config: { ...reviewer.config, ...config(slots[index]) } });
    if (contextPort === 'plan') links.push([context, 'plan', reviewer.id]);
    if (previous) links.push([previous, 'workspace', reviewer.id], [previous, 'verify_log', reviewer.id]);
    links.push([reviewer.id, 'verdict', 'code-gate', 'verdicts']);
  }
  if (enabled.some(Boolean)) {
    nodes.push(n('code-gate', 'code_consensus_gate', '代码会审与返工门禁'));
    if (previous) links.push([previous, 'workspace', 'code-gate'], [previous, 'verify_log', 'code-gate']);
    previous = 'code-gate';
  }
  if (previous || stage.enableFinalAudit) {
    nodes.push(n('delivery', 'delivery_output', '终局签发与交付', { enableFinalAudit: stage.enableFinalAudit,
      finalAuditorModelSpecId: bindings?.auditor_algo_core.modelSpecId ?? 'astra',
      finalAuditorChannel: bindings?.auditor_algo_core.channel, autoMergeOnPass: switches?.autoMergeOnPass ?? false }));
    if (previous) links.push([previous, 'workspace', 'delivery']);
  }
  return template('legacy-workflow', '会话阶段配置', '从会话的传统流水线配置生成。', nodes, links);
}
