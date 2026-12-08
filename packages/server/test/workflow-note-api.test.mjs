import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { startServer } from '../dist/index.js';

test('server supports workflow note via PATCH/PUT, WS noteOnly broadcast, save-as, and templates', async () => {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-note-server-test-'));
  process.env.TMIND_HOME = tmpDir;

  let server;
  let ws;
  try {
    server = await startServer({ port: 0, host: '127.0.0.1', workspaceCwd: tmpDir });
    const base = server.url;

    const createdRes = await fetch(`${base}/api/workflows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '研发流水线' }),
    });
    assert.equal(createdRes.status, 201);
    const { workflow } = await createdRes.json();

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

    // Reject non-string note on PATCH
    const badPatch = await fetch(`${base}/api/workflows/${workflow.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 123 }),
    });
    assert.equal(badPatch.status, 400);

    // Update note via PATCH
    const noteText = '上线清单\n- [ ] 检查环境变量\nhttps://example.com/runbook';
    const patchRes = await fetch(`${base}/api/workflows/${workflow.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: noteText }),
    });
    assert.equal(patchRes.status, 200);
    const patchData = await patchRes.json();
    assert.equal(patchData.workflow.note, noteText);
    assert.equal(patchData.workflow.name, '研发流水线');

    // Verify WS broadcast carries note and noteOnly: true
    await new Promise((r) => setTimeout(r, 50));
    const noteMsg = wsMessages.find(
      (m) => m.type === 'workflow:updated' && m.payload?.workflowId === workflow.id && m.payload?.noteOnly
    );
    assert.ok(noteMsg);
    assert.equal(noteMsg.payload.note, noteText);

    // PUT without note preserves existing note
    const putPreserve = await fetch(`${base}/api/workflows/${workflow.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '研发流水线 V2' }),
    });
    assert.equal(putPreserve.status, 200);
    const putPreserveData = await putPreserve.json();
    assert.equal(putPreserveData.workflow.name, '研发流水线 V2');
    assert.equal(putPreserveData.workflow.note, noteText);

    // Save-as preserves note
    const saveAsRes = await fetch(`${base}/api/workflows/${workflow.id}/save-as`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '研发流水线副本' }),
    });
    assert.equal(saveAsRes.status, 201);
    const saveAsData = await saveAsRes.json();
    assert.equal(saveAsData.workflow.note, noteText);

    // Save as template & instantiate preserves note
    const tplRes = await fetch(`${base}/api/templates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fromWorkflowId: workflow.id, name: '研发模板', clearParams: true }),
    });
    assert.equal(tplRes.status, 201);
    const tplData = await tplRes.json();
    assert.equal(tplData.template.note, noteText);

    const instRes = await fetch(`${base}/api/templates/${tplData.template.id}/use`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '模板实例化' }),
    });
    assert.equal(instRes.status, 201);
    const instData = await instRes.json();
    assert.equal(instData.workflow.note, noteText);

    // Clear note via whitespace-only PATCH
    const clearRes = await fetch(`${base}/api/workflows/${workflow.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: '   \n  ' }),
    });
    assert.equal(clearRes.status, 200);
    const clearData = await clearRes.json();
    assert.equal(clearData.workflow.note, undefined);
  } finally {
    if (ws) ws.close();
    if (server) await server.close();
    if (prevHome === undefined) delete process.env.TMIND_HOME;
    else process.env.TMIND_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
