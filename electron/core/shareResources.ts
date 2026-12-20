import { createHash, randomUUID } from 'node:crypto';
import type { HubDatabase } from './db.ts';
import { describePackage, importSkillPackage, skillPackages } from './skillPackage.ts';
import type { NodeSkill, NodeSkillRef, PortableNodeBinding, WorkflowNode, WorkflowShareResources } from './workflowGraph.ts';

export function collectShareResources(db: HubDatabase, nodes: WorkflowNode[], catalog: NodeSkill[] = []): WorkflowShareResources {
  const requested = [...new Set(nodes.flatMap(node => node.config.skillRefs?.map(ref => ref.id) ?? []))];
  const local: NodeSkill[] = db.listNodeSkills().filter(skill=>requested.includes(skill.id)).map(skill=>({
    ...skill, digest:createHash('sha256').update(skill.markdown).digest('hex'), source:'markdown',
    files:[{path:'SKILL.md',text:skill.markdown}], entries:[], dependencies:[],
  }));
  const skills = [...local,...skillPackages(db),...catalog.filter(skill=>skill.source==='sop')]
    .filter(skill=>requested.includes(skill.id));
  for (const ref of nodes.flatMap(node=>node.config.skillRefs??[])) {
    if (!skills.some(skill=>skill.id===ref.id&&skill.digest===ref.digest))
      throw new Error('本机 Skill 已删除、撤销授权或改变。请在节点中重新选择。');
  }
  const configured=db.getConfig().mcpServers;
  const serverIds = new Set(nodes.flatMap(node =>
    node.config.mcpBindings?.map(rule=>rule.serverId) ??
    (node.config.allowMcpTools ? configured.filter(server=>server.enabled).map(server=>server.id) : [])));
  const servers=configured.filter(server=>serverIds.has(server.id));
  if (servers.length!==serverIds.size) throw new Error('节点的 MCP 服务已删除或未启用。');
  return {skills,servers};
}

export function applySharedResources<T extends WorkflowNode | { nodes: WorkflowNode[] }>(
  db: HubDatabase, result: T, resources: WorkflowShareResources, bindings: PortableNodeBinding[]) {
  const nodes=('nodes' in result?result.nodes:[result]) as WorkflowNode[];
  const packages=resources.skills.map(skill=>{
    const sourceDigest=skill.portableDigest??skill.digest;
    if(!/^[a-f0-9]{64}$/.test(sourceDigest)||!skill.files?.length) throw new Error('分享包中的 Skill 文件不完整。');
    const pkg=describePackage(skill.files);
    return {sourceDigest,files:pkg.files,entries:pkg.entries};
  });
  const sourceDigests=new Set(packages.map(pkg=>pkg.sourceDigest));
  if(sourceDigests.size!==packages.length) throw new Error('分享包包含重复的 Skill 版本。');
  for(const binding of bindings) {
    if(!nodes.some(node=>node.id===binding.nodeId)||!Array.isArray(binding.skillRefs)||!Array.isArray(binding.mcpBindings))
      throw new Error('分享包中的节点授权无效。');
    for(const ref of binding.skillRefs) {
      const pkg=packages.find(item=>item.sourceDigest===ref.digest);
      if(!pkg||ref.scripts?.some(file=>!pkg.entries.includes(file)))
        throw new Error('分享包授权的 Skill 脚本不在附带文件中。');
    }
  }
  const current=db.getConfig();
  const serverMap=new Map<string,string>();
  const imported: typeof current.mcpServers=[];
  for(const value of resources.servers) {
    const {setupRequired,...server}=value;
    let id=server.id;
    const same=(a: typeof server,b: typeof server)=>JSON.stringify({...a,id:''})===JSON.stringify({...b,id:''});
    const old=current.mcpServers.find(item=>item.id===id);
    if(old&&!same(old,server)) {
      id=('shared-'+id).slice(0,150);
      while(current.mcpServers.some(item=>item.id===id)||imported.some(item=>item.id===id))
        id=('shared-'+randomUUID().replaceAll('-','')).slice(0,150);
    }
    const existing=current.mcpServers.find(item=>item.id===id)??imported.find(item=>item.id===id);
    serverMap.set(server.id,id);
    if(!existing) imported.push({...server,id,enabled:server.enabled&&!setupRequired,setupRequired:!!setupRequired});
  }
  const restored=new Map<string,{id:string;digest:string}>();
  db.importResources(()=>{
    for(const pkg of packages) {
      const skill=importSkillPackage(db,pkg.files);
      restored.set(pkg.sourceDigest,{id:skill.id,digest:skill.digest});
    }
    if(imported.length) db.saveConfig({mcpServers:[...current.mcpServers,...imported]});
  });
  const byNode=new Map(bindings.map(binding=>[binding.nodeId,binding]));
  for(const node of nodes) {
    const binding=byNode.get(node.id);
    if(!binding) continue;
    if(!Array.isArray(binding.skillRefs)||!Array.isArray(binding.mcpBindings)) throw new Error('分享包中的节点绑定无效。');
    node.config.skillRefs=binding.skillRefs.map((ref:Pick<NodeSkillRef,'digest'|'scripts'>)=>{
      const skill=restored.get(ref.digest);
      if(!skill) throw new Error('Skill 资源映射缺失。');
      return {...skill,scripts:ref.scripts};
    });
    const mcpBindings=binding.mcpBindings.map(rule=>({...rule,serverId:serverMap.get(rule.serverId)}));
    if(mcpBindings.some(rule=>!rule.serverId)) throw new Error('MCP 服务映射缺失。');
    if(mcpBindings.length) node.config.mcpBindings=mcpBindings as typeof node.config.mcpBindings;
    else { delete node.config.mcpBindings; node.config.allowMcpTools=false; }
    delete node.config.rebindSkills;
    delete node.config.rebindMcp;
  }
  return result;
}
