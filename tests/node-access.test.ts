import assert from 'node:assert/strict';
import childProcess, { type SpawnOptionsWithoutStdio } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { HubDatabase } from '../electron/core/db.ts';
import { createDefaultRoleBindings, DEFAULT_AUTOMATION_SWITCHES } from '../electron/core/defaults.ts';
import { invokeRoleAgent, type RoleTurnOptions } from '../electron/core/drivers/index.ts';
import { GitWorktreeManager } from '../electron/core/gitWorktree.ts';
import { activeModelNodes } from '../electron/core/graphEngine.ts';
import { installSkill, nodeScriptTools, runSkill, removeSkillPackage } from '../electron/core/skillRuntime.ts';
import { applySharedResources, collectShareResources } from '../electron/core/shareResources.ts';
import { importSkillPackage, readSkillDirectory, validateFiles } from '../electron/core/skillPackage.ts';
import { mcpManager, probeMcpTools } from '../electron/core/mcpManager.ts';
import { checkNodeAccess, importNodeSkill, nodeSkillCatalog, nodeSkillPrompt } from '../electron/core/nodeAccess.ts';
import { ControlPlaneOrchestrator } from '../electron/core/orchestrator.ts';
import { matchWorkflowSop, parseSkillMarkdownToSop, sopProjectKey } from '../electron/core/sopEngine.ts';
import type { ApiProtocol, McpServerConfig, ModelRoute } from '../electron/core/types.ts';
import { exportShareableNode, exportShareableWorkflow, importShareableNode, importShareableWorkflow,
  makeWorkflowNode, normalizeWorkflowNode, type NodeSkillRef, type WorkflowGraph } from '../electron/core/workflowGraph.ts';

function local(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'trio-access-'));
  const file = path.join(dir, 'db.sqlite');
  const db = new HubDatabase(file);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  return { dir, file, db };
}

const ref = ({ id, digest, scripts }: NodeSkillRef) => scripts ? ({ id, digest, scripts }) : ({ id, digest });
const skillA = '---\nname: test-review\ndescription: fixture\n---\n## Guide\nUse the FIRST_PRIVATE_MARKER.';
const skillB = '# Second guide\nUse the SECOND_PRIVATE_MARKER.';
const rules = [{ serverId: 'catalog', tools: ['lookup'] }];
function graphWith(refs: NodeSkillRef[]): WorkflowGraph {
  return { id: 'node-access', name: 'scope', nodes: [
    makeWorkflowNode('task_input', 'start'),
    makeWorkflowNode('custom_agent', 'advisor', 0, 0, 'specialist', {
      customPrompt: 'specific-role', promptMode: 'override', userPromptTemplate: 'review {{task}}',
      channel: 'model', modelSpecId: 'neon', skillRefs: refs.map(ref), allowMcpTools: true, mcpBindings: rules,
    }),
    makeWorkflowNode('custom_agent', 'next', 0, 0, 'next', { modelSpecId: 'neon', channel: 'model' }),
    makeWorkflowNode('coder', 'worker', 0, 0, 'worker', { channel: 'dry_run_sim' }),
    makeWorkflowNode('delivery_output', 'end', 0, 0, 'end', { enableFinalAudit: false }),
  ], edges: [
    ['start', 'advisor', 'task'], ['advisor', 'next', 'task'], ['next', 'worker', 'directive'], ['worker', 'end', 'workspace'],
  ].map(([source, target, port], i) => ({ id: 'e' + i, source, target, sourcePort: port, targetPort: port })) };
}

test('local library and workflow survive reopening, both sharing formats require local rebinding', t => {
  const { db, file } = local(t);
  const a = importNodeSkill(db, skillA);
  assert.equal(a.name, 'test-review');
  assert.deepEqual(importNodeSkill(db, skillA.replaceAll('\n', '\r\n')), a);
  assert.throws(() => importNodeSkill(db, '---\nname: empty\n---'), /正文/);
  assert.throws(() => importNodeSkill(db, 'token=not-real-example'), /凭据/);
  assert.throws(() => importNodeSkill(db, 'a'.repeat(32001)), /字符/);
  const graph = graphWith([a, importNodeSkill(db, skillB)]);
  const node = graph.nodes[1];
  db.saveConfig({ savedCustomNodes: [node], activeWorkflowGraph: graph, savedWorkflowGraphs: [graph] });
  const reopened = new HubDatabase(file);
  try {
    const config = reopened.getConfig();
    for (const stored of [config.savedCustomNodes?.[0], config.savedWorkflowGraphs?.[0].nodes[1], config.activeWorkflowGraph?.nodes[1]]) {
      assert.deepEqual(stored?.config.skillRefs, node.config.skillRefs);
      assert.deepEqual(stored?.config.mcpBindings, rules);
      assert.equal(stored?.config.allowMcpTools, undefined, 'v1.5 must not see a global MCP grant');
    }
    assert.ok(nodeSkillCatalog(reopened, '').some(item => item.markdown === skillA));
  } finally { reopened.close(); }
  assert.doesNotMatch(JSON.stringify(graph), /PRIVATE_MARKER/);
  const standalone = exportShareableNode(node);
  const bundle = exportShareableWorkflow(graph);
  for (const json of [standalone.json, bundle.json]) {
    assert.doesNotMatch(json, /PRIVATE_MARKER|md-[0-9a-f-]{36}|lookup|catalog|skillRefs|mcpBindings|allowMcpTools/);
    assert.ok(!json.includes(a.digest));
  }
  for (const input of [standalone.json, standalone.shareCode, JSON.stringify({ format: 'trio.node.v1', node })]) {
    const restored = importShareableNode(input);
    assert.equal(restored.node.config.allowMcpTools, undefined);
    assert.equal(restored.node.config.skillRefs, undefined);
    assert.match(restored.warnings.join(''), /Skill.*MCP/);
  }
  for (const input of [bundle.json, bundle.shareCode, JSON.stringify({ format: 'trio.workflow.v1', graph })]) {
    const imported = importShareableWorkflow(input);
    assert.equal(imported.graph.nodes[1].config.mcpBindings, undefined);
    assert.equal(imported.graph.nodes[1].config.rebindSkills, true);
    assert.equal(imported.graph.nodes[1].config.rebindMcp, true);
  }
  assert.equal(node.config.allowMcpTools, true);
  const legacy = { ...node, config: { allowMcpTools: true } };
  assert.equal(normalizeWorkflowNode(legacy).config.allowMcpTools, true);
  assert.equal(normalizeWorkflowNode({ ...node, config: { allowMcpTools: false, mcpBindings: rules } }).config.mcpBindings, undefined);
  assert.equal(normalizeWorkflowNode(legacy).config.mcpBindings, undefined);
  assert.equal(importShareableNode(JSON.stringify({ format: 'trio.node.v1', node: legacy })).node.config.allowMcpTools, undefined);
  for (const mcpBindings of [null, 'catalog', [{ serverId: 'a__b' }], [...rules, ...rules], [{serverId: 'x', tools: null}]]) {
    assert.throws(() => normalizeWorkflowNode({ ...node, config: { allowMcpTools: true, mcpBindings } }), /MCP/);
  }
});

test('portable skill directories roundtrip with explicit script authority, run in isolation and reject unsafe files', async t => {
  const { db, dir }=local(t);
  const skill=importSkillPackage(db,[
    {path:'SKILL.md',text:'# Safe fixture\nRead reference notes before working.'},
    {path:'references/notes.md',text:'Fixture reference.'},
    {path:'scripts/verify.mjs',text:"import fs from 'node:fs'; console.log(process.argv.slice(2).join('|')+':'+fs.readFileSync(0,'utf8'));"},
  ]);
  assert.ok(skill.id.startsWith('pkg-'));
  assert.deepEqual(skill.entries,['scripts/verify.mjs']);
  assert.equal(skill.installed,true);
  assert.throws(()=>validateFiles([
    {path:'SKILL.md',text:'# Skill'}, {path:'scripts/../../outside.js',text:'unsafe'},
  ]),/无效/);
  assert.throws(()=>validateFiles([
    {path:'SKILL.md',text:'# Skill\npassword: plaintext-fixture-secret'},
  ]),/凭据/);
  const ref={id:skill.id,digest:skill.digest,scripts:['scripts/verify.mjs']};
  const tools=nodeScriptTools(db,[ref]);
  const output=await tools[0].run({args:['ok'],stdin:'from stdin'});
  assert.equal(output.result,'ok:from stdin');
  assert.equal((await nodeScriptTools(db,[{...ref,scripts:[]}])).length,0);
  const dependencySkill=importSkillPackage(db,[
    {path:'SKILL.md',text:'# Skill with dependencies'},
    {path:'scripts/verify.mjs',text:"console.log('dependency-ready');"},
    {path:'package.json',text:'{"dependencies":{"unused":"1.0.0"}}'},
  ]);
  const sharedGraph=graphWith([{id:dependencySkill.id,digest:dependencySkill.digest,scripts:dependencySkill.entries}]);
  sharedGraph.nodes[1].config.mcpBindings=[{serverId:'catalog',tools:['lookup']}];
  const server:McpServerConfig={id:'catalog',name:'fixture',enabled:true,transport:'http',
    url:'http://127.0.0.1:8787/mcp?token=private-fixture',env:{API_TOKEN:'private-fixture'}};
  const portable=exportShareableWorkflow(sharedGraph,{includeResources:true},['private-fixture'],
    {skills:[dependencySkill],servers:[server]});
  assert.doesNotMatch(portable.json,/private-fixture|token=|API_TOKEN/);
  const decoded=importShareableWorkflow(portable.shareCode);
  assert.ok(decoded.resources && decoded.bindings);
  assert.equal(decoded.resources!.servers[0].setupRequired,true);
  assert.equal(decoded.resources!.servers[0].url,'http://127.0.0.1:8787/mcp');
  assert.equal(decoded.bindings!.length,1,JSON.stringify(decoded.bindings));
  assert.equal(decoded.bindings![0].skillRefs.length,1,JSON.stringify(decoded.bindings));
  assert.equal(decoded.bindings![0].skillRefs[0].scripts?.[0],'scripts/verify.mjs',JSON.stringify(decoded.bindings));
  const destination=local(t);
  applySharedResources(destination.db,decoded.graph,decoded.resources!,decoded.bindings!);
  const node=decoded.graph.nodes.find(item=>item.id===decoded.bindings![0].nodeId)!;
  assert.ok(node.config.skillRefs![0].id.startsWith('pkg-'));
  assert.deepEqual(node.config.skillRefs![0].scripts,['scripts/verify.mjs']);
  assert.equal(node.config.mcpBindings![0].serverId,'catalog');
  assert.equal(destination.db.getConfig().mcpServers.find(item=>item.id==='catalog')?.enabled,false);
  assert.equal(destination.db.getConfig().mcpServers.find(item=>item.id==='catalog')?.setupRequired,true);
  assert.throws(()=>nodeScriptTools(destination.db,node.config.skillRefs!),/未安装|依赖/);
});

