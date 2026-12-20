import { defaultPython } from './platform.ts';
import { ASTRA_MODEL_ID } from './modelAliases.ts';
import type {
  AutomationSwitches,
  GlobalCredentials,
  ModelSpec,
  NotificationSettings,
  RoleBinding,
  RoleSlotId,
  WorkflowTopology,
} from './types.ts';

export * from './stageConfig.ts';

export const BUILTIN_MODELS: ModelSpec[] = [
  {
    id: 'carbon',
    displayName: 'Gemini 4 Carbon',
    vendor: 'google',
    familyBadge: 'Gemini 4 · Flagship Reasoning',
    cliModelId: 'gemini-4-carbon-high',
    apiModelId: 'gemini-4-carbon',
    preferredCliDriver: 'antigravity_sdk',
    preferredApiProtocol: 'gemini_native',
    defaultThinking: 'high',
    description: 'Google 旗舰深度推理模型：擅长全局系统架构、契约设计与跨模块一致性盲审',
  },
  {
    id: 'neon',
    displayName: 'Gemini 4 Neon',
    vendor: 'google',
    familyBadge: 'Gemini 4 · High-Velocity',
    cliModelId: 'gemini-4-neon-high',
    apiModelId: 'gemini-4-neon',
    preferredCliDriver: 'antigravity_sdk',
    preferredApiProtocol: 'gemini_native',
    defaultThinking: 'high',
    description: '负责理解需求、拆分任务和协调前后端，也可直接处理轻量文案修改',
  },
  {
    id: 'astra',
    displayName: 'GPT-6.3 Astra',
    vendor: 'openai',
    familyBadge: 'GPT-6.3 · Engineering & Reasoning',
    cliModelId: ASTRA_MODEL_ID,
    apiModelId: ASTRA_MODEL_ID,
    preferredCliDriver: 'codex_cli',
    preferredApiProtocol: 'openai_compatible',
    defaultThinking: 'max',
    description: '默认编码与推理模型：负责工程实现、后端与算法，也可单独承担核心逻辑和并发边界审计',
  },
  {
    id: 'fable', displayName: 'Claude Fable 5.2', vendor: 'anthropic',
    familyBadge: 'Claude 5.2 · Frontier Auditor', cliModelId: 'claude-fable-5-2', apiModelId: 'claude-fable-5-2',
    preferredCliDriver: 'claude_cli', preferredApiProtocol: 'anthropic_native', defaultThinking: 'high',
    description: '方案、工程与安全审计',
  },
  {
    id: 'deepseek',
    displayName: 'DeepSeek V4.1 Flash',
    vendor: 'deepseek',
    familyBadge: 'deepseek-v4.1-flash-1017',
    cliModelId: 'deepseek-v4.1-flash-1017',
    apiModelId: 'deepseek-v4.1-flash-1017',
    preferredCliDriver: 'dsh_cli',
    preferredApiProtocol: 'openai_compatible',
    defaultThinking: 'medium',
    description: 'DeepSeek V4.1 Flash 高速主力模型：优先通过本地 dsh CLI 或官方 API 承接脚手架、配置、文档与基础测试等简单自动化任务',
  },
  {
    id: 'deepseek-reasoner',
    displayName: 'DeepSeek R1 (Reasoner)',
    vendor: 'deepseek',
    familyBadge: 'DeepSeek · Deep Reasoner',
    cliModelId: 'deepseek-reasoner',
    apiModelId: 'deepseek-reasoner',
    preferredCliDriver: 'dsh_cli',
    preferredApiProtocol: 'openai_compatible',
    defaultThinking: 'high',
    description: 'DeepSeek 深度推理模型：可用于自动化任务升级、逻辑推演或备选评审节点热切换',
  },
  {
    id: 'hydrogen',
    displayName: 'Gemini 4 Hydrogen',
    vendor: 'google',
    familyBadge: 'Gemini 4 · Alt Tier',
    cliModelId: 'gemini-4-hydrogen-high',
    apiModelId: 'gemini-4-hydrogen',
    preferredCliDriver: 'antigravity_sdk',
    preferredApiProtocol: 'gemini_native',
    defaultThinking: 'high',
    description: '备选替换模型：可用于单节点热切换或配额轮换',
  },
  {
    id: 'claude-opus-5-5',
    displayName: 'Claude Opus 5.5',
    vendor: 'anthropic',
    familyBadge: 'Claude 5.5 · Deep Architect',
    cliModelId: 'claude-opus-5-5-high',
    apiModelId: 'claude-opus-5-5',
    preferredCliDriver: 'claude_cli',
    preferredApiProtocol: 'anthropic_native',
    defaultThinking: 'high',
    description: '负责前端界面与交互实现，也可参与工程评审。支持 Claude Code、Antigravity、Anthropic API 和兼容中转',
  },
  {
    id: 'claude-sonnet-5-5',
    displayName: 'Claude Sonnet 5.5',
    vendor: 'anthropic',
    familyBadge: 'Claude 5.5 · Fast Coder',
    cliModelId: 'claude-sonnet-5-5-high',
    apiModelId: 'claude-sonnet-5-5',
    preferredCliDriver: 'claude_cli',
    preferredApiProtocol: 'anthropic_native',
    defaultThinking: 'high',
    description: '高速编码模型，支持 Claude Code CLI、Antigravity CLI / SDK、Anthropic Messages API 和兼容中转',
  },
];

