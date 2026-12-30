import { testModelPriority } from './channelProbe.ts';
import { DEFAULT_CREDENTIALS } from './defaults.ts';
import { capabilities, connectModels, modelName, serviceConfig } from './modelServices.ts';
import type { Connection } from './modelServices.ts';
import type { Capabilities, ModelService, ServiceModel } from './types.ts';

type Fields = Record<string, unknown>;
function record(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}
function declared(item: Fields) {
  const result: Capabilities = {};
  const modalities = record(item.architecture).input_modalities ?? item.input_modalities ?? item.inputModalities;
  if (Array.isArray(modalities) && modalities.length) {
    const names = modalities.map(name => String(name).toLowerCase());
    result.text = names.includes('text');
    result.images = names.includes('image');
    result.video = names.includes('video');
  }
  const parameters = item.supported_parameters;
  if (Array.isArray(parameters) && parameters.length) {
    if (parameters.includes('tools')) result.tools = true;
    if (parameters.includes('structured_outputs') || parameters.includes('response_format')) result.structured = true;
  }
  const context = item.context_length ?? item.inputTokenLimit ?? item.max_input_tokens;
  if (typeof context === 'number') result.context = context;
  if (Array.isArray(item.reasoning_levels)) result.thinking = item.reasoning_levels.filter(v => typeof v === 'string');
  const price = record(item.pricing);
  const perMillion = (v: unknown) => (typeof v === 'number' || typeof v === 'string' && v.trim())
    && Number(v) >= 0 ? Number((Number(v) * 1e6).toPrecision(10)) : undefined;
  result.inputPrice = perMillion(price.prompt);
  result.outputPrice = perMillion(price.completion);
  return capabilities(result);
}

export async function discoverModels(draft: ModelService, signal: AbortSignal): Promise<ServiceModel[]> {
  const service = serviceConfig(draft);
  const deadline = AbortSignal.timeout(20_000);
  const combined = AbortSignal.any([signal, deadline]);
  const headers: Record<string,string> = { Accept: 'application/json' };
  const gemini = service.protocol === 'gemini_native';
  const anthropic = service.protocol === 'anthropic_native';
  if (gemini) headers['x-goog-api-key'] = service.apiKey;
  else if (anthropic) {
    headers['x-api-key'] = service.apiKey;
    headers['anthropic-version'] = '2023-06-01';
  } else if (service.apiKey) headers.Authorization = 'Bearer ' + service.apiKey;

  const models = new Map<string,ServiceModel>();
  const cursors = new Set<string>();
  let cursor = '';
  let bytes = 0;
  do {
    const url = new URL(service.baseUrl + '/models');
    if (cursor) url.searchParams.set(gemini ? 'pageToken' : 'after_id', cursor);
    const response = await fetch(url, { signal: combined, headers, redirect: 'manual' })
      .catch(() => { throw new Error(combined.aborted ? '已停止或请求超时。' : '连接失败，请检查地址和网络。'); });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error('模型列表请求失败 · HTTP ' + response.status + (response.status < 400 ? '，请填写最终接口地址。' : ''));
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let body = '';
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 8 * 1024 * 1024) {
        await reader.cancel();
        throw new Error('模型列表过大，请手动输入模型 ID。');
      }
      body += decoder.decode(chunk.value, { stream: true });
    }
    let data: Fields;
    try { data = record(JSON.parse(body + decoder.decode())); }
    catch { throw new Error('服务没有返回 JSON 模型列表。'); }
    const items = gemini ? data.models : data.data;
    if (!Array.isArray(items)) throw new Error('当前协议无法读取模型列表。');
    for (const row of items) {
      const item = record(row);
      const raw = gemini ? item.name : item.id;
      if (typeof raw !== 'string') continue;
      let id: string;
      try { id = modelName(gemini ? raw.replace(/^models\//, '') : raw); } catch { continue; }
      if (id === service.apiKey || models.has(id)) continue;
      models.set(id, { id, declared: declared(item) });
    }
    const next = gemini ? data.nextPageToken : anthropic && data.has_more ? data.last_id : '';
    cursor = typeof next === 'string' ? next : '';
    if (cursor && (cursors.has(cursor) || cursors.size >= 30 || cursor.length > 4096)) throw new Error('服务的模型分页异常。');
    if (cursor) cursors.add(cursor);
  } while (cursor);
  if (!models.size) throw new Error('没有发现可用模型。');
  return [...models.values()];
}

export async function probeConnection(connection: Connection, id: string, bridge: string, signal: AbortSignal,
  credentials = DEFAULT_CREDENTIALS) {
  const { settings } = connectModels({ customModels: [] }, [], connection, [{ id }]);
  const [model] = settings.customModels;
  return testModelPriority(model, settings.modelRoutes[model.id]!, credentials, bridge, signal, settings.modelLibrary);
}