test('分享码和分享包分别恢复地址脱敏后同名的 MCP 服务，不复用本机待配置项', t => {
  const graph = graphWith([]);
  const servers: McpServerConfig[] = ['a', 'b'].map(id => ({
    id, name: 'Workspace', enabled: true, transport: 'http', url: 'https://docs.example.org/mcp?workspace=' + id,
  }));
  graph.nodes[1].config.mcpBindings = servers.map(s => ({ serverId: s.id }));
  graph.nodes[2].config.mcpBindings = [{ serverId: 'b' }];
  const share = exportShareableWorkflow(graph, { includeResources: true }, [], { skills: [], servers });
  for (const text of [share.shareCode, share.json]) {
    const { db } = local(t);
    const decoded = importShareableWorkflow(text);
    const original = { ...decoded.resources!.servers[0], enabled: false };
    db.saveConfig({ mcpServers: [original] });
    const restored = applySharedResources(db, decoded.graph, decoded.resources!, decoded.bindings!);
    const ids = restored.nodes[1].config.mcpBindings!.map(rule => rule.serverId);
    assert.equal(new Set(ids).size, 2);
    assert.ok(!ids.includes(original.id));
    assert.equal(restored.nodes[2].config.mcpBindings![0].serverId, ids[1]);
    const saved = db.getConfig().mcpServers;
    assert.equal(saved.length, 3);
    assert.ok(saved.every(s => s.setupRequired && !s.enabled && !s.url?.includes('?')));
  }
});

test('bound SOP reference is project-specific and pinned to approved steps, never includes traces', t => {
  const { db, dir } = local(t);
  const sop = { ...parseSkillMarkdownToSop('---\nname: inspect\n---\n## 标准步骤\n1. 核对: 标记内容'),
    authorizedForDeepseek: true, projectKey: sopProjectKey(dir) };
  db.upsertSopPlaybook(sop);
  const original = nodeSkillCatalog(db, dir)[0];
  assert.equal(original.source, 'sop');
  assert.match(nodeSkillPrompt(db, dir, [ref(original)]), /标记内容/);
  assert.deepEqual(nodeSkillCatalog(db, path.join(dir,'other')), []);
  assert.throws(() => nodeSkillPrompt(db, path.join(dir,'other'), [ref(original)]), /其他项目/);
  for (const patch of [{authorizedForDeepseek:false}, {version:2}, {ignoredByUser:true}, {pitfallsAndGuards:['changed']},
    {steps:[{...sop.steps[0],isDestructive:true}]}]) {
    db.upsertSopPlaybook({ ...sop, ...patch });
    assert.throws(() => nodeSkillPrompt(db, dir, [ref(original)]), /重新选择/);
  }
  const md = importNodeSkill(db, skillB);
  db.deleteNodeSkill(md.id);
  assert.throws(() => nodeSkillPrompt(db, dir, [ref(md)]), /删除/);
});

test('授权的通用 SOP 可手动绑定，自动匹配仍限定原项目，高危或撤权时失效', t => {
  const {db,dir} = local(t);
  const sop = db.upsertSopPlaybook({...parseSkillMarkdownToSop('---\nname: 订单表格统计\n---\n## 标准步骤\n1. 核对: 检查订单数量'),
    id:'sop-custom-123', authorizedForDeepseek:true, keywords:['订单','表格','核对','统计']});
  const [entry] = nodeSkillCatalog(db, dir);
  assert.equal(entry.id,sop.id);
  assert.match(nodeSkillPrompt(db,dir,[ref(entry)]),/检查订单数量/);
  assert.equal(matchWorkflowSop(db,sop.name,dir),null);
  for (const patch of [{authorizedForDeepseek:false},{ignoredByUser:true},{projectKey:sopProjectKey(path.join(dir,'other'))},
    {steps:[{...sop.steps[0],isDestructive:true}]}, {steps:[{...sop.steps[0],action:'部署到线上'}]}]) {
    db.upsertSopPlaybook({...sop,...patch});
    assert.deepEqual(nodeSkillCatalog(db,dir),[]);
    assert.throws(()=>nodeSkillPrompt(db,dir,[ref(entry)]),/重新选择|其他项目/);
  }
});

