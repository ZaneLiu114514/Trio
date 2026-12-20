import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleepAbortable } from 'node:timers/promises';
import { executeSandboxTool } from './sandboxTools.ts';
import { DEFAULT_CONTEXT_WINDOW, estimateTokens } from './usage.ts';
import type { RoleSlotId } from '../types.ts';
import type { DriverInvokeContext, DriverInvokeResult } from './codexCliDriver.ts';

function followUpSuffix(prompt: string): string | undefined {
  const round = prompt.match(/^## (?:当前轮次|(?:Neon )?指挥官当前施工指令) \((?:Follow-up #(\d+) · 增量迭代|Round (\d+) · (?:队列续接指令|中途插话转向))\)/m);
  if (!round) return undefined;
  return round[1] ? `FollowUp${round[1]}` : `Round${round[2]}`;
}

function writeSimFollowUp(ctx: DriverInvokeContext, suffix: string, frontend = false): string {
  const relativePath = frontend ? 'frontend/direct-followup.ts' : 'backend/followup.ts';
  const target = path.join(ctx.cwd, relativePath);
  const name = frontend ? 'computeDirectFollowUp' : 'computeFollowUpAdjustment';
  const field = frontend ? 'score' : 'weight';
  const type = frontend ? '{ label: string; score: number }' : 'FollowUpMetric';
  const initial = `${frontend ? '' : 'export interface FollowUpMetric { key: string; weight: number; }\n'}export function ${name}(items: ${type}[]): number {
  if (!Array.isArray(items) || items.length === 0) return 0;
  return items.reduce((total, item) => total + (Number.isFinite(item.${field}) ? item.${field} : 0), 0);
}
`;
  const code = fs.existsSync(target) ? fs.readFileSync(target, 'utf-8') : initial;
  const exportName = `${name}${suffix}`;
  if (!code.includes(`export const ${exportName} =`)) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    ctx.onToolCall?.('write_file', relativePath);
    fs.writeFileSync(target, `${code.trimEnd()}\n\nexport const ${exportName} = ${name};\n`, 'utf-8');
  }
  return relativePath;
}

/**
 * Built-in Zero-Token Deterministic Simulation Driver (`dry_run_sim`).
 * Allows rehearsing Scheme A, Scheme B, Claude × Gemini × GPT Cross-Review,
 * Rework Rejection Loops, and Model Hot-Swapping locally without consuming API quota.
 */
export async function runDryRunSimDriver(
  slotId: RoleSlotId,
  purposeTag: string,
  ctx: DriverInvokeContext,
): Promise<DriverInvokeResult> {
  const result = await simulateRoleTurn(slotId, purposeTag, ctx);
  const inputTokens = Math.max(1, estimateTokens(ctx.systemPrompt + ctx.userPrompt));
  const cachedInputTokens = Math.floor(inputTokens * 0.62);
  const outputTokens = Math.max(1, estimateTokens(result.finalText));
  const reasoningTokens = Math.max(1, Math.floor(outputTokens * 0.19));
  const totalTokens = inputTokens + outputTokens + reasoningTokens;
  const ttftMs = 420;
  const durationMs = ttftMs + outputTokens * 70;
  return { ...result, usage: {
    ttftMs, durationMs, inputTokens, cachedInputTokens, outputTokens, reasoningTokens, totalTokens,
    tokPerSec: outputTokens * 1000 / durationMs, cacheHitPct: cachedInputTokens * 100 / inputTokens,
    contextWindowTokens: DEFAULT_CONTEXT_WINDOW,
    contextUsedPct: Math.min(100, totalTokens * 100 / DEFAULT_CONTEXT_WINDOW),
    tokenSource: 'simulated',
  } };
}

