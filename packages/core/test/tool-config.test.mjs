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