async function loopback(t: TestContext, protocol: ApiProtocol = 'openai_compatible') {
  const { dir, db } = local(t);
  const calls: Array<[string, string, string?]> = [];
  const models: any[] = [];
  const state: { answer?: unknown; request?: string[]; beforeReply?: () => void; list?: (cursor?: string) => unknown } = {};
  const server = createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    const reply = (payload: unknown) => res.writeHead(200, { 'Content-Type':'application/json' }).end(JSON.stringify(payload));
    if (req.url!.startsWith('/mcp/')) {
      calls.push([req.url!, body.method, body.params?.name]);
      const result = body.method === 'tools/list'
        ? state.list?.(body.params?.cursor) ?? { tools: ['lookup', 'report'].map(name => ({ name, inputSchema: { type:'object', properties:{} } })) }
        : body.method === 'tools/call' ? state.answer ?? { content:[{ type:'text', text:'received-test-result' }] } : {};
      return reply({ id:body.id, jsonrpc:'2.0', result });
    }
    models.push(body);
    state.beforeReply?.();
    const names = state.request;
    state.request = undefined;
    if (protocol === 'anthropic_native') return reply({ content: names
      ? names.map((name,i) => ({ type:'tool_use', id:'t'+i, name, input:{} })) : [{type:'text', text:'done'}] });
    if (protocol === 'gemini_native') return reply({ candidates:[{content:{parts:names
      ? names.map(name => ({functionCall:{name,args:{}}})) : [{text:'done'}]}}] });
    return reply({ choices:[{ message: names ? {role:'assistant',tool_calls:names.map((name,i) =>
      ({ type:'function', id:'t'+i, function:{ name, arguments:'{}' } }))} : {role:'assistant',content:'done'} }] });
  });
  await new Promise<void>(r => server.listen(0,'127.0.0.1',r));
  t.after(() => { mcpManager.closeAll(); server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  const servers: McpServerConfig[] = ['catalog', 'docs', 'extra'].map(id =>
    ({id, name:id, enabled:true, transport:'http', url:base+'/mcp/'+id}));
  const api: ModelRoute = {kind:'api',baseUrl:base+'/api',apiKey:'fixture-only',protocol};
  db.saveConfig({ mcpServers:servers, modelRoutes:{neon:[api]},
    credentials:{ ...db.getConfig().credentials, antigravityMode:'sdk', pythonPath:path.join(dir,'unused-fixture') } });
  const opts: RoleTurnOptions = { db, cwd:dir, agyBridgeScriptPath:'', slotId:'executor_lead', purposeTag:'test',
    binding:{...createDefaultRoleBindings().executor_lead,modelSpecId:'neon',channel:'model'},
    userPrompt:'fixture',systemPrompt:'test',writable:false,allowShellCommands:false,allowMcpTools:true,mcpBindings:rules };
  return { dir, db, calls, models, servers, opts, state, api };
}

for (const protocol of ['openai_compatible','anthropic_native','gemini_native'] as const) {
  test(protocol + ' 逐请求检查预算，工具回传触顶时不重试、不切换', async t => {
    const { opts, models, state, db, api } = await loopback(t, protocol);
    db.saveConfig({ modelRoutes: { neon: [api, { ...api, baseUrl: api.baseUrl + '/second' }] } });
    let count = 7;
    let limit = 8;
    const invoke = () => invokeRoleAgent({ ...opts, onBeforeInvoke: () => {
      if (count >= limit) throw new Error('limit reached');
      count++;
    }, onDeliveryFailure: async () => assert.fail('不应要求用户处理预算错误'),
      onFailover: () => assert.fail('不应切换') });
    state.request = ['mcp__catalog__lookup'];
    await assert.rejects(invoke(), /limit reached/);
    assert.equal(count, 8);
    assert.equal(models.length, 1);
    limit = 10;
    state.request = ['mcp__catalog__lookup'];
    const result = await invoke();
    assert.equal(count, 10);
    assert.equal(models.length, 3);
    assert.equal(result.requestCount, 2);
    assert.equal(result.attempts?.length, 1);
    assert.equal(result.toolTurns, 1);
  });

  test(protocol + ' filters discovery, declarations and actual MCP calls independently', async t => {
    const { calls, models, opts, state } = await loopback(t, protocol);
    state.request = ['mcp__catalog__lookup', 'mcp__catalog__report', 'mcp__extra__lookup'];
    const output = await invokeRoleAgent({ ...opts, mcpBindings:[...rules,{serverId:'docs'}] });
    assert.equal(output.finalText,'done');
    assert.equal(models.length,2);
    const decls = JSON.stringify(models[0].tools);
    assert.match(decls, /mcp__catalog__lookup/);
    assert.doesNotMatch(decls, /mcp__catalog__report|mcp__extra__/);
    assert.match(decls, /mcp__docs__lookup/);
    assert.match(decls, /mcp__docs__report/);
    assert.match(JSON.stringify(models[1]), /received-test-result/);
    assert.equal(calls.some(([url]) => url === '/mcp/extra'), false);
    assert.deepEqual(calls.filter(([,method]) => method === 'tools/call'), [['/mcp/catalog','tools/call','lookup']]);
  });
}

for (const mode of ['cli', 'sdk'] as const) {
  test(mode + ' keeps priority, relays a selected tool, accounts each round and rejects unselected tools', async t => {
    const { db, dir, opts, api, calls, models } = await loopback(t);
    const file = path.join(dir, 'bridge-fixture.cjs');
    writeFileSync(file, `
      const data=JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
      const text=data.message?.content ?? data.system_instructions+data.prompt;
      if(!text.includes('mcp__catalog__lookup') || /__report|mcp__extra|fixture-only|127.0.0.1/.test(text)) process.exit(2);
      const response=text.includes('received-test-result')?'received':
        JSON.stringify({trioTool:{name:'mcp__catalog__'+process.env.FIXTURE_TOOL,arguments:{q:1}}});
      console.log(JSON.stringify(data.message ? {event:'result',result:{status:'SUCCESS',response}} :
        {type:'done',final_text:response}));
    `);
    db.saveConfig({ modelRoutes:{ neon:[{kind:'cli'},api] }, credentials:{ ...db.getConfig().credentials,
      antigravityMode:mode, pythonPath:process.execPath, agyCliPath:process.execPath } });
    const spawn = childProcess.spawn;
    t.mock.method(childProcess,'spawn',(cli:string,args:string[],options:SpawnOptionsWithoutStdio) => {
      assert.equal(cli,process.execPath);
      assert.equal(args[0],mode==='cli'?'--input-format':file);
      return spawn(cli,[file],options);
    });
    syncBuiltinESMExports();
    t.after(()=>{ t.mock.restoreAll(); syncBuiltinESMExports(); });
    let budget=0;
    const usage: number[] = [];
    const invoke=(tool:string)=>invokeRoleAgent({...opts,agyBridgeScriptPath:file,extraEnv:{FIXTURE_TOOL:tool},
      onBeforeInvoke:()=>{budget++;}, onUsage: metrics => usage.push(metrics.totalTokens)});
    const result=await invoke('lookup');
    assert.equal(result.finalText,'received');
    assert.equal(result.toolTurns,1);
    assert.equal(budget,2);
    assert.ok(result.usage?.totalTokens);
    await assert.rejects(invoke('report'),/未获本节点授权/);
    assert.equal(usage.length, 2);
    assert.ok(usage.every(n => n > 0));
    assert.equal(models.length,0);
    assert.deepEqual(calls.filter(([,method])=>method==='tools/call'),[['/mcp/catalog','tools/call','lookup']]);
  });
}

test('脚本依赖在工作流启动和扣减额度前检查，仅读正文和演练无需安装', async t => {
  const { db, dir, opts, models, calls } = await loopback(t);
  const skill = importSkillPackage(db, [
    { path: 'SKILL.md', text: '# Offline' }, { path: 'scripts/check.mjs', text: 'console.log("ok")' },
    { path: 'package.json', text: '{"dependencies":{"unused":"1.0.0"}}' },
  ]);
  const refs = [{ ...ref(skill), scripts: skill.entries }];
  const graph = graphWith(refs);
  assert.throws(() => checkNodeAccess(db, activeModelNodes(graph), dir), /安装依赖/);
  assert.doesNotThrow(() => checkNodeAccess(db, activeModelNodes(graph, undefined, true), dir));
  let billed = 0;
  await assert.rejects(invokeRoleAgent({ ...opts, nodeSkills: { refs, repoPath: dir },
    onBeforeInvoke: () => billed++ }), /安装依赖/);
  assert.equal(billed, 0);
  assert.equal(models.length + calls.length, 0);
  graph.nodes[1].config.skillRefs = [ref(skill)];
  assert.doesNotThrow(() => checkNodeAccess(db, activeModelNodes(graph), dir));
  assert.equal((await invokeRoleAgent({ ...opts, nodeSkills: { refs: [ref(skill)], repoPath: dir } })).finalText, 'done');
});

test('MCP 翻页后只公开授权工具，重复游标、名称和超量列表不返回部分结果', async t => {
  const { opts, models, state, servers } = await loopback(t);
  const cursors: Array<string | undefined> = [];
  state.list = cursor => {
    cursors.push(cursor);
    return cursor ? { tools: [{ name: 'lookup' }] } : { tools: [{ name: 'report' }], nextCursor: 'page two' };
  };
  state.request = ['mcp__catalog__lookup'];
  assert.equal((await invokeRoleAgent(opts)).finalText, 'done');
  assert.deepEqual(cursors, [undefined, 'page two']);
  assert.match(JSON.stringify(models[0].tools), /mcp__catalog__lookup/);
  assert.doesNotMatch(JSON.stringify(models[0].tools), /mcp__catalog__report/);
  state.list = () => ({ tools: [], nextCursor: 'repeat' });
  await assert.rejects(invokeRoleAgent(opts), /分页/);
  assert.equal(models.length, 2);
  for (const invalid of [
    () => ({ tools: [{ name: 'lookup' }], nextCursor: 'repeat' }),
    () => ({ tools: [], nextCursor: 10 }),
    () => ({ tools: Array(4097).fill({ name: 'lookup' }) }),
  ]) {
    state.list = invalid;
    const result = await mcpManager.listServerTools(servers[0]);
    assert.equal(result.connected, false);
    assert.deepEqual(result.tools, []);
  }
});

test('no silent expansion on missing tools, disabled services and in-flight changes stop calls', async t => {
  const { db, dir, calls, models, servers, opts, state, api } = await loopback(t);
  const graph = graphWith([]);
  graph.nodes.push(makeWorkflowNode('custom_agent','unused',0,0,'draft',{mcpBindings:[{serverId:'removed'}]}));
  const pinned = checkNodeAccess(db, activeModelNodes(graph), dir)!;
  assert.deepEqual(Object.keys(pinned), ['advisor']);
  for (const mcpBindings of [[], [{serverId:'catalog',tools:[]}], [{serverId:'unknown'}], [{serverId:'catalog',tools:['gone']}]]) {
    await assert.rejects(invokeRoleAgent({...opts,mcpBindings}), /MCP|工具/);
  }
  db.saveConfig({modelRoutes:{neon:[{kind:'cli'}]}});
  await assert.rejects(invokeRoleAgent(opts), /无法启动 Antigravity SDK/);
  assert.equal(models.length,0);
  db.saveConfig({modelRoutes:{neon:[api]},mcpServers:servers.map(s=>({...s,enabled:false}))});
  await assert.rejects(invokeRoleAgent(opts), /禁用/);
  const changed=servers.map(s=>({...s,url:s.url+'/new'}));
  db.saveConfig({mcpServers:changed});
  assert.throws(()=>checkNodeAccess(db,activeModelNodes(graph),dir,pinned), /变更/);
  await assert.rejects(invokeRoleAgent({...opts,nodeMcpDigest:pinned.advisor}), /变更/);
  db.saveConfig({mcpServers:servers});
  state.beforeReply=()=>{ db.saveConfig({mcpServers:[]}); };
  state.request=['mcp__catalog__lookup'];
  await assert.rejects(invokeRoleAgent(opts), /移除/);
  assert.equal(calls.some(([,method])=>method==='tools/call'),false);
});

test('two real graph nodes have separate skills and MCP, no raw skill text in the run or a stale replay', async t => {
  const { db, dir, calls, models } = await loopback(t);
  const a=importNodeSkill(db,skillA);
  const b=importNodeSkill(db,skillB);
  const graph=graphWith([a,b]);
  const gitMgr=new GitWorktreeManager(path.join(dir,'worktrees'));
  const control=new ControlPlaneOrchestrator({db,gitMgr,agyBridgeScriptPath:''});
  const create=()=>control.createAndStartRun({instruction:'fixture graph',repoPath:path.join(dir,'repo'),topology:'scheme_a',
    workflowGraph:graph,roleBindings:createDefaultRoleBindings('dry_run_sim'),
    switches:{...DEFAULT_AUTOMATION_SWITCHES,autoMergeOnPass:false,enableAutoSopRouting:false,enableAutoFailover:false}});
  const run=await create();
  for (let i=0;i<300;i++) {
    const status=db.getRun(run.id)?.status;
    if (status==='ready_to_merge' || status==='failed' || status==='waiting_human_arbitration') break;
    await new Promise(r=>setTimeout(r,100));
  }
  const done=db.getRun(run.id)!;
  assert.equal(done.status,'ready_to_merge',done.errorMessage || done.statusMessage);
  assert.equal(models.length,2);
  assert.equal(models[0].messages[0].content,'specific-role');
  assert.match(models[0].messages[1].content,/review fixture graph[\s\S]*FIRST_PRIVATE_MARKER[\s\S]*SECOND_PRIVATE_MARKER/);
  assert.match(JSON.stringify(models[0].tools),/mcp__catalog__lookup/);
  assert.doesNotMatch(JSON.stringify(models[1]),/PRIVATE_MARKER|mcp__/);
  assert.ok(calls.every(([url])=>url==='/mcp/catalog'));
  assert.doesNotMatch(JSON.stringify(done),/PRIVATE_MARKER/);
  assert.ok(done.workflowRuntime?.cache?.targets.worker);
  db.deleteNodeSkill(a.id);
  await assert.rejects(control.rerunWorkflowNode(run.id,'worker'),/Skill/);
  assert.equal(db.getRun(run.id)?.status,'ready_to_merge');
  const before=readdirSync(path.join(dir,'worktrees'));
  await assert.rejects(create(),/Skill/);
  assert.deepEqual(readdirSync(path.join(dir,'worktrees')),before);
});

test('shell skills can read the working directory and receive an argument with spaces', async t => {
  const { db } = local(t);
  const file = 'scripts/sub folder/check.sh';
  const skill = importSkillPackage(db, [
    { path:'SKILL.md', text:'# Shell skill' },
    { path:'assets/message.txt', text:'hello' },
    { path:file, text:'printf "%s %s" "$(cat assets/message.txt)" "$1"\n' },
  ]);
  assert.equal(await runSkill(db, { ...ref(skill), scripts:[file] }, file, ['from Trio']), 'hello from Trio');
});

test('local npm and Python installations use a version directory, ignore install scripts, and retry safely', async t => {
  const { db, dir } = local(t);
  const root = path.join(dir, '本地技能');
  mkdirSync(path.join(root, 'scripts'), { recursive: true });
  writeFileSync(path.join(root, 'SKILL.md'), '# Local dependencies');
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name:'offline-skill', version:'1.0.0', scripts:{ preinstall:'exit 27', postinstall:'exit 28' },
  }));
  writeFileSync(path.join(root, 'scripts', 'requirements.txt'), '# offline fixture');
  writeFileSync(path.join(root, 'scripts', 'check.py'), 'import sys\nprint(sys.prefix != sys.base_prefix, sys.stdin.read())');
  writeFileSync(path.join(root, 'scripts', 'check.mjs'), 'console.log("node-ok")');
  writeFileSync(path.join(root, '.env'), 'omitted');
  const files = await readSkillDirectory(root);
  assert.equal(files.length, 5);
  const skill = importSkillPackage(db, files);
  const scoped = { ...ref(skill), scripts: skill.entries };
  assert.equal(skill.installed, false);
  assert.throws(() => nodeScriptTools(db, [scoped]), /安装依赖/);
  assert.equal((await installSkill(db, scoped)).installed, true);
  assert.equal((await installSkill(db, scoped)).installed, true);
  assert.equal(await runSkill(db, scoped, 'scripts/check.py', [], 'input'), 'True input');
  assert.equal(await runSkill(db, scoped, 'scripts/check.mjs'), 'node-ok');
  await assert.rejects(runSkill(db, ref(skill), 'scripts/check.mjs'), /脚本/);
  assert.deepEqual(readdirSync(root).sort(), ['.env', 'SKILL.md', 'package.json', 'scripts']);
  for (const file of [{path:'package.json',text:'{"dependencies":{"example":"file:../example"}}'},
    {path:'requirements.txt',text:'-r missing.txt'}]) {
    const invalid = importSkillPackage(db, [files.find(f => f.path === 'SKILL.md')!, file]);
    await assert.rejects(installSkill(db,invalid), /registry|requirements/);
    await assert.rejects(installSkill(db,invalid), /registry|requirements/);
  }
  await removeSkillPackage(db, skill.id);
  db.deleteNodeSkill(skill.id);
  assert.throws(() => nodeScriptTools(db, [scoped]), /删除/);
});

