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
};

function makeWorkflow(nodes) {
  return {
    id: 'wf_test',
    name: 'Test Workflow',
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
    nodes,
  };
}

function makeChainWorkflow(length) {
  const nodes = [{ id: 'root', parentId: null, kind: 'root', title: 'tmind 迭代', params: {} }];
  for (let i = 1; i < length; i++) {
    nodes.push({
      id: `n${i}`,
      parentId: i === 1 ? 'root' : `n${i - 1}`,
      kind: 'tool',
      toolId: 'shell-command',
      title:
        i === 4
          ? 'pnpm build && pnpm typecheck && node --test packages/core/test/*.test.mjs'
          : `步骤 ${i}`,
      params: {},
    });
  }
  return makeWorkflow(nodes);
}

test('recommendLayoutDirection picks vertical for long narrow pipelines and horizontal for short/wide trees', async () => {
  const layout = await loadModule('src/layout.ts');

  assert.equal(layout.recommendLayoutDirection(makeChainWorkflow(8)), 'vertical');
  assert.equal(layout.recommendLayoutDirection(makeChainWorkflow(5)), 'vertical');
  assert.equal(layout.recommendLayoutDirection(makeChainWorkflow(3)), 'horizontal');

  const wideTree = makeWorkflow([
    { id: 'root', parentId: null, kind: 'root', title: 'Root', params: {} },
    { id: 'a', parentId: 'root', kind: 'tool', title: 'Branch A', params: {} },
    { id: 'b', parentId: 'root', kind: 'tool', title: 'Branch B', params: {} },
    { id: 'c', parentId: 'root', kind: 'tool', title: 'Branch C', params: {} },
    { id: 'd', parentId: 'root', kind: 'tool', title: 'Branch D', params: {} },
  ]);
  assert.equal(layout.recommendLayoutDirection(wideTree), 'horizontal');
});

test('buildMindmapGraph caps long node widths in horizontal mode and lays out vertical trees without overlap', async () => {
  const layout = await loadModule('src/layout.ts');
  const doc = makeChainWorkflow(6);

  const horiz = layout.buildMindmapGraph(doc, new Map(), {}, noopCallbacks, {
    direction: 'horizontal',
  });
  const longHorizNode = horiz.nodes.find((n) => n.id === 'n4');
  assert.ok(longHorizNode);
  assert.equal(longHorizNode.data.layoutDirection, 'horizontal');
  assert.ok(
    longHorizNode.data.estimatedWidth <= 240,
    `expected horizontal node width <= 240, got ${longHorizNode.data.estimatedWidth}`
  );

  // Branching tree in vertical mode
  const branchingDoc = makeWorkflow([
    { id: 'root', parentId: null, kind: 'root', title: '发布流', params: {} },
    {
      id: 'left',
      parentId: 'root',
      kind: 'tool',
      title: 'pnpm build && pnpm typecheck && pnpm test',
      params: {},
    },
    { id: 'right', parentId: 'root', kind: 'tool', title: '部署预发环境', params: {} },
    { id: 'leftChild', parentId: 'left', kind: 'tool', title: '通知', params: {} },
  ]);

  const vert = layout.buildMindmapGraph(branchingDoc, new Map(), {}, noopCallbacks, {
    direction: 'vertical',
    rootParams: [
      { id: 'p1', kind: 'declared', key: 'branch', label: '分支', required: true, consumers: [], consumerNodeIds: [] },
      { id: 'p2', kind: 'declared', key: 'prompt', label: 'prompt', required: true, consumers: [], consumerNodeIds: [] },
    ],
  });

  const byId = new Map(vert.nodes.map((n) => [n.id, n]));
  const root = byId.get('root');
  const left = byId.get('left');
  const right = byId.get('right');
  const leftChild = byId.get('leftChild');

  assert.equal(root.data.layoutDirection, 'vertical');
  assert.ok(root.data.estimatedHeight > 42, 'root height includes vertical inputs strip');
  assert.ok(left.position.y > root.position.y + root.data.estimatedHeight);
  assert.equal(left.position.y, right.position.y);
  assert.ok(leftChild.position.y > left.position.y);

  // Ensure left and right siblings do not horizontally overlap (accounting for center origin)
  assert.deepEqual(left.origin, [0.5, 0]);
  assert.deepEqual(right.origin, [0.5, 0]);
  const leftRightEdge = left.position.x + left.data.estimatedWidth * (1 - left.origin[0]);
  const rightLeftEdge = right.position.x - right.data.estimatedWidth * right.origin[0];
  assert.ok(
    rightLeftEdge >= leftRightEdge + 24,
    `expected siblings separated, got leftRightEdge=${leftRightEdge}, rightLeftEdge=${rightLeftEdge}`
  );
  assert.equal(leftChild.position.x, left.position.x, 'single child stays aligned on parent center axis');
});

