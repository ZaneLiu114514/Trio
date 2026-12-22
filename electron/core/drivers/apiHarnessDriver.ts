import { classifyFailure, providerCompletion } from '../deliveryFailure.ts';
import { tokenCount, UsageTracker } from './usage.ts';
import { loadNodeTools, callNodeTool } from './nodeTools.ts';
import type { ApiProtocol, ModelSpec } from '../types.ts';
import type { DriverInvokeContext, DriverInvokeResult } from './codexCliDriver.ts';
import { localBaseUrl } from '../localModels.ts';
import {
  executeSandboxTool,
  getToolDeclarations,
  type SandboxPermissionPolicy,
} from './sandboxTools.ts';

const MAX_TOOL_TURNS = 24;

// Streaming providers may send cumulative usage several times within one request.
// Keep the latest snapshot, including when the stream closes before its terminal event.
class ApiUsage extends UsageTracker {
  pending?: Parameters<UsageTracker['record']>[0];

  commitReport() {
    if (!this.pending) return false;
    this.record(this.pending, 'reported');
    this.pending = undefined;
    return true;
  }
}

async function requestModel(ctx: DriverInvokeContext, endpoint: string, options: RequestInit) {
  ctx.signal?.throwIfAborted();
  ctx.confirmNodeAccess?.();
  if (!ctx.connectivityTest) {
    ctx.beforeRequest?.();
    const timeout = AbortSignal.timeout(180_000);
    return fetch(endpoint, { ...options, redirect: 'error',
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout });
  }
  const response = await fetch(endpoint, { ...options, redirect: 'manual' });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }
  return response;
}

interface OpenAiMessage {
  role?: string;
  content?: string | null;
  refusal?: string | null;
  reasoning_content?: string;
  reasoning?: string;
  tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
}

interface OpenAiResponse {
  choices?: Array<{
    finish_reason?: string;
    message?: OpenAiMessage;
    delta?: Omit<OpenAiMessage, 'tool_calls'> & {
      tool_calls?: Array<{ index: number; id?: string; type?: string; function?: { name?: string; arguments?: string } }>;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    prompt_cache_hit_tokens?: number;
    completion_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number };
    total_tokens?: number;
  };
  error?: { message?: string };
}

interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: { name: string; args: Record<string, unknown> };
}
interface GeminiResponse {
  promptFeedback?: { blockReason?: string };
  candidates?: Array<{ content?: { role?: string; parts?: GeminiPart[] }; finishReason?: string }>;
  usageMetadata?: {
    promptTokenCount?: number;
    cachedContentTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    totalTokenCount?: number;
  };
  error?: { message?: string };
}

