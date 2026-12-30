import { watch, type FSWatcher } from 'node:fs';
import { isReadOnlyFileTool, type DeepseekToolDelegateFn } from './sandboxTools.ts';
import type { HubDatabase } from '../db.ts';
import { classifyFailure, SopDiagnosisRequested, type FailureHandler } from '../deliveryFailure.ts';
import { extractJsonObject } from '../jsonExtract.ts';
import { parseFinalAudit } from '../finalAudit.ts';
import type { DriverUsageMetrics, ImageAttachment, ModelSpec, RoleBinding, RoleSlotId } from '../types.ts';
import { resolveRoutes, type ResolvedRoute } from '../routingModels.ts';
import { checkModelTools, mcpDigest, nodeSkillPrompt, selectedMcpServers, NodeAccessError } from '../nodeAccess.ts';
import type { NodeMcpBinding, NodeSkillRef } from '../workflowGraph.ts';
import { normalizeModelBinding } from '../modelAliases.ts';
import { runAntigravityBridgeDriver } from './agyBridgeDriver.ts';
import { fileBridgeTools, runToolBridge } from './nodeTools.ts';
import { nodeScriptTools } from '../skillRuntime.ts';
import { runApiHarnessDriver } from './apiHarnessDriver.ts';
import {
  runCodexCliDriver,
  permitsTerminal,
  type DriverInvokeContext,
  type DriverInvokeResult,
} from './codexCliDriver.ts';
import { runGeminiCliDriver } from './geminiCliDriver.ts';
import { runClaudeCliDriver } from './claudeCliDriver.ts';
import { runDryRunSimDriver } from './dryRunSimDriver.ts';
import { runDshCliDriver } from './dshCliDriver.ts';

export type RoleUsageObserver = (usage: DriverUsageMetrics, agent: string, stage: string, startedAtMs: number) => void;

export type DeepseekToolFactory = (
  scope: Pick<RoleTurnOptions, 'cwd' | 'writable' | 'allowShellCommands' | 'allowedWritePrefixes' | 'blockedWritePrefixes'>,
) => DeepseekToolDelegateFn;

export interface RoleTurnOptions {
  invokeDeepseekTool?: DeepseekToolDelegateFn;
  workflowToolDelegates?: Record<string, DeepseekToolDelegateFn>;
  workflowToolDescriptions?: Record<string, string>;
  db: HubDatabase;
  agyBridgeScriptPath: string;
  slotId: RoleSlotId;
  binding: RoleBinding;
  purposeTag: string;
  cwd: string;
  systemPrompt: string;
  userPrompt: string;
  writable: boolean;
  allowShellCommands: boolean;
  allowedWritePrefixes?: string[];
  blockedWritePrefixes?: string[];
  ephemeralCleanRoom?: boolean;
  allowMcpTools?: boolean;
  mcpBindings?: NodeMcpBinding[];
  nodeMcpDigest?: string;
  nodeSkills?: { refs: NodeSkillRef[]; repoPath: string };
  resumeSessionId?: string;
  attachments?: ImageAttachment[];
  extraEnv?: Record<string, string>;
  enableAutoFailover?: boolean;
  onUsage?: RoleUsageObserver;
  /** Incremental accounting for the invoking node, even if no response is returned. */
  onAccounting?: (calls: number, tokens: number) => void;
  onDeliveryFailure?: FailureHandler;
  onBeforeInvoke?: (slotId: RoleSlotId) => void;
  onFailover?: (fromDesc: string, toDesc: string, errMsg: string) => void;
  signal?: AbortSignal;
  onThought?: (text: string) => void;
  onToolCall?: (name: string, detail: string) => void;
  onDelta?: (text: string) => void;
}

