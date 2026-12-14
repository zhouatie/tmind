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

test('server Run APIs pause daemon node when pauseAfter is enabled and keep daemon alive across continue', async () => {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-server-daemon-test-'));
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
          id: 'daemon-step',
          name: 'Daemon Step',
          category: 'Dev',
          mode: 'daemon',
          readyPattern: 'listening',
          readyTimeoutMs: 5000,
          command:
            'node -e "console.log(\'listening on :9999\'); setTimeout(() => console.log(\'daemon-tick\'), 80); setInterval(() => {}, 1000);"',
        },
      }),
    });

    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'after-step',
          name: 'After Step',
          category: 'Test',
          mode: 'oneshot',
          command: 'printf "after-ok"',
        },
      }),
    });

    const wfRes = await (
      await fetch(`${base}/api/workflows`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Daemon Pause Flow' }),
      })
    ).json();
    const wfId = wfRes.workflow.id;

    const daemonNodeRes = await (
      await fetch(`${base}/api/workflows/${wfId}/nodes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          parentId: 'root',
          toolId: 'daemon-step',
          params: {},
          pauseAfter: true,
          autoRun: false,
        }),
      })
    ).json();
    const daemonNodeId = daemonNodeRes.node.id;

    const afterNodeRes = await (
      await fetch(`${base}/api/workflows/${wfId}/nodes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          parentId: daemonNodeId,
          toolId: 'after-step',
          params: {},
          autoRun: false,
        }),
      })
    ).json();
    const afterNodeId = afterNodeRes.node.id;

    const runRes = await (
      await fetch(`${base}/api/workflows/${wfId}/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json();
    const runId = runRes.run.id;

    const pausedRun = await waitFor(async () => {
      const r = await (await fetch(`${base}/api/workflows/${wfId}/runs/${runId}`)).json();
      return r.run.status === 'waiting' ? r.run : null;
    });
    assert.equal(pausedRun.states[daemonNodeId].status, 'waiting');
    assert.equal(pausedRun.states[daemonNodeId].waitingReason, 'pause');
    assert.equal(pausedRun.states[afterNodeId], undefined);

    // Wait for daemon-tick and confirm status stays waiting
    await new Promise((r) => setTimeout(r, 200));
    const stillPaused = await (await fetch(`${base}/api/workflows/${wfId}/runs/${runId}`)).json();
    assert.equal(stillPaused.run.status, 'waiting');
    assert.equal(stillPaused.run.states[daemonNodeId].status, 'waiting');
    assert.match(stillPaused.run.states[daemonNodeId].output, /daemon-tick/);
    assert.equal(stillPaused.run.states[afterNodeId], undefined);

    // Continue downstream
    const contResp = await fetch(
      `${base}/api/workflows/${wfId}/runs/${runId}/nodes/${daemonNodeId}/continue`,
      { method: 'POST' }
    );
    assert.equal(contResp.status, 200);

    const resumedRun = await waitFor(async () => {
      const r = await (await fetch(`${base}/api/workflows/${wfId}/runs/${runId}`)).json();
      return r.run.states[afterNodeId]?.status === 'success' ? r.run : null;
    });
    assert.equal(resumedRun.status, 'ready');
    assert.equal(resumedRun.states[daemonNodeId].status, 'ready');
    assert.equal(resumedRun.states[afterNodeId].output.trim(), 'after-ok');

    // Stop run cleanly
    const stopResp = await fetch(`${base}/api/workflows/${wfId}/runs/${runId}/stop`, {
      method: 'POST',
    });
    assert.equal(stopResp.status, 200);

    const stoppedRun = await (await fetch(`${base}/api/workflows/${wfId}/runs/${runId}`)).json();
    assert.equal(stoppedRun.run.status, 'stopped');
    assert.equal(stoppedRun.run.states[daemonNodeId].status, 'stopped');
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

test('GET /api/runs aggregates active and completed runs across all workflows', async () => {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-global-runs-test-'));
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
          id: 'quick-step',
          name: 'Quick Step',
          category: 'Test',
          mode: 'oneshot',
          command: 'printf "ok"',
        },
      }),
    });

    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'slow-step',
          name: 'Slow Step',
          category: 'Test',
          mode: 'oneshot',
          command: 'node -e "setTimeout(() => console.log(\'done\'), 5000)"',
        },
      }),
    });

    // Workflow 1: one waiting run + one finished run
    const wf1 = (
      await (
        await fetch(`${base}/api/workflows`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Workflow Alpha' }),
        })
      ).json()
    ).workflow;

    await fetch(`${base}/api/workflows/${wf1.id}/nodes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        parentId: 'root',
        toolId: 'quick-step',
        pauseAfter: true,
        autoRun: false,
      }),
    });

    const wf1Run = (
      await (
        await fetch(`${base}/api/workflows/${wf1.id}/runs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'alpha-wait' }),
        })
      ).json()
    ).run;

    await waitFor(async () => {
      const r = await (await fetch(`${base}/api/workflows/${wf1.id}/runs/${wf1Run.id}`)).json();
      return r.run.status === 'waiting';
    });

    // Workflow 2: one actively running run
    const wf2 = (
      await (
        await fetch(`${base}/api/workflows`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Workflow Beta' }),
        })
      ).json()
    ).workflow;

    await fetch(`${base}/api/workflows/${wf2.id}/nodes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        parentId: 'root',
        toolId: 'slow-step',
        autoRun: false,
      }),
    });

    const wf2Run = (
      await (
        await fetch(`${base}/api/workflows/${wf2.id}/runs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'beta-live' }),
        })
      ).json()
    ).run;

    const summary = await waitFor(async () => {
      const data = await (await fetch(`${base}/api/runs`)).json();
      return data.counts.running === 1 && data.counts.waiting === 1 ? data : null;
    });

    assert.equal(summary.counts.active, 2);
    assert.equal(summary.counts.running, 1);
    assert.equal(summary.counts.waiting, 1);
    assert.equal(summary.runs.length, 2);

    const alphaItem = summary.runs.find((r) => r.id === wf1Run.id);
    const betaItem = summary.runs.find((r) => r.id === wf2Run.id);
    assert.equal(alphaItem?.workflowName, 'Workflow Alpha');
    assert.equal(alphaItem?.status, 'waiting');
    assert.equal(betaItem?.workflowName, 'Workflow Beta');
    assert.equal(betaItem?.status, 'running');

    // Stop Workflow 2 run -> active drops to 1, still unarchived until explicitly archived
    await fetch(`${base}/api/workflows/${wf2.id}/runs/${wf2Run.id}/stop`, { method: 'POST' });
    const afterStop = await (await fetch(`${base}/api/runs`)).json();
    assert.equal(afterStop.counts.active, 1);
    assert.equal(afterStop.counts.running, 0);
    assert.equal(afterStop.counts.waiting, 1);
    assert.equal(afterStop.counts.unarchived, 2);
    assert.equal(afterStop.counts.archived, 0);

    // Explicitly archive Workflow 2 run
    const archiveRes = await fetch(`${base}/api/workflows/${wf2.id}/runs/${wf2Run.id}/archive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ archived: true }),
    });
    assert.equal(archiveRes.status, 200);
    const archiveData = await archiveRes.json();
    assert.ok(archiveData.run.archivedAt);

    const afterArchive = await (await fetch(`${base}/api/runs`)).json();
    assert.equal(afterArchive.counts.unarchived, 1);
    assert.equal(afterArchive.counts.archived, 1);
    assert.ok(afterArchive.runs.find((r) => r.id === wf2Run.id)?.archivedAt);

    // Unarchive Workflow 2 run
    const unarchiveRes = await fetch(`${base}/api/workflows/${wf2.id}/runs/${wf2Run.id}/archive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ archived: false }),
    });
    assert.equal(unarchiveRes.status, 200);
    const unarchiveData = await unarchiveRes.json();
    assert.equal(unarchiveData.run.archivedAt, undefined);

    const afterUnarchive = await (await fetch(`${base}/api/runs`)).json();
    assert.equal(afterUnarchive.counts.unarchived, 2);
    assert.equal(afterUnarchive.counts.archived, 0);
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

test('blueprint execution stores runtime title separately and never pollutes parameterized pipeline nodes', async () => {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-server-blueprint-title-'));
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
          id: 'wt-step',
          name: 'Worktree',
          category: 'Test',
          mode: 'oneshot',
          titleTemplate: '{{output.json.branch || params.branch}}',
          params: [{ key: 'branch', label: '分支', type: 'text', required: true }],
          command: 'printf \'{"branch":"demo"}\'',
        },
      }),
    });

    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'commit-step',
          name: 'Git 自动提交',
          category: 'Test',
          mode: 'oneshot',
          provides: {
            branch: '{{output.json.branch}}',
            commit: '{{output.json.commit}}',
          },
          titleTemplate: '{{output.json.summary || params.message}}',
          params: [{ key: 'message', label: '提交信息', type: 'text', required: false }],
          command:
            'printf \'{"branch":"main","commit":"abc123","summary":"fix(core): runtime commit msg"}\'',
        },
      }),
    });

    const wfRes = await (
      await fetch(`${base}/api/workflows`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Blueprint Isolation' }),
      })
    ).json();
    const wfId = wfRes.workflow.id;

    // 1. Direct non-parameterized branch: persists resolvedTitle without overwriting static title
    const directCommit = await (
      await fetch(`${base}/api/workflows/${wfId}/nodes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          parentId: 'root',
          toolId: 'commit-step',
          params: { message: '' },
          autoRun: true,
        }),
      })
    ).json();

    await waitFor(async () => {
      const data = await (await fetch(`${base}/api/workflows/${wfId}`)).json();
      const node = data.workflow.nodes.find((n) => n.id === directCommit.node.id);
      return node?.resolvedTitle === 'fix(core): runtime commit msg' ? node : null;
    });

    const afterDirect = await (await fetch(`${base}/api/workflows/${wfId}`)).json();
    const directNode = afterDirect.workflow.nodes.find((n) => n.id === directCommit.node.id);
    assert.equal(directNode.title, 'Git 自动提交');
    assert.equal(directNode.resolvedTitle, 'fix(core): runtime commit msg');

    // 2. Parameterized branch: running child in blueprint mode must NOT persist runtime title/context
    const wtNode = await (
      await fetch(`${base}/api/workflows/${wfId}/nodes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          parentId: 'root',
          toolId: 'wt-step',
          params: { branch: '{{inputs.branch}}' },
          autoRun: false,
        }),
      })
    ).json();

    const paramCommit = await (
      await fetch(`${base}/api/workflows/${wfId}/nodes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          parentId: wtNode.node.id,
          toolId: 'commit-step',
          params: { message: '' },
          autoRun: true,
        }),
      })
    ).json();

    await waitFor(async () => {
      const data = await (await fetch(`${base}/api/workflows/${wfId}`)).json();
      return data.states?.[paramCommit.node.id]?.status === 'success' ? data : null;
    });
    await new Promise((r) => setTimeout(r, 80));

    const afterParamRun = await (await fetch(`${base}/api/workflows/${wfId}`)).json();
    const paramNode = afterParamRun.workflow.nodes.find((n) => n.id === paramCommit.node.id);
    assert.equal(paramNode.title, 'Git 自动提交');
    assert.equal(paramNode.resolvedTitle, undefined);
    assert.equal(paramNode.resolvedContext, undefined);

    // 3. Legacy polluted parameterized blueprint file is sanitized automatically on GET /api/workflows/:id
    const storedDoc = server.store.load(wfId);
    const pollutedNodes = storedDoc.nodes.map((n) =>
      n.id === paramCommit.node.id
        ? {
            ...n,
            title: 'fix(core): legacy stale commit msg',
            resolvedContext: { branch: 'main', commit: 'old999' },
          }
        : n
    );
    server.store.save({ ...storedDoc, nodes: pollutedNodes });

    const sanitizedResp = await (await fetch(`${base}/api/workflows/${wfId}`)).json();
    const sanitizedNode = sanitizedResp.workflow.nodes.find((n) => n.id === paramCommit.node.id);
    assert.equal(sanitizedNode.title, 'Git 自动提交');
    assert.equal(sanitizedNode.resolvedTitle, undefined);
    assert.equal(sanitizedNode.resolvedContext, undefined);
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

