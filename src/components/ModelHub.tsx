import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Plus, Trash2, X } from 'lucide-react';
import { clients, connectModels, emptyLibrary, modelFamily, modelName, removeService, saveService, serviceConfig,
  type Connection, type ModelSettings } from '../../electron/core/modelServices.ts';
import type { ApiProtocol, CliDriverKind, GlobalCredentials, ModelLibrary, ModelService, ModelSpec, ServiceModel } from '../../electron/core/types.ts';
import type { CliToolStatus } from '../types/ipc';
import { clientNames, type AccessPage } from './ModelAccess';
import { ModelRouteSettings } from './ModelRouteSettings';
import { routingEndpoint } from '../../electron/core/routingModels.ts';
import { ModelProfile, describe, field, primary, secondary } from './ModelProfile';

const apiProviders: [string,string,ApiProtocol?][] = [
  ['自定义 / 中转',''], ['OpenAI','https://api.openai.com/v1'], ['Anthropic','https://api.anthropic.com/v1','anthropic_native'],
  ['Google','https://generativelanguage.googleapis.com/v1beta','gemini_native'], ['xAI · Grok','https://api.x.ai/v1'],
  ['DeepSeek','https://api.deepseek.com'], ['Qwen','https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'],
  ['Kimi','https://api.moonshot.cn/v1'], ['GLM','https://open.bigmodel.cn/api/paas/v4'],
  ['MiniMax','https://api.minimax.cn/v1'], ['豆包','https://ark.cn-beijing.volces.com/api/v3'],
  ['OpenRouter','https://openrouter.ai/api/v1'], ['自托管',''],
];
const localProviders: typeof apiProviders = [
  ['Ollama','http://127.0.0.1:11434/v1'], ['LM Studio','http://127.0.0.1:1234/v1'],
  ['vLLM','http://127.0.0.1:8000/v1'], ['其他本机服务','http://127.0.0.1:8080/v1'],
];
const pages = { api:'接入 API', cli:'使用本地 CLI', local:'接入本地模型', manage:'管理全部' };
const china = ['DeepSeek','Qwen','Kimi','GLM','MiniMax','豆包'];
function preset(local: boolean, index = 0): ModelService {
  const [provider, baseUrl, protocol] = (local ? localProviders : apiProviders)[index];
  return { id:crypto.randomUUID(), provider, local, baseUrl, protocol:protocol ?? 'openai_compatible',
    name:provider === '自定义 / 中转' ? '我的 AI 服务' : provider, apiKey:'' };
}
function message(error: unknown) {
  return (error instanceof Error ? error.message : '操作失败，请检查设置。').replace(/^Error invoking remote method '[^']*': Error: /,'');
}
function chip(selected:boolean) {
  return 'rounded-lg border px-2.5 py-1.5 text-xs transition-colors ' + (selected
    ? 'border-emerald-300/40 bg-emerald-300/10 text-emerald-200' : 'border-white/10 text-zinc-400 hover:bg-white/5 hover:text-zinc-200');
}
interface Props {
  initial: AccessPage;
  settings: ModelSettings;
  builtin: ModelSpec[];
  credentials: GlobalCredentials;
  statuses: CliToolStatus[];
  onApply: (settings:ModelSettings, ids:string[]) => Promise<void>;
  onClose: () => void;
  inSettings?: boolean;
}