function verifyDelivery(opts: RoleTurnOptions, result: DriverInvokeResult) {
  if (result.truncated) throw new Error('模型输出被截断');
  if (!result.finalText?.trim()) throw new Error('模型空回复');
  if (!opts.onDeliveryFailure) return;
  const tag = opts.purposeTag;
  if (tag === 'stage1_plan' || tag === 'stage1_plan_revision_carbon') {
    const plan = extractJsonObject<{ rounds?: unknown[]; workflowToolCalls?: unknown[] }>(result.finalText, {});
    const toolRequest = Array.isArray(plan?.workflowToolCalls) && plan.workflowToolCalls.length && opts.workflowToolDelegates;
    if (!toolRequest && (!Array.isArray(plan?.rounds) || !plan.rounds.length ||
        plan.rounds.some(round => !round || typeof round !== 'object' || Array.isArray(round)))) {
      throw new Error('方案回复缺少有效结构');
    }
  }
  if (tag === 'final_audit_astra' || tag === 'sop_post_audit_astra') {
    parseFinalAudit(result.finalText);
  }
  if (tag === 'sop_pre_destructive_audit' || tag === 'sop_post_audit_carbon') {
    const verdict = extractJsonObject<{ approved?: boolean; executiveSummary?: string }>(result.finalText, {});
    if (typeof verdict?.approved !== 'boolean' || (tag === 'sop_post_audit_carbon'
      && verdict.executiveSummary !== undefined && typeof verdict.executiveSummary !== 'string'))
      throw new Error('SOP 审计回复缺少有效结构');
  }
  if (/^(stage1_plan_audit_|cross_review_)(carbon|astra|claude)$/.test(tag)) {
    const verdict = extractJsonObject<{ approved?: boolean; passed?: boolean; findings?: unknown[];
      workflowToolCalls?: { name?: string; task?: string }[] }>(result.finalText, {});
    // The graph consumes these requests before asking for the final review verdict.
    const requests = verdict?.workflowToolCalls;
    if (Array.isArray(requests) && requests.length && opts.workflowToolDelegates && requests.every(call =>
      typeof call?.name === 'string' && Object.hasOwn(opts.workflowToolDelegates!, call.name) &&
      typeof call.task === 'string' && call.task.trim())) return;
    if (typeof (verdict?.approved ?? verdict?.passed) !== 'boolean' || !Array.isArray(verdict.findings) ||
        verdict.findings.some(finding => !finding || typeof finding !== 'object' || Array.isArray(finding))) {
      throw new Error('审查回复缺少有效结构');
    }
  }
}

