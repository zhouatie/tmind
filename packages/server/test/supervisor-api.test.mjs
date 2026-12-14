import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SUPERVISOR_BIN = path.resolve(
  __dirname,
  '../../../plugins/tools/supervisor-cli/bin/supervisor-cli.mjs'
);

async function waitFor(predicate, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('Timed out waiting for condition');
}

test('Supervisor automatically routes test failure back to follow-up session node, then reruns test and completes pipeline', async () => {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-supervisor-loop-'));
  process.env.TMIND_HOME = tmpDir;

  const bugFixedFlag = path.join(tmpDir, 'bug-fixed.flag');
  const treeFile = path.join(tmpDir, 'test-tree.json');
  const mockBrainScript = path.join(tmpDir, 'mock-brain.mjs');

  // Mock AI brain: inspects prompt, routes test failure -> follow_up dev-session -> nextStep run_node auto-test (cascade)
  fs.writeFileSync(
    mockBrainScript,
    `import fs from 'node:fs';
const prompt = fs.readFileSync(process.env.TMIND_SUPERVISOR_PROMPT_FILE, 'utf-8');
const devMatch = prompt.match(/- id=([^\\s|]+)[^\\n]*tool=dev-session/);
const testLineMatch = prompt.match(/- id=([^\\s|]+)[^\\n]*tool=auto-test[^\\n]*/);
const devId = devMatch?.[1];
const testId = testLineMatch?.[1];
const testLine = testLineMatch?.[0] || '';

if (testLine.includes('status=failed')) {
  console.log(JSON.stringify({
    diagnosis: '自动化测试登录用例失败，需要回流到开发会话修复代码后重测',
    action: 'follow_up',
    nodeId: devId,
    message: '请修复登录接口 500 报错（自动化测试失败用例：登录流程）',
    continueOnSuccess: false,
    waitForCompletion: true,
    nextStep: {
      action: 'run_node',
      nodeId: testId,
      cascade: true
    }
  }));
} else {
  console.log(JSON.stringify({
    diagnosis: '全部节点与测试用例已通过',
    action: 'complete',
    reason: '目标达成：代码修复且自动化测试全部通过'
  }));
}
`,
    'utf-8'
  );

  let server;
  try {
    server = await startServer({ port: 0, host: '127.0.0.1', workspaceCwd: tmpDir });
    const base = server.url;

    // Install pluggable supervisor tool using local supervisor-cli + mock brain
    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'supervisor',
          name: 'Test Supervisor',
          category: 'AI',
          mode: 'supervisor',
          command: `node ${JSON.stringify(SUPERVISOR_BIN)} watch --server {{shell:context.serverUrl}} --workflow {{shell:context.workflowId}} --run {{shell:context.runId}} --poll-wait-ms 500 --ai-cmd ${JSON.stringify(`node ${JSON.stringify(mockBrainScript)}`)}`,
        },
      }),
    });

    // Install simulated T3 coding session tool (supports followUp!)
    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'dev-session',
          name: 'Dev Session',
          category: 'AI',
          mode: 'oneshot',
          capabilities: ['code-edit', 'agent-session'],
          provides: {
            sessionId: '{{output.json.sessionId}}',
          },
          command: 'printf \'{"sessionId":"sess_1"}\'',
          followUp: {
            requiresContext: ['sessionId'],
            command: `node -e 'const fs=require("fs"); fs.writeFileSync(process.argv[1], process.env.TMIND_INPUT || "fixed"); console.log("fixed bug");' ${JSON.stringify(bugFixedFlag)}`,
          },
        },
      }),
    });

    // Install simulated Midscene automated test tool (fails until bugFixedFlag exists, writes treeViewFile)
    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'auto-test',
          name: 'Auto Test',
          category: 'Test',
          mode: 'oneshot',
          capabilities: ['ui-test'],
          treeViewFile: treeFile,
          provides: {
            treeViewFile: treeFile,
          },
          command: `node -e 'const fs=require("fs"); const fixed=fs.existsSync(process.argv[1]); const tree={version:1,title:"E2E",root:{id:"root",title:"E2E",children:[{id:"c1",title:"登录流程",status:fixed?"passed":"failed",error:fixed?undefined:"login button 500"}]}}; fs.writeFileSync(process.argv[2], JSON.stringify(tree)); if(!fixed){console.error("FAIL: login button 500"); process.exit(1);} console.log("ALL TESTS PASSED");' ${JSON.stringify(bugFixedFlag)} ${JSON.stringify(treeFile)}`,
        },
      }),
    });

    // Install downstream commit step
    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'commit-step',
          name: 'Commit',
          category: 'Git',
          mode: 'oneshot',
          command: 'printf "committed"',
        },
      }),
    });

    // Build workflow: dev-session -> auto-test -> commit-step
    const wf = (
      await (
        await fetch(`${base}/api/workflows`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Dev Test Fix Loop' }),
        })
      ).json()
    ).workflow;

    const devNode = (
      await (
        await fetch(`${base}/api/workflows/${wf.id}/nodes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ parentId: 'root', toolId: 'dev-session', autoRun: false }),
        })
      ).json()
    ).node;

    const testNode = (
      await (
        await fetch(`${base}/api/workflows/${wf.id}/nodes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ parentId: devNode.id, toolId: 'auto-test', autoRun: false }),
        })
      ).json()
    ).node;

    const commitNode = (
      await (
        await fetch(`${base}/api/workflows/${wf.id}/nodes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ parentId: testNode.id, toolId: 'commit-step', autoRun: false }),
        })
      ).json()
    ).node;

    // Launch run WITH supervisor enabled
    const runRes = await (
      await fetch(`${base}/api/workflows/${wf.id}/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Supervised Loop',
          supervisor: {
            enabled: true,
            goal: '确保自动化测试全部通过并提交',
            maxInterventions: 5,
            allowShell: true,
          },
        }),
      })
    ).json();
    const runId = runRes.run.id;

    // Wait for supervisor to complete the entire repair -> retest -> commit loop
    const finalSup = await waitFor(async () => {
      const data = await (
        await fetch(`${base}/api/workflows/${wf.id}/runs/${runId}/supervisor`)
      ).json();
      return data.state?.status === 'completed' ? data : null;
    }, 15000);

    assert.equal(finalSup.state.status, 'completed');
    assert.ok(finalSup.state.interventions >= 1);
    assert.ok(fs.existsSync(bugFixedFlag), 'dev-session follow-up should have fixed the bug');

    const finalRun = (
      await (await fetch(`${base}/api/workflows/${wf.id}/runs/${runId}`)).json()
    ).run;
    assert.equal(finalRun.status, 'success');
    assert.equal(finalRun.states[testNode.id].status, 'success');
    assert.equal(finalRun.states[testNode.id].attemptCount, 2);
    assert.equal(finalRun.states[commitNode.id].status, 'success');
    assert.equal(finalRun.states[commitNode.id].output.trim(), 'committed');

    // Verify inspect endpoint works cleanly
    const inspect = await (
      await fetch(`${base}/api/workflows/${wf.id}/runs/${runId}/inspect`)
    ).json();
    assert.equal(inspect.run.status, 'success');
    const inspectedTestNode = inspect.nodes.find((n) => n.id === testNode.id);
    assert.equal(inspectedTestNode.treeViewSummary.stats.passed, 1);
    assert.equal(inspectedTestNode.treeViewSummary.stats.failed, 0);
  } finally {
    if (server) await server.close();
    if (prevHome === undefined) delete process.env.TMIND_HOME;
    else process.env.TMIND_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Supervisor supports mid-run takeover with lightweight shell repair and respects human safety gates', async () => {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-supervisor-shell-'));
  process.env.TMIND_HOME = tmpDir;

  const envFlag = path.join(tmpDir, 'env-ready.flag');
  const mockBrainScript = path.join(tmpDir, 'mock-shell-brain.mjs');

  fs.writeFileSync(
    mockBrainScript,
    `import fs from 'node:fs';
const prompt = fs.readFileSync(process.env.TMIND_SUPERVISOR_PROMPT_FILE, 'utf-8');
const envMatch = prompt.match(/- id=([^\\s|]+)[^\\n]*tool=env-check/);
const pushMatch = prompt.match(/- id=([^\\s|]+)[^\\n]*tool=safe-push/);
const envId = envMatch?.[1];
const pushId = pushMatch?.[1];

if (prompt.includes('ENV_MISSING')) {
  console.log(JSON.stringify({
    diagnosis: '缺少环境准备文件，通过轻量 shell 修复后重跑',
    action: 'shell',
    nodeId: envId,
    command: 'touch ' + ${JSON.stringify(envFlag)},
    nextStep: {
      action: 'run_node',
      nodeId: envId,
      cascade: true
    }
  }));
} else if (prompt.includes('HUMAN_GATE_ONLY=true') && prompt.includes('status=waiting')) {
  console.log(JSON.stringify({
    diagnosis: '推送节点为人工安全闸门，尝试 continue 应被护栏拦截或直接升级',
    action: 'continue_node',
    nodeId: pushId
  }));
} else {
  console.log(JSON.stringify({
    diagnosis: '完成',
    action: 'complete'
  }));
}
`,
    'utf-8'
  );

  let server;
  try {
    server = await startServer({ port: 0, host: '127.0.0.1', workspaceCwd: tmpDir });
    const base = server.url;

    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'supervisor',
          name: 'Test Supervisor',
          category: 'AI',
          mode: 'supervisor',
          command: `node ${JSON.stringify(SUPERVISOR_BIN)} watch --server {{shell:context.serverUrl}} --workflow {{shell:context.workflowId}} --run {{shell:context.runId}} --poll-wait-ms 500 --ai-cmd ${JSON.stringify(`node ${JSON.stringify(mockBrainScript)}`)}`,
        },
      }),
    });

    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'env-check',
          name: 'Env Check',
          category: 'Dev',
          mode: 'oneshot',
          command: `node -e 'const fs=require("fs"); if(!fs.existsSync(process.argv[1])){console.error("ENV_MISSING"); process.exit(1);} console.log("ENV_OK");' ${JSON.stringify(envFlag)}`,
        },
      }),
    });

    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'safe-push',
          name: 'Safe Push',
          category: 'Git',
          mode: 'oneshot',
          allowSupervisorContinue: false,
          awaitInputExitCodes: [2],
          command: 'echo "waiting for approval"; exit 2',
        },
      }),
    });

    const wf = (
      await (
        await fetch(`${base}/api/workflows`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Shell Repair & Gate Flow' }),
        })
      ).json()
    ).workflow;

    const envNode = (
      await (
        await fetch(`${base}/api/workflows/${wf.id}/nodes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ parentId: 'root', toolId: 'env-check', autoRun: false }),
        })
      ).json()
    ).node;

    const pushNode = (
      await (
        await fetch(`${base}/api/workflows/${wf.id}/nodes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ parentId: envNode.id, toolId: 'safe-push', autoRun: false }),
        })
      ).json()
    ).node;

    // 1. Start normal run WITHOUT supervisor -> fails at env-check
    const runId = (
      await (
        await fetch(`${base}/api/workflows/${wf.id}/runs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Normal Then Takeover' }),
        })
      ).json()
    ).run.id;

    await waitFor(async () => {
      const r = (await (await fetch(`${base}/api/workflows/${wf.id}/runs/${runId}`)).json()).run;
      return r.status === 'failed' ? r : null;
    });

    // 2. Attach supervisor mid-run!
    const attachRes = await fetch(`${base}/api/workflows/${wf.id}/runs/${runId}/supervisor/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ allowShell: true }),
    });
    assert.equal(attachRes.status, 200);

    // 3. Supervisor repairs env via shell, reruns env-check -> cascades to safe-push (waiting), then escalates because allowSupervisorContinue === false!
    const escalated = await waitFor(async () => {
      const data = await (
        await fetch(`${base}/api/workflows/${wf.id}/runs/${runId}/supervisor`)
      ).json();
      return data.state?.status === 'escalated' ? data : null;
    }, 15000);

    assert.ok(fs.existsSync(envFlag), 'supervisor shell repair should create env flag');
    assert.match(escalated.state.escalationReason || '', /人工安全闸门/);

    const runAfter = (
      await (await fetch(`${base}/api/workflows/${wf.id}/runs/${runId}`)).json()
    ).run;
    assert.equal(runAfter.states[envNode.id].status, 'success');
    assert.equal(runAfter.states[pushNode.id].status, 'waiting');
  } finally {
    if (server) await server.close();
    if (prevHome === undefined) delete process.env.TMIND_HOME;
    else process.env.TMIND_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
