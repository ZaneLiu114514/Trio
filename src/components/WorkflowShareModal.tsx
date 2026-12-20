import { useState } from 'react';
import { Clipboard, Code2, Download, FileUp, Send, X } from 'lucide-react';
import type { WorkflowGraph, WorkflowNode } from '../../electron/core/workflowGraph';

type Props = { onClose: () => void } & (
  { mode: 'share' | 'import'; graph: WorkflowGraph; onImport: (graph: WorkflowGraph, warnings: string[]) => void } |
  { mode: 'share-node'; node: WorkflowNode } |
  { mode: 'import-node'; onImportNode: (node: WorkflowNode, warnings: string[]) => void }
);

export function WorkflowShareModal(props: Props) {
  const { mode, onClose } = props;
  const nodeMode = mode === 'import-node' || mode === 'share-node';
  const sharing = mode === 'share' || mode === 'share-node';
  const extension = nodeMode ? '.trio-node.json' : '.trio.json';
  const pack = (saveToFile = false) => {
    if (props.mode === 'share-node') return window.aiHub.exportWorkflowNode(props.node, { saveToFile });
    if (props.mode === 'share') return window.aiHub.exportWorkflowPackage(props.graph, { saveToFile });
    throw new Error('请先选择分享对象。');
  };
  const [raw, setRaw] = useState('');
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const [busy, setBusy] = useState(false);
  async function act(operation: () => Promise<string | undefined>) {
    setBusy(true);
    setFeedback(undefined);
    try {
      const text = await operation();
      if (text) setFeedback({ text });
    } catch (error) {
      setFeedback({ text: error instanceof Error ? error.message : String(error), error: true });
    } finally { setBusy(false); }
  }
  const paste = (fromFile: boolean) => act(async () => {
    const request = fromFile ? { fromFile: true } : { raw };
    if (props.mode === 'import-node') {
      const result = await window.aiHub.importWorkflowNode(request);
      if (result.node) props.onImportNode(result.node, result.warnings ?? []);
    } else if (props.mode === 'import') {
      const result = await window.aiHub.importWorkflowPackage(request);
      if (result.graph) props.onImport(result.graph, result.warnings ?? []);
    }
    return undefined;
  });
  const copy = (key: 'shareCode' | 'json') => act(async () => {
    const bundle = await pack();
    await navigator.clipboard.writeText(bundle[key]);
    return key === 'shareCode' ? '已复制分享码' : '已复制 JSON 源码';
  });
  return (
    <div className="wf-modal-backdrop" onPointerDown={(e) => e.stopPropagation()} onClick={onClose}>
      <section role="dialog" aria-modal="true" aria-labelledby="wf-modal-title" className="wf-modal"
        onClick={(e) => e.stopPropagation()} onKeyDown={(e) => { if (e.key === 'Escape') onClose(); e.stopPropagation(); }}>
        <header>
          <div>
            <h2 id="wf-modal-title">{nodeMode ? sharing ? '分享此节点' : '导入单个节点' : sharing ? '一键导出分享' : '导入工作流'}</h2>
            {props.mode === 'share' && <p>{props.graph.name} · {props.graph.nodes.length} 个节点 · {props.graph.edges.length} 条连线</p>}
            {props.mode === 'share-node' && <p>{props.node.title} · TRIONODE1</p>}
          </div>
          <button title="关闭" autoFocus={sharing} onClick={onClose}><X size={17} /></button>
        </header>
        {sharing && <p>分享会移除本机 Skill 绑定和 MCP 授权。接收方可以在节点中重新选择。</p>}
        {sharing ? (
          <div className="wf-modal-actions">
            <button disabled={busy} onClick={() => void act(async () => {
              const result = await pack(true);
              return result.filePath ? '已保存 ' + extension + ' 文件' : undefined;
            })}><Download size={16} /> 导出 {extension} 文件</button>
            <button disabled={busy} onClick={() => void copy('shareCode')}><Clipboard size={16} /> 一键复制分享码</button>
            <button disabled={busy} onClick={() => void copy('json')}><Code2 size={16} /> 复制 JSON 源码</button>
            <button disabled={busy} onClick={() => void act(async () => {
              const result = props.mode === 'share-node' ? await window.aiHub.pushWorkflowNodeToQq(props.node)
                : props.mode === 'share' ? await window.aiHub.pushWorkflowToQq(props.graph) : undefined;
              if (!result) return;
              if (!result.ok) throw new Error(result.reason || 'QQ 文件推送失败。');
              return '已通过 QQ 发送 ' + extension + ' 文件';
            })}><Send size={16} /> 推送文件至 QQ「我的手机」</button>
          </div>
        ) : (
          <>
            <textarea autoFocus aria-label="分享码或 JSON" rows={7} placeholder={nodeMode ? "粘贴 TRIONODE1:… 分享码或节点 JSON" : "粘贴 TRIO1:… 分享码或工作流 JSON"}
              value={raw} onChange={(event) => setRaw(event.target.value)} />
            <div className="wf-modal-actions">
              <button disabled={busy} onClick={() => void paste(true)}><FileUp size={16} /> 选择 {extension} 文件</button>
              <button className="wf-primary" disabled={busy || !raw.trim()} onClick={() => void paste(false)}>导入粘贴内容</button>
            </div>
          </>
        )}
        {feedback && <p role={feedback.error ? 'alert' : 'status'} className={feedback.error ? 'wf-error' : 'wf-success'}>
          {feedback.text}
        </p>}
      </section>
    </div>
  );
}