async function* readProviderResponse<T>(resp: Response, terminal: (data: T) => boolean, allowDone = false): AsyncGenerator<T> {
  if (!resp.headers.get('content-type')?.includes('text/event-stream') || !resp.body) {
    yield await resp.json() as T;
    return;
  }
  // Process complete SSE events even when bytes or blank-line delimiters straddle chunks.
  let pending = '';
  let complete = false;
  const reader = resp.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      pending += done ? '\n\n' : value;
      let match = /\r?\n\r?\n/.exec(pending);
      while (match) {
        const data = pending.slice(0, match.index).split(/\r?\n/)
          .filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
        pending = pending.slice(match.index + match[0].length);
        if (data === '[DONE]') {
          if (allowDone || complete) return;
          throw new Error('未收到完整结果，模型响应流缺少结束标记。');
        }
        if (data) {
          let event: T;
          try { event = JSON.parse(data) as T; }
          catch { throw new Error('未收到完整结果，模型响应流包含无效数据。'); }
          complete ||= terminal(event);
          yield event;
        }
        match = /\r?\n\r?\n/.exec(pending);
      }
      if (done) {
        if (!complete) throw new Error('未收到完整结果，模型响应流提前结束。');
        return;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function toolArguments(name: unknown, args: unknown, id?: unknown): Record<string, unknown> {
  if (typeof name !== 'string' || !name.trim() || (id !== undefined && (typeof id !== 'string' || !id.trim())) ||
      !args || typeof args !== 'object' || Array.isArray(args))
    throw new Error('未收到完整结果，工具名称、标识或参数无效。');
  return args as Record<string, unknown>;
}

function parseToolArguments(value: string): unknown {
  try { return JSON.parse(value); }
  catch { throw new Error('未收到完整结果，工具参数不是有效 JSON。'); }
}

function observeText(ctx: DriverInvokeContext, usage: UsageTracker | undefined, text?: string | null, thought = false): void {
  if (!text) return;
  usage?.text(text, thought);
  if (thought) ctx.onThought?.(text);
  else ctx.onDelta?.(text);
}

async function collectOpenAi(resp: Response, ctx: DriverInvokeContext, usage: ApiUsage) {
  const streamedUsage = resp.headers.get('content-type')?.includes('text/event-stream') ? usage : undefined;
  let msg: OpenAiMessage | undefined;
  const completion = providerCompletion('openai_compatible');
  const calls = new Map<number, NonNullable<OpenAiMessage['tool_calls']>[number]>();
  for await (const data of readProviderResponse<OpenAiResponse>(resp,
    event => !!event.choices?.[0]?.finish_reason, true)) {
    if (data.error) throw new Error(classifyFailure(data.error.message).reason);
    const reported = data.usage;
    if (reported) usage.pending = {
      inputTokens: tokenCount(reported.prompt_tokens),
      cachedInputTokens: tokenCount(reported.prompt_tokens_details?.cached_tokens ?? reported.prompt_cache_hit_tokens),
      outputTokens: tokenCount(reported.completion_tokens),
      reasoningTokens: tokenCount(reported.completion_tokens_details?.reasoning_tokens),
      totalTokens: tokenCount(reported.total_tokens),
    };
    const choice = data.choices?.[0];
    completion.observe(choice?.finish_reason, choice?.message?.refusal || choice?.delta?.refusal);
    if (choice?.message) {
      msg = choice.message;
      observeText(ctx, streamedUsage, msg.reasoning_content ?? msg.reasoning, true);
      observeText(ctx, streamedUsage, msg.content);
    }
    const delta = choice?.delta;
    if (!delta) continue;
    msg ??= { role: 'assistant', content: '', reasoning_content: '' };
    const reasoning = delta.reasoning_content ?? delta.reasoning;
    if (reasoning) msg.reasoning_content = (msg.reasoning_content ?? '') + reasoning;
    if (delta.content) msg.content = (msg.content ?? '') + delta.content;
    observeText(ctx, streamedUsage, reasoning, true);
    observeText(ctx, streamedUsage, delta.content);
    for (const part of delta.tool_calls ?? []) {
      const call = calls.get(part.index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
      if (part.id) call.id += part.id;
      if (part.type) call.type = part.type;
      call.function.name += part.function?.name ?? '';
      call.function.arguments += part.function?.arguments ?? '';
      calls.set(part.index, call);
    }
  }
  const { truncated } = completion.finish(!!calls.size || !!msg?.tool_calls?.length);
  if (!msg && truncated) throw new Error('模型输出被截断');
  if (!msg) throw new Error('API returned empty choices.');
  if (calls.size) msg.tool_calls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
  // OpenAI response messages need not carry thought text in subsequent tool turns.
  if (!msg.reasoning_content) delete msg.reasoning_content;
  return { msg, truncated };
}

async function collectGemini(resp: Response, ctx: DriverInvokeContext, usage: ApiUsage) {
  const streamedUsage = resp.headers.get('content-type')?.includes('text/event-stream') ? usage : undefined;
  const completion = providerCompletion('gemini_native');
  const parts: GeminiPart[] = [];
  for await (const data of readProviderResponse<GeminiResponse>(resp, event => !!event.candidates?.[0]?.finishReason)) {
    if (data.error) throw new Error(classifyFailure(data.error.message).reason);
    const reported = data.usageMetadata;
    if (reported) {
      const inputTokens = tokenCount(reported.promptTokenCount);
      const outputTokens = tokenCount(reported.candidatesTokenCount);
      const reasoningTokens = tokenCount(reported.thoughtsTokenCount);
      usage.pending = {
        inputTokens, outputTokens, reasoningTokens,
        cachedInputTokens: tokenCount(reported.cachedContentTokenCount),
        totalTokens: tokenCount(reported.totalTokenCount) || inputTokens + outputTokens + reasoningTokens,
      };
    }
    completion.observe(data.candidates?.[0]?.finishReason, data.promptFeedback?.blockReason);
    for (const part of data.candidates?.[0]?.content?.parts ?? []) {
      parts.push(part);
      observeText(ctx, streamedUsage, part.text, part.thought);
    }
  }
  const { truncated } = completion.finish(parts.some(part => part.functionCall));
  if (!parts.length && !truncated) throw new Error('Gemini API returned empty candidate parts.');
  return { parts, truncated };
}

async function dispatchHarnessTool(
  ctx: DriverInvokeContext,
  policy: SandboxPermissionPolicy,
  toolName: string,
  parsedArgs: Record<string, unknown>,
): Promise<{ result: string; isError?: boolean }> {
  if (ctx.connectivityTest) throw new Error('Unexpected probe tool call');
  ctx.signal?.throwIfAborted();
  ctx.confirmNodeAccess?.();
  if (toolName.startsWith('mcp__') || toolName.startsWith('trio_skill_')) return callNodeTool(ctx, toolName, parsedArgs);
  const execResult = await executeSandboxTool(
    ctx.cwd,
    policy,
    toolName,
    parsedArgs,
    ctx.extraEnv,
  );
  return { result: execResult.result, isError: execResult.isError };
}

function parseImageDataUrl(
  dataUrl: string,
  fallbackMime = 'image/png',
): { mimeType: string; data: string } | null {
  if (!dataUrl) return null;
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/s);
  if (!match) return null;
  return {
    mimeType: match[1] || fallbackMime,
    data: match[2],
  };
}

export async function runApiHarnessDriver(
  ctx: DriverInvokeContext,
  protocol: ApiProtocol,
  vendor?: ModelSpec['vendor'],
): Promise<DriverInvokeResult> {
  // The declaration list belongs to this one model call, including its tool turns.
  if (ctx.attachments?.some(image => !parseImageDataUrl(image?.dataUrl, image?.mimeType)))
    throw new Error('图片附件格式无效，请重新选择图片。');
  ctx = { ...ctx, declaredMcpTools: undefined };
  const policy: SandboxPermissionPolicy = {
    writable: ctx.writable,
    invokeDeepseekTool: ctx.invokeDeepseekTool,
    workflowToolDelegates: ctx.workflowToolDelegates,
    workflowToolDescriptions: ctx.workflowToolDescriptions,
    allowShellCommands: ctx.allowShellCommands,
    allowedWritePrefixes: ctx.allowedWritePrefixes,
    blockedWritePrefixes: ctx.blockedWritePrefixes,
    extraEnv: ctx.extraEnv,
    notificationSettings: ctx.notificationSettings,
  };

  const usage = new ApiUsage();
  try {
    if (protocol === 'anthropic_native') return await runAnthropicNativeLoop(ctx, policy, usage);
    if (protocol === 'gemini_native') return await runGeminiNativeLoop(ctx, policy, usage);
    return await runOpenAiCompatibleLoop(ctx, policy, usage, vendor);
  } catch (error) {
    usage.commitReport();
    const partial = usage.finish();
    if (partial.totalTokens) ctx.onPartialUsage?.(partial);
    throw error;
  }
}

interface AnthropicUsage {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  output_tokens?: number;
}

interface AnthropicBlock {
  type: string;
  text?: string;
  thinking?: string;
  signature?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
}

interface AnthropicResponse {
  type: string;
  content?: AnthropicBlock[];
  usage?: AnthropicUsage;
  message?: { content?: AnthropicBlock[]; usage?: AnthropicUsage; stop_reason?: string };
  error?: { type?: string; message?: string };
  index?: number;
  content_block?: AnthropicBlock;
  stop_reason?: string;
  delta?: { text?: string; thinking?: string; signature?: string; partial_json?: string; stop_reason?: string };
}

async function collectAnthropic(resp: Response, ctx: DriverInvokeContext, usage: ApiUsage) {
  const blocks = new Map<number, AnthropicBlock>();
  const partialInputs = new Map<number, string>();
  let reported: AnthropicUsage | undefined;
  const completion = providerCompletion('anthropic_native');
  const startBlock = (index: number, block: AnthropicBlock) => {
    blocks.set(index, { ...block });
    observeText(ctx, usage, block.text);
    observeText(ctx, usage, block.thinking, true);
  };
  for await (const data of readProviderResponse<AnthropicResponse>(resp,
    event => event.type === 'message_stop' || !!(event.delta?.stop_reason ?? event.stop_reason))) {
    if (data.error) {
      throw new Error(classifyFailure([data.error.type, data.error.message].join(' ')).reason);
    }
    const metrics = data.message?.usage ?? data.usage;
    completion.observe(data.stop_reason);
    completion.observe(data.delta?.stop_reason);
    completion.observe(data.message?.stop_reason);
    if (metrics) {
      reported = { ...reported, ...metrics };
      const cached = tokenCount(reported.cache_read_input_tokens);
      usage.pending = {
        inputTokens: tokenCount(reported.input_tokens) + tokenCount(reported.cache_creation_input_tokens) + cached,
        cachedInputTokens: cached,
        outputTokens: tokenCount(reported.output_tokens),
        reasoningTokens: 0,
      };
    }
    (data.message?.content ?? data.content)?.forEach((block, index) => startBlock(index, block));
    const index = data.index;
    if (index === undefined) continue;
    if (data.type === 'content_block_start' && data.content_block) {
      startBlock(index, data.content_block);
    }
    if (data.type !== 'content_block_delta' || !data.delta) continue;
    const block = blocks.get(index);
    if (!block) throw new Error('Anthropic stream supplied a delta without a content block.');
    const { text, thinking, signature, partial_json } = data.delta;
    if (text !== undefined) block.text = (block.text ?? '') + text;
    if (thinking !== undefined) block.thinking = (block.thinking ?? '') + thinking;
    if (signature !== undefined) block.signature = (block.signature ?? '') + signature;
    if (partial_json !== undefined) partialInputs.set(index, (partialInputs.get(index) ?? '') + partial_json);
    observeText(ctx, usage, text);
    observeText(ctx, usage, thinking, true);
  }
  const { truncated } = completion.finish([...blocks.values()].some(block => block.type === 'tool_use'));
  if (!blocks.size && !truncated) throw new Error('Anthropic API returned empty content.');
  const content = [...blocks.entries()].sort(([a], [b]) => a - b).map(([index, block]) => {
    const input = partialInputs.get(index);
    if (input !== undefined && !truncated) block.input = toolArguments(block.name, parseToolArguments(input), block.id);
    return block;
  });
  return { content, truncated };
}

async function runAnthropicNativeLoop(
  ctx: DriverInvokeContext,
  policy: SandboxPermissionPolicy,
  usage: ApiUsage,
): Promise<DriverInvokeResult> {
  const apiKey = ctx.customApiKey?.trim() || ctx.credentials.anthropicApiKey.trim()
    || ctx.credentials.openaiApiKey.trim();
  if (!apiKey) throw new Error('请在「设置」中填写 Anthropic Claude API Key。');
  const baseUrl = (ctx.customBaseUrl?.trim() || ctx.credentials.anthropicBaseUrl.trim()
    || 'https://api.anthropic.com/v1').replace(/\/+$/, '').replace(/\/v1$/, '');
  const endpoint = baseUrl + '/v1/messages';
  const tools = [...getToolDeclarations(policy), ...await loadNodeTools(ctx)].map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.parameters,
  }));
  const toolNames = new Set(tools.map((tool) => tool.name));
  const images = (ctx.attachments ?? []).flatMap((image) => {
    const decoded = parseImageDataUrl(image.dataUrl, image.mimeType);
    return decoded ? [{
      type: 'image',
      source: { type: 'base64', media_type: decoded.mimeType, data: decoded.data },
    }] : [];
  });
  const messages: Array<{ role: 'assistant' | 'user'; content: unknown }> = [
    { role: 'user', content: [{ type: 'text', text: ctx.userPrompt }, ...images] },
  ];
  const effort = ctx.thinkingLevel === 'ultra' ? 'max'
    : ctx.thinkingLevel === 'minimal' ? 'low' : ctx.thinkingLevel;
  let thinking: object = /^claude-(?:opus|sonnet)-5-5(?:$|-)/.test(ctx.modelId) &&
    ['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)
    ? { thinking: { type: 'adaptive' }, output_config: { effort } }
    : {};
  for (let turn = 0; turn < MAX_TOOL_TURNS; turn++) {
    const request = (options: object) => requestModel(ctx, endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        Authorization: 'Bearer ' + apiKey,
      },
      body: JSON.stringify({
        model: ctx.modelId, system: ctx.systemPrompt, max_tokens: ctx.connectivityTest ? 256 : 16_384,
        messages, tools: ctx.connectivityTest ? undefined : tools, stream: true, ...options,
      }),
      signal: ctx.signal,
    });
    let resp = await request(thinking);
    if (resp.status === 400 && 'thinking' in thinking) {
      await resp.body?.cancel();
      thinking = {};
      resp = await request(thinking);
    }
    if (!resp.ok) {
      await resp.body?.cancel();
      throw new Error('Anthropic Messages API HTTP ' + resp.status);
    }
    const { content, truncated } = await collectAnthropic(resp, ctx, usage);
    const finalText = content.filter((block) => block.type === 'text').map((block) => block.text ?? '').join('').trim();
    if (!usage.commitReport()) {
      usage.estimate(ctx.systemPrompt + JSON.stringify(messages), JSON.stringify(content),
        content.map((block) => block.thinking ?? '').join(''));
    }

    const calls = content.filter((block) => block.type === 'tool_use');
    if (truncated || !calls.length) return { finalText, truncated, toolTurns: turn, usage: usage.finish() };
    messages.push({ role: 'assistant', content });
    const results = [];
    const checked = calls.map(call => {
      if (!call.name || !call.id) throw new Error('未收到完整结果，工具名称或标识无效。');
      return { name: call.name, id: call.id, args: toolArguments(call.name, call.input, call.id) };
    });
    for (const call of checked) {
      ctx.signal?.throwIfAborted();
      const args = call.args;
      ctx.onToolCall?.(call.name, JSON.stringify(args));
      const result = toolNames.has(call.name)
        ? await dispatchHarnessTool(ctx, policy, call.name, args)
        : { result: 'Tool is unavailable in this session.', isError: true };
      results.push({ type: 'tool_result', tool_use_id: call.id, content: result.result, is_error: Boolean(result.isError) });
    }
    messages.push({ role: 'user', content: results });
  }

  throw new Error('Anthropic API 工具回合数超过上限 (' + MAX_TOOL_TURNS + ')。');
}

