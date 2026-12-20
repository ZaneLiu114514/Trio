import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, BookOpen, ChevronDown, FileUp, FolderPlus, Plug, RefreshCw, Trash2, X } from 'lucide-react';
import type { NodeMcpBinding, NodeSkill, NodeSkillRef, WorkflowNodeConfig } from '../../electron/core/workflowGraph';
import type { McpToolInfo } from '../types/ipc';

type Props = { config: WorkflowNodeConfig; repoPath: string; change: (patch: Partial<WorkflowNodeConfig>) => void };
type Catalog = Awaited<ReturnType<typeof window.aiHub.nodeCatalog>>;
type Server = Catalog['servers'][number];

function scopeLabel(config: WorkflowNodeConfig) {
  if (!(config.allowMcpTools ?? config.mcpBindings)) return '关闭';
  if (!config.mcpBindings) return '全局已启用服务';
  const all = config.mcpBindings.filter(rule => !rule.tools).length;
  const count = config.mcpBindings.reduce((sum, rule) => sum + (rule.tools?.length ?? 0), 0);
  if (config.mcpBindings.some(rule => rule.tools?.length === 0)) return '待选择工具';
  return [all && (all + ' 个服务全部工具'), count && (count + ' 个工具')].filter(Boolean).join(' + ') || '待选择';
}

export function nodeAccessLabel(c: WorkflowNodeConfig) {
  if (c.enableFinalAudit === false) return '';
  return [c.skillRefs?.length && (c.skillRefs.length + ' 个 Skill'), (c.allowMcpTools ?? c.mcpBindings) && ('MCP · ' + scopeLabel(c)),
    (c.rebindMcp || c.rebindSkills) && '需重新绑定'].filter(Boolean).join('  /  ');
}

function ServerTools({ server, binding, update }: {
  server: Server;
  binding?: NodeMcpBinding;
  update: (next?: NodeMcpBinding) => void;
}) {
  const [tools, setTools] = useState<McpToolInfo[]>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState('');
  const selected = binding?.tools ?? [];
  const serverId = server.id;
  const whole = !!binding && !binding.tools;
  const read = async () => {
    setLoading(true);
    setFailed(false);
    try {
      const response = await window.aiHub.listMcpTools(serverId);
      const status = response.statuses.find(item => item.serverId === serverId);
      if (!status?.connected) throw new Error();
      setTools(status.tools);
    } catch { setFailed(true); }
    finally { setLoading(false); }
  };
  const options = [...new Set([...selected, ...(tools ?? []).map(tool => tool.toolName)])];
  const disabled = !server.enabled || serverId.includes('__');
  return <div className="wf-access-item" data-node-mcp-item={serverId}>
    <div className="wf-access-line">
      <label className="wf-access-name"><input type="checkbox" data-node-mcp-server={serverId}
        checked={!!binding} disabled={disabled && !binding}
        onChange={e => update(e.target.checked ? { serverId, tools: [] } : undefined)} />
        <span>{server.name}</span></label>
      {disabled && <span className="wf-access-warn">不可用</span>}
      {binding && !disabled && <select aria-label={server.name + ' 的工具范围'} data-node-tool-scope
        value={whole ? 'all' : 'pick'} onChange={e => update(e.target.value === 'all' ? { serverId } : { serverId, tools: [] })}>
        <option value="pick">指定工具</option><option value="all">全部工具</option>
      </select>}
    </div>
    {binding && !disabled && (whole
      ? <p>包含该服务以后新增的工具。</p>
      : <>
        <div className="wf-access-line">
          <button type="button" className="wf-access-action" data-node-probe onClick={() => void read()} disabled={loading}>
            <RefreshCw size={12} className={loading ? 'wf-spin' : ''} />{loading ? '读取中' : tools ? '刷新工具' : '读取工具'}</button>
          <span className={selected.length ? 'wf-access-count' : 'wf-access-warn'}>{selected.length ? '已选 ' + selected.length : '至少选择一个工具'}</span>
        </div>
        {failed && <p role="alert" className="wf-access-warn">无法连接，请在设置中检查此服务。</p>}
        {tools && !tools.length && <p>此服务没有返回工具。</p>}
        {options.length > 6 && <input type="search" value={query} aria-label="查找工具" placeholder="查找工具"
          onChange={e => setQuery(e.target.value)} />}
        <div className="wf-access-list">{options.filter(name => options.length <= 6 || name.toLowerCase().includes(query.toLowerCase())).map(name => {
          const tool = tools?.find(item => item.toolName === name);
          return <label key={name} className="wf-access-name" title={tool?.description}>
            <input type="checkbox" checked={selected.includes(name)} data-node-mcp-tool={name}
              onChange={e => update({ serverId, tools: e.target.checked ? [...selected, name] : selected.filter(item => item !== name) })} />
            <span>{name}{tools && !tool && <span className="wf-access-warn"> · 已失效</span>}</span>
          </label>;
        })}</div>
      </>)}
  </div>;
}

