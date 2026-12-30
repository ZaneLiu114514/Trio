import { useEffect, useRef, useState } from 'react';
import { addModelValue } from './ModelAccess';
import type { ModelLibrary } from '../../electron/core/types.ts';
import type { ChannelTestResult } from '../../electron/core/channelTests.ts';
import { ChevronDown, ChevronUp, Plus, RotateCcw, Trash2 } from 'lucide-react';
import { configuredRoutes, resolveRoutes, routeLabel, validModelRoutes, routingEndpoint } from '../../electron/core/routingModels.ts';
import type { ApiProtocol, GlobalCredentials, ModelRoute, ModelRoutes, ModelSpec } from '../../electron/core/types.ts';

const input = 'mt-1 w-full min-w-0 rounded-lg border border-white/10 bg-[#101014] px-2.5 py-2 text-xs text-zinc-200 focus:border-violet-400 focus:outline-none';
const action = 'inline-flex items-center justify-center gap-1 rounded-md px-2 py-1.5 text-[11px] text-zinc-300 hover:bg-white/10 disabled:opacity-25';
const drivers = { gemini_cli: 'Gemini CLI', antigravity_sdk: 'Antigravity', codex_cli: 'Codex', claude_cli: 'Claude Code',
  custom_cli: '自定义命令', dsh_cli: 'dsh' };

