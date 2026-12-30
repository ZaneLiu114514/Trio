import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Bell, X } from 'lucide-react';
import { HeroComposer } from './components/HeroComposer';
import { ModelHub } from './components/ModelHub';
import { modelBudget } from '../electron/core/modelBudget.ts';
import { ModelAccess, ModelShelf, singleModelGraph, type AccessPage } from './components/ModelAccess';
import { WelcomePanel } from './components/WelcomePanel';
import { DeliveryFailureCard } from './components/DeliveryFailureCard';
import { InspectorDrawer } from './components/InspectorDrawer';
import { ProjectMemoryModal } from './components/ProjectMemoryModal';
import { SettingsModal } from './components/SettingsModal';
import type { UpdateState } from '../electron/core/updater.ts';
import { Sidebar } from './components/Sidebar';
import { SopLibraryModal } from './components/SopLibraryModal';
import { ThreadTimeline } from './components/ThreadTimeline';
import { TopTitlebar } from './components/TopTitlebar';
import { WorkflowCanvas, type WorkspaceView } from './components/WorkflowCanvas';
import { WorkflowShareModal } from './components/WorkflowShareModal';
import { WorkflowLibrary } from './components/WorkflowLibrary';
import { SopCaptureModal } from './components/SopCaptureModal';
import { CATALOG, routeWorkflow, supportsWorkflowSop, type RoutingMode } from '../electron/core/workflowCatalog.ts';
import { availableRouters } from '../electron/core/routingModels.ts';
import type { WorkflowSwitchProps } from './components/WorkflowSwitchMenu';
import { buildGraphFromLegacyConfig, BUILTIN_WORKFLOW_TEMPLATES, WORKFLOW_NODES, type WorkflowGraph } from '../electron/core/workflowGraph.ts';
import type { InspectorTab } from './constants/ui';
import type {
  AiHubApi,
  AppPersistedConfig,
  AutomationSwitches,
  ChannelMode,
  CliToolStatus,
  DesktopToastPayload,
  ImageAttachment,
  ModelSpec,
  SopLibraryEdit,
  SopPlaybook,
  TaskRun,
  TelemetryEvent,
} from './types/ipc';

