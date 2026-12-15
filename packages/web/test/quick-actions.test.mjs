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
  onOpenQuickActions: () => {},
};

function makeMixedPipeline() {
  return {
    version: 1,
    id: 'wf_quick',
    name: 'Mixed Pipeline',
    updatedAt: '2026-12-15T00:00:00.000Z',
    nodes: [
      { id: 'root', parentId: null, kind: 'root', title: 'Root', params: {}, createdAt: '' },
      { id: 'raven', parentId: 'root', kind: 'tool', toolId: 'raven', title: 'Raven 工作区', params: {}, runOnce: true, createdAt: '' },
      // Manual leaf 1
      { id: 'add_repo', parentId: 'raven', kind: 'tool', toolId: 'repo', title: '添加仓库', params: {}, manualOnly: true, createdAt: '' },
      // Manual chain: dir -> [deploy, rn_start]
      { id: 'dir_app', parentId: 'raven', kind: 'tool', toolId: 'dir', title: '项目目录: rn-note-publish', params: { path: 'rn-note-publish' }, manualOnly: true, createdAt: '' },
      { id: 'deploy', parentId: 'dir_app', kind: 'tool', toolId: 'deploy', title: 'Febase 预发部署', params: {}, createdAt: '' },
      { id: 'rn_start', parentId: 'dir_app', kind: 'tool', toolId: 'rn', title: 'RN 启动', params: {}, createdAt: '' },
      // Main auto branch
      { id: 't3', parentId: 'raven', kind: 'tool', toolId: 't3', title: 'T3 对话会话', params: {}, createdAt: '' },
      { id: 'mara', parentId: 't3', kind: 'tool', toolId: 'mara', title: 'Mara 测试', params: {}, createdAt: '' },
    ],
  };
}

test('collectQuickActionsForParent flattens leaves and compresses manual chains with context labels', async () => {
  const qa = await loadModule('src/quick-actions.ts');
  const doc = makeMixedPipeline();
  const toolsById = new Map([
    ['dir', { id: 'dir', name: '项目目录', category: 'Dir', mode: 'oneshot', command: 'true', titleTemplate: '项目目录: {{params.path}}' }],
    ['deploy', { id: 'deploy', name: 'Febase 预发部署', category: 'Deploy', mode: 'oneshot', command: 'true' }],
    ['rn', { id: 'rn', name: 'RN 启动', category: 'Dev', mode: 'daemon', command: 'true' }],
    ['repo', { id: 'repo', name: '添加仓库', category: 'Git', mode: 'oneshot', command: 'true' }],
  ]);

  const entries = qa.collectQuickActionsForParent(doc, 'raven', toolsById, {
    deploy: { status: 'running' },
  });

  assert.equal(entries.length, 3);
  assert.deepEqual(
    entries.map((e) => e.id),
    ['add_repo', 'deploy', 'rn_start']
  );
  assert.equal(entries[0].contextLabel, undefined);
  assert.deepEqual(entries[0].chainNodeIds, ['add_repo']);

  assert.equal(entries[1].title, 'Febase 预发部署');
  assert.equal(entries[1].contextLabel, 'rn-note-publish');
  assert.deepEqual(entries[1].chainNodeIds, ['dir_app', 'deploy']);
  assert.equal(entries[1].status, 'running');

  assert.equal(entries[2].title, 'RN 启动');
  assert.equal(entries[2].contextLabel, 'rn-note-publish');
  assert.deepEqual(entries[2].chainNodeIds, ['dir_app', 'rn_start']);

  const summary = qa.summarizeQuickActionsForParent(doc, 'raven', toolsById, {
    deploy: { status: 'running' },
  });
  assert.equal(summary.actionCount, 3);
  assert.equal(summary.totalNodeCount, 4);
  assert.equal(summary.status, 'running');

  assert.equal(qa.findManualAnchorParentId(doc, 'deploy'), 'raven');
  assert.equal(qa.findManualAnchorParentId(doc, 'add_repo'), 'raven');
  assert.equal(qa.findManualAnchorParentId(doc, 't3'), null);
});

test('selectVisibleQuickActions prioritizes active/failed actions into top 3 slots while preserving order', async () => {
  const qa = await loadModule('src/quick-actions.ts');
  const entries = [
    { id: 'a', title: 'A', status: 'idle' },
    { id: 'b', title: 'B', status: 'idle' },
    { id: 'c', title: 'C', status: 'idle' },
    { id: 'd', title: 'D', status: 'running' },
    { id: 'e', title: 'E', status: 'failed' },
  ];
  const { visible, overflowCount } = qa.selectVisibleQuickActions(entries, 3);
  assert.deepEqual(
    visible.map((e) => e.id),
    ['a', 'd', 'e']
  );
  assert.equal(overflowCount, 2);
});

test('buildMindmapGraph folds manual branches into Plan A satellites with collision-free spacing and respects per-parent expansion', async () => {
  const layout = await loadModule('src/layout.ts');
  const doc = makeMixedPipeline();
  const states = {
    deploy: { status: 'running' },
  };

  for (const direction of ['horizontal', 'vertical']) {
    const foldedGraph = layout.buildMindmapGraph(doc, new Map(), states, noopCallbacks, {
      direction,
      showManualBranches: false,
    });

    assert.deepEqual(
      foldedGraph.nodes.map((n) => n.id).sort(),
      ['mara', 'raven', 'root', 't3']
    );

    const ravenNode = foldedGraph.nodes.find((n) => n.id === 'raven');
    assert.equal(ravenNode.data.quickActionsCount, 3);
    assert.equal(ravenNode.data.quickActionsStatus, 'running');
    assert.equal(ravenNode.data.quickActionsExpanded, false);
    assert.equal(ravenNode.data.quickActionsEntries.length, 3);
    assert.equal(ravenNode.data.hasChildren, true);

    if (direction === 'horizontal') {
      // Single-child main trunk stays dead-straight horizontally
      const t3Node = foldedGraph.nodes.find((n) => n.id === 't3');
      assert.equal(ravenNode.position.y, t3Node.position.y);
    }

    // Expanding just 'raven' reveals manual branches on canvas while keeping capsule metadata
    const expandedParentGraph = layout.buildMindmapGraph(doc, new Map(), states, noopCallbacks, {
      direction,
      showManualBranches: false,
      expandedManualParentIds: new Set(['raven']),
    });
    assert.deepEqual(
      expandedParentGraph.nodes.map((n) => n.id).sort(),
      ['add_repo', 'deploy', 'dir_app', 'mara', 'raven', 'rn_start', 'root', 't3']
    );
    const ravenExpanded = expandedParentGraph.nodes.find((n) => n.id === 'raven');
    assert.equal(ravenExpanded.data.quickActionsCount, 3);
    assert.equal(ravenExpanded.data.quickActionsExpanded, true);
  }
});

test('clipboard preserves runOnce flag across serialize and parse', async () => {
  const clip = await loadModule('src/clipboard.ts');
  const doc = makeMixedPipeline();
  const env = clip.buildClipboardEnvelope(doc, ['raven']);
  assert.ok(env);
  const raw = clip.serializeClipboardEnvelope(env);
  const parsed = clip.parseClipboardEnvelope(raw);
  assert.ok(parsed);
  const ravenClip = parsed.nodes.find((n) => n.id === 'raven');
  assert.equal(ravenClip?.runOnce, true);
  assert.equal(ravenClip?.manualOnly, undefined);
});
