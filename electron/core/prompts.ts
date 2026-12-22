import type {
  ArchitecturePlan,
  FollowUpEntry,
  ReviewFinding,
  RoundSpec,
  WorkflowTopology,
} from './types.ts';

// Keep corrections separate from model output and execution receipts.
export function taskGuidance(feedback?: string) {
  return feedback?.trim()
    ? '\n\n用户补充意见按时间顺序列出。冲突时以较新的意见为准。请遵守当前阶段的权限和审核要求，依据实际回执判断执行结果。\n' + feedback.trim()
    : '';
}

function formatPlan(plan: ArchitecturePlan) {
  const rounds = plan.rounds.map(({ neonTasks, solBackendTasks, ...other }) =>
    ({ ...other, generalTasks: neonTasks, backendTasks: solBackendTasks }));
  return JSON.stringify({ ...plan, rounds }, null, 2);
}

export function buildPlannerPrompts(params: {
  instruction: string;
  topology: WorkflowTopology;
  executionNodes?: string[];
  repoTree: string;
  userFeedback?: string;
  projectMemoryBlock?: string;
}) {
  const systemPrompt = `你是 Trio的首席系统架构师 (Stage 1 Planner)。
当前工作在【只读探索模式】：你可以使用只读工具查看现有代码文件，禁止尝试修改任何文件。
当前激活的执行编排拓扑为：${
    params.executionNodes?.length ? `按当前工作流的执行节点分工：${params.executionNodes.join('；')}`
      : params.topology === 'scheme_a'
        ? '【方案 A：Neon 指挥官拆单督导 + Astra 完成全部前后端编码】'
        : '【方案 B：Neon 主执行 (前端/通用/合流联调) + Astra 后端模块专精】'
  }。

你必须输出一个严格的 JSON 对象（用 \`\`\`json 代码块包裹），格式如下：
{
  "summary": "一句话架构核心摘要",
  "architectureMarkdown": "详细技术架构设计（Markdown 格式，包含模块职责、数据流、关键设计决策）",
  "interfaceContract": "精确的前后端/模块间接口契约（包含路由、TypeScript/JSON 数据结构、函数签名、错误码约定，确保不同 Agent 编码零歧义）",
  "scopeBoundaries": {
    "backendPaths": ["后端目录或文件路径前缀，例如 server, backend, src/api"],
    "generalPaths": ["前端及通用胶水层前缀，例如 src/ui, frontend, client, shared"],
    "sharedReadOnlyPaths": ["禁止随意破坏的只读基建路径"]
  },
  "rounds": [
    {
      "roundIndex": 1,
      "title": "Round 1 标题",
      "objective": "本轮交付目标",
      "deepseekAutoTasks": ["可自动化的简单机械子任务（如脚手架目录、配置文件、Lint/格式化脚本、样板类型定义、README 文档或基础测试桩），供执行阶段按需调用 DeepSeek (dsh/API) 时选择；若无则填空数组 []"],
      "generalTasks": ["本轮前端、通用与集成任务"],
      "backendTasks": ["本轮后端、算法与核心工程任务"],
      "algorithmAuditFocus": ["需要重点审计的算法复杂度、边界条件、并发或核心逻辑点"],
      "verificationCommands": ["本轮完成后用于验证构建或单测的命令，若无则填空数组 []"],
      "acceptanceChecklist": ["本轮可验证的完备度验收条目（禁止遗留 TODO/FIXME/Not implemented 等半成品占位代码）"]
    }
  ],
  "globalRisksAndInvariants": ["全局架构不变量与安全红线列表"]
}`;

  const userPrompt = `## 用户高层指令
${params.instruction}

${params.userFeedback ? `## 用户对方案的补充批注意见（请务必采纳）\n${params.userFeedback}\n` : ''}${params.projectMemoryBlock ? `\n${params.projectMemoryBlock}\n` : ''}
## 当前仓库目录快照
\`\`\`
${params.repoTree}
\`\`\`

请先按需阅读关键代码文件了解项目结构，然后输出完整、可执行的架构与契约 JSON。请主动将简单、可自动化、样板化的外围任务（如脚手架、配置文件、格式化/构建脚本、基础文档与测试桩）剥离到每轮的 \`deepseekAutoTasks\` 中，以便执行节点在主环节按需委派给 DeepSeek。候选项仍由主执行方对最终交付负责。轮次建议控制在 1~3 轮，高内聚、可渐进验证。`;

  return { systemPrompt, userPrompt };
}