test('blueprint and run snapshot edits do not sync bidirectionally', async () => {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-server-snapshot-isolation-'));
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
          titleTemplate: '{{params.msg}}',
          params: [{ key: 'msg', label: '消息', type: 'text', required: true }],
          command: 'printf "echo:%s" {{shell:params.msg}}',
        },
      }),
    });

    // 1. Create workflow blueprint with note, inputs, and nodes A (pauseAfter) -> B
    const wf = (
      await (
        await fetch(`${base}/api/workflows`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Snapshot Flow' }),
        })
      ).json()
    ).workflow;

    await fetch(`${base}/api/workflows/${wf.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        note: 'Blueprint initial note',
        inputs: [{ key: 'tag', label: '标签', type: 'text', default: 'v1' }],
      }),
    });

    const nodeA = (
      await (
        await fetch(`${base}/api/workflows/${wf.id}/nodes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            parentId: 'root',
            toolId: 'echo-step',
            params: { msg: 'A-{{inputs.tag}}' },
            pauseAfter: true,
            autoRun: false,
          }),
        })
      ).json()
    ).node;

    const nodeB = (
      await (
        await fetch(`${base}/api/workflows/${wf.id}/nodes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            parentId: nodeA.id,
            toolId: 'echo-step',
            params: { msg: 'B-original' },
            autoRun: false,
          }),
        })
      ).json()
    ).node;

    // 2. Launch Run 1 (with a paramOverride on B) -> pauses at A
    const run1 = (
      await (
        await fetch(`${base}/api/workflows/${wf.id}/runs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Run 1',
            inputs: { tag: 'r1' },
            paramOverridesByNode: { [nodeB.id]: { msg: 'B-override' } },
          }),
        })
      ).json()
    ).run;

    await waitFor(async () => {
      const r = await (await fetch(`${base}/api/workflows/${wf.id}/runs/${run1.id}`)).json();
      return r.run.status === 'waiting' ? r.run : null;
    });

    // 3. Edit Blueprint: modify B's params, add C, update note -> must NOT affect Run 1
    await fetch(`${base}/api/workflows/${wf.id}/nodes/${nodeB.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ params: { msg: 'B-blueprint-edited' }, autoRun: false }),
    });
    const nodeC = (
      await (
        await fetch(`${base}/api/workflows/${wf.id}/nodes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            parentId: nodeA.id,
            toolId: 'echo-step',
            params: { msg: 'C-blueprint-only' },
            autoRun: false,
          }),
        })
      ).json()
    ).node;
    await fetch(`${base}/api/workflows/${wf.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Blueprint edited note' }),
    });

    const run1AfterBpEdit = (
      await (await fetch(`${base}/api/workflows/${wf.id}/runs/${run1.id}`)).json()
    ).run;
    assert.equal(run1AfterBpEdit.snapshot.note, 'Blueprint initial note');
    assert.equal(run1AfterBpEdit.snapshot.nodes.some((n) => n.id === nodeC.id), false);
    assert.equal(
      run1AfterBpEdit.snapshot.nodes.find((n) => n.id === nodeB.id)?.params.msg,
      'B-original'
    );

    // 4. Launch Run 2 -> should snapshot the UPDATED Blueprint (with C and edited B)
    const run2 = (
      await (
        await fetch(`${base}/api/workflows/${wf.id}/runs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Run 2', inputs: { tag: 'r2' }, start: false }),
        })
      ).json()
    ).run;
    assert.equal(run2.snapshot.note, 'Blueprint edited note');
    assert.equal(run2.snapshot.nodes.some((n) => n.id === nodeC.id), true);
    assert.equal(
      run2.snapshot.nodes.find((n) => n.id === nodeB.id)?.params.msg,
      'B-blueprint-edited'
    );

    // 5. Edit Run 1's snapshot: edit B (clears old override!), add D under B, paste E under A, edit note & inputs
    const editRunBRes = await (
      await fetch(`${base}/api/workflows/${wf.id}/runs/${run1.id}/nodes/${nodeB.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ params: { msg: 'B-run1-custom' }, autoRun: false }),
      })
    ).json();
    assert.equal(
      editRunBRes.run.snapshot.nodes.find((n) => n.id === nodeB.id)?.params.msg,
      'B-run1-custom'
    );
    assert.equal(editRunBRes.run.paramOverridesByNode?.[nodeB.id], undefined);

    const addRunDRes = await (
      await fetch(`${base}/api/workflows/${wf.id}/runs/${run1.id}/nodes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          parentId: nodeB.id,
          toolId: 'echo-step',
          params: { msg: 'D-run1-only' },
          autoRun: false,
        }),
      })
    ).json();
    const nodeD = addRunDRes.node;
    assert.ok(nodeD.id);

    const pasteRunRes = await (
      await fetch(`${base}/api/workflows/${wf.id}/runs/${run1.id}/nodes/paste`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          parentId: nodeA.id,
          nodes: [
            {
              id: 'clip_1',
              parentId: null,
              toolId: 'echo-step',
              title: 'E-pasted',
              params: { msg: 'E-pasted' },
            },
          ],
        }),
      })
    ).json();
    const pastedId = pasteRunRes.pastedRootIds[0];
    assert.ok(pastedId);

    // Delete pasted node from Run 1
    const delPastedRes = await (
      await fetch(`${base}/api/workflows/${wf.id}/runs/${run1.id}/nodes/${pastedId}`, {
        method: 'DELETE',
      })
    ).json();
    assert.equal(delPastedRes.run.snapshot.nodes.some((n) => n.id === pastedId), false);

    // Update Run 1 snapshot note & inputs
    const patchMetaRes = await (
      await fetch(`${base}/api/workflows/${wf.id}/runs/${run1.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          note: 'Run 1 custom note',
          snapshotInputs: [{ key: 'custom', label: '自定义', type: 'text' }],
        }),
      })
    ).json();
    assert.equal(patchMetaRes.run.snapshot.note, 'Run 1 custom note');
    assert.equal(patchMetaRes.run.snapshot.inputs.length, 1);

    // 6. Continue Run 1 -> executes Run 1's customized B ('B-run1-custom') and custom D ('D-run1-only'), NOT Blueprint's C
    const contResp = await fetch(
      `${base}/api/workflows/${wf.id}/runs/${run1.id}/nodes/${nodeA.id}/continue`,
      { method: 'POST' }
    );
    assert.equal(contResp.status, 200);

    const finishedRun1 = await waitFor(async () => {
      const r = await (await fetch(`${base}/api/workflows/${wf.id}/runs/${run1.id}`)).json();
      return r.run.status === 'success' ? r.run : null;
    });
    assert.equal(finishedRun1.states[nodeB.id].output.trim(), 'echo:B-run1-custom');
    assert.equal(finishedRun1.states[nodeD.id].output.trim(), 'echo:D-run1-only');
    assert.equal(finishedRun1.states[nodeC.id], undefined);

    // Inspect API reflects Run 1's customized snapshot nodes
    const inspectData = await (
      await fetch(`${base}/api/workflows/${wf.id}/runs/${run1.id}/inspect`)
    ).json();
    assert.equal(inspectData.nodes.some((n) => n.id === nodeD.id), true);
    assert.equal(inspectData.nodes.some((n) => n.id === nodeC.id), false);

    // 7. Verify Blueprint and Run 2 remain completely unaffected by Run 1's edits
    const bpAfterRunEdits = (await (await fetch(`${base}/api/workflows/${wf.id}`)).json()).workflow;
    assert.equal(bpAfterRunEdits.note, 'Blueprint edited note');
    assert.equal(bpAfterRunEdits.inputs[0].key, 'tag');
    assert.equal(bpAfterRunEdits.nodes.some((n) => n.id === nodeD.id), false);
    assert.equal(bpAfterRunEdits.nodes.some((n) => n.id === nodeC.id), true);
    assert.equal(
      bpAfterRunEdits.nodes.find((n) => n.id === nodeB.id)?.params.msg,
      'B-blueprint-edited'
    );

    const run2AfterRun1Edits = (
      await (await fetch(`${base}/api/workflows/${wf.id}/runs/${run2.id}`)).json()
    ).run;
    assert.equal(run2AfterRun1Edits.snapshot.note, 'Blueprint edited note');
    assert.equal(run2AfterRun1Edits.snapshot.nodes.some((n) => n.id === nodeD.id), false);
    assert.equal(run2AfterRun1Edits.snapshot.nodes.some((n) => n.id === nodeC.id), true);

    // 8. Save-as workflow & template from Run 1 preserves Run 1's custom snapshot without touching Blueprint
    const savedAsWf = (
      await (
        await fetch(`${base}/api/workflows/${wf.id}/save-as`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'From Run 1', runId: run1.id }),
        })
      ).json()
    ).workflow;
    assert.equal(savedAsWf.note, 'Run 1 custom note');
    assert.equal(
      savedAsWf.nodes.some((n) => n.params?.msg === 'D-run1-only'),
      true
    );
    assert.equal(
      savedAsWf.nodes.some((n) => n.params?.msg === 'C-blueprint-only'),
      false
    );

    const savedTpl = (
      await (
        await fetch(`${base}/api/templates`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fromWorkflowId: wf.id,
            fromRunId: run1.id,
            name: 'Template From Run 1',
          }),
        })
      ).json()
    ).template;
    assert.equal(
      savedTpl.nodes.some((n) => n.params?.msg === 'D-run1-only'),
      true
    );

    // 9. Legacy run without persisted snapshot lazily materializes snapshot on edit without mutating blueprint
    const runFilePath = path.join(tmpDir, 'runs', wf.id, run2.id, 'run.json');
    const rawRun2 = JSON.parse(fs.readFileSync(runFilePath, 'utf-8'));
    delete rawRun2.snapshot;
    fs.writeFileSync(runFilePath, JSON.stringify(rawRun2, null, 2), 'utf-8');

    // Restart server to clear in-memory activeRuns cache
    await server.close();
    server = await startServer({ port: 0, host: '127.0.0.1', workspaceCwd: tmpDir });
    const base2 = server.url;

    const legacyEditRes = await (
      await fetch(`${base2}/api/workflows/${wf.id}/runs/${run2.id}/nodes/${nodeB.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ params: { msg: 'B-legacy-run-edit' }, autoRun: false }),
      })
    ).json();
    assert.equal(
      legacyEditRes.run.snapshot.nodes.find((n) => n.id === nodeB.id)?.params.msg,
      'B-legacy-run-edit'
    );

    const bpAfterLegacyEdit = (await (await fetch(`${base2}/api/workflows/${wf.id}`)).json()).workflow;
    assert.equal(
      bpAfterLegacyEdit.nodes.find((n) => n.id === nodeB.id)?.params.msg,
      'B-blueprint-edited'
    );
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