function SkillTrial({ skill }: { skill: NodeSkill }) {
  const [script, setScript] = useState(skill.entries![0]);
  const [args, setArgs] = useState('[]');
  const [input, setInput] = useState('');
  const [output, setOutput] = useState('');
  const [busy, setBusy] = useState(false);
  async function run() {
    setBusy(true);
    setOutput('');
    try {
      let parsed;
      try { parsed = JSON.parse(args); } catch { throw new Error('请填写 JSON 字符串数组。'); }
      if (!Array.isArray(parsed) || parsed.some(item => typeof item !== 'string')) throw new Error('请填写字符串数组。');
      setOutput(await window.aiHub.tryNodeScript(skill.id, skill.digest, script, parsed, input) ?? '');
    } catch (error) { setOutput(String(error).split('Error: ').pop() || '脚本运行失败'); }
    finally { setBusy(false); }
  }
  return <details className="wf-access-trial"><summary>本机试运行</summary>
    <p>试运行不调用模型，也不会改变模型的脚本权限。</p>
    <select value={script} onChange={e => setScript(e.target.value)} disabled={busy} aria-label="试运行脚本">
      {skill.entries!.map(name => <option key={name}>{name}</option>)}
    </select>
    <label>参数（JSON 字符串数组）<textarea disabled={busy} value={args} rows={1} onChange={e => setArgs(e.target.value)} /></label>
    <label>标准输入<textarea disabled={busy} value={input} rows={2} onChange={e => setInput(e.target.value)} /></label>
    <button type="button" className="wf-access-action" disabled={busy} onClick={() => void run()}>
      {busy ? '运行中…' : '试运行脚本'}
    </button>
    {output && <pre role="status">{output}</pre>}
  </details>;
}