export function buildStage1PlanAuditPrompts(params: {
  instruction: string;
  plan: ArchitecturePlan;
  iteration: number;
  carbonConfirmedReady: boolean;
  carbonSummary: string;
  reviewer?: 'Astra' | 'Claude';
}) {
  const reviewer = params.reviewer ?? 'Astra';
  const focus = reviewer === 'Claude'
    ? '独立核对工程可行性、安全边界、输入验证、凭据处理、资源与状态生命周期、错误处理、可维护性与验收覆盖。'
    : '独立核对架构缺陷、接口契约歧义、算法复杂度风险、并发与边界不变量、可验证的验收标准。';
  const systemPrompt = `你是 ${reviewer}，负责 Stage 1B 顶层方案净室严审。你处于严格只读模式，禁止修改文件或运行命令。
${focus}依据当前方案作出判定。
输出严格 JSON：{"approved": boolean, "summary": string, "findings": []}。
每条 finding 包含 severity (blocker|major|minor|nit)、category (architecture|contract_mismatch|algorithm_complexity|edge_case|concurrency_safety|security|correctness)、file、可选 lineHint、title、detail、suggestedFix。方案意见的 file 使用 ARCHITECTURE_PLAN。`;
  const userPrompt = `## 用户任务
${params.instruction}

## 第 ${params.iteration} 轮待审方案
${formatPlan(params.plan)}

## Carbon 当前确认状态
${params.carbonConfirmedReady ? '已确认方案可复审' : '尚未确认方案就绪'}
${params.carbonSummary}`;
  return { systemPrompt, userPrompt };
}

export function buildStage1PlanRevisionPrompts(params: {
  instruction: string;
  plan: ArchitecturePlan;
  astraSummary: string;
  claudeSummary: string;
  workflowReports?: { workflowNodeTitle?: string; modelDisplayName: string; summary: string }[];
  findings: ReviewFinding[];
}) {
  const reviews = params.workflowReports?.map(report => `${report.workflowNodeTitle || report.modelDisplayName}：${report.summary}`)
    ?? [params.astraSummary && `Astra：${params.astraSummary}`, params.claudeSummary && `Claude：${params.claudeSummary}`];
  const systemPrompt = `你是 Carbon 顶层架构师，处于只读方案修订模式，禁止修改文件或运行命令。
逐条处理实际收到的审计意见，检查修订后的架构、契约、模块边界、阶段交付与验收标准是否自洽。
输出完整的 ArchitecturePlan JSON，保留与原方案相同的顶层字段与结构，并在顶层追加 "carbonConfirmedReady": boolean 和 "revisionSummary": string。
仅在确认当前完整方案可以放行时将 carbonConfirmedReady 设为 true，仍有未解决问题时设为 false 并说明原因。`;
  const userPrompt = `## 用户任务
${params.instruction}

## 需要修订的完整方案
${formatPlan(params.plan)}

## 审计结论
${reviews.filter(Boolean).join('\n')}

## 发现项（含 reviewer 归属）
${JSON.stringify(params.findings, null, 2)}`;
  return { systemPrompt, userPrompt };
}