test('portable node and workflow restore exact authorizations on a second database and never leak the local ids or env', async t => {
  const { db } = local(t);
  const destination = local(t).db;
  const skill = importSkillPackage(db, [{path:'SKILL.md',text:'# Local scripts'},
    {path:'scripts/核对.js',text:'console.log("ok")'}, {path:'scripts/unused.js',text:'console.log("unused")'}]);
  const md = importNodeSkill(db, skillB);
  const graph = graphWith([{ ...ref(skill), scripts:['scripts/核对.js'] }, md]);
  const docs: McpServerConfig = {id:'catalog', name:'Docs', transport:'http', url:'https://docs.example.org/mcp', enabled:true};
  db.saveConfig({mcpServers:[docs, { ...docs, id:'unrelated', url:'https://unrelated.example.org' }]});
  destination.saveConfig({mcpServers:[{ ...docs, url:'https://local.example.org' }]});
  const resources = collectShareResources(db,graph.nodes);
  const bundle = exportShareableWorkflow(graph,{ includeResources:true },[],resources);
  const single = exportShareableNode(graph.nodes[1],{ includeResources:true },[],resources);
  for (const raw of [bundle.json, single.json]) {
    assert.doesNotMatch(raw,/unrelated|pkg-[\w-]{36}|md-[\w-]{36}/);
    assert.match(raw,/docs.example.org/);
  }
  for (const raw of [single.shareCode, single.json, bundle.shareCode, bundle.json]) {
    const decoded = raw === single.json || raw === single.shareCode ? importShareableNode(raw) : importShareableWorkflow(raw);
    const target = 'node' in decoded ? decoded.node : decoded.graph;
    const node = 'nodes' in target ? target.nodes[1] : target;
    assert.equal(Boolean(node.config.skillRefs), false);
    applySharedResources(destination,target,decoded.resources!,decoded.bindings!);
    assert.equal(destination.getConfig().mcpServers.length,2);
    assert.equal(destination.listNodeSkills().length, 1);
    assert.equal(destination.skillPackages().length, 1);
    assert.equal(node.config.skillRefs?.[1]?.id, destination.listNodeSkills()[0].id);
    assert.equal(destination.getConfig().mcpServers[0].url, 'https://local.example.org');
    assert.deepEqual(node.config.mcpBindings, [{serverId:destination.getConfig().mcpServers[1].id,tools:['lookup']}]);
    const tools = nodeScriptTools(destination,node.config.skillRefs!);
    assert.equal(tools.length,1);
    assert.equal((await tools[0].run({})).result,'ok');
    assert.equal(node.config.rebindSkills, undefined);
    assert.equal(node.config.rebindMcp, undefined);
  }
  const tampered = JSON.parse(single.json);
  tampered.resources.skills[0].files[0].text += ' modified';
  const changed = importShareableNode(JSON.stringify(tampered));
  const empty = local(t).db;
  assert.throws(() => applySharedResources(empty,changed.node,changed.resources!,changed.bindings!), /摘要/);
  assert.equal(empty.skillPackages().length,0);
  assert.deepEqual(empty.getConfig().mcpServers,[]);
  tampered.bindings[0].skillRefs[0].scripts = ['scripts/missing.py'];
  assert.throws(() => importShareableNode(JSON.stringify(tampered)),/脚本/);
  const sensitiveServer = { ...docs,transport:'stdio' as const, command:'C:\\Users\\sample\\service.exe',
    args:['--token','fixture-should-disappear'], env:{ OTHER:'fixture-should-disappear' } };
  const privateShare = exportShareableNode(graph.nodes[1],{ includeResources:true },[],{...resources,servers:[sensitiveServer]});
  assert.doesNotMatch(privateShare.json,/fixture-should-disappear|Users|OTHER/);
  assert.equal(importShareableNode(privateShare.shareCode).resources?.servers[0].setupRequired,true);
});

test('a model can call an approved script without having MCP, shell or write access', async t => {
  const { opts, db, dir, calls, models, state } = await loopback(t);
  const skill = importSkillPackage(db,[{path:'SKILL.md',text:'# Example'},
    {path:'scripts/reply.cjs',text:'console.log("script-result-only")'}]);
  state.request = ['trio_skill_1', 'trio_skill_2'];
  const result = await invokeRoleAgent({ ...opts, allowMcpTools:false, mcpBindings:undefined,
    nodeSkills:{repoPath:dir,refs:[{...ref(skill),scripts:skill.entries}]} });
  assert.equal(result.finalText,'done');
  assert.equal(calls.length,0);
  assert.match(JSON.stringify(models[0].tools),/trio_skill_1/);
  assert.doesNotMatch(JSON.stringify(models[0]),/script-result-only|trio_skill_2/);
  assert.match(JSON.stringify(models[1]),/script-result-only/);
  assert.match(JSON.stringify(models[1]),/未获准/);
});