export function ModelRouteSettings({ models, credentials, routes, library, onChange, onConnect, onSelect, focusId, onFailover }: {
  library?: ModelLibrary;
  focusId?: string;
  onSelect?: (id: string) => void;
  onConnect: (then: (id: string) => void) => void;
  onFailover: (id: string, checked: boolean) => void;
  models: ModelSpec[];
  credentials: GlobalCredentials;
  routes: ModelRoutes;
  onChange: (next: ModelRoutes) => void;
}) {
  const [selected, setSelected] = useState('neon');
  const select = onSelect ?? setSelected;
  const model = models.find(item => item.id === (focusId ?? selected)) ?? models[0];
  const [result, setResult] = useState<ChannelTestResult>();
  const [testing, setTesting] = useState(false);
  const current = useRef<AbortController | null>(null);
  useEffect(() => {
    setResult(undefined);
    setTesting(false);
    return () => {
      if (current.current) {
        current.current.abort();
        current.current = null;
        void window.aiHub.cancelChannelTests().catch(() => {});
      }
    };
  }, [model, credentials, routes, library]);
  if (!model) return null;
  const entries = configuredRoutes(model, routes);
  const editable = model.vendor !== 'local' || model.managed;
  const active = resolveRoutes(model, credentials, routes, library);
  const provider = routingEndpoint(model, credentials);
  const probe = async () => {
    if (current.current) {
      void window.aiHub.cancelChannelTests();
      return;
    }
    try { validModelRoutes([model], routes, library); }
    catch {
      setResult({ status: 'failed', elapsedMs: 0, message: '请先补全当前模型的 API 地址和独立密钥。' });
      return;
    }
    const controller = new AbortController();
    current.current = controller;
    setResult(undefined);
    setTesting(true);
    try {
      const reply = await window.aiHub.testChannel('model', credentials, { modelId: model.id, routes: entries, library });
      if (!controller.signal.aborted) setResult(reply);
    } catch {
      if (!controller.signal.aborted) setResult({ status: 'failed', elapsedMs: 0, message: '无法测试，请检查模型配置。' });
    } finally {
      if (current.current === controller) {
        current.current = null;
        setTesting(false);
      }
    }
  };
  const save = (list: ModelRoute[]) => onChange({ ...routes, [model.id]: list });
  const move = (index: number, delta: number) => {
    const list = [...entries];
    const [item] = list.splice(index, 1);
    list.splice(index + delta, 0, item);
    save(list);
  };
  const reset = () => {
    const next = { ...routes };
    delete next[model.id];
    onChange(next);
  };
  const add = (kind: 'provider' | 'cli') => save([...entries, { kind }]);
  return <section className="space-y-3 rounded-xl border border-white/10 bg-white/[0.02] p-3.5 text-xs text-zinc-300" aria-label="模型通道优先级">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-semibold text-zinc-100">模型通道优先级</h3>
      <select className="max-w-[65%] rounded-lg border border-white/10 bg-zinc-900 px-3 py-1.5" aria-label="配置通道的模型"
        value={model.id} onChange={event => event.target.value === addModelValue ? onConnect(select) : select(event.target.value)}>
        {models.map(item => <option key={item.id} value={item.id}>{item.displayName}{Object.hasOwn(routes, item.id) ? ' · 已自定义' : ''}</option>)}
        <option value={addModelValue}>＋ 接入其他模型</option>
      </select>
    </div>
    <p className="text-[11px] leading-relaxed text-zinc-400">智能路由、执行、审查和 SOP 共用同一顺序。每次尝试都计入预算。</p>
    <label className="flex items-center gap-2 text-[11px]">
      <input type="checkbox" checked={library?.profiles[model.id]?.failover !== false}
        onChange={e => onFailover(model.id, e.target.checked)}/>失败后按优先级尝试下一来源（发生写入后停止）
    </label>
    <div className="flex flex-wrap items-center gap-2 text-[11px]" data-route-order>
      <span className="text-zinc-500">调用顺序</span>
      {active.length ? active.map((candidate, i) => <span key={i} className="inline-flex items-center gap-2">
        {i > 0 && <span className="text-zinc-500">→</span>}
        <span className="rounded-md bg-violet-400/10 px-2 py-1 text-violet-200">{candidate.label}</span>
      </span>) : <span className="text-amber-200">暂无可用通道，请补全配置</span>}
      <button type="button" disabled={!active.length} className={action + ' ml-auto bg-white/5'}
        onClick={() => void probe()}>{testing ? '停止模型测试' : '测试此模型'}</button>
    </div>
    <p className="text-[11px] text-zinc-500">测试按当前顺序发送短句，首次成功即停。可能消耗额度，设置需另行保存。</p>
    {result && <p role="status" data-model-probe={result.status}
      className={'text-[11px] leading-relaxed ' + (result.status === 'passed' ? 'text-emerald-300' : 'text-amber-200')}>
      {result.message} · {result.elapsedMs} ms</p>}
    {!editable ? <p className="text-emerald-300">仅使用本机推理服务。请到「系统与自定义模型」管理本机地址。</p> : <>
      <ol className="space-y-2">
        {entries.map((entry, index) => {
          const label = routeLabel(entry, entries.slice(0, index).filter(item => item.kind === 'api').length, library);
          const edit = (next: ModelRoute) => save(entries.map((current, i) => i === index ? next : current));
          return <li key={index} className="rounded-lg border border-white/[0.07] bg-black/15 px-2.5 py-1.5" data-route-kind={entry.kind}>
            <div className="flex items-center gap-2">
              <span className="w-4 text-center font-mono text-zinc-500">{index + 1}</span>
              <strong className="shrink-0 font-medium text-zinc-100">{label}</strong>
              <span className="min-w-0 flex-1 truncate text-[11px] text-zinc-400">
                {entry.kind === 'cli' ? drivers[entry.driver ?? model.preferredCliDriver] + ' · ' + (entry.modelId || model.cliModelId)
                  : entry.kind === 'provider' ? provider ? new URL(provider.base).host : '未配置，自动跳过'
                  : entry.modelId || model.apiModelId}
              </span>
              <div className="flex shrink-0">
                <button type="button" className={action} aria-label={'上移' + label} disabled={!index} onClick={() => move(index, -1)}><ChevronUp size={14}/></button>
                <button type="button" className={action} aria-label={'下移' + label} disabled={index === entries.length - 1} onClick={() => move(index, 1)}><ChevronDown size={14}/></button>
                <button type="button" className={action + ' hover:text-red-300'} aria-label={'移除' + label} disabled={entries.length === 1}
                  onClick={() => save(entries.filter((_, i) => i !== index))}><Trash2 size={13}/></button>
              </div>
            </div>
            {entry.kind === 'api' && <div className="mb-1 grid grid-cols-1 gap-2 py-2 text-[11px] text-zinc-400 sm:grid-cols-2">
              <label className="min-w-0">服务地址 · Base URL<input className={input} value={entry.baseUrl} type="url"
                placeholder="https://api.example.com/v1" spellCheck={false} onChange={event => edit({ ...entry, baseUrl: event.target.value })}/></label>
              <label className="min-w-0">独立 API Key<input className={input} type="password" autoComplete="new-password"
                value={entry.apiKey} placeholder="仅用于这个地址" onChange={event => edit({ ...entry, apiKey: event.target.value })}/></label>
              <label>接口协议<select className={input} value={entry.protocol}
                onChange={event => edit({ ...entry, protocol: event.target.value as ApiProtocol })}>
                <option value="openai_compatible">OpenAI 兼容</option>
                <option value="gemini_native">Gemini 原生</option>
                <option value="anthropic_native">Anthropic 原生</option>
              </select></label>
              <label className="min-w-0">上游模型名（可选）<input className={input} value={entry.modelId ?? ''}
                placeholder={model.apiModelId} onChange={event => edit({ ...entry, modelId: event.target.value })}/></label>
            </div>}
          </li>;
        })}
      </ol>
      <div className="flex flex-wrap items-center gap-1">
        {model.vendor !== 'local' && <button type="button" className={action + ' bg-violet-400/15 text-violet-200'}
          onClick={() => save([...entries, { kind: 'api', baseUrl: '', apiKey: '', protocol: 'openai_compatible' }])}>
          <Plus size={13}/>添加 API</button>}
        {model.vendor !== 'local' && !entries.some(entry => entry.kind === 'cli') && model.cliModelId && <button type="button" className={action}
          onClick={() => add('cli')}><Plus size={13}/>添加 CLI / SDK</button>}
        {!model.managed && !entries.some(entry => entry.kind === 'provider') && <button type="button" className={action}
          onClick={() => add('provider')}><Plus size={13}/>添加默认 API</button>}
        <button type="button" className={action + ' ml-auto'} disabled={model.managed || !Object.hasOwn(routes, model.id)}
          onClick={reset}><RotateCcw size={12}/>恢复默认</button>
      </div>
      <p className="text-[11px] leading-relaxed text-zinc-400">默认 API 沿用模型或下方服务商的凭据。新增接口需单独填写密钥，只支持 HTTPS 或本机回环地址。仅添加你信任的服务，失败重试可能产生额外费用。</p>
    </>}
  </section>;
}
