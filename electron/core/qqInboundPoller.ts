import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import type { AppPersistedConfig } from './db.ts';
import { DEFAULT_NOTIFICATION_SETTINGS } from './defaults.ts';
import type { ControlPlaneOrchestrator } from './orchestrator.ts';
import { buildQqUiaPrelude, sendRemoteCommandReply } from './qqBridge.ts';
import type { QqSendResult } from './qqBridge.ts';
import type { NotificationSettings, RunStatus, TaskRun } from './types.ts';

const execFileAsync = promisify(execFile);
const ACTIVE: RunStatus[] = ['queued', 'planning', 'executing_round', 'cross_reviewing', 'final_auditing'];
const WAITING: RunStatus[] = ['waiting_plan_approval', 'waiting_human_arbitration'];
const COMMANDS = new Map([
  ['approve', 'approve'], ['放行', 'approve'], ['merge', 'merge'], ['合并', 'merge'],
  ['pause', 'pause'], ['暂停', 'pause'], ['status', 'status'], ['状态', 'status'],
  ['run', 'run'], ['执行', 'run'],
]);
const STATUS_LABELS: Partial<Record<RunStatus, string>> = {
  queued: '排队', planning: '规划', waiting_plan_approval: '待放行方案',
  waiting_human_input: '待桌面人工输入',
  executing_round: '执行中', cross_reviewing: '交叉审核', waiting_human_arbitration: '待人工仲裁',
  final_auditing: '终审', ready_to_merge: '待合并', completed_merged: '已合并',
  reverted: '已撤销', paused: '已暂停', failed: '失败', cancelled: '已取消',
};

export interface RemoteCommandResult {
  ok: boolean;
  handled: boolean;
  command: string;
  reply: string;
  runId?: string;
}

export interface QqInboundSnapshot {
  qqRunning: boolean;
  qqPids: number[];
  qqExePath: string | null;
  hasAccessibilityFlag: boolean;
  windowFound: boolean;
  descendantCount: number;
  accessibilityReady: boolean;
  activeHeaderState: 'match' | 'mismatch' | 'unknown';
  chatCommands: string[];
  previewCommand: string | null;
}

export interface QqInboundProbeResult {
  listenerActive: boolean;
  onebotPort: number;
  pollIntervalSec: number;
  targetName: string;
  snapshot: QqInboundSnapshot;
  error?: string;
}

export interface QqRelaunchResult {
  ok: boolean;
  exePath?: string;
  message: string;
}

interface OneBotMessage {
  post_type?: string;
  message_type?: string;
  message_id?: number | string;
  self_id?: number | string;
  user_id?: number | string;
  raw_message?: unknown;
  message?: string | { type: string; data?: { text?: string } }[];
}

