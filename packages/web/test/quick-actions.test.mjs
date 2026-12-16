import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(__dirname, '..');
const req = createRequire(import.meta.url);
const vitePkgPath = req.resolve(path.join(webDir, 'node_modules/vite/package.json'));
const viteReq = createRequire(vitePkgPath);
const { build } = viteReq('esbuild');

async function loadModule(relPath) {
  const res = await build({
    entryPoints: [path.join(webDir, relPath)],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'neutral',
  });
  const code = res.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

const noopCallbacks = {
  onOpenMenu: () => {},
  onOpenPicker: () => {},
  onRun: () => {},
  onContinue: () => {},
  onStop: () => {},
  onCopy: () => {},
  onDelete: () => {},
  onOpenExternal: () => {},
  onEditInputs: () => {},
  onStartRun: () => {},
  onToggleCollapse: () => {},
};

function getNodeBounds(flowNode) {
  const originX = flowNode.origin?.[0] ?? 0;
  const originY = flowNode.origin?.[1] ?? 0;
  const width = flowNode.data.estimatedWidth;
  const height = flowNode.data.estimatedHeight;
  const left = flowNode.position.x - width * originX;
  const top = flowNode.position.y - height * originY;
  return { left, right: left + width, top, bottom: top + height };
}

function assertNoNodeOverlap(flowNodes, label) {
  for (let i = 0; i < flowNodes.length; i++) {
    for (let j = i + 1; j < flowNodes.length; j++) {
      const a = flowNodes[i];
      const b = flowNodes[j];
      const ba = getNodeBounds(a);
      const bb = getNodeBounds(b);
      const overlapsX = ba.left < bb.right && bb.left < ba.right;
      const overlapsY = ba.top < bb.bottom && bb.top < ba.bottom;
      assert.ok(
        !(overlapsX && overlapsY),
        `${label}: nodes ${a.id} (${JSON.stringify(ba)}) and ${b.id} (${JSON.stringify(bb)}) overlap`
      );
    }
  }
}

function makeMixedPipeline() {
  return {
    version: 1,
    id: 'wf_manual_tree',
    name: 'Mixed Pipeline',
    updatedAt: '2026-12-15T00:00:00.000Z',
    nodes: [
      { id: 'root', parentId: null, kind: 'root', title: 'Root', params: {}, createdAt: '' },
      { id: 'raven', parentId: 'root', kind: 'tool', toolId: 'raven', title: 'Raven 工作区', params: {}, runOnce: true, createdAt: '' },
      { id: 'dir_app', parentId: 'raven', kind: 'tool', toolId: 'dir', title: '项目目录: rn-note-publish', params: { path: 'rn-note-publish' }, manualOnly: true, createdAt: '' },
      { id: 'rn_start', parentId: 'dir_app', kind: 'tool', toolId: 'rn', title: 'RN 启动', params: {}, createdAt: '' },
      { id: 'git_commit', parentId: 'dir_app', kind: 'tool', toolId: 'git', title: 'Git 自动提交', params: {}, createdAt: '' },
      { id: 'git_push', parentId: 'git_commit', kind: 'tool', toolId: 'push', title: 'Git 推送远程', params: {}, createdAt: '' },
      { id: 'deploy', parentId: 'dir_app', kind: 'tool', toolId: 'deploy', title: 'Febase 预发部署', params: {}, createdAt: '' },
      { id: 'bugbash', parentId: 'raven', kind: 'tool', toolId: 'doc', title: '创建 Bugbash 文档', params: {}, manualOnly: true, createdAt: '' },
      { id: 't3', parentId: 'raven', kind: 'tool', toolId: 't3', title: 'T3 对话会话', params: {}, createdAt: '' },
      { id: 'mara', parentId: 't3', kind: 'tool', toolId: 'mara', title: 'Mara 自动化测试', params: {}, createdAt: '' },
      { id: 'sync_om', parentId: 'raven', kind: 'tool', toolId: 'sync', title: '同步测试用例到 Overmind', params: {}, manualOnly: true, createdAt: '' },
    ],
  };
}

test('vertical layout keeps auto trunk dead-straight and places manual subtrees in compact right side-rail without overlap', async () => {
  const layout = await loadModule('src/layout.ts');
  const doc = makeMixedPipeline();
  const states = {
    deploy: { status: 'running' },
  };

  const graph = layout.buildMindmapGraph(doc, new Map(), states, noopCallbacks, {
    direction: 'vertical',
  });

  assert.equal(graph.nodes.length, doc.nodes.length);
  assertNoNodeOverlap(graph.nodes, 'vertical-side-rail');

  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  // Auto trunk stays dead-straight at x = 0
  for (const autoId of ['root', 'raven', 't3', 'mara']) {
    assert.equal(byId.get(autoId).position.x, 0, `auto trunk node ${autoId} should sit on x=0`);
    assert.equal(byId.get(autoId).data.isManualSubtree, false);
    assert.equal(byId.get(autoId).data.isSideRailManual, undefined);
  }
  assert.equal(byId.get('raven').data.hasSideRailManualChildren, true);

  // Manual side-rail nodes are compact (28px), left-aligned, and indented by depth
  const dirApp = byId.get('dir_app');
  const rnStart = byId.get('rn_start');
  const gitCommit = byId.get('git_commit');
  const gitPush = byId.get('git_push');
  const bugbash = byId.get('bugbash');
  const syncOm = byId.get('sync_om');

  assert.equal(dirApp.data.isSideRailManual, true);
  assert.equal(dirApp.data.estimatedHeight, 28);
  assert.deepEqual(dirApp.origin, [0, 0]);
  assert.equal(dirApp.position.x, bugbash.position.x);
  assert.equal(dirApp.position.x, syncOm.position.x);
  assert.equal(rnStart.position.x, dirApp.position.x + 20);
  assert.equal(gitCommit.position.x, dirApp.position.x + 20);
  assert.equal(gitPush.position.x, dirApp.position.x + 40);
  assert.ok(dirApp.position.x > getNodeBounds(byId.get('raven')).right);

  // Manual edges use custom orthogonal manualTree edge with dashed stroke
  const rootManualEdge = graph.edges.find((e) => e.target === 'dir_app');
  const nestedManualEdge = graph.edges.find((e) => e.target === 'git_push');
  const autoEdge = graph.edges.find((e) => e.target === 't3');
  assert.equal(rootManualEdge?.type, 'manualTree');
  assert.equal(rootManualEdge?.sourceHandle, 'manual-out');
  assert.equal(rootManualEdge?.targetHandle, 'manual-in');
  assert.equal(nestedManualEdge?.type, 'manualTree');
  assert.equal(nestedManualEdge?.sourceHandle, 'manual-child-out');
  assert.equal(nestedManualEdge?.targetHandle, 'manual-in');
  assert.equal(autoEdge?.type, 'default');
  assert.equal(autoEdge?.style?.strokeDasharray, undefined);

  // Collapsing a manual branch parent hides its descendants cleanly
  const collapsed = layout.buildMindmapGraph(doc, new Map(), states, noopCallbacks, {
    direction: 'vertical',
    collapsedNodeIds: new Set(['dir_app']),
  });
  assertNoNodeOverlap(collapsed.nodes, 'vertical-side-rail-collapsed');
  const collapsedIds = new Set(collapsed.nodes.map((n) => n.id));
  assert.equal(collapsedIds.has('dir_app'), true);
  assert.equal(collapsedIds.has('rn_start'), false);
  assert.equal(collapsedIds.has('git_push'), false);
  assert.equal(collapsed.nodes.find((n) => n.id === 'dir_app')?.data.collapsedCount, 4);
});

test('vertical layout separates consecutive parents that both carry manual side-rail branches without overlap', async () => {
  const layout = await loadModule('src/layout.ts');
  const doc = makeMixedPipeline();
  doc.nodes.push(
    { id: 't3_m1', parentId: 't3', kind: 'tool', toolId: 'doc', title: 'T3 快捷动作 1', params: {}, manualOnly: true, createdAt: '' },
    { id: 't3_m2', parentId: 't3', kind: 'tool', toolId: 'doc', title: 'T3 快捷动作 2', params: {}, manualOnly: true, createdAt: '' }
  );

  const graph = layout.buildMindmapGraph(doc, new Map(), {}, noopCallbacks, {
    direction: 'vertical',
  });
  assertNoNodeOverlap(graph.nodes, 'vertical-multi-parent-side-rail');

  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  assert.ok(
    getNodeBounds(byId.get('t3_m1')).top >= getNodeBounds(byId.get('sync_om')).bottom + 12,
    'second parent side-rail block should sit cleanly below the first parent side-rail block'
  );
});

test('horizontal layout groups auto branches above compact manual branches without overlap', async () => {
  const layout = await loadModule('src/layout.ts');
  const doc = makeMixedPipeline();

  const graph = layout.buildMindmapGraph(doc, new Map(), {}, noopCallbacks, {
    direction: 'horizontal',
  });
  assert.equal(graph.nodes.length, doc.nodes.length);
  assertNoNodeOverlap(graph.nodes, 'horizontal-grouped-manual');

  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  assert.equal(byId.get('dir_app').data.estimatedHeight, 28);
  assert.equal(byId.get('t3').data.estimatedHeight, 34);
  // Auto branch sits above manual branches under the same parent
  assert.ok(
    byId.get('t3').position.y < byId.get('dir_app').position.y,
    'auto sibling should be grouped above manual siblings in horizontal layout'
  );
  assert.ok(
    byId.get('t3').position.y < byId.get('bugbash').position.y,
    'auto sibling should be grouped above manual siblings in horizontal layout'
  );
});

test('clipboard preserves runOnce and manualOnly flags across serialize and parse', async () => {
  const clip = await loadModule('src/clipboard.ts');
  const doc = makeMixedPipeline();
  const env = clip.buildClipboardEnvelope(doc, ['raven', 'bugbash']);
  assert.ok(env);
  const raw = clip.serializeClipboardEnvelope(env);
  const parsed = clip.parseClipboardEnvelope(raw);
  assert.ok(parsed);
  const ravenClip = parsed.nodes.find((n) => n.id === 'raven');
  const manualClip = parsed.nodes.find((n) => n.id === 'bugbash');
  assert.equal(ravenClip?.runOnce, true);
  assert.equal(ravenClip?.manualOnly, undefined);
  assert.equal(manualClip?.manualOnly, true);
  assert.equal(manualClip?.runOnce, undefined);
});
