import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { assertRunnableWorkflow } from '../electron/core/graphEngine.ts';
import { exportShareableWorkflow, importShareableWorkflow } from '../electron/core/workflowGraph.ts';

test('工作流索引与示例一一对应，投稿可以离线导入并保持演练边界', () => {
  const docs = path.resolve('docs');
  const directory = path.join(docs, 'examples');
  const catalog = JSON.parse(fs.readFileSync(path.join(docs, 'workflows', 'index.json'), 'utf8'));
  const guide = fs.readFileSync(path.join(docs, 'workflows', 'README.md'), 'utf8');
  assert.equal(catalog.version, 1);
  const files = new Set<string>();
  const ids = new Set<string>();
  for (const entry of catalog.workflows) {
    assert.match(entry.file, /^[a-z0-9-]+\.trio\.json$/);
    assert.ok(!files.has(entry.file) && !ids.has(entry.id), '索引重复');
    files.add(entry.file);
    ids.add(entry.id);
    assert.equal(entry.mode, 'dry_run_sim');
    assert.ok(entry.author?.trim() && entry.prompt?.trim() && entry.tags?.length);
    assert.ok(guide.includes('[' + entry.name + '](../examples/' + entry.file + ')'));
    const file = path.join(directory, entry.file);
    assert.ok(fs.lstatSync(file).isFile());
    const { graph, warnings } = importShareableWorkflow(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(warnings, []);
    assertRunnableWorkflow(graph);
    assert.equal(graph.id, entry.id);
    assert.equal(graph.name, entry.name);
    assert.equal(graph.nodes.length, entry.nodes);
    assert.equal(graph.edges.length, entry.edges);
    assert.equal(graph.nodes.some(node => node.config.requireHumanApproval), entry.approval);
    for (const { config, title } of graph.nodes) {
      if (config.modelSpecId) assert.equal(config.channel, 'dry_run_sim', title);
      assert.ok(!config.enableFinalAudit && !config.autoMergeOnPass && !config.allowMcpTools, title);
      assert.ok(!config.commands?.length && !config.postVerifyCommands?.length && !config.usePlanVerificationCommands, title);
    }
    assert.deepEqual(importShareableWorkflow(exportShareableWorkflow(graph).shareCode).graph, graph);
  }
  assert.ok(ids.size > 0);
  assert.deepEqual([...files].sort(), fs.readdirSync(directory).filter(file => file.endsWith('.trio.json')).sort());
});
