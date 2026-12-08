import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../dist/index.js';

test('server supports batch-delete and paste subtrees across nodes and workflows', async () => {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-batch-paste-test-'));
  process.env.TMIND_HOME = tmpDir;

  let server;
  try {
    server = await startServer({ port: 0, host: '127.0.0.1', workspaceCwd: tmpDir });
    const base = server.url;

    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'echo-step',
          name: 'Echo Step',
          category: 'Test',
          mode: 'oneshot',
          titleTemplate: '{{params.label}}',
          params: [{ key: 'label', label: 'Label', type: 'text' }],
          command: 'printf "%s" {{shell:params.label}}',
        },
      }),
    });

    const wf1 = (
      await (
        await fetch(`${base}/api/workflows`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Flow 1' }),
        })
      ).json()
    ).workflow;

    // Build tree: root -> A -> A1, root -> B
    const createNode = async (workflowId, parentId, label, pauseAfter = false) => {
      const res = await fetch(`${base}/api/workflows/${workflowId}/nodes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          parentId,
          toolId: 'echo-step',
          params: { label },
          pauseAfter,
          autoRun: false,
        }),
      });
      assert.equal(res.status, 201);
      return (await res.json()).node;
    };

    const nodeA = await createNode(wf1.id, 'root', 'Branch A', true);
    const nodeA1 = await createNode(wf1.id, nodeA.id, 'Child A1');
    const nodeB = await createNode(wf1.id, 'root', 'Branch B');

    // Paste subtree (A -> A1) under B
    const pasteRes = await fetch(`${base}/api/workflows/${wf1.id}/nodes/paste`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        parentId: nodeB.id,
        nodes: [
          {
            id: nodeA.id,
            parentId: null,
            toolId: 'echo-step',
            title: 'Branch A',
            params: { label: 'Branch A' },
            pauseAfter: true,
          },
          {
            id: nodeA1.id,
            parentId: nodeA.id,
            toolId: 'echo-step',
            title: 'Child A1',
            params: { label: 'Child A1' },
          },
        ],
      }),
    });
    assert.equal(pasteRes.status, 201);
    const pasteData = await pasteRes.json();
    assert.equal(pasteData.pastedRootIds.length, 1);
    assert.equal(pasteData.pastedNodes.length, 2);

    const pastedA = pasteData.pastedNodes[0];
    const pastedA1 = pasteData.pastedNodes[1];
    assert.notEqual(pastedA.id, nodeA.id);
    assert.notEqual(pastedA1.id, nodeA1.id);
    assert.equal(pastedA.parentId, nodeB.id);
    assert.equal(pastedA1.parentId, pastedA.id);
    assert.equal(pastedA.pauseAfter, true);
    assert.equal(pastedA.resolvedContext, undefined);
    assert.equal(pasteData.workflow.nodes.length, 6); // root + A + A1 + B + pastedA + pastedA1

    // Verify paste did not auto-run nodes
    const wfStateAfterPaste = await (await fetch(`${base}/api/workflows/${wf1.id}`)).json();
    assert.equal(wfStateAfterPaste.states[pastedA.id], undefined);
    assert.equal(wfStateAfterPaste.states[pastedA1.id], undefined);

    // Batch-delete root (ignored) + nodeA (includes A1) + pastedA (includes pastedA1)
    const deleteRes = await fetch(`${base}/api/workflows/${wf1.id}/nodes/batch-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nodeIds: ['root', nodeA.id, pastedA.id] }),
    });
    assert.equal(deleteRes.status, 200);
    const deleteData = await deleteRes.json();
    assert.equal(deleteData.deletedIds.length, 4);
    assert.deepEqual(
      deleteData.workflow.nodes.map((n) => n.id),
      ['root', nodeB.id]
    );
  } finally {
    await server?.close();
    if (prevHome === undefined) {
      delete process.env.TMIND_HOME;
    } else {
      process.env.TMIND_HOME = prevHome;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