async function runOpenAiCompatibleLoop(
  ctx: DriverInvokeContext,
  policy: SandboxPermissionPolicy,
  usage: ApiUsage,
  vendor?: ModelSpec['vendor'],
): Promise<DriverInvokeResult> {
  const isDeepSeek = vendor === 'deepseek' || ctx.modelId.toLowerCase().startsWith('deepseek');
  const local = vendor === 'local';
  const apiKey = local ? ctx.customApiKey?.trim() :
    ctx.customApiKey?.trim() ||
    (isDeepSeek ? ctx.credentials.deepseekApiKey.trim()
      : vendor === 'anthropic' ? ctx.credentials.anthropicApiKey.trim() || ctx.credentials.openaiApiKey.trim()
      : ctx.credentials.openaiApiKey.trim());

  if (!apiKey && !local) {
    throw new Error(
      isDeepSeek
        ? '尚未配置 DeepSeek API Key。请在「设置」中填写 DeepSeek API Key，或在模型卡片配置独立 Key，或切换至本地 dsh CLI 通道。'
        : '尚未配置 OpenAI / 兼容中转 API Key。请在「设置」中填写 API Key，或在模型卡片配置独立 Key，或切换至 CLI/SDK 本地通道。',
    );
  }

  const baseUrl = local ? localBaseUrl(ctx.customBaseUrl ?? '') : (
    ctx.customBaseUrl?.trim() ||
    (isDeepSeek
      ? ctx.credentials.deepseekBaseUrl || 'https://api.deepseek.com/v1'
      : vendor === 'anthropic' ? ctx.credentials.anthropicBaseUrl || 'https://api.anthropic.com/v1'
      : ctx.credentials.openaiBaseUrl || 'https://api.openai.com/v1')
  ).replace(/\/+$/, '');
  const endpoint = `${baseUrl}/chat/completions`;
  const mcpDecls = local && ctx.localTools === false ? [] : await loadNodeTools(ctx);
  const toolDecls = [...getToolDeclarations(policy), ...mcpDecls];

  const validImages = (ctx.attachments || []).filter((img) => Boolean(img?.dataUrl));
  const initialUserContent: unknown =
    validImages.length > 0
      ? [
          { type: 'text', text: ctx.userPrompt },
          ...validImages.map((img) => ({
            type: 'image_url',
            image_url: { url: img.dataUrl },
          })),
        ]
      : ctx.userPrompt;

  const messages: Array<Record<string, unknown>> = [
    { role: 'system', content: ctx.systemPrompt },
    { role: 'user', content: initialUserContent },
  ];

  const tools = toolDecls.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));

  const trimmedThinking = (ctx.thinkingLevel || '').trim();

  for (let step = 0; step < MAX_TOOL_TURNS; step++) {
    const body: Record<string, unknown> = {
      model: ctx.modelId,
      messages,
      tools,
      tool_choice: 'auto',
      stream: true,
      stream_options: { include_usage: true },
    };

    // Pass reasoning_effort directly (honoring xhigh / max / ultra / custom tiers); 400 fallback below strips it if unsupported
    if (ctx.connectivityTest || (local && ctx.localTools === false)) {
      delete body.tools;
      delete body.tool_choice;
    }
    if (ctx.connectivityTest) body[isDeepSeek ? 'max_tokens' : 'max_completion_tokens'] = 256;
    if (!local && trimmedThinking && trimmedThinking.toLowerCase() !== 'none') {
      body.reasoning_effort = trimmedThinking;
    }

    const request = () => requestModel(ctx, endpoint, {
      method: 'POST',
      redirect: local ? 'error' : 'follow',
      headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: 'Bearer ' + apiKey } : {}) },
      body: JSON.stringify(body),
      signal: ctx.signal,
    });
    let resp = await request();
    if (resp.status === 400 || resp.status === 422) {
      await resp.body?.cancel();
      delete body.stream_options;
      resp = await request();
    }
    if (resp.status === 400 && body.reasoning_effort) {
      await resp.body?.cancel();
      delete body.reasoning_effort;
      resp = await request();
    }
    // Some compatible gateways support only buffered JSON responses.
    if ([400, 404, 405, 415, 422, 501].includes(resp.status)) {
      await resp.body?.cancel();
      delete body.stream_options;
      body.stream = false;
      resp = await request();
    }
    if (!resp.ok) {
      await resp.body?.cancel();
      if (validImages.length && [400, 415, 422].includes(resp.status))
        throw new Error('通道拒绝了带图请求，请检查图片格式或切换到支持图片的通道。HTTP ' + resp.status);
      throw new Error('OpenAI Compatible API HTTP ' + resp.status);
    }

    const { msg, truncated } = await collectOpenAi(resp, ctx, usage);
    if (!usage.commitReport()) {
      usage.estimate(JSON.stringify(messages), (msg.content || '') + JSON.stringify(msg.tool_calls ?? []),
        msg.reasoning_content ?? msg.reasoning ?? '');
    }

    messages.push(msg as Record<string, unknown>);

    if (truncated || !msg.tool_calls || msg.tool_calls.length === 0) {
      return { finalText: (msg.content || '').trim(), truncated, toolTurns: step, usage: usage.finish() };
    }

    if (local && ctx.localTools === false) throw new Error('本地模型返回了已禁用的工具调用。');
    // Validate the entire response before the first potentially state-changing call.
    const checked = msg.tool_calls.map(call => ({
      call, parsedArgs: toolArguments(call.function?.name, parseToolArguments(call.function?.arguments), call.id ?? ''),
    }));
    for (const { call, parsedArgs } of checked) {
      ctx.onToolCall?.(call.function.name, JSON.stringify(parsedArgs));
      const execResult = await dispatchHarnessTool(ctx, policy, call.function.name, parsedArgs);
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        // The compatible protocol carries tool data as text. Preserve both
        // fields even when a valid result is identical to an error message.
        content: call.function.name.startsWith('mcp__') || call.function.name.startsWith('trio_skill_')
          ? JSON.stringify({ result: execResult.result, isError: Boolean(execResult.isError) })
          : execResult.result,
      });
    }
  }

  throw new Error(`API Tool-Use Loop exceeded maximum ${MAX_TOOL_TURNS} turns.`);
}