export function ModelHub({ initial, settings, builtin, credentials, statuses, onApply, onClose, inSettings }: Props) {
  const [page,setPage] = useState(initial);
  const [draft,setDraft] = useState<ModelSettings>({ customModels:settings.customModels,
    modelRoutes:settings.modelRoutes ?? {}, modelLibrary:settings.modelLibrary ?? emptyLibrary() });
  const library = draft.modelLibrary!;
  const models = [...builtin, ...draft.customModels];
  const [focus,setFocus] = useState(draft.customModels[0]?.id ?? Object.keys(draft.modelRoutes ?? {})[0] ?? 'neon');
  const model = models.find(m => m.id === focus) ?? models[0];
  const local = page === 'local';
  const cli = page === 'cli';
  const [service,setService] = useState(() => preset(local));
  const [driver,setDriver] = useState<CliDriverKind>('codex_cli');
  const [items,setItems] = useState<ServiceModel[]>([]);
  const [selected,setSelected] = useState<string[]>([]);
  const [query,setQuery] = useState('');
  const [family,setFamily] = useState('');
  const [bindTo,setBindTo] = useState('');
  const [manual,setManual] = useState('');
  const [tools,setTools] = useState(false);
  const [status,setStatus] = useState('');
  const [error,setError] = useState('');
  const [confirm,setConfirm] = useState('');
  const [results,setResults] = useState(new Map<string,string>());
  const [busy,setBusy] = useState<''|'discover'|'probe'|'save'>('');
  const check = useRef<AbortController | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const discovery = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (items.length > 0 && !busy) discovery.current?.scrollIntoView({block:'start'});
  },[items,busy]);
  const editing = library.services.find(s => s.id === service.id);
  const sources = library.services.filter(s => !!s.local === local);
  const connection: Connection = cli ? { driver } : { service };
  const profile = (id:string, value: ModelLibrary['profiles'][string]) => setDraft({ ...draft, modelLibrary:{
    ...library, profiles:{ ...library.profiles, [id]:{ ...library.profiles[id], ...value } } } });
  const cancel = () => {
    if (check.current) {
      check.current.abort();
      check.current = null;
      void window.aiHub.cancelChannelTests().catch(() => {});
    }
  };
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => { cancel(); node.close(); };
  }, []);
  const reset = (next:ModelService) => {
    setService(next);
    setItems([]); setSelected([]); setResults(new Map()); setBindTo(''); setManual('');
    setQuery(''); setFamily(''); setStatus(''); setError(''); setConfirm(''); setTools(false);
  };
  const navigate = (target: AccessPage, next?:ModelService) => {
    setPage(target);
    reset(next ?? preset(target === 'local'));
    dialog.current?.querySelector('main')?.scrollTo(0,0);
  };
  const change = (partial:Partial<ModelService>) => {
    setService({ ...service, ...partial });
    setResults(new Map()); setStatus(''); setError('');
    if (partial.baseUrl !== undefined || partial.protocol !== undefined || partial.apiKey !== undefined) {
      setItems([]); setSelected([]); setBindTo('');
    }
  };
  const save = async (next: ModelSettings, ids:string[] = []) => {
    setBusy('save'); setError('');
    try { await onApply(next,ids); onClose(); }
    catch (reason) { setError(message(reason)); }
    finally { setBusy(''); }
  };
  const choices = () => [...new Set([...selected,...manual.split(/[,，\n]/).map(id => id.trim()).filter(Boolean)])];
  const add = () => {
    try {
      const ids = choices();
      if (!ids.length && editing && !cli) {
        return void save(saveService(draft,service));
      }
      const selection = ids.map(id => ({ ...items.find(item => item.id === id), id, tools, bindTo:ids.length === 1 ? bindTo : undefined }));
      const added = connectModels(draft, builtin, connection, selection);
      for (const id of new Set(added.ids.values())) {
        const original = models.find(item => item.id === id);
        if (!original || original.managed || draft.modelRoutes?.[id]) continue;
        const list = added.settings.modelRoutes[id]!;
        if (original.cliModelId && statuses.some(s => s.name === clientNames[original.preferredCliDriver] && s.available)
          && !list.some(r => r.kind === 'cli' && r.driver === original.preferredCliDriver)) list.push({kind:'cli'});
        if (routingEndpoint(original,credentials)) list.push({kind:'provider'});
      }
      void save(added.settings, [...added.ids.values()]);
    } catch (reason) { setError(message(reason)); }
  };
  const run = async (kind:'discover'|'probe') => {
    const current = new AbortController();
    check.current = current;
    setBusy(kind); setStatus(''); setError('');
    try {
      if (!cli) serviceConfig(service);
      if (kind === 'discover') {
        const found = await window.aiHub.discoverModels(service);
        if (current.signal.aborted) return;
        setItems(found); setSelected([]); setResults(new Map()); setQuery(''); setFamily('');
        setStatus('已连接到「' + service.name + '」 · 发现 ' + found.length + ' 个模型');
      } else {
        const ids = choices().map(modelName);
        setResults(new Map());
        for (const id of ids) {
          if (current.signal.aborted) break;
          setStatus('正在测试 ' + id);
          const reply = await window.aiHub.probeConnection(connection,id);
          if (current.signal.aborted) break;
          setResults(last => new Map(last).set(id, reply.message + ' · ' + reply.elapsedMs + ' ms'));
        }
        setStatus('连通测试完成，仅检查短句回复。');
      }
    } catch (reason) {
      if (!current.signal.aborted) setError(message(reason) + (kind === 'discover' ? ' 可直接填写模型 ID。' : ''));
    } finally {
      if (current.signal.aborted) setStatus('已停止');
      if (check.current === current) check.current = null;
      setBusy('');
    }
  };

  const names = choices();
  const filtered = items.filter(item => {
    const brand = modelFamily(item.id, service.provider);
    return (!family || (family === '国产模型' ? china.includes(brand) : brand === family))
      && item.id.toLowerCase().includes(query.toLowerCase().trim());
  });
  const toggle = (id:string) => {
    setBindTo('');
    setSelected(last => last.includes(id) ? last.filter(m => m !== id) : [...last,id]);
  };
  const updateService = (item:ModelService) => navigate(item.local ? 'local' : 'api',item);
  const cliStatus = statuses.find(s => s.name === clientNames[driver]);
  return createPortal(<dialog ref={dialog} aria-label="添加模型服务" data-model-hub
    className="m-auto w-[min(720px,94vw)] max-w-none overflow-hidden rounded-2xl border border-white/10 bg-[#18181c] p-0 text-xs text-zinc-300 shadow-2xl backdrop:bg-black/70"
    onClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()} onCancel={event => { event.preventDefault(); if (busy !== 'save') onClose(); }}>
    <div className="flex max-h-[88vh] flex-col">
      <header className="space-y-4 border-b border-white/10 px-6 pb-4 pt-5">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold text-zinc-100">{page === 'manage' ? '管理模型与服务' : editing ? '编辑模型服务' : '添加模型服务'}</h2>
          <button type="button" disabled={busy === 'save'} aria-label="关闭模型服务" onClick={onClose}><X size={18}/></button>
        </div>
        <nav className="flex flex-wrap gap-2">{(Object.keys(pages) as AccessPage[]).map(key => <button type="button" key={key}
          className={chip(page === key)} disabled={!!busy} onClick={() => navigate(key)}>{pages[key]}</button>)}</nav>
      </header>
      <main className="min-h-0 overflow-y-auto px-6 py-5">
        <fieldset className="min-w-0 space-y-4" disabled={!!busy}>
          {page === 'manage' ? <>
            <div className="flex items-center justify-between"><h3 className="font-semibold text-zinc-100">模型服务 · {library.services.length}</h3>
              <button type="button" className={secondary} onClick={() => navigate('api')}>＋ 接入其他模型</button></div>
            {library.services.map(item => <div key={item.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-white/10 px-3 py-2">
              <button type="button" className="min-w-0 flex-1 truncate text-left" onClick={() => updateService(item)}>
                <strong className="text-zinc-100">{item.name}</strong> · {new URL(item.baseUrl).host} · {models.filter(m =>
                  draft.modelRoutes?.[m.id]?.some(r => r.kind === 'service' && r.serviceId === item.id)).length} 个模型</button>
              <button type="button" className="text-emerald-300" onClick={() => updateService(item)}>编辑 / 添加模型</button>
              <button type="button" aria-label={'移除服务 ' + item.name} onClick={() => setConfirm(item.id)}><Trash2 size={14}/></button>
              {confirm === item.id && <div className="w-full space-x-3 py-2 text-amber-200">独占此服务的新模型将移除，相关工作流需要重新绑定。
                <button type="button" className={secondary} onClick={() => { setDraft(removeService(draft,item.id)); setConfirm(''); }}>确认移除</button>
                <button type="button" onClick={() => setConfirm('')}>取消</button></div>}
            </div>)}
            <ModelRouteSettings models={models} credentials={credentials} routes={draft.modelRoutes ?? {}} library={library}
              onChange={modelRoutes => setDraft({ ...draft,modelRoutes })} focusId={model.id} onSelect={setFocus}
              onConnect={() => navigate('api')} onFailover={(id,failover) => profile(id,{failover})}/>
            <ModelProfile model={model} library={library} routes={draft.modelRoutes?.[model.id] ?? []}
              onChange={manual => profile(model.id,{manual})} onTools={localTools => setDraft({ ...draft,
                customModels:draft.customModels.map(m => m.id === model.id ? { ...m,localTools } : m) })}/>
            {model.managed && (confirm === model.id ? <div className="flex flex-wrap items-center gap-2 text-amber-200">
              相关节点需要重新绑定，服务和其他模型会保留。
              <button type="button" className={secondary} onClick={() => {
                const routes = { ...draft.modelRoutes };
                delete routes[model.id];
                setDraft({ ...draft,modelRoutes:routes,customModels:draft.customModels.filter(item => item.id !== model.id) });
                setConfirm('');
              }}>确认移除模型</button>
              <button type="button" onClick={() => setConfirm('')}>取消</button>
            </div> : <button type="button" className="text-rose-300" onClick={() => setConfirm(model.id)}>移除此模型</button>)}
          </> : <>
            {cli ? <>
              <div className="flex flex-wrap gap-2">{(Object.keys(clientNames) as CliDriverKind[]).map(id =>
                <button type="button" key={id} className={chip(driver === id)} onClick={() => { reset(preset(false)); setDriver(id); }}>{clients[id]}</button>)}</div>
              <p className="text-zinc-400">{cliStatus?.available ? '已检测到 ' + clients[driver] + ' · ' + cliStatus.version
                : '未检测到客户端。请先安装并登录，或在设置中检查路径。'} 选择客户端仍需确认模型权限。</p>
              <div className="flex flex-wrap gap-2">{builtin.filter(m => m.preferredCliDriver === driver).map(m =>
                <button type="button" key={m.id} className={chip(selected.includes(m.cliModelId))} onClick={() => toggle(m.cliModelId)}>{m.displayName}</button>)}</div>
            </> : <>
              {!!sources.length && <div className="flex flex-wrap items-center gap-2">
                <span className="text-zinc-400">复用服务</span>{sources.map(s => <button type="button" key={s.id}
                  className={chip(s.id === service.id)} onClick={() => reset(s)}>{s.name}</button>)}</div>}
              <div className="flex flex-wrap gap-2">{(local ? localProviders : apiProviders).map(([name],index) =>
                <button type="button" key={name} className={chip(!editing && service.provider === name)}
                  onClick={() => reset(preset(local,index))}>{name}</button>)}</div>
              <div className="grid grid-cols-2 gap-3">
                <label>服务名称<input className={field} value={service.name} maxLength={80} onChange={e => change({name:e.target.value})}/></label>
                <label>接口协议<select className={field} disabled={local} value={service.protocol} onChange={e => change({protocol:e.target.value as ApiProtocol})}>
                  <option value="openai_compatible">OpenAI 兼容</option><option value="gemini_native">Gemini 原生</option>
                  <option value="anthropic_native">Anthropic 原生</option></select></label>
                <label className="col-span-2">API Base URL<input className={field} type="url" spellCheck={false} placeholder="https://example.com/v1"
                  value={service.baseUrl} onChange={e => change({baseUrl:e.target.value,apiKey:''})}/></label>
                {service.provider === 'Qwen' && <p className="col-span-2 text-amber-200">将 {'{WorkspaceId}'} 换成百炼工作空间 ID，或填入控制台提供的完整地区地址。</p>}
                <label className="col-span-2">API Key{local ? '（可选）' : ''}<input className={field} autoComplete="new-password" type="password"
                  placeholder="修改地址后需重新填写" value={service.apiKey} onChange={e => change({apiKey:e.target.value})}/></label>
              </div>
              <div className="flex flex-wrap items-center gap-3"><button type="button" className={secondary} onClick={() => void run('discover')}>
                {busy === 'discover' ? '正在获取模型…' : '测试连接并获取可用模型'}</button>
                <span className="text-zinc-500">{editing ? '修改会影响所有引用此服务的模型' : '仅向你信任的地址发送密钥'}</span></div>
              {local && <label className="flex items-center gap-2"><input type="checkbox" checked={tools} onChange={e => setTools(e.target.checked)}/>允许新增本机模型调用工具（写入项目需要）</label>}
            </>}
            {status && <p ref={discovery} role="status" className="scroll-mt-3 break-all text-emerald-300">{status}</p>}
            {!!items.length && <div className="space-y-2">
              <div className="flex items-center gap-2"><input className={field} placeholder="搜索可用模型" value={query} onChange={e => setQuery(e.target.value)}/>
                <select className={field + ' max-w-36'} aria-label="厂商筛选" value={family} onChange={e => setFamily(e.target.value)}>
                  <option value="">全部厂商</option><option>国产模型</option>
                  {[...new Set(items.map(item => modelFamily(item.id,service.provider)))].map(name => <option key={name}>{name}</option>)}</select>
                <button type="button" className="mt-1 shrink-0 text-emerald-300" onClick={() => {
                  setBindTo(''); setSelected([...new Set([...selected, ...filtered.map(item => item.id)])]);
                }}>全选结果</button>
              </div>
              <div className="max-h-52 divide-y divide-white/5 overflow-auto rounded-lg border border-white/10">
                {!filtered.length && <p className="p-3 text-zinc-500">没有匹配的模型</p>}
                {filtered.map(item => <label key={item.id} className="flex cursor-pointer items-center gap-3 px-3 py-2 hover:bg-white/5">
                  <input type="checkbox" checked={selected.includes(item.id)} onChange={() => toggle(item.id)}/>
                  <span className="min-w-0 flex-1 break-all text-zinc-100">{item.id}</span>
                  <span className="max-w-[48%] truncate text-zinc-400" title={describe(item.declared)}>{describe(item.declared) || modelFamily(item.id,service.provider)}</span>
                </label>)}
              </div>
            </div>}
            <label className="block">手动填写模型 ID（多个用逗号或换行分隔）
              <textarea className={field} rows={2} placeholder="输入服务商或客户端提供的模型 ID" value={manual} onChange={e => { setManual(e.target.value); setBindTo(''); }}/>
            </label>
            {names.length === 1 && <label className="block">绑定到已有模型（同一模型的不同部署名）
              <select className={field} value={bindTo} onChange={e => setBindTo(e.target.value)}>
                <option value="">自动匹配相同 ID，找不到时新建</option>
                {models.filter(m => local ? m.vendor === 'local' && m.managed : m.vendor !== 'local').map(m =>
                  <option key={m.id} value={m.id}>{m.displayName}</option>)}
              </select>
            </label>}
            {!!names.length && <div className="max-h-32 space-y-1 overflow-auto">{names.map(id =>
              <div key={id} className="flex items-center justify-between gap-3"><span className="truncate text-zinc-400">{id}</span>
                <span className="shrink-0">{results.get(id) ?? '未测试'}</span></div>)}</div>}
          </>}
        </fieldset>
      </main>
      <footer className="space-y-2 border-t border-white/10 px-6 py-4">
        {error && <p role="alert" className="break-words text-amber-200">{error}</p>}
        {page !== 'manage' && <p className="text-[11px] text-zinc-400">测试会向每个所选模型发送短句，可能产生费用。模型能回复不代表能完成编程任务。</p>}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {page === 'manage' ? <button type="button" disabled={!!busy} className={primary} onClick={() => void save(draft)}>保存管理设置</button> : <>
            <span className="mr-auto text-zinc-300">已选择 {names.length} 个模型</span>
            {!!selected.length && <button type="button" disabled={!!busy} className="text-zinc-400" onClick={() => { setSelected([]); setBindTo(''); }}>清空勾选</button>}
            {busy && busy !== 'save' ? <button type="button" className={secondary} onClick={cancel}>停止</button>
              : <button type="button" disabled={!!busy || !names.length} className={secondary} onClick={() => void run('probe')}>测试所选模型</button>}
            <button type="button" className={primary + ' flex items-center gap-1'} disabled={!!busy || (!names.length && !editing)} onClick={add}>
              {editing && !names.length ? <><Check size={14}/>保存服务</> : <><Plus size={14}/>{inSettings ? '添加到当前设置' : '添加到 Trio'}</>}
            </button>
          </>}
        </div>
        {inSettings && <p className="text-right text-zinc-500">返回设置后点击保存才会生效。</p>}
      </footer>
    </div>
  </dialog>,document.body);
}
