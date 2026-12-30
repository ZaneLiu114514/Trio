import { THINKING_LEVEL_PRESETS } from '../../electron/core/types.ts';
import { addModelValue, useModelAccess } from './ModelAccess';
import { CUSTOM_INPUTS, CUSTOM_INPUT_SOCKETS, EXECUTION_ROLES, MAX_HUMAN_PROMPT, MAX_VERIFICATION_COMMANDS, MAX_VERIFICATION_LENGTH,
  WORKFLOW_NODES, WORKFLOW_PORTS, executionKind, getNodeSockets,
  type WorkflowNode, type WorkflowNodeConfig, type WorkflowPortType, type ExecutionRole, type CustomInput } from '../../electron/core/workflowGraph.ts';
import type { ModelSpec } from '../types/ipc';
import { NodeAccessPanel } from './NodeAccessPanel';

const roleNames = { advisor: '顾问', coder: '编码', commander: '指挥', reviewer: '审计', planner: '规划', tool: '按需工具' };
const focusOptions = [
  ['architecture', '架构与接口'], ['algorithm', '算法与边界'],
  ['engineering_security', '工程与安全'], ['custom', '自定义审计'],
] as const;

export function NodeParameters({ node, models, repoPath, change, rename }: { node: WorkflowNode; models: ModelSpec[]; repoPath: string;
  change: (patch: Partial<WorkflowNodeConfig>) => void; rename: (title: string) => void }) {
  const c = node.config;
  const connect = useModelAccess();
  const kind = executionKind(node);
  const ports = getNodeSockets(node).inputs.map((p) => p.id as CustomInput);
  const defaults = WORKFLOW_NODES[kind === 'advisor' ? 'custom_agent' : kind].config;
  const final = node.kind === 'delivery_output';
  const modelId = final ? c.finalAuditorModelSpecId : c.modelSpecId;
  const local = modelId?.startsWith('local:');
  const channel = final ? c.finalAuditorChannel : c.channel;
  const thinking = final ? c.finalAuditorThinking : c.thinkingLevel;
  const modelConfig = Object.hasOwn(defaults, 'modelSpecId') || final;
  const flag = (key: keyof WorkflowNodeConfig, title: string) => Object.hasOwn(defaults, key) && (
    <label className="wf-check"><input type="checkbox" checked={Boolean(c[key])} onChange={(e) => change({ [key]: e.target.checked })} />
      {title}</label>
  );
  const limit = (key: 'maxLoops' | 'maxSteps' | 'maxReworkLoops', title: string) => Object.hasOwn(defaults, key) && (
    <label className="wf-field">{title}<input type="number" min={1} max={12} value={c[key] ?? defaults[key]}
      onChange={(e) => change({ [key]: Math.max(1, Math.min(12, Number(e.target.value))) })} /></label>
  );
  return (
    <fieldset className="wf-parameters" onPointerDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      <h3>身份与端口</h3>
      <label className="wf-field">节点名称<input value={node.title} maxLength={160} onChange={(e) => rename(e.target.value)} /></label>
      <label className="wf-field">副标题<input value={c.subtitle ?? ''} maxLength={160} onChange={(e) => change({ subtitle: e.target.value })} /></label>
      <div className="wf-swatches">{Object.entries(WORKFLOW_PORTS).map(([id, p]) =>
        <button key={id} title={p.label} aria-pressed={id === (c.accentColor ?? WORKFLOW_NODES[node.kind].color)}
          style={{ backgroundColor: p.color }} onClick={() => change({ accentColor: id as WorkflowPortType })} />)}</div>
      {node.kind === 'custom_agent' && <>
        <label className="wf-field">执行角色<select data-node-execution-role value={c.executionRole ?? 'advisor'}
          onChange={(e) => change({ executionRole: e.target.value as ExecutionRole, customInputs: undefined })}>
          {EXECUTION_ROLES.map((r) => <option key={r} value={r}>{roleNames[r]}</option>)}</select></label>
        {kind !== 'tool_agent' && <div className="wf-input-grid">{CUSTOM_INPUTS.map((id) =>
          <label key={id}><input type="checkbox" data-node-custom-input={id} checked={ports.includes(id)}
            onChange={(e) => change({ customInputs: e.target.checked ? [...ports, id] : ports.filter((p) => p !== id) })} />
            {WORKFLOW_PORTS[CUSTOM_INPUT_SOCKETS[id].type].label}</label>)}</div>}
      </>}
      {kind === 'tool_agent' && <p>按需工具节点由上游通过工具端口触发，无需输入端口</p>}
      <h3>执行设置</h3>
      {node.kind === 'human_input' && <>
        <label className="wf-stacked">向人提问
          <textarea rows={4} data-human-prompt maxLength={MAX_HUMAN_PROMPT} value={c.humanPrompt ?? ''}
            placeholder="例如，按钮用哪种颜色？" onChange={e => change({ humanPrompt: e.target.value })} /></label>
        {flag('requireHumanReply', '必须填写回复')}
        <p className="leading-relaxed">运行到这里时，工作流会暂停。{c.requireHumanReply
          ? '填写回复后，下游模型会收到问题和回复。' : '可以直接确认继续，也可以补充意见。'}</p>
        <p className="leading-relaxed">连接同名输入和输出，保留上游内容。也可以把「指令」输出接到编码节点。人类节点本身不调用模型或工具。</p>
      </>}
      {flag('enableFinalAudit', '启用终局签发')}
      {modelConfig && (!final || c.enableFinalAudit) && <>
        <label className="wf-field">模型<select value={modelId ?? ''} onChange={(e) => {
          const id = e.target.value;
          const pick = (value: string) => change({ [final ? 'finalAuditorModelSpecId' : 'modelSpecId']: value, customModelOverride: undefined });
          if (id === addModelValue) connect(pick); else pick(id);
        }}>
          {!models.some((m) => m.id === modelId) && <option value={modelId ?? ''}>{local ? '待绑定本地模型' : modelId || '继承会话'}</option>}
          {models.map((m) => <option key={m.id} value={m.id}>{m.displayName}</option>)}
          <option value={addModelValue}>＋ 接入其他模型</option>
        </select></label>
        <label className="wf-field">执行方式<select value={channel === 'dry_run_sim' ? channel : channel ? 'model' : ''} onChange={(e) => {
          const channel = (e.target.value || undefined) as WorkflowNodeConfig['channel'];
          change(final ? { finalAuditorChannel: channel } : { channel });
        }}>
          <option value="">继承会话</option><option value="model">{local ? '本机推理' : '按模型设置'}</option>
          <option value="dry_run_sim">演练</option>
        </select></label>
        {!local && <label className="wf-field">思考等级<select value={thinking ?? ''} onChange={(e) =>
          change(final ? { finalAuditorThinking: e.target.value } : { thinkingLevel: e.target.value })}>
          <option value="">继承会话</option>
          {thinking && !THINKING_LEVEL_PRESETS.some((level) => level === thinking) && <option>{thinking}</option>}
          {THINKING_LEVEL_PRESETS.map((level) => <option key={level}>{level}</option>)}
        </select></label>}
        {c.customModelOverride && <p>旧版模型名覆盖 · {c.customModelOverride}
          <button type="button" onClick={() => change({ customModelOverride: undefined })}>使用模型默认值</button></p>}
      </>}
      {modelConfig && (!final || c.enableFinalAudit) &&
        <NodeAccessPanel key={node.id + ':' + repoPath} config={c} repoPath={repoPath} change={change} />}
      {kind === 'reviewer' && <label className="wf-field">审计重点<select value={c.auditFocus}
        onChange={(e) => change({ auditFocus: e.target.value as WorkflowNodeConfig['auditFocus'] })}>
        {focusOptions.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>}
      {kind === 'tool_agent' && <label className="wf-field">工具名称<input value={c.toolName ?? ''}
        onChange={(e) => change({ toolName: e.target.value })} /></label>}
      {limit('maxSteps', '最大指挥步数')}
      {limit('maxLoops', '最大方案轮数')}
      {limit('maxReworkLoops', '最大返工次数')}
      {flag('strictMajorBlock', '拦截重大问题')}
      {flag('requireHumanApproval', '需要人工确认方案')}
      {flag('enableCrossRebuttal', '重叠发现项交叉复核')}
      {flag('autoMergeOnPass', '通过后自动合并')}
      {flag('requireVerification', '缺少验证时暂停交付')}
      {node.kind === 'shell_verify' && <>
        <label className="wf-stacked">校验命令（最多 {MAX_VERIFICATION_COMMANDS} 行，每行 {MAX_VERIFICATION_LENGTH} 字符）
          <textarea rows={3} placeholder={window.aiHub.platform === 'win32' ? '每行一条 PowerShell 命令' : '每行一条 /bin/sh 命令'}
          value={(c.commands ?? []).join('\n')} onChange={(e) => change({ commands: e.target.value.split('\n') })} /></label>
        {flag('usePlanVerificationCommands', '同时执行方案中的校验命令')}
      </>}
      {modelConfig && <>
        <h3>Prompt Studio</h3>
        <label className="wf-field">角色提示词模式<select data-node-prompt-mode value={c.promptMode ?? 'append'}
          onChange={(e) => change({ promptMode: e.target.value as WorkflowNodeConfig['promptMode'] })}>
          <option value="append">追加</option><option value="override">覆盖系统提示词</option></select></label>
        <label className="wf-stacked">自定义角色提示词<textarea rows={3} value={c.customPrompt ?? ''}
          onChange={(e) => change({ customPrompt: e.target.value })} /></label>
        <label className="wf-stacked">用户提示词模板<textarea rows={3} value={c.userPromptTemplate ?? ''}
          onChange={(e) => change({ userPromptTemplate: e.target.value })} /></label>
        <div className="wf-variable-list">{['task', 'plan', 'directive', 'verify_log', 'verdicts', 'changed_files', 'memory'].map((v) =>
          <button key={v} onClick={() => change({ userPromptTemplate: (c.userPromptTemplate ?? '') + '{{' + v + '}}' })}>{v}</button>)}</div>
        {kind === 'tool_agent' && <label className="wf-field">工具说明<input value={c.toolDescription ?? ''}
          onChange={(e) => change({ toolDescription: e.target.value })} /></label>}
      </>}
      {node.kind !== 'human_input' && <h3>沙箱与后置校验</h3>}
      {['coder', 'advisor', 'tool_agent', 'commander'].includes(kind) && <>
        {([['writable', '允许写入', kind !== 'advisor'], ['allowShellCommands', '允许模型执行终端命令', ['coder', 'commander'].includes(kind)],
          ['isolatedWorktree', '隔离 Git 工作树', false]] as const).map(([key, name, fallback]) =>
          key === 'isolatedWorktree' && kind === 'coder'
            ? <label className="wf-check" key={key}><input type="checkbox" disabled checked />隔离 Git 工作树（编码时始终启用）</label>
            : <label className="wf-check" key={key}><input type="checkbox" checked={c[key] ?? fallback}
              onChange={(e) => change({ [key]: e.target.checked })} />{name}</label>)}
        {(['allowedWritePrefixes', 'blockedWritePrefixes'] as const).map((key) => <label key={key} className="wf-stacked">
          {key === 'allowedWritePrefixes' ? '允许写入路径' : '禁止写入路径'}<textarea rows={2} placeholder="每行一个仓库相对路径"
            value={c[key]?.join('\n') ?? ''} onChange={(e) => change({ [key]: e.target.value.split('\n') })} /></label>)}
      </>}
      {node.kind !== 'human_input' && <label className="wf-stacked">后置校验命令（最多 {MAX_VERIFICATION_COMMANDS} 行，每行 {MAX_VERIFICATION_LENGTH} 字符）
        <textarea rows={2} value={c.postVerifyCommands?.join('\n') ?? ''}
        onChange={(e) => change({ postVerifyCommands: e.target.value.split('\n') })} /></label>}
      {c.untrustedFromImport && <div className="wf-untrusted">外部终端命令已禁用。请审阅并确认。
        <button onClick={() => change({ untrustedFromImport: false })}>信任并启用此校验命令</button></div>}
    </fieldset>
  );
}
