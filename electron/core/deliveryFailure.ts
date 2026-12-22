import type { ApiProtocol, RoleSlotId } from './types.ts';

export type FailureAction = 'pause' | 'retry' | 'auto';
export type FailurePolicy = 'ask' | FailureAction;

export interface DeliveryFailure {
  id: string;
  model: string;
  slot: RoleSlotId;
  reason: string;
  automatic: 'retry' | 'fallback' | 'pause' | 'diagnose';
  fallback?: string;
  repeated: boolean;
  irreversible: boolean;
  canRemember: boolean;
}

export type FailureHandler = (failure: Omit<DeliveryFailure, 'id' | 'canRemember'>) => Promise<FailureAction>;

export function isFailureAction(value: unknown): value is FailureAction {
  return value === 'pause' || value === 'retry' || value === 'auto';
}

export class SopDiagnosisRequested extends Error {}

// JSON-compatible services may omit the reason. Explicit failure and
// incomplete markers must survive later chunks, usage frames and [DONE].
export function providerStop(protocol: ApiProtocol, reason: unknown) {
  if (reason == null || reason === '') return 'missing';
  if (protocol === 'gemini_native') {
    if (reason === 'STOP') return 'text';
    if (reason === 'MAX_TOKENS') return 'truncated';
  } else if (protocol === 'anthropic_native') {
    if (reason === 'end_turn' || reason === 'stop_sequence') return 'text';
    if (reason === 'max_tokens') return 'truncated';
    if (reason === 'tool_use') return 'tools';
  } else {
    if (reason === 'stop') return 'text';
    if (reason === 'length') return 'truncated';
    if (reason === 'tool_calls') return 'tools';
  }
  return 'invalid';
}

export function providerCompletion(protocol: ApiProtocol) {
  let truncated = false;
  let invalid = false;
  let requestedTools = false;
  return {
    observe(reason: unknown, blocked?: unknown) {
      const state = providerStop(protocol, reason);
      truncated ||= state === 'truncated';
      requestedTools ||= state === 'tools';
      invalid ||= !!blocked || state === 'invalid';
    },
    finish(hasTools: boolean) {
      if (invalid || (requestedTools && !hasTools && !truncated))
        throw new Error('未收到完整结果，模型拒绝回复或返回异常结束标记。');
      return { truncated };
    },
  };
}

export function classifyFailure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (/图片附件|拒绝了带图请求/.test(message))
    return { reason: '图片未能送达，请检查附件并选择支持图片的通道', kind: 'configuration' };
  if (/输出被截断/.test(message)) return { reason: '输出达到长度上限，结果已截断', kind: 'incomplete' };
  if (/空回复|没有有效交付|empty (choices|content|candidate)|未收到完整结果|缺少有效结构/.test(message)) {
    return { reason: '未收到完整有效的模型输出', kind: 'incomplete' };
  }
  if (/\b40[13]\b|unauthorized|authentication|invalid.api.key|未登录|请.*登录|密钥无效/i.test(message)) {
    return { reason: '认证或权限异常，请检查凭据与登录状态', kind: 'configuration' };
  }
  if (/\b429\b|quota|exhausted|rate[\s_-]?limit|限流|额度/i.test(message)) {
    return { reason: '通道限流或额度不足', kind: 'quota' };
  }
  if (/\b(408|5\d\d)\b|timeout|timed?\s*out|overloaded|fetch failed|ECONN|ETIMEDOUT|网络|超时/i.test(message)) {
    return { reason: '连接超时或服务暂时不可用', kind: 'transient' };
  }
  if (/未找到|未在系统|找不到|ENOENT|请在.*设置/.test(message)) return { reason: '通道未配置或程序不可用', kind: 'configuration' };
  return { reason: '模型调用中断，未能确认交付', kind: 'other' };
}
