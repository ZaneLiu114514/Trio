import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BrowserWindow, Menu, Tray, app, dialog, globalShortcut } from 'electron';
import { HubDatabase, type AppPersistedConfig } from './core/db.ts';
import { GitWorktreeManager } from './core/gitWorktree.ts';
import { mcpManager } from './core/mcpManager.ts';
import { extendCliPath } from './core/platform.ts';
import { ControlPlaneOrchestrator } from './core/orchestrator.ts';
import { QqInboundRemoteController } from './core/qqInboundPoller.ts';
import { SopScheduler } from './core/sopScheduler.ts';
import { registerIpcHandlers } from './ipc.ts';
import { registerUpdates } from './updates.ts';
import { runWorkflowSmoke } from './workflowSmoke.ts';
import { APP_USER_MODEL_ID, createAppIcon, DesktopToastManager } from './desktopToast.ts';

const isSmokeTest = process.env.AI_HUB_SMOKE_TEST === '1';
const smokeTempDir = isSmokeTest ? fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-smoke-')) : null;
// Electron derives userData from productName. Continue opening the existing desktop profile.
app.setPath('userData', smokeTempDir ?? path.join(app.getPath('appData'), 'AI 研发中台'));
if (process.platform === 'win32') app.setAppUserModelId(APP_USER_MODEL_ID);

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let db: HubDatabase | null = null;
let scheduler: SopScheduler | null = null;
let remoteController: QqInboundRemoteController | null = null;
let desktopToastManager: DesktopToastManager | null = null;
let wakeShortcut = '';

function applyRuntimeSettings(config: AppPersistedConfig): string | undefined {
  if (isSmokeTest) return;
  remoteController?.configure();
  const shortcut = config.globalWakeShortcut?.trim() ?? '';
  if (shortcut === wakeShortcut) return;
  if (!shortcut) {
    if (wakeShortcut) globalShortcut.unregister(wakeShortcut);
    wakeShortcut = '';
    return;
  }
  try {
    if (globalShortcut.register(shortcut, showMainWindow)) {
      if (wakeShortcut) globalShortcut.unregister(wakeShortcut);
      wakeShortcut = shortcut;
      return;
    }
  } catch {
    // Electron throws for invalid accelerator syntax.
  }
  const warning = '无法注册全局唤起快捷键 ' + shortcut + '（格式无效或已被占用）。'
    + (wakeShortcut ? '当前仍使用 ' + wakeShortcut + '。' : '');
  console.warn('[globalShortcut]', warning);
  return warning;
}
let cleanupIpc: (() => void) | null = null;

function showMainWindow(): void {
  if (isQuitting || !db) return;
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }
    mainWindow.show();
    mainWindow.focus();
  } else {
    mainWindow = createMainWindow();
  }
}

function createSystemTray(): void {
  if (isSmokeTest || tray) return;
  try {
    tray = new Tray(createAppIcon(16));
    tray.setToolTip('Trio · 三重奏');
    tray.setContextMenu(
      Menu.buildFromTemplate([
        {
          label: '打开 Trio',
          click: () => showMainWindow(),
        },
        { type: 'separator' },
        {
          label: '退出 Trio',
          click: () => {
            isQuitting = true;
            app.quit();
          },
        },
      ]),
    );
    tray.on('click', () => showMainWindow());
    tray.on('double-click', () => showMainWindow());
    tray.on('balloon-click', () => desktopToastManager?.handleBalloonClick());
  } catch {
    tray = null;
  }
}