test('imported MCP stays out of unrelated global grants, even when the shared node requested all services', async t => {
  const { db, servers, calls, opts, state, models } = await loopback(t);
  const source = local(t).db;
  source.saveConfig({ mcpServers:[servers[0], { ...servers[1], enabled:false }] });
  const node = graphWith([]).nodes[1];
  delete node.config.mcpBindings;
  node.config.allowMcpTools = true;
  const portable = exportShareableNode(node,{includeResources:true},[],collectShareResources(source,[node]));
  db.saveConfig({mcpServers:[servers[2]]});
  const shared = importShareableNode(portable.shareCode);
  applySharedResources(db,shared.node,shared.resources!,shared.bindings!);
  assert.deepEqual(shared.node.config.mcpBindings,[{serverId:'catalog'}]);
  assert.equal(db.getConfig().mcpServers.find(s=>s.id==='catalog')?.nodeOnly,true);
  await invokeRoleAgent({...opts,mcpBindings:undefined});
  assert.doesNotMatch(JSON.stringify(models[0].tools),/mcp__catalog/);
  assert.ok(calls.every(([url])=>url==='/mcp/extra'));
  state.request=['mcp__catalog__lookup'];
  await invokeRoleAgent({...opts,mcpBindings:shared.node.config.mcpBindings});
  assert.match(JSON.stringify(models.at(-1)),/received-test-result/);
  assert.doesNotMatch(JSON.stringify(models.at(-1).tools),/mcp__extra/);
});

for (const mode of ['cli', 'sdk'] as const) {
  test(mode + ' can invoke an approved script then a scoped MCP on the same route', async t => {
    const { db, dir, opts, calls, models } = await loopback(t);
    const pkg = importSkillPackage(db, [{ path:'SKILL.md',text:'# Tool sequence' },
      { path:'scripts/check.cjs',text:'console.log("A".repeat(20500)+"reply-"+process.argv[2])' }]);
    const fixture = path.join(dir, 'local-driver.cjs');
    writeFileSync(fixture, [
      "const data=JSON.parse(require('node:fs').readFileSync(0,'utf8'));",
      "const prompt=data.message?.content ?? data.system_instructions+data.prompt;",
      "if (!prompt.includes('trio_skill_1') || !prompt.includes('mcp__catalog__lookup')) process.exit(3);",
      "const response=prompt.includes('received-test-result')?'finished':JSON.stringify({trioTool:prompt.includes('reply-from-script')?",
      "{name:'mcp__catalog__lookup',arguments:{}}:{name:'trio_skill_1',arguments:{args:['from-script']}}});",
      "console.log(JSON.stringify(data.message ? {event:'result',result:{status:'SUCCESS',response}} : {type:'done',final_text:response}));",
    ].join('\n'));
    db.saveConfig({ modelRoutes:{ neon:[{kind:'cli'}] }, credentials:{...db.getConfig().credentials,
      antigravityMode:mode, pythonPath:process.execPath, agyCliPath:process.execPath} });
    const spawn = childProcess.spawn;
    t.mock.method(childProcess,'spawn',(bin:string,args:string[],options:SpawnOptionsWithoutStdio) => {
      if (bin === 'node') return spawn(process.execPath,args,options);
      assert.equal(bin,process.execPath);
      return spawn(bin,[fixture],options);
    });
    syncBuiltinESMExports();
    t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
    let rounds = 0;
    const result = await invokeRoleAgent({...opts, agyBridgeScriptPath:fixture, onBeforeInvoke:()=>{ rounds++; },
      nodeSkills:{repoPath:dir,refs:[{...ref(pkg),scripts:pkg.entries}]}});
    assert.equal(result.finalText,'finished');
    assert.equal(result.toolTurns,2);
    assert.equal(rounds,3);
    assert.equal(calls.filter(([,method])=>method==='tools/call').length,1);
    assert.equal(models.length,0);
  });
}

async function httpMcpFixture(t: TestContext, respond: (
  body: { id: number; method: string; params?: { cursor?: string } },
  res: import('node:http').ServerResponse, session?: string,
) => void) {
  const http = createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    respond(JSON.parse(data), res, req.headers['mcp-session-id'] as string | undefined);
  });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => { mcpManager.closeAll(); http.closeAllConnections(); http.close(); });
  const address = http.address();
  assert.ok(address && typeof address !== 'string');
  const server: McpServerConfig = { id:'local', name:'local', enabled:true, transport:'http',
    url:'http://127.0.0.1:' + address.port + '/mcp' };
  return {
    server,
    call: () => mcpManager.callTool([server], 'mcp__local__lookup', {}),
    list: () => mcpManager.listServerTools(server),
  };
}

test('MCP HTTP 保留结构化结果与错误标记，只接收匹配请求的 JSON 或 SSE 完整事件', async t => {
  let mode = 'structured';
  const { call } = await httpMcpFixture(t, ({ id, method }, res) => {
    const json = (result: unknown, responseId = id) => res.writeHead(200, { 'Content-Type':'application/json' })
      .end(JSON.stringify({ jsonrpc:'2.0', id:responseId, result }));
    if (method === 'notifications/initialized') return void res.writeHead(202).end();
    if (method === 'initialize') return void json({});
    const structuredContent = { count:7 };
    if (mode === 'structured') return void json({ content:[], structuredContent });
    if (mode === 'mixed') return void json({ content:[{type:'text', text:'detail'}], structuredContent, isError:true });
    if (mode === 'wrong-json') return void json({ content:[] }, id + 1);
    if (mode === 'empty') return void res.writeHead(202).end();
    res.writeHead(200, { 'Content-Type':'text/event-stream; charset=utf-8' });
    const event = (x: unknown) => 'data: ' + JSON.stringify(x) + '\r\n\r\n';
    const note = event({ jsonrpc:'2.0', method:'notifications/tools/list_changed' });
    const result = { content:[{type:'text',text:'完整'}] };
    const message = { jsonrpc:'2.0', id, result };
    if (mode === 'note') return void res.end(note);
    if (mode === 'wrong') return void res.end(event({ ...message, id:id + 1 }));
    if (mode === 'error') return void res.end(event({ id, error:{ code:-32000, message:'failed lookup' } }) + note);
    if (mode === 'after') return void res.end(event(message) + note);
    res.write(': heartbeat\r\n\r\n' + note + event({ ...message, id:id + 1, result:{} }));
    const data = Buffer.from('event: message\r\ndata: ' + JSON.stringify(message, null, 2).replaceAll('\n', '\r\ndata: ') + '\r\n\r\n');
    const cut = data.indexOf('完') + 1;
    res.write(data.subarray(0, cut));
    setImmediate(() => res.write(data.subarray(cut)));
    // A long-lived SSE response must resolve without waiting for EOF.
    const timer = setTimeout(() => res.destroy(), 2000);
    res.on('close', () => clearTimeout(timer));
  });
  assert.deepEqual(JSON.parse((await call()).result), { count:7 });
  mode = 'mixed';
  const mixed = await call();
  assert.equal(mixed.isError, true);
  assert.match(mixed.result, /detail/);
  assert.match(mixed.result, /"count":7/);
  for (mode of ['wrong-json','empty','note','wrong']) assert.equal((await call()).isError, true, mode);
  mode = 'error';
  assert.deepEqual(await call(), { result:'failed lookup', isError:true });
  for (mode of ['after','stream']) assert.equal((await call()).result, '完整', mode);
});

test('MCP HTTP 会话失效后只重新读取一次完整列表，不重放工具调用', async t => {
  let sequence = 0, valid = '', calls = 0, expirePage = false, alwaysExpired = false;
  const { call, list } = await httpMcpFixture(t, ({ id, method, params }, res, session) => {
    const reply = (result: unknown) => res.writeHead(200, { 'Content-Type':'application/json' })
      .end(JSON.stringify({ jsonrpc:'2.0', id, result }));
    if (method === 'initialize') {
      valid = 'local-' + ++sequence;
      res.setHeader('mcp-session-id', valid);
      return void reply({});
    }
    if (method === 'tools/call') calls++;
    if (expirePage && params?.cursor) { valid = ''; expirePage = false; }
    if (session !== valid || alwaysExpired) return void res.writeHead(404).end();
    if (method === 'notifications/initialized') return void res.writeHead(202).end();
    if (method === 'tools/list') return void reply(params?.cursor ? {tools:[{name:'end'}]}
      : {tools:[{name:valid}], nextCursor:'next'});
    reply({content:[{type:'text',text:'ok'}]});
  });
  assert.ok((await Promise.all([list(), list()])).every(s => s.connected));
  assert.equal(sequence, 1);
  expirePage = true;
  assert.deepEqual((await list()).tools.map(t => t.toolName), ['local-2','end']);
  assert.equal(sequence, 2);
  valid = '';
  assert.equal((await call()).isError, true);
  assert.equal(calls, 1);
  assert.equal((await call()).result, 'ok');
  assert.equal(calls, 2);
  assert.equal(sequence, 3);
  alwaysExpired = true;
  assert.equal((await list()).connected, false);
  assert.equal(sequence, 4);
  alwaysExpired = false;
  assert.equal((await list()).connected, true);
  assert.equal(sequence, 5);
});

