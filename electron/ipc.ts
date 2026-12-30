import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { promisify } from 'node:util';
import { BrowserWindow, dialog, ipcMain, net, shell } from 'electron';
import { installAgyCli, probeAntigravity, resolveAgyCli } from './core/antigravity.ts';
import { saveLibrarySop } from './core/sopScheduler.ts';
import { probeDshCli } from './core/dsh.ts';
import { discoverModels, probeConnection } from './core/modelDiscovery.ts';
import type { Connection } from './core/modelServices.ts';
import type { ModelService } from './core/types.ts';
import { testChannel, testModelPriority } from './core/channelProbe.ts';
import { CHANNEL_TEST_CONCURRENCY, type ModelProbe, type ChannelId, type ChannelTestResult } from './core/channelTests.ts';
import { cliLaunch } from './core/platform.ts';
import type { AppPersistedConfig, HubDatabase } from './core/db.ts';
import type { FailureAction, FailurePolicy } from './core/deliveryFailure.ts';
import { BUILTIN_MODELS, ROLE_SLOT_META, TOPOLOGY_PRESETS } from './core/defaults.ts';
import { mcpManager, probeMcpTools } from './core/mcpManager.ts';
import { importNodeSkill } from './core/nodeAccess.ts';
import { installSkill, removeSkillPackage, runSkill } from './core/skillRuntime.ts';
import { importSkillPackage, readSkillDirectory, skillPackages } from './core/skillPackage.ts';
import { applySharedResources, collectShareResources, verifyShareResources } from './core/shareResources.ts';
import type { ControlPlaneOrchestrator } from './core/orchestrator.ts';
import type { QqInboundRemoteController } from './core/qqInboundPoller.ts';
import { sendToPhoneOrChannel } from './core/qqBridge.ts';
import { listRepoFiles } from './core/repoMemory.ts';
import { listLocalModels } from './core/localModels.ts';
import type {
  AutomationSwitches,
  DesktopToastPayload,
  ImageAttachment,
  NotificationSettings,
  RoleBinding,
  RoleSlotId,
  SandboxOpenMode,
  SessionStageConfig,
  SopLibraryEdit,
  TaskRun,
  TelemetryEvent,
  WorkflowTopology,
} from './core/types.ts';
import type { DesktopToastManager } from './desktopToast.ts';
import {
  exportShareableNode, importShareableNode, exportShareableWorkflow, importShareableWorkflow, MAX_WORKFLOW_SHARE_SIZE,
  type WorkflowGraph, type WorkflowNode, type WorkflowShareMeta, type WorkflowShareResources,
} from './core/workflowGraph.ts';

const execFileAsync = promisify(execFile);

function spawnDetached(bin: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, windowsHide: true, detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

async function openSandbox(targetPath: string, mode: SandboxOpenMode): Promise<{ ok: true }> {
  if (typeof targetPath !== 'string' || !path.isAbsolute(targetPath)
    || !fs.statSync(targetPath, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('沙箱目录不存在。');
  }
  const cwd = fs.realpathSync(targetPath);
  switch (mode) {
    case 'explorer': {
      const error = await shell.openPath(cwd);
      if (error) throw new Error(error);
      break;
    }
    case 'terminal':
      if (process.platform === 'darwin') {
        await execFileAsync('/usr/bin/open', ['-a', 'Terminal', cwd], { timeout: 8000 });
        break;
      }
      if (process.platform === 'linux') {
        const terminals = ['xdg-terminal-exec', 'x-terminal-emulator', 'gnome-terminal', 'konsole', 'xterm'];
        const terminal = terminals.find(name => (process.env.PATH || '').split(':').some(dir =>
          path.isAbsolute(dir) && fs.statSync(path.join(dir, name), { throwIfNoEntry: false })?.isFile()));
        if (!terminal) throw new Error('未检测到终端，请安装 xdg-terminal-exec 或系统终端。');
        await spawnDetached(terminal, [], cwd);
        break;
      }
      if (process.platform !== 'win32') throw new Error('当前系统不支持打开终端。');
      // The path is supplied as cwd, never interpolated into a shell command.
      await execFileAsync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        'Start-Process -FilePath powershell.exe -ArgumentList "-NoExit" -WorkingDirectory (Get-Location).Path',
      ], { cwd, windowsHide: true, timeout: 8000 });
      break;
    case 'vscode': {
      if (process.platform === 'darwin') {
        await execFileAsync('/usr/bin/open', ['-a', 'Visual Studio Code', cwd], { timeout: 8000 });
        break;
      }
      if (process.platform !== 'win32') {
        await spawnDetached('code', [cwd], cwd);
        break;
      }
      const located = await execFileAsync('where.exe', ['code'], { windowsHide: true })
        .then(({ stdout }) => stdout.split(/\r?\n/).filter(Boolean))
        .catch(() => []);
      const candidates = [
        ...located.map((file) => path.resolve(path.dirname(file), '..', 'Code.exe')),
        ...[process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'),
          process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter((value): value is string => Boolean(value))
          .map((base) => path.join(base, 'Microsoft VS Code', 'Code.exe')),
      ];
      const executable = candidates.find((file) => fs.existsSync(file));
      if (executable) {
        await spawnDetached(executable, [cwd], cwd);
      } else if (located.length) {
        await spawnDetached('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-Command', '& code (Get-Location).Path',
        ], cwd);
      } else {
        throw new Error('未找到 VS Code，请安装或将 code 命令加入 PATH。');
      }
      break;
    }
    default:
      throw new Error('未知的沙箱打开方式。');
  }
  return { ok: true };
}