async function dispatchSingleBinding(
  opts: RoleTurnOptions,
  binding: RoleBinding,
  effectiveUserPrompt: string,
  isPrimaryAttempt: boolean,
  onPartialUsage: (usage: DriverUsageMetrics) => void,
  route?: ResolvedRoute,
): Promise<DriverInvokeResult> {
  if (isPrimaryAttempt && binding.channel === 'dry_run_sim' && effectiveUserPrompt.includes('[SIM_PRIMARY_429]')) {
    throw new Error('HTTP 429 Rate limit / quota exhausted');
  }

  const spec = route?.model ?? opts.db.resolveModelSpec(binding.modelSpecId);
  if (binding.modelSpecId.startsWith('local:') && spec.vendor !== 'local' && binding.channel !== 'dry_run_sim') {
    throw new Error('本机模型未绑定或已移除，请在节点中重新选择本地模型。');
  }
  const cfg = opts.db.getConfig();
  const rules = opts.allowMcpTools === false ? undefined : opts.mcpBindings;
  const servers = opts.allowMcpTools === false ? [] : selectedMcpServers(cfg.mcpServers, rules);
  const pinned = rules || opts.allowMcpTools === true ? opts.nodeMcpDigest ?? mcpDigest(servers) : undefined;
  const resolveSkills = () => opts.nodeSkills
    ? nodeSkillPrompt(opts.db, opts.nodeSkills.repoPath, opts.nodeSkills.refs) : '';
  const confirmNodeAccess = () => {
    if (pinned && mcpDigest(selectedMcpServers(opts.db.getConfig().mcpServers, rules)) !== pinned)
      throw new NodeAccessError('MCP 服务已变更，请重新启动任务。');
    resolveSkills();
  };
  if (pinned && mcpDigest(servers) !== pinned) throw new NodeAccessError('MCP 服务已变更，请重新启动任务。');

  const resolvedCliModel =
    binding.customModelOverride?.trim() ||
    resolveCliModelWithThinking(spec.cliModelId, binding.thinkingLevel, spec.vendor);
  const resolvedApiModel = (route?.kind === 'api' && route.deployment) || binding.customModelOverride?.trim() || spec.apiModelId;

  const baseCtx: DriverInvokeContext = {
    cwd: opts.cwd,
    modelId: route?.kind === 'api' ? resolvedApiModel : resolvedCliModel,
    thinkingLevel: binding.thinkingLevel,
    systemPrompt: opts.systemPrompt,
    userPrompt: binding.channel === 'dry_run_sim' ? effectiveUserPrompt : effectiveUserPrompt + resolveSkills(),
    writable: opts.writable,
    invokeDeepseekTool: opts.slotId === 'auto_chore' ? undefined : opts.invokeDeepseekTool,
    workflowToolDelegates: opts.workflowToolDelegates,
    workflowToolDescriptions: opts.workflowToolDescriptions,
    allowShellCommands: opts.allowShellCommands,
    allowedWritePrefixes: opts.allowedWritePrefixes,
    blockedWritePrefixes: opts.blockedWritePrefixes,
    ephemeralCleanRoom: opts.ephemeralCleanRoom,
    resumeSessionId: opts.resumeSessionId,
    attachments: opts.attachments,
    credentials: cfg.credentials,
    notificationSettings: cfg.notificationSettings,
    mcpServers: servers,
    mcpBindings: rules,
    confirmNodeAccess: pinned || opts.nodeSkills ? confirmNodeAccess : undefined,
    beforeRequest: () => opts.onBeforeInvoke?.(opts.slotId),
    onPartialUsage,
    customBaseUrl: route?.kind === 'api' ? route.base : undefined,
    customApiKey: route?.kind === 'api' ? route.key : undefined,
    extraEnv: opts.extraEnv,
    signal: opts.signal,
    onThought: opts.onThought,
    onToolCall: opts.onToolCall,
    onDelta: opts.onDelta,
    skillTools: binding.channel !== 'dry_run_sim' && opts.nodeSkills?.refs
      ? nodeScriptTools(opts.db, opts.nodeSkills.refs, opts.signal) : undefined,
  };

  if (binding.channel === 'dry_run_sim') {
    return runDryRunSimDriver(opts.slotId, opts.purposeTag, baseCtx);
  }

  if (!route) throw new Error('请在「设置 → 通道与凭据」配置此模型的可用通道。');
  if (route.kind === 'api') {
    if (spec.vendor === 'local' && spec.localTools === false && opts.writable) {
      throw new Error('本地模型已禁用工具，写入节点需要支持工具调用的模型。');
    }
    return runApiHarnessDriver({ ...baseCtx, localTools: spec.localTools }, spec.preferredApiProtocol, spec.vendor);
  }
  const invoke = (ctx: DriverInvokeContext) => {
    return dispatchCli(spec, ctx, opts.agyBridgeScriptPath, Boolean(binding.customModelOverride?.trim()));
  };
  if (spec.preferredCliDriver === 'gemini_cli' || (spec.preferredCliDriver === 'codex_cli' && !permitsTerminal(baseCtx))) {
    baseCtx.skillTools = [...(baseCtx.skillTools ?? []), ...fileBridgeTools(baseCtx)];
  }
  if (rules || opts.allowMcpTools === true || baseCtx.skillTools?.length) {
    // Non-graph requests may still rely on the API's legacy defaults, never implicitly opt CLI into global MCP.
    return runToolBridge({ ...baseCtx, mcpServers: rules || opts.allowMcpTools ? servers : [] }, invoke);
  }
  return invoke(baseCtx);
}