test('PowerShell 技能支持中文源码、参数及标准输入', { skip: process.platform !== 'win32' }, async t => {
  const { db, dir } = local(t);
  const root = path.join(dir, '中文技能');
  mkdirSync(path.join(root, 'scripts'), {recursive:true});
  writeFileSync(path.join(root, 'SKILL.md'), '# PowerShell test');
  writeFileSync(path.join(root, 'scripts/error.ps1'), 'exit 7');
  writeFileSync(path.join(root, 'scripts/试运行.ps1'),
    '\uFEFFparam([string]$Name)\nWrite-Output ("你好|" + $Name + "|" + [Console]::In.ReadToEnd())');
  const skill = importSkillPackage(db, await readSkillDirectory(root));
  const binding = { ...ref(skill), scripts: skill.entries };
  const value = await runSkill(db, binding, 'scripts/试运行.ps1', ['Trio 测试'], '中文输入');
  assert.equal(value, '你好|Trio 测试|中文输入');
  const node = graphWith([binding]).nodes[1];
  delete node.config.allowMcpTools;
  delete node.config.mcpBindings;
  const share = exportShareableNode(node, {includeResources:true}, [], collectShareResources(db, [node]));
  const other = local(t).db;
  const shared = importShareableNode(share.shareCode);
  const restored = applySharedResources(other, shared.node, shared.resources!, shared.bindings!);
  const named = await runSkill(other, restored.config.skillRefs![0], 'scripts/试运行.ps1', ['-Name', '字面量 $name & 2'], '回传');
  assert.equal(named, '你好|字面量 $name & 2|回传');
  await assert.rejects(runSkill(db, binding, 'scripts/error.ps1'), /退出码 7/);
});

test('本地库满时明确拒绝追加并原样保留已存配置，仍能更新和删除', t => {
  const { db, file } = local(t);
  const nodes = Array.from({ length: 256 }, (_, i) => makeWorkflowNode('coder','n' + i));
  const graphs = Array.from({ length: 100 }, (_, i) => ({ id: 'g' + i, name: '示例 ' + i, nodes: [], edges: [] }));
  const extra = { ...graphs[0], id: 'extra' };
  const node = makeWorkflowNode('coder','extra');
  const saved = db.saveConfig({ savedCustomNodes: nodes, savedWorkflowGraphs: graphs, activeWorkflowGraph: graphs[0] });
  assert.throws(() => db.saveConfig({ savedCustomNodes: [...nodes, node], activeWorkflowGraph: extra }), /节点库.*256/);
  assert.throws(() => db.saveConfig({ savedWorkflowGraphs: [...graphs, extra], activeWorkflowGraph: extra }), /工作流库.*100/);
  assert.equal(db.getConfig().activeWorkflowGraph?.id, graphs[0].id);
  assert.deepEqual(db.getConfig().savedWorkflowGraphs, saved.savedWorkflowGraphs);
  assert.deepEqual(db.getConfig().savedCustomNodes, saved.savedCustomNodes);
  nodes[0].title = '已更新';
  graphs[0].name = '已更新';
  db.saveConfig({ savedCustomNodes: nodes, savedWorkflowGraphs: graphs });
  const reopened = new HubDatabase(file);
  try {
    const result = reopened.getConfig();
    assert.equal(result.savedCustomNodes?.[0].title, '已更新');
    assert.equal(result.savedWorkflowGraphs?.[0].name, '已更新');
    const replaced = reopened.saveConfig({ savedCustomNodes: [...nodes.slice(1), node], savedWorkflowGraphs: [...graphs.slice(1), extra] });
    assert.equal(replaced.savedCustomNodes?.at(-1)?.id, 'extra');
    assert.equal(replaced.savedWorkflowGraphs?.at(-1)?.id, 'extra');
  } finally { reopened.close(); }
});

test('两个工作流中同 ID 的节点可独立保存、更新和删除，旧条目原样保留', async t => {
  const { db, file } = local(t);
  const { toLibraryNode } = await import('../electron/core/workflowGraph.ts');
  const a = makeWorkflowNode('coder', 'coder', 50, 0, '回归', { modelSpecId:'astra' });
  const b = makeWorkflowNode('coder', 'coder', 0, 10, '设计', { modelSpecId:'claude-opus-5-5' });
  const prior = makeWorkflowNode('coder', 'coder', 0, 0, '旧节点');
  const one = await toLibraryNode('regression', a);
  const two = await toLibraryNode('design', b);
  assert.notEqual(one.id, two.id);
  assert.equal(a.id, 'coder');
  assert.equal(b.id, 'coder');
  const library = db.saveConfig({ savedCustomNodes: [prior, one, two] }).savedCustomNodes!;
  assert.deepEqual(library.map(n => n.title), ['旧节点','回归','设计']);
  const renamed = await toLibraryNode('regression', { ...a, title:'新回归', x:3 });
  assert.equal(renamed.id, one.id);
  db.saveConfig({ savedCustomNodes: [...library.filter(n => n.id !== renamed.id), renamed] });
  const reopened = new HubDatabase(file);
  try {
    const stored = reopened.getConfig().savedCustomNodes!;
    assert.deepEqual(stored.map(n => n.title), ['旧节点','设计','新回归']);
    assert.equal(stored[1].config.modelSpecId, library[2].config.modelSpecId);
    const left = reopened.saveConfig({ savedCustomNodes: stored.filter(n => n.id !== two.id) });
    assert.deepEqual(left.savedCustomNodes?.map(n => n.title), ['旧节点','新回归']);
  } finally { reopened.close(); }
});

test('OpenAI 兼容通道区分相同文本的 MCP 成功和错误结果', async t => {
  const { opts, models, state, calls } = await loopback(t);
  const received: string[] = [];
  for (const isError of [true, false]) {
    state.answer = { content: [{ type:'text', text:'0' }], isError };
    state.request = ['mcp__catalog__lookup'];
    const res = await invokeRoleAgent(opts);
    assert.equal(res.finalText, 'done');
    const reply = models.at(-1).messages.at(-1);
    assert.equal(reply.role, 'tool');
    assert.equal(reply.tool_call_id, 't0');
    received.push(reply.content);
  }
  assert.equal(calls.filter(([, method]) => method === 'tools/call').length, 2);
  assert.deepEqual(received.map(text => JSON.parse(text)), [{result:'0', isError:true}, {result:'0', isError:false}]);
});

test('MCP 服务名尾部下划线与工具名前缀互不混淆', async t => {
  const { db, calls, servers, opts, state } = await loopback(t);
  const { formatMcpQualifiedToolName: format, parseMcpQualifiedToolName: parse } = await import('../electron/core/mcpManager.ts');
  const pair = [{ ...servers[0], id:'reports_' }, { ...servers[1], id:'reports' }];
  db.saveConfig({ mcpServers:pair });
  state.list = () => ({ tools:[{ name:'count' },{ name:'_count' }] });
  const bindings = [{ serverId:'reports_', tools:['count'] }, { serverId:'reports', tools:['_count'] }];
  const graph = graphWith([]);
  graph.nodes[1].config.mcpBindings = bindings;
  const shared = exportShareableNode(graph.nodes[1], {includeResources:true}, [], collectShareResources(db, [graph.nodes[1]]));
  const { db: target } = local(t);
  const data = importShareableNode(shared.json);
  const imported = applySharedResources(target, data.node, data.resources!, data.bindings!);
  assert.deepEqual(imported.config.mcpBindings, bindings);
  target.saveConfig({ modelRoutes: db.getConfig().modelRoutes });
  const names = bindings.map(rule => format(rule.serverId, rule.tools[0]));
  state.request = names;
  await invokeRoleAgent({ ...opts, db:target, mcpBindings:imported.config.mcpBindings });
  assert.deepEqual(calls.filter(([, method]) => method === 'tools/call'), [
    ['/mcp/catalog','tools/call','count'], ['/mcp/docs','tools/call','_count'],
  ]);
  assert.notEqual(names[0], names[1]);
  assert.equal(format('catalog','lookup'), 'mcp__catalog__lookup');
  for (const serverId of ['reports_', 'reports', '_reports', 'dev_team', 'a__b', '_'])
    for (const toolName of ['count', '_count', 'count__more'])
      assert.deepEqual(parse(format(serverId, toolName)), {serverId,toolName});
});

test('stdio MCP 区分同编号的反向请求、通知与原始响应', async t => {
  const program = [
    "const send = obj => console.log(JSON.stringify({jsonrpc:'2.0', ...obj}));",
    "const pending = new Map();",
    "require('readline').createInterface({input:process.stdin}).on('line', line => {",
    "  const {id, method, result, error} = JSON.parse(line);",
    "  if (method === 'initialize') return send({id,result:{}});",
    "  if (method === 'tools/list' || method === 'tools/call') {",
    "    pending.set(id,method);",
    "    send({method:'notifications/tools/list_changed'});",
    "    send({id,method:'ping'});",
    "    return;",
    "  }",
    "  if (method) return;",
    "  if (pending.get(id) === 'tools/list' && result && !Object.keys(result).length)",
    "    return send({id,result:{tools:[{name:'lookup'}]}});",
    "  if (pending.get(id) === 'tools/call' && result) return send({id:'other',method:'unknown'});",
    "  if (id === 'other' && error?.code === -32601)",
    "    send({id:[...pending.keys()].at(-1),result:{content:[{type:'text',text:'ok'}]}});",
    "});",
  ].join('\n');
  const server: McpServerConfig = {id:'fixture', name:'fixture', enabled:true, transport:'stdio',
    command:process.execPath, args:['-e', program]};
  t.after(() => mcpManager.closeAll());
  const status = await mcpManager.listServerTools(server);
  assert.equal(status.connected, true, status.error);
  assert.deepEqual(status.tools.map(tool => tool.toolName), ['lookup']);
  assert.deepEqual(await mcpManager.callTool([server], status.tools[0].qualifiedName, {}), {result:'ok', isError:false});
});