export const ROLE_SLOT_META: Record<
  RoleSlotId,
  {
    title: string;
    schemeASubtitle: string;
    schemeBSubtitle: string;
    badgeColor: string;
  }
> = {
  reviewer_claude: {
    title: 'Stage 1B & 3C · Claude 工程与安全盲审',
    schemeASubtitle: '方案会审 + 每轮 Diff 工程质量、安全边界与可维护性盲审',
    schemeBSubtitle: '方案会审 + 每轮 Diff 工程质量、安全边界与可维护性盲审',
    badgeColor: 'orange',
  },
  planner: {
    title: 'Stage 1A · 顶层方案与契约',
    schemeASubtitle: '出全局方案 + 里程碑验收规范（严审模式开启三方方案共审）',
    schemeBSubtitle: '出全局方案 + 前后端接口契约（严审模式开启三方方案共审）',
    badgeColor: 'indigo',
  },
  auto_chore: {
    title: '按需工具 · DeepSeek 自动化助手',
    schemeASubtitle: '不占独立主环节，供主环节随时按需触发（脚手架/配置/文档/测试桩与 SOP 快办）',
    schemeBSubtitle: '不占独立主环节，供主环节随时按需触发（脚手架/配置/文档/测试桩与 SOP 快办）',
    badgeColor: 'sky',
  },
  executor_lead: {
    title: 'Stage 2 · 主执行 / 指挥官',
    schemeASubtitle: 'Tech Lead 拆单指挥 Astra 并内审验收',
    schemeBSubtitle: '执行非后端模块 + 前后端合流联调',
    badgeColor: 'cyan',
  },
  backend_builder: {
    title: 'Stage 2 · 后端专精 / 全量施工',
    schemeASubtitle: '受 Neon 指挥完成全部代码施工与自测',
    schemeBSubtitle: '专职实现后端 API / 数据层 / 服务模块',
    badgeColor: 'emerald',
  },
  reviewer_arch: {
    title: 'Stage 3A · 交叉审核 (架构视角)',
    schemeASubtitle: '每轮 Diff 盲审架构一致性与契约遵循',
    schemeBSubtitle: '每轮 Diff 盲审架构一致性与契约遵循',
    badgeColor: 'violet',
  },
  auditor_algo_core: {
    title: 'Stage 1B / 3B / 4 · 方案严审与算法审计',
    schemeASubtitle: '每轮 Diff 交叉盲审 + 复杂度/边界/并发审计',
    schemeBSubtitle: '每轮 Diff 交叉盲审 + 复杂度/边界/并发审计',
    badgeColor: 'amber',
  },
};

export function createDefaultRoleBindings(
  defaultChannel: 'cli_sdk' | 'api_harness' | 'dry_run_sim' = 'cli_sdk',
): Record<RoleSlotId, RoleBinding> {
  return {
    reviewer_claude: {
      slotId: 'reviewer_claude',
      modelSpecId: 'claude-opus-5-5',
      channel: defaultChannel,
      thinkingLevel: 'high',
    },
    planner: {
      slotId: 'planner',
      modelSpecId: 'carbon',
      channel: defaultChannel,
      thinkingLevel: 'high',
    },
    auto_chore: {
      slotId: 'auto_chore',
      modelSpecId: 'deepseek',
      channel: defaultChannel,
      thinkingLevel: 'medium',
    },
    executor_lead: {
      slotId: 'executor_lead',
      modelSpecId: 'neon',
      channel: defaultChannel,
      thinkingLevel: 'high',
    },
    backend_builder: {
      slotId: 'backend_builder',
      modelSpecId: 'astra',
      channel: defaultChannel,
      thinkingLevel: 'high',
    },
    reviewer_arch: {
      slotId: 'reviewer_arch',
      modelSpecId: 'carbon',
      channel: defaultChannel,
      thinkingLevel: 'high',
    },
    auditor_algo_core: {
      slotId: 'auditor_algo_core',
      modelSpecId: 'astra',
      channel: defaultChannel,
      thinkingLevel: 'max',
    },
  };
}

