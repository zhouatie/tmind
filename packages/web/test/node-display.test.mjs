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

test('resolveNodeDisplay preserves tool name as primary and puts param/runtime summary in detail', async () => {
  const { resolveNodeDisplay } = await loadModule('src/node-display.ts');

  const res = resolveNodeDisplay(
    { id: 'n1', kind: 'tool', toolId: 'git-commit', title: 'OMMUSIC-4034307' },
    { name: 'Git 自动提交' }
  );
  assert.deepEqual(res, {
    primary: 'Git 自动提交',
    detail: 'OMMUSIC-4034307',
    fullText: 'Git 自动提交 · OMMUSIC-4034307',
  });

  // Runtime resolvedTitle overrides static node.title while keeping tool name intact
  const withRuntime = resolveNodeDisplay(
    { id: 'n1', kind: 'tool', toolId: 'git-commit', title: 'OMMUSIC-4034307' },
    { name: 'Git 自动提交' },
    { resolvedTitle: 'fix: align node titles' }
  );
  assert.deepEqual(withRuntime, {
    primary: 'Git 自动提交',
    detail: 'fix: align node titles',
    fullText: 'Git 自动提交 · fix: align node titles',
  });
});

test('resolveNodeDisplay omits detail when summary matches or prefixes the tool name', async () => {
  const { resolveNodeDisplay } = await loadModule('src/node-display.ts');

  const identical = resolveNodeDisplay(
    { id: 'n1', kind: 'tool', toolId: 'git-commit', title: 'Git 自动提交' },
    { name: 'Git 自动提交' }
  );
  assert.deepEqual(identical, {
    primary: 'Git 自动提交',
    fullText: 'Git 自动提交',
  });

  const prefixed = resolveNodeDisplay(
    { id: 'n2', kind: 'tool', toolId: 'git-commit', title: 'Git 自动提交: fix bug' },
    { name: 'Git 自动提交' }
  );
  assert.deepEqual(prefixed, {
    primary: 'Git 自动提交',
    detail: 'fix bug',
    fullText: 'Git 自动提交 · fix bug',
  });
});

test('resolveNodeDisplay formats unresolved {{inputs.*}} placeholders and handles root & missing tools', async () => {
  const { resolveNodeDisplay } = await loadModule('src/node-display.ts');

  const blueprintInput = resolveNodeDisplay(
    { id: 'n1', kind: 'tool', toolId: 'git-worktree', title: '{{inputs.branch}}' },
    { name: 'Git Worktree' },
    undefined,
    [{ key: 'branch', label: '目标分支', type: 'text' }]
  );
  assert.deepEqual(blueprintInput, {
    primary: 'Git Worktree',
    detail: '目标分支',
    fullText: 'Git Worktree · 目标分支',
  });

  const root = resolveNodeDisplay({ id: 'root', kind: 'root', title: '需求交付' });
  assert.deepEqual(root, {
    primary: '需求交付',
    fullText: '需求交付',
  });

  const uninstalled = resolveNodeDisplay({
    id: 'n3',
    kind: 'tool',
    toolId: 'custom-tool',
    title: 'OMMUSIC-4034307',
  });
  assert.deepEqual(uninstalled, {
    primary: 'OMMUSIC-4034307',
    fullText: 'OMMUSIC-4034307',
  });
});

