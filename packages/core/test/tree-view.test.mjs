import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ExecutionEngine,
  ToolRegistry,
  collectTreeReferencedAssets,
  computeTreeViewStats,
  extractTreeViewFile,
  mutateTreeViewNode,
  readTreeViewFile,
  renderTemplate,
  replaceTreeViewDocument,
  settleRunningTreeViewNodes,
  updateTreeViewSelection,
  validateToolManifest,
} from '../dist/index.js';

function makeTmpDir(prefix = 'tmind-tree-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sampleTree(screenshotPath = '') {
  return {
    version: 1,
    title: '年报发布 测试用例',
    root: {
      id: 'root',
      kind: 'root',
      title: '年报发布',
      enabled: true,
      children: [
        {
          id: 'entry-1',
          kind: 'entry',
          title: '主页面分享浮层',
          enabled: true,
          children: [
            {
              id: 'case-1',
              kind: 'case',
              title: '笔记渠道置顶',
              enabled: true,
              children: [
                { id: 's1', kind: 'step', title: '打开分享浮层', status: 'passed', enabled: true },
                {
                  id: 'a1',
                  kind: 'assert',
                  title: '云音乐笔记排首位',
                  status: 'failed',
                  enabled: true,
                  ...(screenshotPath ? { screenshotPath } : {}),
                },
              ],
            },
            {
              id: 'case-2',
              kind: 'case',
              title: '红点关闭降级',
              enabled: true,
              children: [
                { id: 's2', kind: 'step', title: '关闭开关再打开', status: 'pending', enabled: true },
              ],
            },
          ],
        },
      ],
    },
  };
}

test('validateToolManifest preserves optional treeViewFile and treeViewSyncCommand', async () => {
  const manifest = validateToolManifest({
    id: 'demo-tree',
    name: 'Demo Tree',
    category: '测试',
    mode: 'oneshot',
    command: 'echo ok',
    treeViewFile: '{{output.json.treeViewFile || context.treeViewFile}}',
    treeViewEditable: true,
    treeViewSyncLabel: '同步到远程',
    treeViewSyncCommand: 'echo "synced:{{context.treeViewFile}}"',
  });
  assert.equal(manifest.treeViewFile, '{{output.json.treeViewFile || context.treeViewFile}}');
  assert.equal(manifest.treeViewEditable, true);
  assert.equal(manifest.treeViewSyncLabel, '同步到远程');
  assert.equal(manifest.treeViewSyncCommand, 'echo "synced:{{context.treeViewFile}}"');

  const extracted = extractTreeViewFile(
    manifest,
    { id: 'n1', parentId: 'root', kind: 'tool', toolId: 'demo-tree', title: 'Demo', params: {}, createdAt: '' },
    {},
    { treeViewFile: '/tmp/from-ctx.json' },
    ''
  );
  assert.equal(extracted, '/tmp/from-ctx.json');

  const registry = new ToolRegistry(process.cwd());
  const syncRes = await registry.runTreeViewSync(manifest, {
    params: {},
    context: { treeViewFile: '/tmp/from-ctx.json' },
  });
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.output, 'synced:/tmp/from-ctx.json');
});