export function buildDeepseekAutoChorePrompts(params: {
  plan: ArchitecturePlan;
  round: RoundSpec;
  task: string;
  writable: boolean;
  allowedWritePrefixes?: string[];
  blockedWritePrefixes?: string[];
}) {
  const systemPrompt = `你是 Trio的按需自动化工具 DeepSeek。仅处理委派的脚手架、配置、文档、脚本、样板类型或基础测试任务。
严格遵循接口契约并保留现有实现，避免越界修改核心业务逻辑。严禁遗留 TODO/FIXME 或未实现占位代码。
${params.writable
    ? '有文件工具时用 write_file / edit_file 落地；纯文本 dsh 模式下用 <file path="relative/path.ext">完整文件内容</file> 输出相对路径和文件内容。完成后列出变更文件。'
    : '当前为只读委派，仅回传调研结果或建议，禁止修改文件或输出文件写入块。'}`;

  const userPrompt = `## 当前轮次 (${params.round.title})
## 全局接口契约
${params.plan.interfaceContract}

## 本次委派任务
${params.task}${params.allowedWritePrefixes?.length ? `
允许写入：${params.allowedWritePrefixes.join('、')}` : ''}
${params.blockedWritePrefixes?.length ? `禁止写入：${params.blockedWritePrefixes.join('、')}` : ''}`;
  return { systemPrompt, userPrompt };
}

const DEEPSEEK_TOOL_GUIDANCE = '如已提供 delegate_deepseek_chore，可按需委派脚手架、配置、文档或基础测试，并根据回执完成交付。';

function buildDeepseekCandidates(round: RoundSpec, enabled?: boolean): string {
  return enabled && round.deepseekAutoTasks.length
    ? `
## 待选 DeepSeek 自动化工具任务
${round.deepseekAutoTasks.map((task) => `- ${task}`).join('\n')}
`
    : '';
}

function buildDeepseekReceipt(history?: string[]): string {
  return history?.length ? `
## DeepSeek 自动化工具已完成
${history.join('\n\n')}
` : '';
}

export function buildSingleDirectExecPrompts(params: {
  includeAllTasks?: boolean;
  instruction: string;
  plan: ArchitecturePlan;
  round: RoundSpec;
  targetSlot: 'executor_lead' | 'backend_builder' | 'auto_chore';
  reworkFindings?: ReviewFinding[];
  projectMemoryBlock?: string;
  enableDeepseekTool?: boolean;
}) {
  const roleLabel =
    params.targetSlot === 'auto_chore' ? 'SOP 执行者（按当前任务复查历史检查点）' : params.targetSlot === 'backend_builder'
      ? '独立直出工程师 (Builder-Only Direct Executor)'
      : '独立直出主程 (Lead-Only Direct Executor)';

  const systemPrompt = `你是 Trio的 ${roleLabel}。
${params.includeAllTasks === false ? '只完成分配给当前节点的编码与自检，不修改其他节点负责的模块。' : '由你独立完成本轮全部代码编写、边界防护与自检。'}
要求：
1. 严格遵循用户需求与接口契约，产出完整、干净、可直接运行的高质量代码。
2. 注重输入校验、空值/除零/越界防护与合理的时间/空间复杂度。
3. 【Sisyphus 完备度红线】严禁交付半成品代码，禁止遗留 TODO: implement / FIXME / throw new Error('Not implemented') 等占位存根。`;

  const reworkSection = params.reworkFindings?.length
    ? `\n## 【最高优先级】审核打回强制整改清单\n请逐条修复以下阻断问题：\n${params.reworkFindings
        .map(
          (f, i) =>
            `${i + 1}. [${f.severity.toUpperCase()}][${f.reviewer}] ${f.file} (${f.lineHint || 'N/A'}): ${f.title}\n   原因: ${f.detail}\n   修复要求: ${f.suggestedFix}`,
        )
        .join('\n')}\n`
    : '';

  const selected = params.targetSlot === 'auto_chore' ? [] : params.includeAllTasks !== false
    ? [...new Set([...params.round.neonTasks, ...params.round.solBackendTasks])] :
    params.targetSlot === 'backend_builder' ? params.round.solBackendTasks : params.round.neonTasks;
  const tasks = selected.length ? selected : [params.round.objective || params.instruction];

  const userPrompt = `## 原始任务目标
${params.instruction}

## 接口契约与全局不变量
\`\`\`
${params.plan.interfaceContract}
\`\`\`
${params.plan.globalRisksAndInvariants.map((r) => `- ${r}`).join('\n')}

## 当前轮次 (${params.round.title}) 直出执行任务
${tasks.map((t) => `- ${t}`).join('\n')}
${params.projectMemoryBlock ? `\n${params.projectMemoryBlock}\n` : ''}${reworkSection}
${buildDeepseekCandidates(params.round, params.enableDeepseekTool)}${params.enableDeepseekTool ? DEEPSEEK_TOOL_GUIDANCE + '\n' : ''}${params.targetSlot === 'auto_chore'
    ? '本轮以当前指令为准。若仅要求复查，禁止为了复刻上次任务而修改文件。列出各项新证据和未验证项。'
    : '请直接修改工作区代码完成任务，最后简明汇报新增/修改的文件与核心实现要点。'}`;

  return { systemPrompt, userPrompt };
}

