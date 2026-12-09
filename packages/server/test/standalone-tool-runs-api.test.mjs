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

test('server standalone tool run APIs support run, cwd, rerun, follow-up, daemon stop, and cleanup delete', async () => {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-standalone-test-'));
  const customWorkDir = path.join(tmpDir, 'project-a');
  const secondWorkDir = path.join(tmpDir, 'project-b');
  fs.mkdirSync(customWorkDir, { recursive: true });
  fs.mkdirSync(secondWorkDir, { recursive: true });
  process.env.TMIND_HOME = tmpDir;

  let server;
  try {
    server = await startServer({ port: 0, host: '127.0.0.1', workspaceCwd: tmpDir });
    const base = server.url;

    // 1. Install test tools (oneshot with cwd + followUp, daemon, cleanable)
    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'echo-session',
          name: 'Echo Session',
          category: 'Test',
          mode: 'oneshot',
          applicableParents: ['capability:cwd', '*'],
          provides: {
            sessionId: '{{output.json.sessionId}}',
          },
          externalUrl: '{{output.json.url}}',
          titleTemplate: '{{params.msg}}',
          params: [{ key: 'msg', label: 'Message', type: 'text', required: true }],
          command:
            'node -e "console.log(JSON.stringify({ sessionId: \'s_123\', cwd: process.cwd(), msg: process.argv[1], url: \'https://example.test/s_123\' })); process.exit(2);" {{shell:params.msg}}',
          awaitInputExitCodes: [2],
          followUp: {
            requiresContext: ['sessionId'],
            placeholder: 'Reply…',
            command:
              'printf "reply:%s:%s:%s\\n" {{shell:context.sessionId}} {{shell:context.cwd}} {{shell:input}}',
          },
        },
      }),
    });

    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'bg-daemon',
          name: 'BG Daemon',
          category: 'Test',
          mode: 'daemon',
          readyPattern: 'READY_NOW',
          command: 'node -e "console.log(\'READY_NOW\'); setInterval(() => {}, 1000);"',
        },
      }),
    });

    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'temp-artifact',
          name: 'Temp Artifact',
          category: 'Test',
          mode: 'oneshot',
          provides: {
            artifactFile: '{{output.json.artifactFile}}',
          },
          cleanup: {
            requiresContext: ['artifactFile'],
            resourceLabel: 'artifact',
            confirmForceExitCodes: [3],
            command:
              'if [ -f {{shell:context.artifactFile}}.dirty ]; then echo \'{"reason":"has unsaved changes"}\'; exit 3; fi; rm -f {{shell:context.artifactFile}}',
            forceCommand:
              'rm -f {{shell:context.artifactFile}} {{shell:context.artifactFile}}.dirty',
          },
          command:
            'node -e "const fs=require(\'fs\'), p=process.argv[1]; fs.writeFileSync(p, \'ok\'); fs.writeFileSync(p+\'.dirty\', \'1\'); console.log(JSON.stringify({ artifactFile: p }));" {{shell:params.file}}',
          params: [{ key: 'file', label: 'File', type: 'text', required: true }],
        },
      }),
    });

    // Verify /api/tools includes workspaceCwd
    const toolsRes = await (await fetch(`${base}/api/tools`)).json();
    assert.equal(toolsRes.workspaceCwd, tmpDir);

    // 2. Run echo-session standalone with customWorkDir
    const createRes = await fetch(`${base}/api/tools/echo-session/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ params: { msg: 'hello world' }, cwd: customWorkDir }),
    });
    assert.equal(createRes.status, 201);
    const { toolRun } = await createRes.json();
    assert.equal(toolRun.toolId, 'echo-session');
    assert.equal(toolRun.cwd, customWorkDir);

    // Wait until waiting state (exit code 2 -> awaitInputExitCodes)
    const waitingRun = await waitFor(async () => {
      const r = await (await fetch(`${base}/api/tool-runs/${toolRun.id}`)).json();
      return r.toolRun?.status === 'waiting' ? r.toolRun : null;
    });
    assert.equal(waitingRun.state.resolvedContext?.sessionId, 's_123');
    assert.equal(waitingRun.state.externalUrl, 'https://example.test/s_123');
    assert.ok(waitingRun.state.output.includes(fs.realpathSync(customWorkDir)));

    // Verify it appears in /api/runs as standalone tool run without creating workflows
    const globalRunsRes = await (await fetch(`${base}/api/runs`)).json();
    const standaloneItem = globalRunsRes.runs.find(
      (r) => r.isStandaloneTool && r.id === toolRun.id
    );
    assert.ok(standaloneItem);
    assert.equal(standaloneItem.status, 'waiting');
    assert.equal(standaloneItem.toolId, 'echo-session');
    assert.equal(standaloneItem.toolName, 'Echo Session');

    // 3. Follow-up on standalone tool run
    const followUpRes = await fetch(`${base}/api/tool-runs/${toolRun.id}/follow-up`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: 'continue please' }),
    });
    assert.equal(followUpRes.status, 200);

    const finishedRun = await waitFor(async () => {
      const r = await (await fetch(`${base}/api/tool-runs/${toolRun.id}`)).json();
      return r.toolRun?.status === 'success' ? r.toolRun : null;
    });
    assert.ok(finishedRun.state.output.includes(`reply:s_123:${customWorkDir}:continue please`));

    // 4. Rerun with updated params & cwd
    const rerunRes = await fetch(`${base}/api/tool-runs/${toolRun.id}/rerun`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ params: { msg: 'second pass' }, cwd: secondWorkDir }),
    });
    assert.equal(rerunRes.status, 200);
    const rerunWaiting = await waitFor(async () => {
      const r = await (await fetch(`${base}/api/tool-runs/${toolRun.id}`)).json();
      return r.toolRun?.status === 'waiting' && r.toolRun.name === 'second pass'
        ? r.toolRun
        : null;
    });
    assert.equal(rerunWaiting.cwd, secondWorkDir);
    assert.ok(rerunWaiting.state.output.includes(fs.realpathSync(secondWorkDir)));

    // 5. Daemon standalone run -> ready -> stop
    const daemonRes = await fetch(`${base}/api/tools/bg-daemon/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(daemonRes.status, 201);
    const { toolRun: daemonRun } = await daemonRes.json();

    await waitFor(async () => {
      const r = await (await fetch(`${base}/api/tool-runs/${daemonRun.id}`)).json();
      return r.toolRun?.status === 'ready' ? r.toolRun : null;
    });

    const stopRes = await fetch(`${base}/api/tool-runs/${daemonRun.id}/stop`, {
      method: 'POST',
    });
    assert.equal(stopRes.status, 200);
    const stoppedJson = await stopRes.json();
    assert.equal(stoppedJson.toolRun.status, 'stopped');

    // 6. Cleanable standalone run -> delete with cleanup returns 409 needsForce -> force delete cleans file
    const artifactPath = path.join(tmpDir, 'artifact.txt');
    const cleanableRes = await fetch(`${base}/api/tools/temp-artifact/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ params: { file: artifactPath } }),
    });
    assert.equal(cleanableRes.status, 201);
    const { toolRun: cleanableRun } = await cleanableRes.json();

    await waitFor(async () => {
      const r = await (await fetch(`${base}/api/tool-runs/${cleanableRun.id}`)).json();
      return r.toolRun?.status === 'success' ? r.toolRun : null;
    });
    assert.equal(fs.existsSync(artifactPath), true);

    // Archive and unarchive standalone tool run manually
    const archiveToolRes = await fetch(`${base}/api/tool-runs/${cleanableRun.id}/archive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ archived: true }),
    });
    assert.equal(archiveToolRes.status, 200);
    const archiveToolBody = await archiveToolRes.json();
    assert.ok(archiveToolBody.toolRun.archivedAt);

    const globalAfterArchive = await (await fetch(`${base}/api/runs`)).json();
    assert.ok(globalAfterArchive.runs.find((r) => r.id === cleanableRun.id)?.archivedAt);

    const unarchiveToolRes = await fetch(`${base}/api/tool-runs/${cleanableRun.id}/archive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ archived: false }),
    });
    assert.equal(unarchiveToolRes.status, 200);
    const unarchiveToolBody = await unarchiveToolRes.json();
    assert.equal(unarchiveToolBody.toolRun.archivedAt, undefined);

    const blockedDel = await fetch(`${base}/api/tool-runs/${cleanableRun.id}?cleanup=1`, {
      method: 'DELETE',
    });
    assert.equal(blockedDel.status, 409);
    const blockedBody = await blockedDel.json();
    assert.equal(blockedBody.needsForce, true);
    assert.equal(blockedBody.blockedNodes.length, 1);
    assert.equal(fs.existsSync(artifactPath), true);

    const forceDel = await fetch(`${base}/api/tool-runs/${cleanableRun.id}?cleanup=1&force=1`, {
      method: 'DELETE',
    });
    assert.equal(forceDel.status, 200);
    assert.equal(fs.existsSync(artifactPath), false);
    assert.equal(fs.existsSync(`${artifactPath}.dirty`), false);

    const afterDelGet = await fetch(`${base}/api/tool-runs/${cleanableRun.id}`);
    assert.equal(afterDelGet.status, 404);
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
