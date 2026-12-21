import React, { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Folder,
  List,
  Search,
  AlertCircle,
  Plus,
  RefreshCw,
  Settings,
  Trash2,
  X,
} from 'lucide-react';
import { getRepoBasename, RUN_STATUS_META } from '../constants/ui';
import type { CliToolStatus, TaskRun } from '../types/ipc';

interface SidebarProps {
  onLoadOlder?: () => void;
  loadingHistory: boolean;
  runs: TaskRun[];
  selectedRunId: string | null;
  cliStatuses: CliToolStatus[];
  probingClis: boolean;
  onSelectRun: (runId: string) => void;
  onNewTask: () => void;
  onDeleteRun: (runId: string) => void;
  onRefreshClis: () => void;
  onOpenSettings: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  onLoadOlder,
  loadingHistory,
  runs,
  selectedRunId,
  cliStatuses,
  probingClis,
  onSelectRun,
  onNewTask,
  onDeleteRun,
  onRefreshClis,
  onOpenSettings,
}) => {
  const [envOpen, setEnvOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [groupByRepo, setGroupByRepo] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const needle = query.trim().toLowerCase();
  const visibleRuns = runs.filter((run) =>
    [run.title, run.instruction, run.repoPath, run.repoName || getRepoBasename(run.repoPath)]
      .some((value) => value?.toLowerCase().includes(needle)),
  );
  const repoGroups = new Map<string, TaskRun[]>();
  if (groupByRepo) {
    for (const run of visibleRuns) {
      const key = run.repoPath.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();
      const group = repoGroups.get(key);
      if (group) group.push(run);
      else repoGroups.set(key, [run]);
    }
  }
  const envRef = useRef<HTMLDivElement | null>(null);

  const readyCount = cliStatuses.filter((c) => c.available).length;
  const totalCount = cliStatuses.length || 5;
  const allReady = totalCount > 0 && readyCount === totalCount;

  useEffect(() => {
    if (!envOpen) return;
    const onDown = (e: MouseEvent) => {
      if (envRef.current && !envRef.current.contains(e.target as Node)) {
        setEnvOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [envOpen]);

  const renderRun = (run: TaskRun) => {
    const st = RUN_STATUS_META[run.status] || RUN_STATUS_META.queued;
    const isSelected = run.id === selectedRunId;
    const repoName = run.repoName || getRepoBasename(run.repoPath);
    const workflowName = run.workflowGraph?.name;

    return (
      <div
        key={run.id}
        onClick={() => onSelectRun(run.id)}
        className={`group relative flex items-center gap-2 px-2.5 py-2 rounded-lg cursor-pointer transition-colors ${
          isSelected
            ? 'bg-white/[0.08] text-zinc-100'
            : 'text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200'
        }`}
      >
        <span
          title={st.label}
          className={`w-1.5 h-1.5 rounded-full shrink-0 ${st.dot} ${
            st.pulse ? 'animate-pulse' : ''
          }`}
        />

        <div className="min-w-0 flex-1">
          <div
            className={`text-[12.5px] truncate leading-snug ${
              isSelected ? 'text-zinc-100 font-medium' : 'text-zinc-300'
            }`}
          >
            {run.title || run.instruction}
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 text-[10.5px] text-zinc-500">
            <span className="truncate font-mono-code">{repoName}</span>
            <span className="text-zinc-700">·</span>
            {run.deliveryFailures?.length ? <span className="shrink-0 text-amber-300">等待处理</span>
              : <span className="shrink-0">{st.label}</span>}
            {workflowName && <span title={workflowName}
              className="min-w-0 max-w-[98px] truncate rounded border border-white/[0.06] bg-white/[0.04] px-1 text-[9.5px] text-zinc-500">
              {workflowName}
            </span>}
          </div>
        </div>

        <button
          type="button"
          title="删除任务"
          onClick={(e) => {
            e.stopPropagation();
            onDeleteRun(run.id);
          }}
          className="opacity-0 group-hover:opacity-100 p-1 rounded-md text-zinc-500 hover:text-rose-400 hover:bg-white/[0.06] transition-all shrink-0"
        >
          <Trash2 className="w-3 h-3" />
        </button>
      </div>
    );
  };

  return (
    <aside className="w-[240px] shrink-0 h-full bg-[#0d0d0f] border-r border-white/[0.06] flex flex-col select-none">
      {/* Top Action: New Task */}
      <div className="p-2.5">
        <button
          type="button"
          onClick={onNewTask}
          className={`w-full flex items-center gap-2 px-3 py-2 rounded-lg text-[12.5px] font-medium transition-colors border ${
            selectedRunId === null
              ? 'bg-white/[0.1] border-white/[0.12] text-zinc-100'
              : 'bg-white/[0.05] hover:bg-white/[0.09] border-white/[0.06] text-zinc-200'
          }`}
        >
          <Plus className="w-3.5 h-3.5 text-zinc-300" />
          <span>新建任务</span>
        </button>
      </div>

      <div className="flex items-center gap-1.5 px-2.5 pb-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md border border-white/[0.07] bg-white/[0.035] px-2 focus-within:border-white/[0.2]">
          <Search className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
          <input value={query} onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索任务或仓库..." aria-label="搜索任务或仓库"
            className="min-w-0 flex-1 bg-transparent py-1.5 text-[11px] text-zinc-200 outline-none placeholder:text-zinc-500" />
          {query && <button type="button" aria-label="清除搜索" className="text-zinc-500 hover:text-zinc-100"
            onClick={() => setQuery('')}><X className="h-3.5 w-3.5" /></button>}
        </div>
        <button type="button" aria-pressed={groupByRepo}
          title={groupByRepo ? '按时间显示' : '按仓库分组'}
          aria-label={groupByRepo ? '按时间显示' : '按仓库分组'}
          onClick={() => setGroupByRepo(!groupByRepo)}
          className="shrink-0 rounded-md p-1.5 text-zinc-400 hover:bg-white/[0.07] hover:text-zinc-100">
          {groupByRepo ? <List className="h-4 w-4" /> : <Folder className="h-4 w-4" />}
        </button>
      </div>

      {/* Thread List */}
      <div className="flex-1 overflow-y-auto px-2 pb-2 space-y-0.5">
        <div className="px-2 py-1.5 flex items-center justify-between text-[11px] font-medium text-zinc-500">
          <span>任务线程</span>
          <span className="font-mono-code text-[10px] text-zinc-600">{visibleRuns.length}</span>
        </div>

        {visibleRuns.length === 0 ? (
          <div className="px-3 py-8 text-center text-[11.5px] text-zinc-600 leading-relaxed">
            {needle ? (onLoadOlder ? '已加载的任务中没有匹配项' : '未找到匹配的任务') : <>暂无任务记录<br />在右侧输入需求即可启动</>}
          </div>
        ) : (
          groupByRepo ? Array.from(repoGroups, ([key, group]) => {
            const expanded = !collapsed.has(key);
            const repo = group[0];
            const Chevron = expanded ? ChevronDown : ChevronRight;
            return (
              <section key={key}>
                <button type="button" aria-expanded={expanded} title={repo.repoPath}
                  onClick={() => setCollapsed((previous) => {
                    const next = new Set(previous);
                    if (expanded) next.add(key);
                    else next.delete(key);
                    return next;
                  })}
                  className="flex w-full items-center gap-1.5 rounded px-2 py-1.5 text-left text-[11px] text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-100">
                  <Chevron className="h-3 w-3 shrink-0" />
                  <Folder className="h-3.5 w-3.5 shrink-0" />
                  <span className="min-w-0 flex-1 truncate">{repo.repoName || getRepoBasename(repo.repoPath)}</span>
                  <span className="tabular-nums text-zinc-500">({group.length})</span>
                </button>
                {expanded && <div className="pl-2">{group.map(renderRun)}</div>}
              </section>
            );
          }) : visibleRuns.map(renderRun)
        )}
        {onLoadOlder && <button type="button" disabled={loadingHistory} onClick={onLoadOlder}
          className="w-full rounded py-2 text-[11px] text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-100">
          {loadingHistory ? '正在加载…' : needle ? '加载更早的任务并继续搜索' : '加载更早的任务'}
        </button>}
      </div>

      {/* Compact Bottom Bar: Environment Popover Pill + Settings */}
      <div
        ref={envRef}
        className="relative px-2.5 py-2 border-t border-white/[0.06] flex items-center justify-between gap-1.5"
      >
        {/* Environment Popover */}
        {envOpen && (
          <div className="absolute bottom-[calc(100%+6px)] left-2.5 right-2.5 z-40 rounded-xl bg-[#16161a] border border-white/[0.1] shadow-2xl p-3 space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-[11.5px] font-medium text-zinc-200">本地 CLI 环境</span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={onRefreshClis}
                  disabled={probingClis}
                  title="重新探测"
                  className="p-1 rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06]"
                >
                  <RefreshCw className={`w-3 h-3 ${probingClis ? 'animate-spin' : ''}`} />
                </button>
                <button
                  type="button"
                  onClick={() => setEnvOpen(false)}
                  className="p-1 rounded-md text-zinc-500 hover:text-zinc-200 hover:bg-white/[0.06]"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            </div>

            <div className="space-y-1.5">
              {cliStatuses.map((cli) => (
                <div
                  key={cli.name}
                  title={cli.resolvedPath || cli.hint || ''}
                  className="flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg bg-white/[0.03] border border-white/[0.05]"
                >
                  <div className="min-w-0">
                    <div className="text-[11.5px] font-mono-code font-medium text-zinc-200">
                      {cli.name}
                    </div>
                    <div className="text-[10px] text-zinc-500 truncate">
                      {cli.available ? cli.version : cli.hint || '未检测到'}
                    </div>
                  </div>
                  {cli.available ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  ) : (
                    <AlertCircle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        <button
          type="button"
          onClick={() => setEnvOpen((v) => !v)}
          className={`flex-1 min-w-0 inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11.5px] border transition-colors ${
            envOpen
              ? 'bg-white/[0.08] border-white/[0.12] text-zinc-100'
              : 'bg-white/[0.03] hover:bg-white/[0.06] border-white/[0.06] text-zinc-400 hover:text-zinc-200'
          }`}
        >
          <span
            className={`w-1.5 h-1.5 rounded-full shrink-0 ${
              allReady ? 'bg-emerald-400' : 'bg-amber-400'
            }`}
          />
          <span className="truncate">
            环境就绪 {readyCount}/{totalCount}
          </span>
        </button>

        <button
          type="button"
          onClick={onOpenSettings}
          title="Trio 设置"
          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11.5px] bg-white/[0.03] hover:bg-white/[0.07] border border-white/[0.06] text-zinc-400 hover:text-zinc-100 transition-colors shrink-0"
        >
          <Settings className="w-3.5 h-3.5" />
          <span>设置</span>
        </button>
      </div>
    </aside>
  );
};