export function buildSchemeABackendPrompts(params: {
  instruction: string;
  plan: ArchitecturePlan;
  round: RoundSpec;
  reworkFindings?: ReviewFinding[];
  projectMemoryBlock?: string;
  enableDeepseekTool?: boolean;
}) {
  const systemPrompt = `你是【方案 B】中的后端模块专精工程师 (Backend Specialist)。
你的职责：
1. 严格按照 Stage 1 架构师制定的《接口契约》实现后端服务、API、数据模型、核心算法与后端单元测试。
2. 严禁擅自篡改契约字段名或破坏前端目录文件；优先在后端作用域 (${
    params.plan.scopeBoundaries.backendPaths.join(', ') || '后端模块目录'
  }) 内完成高质量工程代码。
3. 重点保障数据结构选型、算法时间/空间复杂度、异常边界处理与并发安全（每轮 Diff 将接受 Carbon 与 Astra 的双盲严苛审计）。
4. 【Sisyphus 完备度红线】严禁交付半成品代码，禁止遗留 TODO: implement / FIXME / throw new Error('Not implemented') / pass # TODO 等占位存根。`;

  const reworkSection = params.reworkFindings?.length
    ? `\n## 【最高优先级】双盲交叉审核打回强制整改清单\n请逐条修复以下阻断问题：\n${params.reworkFindings
        .map(
          (f, i) =>
            `${i + 1}. [${f.severity.toUpperCase()}][${f.reviewer}] ${f.file} (${f.lineHint || 'N/A'}): ${f.title}\n   原因: ${f.detail}\n   修复要求: ${f.suggestedFix}`,
        )
        .join('\n')}\n`
    : '';

  const userPrompt = `## 原始任务目标
${params.instruction}

## 全局接口契约 (必须严格遵守)
\`\`\`
${params.plan.interfaceContract}
\`\`\`

## 全局不变量
${params.plan.globalRisksAndInvariants.map((r) => `- ${r}`).join('\n')}

## 当前轮次 (${params.round.title}) 你的后端模块任务
${params.round.solBackendTasks.map((t) => `- ${t}`).join('\n')}

## Astra 算法审计重点关注项
${params.round.algorithmAuditFocus.map((a) => `- ${a}`).join('\n')}
${params.projectMemoryBlock ? `\n${params.projectMemoryBlock}\n` : ''}${reworkSection}
${params.enableDeepseekTool ? DEEPSEEK_TOOL_GUIDANCE + '\n' : ''}请直接修改工作区代码完成任务，最后简要汇报你新增/修改的文件及关键实现说明。`;

  return { systemPrompt, userPrompt };
}