test('全部已启用 MCP 服务的配置随节点固定，局部重跑不复用变更前的结果', async t => {
  const { db, dir, calls, models, state, servers, opts } = await loopback(t);
  const graph = graphWith([]);
  delete graph.nodes[1].config.mcpBindings;
  const visible = [servers[0], { ...servers[1], enabled:false }, { ...servers[2], nodeOnly:true }];
  db.saveConfig({mcpServers:visible});
  const gitMgr = new GitWorktreeManager(path.join(dir,'worktrees'));
  const control = new ControlPlaneOrchestrator({db,gitMgr,agyBridgeScriptPath:''});
  state.request = ['mcp__catalog__lookup'];
  const { id } = await control.createAndStartRun({instruction:'global tools',repoPath:path.join(dir,'repo'),topology:'scheme_a',
    workflowGraph:graph,roleBindings:createDefaultRoleBindings('dry_run_sim'),
    switches:{...DEFAULT_AUTOMATION_SWITCHES,autoMergeOnPass:false,enableAutoSopRouting:false,enableAutoFailover:false}});
  await control['pipelineStops'].get(id);
  const done = db.getRun(id)!;
  assert.equal(done.status,'ready_to_merge',done.errorMessage || done.statusMessage);
  assert.equal(calls.filter(([,method]) => method === 'tools/call').length,1);
  assert.ok(calls.every(([url]) => url === '/mcp/catalog'));
  const changed = visible.map(s => ({ ...s, url:s.url + '/new' }));
  db.saveConfig({mcpServers:changed});
  await assert.rejects(control.rerunWorkflowNode(id,'worker'), /MCP.*变更/);
  assert.ok(done.nodeMcpDigests?.advisor);
  await assert.rejects(invokeRoleAgent({...opts,mcpBindings:undefined,nodeMcpDigest:done.nodeMcpDigests.advisor}), /变更/);
  assert.equal(models.length,3);
  db.saveConfig({mcpServers:[visible[0],...changed.slice(1)]});
  assert.deepEqual(checkNodeAccess(db,activeModelNodes(graph),dir,done.nodeMcpDigests), done.nodeMcpDigests);
  state.beforeReply = () => { db.saveConfig({mcpServers:[]}); };
  state.request = ['mcp__catalog__lookup'];
  await assert.rejects(invokeRoleAgent({...opts, mcpBindings:undefined}), /变更/);
  assert.equal(calls.filter(([,method]) => method === 'tools/call').length,1);
});

test('Skill 在 64 KiB 内完整回传脚本结论，超限明确失败', async t => {
  const { opts, db, dir, models, state } = await loopback(t);
  const skill = importSkillPackage(db,[{path:'SKILL.md',text:'# Long result'},
    {path:'scripts/reply.cjs',text:'process.stdout.write("A".repeat(Number(process.argv[2] ?? 65530))+"结论")'}]);
  const refs = [{...ref(skill),scripts:skill.entries}];
  const [tool] = nodeScriptTools(db,refs);
  const long = await tool.run({});
  assert.equal(Buffer.byteLength(long.result),65536);
  assert.ok(long.result.endsWith('结论'));
  assert.equal((await tool.run({args:['65531']})).isError,true);
  state.request = [tool.name];
  await invokeRoleAgent({...opts,allowMcpTools:false,mcpBindings:undefined,nodeSkills:{repoPath:dir,refs}});
  const response = JSON.parse(models[1].messages.find((m:{role:string}) => m.role === 'tool').content);
  assert.equal(response.result.length,long.result.length);
  assert.ok(response.result.endsWith('结论'));
});

test('MCP 超长文本保留首尾和截断提示，支持多字节字符', async t => {
  const { servers, state } = await loopback(t);
  state.answer = {content:[{type:'text',text:'开始'+'🌐'.repeat(20000)+'结束'}]};
  const {result, isError} = await mcpManager.callTool(servers, 'mcp__catalog__lookup', {});
  assert.equal(isError,false);
  assert.ok(result.length <= 32000);
  assert.equal(Buffer.from(result).toString('utf8'),result);
  assert.match(result,/^开始[\s\S]*已截断[\s\S]*结束$/);
});

test('工作流与节点的两种分享格式均移除中文、passwd 及转义引号标记的敏感值', t => {
  const graph = graphWith([]);
  const node = graph.nodes[1];
  const labels = ['密码：“fixture first”','密钥=fiction-secondary','passwd="fixture third"',
    JSON.stringify({password:'fiction"fixture fourth'}), "secret='fiction\\'fixture'", 'token=`fiction fixture`'];
  const prompt = '请检查密码输入框\n' + labels.join('\n');
  node.config.customPrompt = prompt;
  const standalone = exportShareableNode(node, { description:prompt });
  const workflow = exportShareableWorkflow(graph, { description:prompt });
  for (const bundle of [standalone, workflow]) assert.doesNotMatch(bundle.json,/fixture|fiction/);
  for (const value of [
    ...[standalone.json, standalone.shareCode].map(raw => importShareableNode(raw).node.config.customPrompt!),
    ...[workflow.json, workflow.shareCode].map(raw => importShareableWorkflow(raw).graph.nodes[1].config.customPrompt!),
  ]) {
    assert.match(value,/请检查密码输入框/);
    assert.equal(value.split('[已移除敏感值]').length - 1,labels.length);
    assert.doesNotMatch(value,/fixture|fiction/);
  }
  const {db} = local(t);
  const skill = importNodeSkill(db,'# Test\n密码：“fixture sample”');
  const attached = graphWith([skill]).nodes[1];
  delete attached.config.mcpBindings;
  delete attached.config.allowMcpTools;
  assert.throws(() => exportShareableNode(attached, {includeResources:true}, [],collectShareResources(db,[attached])), /凭据/);
});

test('合法连续点文件名可试跑、绑定并通过两种分享格式复用', async t => {
  const {db} = local(t);
  const file = 'scripts/标记..v2.cjs';
  const skill = importSkillPackage(db,[{path:'SKILL.md',text:'# Named script'},
    {path:file,text:'console.log(process.argv[2])'}]);
  const binding = {...ref(skill),scripts:[file]};
  assert.equal(await runSkill(db,binding,file,['合成 参数']),'合成 参数');
  const node = graphWith([binding]).nodes[1];
  delete node.config.mcpBindings;
  delete node.config.allowMcpTools;
  db.saveConfig({savedCustomNodes:[node]});
  assert.deepEqual(db.getConfig().savedCustomNodes?.[0]?.config.skillRefs,[binding]);
  const bundle = exportShareableNode(node,{includeResources:true},[],collectShareResources(db,[node]));
  for (const raw of [bundle.json,bundle.shareCode]) {
    const {db:target} = local(t);
    const data = importShareableNode(raw);
    const restored = applySharedResources(target,data.node,data.resources!,data.bindings!);
    const imported = restored.config.skillRefs![0];
    assert.deepEqual(imported.scripts,[file]);
    assert.equal(await runSkill(target,imported,file,['重新运行']),'重新运行');
  }
  for (const name of ['scripts/../test.cjs','scripts/./test.cjs','scripts//test.cjs','scripts/readme.md'])
    assert.throws(() => normalizeWorkflowNode({...node,config:{skillRefs:[{...binding,scripts:[name]}]}}),/脚本/);
});

test('本机纯文本终审对全局和指定 MCP 使用同一检查，空范围不误拦',async t=>{
  const {db,dir} = local(t);
  const {makeLocalModel} = await import('../electron/core/localModels.ts');
  const model = makeLocalModel('http://127.0.0.1:1','text-only','',false);
  const server: McpServerConfig = {id:'catalog',name:'Catalog',transport:'http',url:'http://127.0.0.1:2',enabled:true};
  db.saveConfig({customModels:[model],mcpServers:[server]});
  const node = makeWorkflowNode('delivery_output','end',0,0,'终审',{enableFinalAudit:true,
    finalAuditorChannel:'model',finalAuditorModelSpecId:model.id,allowMcpTools:true});
  const opts: RoleTurnOptions = {db,cwd:dir,slotId:'auditor_algo_core',agyBridgeScriptPath:'',
    purposeTag:'final_audit_astra',systemPrompt:'test',userPrompt:'fixture',writable:false,allowShellCommands:false,allowMcpTools:true,
    binding:{...createDefaultRoleBindings().auditor_algo_core,modelSpecId:model.id,channel:'model'}};
  const fetch = t.mock.method(globalThis,'fetch',async()=>Response.json({choices:[{message:{content:'{"passed":true}'}}]}));
  for (const mcpBindings of [undefined,rules]) {
    node.config.mcpBindings = mcpBindings;
    assert.throws(()=>checkNodeAccess(db,[node],dir),/终审.*启用本机模型工具/);
    await assert.rejects(invokeRoleAgent({...opts,mcpBindings}),/启用本机模型工具/);
  }
  assert.equal(fetch.mock.callCount(),0);
  node.config.mcpBindings = undefined;
  db.saveConfig({mcpServers:[{...server,nodeOnly:true}]});
  assert.doesNotThrow(()=>checkNodeAccess(db,[node],dir));
  assert.equal((await invokeRoleAgent(opts)).finalText,'{"passed":true}');
  db.saveConfig({mcpServers:[server]});
  node.config.allowMcpTools = false;
  assert.doesNotThrow(()=>checkNodeAccess(db,[node],dir));
  assert.equal((await invokeRoleAgent({...opts,allowMcpTools:false})).finalText,'{"passed":true}');
  assert.equal(fetch.mock.callCount(),2);
});

