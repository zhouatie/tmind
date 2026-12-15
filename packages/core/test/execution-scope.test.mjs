import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ExecutionEngine,
  RunStore,
  ToolRegistry,
  computeRunStatus,
  createEmptyWorkflow,
  createWorkflowRunSnapshot,
  getManualBlockedNodeIds,
  instantiatePastedSubtrees,
  resolveDefaultAutoExecutionScope,
  resolveSelectionExecutionScope,
} from '../dist/index.js';

function withTempHome(fn) {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-scope-test-'));
  process.env.TMIND_HOME = tmpDir;
  return Promise.resolve()
    .then(() => fn(tmpDir))
    .finally(() => {
      if (prevHome === undefined) {
        delete process.env.TMIND_HOME;
      } else {
        process.env.TMIND_HOME = prevHome;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
}

function buildBranchedWorkflow() {
  const doc = createEmptyWorkflow('年报');
  const now = new Date().toISOString();
  doc.nodes.push(
    {
      id: 'raven',
      parentId: 'root',
      kind: 'tool',
      toolId: 'step',
      title: 'Raven 工作区',
      params: { label: 'raven' },
      createdAt: now,
    },
    {
      id: 'dir1',
      parentId: 'raven',
      kind: 'tool',
      toolId: 'step',
      title: '项目目录 1',
      params: { label: 'dir1' },
      manualOnly: true,
      createdAt: now,
    },
    {
      id: 'febase',
      parentId: 'dir1',
      kind: 'tool',
      toolId: 'step',
      title: 'Febase 预发测试部署',
      params: { label: 'febase' },
      createdAt: now,
    },
    {
      id: 'sync',
      parentId: 'raven',
      kind: 'tool',
      toolId: 'step',
      title: '同步测试用例',
      params: { label: 'sync' },
      createdAt: now,
    },
    {
      id: 'midscene',
      parentId: 'sync',
      kind: 'tool',
      toolId: 'step',
      title: 'Midscene 自动化测试',
      params: { label: 'midscene' },
      createdAt: now,
    },
    {
      id: 't3',
      parentId: 'raven',
      kind: 'tool',
      toolId: 'step',
      title: 'T3 对话会话',
      params: { label: 't3' },
      createdAt: now,
    },
    {
      id: 'gen',
      parentId: 't3',
      kind: 'tool',
      toolId: 'step',
      title: '生成测试用例',
      params: { label: 'gen' },
      createdAt: now,
    },
    {
      id: 'mara',
      parentId: 'gen',
      kind: 'tool',
      toolId: 'step',
      title: 'Mara 自动化测试',
      params: { label: 'mara' },
      createdAt: now,
    },
    {
      id: 'helper',
      parentId: 't3',
      kind: 'tool',
      toolId: 'step',
      title: '手动辅助工具',
      params: { label: 'helper' },
      manualOnly: true,
      createdAt: now,
    }
  );
  return doc;
}

test('resolveDefaultAutoExecutionScope and getManualBlockedNodeIds skip manualOnly subtrees', () => {
  const doc = buildBranchedWorkflow();

  const blocked = getManualBlockedNodeIds(doc);
  assert.deepEqual(Array.from(blocked).sort(), ['dir1', 'febase', 'helper']);

  const autoScope = resolveDefaultAutoExecutionScope(doc, 'root');
  assert.deepEqual(autoScope, ['raven', 'sync', 'midscene', 't3', 'gen', 'mara']);

  // Explicitly starting from a manualOnly node includes that node + its non-manual children
  const fromManual = resolveDefaultAutoExecutionScope(doc, 'dir1');
  assert.deepEqual(fromManual, ['dir1', 'febase']);
});

test('resolveSelectionExecutionScope handles single leaf, single branch entry, and multi-select accurately', () => {
  const doc = buildBranchedWorkflow();

  // Single leaf: auto-includes unique ancestor chain
  const singleLeaf = resolveSelectionExecutionScope(doc, ['mara']);
  assert.deepEqual(singleLeaf.includedNodeIds, ['raven', 't3', 'gen', 'mara']);
  assert.deepEqual(singleLeaf.explicitNodeIds, ['mara']);
  assert.deepEqual(singleLeaf.autoAncestorIds, ['raven', 't3', 'gen']);

  // Single branch entry: includes ancestors + self + non-manual descendants (skips manual helper)
  const singleBranch = resolveSelectionExecutionScope(doc, ['t3']);
  assert.deepEqual(singleBranch.includedNodeIds, ['raven', 't3', 'gen', 'mara']);
  assert.deepEqual(singleBranch.explicitNodeIds, ['t3', 'gen', 'mara']);
  assert.deepEqual(singleBranch.autoAncestorIds, ['raven']);

  // Single manualOnly node: explicitly targeted so it IS included along with ancestors & non-manual children
  const singleManual = resolveSelectionExecutionScope(doc, ['dir1']);
  assert.deepEqual(singleManual.includedNodeIds, ['raven', 'dir1', 'febase']);
  assert.deepEqual(singleManual.explicitNodeIds, ['dir1', 'febase']);
  assert.deepEqual(singleManual.autoAncestorIds, ['raven']);

  // Multi-select matching screenshot: Raven + T3 + Gen + Mara -> MUST NOT pull in other Raven branches
  const multiExact = resolveSelectionExecutionScope(doc, ['raven', 't3', 'gen', 'mara']);
  assert.deepEqual(multiExact.includedNodeIds, ['raven', 't3', 'gen', 'mara']);
  assert.deepEqual(multiExact.explicitNodeIds, ['raven', 't3', 'gen', 'mara']);
  assert.deepEqual(multiExact.autoAncestorIds, []);

  // Multi-select of two leaves on different branches -> shared ancestor Raven auto-included once
  const multiLeaves = resolveSelectionExecutionScope(doc, ['mara', 'midscene']);
  assert.deepEqual(multiLeaves.includedNodeIds, ['raven', 'sync', 'midscene', 't3', 'gen', 'mara']);
  assert.deepEqual(multiLeaves.explicitNodeIds, ['midscene', 'mara']);
  assert.deepEqual(multiLeaves.autoAncestorIds, ['raven', 'sync', 't3', 'gen']);
});

test('ExecutionEngine skips manualOnly branches by default and runs exact includedNodeIds when scoped', async () => {
  await withTempHome(async (tmpDir) => {
    const registry = new ToolRegistry(tmpDir);
    const logPath = path.join(tmpDir, 'executed.log');
    registry.installManifest({
      id: 'step',
      name: 'Step',
      category: 'Test',
      mode: 'oneshot',
      params: [{ key: 'label', label: 'Label', type: 'text' }],
      command: `node -e "const fs=require('fs'); fs.appendFileSync(process.argv[1], process.argv[2] + '\\n'); console.log(process.argv[2]);" ${JSON.stringify(logPath)} {{shell:params.label}}`,
    });

    const doc = buildBranchedWorkflow();
    const runStore = new RunStore();
    const engine = new ExecutionEngine(registry);

    // 1. Default run skips manualOnly branches (dir1/febase/helper)
    const run1 = runStore.create(doc, { name: 'Auto Run' });
    const res1 = await engine.runWorkflow(doc, { runId: run1.id });
    assert.equal(res1.ok, true);
    assert.equal(res1.status, 'success');
    const executed1 = fs.readFileSync(logPath, 'utf-8').trim().split('\n');
    assert.deepEqual(executed1.sort(), ['gen', 'mara', 'midscene', 'raven', 'sync', 't3']);
    assert.equal(res1.states.dir1, undefined);
    assert.equal(res1.states.febase, undefined);
    assert.equal(res1.states.helper, undefined);

    // 2. Scoped run executes ONLY Raven -> T3 -> Gen -> Mara and marks run status success
    fs.writeFileSync(logPath, '');
    const scope = resolveSelectionExecutionScope(doc, ['raven', 't3', 'gen', 'mara']);
    const run2 = runStore.create(doc, { name: 'Scoped Run', includedNodeIds: scope.includedNodeIds });
    assert.deepEqual(run2.includedNodeIds, ['raven', 't3', 'gen', 'mara']);
    const res2 = await engine.runWorkflow(doc, {
      runId: run2.id,
      includedNodeIds: run2.includedNodeIds,
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.status, 'success');
    const executed2 = fs.readFileSync(logPath, 'utf-8').trim().split('\n');
    assert.deepEqual(executed2, ['raven', 't3', 'gen', 'mara']);
    assert.equal(res2.states.sync, undefined);
    assert.equal(res2.states.midscene, undefined);

    // 3. In-place scoped branch execution reuses already-completed autoAncestor (raven)
    fs.writeFileSync(logPath, '');
    const branchScope = resolveSelectionExecutionScope(doc, ['midscene']);
    const res3 = await engine.runWorkflow(doc, {
      runId: run2.id,
      includedNodeIds: branchScope.includedNodeIds,
      reuseCompletedNodeIds: branchScope.autoAncestorIds,
    });
    assert.equal(res3.ok, true);
    assert.equal(res3.status, 'success');
    const executed3 = fs.readFileSync(logPath, 'utf-8').trim().split('\n');
    // raven was already success in run2 and in autoAncestorIds -> reused, NOT re-executed!
    assert.deepEqual(executed3, ['sync', 'midscene']);
  });
});

test('computeRunStatus, snapshots, and paste preserve manualOnly and includedNodeIds', () => {
  const doc = buildBranchedWorkflow();

  // Snapshot preserves manualOnly
  const snap = createWorkflowRunSnapshot(doc);
  assert.equal(snap.nodes.find((n) => n.id === 'dir1')?.manualOnly, true);
  assert.equal(snap.nodes.find((n) => n.id === 't3')?.manualOnly, undefined);

  // Paste preserves manualOnly
  const pasted = instantiatePastedSubtrees(doc, 'raven', [
    { id: 'c1', parentId: null, toolId: 'step', title: 'Manual Tool', params: {}, manualOnly: true },
  ]);
  assert.equal(pasted.pastedNodes[0].manualOnly, true);

  // computeRunStatus respects includedNodeIds
  const states = {
    raven: { workflowId: doc.id, nodeId: 'raven', status: 'success', output: '' },
    t3: { workflowId: doc.id, nodeId: 't3', status: 'success', output: '' },
    gen: { workflowId: doc.id, nodeId: 'gen', status: 'success', output: '' },
    mara: { workflowId: doc.id, nodeId: 'mara', status: 'success', output: '' },
  };
  assert.equal(computeRunStatus(doc, states, ['raven', 't3', 'gen', 'mara']), 'success');
  // Without includedNodeIds, sync/midscene are auto nodes that haven't run -> stopped
  assert.equal(computeRunStatus(doc, states), 'stopped');
});

test('ExecutionEngine skips already-succeeded runOnce nodes and preserves runOnce in snapshots and paste', async () => {
  await withTempHome(async (tmpDir) => {
    const logPath = path.join(tmpDir, 'run-once.log');
    const registry = new ToolRegistry(tmpDir);
    registry.installManifest({
      id: 'once-init',
      name: 'Init',
      category: 'Test',
      mode: 'oneshot',
      provides: { token: '{{output.json.token}}' },
      command: `node -e "const fs=require('fs'); fs.appendFileSync(process.argv[1], 'init\\n'); console.log(JSON.stringify({ token: 'tok-99' }));" ${JSON.stringify(logPath)}`,
    });
    registry.installManifest({
      id: 'once-step',
      name: 'Step',
      category: 'Test',
      mode: 'oneshot',
      command: `node -e "const fs=require('fs'); fs.appendFileSync(process.argv[1], 'step:' + process.argv[2] + '\\n'); console.log(process.argv[2]);" ${JSON.stringify(logPath)} {{shell:context.token}}`,
    });

    const doc = createEmptyWorkflow('RunOnce Test');
    const now = new Date().toISOString();
    doc.nodes.push(
      {
        id: 'init',
        parentId: 'root',
        kind: 'tool',
        toolId: 'once-init',
        title: 'Init',
        params: {},
        runOnce: true,
        createdAt: now,
      },
      {
        id: 'step',
        parentId: 'init',
        kind: 'tool',
        toolId: 'once-step',
        title: 'Step',
        params: {},
        createdAt: now,
      }
    );

    const snap = createWorkflowRunSnapshot(doc);
    assert.equal(snap.nodes.find((n) => n.id === 'init')?.runOnce, true);

    const pasted = instantiatePastedSubtrees(doc, 'root', [
      { id: 'c1', parentId: null, toolId: 'once-init', title: 'Init Copy', params: {}, runOnce: true },
    ]);
    assert.equal(pasted.pastedNodes[0].runOnce, true);
    assert.equal(pasted.pastedNodes[0].manualOnly, undefined);

    const engine = new ExecutionEngine(registry);
    const runStore = new RunStore();
    const run = runStore.create(doc, { name: 'RunOnce 1' });

    const r1 = await engine.runWorkflow(doc, { runId: run.id });
    assert.equal(r1.ok, true);
    assert.deepEqual(fs.readFileSync(logPath, 'utf-8').trim().split('\n'), ['init', 'step:tok-99']);

    // Second run skips init (runOnce) while still passing context.token to step
    const r2 = await engine.runWorkflow(doc, { runId: run.id });
    assert.equal(r2.ok, true);
    assert.deepEqual(fs.readFileSync(logPath, 'utf-8').trim().split('\n'), [
      'init',
      'step:tok-99',
      'step:tok-99',
    ]);
  });
});
