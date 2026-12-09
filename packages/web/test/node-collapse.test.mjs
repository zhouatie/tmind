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

function makeTreeWorkflow() {
  return {
    id: 'wf_collapse',
    name: 'Collapse Test',
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    nodes: [
      { id: 'root', parentId: null, kind: 'root', title: 'Root', params: {} },
      { id: 'a', parentId: 'root', kind: 'tool', title: 'Branch A', params: {} },
      { id: 'a1', parentId: 'a', kind: 'tool', title: 'A1', params: {} },
      { id: 'a1a', parentId: 'a1', kind: 'tool', title: 'A1a', params: {} },
      { id: 'a2', parentId: 'a', kind: 'tool', title: 'A2', params: {} },
      { id: 'b', parentId: 'root', kind: 'tool', title: 'Branch B', params: {} },
      { id: 'b1', parentId: 'b', kind: 'tool', title: 'B1', params: {} },
    ],
  };
}

test('toggleNodeCollapsed toggles only target parent and preserves nested/sibling states', async () => {
  const mod = await loadModule('src/node-collapse.ts');

  const s0 = new Set(['a1', 'b']);
  const s1 = mod.toggleNodeCollapsed(s0, 'a');
  assert.deepEqual([...s1].sort(), ['a', 'a1', 'b']);
  // Original set is untouched
  assert.deepEqual([...s0].sort(), ['a1', 'b']);

  const s2 = mod.toggleNodeCollapsed(s1, 'a');
  assert.deepEqual([...s2].sort(), ['a1', 'b']);
});

test('buildMindmapGraph hides collapsed subtrees, preserves nested collapse state, and reports hidden count and priority status', async () => {
  const layout = await loadModule('src/layout.ts');
  const doc = makeTreeWorkflow();
  const states = {
    a1: { status: 'running' },
    a1a: { status: 'waiting' },
    a2: { status: 'failed' },
    b1: { status: 'success' },
  };

  for (const direction of ['horizontal', 'vertical']) {
    // Collapse 'a' while 'a1' is also individually collapsed
    const collapsed = new Set(['a', 'a1', 'b1']); // 'b1' is a leaf and should be ignored
    const graph = layout.buildMindmapGraph(doc, new Map(), states, noopCallbacks, {
      direction,
      collapsedNodeIds: collapsed,
    });

    const nodeIds = graph.nodes.map((n) => n.id).sort();
    assert.deepEqual(nodeIds, ['a', 'b', 'b1', 'root']);
    assert.deepEqual(
      graph.edges.map((e) => e.id).sort(),
      ['b->b1', 'root->a', 'root->b']
    );

    const nodeA = graph.nodes.find((n) => n.id === 'a');
    assert.equal(nodeA.data.hasChildren, true);
    assert.equal(nodeA.data.isCollapsed, true);
    assert.equal(nodeA.data.collapsedCount, 3);
    assert.equal(nodeA.data.collapsedStatus, 'waiting');

    const nodeB1 = graph.nodes.find((n) => n.id === 'b1');
    assert.equal(nodeB1.data.hasChildren, false);
    assert.equal(nodeB1.data.isCollapsed, false);
    assert.equal(nodeB1.data.collapsedCount, 0);

    // Expanding 'a' shows 'a1' and 'a2', while 'a1' remains collapsed with 'a1a' hidden
    const afterExpandA = layout.buildMindmapGraph(doc, new Map(), states, noopCallbacks, {
      direction,
      collapsedNodeIds: new Set(['a1']),
    });
    assert.deepEqual(
      afterExpandA.nodes.map((n) => n.id).sort(),
      ['a', 'a1', 'a2', 'b', 'b1', 'root']
    );
    const nodeA1 = afterExpandA.nodes.find((n) => n.id === 'a1');
    assert.equal(nodeA1.data.isCollapsed, true);
    assert.equal(nodeA1.data.collapsedCount, 1);
    assert.equal(nodeA1.data.collapsedStatus, 'waiting');
  }

  // Collapsing root hides all descendants
  const rootCollapsed = layout.buildMindmapGraph(doc, new Map(), states, noopCallbacks, {
    direction: 'horizontal',
    collapsedNodeIds: new Set(['root']),
  });
  assert.deepEqual(rootCollapsed.nodes.map((n) => n.id), ['root']);
  assert.deepEqual(rootCollapsed.edges, []);
  assert.equal(rootCollapsed.nodes[0].data.isCollapsed, true);
  assert.equal(rootCollapsed.nodes[0].data.collapsedCount, 6);
  assert.equal(rootCollapsed.nodes[0].data.collapsedStatus, 'waiting');
});

