import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ToolRegistry,
  isToolApplicableToParent,
  validateToolManifest,
} from '../dist/index.js';

test('validateToolManifest validates optional configure section', () => {
  const valid = validateToolManifest({
    id: 'demo-tool',
    name: 'Demo Tool',
    category: 'Test',
    mode: 'oneshot',
    command: 'echo hi',
    params: [
      {
        key: 'choice',
        label: 'Choice',
        type: 'select',
        optionsCommand: 'echo \'[{"label":"A","value":"a"}]\'',
      },
    ],
    configure: {
      title: 'Demo Settings',
      params: [{ key: 'mode', label: 'Mode', type: 'select' }],
      readCommand: 'echo \'{"mode":"fast"}\'',
      saveCommand: 'echo {{shell:params.mode}}',
    },
  });

  assert.equal(valid.configure?.title, 'Demo Settings');
  assert.equal(valid.configure?.params.length, 1);

  assert.throws(
    () =>
      validateToolManifest({
        id: 'bad-tool',
        name: 'Bad',
        category: 'Test',
        mode: 'oneshot',
        command: 'echo hi',
        configure: { params: [] },
      }),
    /saveCommand/
  );
});

test('resolveParamOptions runs optionsCommand with deduplication and static fallback', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-opts-test-'));
  const countFile = path.join(tmpDir, 'count.txt');
  const registry = new ToolRegistry(tmpDir);

  const sharedCmd = `echo x >> ${JSON.stringify(countFile)}; printf '%s' '[{"label":"One","value":"1"},{"label":"Two","value":"2"}]'`;
  const manifest = validateToolManifest({
    id: 'opt-tool',
    name: 'Opt Tool',
    category: 'Test',
    mode: 'oneshot',
    command: 'echo ok',
    params: [
      {
        key: 'first',
        label: 'First',
        type: 'select',
        optionsCommand: sharedCmd,
      },
      {
        key: 'second',
        label: 'Second',
        type: 'select',
        optionsCommand: sharedCmd,
      },
      {
        key: 'broken',
        label: 'Broken',
        type: 'select',
        options: [{ label: 'Fallback', value: 'fb' }],
        optionsCommand: 'exit 1',
      },
    ],
  });

  const resolved = await registry.resolveParamOptions(manifest);
  assert.deepEqual(resolved.first, [
    { label: 'One', value: '1' },
    { label: 'Two', value: '2' },
  ]);
  assert.deepEqual(resolved.second, resolved.first);
  assert.deepEqual(resolved.broken, [{ label: 'Fallback', value: 'fb' }]);

  // Identical commands in the same batch should only execute once
  const lines = fs.readFileSync(countFile, 'utf-8').trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 1);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('readToolConfig and saveToolConfig read/write generic tool config via shell commands', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-cfg-test-'));
  const storeFile = path.join(tmpDir, 'store.json');
  const registry = new ToolRegistry(tmpDir);

  const manifest = validateToolManifest({
    id: 'cfg-tool',
    name: 'Cfg Tool',
    category: 'Test',
    mode: 'oneshot',
    command: 'echo ok',
    configure: {
      params: [
        {
          key: 'tier',
          label: 'Tier',
          type: 'select',
          optionsCommand: `printf '%s' '[{"label":"Fast","value":"fast"},{"label":"Pro","value":"pro"}]'`,
        },
      ],
      readCommand: `cat ${JSON.stringify(storeFile)} 2>/dev/null || echo '{"tier":"fast"}'`,
      saveCommand: `node -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({ tier: process.argv[2] }))' ${JSON.stringify(storeFile)} {{shell:params.tier}}`,
    },
  });

  const before = await registry.readToolConfig(manifest);
  assert.deepEqual(before.values, { tier: 'fast' });
  assert.equal(before.optionsByKey.tier.length, 2);

  const saveRes = await registry.saveToolConfig(manifest, { tier: 'pro' });
  assert.equal(saveRes.ok, true);

  const after = await registry.readToolConfig(manifest);
  assert.deepEqual(after.values, { tier: 'pro' });
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('validateToolManifest supports mode "config" without command and hides it from node applicability', () => {
  const manifest = validateToolManifest({
    id: 'shared-config',
    name: 'Shared Config',
    category: 'AI',
    mode: 'config',
    configure: {
      params: [{ key: 'model', label: 'Model', type: 'text' }],
      saveCommand: 'echo {{shell:params.model}}',
    },
  });

  assert.equal(manifest.mode, 'config');
  assert.equal(manifest.command, '');
  assert.deepEqual(manifest.applicableParents, []);

  const rootNode = {
    id: 'root',
    parentId: null,
    kind: 'root',
    title: 'Root',
    params: {},
    createdAt: new Date().toISOString(),
  };
  assert.equal(isToolApplicableToParent(manifest, rootNode, {}), false);

  assert.throws(
    () =>
      validateToolManifest({
        id: 'bad-config',
        name: 'Bad Config',
        category: 'AI',
        mode: 'config',
      }),
    /configure/
  );
});

test('readToolConfig supports dynamic schema, TMIND_TOOLS_FILE injection, and json-stdin saveInput', async () => {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-dyn-cfg-test-'));
  const storeFile = path.join(tmpDir, 'saved.json');
  process.env.TMIND_HOME = tmpDir;

  try {
    const registry = new ToolRegistry(tmpDir);
    registry.installManifest({
      id: 'consumer-plugin',
      name: 'Consumer Plugin',
      category: 'Test',
      mode: 'oneshot',
      command: 'echo hi',
      consumes: ['shared-hub'],
      configMeta: { 'shared-hub': { fixed: true } },
    });

    const hub = validateToolManifest({
      id: 'shared-hub',
      name: 'Shared Hub',
      category: 'Test',
      mode: 'config',
      configure: {
        readCommand: `node -e 'const fs=require("fs"); const tools=JSON.parse(fs.readFileSync(process.env.TMIND_TOOLS_FILE,"utf8")); const consumers=tools.filter(t=>(t.consumes||[]).includes("shared-hub")); console.log(JSON.stringify({ __tmindConfigSchema: true, params: [{ key: "matrix", label: "Matrix", type: "table", columns: [{ key: "mode", label: "Mode", type: "select", options: [{ label: "A", value: "a" }] }], rows: consumers.map(c => ({ id: c.id, label: c.name })) }], values: { matrix: Object.fromEntries(consumers.map(c => [c.id, { mode: "a" }])) } }));'`,
        saveCommand: `node -e 'const fs=require("fs"); const input=fs.readFileSync(0,"utf8"); fs.writeFileSync(${JSON.stringify(storeFile)}, input);'`,
        saveInput: 'json-stdin',
      },
    });

    const readRes = await registry.readToolConfig(hub);
    assert.equal(Array.isArray(readRes.params), true);
    assert.equal(readRes.params?.[0]?.type, 'table');
    assert.equal(readRes.params?.[0]?.rows?.length, 1);
    assert.equal(readRes.params?.[0]?.rows?.[0]?.id, 'consumer-plugin');
    assert.deepEqual(readRes.values, { matrix: { 'consumer-plugin': { mode: 'a' } } });

    const saveRes = await registry.saveToolConfig(hub, {
      matrix: { 'consumer-plugin': { mode: 'b' } },
    });
    assert.equal(saveRes.ok, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(storeFile, 'utf-8')), {
      matrix: { 'consumer-plugin': { mode: 'b' } },
    });
  } finally {
    if (prevHome === undefined) delete process.env.TMIND_HOME;
    else process.env.TMIND_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('readToolConfig preserves static and dynamic configure sub-tabs', async () => {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-tabs-cfg-test-'));
  process.env.TMIND_HOME = tmpDir;

  try {
    const registry = new ToolRegistry(tmpDir);

    const staticTool = validateToolManifest({
      id: 'tabbed-static',
      name: 'Tabbed Static',
      category: 'Test',
      mode: 'config',
      configure: {
        tabs: [
          { id: 'config', label: '配置' },
          { id: 'knowledge', label: '知识库', badge: '2' },
          { id: 'config', label: '重复应被忽略' },
        ],
        params: [
          { key: 'a', label: 'A', type: 'text', tab: 'config' },
          { key: 'b', label: 'B', type: 'text', tab: 'knowledge' },
        ],
        saveCommand: 'echo ok',
      },
    });
    assert.deepEqual(staticTool.configure?.tabs, [
      { id: 'config', label: '配置' },
      { id: 'knowledge', label: '知识库', badge: '2' },
    ]);
    const staticRead = await registry.readToolConfig(staticTool);
    assert.deepEqual(staticRead.tabs, [
      { id: 'config', label: '配置' },
      { id: 'knowledge', label: '知识库', badge: '2' },
    ]);

    const dynamicTool = validateToolManifest({
      id: 'tabbed-dynamic',
      name: 'Tabbed Dynamic',
      category: 'Test',
      mode: 'config',
      configure: {
        readCommand: `node -e 'console.log(JSON.stringify({ tabs: [{ id: "config", label: "配置" }, { id: "knowledge", label: "知识库", badge: "4" }], params: [{ key: "mode", label: "Mode", type: "text", tab: "config" }, { key: "kb", label: "KB", type: "text", tab: "knowledge" }], values: { mode: "auto", kb: "x" } }))'`,
        saveCommand: 'echo ok',
      },
    });
    const dynamicRead = await registry.readToolConfig(dynamicTool);
    assert.deepEqual(dynamicRead.tabs, [
      { id: 'config', label: '配置' },
      { id: 'knowledge', label: '知识库', badge: '4' },
    ]);
    assert.equal(dynamicRead.params?.[0]?.tab, 'config');
    assert.equal(dynamicRead.params?.[1]?.tab, 'knowledge');
  } finally {
    if (prevHome === undefined) delete process.env.TMIND_HOME;
    else process.env.TMIND_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('validateToolManifest preserves finite configure.order and ignores non-numeric values', () => {
  const ordered = validateToolManifest({
    id: 'ordered-tool',
    name: 'Ordered Tool',
    category: 'Test',
    mode: 'oneshot',
    command: 'echo ok',
    configure: {
      order: 100,
      params: [{ key: 'k', label: 'K', type: 'text' }],
      saveCommand: 'echo ok',
    },
  });
  assert.equal(ordered.configure?.order, 100);

  const invalidOrder = validateToolManifest({
    id: 'invalid-order-tool',
    name: 'Invalid Order Tool',
    category: 'Test',
    mode: 'oneshot',
    command: 'echo ok',
    configure: {
      order: 'last',
      params: [{ key: 'k', label: 'K', type: 'text' }],
      saveCommand: 'echo ok',
    },
  });
  assert.equal(invalidOrder.configure?.order, undefined);
});
