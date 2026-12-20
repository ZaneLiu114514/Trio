import { useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, FileUp, GitFork, LayoutPanelTop, Library, PanelsTopLeft, Plus, Share2, WandSparkles } from 'lucide-react';
import type { routeWorkflow } from '../../electron/core/workflowCatalog.ts';
import { WORKFLOW_TIER_CATALOG, type WorkflowGraph } from '../../electron/core/workflowGraph.ts';
import type { ChannelMode } from '../types/ipc';

export interface WorkflowSwitchProps {
  automatic: boolean;
  route: ReturnType<typeof routeWorkflow>;
  onAuto: () => void;
  onLibrary: () => void;
  routerName?: string;
  graph: WorkflowGraph;
  library: WorkflowGraph[];
  channel: ChannelMode | 'mixed';
  onSelect: (graph: WorkflowGraph) => void;
  onSetChannel: (channel: ChannelMode) => void;
  onShowView: (view: 'canvas' | 'split') => void;
  onCreate: () => void;
  onImport: () => void;
  onShare: () => void;
}

const channelChoices = [
  ['cli_sdk', '本地 CLI / SDK'], ['api_harness', 'API 直连'], ['dry_run_sim', '零配额演练'],
] as const;

export function WorkflowSwitchMenu({ graph, library, channel, onSelect, onSetChannel, onShowView, onCreate,
  onImport, onShare, automatic, routerName, route, onAuto, onLibrary }: WorkflowSwitchProps) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<CSSProperties>({});
  type Tier = 'tier1' | 'tier2' | 'tier3' | 'custom';
  const groups: [Tier, string, string][] = [
    ['tier1', '一 · 核心直驱', 'Carbon 规划 + Astra 编码'], ['tier2', '二 · 双强共审', '加入 Fable / Astra'],
    ['tier3', '三 · 三方全审', '加入 Astra + Fable'],
    ...(library.length ? [['custom', '我的自定义工作流', library.length + ' 个工作流'] as [Tier, string, string]] : []),
  ];
  const [tier, setTier] = useState<Tier>();
  const containsActive = (entries: WorkflowGraph[]) => entries.some((entry) => entry.id === graph.id);
  const { tier1, tier2, tier3 } = WORKFLOW_TIER_CATALOG;
  const activePartnerIsFable = containsActive(tier2.fable);
  const activeTier = containsActive(tier1) ? 'tier1'
    : activePartnerIsFable || containsActive(tier2.astra) ? 'tier2'
    : containsActive(tier3) ? 'tier3' : containsActive(library) ? 'custom' : undefined;
  const [partner, setPartner] = useState<'astra' | 'fable'>('fable');
  const [flyStyle, setFlyStyle] = useState<CSSProperties>({});
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flyout = useRef<HTMLDivElement>(null);
  const cancelClose = () => clearTimeout(closeTimer.current);
  const deferClose = () => { cancelClose(); closeTimer.current = setTimeout(() => setTier(undefined), 230); };
  const enterGroup = (group: Tier, row: HTMLElement) => {
    cancelClose();
    const rect = row.getBoundingClientRect();
    const menu = panel.current!.getBoundingClientRect();
    const width = Math.min(292, innerWidth - 16);
    const left = menu.right + width <= innerWidth - 8 ? menu.right - 1 : Math.max(8, menu.left - width + 1);
    setFlyStyle({ width, left, top: Math.max(8, Math.min(rect.top, innerHeight - Math.min(280, innerHeight - 16) - 8)),
      maxHeight: Math.min(280, innerHeight - 16) });
    setTier(group);
  };
  useEffect(() => () => clearTimeout(closeTimer.current), []);
  const entries = tier === 'custom' ? library : tier === 'tier2' ? WORKFLOW_TIER_CATALOG.tier2[partner]
    : tier ? WORKFLOW_TIER_CATALOG[tier] : [];

  function locate() {
    const anchor = trigger.current?.getBoundingClientRect();
    if (!anchor) return;
    const width = Math.min(360, window.innerWidth - 24);
    setPosition({
      width, left: Math.max(12, Math.min(anchor.left, window.innerWidth - width - 12)),
      bottom: window.innerHeight - anchor.top + 8,
      maxHeight: Math.max(120, Math.min(510, anchor.top - 20)),
    });
  }
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!trigger.current?.contains(target) && !panel.current?.contains(target) && !flyout.current?.contains(target)) setOpen(false);
    };
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setOpen(false); trigger.current?.focus(); }
    };
    window.addEventListener('pointerdown', outside);
    window.addEventListener('keydown', keyboard);
    window.addEventListener('resize', locate);
    window.addEventListener('scroll', locate, true);
    return () => {
      window.removeEventListener('pointerdown', outside);
      window.removeEventListener('keydown', keyboard);
      window.removeEventListener('resize', locate);
      window.removeEventListener('scroll', locate, true);
    };
  }, [open]);

  const action = (callback: () => void) => { setOpen(false); callback(); };
  const rowClass = 'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-white/[0.08]';
  return <>
    <button type="button" ref={trigger} aria-expanded={open} aria-controls={open ? id : undefined}
      data-composer-workflow-trigger title={'节点工作流 · ' + graph.name}
      className="inline-flex min-w-0 max-w-[245px] items-center gap-1.5 rounded-md px-2 py-1 text-[11px] text-violet-200 hover:bg-violet-400/10"
      onClick={() => { locate(); setTier(undefined); setPartner(containsActive(tier2.astra) ? 'astra' : 'fable'); setOpen(!open); }}>
      <GitFork size={13} className="shrink-0" />
      <span className="truncate">{automatic ? '自动安排' : '手动 · ' + graph.name}</span>
      <ChevronDown size={13} className="shrink-0" />
    </button>
    {open && createPortal(
      <><div ref={panel} id={id} aria-label="工作流切换与设计"
        data-workflow-switch-menu
        style={position} className="app-no-drag fixed z-50 overflow-auto rounded-xl border border-white/15 bg-[#191821] p-2 text-[12px] text-zinc-200 shadow-2xl">
        <button data-workflow-auto type="button" className={rowClass + ' text-emerald-200'} aria-pressed={automatic}
          onClick={() => action(onAuto)}><WandSparkles size={14} />智能路由
          <span className="flex-1 text-[11px] text-zinc-400">{routerName ? routerName + ' · 发送时分类' : '离线规则 · ' + route.label}</span>{automatic && <Check size={14} />}</button>
        <button type="button" data-workflow-library className={rowClass} onClick={() => action(onLibrary)}>
          <Library size={14} />工作流库<span className="ml-auto text-[11px] text-zinc-400">场景模板与我的工作流</span></button>
        <div className="mt-1 border-t border-white/10 px-2 pb-1 pt-2 text-[11px] font-medium text-zinc-400">手动选择</div>
        <div className="max-h-[210px] overflow-y-auto">
          {groups.map(([id, name, description]) =>
            <button key={id} type="button" data-tier-group={id} aria-expanded={tier === id}
              aria-current={activeTier === id ? 'true' : undefined}
              className={rowClass + (activeTier === id ? ' bg-violet-400/10 text-violet-100' : '')}
              onFocus={(e) => enterGroup(id, e.currentTarget)} onMouseEnter={(e) => enterGroup(id, e.currentTarget)}
              onMouseLeave={deferClose} onClick={(e) => enterGroup(id, e.currentTarget)}
              onKeyDown={(e) => { if (e.key === 'ArrowRight') flyout.current?.querySelector('button')?.focus(); }}>
              <span className="flex-1">{name}<small className="ml-2 text-zinc-400">{description}</small></span>
              {activeTier === id && <Check size={14} aria-hidden="true" />}▸
            </button>)}

        </div>
        <div className="mt-2 border-t border-white/10 px-1 pt-2" aria-label="批量切换执行通道">
          <div className="px-1 pb-1 text-[11px] font-medium text-zinc-400">批量切换执行通道</div>
          <div className="grid grid-cols-3 gap-1">
            {channelChoices.map(([value, name]) => <button key={value} type="button" aria-pressed={channel === value}
              className={`rounded-md px-1 py-1.5 text-[10.5px] hover:bg-white/10 ${channel === value ? 'bg-violet-400/20 text-violet-100' : 'bg-white/5'}`}
              onClick={() => onSetChannel(value)}>{name}</button>)}
          </div>
        </div>
        <div className="mt-2 border-t border-white/10 pt-2">
          <button type="button" className={rowClass} data-open-workflow-editor
            onClick={() => action(() => onShowView('canvas'))}><LayoutPanelTop size={14} />设计 / 编辑节点工作流...</button>
          <button type="button" className={rowClass} data-open-workflow-split
            onClick={() => action(() => onShowView('split'))}><PanelsTopLeft size={14} />分屏联动视图</button>
          <button type="button" className={rowClass} onClick={() => action(onCreate)}><Plus size={14} />新建空白节点工作流...</button>
          <button type="button" className={rowClass} onClick={() => action(onImport)}><FileUp size={14} />导入工作流...</button>
          <button type="button" className={rowClass} onClick={() => action(onShare)}><Share2 size={14} />一键导出分享...</button>
        </div>
      </div>
      {tier && <div ref={flyout} data-tier-flyout={tier} style={flyStyle}
        className="app-no-drag fixed z-50 overflow-auto rounded-xl border border-white/15 bg-[#201f29] p-2 text-xs text-zinc-200 shadow-2xl"
        onMouseEnter={cancelClose} onMouseLeave={deferClose} onFocus={cancelClose}>
        {tier === 'tier2' && <div className="mb-2 flex gap-1 border-b border-white/10 pb-2">
          {(['fable', 'astra'] as const).map((p) => <button key={p} data-tier2-partner={p} aria-pressed={p === partner}
            className="rounded-md px-2 py-1 aria-pressed:bg-violet-400/25" onMouseEnter={() => setPartner(p)}
            onFocus={() => setPartner(p)} onClick={() => setPartner(p)}>+ {p === 'astra' ? 'GPT Astra' : 'Claude Fable'}</button>)}
        </div>}
        {entries.map((entry) => <button key={entry.id} className={rowClass} data-workflow-template={entry.id}
          aria-pressed={graph.id === entry.id} onClick={() => action(() => onSelect(entry))}>
          <span className="min-w-0 flex-1"><strong>{tier === 'custom' ? entry.name : entry.name.split(' · ').at(-1)}</strong>
            <small className="block text-zinc-400">{entry.nodes.length} 个节点 · {entry.description}</small></span>
          {graph.id === entry.id && <Check size={14} />}
        </button>)}
      </div>}</>, document.body)}
  </>;
}
