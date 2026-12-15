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
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('Timed out waiting for condition');
}

test('server API supports runOnce skip-with-context-passthrough and mutual exclusion with manualOnly', async () => {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-once-api-test-'));
  process.env.TMIND_HOME = tmpDir;

  let server;
  try {
    server = await startServer({ port: 0, host: '127.0.0.1', workspaceCwd: tmpDir });
    const base = server.url;
    const logPath = path.join(tmpDir, 'once-run.log');

    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'init-ws',
          name: 'Init Workspace',
          category: 'Test',
          mode: 'oneshot',
          provides: {
            workspaceId: '{{output.json.workspaceId}}',
          },
          params: [{ key: 'tag', label: 'Tag', type: 'text' }],
          command: `node -e "const fs=require('fs'); fs.appendFileSync(process.argv[1], 'init:' + process.argv[2] + '\\n'); console.log(JSON.stringify({ workspaceId: 'ws-' + process.argv[2] }));" ${JSON.stringify(logPath)} {{shell:params.tag}}`,
        },
      }),
    });

    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'use-ws',
          name: 'Use Workspace',
          category: 'Test',
          mode: 'oneshot',
          params: [{ key: 'label', label: 'Label', type: 'text' }],
          command: `node -e "const fs=require('fs'); fs.appendFileSync(process.argv[1], 'use:' + process.argv[2] + ':' + process.argv[3] + '\\n'); console.log('ok:' + process.argv[3]);" ${JSON.stringify(logPath)} {{shell:params.label}} {{shell:context.workspaceId}}`,
        },
      }),
    });

    const wfRes = await (
      await fetch(`${base}/api/workflows`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Once Pipeline' }),
      })
    ).json();
    const wfId = wfRes.workflow.id;

    const initRes = await (
      await fetch(`${base}/api/workflows/${wfId}/nodes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          parentId: 'root',
          toolId: 'init-ws',
          params: { tag: 'alpha' },
          runOnce: true,
          autoRun: false,
        }),
      })
    ).json();
    const initNode = initRes.node;
    assert.equal(initNode.runOnce, true);
    assert.equal(initNode.manualOnly, undefined);

    const useRes = await (
      await fetch(`${base}/api/workflows/${wfId}/nodes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          parentId: initNode.id,
          toolId: 'use-ws',
          params: { label: 'step' },
          autoRun: false,
        }),
      })
    ).json();
    const useNode = useRes.node;

    // Mutual exclusion: switching to manualOnly clears runOnce, switching back clears manualOnly
    const patchManual = await (
      await fetch(`${base}/api/workflows/${wfId}/nodes/${initNode.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ manualOnly: true }),
      })
    ).json();
    const afterManual = patchManual.workflow.nodes.find((n) => n.id === initNode.id);
    assert.equal(afterManual?.manualOnly, true);
    assert.equal(afterManual?.runOnce, undefined);

    const patchOnce = await (
      await fetch(`${base}/api/workflows/${wfId}/nodes/${initNode.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runOnce: true }),
      })
    ).json();
    const afterOnce = patchOnce.workflow.nodes.find((n) => n.id === initNode.id);
    assert.equal(afterOnce?.runOnce, true);
    assert.equal(afterOnce?.manualOnly, undefined);

    // First run executes both init (runOnce) and use
    const runCreate = await (
      await fetch(`${base}/api/workflows/${wfId}/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Run 1', start: true }),
      })
    ).json();
    const runId = runCreate.run.id;

    await waitFor(async () => {
      const r = await (await fetch(`${base}/api/workflows/${wfId}/runs/${runId}`)).json();
      return r.run.status === 'success' ? r.run : null;
    });

    const firstLines = fs.readFileSync(logPath, 'utf-8').trim().split('\n');
    assert.deepEqual(firstLines, ['init:alpha', 'use:step:ws-alpha']);

    // Inspect exposes runOnce: true
    const inspect = await (
      await fetch(`${base}/api/workflows/${wfId}/runs/${runId}/inspect`)
    ).json();
    assert.equal(inspect.nodes.find((n) => n.id === initNode.id)?.runOnce, true);

    // Re-running the workflow in the same run skips init (runOnce) and passes context to use
    await fetch(`${base}/api/workflows/${wfId}/runs/${runId}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });

    await waitFor(async () => {
      const lines = fs.readFileSync(logPath, 'utf-8').trim().split('\n');
      return lines.length >= 3 ? lines : null;
    });

    const secondLines = fs.readFileSync(logPath, 'utf-8').trim().split('\n');
    assert.deepEqual(secondLines, ['init:alpha', 'use:step:ws-alpha', 'use:step:ws-alpha']);

    // Explicit direct node run still forces re-execution of runOnce node
    await fetch(`${base}/api/workflows/${wfId}/runs/${runId}/nodes/${initNode.id}/run`, {
      method: 'POST',
    });

    await waitFor(async () => {
      const lines = fs.readFileSync(logPath, 'utf-8').trim().split('\n');
      return lines.length >= 4 ? lines : null;
    });

    const thirdLines = fs.readFileSync(logPath, 'utf-8').trim().split('\n');
    assert.deepEqual(thirdLines, [
      'init:alpha',
      'use:step:ws-alpha',
      'use:step:ws-alpha',
      'init:alpha',
    ]);
    assert.ok(useNode.id);
  } finally {
    if (server) await server.close();
    if (prevHome === undefined) delete process.env.TMIND_HOME;
    else process.env.TMIND_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('server API contextual quick-run inherits parent context and inputs without mutating tree and preserves context on rerun', async () => {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-quick-run-api-test-'));
  process.env.TMIND_HOME = tmpDir;

  let server;
  try {
    server = await startServer({ port: 0, host: '127.0.0.1', workspaceCwd: tmpDir });
    const base = server.url;
    const workSubdir = path.join(tmpDir, 'repo-dir');
    fs.mkdirSync(workSubdir, { recursive: true });

    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'ctx-parent',
          name: 'Workspace',
          category: 'Test',
          mode: 'oneshot',
          provides: {
            cwd: '{{output.json.cwd}}',
            ticketId: '{{output.json.ticketId}}',
          },
          command: `node -e "console.log(JSON.stringify({ cwd: process.argv[1], ticketId: 'TICK-42' }));" ${JSON.stringify(workSubdir)}`,
        },
      }),
    });

    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'quick-op',
          name: 'Quick Op',
          category: 'Test',
          mode: 'oneshot',
          params: [{ key: 'note', label: 'Note', type: 'text' }],
          command: `node -e "console.log([process.cwd(), process.argv[1], process.argv[2], process.argv[3]].join('|'));" {{shell:context.ticketId}} {{shell:inputs.envName}} {{shell:params.note}}`,
        },
      }),
    });

    const wfRes = await (
      await fetch(`${base}/api/workflows`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Quick Run WF' }),
      })
    ).json();
    const wfId = wfRes.workflow.id;

    // Declare a workflow input
    await fetch(`${base}/api/workflows/${wfId}/inputs`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        inputs: [{ key: 'envName', label: 'Env', type: 'text', default: 'staging' }],
      }),
    });

    const parentRes = await (
      await fetch(`${base}/api/workflows/${wfId}/nodes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          parentId: 'root',
          toolId: 'ctx-parent',
          params: {},
          autoRun: false,
        }),
      })
    ).json();
    const parentNode = parentRes.node;

    // Start a run so parent produces resolvedContext (cwd + ticketId)
    const runCreate = await (
      await fetch(`${base}/api/workflows/${wfId}/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Run Ctx',
          inputs: { envName: 'preprod' },
          start: true,
        }),
      })
    ).json();
    const runId = runCreate.run.id;

    await waitFor(async () => {
      const r = await (await fetch(`${base}/api/workflows/${wfId}/runs/${runId}`)).json();
      return r.run.status === 'success' ? r.run : null;
    });

    // Execute contextual quick-run under parentNode (should NOT add any node to run snapshot)
    const qrRes = await (
      await fetch(`${base}/api/workflows/${wfId}/runs/${runId}/nodes/${parentNode.id}/quick-run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          toolId: 'quick-op',
          params: { note: 'hello' },
        }),
      })
    ).json();
    assert.ok(qrRes.toolRun?.id);
    assert.equal(qrRes.toolRun.origin?.workflowId, wfId);
    assert.equal(qrRes.toolRun.origin?.runId, runId);
    assert.equal(qrRes.toolRun.origin?.parentNodeId, parentNode.id);

    const finishedQr = await waitFor(async () => {
      const r = await (await fetch(`${base}/api/tool-runs/${qrRes.toolRun.id}`)).json();
      return r.toolRun?.status === 'success' ? r.toolRun : null;
    });
    const outLine = finishedQr.state.output.trim();
    assert.ok(outLine.endsWith('|TICK-42|preprod|hello'), `unexpected output: ${outLine}`);
    assert.equal(fs.realpathSync(outLine.split('|')[0]), fs.realpathSync(workSubdir));

    // Verify run snapshot still has ONLY root + parentNode (no tree mutation)
    const runAfter = await (await fetch(`${base}/api/workflows/${wfId}/runs/${runId}`)).json();
    assert.equal(runAfter.run.snapshot.nodes.length, 2);

    // Rerunning the contextual tool run preserves inherited context & inputs
    await fetch(`${base}/api/tool-runs/${qrRes.toolRun.id}/rerun`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ params: { note: 'again' } }),
    });

    const rerunQr = await waitFor(async () => {
      const r = await (await fetch(`${base}/api/tool-runs/${qrRes.toolRun.id}`)).json();
      return r.toolRun?.status === 'success' && r.toolRun.state.output.includes('again')
        ? r.toolRun
        : null;
    });
    assert.ok(rerunQr.state.output.trim().endsWith('|TICK-42|preprod|again'));
  } finally {
    if (server) await server.close();
    if (prevHome === undefined) delete process.env.TMIND_HOME;
    else process.env.TMIND_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
