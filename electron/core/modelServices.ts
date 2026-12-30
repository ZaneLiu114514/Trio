import { localBaseUrl } from './localModels.ts';
import type { ApiProtocol, Capabilities, CliDriverKind, ModelLibrary, ModelRoute, ModelRoutes, ModelService, ModelSpec, ServiceModel } from './types.ts';

export const clients = {
  codex_cli: 'Codex', claude_cli: 'Claude Code', gemini_cli: 'Gemini CLI',
  antigravity_sdk: 'Antigravity', dsh_cli: 'dsh', custom_cli: '自定义命令',
};
export const emptyLibrary = (): ModelLibrary => ({ services: [], profiles: {} });

export function serviceConfig(input: ModelService): ModelService {
  const name = input.name.trim();
  const apiKey = input.apiKey.trim();
  const protocol = input.protocol;
  if (!/^[\w-]{1,80}$/.test(input.id) || !name || name.length > 80 || /[\r\n\0]/.test(name + apiKey)
    || !['openai_compatible', 'gemini_native', 'anthropic_native'].includes(protocol))
    throw new Error('请检查服务名称、协议和密钥。');
  if (!input.local && !apiKey) throw new Error('请填写这个服务的 API Key。');
  if (input.local && protocol !== 'openai_compatible') throw new Error('本地模型需要 OpenAI 兼容接口。');
  const invalid = new Error('请输入 HTTPS 或本机回环地址，不能含有凭据、占位符或查询参数。');
  const raw = input.baseUrl.trim();
  if (/[{}?#\s\\]/.test(raw)) throw invalid;
  let url;
  try {
    url = new URL(raw);
    if (input.local || url.protocol !== 'https:') localBaseUrl(raw);
  } catch { throw invalid; }
  if (url.username || url.password) throw invalid;
  let baseUrl = input.local ? localBaseUrl(raw) : url.href.replace(/\/+$/, '');
  if (protocol === 'anthropic_native' && !baseUrl.endsWith('/v1')) baseUrl += '/v1';
  return { id: input.id, name, baseUrl, apiKey, protocol, local: !!input.local, provider: input.provider.slice(0, 50) };
}

export function modelName(value: string) {
  if (typeof value !== 'string' || !value.trim() || value.length > 256 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error('请填写有效的模型 ID，最多 256 个字符。');
  }
  return value.trim();
}

export function capabilities(raw?: Capabilities): Capabilities | undefined {
  if (!raw) return;
  const result: Capabilities = {};
  for (const key of ['text', 'tools', 'images', 'video', 'structured'] as const)
    if (typeof raw[key] === 'boolean') result[key] = raw[key];
  for (const key of ['context', 'inputPrice', 'outputPrice'] as const) {
    const value = raw[key];
    if (value != null && Number.isFinite(value) && value >= 0 && (key !== 'context' || Number.isSafeInteger(value) && value > 0))
      result[key] = value;
  }
  for (const key of ['specialties', 'thinking'] as const) {
    const list = raw[key];
    if (Array.isArray(list)) result[key] = [...new Set(list.filter(item => typeof item === 'string')
      .map(item => item.trim().slice(0, 64)).filter(Boolean))].slice(0, 20);
  }
  return Object.keys(result).length ? result : undefined;
}

export function validateLibrary(library: ModelLibrary, models: ModelSpec[]): ModelLibrary {
  const services = library.services.map(serviceConfig);
  if (new Set(services.map(s => s.id)).size !== services.length) throw new Error('服务 ID 重复。');
  const profiles: ModelLibrary['profiles'] = Object.create(null);
  for (const { id } of models) {
    if (!Object.hasOwn(library.profiles, id)) continue;
    const { manual, failover } = library.profiles[id];
    profiles[id] = { manual: capabilities(manual), failover: failover !== false };
  }
  return { services, profiles };
}

export function modelFamily(id: string, fallback = '') {
  const names = [
    ['OpenAI', /^(gpt[-.]|o[1-9]|openai\/|codex)/i], ['Anthropic', /^(claude|anthropic\/)/i],
    ['Google', /^(google\/|gemini|gemma)/i], ['DeepSeek', /^deepseek/i], ['Qwen', /^(qwen|qwq)/i],
    ['Kimi', /^(kimi|moonshot)/i], ['GLM', /^(glm|z-ai|zhipu)/i], ['MiniMax', /^minimax/i],
    ['豆包', /^(doubao|bytedance)/i], ['xAI', /^(grok|x-ai|xai)/i],
  ] as const;
  return names.find(([,pattern]) => pattern.test(id))?.[0] || fallback || '其他';
}

export interface ModelSettings {
  customModels: ModelSpec[];
  modelLibrary?: ModelLibrary;
  modelRoutes?: ModelRoutes;
}
export type Connection = { service: ModelService } | { driver: CliDriverKind };
export type Selection = ServiceModel & { bindTo?: string; tools?: boolean };

export function saveService(settings: ModelSettings, input: ModelService): ModelSettings & { modelLibrary: ModelLibrary } {
  const library = settings.modelLibrary ?? emptyLibrary();
  const service = serviceConfig(input);
  const previous = library.services.find(s => s.id === service.id);
  if (previous && !!previous.local !== !!service.local) throw new Error('不能改变本地服务的类型。');
  const services = previous ? library.services.map(s => s === previous ? service : s) : [...library.services, service];
  const modelRoutes = { ...settings.modelRoutes };
  if (previous && (previous.baseUrl !== service.baseUrl || previous.protocol !== service.protocol)) {
    for (const [id,entries] of Object.entries(modelRoutes)) {
      modelRoutes[id] = entries?.map(route => route.kind === 'service' && route.serviceId === service.id
        ? { ...route, declared:undefined } : route);
    }
  }
  return { customModels:settings.customModels, modelRoutes, modelLibrary:{ ...library, services } };
}

export function connectModels(settings: ModelSettings, builtin: ModelSpec[], connection: Connection, selection: Selection[]) {
  if (!selection.length) throw new Error('请先选择或填写模型。');
  const service = 'service' in connection ? serviceConfig(connection.service) : undefined;
  const local = !!service?.local;
  if (service) settings = saveService(settings,service);
  const library = settings.modelLibrary ?? emptyLibrary();
  const customModels = [...settings.customModels];
  const routes: ModelRoutes = { ...settings.modelRoutes };
  const ids = new Map<string, string>();
  for (const choice of selection) {
    const upstream = modelName(choice.id);
    const candidates = [...builtin, ...customModels].filter(model => (model.vendor === 'local') === local);
    const existing = candidates.find(item => routes[item.id]?.some(route =>
      (route.kind === 'service' && route.serviceId === service?.id && route.modelId === upstream)
      || ('driver' in connection && route.kind === 'cli' && (route.driver ?? item.preferredCliDriver) === connection.driver
        && (route.modelId ?? item.cliModelId) === upstream)));
    let model = choice.bindTo ? candidates.find(item => item.id === choice.bindTo)
      : existing ?? candidates.find(item => (item.apiModelId === upstream ||
        'driver' in connection && item.preferredCliDriver === connection.driver && item.cliModelId === upstream)
        && (!local || item.managed));
    if (choice.bindTo && !model) throw new Error('选中的模型已被移除，请重新选择。');
    if (existing && existing !== model) throw new Error('这个来源已绑定其他模型，请先移除原绑定。');
    if (!model) {
      const family = modelFamily(upstream, service?.provider);
      const protocol: ApiProtocol = service?.protocol ?? 'openai_compatible';
      model = { id: (local ? 'local:' : 'service:') + crypto.randomUUID(), managed: true,
        vendor: local ? 'local' : 'custom', displayName: (local ? '本地 · ' : '') + upstream,
        apiModelId: upstream, cliModelId: '', preferredCliDriver: 'custom_cli', preferredApiProtocol: protocol,
        familyBadge: family, defaultThinking: 'none', description: local ? '本机推理' : family,
        localTools: local ? choice.tools ?? choice.declared?.tools ?? false : undefined };
      customModels.push(model);
    }
    if (local && !model.managed) throw new Error('请通过本地服务管理旧版本的本机模型。');
    const list = [...(Object.hasOwn(routes, model.id) ? routes[model.id] ?? [] : [])];
    const index = list.findIndex(route => 'driver' in connection
      ? route.kind === 'cli' && (route.driver ?? model.preferredCliDriver) === connection.driver
      : route.kind === 'service' && route.serviceId === service!.id && route.modelId === upstream);
    const entry: ModelRoute = 'driver' in connection ? { kind: 'cli', driver: connection.driver, modelId: upstream }
      : { kind: 'service', serviceId: service!.id, modelId: upstream, declared: capabilities(choice.declared) };
    if (index >= 0) {
      if (entry.kind === 'service' && !entry.declared && list[index].kind === 'service') entry.declared = list[index].declared;
      list[index] = entry;
    } else list.push(entry);
    routes[model.id] = list;
    ids.set(upstream, model.id);
  }
  return { ids, settings: { modelLibrary: { ...library, profiles:{ ...library.profiles } }, customModels, modelRoutes: routes } };
}

export function removeService(settings: ModelSettings, serviceId: string): ModelSettings {
  const library = settings.modelLibrary ?? emptyLibrary();
  const routes = { ...settings.modelRoutes };
  const removed = new Set<string>();
  for (const [id, entries] of Object.entries(routes)) {
    const kept = entries?.filter(entry => entry.kind !== 'service' || entry.serviceId !== serviceId);
    if (!kept || kept.length === entries?.length) continue;
    if (kept.length) routes[id] = kept;
    else {
      removed.add(id);
      delete routes[id];
    }
  }
  return { modelLibrary: { ...library, services: library.services.filter(s => s.id !== serviceId) },
    customModels: settings.customModels.filter(m => !m.managed || !removed.has(m.id)), modelRoutes: routes };
}
