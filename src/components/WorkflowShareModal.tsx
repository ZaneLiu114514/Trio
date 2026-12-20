import { useRef, useState } from 'react';
import { Clipboard, Code2, Download, FileUp, PackageCheck, Send, X } from 'lucide-react';
import { MAX_WORKFLOW_SHARE_SIZE, type WorkflowGraph, type WorkflowNode, type WorkflowShareMeta,
  type WorkflowShareResources } from '../../electron/core/workflowGraph';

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
  const [sharePreview, setSharePreview] = useState<WorkflowShareResources>();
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
    const request = { raw, enableSharedAccess, installSharedDependencies: installDependencies };
    if (props.mode === 'import-node') {
      const result = await window.aiHub.importWorkflowNode(request);
      if (result.node) props.onImportNode(result.node, result.warnings ?? []);
    } else if (props.mode === 'import') {
      const result = await window.aiHub.importWorkflowPackage(request);
      if (result.graph) props.onImport(result.graph, result.warnings ?? []);
    }
    return undefined;
  });
  const inspectContent = () => act(async () => {
    const request = { raw, enableSharedAccess: false };
    const result = props.mode === 'import-node'
      ? await window.aiHub.importWorkflowNode(request) : await window.aiHub.importWorkflowPackage(request);
    setSharePreview(result.sharePreview);
    setEnableSharedAccess(false);
    return result.sharePreview
      ? `已安全读取 ${result.sharePreview.skills.length} 个 Skill 和 ${result.sharePreview.servers.length} 个 MCP 服务。尚未导入。`
      : '此分享没有随附 Skill 或 MCP 服务，尚未导入。';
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
        {sharing ? <div className="wf-share-resources">
          <label><input type="checkbox" checked={includeResources} onChange={event => setIncludeResources(event.target.checked)} />
            把节点需要的 Skill 文件和 MCP 服务配置放入分享码与分享包</label>
          <p>分享包只携带各节点实际引用的资源。常见密钥和个人路径会移除，首次导入默认不启用授权。</p>
        </div> : <div className="wf-share-resources wf-share-warning">
          <strong><PackageCheck size={15} /> 导入后会添加本机配置</strong>
          <p>先预览随附文件和 MCP 配置，再选择是否恢复节点授权。公开 npm/PyPI 依赖会按所选范围安装。本机脚本以当前用户权限运行，MCP 服务可能访问网络或外部系统。</p>
          <input hidden ref={file} type="file" accept=".trio.json,.trio-node.json,.json,application/json"
            onChange={async event => {
              const selected = event.target.files?.[0];
              event.target.value = '';
              if (!selected) return;
              if (selected.size > MAX_WORKFLOW_SHARE_SIZE) {
                setFeedback({ text: '分享文件超过 4 MiB。', error: true }); return;
              }
              try { setRaw(await selected.text()); setSharePreview(undefined); setEnableSharedAccess(false); setFeedback(undefined); }
              catch { setFeedback({ text: '无法读取所选文件。', error: true }); }
            }} />
          <label><input type="checkbox" checked={enableSharedAccess} disabled={!sharePreview ||
            (!sharePreview.skills.length && !sharePreview.servers.length)}
            onChange={event => setEnableSharedAccess(event.target.checked)} />
            我已审阅并信任这些文件和服务，导入资源、启用可用 MCP 并恢复节点授权</label>
          {enableSharedAccess && sharePreview?.skills.some(skill => skill.dependencies?.length) && <label>
            <input type="checkbox" checked={installDependencies} onChange={event => setInstallDependencies(event.target.checked)} />
            同时安装技能声明的公开 npm/PyPI 依赖，可能需要联网</label>}
          {sharePreview && <div className="wf-share-preview">
            {!sharePreview.skills.length && !sharePreview.servers.length
              ? <p>没有可恢复的 Skill 或 MCP 服务。</p> : <>
                {sharePreview.skills.map((skill, index) => <details key={skill.portableDigest ?? skill.digest}>
                  <summary>Skill {index + 1} · {skill.name} · {skill.files?.length ?? 0} 个文件
                    {skill.dependencies?.length ? ' · 需安装依赖' : ''}</summary>
                  {(skill.files ?? []).map(item => <details key={item.path}>
                    <summary>{item.path}</summary><pre>{item.text}</pre>
                  </details>)}
                </details>)}
                {sharePreview.servers.map(server => <details key={server.id}>
                  <summary>MCP · {server.name} · {server.transport}{server.setupRequired ? ' · 需补充本机配置' : ''}</summary>
                  <pre>{JSON.stringify({ url: server.url, command: server.command, args: server.args,
                    environment: Object.fromEntries(Object.entries(server.env ?? {}).map(([name, value]) => [name, value])) }, null, 2)}</pre>
                </details>)}
              </>}
          </div>}
        </div>}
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
          <>
            <textarea autoFocus aria-label="分享码或 JSON" rows={7} placeholder={nodeMode ? "粘贴 TRIONODE1:… 分享码或节点 JSON" : "粘贴 TRIO1:… 分享码或工作流 JSON"}
              value={raw} onChange={(event) => { setRaw(event.target.value); setSharePreview(undefined); setEnableSharedAccess(false); }} />
            <div className="wf-modal-actions">
              <button disabled={busy} onClick={() => file.current?.click()}><FileUp size={16} /> 选择 {extension} 文件</button>
              <button disabled={busy || !raw.trim()} onClick={() => void inspectContent()}>预览分享内容</button>
              <button className="wf-primary" disabled={busy || !raw.trim() || !sharePreview}
                onClick={() => void importContent()}>{enableSharedAccess ? '导入并恢复授权' : '导入内容'}</button>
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