export async function dispatchCli(spec: ModelSpec, baseCtx: DriverInvokeContext, bridgePath: string, overridden = false) {
  baseCtx.signal?.throwIfAborted();
  if (baseCtx.attachments?.length && spec.preferredCliDriver !== 'codex_cli')
    throw new Error('此通道无法传递图片附件，请切换到支持图片的通道。');
  baseCtx.beforeRequest?.();
  if (spec.preferredCliDriver === 'codex_cli') {
    // Let the CLI use its own login. API keys entered for a fallback must stay on that API.
    return runCodexCliDriver({ ...baseCtx, credentials: { ...baseCtx.credentials, openaiApiKey: '' } });
  }

  if (spec.preferredCliDriver === 'gemini_cli') return runGeminiCliDriver(baseCtx);
  if (spec.preferredCliDriver === 'claude_cli') {
    const cliModel = !overridden && spec.vendor === 'anthropic'
      ? baseCtx.modelId.replace(/-(?:low|medium|high|xhigh)$/, '') : baseCtx.modelId;
    const result = await runClaudeCliDriver({ ...baseCtx, modelId: cliModel,
      credentials: { ...baseCtx.credentials, anthropicApiKey: '', anthropicBaseUrl: '' } });
    return result ?? runAntigravityBridgeDriver(baseCtx, bridgePath, false);
  }

  if (spec.preferredCliDriver === 'dsh_cli') {
    return runDshCliDriver(baseCtx);
  }

  return runAntigravityBridgeDriver(
    baseCtx,
    bridgePath,
    spec.preferredCliDriver === 'custom_cli',
  );
}

