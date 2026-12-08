import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../dist/index.js';

// Minimal valid 1x1 PNG bytes
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

async function waitFor(predicate, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('Timed out waiting for condition');
}

test('server image upload API stores, serves, validates, and delivers image paths to tool runs & follow-ups', async () => {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-upload-test-'));
  process.env.TMIND_HOME = tmpDir;

  let server;
  try {
    server = await startServer({ port: 0, host: '127.0.0.1', workspaceCwd: tmpDir });
    const base = server.url;

    // 1. Upload valid PNG
    const form = new FormData();
    form.append('file', new File([TINY_PNG], 'mockup.png', { type: 'image/png' }));
    const uploadRes = await fetch(`${base}/api/uploads`, {
      method: 'POST',
      body: form,
    });
    assert.equal(uploadRes.status, 201);
    const { upload } = await uploadRes.json();
    assert.match(upload.id, /^img_[a-f0-9]{12}\.png$/);
    assert.equal(upload.name, 'mockup.png');
    assert.equal(upload.mimeType, 'image/png');
    assert.equal(upload.size, TINY_PNG.length);
    assert.equal(upload.url, `/api/uploads/${upload.id}`);
    assert.equal(path.dirname(upload.path), path.join(tmpDir, 'uploads'));
    assert.equal(fs.existsSync(upload.path), true);

    // 2. Serve uploaded PNG back
    const getRes = await fetch(`${base}${upload.url}`);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get('content-type'), 'image/png');
    assert.equal(getRes.headers.get('x-content-type-options'), 'nosniff');
    const fetchedBuf = Buffer.from(await getRes.arrayBuffer());
    assert.deepEqual(fetchedBuf, TINY_PNG);

    // 3. Reject unsupported file type (text/plain & svg)
    const badForm = new FormData();
    badForm.append('file', new File(['hello'], 'notes.txt', { type: 'text/plain' }));
    const badRes = await fetch(`${base}/api/uploads`, { method: 'POST', body: badForm });
    assert.equal(badRes.status, 400);

    const svgForm = new FormData();
    svgForm.append('file', new File(['<svg></svg>'], 'icon.svg', { type: 'image/svg+xml' }));
    const svgRes = await fetch(`${base}/api/uploads`, { method: 'POST', body: svgForm });
    assert.equal(svgRes.status, 400);

    // 4. Reject invalid filename & missing file
    const invalidNameRes = await fetch(`${base}/api/uploads/..%2Fsecret.png`);
    assert.equal(invalidNameRes.status, 400);
    const missingRes = await fetch(`${base}/api/uploads/img_000000000000.png`);
    assert.equal(missingRes.status, 404);

    // 5. End-to-end: node prompt & follow-up with uploaded image path
    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'echo-prompt',
          name: 'Echo Prompt',
          category: 'Test',
          mode: 'oneshot',
          titleTemplate: '{{params.prompt}}',
          params: [{ key: 'prompt', label: '开发指令', type: 'textarea', required: true }],
          command: 'printf "START:%s" {{shell:params.prompt}}; exit 2',
          awaitInputExitCodes: [2],
          followUp: {
            command: 'printf "FOLLOW:%s" {{shell:input}}',
          },
        },
      }),
    });

    const wfRes = await fetch(`${base}/api/workflows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Image Flow' }),
    });
    const { workflow } = await wfRes.json();

    const promptWithImage = `修复按钮间距\n\n![mockup.png](${upload.path})`;
    const nodeRes = await fetch(`${base}/api/workflows/${workflow.id}/nodes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        parentId: 'root',
        toolId: 'echo-prompt',
        params: { prompt: promptWithImage },
        autoRun: true,
      }),
    });
    assert.equal(nodeRes.status, 201);
    const { node } = await nodeRes.json();
    // Title should strip raw markdown image path
    assert.equal(node.title, '修复按钮间距');

    const waitingState = await waitFor(async () => {
      const r = await fetch(`${base}/api/workflows/${workflow.id}`);
      const data = await r.json();
      const s = data.states[node.id];
      return s && s.status === 'waiting' ? s : null;
    });
    assert.ok(waitingState.output.includes(`START:${promptWithImage}`));

    // Send follow-up containing an image reference
    const followUpInput = `![mockup.png](${upload.path})`;
    const fuRes = await fetch(
      `${base}/api/workflows/${workflow.id}/nodes/${node.id}/follow-up`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: followUpInput }),
      }
    );
    assert.equal(fuRes.status, 200);

    const doneState = await waitFor(async () => {
      const r = await fetch(`${base}/api/workflows/${workflow.id}`);
      const data = await r.json();
      const s = data.states[node.id];
      return s && s.status === 'success' ? s : null;
    });
    assert.ok(doneState.output.includes(`FOLLOW:${followUpInput}`));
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
