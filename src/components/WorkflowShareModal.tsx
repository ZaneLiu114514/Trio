import { useEffect, useRef, useState } from 'react';
import { Clipboard, Code2, Download, FileUp, PackageCheck, Send, X } from 'lucide-react';
import { MAX_WORKFLOW_SHARE_SIZE, type WorkflowGraph, type WorkflowNode, type WorkflowShareMeta,
  type PortableNodeBinding, type WorkflowShareResources } from '../../electron/core/workflowGraph';

type Props = { onClose: () => void; repoPath: string; initialRaw?: string } & (
  { mode: 'share' | 'import'; graph: WorkflowGraph; onImport: (graph: WorkflowGraph, warnings: string[]) => void } |
  { mode: 'share-node'; node: WorkflowNode } |
  { mode: 'import-node'; onImportNode: (node: WorkflowNode, warnings: string[]) => void }
);

export function WorkflowShareModal(props: Props) {
  const { mode, onClose } = props;
  const nodeMode = mode === 'import-node' || mode === 'share-node';
  const sharing = mode === 'share' || mode === 'share-node';
  const extension = nodeMode ? '.trio-node.json' : '.trio.json';
  const [includeResources, setIncludeResources] = useState(true);
  const [enableSharedAccess, setEnableSharedAccess] = useState(false);
  const [installDependencies, setInstallDependencies] = useState(true);
  const meta: WorkflowShareMeta = { includeResources, repoPath: props.repoPath };
  const pack = (saveToFile = false) => {
    if (props.mode === 'share-node') return window.aiHub.exportWorkflowNode(props.node, { ...meta, saveToFile });
    if (props.mode === 'share') return window.aiHub.exportWorkflowPackage(props.graph, { ...meta, saveToFile });
    throw new Error('请先选择分享对象。');
  };
  const [raw, setRaw] = useState(props.initialRaw ?? '');
  const [review, setReview] = useState<{
    raw: string; name: string; resources?: WorkflowShareResources; bindings?: PortableNodeBinding[]; nodeNames: Map<string, string>;
  }>();
  const ready = review?.raw === raw;
  const sharePreview = ready ? review.resources : undefined;
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const [busy, setBusy] = useState(false);
  const file = useRef<HTMLInputElement>(null);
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
  const importContent = () => act(async () => {
    if (!ready) return;
    const request = { raw, enableSharedAccess: !!sharePreview && enableSharedAccess,
      installSharedDependencies: !!sharePreview && enableSharedAccess && installDependencies };
    if (props.mode === 'import-node') {
      const result = await window.aiHub.importWorkflowNode(request);
      if (result.node) props.onImportNode(result.node, result.warnings ?? []);
    } else if (props.mode === 'import') {
      const result = await window.aiHub.importWorkflowPackage(request);
      if (result.graph) props.onImport(result.graph, result.warnings ?? []);
    }
    return undefined;
  });
  useEffect(() => {
    setReview(undefined);
    setEnableSharedAccess(false);
    setFeedback(undefined);
    if (sharing || !raw.trim()) return;
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const result = nodeMode ? await window.aiHub.importWorkflowNode({ raw }) : await window.aiHub.importWorkflowPackage({ raw });
        if (!active) return;
        const graph = 'graph' in result && result.graph;
        const single = 'node' in result && result.node;
        const nodes = graph ? graph.nodes : single ? [single] : [];
        setReview({ raw, name: graph ? graph.name : single ? single.title : '', resources: result.sharePreview,
          bindings: result.shareBindings, nodeNames: new Map(nodes.map(node => [node.id, node.title])) });
      } catch (error) {
        if (active) setFeedback({ text: String(error).split('Error: ').pop() || '分享内容无效', error: true });
      }
    }, 160);
    return () => { active = false; clearTimeout(timer); };
  }, [raw, sharing, nodeMode]);
  const close = () => { if (!busy) onClose(); };
  const copy = (key: 'shareCode' | 'json') => act(async () => {
    const bundle = await pack();
    await navigator.clipboard.writeText(bundle[key]);
    return key === 'shareCode' ? '已复制分享码' : '已复制 JSON 源码';
  });
  return (
    <div className="wf-modal-backdrop" onPointerDown={(e) => e.stopPropagation()} onClick={close}>
      <section role="dialog" aria-modal="true" aria-labelledby="wf-modal-title" className="wf-modal"
        onClick={(e) => e.stopPropagation()} onKeyDown={(e) => { if (e.key === 'Escape') close(); e.stopPropagation(); }}>
        <header>
          <div>
            <h2 id="wf-modal-title">{nodeMode ? sharing ? '分享此节点' : '导入单个节点' : sharing ? '一键导出分享' : '导入工作流'}</h2>
            {props.mode === 'share' && <p>{props.graph.name} · {props.graph.nodes.length} 个节点 · {props.graph.edges.length} 条连线</p>}
            {props.mode === 'share-node' && <p>{props.node.title} · TRIONODE1</p>}
          </div>
          <button title="关闭" autoFocus={sharing} onClick={close}><X size={17} /></button>
        </header>
        {sharing ? <div className="wf-share-resources">
          <label><input type="checkbox" checked={includeResources} onChange={event => setIncludeResources(event.target.checked)} />
            把节点需要的 Skill 文件和 MCP 服务配置放入分享码与分享包</label>
          <p>包含所选技能正文、脚本、依赖清单和服务地址。会过滤常见凭据和本机路径，请在发送前检查 JSON。取消勾选可只分享结构。</p>
        </div> : <>
          <input hidden ref={file} type="file" accept=".json,application/json"
            onChange={async event => {
              const selected = event.target.files?.[0];
              event.target.value = '';
              if (!selected) return;
              setRaw('');
              if (selected.size > MAX_WORKFLOW_SHARE_SIZE) {
                setFeedback({ text: '分享文件超过 4 MiB。', error: true }); return;
              }
              try { setRaw(await selected.text()); }
              catch { setFeedback({ text: '无法读取所选文件。', error: true }); }
            }} />
          <textarea autoFocus aria-label="分享码或 JSON" rows={ready ? 2 : 5} disabled={busy}
            placeholder={nodeMode ? '粘贴 TRIONODE1:… 分享码或节点 JSON' : '粘贴 TRIO1:… 分享码或工作流 JSON'}
            value={raw} onChange={event => setRaw(event.target.value)} />
          {ready && <div className="wf-share-resources wf-share-warning">
            <strong><PackageCheck size={15} /> {review.name} · {sharePreview
              ? sharePreview.skills.length + ' 个 Skill · ' + sharePreview.servers.length + ' 个 MCP 服务' : '仅导入结构'}</strong>
            {sharePreview && <>
              <div className="wf-share-preview">
                {review.bindings?.map(binding => <details key={binding.nodeId}>
                  <summary>节点权限 · {review.nodeNames.get(binding.nodeId)}</summary>
                  {binding.skillRefs.map(ref => <p key={ref.digest}>
                    {sharePreview.skills.find(skill => skill.digest === ref.digest)?.name} · {ref.scripts?.join('、') || '仅正文和参考文件'}
                  </p>)}
                  {binding.mcpBindings.map(rule => <p key={rule.serverId}>
                    {sharePreview.servers.find(server => server.id === rule.serverId)?.name} · {rule.tools?.join('、') || '全部工具'}
                  </p>)}
                </details>)}
                {sharePreview.skills.map(skill => <details key={skill.digest}>
                  <summary>Skill · {skill.name} · {skill.files?.length} 个文件{skill.dependencies?.length ? ' · 需安装依赖' : ''}</summary>
                  {skill.files?.map(item => <details key={item.path}>
                    <summary>{item.path}</summary><pre>{item.text}</pre>
                  </details>)}
                </details>)}
                {sharePreview.servers.map(server => <details key={server.id}>
                  <summary>MCP · {server.name} · {server.transport}{server.setupRequired ? ' · 需补充配置' : ''}</summary>
                  <pre>{JSON.stringify(server, null, 2)}</pre>
                </details>)}
              </div>
              <p>预览不会运行代码。恢复后脚本和本地 MCP 以当前账户权限运行，可访问文件和网络。可用服务会加入本机设置。</p>
              <label><input data-share-trust type="checkbox" checked={enableSharedAccess} disabled={busy}
                onChange={event => setEnableSharedAccess(event.target.checked)} />
                我已审阅并信任这些文件和服务，同意恢复节点授权</label>
              {enableSharedAccess && sharePreview.skills.some(skill => skill.dependencies?.length) && <label>
                <input data-share-install type="checkbox" disabled={busy} checked={installDependencies}
                  onChange={event => setInstallDependencies(event.target.checked)} />
                同时安装技能依赖（可能联网访问 npm 和 PyPI）</label>}
            </>}
          </div>}
        </>}
        {sharing ? (
          <div className="wf-modal-actions">
            <button disabled={busy} onClick={() => void act(async () => {
              const result = await pack(true);
              return result.filePath ? '已保存 ' + extension + ' 文件' : undefined;
            })}><Download size={16} /> 导出 {extension} 文件</button>
            <button disabled={busy} onClick={() => void copy('shareCode')}><Clipboard size={16} /> 一键复制分享码</button>
            <button disabled={busy} onClick={() => void copy('json')}><Code2 size={16} /> 复制 JSON 源码</button>
            <button disabled={busy} onClick={() => void act(async () => {
              const result = props.mode === 'share-node' ? await window.aiHub.pushWorkflowNodeToQq(props.node, meta)
                : props.mode === 'share' ? await window.aiHub.pushWorkflowToQq(props.graph, meta) : undefined;
              if (!result) return;
              if (!result.ok) throw new Error(result.reason || 'QQ 文件推送失败。');
              return '已通过 QQ 发送 ' + extension + ' 文件';
            })}><Send size={16} /> 推送文件至 QQ「我的手机」</button>
          </div>
        ) : (
          <div className="wf-modal-actions">
            <button disabled={busy} onClick={() => file.current?.click()}><FileUp size={16} /> 选择 {extension} 文件</button>
            <button className="wf-primary" disabled={busy || !ready} onClick={() => void importContent()}>
              {busy ? '正在导入…' : sharePreview ? enableSharedAccess ? '导入并恢复授权' : '仅导入结构' : '导入粘贴内容'}
            </button>
          </div>
        )}
        {feedback && <p role={feedback.error ? 'alert' : 'status'} className={feedback.error ? 'wf-error' : 'wf-success'}>
          {feedback.text}
        </p>}
      </section>
    </div>
  );
}
