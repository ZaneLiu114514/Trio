import { useEffect, useState } from 'react';
import type { Capabilities, ModelLibrary, ModelMeasurement, ModelRoute, ModelSpec } from '../../electron/core/types.ts';
import { routeLabel } from '../../electron/core/routingModels.ts';

export const field = 'mt-1 block w-full min-w-0 rounded-lg border border-white/10 bg-[#101014] px-3 py-2 text-xs text-zinc-100 outline-none focus:border-emerald-400/70 disabled:opacity-50';
export const secondary = 'rounded-lg border border-white/10 bg-white/[.035] px-3 py-2 text-xs text-zinc-200 hover:bg-white/10 disabled:opacity-40';
export const primary = 'rounded-lg bg-emerald-300 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-200 disabled:opacity-40';
const flags = { text:'文本', images:'图片', video:'视频', tools:'工具调用', structured:'结构化输出' };
const numbers = { context:'上下文长度', inputPrice:'输入价', outputPrice:'输出价' };
const keys = <T extends object>(value: T) => Object.keys(value) as (keyof T)[];

export function describe(c?: Capabilities) {
  if (!c) return '';
  return [...keys(flags).flatMap(key => c[key] === undefined ? [] : [(c[key] ? '' : '不支持') + flags[key]]),
    ...keys(numbers).flatMap(key => c[key] == null ? [] : [numbers[key] + ' ' + c[key]]),
    ...(c.thinking ?? []), ...(c.specialties ?? [])].join(' · ');
}

export function ModelProfile({ model, routes, library, onChange, onTools }: {
  model: ModelSpec; routes: ModelRoute[]; library: ModelLibrary;
  onChange: (manual: Capabilities) => void; onTools:(enabled:boolean) => void;
}) {
  const [metrics, setMetrics] = useState<ModelMeasurement[]>([]);
  useEffect(() => { void window.aiHub.modelMeasurements().then(setMetrics).catch(() => {}); }, []);
  const data = metrics.filter(row => row.modelId === model.id);
  const verified = data.filter(row => !row.requests && row.successes > 0)
    .sort((a,b) => b.successes - a.successes);
  const manual = library.profiles[model.id]?.manual ?? {};
  const sources = routes.filter(route => route.kind === 'service');
  return <section className="space-y-3 rounded-xl border border-white/10 p-4 text-xs text-zinc-400" data-model-profile>
    <h3 className="font-semibold text-zinc-100">模型能力档案 · {model.displayName}</h3>
    <p className="text-zinc-300">服务商声明</p>
    {sources.length ? sources.map((route,i) => <p key={i} className="break-words">
      {routeLabel(route,i,library)} · {describe(route.declared) || '没有提供能力信息'}</p>) : <p>尚无声明</p>}
    <div className="border-t border-white/10 pt-3">
      <p className="mb-2 text-zinc-300">Trio 实测 · 按任务类型统计</p>
      {data.length ? data.map(row => <div key={row.purpose} className="flex flex-wrap justify-between gap-2 py-1">
        <span>{row.purpose} · {row.successes}/{row.attempts} 次{row.requests ? '返回有效结果' : '命令通过'}</span>
        <span>{Math.round(row.successes / row.attempts * 100)}% {row.requests > 0 && '· 每次请求约 ' + Math.round(row.elapsedMs / row.requests) + ' ms'}</span>
      </div>) : <p>还没有任务记录</p>}
      <p className="mt-1 text-[11px] leading-relaxed">命令验证按直接上游的单个编码节点统计。回复耗时包含工具调用。演练、连通测试和跳过的检查不计入。</p>
      {!!verified.length && <div className="mt-2 flex flex-wrap items-center gap-2">按通过记录添加用途
        {verified.filter(row => !manual.specialties?.includes(row.purpose)).map(row =>
          <button key={row.purpose} type="button" className="text-emerald-200" onClick={() =>
            onChange({ ...manual, specialties:[...(manual.specialties ?? []),row.purpose] })}>＋ {row.purpose}</button>)}
      </div>}
    </div>
    <p className="border-t border-white/10 pt-3 text-zinc-300">手动指定 · 留空表示未知</p>
    <div className="grid grid-cols-3 gap-2 md:grid-cols-5">
      {keys(flags).map(key => <label key={key}>{flags[key]}<select className={field} value={String(manual[key] ?? '')}
        onChange={event => onChange({ ...manual, [key]:event.target.value === '' ? undefined : event.target.value === 'true' })}>
        <option value="">未知</option><option value="true">支持</option><option value="false">不支持</option>
      </select></label>)}
    </div>
    <div className="grid grid-cols-2 gap-3">
      {(['thinking','specialties'] as const).map(key => <label key={key}>{key === 'thinking' ? '推理档位' : '擅长领域'}（逗号分隔）
        <input className={field} placeholder={key === 'thinking' ? 'low, medium, high' : '前端, 审阅'} value={manual[key]?.join(',') ?? ''}
          onChange={e => onChange({ ...manual, [key]:e.target.value.split(/[,，]/) })}/></label>)}
    </div>
    <div className="grid grid-cols-3 gap-3">{keys(numbers).map(key => <label key={key}>{numbers[key]}
      <input className={field} type="number" min={key === 'context' ? 1 : 0} step={key === 'context' ? 1 : 'any'}
        value={manual[key] ?? ''} onChange={event => onChange({ ...manual, [key]:event.target.value === '' ? undefined : event.target.valueAsNumber })}/>
    </label>)}</div>
    <p>价格单位为美元 / 百万 token。用途标签和能力声明不会自动授予工具权限。</p>
    {model.managed && model.vendor === 'local' && <label className="flex items-center gap-2">
      <input type="checkbox" checked={!!model.localTools} onChange={e => onTools(e.target.checked)}/>允许这个本机模型调用工具（写入节点需要）</label>}
  </section>;
}
