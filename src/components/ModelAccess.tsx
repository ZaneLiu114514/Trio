import { createContext, useContext } from 'react';
import { Plus, ArrowRight, Cpu } from 'lucide-react';
import type { AppPersistedConfig, CliToolStatus, ModelSpec } from '../types/ipc';
import { clients } from '../../electron/core/modelServices.ts';
import { resolveRoutes } from '../../electron/core/routingModels.ts';
import type { CliDriverKind } from '../../electron/core/types.ts';
import { SCENARIOS } from '../../electron/core/workflowCatalog.ts';

export type AccessPage = 'api' | 'local' | 'cli' | 'manage';
export const addModelValue = '__trio_connect_model__';
export const ModelAccess = createContext<(select: (id: string) => void) => void>(() => {});
export const useModelAccess = () => useContext(ModelAccess);

export const clientNames: Partial<Record<CliDriverKind, CliToolStatus['name']>> = {
  codex_cli:'codex', claude_cli:'claude', gemini_cli:'gemini', antigravity_sdk:'antigravity', dsh_cli:'dsh',
};

export function singleModelGraph(model: ModelSpec) {
  const graph = structuredClone(SCENARIOS[0]);
  graph.id = crypto.randomUUID();
  graph.name = '单模型 · ' + model.displayName;
  const coder = graph.nodes.find(n => n.kind === 'coder')!;
  coder.config.modelSpecId = model.id;
  coder.config.channel = 'model';
  coder.config.thinkingLevel = model.defaultThinking;
  return graph;
}

export function modelSources(model: ModelSpec, config: AppPersistedConfig, statuses: CliToolStatus[]) {
  const routes = resolveRoutes(model, config.credentials, config.modelRoutes, config.modelLibrary);
  return routes.flatMap(route => {
    if (route.kind === 'api') return [route.label];
    const driver = route.model.preferredCliDriver;
    const detected = statuses.some(s => s.name === clientNames[driver] && s.available);
    return detected || (driver === 'custom_cli' && config.credentials.customCliTemplate.trim())
      || config.modelRoutes?.[model.id]?.some(item => item.kind === 'cli' && item.driver === driver)
      ? [clients[driver]] : [];
  });
}

export function ModelShelf({ config, models, statuses, onOpen, onUse, selected }: {
  config: AppPersistedConfig; models: ModelSpec[]; statuses: CliToolStatus[];
  onOpen: (page: AccessPage) => void; onUse: (model: ModelSpec) => void; selected?: string;
}) {
  const cards = models.map(model => ({ model, sources: modelSources(model, config, statuses) }))
    .filter(card => card.sources.length)
    .sort((a,b) => Number(b.model.id === selected) - Number(a.model.id === selected)
      || Number(!!config.modelRoutes?.[b.model.id]) - Number(!!config.modelRoutes?.[a.model.id]));
  return <section className="mb-6" aria-label="我的模型">
    <div className="mb-2 flex items-center justify-between text-xs">
      <div className="flex items-center gap-2 text-zinc-400"><Cpu size={14}/>已配置模型 · {cards.length}
        {!!cards.length && <span className="text-zinc-500">点击卡片切换到单模型流程</span>}</div>
      <button type="button" className="flex items-center gap-1 text-emerald-300 hover:underline" onClick={() => onOpen('manage')}>
        管理全部<ArrowRight size={13}/></button>
    </div>
    <div className="grid grid-cols-2 gap-2 md:grid-cols-3">
      {cards.slice(0,5).map(({ model, sources }) => {
        const tags = config.modelLibrary?.profiles[model.id]?.manual?.specialties?.join(' · ');
        const active = model.id === selected;
        return <button key={model.id} type="button" data-use-model={model.id} aria-pressed={active}
          title={model.displayName + ' · ' + sources.join(' → ')} onClick={() => onUse(model)}
          className={'min-w-0 rounded-xl border px-3 py-2.5 text-left transition-colors ' + (active
            ? 'border-emerald-400/50 bg-emerald-400/10' : 'border-white/10 bg-white/[0.025] hover:border-emerald-300/40')}>
          <span className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
            <i className={'h-1.5 w-1.5 shrink-0 rounded-full ' + (active ? 'bg-emerald-300' : 'bg-zinc-500')}/>
            <span className="truncate">{model.displayName}</span>
          </span>
          <span className="mt-1 block truncate text-xs text-zinc-400">{tags || (model.managed ? model.vendor === 'local' ? '本机推理' : '用途待标注' : model.description)}</span>
          <span className="mt-1 block truncate text-[11px] text-emerald-200/80">{sources.join(' / ')}</span>
        </button>;
      })}
      <button type="button" data-add-model className="flex min-h-16 items-center justify-center gap-2 rounded-xl border border-dashed border-white/15 p-3 text-xs text-zinc-400 hover:bg-white/5 hover:text-white"
        onClick={() => onOpen('api')}><Plus size={16}/>添加模型</button>
    </div>
  </section>;
}
