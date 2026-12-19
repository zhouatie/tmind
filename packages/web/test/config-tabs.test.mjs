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

test('resolveConfigTabs normalizes explicit tabs and derives tabs from field.tab when undeclared', async () => {
  const mod = await loadModule('src/config-tabs.ts');

  const explicit = mod.resolveConfigTabs(
    [
      { id: 'config', label: '配置' },
      { id: 'knowledge', label: '知识库', badge: '4' },
      { id: 'config', label: '重复' },
    ],
    []
  );
  assert.deepEqual(explicit, [
    { id: 'config', label: '配置' },
    { id: 'knowledge', label: '知识库', badge: '4' },
  ]);

  const derived = mod.resolveConfigTabs(undefined, [
    { key: 'a', label: 'A', type: 'text', tab: '基础' },
    { key: 'b', label: 'B', type: 'text', tab: '知识库' },
    { key: 'c', label: 'C', type: 'text', tab: '基础' },
  ]);
  assert.deepEqual(derived, [
    { id: '基础', label: '基础' },
    { id: '知识库', label: '知识库' },
  ]);

  // Single tab collapses to no tab bar
  assert.deepEqual(
    mod.resolveConfigTabs([{ id: 'only', label: '唯一' }], [
      { key: 'a', label: 'A', type: 'text', tab: 'only' },
    ]),
    []
  );
});

test('filterFieldsForTab routes untagged fields to first tab and preserves valid active tab', async () => {
  const mod = await loadModule('src/config-tabs.ts');

  const tabs = [
    { id: 'config', label: '配置' },
    { id: 'knowledge', label: '知识库', badge: '3' },
  ];
  const fields = [
    { key: 'defaultPlatform', label: '默认测试平台', type: 'select', tab: 'config' },
    { key: 'legacyUntagged', label: '遗留字段', type: 'text' },
    { key: 'knowledgeMode', label: '沉淀模式', type: 'select', tab: 'knowledge' },
    { key: 'learnedKnowledge', label: '已沉淀经验', type: 'table', tab: 'knowledge' },
  ];

  assert.equal(mod.resolveActiveConfigTabId(tabs, ''), 'config');
  assert.equal(mod.resolveActiveConfigTabId(tabs, 'knowledge'), 'knowledge');
  assert.equal(mod.resolveActiveConfigTabId(tabs, 'missing'), 'config');

  const configFields = mod.filterFieldsForTab(fields, tabs, 'config');
  assert.deepEqual(
    configFields.map((f) => f.key),
    ['defaultPlatform', 'legacyUntagged']
  );

  const knowledgeFields = mod.filterFieldsForTab(fields, tabs, 'knowledge');
  assert.deepEqual(
    knowledgeFields.map((f) => f.key),
    ['knowledgeMode', 'learnedKnowledge']
  );

  assert.equal(mod.resolveFieldTabId(fields[1], tabs), 'config');
  assert.equal(mod.resolveFieldTabId(fields[2], tabs), 'knowledge');
});