export const DEFAULT_AUTOMATION_SWITCHES: AutomationSwitches = {
  requirePlanApproval: true,
  enableDeepseekAutoChore: true,
  strictMajorBlock: true,
  enableCrossRebuttal: true,
  autoMergeOnPass: false,
  runVerificationCommands: true,
  maxReviewLoopsPerRound: 3,
  enableAutoSopRouting: true,
  sopRepeatThreshold: 2,
  maxAgentCallsPerRun: 36,
  enableAutoFailover: true,
};

export const DEFAULT_CREDENTIALS: GlobalCredentials = {
  openaiApiKey: process.env.OPENAI_API_KEY || '',
  openaiBaseUrl: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
  geminiApiKey: process.env.GEMINI_API_KEY || '',
  geminiBaseUrl: process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta',
  deepseekApiKey: process.env.DEEPSEEK_API_KEY || '',
  deepseekBaseUrl: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1',
  anthropicApiKey: process.env.ANTHROPIC_API_KEY || '',
  anthropicBaseUrl: process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com/v1',
  claudeCliPath: 'claude',
  antigravityMode: 'auto',
  agyCliPath: '',
  codexCliPath: 'codex',
  dshCliPath: 'dsh',
  dshArgsTemplate: '',
  pythonPath: defaultPython,
  customCliTemplate: '',
};

export const DEFAULT_GLOBAL_WAKE_SHORTCUT = 'Alt+Shift+Space';

export function normalizeNotifications(settings: NotificationSettings): NotificationSettings {
  const interval = settings.remotePollIntervalSec;
  const port = settings.onebotReversePort;
  return {
    ...settings,
    enableDesktopToast: settings.enableDesktopToast !== false,
    enableTwoWayRemote: settings.enableTwoWayRemote === true,
    pushRemoteReplyToQq: Boolean(settings.pushRemoteReplyToQq),
    remotePollIntervalSec: interval && Number.isInteger(interval) && interval >= 1 && interval <= 3600
      ? interval : DEFAULT_NOTIFICATION_SETTINGS.remotePollIntervalSec,
    onebotReversePort: port && Number.isInteger(port) && port >= 1 && port <= 65535
      ? port : DEFAULT_NOTIFICATION_SETTINGS.onebotReversePort,
  };
}

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  enableDesktopToast: true,
  enableTwoWayRemote: false,
  pushRemoteReplyToQq: false,
  remotePollIntervalSec: 8,
  onebotReversePort: 38910,
  enabled: false,
  channel: process.platform === 'win32' ? 'qq_desktop' : 'webhook',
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

export const TOPOLOGY_PRESETS: Record<
  WorkflowTopology,
  {
    id: WorkflowTopology;
    name: string;
    shortTag: string;
    description: string;
  }
> = {
  scheme_a: {
    id: 'scheme_a',
    name: '方案 A · 主从总包指挥 (Neon 指挥 Astra)',
    shortTag: '方案 A：Neon 指挥 Astra',
    description:
      'Carbon 制定顶层方案（严审模式开启三方方案共审） → Neon 作为 Tech Lead 拆单并督导 Astra 完成全部编码（主环节可按需调用 DeepSeek 工具） → Claude × Gemini × GPT 三方盲审与算法审计',
  },
  scheme_b: {
    id: 'scheme_b',
    name: '方案 B · 双核分治协同 (Neon 执行 + Astra 后端模块)',
    shortTag: '方案 B：Neon + Astra 分治',
    description:
      'Carbon 制定顶层方案与接口契约 → Astra 在独立 Worktree 实现后端，Neon 并行完成其余模块并负责集成（主环节可按需调用 DeepSeek 工具） → Claude × Gemini × GPT 三方盲审',
  },
};
