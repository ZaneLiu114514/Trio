import { localBaseUrl } from './localModels.ts';
import type { GlobalCredentials, ModelLibrary, ModelRoute, ModelRoutes, ModelSpec } from './types.ts';
import { capabilities, clients, modelName, serviceConfig } from './modelServices.ts';

export function routingEndpoint(model: ModelSpec, credentials?: GlobalCredentials) {
  if (!model.apiModelId?.trim() || !model.id || model.id.startsWith('local:') !== (model.vendor === 'local')) return;
  const ownKey = model.customApiKey?.trim();
  try {
    if (model.vendor === 'local') {
      if (model.preferredApiProtocol !== 'openai_compatible') return;
      return { base: localBaseUrl(model.customBaseUrl ?? ''), key: ownKey };
    }
    const protocol = model.preferredApiProtocol;
    if (!['gemini_native', 'anthropic_native', 'openai_compatible'].includes(protocol)) return;
    const provider = protocol === 'gemini_native' ? 'gemini' : protocol === 'anthropic_native' ? 'anthropic'
      : model.vendor === 'deepseek' || model.vendor === 'anthropic' ? model.vendor : 'openai';
    const defaults = {
      openai: 'https://api.openai.com/v1', deepseek: 'https://api.deepseek.com/v1',
      anthropic: 'https://api.anthropic.com/v1', gemini: 'https://generativelanguage.googleapis.com/v1beta',
    };
    const configured = credentials?.[`${provider}BaseUrl`]?.trim() || defaults[provider];
    const url = new URL(model.customBaseUrl?.trim() || configured);
    if (url.username || url.password || url.search || url.hash) return;
    if (url.protocol !== 'https:') localBaseUrl(url.href);
    const key = ownKey || (url.origin === new URL(configured).origin && credentials?.[`${provider}ApiKey`]?.trim());
    if (!key) return;
    return { base: url.href.replace(/\/+$/, ''), key };
  } catch {
    return;
  }
}

export function defaultRoutes(model: ModelSpec): ModelRoute[] {
  if (model.managed) return [];
  if (model.vendor === 'local' || model.customBaseUrl || model.customApiKey || !model.cliModelId) return [{ kind: 'provider' }];
  return [{ kind: 'cli' }, { kind: 'provider' }];
}

export function configuredRoutes(model: ModelSpec, routes?: ModelRoutes): ModelRoute[] {
  if ((model.managed || model.vendor !== 'local') && routes && Object.hasOwn(routes, model.id)) return routes[model.id] ?? [];
  return defaultRoutes(model);
}

export function routeLabel(route: ModelRoute, priority: number, library?: ModelLibrary) {
  if (route.kind === 'service') return library?.services.find(s => s.id === route.serviceId)?.name ?? '服务已移除';
  if (route.kind === 'cli' && route.driver) return clients[route.driver];
  return route.kind === 'cli' ? 'CLI / SDK' : route.kind === 'provider' ? '默认 API' : 'API #' + (priority + 1);
}

export type ResolvedRoute = { label: string; model: ModelSpec } & (
  | { kind: 'cli' }
  | { kind: 'api'; base: string; key?: string; deployment?: string }
);