export interface CliToolStatus {
  name: 'git' | 'codex' | 'claude' | 'dsh' | 'antigravity' | 'gemini';
  command: string;
  available: boolean;
  version: string;
  resolvedPath: string;
  hint?: string;
}

async function probeSingleCli(
  name: CliToolStatus['name'],
  command: string,
  versionArgs: string[],
  missingHint?: string,
): Promise<CliToolStatus> {
  const { bin, shell: useShell } = cliLaunch(command.trim() || name);
  let resolvedPath = '';

  try {
    const locateCmd = process.platform === 'win32' ? 'where.exe' : 'which';
    const { stdout } = await execFileAsync(locateCmd, [bin], {
      windowsHide: true,
      timeout: 3000,
    });
    resolvedPath =
      stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean) || '';
  } catch {
    resolvedPath = '';
  }

  try {
    const { stdout, stderr } = await execFileAsync(bin, versionArgs, {
      shell: useShell,
      windowsHide: true,
      timeout: 4000,
    });
    const combined = (stdout || stderr || '').trim();
    const firstLine = combined.split(/\r?\n/)[0]?.trim() || 'available';
    return {
      name,
      command: bin,
      available: true,
      version: firstLine.slice(0, 80),
      resolvedPath: resolvedPath || bin,
    };
  } catch {
    if (resolvedPath) {
      return {
        name,
        command: bin,
        available: true,
        version: '已检测到可执行文件',
        resolvedPath,
      };
    }
    return {
      name,
      command: bin,
      available: false,
      version: '未检测到',
      resolvedPath: '',
      hint: missingHint,
    };
  }
}

export async function probeAllClis(db: HubDatabase): Promise<CliToolStatus[]> {
  const creds = db.getConfig().credentials;
  return Promise.all([
    probeSingleCli('git', 'git', ['--version'], '请安装 Git 并加入 PATH'),
    probeSingleCli(
      'codex',
      creds.codexCliPath || 'codex',
      ['--version'],
      '未检测到 codex CLI，可在设置中配置路径或切换为 API 通道',
    ),
    probeSingleCli(
      'claude',
      creds.claudeCliPath || 'claude',
      ['--version'],
      '未检测到 Claude Code CLI，Claude 模型将尝试 Antigravity',
    ),
    probeSingleCli('gemini', 'gemini', ['--version'], '请安装 Gemini CLI 并加入 PATH'),
    probeDshCli(creds.dshCliPath),
    probeAntigravity(creds),
  ]);
}