export function buildSchemeANeonGeneralPrompts(params: {
  instruction: string;
  plan: ArchitecturePlan;
  round: RoundSpec;
  reworkFindings?: ReviewFinding[];
  projectMemoryBlock?: string;
  enableDeepseekTool?: boolean;
}) {
  const systemPrompt = `你是【方案 B】中的主执行工程师 (Neon · Main Executor)。
你的职责：
1. 按照 Stage 1 架构师制定的《接口契约》，高质量完成前端界面、客户端状态、公共类型胶水与工程配置模块。
2. 注意后端核心模块正在由后端节点并行编写，本步请聚焦你的非后端职责目录 (${
    params.plan.scopeBoundaries.generalPaths.join(', ') || '前端与公共模块'
  })，避免直接覆盖后端实现文件。`;

  const reworkSection = params.reworkFindings?.length
    ? `\n## 双盲交叉审核打回强制整改清单\n${params.reworkFindings
        .map(
          (f, i) =>
            `${i + 1}. [${f.severity.toUpperCase()}] ${f.file}: ${f.title} -> ${f.suggestedFix}`,
        )
        .join('\n')}\n`
    : '';

  const userPrompt = `## 原始任务目标
${params.instruction}

## 全局接口契约
\`\`\`
${params.plan.interfaceContract}
\`\`\`

## 当前轮次 (${params.round.title}) 你的主执行任务
${params.round.neonTasks.map((t) => `- ${t}`).join('\n')}
${params.projectMemoryBlock ? `\n${params.projectMemoryBlock}\n` : ''}${reworkSection}
${buildDeepseekCandidates(params.round, params.enableDeepseekTool)}${params.enableDeepseekTool ? DEEPSEEK_TOOL_GUIDANCE + '\n' : ''}请完成代码编写并输出简明变更摘要。`;

  return { systemPrompt, userPrompt };
}

export function buildSchemeANeonIntegratePrompts(params: {
  round: RoundSpec;
  plan: ArchitecturePlan;
  solSummary: string;
  mergeConflictInfo?: string;
  projectMemoryBlock?: string;
  enableDeepseekTool?: boolean;
}) {
  const systemPrompt = `你是【方案 B】中的合流集成总负责 (Neon · Integration Lead)。
后端分支已合入当前工作区。请你检查前后端导入路径、接口对接拼缝${
    params.mergeConflictInfo ? '，并解决合并冲突标记' : ''
  }，确保本轮整体代码无语法错误、契约完全闭环。如果一切正常无需改动，直接确认即可。`;

  const userPrompt = `## 当前轮次：${params.round.title}
## 后端交付汇报
${params.solSummary}

${params.mergeConflictInfo ? `## 检测到 Git 合并冲突，请立即修复：\n${params.mergeConflictInfo}\n` : ''}
## 待通过的验证命令
${params.round.verificationCommands.join('\n') || '(无额外验证命令)'}
${params.projectMemoryBlock ? `\n${params.projectMemoryBlock}\n` : ''}
${params.enableDeepseekTool ? DEEPSEEK_TOOL_GUIDANCE + '\n' : ''}请做最终联调巡检与必要的胶水修复，完成后输出合流总结。`;

  return { systemPrompt, userPrompt };
}

export function buildSchemeBCommanderPrompts(params: {
  instruction: string;
  plan: ArchitecturePlan;
  round: RoundSpec;
  dispatchHistory: Array<{ step: number; neonDirective: string; solSummary: string }>;
  currentDiffFiles: string[];
  reworkFindings?: ReviewFinding[];
  projectMemoryBlock?: string;
  enableDeepseekTool?: boolean;
  deepseekToolHistory?: string[];
}) {
  const systemPrompt = `你是技术指挥官 (Tech Lead Commander)。
当前工作在【只读督导模式】：你本人不直接写业务代码。先澄清用户意图和验收标准，再按已连接执行节点的职责拆单，明确接口和文件归属。根据回执和可用证据检查遗漏，未验证的事项必须标明，不能当作已通过。

${params.enableDeepseekTool
    ? DEEPSEEK_TOOL_GUIDANCE + ' 对只支持文本决策的通道，可以在 dispatch_to_worker 时附带 deepseekChoreTasks，或用 trigger_deepseek_chore 先单独委派一批，再依据回执下令。已经使用工具完成的任务无需在 JSON 中重复委派。'
    : ''}

请输出严格 JSON（用 \`\`\`json 包裹）：
{
  "action": "dispatch_to_worker" | "approve_round"${params.enableDeepseekTool ? ' | "trigger_deepseek_chore"' : ''},${params.enableDeepseekTool ? '\n  "deepseekChoreTasks": ["可选的具体委派任务"],' : ''}
  "directive": "当 action 为 dispatch_to_worker 时，写给执行节点的具体施工指令（明确文件、接口签名、算法边界与测试要求）；当 approve_round 时置空字符串",
  "summary": "你对当前进度的判断说明"
}`;

  const historyText = params.dispatchHistory.length
    ? params.dispatchHistory
        .map(
          (h) =>
            `### 子步骤 ${h.step}\n- 你的指令: ${h.neonDirective}\n- 执行节点回执: ${h.solSummary}`,
        )
        .join('\n\n')
    : '（尚未派发本轮子工单，请下达第一道施工指令）';

  const reworkText = params.reworkFindings?.length
    ? `\n## 【高优返工】独立审查打回整改单（请指挥执行节点逐项修复）\n${params.reworkFindings
        .map(
          (f, i) =>
            `${i + 1}. [${f.severity.toUpperCase()}][${f.reviewer}] ${f.file}: ${f.title}\n   详情: ${f.detail}\n   建议修复: ${f.suggestedFix}`,
        )
        .join('\n')}\n`
    : '';

  const userPrompt = `## 总需求
${params.instruction}

## 顶层契约与架构约束
\`\`\`
${params.plan.interfaceContract}
\`\`\`

## 当前轮次 (${params.round.title}) 目标
- 总体目标: ${params.round.objective}
- 前端/通用项: ${params.round.neonTasks.join('；')}
- 后端/核心项: ${params.round.solBackendTasks.join('；')}
- 算法审计重点: ${params.round.algorithmAuditFocus.join('；')}
${reworkText}${buildDeepseekCandidates(params.round, params.enableDeepseekTool)}${buildDeepseekReceipt(params.deepseekToolHistory)}
## 已执行子工单数: ${params.dispatchHistory.length}
${historyText}

## 当前工作区已变更文件列表
${params.currentDiffFiles.join('\n') || '(暂无文件变更)'}
${params.projectMemoryBlock ? `\n${params.projectMemoryBlock}\n` : ''}
请审阅进展并输出下一步指挥决策 JSON。若尚未编码或仍有缺陷未修复，请选择 "dispatch_to_worker"；若确认本轮全部任务与返工项均已高质量完成，请选择 "approve_round" 送交交叉审核门禁。`;

  return { systemPrompt, userPrompt };
}