export async function invokeRoleAgent(opts: RoleTurnOptions): Promise<DriverInvokeResult> {
  const original = normalizeModelBinding(opts.binding);
  let binding = original;
  let repeated = false;
  let priority = 0;
  let candidates: ResolvedRoute[] | undefined;
  const attempts: string[] = [];
  let requestCount = 0;
  let budgetBlocked = false;
  const beforeRequest = () => {
    try {
      opts.onBeforeInvoke?.(opts.slotId);
    } catch (error) {
      // Budget errors are control flow, never a reason to retry on a different route.
      budgetBlocked = true;
      throw error;
    }
    requestCount++;
    opts.onAccounting?.(1, 0);
  };
  while (true) {
    opts.signal?.throwIfAborted();
    const spec = opts.db.resolveModelSpec(binding.modelSpecId);
    const name = binding.customModelOverride || spec.displayName;
    const simulation = binding.channel === 'dry_run_sim';
    if (!candidates) {
      const config = opts.db.getConfig();
      candidates = simulation ? [] : resolveRoutes(spec, config.credentials, config.modelRoutes, config.modelLibrary);
      if (!simulation && spec.vendor === 'local' && spec.localTools === false) {
        const selected = (opts.allowMcpTools ?? !!opts.mcpBindings)
          ? selectedMcpServers(config.mcpServers, opts.mcpBindings) : [];
        checkModelTools(spec, selected, opts.nodeSkills?.refs);
      }
    }
    const route = candidates[priority];
    if (simulation) beforeRequest();
    if (route) attempts.push(route.label);
    const startedAtMs = Date.now();
    const previousRequests = requestCount;
    const measure = (passed: boolean) => {
      if (simulation || !route || requestCount === previousRequests || binding.customModelOverride) return;
      // A turn can include several requests and tool calls. Never attribute delivery quality to a probe.
      const purpose = /audit|review/i.test(opts.purposeTag) ? '审阅' : /plan/i.test(opts.purposeTag) ? '规划'
        : /compile|build/i.test(opts.purposeTag) ? '编译' : /test|verify/i.test(opts.purposeTag) ? '测试'
        : /sop/i.test(opts.purposeTag) ? '运维' : opts.writable ? '编码' : '分析';
      try { opts.db.recordModelUse(spec.id, purpose, passed, Date.now() - startedAtMs, requestCount - previousRequests); }
      catch { /* Metrics must never trigger another billable request. */ }
    };
    const reportUsage = (usage: DriverUsageMetrics) => {
      opts.onUsage?.(usage, name, opts.purposeTag, startedAtMs);
      opts.onAccounting?.(0, usage.totalTokens);
    };
    const primary = binding === original;
    const prompt = primary || !simulation ? opts.userPrompt : opts.userPrompt.replace(/\[SIM_PRIMARY_429\]/g, '').trim();
    let usedTool = false;
    // Some CLIs only report the final result, without individual edit events.
    let watcher: FSWatcher | undefined;
    let unknownWrites = false;
    if (route?.kind === 'cli' && opts.writable) {
      try {
        watcher = watch(opts.cwd, { recursive: true, persistent: false }, () => { usedTool = true; });
        watcher.on('error', () => { unknownWrites = true; });
      } catch { unknownWrites = true; }
    }
    try {
      const result = await dispatchSingleBinding({ ...opts, onBeforeInvoke: beforeRequest, onToolCall(tool, detail) {
        if (!isReadOnlyFileTool(tool) && !/^(list_files|search_files|glob|grep)$/i.test(tool)) usedTool = true;
        opts.onToolCall?.(tool, detail);
      } }, binding, prompt, primary, reportUsage, route);
      if (result.usage) reportUsage(result.usage);
      opts.signal?.throwIfAborted();
      verifyDelivery(opts, result);
      measure(!result.truncated);
      return { ...result, requestCount, ...(attempts.length ? { attempts } : {}),
        ...(!simulation && !binding.customModelOverride ? { observedModelId: spec.id } : {}) };
    } catch (error) {
      if (budgetBlocked || opts.signal?.aborted || error instanceof SopDiagnosisRequested || error instanceof NodeAccessError ||
          /Scope Guard|路径越界|sandbox escape|超出.*预算|用户已取消/i.test(String(error))) throw error;
      measure(false);
      const { reason, kind } = classifyFailure(error);
      const irreversible = opts.purposeTag === 'sop_execute_destructive' || usedTool || (unknownWrites && kind !== 'configuration');
      const next = candidates[priority + 1];
      if (route && next && !irreversible) {
        opts.onFailover?.(name + ' (' + route.label + ')', name + ' (' + next.label + ')', reason);
        priority++;
        continue;
      }
      if (!opts.onDeliveryFailure) throw error;
      const nextId = binding.fallbackModelSpecId?.trim() || binding.modelSpecId;
      const canSwitch = opts.enableAutoFailover !== false && spec.vendor !== 'local' && !binding.modelSpecId.startsWith('local:') &&
        nextId !== binding.modelSpecId && (!binding.fallbackChannel || simulation === (binding.fallbackChannel === 'dry_run_sim'));
      const automatic = repeated || irreversible ? 'pause'
        : canSwitch && ['quota', 'transient', 'incomplete', 'configuration'].includes(kind) ? 'fallback'
        : kind === 'transient' || kind === 'incomplete' ? 'retry'
        : opts.purposeTag === 'sop_execute_non_destructive' && kind === 'other' && spec.vendor !== 'local' && opts.enableAutoFailover !== false ? 'diagnose'
        : 'pause';
      const fallback = automatic === 'fallback' ? opts.db.resolveModelSpec(nextId).displayName : undefined;
      const choice = await opts.onDeliveryFailure({ model: name, slot: opts.slotId, reason, automatic, fallback, repeated, irreversible });
      opts.signal?.throwIfAborted();
      const decision = choice === 'auto' ? automatic : choice;
      if (decision === 'pause') throw error;
      if (decision === 'diagnose') throw new SopDiagnosisRequested(reason);
      if (decision === 'fallback') {
        opts.onFailover?.(name, fallback!, reason);
        binding = { ...binding, modelSpecId: nextId, channel: simulation ? 'dry_run_sim' : 'model',
          customModelOverride: undefined, fallbackModelSpecId: undefined, fallbackChannel: undefined };
      }
      candidates = undefined;
      priority = 0;
      repeated = true;
    } finally { watcher?.close(); }
  }
}

export function resolveCliModelWithThinking(
  baseCliId: string,
  thinking: string,
  vendor: string,
): string {
  // For Antigravity periodic-table models (e.g. gemini-4-carbon-high -> gemini-4-carbon-<tier>)
  if (vendor === 'google' && /-(low|medium|high|xhigh)$/.test(baseCliId)) {
    const stem = baseCliId.replace(/-(low|medium|high|xhigh)$/, '');
    const t = (thinking || '').trim().toLowerCase();
    let mapped = 'high';
    if (t === 'none' || t === 'minimal' || t === 'low') {
      mapped = 'low';
    } else if (t === 'medium') {
      mapped = 'medium';
    } else if (t === 'high') {
      mapped = 'high';
    } else if (t === 'xhigh' || t === 'max' || t === 'ultra') {
      mapped = stem.includes('carbon') ? 'high' : 'xhigh';
    }
    return `${stem}-${mapped}`;
  }
  return baseCliId;
}