test('buildMindmapGraph keeps chain nodes strictly axis-aligned via node origin in vertical and horizontal modes', async () => {
  const layout = await loadModule('src/layout.ts');
  const vp = await loadModule('src/canvas-viewport.ts');
  const doc = makeWorkflow([
    { id: 'root', parentId: null, kind: 'root', title: 'tmind 迭代', params: {} },
    { id: 'n1', parentId: 'root', kind: 'tool', title: '项目目录', params: {} },
    { id: 'n2', parentId: 'n1', kind: 'tool', title: 'T3 开发任务', pauseAfter: true, params: {} },
    {
      id: 'n3',
      parentId: 'n2',
      kind: 'tool',
      title: 'pnpm build && pnpm typecheck && node --test packages/core/test/*.test.mjs',
      params: {},
    },
    { id: 'n4', parentId: 'n3', kind: 'tool', title: 'Git 自动提交', params: {} },
  ]);
  const rootParams = [
    { id: 'p1', kind: 'declared', key: 'branch', label: '分支', required: true, consumers: [], consumerNodeIds: [] },
    { id: 'p2', kind: 'declared', key: 'prompt', label: 'prompt', required: true, consumers: [], consumerNodeIds: [] },
  ];

  const vert = layout.buildMindmapGraph(doc, new Map(), {}, noopCallbacks, {
    direction: 'vertical',
    rootParams,
  });
  for (const node of vert.nodes) {
    assert.deepEqual(node.origin, [0.5, 0]);
    assert.equal(node.position.x, 0, `expected vertical chain node ${node.id} centered at x=0`);
  }

  const vertBounds = vp.computeGraphBounds([
    { id: 'root', position: { x: 0, y: 0 }, origin: [0.5, 0], measured: { width: 180, height: 86 } },
    { id: 'wide', position: { x: 0, y: 140 }, origin: [0.5, 0], measured: { width: 320, height: 42 } },
  ]);
  assert.deepEqual(vertBounds, { x: -160, y: 0, width: 320, height: 182 });

  const horiz = layout.buildMindmapGraph(doc, new Map(), {}, noopCallbacks, {
    direction: 'horizontal',
    rootParams,
  });
  for (const node of horiz.nodes) {
    assert.deepEqual(node.origin, [0, 0.5]);
    assert.equal(node.position.y, 0, `expected horizontal chain node ${node.id} centered at y=0`);
  }

  const horizBounds = vp.computeGraphBounds([
    { id: 'root', position: { x: -120, y: 0 }, origin: [0, 0.5], measured: { width: 260, height: 60 } },
    { id: 'n1', position: { x: 204, y: 0 }, origin: [0, 0.5], measured: { width: 160, height: 42 } },
  ]);
  assert.deepEqual(horizBounds, { x: -120, y: -30, width: 484, height: 60 });
});

test('findNextMindmapNode maps arrow keys naturally in vertical layout mode', async () => {
  const layout = await loadModule('src/layout.ts');
  const doc = makeWorkflow([
    { id: 'root', parentId: null, kind: 'root', title: 'Root', params: {} },
    { id: 'c1', parentId: 'root', kind: 'tool', title: 'Child 1', params: {} },
    { id: 'c2', parentId: 'root', kind: 'tool', title: 'Child 2', params: {} },
    { id: 'g1', parentId: 'c1', kind: 'tool', title: 'Grandchild 1', params: {} },
  ]);

  const vert = layout.buildMindmapGraph(doc, new Map(), {}, noopCallbacks, {
    direction: 'vertical',
  });
  const memory = new Map();

  assert.equal(layout.findNextMindmapNode(doc, vert.nodes, 'root', 'ArrowDown', memory, 'vertical'), 'c1');
  assert.equal(layout.findNextMindmapNode(doc, vert.nodes, 'c1', 'ArrowRight', memory, 'vertical'), 'c2');
  assert.equal(layout.findNextMindmapNode(doc, vert.nodes, 'c2', 'ArrowLeft', memory, 'vertical'), 'c1');
  assert.equal(layout.findNextMindmapNode(doc, vert.nodes, 'c1', 'ArrowDown', memory, 'vertical'), 'g1');
  assert.equal(layout.findNextMindmapNode(doc, vert.nodes, 'g1', 'ArrowUp', memory, 'vertical'), 'c1');
  assert.equal(layout.findNextMindmapNode(doc, vert.nodes, 'c1', 'ArrowUp', memory, 'vertical'), 'root');
  // Remembered last visited child when navigating back down
  assert.equal(layout.findNextMindmapNode(doc, vert.nodes, 'root', 'ArrowDown', memory, 'vertical'), 'c1');
});

