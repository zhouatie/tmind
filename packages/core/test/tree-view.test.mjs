import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ToolRegistry,
  collectTreeReferencedAssets,
  computeTreeViewStats,
  extractTreeViewFile,
  mutateTreeViewNode,
  readTreeViewFile,
  renderTemplate,
  replaceTreeViewDocument,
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