async function runGeminiNativeLoop(
  ctx: DriverInvokeContext,
  policy: SandboxPermissionPolicy,
  usage: ApiUsage,
): Promise<DriverInvokeResult> {
  const apiKey = ctx.customApiKey?.trim() || ctx.credentials.geminiApiKey.trim();
  if (!apiKey) {
    throw new Error(
      '尚未配置 Google Gemini API Key。请在「设置」中填写 Gemini API Key，或在模型卡片配置独立 Key，或切换为 CLI/SDK 通道。',
    );
  }

  const baseUrl = (
    ctx.customBaseUrl?.trim() ||
    ctx.credentials.geminiBaseUrl ||
    'https://generativelanguage.googleapis.com/v1beta'
  ).replace(/\/+$/, '');
  const modelEndpoint = baseUrl + '/models/' + encodeURIComponent(ctx.modelId.replace(/^models\//, ''));

  const mcpDecls = await loadNodeTools(ctx);
  const toolDecls = [...getToolDeclarations(policy), ...mcpDecls];
  const initialGeminiParts: Array<Record<string, unknown>> = [{ text: ctx.userPrompt }];
  for (const img of ctx.attachments || []) {
    const parsed = parseImageDataUrl(img.dataUrl, img.mimeType);
    if (parsed) {
      initialGeminiParts.push({
        inlineData: {
          mimeType: parsed.mimeType,
          data: parsed.data,
        },
      });
    }
  }
  const contents: Array<Record<string, unknown>> = [
    {
      role: 'user',
      parts: initialGeminiParts,
    },
  ];

  const rawThinking = (ctx.thinkingLevel || '').trim();
  const lowerThinking = rawThinking.toLowerCase();
  let thinkingConfig: Record<string, unknown>;
  if (/^\d+$/.test(rawThinking)) {
    const budget = Number(rawThinking);
    thinkingConfig = {
      thinkingBudget: budget,
      ...(budget > 0 ? { includeThoughts: true } : {}),
    };
  } else if (lowerThinking === 'none') {
    thinkingConfig = { thinkingBudget: 0 };
  } else {
    const thinkingMap: Record<string, string> = {
      minimal: 'LOW',
      low: 'LOW',
      medium: 'MEDIUM',
      high: 'HIGH',
      xhigh: 'HIGH',
      max: 'HIGH',
      ultra: 'HIGH',
    };
    thinkingConfig = {
      thinkingLevel: thinkingMap[lowerThinking] || 'HIGH',
      includeThoughts: true,
    };
  }

  for (let step = 0; step < MAX_TOOL_TURNS; step++) {
    const body: Record<string, unknown> = {
      systemInstruction: {
        parts: [{ text: ctx.systemPrompt }],
      },
      contents,
      tools: ctx.connectivityTest ? undefined : [
        {
          functionDeclarations: toolDecls,
        },
      ],
      generationConfig: {
        thinkingConfig,
        maxOutputTokens: ctx.connectivityTest ? 256 : undefined,
      },
    };

    const request = (stream: boolean) => requestModel(ctx,
      modelEndpoint + (stream ? ':streamGenerateContent?alt=sse' : ':generateContent'),
      { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify(body), signal: ctx.signal },
    );
    let resp = await request(true);
    if (resp.status === 400) {
      await resp.body?.cancel();
      delete body.generationConfig;
      resp = await request(true);
    }
    if ([400, 404, 405, 415, 422, 501].includes(resp.status)) {
      await resp.body?.cancel();
      resp = await request(false);
    }
    if (!resp.ok) {
      await resp.body?.cancel();
      throw new Error('Gemini API HTTP ' + resp.status);
    }

    const { parts, truncated } = await collectGemini(resp, ctx, usage);
    const streamed = resp.headers.get('content-type')?.includes('text/event-stream');
    const finalText = parts.filter((part) => !part.thought && part.text)
      .map((part) => part.text).join(streamed ? '' : '\n');
    if (!usage.commitReport()) {
      usage.estimate(ctx.systemPrompt + JSON.stringify(contents), finalText,
        parts.filter((part) => part.thought).map((part) => part.text ?? '').join(''));
    }
    contents.push({ role: 'model', parts });
    const fnCalls = parts.flatMap((part) => part.functionCall ? [part.functionCall] : []);
    if (truncated || !fnCalls.length) return { finalText: finalText.trim(), truncated, toolTurns: step, usage: usage.finish() };

    const responseParts: Array<Record<string, unknown>> = [];
    const checked = fnCalls.map(fc => ({ name: fc.name, args: toolArguments(fc.name, fc.args) }));
    for (const fc of checked) {
      ctx.onToolCall?.(fc.name, JSON.stringify(fc.args));
      const execRes = await dispatchHarnessTool(ctx, policy, fc.name, fc.args);
      responseParts.push({
        functionResponse: {
          name: fc.name,
          response: {
            result: execRes.result,
            isError: Boolean(execRes.isError),
          },
        },
      });
    }

    contents.push({
      role: 'user',
      parts: responseParts,
    });
  }

  throw new Error(`Gemini Tool-Use Loop exceeded maximum ${MAX_TOOL_TURNS} turns.`);
}