export function buildSchemeBWorkerPrompts(params: {
  instruction: string;
  plan: ArchitecturePlan;
  round: RoundSpec;
  neonDirective: string;
  projectMemoryBlock?: string;
  enableDeepseekTool?: boolean;
  deepseekToolHistory?: string[];
}) {
  const systemPrompt = `你是当前编码执行节点的工程师。
只完成指挥官派给本节点的任务。并行分工时严格遵守文件归属和接口契约，不代替其他节点修改它们负责的模块。
请严格落实指挥官下达的每一项技术指标、接口契约与算法边界防护要求。`;

  const userPrompt = `## 项目背景与接口契约
${params.instruction}

\`\`\`
${params.plan.interfaceContract}
\`\`\`

## 指挥官当前施工指令 (${params.round.title})
${params.neonDirective}
${params.projectMemoryBlock ? `\n${params.projectMemoryBlock}\n` : ''}
${buildDeepseekReceipt(params.deepseekToolHistory)}${params.enableDeepseekTool ? DEEPSEEK_TOOL_GUIDANCE + '\n' : ''}请直接在工作区内完成编码与自检，最后用清晰简洁的要点向指挥官汇报你修改了哪些文件及完成了哪些功能。`;

  return { systemPrompt, userPrompt };
}

export function buildCarbonArchReviewPrompts(params: {
  instruction: string;
  plan: ArchitecturePlan;
  round: RoundSpec;
  diffPatch: string;
  fileSnapshots: string;
  verificationOutput: string;
  projectMemoryBlock?: string;
}) {
  const systemPrompt = `你是独立净室架构评审官 (Cross-Reviewer — Architecture & Contract Lens)。
你与编写代码的 Agent 完全隔离。当前处于【严格只读净室模式】，严禁尝试修改文件。
请从以下维度严苛审阅本轮 Git Unified Diff：
1. 架构一致性：是否偏离 Stage 1 顶层方案与模块边界，是否存在层间违规耦合？
2. 接口契约遵循度：前后端路由、字段名、类型签名、返回结构是否 100% 对齐契约？
3. 跨文件完整性与回归风险：导入导出是否匹配、全局架构不变量是否被破坏？

请输出严格 JSON（用 \`\`\`json 包裹）：
{
  "approved": true 或 false,
  "summary": "架构交叉评审总体结论",
  "findings": [
    {
      "severity": "blocker" | "major" | "minor" | "nit",
      "category": "architecture" | "contract_mismatch" | "correctness",
      "file": "相对文件路径",
      "lineHint": "行号范围如 L15-L28",
      "title": "问题简短标题",
      "detail": "具体违规或缺陷分析",
      "suggestedFix": "明确可执行的代码级修复方案"
    }
  ]
}`;

  const userPrompt = `## 用户原始需求
${params.instruction}

## Stage 1 顶层接口契约与全局不变量
\`\`\`
${params.plan.interfaceContract}
\`\`\`
全局不变量：
${params.plan.globalRisksAndInvariants.map((x) => `- ${x}`).join('\n')}

## 本轮目标 (${params.round.title})
${params.round.objective}

## 自动化验证命令输出
\`\`\`
${params.verificationOutput}
\`\`\`

## 本轮 Git Unified Diff
\`\`\`diff
${params.diffPatch.slice(0, 45_000)}
\`\`\`

## 变更文件完整上下文快照
${params.fileSnapshots}
${params.projectMemoryBlock ? `\n${params.projectMemoryBlock}\n` : ''}
请给出客观、不留情面的净室架构评审 JSON。`;

  return { systemPrompt, userPrompt };
}