async function rendererFixture(entry: 'App' | 'SettingsModal', api: Record<string, unknown>, props = {}) {
  const { createRequire } = await import('node:module');
  const { build } = await import('esbuild');
  const React = await import('react');
  const bundle = await build({ entryPoints: [entry === 'App' ? 'src/App.tsx' : 'src/components/SettingsModal.tsx'],
    platform: 'node', format: 'cjs', bundle: true, write: false, external: ['react', 'react-dom'],
    loader: { '.css': 'empty' }, logLevel: 'silent', jsx: 'transform',
    jsxFactory: 'capture', jsxFragment: 'Fragment', tsconfigRaw: { compilerOptions: { jsx: 'react' } } });
  const widgets = new Map<string, any>(), state: any[] = [], effects: Function[] = [];
  let cursor = 0, mounted = false;
  const hooks = { ...React, useMemo: (f: Function) => f(), useCallback: (f: Function) => f,
    useRef: (initial: unknown) => {
      const i = cursor++;
      if (!mounted) state[i] = {current:initial};
      return state[i];
    },
    useEffect: (f: Function) => { if (!mounted) effects.push(f); },
    useState: (initial: any) => {
      const i = cursor++;
      if (!mounted) state[i] = typeof initial === 'function' ? initial() : initial;
      return [state[i], (v: any) => { state[i] = typeof v === 'function' ? v(state[i]) : v; }];
    } };
  const capture = (type: any, attrs: any, ...children: any[]) => {
    if (typeof type === 'function') widgets.set(type.name, attrs);
    if (type === 'button') widgets.set(attrs?.role ?? children.filter(c => typeof c === 'string').join('').trim(), attrs);
  };
  const mod = { exports: {} as any };
  const require = createRequire(import.meta.url);
  new Function('module', 'exports', 'require', 'capture', 'Fragment', 'window', bundle.outputFiles[0].text)(
    mod, mod.exports, (key: string) => key === 'react' ? hooks : require(key), capture, React.Fragment, { aiHub: api });
  function show(name: string) {
    cursor = 0;
    widgets.clear();
    mod.exports[entry](props);
    assert.ok(widgets.has(name), name + ' in ' + [...widgets.keys()].join(', '));
    return widgets.get(name);
  }
  mod.exports[entry](props);
  mounted = true;
  effects.forEach(f => f());
  await new Promise(resolve => setImmediate(resolve));
  return show;
}

test('MCP 设置探测只访问草稿，探测失败或取消不保存，明确保存后生效', async t => {
  const { db } = local(t);
  let initialized = 0;
  const { server } = await httpMcpFixture(t, ({ id, method }, res) => {
    if (method === 'notifications/initialized') return void res.writeHead(202).end();
    if (method === 'initialize') initialized++;
    const result = method === 'tools/list' ? { tools: [{ name: 'list_draft' }] } : {};
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  const config = db.saveConfig({ mcpServers: [{ ...server, enabled: false }] });
  let saved = 0, closed = 0, failed = false;
  let result: Awaited<ReturnType<typeof mcpManager.listAllTools>> | undefined;
  let pending!: Promise<void>;
  const onSave = async (data: Parameters<typeof db.saveConfig>[0]) => {
    db.saveConfig(data);
    saved++;
  };
  const probe = (draft: McpServerConfig[]) => {
    const request = (async () => {
      if (failed) throw new Error('模拟探测失败');
      return probeMcpTools(draft);
    })();
    pending = request.then(value => { result = value; }, () => {});
    return request;
  };
  const open = () => rendererFixture('SettingsModal', {
    saveConfig: onSave, listMcpTools: () => probe(db.getConfig().mcpServers), probeMcpTools: probe,
  }, { config, initialTab: 'mcp', builtinModels: [], cliStatuses: [], onSave, onClose: () => { closed++; } });
  for (const failure of [true, false]) {
    failed = failure;
    const show = await open();
    assert.equal(show('switch')['aria-checked'], false);
    show('switch').onClick();
    show('探测已挂载 MCP 工具').onClick();
    await pending;
    assert.equal(show('switch')['aria-checked'], true);
    show('取消').onClick();
    assert.equal(saved, 0);
    assert.equal(db.getConfig().mcpServers[0].enabled, false);
  }
  assert.equal(closed, 2);
  assert.equal(result?.tools[0]?.toolName, 'list_draft');
  const show = await open();
  show('switch').onClick();
  await show('保存并刷新环境').onClick();
  assert.equal(saved, 1);
  assert.equal(db.getConfig().mcpServers[0].enabled, true);
  await mcpManager.listServerTools(server);
  assert.equal(initialized, 2, '探测不能占用或替换任务的 MCP 会话');
});

test('启动回执只清理已发送的内容，保留等待期间的新任务输入', async t => {
  const { db, dir } = local(t);
  const config = db.saveConfig({ lastRepoPath: dir, activeWorkflowGraph: graphWith([]), workflowRouting: 'manual' });
  let finish!: (run: any) => void;
  const requests: any[] = [];
  const show = await rendererFixture('App', {
    getBootstrap: async () => ({ config, runs: [], allModels: [], builtinModels: [], cliStatuses: [] }),
    onRunUpdated: () => {}, onTelemetry: () => {}, onAttentionNeeded: () => {}, onToastClicked: () => {},
    createRun: (payload: any) => new Promise(resolve => { requests.push(payload); finish = resolve; }),
  });
  const composer = () => show('HeroComposer');
  composer().onChangeInstruction('第一项');
  composer().onLaunch();
  const next = composer();
  assert.ok(next.launching);
  next.onChangeInstruction('第二项');
  next.onChangeAttachments([{ name: 'sample.png' }]);
  next.onChangePinnedFiles(['notes.md']);
  next.onAcceptance({ criteria: '保留清单', command: '' });
  assert.equal(requests[0].instruction, '第一项');
  for (const id of ['first', 'next']) {
    finish({ id, repoPath: dir, instruction: requests.at(-1).instruction, workflowGraph: config.activeWorkflowGraph });
    await new Promise(resolve => setImmediate(resolve));
    show('Sidebar').onNewTask();
    const draft = composer();
    const keep = id === 'first';
    assert.equal(draft.instruction, keep ? '第二项' : '');
    assert.deepEqual(draft.attachments, keep ? [{ name: 'sample.png' }] : []);
    assert.deepEqual(draft.pinnedFiles, keep ? ['notes.md'] : []);
    assert.equal(draft.acceptance.criteria, keep ? '保留清单' : '');
    if (keep) draft.onLaunch();
  }
  assert.equal(requests.length, 2);
  assert.equal(requests[1].instruction, '第二项');
});

test('历史任务画布和分享用原项目，切回新任务和库分享仍用草稿', async t => {
  const { db, dir } = local(t);
  const a = path.join(dir, 'A'), b = path.join(dir, 'B');
  mkdirSync(a);
  mkdirSync(b);
  db.upsertSopPlaybook({ ...parseSkillMarkdownToSop('---\nname: inspect\n---\n## 标准步骤\n1. 核对: 标记内容'),
    authorizedForDeepseek: true, projectKey: sopProjectKey(a) });
  const graph = graphWith([nodeSkillCatalog(db, a)[0]]);
  Object.assign(graph.nodes[1].config, { allowMcpTools: false, mcpBindings: [] });
  const draft = { ...graphWith([]), id:'draft' };
  const run = { id:'history', repoPath:a, workflowGraph:graph, instruction:'演练' };
  const config = db.saveConfig({ lastRepoPath:b, activeWorkflowGraph:draft, workflowRouting:'manual' });
  const show = await rendererFixture('App', {
    getBootstrap: async () => ({ config, runs: [run], allModels: [], builtinModels: [], cliStatuses: [] }),
    onRunUpdated: () => {}, onTelemetry: () => {}, onAttentionNeeded: () => {}, onToastClicked: () => {},
  });
  show('Sidebar').onSelectRun(run.id);
  show('ThreadTimeline').onOpenWorkflowSplit();
  const canvas = show('WorkflowCanvas');
  assert.equal(canvas.run.id, run.id);
  canvas.onOpenShare();
  let modal = show('WorkflowShareModal');
  assert.equal(canvas.repoPath, a);
  assert.equal(modal.repoPath, a);
  assert.equal(modal.graph.id, graph.id);
  show('Sidebar').onNewTask();
  modal = show('WorkflowShareModal');
  assert.equal(modal.repoPath, a);
  const resources = collectShareResources(db, modal.graph.nodes, nodeSkillCatalog(db, modal.repoPath));
  const share = exportShareableWorkflow(modal.graph, {includeResources:true},[], resources);
  for (const raw of [share.shareCode, share.json]) {
    const dest = local(t).db;
    const data = importShareableWorkflow(raw);
    applySharedResources(dest, data.graph, data.resources!, data.bindings!);
    assert.equal(dest.listNodeSkills().length, 1);
    assert.equal(data.graph.nodes[1].config.skillRefs![0].id, dest.listNodeSkills()[0].id);
  }
  modal.onClose();
  show('HeroComposer').workflow.onShare();
  modal = show('WorkflowShareModal');
  assert.equal(modal.repoPath, b);
  assert.equal(modal.graph.id, draft.id);
  modal.onClose();
  show('HeroComposer').workflow.onLibrary();
  show('Sidebar').onSelectRun(run.id);
  show('WorkflowLibrary').onShare(draft);
  assert.equal(show('WorkflowShareModal').repoPath, b);
});
