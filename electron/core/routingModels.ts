import { localBaseUrl } from './localModels.ts';
import type { GlobalCredentials, ModelSpec } from './types.ts';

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

export function availableRouters(models: ModelSpec[], credentials: GlobalCredentials) {
  const counts = new Map<string, number>();
  for (const model of models) counts.set(model.id, (counts.get(model.id) ?? 0) + 1);
  return models.filter(model => counts.get(model.id) === 1 && routingEndpoint(model, credentials));
}
