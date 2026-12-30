import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CHANNEL_GROUPS, type ChannelId, type ChannelTestResult } from './channelTests.ts';
import { dispatchCli } from './drivers/index.ts';
import { resolveRoutes, validModelRoutes, type ResolvedRoute } from './routingModels.ts';
import type { ModelRoute } from './types.ts';
import { BUILTIN_MODELS } from './defaults.ts';
import { runAntigravityBridgeDriver } from './drivers/agyBridgeDriver.ts';
import { runApiHarnessDriver } from './drivers/apiHarnessDriver.ts';
import { runClaudeCliDriver } from './drivers/claudeCliDriver.ts';
import { runCodexCliDriver, type DriverInvokeContext } from './drivers/codexCliDriver.ts';
import { runDshCliDriver } from './drivers/dshCliDriver.ts';
import { cliLaunch } from './platform.ts';
import type { GlobalCredentials, ModelSpec } from './types.ts';

function invoke(id: ChannelId, model: ModelSpec, context: DriverInvokeContext, bridge: string) {
  switch (id) {
    case 'codex': return runCodexCliDriver(context);
    case 'claude': return runClaudeCliDriver(context);
    case 'antigravity': return runAntigravityBridgeDriver(context, bridge);
    case 'dsh': return runDshCliDriver(context);
    default: return runApiHarnessDriver(context, model.preferredApiProtocol, model.vendor);
  }
}

function diagnostic(error: unknown): string {
  const text = error instanceof Error ? error.message : '';
  const status = /\bHTTP (\d{3})\b/.exec(text)?.[1];
  if (status?.startsWith('3')) return '地址发生重定向，请填写最终接口地址';
  if (status === '401' || status === '403') return `HTTP ${status} · 检查密钥和模型权限`;
  if (status === '429' || /quota|rate.limit|余额不足/i.test(text)) return '额度不足或请求过于频繁';
  if (status === '404' || status === '405') return `HTTP ${status} · 检查接口路径和模型名`;
  if (status?.startsWith('5')) return `HTTP ${status} · 服务暂不可用`;
  if (status) return `HTTP ${status} · 检查接口协议和参数`;
  if (/model_catalog_json|base_instructions/i.test(text)) return 'Codex 与模型目录不兼容，请检查 CLI 版本';
  if (/缺少凭据|MISSING_CREDENTIAL/i.test(text)) return '缺少 dsh headless 凭据';
  if (/ENOENT|未找到|路径无效|not recognized|不是内部或外部命令|command not found|找不到指定的文件/i.test(text)) return '未找到程序，请检查安装和路径';
  if (/登录|unauthorized|authenticat|sign.?in|log.?in|api.?key|\b40[13]\b/i.test(text)) return '请检查登录状态、密钥或权限';
  if (/unknown model|unsupported|not supported|model.not.found|无可用渠道|不支持|\b404\b/i.test(text)) return '检查模型名与接口协议是否匹配';
  if (/fetch failed|network|ECONN|ENOTFOUND/i.test(text)) return '连接失败，请检查地址和网络';
  if (/timed? ?out/i.test(text)) return '连接超时，请稍后重试';
  if (/JSON|empty|未返回有效内容|未收到完整结果/i.test(text)) return '回复为空或格式不兼容';
  return '调用失败，请检查通道设置';
}