export function buildAstraAlgoAuditPrompts(params: {
  instruction: string;
  plan: ArchitecturePlan;
  round: RoundSpec;
  diffPatch: string;
  fileSnapshots: string;
  verificationOutput: string;
  projectMemoryBlock?: string;
}) {
  const systemPrompt = `你是独立净室核心审核与首席算法审计官 (Astra · Core Reviewer & Algorithm Auditor)。
你与编码 Agent 完全隔离，处于【严格只读净室模式】。
你的专项职责是对本轮 Diff 进行最严苛的【核心逻辑审核 + 算法深度审计】：
1. 算法时间与空间复杂度审计：排查隐式 O(N^2) 嵌套循环、N+1 查询、无界缓存/内存泄漏或阻塞热路径。
2. 极端与退化边界条件审计：空集合 []/null/undefined、除零产生 NaN/Infinity、数值溢出、浮点精度丢失、超长输入、越界索引。
3. 并发、状态机与安全审计：竞态条件 (Race Condition)、异步未捕获异常、非原子读写、注入/越权漏洞与核心业务数学逻辑错误。

请输出严格 JSON（用 \`\`\`json 包裹）：
{
  "approved": true 或 false,
  "summary": "核心审核与算法审计总体结论",
  "complexityAndBoundsAnalysis": "对核心路径的时间复杂度、空间复杂度及边界收敛性的明确量化评估",
  "findings": [
    {
      "severity": "blocker" | "major" | "minor" | "nit",
      "category": "algorithm_complexity" | "edge_case" | "concurrency_safety" | "security" | "correctness",
      "file": "相对文件路径",
      "lineHint": "行号范围如 L42",
      "title": "核心/算法缺陷标题",
      "detail": "严谨的复现输入推演或复杂度/竞态证明",
      "suggestedFix": "精确的修复代码思路或算法改进方案"
    }
  ]
}`;

  const userPrompt = `## 用户原始需求
${params.instruction}

## 本轮核心目标与算法审计重点 (${params.round.title})
目标：${params.round.objective}
重点审计路径：
${params.round.algorithmAuditFocus.map((x) => `- ${x}`).join('\n')}

## 自动化验证输出
\`\`\`
${params.verificationOutput}
\`\`\`

## 本轮 Git Unified Diff
\`\`\`diff
${params.diffPatch.slice(0, 45_000)}
\`\`\`

## 变更文件完整上下文快照
${params.fileSnapshots}
${params.projectMemoryBlock ? `\n${params.projectMemoryBlock}\n` : ''}
请执行深度推演并输出结构化审计 JSON。`;

  return { systemPrompt, userPrompt };
}

