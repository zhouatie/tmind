import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ExecutionEngine,
  ToolRegistry,
  createEmptyWorkflow,
} from '../dist/index.js';

function withTempEnv(fn) {
  const prevHome = process.env.TMIND_HOME;
  const prevPath = process.env.PATH;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-path-test-'));
  const binDir = path.join(tmpDir, 'custom-bin');
  fs.mkdirSync(binDir, { recursive: true });
  process.env.TMIND_HOME = path.join(tmpDir, 'tmind-home');
  process.env.PATH = `${binDir}:${prevPath || ''}`;

  return Promise.resolve()
    .then(() => fn({ tmpDir, binDir }))
    .finally(() => {
      if (prevHome === undefined) {
        delete process.env.TMIND_HOME;
      } else {
        process.env.TMIND_HOME = prevHome;
      }
      if (prevPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = prevPath;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
}

test('installToolCli and ExecutionEngine preserve parent PATH precedence over login path_helper', async () => {
  await withTempEnv(async ({ tmpDir, binDir }) => {
    const fakeLs = path.join(binDir, 'ls');
    fs.writeFileSync(fakeLs, '#!/bin/sh\necho "CUSTOM_BIN_WINNER"\n', { mode: 0o755 });

    const registry = new ToolRegistry(tmpDir);
    const manifest = {
      id: 'path-check',
      name: 'Path Check',
      category: 'Test',
      mode: 'oneshot',
      command: 'ls',
      installCommand: 'ls',
      params: [],
    };
    registry.installManifest(manifest);

    const installRes = await registry.installToolCli(manifest);
    assert.equal(installRes.ok, true);
    assert.equal(installRes.output.trim(), 'CUSTOM_BIN_WINNER');

    const engine = new ExecutionEngine(registry);
    const doc = createEmptyWorkflow('Path Precedence');
    doc.nodes.push({
      id: 'n1',
      parentId: 'root',
      kind: 'tool',
      title: 'Check PATH',
      toolId: 'path-check',
      params: {},
      createdAt: new Date().toISOString(),
    });

    const res = await engine.runWorkflow(doc, { cwd: tmpDir });
    assert.equal(res.ok, true);
    assert.equal(res.states.n1?.status, 'success');
    assert.equal(res.states.n1?.output.trim(), 'CUSTOM_BIN_WINNER');
  });
});