export function registerIpcHandlers(params: {
  db: HubDatabase;
  orchestrator: ControlPlaneOrchestrator;
  agyBridgeScriptPath: string;
  getWindow: () => BrowserWindow | null;
  isSmokeTest?: boolean;
  remoteController: QqInboundRemoteController;
  desktopToastManager: DesktopToastManager;
  onConfigChanged: (config: AppPersistedConfig) => string | undefined;
}): () => void {
  const { db, orchestrator, getWindow, isSmokeTest, desktopToastManager } = params;

  const sendToRenderer = (channel: string, payload: unknown) => {
    const win = getWindow();
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send(channel, payload);
    }
  };

  // Deduplicate automatic external notifications per (runId -> last notified status)
  const lastNotifiedRunStatus = new Map<string, string>();
  const lastDesktopToastKey = new Map<string, string>();
  const activeRunStatuses = new Set(['queued', 'planning', 'executing_round', 'cross_reviewing', 'final_auditing']);
  const terminalToastStatuses = new Set(['ready_to_merge', 'completed_merged', 'failed']);

  const dispatchDesktopToast = (payload: DesktopToastPayload, opts?: {
    dedupRunId?: string; dedupKey?: string; force?: boolean;
  }) => {
    if (isSmokeTest) return;
    if (!opts?.force && db.getConfig().notificationSettings?.enableDesktopToast === false) return;
    if (opts?.dedupRunId && opts.dedupKey) {
      if (lastDesktopToastKey.get(opts.dedupRunId) === opts.dedupKey) return;
      lastDesktopToastKey.set(opts.dedupRunId, opts.dedupKey);
    }

    desktopToastManager.show(payload);
  };

  const onRunUpdated = (run: TaskRun) => {
    sendToRenderer('hub:run-updated', run);

    if (isSmokeTest || run.practice) return;
    if (activeRunStatuses.has(run.status)) lastDesktopToastKey.delete(run.id);
    if (terminalToastStatuses.has(run.status)) {
      const ready = run.status === 'ready_to_merge';
      const failed = run.status === 'failed';
      const complete = run.mergedCommitSha ? '任务已完成并合入主分支' : '任务已完成';
      dispatchDesktopToast({
        id: randomUUID(),
        runId: run.id,
        kind: failed ? 'error' : 'success',
        title: failed ? '任务执行异常中断' : ready ? '交付已就绪 · 待合并' : complete,
        body: ready
          ? run.instruction.slice(0, 90)
          : ((failed ? run.errorMessage : undefined) || run.statusMessage || run.instruction).slice(0, 120),
        actionLabel: '点击查看会话',
        inspectorTab: ready ? 'diff' : 'audit',
        timestamp: new Date().toISOString(),
      }, { dedupRunId: run.id, dedupKey: run.status });
    }
    const ns = db.getConfig().notificationSettings;
    if (!ns?.enabled) return;

    const isComplete = run.status === 'ready_to_merge' || run.status === 'completed_merged';
    const isFailed = run.status === 'failed';
    if (!isComplete && !isFailed) {
      // Clear cached terminal state if run resumed / followed-up into active state
      if (lastNotifiedRunStatus.has(run.id) && lastNotifiedRunStatus.get(run.id) !== run.status) {
        lastNotifiedRunStatus.delete(run.id);
      }
      return;
    }

    if ((isComplete && !ns.notifyOnComplete) || (isFailed && !ns.notifyOnFail)) {
      return;
    }
    if (lastNotifiedRunStatus.get(run.id) === run.status) {
      return;
    }
    lastNotifiedRunStatus.set(run.id, run.status);

    const statusLabel =
      run.status === 'completed_merged'
        ? run.mergedCommitSha ? '任务已完成并合并' : '任务已完成'
        : run.status === 'ready_to_merge'
          ? '交付就绪，待合并确认'
          : '任务执行异常中断';
    const summaryText = [
      `【Trio · ${statusLabel}】`,
      `任务：${run.instruction.slice(0, 120)}`,
      `状态：${run.statusMessage}`,
      run.errorMessage ? `错误：${run.errorMessage.slice(0, 240)}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    void sendToPhoneOrChannel({
      settings: ns,
      title: `Trio · ${statusLabel}`,
      message: summaryText,
    }).catch(() => {});
  };

  const onTelemetry = (evt: TelemetryEvent) => {
    sendToRenderer('hub:telemetry', evt);
  };

  const onAttentionNeeded = (payload: { runId: string; title: string; body: string }) => {
    sendToRenderer('hub:attention-needed', payload);
    if (!isSmokeTest) {
      const run = db.getRun(payload.runId);
      if (run?.practice) return;
      if (!run || !terminalToastStatuses.has(run.status)) {
        dispatchDesktopToast({
          ...payload,
          id: randomUUID(),
          kind: 'attention',
          inspectorTab: payload.title === '模型交付失败' ? undefined : payload.title.includes('方案') ? 'plan' : 'audit',
          timestamp: new Date().toISOString(),
        }, { dedupRunId: payload.runId, dedupKey: `attention:${run?.status}:${payload.title}` });
      }
      const ns = db.getConfig().notificationSettings;
      if (ns?.enabled && ns.notifyOnAttention) {
        const dedupStatus = run?.status || `attention:${payload.title}`;
        if (lastNotifiedRunStatus.get(payload.runId) !== dedupStatus) {
          lastNotifiedRunStatus.set(payload.runId, dedupStatus);
          void sendToPhoneOrChannel({
            settings: ns,
            title: `Trio · ${payload.title}`,
            message: `【Trio · ${payload.title}】\n${payload.body}`,
          }).catch(() => {});
        }
      }
    }
  };

  orchestrator.on('run_updated', onRunUpdated);
  orchestrator.on('telemetry', onTelemetry);
  orchestrator.on('attention_needed', onAttentionNeeded);

  ipcMain.handle('hub:choose-repo', async () => {
    const win = getWindow();
    const result = win
      ? await dialog.showOpenDialog(win, {
          title: '选择目标 Git 项目仓库目录',
          properties: ['openDirectory', 'createDirectory'],
        })
      : await dialog.showOpenDialog({
          title: '选择目标 Git 项目仓库目录',
          properties: ['openDirectory', 'createDirectory'],
        });

    if (result.canceled || !result.filePaths.length) {
      return null;
    }
    const chosen = result.filePaths[0];
    db.saveConfig({ lastRepoPath: chosen });
    return chosen;
  });

  ipcMain.handle('hub:list-local-models', (_event, url: string, key?: string) => listLocalModels(url, key));
  ipcMain.handle('hub:probe-clis', async () => {
    return isSmokeTest ? [] : probeAllClis(db);
  });

  const checks = new Map<string, AbortController>();
  const withModelCheck = async <T>(event: Electron.IpcMainInvokeEvent, run: (signal: AbortSignal) => Promise<T>) => {
    const contents = getWindow()?.webContents;
    if (!contents || event.sender !== contents || event.senderFrame !== contents.mainFrame)
      throw new Error('当前窗口不允许测试服务。');
    if (checks.size >= CHANNEL_TEST_CONCURRENCY) throw new Error('已有测试进行中，请稍后重试。');
    const controller = new AbortController();
    const stop = () => controller.abort();
    const id = crypto.randomUUID();
    checks.set(id, controller);
    contents.once('destroyed', stop);
    try { return await run(controller.signal); }
    finally {
      contents.off('destroyed', stop);
      checks.delete(id);
    }
  };
  const checkTestService = (service?: ModelService) => {
    if (isSmokeTest && !/^http:\/\/127\.0\.0\.1:\d+\/service$/.test(service?.baseUrl ?? ''))
      throw new Error('离线验收仅可访问本机示例服务。');
  };
  ipcMain.handle('hub:discover-models', (event, draft: ModelService) => withModelCheck(event, signal => {
    checkTestService(draft);
    return discoverModels(draft, signal);
  }));
  ipcMain.handle('hub:probe-connection', (event, connection: Connection, modelId: string) => withModelCheck(event, signal => {
    checkTestService('service' in connection ? connection.service : undefined);
    return probeConnection(connection, modelId, params.agyBridgeScriptPath, signal, db.getConfig().credentials);
  }));
  ipcMain.handle('hub:model-measurements', () => db.modelMeasurements());
  const cancelChecks = () => {
    for (const controller of checks.values()) controller.abort();
    checks.clear();
  };
  ipcMain.handle('hub:cancel-channel-tests', event => {
    if (event.sender === getWindow()?.webContents && event.senderFrame === event.sender.mainFrame) cancelChecks();
  });
  ipcMain.handle('hub:test-channel', async (event, id: ChannelId | 'model', draft: AppPersistedConfig['credentials'], request?: ModelProbe): Promise<ChannelTestResult> => {
    const contents = getWindow()?.webContents;
    if (!contents || event.sender !== contents || event.senderFrame !== contents.mainFrame) {
      throw new Error('当前窗口不允许测试通道。');
    }
    if (checks.has(id) || checks.size >= CHANNEL_TEST_CONCURRENCY) {
      return { status: 'skipped', elapsedMs: 0, message: '已有测试进行中，请稍后重试' };
    }
    const controller = new AbortController();
    const stop = () => controller.abort();
    checks.set(id, controller);
    contents.once('destroyed', stop);
    try {
      if (isSmokeTest) {
        await new Promise(resolve => setTimeout(resolve, 150));
        return { status: controller.signal.aborted ? 'cancelled' : 'skipped', elapsedMs: 0, message: '离线验收，不请求模型' };
      }
      if (id === 'model') {
        const model = db.getAllModels().find(item => item.id === request?.modelId);
        if (!model || !request) return { status: 'skipped', elapsedMs: 0, message: '请先保存新增模型' };
        return await testModelPriority(model, request.routes, draft, params.agyBridgeScriptPath, controller.signal, request.library ?? db.getConfig().modelLibrary);
      }
      return await testChannel(id, draft, params.agyBridgeScriptPath, controller.signal);
    } catch {
      return { status: 'failed', elapsedMs: 0, message: '无法测试，请检查当前通道配置' };
    } finally {
      contents.off('destroyed', stop);
      if (checks.get(id) === controller) checks.delete(id);
    }
  });

  let agyBusy = false;
  let installedCli: string | undefined;
  ipcMain.handle('hub:antigravity', async (event, action: 'install' | 'login', useInstalled?: boolean) => {
    const contents = getWindow()?.webContents;
    if (isSmokeTest || !contents || event.sender !== contents || event.senderFrame !== contents.mainFrame) {
      throw new Error('当前窗口不允许执行此操作。');
    }
    if (agyBusy) throw new Error('Antigravity 正在处理上一次操作。');
    agyBusy = true;
    try {
      if (action === 'install') {
        installedCli = await installAgyCli((url, options) => net.fetch(url, options));
        return installedCli;
      }
      if (action !== 'login') throw new Error('无效的操作。');
      const cli = useInstalled ? installedCli : resolveAgyCli(db.getConfig().credentials.agyCliPath);
      if (!cli) throw new Error('未找到 Antigravity CLI，请先安装或保存 CLI 路径。');
      await execFileAsync(cli, ['login'], { windowsHide: true, timeout: 300_000, cwd: os.homedir() })
        .catch(() => { throw new Error('未完成登录。请重试，或在终端运行 agy login。'); });
      return cli;
    } finally {
      agyBusy = false;
    }
  });

  ipcMain.handle('hub:get-bootstrap', async () => {
    const config = db.getConfig();
    const cliStatuses = isSmokeTest ? [] : await probeAllClis(db);
    return {
      config,
      builtinModels: BUILTIN_MODELS,
      allModels: db.getAllModels(),
      roleSlotMeta: ROLE_SLOT_META,
      topologyPresets: TOPOLOGY_PRESETS,
      cliStatuses,
      runs: db.listRuns(60),
      sops: db.listSopPlaybooks(),
    };
  });

  ipcMain.handle('hub:get-config', () => {
    return {
      config: db.getConfig(),
      allModels: db.getAllModels(),
    };
  });

  ipcMain.handle('hub:save-config', (_event, partial: Partial<AppPersistedConfig>) => {
    const config = db.saveConfig(partial);
    const warning = params.onConfigChanged(config);
    return { config, allModels: db.getAllModels(), warning };
  });

  function shareSecrets(shared?: WorkflowShareResources) {
    const config = db.getConfig();
    return [
      ...Object.entries(config.credentials).filter(([key]) => /key|url|token|secret|password/i.test(key)).map(([, value]) => value), config.lastRepoPath, config.notificationSettings.onebotAccessToken,
      ...config.mcpServers.flatMap(server => [shared?.servers.some(item => item.id === server.id) ? '' : server.url,
        ...Object.values(server.env ?? {})]),
      config.notificationSettings.webhookUrl,
      ...(config.modelLibrary?.services ?? []).flatMap(service => [service.apiKey, service.baseUrl]),
      ...config.customModels.flatMap((model) => [model.customApiKey, model.customBaseUrl]),
      ...Object.values(config.modelRoutes ?? {}).flatMap(routes =>
        routes?.flatMap(entry => entry.kind === 'api' ? [entry.apiKey, entry.baseUrl] : []) ?? []),
    ].filter((value): value is string => typeof value === 'string' && value.length >= 4)
      .sort((a, b) => b.length - a.length);
  }

  function registerShare<T>(kind: 'workflow' | 'node', label: string, extension: string,
    encode: (value: T, meta?: WorkflowShareMeta, secrets?: string[], resources?: WorkflowShareResources) => { json: string; shareCode: string },
    decode: (raw: string) => unknown) {
    const workflowFilters = [{ name: label, extensions: [extension, 'json'] }];
    const resourcesFor = (value:T,meta?:WorkflowShareMeta) => {
      if (!meta?.includeResources) return undefined;
      const nodes = Array.isArray((value as WorkflowGraph)?.nodes)
        ? (value as WorkflowGraph).nodes : [value as WorkflowNode];
      return collectShareResources(db,nodes,orchestrator.listNodeSkills(meta.repoPath??db.getConfig().lastRepoPath));
    };
    const encodeShared = (value: T, meta?: WorkflowShareMeta) => {
      const resources = resourcesFor(value, meta);
      return encode(value, meta, shareSecrets(resources), resources);
    };
    const decodeShared = async (raw: string, enableResources = false, installDependencies = false) => {
      const decoded = decode(raw) as {
        graph?: WorkflowGraph; node?: WorkflowNode; warnings: string[]; resources?: WorkflowShareResources;
        bindings?: import('./core/workflowGraph.ts').PortableNodeBinding[];
      };
      const { resources, bindings, ...preview } = decoded;
      if (!resources || !bindings) return preview;
      const target = kind === 'workflow' ? decoded.graph : decoded.node;
      if (!target) throw new Error('分享内容缺少工作流或节点。');
      const nodes = 'nodes' in target ? target.nodes : [target];
      if (!enableResources) {
        verifyShareResources(resources);
        return { ...preview, sharePreview: resources, shareBindings: bindings };
      }
      applySharedResources(db, target, resources, bindings);
      const warnings = decoded.warnings.filter(warning => !warning.includes('，请在本机重新选择。'));
      const refs = new Map(nodes.flatMap(node => node.config.skillRefs ?? []).map(ref => [ref.id, ref]));
      for (const ref of refs.values()) {
        const skill = skillPackages(db, ref.id)[0];
        if (!skill || skill.installed) continue;
        if (!installDependencies) {
          warnings.push('可在节点面板为「' + skill.name + '」安装依赖。');
          continue;
        }
        try { await installSkill(db, ref); }
        catch { warnings.push('「' + skill.name + '」依赖安装失败，请在节点面板中检查并重试。'); }
      }
      const ids = new Set(nodes.flatMap(node => node.config.mcpBindings?.map(rule => rule.serverId) ?? []));
      for (const server of db.getConfig().mcpServers.filter(server => ids.has(server.id) && !server.enabled))
        warnings.push('请在设置中' + (server.setupRequired ? '补充配置并' : '') + '启用「' + server.name + '」。');
      return { ...preview, warnings };
    };
    const workflowFileName = (name: string) => {
      const stem = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().slice(0, 80).replace(/[. ]+$/, '') || 'workflow';
      const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem);
      return `${reserved ? 'workflow-' : ''}${stem}.${extension}`;
    };

    ipcMain.handle(`hub:export-${kind}`, async (_event, graph: T, meta?: WorkflowShareMeta) => {
      const bundle = encodeShared(graph, meta);
      if (!meta?.saveToFile) return bundle;
      const options = { title: '导出 ' + label, defaultPath: workflowFileName(JSON.parse(bundle.json).name),
        filters: workflowFilters };
      const win = getWindow();
      const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
      if (result.canceled || !result.filePath) return { ...bundle, canceled: true };
      const filePath = /\.json$/i.test(result.filePath) ? result.filePath : `${result.filePath}.${extension}`;
      await fs.promises.writeFile(filePath, bundle.json, 'utf8');
      return { ...bundle, filePath };
    });

    ipcMain.handle(`hub:import-${kind}`, async (_event, request?: { fromFile?: boolean; raw?: string;
      enableSharedAccess?:boolean; installSharedDependencies?:boolean }) => {
      if (!request?.fromFile) return decodeShared(request?.raw ?? '',request?.enableSharedAccess === true,
        request?.installSharedDependencies === true);
      const options = { title: '导入 ' + label, properties: ['openFile'] as ['openFile'], filters: workflowFilters };
      const win = getWindow();
      const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
      if (result.canceled || !result.filePaths[0]) return { canceled: true };
      const file = await fs.promises.open(result.filePaths[0], 'r');
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > MAX_WORKFLOW_SHARE_SIZE) throw new Error('工作流文件过大或无法读取。');
        const buffer = Buffer.alloc(stat.size + 1);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        if (bytesRead > stat.size) throw new Error('读取期间工作流文件发生变化，请重试。');
        return decodeShared(buffer.subarray(0, bytesRead).toString('utf8'),request?.enableSharedAccess === true,
          request?.installSharedDependencies === true);
      } finally { await file.close(); }
    });

    ipcMain.handle(`hub:push-${kind}-qq`, async (_event, graph: T, meta?:WorkflowShareMeta) => {
      const { json } = encodeShared(graph,meta);
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'trio-workflow-'));
      const file = path.join(dir, workflowFileName(JSON.parse(json).name));
      try {
        await fs.promises.writeFile(file, json, 'utf8');
        return await sendToPhoneOrChannel({
          settings: { ...db.getConfig().notificationSettings, channel: 'qq_desktop' },
          overrideTargetName: '我的手机', filePaths: [file], title: label,
          mockCapture: isSmokeTest ? () => {} : undefined,
        });
      } finally {
        await fs.promises.unlink(file).catch(() => {});
        await fs.promises.rmdir(dir).catch(() => {});
      }
    });

  }
  registerShare<WorkflowGraph>('workflow', 'Trio 工作流', 'trio.json', exportShareableWorkflow, importShareableWorkflow);
  registerShare<WorkflowNode>('node', 'Trio 节点', 'trio-node.json', exportShareableNode, importShareableNode);

  ipcMain.handle('hub:confirm-workflow-shell', (_event, graphId?: string, nodeId?: string) => {
    const config = db.getConfig();
    const selected = graphId ?? config.activeWorkflowGraph?.id;
    if (!selected || !nodeId) throw new Error('请先选择并审阅要信任的终端校验节点。');
    const update = (graph: WorkflowGraph) => graph.id !== selected ? graph : {
      ...graph, nodes: graph.nodes.map((node) => (node.config.commands?.length || node.config.postVerifyCommands?.length) && node.id === nodeId
        ? { ...node, config: { ...node.config, untrustedFromImport: false } } : node),
    };
    return db.saveConfig({
      activeWorkflowGraph: config.activeWorkflowGraph && update(config.activeWorkflowGraph),
      savedWorkflowGraphs: config.savedWorkflowGraphs?.map(update),
    });
  });

  ipcMain.handle('hub:list-runs', (_event, limit?: number, before?: Pick<TaskRun, 'createdAt' | 'id'>) => {
    return db.listRuns(limit ?? 60, undefined, before);
  });

  ipcMain.handle('hub:get-run', (_event, runId: string) => {
    return db.getRun(runId);
  });

  ipcMain.handle('hub:delete-run', async (_event, runId: string) => {
    await orchestrator.deleteRun(runId);
    lastNotifiedRunStatus.delete(runId);
    lastDesktopToastKey.delete(runId);
    return { ok: true };
  });

  ipcMain.handle('hub:list-events', (_event, runId: string, limit?: number) => {
    return db.listEvents(runId, limit ?? 800);
  });

  ipcMain.handle('hub:start-practice', () => orchestrator.startPractice());

  ipcMain.handle(
    'hub:create-run',
    async (
      _event,
      payload: {
        instruction: string;
        repoPath?: string;
        topology: WorkflowTopology;
        roleBindings: Record<RoleSlotId, RoleBinding>;
        switches: AutomationSwitches;
        stageConfig?: Partial<SessionStageConfig>;
        explicitSopId?: string;
        attachments?: ImageAttachment[];
        pinnedFiles?: string[];
        workflowGraph?: WorkflowGraph;
        autoRoute?: { fileCount: number; skipSop?: boolean };
        acceptance?: TaskRun['acceptance'];
      },
    ) => {
      return orchestrator.createAndStartRun(payload);
    },
  );

  ipcMain.handle(
    'hub:update-role-binding',
    (_event, runId: string, slotId: RoleSlotId, patch: Partial<RoleBinding>) => {
      return orchestrator.updateRunRoleBinding(runId, slotId, patch);
    },
  );

  ipcMain.handle('hub:update-topology', (_event, runId: string, topology: WorkflowTopology) => {
    return orchestrator.updateRunTopology(runId, topology);
  });

  ipcMain.handle(
    'hub:update-switches',
    (_event, runId: string, patch: Partial<AutomationSwitches>) => {
      return orchestrator.updateRunSwitches(runId, patch);
    },
  );

  ipcMain.handle(
    'hub:update-stage-config',
    (_event, runId: string, patch: Partial<SessionStageConfig>) => {
      return orchestrator.updateRunStageConfig(runId, patch);
    },
  );

  ipcMain.handle(
    'hub:approve-plan',
    async (_event, runId: string, opts?: { replan?: boolean; feedback?: string }) => {
      return orchestrator.approvePlanAndContinue(runId, opts);
    },
  );

  const requireMainFrame = (event: Electron.IpcMainInvokeEvent) => {
    if (event.sender !== getWindow()?.webContents || event.senderFrame !== event.sender.mainFrame) {
      throw new Error('请在 Trio 主窗口执行此操作。');
    }
  };
  ipcMain.handle('hub:submit-human-input', (event, runId: string, requestId: string, response: string) => {
    requireMainFrame(event);
    return orchestrator.submitHumanInput(runId, requestId, response);
  });
  ipcMain.handle('hub:get-failure-policy', (event, repoPath: string) => {
    requireMainFrame(event);
    return db.getFailurePolicy(repoPath);
  });
  ipcMain.handle('hub:set-failure-policy', (event, repoPath: string, policy: FailurePolicy) => {
    requireMainFrame(event);
    return db.setFailurePolicy(repoPath, policy);
  });
  ipcMain.handle('hub:resolve-delivery-failure', (event, runId: string, requestId: string, action: FailureAction, remember: boolean) => {
    requireMainFrame(event);
    orchestrator.resolveDeliveryFailure(runId, requestId, action, remember);
  });

  ipcMain.handle('hub:pause-run', (_event, runId: string) => {
    const run = db.getRun(runId);
    if (run && !activeRunStatuses.has(run.status)) return run;
    return orchestrator.pauseRun(runId);
  });

  ipcMain.handle('hub:resume-run', async (_event, runId: string) => {
    return orchestrator.resumeRun(runId);
  });

  ipcMain.handle('hub:rerun-node', (_event, runId: string, nodeId: string) => orchestrator.rerunWorkflowNode(runId, nodeId));

  ipcMain.handle('hub:rerun-checkpoint', async (_event, runId: string, stageKey: string) => {
    return orchestrator.rerunFromCheckpoint(runId, stageKey);
  });

  ipcMain.handle(
    'hub:resolve-arbitration',
    async (
      _event,
      runId: string,
      decision: 'force_pass_round' | 'retry_more_loops',
      extraGuidance?: string,
    ) => {
      return orchestrator.resolveHumanArbitration(runId, decision, extraGuidance);
    },
  );

  ipcMain.handle('hub:merge-run', async (_event, runId: string, displayedSha: string) => {
    return orchestrator.mergeRunToMainRepo(runId, displayedSha ?? '');
  });

  ipcMain.handle('hub:discard-run-file', (_event, runId: string, relativePath: string, displayedSha: string) =>
    orchestrator.discardRunFile(runId, relativePath, displayedSha ?? ''));

  ipcMain.handle('hub:open-sandbox', (_event, targetPath: string, mode: SandboxOpenMode) =>
    openSandbox(targetPath, mode));

  ipcMain.handle('hub:exec-remote-command', (_event, text: string, pushReplyToQq?: boolean) =>
    params.remoteController.executeRemoteCommand(text, { testMode: true, forceSendReply: Boolean(pushReplyToQq) }));
  ipcMain.handle('hub:probe-qq-inbound', () => params.remoteController.probeInboundStatus());
  ipcMain.handle('hub:relaunch-qq-accessible', () => params.remoteController.relaunchQqAccessible());

  ipcMain.handle('hub:revert-run', async (_event, runId: string) => {
    return orchestrator.revertMergedRun(runId);
  });

  ipcMain.handle(
    'hub:submit-follow-up',
    async (
      _event,
      runId: string,
      payload: {
        prompt: string;
        attachments?: ImageAttachment[];
        pinnedFiles?: string[];
      },
    ) => {
      return orchestrator.submitFollowUp(runId, payload);
    },
  );

  ipcMain.handle('hub:send-run-message', (_event, runId: string, payload: Parameters<ControlPlaneOrchestrator['sendRunMessage']>[1]) =>
    orchestrator.sendRunMessage(runId, payload));
  ipcMain.handle('hub:update-queued-message', (_event, runId: string, messageId: string, patch: Parameters<ControlPlaneOrchestrator['updateQueuedMessage']>[2]) =>
    orchestrator.updateQueuedMessage(runId, messageId, patch));
  ipcMain.handle('hub:remove-queued-message', (_event, runId: string, messageId: string) =>
    orchestrator.removeQueuedMessage(runId, messageId));
  ipcMain.handle('hub:steer-queued-message', (_event, runId: string, messageId: string) =>
    orchestrator.promoteQueuedMessageToSteer(runId, messageId));
  ipcMain.handle('hub:test-desktop-toast', () => {
    const payload: DesktopToastPayload = {
      id: randomUUID(),
      kind: 'success',
      title: '系统通知连通性测试',
      body: '点击此通知可直接唤醒主界面并定位到目标任务会话。',
      actionLabel: '点击查看会话',
      timestamp: new Date().toISOString(),
    };
    dispatchDesktopToast(payload, { force: true });
    return { ok: true, payload };
  });

  // Project Memory & @File Context Pinning
  ipcMain.handle(
    'hub:list-repo-files',
    (_event, repoPath: string, query?: string, limit?: number) => {
      return listRepoFiles(repoPath, query, limit ?? 80);
    },
  );

  ipcMain.handle('hub:get-repo-memory', (_event, repoPath: string) => {
    return db.getRepoMemory(repoPath);
  });

  ipcMain.handle(
    'hub:add-repo-memory',
    (_event, repoPath: string, content: string, source?: 'manual' | 'audit_promoted') => {
      return db.addRepoMemoryRule(repoPath, content, source ?? 'manual');
    },
  );

  ipcMain.handle('hub:remove-repo-memory', (_event, repoPath: string, ruleId: string) => {
    return db.removeRepoMemoryRule(repoPath, ruleId);
  });

  // SOP Playbook Management & Triggers
  ipcMain.handle('hub:list-sops', () => {
    return db.listSopPlaybooks();
  });

  ipcMain.handle('hub:upsert-sop', (_event, edit: SopLibraryEdit) => saveLibrarySop(db, edit));

  ipcMain.handle('hub:delete-sop', (_event, sopId: string) => {
    db.deleteSopPlaybook(sopId);
    return { ok: true };
  });

  ipcMain.handle('hub:preview-sop-match', (_event, instruction: string, repoPath: string, criteria?: string) => orchestrator.previewSopMatch(instruction, repoPath, criteria));
  ipcMain.handle('hub:preview-workflow-sop', (_event, runId: string) => orchestrator.previewWorkflowSop(runId));

  ipcMain.handle('hub:promote-run-to-sop', (_event, runId: string, options?: { name: string; checks: number[] }) => {
    return orchestrator.promoteRunToSop(runId, options);
  });

  ipcMain.handle('hub:authorize-sop-suggestion', (_event, runId: string) => {
    return orchestrator.authorizeSopSuggestion(runId);
  });

  ipcMain.handle(
    'hub:dismiss-sop-suggestion',
    (_event, runId: string, ignoreForever?: boolean) => {
      return orchestrator.dismissSopSuggestion(runId, Boolean(ignoreForever));
    },
  );

  ipcMain.handle('hub:upgrade-sop-version', (_event, runId: string, note?: string) => {
    return orchestrator.upgradeSopVersion(runId, note);
  });

  ipcMain.handle('hub:export-sop-skill', (_event, sopId: string) => {
    return orchestrator.exportSopSkill(sopId);
  });

  ipcMain.handle('hub:import-sop-skill', (_event, markdown: string) => {
    return orchestrator.importSopSkill(markdown);
  });

  // Worktree Cache Cleanup, QQ/Channel Notification Bridge, MCP & PR Bundle
  ipcMain.handle('hub:cleanup-worktrees', async () => {
    return orchestrator.cleanupFinishedWorktrees();
  });

  ipcMain.handle(
    'hub:send-qq-payload',
    async (
      _event,
      payload: {
        message?: string;
        filePaths?: string[];
        targetName?: string;
        title?: string;
      },
    ) => {
      const settings = db.getConfig().notificationSettings;
      return sendToPhoneOrChannel({
        settings,
        message: payload.message,
        filePaths: payload.filePaths,
        overrideTargetName: payload.targetName,
        title: payload.title,
      });
    },
  );

  ipcMain.handle(
    'hub:test-notification',
    async (_event, overrideSettings?: Partial<NotificationSettings>) => {
      const merged: NotificationSettings = {
        ...db.getConfig().notificationSettings,
        ...(overrideSettings || {}),
      };
      return sendToPhoneOrChannel({
        settings: merged,
        title: 'Trio连通性测试',
        message: `Trio通知测试成功（通道：${merged.channel}，时间：${new Date().toLocaleTimeString()}）`,
      });
    },
  );

  ipcMain.handle('hub:import-node-skill-directory', async (_event) => {
    const win=getWindow();
    const result=win?await dialog.showOpenDialog(win,{title:'导入 Skill 技能目录',properties:['openDirectory']}):
      await dialog.showOpenDialog({title:'导入 Skill 技能目录',properties:['openDirectory']});
    if(result.canceled||!result.filePaths[0]) return undefined;
    return importSkillPackage(db, await readSkillDirectory(result.filePaths[0]));
  });
  ipcMain.handle('hub:install-node-skill', (_event,id:string,digest:string) =>
    installSkill(db,{id,digest}));
  ipcMain.handle('hub:try-node-script', async (_event, id: string, digest: string, script: string, args: string[], input: string) => {
    const skill = skillPackages(db, id)[0];
    if (!skill || skill.digest !== digest || !skill.entries?.includes(script)) throw new Error('请重新选择本机脚本。');
    const confirmation = await dialog.showMessageBox({
      type: 'warning', title: '确认试运行', message: skill.name + ' · ' + script,
      detail: '此脚本将以当前用户权限运行，可访问本机文件和网络。只在信任脚本及其依赖时继续。',
      buttons: ['取消', '试运行'], defaultId: 0, cancelId: 0,
    });
    if (confirmation.response !== 1) return;
    return runSkill(db, { id, digest, scripts: [script] }, script, args, input);
  });
  ipcMain.handle('hub:node-catalog', (_event, repoPath: string) => ({
    skills: orchestrator.listNodeSkills(repoPath),
    servers: db.getConfig().mcpServers.map(({ id, name, enabled }) => ({ id, name, enabled })),
  }));
  ipcMain.handle('hub:import-node-skill', (_event, markdown: string) => importNodeSkill(db, markdown));
  ipcMain.handle('hub:delete-node-skill', async (_event, id: string) => {
    await removeSkillPackage(db,id);
    db.deleteNodeSkill(id);
  });

  ipcMain.handle('hub:probe-mcp-tools', (_event, draft: AppPersistedConfig['mcpServers']) => probeMcpTools(draft));

  ipcMain.handle('hub:list-mcp-tools', async (_event, serverId?: string) => {
    const servers = db.getConfig().mcpServers || [];
    return mcpManager.listAllTools(serverId === undefined ? servers : servers.filter(server => server.id === serverId));
  });

  ipcMain.handle('hub:export-pr-bundle', async (_event, runId: string) => {
    return orchestrator.exportPrBundle(runId);
  });

  ipcMain.handle('hub:publish-pr', (_event, runId: string) =>
    orchestrator.publishPullRequest(runId, async detail => {
      const result = await dialog.showMessageBox({
        type: 'warning', title: '确认发布到 GitHub', message: '推送任务分支并创建 PR？', detail,
        buttons: ['取消', '推送并创建 PR'], defaultId: 0, cancelId: 0,
      });
      return result.response === 1;
    }));

  return () => {
    cancelChecks();
    orchestrator.off('run_updated', onRunUpdated);
    orchestrator.off('telemetry', onTelemetry);
    orchestrator.off('attention_needed', onAttentionNeeded);
  };
}
