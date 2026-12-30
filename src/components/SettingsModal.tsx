import React, { useState } from 'react';
import { LocalModelSettings } from './LocalModelSettings';
import { ChannelTestPanel } from './ChannelTestPanel';
import { canonicalModelId } from '../../electron/core/modelAliases.ts';
import { availableRouters, resolveRoutes, validModelRoutes } from '../../electron/core/routingModels.ts';
import type { ModelRoutes } from '../../electron/core/types.ts';
import { ModelRouteSettings } from './ModelRouteSettings';
import { ModelHub } from './ModelHub';
import { addModelValue, type AccessPage } from './ModelAccess';
import { emptyLibrary } from '../../electron/core/modelServices.ts';
import { UpdatePanel } from './UpdatePanel';
import type { UpdateState } from '../../electron/core/updater.ts';
import {
  AppWindow,
  CheckCircle2,
  Cpu,
  Download,
  HardDrive,
  KeyRound,
  Loader2,
  LogIn,
  Plug,
  Plus,
  RefreshCw,
  Save,
  Send,
  Smartphone,
  Terminal,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { THINKING_LEVEL_PRESETS } from '../constants/ui';
import { RunBudgetControl } from './RunBudgetControl';
import type {
  AppPersistedConfig,
  AutomationSwitches,
  CliToolStatus,
  CliDriverKind,
  GlobalCredentials,
  McpServerConfig,
  McpServerStatus,
  McpToolInfo,
  ModelSpec,
  NotificationSettings,
  QqInboundProbeResult,
  QqRelaunchResult,
  QqSendResult,
  RemoteCommandResult,
  ThinkingLevel,
} from '../types/ipc';

interface SettingsModalProps {
  builtinModels: ModelSpec[];
  update?: UpdateState;
  onToggleSwitch: (key: keyof AutomationSwitches, value: boolean | number) => void;
  cliStatuses: CliToolStatus[];
  initialTab?: SettingsTab;
  config: AppPersistedConfig;
  onSave: (partial: Partial<AppPersistedConfig>) => Promise<void>;
  onNotificationSettingsSaved: (settings: NotificationSettings) => void;
  onClose: () => void;
}

export type SettingsTab = 'channels' | 'qq_push' | 'mcp' | 'models_system';

const TABS: Array<{ id: SettingsTab; label: string }> = [
  { id: 'channels', label: '通道与凭据' },
  { id: 'qq_push', label: 'QQ 手机推送' },
  { id: 'mcp', label: 'MCP 扩展' },
  { id: 'models_system', label: '系统与自定义模型' },
];

const INPUT_CLS =
  'w-full px-3 py-1.5 rounded-lg text-[12px] font-mono-code bg-[#0d0d0f] border border-white/[0.08] text-zinc-200 placeholder-zinc-600 focus:outline-none focus:border-white/[0.22]';

const REMOTE_COMMANDS = [
  ['/status', '/状态', '查看任务状态'],
  ['/approve [ID]', '/放行 [ID]', '放行方案或人工仲裁'],
  ['/merge [ID]', '/合并 [ID]', '合并待确认任务'],
  ['/pause [ID]', '/暂停 [ID]', '暂停运行中的任务'],
  ['/run <任务>', '/执行 <任务>', '在最近使用的仓库启动任务'],
] as const;

const DEFAULT_NOTIF: NotificationSettings = {
  enableDesktopToast: true,
  enableTwoWayRemote: false,
  pushRemoteReplyToQq: false,
  remotePollIntervalSec: 8,
  onebotReversePort: 38910,
  enabled: false,
  channel: 'qq_desktop',
  qqTargetName: '我的手机',
  qqSendKey: 'enter',
  onebotHttpUrl: 'http://127.0.0.1:3000',
  onebotAccessToken: '',
  onebotTargetQq: '',
  webhookUrl: '',
  notifyOnAttention: true,
  notifyOnComplete: true,
  notifyOnFail: true,
};

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function parseFilePaths(raw: string): string[] {
  return raw
    .split(/[\r\n,，]+/)
    .map((s) => s.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  config, builtinModels, cliStatuses, initialTab = 'channels', onSave, onNotificationSettingsSaved,
  onClose, onToggleSwitch, update
}) => {
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const claudeStatus = cliStatuses.find((status) => status.name === 'claude');
  const dshStatus = cliStatuses.find(status => status.name === 'dsh');
  const agyStatus = cliStatuses.find(status => status.name === 'antigravity');
  const [agyBusy, setAgyBusy] = useState<'install' | 'login' | null>(null);
  const [agyInstalled, setAgyInstalled] = useState('');
  const [agyMessage, setAgyMessage] = useState('');
  const [creds, setCreds] = useState<GlobalCredentials>({ ...config.credentials });
  const autoDsh = !creds.dshCliPath.trim() || /^dsh(?:\.cmd|\.exe|\.bat)?$/i.test(creds.dshCliPath.trim());
  const justInstalled = Boolean(agyInstalled && agyInstalled === creds.agyCliPath);
  const agyChanged = creds.agyCliPath !== config.credentials.agyCliPath || creds.antigravityMode !== config.credentials.antigravityMode;
  const setupAgy = async (action: 'install' | 'login') => {
    setAgyBusy(action);
    setAgyMessage('');
    try {
      const executable = await window.aiHub.antigravity(action, justInstalled);
      if (action === 'install') {
        setAgyInstalled(executable);
        setCreds(current => ({ ...current, agyCliPath: executable, antigravityMode: 'cli' }));
        setAgyMessage('已通过校验并安装。请登录，然后保存设置。');
      } else setAgyMessage(agyChanged ? '登录完成，请保存设置。' : '登录完成。');
    } catch (error) {
      setAgyMessage(error instanceof Error ? error.message.replace(/^Error invoking remote method .*?: Error: /, '') : '操作失败');
    } finally {
      setAgyBusy(null);
    }
  };
  const [customModels, setCustomModels] = useState<ModelSpec[]>([...config.customModels]);
  const [routingModelId, setRoutingModelId] = useState(config.routingModelId ?? 'neon');
  const [modelRoutes, setModelRoutes] = useState<ModelRoutes>(config.modelRoutes ?? {});
  const [library, setLibrary] = useState(config.modelLibrary ?? emptyLibrary());
  const [hub,setHub] = useState<{page:AccessPage; pick?:(id:string) => void}>();
  const [saveError, setSaveError] = useState('');
  const models = [...builtinModels, ...customModels];
  const routers = availableRouters(models, creds, modelRoutes, library);
  const router = routers.find(model => model.id === routingModelId);
  const cloud = routers.filter(model => model.vendor !== 'local');
  const [wakeShortcut, setWakeShortcut] = useState(config.globalWakeShortcut ?? 'Alt+Shift+Space');
  const [remoteCommand, setRemoteCommand] = useState('');
  const [remoteResult, setRemoteResult] = useState<RemoteCommandResult | null>(null);
  const [testingRemote, setTestingRemote] = useState(false);
  const [inboundProbe, setInboundProbe] = useState<QqInboundProbeResult | null>(null);
  const [inboundError, setInboundError] = useState<string | null>(null);
  const [desktopToastError, setDesktopToastError] = useState<string | null>(null);
  const [savingDesktopToast, setSavingDesktopToast] = useState(false);
  const [testingDesktopToast, setTestingDesktopToast] = useState(false);
  const [probingInbound, setProbingInbound] = useState(false);
  const [relaunchingQq, setRelaunchingQq] = useState(false);
  const [relaunchResult, setRelaunchResult] = useState<QqRelaunchResult | null>(null);
  const [minimizeToTray, setMinimizeToTray] = useState<boolean>(config.minimizeToTray !== false);
  const [notif, setNotif] = useState<NotificationSettings>({
    ...DEFAULT_NOTIF,
    ...(config.notificationSettings || {}),
  });
  const [mcpServers, setMcpServers] = useState<McpServerConfig[]>([
    ...(config.mcpServers || []),
  ]);
  const [saving, setSaving] = useState(false);

  // QQ Test & Quick Multi-Media Send state
  const [testingNotif, setTestingNotif] = useState(false);
  const [testNotifResult, setTestNotifResult] = useState<QqSendResult | null>(null);
  const [quickMessage, setQuickMessage] = useState('');
  const [quickFilePaths, setQuickFilePaths] = useState('');
  const [sendingQuickQq, setSendingQuickQq] = useState(false);
  const [quickQqResult, setQuickQqResult] = useState<QqSendResult | null>(null);

  // MCP Add & Probe state
  const [repairId, setRepairId] = useState<string>();
  const [repairEnv, setRepairEnv] = useState('');
  const [repairError, setRepairError] = useState('');
  const [newMcpName, setNewMcpName] = useState('');
  const [newMcpTransport, setNewMcpTransport] = useState<'stdio' | 'http'>('stdio');
  const [newMcpCommand, setNewMcpCommand] = useState('');
  const [newMcpArgs, setNewMcpArgs] = useState('');
  const [newMcpUrl, setNewMcpUrl] = useState('');
  const [probingMcp, setProbingMcp] = useState(false);
  const [mcpProbeError, setMcpProbeError] = useState<string | null>(null);
  const [mcpStatuses, setMcpStatuses] = useState<McpServerStatus[]>([]);
  const [mcpTools, setMcpTools] = useState<McpToolInfo[]>([]);

  // Worktree Cleaner state
  const [cleaningWorktrees, setCleaningWorktrees] = useState(false);
  const [cleanupResult, setCleanupResult] = useState<{
    removedCount: number;
    freedBytes: number;
    skippedCount: number;
  } | null>(null);
  const [cleanupError, setCleanupError] = useState<string | null>(null);

  // Custom Model Form state
  const [newModelId, setNewModelId] = useState('');
  const [newDisplayName, setNewDisplayName] = useState('');
  const [newVendor, setNewVendor] = useState<ModelSpec['vendor']>('custom');
  const [newCliDriver, setNewCliDriver] = useState<CliDriverKind>('codex_cli');
  const [newApiProtocol, setNewApiProtocol] =
    useState<ModelSpec['preferredApiProtocol']>('openai_compatible');
  const [newThinking, setNewThinking] = useState<ThinkingLevel>('high');
  const [newCustomBaseUrl, setNewCustomBaseUrl] = useState('');
  const [newCustomApiKey, setNewCustomApiKey] = useState('');

  const updateCred = <K extends keyof GlobalCredentials>(k: K, val: GlobalCredentials[K]) => {
    setCreds((prev) => ({ ...prev, [k]: val }));
  };

  const updateNotif = <K extends keyof NotificationSettings>(k: K, val: NotificationSettings[K]) => {
    setNotif((prev) => ({ ...prev, [k]: val }));
  };

  const handleTestNotification = async () => {
    if (!window.aiHub?.testNotification || testingNotif) return;
    setTestingNotif(true);
    setTestNotifResult(null);
    try {
      const res = await window.aiHub.testNotification(notif);
      setTestNotifResult(res);
    } catch (err) {
      setTestNotifResult({
        ok: false,
        channel: notif.channel,
        target: notif.qqTargetName || '我的手机',
        sentText: false,
        sentFiles: [],
        reason: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTestingNotif(false);
    }
  };

  const handleQuickQqSend = async () => {
    if (!window.aiHub?.sendQqPayload || sendingQuickQq) return;
    const message = quickMessage.trim();
    const filePaths = parseFilePaths(quickFilePaths);
    if (!message && filePaths.length === 0) return;

    setSendingQuickQq(true);
    setQuickQqResult(null);
    try {
      await persistRemoteSettings(notif);
      const res = await window.aiHub.sendQqPayload({
        message: message || undefined,
        filePaths: filePaths.length > 0 ? filePaths : undefined,
        targetName: notif.qqTargetName?.trim() || undefined,
      });
      setQuickQqResult(res);
    } catch (err) {
      setQuickQqResult({
        ok: false,
        channel: notif.channel,
        target: notif.qqTargetName || '我的手机',
        sentText: false,
        sentFiles: [],
        reason: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSendingQuickQq(false);
    }
  };

  const editSharedServer = (server?: McpServerConfig) => {
    setRepairId(server?.id);
    setRepairError('');
    setRepairEnv('');
    setNewMcpName(server?.name ?? '');
    setNewMcpTransport(server?.transport ?? 'stdio');
    setNewMcpCommand(server?.command ?? '');
    setNewMcpArgs(server ? JSON.stringify(server.args ?? []) : '');
    setNewMcpUrl(server?.url ?? '');
  };
  const addMcpServer = () => {
    const name = newMcpName.trim();
    if (!name) return;
    if (newMcpTransport === 'stdio' && !newMcpCommand.trim()) return;
    if (newMcpTransport === 'http' && !newMcpUrl.trim()) return;

    const slug = name
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/_{2,}/g, '_')
      .slice(0, 38)
      .replace(/^-+|-+$/g, '');
    const id = repairId ?? `${slug || 'mcp'}-${Date.now().toString(36).slice(-4)}`;
    let parsedArgs: string[] = [];
    let env: Record<string, string> | undefined;
    if (newMcpTransport === 'stdio') {
      try {
        parsedArgs = newMcpArgs.trim().startsWith('[') ? JSON.parse(newMcpArgs) : newMcpArgs.trim().split(/\s+/).filter(Boolean);
        if (!Array.isArray(parsedArgs) || parsedArgs.some(arg => typeof arg !== 'string')) throw new Error();
        if (repairEnv.trim()) {
          const values = JSON.parse(repairEnv);
          if (!values || typeof values !== 'object' || Array.isArray(values) ||
             Object.entries(values).some(([key, value]) => !/^[A-Za-z_]\w*$/.test(key) || typeof value !== 'string')) throw new Error();
          env = values;
        }
      } catch {
        setRepairError('参数请填写字符串数组，环境变量请填写键和值都是字符串的 JSON 对象。');
        return;
      }
    } else {
      try { if (!['http:', 'https:'].includes(new URL(newMcpUrl).protocol)) throw new Error(); }
      catch { setRepairError('请输入可用的 HTTP 或 HTTPS 地址。'); return; }
    }

    const server: McpServerConfig = {
      id,
      name,
      enabled: true,
      transport: newMcpTransport,
      ...(repairId ? { nodeOnly: true } : {}),
      ...(newMcpTransport === 'stdio'
        ? {
            command: newMcpCommand.trim(),
            args: parsedArgs, env,
          }
        : {
            url: newMcpUrl.trim(),
          }),
    };

    setMcpServers(prev => repairId ? prev.map(item => item.id === repairId ? server : item) : [...prev, server]);
    editSharedServer();
  };

  const toggleMcpServer = (id: string) => {
    setMcpServers((prev) =>
      prev.map((srv) => (srv.id === id ? { ...srv, enabled: !srv.enabled } : srv)),
    );
  };

  const removeMcpServer = (id: string) => {
    if (repairId === id) editSharedServer();
    setMcpServers((prev) => prev.filter((srv) => srv.id !== id));
  };

  const handleProbeMcpTools = async () => {
    if (!window.aiHub?.probeMcpTools || probingMcp) return;
    setProbingMcp(true);
    setMcpProbeError(null);
    try {
      const res = await window.aiHub.probeMcpTools(mcpServers);
      setMcpStatuses(res.statuses || []);
      setMcpTools(res.tools || []);
    } catch (err) {
      setMcpProbeError(err instanceof Error ? err.message : String(err));
    } finally {
      setProbingMcp(false);
    }
  };

  const handleCleanupWorktrees = async () => {
    if (!window.aiHub?.cleanupWorktrees || cleaningWorktrees) return;
    setCleaningWorktrees(true);
    setCleanupError(null);
    try {
      const res = await window.aiHub.cleanupWorktrees();
      setCleanupResult(res);
    } catch (err) {
      setCleanupError(err instanceof Error ? err.message : String(err));
    } finally {
      setCleaningWorktrees(false);
    }
  };

  const addCustomModel = () => {
    const id = newModelId.trim();
    if (!id) return;
    if (id.startsWith('local:') || canonicalModelId(id) !== id || [...builtinModels, ...customModels].some(model => model.id === id)) {
      window.alert('模型 ID 已存在或属于内置、本机模型的保留名称，请更换 ID。');
      return;
    }
    const spec: ModelSpec = {
      id,
      displayName: newDisplayName.trim() || id,
      vendor: newVendor,
      familyBadge: id,
      cliModelId: id,
      apiModelId: id,
      preferredCliDriver: newCliDriver,
      preferredApiProtocol: newApiProtocol,
      defaultThinking: newThinking.trim() || 'high',
      description: '用户自定义扩展模型',
      ...(newCustomBaseUrl.trim() ? { customBaseUrl: newCustomBaseUrl.trim() } : {}),
      ...(newCustomApiKey.trim() ? { customApiKey: newCustomApiKey.trim() } : {}),
    };
    setCustomModels((prev) => [...prev, spec]);
    setNewModelId('');
    setNewDisplayName('');
    setNewCustomBaseUrl('');
    setNewCustomApiKey('');
  };

  const removeCustomModel = (id: string) => {
    if (routingModelId === id) setRoutingModelId('');
    setCustomModels((prev) => prev.filter((m) => m.id !== id));
    setModelRoutes(prev => { const next = { ...prev }; delete next[id]; return next; });
  };

  const persistRemoteSettings = async (settings: NotificationSettings) => {
    const saved = await window.aiHub?.saveConfig?.({ notificationSettings: settings });
    if (saved) onNotificationSettingsSaved(saved.config.notificationSettings);
  };

  const desktopToastEnabled = notif.enableDesktopToast !== false;
  const toggleDesktopToast = async () => {
    const nextNotif = { ...notif, enableDesktopToast: !desktopToastEnabled };
    setNotif(nextNotif);
    setDesktopToastError(null);
    setSavingDesktopToast(true);
    try {
      await persistRemoteSettings(nextNotif);
    } catch (error) {
      setNotif((current) => ({ ...current, enableDesktopToast: desktopToastEnabled }));
      setDesktopToastError('保存系统通知设置失败：' + String(error));
    } finally {
      setSavingDesktopToast(false);
    }
  };

  const testDesktopToast = async () => {
    setDesktopToastError(null);
    setTestingDesktopToast(true);
    try {
      await window.aiHub.testDesktopToast();
    } catch (error) {
      setDesktopToastError('测试系统通知失败：' + String(error));
    } finally {
      setTestingDesktopToast(false);
    }
  };

  const desktopToastSettings = (
    <section className="space-y-2 rounded-xl border border-white/[0.09] bg-[#16161a] px-3.5 py-3">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 className="text-xs font-semibold text-zinc-100">启用系统通知</h3>
          <p className="mt-1 text-[11px] leading-relaxed text-zinc-400">
            在方案待确认、人工裁决、交付就绪、合并完成或执行失败时发送系统通知。通知的显示方式取决于系统设置。
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-label="启用系统通知"
          aria-checked={desktopToastEnabled}
          disabled={savingDesktopToast}
          onClick={() => void toggleDesktopToast()}
          className={`relative h-[18px] w-8 shrink-0 rounded-full transition-colors disabled:opacity-50 ${desktopToastEnabled ? 'bg-zinc-200' : 'bg-white/[0.12]'}`}
        >
          <span className={`block h-3.5 w-3.5 rounded-full transition-transform ${desktopToastEnabled ? 'translate-x-4 bg-zinc-950' : 'translate-x-0.5 bg-zinc-400'}`} />
        </button>
      </div>
      <button
        type="button"
        disabled={testingDesktopToast}
        onClick={() => void testDesktopToast()}
        className="rounded-lg border border-white/10 bg-white/[0.08] px-3 py-1.5 text-[11px] font-medium text-zinc-100 hover:bg-white/[0.14] disabled:opacity-40"
      >
        发送测试系统通知
      </button>
      {desktopToastError && <p role="alert" className="text-[11px] text-rose-300">{desktopToastError}</p>}
    </section>
  );

  const toggleTwoWayRemote = (enabled: boolean) => {
    const nextNotif = { ...notif, enableTwoWayRemote: enabled };
    setNotif(nextNotif);
    setInboundProbe(null);
    setInboundError(null);
    void persistRemoteSettings(nextNotif).catch((error) => {
      setInboundError('保存远程操控设置失败：' + String(error));
    });
  };

  const togglePushRemoteReplyToQq = (enabled: boolean) => {
    const nextNotif = { ...notif, pushRemoteReplyToQq: enabled };
    setNotif(nextNotif);
    setInboundError(null);
    void persistRemoteSettings(nextNotif).catch((error) => {
      setInboundError('保存远程操控设置失败：' + String(error));
    });
  };

  const handleProbeInbound = async () => {
    setProbingInbound(true);
    setInboundError(null);
    setInboundProbe(null);
    try {
      await persistRemoteSettings(notif);
      setInboundProbe(await window.aiHub.probeQqInbound());
    } catch (error) {
      setInboundError(String(error));
    } finally {
      setProbingInbound(false);
    }
  };

  const handleRelaunchQqAccessible = async () => {
    setRelaunchingQq(true);
    setRelaunchResult(null);
    setInboundError(null);
    try {
      const result = await window.aiHub.relaunchQqAccessible();
      setRelaunchResult(result);
      if (result.ok) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        setInboundProbe(await window.aiHub.probeQqInbound());
      }
    } catch (error) {
      setInboundError(String(error));
    } finally {
      setRelaunchingQq(false);
    }
  };

  const simulateRemoteCommand = async () => {
    if (!remoteCommand.trim() || testingRemote) return;
    const shouldPush = Boolean(notif.pushRemoteReplyToQq);
    setTestingRemote(true);
    setRemoteResult(null);
    try {
      if (shouldPush) await persistRemoteSettings(notif);
      setRemoteResult(await window.aiHub.execRemoteCommand(remoteCommand, shouldPush));
    } catch (error) {
      setRemoteResult({ ok: false, handled: false, command: '', reply: String(error) });
    } finally {
      setTestingRemote(false);
    }
  };

  const handleSave = async () => {
    setSaveError('');
    try { validModelRoutes(models, modelRoutes, library); }
    catch (error) {
      setActiveTab('channels');
      setSaveError(error instanceof Error ? error.message : '请检查模型的通道配置。');
      return;
    }
    setSaving(true);
    try {
      await onSave({
        credentials: creds,
        customModels, modelRoutes, modelLibrary:library,
        routingModelId: routingModelId === 'neon' ? 'neon' : router?.id ?? '',
        minimizeToTray,
        globalWakeShortcut: wakeShortcut.trim(),
        notificationSettings: notif,
        mcpServers,
      });
      onClose();
    } catch {
      setSaveError('设置未保存，请检查配置后重试。');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Trio 设置"
        className="w-full max-w-3xl rounded-2xl bg-[#141418] border border-white/[0.1] shadow-2xl overflow-hidden flex flex-col max-h-[86vh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 pt-4 pb-3 border-b border-white/[0.07] space-y-3 shrink-0">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h2 className="text-[14px] font-semibold text-zinc-100">Trio 设置</h2>
            </div>
            <button
              type="button"
              onClick={onClose}
              title="关闭设置"
              className="p-1.5 rounded-lg text-zinc-500 hover:text-zinc-100 hover:bg-white/[0.06]"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Clean Monochrome Graphite Tabs */}
          <div className="flex items-center gap-1 p-1 rounded-xl bg-[#0d0d10] border border-white/[0.06] w-fit flex-wrap">
            {TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                data-settings-tab={tab.id}
                aria-pressed={activeTab === tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`px-3 py-1.5 rounded-lg text-[12px] font-medium transition-colors ${
                  activeTab === tab.id
                    ? 'bg-white/[0.1] text-zinc-100 shadow-sm'
                    : 'text-zinc-500 hover:text-zinc-200 hover:bg-white/[0.04]'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto p-5 space-y-6">
          {activeTab === 'channels' && (
            <>
              <div className="flex flex-wrap items-center gap-3 text-xs">
                <button type="button" className="rounded-lg bg-emerald-300 px-3 py-2 font-semibold text-zinc-950"
                  onClick={() => setHub({page:'api'})}>＋ 添加模型服务</button>
                <button type="button" className="text-emerald-300 hover:underline" onClick={() => setHub({page:'manage'})}>管理全部模型与能力档案</button>
              </div>
              <ModelRouteSettings models={models} credentials={creds} routes={modelRoutes} library={library}
                onConnect={pick => setHub({page:'api',pick})}
                onFailover={(id,failover) => setLibrary({ ...library,profiles:{ ...library.profiles,[id]:{ ...library.profiles[id],failover } } })}
                onChange={next => { setModelRoutes(next); setSaveError(''); }} />
              <ChannelTestPanel credentials={creds} models={builtinModels} />
              <div className="space-y-3">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-zinc-200">
                  <Terminal className="w-3.5 h-3.5 text-zinc-400" />
                  本地 CLI / SDK 路径
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] text-zinc-400 mb-1">
                      Codex CLI 路径（GPT-6.3 Astra）
                    </label>
                    <input
                      type="text"
                      value={creds.codexCliPath}
                      onChange={(e) => updateCred('codexCliPath', e.target.value)}
                      placeholder="codex"
                      className={INPUT_CLS}
                    />
                  </div>

                  <label className="block text-[11px] text-zinc-400">
                    Claude CLI 路径 (claude)
                    <input
                      type="text"
                      value={creds.claudeCliPath}
                      onChange={(e) => updateCred('claudeCliPath', e.target.value)}
                      placeholder="claude"
                      className={INPUT_CLS + ' mt-1'}
                    />
                    {claudeStatus && (
                      <span className="block mt-1 text-zinc-500" title={claudeStatus.resolvedPath || claudeStatus.hint}>
                        {claudeStatus.available ? claudeStatus.version : '未检测到 · 将尝试 Antigravity'}
                      </span>
                    )}
                  </label>

                  <div className="md:col-span-2 space-y-2 border-y border-white/[0.07] py-3 text-[11px] text-zinc-400">
                    <div className="flex flex-wrap items-center gap-2">
                      <strong className="text-zinc-200">Antigravity</strong>
                      <select aria-label="Antigravity 通道" value={creds.antigravityMode} disabled={!!agyBusy}
                        onChange={event => { updateCred('antigravityMode', event.target.value as GlobalCredentials['antigravityMode']); setAgyMessage(''); }}
                        className="bg-zinc-900 border border-white/10 rounded-md px-2 py-1 text-zinc-200">
                        <option value="auto">自动 · 优先 CLI</option>
                        <option value="cli">仅 CLI</option>
                        <option value="sdk">仅 Python SDK</option>
                      </select>
                      <span title={agyStatus?.resolvedPath}>{agyChanged ? '待保存' : agyStatus?.available ? agyStatus.version : agyStatus?.hint}</span>
                    </div>
                    {creds.antigravityMode !== 'sdk' && <div className="flex items-center gap-2 flex-wrap">
                      <input aria-label="Antigravity CLI 路径" value={creds.agyCliPath} disabled={!!agyBusy}
                        placeholder={window.aiHub.platform === 'win32' ? '自动检测 agy.exe' : '自动检测 agy'} className={INPUT_CLS + ' min-w-40 flex-1'}
                        onChange={event => { updateCred('agyCliPath', event.target.value); setAgyMessage(''); }} />
                      {window.aiHub.supportsAgyInstall ? <button type="button" disabled={!!agyBusy} onClick={() => void setupAgy('install')}
                        title="从 Google 下载并校验 Windows x64 CLI，约 300 MB"
                        className="inline-flex items-center gap-1.5 text-violet-200 bg-violet-500/10 hover:bg-violet-500/20 px-2.5 py-1.5 rounded-md disabled:opacity-50">
                        {agyBusy === 'install' ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
                        {agyBusy === 'install' ? '下载并校验中' : '安装 CLI'}
                      </button> : <span className="text-zinc-400">请先安装官方 agy，再填入路径或加入 PATH。</span>}
                      <button type="button" disabled={!!agyBusy || (!justInstalled && creds.agyCliPath !== config.credentials.agyCliPath)}
                        onClick={() => void setupAgy('login')} title="使用官方 CLI 登录 Google 账号"
                        className="inline-flex items-center gap-1.5 text-zinc-200 bg-white/5 hover:bg-white/10 px-2.5 py-1.5 rounded-md disabled:opacity-50">
                        {agyBusy === 'login' ? <Loader2 size={13} className="animate-spin" /> : <LogIn size={13} />}
                        {agyBusy === 'login' ? '等待浏览器登录' : '登录'}
                      </button>
                    </div>}
                    {creds.antigravityMode !== 'cli' && <label className="flex items-center gap-2">
                      <span className="shrink-0">{creds.antigravityMode === 'auto' ? '备用 Python 路径' : 'Python 路径'}</span>
                      <input value={creds.pythonPath} onChange={event => updateCred('pythonPath', event.target.value)}
                        aria-label="Python 路径" placeholder={window.aiHub.platform === 'win32' ? 'python' : 'python3'} className={INPUT_CLS} />
                    </label>}
                    {agyMessage && <p role="status" className="break-words text-zinc-300">{agyMessage}</p>}
                  </div>

                  <div>
                    <label htmlFor="dsh-path" className="block text-[11px] text-zinc-400 mb-1">
                      DeepSeek Harness · dsh {autoDsh ? '（自动检测）' : '（手动指定）'}
                    </label>
                    <input
                      id="dsh-path"
                      type="text"
                      value={creds.dshCliPath}
                      onChange={(e) => updateCred('dshCliPath', e.target.value)}
                      placeholder="留空自动检测，或填写完整路径"
                      className={INPUT_CLS}
                    />
                    <p className="mt-1 truncate text-[11px] text-zinc-500" title={dshStatus?.resolvedPath || dshStatus?.hint}>
                      {creds.dshCliPath !== config.credentials.dshCliPath ? '保存后重新检测' : dshStatus?.available
                        ? `已检测到 ${dshStatus.version} · ${dshStatus.resolvedPath}` : dshStatus?.hint || '正在检测 dsh…'}
                    </p>
                  </div>

                  <div>
                    <label className="block text-[11px] text-zinc-400 mb-1">
                      dsh 参数模板（支持 {'{model}'} / {'{thinking}'} / {'{prompt}'} / {'{cwd}'}）
                    </label>
                    <input
                      type="text"
                      value={creds.dshArgsTemplate}
                      onChange={(e) => updateCred('dshArgsTemplate', e.target.value)}
                      placeholder="留空默认使用 headless -，从标准输入接收任务"
                      className={INPUT_CLS}
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">
                    自定义 CLI 模板（可选，支持 {'{model}'} / {'{thinking}'} / {'{cwd}'}）
                  </label>
                  <input
                    type="text"
                    value={creds.customCliTemplate}
                    onChange={(e) => updateCred('customCliTemplate', e.target.value)}
                    placeholder="例如: my-agent-cli --model {model} --thinking {thinking} --cwd {cwd}"
                    className={INPUT_CLS}
                  />
                </div>
              </div>

              <div className="space-y-3 pt-4 border-t border-white/[0.06]">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-zinc-200">
                  <KeyRound className="w-3.5 h-3.5 text-zinc-400" />
                  API 通道凭据（OpenAI / Gemini / Anthropic / DeepSeek）
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] text-zinc-400 mb-1">
                      OpenAI / 兼容中转 API Key
                    </label>
                    <input
                      type="password"
                      value={creds.openaiApiKey}
                      onChange={(e) => updateCred('openaiApiKey', e.target.value)}
                      placeholder="sk-..."
                      className={INPUT_CLS}
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-zinc-400 mb-1">OpenAI Base URL</label>
                    <input
                      type="text"
                      value={creds.openaiBaseUrl}
                      onChange={(e) => updateCred('openaiBaseUrl', e.target.value)}
                      placeholder="https://api.openai.com/v1"
                      className={INPUT_CLS}
                    />
                  </div>

                  <label className="block text-[11px] text-zinc-400">
                    Anthropic Claude API Key
                    <input
                      type="password"
                      value={creds.anthropicApiKey}
                      onChange={(e) => updateCred('anthropicApiKey', e.target.value)}
                      placeholder="sk-ant-..."
                      className={INPUT_CLS + ' mt-1'}
                    />
                  </label>
                  <label className="block text-[11px] text-zinc-400">
                    Anthropic Base URL
                    <input
                      type="text"
                      value={creds.anthropicBaseUrl}
                      onChange={(e) => updateCred('anthropicBaseUrl', e.target.value)}
                      placeholder="https://api.anthropic.com/v1"
                      className={INPUT_CLS + ' mt-1'}
                    />
                  </label>

                  <div>
                    <label className="block text-[11px] text-zinc-400 mb-1">
                      Google Gemini API Key
                    </label>
                    <input
                      type="password"
                      value={creds.geminiApiKey}
                      onChange={(e) => updateCred('geminiApiKey', e.target.value)}
                      placeholder="AIza..."
                      className={INPUT_CLS}
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-zinc-400 mb-1">
                      Google Gemini Base URL
                    </label>
                    <input
                      type="text"
                      value={creds.geminiBaseUrl}
                      onChange={(e) => updateCred('geminiBaseUrl', e.target.value)}
                      placeholder="https://generativelanguage.googleapis.com/v1beta"
                      className={INPUT_CLS}
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] text-zinc-400 mb-1">DeepSeek API Key</label>
                    <input
                      type="password"
                      value={creds.deepseekApiKey}
                      onChange={(e) => updateCred('deepseekApiKey', e.target.value)}
                      placeholder="sk-..."
                      className={INPUT_CLS}
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-zinc-400 mb-1">
                      DeepSeek Base URL
                    </label>
                    <input
                      type="text"
                      value={creds.deepseekBaseUrl}
                      onChange={(e) => updateCred('deepseekBaseUrl', e.target.value)}
                      placeholder="https://api.deepseek.com/v1"
                      className={INPUT_CLS}
                    />
                  </div>
                </div>
              </div>
            </>
          )}

          {/* TAB 2: QQ 手机推送 */}
          {activeTab === 'qq_push' && (
            <div className="space-y-5">
              {desktopToastSettings}
              {/* Enable Switch */}
              <div
                onClick={() => updateNotif('enabled', !notif.enabled)}
                className="flex items-center justify-between gap-4 px-3.5 py-2.5 rounded-xl bg-[#0e0e11] border border-white/[0.07] cursor-pointer group hover:border-white/[0.12] transition-colors"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-[12px] font-medium text-zinc-200 group-hover:text-white">
                    <Smartphone className="w-3.5 h-3.5 text-zinc-400" />
                    {window.aiHub.platform === 'win32' ? '启用任务通知与 QQ「我的手机」推送' : '启用任务通知与 OneBot / Webhook 推送'}
                  </div>
                  <div className="text-[10.5px] text-zinc-500 mt-0.5">
                    默认关闭。开启后，待确认事项、任务摘要及失败原因可能发送至所选目标。
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={notif.enabled}
                  className={`relative w-8 h-[18px] rounded-full transition-colors shrink-0 ${
                    notif.enabled ? 'bg-zinc-200' : 'bg-white/[0.12]'
                  }`}
                >
                  <span
                    className={`block w-3.5 h-3.5 rounded-full transition-transform ${
                      notif.enabled
                        ? 'translate-x-[16px] bg-zinc-950'
                        : 'translate-x-[2px] bg-zinc-400'
                    }`}
                  />
                </button>
              </div>

              {/* Channel Mode Selector */}
              <div className="space-y-2">
                <label className="block text-[11.5px] font-medium text-zinc-300">推送通道模式</label>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {(
                    [
                      {
                        id: 'qq_desktop',
                        title: '桌面版 QQ · 发给「我的手机」(默认)',
                        desc: '零配置，支持文字/图片/视频/文件直投',
                      },
                      {
                        id: 'qq_onebot',
                        title: 'OneBot HTTP (NapCat/LLOneBot)',
                        desc: '无窗口干扰，通过本地 OneBot 接口发送',
                      },
                      {
                        id: 'webhook',
                        title: '通用 Webhook',
                        desc: '飞书 / 钉钉 / 企业微信 / 自定义 HTTP',
                      },
                    ] as const
                  ).filter(opt => opt.id !== 'qq_desktop' || window.aiHub.platform === 'win32').map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => updateNotif('channel', opt.id)}
                      className={`p-3 rounded-xl border text-left transition-colors ${
                        notif.channel === opt.id
                          ? 'bg-white/[0.08] border-white/[0.22] text-zinc-100'
                          : 'bg-[#0e0e11] border-white/[0.07] text-zinc-400 hover:border-white/[0.14] hover:text-zinc-200'
                      }`}
                    >
                      <div className="text-[12px] font-medium leading-snug">{opt.title}</div>
                      <div className="text-[10.5px] text-zinc-500 mt-1">{opt.desc}</div>
                    </button>
                  ))}
                </div>
              </div>

              {/* Mode-Specific Fields */}
              <div className="p-3.5 rounded-xl bg-[#0e0e11] border border-white/[0.07] space-y-3">
                {notif.channel === 'qq_desktop' && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] text-zinc-400 mb-1">
                        会话名称（默认「我的手机」）
                      </label>
                      <input
                        type="text"
                        value={notif.qqTargetName}
                        onChange={(e) => updateNotif('qqTargetName', e.target.value)}
                        placeholder="我的手机"
                        className={INPUT_CLS}
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-zinc-400 mb-1">QQ 发送快捷键</label>
                      <select
                        value={notif.qqSendKey}
                        onChange={(e) =>
                          updateNotif('qqSendKey', e.target.value as 'enter' | 'ctrl_enter')
                        }
                        className="w-full px-3 py-1.5 rounded-lg text-[12px] bg-[#0d0d0f] border border-white/[0.08] text-zinc-200 focus:outline-none focus:border-white/[0.22]"
                      >
                        <option value="enter">Enter 发送</option>
                        <option value="ctrl_enter">Ctrl + Enter 发送</option>
                      </select>
                    </div>
                  </div>
                )}

                {notif.channel === 'qq_onebot' && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div className="md:col-span-2">
                      <label className="block text-[11px] text-zinc-400 mb-1">
                        OneBot HTTP Endpoint
                      </label>
                      <input
                        type="text"
                        value={notif.onebotHttpUrl}
                        onChange={(e) => updateNotif('onebotHttpUrl', e.target.value)}
                        placeholder="http://127.0.0.1:3000"
                        className={INPUT_CLS}
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-zinc-400 mb-1">
                        接收目标 QQ 号 (onebotTargetQq)
                      </label>
                      <input
                        type="text"
                        value={notif.onebotTargetQq}
                        onChange={(e) => updateNotif('onebotTargetQq', e.target.value)}
                        placeholder="例如 123456789"
                        className={INPUT_CLS}
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-zinc-400 mb-1">
                        Access Token（可选）
                      </label>
                      <input
                        type="password"
                        value={notif.onebotAccessToken}
                        onChange={(e) => updateNotif('onebotAccessToken', e.target.value)}
                        placeholder="留空则不带 Authorization 头"
                        className={INPUT_CLS}
                      />
                    </div>
                  </div>
                )}

                {notif.channel === 'webhook' && (
                  <div>
                    <label className="block text-[11px] text-zinc-400 mb-1">
                      通用 Webhook URL
                    </label>
                    <input
                      type="text"
                      value={notif.webhookUrl}
                      onChange={(e) => updateNotif('webhookUrl', e.target.value)}
                      placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..."
                      className={INPUT_CLS}
                    />
                  </div>
                )}

                {/* Event Trigger Checkboxes */}
                <div className="pt-2 border-t border-white/[0.06] flex items-center justify-between gap-3 flex-wrap">
                  <div className="flex items-center gap-4 flex-wrap text-[11.5px] text-zinc-300">
                    <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={notif.notifyOnAttention}
                        onChange={(e) => updateNotif('notifyOnAttention', e.target.checked)}
                        className="accent-zinc-200 rounded"
                      />
                      需人工介入/审批
                    </label>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={notif.notifyOnComplete}
                        onChange={(e) => updateNotif('notifyOnComplete', e.target.checked)}
                        className="accent-zinc-200 rounded"
                      />
                      终局完成/可合并
                    </label>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={notif.notifyOnFail}
                        onChange={(e) => updateNotif('notifyOnFail', e.target.checked)}
                        className="accent-zinc-200 rounded"
                      />
                      任务异常失败
                    </label>
                  </div>

                  <button
                    type="button"
                    disabled={testingNotif}
                    onClick={() => void handleTestNotification()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11.5px] font-medium bg-white/[0.08] hover:bg-white/[0.14] disabled:opacity-40 text-zinc-100 border border-white/[0.1] transition-colors"
                  >
                    {testingNotif ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Send className="w-3.5 h-3.5" />
                    )}
                    发送测试消息
                  </button>
                </div>

                {testNotifResult && (
                  <div
                    className={`px-3 py-2 rounded-lg border text-[11.5px] flex items-center gap-2 ${
                      testNotifResult.ok
                        ? 'bg-emerald-500/[0.08] border-emerald-500/25 text-emerald-200'
                        : 'bg-rose-500/[0.08] border-rose-500/25 text-rose-200'
                    }`}
                  >
                    {testNotifResult.ok ? (
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0 text-emerald-400" />
                    ) : (
                      <XCircle className="w-3.5 h-3.5 shrink-0 text-rose-400" />
                    )}
                    <span className="truncate">
                      {testNotifResult.ok
                        ? `测试消息已发送至 ${testNotifResult.target} (${testNotifResult.channel})`
                        : `发送失败：${testNotifResult.reason || testNotifResult.details || '请检查配置与桌面 QQ 状态'}`}
                    </span>
                  </div>
                )}
              </div>

              <section className="space-y-3 rounded-xl border border-white/[0.07] bg-[#0e0e11] p-3.5">
                <label className="flex items-center justify-between gap-3 text-[12px] font-medium text-zinc-200">
                  开启双向远程操控 (QQ "我的手机" / OneBot)
                  <input type="checkbox" checked={notif.enableTwoWayRemote ?? false}
                    onChange={(event) => toggleTwoWayRemote(event.target.checked)}
                    disabled={probingInbound || relaunchingQq}
                    className="h-4 w-4 accent-zinc-200" />
                </label>
                <div className="grid grid-cols-2 gap-3">
                  <label className="space-y-1 text-[11px] text-zinc-400">
                    <span>被动轮询间隔 (秒)</span>
                    <input type="number" min={1} max={3600} step={1}
                      value={notif.remotePollIntervalSec ?? 8}
                      onChange={(event) => updateNotif('remotePollIntervalSec', Number(event.target.value))}
                      className={INPUT_CLS} />
                  </label>
                  <label className="space-y-1 text-[11px] text-zinc-400">
                    <span>OneBot 反向监听端口</span>
                    <input type="number" min={1} max={65535} step={1}
                      value={notif.onebotReversePort ?? 38910}
                      onChange={(event) => updateNotif('onebotReversePort', Number(event.target.value))}
                      className={INPUT_CLS} />
                  </label>
                </div>
                {notif.enableTwoWayRemote && notif.channel !== 'qq_onebot' && (
                  <label className="block space-y-1 text-[11px] text-zinc-400">
                    <span>OneBot 指令发送者 QQ（选填）</span>
                    <input value={notif.onebotTargetQq} inputMode="numeric"
                      onChange={(event) => updateNotif('onebotTargetQq', event.target.value)}
                      placeholder="填入 QQ 号以限制私聊指令来源" className={INPUT_CLS} />
                  </label>
                )}
                <p className="text-[10.5px] text-zinc-500">
                  {window.aiHub.platform === 'win32' && '保持 QQ「我的手机」窗口可见，或'}将 OneBot v11 的反向 HTTP 指向 127.0.0.1:{notif.onebotReversePort || 38910}。
                </p>
                <button type="button" onClick={() => void handleProbeInbound()}
                  disabled={probingInbound || relaunchingQq}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.1] bg-white/[0.08] px-3 py-1.5 text-[11px] text-zinc-200 hover:bg-white/[0.14] disabled:opacity-40">
                  {probingInbound ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                  {probingInbound ? '探测中…' : '探测接收通道状态'}
                </button>
                {(inboundError || inboundProbe?.error) && <p role="alert" className="break-words text-[11px] text-rose-300">
                  {inboundError || inboundProbe?.error}
                </p>}
                {inboundProbe && <div className="space-y-2 rounded-lg border border-white/[0.07] p-2.5 text-[11px]">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-zinc-400" role="status">
                    <span className={'rounded px-1.5 py-0.5 ' + (inboundProbe.listenerActive
                      ? 'bg-emerald-500/10 text-emerald-300' : 'bg-zinc-500/15 text-zinc-300')}>
                      {inboundProbe.listenerActive ? '监听已开启' : '监听未开启'}
                    </span>
                    <span>OneBot 127.0.0.1:{inboundProbe.onebotPort}</span>
                    <span>轮询 {inboundProbe.pollIntervalSec}s</span>
                  </div>
                  {window.aiHub.platform === 'win32' && !inboundProbe.error && (!inboundProbe.snapshot.qqRunning ? (
                    <p className="text-amber-300">桌面 QQ 未运行</p>
                  ) : inboundProbe.snapshot.accessibilityReady ? (
                    <div className="space-y-1 text-zinc-400">
                      <p className="text-emerald-300">桌面 QQ 无障碍树已就绪 · 节点数 {inboundProbe.snapshot.descendantCount}</p>
                      <p>当前右侧会话：{{
                        match: inboundProbe.targetName, mismatch: '其他会话', unknown: '未知',
                      }[inboundProbe.snapshot.activeHeaderState]}</p>
                      {!inboundProbe.snapshot.windowFound && <p>未找到可见的 QQ 会话窗口</p>}
                      {inboundProbe.snapshot.chatCommands.length > 0 && <div>
                        <p>会话指令</p>
                        <ul className="mt-1 max-h-24 space-y-0.5 overflow-y-auto break-words font-mono-code text-zinc-300">
                          {inboundProbe.snapshot.chatCommands.map((command, index) => <li key={index}>{command}</li>)}
                        </ul>
                      </div>}
                      {inboundProbe.snapshot.previewCommand && <p className="break-words">
                        会话预览：<code className="text-zinc-300">{inboundProbe.snapshot.previewCommand}</code>
                      </p>}
                    </div>
                  ) : (
                    <div className="space-y-2 text-amber-300">
                      <p>桌面 QQ 无障碍树尚未就绪。NTQQ 默认隐藏聊天节点，使用 <code>--force-renderer-accessibility</code> 重启后可读取。</p>
                      <button type="button" onClick={() => void handleRelaunchQqAccessible()}
                        disabled={relaunchingQq || probingInbound}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-amber-400/25 bg-amber-500/10 px-2.5 py-1.5 hover:bg-amber-500/15 disabled:opacity-40">
                        {relaunchingQq && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                        {relaunchingQq ? '正在重启并重新探测…' : '一键以无障碍接收模式重启 QQ'}
                      </button>
                    </div>
                  ))}
                </div>}
                {relaunchResult && <p role="status" className={'break-words text-[11px] ' + (relaunchResult.ok ? 'text-emerald-300' : 'text-rose-300')}>
                  {relaunchResult.message}
                </p>}
                <div className="space-y-1.5 border-t border-white/[0.07] pt-2.5">
                  <h3 className="text-[11px] font-medium text-zinc-200">远程指令速查表</h3>
                  <ul className="space-y-1 text-[11px] text-zinc-400">
                    {REMOTE_COMMANDS.map(([english, chinese, description]) => (
                      <li key={english} className="grid grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)] gap-2">
                        <code className="text-zinc-300">{english} · {chinese}</code><span>{description}</span>
                      </li>
                    ))}
                  </ul>
                </div>
                <form className="flex items-center gap-2" onSubmit={(event) => {
                  event.preventDefault();
                  void simulateRemoteCommand();
                }}>
                  <input value={remoteCommand} onChange={(event) => setRemoteCommand(event.target.value)}
                    aria-label="模拟发送指令" placeholder="/status" className={INPUT_CLS} />
                  <button type="submit" disabled={testingRemote || !remoteCommand.trim()}
                    className="shrink-0 rounded-lg border border-white/[0.1] bg-white/[0.08] px-3 py-1.5 text-[11px] text-zinc-200 hover:bg-white/[0.14] disabled:opacity-40">
                    {testingRemote ? '执行中…' : '模拟发送指令'}
                  </button>
                </form>
                <label className="flex items-center gap-2 text-[11px] text-zinc-300">
                  <input type="checkbox" checked={Boolean(notif.pushRemoteReplyToQq)}
                    onChange={(event) => togglePushRemoteReplyToQq(event.target.checked)}
                    className="h-4 w-4 accent-zinc-200" />
                  同时将执行结果回推至 QQ「我的手机」
                </label>
                <div className="text-[10.5px] text-zinc-500">模拟发送会在本机执行指令。查看状态可使用 /status。</div>
                {remoteResult && <div role="status"
                  className={'whitespace-pre-wrap break-words rounded bg-white/[0.04] p-2 text-[11px] ' + (remoteResult.ok ? 'text-zinc-300' : 'text-rose-300')}>
                  {remoteResult.reply}
                </div>}
              </section>

              {/* Quick Multi-Media / File Push Bar */}
              <div className="p-3.5 rounded-xl bg-[#0e0e11] border border-white/[0.07] space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-[12px] font-semibold text-zinc-200">
                    快速投递多媒体/文件至「{notif.qqTargetName?.trim() || '我的手机'}」
                  </div>
                  <span className="text-[10.5px] text-zinc-500">
                    支持文本、图片(.png/.jpg)、视频(.mp4)及任意本地文件路径
                  </span>
                </div>

                <input
                  type="text"
                  value={quickMessage}
                  onChange={(e) => setQuickMessage(e.target.value)}
                  placeholder="输入要发送到手机的文本消息（可选）"
                  className={INPUT_CLS}
                />

                <div className="flex items-start gap-2">
                  <textarea
                    rows={2}
                    value={quickFilePaths}
                    onChange={(e) => setQuickFilePaths(e.target.value)}
                    placeholder="本地文件/图片/视频路径（逗号或换行分隔，如 D:\demo.mp4, C:\screenshot.png）"
                    className={`${INPUT_CLS} resize-none`}
                  />
                  <button
                    type="button"
                    disabled={
                      sendingQuickQq ||
                      (!quickMessage.trim() && parseFilePaths(quickFilePaths).length === 0)
                    }
                    onClick={() => void handleQuickQqSend()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-[12px] font-medium bg-zinc-100 hover:bg-white disabled:opacity-40 text-zinc-950 shrink-0 transition-colors"
                  >
                    {sendingQuickQq ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Smartphone className="w-3.5 h-3.5" />
                    )}
                    发送至手机
                  </button>
                </div>

                {quickQqResult && (
                  <div
                    className={`px-3 py-2 rounded-lg border text-[11.5px] flex items-center gap-2 ${
                      quickQqResult.ok
                        ? 'bg-emerald-500/[0.08] border-emerald-500/25 text-emerald-200'
                        : 'bg-rose-500/[0.08] border-rose-500/25 text-rose-200'
                    }`}
                  >
                    {quickQqResult.ok ? (
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0 text-emerald-400" />
                    ) : (
                      <XCircle className="w-3.5 h-3.5 shrink-0 text-rose-400" />
                    )}
                    <span className="truncate">
                      {quickQqResult.ok
                        ? `已投递至「${quickQqResult.target}」：${quickQqResult.sentText ? '文本已发送' : ''}${
                            quickQqResult.sentText && quickQqResult.sentFiles.length > 0 ? ' + ' : ''
                          }${
                            quickQqResult.sentFiles.length > 0
                              ? `${quickQqResult.sentFiles.length} 个文件/媒体`
                              : ''
                          }`
                        : `投递失败：${quickQqResult.reason || quickQqResult.details || '未知错误'}`}
                    </span>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 3: MCP 扩展 */}
          {activeTab === 'mcp' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-zinc-200">
                  <Plug className="w-3.5 h-3.5 text-zinc-400" />
                  已配置 MCP Servers（Model Context Protocol）
                </div>
                <button
                  type="button"
                  disabled={probingMcp}
                  onClick={() => void handleProbeMcpTools()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11.5px] font-medium bg-white/[0.08] hover:bg-white/[0.14] disabled:opacity-40 text-zinc-100 border border-white/[0.1] transition-colors"
                >
                  {probingMcp ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="w-3.5 h-3.5" />
                  )}
                  探测已挂载 MCP 工具
                </button>
              </div>

              <p className="text-xs text-zinc-400">探测会连接当前勾选的服务。点击「保存并刷新环境」后，设置才会应用到任务。</p>
              {/* Configured MCP Server List */}
              {mcpServers.length === 0 ? (
                <div className="px-4 py-6 rounded-xl bg-[#0e0e11] border border-white/[0.06] text-center text-[11.5px] text-zinc-500">
                  尚未配置 MCP Server，可在下方添加 Stdio 或 HTTP 协议扩展工具
                </div>
              ) : (
                <div className="space-y-1.5">
                  {mcpServers.map((srv) => (
                    <div
                      key={srv.id}
                      className="flex items-center justify-between gap-3 px-3 py-2.5 rounded-xl bg-[#0d0d0f] border border-white/[0.07]"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <button
                          type="button"
                          role="switch"
                          aria-checked={srv.enabled}
                          onClick={() => toggleMcpServer(srv.id)}
                          disabled={!!srv.setupRequired}
                          className={`relative w-7 h-4 rounded-full transition-colors shrink-0 ${
                            srv.enabled ? 'bg-zinc-200' : 'bg-white/[0.12]'
                          }`}
                        >
                          <span
                            className={`block w-3 h-3 rounded-full transition-transform ${
                              srv.enabled
                                ? 'translate-x-[14px] bg-zinc-950'
                                : 'translate-x-[2px] bg-zinc-400'
                            }`}
                          />
                        </button>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span
                              className={`text-[12px] font-medium truncate ${
                                srv.enabled ? 'text-zinc-100' : 'text-zinc-500 line-through'
                              }`}
                            >
                              {srv.name}
                            </span>
                            <span className="px-1.5 py-0.5 rounded bg-white/[0.06] text-[10px] font-mono-code text-zinc-400 uppercase">
                              {srv.transport}
                            </span>
                            {srv.nodeOnly && <span className="text-[10px] text-zinc-400">仅指定节点</span>}
                            {srv.setupRequired && <span className="text-[10px] text-amber-300">需重新配置</span>}
                          </div>
                          {srv.setupRequired && <div className="text-[10px] text-amber-200">
                            导入时已移除认证信息或本机路径。
                            <button type="button" data-mcp-repair onClick={() => editSharedServer(srv)}
                              className="ml-1 underline">补充配置</button>
                          </div>}
                          <div className="text-[11px] font-mono-code text-zinc-500 truncate">
                            {srv.transport === 'stdio'
                              ? srv.command
                              : (srv.url ?? '').split(/[?#]/)[0].replace(/\/\/[^/]*@/, '//')}
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => removeMcpServer(srv.id)}
                        className="p-1.5 rounded-lg text-zinc-500 hover:text-rose-400 hover:bg-white/[0.06] shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {/* Inline Add MCP Form */}
              <div className="p-3.5 rounded-xl bg-[#0e0e11] border border-white/[0.07] space-y-2.5">
                <div className="text-[11.5px] font-medium text-zinc-300">{repairId ? '补充本机配置 · 保留节点绑定' : '新增 MCP Server'}</div>
                <div className="grid grid-cols-1 md:grid-cols-6 gap-2">
                  <input
                    type="text"
                    value={newMcpName}
                    onChange={(e) => setNewMcpName(e.target.value)}
                    placeholder="名称（如 filesystem / github）"
                    className="md:col-span-3 px-2.5 py-1.5 rounded-lg text-[12px] bg-[#0d0d0f] border border-white/[0.08] text-zinc-200 focus:outline-none focus:border-white/[0.2]"
                  />
                  <select
                    value={newMcpTransport}
                    onChange={(e) => setNewMcpTransport(e.target.value as 'stdio' | 'http')}
                    className="md:col-span-3 px-2.5 py-1.5 rounded-lg text-[12px] bg-[#0d0d0f] border border-white/[0.08] text-zinc-200"
                  >
                    <option value="stdio">stdio（本地命令子进程）</option>
                    <option value="http">http（远程 JSON-RPC Endpoint）</option>
                  </select>

                  {newMcpTransport === 'stdio' ? (
                    <>
                      <input
                        type="text"
                        value={newMcpCommand}
                        onChange={(e) => setNewMcpCommand(e.target.value)}
                        placeholder="命令（如 npx / uvx / node）"
                        className="md:col-span-2 px-2.5 py-1.5 rounded-lg text-[12px] font-mono-code bg-[#0d0d0f] border border-white/[0.08] text-zinc-200 focus:outline-none focus:border-white/[0.2]"
                      />
                      <input
                        type="text"
                        value={newMcpArgs}
                        onChange={(e) => setNewMcpArgs(e.target.value)}
                        placeholder="参数（空格分隔，含空格的路径请用 JSON 字符串数组）"
                        className="md:col-span-4 px-2.5 py-1.5 rounded-lg text-[12px] font-mono-code bg-[#0d0d0f] border border-white/[0.08] text-zinc-200 focus:outline-none focus:border-white/[0.2]"
                      />
                    </>
                  ) : (
                    <input
                      type="text"
                      value={newMcpUrl}
                      onChange={(e) => setNewMcpUrl(e.target.value)}
                      placeholder="MCP HTTP URL（如 http://127.0.0.1:8787/mcp）"
                      className="md:col-span-6 px-2.5 py-1.5 rounded-lg text-[12px] font-mono-code bg-[#0d0d0f] border border-white/[0.08] text-zinc-200 focus:outline-none focus:border-white/[0.2]"
                    />
                  )}
                </div>

                {newMcpTransport === 'stdio' && <input type="password" value={repairEnv} autoComplete="off"
                  onChange={e => setRepairEnv(e.target.value)} placeholder="可选 · 本机环境变量（JSON 对象，不随工作流分享）"
                  className="w-full px-2.5 py-1.5 rounded-lg text-[12px] bg-[#0d0d0f] border border-white/[0.08]" />}
                {repairError && <p role="alert" className="text-xs text-rose-300">{repairError}</p>}
                {repairId && <button type="button" className="text-xs text-zinc-400" onClick={() => editSharedServer()}>取消补充配置</button>}
                <div className="flex justify-end">
                  <button
                    type="button"
                    data-mcp-apply onClick={addMcpServer}
                    disabled={
                      !newMcpName.trim() ||
                      (newMcpTransport === 'stdio' ? !newMcpCommand.trim() : !newMcpUrl.trim())
                    }
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-[12px] font-medium bg-white/[0.08] hover:bg-white/[0.14] disabled:opacity-40 text-zinc-100 border border-white/[0.08]"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    {repairId ? '应用配置并启用' : '添加 MCP Server'}
                  </button>
                </div>
              </div>

              {/* Probed MCP Statuses & Discovered Tools */}
              {mcpProbeError && (
                <div className="px-3 py-2 rounded-lg bg-rose-500/[0.08] border border-rose-500/25 text-[11.5px] text-rose-200">
                  MCP 探测失败：{mcpProbeError}
                </div>
              )}

              {(mcpStatuses.length > 0 || mcpTools.length > 0) && (
                <div className="p-3.5 rounded-xl bg-[#0e0e11] border border-white/[0.07] space-y-3">
                  <div className="flex items-center justify-between text-[11.5px]">
                    <span className="font-medium text-zinc-200">
                      探测结果 · {mcpTools.length} 个可用工具
                    </span>
                    <span className="text-zinc-500">
                      {mcpStatuses.filter((s) => s.connected).length}/{mcpStatuses.length} 已连接
                    </span>
                  </div>

                  {mcpStatuses.length > 0 && (
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {mcpStatuses.map((st) => (
                        <span
                          key={st.serverId}
                          title={st.error || ''}
                          className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border text-[11px] ${
                            st.connected
                              ? 'bg-emerald-500/[0.08] border-emerald-500/25 text-emerald-200'
                              : 'bg-rose-500/[0.08] border-rose-500/25 text-rose-200'
                          }`}
                        >
                          <span
                            className={`w-1.5 h-1.5 rounded-full ${
                              st.connected ? 'bg-emerald-400' : 'bg-rose-400'
                            }`}
                          />
                          {st.serverName}
                          {st.connected ? ` (${st.tools.length})` : `: ${st.error || '离线'}`}
                        </span>
                      ))}
                    </div>
                  )}

                  {mcpTools.length > 0 && (
                    <div className="space-y-1 max-h-44 overflow-y-auto pr-1">
                      {mcpTools.map((t) => (
                        <div
                          key={t.qualifiedName}
                          className="px-2.5 py-1.5 rounded-lg bg-[#0a0a0c] border border-white/[0.06] text-[11px]"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono-code text-zinc-200 truncate">
                              {t.qualifiedName}
                            </span>
                            <span className="text-[10px] text-zinc-500 shrink-0">
                              {t.serverName}
                            </span>
                          </div>
                          {t.description && (
                            <p className="text-zinc-500 mt-0.5 line-clamp-2">{t.description}</p>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* TAB 4: 模型与系统 */}
          {activeTab === 'models_system' && (
            <>
              {update && <UpdatePanel state={update} />}
              <section className="space-y-3 rounded-xl border border-white/10 bg-[#101014] p-3.5"
                aria-label="全局运行安全护栏">
                <h3 className="text-[12px] font-semibold text-zinc-200">全局运行安全护栏</h3>
                <RunBudgetControl value={config.defaultSwitches.maxAgentCallsPerRun ?? 36}
                  onChange={(value) => onToggleSwitch('maxAgentCallsPerRun', value)} />
                <label className="flex items-center justify-between gap-3 text-[12px]">
                  自动安排时匹配已授权 SOP（默认由 DeepSeek 执行）
                  <input type="checkbox" checked={config.defaultSwitches.enableAutoSopRouting !== false}
                    onChange={(event) => onToggleSwitch('enableAutoSopRouting', event.target.checked)}
                    className="accent-violet-300" />
                </label>
                <label className="flex items-center justify-between gap-3 text-[12px]">
                  重复任务提醒阈值
                  <select value={config.defaultSwitches.sopRepeatThreshold ?? 3}
                    onChange={(event) => onToggleSwitch('sopRepeatThreshold', Number(event.target.value))}
                    className="rounded-md border border-white/10 bg-[#141418] px-2 py-1 text-zinc-200">
                    {[...new Set([2, 3, 4, 5, 8, 10, config.defaultSwitches.sopRepeatThreshold ?? 3])].sort((a, b) => a - b)
                      .map((value) => <option key={value} value={value}>{value} 次</option>)}
                  </select>
                </label>
                <label className="flex items-center justify-between gap-3 text-[12px]">
                  自动判断时允许切换至备选模型（当前模型的通道全部失败后）
                  <input type="checkbox" checked={config.defaultSwitches.enableAutoFailover !== false}
                    onChange={(event) => onToggleSwitch('enableAutoFailover', event.target.checked)}
                    className="accent-violet-300" />
                </label>
              </section>
              {/* Desktop & Tray */}
              <div className="space-y-2.5 pb-4 border-b border-white/[0.06]">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-zinc-200">
                  <AppWindow className="w-3.5 h-3.5 text-zinc-400" />
                  桌面常驻与系统托盘
                </div>
                {desktopToastSettings}
                <div
                  onClick={() => setMinimizeToTray((v) => !v)}
                  className="flex items-center justify-between gap-4 px-3.5 py-2.5 rounded-xl bg-[#0e0e11] border border-white/[0.07] cursor-pointer group hover:border-white/[0.12] transition-colors"
                >
                  <div className="min-w-0">
                    <div className="text-[12px] text-zinc-200 group-hover:text-white">
                      关闭窗口时最小化至系统托盘（保持后台定时 SOP 与长任务运行）
                    </div>
                    <div className="text-[10.5px] text-zinc-500 mt-0.5">
                      开启后点击右上角关闭按钮将隐藏到任务栏托盘，右键托盘图标可彻底退出客户端
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={minimizeToTray}
                    className={`relative w-8 h-[18px] rounded-full transition-colors shrink-0 ${
                      minimizeToTray ? 'bg-zinc-200' : 'bg-white/[0.12]'
                    }`}
                  >
                    <span
                      className={`block w-3.5 h-3.5 rounded-full transition-transform ${
                        minimizeToTray
                          ? 'translate-x-[16px] bg-zinc-950'
                          : 'translate-x-[2px] bg-zinc-400'
                      }`}
                    />
                  </button>
                </div>
              </div>

              <label className="block space-y-1.5">
                <span className="text-[12px] font-medium text-zinc-200">全局唤起快捷键</span>
                <input value={wakeShortcut} onChange={(event) => setWakeShortcut(event.target.value)}
                  placeholder="Alt+Shift+Space" className={INPUT_CLS} />
                <span className="block text-[10.5px] text-zinc-500">
                  默认 Alt+Shift+Space，也可填写 CommandOrControl+Shift+A。留空关闭。
                </span>
              </label>

              {/* Worktree Cache Cleaner */}
              <div className="space-y-2.5 pb-4 border-b border-white/[0.06]">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-zinc-200">
                  <HardDrive className="w-3.5 h-3.5 text-zinc-400" />
                  Git Worktree 沙箱缓存维护
                </div>
                <div className="flex items-center justify-between gap-4 px-3.5 py-2.5 rounded-xl bg-[#0e0e11] border border-white/[0.07] flex-wrap">
                  <div className="min-w-0">
                    <div className="text-[12px] text-zinc-200">
                      回收已完成 / 已撤销 / 已取消任务的隔离沙箱目录
                    </div>
                    <div className="text-[10.5px] text-zinc-500 mt-0.5">
                      保留待合并任务、练习源仓库和含未提交修改或 Git 忽略文件的沙箱
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={cleaningWorktrees}
                    onClick={() => void handleCleanupWorktrees()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11.5px] font-medium bg-white/[0.08] hover:bg-white/[0.14] disabled:opacity-40 text-zinc-100 border border-white/[0.1] shrink-0 transition-colors"
                  >
                    {cleaningWorktrees ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Trash2 className="w-3.5 h-3.5" />
                    )}
                    清理已完成任务沙箱缓存
                  </button>
                </div>

                {cleanupResult && (
                  <div className="px-3 py-2 rounded-lg bg-emerald-500/[0.08] border border-emerald-500/25 text-[11.5px] text-emerald-200 flex items-center gap-2">
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                    <span>
                      已清理 {cleanupResult.removedCount} 个沙箱目录，释放空间{' '}
                      {formatBytes(cleanupResult.freedBytes)}
                      {cleanupResult.skippedCount > 0 && '，另有 ' + cleanupResult.skippedCount + ' 个目录存在改动或无法确认，已保留'}
                    </span>
                  </div>
                )}
                {cleanupError && (
                  <div className="px-3 py-2 rounded-lg bg-rose-500/[0.08] border border-rose-500/25 text-[11.5px] text-rose-200">
                    清理失败：{cleanupError}
                  </div>
                )}
              </div>

              {/* Custom Models */}
              <div className="space-y-3">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-zinc-200">
                  <Cpu className="w-3.5 h-3.5 text-zinc-400" />
                  自定义扩展模型库（支持独立 Base URL / API Key 与任意思考档位）
                </div>

                <LocalModelSettings models={customModels} onChange={setCustomModels} />
                <label className="block space-y-2 rounded-xl border border-white/10 bg-white/[0.02] p-3 text-xs text-zinc-300">
                  智能路由
                  <select aria-label="智能路由模型" className="block w-full rounded-lg bg-zinc-900 p-2" value={routingModelId}
                    onChange={event => event.target.value === addModelValue ? setHub({page:'api',pick:setRoutingModelId}) : setRoutingModelId(event.target.value)}>
                    <option value="neon">Gemini Neon（默认）</option>
                    <option value="">关闭模型分类，仅用离线规则</option>
                    <optgroup label="云端模型">
                      {!cloud.length && <option disabled>请先在「通道与凭据」配置模型</option>}
                      {cloud.filter(model => model.id !== 'neon').map(model => <option key={model.id} value={model.id}>云端 · {model.displayName}</option>)}
                    </optgroup>
                    <optgroup label="本机服务">
                      {routers.filter(model => model.vendor === 'local').map(model =>
                        <option key={model.id} value={model.id}>{model.displayName}</option>)}
                    </optgroup>
                    <option value={addModelValue}>＋ 接入其他模型</option>
                  </select>
                  {router && router.vendor !== 'local' && <span role="status" className="block text-amber-200">
                    {resolveRoutes(router, creds, modelRoutes,library).filter(item => item.kind !== 'cli' || item.model.preferredCliDriver !== 'custom_cli')
                      .map(item => item.kind === 'api' ? new URL(item.base).host : item.label).join(' → ')}
                    <br/>脱敏需求及公开验收条件将按此顺序发送，可能产生 API 费用。请勿输入敏感内容。
                  </span>}
                  {routingModelId && !router && <span className="block text-amber-200">当前模型没有可用的分类通道，将使用离线规则。</span>}
                  <span className="block text-zinc-400">发送时按模型顺序尝试，每次计入预算。只附带文件和图片数量。演练、手动固定或预算不足时跳过。所有可用通道都失败时才用离线规则。分类不执行自定义命令模板。</span>
                </label>
                {customModels.length > 0 && (
                  <div className="space-y-1.5">
                    {customModels.map((m) => (
                      <div
                        key={m.id}
                        className="flex items-center justify-between px-3 py-2 rounded-lg bg-[#0d0d0f] border border-white/[0.07] text-[12px]"
                      >
                        <div className="flex items-center gap-2 flex-wrap min-w-0">
                          <span className="font-medium text-zinc-100">{m.displayName}</span>
                          <span className="font-mono-code text-[11px] text-zinc-500">({m.managed ? m.apiModelId : m.vendor === 'local' ? m.customBaseUrl : m.id})</span>
                          <span className="text-[10.5px] text-zinc-500">
                            {m.vendor === 'local' ? m.localTools ? '本机 · 可调用工具' : '本机 · 只读文本'
                              : m.managed ? '按服务管理' : `${m.vendor} · ${m.preferredCliDriver} · think:${m.defaultThinking}${m.customBaseUrl ? ' · 独立URL' : ''}`}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => removeCustomModel(m.id)}
                          className="p-1 rounded text-zinc-500 hover:text-rose-400 hover:bg-white/[0.06] shrink-0"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <div className="grid grid-cols-2 md:grid-cols-6 gap-2 bg-[#0e0e11] p-3 rounded-xl border border-white/[0.07]">
                  <input
                    type="text"
                    value={newModelId}
                    onChange={(e) => setNewModelId(e.target.value)}
                    placeholder="模型 ID (如 deepseek-v4.1-flash-1017)"
                    className="col-span-2 px-2.5 py-1.5 rounded-lg text-[12px] font-mono-code bg-[#0d0d0f] border border-white/[0.08] text-zinc-200 focus:outline-none focus:border-white/[0.2]"
                  />
                  <input
                    type="text"
                    value={newDisplayName}
                    onChange={(e) => setNewDisplayName(e.target.value)}
                    placeholder="显示名称"
                    className="col-span-2 px-2.5 py-1.5 rounded-lg text-[12px] bg-[#0d0d0f] border border-white/[0.08] text-zinc-200 focus:outline-none focus:border-white/[0.2]"
                  />
                  <select
                    value={newVendor}
                    onChange={(e) => setNewVendor(e.target.value as ModelSpec['vendor'])}
                    className="px-2 py-1.5 rounded-lg text-[12px] bg-[#0d0d0f] border border-white/[0.08] text-zinc-300"
                  >
                    <option value="custom">custom</option>
                    <option value="deepseek">deepseek</option>
                    <option value="openai">openai</option>
                    <option value="google">google</option>
                    <option value="anthropic">anthropic</option>
                  </select>
                  <select
                    value={newCliDriver}
                    onChange={(e) => setNewCliDriver(e.target.value as CliDriverKind)}
                    className="px-2 py-1.5 rounded-lg text-[12px] bg-[#0d0d0f] border border-white/[0.08] text-zinc-300"
                  >
                    <option value="codex_cli">codex_cli</option>
                    <option value="claude_cli">claude_cli</option>
                    <option value="dsh_cli">dsh_cli</option>
                    <option value="antigravity_sdk">Antigravity CLI / SDK</option>
                    <option value="custom_cli">custom_cli</option>
                  </select>
                  <select
                    value={newApiProtocol}
                    onChange={(e) =>
                      setNewApiProtocol(e.target.value as ModelSpec['preferredApiProtocol'])
                    }
                    className="col-span-2 px-2 py-1.5 rounded-lg text-[12px] bg-[#0d0d0f] border border-white/[0.08] text-zinc-300"
                  >
                    <option value="openai_compatible">API: OpenAI Compatible</option>
                    <option value="gemini_native">API: Gemini Native</option>
                    <option value="anthropic_native">API: Anthropic Messages</option>
                  </select>
                  <input
                    type="text"
                    list="settings-thinking-presets"
                    value={newThinking}
                    onChange={(e) => setNewThinking(e.target.value)}
                    placeholder="默认档位: high / max / ultra / 自定义"
                    className="col-span-2 px-2.5 py-1.5 rounded-lg text-[12px] font-mono-code bg-[#0d0d0f] border border-white/[0.08] text-zinc-200 focus:outline-none focus:border-white/[0.2]"
                  />
                  <datalist id="settings-thinking-presets">
                    {THINKING_LEVEL_PRESETS.map((lvl) => (
                      <option key={lvl} value={lvl} />
                    ))}
                  </datalist>
                  <button
                    type="button"
                    onClick={addCustomModel}
                    disabled={!newModelId.trim()}
                    className="col-span-2 inline-flex items-center justify-center gap-1 px-3 py-1.5 rounded-lg text-[12px] font-medium bg-white/[0.08] hover:bg-white/[0.14] disabled:opacity-40 text-zinc-100 border border-white/[0.08]"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    添加到模型库
                  </button>
                  <input
                    type="text"
                    value={newCustomBaseUrl}
                    onChange={(e) => setNewCustomBaseUrl(e.target.value)}
                    placeholder="独立 Base URL（可选，留空走全局）"
                    className="col-span-3 px-2.5 py-1.5 rounded-lg text-[12px] font-mono-code bg-[#0d0d0f] border border-white/[0.08] text-zinc-200 focus:outline-none focus:border-white/[0.2]"
                  />
                  <input
                    type="password"
                    value={newCustomApiKey}
                    onChange={(e) => setNewCustomApiKey(e.target.value)}
                    placeholder="独立 API Key（可选，留空走全局）"
                    className="col-span-3 px-2.5 py-1.5 rounded-lg text-[12px] font-mono-code bg-[#0d0d0f] border border-white/[0.08] text-zinc-200 focus:outline-none focus:border-white/[0.2]"
                  />
                </div>
              </div>
            </>
          )}
        </div>

        {hub && <ModelHub initial={hub.page} settings={{ customModels,modelRoutes,modelLibrary:library }}
          builtin={builtinModels} credentials={creds} statuses={cliStatuses} inSettings onClose={() => setHub(undefined)}
          onApply={async (next,ids) => {
            setCustomModels(next.customModels);
            setModelRoutes(next.modelRoutes ?? {});
            setLibrary(next.modelLibrary ?? emptyLibrary());
            if (ids[0]) hub.pick?.(ids[0]);
          }}/>}
        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-white/[0.07] flex items-center justify-end gap-2 shrink-0">
          {saveError && <span role="alert" data-save-error className="mr-auto text-xs text-red-300">{saveError}</span>}
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 rounded-lg text-[12px] font-medium bg-white/[0.05] hover:bg-white/[0.09] text-zinc-300"
          >
            取消
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-[12px] font-medium bg-zinc-100 hover:bg-white disabled:opacity-50 text-zinc-950 transition-colors"
          >
            <Save className="w-3.5 h-3.5" />
            {saving ? '保存中...' : '保存并刷新环境'}
          </button>
        </div>
      </div>
    </div>
  );
};