function resolveBridgeScriptPath(): string {
  const candidates = [
    path.join(app.getAppPath(), 'resources', 'agy_bridge.py'),
    path.join(__dirname, '..', 'resources', 'agy_bridge.py'),
    path.join(process.resourcesPath || '', 'agy_bridge.py'),
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return candidates[0];
}

function createMainWindow(): BrowserWindow {
  const preloadPath = path.join(__dirname, 'preload.cjs');

  const win = new BrowserWindow({
    icon: createAppIcon(64),
    width: 1460,
    height: 920,
    minWidth: 1120,
    minHeight: 720,
    show: !isSmokeTest,
    backgroundColor: '#0d0d0f',
    title: 'Trio · 三重奏 — Claude · Gemini · GPT 协同研发与三方共审',
    titleBarStyle: process.platform === 'darwin' ? 'default' : 'hidden',
    titleBarOverlay: process.platform === 'darwin' ? false : {
      color: '#0d0d0f',
      symbolColor: '#a1a1aa',
      height: 38,
    },
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      backgroundThrottling: !isSmokeTest,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  win.on('close', (e) => {
    if (!isQuitting && !isSmokeTest && tray && db?.getConfig().minimizeToTray !== false) {
      e.preventDefault();
      win.hide();
    }
  });

  win.on('closed', () => {
    mainWindow = null;
    if (!isQuitting && process.platform !== 'darwin') app.quit();
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  win.on('page-title-updated', (event) => event.preventDefault());

  if (devUrl && !isSmokeTest) {
    void win.loadURL(devUrl);
  } else {
    const indexHtml = path.join(__dirname, '..', 'dist', 'index.html');
    void win.loadFile(indexHtml);
  }

  return win;
}

function cleanupAndExit(code: number): void {
  isQuitting = true;
  desktopToastManager?.destroy();
  desktopToastManager = null;
  try {
    tray?.destroy();
    tray = null;
  } catch {
    // ignore
  }
  try {
    scheduler?.stop();
    scheduler = null;
  } catch {
    // ignore
  }
  try {
    cleanupIpc?.();
    cleanupIpc = null;
  } catch {
    // ignore
  }
  try {
    mcpManager.closeAll();
  } catch {
    // ignore
  }
  try {
    db?.close();
    db = null;
  } catch {
    // ignore
  }
  if (smokeTempDir && fs.existsSync(smokeTempDir)) {
    try {
      fs.rmSync(smokeTempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  app.exit(code);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showMainWindow);
  void app.whenReady().then(startApplication);
}

function startApplication(): void {
  extendCliPath();
  const dataRoot = smokeTempDir ?? path.join(app.getPath('userData'), 'ai-coding-control-plane');

  const dbPath = path.join(dataRoot, 'hub-state.sqlite');
  const worktreesDir = path.join(dataRoot, 'worktrees');

  db = new HubDatabase(dbPath);
  // Exercise onboarding even on development machines with provider credentials in the environment.
  if (isSmokeTest) db.saveConfig({ credentials: { ...db.getConfig().credentials,
    openaiApiKey:'', geminiApiKey:'', anthropicApiKey:'', deepseekApiKey:'',
    openaiBaseUrl:'https://api.openai.com/v1', geminiBaseUrl:'https://generativelanguage.googleapis.com/v1beta',
    anthropicBaseUrl:'https://api.anthropic.com/v1', deepseekBaseUrl:'https://api.deepseek.com/v1',
  } });
  const gitMgr = new GitWorktreeManager(worktreesDir, async directory => {
    const { response } = await dialog.showMessageBox({
      type: 'warning', buttons: ['取消', '初始化并导入'], defaultId: 0, cancelId: 0,
      message: '此文件夹已有文件，是否创建 Git 仓库并提交？',
      detail: directory + '\n\nTrio 将把未被 Git 忽略的文件（.env 开头的文件除外）纳入首次本地提交和任务沙箱。请先排除凭据、私有文件及草稿。可取消并自行提交需要的文件。',
    });
    return response === 1;
  });
  const orchestrator = new ControlPlaneOrchestrator({
    db,
    gitMgr,
    agyBridgeScriptPath: resolveBridgeScriptPath(),
  });
  orchestrator.recoverInterruptedRunsOnStartup();

  const getConfig = () => db!.getConfig();
  remoteController = new QqInboundRemoteController({ orchestrator, getConfig, isSmokeTest });
  applyRuntimeSettings(getConfig());
  desktopToastManager = new DesktopToastManager({
    isSmokeTest,
    dataRoot,
    getTray: () => tray,
    onToastClick: (payload) => {
      showMainWindow();
      const contents = mainWindow?.webContents;
      if (!contents || contents.isDestroyed()) return;
      const send = () => {
        if (!contents.isDestroyed()) contents.send('hub:toast-clicked', payload);
      };
      if (contents.isLoadingMainFrame()) contents.once('did-finish-load', send);
      else send();
    },
  });

  const cleanupUpdates = registerUpdates(db, () => mainWindow, () => orchestrator.isBusyForUpdate(), isSmokeTest);
  const cleanupHub = registerIpcHandlers({
    db,
    orchestrator,
    agyBridgeScriptPath: resolveBridgeScriptPath(),
    getWindow: () => mainWindow,
    remoteController,
    desktopToastManager,
    onConfigChanged: applyRuntimeSettings,
    isSmokeTest,
  });
  cleanupIpc = () => {
    cleanupUpdates();
    cleanupHub();
  };

  if (!isSmokeTest) {
    scheduler = new SopScheduler({ db, orchestrator });
    scheduler.start();
    createSystemTray();
  }

  mainWindow ??= createMainWindow();

  if (isSmokeTest) {
    const smokeTimeout = setTimeout(() => {
      console.error('[SMOKE_TEST] FAIL: timed out waiting for renderer workflow verification');
      cleanupAndExit(1);
    }, 90_000);

    mainWindow.webContents.on('did-fail-load', (_e, code, desc) => {
      clearTimeout(smokeTimeout);
      console.error(`[SMOKE_TEST] FAIL: did-fail-load (${code}) ${desc}`);
      cleanupAndExit(1);
    });

    mainWindow.webContents.on('render-process-gone', (_e, details) => {
      clearTimeout(smokeTimeout);
      console.error(`[SMOKE_TEST] FAIL: render-process-gone (${details.reason})`);
      cleanupAndExit(1);
    });

    const consoleErrors: string[] = [];
    mainWindow.webContents.on('console-message', ({ level, message }) => {
      if (message.startsWith('[SMOKE_STAGE]')) console.log(message);
      if (level === 'error') {
        consoleErrors.push(message);
      }
    });

    mainWindow.webContents.on('did-finish-load', async () => {
      try {
        // Wait for React to finish IPC bootstrap and mount full UI (up to 8s)
        let info = { hasBridge: false, rootTextLen: 0, title: '', hasLanding: false, hasRunActions: false };
        for (let i = 0; i < 20; i++) {
          await new Promise((r) => setTimeout(r, 400));
          info = (await mainWindow?.webContents.executeJavaScript(`(() => {
            const root = document.getElementById('root');
            return {
              hasBridge: typeof window.aiHub === 'object' && typeof window.aiHub.getBootstrap === 'function',
              rootTextLen: root ? root.innerText.trim().length : 0,
              title: document.title,
              hasLanding: !!root?.querySelector('[data-welcome], [aria-label="查看 Token 用量与阶段耗时"]'),
              hasRunActions: ['execRemoteCommand', 'discardRunFile', 'openSandbox', 'probeQqInbound', 'relaunchQqAccessible',
                'sendRunMessage', 'updateQueuedMessage', 'removeQueuedMessage', 'steerQueuedMessage', 'testDesktopToast', 'onToastClicked']
                .every((action) => typeof window.aiHub?.[action] === 'function')
            };
          })()`)) as typeof info;
          if (info.hasBridge && info.rootTextLen > 120 && info.hasLanding && info.hasRunActions) break;
        }

        const remoteStatusOk = info.hasRunActions && await mainWindow?.webContents.executeJavaScript(
          'window.aiHub.execRemoteCommand("/status").then((reply) => reply.ok && reply.handled)',
        );
        const desktopToastOk = info.hasRunActions && await mainWindow?.webContents.executeJavaScript(
          'window.aiHub.testDesktopToast().then(({ ok, payload }) => ok && payload.kind === "success" && !!payload.id && payload.title === "系统通知连通性测试")',
        ) && BrowserWindow.getAllWindows().length === 1;
        const workflow = mainWindow && await runWorkflowSmoke(mainWindow.webContents);
        clearTimeout(smokeTimeout);
        if (info.title !== 'Trio · 三重奏' || !info.hasBridge || info.rootTextLen <= 120 || !info.hasLanding
          || !remoteStatusOk || !desktopToastOk || !workflow || consoleErrors.length > 0) {
          console.error('[SMOKE_TEST] FAIL: renderer check failed', { info, remoteStatusOk, desktopToastOk, workflow, consoleErrors });
          cleanupAndExit(1);
          return;
        }
        console.log(
          `[SMOKE_TEST] PASS: Electron loaded "${info.title}" (preload=${info.hasBridge}, renderedChars=${info.rootTextLen}, consoleErrors=0, workflowNodes=${workflow.nodes}, workflowEdges=${workflow.edges}, workflowShare=${workflow.share}, workflowSplit=${workflow.split}, workflowQqMock=${workflow.qqFile}, settingsTabs=${workflow.settingsTabs}, nodeEditor=${workflow.nodeEditor}, nodeDrag=${workflow.drag}, tierCatalog=${workflow.tierCatalog}, customNodeShare=${workflow.customNodeShare}, canvasNavigation=${workflow.canvasNavigation}, dialogueGraphRun=${workflow.dialogueRun})`,
        );
        cleanupAndExit(0);
      } catch (err) {
        clearTimeout(smokeTimeout);
        console.error('[SMOKE_TEST] FAIL:', err);
        cleanupAndExit(1);
      }
    });
  }

  app.on('activate', showMainWindow);
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('will-quit', () => {
  if (!isSmokeTest) globalShortcut.unregisterAll();
});

app.on('before-quit', () => {
  isQuitting = true;
  desktopToastManager?.destroy();
  desktopToastManager = null;
  remoteController?.stop();
  remoteController = null;
  try {
    tray?.destroy();
    tray = null;
  } catch {
    // ignore
  }
  try {
    scheduler?.stop();
    scheduler = null;
  } catch {
    // ignore
  }
  try {
    cleanupIpc?.();
    cleanupIpc = null;
  } catch {
    // ignore
  }
  try {
    mcpManager.closeAll();
  } catch {
    // ignore
  }
  try {
    db?.close();
    db = null;
  } catch {
    // ignore
  }
});