function commandLine(text: string): boolean {
  return /^[/#]/.test(text.trim());
}

function runTitle(run: TaskRun): string {
  return (run.title || run.instruction).replace(/\s+/g, ' ').slice(0, 65);
}

const QQ_PROCESS_DISCOVERY_PS = String.raw`
$qqProcs = @(Get-Process -Name QQ,QQNT -ErrorAction SilentlyContinue)
$qqPids = @($qqProcs | Select-Object -ExpandProperty Id)
$qqWin32 = @()
if ($qqPids.Count -gt 0) {
  try {
    $qqWin32 = @(Get-CimInstance Win32_Process -Filter "Name='QQ.exe' OR Name='QQNT.exe'")
  } catch {
    try {
      $qqWin32 = @(Get-WmiObject Win32_Process -Filter "Name='QQ.exe' OR Name='QQNT.exe'")
    } catch {}
  }
}
function Find-QqExecutable {
  param($Paths)
  foreach ($candidate in $Paths) {
    if ($candidate -and $candidate -match '(?:^|[\\/])QQ(?:NT)?\.exe$' -and
        (Test-Path -LiteralPath $candidate -PathType Leaf -ErrorAction SilentlyContinue)) {
      return $candidate
    }
  }
}
$qqExePath = Find-QqExecutable -Paths @($qqProcs | ForEach-Object { try { $_.Path } catch {} })
if (-not $qqExePath) { $qqExePath = Find-QqExecutable -Paths @($qqWin32 | ForEach-Object { $_.ExecutablePath }) }
`;

export function buildQqPassiveReadPsScript(targetName = '我的手机'): string {
  const targetB64 = Buffer.from(targetName, 'utf8').toString('base64');
  return String.raw`
${buildQqUiaPrelude()}
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$target = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${targetB64}'))
${QQ_PROCESS_DISCOVERY_PS}
$hasAccessibilityFlag = @($qqWin32 | Where-Object {
  $_.CommandLine -match '(?:^|[\s"])--force-renderer-accessibility(?=$|[\s"])'
}).Count -gt 0
$snapshot = @{
  qqRunning = $qqPids.Count -gt 0
  qqPids = $qqPids
  qqExePath = $qqExePath
  hasAccessibilityFlag = $hasAccessibilityFlag
  windowFound = $false
  descendantCount = 0
  accessibilityReady = $hasAccessibilityFlag
  activeHeaderState = 'unknown'
  chatCommands = @()
  previewCommand = $null
}

function Get-QqCommandLines {
  param($Item, [string]$Name)
  $values = @($Name)
  try {
    $vp = $null
    if ($Item.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
      $values += $vp.Current.Value
    }
  } catch {}
  $commands = @()
  foreach ($value in $values) {
    foreach ($line in ($value -split '[\r\n]+')) {
      $trimmed = $line.Trim()
      if ($trimmed -match '^[/#]' -and $commands -cnotcontains $trimmed) { $commands += $trimmed }
    }
  }
  return $commands
}

function Get-QqOrderedChatCommands {
  param($Candidates)
  $accepted = [System.Collections.Generic.List[object]]::new()
  foreach ($bubble in ($Candidates | Sort-Object Area, Priority)) {
    $overlap = $false
    foreach ($other in $accepted) {
      if ($bubble.Line -ceq $other.Line -and $bubble.Left -lt $other.Right -and $other.Left -lt $bubble.Right -and
          $bubble.Top -lt $other.Bottom -and $other.Top -lt $bubble.Bottom) {
        $overlap = $true
        break
      }
    }
    if (-not $overlap) { $accepted.Add($bubble) }
  }
  $lines = [System.Collections.Generic.List[string]]::new()
  foreach ($bubble in ($accepted | Sort-Object Top, Left)) { $lines.Add($bubble.Line) }
  return $lines
}

if ($qqPids.Count -gt 0) {
  $scope = [System.Windows.Automation.TreeScope]
  $control = [System.Windows.Automation.ControlType]
  $chatTypes = @($control::Text, $control::ListItem, $control::Group, $control::Custom)
  $headerRanks = @{ unknown = 0; mismatch = 1; match = 2 }
  $trueCondition = [System.Windows.Automation.Condition]::TrueCondition
  $windows = [System.Windows.Automation.AutomationElement]::RootElement.FindAll($scope::Children, $trueCondition)
  foreach ($window in $windows) {
    try {
      $current = $window.Current
      if ($qqPids -notcontains $current.ProcessId -or $current.IsOffscreen) { continue }
      $name = $current.Name
      $isMainWindow = $name -eq 'QQ'
      if (-not $isMainWindow -and -not (Test-NameMatchesTarget -Name $name -Target $target)) { continue }

      $snapshot.windowFound = $true
      $hwnd = [IntPtr]$current.NativeWindowHandle
      $winRect = Get-QqWindowBounds -Hwnd $hwnd
      if ($null -eq $winRect) { $winRect = $current.BoundingRectangle }
      $dpiScale = Get-QqDpiScale -Hwnd $hwnd
      $descendants = Get-QqDescendants -WinEl $window
      $snapshot.descendantCount = [Math]::Max($snapshot.descendantCount, $descendants.Count)
      if ($winRect.Width -le 0 -or $winRect.Height -le 0) { continue }
      $headerState = if ($isMainWindow) {
        Get-QqRightHeaderState -Descendants $descendants -Bounds $winRect -DpiScale $dpiScale -Target $target
      } else { 'match' }
      if ($headerRanks[$headerState] -gt $headerRanks[$snapshot.activeHeaderState]) {
        $snapshot.activeHeaderState = $headerState
      }

      $chatCandidates = [System.Collections.Generic.List[object]]::new()
      $sessionItems = [System.Collections.Generic.List[object]]::new()
      $topInset = if ($isMainWindow) { 65 } else { 45 }
      $targetTop = $null
      foreach ($item in $descendants) {
        try {
          $node = $item.Current
          $type = $node.ControlType
          if ($node.IsOffscreen -or $type -eq $control::Edit) { continue }
          $r = $node.BoundingRectangle
          if ($r.IsEmpty -or $r.Width -le 0 -or $r.Height -le 0) { continue }
          if ($headerState -eq 'match' -and $type -in $chatTypes -and
              $r.Top -gt ($winRect.Top + $topInset * $dpiScale) -and
              $r.Bottom -lt ($winRect.Bottom - 135 * $dpiScale) -and
              (-not $isMainWindow -or $r.Left -ge ($winRect.Left + 280 * $dpiScale))) {
            $priority = if ($type -eq $control::Text) { 0 } else { 1 }
            foreach ($line in (Get-QqCommandLines -Item $item -Name $node.Name)) {
              $chatCandidates.Add([pscustomobject]@{
                Line = $line; Top = $r.Top; Left = $r.Left; Right = $r.Right; Bottom = $r.Bottom
                Area = $r.Width * $r.Height; Priority = $priority
              })
            }
          }

          if ($isMainWindow -and $null -eq $snapshot.previewCommand -and
              $r.Left -ge ($winRect.Left + 45 * $dpiScale) -and $r.Right -le ($winRect.Left + 320 * $dpiScale) -and
              $r.Top -gt ($winRect.Top + 65 * $dpiScale) -and $r.Bottom -lt ($winRect.Bottom - 55 * $dpiScale)) {
            $nodeName = [string]$node.Name
            $sessionItems.Add([pscustomobject]@{ Item = $item; Name = $nodeName; Top = $r.Top })
            if (Test-NameMatchesTarget -Name $nodeName -Target $target) {
              if ($null -eq $targetTop) { $targetTop = $r.Top }
              $snapshot.previewCommand = (Get-QqCommandLines -Item $item -Name $nodeName | Select-Object -First 1)
            }
          }
        } catch {}
      }

      $chatCommands = @(Get-QqOrderedChatCommands -Candidates $chatCandidates)
      # The same chat can appear in multiple windows. Use the window with the most visible messages.
      if ($chatCommands.Count -gt $snapshot.chatCommands.Count) { $snapshot.chatCommands = $chatCommands }
      if ($null -ne $targetTop -and $null -eq $snapshot.previewCommand) {
        $nearbyItems = $sessionItems | Where-Object {
          [Math]::Abs($_.Top - $targetTop) -le (52 * $dpiScale)
        } | Sort-Object { [Math]::Abs($_.Top - $targetTop) }
        foreach ($row in $nearbyItems) {
          $snapshot.previewCommand = (Get-QqCommandLines -Item $row.Item -Name $row.Name | Select-Object -First 1)
          if ($snapshot.previewCommand) { break }
        }
      }
    } catch {}
  }
  $snapshot.accessibilityReady = ($snapshot.descendantCount -gt 20) -or $hasAccessibilityFlag
}
ConvertTo-Json -InputObject $snapshot -Compress -Depth 4
`.trim();
}

export function buildQqRelaunchAccessiblePsScript(): string {
  return String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
${QQ_PROCESS_DISCOVERY_PS}
if (-not $qqExePath) {
  $registryPaths = @(
    'HKLM:\SOFTWARE\WOW6432Node\Tencent\QQNT',
    'HKLM:\SOFTWARE\Tencent\QQNT',
    'HKCU:\Software\Tencent\QQNT'
  )
  $installPaths = foreach ($key in $registryPaths) {
    $properties = Get-ItemProperty -LiteralPath $key -ErrorAction SilentlyContinue
    foreach ($installPath in @($properties.InstallLocation, $properties.InstallPath, $properties.InstallDir, $properties.Path, $properties.'(default)')) {
      if ($installPath) {
        $expanded = [Environment]::ExpandEnvironmentVariables($installPath.Trim('"'))
        $expanded
        Join-Path -Path $expanded -ChildPath 'QQ.exe'
        Join-Path -Path $expanded -ChildPath 'QQNT.exe'
      }
    }
  }
  $standardPaths = foreach ($programFiles in @($env:ProgramFiles, [Environment]::GetEnvironmentVariable('ProgramFiles(x86)'))) {
    if ($programFiles) { Join-Path -Path $programFiles -ChildPath 'Tencent\QQNT\QQ.exe' }
  }
  $qqExePath = Find-QqExecutable -Paths (@($installPaths) + @($standardPaths))
}
if (-not $qqExePath) {
  ConvertTo-Json -InputObject @{ ok = $false; message = '未找到桌面版 QQ 安装路径，请先启动 QQ 后重试。' } -Compress
  exit 0
}

try {
  foreach ($p in $qqProcs) { try { [void]$p.CloseMainWindow() } catch {} }
  $deadline = [DateTime]::UtcNow.AddSeconds(4)
  do {
    $remaining = @(Get-Process -Name QQ,QQNT -ErrorAction SilentlyContinue)
    if ($remaining.Count -eq 0) { break }
    if ([DateTime]::UtcNow -ge $deadline) {
      foreach ($p in $remaining) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
      Start-Sleep -Milliseconds 500
      if (Get-Process -Name QQ,QQNT -ErrorAction SilentlyContinue) { throw '无法关闭现有 QQ 进程，请退出 QQ 后重试。' }
      break
    }
    Start-Sleep -Milliseconds 150
  } while ($true)

  Start-Process -FilePath $qqExePath -ArgumentList '--force-renderer-accessibility'
  Start-Sleep -Milliseconds 2500
  ConvertTo-Json -InputObject @{
    ok = $true
    exePath = $qqExePath
    message = '已以无障碍接收模式重启 QQ，请稍候 2~3 秒后点击「探测接收通道状态」确认。'
  } -Compress
} catch {
  ConvertTo-Json -InputObject @{ ok = $false; exePath = $qqExePath; message = ('重启 QQ 失败：' + $_.Exception.Message) } -Compress
}
`.trim();
}

function emptyQqInboundSnapshot(): QqInboundSnapshot {
  return {
    qqRunning: false, qqPids: [], qqExePath: null, hasAccessibilityFlag: false,
    windowFound: false, descendantCount: 0, accessibilityReady: false, activeHeaderState: 'unknown',
    chatCommands: [], previewCommand: null,
  };
}

async function runQqPowerShell(script: string, timeout: number, signal?: AbortSignal): Promise<unknown> {
  // Keep EncodedCommand within the Windows command-line limit as the UIA script grows.
  if (script.length > 11_000) {
    const packed = gzipSync(script).toString('base64');
    script = `
      $bytes = [Convert]::FromBase64String('${packed}')
      $stream = [IO.Compression.GZipStream]::new([IO.MemoryStream]::new($bytes), [IO.Compression.CompressionMode]::Decompress)
      $reader = [IO.StreamReader]::new($stream)
      try { $source = $reader.ReadToEnd() } finally { $reader.Dispose() }
      & ([ScriptBlock]::Create($source))
    `;
  }
  const { stdout } = await execFileAsync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'),
  ], { windowsHide: true, timeout, maxBuffer: 262_144, signal }).catch((error) => {
    if (error.killed) throw new Error('桌面 QQ 探测或操作超时。');
    const code = error.code ? ` (${error.code})` : '';
    throw new Error(`无法运行桌面 QQ PowerShell 脚本${code}。`);
  });
  return JSON.parse(stdout.trim());
}

function normalizeArray<T>(value: T[] | T | null | undefined): T[] {
  return Array.isArray(value) ? value : value ? [value] : [];
}

export async function readQqInboundSnapshot(signal?: AbortSignal, targetName?: string): Promise<QqInboundSnapshot> {
  if (process.platform !== 'win32') return emptyQqInboundSnapshot();
  const raw = await runQqPowerShell(buildQqPassiveReadPsScript(targetName), 12_000, signal) as QqInboundSnapshot;
  return { ...raw, chatCommands: normalizeArray(raw.chatCommands), qqPids: normalizeArray(raw.qqPids) };
}

export class QqInboundRemoteController {
  private server?: http.Server;
  private pollAbort?: AbortController;
  private pollTimer?: ReturnType<typeof setTimeout>;
  private settingsKey = '';
  private generation = 0;
  private pending = Promise.resolve();
  private readonly recent = new Map<string, number>();

  private readonly deps: {
    orchestrator: ControlPlaneOrchestrator;
    getConfig: () => AppPersistedConfig;
    sendReply?: (settings: NotificationSettings, message: string) => Promise<QqSendResult | void>;
    readVisible?: (signal: AbortSignal) => Promise<string[] | QqInboundSnapshot | null>;
    isSmokeTest?: boolean;
    testMode?: boolean;
  };

  constructor(deps: QqInboundRemoteController['deps']) {
    this.deps = deps;
  }

  async executeRemoteCommand(rawText: string, options?: { testMode?: boolean; forceSendReply?: boolean }): Promise<RemoteCommandResult> {
    const match = typeof rawText === 'string' ? rawText.trim().match(/^[/#]([^\s]+)(?:\s+([\s\S]+))?$/) : null;
    const command = COMMANDS.get(match?.[1].toLowerCase() ?? '');
    if (!command) {
      return { ok: false, handled: false, command: match?.[1] ?? '', reply: '未识别的指令，使用 /状态 查看任务。' };
    }

    const arg = match?.[2]?.trim() ?? '';
    const { orchestrator } = this.deps;
    const result = (ok: boolean, reply: string, runId?: string): RemoteCommandResult =>
      ({ ok, handled: true, command, reply, ...(runId ? { runId } : {}) });
    let response: RemoteCommandResult;
    try {
      if (command === 'status') {
        const active = orchestrator.listRemoteRuns([...ACTIVE, ...WAITING, 'waiting_human_input', 'ready_to_merge'], 5);
        const runs = active.length ? active : orchestrator.listRemoteRuns(undefined, 3);
        response = result(true, runs.length ? runs.map((run) =>
          [runTitle(run), run.status === 'completed_merged' && !run.mergedCommitSha ? '已完成' : STATUS_LABELS[run.status] || run.status, run.activeStageSlot,
            run.currentRoundIndex ? '第 ' + run.currentRoundIndex + ' 轮' : undefined, run.id]
            .filter(Boolean).join(' · '),
        ).join('\n') : '暂无任务。');
      } else if (command === 'run') {
        const config = this.deps.getConfig();
        const repoPath = (config.lastRepoPath || '').trim();
        if (!arg) {
          response = result(false, '请在 /执行 后填写任务内容。');
        } else if (repoPath && !fs.statSync(repoPath, { throwIfNoEntry: false })?.isDirectory()) {
          response = result(false, '最近使用的仓库目录无效，请先在中台选择仓库。');
        } else {
          const run = await orchestrator.createAndStartRun({
            instruction: arg, repoPath, topology: config.defaultTopology,
            roleBindings: config.defaultRoleBindings, switches: config.defaultSwitches,
            stageConfig: config.defaultStageConfig, rememberDefaults: false,
          });
          response = result(true, '已启动 ' + runTitle(run) + '\n任务 ID：' + run.id, run.id);
        }
      } else {
        const statuses: RunStatus[] = command === 'approve' ? WAITING : command === 'pause' ? ACTIVE : ['ready_to_merge'];
        const run = arg ? orchestrator.getRemoteRun(arg) : orchestrator.listRemoteRuns(statuses, 1)[0];
        if (!run || !statuses.includes(run.status)) {
          response = result(false, arg ? '任务不存在或当前状态不支持该指令。' : '暂无符合该指令的任务。');
        } else {
          if (command === 'merge') {
            const merged = await orchestrator.mergeRunToMainRepo(run.id);
            if (merged.status !== 'completed_merged') throw new Error(merged.statusMessage);
          }
          else if (command === 'pause') orchestrator.pauseRun(run.id);
          else if (run.status === 'waiting_human_arbitration') {
            await orchestrator.resolveHumanArbitration(run.id, 'force_pass_round');
          } else await orchestrator.approvePlanAndContinue(run.id);
          const action = command === 'merge' ? '已合并' : command === 'pause' ? '已暂停' : '已放行';
          response = result(true, action + ' ' + runTitle(run) + ' (' + run.id + ')', run.id);
        }
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message.split(/\r?\n/, 1)[0] : String(error);
      response = result(false, '指令执行失败：' + detail.slice(0, 300));
    }

    const forceSendReply = options?.forceSendReply === true;
    if (!this.deps.isSmokeTest && !this.deps.testMode && (!options?.testMode || forceSendReply)) {
      const sendReply = this.deps.sendReply ?? sendRemoteCommandReply;
      const delivery = Promise.resolve().then(() => sendReply(this.deps.getConfig().notificationSettings, response.reply));
      if (forceSendReply) {
        try {
          const sendResult = await delivery;
          response.reply += sendResult && !sendResult.ok
            ? `\n\n[回推 QQ 失败：${sendResult.reason || '请检查 QQ 配置'}]`
            : '\n\n[已回推至 QQ]';
        } catch (error) {
          response.reply += `\n\n[回推 QQ 失败：${error instanceof Error ? error.message : String(error)}]`;
        }
      } else {
        void delivery.catch((error) => console.warn('[QQ remote] Reply failed:', error));
      }
    }
    return response;
  }

  async probeInboundStatus(): Promise<QqInboundProbeResult> {
    const settings = this.deps.getConfig().notificationSettings;
    const probe: QqInboundProbeResult = {
      listenerActive: Boolean(this.settingsKey && !this.deps.isSmokeTest),
      onebotPort: settings.onebotReversePort ?? DEFAULT_NOTIFICATION_SETTINGS.onebotReversePort!,
      pollIntervalSec: settings.remotePollIntervalSec ?? DEFAULT_NOTIFICATION_SETTINGS.remotePollIntervalSec!,
      targetName: this.getTargetName(),
      snapshot: emptyQqInboundSnapshot(),
    };
    if (!this.deps.isSmokeTest && process.platform === 'win32') {
      try {
        probe.snapshot = await readQqInboundSnapshot(undefined, probe.targetName);
      } catch (error) {
        probe.error = error instanceof Error ? error.message : String(error);
      }
    }
    return probe;
  }

  async relaunchQqAccessible(): Promise<QqRelaunchResult> {
    if (this.deps.isSmokeTest || this.deps.testMode || process.env.AI_HUB_SMOKE_TEST === '1' || process.platform !== 'win32') {
      return { ok: false, message: '当前处于测试或非 Windows 环境，已安全跳过重启 QQ。' };
    }
    try {
      return await runQqPowerShell(buildQqRelaunchAccessiblePsScript(), 20_000) as QqRelaunchResult;
    } catch (error) {
      return { ok: false, message: '重启 QQ 失败：' + (error instanceof Error ? error.message : String(error)) };
    }
  }

  private getTargetName(): string {
    return this.deps.getConfig().notificationSettings.qqTargetName?.trim() || '我的手机';
  }

  configure(): void {
    const settings = this.deps.getConfig().notificationSettings;
    if (!settings.enableTwoWayRemote || this.deps.isSmokeTest) {
      if (this.settingsKey) this.stop();
      return;
    }
    const interval = settings.remotePollIntervalSec ?? DEFAULT_NOTIFICATION_SETTINGS.remotePollIntervalSec!;
    const port = settings.onebotReversePort ?? DEFAULT_NOTIFICATION_SETTINGS.onebotReversePort!;
    const key = port + ':' + interval;
    if (key === this.settingsKey) return;
    this.stop();
    this.settingsKey = key;
    const generation = this.generation;
    const server = http.createServer((req, res) => {
      void this.handleOneBot(req, res, generation);
    });
    server.requestTimeout = 10_000;
    server.headersTimeout = 5000;
    server.on('error', (error) => console.warn('[QQ remote] OneBot listener:', error.message));
    this.server = server.listen(port, '127.0.0.1');
    this.pollVisible(interval * 1000, generation);
  }

  stop(): void {
    this.generation++;
    this.settingsKey = '';
    this.pollAbort?.abort();
    clearTimeout(this.pollTimer);
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = undefined;
  }

  private enqueue(text: string, generation: number): void {
    this.pending = this.pending.then(async () => {
      if (generation === this.generation) await this.executeRemoteCommand(text);
    }).catch((error) => console.warn('[QQ remote] Command failed:', error));
  }

  private remember(key: string, ttlMs: number): boolean {
    const now = Date.now();
    if ((this.recent.get(key) ?? 0) > now) return false;
    this.recent.delete(key);
    this.recent.set(key, now + ttlMs);
    if (this.recent.size > 4096) {
      const oldest = this.recent.keys().next().value;
      if (oldest !== undefined) this.recent.delete(oldest);
    }
    return true;
  }

  private async handleOneBot(req: http.IncomingMessage, res: http.ServerResponse, generation: number): Promise<void> {
    const finish = (code: number, status: string) => {
      if (res.destroyed) return;
      res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status }));
    };
    if (req.method !== 'POST') return finish(405, 'method_not_allowed');
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
      return finish(415, 'expected_json');
    }
    let body = '';
    req.setEncoding('utf8');
    try {
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 256_000) return finish(413, 'too_large');
      }
      const event = JSON.parse(body) as OneBotMessage | null;
      if (generation === this.generation && (event?.post_type === 'message' || event?.post_type === 'message_sent')
        && (!event.message_type || event.message_type === 'private')) {
        const settings = this.deps.getConfig().notificationSettings;
        const sender = settings.onebotTargetQq?.trim();
        if (sender && String(event.user_id) !== sender) return finish(200, 'ok');
        const raw = typeof event.raw_message === 'string' ? event.raw_message : undefined;
        const message = typeof event.message === 'string'
          ? event.message
          : Array.isArray(event.message) ? event.message.map((segment) =>
            segment?.type === 'text' ? segment.data?.text ?? '' : '\uFFFC').join('') : '';
        const text = (raw || message).trim();
        if (commandLine(text)) {
          const key = event.message_id === undefined
            ? 'text:' + text : 'id:' + (event.self_id ?? '') + ':' + event.message_id;
          if (this.remember(key, event.message_id === undefined ? 60_000 : 86_400_000)) {
            const fromUi = (this.recent.get('uia:' + text) ?? 0) > Date.now();
            this.remember('http:' + text, 30_000);
            if (!fromUi) this.enqueue(text, generation);
          }
        }
      }
      finish(200, 'ok');
    } catch {
      finish(400, 'invalid_json');
    }
  }

  private pollVisible(intervalMs: number, generation: number): void {
    const abort = new AbortController();
    this.pollAbort = abort;
    let chatCounts = new Map<string, number>();
    let lastPreview: string | null = null;
    let seeded = false;
    let lastTargetName: string | undefined;
    const poll = async () => {
      try {
        const targetName = this.getTargetName();
        if (targetName !== lastTargetName) {
          chatCounts.clear();
          lastPreview = null;
          seeded = false;
          lastTargetName = targetName;
        }
        const raw = await (this.deps.readVisible
          ? this.deps.readVisible(abort.signal)
          : readQqInboundSnapshot(abort.signal, targetName));
        if (!raw || abort.signal.aborted || targetName !== this.getTargetName()) return;
        if (!Array.isArray(raw) && !raw.windowFound) {
          if (!raw.qqRunning) seeded = false;
          return;
        }

        const chatCommands = Array.isArray(raw) ? raw : raw.chatCommands;
        const previewCommand = Array.isArray(raw) ? null : raw.previewCommand;
        const nextPreview = previewCommand && commandLine(previewCommand) ? previewCommand.trim() : null;
        const nextCounts = new Map<string, number>();
        for (const line of chatCommands) {
          const text = line.trim();
          if (commandLine(text)) nextCounts.set(text, (nextCounts.get(text) ?? 0) + 1);
        }
        if (!seeded) {
          chatCounts = nextCounts;
          lastPreview = nextPreview;
          seeded = true;
          return;
        }

        for (const [text, nextCount] of nextCounts) {
          const delta = nextCount - (chatCounts.get(text) ?? 0);
          if (delta > 0 && (this.recent.get('http:' + text) ?? 0) <= Date.now()) {
            this.remember('uia:' + text, 30_000);
            for (let count = 0; count < delta; count++) this.enqueue(text, generation);
          }
        }
        chatCounts = nextCounts;
        if (!nextCounts.size && nextPreview && nextPreview !== lastPreview &&
            (this.recent.get('http:' + nextPreview) ?? 0) <= Date.now()) {
          this.remember('uia:' + nextPreview, 30_000);
          this.enqueue(nextPreview, generation);
        }
        lastPreview = nextPreview;
      } catch (error) {
        if (!abort.signal.aborted) console.warn('[QQ remote] Passive reader:', String(error));
      } finally {
        if (!abort.signal.aborted) this.pollTimer = setTimeout(() => void poll(), intervalMs);
      }
    };
    void poll();
  }
}
