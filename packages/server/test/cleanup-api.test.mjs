import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../dist/index.js';

async function waitFor(predicate, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('Timed out waiting for condition');
}

function makeTempWorkspaceTool(workspaceRoot) {
  return {
    id: 'mock-ws',
    name: 'Mock Workspace',
    category: 'Test',
    mode: 'oneshot',
    provides: {
      cwd: '{{output.json.dir}}',
      createdDir: '{{output.json.createdDir}}',
      wsName: '{{output.json.wsName}}',
    },
    cleanup: {
      requiresContext: ['createdDir'],
      cwd: workspaceRoot,
      resourceLabel: '{{context.wsName}}',
      confirmForceExitCodes: [3],
      command: `node -e '
        const fs = require("fs");
        const path = require("path");
        const dir = process.argv[1];
        if (!fs.existsSync(dir)) process.exit(0);
        if (fs.existsSync(path.join(dir, "dirty.txt"))) {
          console.log(JSON.stringify({ ok: false, needsForce: true, reason: "存在未提交改动" }));
          process.exit(3);
        }
        fs.rmSync(dir, { recursive: true, force: true });
      ' {{shell:context.createdDir}}`,
      forceCommand: `node -e '
        const fs = require("fs");
        const dir = process.argv[1];
        fs.rmSync(dir, { recursive: true, force: true });
      ' {{shell:context.createdDir}}`,
    },
    params: [
      { key: 'name', label: 'Name', type: 'text', required: true },
      { key: 'dirty', label: 'Dirty', type: 'boolean' },
    ],
    command: `node -e '
      const fs = require("fs");
      const path = require("path");
      const base = process.argv[1];
      const name = process.argv[2];
      const dirty = process.argv[3] === "true";
      const dir = path.join(base, name);
      fs.mkdirSync(dir, { recursive: true });
      if (dirty) fs.writeFileSync(path.join(dir, "dirty.txt"), "wip");
      console.log(JSON.stringify({ dir, createdDir: dir, wsName: name }));
    ' ${JSON.stringify(workspaceRoot)} {{shell:params.name}} {{shell:params.dirty}}`,
  };
}

test('server cleanup APIs support standalone run cleanup, safe->force delete run, and blueprint subtree delete cleanup', async () => {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-cleanup-api-'));
  const workspaceRoot = path.join(tmpDir, 'ws');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  process.env.TMIND_HOME = tmpDir;

  let server;
  try {
    server = await startServer({ port: 0, host: '127.0.0.1', workspaceCwd: tmpDir });
    const base = server.url;

    const installRes = await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifest: makeTempWorkspaceTool(workspaceRoot) }),
    });
    assert.equal(installRes.status, 200);

    const wfRes = await fetch(`${base}/api/workflows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Cleanup API Flow' }),
    });
    const { workflow } = await wfRes.json();

    // Create parent node in blueprint (dirty=true)
    const createNodeRes = await fetch(`${base}/api/workflows/${workflow.id}/nodes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        parentId: 'root',
        toolId: 'mock-ws',
        params: { name: 'bp-dirty', dirty: true },
        autoRun: true,
      }),
    });
    const { node: bpNode } = await createNodeRes.json();

    // Wait for blueprint node to finish and register cleanable state
    await waitFor(async () => {
      const r = await fetch(`${base}/api/workflows/${workflow.id}`);
      const d = await r.json();
      return d.states[bpNode.id]?.cleanupStatus === 'pending' ? d : null;
    });
    assert.equal(fs.existsSync(path.join(workspaceRoot, 'bp-dirty')), true);

    // 1. Delete blueprint node with cleanup=1 (safe) -> 409 needsForce, node NOT deleted
    const delBlockedRes = await fetch(
      `${base}/api/workflows/${workflow.id}/nodes/${bpNode.id}?cleanup=1`,
      { method: 'DELETE' }
    );
    assert.equal(delBlockedRes.status, 409);
    const delBlockedBody = await delBlockedRes.json();
    assert.equal(delBlockedBody.needsForce, true);
    assert.equal(delBlockedBody.blockedNodes.length, 1);
    assert.equal(delBlockedBody.blockedNodes[0].resourceLabel, 'bp-dirty');
    assert.equal(fs.existsSync(path.join(workspaceRoot, 'bp-dirty')), true);

    // Verify node still exists in workflow
    const wfStillHasNode = await (await fetch(`${base}/api/workflows/${workflow.id}`)).json();
    assert.equal(
      wfStillHasNode.workflow.nodes.some((n) => n.id === bpNode.id),
      true
    );

    // 2. Retry delete blueprint node with cleanup=1&force=1 -> cleans resource and removes node
    const delForcedRes = await fetch(
      `${base}/api/workflows/${workflow.id}/nodes/${bpNode.id}?cleanup=1&force=1`,
      { method: 'DELETE' }
    );
    assert.equal(delForcedRes.status, 200);
    assert.equal(fs.existsSync(path.join(workspaceRoot, 'bp-dirty')), false);

    // 3. Re-add node without autoRun for multi-round Run testing
    const createRunNodeRes = await fetch(`${base}/api/workflows/${workflow.id}/nodes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        parentId: 'root',
        toolId: 'mock-ws',
        params: { name: 'run-ws', dirty: true },
        autoRun: false,
      }),
    });
    const { node: runNode } = await createRunNodeRes.json();

    // Start a run
    const startRunRes = await fetch(`${base}/api/workflows/${workflow.id}/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'round-1' }),
    });
    const { run } = await startRunRes.json();

    await waitFor(async () => {
      const r = await fetch(`${base}/api/workflows/${workflow.id}/runs/${run.id}`);
      const d = await r.json();
      return d.run.states[runNode.id]?.cleanupStatus === 'pending' ? d.run : null;
    });

    // Global runs API reports cleanableCount = 1
    const globalRuns = await (await fetch(`${base}/api/runs`)).json();
    const targetGlobal = globalRuns.runs.find((item) => item.id === run.id);
    assert.equal(targetGlobal?.cleanableCount, 1);

    // 4. Standalone run cleanup (safe) -> needsForce=true
    const safeCleanRes = await fetch(
      `${base}/api/workflows/${workflow.id}/runs/${run.id}/cleanup`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: false }),
      }
    );
    assert.equal(safeCleanRes.status, 200);
    const safeCleanBody = await safeCleanRes.json();
    assert.equal(safeCleanBody.needsForce, true);
    assert.equal(fs.existsSync(path.join(workspaceRoot, 'run-ws')), true);

    // 5. Delete run with cleanup=1 (safe) -> 409 needsForce, run preserved
    const delRunBlocked = await fetch(
      `${base}/api/workflows/${workflow.id}/runs/${run.id}?cleanup=1`,
      { method: 'DELETE' }
    );
    assert.equal(delRunBlocked.status, 409);

    // 6. Delete run with cleanup=1&force=1 -> cleans worktree and deletes run
    const delRunForced = await fetch(
      `${base}/api/workflows/${workflow.id}/runs/${run.id}?cleanup=1&force=1`,
      { method: 'DELETE' }
    );
    assert.equal(delRunForced.status, 200);
    assert.equal(fs.existsSync(path.join(workspaceRoot, 'run-ws')), false);

    // Verify run is gone
    const afterDel = await fetch(`${base}/api/workflows/${workflow.id}/runs/${run.id}`);
    assert.equal(afterDel.status, 404);
  } finally {
    if (server) {
      await server.close();
    }
    if (prevHome === undefined) {
      delete process.env.TMIND_HOME;
    } else {
      process.env.TMIND_HOME = prevHome;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
