import { Check, SlidersHorizontal, X, Zap } from 'lucide-react';
import { useModelAccess } from './ModelAccess';
import type { CSSProperties } from 'react';
import { WORKFLOW_NODES, type WorkflowNode, type WorkflowNodeConfig } from '../../electron/core/workflowGraph.ts';
import type { ModelSpec } from '../types/ipc';
import { CHANNEL_LABELS } from '../constants/ui';

const channels = [
  ['', '继承会话'], ['model', CHANNEL_LABELS.model], ['dry_run_sim', CHANNEL_LABELS.dry_run_sim],
] as const;
const thinkingLevels = ['medium', 'high', 'xhigh', 'max'];

function modelFields(node: WorkflowNode) {
  if (node.kind === 'delivery_output') {
    return node.config.enableFinalAudit ? {
      model: 'finalAuditorModelSpecId', channel: 'finalAuditorChannel', thinking: 'finalAuditorThinking',
    } as const : undefined;
  }
  if (!Object.hasOwn(WORKFLOW_NODES[node.kind].config, 'modelSpecId')) return undefined;
  return { model: 'modelSpecId', channel: 'channel', thinking: 'thinkingLevel' } as const;
}

export function nodeConfigurationSummary(node: WorkflowNode, models: ModelSpec[]): string {
  const c = node.config;
  const fields = modelFields(node);
  if (fields) {
    const modelId = c[fields.model];
    if (modelId?.startsWith('local:')) return [models.find(item => item.id === modelId)?.displayName ?? '待绑定本地模型',
      c[fields.channel] === 'dry_run_sim' ? '演练' : '本机推理'].join(' · ');
    const model = models.find((entry) => entry.id === modelId)?.displayName ?? modelId ?? '默认模型';
    const channel = c[fields.channel] ? CHANNEL_LABELS[c[fields.channel]!] : '继承会话';
    return [c.customModelOverride || model, channel, c[fields.thinking] || '默认思考档位'].join(' · ');
  }
  if (node.kind === 'human_input') {
    return [c.requireHumanReply ? '回复后继续' : '确认后继续', c.humanPrompt?.trim()].filter(Boolean).join(' · ');
  }
  if (node.kind === 'plan_consensus_gate') {
    return `最多 ${c.maxLoops ?? 3} 轮 · ${c.strictMajorBlock ? '严审阻断' : '仅阻断严重问题'} · ${c.requireHumanApproval ? '人工确认' : '通过即放行'}`;
  }
  if (node.kind === 'code_consensus_gate') {
    return `最多返工 ${c.maxReworkLoops ?? 3} 次 · ${c.strictMajorBlock ? '严审阻断' : '仅阻断严重问题'}${c.enableCrossRebuttal ? ' · 交叉复核' : ''}`;
  }
  if (node.kind === 'shell_verify') {
    const count = (c.commands ?? []).filter((entry) => entry.trim()).length;
    return [`${count} 条命令`, c.usePlanVerificationCommands ? '继承方案校验' : '仅自定义命令',
      c.untrustedFromImport && '等待确认命令'].filter(Boolean).join(' · ');
  }
  if (node.kind === 'delivery_output') return `终审关闭 · ${c.autoMergeOnPass ? '自动合并' : '手动合并'}`;
  return '任务指令、图片与关联文件';
}

type Mode = [key: keyof WorkflowNodeConfig, on: string, off: string];
const modes: Partial<Record<WorkflowNode['kind'], Mode[]>> = {
  human_input: [['requireHumanReply', '必须填写回复', '可直接确认继续']],
  plan_consensus_gate: [
    ['requireHumanApproval', '人工确认方案', '通过后自动放行'],
    ['strictMajorBlock', '拦截重大问题', '重大问题仅提示'],
  ],
  code_consensus_gate: [
    ['strictMajorBlock', '拦截重大问题', '重大问题仅提示'],
    ['enableCrossRebuttal', '启用交叉复核', '关闭交叉复核'],
  ],
  shell_verify: [['usePlanVerificationCommands', '执行方案校验命令', '仅执行自定义命令']],
  delivery_output: [
    ['requireVerification', '缺少验证时暂停交付', '允许未验证的手动交付'],
    ['enableFinalAudit', '启用终局签发', '关闭终局签发'],
    ['autoMergeOnPass', '通过后自动合并', '通过后手动合并'],
  ],
};

export function WorkflowNodeSwitch({ node, models, style, onChange, onToggleBypass, onEdit, onClose }: {
  node: WorkflowNode;
  models: ModelSpec[];
  style: CSSProperties;
  onChange: (patch: Partial<WorkflowNodeConfig>) => void;
  onToggleBypass: () => void;
  onEdit: () => void;
  onClose: () => void;
}) {
  const fields = modelFields(node);
  const local = fields && node.config[fields.model]?.startsWith('local:');
  const connect = useModelAccess();
  return (
    <aside className="wf-node-switch" data-node-switch-menu style={style} aria-label={`${node.title}快捷切换`}>
      <header><strong className="truncate">{node.title}</strong><button type="button" title="关闭节点菜单" onClick={onClose}><X size={15} /></button></header>
      {fields && <>
        <div className="wf-switch-label">切换模型</div>
        <div className="wf-switch-models">
          {models.map((model) => (
            <button type="button" key={model.id} data-node-model={model.id} aria-pressed={node.config[fields.model] === model.id}
              className="wf-menu-row" onClick={() => onChange({ [fields.model]: model.id, customModelOverride: undefined })}>
              <span className="truncate">{model.displayName}</span>
              {node.config[fields.model] === model.id && <Check size={14} />}
            </button>
          ))}
          <button type="button" className="wf-menu-row" onClick={() => connect(id =>
            onChange({ [fields.model]: id, customModelOverride: undefined }))}>＋ 接入其他模型</button>
        </div>
        <div className="wf-switch-label">执行方式</div>
        <div className="wf-switch-grid">
          {channels.map(([id, label]) => <button key={id} type="button"
            aria-pressed={(node.config[fields.channel] === 'dry_run_sim' ? 'dry_run_sim' : node.config[fields.channel] ? 'model' : '') === id}
            onClick={() => onChange({ [fields.channel]: id || undefined })}>{local && id === 'model' ? '本机' : label}</button>)}
        </div>
        {!local && <><div className="wf-switch-label">思考档位</div>
        <div className="wf-switch-grid">
          {thinkingLevels.map((level) => <button key={level} type="button" aria-pressed={node.config[fields.thinking] === level}
            onClick={() => onChange({ [fields.thinking]: level })}>{level}</button>)}
        </div></>}
      </>}
      {(modes[node.kind] ?? []).map(([key, enabled, disabled]) => <button type="button" key={key} className="wf-menu-row"
        aria-pressed={!!node.config[key]} onClick={() => onChange({ [key]: !node.config[key] })}>
        <span>{node.config[key] ? enabled : disabled}</span>{node.config[key] && <Check size={14} />}</button>)}
      <button type="button" className="wf-menu-row" onClick={onToggleBypass}>
        <Zap size={14} />{node.bypassed ? '恢复启用节点' : '旁路跳过此节点'}</button>
      <div className="wf-switch-divider">
        <button type="button" className="wf-menu-row" data-open-node-editor onClick={onEdit}>
          <SlidersHorizontal size={14} />编辑节点详细参数...</button>
      </div>
    </aside>
  );
}