/** The only ordering and credential resolution used by both execution and classification. */
export function resolveRoutes(model: ModelSpec, credentials?: GlobalCredentials, routes?: ModelRoutes, library?: ModelLibrary): ResolvedRoute[] {
  if (!model.id || model.id.startsWith('local:') !== (model.vendor === 'local')) return [];
  const result: ResolvedRoute[] = [];
  const entries = configuredRoutes(model, routes);
  let apiIndex = 0;
  for (const entry of entries) {
    const label = model.vendor === 'local' && !model.managed ? '本机' : routeLabel(entry, apiIndex, library);
    if (entry.kind === 'service') {
      const raw = library?.services.find(s => s.id === entry.serviceId);
      if (!raw || !!raw.local !== (model.vendor === 'local')) continue;
      try {
        const service = serviceConfig(raw);
        const deployment = modelName(entry.modelId);
        const target = { ...model, apiModelId: deployment, preferredApiProtocol: service.protocol };
        result.push({ kind: 'api', label, model: target, deployment, base: service.baseUrl, key: service.apiKey || undefined });
      } catch { /* Incomplete settings must never inherit provider credentials. */ }
      continue;
    }
    if (model.managed && (model.vendor === 'local' || entry.kind === 'provider')) continue;
    if (entry.kind === 'cli') {
      const target = entry.driver ? { ...model, preferredCliDriver: entry.driver, cliModelId: entry.modelId ?? '' } : model;
      if (target.cliModelId.trim()) result.push({ kind: 'cli', label, model: target });
      continue;
    }
    let target = model;
    if (entry.kind === 'api') {
      apiIndex++;
      if (!entry.baseUrl.trim() || !entry.apiKey.trim()) continue;
      target = { ...model, preferredApiProtocol: entry.protocol, apiModelId: entry.modelId?.trim() || model.apiModelId,
        customBaseUrl: entry.baseUrl.trim(), customApiKey: entry.apiKey.trim() };
    }
    const endpoint = routingEndpoint(target, credentials);
    if (endpoint) result.push({ kind: 'api', label, model: target, deployment: entry.kind === 'api' ? entry.modelId?.trim() : undefined, ...endpoint });
  }
  return library?.profiles[model.id]?.failover === false ? result.slice(0, 1) : result;
}

export function validModelRoutes(models: ModelSpec[], routes?: ModelRoutes, library?: ModelLibrary): ModelRoutes {
  const result: ModelRoutes = Object.create(null);
  for (const model of models) {
    if (!routes || !Object.hasOwn(routes, model.id)) {
      if (model.managed) throw new Error('请为 ' + model.displayName + ' 添加来源。');
      continue;
    }
    if (model.vendor === 'local' && !model.managed) continue;
    const entries = routes[model.id];
    if (!Array.isArray(entries) || !entries.length) throw new Error(model.displayName + ' 至少需要一个通道。');
    const seen = new Set<string>();
    result[model.id] = entries.map((entry, index): ModelRoute => {
      const invalid = new Error(model.displayName + ' 第 ' + (index + 1) + ' 项无效，请检查协议、独立密钥和服务地址。');
      if (entry?.kind === 'service') {
        const service = library?.services.find(s => s.id === entry.serviceId);
        const modelId = modelName(entry.modelId);
        const key = entry.serviceId + ':' + modelId;
        if (!service || !!service.local !== (model.vendor === 'local') || seen.has(key)) throw invalid;
        seen.add(key);
        return { kind: 'service', serviceId: service.id, modelId, declared: capabilities(entry.declared) };
      }
      if (model.vendor === 'local') throw invalid;
      if (entry?.kind === 'cli' || entry?.kind === 'provider') {
        const key = entry.kind === 'cli' ? entry.driver ?? model.preferredCliDriver : 'provider';
        if (seen.has(key) || (entry.kind === 'provider' && model.managed)) throw invalid;
        seen.add(key);
        if (entry.kind === 'cli' && entry.driver) {
          if (!Object.hasOwn(clients, entry.driver) || entry.driver === 'custom_cli') throw invalid;
          return { kind: 'cli', driver: entry.driver, modelId: modelName(entry.modelId ?? '') };
        }
        if (entry.kind === 'cli' && !model.cliModelId.trim()) throw invalid;
        return { kind: entry.kind };
      }
      if (entry?.kind !== 'api' || typeof entry.apiKey !== 'string' || typeof entry.baseUrl !== 'string'
        || (entry.modelId != null && typeof entry.modelId !== 'string')
        || /[\r\n\0]/.test(entry.apiKey + entry.baseUrl + (entry.modelId || ''))
        || !resolveRoutes(model, undefined, { [model.id]: [entry] }).length) throw invalid;
      return { kind: 'api', protocol: entry.protocol, baseUrl: entry.baseUrl.trim(), apiKey: entry.apiKey.trim(),
        modelId: entry.modelId?.trim() || undefined };
    });
  }
  return result;
}

export function availableRouters(models: ModelSpec[], credentials: GlobalCredentials, routes?: ModelRoutes, library?: ModelLibrary) {
  const counts = new Map<string, number>();
  for (const model of models) counts.set(model.id, (counts.get(model.id) ?? 0) + 1);
  return models.filter(model => counts.get(model.id) === 1 && resolveRoutes(model, credentials, routes, library)
    .some(route => route.kind === 'api' || route.model.preferredCliDriver !== 'custom_cli'));
}