test('buildMindmapGraph populates displayTitle/displayDetail and expands node width with detail cap', async () => {
  const { buildMindmapGraph, estimateNodeWidth, NODE_DETAIL_MAX_WIDTH } =
    await loadModule('src/layout.ts');

  const toolNode = {
    id: 'n1',
    parentId: 'root',
    kind: 'tool',
    toolId: 'git-commit',
    title: 'OMMUSIC-4034307',
    params: { message: 'OMMUSIC-4034307' },
    createdAt: '',
  };
  const childNode = {
    id: 'n2',
    parentId: 'n1',
    kind: 'tool',
    toolId: 'febase-pretest-deploy',
    title: 'Febase 预发测试部署',
    params: {},
    createdAt: '',
  };
  const doc = {
    version: 1,
    id: 'wf_1',
    name: '发布',
    updatedAt: '',
    nodes: [
      { id: 'root', parentId: null, kind: 'root', title: '发布', params: {}, createdAt: '' },
      toolNode,
      childNode,
    ],
  };
  const toolsById = new Map([
    [
      'git-commit',
      {
        id: 'git-commit',
        name: 'Git 自动提交',
        category: '工作区',
        icon: 'check',
        mode: 'oneshot',
        command: 'git-commit',
      },
    ],
    [
      'febase-pretest-deploy',
      {
        id: 'febase-pretest-deploy',
        name: 'Febase 预发测试部署',
        category: '部署',
        icon: 'send',
        mode: 'oneshot',
        command: 'febase-pretest-deploy',
      },
    ],
  ]);

  const noop = () => {};
  const graph = buildMindmapGraph(doc, toolsById, {}, {
    onOpenMenu: noop,
    onOpenPicker: noop,
    onRun: noop,
    onContinue: noop,
    onStop: noop,
    onCopy: noop,
    onDelete: noop,
    onOpenExternal: noop,
    onEditInputs: noop,
    onStartRun: noop,
  });

  const flowN1 = graph.nodes.find((n) => n.id === 'n1');
  const flowN2 = graph.nodes.find((n) => n.id === 'n2');
  assert.equal(flowN1.data.displayTitle, 'Git 自动提交');
  assert.equal(flowN1.data.displayDetail, 'OMMUSIC-4034307');
  assert.equal(flowN2.data.displayTitle, 'Febase 预发测试部署');
  assert.equal(flowN2.data.displayDetail, undefined);

  const wWithoutDetail = estimateNodeWidth(toolNode, 'Git 自动提交');
  const wWithShortDetail = estimateNodeWidth(toolNode, 'Git 自动提交', 'OMMUSIC-4034307');
  const wWithVeryLongDetail = estimateNodeWidth(
    toolNode,
    'Git 自动提交',
    '这是一段非常非常非常非常非常长的提交描述文字用于验证最大宽度限制'
  );
  assert.ok(wWithShortDetail > wWithoutDetail);
  assert.equal(wWithVeryLongDetail, wWithoutDetail + 8 + NODE_DETAIL_MAX_WIDTH);
  assert.ok(flowN2.position.x >= flowN1.position.x + wWithShortDetail + 64);
});

test('resolveNodeDisplay shows persisted blueprint resolvedTitle only outside run mode', async () => {
  const { resolveNodeDisplay } = await loadModule('src/node-display.ts');

  const node = {
    id: 'n1',
    kind: 'tool',
    toolId: 'git-commit',
    title: 'Git 自动提交',
    resolvedTitle: 'feat: previous blueprint commit',
  };
  const tool = { name: 'Git 自动提交' };

  const blueprintDisplay = resolveNodeDisplay(node, tool, undefined, undefined, {
    isRunMode: false,
  });
  assert.deepEqual(blueprintDisplay, {
    primary: 'Git 自动提交',
    detail: 'feat: previous blueprint commit',
    fullText: 'Git 自动提交 · feat: previous blueprint commit',
  });

  // In run mode before execution, ignore persisted blueprint resolvedTitle
  const pendingRunDisplay = resolveNodeDisplay(node, tool, undefined, undefined, {
    isRunMode: true,
  });
  assert.deepEqual(pendingRunDisplay, {
    primary: 'Git 自动提交',
    fullText: 'Git 自动提交',
  });

  // Once the run itself completes, use this run's runtime resolvedTitle
  const completedRunDisplay = resolveNodeDisplay(
    node,
    tool,
    { resolvedTitle: 'fix: current run commit' },
    undefined,
    { isRunMode: true }
  );
  assert.deepEqual(completedRunDisplay, {
    primary: 'Git 自动提交',
    detail: 'fix: current run commit',
    fullText: 'Git 自动提交 · fix: current run commit',
  });
});
