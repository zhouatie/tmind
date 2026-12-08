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

test('server Run APIs support workflow inputs, pauseAfter, continue, and parallel runs', async () => {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-server-test-'));
  process.env.TMIND_HOME = tmpDir;

  let server;
  try {
    server = await startServer({ port: 0, host: '127.0.0.1', workspaceCwd: tmpDir });
    const base = server.url;

    // Install two generic test tools
    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'step-a',
          name: 'Step A',
          category: 'Test',
          mode: 'oneshot',
          provides: {
            branch: '{{output.json.branch}}',
            reviewLink: '{{output.json.link}}',
          },
          externalUrl: '{{context.reviewLink}}',
          titleTemplate: '{{params.branch}}',
          params: [{ key: 'branch', label: 'Branch', type: 'text', required: true }],
          command:
            'node -e "const b = process.argv[1]; console.log(JSON.stringify({ branch: b, link: \'https://example.test/\' + b }));" {{shell:params.branch}}',
        },
      }),
    });

    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'step-b',
          name: 'Step B',
          category: 'Test',
          mode: 'oneshot',
          command: 'printf "done:%s" {{shell:context.branch}}',
        },
      }),
    });

    // Create workflow and declare inputs
    const wfRes = await (
      await fetch(`${base}/api/workflows`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Release Flow' }),
      })
    ).json();
    const wfId = wfRes.workflow.id;

    await fetch(`${base}/api/workflows/${wfId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        inputs: [{ key: 'branch', label: '分支', type: 'text', required: true }],
      }),
    });

    const nodeARes = await (
      await fetch(`${base}/api/workflows/${wfId}/nodes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          parentId: 'root',
          toolId: 'step-a',
          params: { branch: '{{inputs.branch}}' },
          pauseAfter: true,
          autoRun: false,
        }),
      })
    ).json();
    const nodeAId = nodeARes.node.id;

    const nodeBRes = await (
      await fetch(`${base}/api/workflows/${wfId}/nodes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          parentId: nodeAId,
          toolId: 'step-b',
          params: {},
          autoRun: false,
        }),
      })
    ).json();
    const nodeBId = nodeBRes.node.id;

    // Launch Run 1 & Run 2
    const run1Res = await (
      await fetch(`${base}/api/workflows/${wfId}/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ inputs: { branch: 'feat/one' } }),
      })
    ).json();
    const run2Res = await (
      await fetch(`${base}/api/workflows/${wfId}/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ inputs: { branch: 'feat/two' } }),
      })
    ).json();

    // Both pause cleanly at nodeA
    const pausedRun1 = await waitFor(async () => {
      const r = await (await fetch(`${base}/api/workflows/${wfId}/runs/${run1Res.run.id}`)).json();
      return r.run.status === 'waiting' ? r.run : null;
    });
    const pausedRun2 = await waitFor(async () => {
      const r = await (await fetch(`${base}/api/workflows/${wfId}/runs/${run2Res.run.id}`)).json();
      return r.run.status === 'waiting' ? r.run : null;
    });

    assert.equal(pausedRun1.states[nodeAId].externalUrl, 'https://example.test/feat/one');
    assert.equal(pausedRun2.states[nodeAId].externalUrl, 'https://example.test/feat/two');
    assert.equal(pausedRun1.states[nodeBId], undefined);

    // Continue only Run 1
    const contResp = await fetch(
      `${base}/api/workflows/${wfId}/runs/${run1Res.run.id}/nodes/${nodeAId}/continue`,
      { method: 'POST' }
    );
    assert.equal(contResp.status, 200);

    const doneRun1 = await waitFor(async () => {
      const r = await (await fetch(`${base}/api/workflows/${wfId}/runs/${run1Res.run.id}`)).json();
      return r.run.status === 'success' ? r.run : null;
    });
    assert.equal(doneRun1.states[nodeBId].output.trim(), 'done:feat/one');

    // Run 2 should still be waiting and untouched
    const stillWaitingRun2 = await (
      await fetch(`${base}/api/workflows/${wfId}/runs/${run2Res.run.id}`)
    ).json();
    assert.equal(stillWaitingRun2.run.status, 'waiting');
    assert.equal(stillWaitingRun2.run.states[nodeBId], undefined);

    // Delete Run 2
    const delResp = await fetch(`${base}/api/workflows/${wfId}/runs/${run2Res.run.id}`, {
      method: 'DELETE',
    });
    assert.equal(delResp.status, 200);

    const listResp = await (await fetch(`${base}/api/workflows/${wfId}/runs`)).json();
    assert.equal(listResp.runs.length, 1);
    assert.equal(listResp.runs[0].id, run1Res.run.id);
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