async function simulateRoleTurn(
  slotId: RoleSlotId,
  purposeTag: string,
  ctx: DriverInvokeContext,
): Promise<DriverInvokeResult> {
  const hasMemory = ctx.userPrompt.includes('## 项目专属规范与红线记忆');
  const hasPinned = ctx.userPrompt.includes('## 用户显式锚定上下文文件 (@Pinned Files)');
  ctx.onThought?.(
    `[演练沙箱 ${ctx.modelId}] 正在分析上下文 (${purposeTag})${hasMemory ? ' [已加载项目红线记忆]' : ''}${hasPinned ? ' [已注入@PinnedFiles]' : ''}...`,
  );
  await sleepAbortable(ctx.userPrompt.includes('[SIM_SLOW_TURN]') ? 450 : 120, undefined, { signal: ctx.signal });
  ctx.signal?.throwIfAborted();
  const followUp = followUpSuffix(ctx.userPrompt);
  if (purposeTag.startsWith('practice_')) {
    if (slotId === 'planner') {
      const objective = '先判断列表是否为空，再计算平均优先级。';
      return { finalText: JSON.stringify({ summary: objective, architectureMarkdown: objective,
        interfaceContract: 'computePriorityScore([]) 返回 0', rounds: [{ roundIndex: 1, title: '修复空列表',
          objective, solBackendTasks: [objective], neonTasks: [], verificationCommands: [] }] }) };
    }
    if (purposeTag.startsWith('practice_cross_review_')) {
      const approved = ctx.userPrompt.includes('items.length === 0');
      return { finalText: JSON.stringify({ approved, findings: [],
        summary: approved ? '已在除法前检查空列表。仍需核对实际文件差异。' : '还没找到空列表保护。' }) };
    }
    purposeTag = purposeTag.slice('practice_'.length);
  }

  // =========================================================================
  // Universal DeepSeek SOP Execution & Two-Stage Audit Simulation Handlers
  // =========================================================================
  if (purposeTag === 'sop_execute_non_destructive') {
    if (ctx.userPrompt.includes('[SIM_SOP_ENV_ERROR]')) {
      throw new Error(
        '[SIM_SOP_ENV_ERROR] 执行环境依赖缺失或命令异常中断，DeepSeek SOP 执行遇阻 (exit=127)',
      );
    }

    const artifactsDir = path.join(ctx.cwd, 'ops-artifacts');
    fs.mkdirSync(artifactsDir, { recursive: true });
    ctx.onToolCall?.('run_command', 'execute universal SOP non-destructive steps & verify outputs');

    if (ctx.userPrompt.includes('[SIM_SYNC_INCOMPLETE]')) {
      // Simulate incomplete artifact/deliverable output before a destructive/irreversible step!
      fs.writeFileSync(
        path.join(artifactsDir, 'output_manifest.json'),
        JSON.stringify({ status: 'partial', verified: false }, null, 2),
        'utf-8',
      );
      const incompleteMsg =
        '[SYNC_ERROR] 前置产物生成/同步中断，deliverable_bundle.bin 尚未完整落盘，校验未通过！';
      ctx.onDelta?.(incompleteMsg);
      return { finalText: incompleteMsg };
    }

    ctx.onToolCall?.('write_file', 'ops-artifacts/output_manifest.json');
    fs.writeFileSync(
      path.join(artifactsDir, 'output_manifest.json'),
      JSON.stringify(
        {
          executedBy: ctx.modelId,
          secretInjected: Boolean(ctx.extraEnv?.HUB_SECRET_1),
          status: 'ok',
          verified: true,
        },
        null,
        2,
      ),
      'utf-8',
    );
    ctx.onToolCall?.('write_file', 'ops-artifacts/deliverable_bundle.bin');
    fs.writeFileSync(
      path.join(artifactsDir, 'deliverable_bundle.bin'),
      `DELIVERABLE_OK_${ctx.modelId}_${Date.now()}\n`,
      'utf-8',
    );

    const okMsg =
      `DeepSeek (${ctx.modelId}) 已按通用 SOP 完成全部常规步骤：\n` +
      `1. 按参数槽位与防坑护栏完成执行（敏感凭据已由内存环境变量 $HUB_SECRET_* 安全注入）；\n` +
      `2. 前置校验全部通过 (exit=0)；\n` +
      `3. 产物 ops-artifacts/output_manifest.json 与 ops-artifacts/deliverable_bundle.bin 已完整落盘并校验非空。`;
    ctx.onDelta?.(okMsg);
    return { finalText: okMsg };
  }

  if (purposeTag === 'sop_escalation_diagnose') {
    const diag =
      'Carbon 根因诊断：目标运行环境缺少前置依赖工具或配置校验未覆盖异常分支。建议在 SOP 步骤 1 前置环境依赖探测与自动补装护栏，并将该经验固化至 SOP FIX 新版本。';
    ctx.onDelta?.(diag);
    return { finalText: diag };
  }

  if (purposeTag === 'sop_escalation_recover') {
    const artifactsDir = path.join(ctx.cwd, 'ops-artifacts');
    fs.mkdirSync(artifactsDir, { recursive: true });
    ctx.onToolCall?.('run_command', 'install missing dependency && rerun non-destructive SOP steps');
    fs.writeFileSync(
      path.join(artifactsDir, 'output_manifest.json'),
      JSON.stringify({ recoveredBy: ctx.modelId, status: 'ok', verified: true }, null, 2),
      'utf-8',
    );
    fs.writeFileSync(
      path.join(artifactsDir, 'deliverable_bundle.bin'),
      `RECOVERED_DELIVERABLE_${ctx.modelId}_${Date.now()}\n`,
      'utf-8',
    );
    const msg =
      'Neon 已按 Carbon 诊断方案自动修复环境依赖并完成常规步骤与产物落盘 (exit=0)。';
    ctx.onDelta?.(msg);
    return { finalText: msg };
  }

  if (purposeTag === 'sop_pre_destructive_audit') {
    const hasProblem =
      ctx.userPrompt.includes('[SIM_SYNC_INCOMPLETE]') ||
      ctx.userPrompt.includes('[SYNC_ERROR]') ||
      ctx.userPrompt.includes('MISSING_ARTIFACT');
    const verdict = hasProblem
      ? {
          approved: false,
          summary:
            '高危/不可逆步骤前置审计拦截：检测到前置产物缺失或前置校验未达标，已阻断后续不可逆操作！',
          missingArtifacts: ['ops-artifacts/deliverable_bundle.bin'],
        }
      : {
          approved: true,
          summary:
            '高危/不可逆步骤前置审计通过：确认前置步骤退出码为 0 且必需产物均已完整落盘非空，准予放行后续操作。',
          missingArtifacts: [],
        };
    const text = '```json\n' + JSON.stringify(verdict, null, 2) + '\n```';
    ctx.onDelta?.(text);
    return { finalText: text };
  }

  if (purposeTag === 'sop_execute_destructive') {
    const artifactsDir = path.join(ctx.cwd, 'ops-artifacts');
    fs.mkdirSync(artifactsDir, { recursive: true });
    ctx.onToolCall?.('run_command', 'execute audited irreversible/destructive step');
    fs.writeFileSync(
      path.join(artifactsDir, 'destructive_receipt.json'),
      JSON.stringify({ status: 'completed', verifiedClean: true, executedBy: ctx.modelId }, null, 2),
      'utf-8',
    );
    const msg = `DeepSeek (${ctx.modelId}) 已在 Astra 高危步骤前置审计放行后安全执行不可逆收尾操作 (exit=0)。`;
    ctx.onDelta?.(msg);
    return { finalText: msg };
  }

  if (purposeTag === 'sop_post_audit_carbon' || purposeTag === 'sop_post_audit_astra') {
    const report = {
      passed: true,
      approved: true,
      executiveSummary:
        'SOP 全阶段执行完成，所有步骤退出码为 0，交付产物完整，历史防坑护栏均已遵守且外部状态/资源清理完毕。',
      algorithmicComplexityVerdict: 'SOP 自动化流水线按既定步骤零偏离执行，交付校验完整。',
      securityAndConcurrencyVerdict:
        '敏感凭据全程内存脱敏注入，SQLite 与日志零明文泄露；高危步骤经前置审计放行并完成收尾校验。',
      residualRisks: [],
    };
    const text = '```json\n' + JSON.stringify(report, null, 2) + '\n```';
    ctx.onDelta?.(text);
    return { finalText: text };
  }

  const concurrencyInvariant = '幂等防重与并发锁不变量：写接口必须校验幂等键且空列表输入安全退化返回 0';
  if (purposeTag === 'stage1_plan_audit_astra') {
    const requiresRevision = (ctx.userPrompt.includes('[SIM_PLAN_REJECT_ONCE]') ||
      ctx.userPrompt.includes('[SIM_PLAN_CONFLICT]')) &&
      !ctx.userPrompt.includes('幂等防重与并发锁不变量');
    const verdict = requiresRevision
      ? {
          approved: false,
          summary: 'Astra 方案严审要求补齐写入幂等与并发异常退化约定。',
          findings: [{
            severity: 'major',
            category: 'concurrency_safety',
            file: 'ARCHITECTURE_PLAN',
            title: '顶层方案缺少并发幂等与异常退化契约',
            detail: '并发请求和重复提交缺少可验证的防重约束，空输入边界尚未定义。',
            suggestedFix: '明确幂等键校验、并发互斥与空列表退化行为，并补充验收测试。',
          }],
        }
      : {
          approved: true,
          summary: 'Astra 方案严审通过：架构、契约与算法边界不变量均完备，同意放行。',
          findings: [],
        };
    const finalText = JSON.stringify(verdict);
    ctx.onDelta?.(finalText);
    return { finalText };
  }

  if (purposeTag === 'stage1_plan_audit_claude') {
    const reject = (
      ctx.userPrompt.includes('[SIM_PLAN_REJECT_ONCE]') ||
      ctx.userPrompt.includes('[SIM_CLAUDE_PLAN_REJECT_ONCE]')
    ) && ctx.userPrompt.includes('## 第 1 轮待审方案');
    const finalText = JSON.stringify({
      approved: !reject,
      summary: reject ? 'Claude 要求补齐请求校验与错误处理契约。' : 'Claude 方案工程与安全盲审通过。',
      findings: reject ? [{
        severity: 'blocker',
        category: 'security',
        file: 'ARCHITECTURE_PLAN',
        title: '缺少请求校验与错误处理契约',
        detail: '方案未描述无效输入在服务边界的验证及错误响应。',
        suggestedFix: '定义输入校验、错误响应和验收用例。',
      }] : [],
    });
    ctx.onDelta?.(finalText);
    return { finalText };
  }

  const revisingPlan = purposeTag === 'stage1_plan_revision_carbon';
  if (slotId === 'planner' && (purposeTag === 'stage1_plan' || revisingPlan)) {
    const planJson = {
      summary: '基于模块化分层契约构建全栈任务服务与前端状态交互层，实现高内聚低耦合演进。',
      architectureMarkdown:
        '### 顶层架构说明\n1. **后端模块 (`backend/`)**：提供核心状态引擎、幂等校验与算法调度接口。\n2. **通用与前端层 (`frontend/`)**：负责视图交互与 API 契约消费。\n3. **安全与复杂度约束**：核心检索与批处理采用哈希索引保证 $O(N)$ 时间复杂度。',
      interfaceContract:
        'POST /api/tasks { title: string, priority: number } -> { id: string, score: number, createdAt: string }\nGET /api/tasks -> Array<TaskItem>',
      scopeBoundaries: {
        backendPaths: ['backend'],
        generalPaths: ['frontend', 'shared'],
        sharedReadOnlyPaths: [],
      },
      rounds: [
        {
          roundIndex: 1,
          title: 'Round 1 · 核心后端服务与前端胶水模块交付',
          objective: '按契约完成后端核心算法模块与前端调用封装，并通过单测校验。',
          deepseekAutoTasks: [
            '生成项目 README.md 接口文档与 config/app.config.json 默认配置文件',
            '生成基础测试桩 tests/priority.smoke.mjs 验证优先级接口契约',
          ],
          generalTasks: ['实现 frontend/client.ts 接口调用层与联调入口'],
          backendTasks: ['实现 backend/service.ts 核心任务优先级计算与边界防护'],
          algorithmAuditFocus: ['优先级打分算法的空输入退化处理、数值溢出边界与线性复杂度保证'],
          acceptanceChecklist: ['核心任务接口契约一致，边界防护与验证命令通过'],
          verificationCommands: ['git rev-parse --is-inside-work-tree', 'echo "smoke verification ok"'],
        },
      ],
      globalRisksAndInvariants: [
        '禁止前端绕过契约直接访问后端内部存储结构',
        '所有外部输入必须进行空值与上下界裁剪，避免 NaN 传播',
      ],
    };
    if (revisingPlan) {
      planJson.interfaceContract += `\n${concurrencyInvariant}`;
      planJson.globalRisksAndInvariants.push(concurrencyInvariant);
      planJson.rounds[0].acceptanceChecklist.push('重复写入幂等、并发请求一致性及空列表安全退化测试通过');
    }
    const planOutput = revisingPlan ? {
      ...planJson,
      carbonConfirmedReady: true,
      revisionSummary: 'Carbon 已采纳审计意见并补齐并发幂等与边界不变量，确认方案无误可放行复审。',
    } : planJson;
    const text = '```json\n' + JSON.stringify(planOutput, null, 2) + '\n```';
    ctx.onDelta?.(text);
    return { finalText: text };
  }

  if (purposeTag === 'auto_chore_deepseek') {
    if (!ctx.writable) {
      return { finalText: 'DeepSeek 已完成只读检查，未修改文件。' };
    }
    const files = {
      'README.md': `# Task Priority Service\n\n> Auto-scaffolded by DeepSeek (${ctx.modelId})\n\n## API Contract\n- POST /api/tasks -> { id, score, createdAt }\n- GET /api/tasks -> Array<TaskItem>\n`,
      'config/app.config.json': JSON.stringify({
        serviceName: 'ai-hub-task-service',
        priorityBounds: { min: 0, max: 100 },
        generatedBy: ctx.modelId,
      }, null, 2) + '\n',
      'tests/priority.smoke.mjs': 'export const sampleTasks = [{ title: "Build API", priority: 80 }, { title: "Write Docs", priority: 40 }];\n',
    };
    const receipts: string[] = [];
    for (const [file, content] of Object.entries(files)) {
      ctx.signal?.throwIfAborted();
      const result = await executeSandboxTool(ctx.cwd, ctx, 'write_file', { path: file, content });
      ctx.onToolCall?.('write_file', result.result);
      receipts.push(result.result);
    }
    const finalText = `DeepSeek 自动化工具已完成：\n${receipts.join('\n')}`;
    ctx.onDelta?.(finalText);
    return { finalText };
  }

  if (ctx.invokeDeepseekTool && (
    ((purposeTag === 'single_direct_exec' || purposeTag === 'scheme_a_neon_general') &&
      ctx.userPrompt.includes('[USE_DEEPSEEK_TOOL]')) ||
    (purposeTag === 'scheme_a_neon_general' && ctx.userPrompt.includes('待选 DeepSeek 自动化工具任务') &&
      !ctx.userPrompt.includes('强制整改清单'))
  )) {
    await ctx.invokeDeepseekTool({
      task: '按需生成脚手架、配置与测试桩 (README.md, config/app.config.json, tests/priority.smoke.mjs)',
    });
  }

  if (purposeTag === 'custom_agent_advisor') {
    return { finalText: '分析完成 · ' + ctx.userPrompt.slice(0, 3000) };
  }
  if (purposeTag === 'single_direct_exec' || purposeTag === 'scheme_b_worker') {
    if (ctx.userPrompt.includes('[SIM_WRITE_BLOCKED]')) {
      const receipt = await executeSandboxTool(ctx.cwd, ctx, 'write_file', { path: 'secrets/blocked.txt', content: 'scope probe' });
      if (receipt.isError) throw new Error(receipt.result);
    }
    if (!ctx.writable) return { finalText: '只读分析完成。' };
  }
  if (purposeTag === 'single_direct_exec') {
    if (followUp) {
      const target = writeSimFollowUp(ctx, followUp, slotId !== 'backend_builder');
      const msg = `已完成增量任务，已落地 ${target}。`;
      ctx.onDelta?.(msg);
      return { finalText: msg };
    }
    const isRework = ctx.userPrompt.includes('强制整改清单');
    if (slotId === 'backend_builder') {
      const backendDir = path.join(ctx.cwd, 'backend');
      fs.mkdirSync(backendDir, { recursive: true });
      const targetRel = 'backend/service.ts';
      const code = `// Direct backend build by ${ctx.modelId}${isRework ? ' [rework-verified]' : ''}\nexport interface TaskInput { title: string; priority: number; }\nexport function computePriorityScore(items: TaskInput[]): number {\n  if (!Array.isArray(items) || items.length === 0) return 0;\n  let total = 0;\n  for (const item of items) {\n    const safePriority = Number.isFinite(item.priority) ? Math.max(0, Math.min(100, item.priority)) : 0;\n    total += safePriority;\n  }\n  return Math.round((total / items.length) * 100) / 100;\n}\n`;
      ctx.onToolCall?.('write_file', targetRel);
      fs.writeFileSync(path.join(ctx.cwd, targetRel), code, 'utf-8');
      const msg = `${ctx.modelId} 单模型直出已完成：已落地 ${targetRel}。`;
      ctx.onDelta?.(msg);
      return { finalText: msg };
    }

    const feDir = path.join(ctx.cwd, 'frontend');
    fs.mkdirSync(feDir, { recursive: true });
    const targetRel = 'frontend/direct.ts';
    const code = `// Direct build by ${ctx.modelId}${isRework ? ' [rework-verified]' : ''}\nexport interface DirectTaskItem { title: string; priority: number; }\nexport function computeDirectSummary(items: DirectTaskItem[]): { count: number; avgScore: number } {\n  if (!Array.isArray(items) || items.length === 0) return { count: 0, avgScore: 0 };\n  let total = 0;\n  for (const item of items) {\n    total += Number.isFinite(item.priority) ? Math.max(0, Math.min(100, item.priority)) : 0;\n  }\n  return { count: items.length, avgScore: Math.round((total / items.length) * 100) / 100 };\n}\n`;
    ctx.onToolCall?.('write_file', targetRel);
    fs.writeFileSync(path.join(ctx.cwd, targetRel), code, 'utf-8');
    const msg = `${ctx.modelId} 单模型直出已完成：已落地 ${targetRel}。`;
    ctx.onDelta?.(msg);
    return { finalText: msg };
  }

  if (purposeTag === 'scheme_a_backend') {
    const backendDir = path.join(ctx.cwd, 'backend');
    fs.mkdirSync(backendDir, { recursive: true });
    if (followUp) {
      const target = writeSimFollowUp(ctx, followUp);
      const msg = `${ctx.modelId} 已完成增量后端模块 ${target} 与边界校验。`;
      ctx.onDelta?.(msg);
      return { finalText: msg };
    }
    const isRework = ctx.userPrompt.includes('强制整改清单');
    const code = isRework
      ? `export interface TaskInput { title: string; priority: number; }\nexport function computePriorityScore(items: TaskInput[]): number {\n  if (!Array.isArray(items) || items.length === 0) return 0;\n  let total = 0;\n  for (const item of items) {\n    const safePriority = Number.isFinite(item.priority) ? Math.max(0, Math.min(100, item.priority)) : 0;\n    total += safePriority;\n  }\n  return Math.round((total / items.length) * 100) / 100;\n}\n`
      : `export interface TaskInput { title: string; priority: number; }\nexport function computePriorityScore(items: TaskInput[]): number {\n  let total = 0;\n  for (const item of items) { total += item.priority; }\n  return total / items.length;\n}\n`;
    ctx.onToolCall?.('write_file', 'backend/service.ts');
    fs.writeFileSync(path.join(backendDir, 'service.ts'), code, 'utf-8');
    const msg = isRework
      ? '已按交叉审核意见修复空数组除零异常与 NaN 边界裁剪。'
      : '已完成 backend/service.ts 后端核心优先级模块初版实现。';
    ctx.onDelta?.(msg);
    return { finalText: msg };
  }

  if (purposeTag === 'scheme_a_neon_general' || purposeTag === 'scheme_a_neon_integrate') {
    const feDir = path.join(ctx.cwd, 'frontend');
    fs.mkdirSync(feDir, { recursive: true });
    ctx.onToolCall?.('write_file', 'frontend/client.ts');
    fs.writeFileSync(
      path.join(feDir, 'client.ts'),
      `import { computePriorityScore } from '../backend/service.ts';\nexport function renderDashboardSummary(tasks: Array<{ title: string; priority: number }>) {\n  return { count: tasks.length, avgScore: computePriorityScore(tasks) };\n}\n`,
      'utf-8',
    );
    const msg = '已完成前端视图胶水层与后端服务契约合流联调。';
    ctx.onDelta?.(msg);
    return { finalText: msg };
  }

  if (purposeTag === 'scheme_b_neon_commander') {
    const roster = ctx.userPrompt.split('已连接的执行节点（按 id 分配）：')[1]?.split('可在 JSON')[0] ?? '';
    const workers = [...roster.matchAll(/^([\w.-]+) \| ([^\n|]+)/gm)];
    const directives = Object.fromEntries(workers.map(([, id, title]) => [id,
      /opus|前端/i.test(id + title) ? '仅负责前端：实现 frontend/client.ts。' : '仅负责后端：实现 backend/service.ts 并验证空值和 NaN。']));
    const followUpFile = path.join(ctx.cwd, 'backend', 'followup.ts');
    const alreadyImplemented = followUp
      ? fs.existsSync(followUpFile) &&
        fs.readFileSync(followUpFile, 'utf-8').includes(`export const computeFollowUpAdjustment${followUp} =`)
      : fs.existsSync(path.join(ctx.cwd, 'backend', 'service.ts')) && (!workers.length || fs.existsSync(path.join(ctx.cwd, 'frontend', 'client.ts')));
    const isRework =
      ctx.userPrompt.includes('强制整改清单') || ctx.userPrompt.includes('打回整改单');
    const decision =
      !alreadyImplemented || (isRework && !ctx.userPrompt.includes('已执行子工单数: 1'))
        ? {
            action: 'dispatch_to_worker',
            directives: workers.length ? directives : undefined,
            deepseekChoreTasks: ctx.invokeDeepseekTool && !alreadyImplemented &&
              ctx.userPrompt.includes('待选 DeepSeek 自动化工具任务') &&
              !ctx.userPrompt.includes('DeepSeek 自动化工具已完成')
              ? ['生成项目 README.md、config/app.config.json 及基础测试桩 tests/priority.smoke.mjs']
              : undefined,
            directive: followUp
              ? '请创建增量模块 backend/followup.ts，确保空输入防护与线性复杂度。'
              : isRework
                ? '请修复 backend/service.ts 中空数组除以 0 导致 NaN 的算法边界缺陷，并补充 Number.isFinite 校验。'
                : '请创建 backend/service.ts 与 frontend/client.ts，严格遵循契约并确保 O(N) 复杂度。',
            summary: '指挥官已拆单并派发给执行节点。',
          }
        : {
            action: 'approve_round',
            directive: '',
            summary: '指挥官确认执行节点已完成本轮任务，准予提审。',
          };
    const text = '```json\n' + JSON.stringify(decision, null, 2) + '\n```';
    ctx.onDelta?.(text);
    return { finalText: text };
  }

  if (purposeTag === 'scheme_b_worker') {
    const backendDir = path.join(ctx.cwd, 'backend');
    const feDir = path.join(ctx.cwd, 'frontend');
    const frontOnly = ctx.allowedWritePrefixes?.includes('frontend') || /opus/i.test(ctx.modelId) || ctx.userPrompt.includes('仅负责前端：');
    const backOnly = ctx.allowedWritePrefixes?.includes('backend') || ctx.userPrompt.includes('仅负责后端：');
    if (followUp && !frontOnly) {
      const target = writeSimFollowUp(ctx, followUp);
      const msg = `${ctx.modelId} 已完成增量后端模块 ${target} 与边界校验。`;
      ctx.onDelta?.(msg);
      return { finalText: msg };
    }
    const fixZeroDiv = ctx.userPrompt.includes('空数组') || ctx.userPrompt.includes('NaN');
    const svcCode = fixZeroDiv
      ? `export interface TaskInput { title: string; priority: number; }\nexport function computePriorityScore(items: TaskInput[]): number {\n  if (!Array.isArray(items) || items.length === 0) return 0;\n  let total = 0;\n  for (const item of items) {\n    const p = Number.isFinite(item.priority) ? Math.max(0, Math.min(100, item.priority)) : 0;\n    total += p;\n  }\n  return Math.round((total / items.length) * 100) / 100;\n}\n`
      : `export interface TaskInput { title: string; priority: number; }\nexport function computePriorityScore(items: TaskInput[]): number {\n  let total = 0;\n  for (const item of items) { total += item.priority; }\n  return total / items.length;\n}\n`;
    if (!frontOnly) {
      fs.mkdirSync(backendDir, { recursive: true });
      ctx.onToolCall?.('write_file', 'backend/service.ts');
      fs.writeFileSync(path.join(backendDir, 'service.ts'), svcCode, 'utf-8');
    }
    if (!backOnly) {
      fs.mkdirSync(feDir, { recursive: true });
      ctx.onToolCall?.('write_file', 'frontend/client.ts');
      fs.writeFileSync(
        path.join(feDir, 'client.ts'),
        `import { computePriorityScore } from '../backend/service.ts';\nexport const getSummary = (list: Array<{ title: string; priority: number }>) => ({ score: computePriorityScore(list) });\n`,
        'utf-8',
      );
    }
    const msg = `${ctx.modelId} 已按指令完成所分配模块的编码与自检。`;
    ctx.onDelta?.(msg);
    return { finalText: msg };
  }

  if (purposeTag === 'cross_review_carbon') {
    const hasGuard =
      ctx.userPrompt.includes('items.length === 0') || ctx.userPrompt.includes('backend/followup.ts');
    const report = {
      approved: hasGuard,
      summary: hasGuard
        ? '架构模块分层清晰，前后端严格遵循 Stage 1 契约，边界防护已齐备。'
        : '模块分层符合预期，但未满足全局不变量中的“空值与上下界裁剪防止 NaN 传播”约束。',
      findings: hasGuard
        ? []
        : [
            {
              severity: 'major',
              category: 'contract_mismatch',
              file: 'backend/service.ts',
              lineHint: 'L2-L5',
              title: '违反全局架构不变量：缺少输入上下界裁剪保护',
              detail: 'Stage 1 全局不变量明确要求所有外部输入必须做上下界裁剪以防 NaN 跨层传播至前端视图。',
              suggestedFix: '对 item.priority 增加 Number.isFinite 与 [0, 100] 区间裁剪。',
            },
          ],
    };
    const text = '```json\n' + JSON.stringify(report, null, 2) + '\n```';
    ctx.onDelta?.(text);
    return { finalText: text };
  }

  if (purposeTag === 'cross_review_astra') {
    const hasGuard =
      ctx.userPrompt.includes('items.length === 0') || ctx.userPrompt.includes('backend/followup.ts');
    const report = {
      approved: hasGuard,
      summary: hasGuard
        ? '核心算法时间复杂度 O(N)、空间复杂度 O(1)，空集退化与非有限浮点数边界均已严密收敛。'
        : '算法审计拦截：发现空集合输入退化时触发 0/0 产生 NaN 的致命核心缺陷。',
      complexityAndBoundsAnalysis:
        '时间复杂度 O(N)，额外空间复杂度 O(1)；输入规模线性扩展无退化风险。关键边界：items=[] 空列表退化及 IEEE-754 NaN/Infinity 注入。',
      findings: hasGuard
        ? []
        : [
            {
              severity: 'blocker',
              category: 'edge_case',
              file: 'backend/service.ts',
              lineHint: 'L4',
              title: '空数组退化导致除以零产生 NaN',
              detail: '当 items 为空数组 [] 时，total / items.length 计算结果为 0 / 0 = NaN，破坏下游数值稳定性。',
              suggestedFix: '在函数入口判空：if (!Array.isArray(items) || items.length === 0) return 0;',
            },
          ],
    };
    const text = '```json\n' + JSON.stringify(report, null, 2) + '\n```';
    ctx.onDelta?.(text);
    return { finalText: text };
  }

  if (purposeTag === 'cross_review_claude') {
    const hasGuard = ctx.userPrompt.includes('items.length === 0') || ctx.userPrompt.includes('backend/followup.ts');
    const finalText = JSON.stringify({
      approved: hasGuard,
      summary: hasGuard ? 'Claude 工程与安全盲审通过，防护和边界处理齐备。' : '空输入及非有限数值缺少入口防护。',
      findings: hasGuard ? [] : [{
        severity: 'blocker',
        category: 'correctness',
        file: 'backend/service.ts',
        lineHint: 'L2-L5',
        title: '输入防护缺失可使 NaN 进入服务响应',
        detail: '空输入导致除零，非有限优先级也可让无效数值继续传播。',
        suggestedFix: '为 items 添加空列表保护，并使用 Number.isFinite 检查优先级。',
      }],
    });
    ctx.onDelta?.(finalText);
    return { finalText };
  }

  if (purposeTag === 'final_audit_astra') {
    const finalReport = {
      passed: true,
      executiveSummary: '全量增量补丁已通过多轮交叉验证，契约完整性与核心算法边界均达到生产合并标准。',
      algorithmicComplexityVerdict: '核心计算路径严格保持 O(N) 线性时间与 O(1) 常数辅助空间，无隐式二次循环。',
      securityAndConcurrencyVerdict: '纯函数无共享可变状态竞态风险，输入校验完备。',
      residualRisks: ['后续接入持久化存储层时建议补充并发幂等键索引'],
    };
    const text = '```json\n' + JSON.stringify(finalReport, null, 2) + '\n```';
    ctx.onDelta?.(text);
    return { finalText: text };
  }

  const fallback = '{"approved": true, "summary": "OK", "findings": []}';
  ctx.onDelta?.(fallback);
  return { finalText: fallback };
}
