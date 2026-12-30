import type { ModelRoute } from './types.ts';

export interface ModelProbe {
  modelId: string;
  routes: ModelRoute[];
  library?: import('./types.ts').ModelLibrary;
}

export const CHANNEL_GROUPS = [
  { name: 'OpenAI', api: 'openai', cli: 'codex', launcher: 'Codex', model: 'astra' },
  { name: 'Claude', api: 'anthropic', cli: 'claude', launcher: 'Claude Code', model: 'claude-opus-5-5' },
  { name: 'Gemini', api: 'gemini', cli: 'antigravity', launcher: 'Antigravity', model: 'carbon' },
  { name: 'DeepSeek', api: 'deepseek', cli: 'dsh', launcher: 'dsh', model: 'deepseek' },
] as const;

export type ChannelId = typeof CHANNEL_GROUPS[number]['api' | 'cli'];
export const CHANNEL_TEST_CONCURRENCY = 3;

export interface ChannelTestResult {
  status: 'passed' | 'failed' | 'skipped' | 'cancelled';
  elapsedMs: number;
  message: string;
}
