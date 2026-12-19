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

async function loadTreeUtils() {
  const res = await build({
    entryPoints: [path.join(webDir, 'src/tree-view-utils.ts')],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'neutral',
  });
  const code = res.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

const sampleDoc = {
  version: 1,
  title: '社区组件接入SVIP装扮 测试用例',
  root: {
    id: 'root',
    kind: 'root',
    title: '社区组件接入SVIP装扮 测试用例',
    enabled: true,
    children: [
      {
        id: 'e1',
        kind: 'entry',
        title: '歌曲播放页 → 歌曲评论区主列表',
        enabled: true,
        children: [
          {
            id: 'c1',
            kind: 'case',
            title: 'SVIP 纯色昵称装扮渲染与跳转交互 (type=0)',
            enabled: true,
            children: [
              { id: 's1', kind: 'step', title: '进入存在目标用户评论的歌曲评论区主列表', status: 'passed', enabled: true },
              { id: 's2', kind: 'step', title: '滑动列表找到该 SVIP 用户的评论行', status: 'passed', enabled: true },
              { id: 's3', kind: 'step', title: '点击该用户的彩色昵称文本', status: 'passed', enabled: true },
              { id: 'a1', kind: 'assert', title: '用户昵称展示为协议 config.light 中配置的首个纯色色值', status: 'failed', enabled: true },
              { id: 'a2', kind: 'assert', title: '昵称右侧 VIP 标与副标题排版正常', status: 'pending', enabled: true },
              { id: 'a3', kind: 'assert', title: '点击彩色昵称可正常响应并跳转', status: 'pending', enabled: true },
            ],
          },
          {
            id: 'c2',
            kind: 'case',
            title: '未勾选的另一场景',
            enabled: false,
            children: [
              { id: 's4', kind: 'step', title: '未勾选步骤', status: 'pending', enabled: false },
            ],
          },
        ],
      },
    ],
  },
};

test('buildTreeViewGraph guarantees zero bounding-box overlap and filters disabled branches in focus mode', async () => {
  const { buildTreeViewGraph, TREE_NODE_HEIGHT } = await loadTreeUtils();
  const noop = () => {};

  const graph = buildTreeViewGraph(sampleDoc, {
    selectedId: null,
    collapsedIds: new Set(),
    onlyEnabled: true,
    showCheckboxes: false,
    onSelect: noop,
    onToggleEnabled: noop,
    onToggleCollapse: noop,
  });

  // Disabled case c2 & s4 must be omitted in onlyEnabled mode
  const ids = new Set(graph.nodes.map((n) => n.id));
  assert.equal(ids.has('c2'), false);
  assert.equal(ids.has('s4'), false);
  assert.equal(ids.has('a1'), true);
  assert.equal(graph.focusNodeId, 'a1');

  // Assert no two nodes overlap (with >= 12px gap on overlapping axis)
  for (let i = 0; i < graph.nodes.length; i += 1) {
    const a = graph.nodes[i];
    const ax1 = a.position.x;
    const ay1 = a.position.y;
    const ax2 = ax1 + a.data.width;
    const ay2 = ay1 + (a.data.height || TREE_NODE_HEIGHT);

    for (let j = i + 1; j < graph.nodes.length; j += 1) {
      const b = graph.nodes[j];
      const bx1 = b.position.x;
      const by1 = b.position.y;
      const bx2 = bx1 + b.data.width;
      const by2 = by1 + (b.data.height || TREE_NODE_HEIGHT);

      const xOverlap = ax1 < bx2 && bx1 < ax2;
      const yOverlap = ay1 < by2 && by1 < ay2;
      assert.equal(
        xOverlap && yOverlap,
        false,
        `Nodes ${a.id} and ${b.id} overlap: (${ax1},${ay1},${ax2},${ay2}) vs (${bx1},${by1},${bx2},${by2})`
      );
      if (xOverlap) {
        const verticalGap = Math.max(by1 - ay2, ay1 - by2);
        assert.ok(verticalGap >= 12, `Expected >= 12px vertical gap between ${a.id} and ${b.id}, got ${verticalGap}`);
      }
    }
  }

  // Parent c1 must be vertically centered between first child s1 and last child a3
  const c1 = graph.nodes.find((n) => n.id === 'c1');
  const s1 = graph.nodes.find((n) => n.id === 's1');
  const a3 = graph.nodes.find((n) => n.id === 'a3');
  assert.equal(c1.position.y, (s1.position.y + a3.position.y) / 2);
});

test('computeOutlineChildLayout nests interleaved asserts and prevents false nesting on legacy batch cases', async () => {
  const { computeOutlineChildLayout } = await loadTreeUtils();

  // Interleaved flow: step -> assert -> assert -> step -> assert
  const interleaved = computeOutlineChildLayout([
    { id: 's1', kind: 'step', title: '步骤1' },
    { id: 'a1', kind: 'assert', title: '断言1' },
    { id: 'a2', kind: 'assert', title: '断言2' },
    { id: 's2', kind: 'step', title: '步骤2' },
    { id: 'a3', kind: 'assert', title: '断言3' },
  ]);
  assert.deepEqual(
    interleaved.map((item) => ({
      nested: item.nestedUnderStep,
      first: item.isFirstNestedAssert,
      last: item.isLastNestedAssert,
      stepStart: item.isStepGroupStart,
      blockStart: item.isAssertBlockStart,
    })),
    [
      { nested: false, first: false, last: false, stepStart: false, blockStart: false },
      { nested: true, first: true, last: false, stepStart: false, blockStart: false },
      { nested: true, first: false, last: true, stepStart: false, blockStart: false },
      { nested: false, first: false, last: false, stepStart: true, blockStart: false },
      { nested: true, first: true, last: true, stepStart: false, blockStart: false },
    ]
  );

  // Legacy batch flow: 3 steps followed by 3 asserts (must NOT nest asserts under step 3)
  const legacy = computeOutlineChildLayout([
    { id: 's1', kind: 'step', title: '步骤1' },
    { id: 's2', kind: 'step', title: '步骤2' },
    { id: 's3', kind: 'step', title: '步骤3' },
    { id: 'a1', kind: 'assert', title: '断言1' },
    { id: 'a2', kind: 'assert', title: '断言2' },
    { id: 'a3', kind: 'assert', title: '断言3' },
  ]);
  assert.deepEqual(
    legacy.map((item) => ({ nested: item.nestedUnderStep, blockStart: item.isAssertBlockStart })),
    [
      { nested: false, blockStart: false },
      { nested: false, blockStart: false },
      { nested: false, blockStart: false },
      { nested: false, blockStart: true },
      { nested: false, blockStart: false },
      { nested: false, blockStart: false },
    ]
  );

  // Single step + multiple asserts should nest cleanly under that step
  const singleStep = computeOutlineChildLayout([
    { id: 's1', kind: 'step', title: '步骤1' },
    { id: 'a1', kind: 'assert', title: '断言1' },
    { id: 'a2', kind: 'assert', title: '断言2' },
  ]);
  assert.equal(singleStep[1].nestedUnderStep, true);
  assert.equal(singleStep[2].nestedUnderStep, true);
  assert.equal(singleStep[2].isLastNestedAssert, true);
});

test('computeTreeViewDiff detects added/modified/removed nodes and collects ancestors to expand', async () => {
  const { computeTreeViewDiff, buildTreeNodePath, computeTreeNodeMetaMap, extractLatestProgressLine } =
    await loadTreeUtils();

  const nextDoc = structuredClone(sampleDoc);
  // Modify a1 title, remove a3, add a4 under c1
  const c1 = nextDoc.root.children[0].children[0];
  c1.children[3].title = '用户昵称显示为配置的彩色纯色';
  c1.children.pop();
  c1.children.push({ id: 'a4', kind: 'assert', title: '弱网下展示默认颜色', status: 'pending', enabled: true });

  const diff = computeTreeViewDiff(sampleDoc, nextDoc);
  assert.equal(diff.hasChanges, true);
  assert.equal(diff.addedCount, 1);
  assert.equal(diff.modifiedCount, 1);
  assert.equal(diff.removedCount, 1);
  assert.equal(diff.nodeDiffById.get('a4'), 'added');
  assert.equal(diff.nodeDiffById.get('a1'), 'modified');
  assert.equal(diff.nodeDiffById.has('s1'), false);
  assert.equal(diff.ancestorOfDiffIds.has('c1'), true);
  assert.equal(diff.ancestorOfDiffIds.has('e1'), true);
  assert.equal(diff.ancestorOfDiffIds.has('root'), true);

  const metaById = computeTreeNodeMetaMap(sampleDoc.root);
  assert.equal(
    buildTreeNodePath('c1', metaById),
    '歌曲播放页 → 歌曲评论区主列表 / SVIP 纯色昵称装扮渲染与跳转交互 (type=0)'
  );

  assert.equal(
    extractLatestProgressLine('› 补充弱网场景\n[popo-testcase] 正在增量更新...\n{\n"ok": true\n}'),
    '[popo-testcase] 正在增量更新...'
  );
});

test('runner metadata displays at case level, collects concurrent active runners, and preserves zero graph overlap', async () => {
  const { buildTreeViewGraph, collectActiveRunners, TREE_NODE_HEIGHT } = await loadTreeUtils();
  const noop = () => {};

  const multiRunnerDoc = {
    version: 1,
    title: '多模拟器并行测试',
    root: {
      id: 'root',
      kind: 'root',
      title: '多模拟器并行测试',
      status: 'running',
      enabled: true,
      children: [
        {
          id: 'e1',
          kind: 'entry',
          title: '发布器入口',
          status: 'running',
          enabled: true,
          children: [
            {
              id: 'c1',
              kind: 'case',
              title: '场景一：@用户高亮',
              status: 'running',
              runner: 'MBP · iPhone 16 Pro',
              runnerUrl: 't3://thread/w1',
              enabled: true,
              children: [
                {
                  id: 'c1-s1',
                  kind: 'step',
                  title: '输入中文正文',
                  status: 'passed',
                  runner: 'MBP · iPhone 16 Pro',
                  enabled: true,
                },
                {
                  id: 'c1-s2',
                  kind: 'step',
                  title: '输入 @ 并选择用户',
                  status: 'running',
                  enabled: true,
                },
              ],
            },
            {
              id: 'c2',
              kind: 'case',
              title: '场景二：中间插入 @用户',
              status: 'running',
              runner: 'Mac mini · Pixel 9',
              runnerUrl: 't3://thread/w2',
              enabled: true,
              children: [
                {
                  id: 'c2-s1',
                  kind: 'step',
                  title: '输入初始正文',
                  status: 'pending',
                  enabled: true,
                },
              ],
            },
            {
              id: 'c3',
              kind: 'case',
              title: '场景三：仅叶节点带执行器',
              enabled: true,
              children: [
                {
                  id: 'c3-s1',
                  kind: 'step',
                  title: '已完成步骤',
                  status: 'passed',
                  runner: 'Mac mini · iPhone 15',
                  enabled: true,
                },
              ],
            },
          ],
        },
      ],
    },
  };

  const graph = buildTreeViewGraph(multiRunnerDoc, {
    selectedId: null,
    collapsedIds: new Set(),
    onlyEnabled: true,
    showCheckboxes: false,
    onSelect: noop,
    onToggleEnabled: noop,
    onToggleCollapse: noop,
  });

  // Entry should NOT claim a single runner when children use different simulators
  assert.equal(graph.metaById.get('e1').showRunnerBadge, false);
  assert.equal(graph.metaById.get('e1').runner, undefined);

  // Case 1 shows badge; child steps do NOT duplicate badge, but inherit runner for detail view
  assert.equal(graph.metaById.get('c1').showRunnerBadge, true);
  assert.equal(graph.metaById.get('c1').runner, 'MBP · iPhone 16 Pro');
  assert.equal(graph.metaById.get('c1-s1').showRunnerBadge, false);
  assert.equal(graph.metaById.get('c1-s1').runner, 'MBP · iPhone 16 Pro');
  assert.equal(graph.metaById.get('c1-s2').showRunnerBadge, false);
  assert.equal(graph.metaById.get('c1-s2').runner, 'MBP · iPhone 16 Pro');

  // Case 2 is claimed running with all leaves still pending -> still on runningPath & activeRunners!
  assert.equal(graph.metaById.get('c2').derivedStatus, 'running');
  assert.equal(graph.metaById.get('c2').showRunnerBadge, true);
  assert.equal(graph.runningPathIds.has('c2'), true);

  // Case 3 rolls up single leaf runner to case level
  assert.equal(graph.metaById.get('c3').showRunnerBadge, true);
  assert.equal(graph.metaById.get('c3').runner, 'Mac mini · iPhone 15');
  assert.equal(graph.metaById.get('c3-s1').showRunnerBadge, false);

  // Active runners list contains both concurrent running simulators
  const activeRunners = collectActiveRunners(graph.metaById, true);
  assert.deepEqual(
    activeRunners.map((r) => ({ runner: r.runner, nodeId: r.nodeId })),
    [
      { runner: 'MBP · iPhone 16 Pro', nodeId: 'c1' },
      { runner: 'Mac mini · Pixel 9', nodeId: 'c2' },
    ]
  );

  // Zero bounding-box overlap even with wider runner-badged nodes
  for (let i = 0; i < graph.nodes.length; i += 1) {
    const a = graph.nodes[i];
    const ax1 = a.position.x;
    const ay1 = a.position.y;
    const ax2 = ax1 + a.data.width;
    const ay2 = ay1 + (a.data.height || TREE_NODE_HEIGHT);
    for (let j = i + 1; j < graph.nodes.length; j += 1) {
      const b = graph.nodes[j];
      const bx1 = b.position.x;
      const by1 = b.position.y;
      const bx2 = bx1 + b.data.width;
      const by2 = by1 + (b.data.height || TREE_NODE_HEIGHT);
      assert.equal(ax1 < bx2 && bx1 < ax2 && ay1 < by2 && by1 < ay2, false);
    }
  }
});