test('findPrimaryActiveNodeId prioritizes waiting over running and deepest active step', async () => {
  const layout = await loadModule('src/layout.ts');
  const doc = makeChainWorkflow(5);

  assert.equal(layout.findPrimaryActiveNodeId(doc, {}), null);
  assert.equal(
    layout.findPrimaryActiveNodeId(doc, {
      n1: { status: 'running' },
      n3: { status: 'running' },
    }),
    'n3'
  );
  assert.equal(
    layout.findPrimaryActiveNodeId(doc, {
      n2: { status: 'waiting' },
      n4: { status: 'running' },
    }),
    'n2'
  );
});

test('computeSmartViewport enforces readable min zoom, supports overview, and focuses active nodes', async () => {
  const vp = await loadModule('src/canvas-viewport.ts');

  // Wide overflowing horizontal pipeline
  const wideBounds = { x: -100, y: 0, width: 2200, height: 60 };
  const stage = { width: 1200, height: 800 };

  const smartHoriz = vp.computeSmartViewport(wideBounds, stage, {
    direction: 'horizontal',
    mode: 'smart',
  });
  assert.equal(smartHoriz.isOverflowing, true);
  assert.equal(smartHoriz.zoom, vp.MIN_READABLE_FIT_ZOOM);
  // Left-aligned to root start
  const rootScreenX = smartHoriz.x + wideBounds.x * smartHoriz.zoom;
  assert.ok(Math.abs(rootScreenX - vp.DEFAULT_CANVAS_PADDING_PX) <= 2);

  // Overview mode fits the full width
  const overviewHoriz = vp.computeSmartViewport(wideBounds, stage, {
    direction: 'horizontal',
    mode: 'overview',
  });
  assert.ok(overviewHoriz.zoom < vp.MIN_READABLE_FIT_ZOOM);
  assert.ok(overviewHoriz.zoom >= vp.MIN_OVERVIEW_ZOOM);

  // Active focus node near the right end shifts viewport to frame it
  const focused = vp.computeSmartViewport(wideBounds, stage, {
    direction: 'horizontal',
    mode: 'smart',
    focusRect: { x: 1850, y: 0, width: 200, height: 42 },
  });
  assert.equal(focused.zoom, vp.MIN_READABLE_FIT_ZOOM);
  const focusCenterScreenX = focused.x + (1850 + 100) * focused.zoom;
  assert.ok(
    focusCenterScreenX >= 200 && focusCenterScreenX <= stage.width - 100,
    `expected focus node within visible stage, got ${focusCenterScreenX}`
  );

  // Typical 8-step vertical pipeline fits cleanly at ~100% without overflowing
  const verticalBounds = { x: -160, y: 0, width: 320, height: 660 };
  const smartVert = vp.computeSmartViewport(verticalBounds, stage, {
    direction: 'vertical',
    mode: 'smart',
  });
  assert.equal(smartVert.isOverflowing, false);
  assert.ok(smartVert.zoom >= 0.95);
});

test('shouldAutoFocusActiveNode suppresses ensureNodeVisible while smart viewport transition is pending or active', async () => {
  const vp = await loadModule('src/canvas-viewport.ts');

  assert.equal(
    vp.shouldAutoFocusActiveNode({
      activeNodeId: 'n5',
      lastFocusedNodeId: null,
      isOverviewMode: false,
      hasPendingSmartViewport: true,
      nowMs: 1000,
      smartViewportBusyUntilMs: 0,
    }),
    false
  );

  assert.equal(
    vp.shouldAutoFocusActiveNode({
      activeNodeId: 'n5',
      lastFocusedNodeId: null,
      isOverviewMode: false,
      hasPendingSmartViewport: false,
      nowMs: 1000,
      smartViewportBusyUntilMs: 1320,
    }),
    false
  );

  assert.equal(
    vp.shouldAutoFocusActiveNode({
      activeNodeId: 'n5',
      lastFocusedNodeId: 'n5',
      isOverviewMode: false,
      hasPendingSmartViewport: false,
      nowMs: 2000,
      smartViewportBusyUntilMs: 1320,
    }),
    false
  );

  assert.equal(
    vp.shouldAutoFocusActiveNode({
      activeNodeId: 'n6',
      lastFocusedNodeId: 'n5',
      isOverviewMode: false,
      hasPendingSmartViewport: false,
      nowMs: 2000,
      smartViewportBusyUntilMs: 1320,
    }),
    true
  );
});