test('readTreeViewFile, updateTreeViewSelection cascade, stats, and referenced assets', () => {
  const tmpDir = makeTmpDir();
  try {
    const shotPath = path.join(tmpDir, 'fail.png');
    fs.writeFileSync(shotPath, 'png');
    const filePath = path.join(tmpDir, 'cases.tree.json');
    fs.writeFileSync(filePath, JSON.stringify(sampleTree(shotPath), null, 2), 'utf-8');

    const loaded = readTreeViewFile(filePath);
    assert.equal(loaded.exists, true);
    assert.ok(loaded.tree);
    assert.equal(loaded.stats.totalLeaves, 3);
    assert.equal(loaded.stats.enabledLeaves, 3);
    assert.equal(loaded.stats.passed, 1);
    assert.equal(loaded.stats.failed, 1);
    assert.equal(loaded.stats.pending, 1);

    const assets = collectTreeReferencedAssets(loaded.tree, tmpDir);
    assert.equal(assets.has(path.resolve(shotPath)), true);

    // Disable case-1 branch -> cascades to s1 and a1
    const updated = updateTreeViewSelection(filePath, {
      nodeId: 'case-1',
      enabled: false,
      cascade: true,
    });
    assert.equal(updated.stats.totalLeaves, 3);
    assert.equal(updated.stats.enabledLeaves, 1);
    assert.equal(updated.stats.skipped, 2);
    assert.equal(updated.stats.pending, 1);

    // Disable entire entry-1 -> root becomes disabled too
    const allOff = updateTreeViewSelection(filePath, {
      nodeId: 'entry-1',
      enabled: false,
      cascade: true,
    });
    assert.equal(allOff.stats.enabledLeaves, 0);
    assert.equal(allOff.tree.root.enabled, false);

    // Re-enable case-2 -> ancestor entry-1 and root re-enable automatically
    const oneOn = updateTreeViewSelection(filePath, {
      nodeId: 'case-2',
      enabled: true,
      cascade: true,
    });
    assert.equal(oneOn.stats.enabledLeaves, 1);
    assert.equal(oneOn.tree.root.enabled, true);
    assert.equal(computeTreeViewStats(oneOn.tree).enabledLeaves, 1);

    // Inline edit: update title, add step, delete step
    const updatedNode = mutateTreeViewNode(filePath, {
      action: 'update',
      nodeId: 's2',
      title: '真机打开评论区查看昵称',
      description: '已登录测试账号',
    });
    assert.equal(
      updatedNode.tree.root.children[0].children[1].children[0].title,
      '真机打开评论区查看昵称'
    );

    const added = mutateTreeViewNode(filePath, {
      action: 'addChild',
      parentId: 'case-2',
      title: '昵称颜色符合预期',
      kind: 'assert',
      afterId: 's2',
    });
    assert.ok(added.affectedNodeId);
    assert.equal(added.tree.root.children[0].children[1].children.length, 2);
    assert.equal(added.tree.root.children[0].children[1].children[1].id, added.affectedNodeId);

    // Move newly added assert up above s2 and back down
    const movedUp = mutateTreeViewNode(filePath, {
      action: 'move',
      nodeId: added.affectedNodeId,
      direction: 'up',
    });
    assert.deepEqual(
      movedUp.tree.root.children[0].children[1].children.map((c) => c.id),
      [added.affectedNodeId, 's2']
    );

    const movedDown = mutateTreeViewNode(filePath, {
      action: 'move',
      nodeId: added.affectedNodeId,
      direction: 'down',
    });
    assert.deepEqual(
      movedDown.tree.root.children[0].children[1].children.map((c) => c.id),
      ['s2', added.affectedNodeId]
    );

    const deleted = mutateTreeViewNode(filePath, {
      action: 'delete',
      nodeId: added.affectedNodeId,
    });
    assert.equal(deleted.tree.root.children[0].children[1].children.length, 1);

    // Replace/restore tree document atomically
    const restored = replaceTreeViewDocument(filePath, sampleTree(shotPath));
    assert.equal(restored.stats.totalLeaves, 3);
    assert.equal(restored.stats.enabledLeaves, 3);
    assert.equal(restored.tree.root.children[0].children[1].children[0].title, '关闭开关再打开');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('renderTemplate supports tree target scope variables for generic follow-up commands', () => {
  const cmd = renderTemplate(
    'tool refine --id {{shell:tree.nodeId}} --title {{shell:tree.nodeTitle}} --path {{shell:tree.nodePath}} --msg {{shell:input}}',
    {
      params: {},
      context: {},
      parent: { output: '', outputFile: '' },
      node: { id: 'n1', title: 'Test' },
      tree: {
        nodeId: 'entry-1-case-2',
        nodeTitle: '红点关闭降级',
        nodePath: '主页面分享浮层 / 红点关闭降级',
      },
      input: '补充弱网兜底断言',
    }
  );
  assert.equal(
    cmd,
    "tool refine --id 'entry-1-case-2' --title '红点关闭降级' --path '主页面分享浮层 / 红点关闭降级' --msg '补充弱网兜底断言'"
  );
});

test('settleRunningTreeViewNodes reverts stale running leaves, clears startedAt, and recomputes rollups', () => {
  const tmpDir = makeTmpDir();
  try {
    const filePath = path.join(tmpDir, 'stale-running.tree.json');
    const doc = {
      version: 1,
      title: '抽奖任务弹窗 测试用例',
      customMeta: 'keep-me',
      root: {
        id: 'root',
        kind: 'root',
        title: '抽奖任务弹窗',
        status: 'running',
        enabled: true,
        children: [
          {
            id: 'entry-1',
            kind: 'entry',
            title: '话题详情页',
            status: 'running',
            enabled: true,
            children: [
              {
                id: 'case-1',
                kind: 'case',
                title: '无抽奖机会',
                status: 'running',
                enabled: true,
                children: [
                  { id: 's1', kind: 'step', title: '前置步骤', status: 'passed', enabled: true, durationMs: 1200 },
                  {
                    id: 's2',
                    kind: 'step',
                    title: '进入活动话题详情页',
                    status: 'running',
                    startedAt: '2026-12-13T14:00:00.000Z',
                    enabled: true,
                  },
                ],
              },
              {
                id: 'case-2',
                kind: 'case',
                title: '已失败场景',
                status: 'failed',
                enabled: true,
                children: [
                  { id: 's3', kind: 'step', title: '点击按钮', status: 'failed', error: 'timeout', enabled: true },
                ],
              },
            ],
          },
        ],
      },
    };
    fs.writeFileSync(filePath, JSON.stringify(doc, null, 2), 'utf-8');

    const res = settleRunningTreeViewNodes(filePath);
    assert.equal(res.changed, true);
    assert.equal(res.exists, true);
    assert.equal(res.stats.running, 0);
    assert.equal(res.stats.passed, 1);
    assert.equal(res.stats.failed, 1);
    assert.equal(res.stats.pending, 1);

    const disk = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    assert.equal(disk.customMeta, 'keep-me');
    assert.equal(disk.root.status, 'failed');
    assert.equal(disk.root.children[0].status, 'failed');
    assert.equal(disk.root.children[0].children[0].status, 'pending');
    assert.equal(disk.root.children[0].children[0].children[0].status, 'passed');
    assert.equal(disk.root.children[0].children[0].children[1].status, 'pending');
    assert.equal(disk.root.children[0].children[0].children[1].startedAt, undefined);

    // Second call is an idempotent no-op
    const prevUpdatedAt = disk.updatedAt;
    const second = settleRunningTreeViewNodes(filePath);
    assert.equal(second.changed, false);
    assert.equal(second.stats.running, 0);
    assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf-8')).updatedAt, prevUpdatedAt);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ExecutionEngine.stopNode settles stale running treeView nodes and emits tree:updated', async () => {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = makeTmpDir('tmind-stop-tree-');
  process.env.TMIND_HOME = tmpDir;
  const treeFile = path.join(tmpDir, 'live.tree.json');
  try {
    fs.writeFileSync(
      treeFile,
      JSON.stringify({
        version: 1,
        title: 'Live Tree',
        root: {
          id: 'root',
          kind: 'root',
          title: 'Live Tree',
          status: 'running',
          enabled: true,
          children: [
            {
              id: 's1',
              kind: 'step',
              title: '步骤一',
              status: 'running',
              startedAt: new Date().toISOString(),
              enabled: true,
            },
          ],
        },
      }),
      'utf-8'
    );

    const registry = new ToolRegistry(tmpDir);
    registry.installManifest({
      id: 'slow-tree',
      name: 'Slow Tree Tool',
      category: '测试',
      mode: 'oneshot',
      treeViewFile: treeFile,
      command: 'sleep 30',
    });

    const engine = new ExecutionEngine(registry, tmpDir);
    const treeEvents = [];
    engine.on('tree:updated', (payload) => treeEvents.push(payload));

    const workflowDoc = {
      id: 'wf-stop-tree',
      name: 'Stop Tree Test',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [
        { id: 'root', parentId: null, kind: 'root', title: 'Root', params: {}, createdAt: '' },
        {
          id: 'n1',
          parentId: 'root',
          kind: 'tool',
          toolId: 'slow-tree',
          title: 'Slow Tree',
          params: {},
          createdAt: '',
        },
      ],
    };

    const runPromise = engine.runNode(workflowDoc, 'n1', {
      baseContext: { treeViewFile: treeFile },
    });

    await new Promise((r) => setTimeout(r, 150));
    assert.equal(engine.hasRunningNodeForTreeFile(treeFile), true);

    await engine.stopNode('wf-stop-tree', 'n1');
    await runPromise;

    assert.equal(engine.hasRunningNodeForTreeFile(treeFile), false);
    const after = readTreeViewFile(treeFile);
    assert.equal(after.stats.running, 0);
    assert.equal(after.stats.pending, 1);
    assert.equal(after.tree.root.children[0].startedAt, undefined);
    assert.ok(treeEvents.length >= 1);
    assert.equal(treeEvents[treeEvents.length - 1].stats.running, 0);
  } finally {
    if (prevHome === undefined) {
      delete process.env.TMIND_HOME;
    } else {
      process.env.TMIND_HOME = prevHome;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('readTreeViewFile preserves runner metadata and settleRunningTreeViewNodes clears unstarted runner', () => {
  const tmpDir = makeTmpDir();
  try {
    const filePath = path.join(tmpDir, 'runners.tree.json');
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        title: '多模拟器执行树',
        root: {
          id: 'root',
          kind: 'root',
          title: '多模拟器执行树',
          status: 'running',
          enabled: true,
          children: [
            {
              id: 'case-1',
              kind: 'case',
              title: '场景一',
              status: 'passed',
              runner: 'MBP · iPhone 16 Pro',
              runnerUrl: 't3://thread/t1',
              enabled: true,
              children: [
                { id: 'c1-s1', kind: 'step', title: '步骤 1', status: 'passed', enabled: true },
              ],
            },
            {
              id: 'case-2',
              kind: 'case',
              title: '场景二（刚认领尚未跑完步骤）',
              status: 'running',
              startedAt: '2026-12-19T10:00:00.000Z',
              runner: 'Mac mini · iPhone 16',
              runnerUrl: 't3://thread/t2',
              enabled: true,
              children: [
                { id: 'c2-s1', kind: 'step', title: '步骤 1', status: 'pending', enabled: true },
              ],
            },
          ],
        },
      }),
      'utf-8'
    );

    const loaded = readTreeViewFile(filePath);
    assert.equal(loaded.tree.root.children[0].runner, 'MBP · iPhone 16 Pro');
    assert.equal(loaded.tree.root.children[0].runnerUrl, 't3://thread/t1');
    assert.equal(loaded.tree.root.children[1].runner, 'Mac mini · iPhone 16');

    const settled = settleRunningTreeViewNodes(filePath);
    assert.equal(settled.changed, true);
    assert.equal(settled.tree.root.children[0].status, 'passed');
    assert.equal(settled.tree.root.children[0].runner, 'MBP · iPhone 16 Pro');
    assert.equal(settled.tree.root.children[1].status, 'pending');
    assert.equal(settled.tree.root.children[1].runner, undefined);
    assert.equal(settled.tree.root.children[1].runnerUrl, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ExecutionEngine.runNode preserves isolated tree-select file on rerun and uses upstream tree when refreshed', async () => {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = makeTmpDir();
  process.env.TMIND_HOME = path.join(tmpDir, '.tmind');
  try {
    const upstreamTree = path.join(tmpDir, 'upstream.tree.json');
    const run1Tree = path.join(tmpDir, 'run1.progress.tree.json');
    const run2Tree = path.join(tmpDir, 'run2.progress.tree.json');
    const run3Tree = path.join(tmpDir, 'run3.progress.tree.json');

    const treeData = {
      version: 1,
      title: '导图测试',
      root: {
        id: 'root',
        kind: 'root',
        title: '导图测试',
        status: 'pending',
        enabled: true,
        children: [
          { id: 'c1', kind: 'case', title: '用例1', status: 'pending', enabled: true },
          { id: 'c2', kind: 'case', title: '用例2', status: 'pending', enabled: true },
        ],
      },
    };
    fs.writeFileSync(upstreamTree, JSON.stringify(treeData, null, 2), 'utf-8');
    // Set upstream mtime slightly in the past so isolated run1 tree is clearly newer
    const past = new Date(Date.now() - 10_000);
    fs.utimesSync(upstreamTree, past, past);

    const recordFile = path.join(tmpDir, 'received-tree-files.txt');
    const runnerScript = path.join(tmpDir, 'fake-runner.mjs');
    fs.writeFileSync(
      runnerScript,
      `
import fs from 'node:fs';
const inputTree = process.argv[2];
const outTree = process.argv[3];
fs.appendFileSync(${JSON.stringify(recordFile)}, inputTree + '\\n', 'utf-8');
fs.copyFileSync(inputTree, outTree);
if (process.env.TMIND_CONTEXT_FILE) {
  fs.writeFileSync(process.env.TMIND_CONTEXT_FILE, JSON.stringify({ treeViewFile: outTree }), 'utf-8');
}
console.log(JSON.stringify({ ok: true, treeViewFile: outTree }));
`,
      'utf-8'
    );

    const toolManifest = {
      id: 'selectable-runner',
      name: 'Selectable Runner',
      description: 'Test selectable tree rerun',
      category: 'test',
      mode: 'oneshot',
      scope: 'global',
      treeViewSelectable: true,
      treeViewFile: '{{output.json.treeViewFile || output.context.treeViewFile || context.treeViewFile}}',
      provides: {
        treeViewFile: '{{output.json.treeViewFile || output.context.treeViewFile}}',
      },
      params: [{ key: 'outTree', label: 'Out Tree', type: 'text' }],
      command: `node ${JSON.stringify(runnerScript)} {{shell:context.treeViewFile}} {{shell:params.outTree}}`,
    };

    const registry = {
      async listTools() {
        return [{ manifest: toolManifest, available: true, source: 'test' }];
      },
    };
    const engine = new ExecutionEngine(registry);

    const workflowDoc = {
      id: 'wf-rerun-tree',
      name: 'Rerun Tree Test',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [
        { id: 'root', parentId: null, kind: 'root', title: 'Root', params: {}, createdAt: '' },
        {
          id: 'n1',
          parentId: 'root',
          kind: 'tool',
          toolId: 'selectable-runner',
          title: 'Runner',
          params: { outTree: run1Tree },
          createdAt: '',
        },
      ],
    };

    // Attempt 1: receives upstreamTree, writes isolated run1Tree
    const r1 = await engine.runNode(workflowDoc, 'n1', {
      runId: 'run_test',
      baseContext: { treeViewFile: upstreamTree },
    });
    assert.equal(r1.status, 'success');
    assert.equal(r1.treeViewFile, run1Tree);

    // User runs tree-select on n1 (mutates run1Tree to disable c1, keep only c2)
    updateTreeViewSelection(run1Tree, { nodeId: 'c1', enabled: false, cascade: true });
    const afterSelect = new Date(Date.now() - 5_000);
    fs.utimesSync(run1Tree, afterSelect, afterSelect);

    // Attempt 2: rerun n1 -> MUST inherit run1Tree (with c1 disabled), NOT upstreamTree
    const r2 = await engine.runNode(workflowDoc, 'n1', {
      runId: 'run_test',
      baseContext: { treeViewFile: upstreamTree },
      paramOverrides: { outTree: run2Tree },
    });
    assert.equal(r2.status, 'success');
    assert.equal(r2.treeViewFile, run2Tree);
    const run2Parsed = readTreeViewFile(run2Tree);
    assert.equal(run2Parsed.tree.root.children[0].enabled, false);
    assert.equal(run2Parsed.tree.root.children[1].enabled, true);

    // Now upstreamTree is regenerated (newer mtime than run2Tree)
    fs.writeFileSync(upstreamTree, JSON.stringify(treeData, null, 2), 'utf-8');
    const future = new Date(Date.now() + 5_000);
    fs.utimesSync(upstreamTree, future, future);

    // Attempt 3: rerun n1 -> MUST pick up fresh upstreamTree (both c1 & c2 enabled)
    const r3 = await engine.runNode(workflowDoc, 'n1', {
      runId: 'run_test',
      baseContext: { treeViewFile: upstreamTree },
      paramOverrides: { outTree: run3Tree },
    });
    assert.equal(r3.status, 'success');
    const run3Parsed = readTreeViewFile(run3Tree);
    assert.equal(run3Parsed.tree.root.children[0].enabled, true);
    assert.equal(run3Parsed.tree.root.children[1].enabled, true);

    const received = fs.readFileSync(recordFile, 'utf-8').trim().split('\n');
    assert.deepEqual(received, [upstreamTree, run1Tree, upstreamTree]);
  } finally {
    if (prevHome === undefined) {
      delete process.env.TMIND_HOME;
    } else {
      process.env.TMIND_HOME = prevHome;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