test('findNextMindmapNode skips collapsed children and hidden cousins in horizontal and vertical modes', async () => {
  const layout = await loadModule('src/layout.ts');
  const doc = makeTreeWorkflow();
  const collapsed = new Set(['a']);

  // Horizontal mode
  const horiz = layout.buildMindmapGraph(doc, new Map(), {}, noopCallbacks, {
    direction: 'horizontal',
    collapsedNodeIds: collapsed,
  });
  const horizMem = new Map();
  // Pressing ArrowRight on collapsed 'a' does not jump into hidden 'a1'
  assert.equal(
    layout.findNextMindmapNode(doc, horiz.nodes, 'a', 'ArrowRight', horizMem, 'horizontal'),
    'a'
  );
  // Pressing ArrowDown from 'a' goes to visible sibling 'b'
  assert.equal(
    layout.findNextMindmapNode(doc, horiz.nodes, 'a', 'ArrowDown', horizMem, 'horizontal'),
    'b'
  );
  // Navigating from 'b' into 'b1' works, and ArrowUp from 'b1' stays at 'b1' because 'a1'/'a2' are hidden
  assert.equal(
    layout.findNextMindmapNode(doc, horiz.nodes, 'b', 'ArrowRight', horizMem, 'horizontal'),
    'b1'
  );
  assert.equal(
    layout.findNextMindmapNode(doc, horiz.nodes, 'b1', 'ArrowUp', horizMem, 'horizontal'),
    'b1'
  );

  // Vertical mode
  const vert = layout.buildMindmapGraph(doc, new Map(), {}, noopCallbacks, {
    direction: 'vertical',
    collapsedNodeIds: collapsed,
  });
  const vertMem = new Map();
  assert.equal(
    layout.findNextMindmapNode(doc, vert.nodes, 'a', 'ArrowDown', vertMem, 'vertical'),
    'a'
  );
  assert.equal(
    layout.findNextMindmapNode(doc, vert.nodes, 'b1', 'ArrowLeft', vertMem, 'vertical'),
    'b1'
  );
});

