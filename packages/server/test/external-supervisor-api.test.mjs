import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { startServer } from '../dist/index.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const CLI_BIN = path.resolve(repoRoot, 'packages/cli/dist/index.js');
const projectDirManifest = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'plugins/project-dir.json'), 'utf-8')
);

async function runCli(args, { cwd, env } = {}) {
  const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_BIN, ...args], {
    cwd: cwd || repoRoot,
    env: { ...process.env, ...(env || {}) },
    timeout: 25_000,
  });
  return { stdout, stderr };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

test('External supervisor CLI loop injects $PWD, respects coding follow-up node, syncs Web state, and handles Web guidance/stop', async () => {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-ext-sup-'));
  const targetProjectDir = path.join(tmpDir, 'my-target-project');
  fs.mkdirSync(targetProjectDir, { recursive: true });
  process.env.TMIND_HOME = tmpDir;

  let server;
  try {
    // Notice: we intentionally DO NOT install plugins/supervisor.json!
    // External supervisor must work without any managed supervisor plugin installed.
    server = await startServer({ port: 0, host: '127.0.0.1', workspaceCwd: tmpDir });
    const base = server.url;

    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifest: projectDirManifest }),
    });

    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'coding-node',
          name: 'Coding Node',
          category: 'AI',
          mode: 'oneshot',
          capabilities: ['code-edit', 'agent-session'],
          provides: { sessionId: '{{output.json.sessionId}}' },
          command: 'printf \'{"sessionId":"ext_sess_1"}\'',
          followUp: {
            requiresContext: ['sessionId'],
            command:
              'node -e \'const fs=require("fs"); fs.writeFileSync("fixed.flag", process.env.TMIND_INPUT || "fixed"); console.log("fixed in " + process.cwd());\'',
          },
        },
      }),
    });

    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'verify-cwd-and-fix',
          name: 'Verify Test',
          category: 'Test',
          mode: 'oneshot',
          command:
            'node -e \'const fs=require("fs"); console.log("CWD=" + process.cwd()); if(!fs.existsSync("fixed.flag")){console.error("ERR: fixed.flag missing"); process.exit(1);} console.log("PASS");\'',
        },
      }),
    });

    // Build workflow with a hardcoded old project-dir path -> coding-node -> verify-cwd-and-fix
    const wf = (
      await (
        await fetch(`${base}/api/workflows`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: '冒烟发布流水线' }),
        })
      ).json()
    ).workflow;

    const dirNode = (
      await (
        await fetch(`${base}/api/workflows/${wf.id}/nodes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            parentId: 'root',
            toolId: 'project-dir',
            params: { path: '/some/old/nonexistent/path' },
            autoRun: false,
          }),
        })
      ).json()
    ).node;

    const devNode = (
      await (
        await fetch(`${base}/api/workflows/${wf.id}/nodes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ parentId: dirNode.id, toolId: 'coding-node', autoRun: false }),
        })
      ).json()
    ).node;

    const testNode = (
      await (
        await fetch(`${base}/api/workflows/${wf.id}/nodes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ parentId: devNode.id, toolId: 'verify-cwd-and-fix', autoRun: false }),
        })
      ).json()
    ).node;

    const cliEnv = {
      TMIND_HOME: tmpDir,
      TMIND_SERVER_URL: base,
      TMIND_SUPERVISOR_CLIENT: 'pi',
    };

    // 1. Plan by unique substring from inside targetProjectDir
    const planOut = await runCli(['ctl', 'plan', '冒烟发布'], {
      cwd: targetProjectDir,
      env: cliEnv,
    });
    const plan = JSON.parse(planOut.stdout);
    assert.equal(plan.ready, true);
    assert.equal(plan.workflowId, wf.id);
    assert.equal(fs.realpathSync(plan.cwd), fs.realpathSync(targetProjectDir));
    assert.equal(plan.autoAppliedCwdBindings.length, 1);

    // 2. Start with external supervisor
    const startOut = await runCli(
      [
        'ctl',
        'start',
        '冒烟发布',
        '--goal',
        '确保冒烟测试通过',
        '--supervisor-mode',
        'external',
      ],
      { cwd: targetProjectDir, env: cliEnv }
    );
    const started = JSON.parse(startOut.stdout);
    assert.equal(started.ok, true);
    assert.equal(started.workflowId, wf.id);
    assert.ok(started.runId);
    assert.ok(started.supervisorId);
    assert.ok(started.webUrl.includes(`workflow=${wf.id}`));
    assert.ok(started.webUrl.includes(`run=${started.runId}`));
    assert.ok(started.webUrl.includes(`supervisor=${started.supervisorId}`));

    // 3. Wait for first actionable event (verify-cwd-and-fix fails because fixed.flag doesn't exist yet)
    const wait1Out = await runCli(
      [
        'ctl',
        'supervisor',
        'wait',
        wf.id,
        started.runId,
        '--supervisor',
        started.supervisorId,
        '--timeout',
        '15',
        '--format',
        'json',
      ],
      { cwd: targetProjectDir, env: cliEnv }
    );
    const wait1 = JSON.parse(wait1Out.stdout);
    assert.equal(wait1.outcome, 'action_needed');
    assert.equal(wait1.active, true);
    assert.ok(wait1.logsByNode[testNode.id]?.includes('ERR: fixed.flag missing'));
    assert.ok(
      wait1.logsByNode[testNode.id]?.includes(`CWD=${fs.realpathSync(targetProjectDir)}`),
      'pipeline should execute inside targetProjectDir'
    );

    // Verify Web API reflects external supervisor metadata
    const supCheck1 = await (
      await fetch(`${base}/api/workflows/${wf.id}/runs/${started.runId}/supervisor?supervisorId=${started.supervisorId}`)
    ).json();
    assert.equal(supCheck1.active, true);
    assert.equal(supCheck1.state.mode, 'external');
    assert.equal(supCheck1.state.clientLabel, 'pi');

    // 4. Report diagnosis & follow-up the coding node (respecting pipeline coding node!)
    await runCli(
      [
        'ctl',
        'supervisor',
        'report',
        wf.id,
        started.runId,
        '--supervisor',
        started.supervisorId,
        '--status',
        'diagnosing',
        '--node',
        testNode.id,
        '--summary',
        '测试缺少 fixed.flag，准备回流到编码节点修复',
      ],
      { cwd: targetProjectDir, env: cliEnv }
    );

    await runCli(
      [
        'ctl',
        'supervisor',
        'report',
        wf.id,
        started.runId,
        '--supervisor',
        started.supervisorId,
        '--status',
        'acting',
        '--kind',
        'action',
        '--action',
        'follow_up',
        '--increment-interventions',
        '--node',
        devNode.id,
        '--summary',
        '向编码节点派发修复',
      ],
      { cwd: targetProjectDir, env: cliEnv }
    );

    await runCli(
      [
        'ctl',
        'follow-up',
        wf.id,
        started.runId,
        devNode.id,
        '--supervisor',
        started.supervisorId,
        '--message',
        'create fixed.flag',
        '--continue',
      ],
      { cwd: targetProjectDir, env: cliEnv }
    );

    // 5. Wait for settled_healthy after follow-up + downstream rerun
    const wait2Out = await runCli(
      [
        'ctl',
        'supervisor',
        'wait',
        wf.id,
        started.runId,
        '--supervisor',
        started.supervisorId,
        '--timeout',
        '15',
        '--format',
        'json',
      ],
      { cwd: targetProjectDir, env: cliEnv }
    );
    const wait2 = JSON.parse(wait2Out.stdout);
    assert.equal(wait2.outcome, 'settled_healthy');
    assert.ok(fs.existsSync(path.join(targetProjectDir, 'fixed.flag')));

    // 6. Test Web UI guidance delivery before completion
    await fetch(`${base}/api/workflows/${wf.id}/runs/${started.runId}/supervisor/guidance`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        supervisorId: started.supervisorId,
        message: '确认一下目录和结果后即可完成',
      }),
    });

    const wait3Out = await runCli(
      [
        'ctl',
        'supervisor',
        'wait',
        wf.id,
        started.runId,
        '--supervisor',
        started.supervisorId,
        '--timeout',
        '10',
        '--format',
        'json',
      ],
      { cwd: targetProjectDir, env: cliEnv }
    );
    const wait3 = JSON.parse(wait3Out.stdout);
    assert.equal(wait3.outcome, 'action_needed');
    assert.ok(wait3.triggers.some((t) => t.kind === 'user_guidance'));

    // 7. Report completion -> external supervisor detaches cleanly and Web UI shows completed
    await runCli(
      [
        'ctl',
        'supervisor',
        'report',
        wf.id,
        started.runId,
        '--supervisor',
        started.supervisorId,
        '--status',
        'completed',
        '--summary',
        '全部节点已通过且目录正确，验收完成',
      ],
      { cwd: targetProjectDir, env: cliEnv }
    );

    const supFinal = await (
      await fetch(`${base}/api/workflows/${wf.id}/runs/${started.runId}/supervisor?supervisorId=${started.supervisorId}`)
    ).json();
    assert.equal(supFinal.active, false);
    assert.equal(supFinal.state.status, 'completed');
    assert.equal(supFinal.state.interventions, 1);

    // 8. Verify blueprint original project-dir path was NOT mutated
    const bp = (await (await fetch(`${base}/api/workflows/${wf.id}`)).json()).workflow;
    assert.equal(bp.nodes.find((n) => n.id === dirNode.id)?.params.path, '/some/old/nonexistent/path');
  } finally {
    if (server) await server.close();
    if (prevHome === undefined) delete process.env.TMIND_HOME;
    else process.env.TMIND_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('External supervisor wait exits immediately when paused from Web UI, and skill install works cleanly', async () => {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-ext-stop-'));
  const skillsDir = path.join(tmpDir, 'skills-target');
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
          id: 'slow-step',
          name: 'Slow Step',
          category: 'Dev',
          mode: 'oneshot',
          command: 'sleep 5 && echo ok',
        },
      }),
    });

    const wf = (
      await (
        await fetch(`${base}/api/workflows`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Slow Flow' }),
        })
      ).json()
    ).workflow;

    await fetch(`${base}/api/workflows/${wf.id}/nodes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ parentId: 'root', toolId: 'slow-step', autoRun: false }),
    });

    const cliEnv = { TMIND_HOME: tmpDir, TMIND_SERVER_URL: base };
    const started = JSON.parse(
      (await runCli(['ctl', 'start', 'Slow Flow', '--goal', 'test stop'], { env: cliEnv })).stdout
    );

    const waitPromise = runCli(
      [
        'ctl',
        'supervisor',
        'wait',
        wf.id,
        started.runId,
        '--supervisor',
        started.supervisorId,
        '--timeout',
        '15',
        '--format',
        'json',
      ],
      { env: cliEnv }
    );

    await new Promise((r) => setTimeout(r, 300));
    await fetch(`${base}/api/workflows/${wf.id}/runs/${started.runId}/supervisor/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ supervisorId: started.supervisorId }),
    });

    const waitRes = JSON.parse((await waitPromise).stdout);
    assert.equal(waitRes.outcome, 'stopped');
    assert.equal(waitRes.active, false);

    // Test tmind skill install
    const installRes = await runCli(['skill', 'install', '--dir', skillsDir], { env: cliEnv });
    assert.ok(installRes.stdout.includes('installed tmind-pipeline'));
    const installedSkill = path.join(skillsDir, 'tmind-pipeline', 'SKILL.md');
    assert.ok(fs.existsSync(installedSkill));
    assert.ok(fs.readFileSync(installedSkill, 'utf-8').includes('name: tmind-pipeline'));
  } finally {
    if (server) await server.close();
    if (prevHome === undefined) delete process.env.TMIND_HOME;
    else process.env.TMIND_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('tmind ctl ensure-server silently auto-starts tmind --no-open in background when server is offline', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-autostart-'));
  const freePort = await getFreePort();
  const targetUrl = `http://127.0.0.1:${freePort}`;
  let spawnedPid;
  try {
    const res = await runCli(['ctl', '--server', targetUrl, 'ensure-server', '--json'], {
      env: { TMIND_HOME: tmpDir, TMIND_SERVER_URL: '' },
    });
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.started, true);
    assert.equal(parsed.serverUrl, targetUrl);
    spawnedPid = parsed.pid;

    const health = await (await fetch(`${targetUrl}/api/health`)).json();
    assert.equal(health.ok, true);

    // Second call reuses already running server
    const res2 = await runCli(['ctl', '--server', targetUrl, 'ensure-server', '--json'], {
      env: { TMIND_HOME: tmpDir, TMIND_SERVER_URL: '' },
    });
    const parsed2 = JSON.parse(res2.stdout);
    assert.equal(parsed2.started, false);
    assert.equal(parsed2.serverUrl, targetUrl);
  } finally {
    if (spawnedPid) {
      try {
        process.kill(spawnedPid, 'SIGTERM');
      } catch {
        // already stopped
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
