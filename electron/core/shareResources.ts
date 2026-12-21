import { createHash, randomUUID } from 'node:crypto';
import type { HubDatabase } from './db.ts';
import { describePackage, importSkillPackage } from './skillPackage.ts';
import { importNodeSkill, nodeSkillCatalog } from './nodeAccess.ts';
import type { McpServerConfig } from './types.ts';
import { normalizeWorkflowNode, type NodeSkill, type PortableNodeBinding, type WorkflowNode,
  type WorkflowShareResources } from './workflowGraph.ts';

export function collectShareResources(db: HubDatabase, nodes: WorkflowNode[], catalog?: NodeSkill[]): WorkflowShareResources {
  const available = catalog ?? nodeSkillCatalog(db, db.getConfig().lastRepoPath);
  const skills = new Map<string, NodeSkill>();
  const configured = db.getConfig().mcpServers;
  const ids = new Set<string>();
  for (const input of nodes) {
    const { config } = normalizeWorkflowNode(input);
    for (const ref of config.skillRefs ?? []) {
      const skill = available.find(item => item.id === ref.id && item.digest === ref.digest);
      if (!skill) throw new Error('本机 Skill 已删除、撤销授权或改变。请在节点中重新选择。');
      skills.set(skill.digest, skill);
    }
    if (config.mcpBindings) config.mcpBindings.forEach(rule => ids.add(rule.serverId));
    else if (config.allowMcpTools) configured.filter(server => server.enabled && !server.nodeOnly).forEach(server => ids.add(server.id));
  }
  const servers = configured.filter(server => ids.has(server.id));
  if (servers.length !== ids.size) throw new Error('节点的 MCP 服务已删除或标识重复。');
  return { skills: [...skills.values()], servers };
}

export function verifyShareResources(resources: WorkflowShareResources) {
  return resources.skills.map(skill => {
    const pkg = describePackage(skill.files);
    // Plain Markdown / approved SOP snapshots use the normalized text as their original version.
    const textOnly = pkg.files.length === 1 && createHash('sha256').update(pkg.markdown).digest('hex') === skill.digest;
    if (!textOnly && pkg.digest !== skill.digest) throw new Error('分享包中的 Skill 文件与版本摘要不符。');
    return { pkg, textOnly, digest: skill.digest };
  });
}

function sameServer(a: McpServerConfig, b: McpServerConfig) {
  if (a.transport !== b.transport || a.enabled !== b.enabled || a.setupRequired || b.setupRequired ||
      a.name !== b.name || Object.keys(a.env ?? {}).length || Object.keys(b.env ?? {}).length) return false;
  return a.transport === 'http' ? a.url === b.url :
    a.command === b.command && JSON.stringify(a.args ?? []) === JSON.stringify(b.args ?? []);
}

export function applySharedResources<T extends WorkflowNode | { nodes: WorkflowNode[] }>(
  db: HubDatabase, result: T, resources: WorkflowShareResources, bindings: PortableNodeBinding[]) {
  const verified = verifyShareResources(resources);
  const nodes: WorkflowNode[] = 'nodes' in result ? result.nodes : [result as WorkflowNode];
  const current = db.getConfig().mcpServers;
  const imported: McpServerConfig[] = [];
  const serverMap = new Map<string, string>();
  const assigned = new Set<string>();
  for (const item of resources.servers) {
    if (serverMap.has(item.id)) throw new Error('分享包中的 MCP 服务标识重复。');
    const server = { ...item, enabled: item.enabled && !item.setupRequired };
    // A redacted endpoint is not an identity. Even complete bindings must map one-to-one.
    const existing = current.find(s => !assigned.has(s.id) && s.id === item.id && sameServer(s, server))
      ?? current.find(s => !assigned.has(s.id) && sameServer(s, server));
    let id = existing?.id ?? item.id;
    if (!existing) {
      if ([...current, ...imported].some(s => s.id === id)) id = 'shared-' + randomUUID();
      imported.push({ ...server, id, nodeOnly: true });
    }
    serverMap.set(item.id, id);
    assigned.add(id);
  }

  const replacements = db.importResources(() => {
    const restored = new Map(verified.map(({ pkg, textOnly, digest }) => {
      const local = textOnly ? importNodeSkill(db, pkg.markdown) : importSkillPackage(db, pkg.files);
      return [digest, local];
    }));
    const changes = bindings.map(binding => {
      const node = nodes.find(candidate => candidate.id === binding.nodeId);
      if (!node) throw new Error('分享包中找不到对应的节点。');
      const config = { ...node.config };
      const seen = new Set<string>();
      config.skillRefs = binding.skillRefs.map(ref => {
        const skill = restored.get(ref.digest);
        if (!skill || ref.scripts?.some(file => !skill.entries?.includes(file)))
          throw new Error('分享包授权的 Skill 脚本不在附带文件中。');
        if (seen.has(skill.id)) throw new Error('分享包在同一节点重复绑定相同 Skill。');
        seen.add(skill.id);
        return { id: skill.id, digest: skill.digest, scripts: ref.scripts };
      });
      delete config.allowMcpTools;
      if (binding.mcpBindings.length) {
        config.mcpBindings = binding.mcpBindings.map(rule => {
          const serverId = serverMap.get(rule.serverId);
          if (!serverId) throw new Error('MCP 服务映射缺失。');
          return { ...rule, serverId };
        });
        delete config.rebindMcp;
      }
      if (config.skillRefs.length) delete config.rebindSkills;
      return { node, config: normalizeWorkflowNode({ ...node, config }).config };
    });
    if (imported.length) db.saveConfig({ mcpServers: [...current, ...imported] });
    return changes;
  });
  for (const { node, config } of replacements) node.config = config;
  return result;
}