function validEndpoint(raw: string) {
  if (!raw) return true;
  try {
    const url = new URL(raw);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return (url.protocol === 'https:' || (local && url.protocol === 'http:')) &&
      !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

export async function testModelPriority(model: ModelSpec, entries: ModelRoute[], credentials: GlobalCredentials,
  bridge: string, signal: AbortSignal, library?: import('./types.ts').ModelLibrary): Promise<ChannelTestResult> {
  const routes = resolveRoutes(model, credentials, validModelRoutes([model], { [model.id]: entries }, library), library);
  const details: string[] = [];
  let elapsedMs = 0;
  for (const route of routes) {
    if (signal.aborted) return { status: 'cancelled', elapsedMs, message: '已取消' };
    if (route.kind === 'cli' && route.model.preferredCliDriver === 'custom_cli') {
      details.push('自定义命令不参与连通性测试');
      continue;
    }
    const reply = await probe(route.model, route, credentials, bridge, signal, 60_000);
    elapsedMs += reply.elapsedMs;
    details.push(route.label + ' · ' + reply.message);
    if (reply.status === 'passed' || reply.status === 'cancelled') return { ...reply, elapsedMs, message: details.join(' → ') };
  }
  return { status: routes.length ? 'failed' : 'skipped', elapsedMs, message: details.join(' → ') || '没有已配置的通道' };
}

export async function testChannel(
  id: ChannelId, draft: GlobalCredentials, bridge: string, signal: AbortSignal, timeoutMs = 60_000,
): Promise<ChannelTestResult> {
  const group = CHANNEL_GROUPS.find(item => item.api === id || item.cli === id);
  const model = BUILTIN_MODELS.find(item => item.id === group?.model);
  if (!group || !model) return { status: 'failed', message: '未知测试通道', elapsedMs: 0 };
  return probe(model, id, draft, bridge, signal, timeoutMs);
}

async function probe(model: ModelSpec, target: ChannelId | ResolvedRoute, draft: GlobalCredentials,
  bridge: string, signal: AbortSignal, timeoutMs: number): Promise<ChannelTestResult> {
  const started = performance.now();
  const result = (status: ChannelTestResult['status'], message: string): ChannelTestResult => ({
    status, message, elapsedMs: Math.round(performance.now() - started),
  });
  const route = typeof target === 'string' ? undefined : target;
  const driver = model.preferredCliDriver;
  const id = typeof target === 'string' ? target : driver === 'codex_cli' ? 'codex' : driver === 'dsh_cli' ? 'dsh'
    : driver === 'claude_cli' ? 'claude' : 'antigravity';
  const group = CHANNEL_GROUPS.find(item => item.api === id || item.cli === id)!;
  const api = route ? route.kind === 'api' : group.api === id;
  const keyField = `${group.api}ApiKey` as const;
  const urlField = `${group.api}BaseUrl` as const;
  const key = draft[keyField].trim();
  const url = draft[urlField].trim();
  if (signal.aborted) return result('cancelled', '已取消');
  if (!route && api && !key) return result('skipped', '未填写 API Key');
  if ((!route && (api || id === 'claude') || !api && id === 'dsh') && !validEndpoint(url)) {
    return result('failed', '请填写 HTTPS 或本机地址，不含凭据和查询参数');
  }
  if (!api && id === 'codex') {
    const launch = cliLaunch(draft.codexCliPath || 'codex');
    if (launch.shell && !/^[\w.:\\/-]+$/.test(launch.bin)) return result('failed', '请指定 Codex 原生可执行文件');
  }
  const credentials = { ...draft, [keyField]: key, [urlField]: url };
  if (id === 'codex') credentials.openaiApiKey = '';
  const timeout = AbortSignal.timeout(timeoutMs);
  const toolAttempt = new AbortController();
  const combined = AbortSignal.any([signal, timeout, toolAttempt.signal]);
  let folder: string | undefined;
  try {
    if (!api) folder = await fs.mkdtemp(path.join(os.tmpdir(), 'trio-channel-'));
    combined.throwIfAborted();
    const cliModel = id === 'claude' ? model.cliModelId.replace(/-(low|medium|high|xhigh)$/, '') : model.cliModelId;
    const context: DriverInvokeContext = {
      credentials, cwd: folder ?? os.tmpdir(), signal: combined, connectivityTest: true,
      modelId: api ? model.apiModelId : route ? model.cliModelId : cliModel,
      customApiKey: route?.kind === 'api' ? route.key : undefined,
      customBaseUrl: route?.kind === 'api' ? route.base : undefined,
      thinkingLevel: model.managed ? 'none' : model.vendor === 'deepseek' ? 'medium' : 'low',
      systemPrompt: 'Connectivity check only. No tools, files, commands or workspace actions.',
      userPrompt: 'Reply with exactly TRIO_OK',
      writable: false, allowShellCommands: false, ephemeralCleanRoom: true, mcpServers: [],
      onToolCall: () => toolAttempt.abort(),
      extraEnv: id === 'dsh' ? { DSH_PERMISSION_MODE: 'read-only', DSH_TELEMETRY_MODE: 'DISABLED' } : undefined,
    };
    const reply = route?.kind === 'api' ? await runApiHarnessDriver(context, model.preferredApiProtocol, model.vendor)
      : route ? await dispatchCli(model, context, bridge) : await invoke(id, model, context, bridge);
    combined.throwIfAborted();
    if (!reply) return result('skipped', '未找到 Claude Code');
    return !reply.truncated && reply.finalText.trim() === 'TRIO_OK'
      ? result('passed', '收到 TRIO_OK') : result('failed', '回复与测试短句不符');
  } catch (error) {
    if (signal.aborted) return result('cancelled', '已取消');
    if (timeout.aborted) return result('failed', '超时，未收到完整回复');
    if (toolAttempt.signal.aborted) return result('failed', '模型尝试调用工具，已停止');
    return result('failed', diagnostic(error));
  } finally {
    if (folder) await fs.rm(folder, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }).catch(() => {});
  }
}
