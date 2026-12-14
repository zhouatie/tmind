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

test('server API supports manualOnly flags, batch-update, scoped new runs, and in-place scoped branch runs', async () => {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-scope-api-test-'));
  process.env.TMIND_HOME = tmpDir;

  let server;
  try {
    server = await startServer({ port: 0, host: '127.0.0.1', workspaceCwd: tmpDir });
    const base = server.url;
    const logPath = path.join(tmpDir, 'api-run.log');

    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'step',
          name: 'Step',
          category: 'Test',
          mode: 'oneshot',
          params: [{ key: 'label', label: 'Label', type: 'text' }],
          command: `node -e "const fs=require('fs'); fs.appendFileSync(process.argv[1], process.argv[2] + '\\n'); console.log(process.argv[2]);" ${JSON.stringify(logPath)} {{shell:params.label}}`,
        },
      }),
    });

    const wfRes = await (
      await fetch(`${base}/api/workflows`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Branched Pipeline' }),
      })
    ).json();
    const wfId = wfRes.workflow.id;

    const addNode = async (parentId, label, extra = {}) => {
      const res = await (
        await fetch(`${base}/api/workflows/${wfId}/nodes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            parentId,
            toolId: 'step',
            title: label,
            params: { label },
            autoRun: false,
            ...extra,
          }),
        })
      ).json();
      return res.node;
    };

    const raven = await addNode('root', 'raven');
    const dir1 = await addNode(raven.id, 'dir1');
    const febase = await addNode(dir1.id, 'febase');
    const sync = await addNode(raven.id, 'sync');
    const midscene = await addNode(sync.id, 'midscene');
    const t3 = await addNode(raven.id, 't3');
    const gen = await addNode(t3.id, 'gen');
    const mara = await addNode(gen.id, 'mara');

    // Batch-update dir1 to manualOnly: true
    const batchRes = await (
      await fetch(`${base}/api/workflows/${wfId}/nodes/batch-update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodeIds: [dir1.id], manualOnly: true }),
      })
    ).json();
    assert.equal(batchRes.workflow.nodes.find((n) => n.id === dir1.id)?.manualOnly, true);

    // 1. Scoped new run: only raven -> t3 -> gen -> mara
    const scopedRunRes = await (
      await fetch(`${base}/api/workflows/${wfId}/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Mara Only',
          includedNodeIds: [raven.id, t3.id, gen.id, mara.id],
          start: true,
        }),
      })
    ).json();
    const runId = scopedRunRes.run.id;
    assert.deepEqual(scopedRunRes.run.includedNodeIds, [raven.id, t3.id, gen.id, mara.id]);

    const doneRun = await waitFor(async () => {
      const r = await (await fetch(`${base}/api/workflows/${wfId}/runs/${runId}`)).json();
      return r.run.status === 'success' ? r.run : null;
    });
    assert.equal(doneRun.states[mara.id]?.status, 'success');
    assert.equal(doneRun.states[sync.id], undefined);
    assert.equal(doneRun.states[dir1.id], undefined);
    assert.equal(doneRun.states[febase.id], undefined);

    // Inspect exposes manualOnly and includedNodeIds
    const inspect = await (
      await fetch(`${base}/api/workflows/${wfId}/runs/${runId}/inspect`)
    ).json();
    assert.equal(inspect.run.status, 'success');
    assert.deepEqual(inspect.run.includedNodeIds, [raven.id, t3.id, gen.id, mara.id]);
    assert.equal(inspect.nodes.find((n) => n.id === dir1.id)?.manualOnly, true);

    // 2. In-place scoped branch execution reusing completed raven
    fs.writeFileSync(logPath, '');
    const inPlaceRes = await fetch(`${base}/api/workflows/${wfId}/runs/${runId}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        includedNodeIds: [raven.id, sync.id, midscene.id],
        reuseCompletedNodeIds: [raven.id],
      }),
    });
    assert.equal(inPlaceRes.status, 200);

    await waitFor(async () => {
      const r = await (await fetch(`${base}/api/workflows/${wfId}/runs/${runId}`)).json();
      return r.run.states[midscene.id]?.status === 'success' && r.run.status === 'success'
        ? r.run
        : null;
    });
    const inPlaceExecuted = fs.readFileSync(logPath, 'utf-8').trim().split('\n');
    assert.deepEqual(inPlaceExecuted, ['sync', 'midscene']);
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
