import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { startServer } from '../dist/index.js';

test('server supports PATCH /api/workflows/:id rename with validation, WS broadcast, and global runs sync', async () => {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-rename-server-test-'));
  process.env.TMIND_HOME = tmpDir;

  let server;
  let ws;
  try {
    server = await startServer({ port: 0, host: '127.0.0.1', workspaceCwd: tmpDir });
    const base = server.url;

    const createdRes = await fetch(`${base}/api/workflows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '初始流水线' }),
    });
    assert.equal(createdRes.status, 201);
    const { workflow } = await createdRes.json();

    // Create a run so we can verify /api/runs reflects the renamed workflowName
    const runRes = await fetch(`${base}/api/workflows/${workflow.id}/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '第一轮', start: false }),
    });
    assert.equal(runRes.status, 201);

    // Connect WebSocket to verify workflow:updated broadcast includes name
    const wsUrl = base.replace(/^http/, 'ws') + '/ws';
    const wsMessages = [];
    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    ws.on('message', (data) => {
      try {
        wsMessages.push(JSON.parse(data.toString()));
      } catch {
        // ignore
      }
    });

    // Reject blank name on PATCH
    const blankPatch = await fetch(`${base}/api/workflows/${workflow.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '   ' }),
    });
    assert.equal(blankPatch.status, 400);

    // Reject blank name on PUT
    const blankPut = await fetch(`${base}/api/workflows/${workflow.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '   ' }),
    });
    assert.equal(blankPut.status, 400);

    // Missing workflow returns 404
    const missingPatch = await fetch(`${base}/api/workflows/wf_does_not_exist`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '新流水线' }),
    });
    assert.equal(missingPatch.status, 404);

    // Valid PATCH rename
    const renameRes = await fetch(`${base}/api/workflows/${workflow.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '  生产发布流水线  ' }),
    });
    assert.equal(renameRes.status, 200);
    const renameData = await renameRes.json();
    assert.equal(renameData.workflow.id, workflow.id);
    assert.equal(renameData.workflow.name, '生产发布流水线');
    assert.equal(
      renameData.workflow.nodes.find((n) => n.kind === 'root')?.title,
      '生产发布流水线'
    );

    // Verify GET /api/workflows/:id and GET /api/runs reflect updated name
    const fetched = await (await fetch(`${base}/api/workflows/${workflow.id}`)).json();
    assert.equal(fetched.workflow.name, '生产发布流水线');
    assert.equal(fetched.workflow.nodes.find((n) => n.kind === 'root')?.title, '生产发布流水线');

    const globalRuns = await (await fetch(`${base}/api/runs`)).json();
    const matchingRun = globalRuns.runs.find((r) => r.workflowId === workflow.id);
    assert.ok(matchingRun);
    assert.equal(matchingRun.workflowName, '生产发布流水线');

    // Wait briefly for WS message delivery
    await new Promise((r) => setTimeout(r, 50));
    const updateMsg = wsMessages.find(
      (m) => m.type === 'workflow:updated' && m.payload?.workflowId === workflow.id
    );
    assert.ok(updateMsg);
    assert.equal(updateMsg.payload.name, '生产发布流水线');
  } finally {
    if (ws) ws.close();
    if (server) await server.close();
    if (prevHome === undefined) delete process.env.TMIND_HOME;
    else process.env.TMIND_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