export const App: React.FC = () => {
  const [ready, setReady] = useState(false);
  const [welcome, setWelcome] = useState(false);
  const [modelHub,setModelHub] = useState<{ page:AccessPage; pick?:(id:string) => void }>();
  const [skipSop, setSkipSop] = useState(false);
  const dismissWelcome = () => {
    localStorage.setItem('trio.welcome.seen', '1');
    setWelcome(false);
  };
  const [config, setConfig] = useState<AppPersistedConfig | null>(null);
  const [allModels, setAllModels] = useState<ModelSpec[]>([]);
  const [builtinModels, setBuiltinModels] = useState<ModelSpec[]>([]);
  const [cliStatuses, setCliStatuses] = useState<CliToolStatus[]>([]);
  const [probingClis, setProbingClis] = useState(false);

  const [runs, setRuns] = useState<TaskRun[]>([]);
  const [olderThan, setOlderThan] = useState<Pick<TaskRun, 'createdAt' | 'id'>>();
  const [loadingHistory, setLoadingHistory] = useState(false);
  function updateHistoryCursor(page: TaskRun[]) {
    const last = page.at(-1);
    setOlderThan(last && page.length === 60 ? { id: last.id, createdAt: last.createdAt } : undefined);
  }
  async function loadOlderRuns() {
    if (!olderThan || loadingHistory) return;
    setLoadingHistory(true);
    try {
      const page = await window.aiHub.listRuns(60, olderThan);
      setRuns(current => {
        const known = new Set(current.map(run => run.id));
        return [...current, ...page.filter(run => !known.has(run.id))];
      });
      updateHistoryCursor(page);
    } catch (error) {
      setBanner({ kind: 'error', text: '加载历史任务失败：' + String(error) });
    } finally {
      setLoadingHistory(false);
    }
  }
  const [sops, setSops] = useState<SopPlaybook[]>([]);
  const [sopDraft, setSopDraft] = useState<{ runId: string; draft: SopPlaybook } | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [eventsByRun, setEventsByRun] = useState<Record<string, TelemetryEvent[]>>({});

  // Draft new task state
  const [draftRepoPath, setDraftRepoPath] = useState('');
  const [draftInstruction, setDraftInstruction] = useState('');
  const [acceptance, setAcceptance] = useState<NonNullable<TaskRun['acceptance']>>({ criteria: '', command: '' });
  const [draftAttachments, setDraftAttachments] = useState<ImageAttachment[]>([]);
  const [draftPinnedFiles, setDraftPinnedFiles] = useState<string[]>([]);
  const [view, setView] = useState<WorkspaceView>('dialogue');
  const [draftGraph, setDraftGraph] = useState<WorkflowGraph>(() => structuredClone(BUILTIN_WORKFLOW_TEMPLATES[0]));
  const [routing, setRouting] = useState<RoutingMode>('manual');
  const [showLibrary, setShowLibrary] = useState(false);
  const [fileCount, setFileCount] = useState(0);

  // Minimalist 3-zone layout state
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('diff');
  const [workflowModal, setWorkflowModal] = useState<{ mode: 'import' | 'share'; graph: WorkflowGraph; repoPath: string }>();
  const [sopModalOpen, setSopModalOpen] = useState(false);
  const [memoryModalRepoPath, setMemoryModalRepoPath] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState<'channels' | 'models_system' | null>(null);
  const [update, setUpdate] = useState<UpdateState>();
  const [dismissedUpdate, setDismissedUpdate] = useState<string>();
  useEffect(() => {
    if (!window.aiHub?.onUpdateState) return;
    const unsubscribe = window.aiHub.onUpdateState(setUpdate);
    void window.aiHub.updateApp('status').then(state => setUpdate(previous => previous ?? state));
    return unsubscribe;
  }, []);
  const [launching, setLaunching] = useState(false);
  const [banner, setBanner] = useState<{ kind: 'error' | 'info'; text: string } | null>(null);

  const activeRun = useMemo(
    () => runs.find((r) => r.id === selectedRunId) || null,
    [runs, selectedRunId],
  );

  const waitingRun = runs.find(run => run.id !== selectedRunId && run.deliveryFailures?.length);

  const handleSelectFromToast = useCallback((payload: DesktopToastPayload) => {
    if (payload.runId) {
      setSelectedRunId(payload.runId);
      void window.aiHub.getRun(payload.runId).then((run) => {
        if (run) setRuns((prev) => prev.some((item) => item.id === run.id) ? prev : [run, ...prev]);
      }).catch(() => {});
    }
    if (payload.inspectorTab) {
      setInspectorTab(payload.inspectorTab);
      setInspectorOpen(true);
    }
  }, []);

  // Bootstrap on mount
  useEffect(() => {
    let mounted = true;
    const init = async () => {
      if (!window.aiHub) return;
      try {
        const boot = await window.aiHub.getBootstrap();
        if (!mounted) return;
        setConfig(boot.config);
        setWelcome(!boot.runs.length && !boot.config.lastRepoPath && !boot.config.activeWorkflowGraph
          && !boot.config.customModels.length && !boot.config.modelLibrary?.services.length
          && !Object.keys(boot.config.modelRoutes ?? {}).length
          && !Object.entries(boot.config.credentials).some(([key,value]) => key.endsWith('ApiKey') && value)
          && !localStorage.getItem('trio.welcome.seen'));
        if (boot.config.activeWorkflowGraph) setDraftGraph(boot.config.activeWorkflowGraph);
        setRouting(boot.config.workflowRouting ?? (boot.config.activeWorkflowGraph ? 'manual' : 'auto'));
        setAllModels(boot.allModels);
        setBuiltinModels(boot.builtinModels);
        setCliStatuses(boot.cliStatuses);
        setRuns(boot.runs);
        updateHistoryCursor(boot.runs);
        setSops(boot.sops || []);
        setDraftRepoPath(boot.config.lastRepoPath || '');
        setReady(true);
      } catch (err) {
        setBanner({
          kind: 'error',
          text: `初始化失败: ${err instanceof Error ? err.message : String(err)}`,
        });
        setReady(true);
      }
    };
    void init();
    return () => {
      mounted = false;
    };
  }, []);

  // Subscribe to live IPC push events
  useEffect(() => {
    if (!window.aiHub) return;
    const offRun = window.aiHub.onRunUpdated((updated) => {
      setRuns((prev) => {
        const exists = prev.some((r) => r.id === updated.id);
        return exists
          ? prev.map((r) => (r.id === updated.id ? updated : r))
          : [updated, ...prev];
      });
    });

    const offTel = window.aiHub.onTelemetry((evt) => {
      setEventsByRun((prev) => {
        const list = prev[evt.runId] || [];
        if (evt.id && list.some((x) => x.id === evt.id)) return prev;
        return {
          ...prev,
          [evt.runId]: [...list, evt].slice(-1000),
        };
      });
    });

    const offAttn = window.aiHub.onAttentionNeeded((payload) => {
      if (payload.title === '模型交付失败') return;
      setBanner({ kind: 'info', text: `${payload.title}：${payload.body}` });
      setSelectedRunId((curr) => {
        if (curr === payload.runId) {
          if (payload.title.includes('方案')) {
            setInspectorTab('plan');
            setInspectorOpen(true);
          } else {
            setInspectorTab('audit');
            setInspectorOpen(true);
          }
        }
        return curr;
      });
    });

    const offToastClicked = window.aiHub.onToastClicked(handleSelectFromToast);

    return () => {
      offRun();
      offTel();
      offAttn();
      offToastClicked();
    };
  }, [handleSelectFromToast]);

  // Load persisted telemetry when switching selected run
  useEffect(() => {
    if (!selectedRunId || !window.aiHub) return;
    let cancelled = false;
    void window.aiHub.listEvents(selectedRunId, 1000).then((evts) => {
      if (!cancelled) {
        setEventsByRun((prev) => {
          // Retain events delivered by IPC while the history query was in flight.
          const latestId = evts.at(-1)?.id ?? 0;
          const live = (prev[selectedRunId] ?? []).filter(evt => evt.id == null || evt.id > latestId);
          return { ...prev, [selectedRunId]: [...evts, ...live].slice(-1000) };
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [selectedRunId]);

  useEffect(() => {
    setFileCount(0);
    if (!draftRepoPath.trim() || routing !== 'auto' || activeRun || !window.aiHub) return;
    let current = true;
    const timer = setTimeout(() => {
      void window.aiHub.listRepoFiles(draftRepoPath.trim(), '', 500).then(files => {
        if (current) setFileCount(files.length);
      }).catch(() => {});
    }, 350);
    return () => { current = false; clearTimeout(timer); };
  }, [draftRepoPath, routing, activeRun]);

  const route = useMemo(() => routeWorkflow({ instruction: [draftInstruction, acceptance.privateCriteria ? undefined : acceptance.criteria].filter(Boolean).join('\n'), pinnedFiles: draftPinnedFiles,
    attachments: draftAttachments.length, fileCount, budget: config?.defaultSwitches.maxAgentCallsPerRun }),
    [draftInstruction, acceptance.criteria, acceptance.privateCriteria, draftPinnedFiles, draftAttachments.length, fileCount, config?.defaultSwitches.maxAgentCallsPerRun]);
  const router = config?.routingModelId && !Object.values(config.defaultRoleBindings).some(binding => binding.channel === 'dry_run_sim')
    && (config.defaultSwitches.maxAgentCallsPerRun ?? 36) > 3 ? availableRouters(allModels, config.credentials, config.modelRoutes, config.modelLibrary).find(model => model.id === config.routingModelId) : undefined;
  const selectedGraph = routing === 'auto' ? route.graph : draftGraph;
  const displayRepoPath = activeRun?.repoPath ?? draftRepoPath;
  const displayGraph = useMemo(() => activeRun
    ? activeRun.workflowGraph ?? buildGraphFromLegacyConfig(activeRun.stageConfig, activeRun.topology, activeRun.roleBindings, activeRun.switches)
    : selectedGraph, [activeRun, selectedGraph]);

  const currentBatchChannel = useMemo<ChannelMode | 'mixed'>(() => {
    const mode = (channel: ChannelMode) => channel === 'dry_run_sim' ? 'dry_run_sim' : 'model';
    const inherited = new Set(Object.values(config?.defaultRoleBindings ?? {}).map(binding => mode(binding.channel)));
    const fallback: ChannelMode | 'mixed' = inherited.size > 1 ? 'mixed' : [...inherited][0] ?? 'model';
    const channels = new Set<ChannelMode | 'mixed'>(selectedGraph.nodes.flatMap((node) => {
      if (node.kind === 'delivery_output') return [node.config.finalAuditorChannel ? mode(node.config.finalAuditorChannel) : fallback];
      if (Object.hasOwn(WORKFLOW_NODES[node.kind].config, 'modelSpecId')) return [node.config.channel ? mode(node.config.channel) : fallback];
      return [];
    }));
    return channels.size > 1 ? 'mixed' : [...channels][0] ?? fallback;
  }, [config?.defaultRoleBindings, selectedGraph]);

  const handleRefreshClis = useCallback(async () => {
    if (!window.aiHub) return;
    setProbingClis(true);
    try {
      const list = await window.aiHub.probeClis();
      setCliStatuses(list);
    } finally {
      setProbingClis(false);
    }
  }, []);

  const handlePickRepo = useCallback(async () => {
    if (!window.aiHub) return;
    const chosen = await window.aiHub.chooseRepo();
    if (chosen) {
      if (chosen !== draftRepoPath) setAcceptance({ criteria: '', command: '' });
      setDraftRepoPath(chosen);
      setDraftPinnedFiles([]);
    }
  }, [draftRepoPath]);

  const persistDefaults = useCallback(async (partial: Partial<AppPersistedConfig>) => {
    try {
      const result = await window.aiHub.saveConfig(partial);
      setConfig(result.config);
      if (result.warning) setBanner({ kind: 'error', text: result.warning });
    } catch (error) {
      setBanner({ kind: 'error', text: `保存工作流设置失败：${String(error)}` });
    }
  }, []);

  const activateGraph = (graph: WorkflowGraph) => {
    const nextGraph = structuredClone(graph);
    setRouting('manual');
    setDraftGraph(nextGraph);
    if (activeRun) {
      setSelectedRunId(null);
      setView('dialogue');
    }
    void persistDefaults({ activeWorkflowGraph: nextGraph, workflowRouting: 'manual' });
  };

  const handleBatchChannelChange = (channel: ChannelMode) => {
    if (!config) return;
    const nextGraph = { ...draftGraph, nodes: draftGraph.nodes.map((node) => {
      const nextChannel: ChannelMode = channel === 'dry_run_sim' ? channel : 'model';
      if (node.kind === 'delivery_output') return { ...node, config: { ...node.config, finalAuditorChannel: nextChannel } };
      if (!Object.hasOwn(WORKFLOW_NODES[node.kind].config, 'modelSpecId')) return node;
      return { ...node, config: { ...node.config, channel: nextChannel } };
    }) };
    const defaultRoleBindings: AppPersistedConfig['defaultRoleBindings'] = { ...config.defaultRoleBindings };
    for (const slot of Object.values(defaultRoleBindings)) {
      defaultRoleBindings[slot.slotId] = { ...slot, channel };
    }
    setConfig((current) => current && { ...current, defaultRoleBindings });
    if (routing === 'auto') {
      void persistDefaults({ workflowRouting: 'auto', defaultRoleBindings });
    } else {
      setDraftGraph(nextGraph);
      void persistDefaults({ activeWorkflowGraph: nextGraph, defaultRoleBindings });
    }
  };

  const handleToggleSwitch = (key: keyof AutomationSwitches, value: boolean | number) => {
    if (!config) return;
    const defaultSwitches = { ...config.defaultSwitches, [key]: value };
    setConfig((current) => current && { ...current, defaultSwitches });
    void persistDefaults({ defaultSwitches });
  };

  const showWorkflowView = (nextView: 'canvas' | 'split') => {
    if (!activeRun && routing === 'auto') activateGraph(selectedGraph);
    if (nextView === 'canvas' && activeRun) activateGraph({ ...displayGraph, id: crypto.randomUUID() });
    setView(nextView);
  };

  const createWorkflow = () => {
    activateGraph({ id: crypto.randomUUID(), name: '未命名工作流', nodes: [], edges: [] });
    setView('canvas');
  };

  const importWorkflow = (graph: WorkflowGraph, warnings: string[]) => {
    activateGraph({ ...graph, id: crypto.randomUUID() });
    setWorkflowModal(undefined);
    setBanner({ kind: 'info', text: warnings.join(' ') || '工作流已导入并激活。' });
  };

  const workflowSwitch: WorkflowSwitchProps = {
    graph: selectedGraph, library: config?.savedWorkflowGraphs ?? [], channel: currentBatchChannel,
    automatic: routing === 'auto', route, routerName: router?.displayName,
    onAuto: () => {
      setRouting('auto');
      setView('dialogue');
      void persistDefaults({ workflowRouting: 'auto' });
    },
    onLibrary: () => setShowLibrary(true),
    onSelect: activateGraph, onSetChannel: handleBatchChannelChange, onShowView: showWorkflowView,
    onCreate: createWorkflow, onImport: () => setWorkflowModal({ mode: 'import', graph: draftGraph, repoPath: draftRepoPath }),
    onShare: () => setWorkflowModal({ mode: 'share', graph: displayGraph, repoPath: displayRepoPath }),
  };

  const handleLaunch = useCallback(async (explicitGraph?: WorkflowGraph) => {
    if (!window.aiHub || !config || launching) return;
    if (!draftInstruction.trim()) {
      setBanner({ kind: 'error', text: '请输入研发任务或自动化运维指令。' });
      return;
    }
    setLaunching(true);
    setBanner(null);
    try {
      const created = await window.aiHub.createRun({
        instruction: draftInstruction.trim(),
        acceptance: acceptance.criteria.trim() || acceptance.command.trim() ? acceptance : undefined,
        repoPath: draftRepoPath.trim(),
        topology: config.defaultTopology,
        roleBindings: config.defaultRoleBindings,
        switches: config.defaultSwitches,
        attachments: draftAttachments.length ? draftAttachments : undefined,
        pinnedFiles: draftPinnedFiles.length ? draftPinnedFiles : undefined,
        ...(routing === 'auto' && !explicitGraph ? { autoRoute: { fileCount, skipSop } } : { workflowGraph: explicitGraph ?? selectedGraph }),
      });
      setRuns((prev) => prev.some((run) => run.id === created.id) ? prev : [created, ...prev]);
      setSelectedRunId(created.id);
      // Routing and repository setup can finish after the next draft is started.
      setDraftInstruction(current => current === draftInstruction ? '' : current);
      setSkipSop(current => current === skipSop ? false : current);
      setAcceptance(current => current === acceptance ? { criteria: '', command: '' } : current);
      setDraftAttachments(current => current === draftAttachments ? [] : current);
      setDraftPinnedFiles(current => current === draftPinnedFiles ? [] : current);
    } catch (err) {
      setBanner({
        kind: 'error',
        text: `启动任务失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setLaunching(false);
    }
  }, [config, draftAttachments, selectedGraph, draftInstruction, draftPinnedFiles, draftRepoPath, routing, fileCount, skipSop, acceptance, launching]);

  const saveGraph = useCallback(async (draft: WorkflowGraph) => {
    const graph = CATALOG.some((template) => template.id === draft.id)
      ? { ...draft, id: crypto.randomUUID() } : draft;
    const result = await window.aiHub.saveConfig({
      activeWorkflowGraph: graph, workflowRouting: 'manual',
      savedWorkflowGraphs: [...(config?.savedWorkflowGraphs ?? []).filter((item) => item.id !== graph.id), graph],
    });
    setConfig(result.config);
    setDraftGraph(result.config.activeWorkflowGraph ?? graph);
    setRouting('manual');
  }, [config?.savedWorkflowGraphs]);

  async function handleMergeRun() {
    if (!activeRun) return;
    try {
      const result = await window.aiHub.mergeRun(activeRun.id, activeRun.finalDiffSha ?? activeRun.deliveryEvidence?.sha ?? '');
      if (result.status !== 'completed_merged') {
        setInspectorTab('diff');
        setInspectorOpen(true);
        setBanner({ kind: 'info', text: result.statusMessage });
      }
    } catch (error) {
      setBanner({ kind: 'error', text: '合并失败：' + String(error) });
    }
  }

  const handleRevertRun = useCallback(async (runId: string) => {
    if (!window.aiHub) return;
    try {
      const updated = await window.aiHub.revertRun(runId);
      setRuns((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
      setBanner({
        kind: 'info',
        text: `已通过 git revert 安全撤销合并提交${updated.revertedCommitSha ? ` (${updated.revertedCommitSha.slice(0, 8)})` : ''}。`,
      });
    } catch (err) {
      setBanner({
        kind: 'error',
        text: `撤销合并失败：${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }, []);

  const applyMessageAction = useCallback(
    async (action: () => Promise<TaskRun>, errorLabel: string): Promise<boolean> => {
      try {
        const updated = await action();
        setRuns((prev) => prev.map((run) =>
          run.id === updated.id && run.updatedAt < updated.updatedAt ? updated : run,
        ));
        setBanner(null);
        return true;
      } catch (err) {
        setBanner({
          kind: 'error',
          text: `${errorLabel}：${err instanceof Error ? err.message : String(err)}`,
        });
        return false;
      }
    },
    [],
  );
  const handleStopRun = () => {
    if (activeRun) void applyMessageAction(() => window.aiHub.pauseRun(activeRun.id), '停止任务失败');
  };
  const handleSendMessage = (runId: string, payload: Parameters<AiHubApi['sendRunMessage']>[1]) =>
    applyMessageAction(() => window.aiHub.sendRunMessage(runId, payload), '发送消息失败');
  const handleUpdateQueuedMessage = (runId: string, id: string, patch: Parameters<AiHubApi['updateQueuedMessage']>[2]) =>
    applyMessageAction(() => window.aiHub.updateQueuedMessage(runId, id, patch), '更新排队消息失败');
  const handleRemoveQueuedMessage = (runId: string, id: string) =>
    applyMessageAction(() => window.aiHub.removeQueuedMessage(runId, id), '删除排队消息失败');
  const handleSteerQueuedMessage = (runId: string, id: string) =>
    applyMessageAction(() => window.aiHub.steerQueuedMessage(runId, id), '立即插话失败');

  const handleDeleteRun = useCallback(
    async (runId: string) => {
      if (!window.aiHub) return;
      try {
        await window.aiHub.deleteRun(runId);
      } catch (error) {
        setBanner({ kind: 'error', text: '删除任务失败，' + String(error) });
        return;
      }
      setRuns((prev) => prev.filter((r) => r.id !== runId));
      if (selectedRunId === runId) {
        setSelectedRunId(null);
        setInspectorOpen(false);
      }
    },
    [selectedRunId],
  );

  const probeGeneration = useRef(0);
  const handleSaveSettings = useCallback(async (partial: Partial<AppPersistedConfig>) => {
    if (!window.aiHub) return;
    const res = await window.aiHub.saveConfig(partial);
    setConfig(res.config);
    setAllModels(res.allModels);
    const request = ++probeGeneration.current;
    void window.aiHub.probeClis().then(clis => {
      if (request === probeGeneration.current) setCliStatuses(clis);
    }).catch(() => {
      if (request === probeGeneration.current) setBanner({kind:'error', text:'设置已保存，未能刷新本地 CLI 状态。'});
    });
    setBanner(res.warning
      ? { kind: 'error', text: res.warning }
      : { kind: 'info', text: '设置已保存，正在刷新本地 CLI 状态。' });
  }, []);

  const refreshSops = useCallback(async () => {
    if (!window.aiHub) return;
    const list = await window.aiHub.listSops();
    setSops(list);
  }, []);

  const handleExportSopSkill = useCallback(async (sopId: string): Promise<string> => {
    if (!window.aiHub) return '';
    return window.aiHub.exportSopSkill(sopId);
  }, []);

  const handleImportSopSkill = useCallback(
    async (markdown: string) => {
      if (!window.aiHub) return;
      const imported = await window.aiHub.importSopSkill(markdown);
      await refreshSops();
      setBanner({
        kind: 'info',
        text: `已导入「${imported.name}」。请检查步骤后在技能库中手动授权。`,
      });
    },
    [refreshSops],
  );

  const handleUpsertSop = useCallback(
    async (edit: SopLibraryEdit) => {
      if (!window.aiHub) return;
      try { await window.aiHub.upsertSop(edit); }
      finally { await refreshSops(); }
    },
    [refreshSops],
  );

  const handleDeleteSop = useCallback(
    async (sopId: string) => {
      if (!window.aiHub) return;
      await window.aiHub.deleteSop(sopId);
      await refreshSops();
    },
    [refreshSops],
  );

  const saveRunSop = useCallback(
    async (runId: string, options?: { name: string; checks: number[] }, prefill?: boolean) => {
      if (!window.aiHub) return;
      const res = await window.aiHub.promoteRunToSop(runId, options);
      setRuns((prev) => prev.map((r) => (r.id === res.run.id ? res.run : r)));
      setSopDraft(null);
      if (prefill) {
        setSelectedRunId(null);
        setDraftRepoPath(res.run.repoPath);
        setDraftInstruction(res.sop.name);
        setRouting('auto');
        setView('dialogue');
      }
      await refreshSops();
      setBanner({ kind: 'info', text: `已保存并授权 SOP「${res.sop.name}」${prefill ? ' · 确认后发送新任务' : ''}` });
    },
    [refreshSops],
  );

  const handlePromoteRunToSop = async (run: TaskRun) => {
    try {
      if (run.executionMode === 'workflow_graph') {
        setSopDraft({ runId: run.id, draft: await window.aiHub.previewWorkflowSop(run.id) });
      } else await saveRunSop(run.id);
    } catch (error) {
      setBanner({ kind: 'error', text: String(error) });
    }
  };

  const handleAuthorizeSopSuggestion = useCallback(
    async (runId: string) => {
      if (!window.aiHub) return;
      const res = await window.aiHub.authorizeSopSuggestion(runId);
      setRuns((prev) => prev.map((r) => (r.id === res.run.id ? res.run : r)));
      await refreshSops();
      setBanner({
        kind: 'info',
        text: `已授权「${res.sop.name}」，后续同类任务将直派 DeepSeek 执行。`,
      });
    },
    [refreshSops],
  );

  const handleDismissSopSuggestion = useCallback(
    async (runId: string, ignoreForever?: boolean) => {
      if (!window.aiHub) return;
      const updated = await window.aiHub.dismissSopSuggestion(runId, ignoreForever);
      setRuns((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
      if (ignoreForever) {
        await refreshSops();
      }
    },
    [refreshSops],
  );

  const handleUpgradeSopVersion = useCallback(
    async (runId: string) => {
      if (!window.aiHub) return;
      const res = await window.aiHub.upgradeSopVersion(runId);
      setRuns((prev) => prev.map((r) => (r.id === res.run.id ? res.run : r)));
      await refreshSops();
      setBanner({
        kind: 'info',
        text: `SOP「${res.sop.name}」已升级至 v${res.sop.version}。`,
      });
    },
    [refreshSops],
  );

  const authorizedSopCount = useMemo(
    () => sops.filter((s) => s.authorizedForDeepseek && !s.ignoredByUser).length,
    [sops],
  );
  const [sopPreview, setSopPreview] = useState<string>();
  useEffect(() => {
    setSopPreview(undefined);
    if (activeRun || !window.aiHub || routing !== 'auto' || !authorizedSopCount || !draftInstruction.trim()
      || (!router && !supportsWorkflowSop(route.graph)) || draftAttachments.length || config?.defaultSwitches.enableAutoSopRouting === false) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void window.aiHub.previewSopMatch(draftInstruction, draftRepoPath, acceptance.criteria)
        .then(match => { if (!cancelled) setSopPreview(match); }).catch(() => {});
    }, 180);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [activeRun, routing, authorizedSopCount, sops, draftInstruction, draftRepoPath, draftAttachments.length, route.graph, router, config, acceptance.criteria]);

  const openInspectorOn = useCallback((tab: InspectorTab) => {
    setInspectorTab(tab);
    setInspectorOpen(true);
  }, []);

  const startPractice = async () => {
    if (launching) return;
    setLaunching(true);
    setBanner(null);
    try {
      const created = await window.aiHub.startPractice();
      setRuns(previous => previous.some(run => run.id === created.id) ? previous : [created, ...previous]);
      setSelectedRunId(created.id);
      setView('split');
      setInspectorOpen(false);
      dismissWelcome();
    } catch (error) {
      setBanner({ kind: 'error', text: '启动练习失败，请检查本机 Git 和磁盘权限。' + String(error) });
    } finally {
      setLaunching(false);
    }
  };

  const currentEvents = selectedRunId ? eventsByRun[selectedRunId] || [] : [];

  if (!ready || !config) {
    return (
      <div className="h-screen w-screen bg-[#0d0d0f] flex items-center justify-center text-zinc-500 text-[12.5px]">
        正在初始化 Trio...
      </div>
    );
  }

  return (
    <ModelAccess.Provider value={pick => setModelHub({ page:'api',pick })}>
    <div className="h-screen w-screen flex flex-col bg-[#0d0d0f] text-zinc-200 overflow-hidden">
      {/* Top Custom Draggable Frameless Titlebar */}
      <TopTitlebar
        onOpenProject={setMemoryModalRepoPath}
        sidebarOpen={sidebarOpen}
        inspectorOpen={inspectorOpen}
        activeRun={activeRun}
        draftRepoPath={draftRepoPath}
        onToggleSidebar={() => setSidebarOpen((v) => !v)}
        onToggleInspector={() => setInspectorOpen((v) => !v)}
        onOpenBudgetInspector={() => openInspectorOn('nodes')}
        onPauseRun={view === 'canvas' ? handleStopRun : undefined}
        onResumeRun={() => activeRun && void window.aiHub.resumeRun(activeRun.id)
          .catch(error => setBanner({ kind: 'error', text: String(error) }))}
        onMergeRun={handleMergeRun}
        onRevertRun={() => activeRun && void handleRevertRun(activeRun.id)}
      />

      {/* Main 3-Zone Workspace */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* Zone 1: Left Collapsible Sidebar */}
        {sidebarOpen && (
          <Sidebar
            onLoadOlder={olderThan ? loadOlderRuns : undefined}
            loadingHistory={loadingHistory}
            runs={runs}
            selectedRunId={selectedRunId}
            cliStatuses={cliStatuses}
            probingClis={probingClis}
            onSelectRun={(id) => {
              setSelectedRunId(id);
              setBanner(null);
            }}
            onNewTask={() => {
              setSelectedRunId(null);
              setView('dialogue');
              setWelcome(false);
              setSkipSop(false);
              setInspectorOpen(false);
              setBanner(null);
            }}
            onDeleteRun={(id) => void handleDeleteRun(id)}
            onRefreshClis={() => void handleRefreshClis()}
            onOpenSettings={() => setSettingsOpen('channels')}
          />
        )}

        {/* Zone 2: Center Canvas */}
        <main className="flex-1 min-w-0 h-full bg-[#121215] flex flex-col overflow-hidden relative">
          {waitingRun && (
            <button type="button" onClick={() => setSelectedRunId(waitingRun.id)}
              className="shrink-0 truncate text-left px-4 py-2 bg-amber-300/10 text-amber-200 text-xs hover:underline">
              其他任务的模型交付失败，点击处理：{waitingRun.title || waitingRun.instruction}
            </button>
          )}
          {!!activeRun?.deliveryFailures?.length && (
            <div className="shrink-0 max-h-[45%] overflow-y-auto">
              {activeRun.deliveryFailures.map(failure => (
                <DeliveryFailureCard key={failure.id} runId={activeRun.id} failure={failure}
                  onSettings={() => setMemoryModalRepoPath(activeRun.repoPath)} />
              ))}
            </div>
          )}
          {update?.latest && ['available', 'ready'].includes(update.phase) &&
            dismissedUpdate !== `${update.latest}-${update.phase}` && !settingsOpen && (
            <div className="flex items-center gap-3 border-b border-violet-300/15 bg-violet-400/10 px-4 py-2 text-xs text-violet-100">
              <span className="flex-1">Trio v{update.latest} {update.phase === 'ready' ? '已下载并通过校验' : '现已发布'}</span>
              <button className="font-semibold hover:underline" onClick={() => setSettingsOpen('models_system')}>查看更新</button>
              <button className="text-zinc-400 hover:text-white" onClick={() => setDismissedUpdate(`${update.latest}-${update.phase}`)}>稍后</button>
            </div>
          )}
          {/* Subtle Notification / Error Toast Strip */}
          {(banner || activeRun?.errorMessage) && (
            <div
              className={`px-4 py-2 border-b text-[12px] flex items-center justify-between gap-2 shrink-0 ${
                banner?.kind === 'error' || (!banner && activeRun?.errorMessage)
                  ? 'bg-rose-500/[0.08] border-rose-500/20 text-rose-200'
                  : 'bg-white/[0.04] border-white/[0.07] text-zinc-200'
              }`}
            >
              <div className="flex items-center gap-2 min-w-0">
                {banner?.kind === 'error' || (!banner && activeRun?.errorMessage) ? (
                  <AlertCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                ) : (
                  <Bell className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                )}
                <span className="truncate">{banner ? banner.text : activeRun?.errorMessage}</span>
              </div>
              {banner && (
                <button
                  type="button"
                  onClick={() => setBanner(null)}
                  className="p-0.5 rounded hover:bg-white/10 shrink-0 text-zinc-400 hover:text-zinc-100"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          )}

          {activeRun?.practice && <div data-practice-guide className="flex shrink-0 flex-wrap items-center gap-3 border-b border-emerald-300/20 bg-emerald-300/5 px-4 py-3 text-xs text-emerald-200">
            <strong>新手体验 · 模拟模型</strong>
            <span>{activeRun.status === 'ready_to_merge' ? '体验完成。选中画布上的编码节点，还可以试试局部重跑。'
              : activeRun.deliveryEvidence ? '查看文件差异，再回到对话里确认是否符合条件。' : '点击画布节点查看各自的分工与输出。'}</span>
            {activeRun.finalDiffPatch && <button className="font-medium underline" onClick={() => openInspectorOn('diff')}>查看文件差异</button>}
            <button className="ml-auto underline" onClick={() => { setSelectedRunId(null); setView('dialogue'); setInspectorOpen(false); }}>返回新任务</button>
          </div>}
          <div className={`flex-1 min-h-0 min-w-0 flex overflow-hidden ${view === 'split' ? 'flex-col xl:flex-row' : ''}`}>
            {view !== 'dialogue' && (
              <div className={view === 'split'
                ? 'basis-[52%] min-w-0 min-h-0 border-b xl:border-b-0 xl:border-r border-white/10'
                : 'flex-1 min-w-0 min-h-0'}>
                <WorkflowCanvas key={activeRun?.id ?? selectedGraph.id} graph={displayGraph}
                  library={config?.savedCustomNodes ?? []} onUpdateLibrary={async (savedCustomNodes) => {
                    const result = await window.aiHub.saveConfig({ savedCustomNodes });
                    setConfig(result.config);
                  }}
                  run={activeRun} models={allModels} full={view === 'canvas'}
                  repoPath={displayRepoPath} instruction={draftInstruction} launching={launching}
                  onChange={(graph) => { setRouting('manual'); setDraftGraph(graph); }} onActivate={activateGraph} onSave={saveGraph} onPickRepo={() => void handlePickRepo()}
                  onResourcesImported={() => { void window.aiHub.getConfig().then(({ config }) => setConfig(config)); }}
                  onImport={importWorkflow} onOpenImport={workflowSwitch.onImport} onOpenShare={workflowSwitch.onShare}
                  onCaptureSop={() => activeRun && void handlePromoteRunToSop(activeRun)}
                  onRerunNode={async nodeId => { if (activeRun) await window.aiHub.rerunNode(activeRun.id, nodeId); }}
                  onInstruction={setDraftInstruction} onLaunch={() => void handleLaunch()} onView={setView}
                  onApprove={(replan) => activeRun && void window.aiHub.approvePlan(activeRun.id, { replan })}
                  onArbitrate={(retry) => activeRun && void window.aiHub.resolveArbitration(activeRun.id,
                    retry ? 'retry_more_loops' : 'force_pass_round')} />
              </div>
            )}
            {view !== 'canvas' && <div className="flex-1 min-h-0 min-w-0 overflow-hidden">
            {activeRun === null && welcome ? <WelcomePanel busy={launching} onSkip={dismissWelcome}
              onStart={() => void startPractice()} onConnect={page => setModelHub({page})}
              onOpen={() => { dismissWelcome(); void handlePickRepo(); }} /> : activeRun === null ? (
              <HeroComposer
                shelf={<ModelShelf config={config} models={allModels} statuses={cliStatuses} onOpen={page => setModelHub({page})}
                  selected={routing === 'manual' && draftGraph.name.startsWith('单模型 · ') ? draftGraph.nodes.find(n => n.kind === 'coder')?.config.modelSpecId : undefined}
                  onUse={model => activateGraph(singleModelGraph(model))}/>}
                budget={config.defaultSwitches.maxAgentCallsPerRun ?? 36}
                estimate={draftInstruction.trim() && currentBatchChannel !== 'dry_run_sim'
                  ? modelBudget(selectedGraph,draftInstruction,allModels,config,routing === 'auto' ? router : undefined) : undefined}
                onBudget={limit => handleToggleSwitch('maxAgentCallsPerRun',limit)}
                onWelcome={() => setWelcome(true)}
                skipSop={skipSop} onSkipSop={setSkipSop} sopEnabled={config.defaultSwitches.enableAutoSopRouting !== false}
                workflow={workflowSwitch}
                router={router}
                sopPreview={sopPreview}
                acceptance={acceptance}
                onAcceptance={setAcceptance}
                usageMetrics={runs[0]?.usageMetrics}
                repoPath={draftRepoPath}
                instruction={draftInstruction}
                attachments={draftAttachments}
                pinnedFiles={draftPinnedFiles}
                authorizedSopCount={authorizedSopCount}
                launching={launching}
                onChangeRepoPath={(p) => {
                  if (p !== draftRepoPath) setAcceptance({ criteria: '', command: '' });
                  setDraftRepoPath(p);
                  setDraftPinnedFiles([]);
                }}
                onPickRepo={() => void handlePickRepo()}
                onChangeInstruction={setDraftInstruction}
                onChangeAttachments={setDraftAttachments}
                onChangePinnedFiles={setDraftPinnedFiles}
                onOpenSops={() => {
                  void refreshSops();
                  setSopModalOpen(true);
                }}
                onOpenMemory={() => {
                  if (draftRepoPath.trim()) {
                    setMemoryModalRepoPath(draftRepoPath.trim());
                  }
                }}
                onLaunch={() => void handleLaunch()}
              />
            ) : (
              <ThreadTimeline
                key={activeRun.id}
                run={activeRun}
                events={currentEvents}
                workflowName={displayGraph.name}
                onOpenWorkflowSplit={() => setView('split')}
                onApprovePlan={(opts) => void window.aiHub.approvePlan(activeRun.id, opts)}
                onResolveArbitration={(decision, guidance) =>
                  void window.aiHub.resolveArbitration(activeRun.id, decision, guidance)
                }
                onMergeRun={handleMergeRun}
                onRevertRun={() => void handleRevertRun(activeRun.id)}
                onStopRun={handleStopRun}
                onSendMessage={(payload) => handleSendMessage(activeRun.id, payload)}
                onUpdateQueuedMessage={(id, patch) => handleUpdateQueuedMessage(activeRun.id, id, patch)}
                onRemoveQueuedMessage={(id) => handleRemoveQueuedMessage(activeRun.id, id)}
                onSteerQueuedMessage={(id) => handleSteerQueuedMessage(activeRun.id, id)}
                onOpenInspector={openInspectorOn}
                onPromoteRunToSop={() => void handlePromoteRunToSop(activeRun)}
                onAuthorizeSopSuggestion={() => activeRun.executionMode === 'workflow_graph'
                  ? void handlePromoteRunToSop(activeRun) : void handleAuthorizeSopSuggestion(activeRun.id)}
                onDismissSopSuggestion={(forever) =>
                  void handleDismissSopSuggestion(activeRun.id, forever)
                }
                onUpgradeSopVersion={() => void handleUpgradeSopVersion(activeRun.id)}
              />
            )}
            </div>}
          </div>
        </main>

        {/* Zone 3: Right Collapsible Inspector Drawer */}
        {inspectorOpen && (
          <InspectorDrawer
            activeTab={inspectorTab}
            run={activeRun}
            repoPath={displayRepoPath}
            graph={displayGraph}
            maxAgentCallsPerRun={(activeRun?.switches ?? config.defaultSwitches).maxAgentCallsPerRun ?? 36}
            onChangeTab={setInspectorTab}
            onClose={() => setInspectorOpen(false)}
            onOpenMemory={() => {
              const target = displayRepoPath.trim();
              if (target) setMemoryModalRepoPath(target);
            }}
            onOpenGraphSplit={() => setView('split')}
            onOpenGraphEditor={() => showWorkflowView('canvas')}
            onBudgetChange={(value) => {
              if (activeRun) void applyMessageAction(
                () => window.aiHub.updateSwitches(activeRun.id, { maxAgentCallsPerRun: value }), '保存调用预算失败',
              );
              else handleToggleSwitch('maxAgentCallsPerRun', value);
            }}
            onRerunCheckpoint={(stageKey) =>
              activeRun &&
              void window.aiHub
                .rerunCheckpoint(activeRun.id, stageKey)
                .catch((e) => setBanner({ kind: 'error', text: `断点重跑失败：${String(e)}` }))
            }
          />
        )}
      </div>

      {showLibrary && <WorkflowLibrary saved={config?.savedWorkflowGraphs ?? []} onClose={() => setShowLibrary(false)}
        onUse={(graph, edit) => {
          setShowLibrary(false);
          activateGraph(edit ? { ...graph, id: crypto.randomUUID(), name: graph.name + ' · 副本' } : graph);
          setView(edit ? 'canvas' : 'dialogue');
        }}
        onDelete={(id) => void persistDefaults({ savedWorkflowGraphs: config?.savedWorkflowGraphs?.filter(item => item.id !== id) })}
        onShare={(graph) => { setShowLibrary(false); setWorkflowModal({ mode: 'share', graph, repoPath: draftRepoPath }); }}
        onImport={() => { setShowLibrary(false); workflowSwitch.onImport(); }} />}
      {workflowModal && <WorkflowShareModal mode={workflowModal.mode} graph={workflowModal.graph}
        repoPath={workflowModal.repoPath} onClose={() => setWorkflowModal(undefined)} onImport={importWorkflow} />}

      {sopDraft && <SopCaptureModal draft={sopDraft.draft} enabled={config?.defaultSwitches.enableAutoSopRouting !== false}
        canPrefill={!draftInstruction.trim() && !draftPinnedFiles.length && !draftAttachments.length && !acceptance.command && !acceptance.criteria}
        onClose={() => setSopDraft(null)} onSave={(options, prefill) => saveRunSop(sopDraft.runId, options, prefill)} />}

      {/* SOP Library Modal */}
      {sopModalOpen && (
        <SopLibraryModal
          sops={sops}
          onUpsertSop={handleUpsertSop}
          onDeleteSop={handleDeleteSop}
          onExportSkill={handleExportSopSkill}
          onImportSkill={handleImportSopSkill}
          onClose={() => setSopModalOpen(false)}
        />
      )}

      {/* Project Memory & Redlines Modal */}
      {memoryModalRepoPath && (
        <ProjectMemoryModal
          repoPath={memoryModalRepoPath}
          onClose={() => setMemoryModalRepoPath(null)}
        />
      )}

      {/* Credentials & Custom Models Settings Modal */}
      {modelHub && <ModelHub initial={modelHub.page} settings={config} credentials={config.credentials}
        builtin={builtinModels} statuses={cliStatuses} onClose={() => setModelHub(undefined)}
        onApply={async (next,ids) => {
          const first = [...builtinModels,...next.customModels].find(m => m.id === ids[0]);
          const graph = first && !modelHub.pick && welcome && routing === 'auto' ? singleModelGraph(first) : undefined;
          const result = await window.aiHub.saveConfig({ ...next, ...(graph ? {activeWorkflowGraph:graph,workflowRouting:'manual'} : {}) });
          setConfig(result.config);
          setAllModels(result.allModels);
          if (graph) { setDraftGraph(graph); setRouting('manual'); }
          if (first) { dismissWelcome(); modelHub.pick?.(first.id); }
          setBanner({kind:'info', text:ids.length ? '已接入 ' + ids.length + ' 个模型' + (modelHub.pick ? '，已选择 ' + first?.displayName : '') : '模型设置已保存'});
        }}/>}
      {settingsOpen && config && (
        <SettingsModal
          builtinModels={builtinModels}
          initialTab={settingsOpen}
          update={update}
          config={config}
          cliStatuses={cliStatuses}
          onToggleSwitch={handleToggleSwitch}
          onSave={handleSaveSettings}
          onNotificationSettingsSaved={(notificationSettings) => {
            setConfig((current) => current && { ...current, notificationSettings });
          }}
          onClose={() => setSettingsOpen(null)}
        />
      )}
    </div>
    </ModelAccess.Provider>
  );
};

export default App;