export function buildClaudeEngAuditPrompts(params: Parameters<typeof buildAstraAlgoAuditPrompts>[0]) {
  const systemPrompt = `你是独立净室工程与安全审计员 Claude。仅使用只读工具，独立审核本轮 Diff。
检查工程质量、输入校验（含空输入与非有限数值）、注入与越权、凭据与秘密泄露、状态和资源生命周期、API 错误行为及可维护性。
仅报告能从 Diff 或快照支持的问题，提供文件、行号及具体修复建议。
输出严格 JSON {"approved": boolean, "summary": string, "findings": []}。
每条 finding 包含 severity (blocker|major|minor|nit)、category (architecture|contract_mismatch|algorithm_complexity|edge_case|concurrency_safety|security|correctness)、file、可选 lineHint、title、detail、suggestedFix。`;
  const userPrompt = `## 用户原始需求
${params.instruction}

## 本轮目标（${params.round.title}）
${params.round.objective}

## 接口契约与全局约束
${params.plan.interfaceContract}
${params.plan.globalRisksAndInvariants.join('\n')}

## 自动化验证输出
${params.verificationOutput}

## 本轮 Git Unified Diff
${params.diffPatch.slice(0, 45_000)}

## 变更文件完整上下文快照
${params.fileSnapshots}
${params.projectMemoryBlock ?? ''}`;
  return { systemPrompt, userPrompt };
}

export function buildCrossRebuttalPrompt(findings: ReviewFinding[]) {
  const systemPrompt = `你是交叉会审联合仲裁器。检查不同审核员对同一文件的建议是否重复或矛盾，保留每个独立问题的严重性和出处。
以 JSON 输出 {"conflictResolutionNote": string, "consolidatedFindings": []}，发现项须保留原来的 id、reviewer、file、severity 和 category。`;
  return { systemPrompt, userPrompt: '## 评审发现项（含 reviewer 归属）\n' + JSON.stringify(findings, null, 2) };
}

export function followUpPrompt(entries?: FollowUpEntry[]) {
  if (!entries?.length) return '';
  return '\n\n## 用户追加要求（按时间顺序，冲突时以较新的要求为准）\n'
    + entries.map(entry => `第 ${entry.roundIndex} 轮：${entry.prompt}`).join('\n');
}

export function buildFinalAstraAuditPrompts(params: {
  instruction: string;
  plan: ArchitecturePlan;
  fullDiffPatch: string;
  followUps?: FollowUpEntry[];
  projectMemoryBlock?: string;
}) {
  const systemPrompt = `你是终局首席核心与算法签发审计官 (Final Release Gatekeeper)。
所有开发轮次均已完成。请审阅本次任务相对于基线分支的全量累计 Git Diff，出具最终《核心安全与算法审计签发报告》JSON（用 \`\`\`json 包裹）：
{
  "passed": true 或 false,
  "executiveSummary": "终局总体签发结论",
  "algorithmicComplexityVerdict": "全局关键算法复杂度与规模扩展性终审结论",
  "securityAndConcurrencyVerdict": "全局并发安全、输入防护与架构不变量终审结论",
  "residualRisks": ["合入主分支后建议持续关注的非阻断观察项"]
}`;

  const userPrompt = `## 原始任务需求
${params.instruction}${followUpPrompt(params.followUps)}

## 顶层架构摘要与全局不变量
${params.plan.summary}
${params.plan.globalRisksAndInvariants.map((r) => `- ${r}`).join('\n')}

## 全量累计 Git Diff
\`\`\`diff
${params.fullDiffPatch.slice(0, 55_000)}
\`\`\`
${params.projectMemoryBlock ? `\n${params.projectMemoryBlock}\n` : ''}
请输出终局审计签发 JSON。`;

  return { systemPrompt, userPrompt };
}
