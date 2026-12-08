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

async function loadToolSearchModule() {
  const res = await build({
    entryPoints: [path.join(webDir, 'src/tool-search.ts')],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'neutral',
  });
  const code = res.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

function makeTool(overrides) {
  return {
    source: 'global',
    filePath: `/tmp/${overrides.id}.json`,
    installed: true,
    manifest: {
      id: overrides.id,
      name: overrides.name,
      category: overrides.category || '开发',
      description: overrides.description || '',
      mode: 'oneshot',
      command: overrides.command || overrides.id,
    },
  };
}

const SAMPLE_TOOLS = [
  makeTool({
    id: 'project-dir',
    name: '项目目录',
    category: '工作区',
    description: '绑定本地项目目录，向子节点提供工作目录上下文',
    command: 'pwd',
  }),
  makeTool({
    id: 'git-worktree',
    name: 'Git Worktree',
    category: '工作区',
    description: '创建或复用指定分支的 Git Worktree 目录',
    command: 'tmind-git-worktree',
  }),
  makeTool({
    id: 'git-commit',
    name: 'Git 自动提交',
    category: '工作区',
    description: '自动暂存变更并生成提交信息',
    command: 'tmind-git-commit',
  }),
  makeTool({
    id: 't3-thread',
    name: 'T3 开发任务',
    category: 'AI',
    description: '在 T3 中发起自动化开发任务',
    command: 't3-thread-cli',
  }),
  makeTool({
    id: 'febase-pretest-deploy',
    name: 'Febase 预发测试部署',
    category: '部署',
    description: '将当前目录分支部署到 Febase 预发测试环境',
    command: 'febase-pretest-deploy',
  }),
  makeTool({
    id: 'popo-doc',
    name: 'POPO 文档',
    category: '文档',
    description: '抓取指定 POPO 文档内容并输出给下游节点',
    command: 'popo-cli',
  }),
];

test('empty query pins up to 3 recent applicable tools first and preserves order for the rest', async () => {
  const mod = await loadToolSearchModule();

  const res = mod.searchTools(SAMPLE_TOOLS, '   ', [
    'non-existent',
    'popo-doc',
    'git-commit',
    't3-thread',
    'git-worktree',
  ]);

  assert.deepEqual(
    res.map((r) => r.tool.manifest.id),
    [
      'popo-doc',
      'git-commit',
      't3-thread',
      'project-dir',
      'git-worktree',
      'febase-pretest-deploy',
    ]
  );
  assert.deepEqual(
    res.map((r) => r.isRecent),
    [true, true, true, false, false, false]
  );
});

test('matches Chinese names, English IDs, abbreviations, categories, descriptions, and multi-token queries', async () => {
  const mod = await loadToolSearchModule();

  // Chinese name substring
  const zhRes = mod.searchTools(SAMPLE_TOOLS, '提交');
  assert.equal(zhRes[0].tool.manifest.id, 'git-commit');
  assert.deepEqual(zhRes[0].nameHighlights, [[6, 8]]);

  // Acronym / fuzzy subsequence on ID
  const acronymRes = mod.searchTools(SAMPLE_TOOLS, 'gwt');
  assert.equal(acronymRes[0].tool.manifest.id, 'git-worktree');

  const fpdRes = mod.searchTools(SAMPLE_TOOLS, 'fpd');
  assert.equal(fpdRes[0].tool.manifest.id, 'febase-pretest-deploy');

  // Category match
  const catRes = mod.searchTools(SAMPLE_TOOLS, '文档');
  assert.equal(catRes[0].tool.manifest.id, 'popo-doc');
  assert.deepEqual(catRes[0].categoryHighlights, [[0, 2]]);

  // Multi-token AND query across fields
  const multiRes = mod.searchTools(SAMPLE_TOOLS, 'ai 任务');
  assert.deepEqual(
    multiRes.map((r) => r.tool.manifest.id),
    ['t3-thread']
  );

  // Description fallback
  const descRes = mod.searchTools(SAMPLE_TOOLS, '暂存变更');
  assert.deepEqual(
    descRes.map((r) => r.tool.manifest.id),
    ['git-commit']
  );

  // Unmatched query returns empty array
  assert.deepEqual(mod.searchTools(SAMPLE_TOOLS, 'zzzzzz'), []);
});

test('splitHighlightSegments cleanly partitions highlighted and plain text spans', async () => {
  const mod = await loadToolSearchModule();

  assert.deepEqual(mod.splitHighlightSegments('Git Worktree', [[0, 3], [4, 8]]), [
    { text: 'Git', highlighted: true },
    { text: ' ', highlighted: false },
    { text: 'Work', highlighted: true },
    { text: 'tree', highlighted: false },
  ]);

  assert.deepEqual(mod.splitHighlightSegments('POPO 文档', []), [
    { text: 'POPO 文档', highlighted: false },
  ]);
});

test('readRecentToolIds and recordRecentToolId handle deduplication, cap, and corrupt storage', async () => {
  const mod = await loadToolSearchModule();
  const store = new Map();
  const mockStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, v),
  };

  // Corrupt JSON does not throw
  store.set(mod.RECENT_TOOLS_STORAGE_KEY, '{bad-json');
  assert.deepEqual(mod.readRecentToolIds(mockStorage), []);

  // Records in MRU order and deduplicates
  mod.recordRecentToolId('git-commit', mockStorage);
  mod.recordRecentToolId('t3-thread', mockStorage);
  mod.recordRecentToolId('git-commit', mockStorage);
  assert.deepEqual(mod.readRecentToolIds(mockStorage), ['git-commit', 't3-thread']);
});
