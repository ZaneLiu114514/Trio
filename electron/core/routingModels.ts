import { localBaseUrl } from './localModels.ts';
import type { GlobalCredentials, ModelRoute, ModelRoutes, ModelSpec } from './types.ts';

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
  if (model.vendor === 'local' || model.customBaseUrl || model.customApiKey || !model.cliModelId) return [{ kind: 'provider' }];
  return [{ kind: 'cli' }, { kind: 'provider' }];
}

export function configuredRoutes(model: ModelSpec, routes?: ModelRoutes): ModelRoute[] {
  if (model.vendor !== 'local' && routes && Object.hasOwn(routes, model.id)) return routes[model.id] ?? [];
  return defaultRoutes(model);
}

export function routeLabel(route: ModelRoute, priority: number) {
  return route.kind === 'cli' ? 'CLI / SDK' : route.kind === 'provider' ? '默认 API' : 'API #' + (priority + 1);
}

export type ResolvedRoute = { label: string; model: ModelSpec } & (
  | { kind: 'cli' }
  | { kind: 'api'; base: string; key?: string; deployment?: string }
);

/** The only ordering and credential resolution used by both execution and classification. */
export function resolveRoutes(model: ModelSpec, credentials?: GlobalCredentials, routes?: ModelRoutes): ResolvedRoute[] {
  if (!model.id || model.id.startsWith('local:') !== (model.vendor === 'local')) return [];
  const result: ResolvedRoute[] = [];
  const entries = configuredRoutes(model, routes);
  let apiIndex = 0;
  for (const entry of entries) {
    const label = model.vendor === 'local' ? '本机' : routeLabel(entry, apiIndex);
    if (entry.kind === 'cli') {
      if (model.cliModelId.trim()) result.push({ kind: 'cli', label, model });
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
  return result;
}

export function validModelRoutes(models: ModelSpec[], routes?: ModelRoutes): ModelRoutes {
  const result: ModelRoutes = Object.create(null);
  for (const model of models) {
    if (!routes || !Object.hasOwn(routes, model.id) || model.vendor === 'local') continue;
    const entries = routes[model.id];
    if (!Array.isArray(entries) || !entries.length) throw new Error(model.displayName + ' 至少需要一个通道。');
    const seen = new Set<string>();
    result[model.id] = entries.map((entry, index): ModelRoute => {
      const invalid = new Error(model.displayName + ' 第 ' + (index + 1) + ' 项无效，请检查协议、独立密钥和服务地址。');
      if (entry?.kind === 'cli' || entry?.kind === 'provider') {
        if (seen.has(entry.kind) || (entry.kind === 'cli' && !model.cliModelId.trim())) throw invalid;
        seen.add(entry.kind);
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

export function availableRouters(models: ModelSpec[], credentials: GlobalCredentials, routes?: ModelRoutes) {
  const counts = new Map<string, number>();
  for (const model of models) counts.set(model.id, (counts.get(model.id) ?? 0) + 1);
  return models.filter(model => counts.get(model.id) === 1 && resolveRoutes(model, credentials, routes)
    .some(route => route.kind === 'api' || model.preferredCliDriver !== 'custom_cli'));
}