export function NodeAccessPanel({ config: c, repoPath, change }: Props) {
  const [catalog, setCatalog] = useState<Catalog>();
  const [query, setQuery] = useState('');
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const file = useRef<HTMLInputElement>(null);
  const mounted = useRef(false);
  const latest = useRef({ config: c, change });
  latest.current = { config: c, change };
  const refs = c.skillRefs ?? [];
  const mode = c.mcpBindings ? 'pick' : c.allowMcpTools ? 'all' : 'off';
  const rules = c.mcpBindings ?? [];
  const entries = catalog?.skills ?? [];
  const servers = catalog?.servers ?? [];
  const byRef = (ref: NodeSkillRef) => entries.find(item => item.id === ref.id && item.digest === ref.digest);
  const available = entries.filter(item => !refs.some(ref => ref.id === item.id && ref.digest === item.digest));
  const stale = catalog && refs.some(ref => !byRef(ref));
  const missing = catalog ? rules.filter(rule => !servers.some(s => s.id === rule.serverId)) : [];
  const updateRefs = (skillRefs: NodeSkillRef[]) => latest.current.change({ skillRefs, rebindSkills: undefined });
  const toggle = (skill: NodeSkill, checked: boolean) => {
    const current = latest.current.config.skillRefs ?? [];
    const next = current.filter(ref => ref.id !== skill.id);
    if (checked) next.push({ id: skill.id, digest: skill.digest });
    updateRefs(next);
  };
  const toggleScript = (ref: NodeSkillRef, file: string, checked: boolean) => {
    const next = (latest.current.config.skillRefs ?? []).map(item => item.id !== ref.id ? item : {
      ...item, scripts: checked ? [...new Set([...(item.scripts ?? []), file])] : (item.scripts ?? []).filter(p => p !== file),
    });
    updateRefs(next);
  };
  const swap = (index: number, offset: number) => {
    const next = refs.slice();
    [next[index], next[index + offset]] = [next[index + offset], next[index]];
    updateRefs(next);
  };
  const updateRule = (id: string, rule?: NodeMcpBinding) => {
    const next = rules.filter(item => item.serverId !== id);
    if (rule) next.push(rule);
    change({ mcpBindings: next, rebindMcp: undefined });
  };
  useEffect(() => {
    mounted.current = true;
    let active = true;
    void window.aiHub.nodeCatalog(repoPath).then(next => { if (active) setCatalog(next); })
      .catch(() => { if (active) setProblem('无法读取本机技能库，请重新打开节点。'); });
    return () => { active = false; mounted.current = false; };
  }, [repoPath]);

  async function saveSkill() {
    setProblem('');
    setBusy(true);
    try {
      const skill = await window.aiHub.importNodeSkill(draft);
      if (!mounted.current) return;
      setCatalog(prev => prev && { ...prev, skills: [skill, ...prev.skills.filter(item => item.id !== skill.id)] });
      toggle(skill, true);
      setEditing(false);
      setDraft('');
      setQuery('');
    } catch (error) { setProblem(String(error).split('Error: ').pop() || '导入失败'); }
    finally { setBusy(false); }
  }
  async function importDirectory() {
    setProblem('');
    setBusy(true);
    try {
      const skill = await window.aiHub.importNodeSkillDirectory();
      if (!mounted.current || !skill) return;
      setCatalog(prev => prev && { ...prev, skills: [skill, ...prev.skills.filter(item => item.id !== skill.id)] });
      toggle(skill, true);
    } catch (error) { setProblem(String(error).split('Error: ').pop() || '导入失败'); }
    finally { setBusy(false); }
  }
  async function install(skill: NodeSkill) {
    if (!window.confirm('安装「' + skill.name + '」声明的 Python 或 Node 依赖。安装过程可能访问包源。')) return;
    setBusy(true);
    setProblem('');
    try {
      await window.aiHub.installNodeSkill(skill.id, skill.digest);
      const fresh = await window.aiHub.nodeCatalog(repoPath);
      if (mounted.current) setCatalog(fresh);
    } catch (error) { if (mounted.current) setProblem(String(error).split('Error: ').pop() || '安装失败'); }
    finally { setBusy(false); }
  }
  function dependencies(skill: NodeSkill) {
    if (!skill.dependencies?.length) return null;
    return <div className="wf-access-line wf-access-deps">
      <span className={skill.installed ? 'wf-access-count' : 'wf-access-warn'}>
        {skill.installed ? '依赖已安装' : skill.dependencies.join('、')}</span>
      {!skill.installed && <button type="button" className="wf-access-action" data-skill-install disabled={busy}
        onClick={() => void install(skill)}>{busy ? '处理中…' : '安装技能依赖'}</button>}
    </div>;
  }
  async function removeSkill(skill: NodeSkill) {
    if (!window.confirm('从本机删除「' + skill.name + '」？其他绑定它的节点也会失效。')) return;
    setBusy(true);
    try {
      await window.aiHub.deleteNodeSkill(skill.id);
      if (!mounted.current) return;
      setCatalog(prev => prev && { ...prev, skills: prev.skills.filter(item => item.id !== skill.id) });
      toggle(skill, false);
    } catch { setProblem('删除失败，请稍后再试。'); }
    finally { setBusy(false); }
  }

  return <section className="wf-access" data-node-access>
    <h3>Skill 与 MCP</h3>
    {problem && <p role="alert" className="wf-access-warn">{problem}</p>}
    {c.rebindSkills && <div className="wf-access-warn">分享未携带 Skill，请重新绑定。
      <button type="button" onClick={() => updateRefs([])}>无需绑定</button></div>}
    <details className="wf-access-box" data-node-skills>
      <summary><BookOpen size={14} />节点技能<span className={stale ? 'wf-access-warn' : 'wf-access-count'}>
        {stale ? '存在失效绑定' : refs.length ? '已选 ' + refs.length : '未绑定'}</span><ChevronDown size={14} /></summary>
      <div className="wf-access-content">
        <p>按顺序发送给本节点的模型。请先审阅正文，移除敏感信息。演练时不发送。</p>
        {refs.map((ref, i) => <div key={ref.id} className="wf-access-line wf-access-picked">
          {byRef(ref) ? <details><summary title="查看技能正文">{i + 1}. {byRef(ref)?.name}</summary>
            <pre>{byRef(ref)?.markdown}</pre>
            {byRef(ref)?.files?.filter(file => file.path !== 'SKILL.md').map(file =>
              <details key={file.path}><summary>{file.path}</summary><pre>{file.text}</pre></details>)}
          </details>
            : <span className="wf-access-warn">{catalog ? '已失效，请重新选择' : '读取中…'}</span>}
          <button type="button" title="上移" disabled={!i} onClick={() => swap(i, -1)}><ArrowUp size={13} /></button>
          <button type="button" title="下移" disabled={i === refs.length - 1} onClick={() => swap(i, 1)}><ArrowDown size={13} /></button>
          <button type="button" title="解除绑定" onClick={() => updateRefs(refs.filter(item => item.id !== ref.id))}><X size={14} /></button>
          {byRef(ref) && dependencies(byRef(ref)!)}
          {byRef(ref)?.entries?.length ? <div className="wf-access-scripts">
            <strong>允许本节点的模型运行</strong>
            {byRef(ref)?.entries?.map(file => <label key={file} className="wf-access-name">
              <input type="checkbox" checked={!!ref.scripts?.includes(file)} data-skill-script={file} disabled={!byRef(ref)?.installed && !ref.scripts?.includes(file)}
                onChange={event => toggleScript(ref, file, event.target.checked)} />
              <span>{file}</span>
            </label>)}
            {!byRef(ref)?.installed && <span className="wf-access-warn">安装依赖后可启用</span>}
            <p>脚本会以当前用户权限运行，并可能访问网络、文件及本机账户数据。</p>
            {byRef(ref)?.installed && <SkillTrial skill={byRef(ref)!} />}
          </div> : null}
        </div>)}
        {available.length > 4 && <input type="search" placeholder="搜索技能与 SOP" aria-label="搜索技能与 SOP" value={query}
          onChange={e => setQuery(e.target.value)} />}
        <div className="wf-access-list">{available.filter(item => available.length <= 4 || item.name.toLowerCase().includes(query.toLowerCase())).map(skill => {
          return <div key={skill.id} className="wf-access-item">
            <div className="wf-access-line">
              <label className="wf-access-name"><input type="checkbox" data-node-skill={skill.id} checked={false}
                disabled={refs.length >= 16} onChange={() => toggle(skill, true)} />
                <span>{skill.name}</span></label>
              {skill.source === 'sop' ? <span className="wf-access-count">SOP</span>
                : <button type="button" title="从本机删除" disabled={busy} onClick={() => void removeSkill(skill)}><Trash2 size={13} /></button>}
            </div>
            <details><summary>预览技能和附带文件</summary><pre>{skill.markdown + (skill.files?.filter(file => file.path !== 'SKILL.md')
              .map(file => '\n\n--- ' + file.path + ' ---\n' + file.text).join('') ?? '')}</pre></details>
            {dependencies(skill)}
          </div>;
        })}</div>
        {catalog && !entries.length && <p>可导入 Markdown，也可使用已授权的本项目 SOP。</p>}
        <div className="wf-access-line">
          <button type="button" data-node-import-skill className="wf-access-action" onClick={() => setEditing(!editing)}>
            <FileUp size={13} />{editing ? '收起导入' : '导入 Markdown'}</button>
          <button type="button" className="wf-access-action" data-node-import-skill-directory disabled={!catalog || busy || refs.length >= 16}
            onClick={() => void importDirectory()}><FolderPlus size={13} />导入技能目录</button>
        </div>
        {editing && <div className="wf-access-import">
          <input hidden type="file" ref={file} accept=".md,.markdown,text/markdown" onChange={async e => {
            const selected = e.target.files?.[0];
            e.target.value = '';
            if (!selected) return;
            if (selected.size > 128000) { setProblem('文件太大，请选择 32,000 字符以内的 Markdown。'); return; }
            try { setDraft(await selected.text()); setProblem(''); } catch { setProblem('无法读取所选文件。'); }
          }} />
          <button type="button" className="wf-access-action" onClick={() => file.current?.click()}>选择本地文件</button>
          <textarea data-node-skill-text rows={5} value={draft} placeholder="粘贴 Markdown 正文，或选择文件后在此审阅" aria-label="技能正文"
            onChange={e => setDraft(e.target.value)} />
          <div className="wf-access-line">
            <span>{draft.length.toLocaleString()} / 32,000</span>
            <button type="button" data-node-bind-skill className="wf-access-action" onClick={() => void saveSkill()}
              disabled={!catalog || busy || !draft.trim() || draft.length > 32000 || refs.length >= 16}>保存到本机并绑定</button>
          </div>
        </div>}
      </div>
    </details>
    {c.rebindMcp && <div className="wf-access-warn">分享未携带 MCP 授权，请重新选择。
      <button type="button" onClick={() => change({ rebindMcp: undefined })}>保持关闭</button></div>}
    <details className="wf-access-box" data-node-mcp>
      <summary><Plug size={14} />MCP 工具<span className="wf-access-count">{scopeLabel(c)}</span><ChevronDown size={14} /></summary>
      <div className="wf-access-content">
        <select aria-label="本节点 MCP 范围" data-node-mcp-mode value={mode} onChange={e => change({
          allowMcpTools: e.target.value === 'all' ? true : undefined,
          mcpBindings: e.target.value === 'pick' ? [] : undefined, rebindMcp: undefined,
        })}>
          <option value="off">关闭 Trio MCP</option>
          <option value="pick">指定服务和工具</option>
          <option value="all">全部已启用服务 · 兼容旧版</option>
        </select>
        {mode === 'pick' ? <>
          <p>按通道优先级使用 CLI、SDK 或 API。CLI 和 SDK 通过 Trio 转发工具请求，可能增加模型调用次数。客户端自带工具另行管理。</p>
          {missing.map(rule => <div key={rule.serverId} className="wf-access-line wf-access-warn">
            服务已移除<button type="button" onClick={() => updateRule(rule.serverId)}>移除绑定</button>
          </div>)}
          {servers.map(server => <ServerTools key={server.id} server={server}
            binding={rules.find(rule => rule.serverId === server.id)} update={rule => updateRule(server.id, rule)} />)}
          {!servers.length && <p>先在「设置 → MCP 扩展」添加并启用服务，再回到这里选择。</p>}
        </> : <p>{mode === 'off' ? '不向模型提供 Trio 管理的 MCP 工具。' : '本节点可使用所有全局服务，包括以后新增的工具。分享导入的服务需单独指定。'}CLI 自带的工具由各自的客户端管理。</p>}
      </div>
    </details>
  </section>;
}