test('layout direction preferences persist per workflow ID', async () => {
  const vp = await loadModule('src/canvas-viewport.ts');
  const map = new Map();
  const mockStorage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, v),
  };

  assert.equal(vp.readLayoutDirectionPreference('wf_a', mockStorage), null);
  vp.writeLayoutDirectionPreference('wf_a', 'vertical', mockStorage);
  vp.writeLayoutDirectionPreference('wf_b', 'horizontal', mockStorage);
  assert.equal(vp.readLayoutDirectionPreference('wf_a', mockStorage), 'vertical');
  assert.equal(vp.readLayoutDirectionPreference('wf_b', mockStorage), 'horizontal');
});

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

test('buildMindmapGraph never overlaps wide sibling leaves with deeper branches in horizontal or vertical mode', async () => {
  const layout = await loadModule('src/layout.ts');
  const toolsById = new Map([
    ['t3-task', { id: 't3-task', name: 'T3 开发任务', category: '开发', icon: 'sparkle', mode: 'oneshot', command: 't3' }],
    ['rn-start', { id: 'rn-start', name: 'RN 启动', category: '开发', icon: 'play', mode: 'daemon', command: 'rn' }],
    ['worktree', { id: 'worktree', name: '工作区', category: '开发', icon: 'git', mode: 'oneshot', command: 'wt' }],
  ]);

  // Asymmetric tree where a wide leaf ('t3') sits next to a narrow sibling ('branch') with multiple children
  const doc = makeWorkflow([
    { id: 'root', parentId: null, kind: 'root', title: '需求开发', params: {} },
    {
      id: 't3',
      parentId: 'root',
      kind: 'tool',
      toolId: 't3-task',
      title: '搜索结果页 - 综合tab，笔记item样式与交互优化实现',
      params: {},
    },
    { id: 'branch', parentId: 'root', kind: 'tool', toolId: 'worktree', title: '工作区', params: {} },
    { id: 'rn', parentId: 'branch', kind: 'tool', toolId: 'rn-start', title: 'RN · node 14', params: {} },
    { id: 'b2', parentId: 'branch', kind: 'tool', title: '构建校验', params: {} },
    { id: 'b3', parentId: 'branch', kind: 'tool', title: '发布预览', params: {} },
    { id: 'b3a', parentId: 'b3', kind: 'tool', title: '通知', params: {} },
    { id: 'b3b', parentId: 'b3', kind: 'tool', title: '归档', params: {} },
  ]);

  for (const direction of ['horizontal', 'vertical']) {
    const graph = layout.buildMindmapGraph(doc, toolsById, {}, noopCallbacks, { direction });
    assertNoNodeOverlap(graph.nodes, direction);
  }

  // In horizontal mode, 't3' and 'rn' must sit in disjoint vertical bands (no shared row)
  const horiz = layout.buildMindmapGraph(doc, toolsById, {}, noopCallbacks, { direction: 'horizontal' });
  const t3Bounds = getNodeBounds(horiz.nodes.find((n) => n.id === 't3'));
  const rnBounds = getNodeBounds(horiz.nodes.find((n) => n.id === 'rn'));
  assert.ok(
    rnBounds.top >= t3Bounds.bottom + 20,
    `expected vertical clearance between t3 (${t3Bounds.bottom}) and rn (${rnBounds.top})`
  );
});

test('estimateNodeWidth accounts for pauseAfter together with displayDetail without underestimating CSS width', async () => {
  const layout = await loadModule('src/layout.ts');
  const baseNode = { id: 'n1', parentId: 'root', kind: 'tool', toolId: 't', title: 't', params: {} };
  const pausedNode = { ...baseNode, pauseAfter: true };
  const longTitle = '这是一个较长的工具节点名称测试';
  const shortDetail = '分支 A';

  const wNormal = layout.estimateNodeWidth(baseNode, longTitle, shortDetail, 'horizontal');
  const wPaused = layout.estimateNodeWidth(pausedNode, longTitle, shortDetail, 'horizontal');
  assert.equal(wPaused - wNormal, 28, 'pauseAfter should add full 28px chrome width when under detail max-width');

  const wCapped = layout.estimateNodeWidth(
    pausedNode,
    longTitle + longTitle,
    '这是一段非常非常非常非常非常长的详情说明文本用来触发最大宽度上限',
    'horizontal'
  );
  assert.ok(wCapped <= 448, `expected horizontal detail node width <= 448, got ${wCapped}`);
});