test('expand helpers, pruning, viewport anchoring, and localStorage persistence work cleanly', async () => {
  const mod = await loadModule('src/node-collapse.ts');
  const doc = makeTreeWorkflow();

  // Descendants & ancestors
  assert.deepEqual([...mod.getDescendantNodeIds(doc, 'a')].sort(), ['a1', 'a1a', 'a2']);
  assert.deepEqual(mod.getAncestorNodeIds(doc, 'a1a'), ['a1', 'a', 'root']);

  // Expanding ancestors of deep hidden node only expands its ancestors, leaving sibling 'b' collapsed
  const expAnc = mod.expandAncestorsOfNode(doc, new Set(['a', 'a1', 'b']), 'a1a');
  assert.equal(expAnc.changed, true);
  assert.deepEqual([...expAnc.next], ['b']);

  // Expanding node and ancestors (e.g. when adding child under collapsed 'a1' inside collapsed 'a')
  const expSelf = mod.expandNodeAndAncestors(doc, new Set(['a', 'a1', 'b']), 'a1');
  assert.equal(expSelf.changed, true);
  assert.deepEqual([...expSelf.next], ['b']);

  // Pruning drops deleted nodes and leaf nodes that no longer have children
  const pruned = mod.pruneCollapsedNodeIds(doc, new Set(['a', 'b1', 'missing_id']));
  assert.equal(pruned.changed, true);
  assert.deepEqual([...pruned.next], ['a']);

  // Viewport anchoring keeps toggled node at exact screen position
  const prevVp = { x: 200, y: 150, zoom: 0.8 };
  const oldPos = { x: 100, y: 64 };
  const newPos = { x: 100, y: 128 };
  const anchored = mod.computeAnchoredViewportForNode(prevVp, oldPos, newPos);
  assert.equal(anchored.zoom, 0.8);
  assert.equal(anchored.x + newPos.x * anchored.zoom, prevVp.x + oldPos.x * prevVp.zoom);
  assert.equal(anchored.y + newPos.y * anchored.zoom, prevVp.y + oldPos.y * prevVp.zoom);

  // localStorage persistence per workflow
  const storeMap = new Map();
  const mockStorage = {
    getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => storeMap.set(k, v),
  };

  assert.deepEqual([...mod.readCollapsedNodesPreference('wf_1', mockStorage)], []);
  mod.writeCollapsedNodesPreference('wf_1', new Set(['a', 'b']), mockStorage);
  mod.writeCollapsedNodesPreference('wf_2', new Set(['root']), mockStorage);
  assert.deepEqual([...mod.readCollapsedNodesPreference('wf_1', mockStorage)].sort(), ['a', 'b']);
  assert.deepEqual([...mod.readCollapsedNodesPreference('wf_2', mockStorage)], ['root']);

  // Clearing wf_1 removes its entry without affecting wf_2
  mod.writeCollapsedNodesPreference('wf_1', new Set(), mockStorage);
  assert.deepEqual([...mod.readCollapsedNodesPreference('wf_1', mockStorage)], []);
  assert.deepEqual([...mod.readCollapsedNodesPreference('wf_2', mockStorage)], ['root']);
});

test('Cmd/Ctrl + / resolves to toggle-collapse only for single selected parent node on canvas', async () => {
  const shortcuts = await loadModule('src/shortcuts.ts');

  const keyEvent = (overrides = {}) => ({
    key: '/',
    metaKey: true,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    isComposing: false,
    repeat: false,
    ...overrides,
  });

  const baseCtx = {
    hasActiveWorkflow: true,
    hasBlockingOverlay: false,
    hasOpenDropdown: false,
    isEditable: false,
    selectedNodeKind: 'tool',
    selectedCount: 1,
    selectedHasChildren: true,
    isTopbarOrPopover: false,
    isDrawerTarget: false,
  };

  assert.equal(shortcuts.resolveCanvasShortcutAction(keyEvent(), baseCtx), 'toggle-collapse');
  assert.equal(
    shortcuts.resolveCanvasShortcutAction(keyEvent({ metaKey: false, ctrlKey: true }), {
      ...baseCtx,
      selectedNodeKind: 'root',
    }),
    'toggle-collapse'
  );

  // Leaf node -> null
  assert.equal(
    shortcuts.resolveCanvasShortcutAction(keyEvent(), { ...baseCtx, selectedHasChildren: false }),
    null
  );
  // Multi-select -> null
  assert.equal(
    shortcuts.resolveCanvasShortcutAction(keyEvent(), { ...baseCtx, selectedCount: 2 }),
    null
  );
  // Editable or drawer target -> null
  assert.equal(
    shortcuts.resolveCanvasShortcutAction(keyEvent(), { ...baseCtx, isEditable: true }),
    null
  );
  assert.equal(
    shortcuts.resolveCanvasShortcutAction(keyEvent(), { ...baseCtx, isDrawerTarget: true }),
    null
  );

  assert.equal(shortcuts.getToggleCollapseShortcutLabel(true), '⌘/');
  assert.equal(shortcuts.getToggleCollapseShortcutLabel(false), 'Ctrl+/');
});
