import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkflowStore } from '../dist/index.js';

test('WorkflowStore.rename updates workflow name, syncs root title, and preserves nodes and inputs', () => {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-rename-core-test-'));
  process.env.TMIND_HOME = tmpDir;

  try {
    const store = new WorkflowStore();
    const created = store.create('原始流水线');
    const saved = store.save({
      ...created,
      inputs: [{ key: 'branch', label: '分支', type: 'text', required: true }],
      nodes: [
        ...created.nodes,
        {
          id: 'n_step1',
          parentId: 'root',
          kind: 'tool',
          toolId: 'shell-command',
          title: '构建步骤',
          params: { command: 'pnpm build' },
          createdAt: created.updatedAt,
        },
      ],
    });

    const renamed = store.rename(saved.id, '  发布流水线  ');
    assert.ok(renamed);
    assert.equal(renamed.id, saved.id);
    assert.equal(renamed.name, '发布流水线');
    assert.equal(renamed.nodes.find((n) => n.kind === 'root')?.title, '发布流水线');
    assert.equal(renamed.nodes.find((n) => n.id === 'n_step1')?.title, '构建步骤');
    assert.deepEqual(renamed.inputs, saved.inputs);

    // Persisted on disk
    const reloaded = store.load(saved.id);
    assert.ok(reloaded);
    assert.equal(reloaded.name, '发布流水线');
    assert.equal(reloaded.nodes.find((n) => n.kind === 'root')?.title, '发布流水线');

    // Missing or unsafe ID returns undefined
    assert.equal(store.rename('wf_nonexistent', '新名称'), undefined);
    assert.equal(store.rename('../escape', '新名称'), undefined);

    // Blank name throws
    assert.throws(() => store.rename(saved.id, '   '), /Workflow name is required/);
  } finally {
    if (prevHome === undefined) delete process.env.TMIND_HOME;
    else process.env.TMIND_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
