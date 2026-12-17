import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ExecutionEngine,
  RunStore,
  ToolRegistry,
  WorkflowStore,
  createEmptyWorkflow,
  createWorkflowRunSnapshot,
  ensureRunSnapshot,
  hasAncestorUsingInputs,
  renderTemplate,
  resolveRunWorkflowDocument,
  sanitizeParameterizedBlueprintNodes,
} from '../dist/index.js';

function withTempHome(fn) {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-core-test-'));
  process.env.TMIND_HOME = tmpDir;
  return Promise.resolve()
    .then(() => fn(tmpDir))
    .finally(() => {
      if (prevHome === undefined) {
        delete process.env.TMIND_HOME;
      } else {
        process.env.TMIND_HOME = prevHome;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
}

test('renderTemplate supports inputs scope and fallback chains', () => {
  const rendered = renderTemplate('branch={{inputs.branch || params.branch}}', {
    params: { branch: 'fallback' },
    inputs: { branch: 'feat/multi-run' },
    context: {},
    parent: { output: '', outputFile: '' },
    node: { id: 'n1', title: 'test' },
  });
  assert.equal(rendered, 'branch=feat/multi-run');
});

test('multi-round parallel runs are isolated and never pollute the workflow blueprint', async () => {
  await withTempHome(async (tmpDir) => {
    const registry = new ToolRegistry(tmpDir);
    registry.installManifest({
      id: 'fake-step',
      name: 'Fake Step',
      category: 'Test',
      mode: 'oneshot',
      provides: {
        branch: '{{output.json.branch}}',
        artifactUrl: '{{output.json.url}}',
      },
      externalUrl: '{{context.artifactUrl}}',
      titleTemplate: '{{params.branch}}',
      params: [{ key: 'branch', label: 'Branch', type: 'text', required: true }],
      command:
        'node -e "const b = process.argv[1]; console.log(JSON.stringify({ branch: b, url: \'https://example.test/threads/\' + b }));" {{shell:params.branch}}',
    });

    registry.installManifest({
      id: 'fake-verify',
      name: 'Verify',
      category: 'Test',
      mode: 'oneshot',
      params: [{ key: 'tag', label: 'Tag', type: 'text' }],
      command: 'printf "verified:%s:%s" {{shell:context.branch}} {{shell:params.tag}}',
    });

    const wfStore = new WorkflowStore();
    const runStore = new RunStore();
    const engine = new ExecutionEngine(registry);

    const doc = createEmptyWorkflow('Iterative Pipeline');
    doc.inputs = [
      { key: 'branch', label: '分支', type: 'text', required: true },
      { key: 'tag', label: '标签', type: 'text', default: 'v1' },
    ];
    doc.nodes.push(
      {
        id: 'n_step',
        parentId: 'root',
        kind: 'tool',
        toolId: 'fake-step',
        title: '{{inputs.branch}}',
        params: { branch: '{{inputs.branch}}' },
        createdAt: new Date().toISOString(),
      },
      {
        id: 'n_verify',
        parentId: 'n_step',
        kind: 'tool',
        toolId: 'fake-verify',
        title: 'Verify',
        params: { tag: '{{inputs.tag}}' },
        createdAt: new Date().toISOString(),
      }
    );
    wfStore.save(doc);

    const runA = runStore.create(doc, { inputs: { branch: 'feat/alpha', tag: 'r1' } });
    const runB = runStore.create(doc, { inputs: { branch: 'feat/beta', tag: 'r2' } });

    assert.equal(runA.name, 'feat/alpha');
    assert.equal(runB.name, 'feat/beta');

    const [resA, resB] = await Promise.all([
      engine.runWorkflow(doc, { runId: runA.id, inputs: runA.inputs, keepDaemons: true }),
      engine.runWorkflow(doc, { runId: runB.id, inputs: runB.inputs, keepDaemons: true }),
    ]);

    assert.equal(resA.ok, true);
    assert.equal(resA.status, 'success');
    assert.equal(resA.states.n_step.resolvedTitle, 'feat/alpha');
    assert.equal(resA.states.n_step.externalUrl, 'https://example.test/threads/feat/alpha');
    assert.equal(resA.states.n_verify.output.trim(), 'verified:feat/alpha:r1');

    assert.equal(resB.ok, true);
    assert.equal(resB.status, 'success');
    assert.equal(resB.states.n_step.resolvedTitle, 'feat/beta');
    assert.equal(resB.states.n_step.externalUrl, 'https://example.test/threads/feat/beta');
    assert.equal(resB.states.n_verify.output.trim(), 'verified:feat/beta:r2');

    // Blueprint remains untouched
    const reloadedDoc = wfStore.load(doc.id);
    assert.equal(reloadedDoc.nodes.find((n) => n.id === 'n_step').title, '{{inputs.branch}}');
    assert.equal(reloadedDoc.nodes.find((n) => n.id === 'n_step').resolvedContext, undefined);
  });
});

test('pauseAfter pauses run with externalUrl and continueFromNode runs downstream after restart', async () => {
  await withTempHome(async (tmpDir) => {
    const registry = new ToolRegistry(tmpDir);
    registry.installManifest({
      id: 'agent-step',
      name: 'Agent Task',
      category: 'AI',
      mode: 'oneshot',
      provides: {
        sessionLink: '{{output.context.sessionLink}}',
      },
      command:
        'node -e "const fs=require(\'fs\'); fs.writeFileSync(process.env.TMIND_CONTEXT_FILE, JSON.stringify({ sessionLink: \'https://app.t3.codes/threads/env/t-99\' })); console.log(\'agent done\');"',
    });
    registry.installManifest({
      id: 'downstream-step',
      name: 'Downstream',
      category: 'Test',
      mode: 'oneshot',
      command: 'printf "after:%s" {{shell:context.sessionLink}}',
    });

    const wfStore = new WorkflowStore();
    const runStore = new RunStore();
    const engine1 = new ExecutionEngine(registry);

    const doc = createEmptyWorkflow('External Review Pipeline');
    doc.nodes.push(
      {
        id: 'n_agent',
        parentId: 'root',
        kind: 'tool',
        toolId: 'agent-step',
        title: 'Agent Task',
        params: {},
        pauseAfter: true,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'n_down',
        parentId: 'n_agent',
        kind: 'tool',
        toolId: 'downstream-step',
        title: 'Downstream',
        params: {},
        createdAt: new Date().toISOString(),
      }
    );
    wfStore.save(doc);

    const run = runStore.create(doc, { name: 'Round 1' });
    const firstResult = await engine1.runWorkflow(doc, {
      runId: run.id,
      inputs: run.inputs,
      keepDaemons: true,
    });

    assert.equal(firstResult.ok, true);
    assert.equal(firstResult.paused, true);
    assert.equal(firstResult.status, 'waiting');
    assert.equal(firstResult.states.n_agent.status, 'waiting');
    assert.equal(firstResult.states.n_agent.waitingReason, 'pause');
    // Generic fallback URL detection works even without manifest.externalUrl
    assert.equal(
      firstResult.states.n_agent.externalUrl,
      'https://app.t3.codes/threads/env/t-99'
    );
    assert.equal(firstResult.states.n_down, undefined);

    // Save to disk and simulate server restart with brand new ExecutionEngine
    run.states = firstResult.states;
    run.status = firstResult.status;
    runStore.save(run);

    const reloadedRun = runStore.load(doc.id, run.id, { normalizeDeadActive: true, doc });
    assert.equal(reloadedRun.status, 'waiting');
    assert.equal(reloadedRun.states.n_agent.status, 'waiting');
    assert.equal(reloadedRun.states.n_agent.output.trim(), 'agent done');

    const engine2 = new ExecutionEngine(registry);
    engine2.hydrateRunStates(doc.id, reloadedRun.id, reloadedRun.states);

    const continued = await engine2.continueFromNode(doc, 'n_agent', {
      runId: reloadedRun.id,
      inputs: reloadedRun.inputs,
      keepDaemons: true,
    });

    assert.equal(continued.ok, true);
    assert.equal(continued.paused, false);
    assert.equal(continued.status, 'success');
    assert.equal(continued.states.n_agent.status, 'success');
    assert.equal(continued.states.n_down.status, 'success');
    assert.equal(
      continued.states.n_down.output.trim(),
      'after:https://app.t3.codes/threads/env/t-99'
    );
  });
});

test('awaitInputExitCodes pauses run and followUpNode auto-continues downstream upon success', async () => {
  await withTempHome(async (tmpDir) => {
    const registry = new ToolRegistry(tmpDir);
    registry.installManifest({
      id: 'interactive-tool',
      name: 'Interactive',
      category: 'AI',
      mode: 'oneshot',
      provides: {
        ticketId: '{{output.context.ticketId}}',
      },
      awaitInputExitCodes: [2],
      followUp: {
        requiresContext: ['ticketId'],
        command:
          'printf "reply:%s:%s" {{shell:context.ticketId}} {{shell:input}}',
      },
      command:
        'node -e "const fs=require(\'fs\'); fs.writeFileSync(process.env.TMIND_CONTEXT_FILE, JSON.stringify({ ticketId: \'T-42\' })); console.log(\'Need clarification\'); process.exit(2);"',
    });
    registry.installManifest({
      id: 'post-step',
      name: 'Post Step',
      category: 'Test',
      mode: 'oneshot',
      command: 'printf "post:%s" {{shell:context.ticketId}}',
    });

    const wfStore = new WorkflowStore();
    const runStore = new RunStore();
    const engine = new ExecutionEngine(registry);

    const doc = createEmptyWorkflow('Interactive Pipeline');
    doc.nodes.push(
      {
        id: 'n_ask',
        parentId: 'root',
        kind: 'tool',
        toolId: 'interactive-tool',
        title: 'Interactive',
        params: {},
        createdAt: new Date().toISOString(),
      },
      {
        id: 'n_post',
        parentId: 'n_ask',
        kind: 'tool',
        toolId: 'post-step',
        title: 'Post Step',
        params: {},
        createdAt: new Date().toISOString(),
      }
    );
    wfStore.save(doc);

    const run = runStore.create(doc, { name: 'Interactive #1' });
    const res = await engine.runWorkflow(doc, {
      runId: run.id,
      inputs: run.inputs,
      keepDaemons: true,
    });
    assert.equal(res.paused, true);
    assert.equal(res.status, 'waiting');
    assert.equal(res.states.n_ask.status, 'waiting');
    assert.equal(res.states.n_post, undefined);

    await engine.followUpNode(doc, 'n_ask', 'proceed', {
      runId: run.id,
      inputs: run.inputs,
      continueOnSuccess: true,
      keepDaemons: true,
    });

    const finalStates = engine.getWorkflowStates(doc.id, run.id);
    assert.equal(finalStates.n_ask.status, 'success');
    assert.match(finalStates.n_ask.output, /reply:T-42:proceed/);
    assert.equal(finalStates.n_post.status, 'success');
    assert.equal(finalStates.n_post.output.trim(), 'post:T-42');
  });
});

test('paramOverridesByNode persists on run and applies across pause and continue', async () => {
  await withTempHome(async (tmpDir) => {
    const registry = new ToolRegistry(tmpDir);
    registry.installManifest({
      id: 'step-first',
      name: 'First',
      category: 'Test',
      mode: 'oneshot',
      params: [{ key: 'target', label: '目标', type: 'text', required: true }],
      command: 'printf "first:%s" {{shell:params.target}}',
    });
    registry.installManifest({
      id: 'step-second',
      name: 'Second',
      category: 'Test',
      mode: 'oneshot',
      params: [{ key: 'prompt', label: '指令', type: 'text', required: true }],
      command: 'printf "second:%s" {{shell:params.prompt}}',
    });

    const wfStore = new WorkflowStore();
    const runStore = new RunStore();
    const engine = new ExecutionEngine(registry);

    const doc = createEmptyWorkflow('Template Missing Params');
    doc.nodes.push(
      {
        id: 'n_1',
        parentId: 'root',
        kind: 'tool',
        toolId: 'step-first',
        title: 'First',
        params: {},
        pauseAfter: true,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'n_2',
        parentId: 'n_1',
        kind: 'tool',
        toolId: 'step-second',
        title: 'Second',
        params: {},
        createdAt: new Date().toISOString(),
      }
    );
    wfStore.save(doc);

    const run = runStore.create(doc, {
      paramOverridesByNode: {
        n_1: { target: 'OMMUSIC-777' },
        n_2: { prompt: 'implement login' },
      },
    });
    assert.equal(run.name, 'OMMUSIC-777');
    assert.deepEqual(run.paramOverridesByNode, {
      n_1: { target: 'OMMUSIC-777' },
      n_2: { prompt: 'implement login' },
    });

    const reloaded = runStore.load(doc.id, run.id);
    assert.deepEqual(reloaded?.paramOverridesByNode, run.paramOverridesByNode);

    const paused = await engine.runWorkflow(doc, {
      runId: run.id,
      inputs: run.inputs,
      paramOverridesByNode: run.paramOverridesByNode,
      keepDaemons: true,
    });
    assert.equal(paused.status, 'waiting');
    assert.equal(paused.states.n_1.output.trim(), 'first:OMMUSIC-777');
    assert.equal(paused.states.n_2, undefined);

    const continued = await engine.continueFromNode(doc, 'n_1', {
      runId: run.id,
      inputs: run.inputs,
      paramOverridesByNode: run.paramOverridesByNode,
      keepDaemons: true,
    });
    assert.equal(continued.status, 'success');
    assert.equal(continued.states.n_2.output.trim(), 'second:implement login');
  });
});

test('pauseAfter pauses daemon node after ready, survives subsequent logs, resumes to ready, and stops cleanly', async () => {
  await withTempHome(async (tmpDir) => {
    const registry = new ToolRegistry(tmpDir);
    registry.installManifest({
      id: 'fake-daemon',
      name: 'Fake Daemon',
      category: 'Dev',
      mode: 'daemon',
      readyPattern: 'listening',
      readyTimeoutMs: 5000,
      command:
        'node -e "console.log(\'Server listening on http://127.0.0.1:4321\'); setTimeout(() => console.log(\'after-ready-heartbeat\'), 80); setInterval(() => {}, 1000);"',
    });
    registry.installManifest({
      id: 'after-daemon',
      name: 'After Daemon',
      category: 'Test',
      mode: 'oneshot',
      command: 'printf "downstream-ran"',
    });

    const wfStore = new WorkflowStore();
    const runStore = new RunStore();
    const engine = new ExecutionEngine(registry);

    const doc = createEmptyWorkflow('Daemon Pause Pipeline');
    doc.nodes.push(
      {
        id: 'n_daemon',
        parentId: 'root',
        kind: 'tool',
        toolId: 'fake-daemon',
        title: 'Node 服务',
        params: {},
        pauseAfter: true,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'n_down',
        parentId: 'n_daemon',
        kind: 'tool',
        toolId: 'after-daemon',
        title: 'Downstream',
        params: {},
        createdAt: new Date().toISOString(),
      }
    );
    wfStore.save(doc);

    const run = runStore.create(doc, { name: 'Daemon Round 1' });
    try {
      const paused = await engine.runWorkflow(doc, {
        runId: run.id,
        inputs: run.inputs,
        keepDaemons: true,
      });

      assert.equal(paused.ok, true);
      assert.equal(paused.paused, true);
      assert.equal(paused.status, 'waiting');
      assert.equal(paused.states.n_daemon.status, 'waiting');
      assert.equal(paused.states.n_daemon.waitingReason, 'pause');
      assert.equal(paused.states.n_daemon.endedAt, undefined);
      assert.equal(paused.states.n_down, undefined);

      // Wait for subsequent daemon log output and verify it does not clobber waiting state
      await new Promise((r) => setTimeout(r, 200));
      const afterHeartbeat = engine.getNodeState(doc.id, 'n_daemon', run.id);
      assert.equal(afterHeartbeat?.status, 'waiting');
      assert.equal(afterHeartbeat?.waitingReason, 'pause');
      assert.match(afterHeartbeat?.output || '', /after-ready-heartbeat/);

      // Resume downstream while daemon stays alive in ready state
      const continued = await engine.continueFromNode(doc, 'n_daemon', {
        runId: run.id,
        inputs: run.inputs,
        keepDaemons: true,
      });
      assert.equal(continued.ok, true);
      assert.equal(continued.paused, false);
      assert.equal(continued.status, 'ready');
      assert.equal(continued.states.n_daemon.status, 'ready');
      assert.equal(continued.states.n_daemon.waitingReason, undefined);
      assert.equal(continued.states.n_daemon.endedAt, undefined);
      assert.equal(continued.states.n_down.status, 'success');
      assert.equal(continued.states.n_down.output.trim(), 'downstream-ran');

      // Run directly from the daemon node (fromNodeId) also honors pauseAfter and stops cleanly
      const run2 = runStore.create(doc, { name: 'Daemon Round 2' });
      const pausedDirect = await engine.runWorkflow(doc, {
        runId: run2.id,
        inputs: run2.inputs,
        fromNodeId: 'n_daemon',
        keepDaemons: true,
      });
      assert.equal(pausedDirect.paused, true);
      assert.equal(pausedDirect.status, 'waiting');
      assert.equal(pausedDirect.states.n_daemon.status, 'waiting');
      assert.equal(pausedDirect.states.n_daemon.waitingReason, 'pause');
      assert.equal(pausedDirect.states.n_down, undefined);

      await engine.stopNode(doc.id, 'n_daemon', run2.id);
      await new Promise((r) => setTimeout(r, 150));
      const stoppedState = engine.getNodeState(doc.id, 'n_daemon', run2.id);
      assert.equal(stoppedState?.status, 'stopped');
      assert.equal(stoppedState?.waitingReason, undefined);
    } finally {
      await engine.stopAll();
    }
  });
});

test('daemon exiting with code 0 before becoming ready is marked failed and blocks downstream', async () => {
  await withTempHome(async (tmpDir) => {
    const registry = new ToolRegistry(tmpDir);
    // Simulate `npm run start | tee .run.log` where upstream fails but `tee` exits 0
    registry.installManifest({
      id: 'piped-failing-daemon',
      name: 'Piped Failing Daemon',
      category: 'Dev',
      mode: 'daemon',
      readyPattern: 'Welcome to Metro|listening',
      readyTimeoutMs: 5000,
      command:
        'node -e "console.error(\'npm ERR! code ENOENT\'); process.exit(254);" | cat',
    });
    registry.installManifest({
      id: 'timeout-only-failing-daemon',
      name: 'Timeout Only Failing Daemon',
      category: 'Dev',
      mode: 'daemon',
      readyTimeoutMs: 5000,
      command: 'node -e "console.log(\'exited early\'); process.exit(0);"',
    });
    registry.installManifest({
      id: 'after-failing-daemon',
      name: 'After Failing Daemon',
      category: 'Test',
      mode: 'oneshot',
      command: 'printf "should-not-run"',
    });

    const wfStore = new WorkflowStore();
    const runStore = new RunStore();
    const engine = new ExecutionEngine(registry);

    const doc = createEmptyWorkflow('Daemon Early Exit Pipeline');
    doc.nodes.push(
      {
        id: 'n_piped',
        parentId: 'root',
        kind: 'tool',
        toolId: 'piped-failing-daemon',
        title: 'RN 启动',
        params: {},
        createdAt: new Date().toISOString(),
      },
      {
        id: 'n_down',
        parentId: 'n_piped',
        kind: 'tool',
        toolId: 'after-failing-daemon',
        title: 'Downstream',
        params: {},
        createdAt: new Date().toISOString(),
      },
      {
        id: 'n_timeout_only',
        parentId: 'root',
        kind: 'tool',
        toolId: 'timeout-only-failing-daemon',
        title: 'Early Exit Daemon',
        params: {},
        createdAt: new Date().toISOString(),
      }
    );
    wfStore.save(doc);

    const run = runStore.create(doc, { name: 'Early Exit Round' });
    const res = await engine.runWorkflow(doc, {
      runId: run.id,
      inputs: run.inputs,
      keepDaemons: true,
    });

    assert.equal(res.ok, false);
    assert.equal(res.status, 'failed');
    assert.equal(res.states.n_piped.status, 'failed');
    assert.equal(res.states.n_piped.exitCode, 0);
    assert.match(res.states.n_piped.error || '', /before becoming ready/i);
    assert.match(res.states.n_piped.output, /ENOENT/);
    assert.equal(res.states.n_down, undefined);

    assert.equal(res.states.n_timeout_only.status, 'failed');
    assert.equal(res.states.n_timeout_only.exitCode, 0);
    assert.match(res.states.n_timeout_only.error || '', /before becoming ready/i);
  });
});

test('daemon matching readyPattern across chunks becomes ready and allows clean exit after ready', async () => {
  await withTempHome(async (tmpDir) => {
    const registry = new ToolRegistry(tmpDir);
    registry.installManifest({
      id: 'split-ready-daemon',
      name: 'Split Ready Daemon',
      category: 'Dev',
      mode: 'daemon',
      readyPattern: 'Welcome to Metro',
      readyTimeoutMs: 5000,
      command:
        'node -e "process.stdout.write(\'Welcome \'); setTimeout(() => { process.stdout.write(\'to Metro\\n\'); setTimeout(() => process.exit(0), 60); }, 40);"',
    });
    registry.installManifest({
      id: 'after-split-ready',
      name: 'After Split Ready',
      category: 'Test',
      mode: 'oneshot',
      command: 'printf "downstream-ok"',
    });

    const wfStore = new WorkflowStore();
    const runStore = new RunStore();
    const engine = new ExecutionEngine(registry);

    const doc = createEmptyWorkflow('Split Ready Daemon Pipeline');
    doc.nodes.push(
      {
        id: 'n_daemon',
        parentId: 'root',
        kind: 'tool',
        toolId: 'split-ready-daemon',
        title: 'Split Daemon',
        params: {},
        createdAt: new Date().toISOString(),
      },
      {
        id: 'n_down',
        parentId: 'n_daemon',
        kind: 'tool',
        toolId: 'after-split-ready',
        title: 'Downstream',
        params: {},
        createdAt: new Date().toISOString(),
      }
    );
    wfStore.save(doc);

    const run = runStore.create(doc, { name: 'Split Ready Round' });
    const res = await engine.runWorkflow(doc, {
      runId: run.id,
      inputs: run.inputs,
      keepDaemons: true,
    });

    assert.equal(res.ok, true);
    assert.equal(res.states.n_down.status, 'success');
    assert.equal(res.states.n_down.output.trim(), 'downstream-ok');

    // Wait for the daemon's clean post-ready exit(0)
    await new Promise((r) => setTimeout(r, 150));
    const finalDaemon = engine.getNodeState(doc.id, 'n_daemon', run.id);
    assert.equal(finalDaemon?.status, 'success');
    assert.equal(finalDaemon?.exitCode, 0);
  });
});

test('getBlueprintStatesWithCleanup hydrates persisted externalUrl for blueprint nodes across restart', async () => {
  await withTempHome(async (home) => {
    const registry = new ToolRegistry(home);
    registry.installManifest({
      id: 'session-link',
      name: 'External Session',
      category: 'Test',
      mode: 'oneshot',
      applicableParents: ['root', '*'],
      provides: {
        sessionLink: '{{output.context.sessionLink}}',
      },
      externalUrl: '{{context.sessionLink}}',
      command: 'echo ok',
    });

    const doc = {
      version: 1,
      id: 'wf_blueprint_ext',
      name: 'Blueprint External Link',
      updatedAt: new Date().toISOString(),
      nodes: [
        {
          id: 'root',
          parentId: null,
          kind: 'root',
          title: 'Blueprint External Link',
          params: {},
          createdAt: new Date().toISOString(),
        },
        {
          id: 'n_session',
          parentId: 'root',
          kind: 'tool',
          toolId: 'session-link',
          title: 'Session',
          params: {},
          resolvedContext: {
            sessionLink: 'https://example.test/threads/persisted-1',
          },
          createdAt: new Date().toISOString(),
        },
      ],
    };

    const freshEngine = new ExecutionEngine(registry);
    const states = await freshEngine.getBlueprintStatesWithCleanup(doc);
    assert.ok(states.n_session);
    assert.equal(states.n_session.status, 'idle');
    assert.equal(states.n_session.externalUrl, 'https://example.test/threads/persisted-1');
    assert.deepEqual(states.n_session.resolvedContext, {
      sessionLink: 'https://example.test/threads/persisted-1',
    });
  });
});

test('sanitizeParameterizedBlueprintNodes cleans stale runtime titles/context in parameterized branches while preserving non-parameterized branches', () => {
  const toolsById = new Map([
    [
      'git-worktree',
      {
        id: 'git-worktree',
        name: 'Git Worktree',
        category: '工作区',
        mode: 'oneshot',
        command: 'echo ok',
        titleTemplate: '{{output.json.branch || params.branch}}',
      },
    ],
    [
      'git-commit',
      {
        id: 'git-commit',
        name: 'Git 自动提交',
        category: '工作区',
        mode: 'oneshot',
        command: 'echo ok',
        titleTemplate: '{{output.json.summary || params.message}}',
      },
    ],
    [
      'git-push',
      {
        id: 'git-push',
        name: 'Git 推送远程',
        category: '工作区',
        mode: 'oneshot',
        command: 'echo ok',
        titleTemplate:
          "{{output.json.branch || params.branch || context.branch || '当前分支'}} → {{output.json.remoteTarget || params.remote || 'origin'}}",
      },
    ],
  ]);

  const doc = {
    version: 1,
    id: 'wf_mixed',
    name: 'Mixed',
    updatedAt: new Date().toISOString(),
    inputs: [{ key: 'branch', label: '分支', type: 'text', required: true }],
    nodes: [
      { id: 'root', parentId: null, kind: 'root', title: 'Mixed', params: {}, createdAt: '' },
      // Parameterized branch
      {
        id: 'n_wt',
        parentId: 'root',
        kind: 'tool',
        toolId: 'git-worktree',
        title: '{{inputs.branch}}',
        params: { branch: '{{inputs.branch}}' },
        createdAt: '',
      },
      {
        id: 'n_commit_param',
        parentId: 'n_wt',
        kind: 'tool',
        toolId: 'git-commit',
        title: 'fix(core): stale blueprint commit message',
        params: { message: '' },
        resolvedContext: { branch: 'main', commit: 'abc123' },
        createdAt: '',
      },
      {
        id: 'n_push_param',
        parentId: 'n_commit_param',
        kind: 'tool',
        toolId: 'git-push',
        title: 'main → origin',
        params: { branch: '', remote: '' },
        resolvedContext: { branch: 'main', remote: 'origin' },
        createdAt: '',
      },
      // Non-parameterized sibling branch (direct canvas usage)
      {
        id: 'n_commit_direct',
        parentId: 'root',
        kind: 'tool',
        toolId: 'git-commit',
        title: 'Git 自动提交',
        resolvedTitle: 'feat: keep direct canvas title',
        params: { message: '' },
        resolvedContext: { branch: 'main', commit: 'def456' },
        createdAt: '',
      },
    ],
  };

  assert.equal(hasAncestorUsingInputs(doc, 'n_wt'), false);
  assert.equal(hasAncestorUsingInputs(doc, 'n_wt', true), true);
  assert.equal(hasAncestorUsingInputs(doc, 'n_commit_param'), true);
  assert.equal(hasAncestorUsingInputs(doc, 'n_push_param'), true);
  assert.equal(hasAncestorUsingInputs(doc, 'n_commit_direct'), false);

  const res = sanitizeParameterizedBlueprintNodes(doc, toolsById);
  assert.equal(res.changed, true);

  const cleanedCommit = res.doc.nodes.find((n) => n.id === 'n_commit_param');
  assert.equal(cleanedCommit.title, 'Git 自动提交');
  assert.equal(cleanedCommit.resolvedTitle, undefined);
  assert.equal(cleanedCommit.resolvedContext, undefined);

  const cleanedPush = res.doc.nodes.find((n) => n.id === 'n_push_param');
  assert.equal(cleanedPush.title, '当前分支 → origin');
  assert.equal(cleanedPush.resolvedTitle, undefined);
  assert.equal(cleanedPush.resolvedContext, undefined);

  // Non-parameterized sibling branch stays untouched
  const directCommit = res.doc.nodes.find((n) => n.id === 'n_commit_direct');
  assert.equal(directCommit.resolvedTitle, 'feat: keep direct canvas title');
  assert.deepEqual(directCommit.resolvedContext, { branch: 'main', commit: 'def456' });

  // Second pass is a no-op
  const second = sanitizeParameterizedBlueprintNodes(res.doc, toolsById);
  assert.equal(second.changed, false);
});

test('child node inherits persisted parent outputFile and output after engine restart', async () => {
  await withTempHome(async (tmpDir) => {
    const toolsDir = path.join(tmpDir, 'tools');
    fs.mkdirSync(toolsDir, { recursive: true });
    fs.writeFileSync(
      path.join(toolsDir, 'parent-emitter.json'),
      JSON.stringify({
        id: 'parent-emitter',
        name: 'Parent Emitter',
        category: '测试',
        mode: 'oneshot',
        command: 'printf "%s" \'{"cases":[{"title":"冒烟1","steps":"打开首页","expected":"页面正常"}]}\'',
      }),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(toolsDir, 'child-reader.json'),
      JSON.stringify({
        id: 'child-reader',
        name: 'Child Reader',
        category: '测试',
        mode: 'oneshot',
        command:
          'test -s {{shell:parent.outputFile}} && cat {{shell:parent.outputFile}} && printf "\\nFILE=%s\\n" {{shell:parent.outputFile}}',
      }),
      'utf-8'
    );

    const registry = new ToolRegistry(tmpDir);
    const store = new WorkflowStore();
    const doc = createEmptyWorkflow('Parent Output Persistence');
    doc.nodes.push(
      {
        id: 'n_parent',
        parentId: 'root',
        kind: 'tool',
        toolId: 'parent-emitter',
        title: 'Parent',
        params: {},
        createdAt: new Date().toISOString(),
      },
      {
        id: 'n_child',
        parentId: 'n_parent',
        kind: 'tool',
        toolId: 'child-reader',
        title: 'Child',
        params: {},
        createdAt: new Date().toISOString(),
      }
    );
    store.save(doc);

    // First engine instance runs parent only
    const engine1 = new ExecutionEngine(registry);
    const parentRes = await engine1.runNode(doc, 'n_parent');
    assert.equal(parentRes.status, 'success');
    assert.ok(parentRes.outputFile && fs.existsSync(parentRes.outputFile));

    // Simulate server restart: fresh engine instance with empty in-memory states
    const engine2 = new ExecutionEngine(registry);
    const childRes = await engine2.runNode(doc, 'n_child');
    assert.equal(childRes.status, 'success');
    assert.match(childRes.output, /冒烟1/);
    assert.match(childRes.output, /n_parent\.out/);
  });
});

test('RunStore captures isolated pipeline snapshot and resolves run document independently from blueprint', async () => {
  await withTempHome(async () => {
    const wfStore = new WorkflowStore();
    const runStore = new RunStore();

    const doc = createEmptyWorkflow('Snapshot Isolation');
    doc.note = 'Blueprint note';
    doc.inputs = [{ key: 'env', label: '环境', type: 'text', default: 'staging' }];
    doc.nodes.push({
      id: 'n_1',
      parentId: 'root',
      kind: 'tool',
      toolId: 'step-a',
      title: 'Step A',
      params: { flag: 'v1', nested: { retries: 1 } },
      resolvedTitle: 'Blueprint runtime title',
      resolvedContext: { cwd: '/tmp/blueprint-only' },
      createdAt: new Date().toISOString(),
    });
    wfStore.save(doc);

    const run = runStore.create(doc, { name: 'Round 1' });
    assert.ok(run.snapshot);
    assert.equal(run.snapshot.note, 'Blueprint note');
    assert.equal(run.snapshot.nodes.length, 2);
    const snapNode = run.snapshot.nodes.find((n) => n.id === 'n_1');
    assert.deepEqual(snapNode?.params, { flag: 'v1', nested: { retries: 1 } });
    // Blueprint-only runtime fields are stripped from run snapshots
    assert.equal(snapNode?.resolvedTitle, undefined);
    assert.equal(snapNode?.resolvedContext, undefined);

    // Mutate blueprint in-memory and on-disk -> run snapshot must remain untouched
    doc.nodes[1].params.flag = 'v2-blueprint';
    doc.nodes[1].params.nested.retries = 9;
    doc.note = 'Updated blueprint note';
    wfStore.save(doc);

    const reloadedRun = runStore.load(doc.id, run.id);
    assert.equal(reloadedRun?.snapshot?.note, 'Blueprint note');
    assert.deepEqual(reloadedRun?.snapshot?.nodes.find((n) => n.id === 'n_1')?.params, {
      flag: 'v1',
      nested: { retries: 1 },
    });

    const resolvedDoc = resolveRunWorkflowDocument(reloadedRun, doc);
    assert.equal(resolvedDoc?.note, 'Blueprint note');
    assert.equal(resolvedDoc?.nodes.find((n) => n.id === 'n_1')?.params.flag, 'v1');

    // Legacy run without snapshot falls back to blueprint for reads and lazily clones on ensureRunSnapshot
    const legacyRun = {
      ...reloadedRun,
      snapshot: undefined,
    };
    const fallbackDoc = resolveRunWorkflowDocument(legacyRun, doc);
    assert.equal(fallbackDoc?.nodes.find((n) => n.id === 'n_1')?.params.flag, 'v2-blueprint');

    const materialized = ensureRunSnapshot(legacyRun, doc);
    materialized.nodes.find((n) => n.id === 'n_1').params.flag = 'legacy-custom';
    assert.equal(doc.nodes[1].params.flag, 'v2-blueprint');
    assert.equal(createWorkflowRunSnapshot(doc).nodes[1].params.flag, 'v2-blueprint');
  });
});

test('running node writing TMIND_CONTEXT_FILE mid-execution emits live externalUrl before completion', async () => {
  await withTempHome(async (home) => {
    const registry = new ToolRegistry(home);
    registry.installManifest({
      id: 'live-t3-task',
      name: 'Live T3 Task',
      category: 'AI',
      mode: 'oneshot',
      applicableParents: ['root', '*'],
      provides: {
        t3ThreadId: '{{output.context.t3ThreadId}}',
        t3ThreadLink: '{{output.context.t3ThreadLink}}',
      },
      externalUrl: '{{context.t3ThreadLink}}',
      command:
        'node -e "const fs=require(\'fs\'); const link=\'https://app.t3.codes/threads/env/live-99\'; fs.writeFileSync(process.env.TMIND_CONTEXT_FILE, JSON.stringify({ t3ThreadId: \'live-99\', t3ThreadLink: link })); process.stderr.write(\'[agent-cli] T3 会话: \' + link + \'\\n\'); setTimeout(() => { console.log(\'task done\'); }, 350);"',
    });

    const doc = {
      version: 1,
      id: 'wf_live_ext',
      name: 'Live External URL',
      updatedAt: new Date().toISOString(),
      nodes: [
        {
          id: 'root',
          parentId: null,
          kind: 'root',
          title: 'Live External URL',
          params: {},
          createdAt: new Date().toISOString(),
        },
        {
          id: 'n_task',
          parentId: 'root',
          kind: 'tool',
          toolId: 'live-t3-task',
          title: 'Live T3 Task',
          params: {},
          createdAt: new Date().toISOString(),
        },
      ],
    };

    const engine = new ExecutionEngine(registry);
    const observedRunningUrls = [];
    engine.on('node:state', (st) => {
      if (st.nodeId === 'n_task' && st.status === 'running' && st.externalUrl) {
        observedRunningUrls.push(st.externalUrl);
      }
    });

    const run = await engine.runWorkflow(doc, { runId: 'run_live_ext_1' });
    assert.ok(
      observedRunningUrls.includes('https://app.t3.codes/threads/env/live-99'),
      'externalUrl should be emitted on node:state while node is still running'
    );
    assert.equal(run.states.n_task.status, 'success');
    assert.equal(run.states.n_task.externalUrl, 'https://app.t3.codes/threads/env/live-99');
  });
});

test('treeView failures on exit 0 pause node with waitingReason=issues, block downstream, and allow manual continue', async () => {
  await withTempHome(async (tmpDir) => {
    const registry = new ToolRegistry(tmpDir);
    const treePath = path.join(tmpDir, 'cases.tree.json');
    const deployLog = path.join(tmpDir, 'deploy.log');
    const runnerScript = path.join(tmpDir, 'run-tree-test.mjs');

    fs.writeFileSync(
      runnerScript,
      `import fs from 'node:fs';
const treePath = ${JSON.stringify(treePath)};
fs.writeFileSync(treePath, JSON.stringify({
  version: 1,
  title: 'Suite',
  root: {
    id: 'root',
    title: 'Suite',
    children: [
      { id: 'c1', title: 'Case 1', status: 'passed', enabled: true },
      { id: 'c2', title: 'Case 2', status: 'failed', error: 'Assertion failed', enabled: true },
    ],
  },
}, null, 2), 'utf-8');
if (process.env.TMIND_CONTEXT_FILE) {
  fs.writeFileSync(process.env.TMIND_CONTEXT_FILE, JSON.stringify({ treeViewFile: treePath }), 'utf-8');
}
console.log(JSON.stringify({ ok: true, treeViewFile: treePath }));
`,
      'utf-8'
    );

    registry.installManifest({
      id: 'tree-test-runner',
      name: 'Tree Test Runner',
      category: 'Test',
      mode: 'oneshot',
      treeViewFile: '{{output.context.treeViewFile || output.json.treeViewFile}}',
      provides: {
        treeViewFile: '{{output.context.treeViewFile || output.json.treeViewFile}}',
      },
      command: `node ${JSON.stringify(runnerScript)}`,
    });
    const deployScript = path.join(tmpDir, 'deploy-step.mjs');
    fs.writeFileSync(
      deployScript,
      `import fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(deployLog)}, 'deployed\\n');\n`,
      'utf-8'
    );
    registry.installManifest({
      id: 'deploy-step',
      name: 'Deploy Step',
      category: 'Deploy',
      mode: 'oneshot',
      command: `node ${JSON.stringify(deployScript)}`,
    });

    const doc = {
      version: 1,
      id: 'wf_tree_issues_gate',
      name: 'Tree Issues Gate',
      updatedAt: new Date().toISOString(),
      nodes: [
        {
          id: 'root',
          parentId: null,
          kind: 'root',
          title: 'Tree Issues Gate',
          params: {},
          createdAt: new Date().toISOString(),
        },
        {
          id: 'n_test',
          parentId: 'root',
          kind: 'tool',
          toolId: 'tree-test-runner',
          title: 'E2E Test',
          params: {},
          createdAt: new Date().toISOString(),
        },
        {
          id: 'n_deploy',
          parentId: 'n_test',
          kind: 'tool',
          toolId: 'deploy-step',
          title: 'Deploy',
          params: {},
          createdAt: new Date().toISOString(),
        },
      ],
    };

    const engine = new ExecutionEngine(registry);
    const issueEvents = [];
    engine.on('node:issues', (ev) => issueEvents.push(ev));

    const first = await engine.runWorkflow(doc, { runId: 'run_tree_gate_1', keepDaemons: true });
    assert.equal(first.paused, true);
    assert.equal(first.status, 'waiting');
    assert.equal(first.states.n_test.status, 'waiting');
    assert.equal(first.states.n_test.waitingReason, 'issues');
    assert.equal(first.states.n_deploy, undefined, 'Downstream deploy must NOT execute while test has failed cases');
    assert.equal(fs.existsSync(deployLog), false, 'Deploy side effect must not occur when test has issues');
    assert.equal(issueEvents.length, 1);
    assert.equal(issueEvents[0].stats.failed, 1);

    // Human override via continueFromNode should still be able to proceed downstream
    const continued = await engine.continueFromNode(doc, 'n_test', {
      runId: 'run_tree_gate_1',
      keepDaemons: true,
    });
    assert.equal(continued.status, 'success');
    assert.equal(continued.states.n_test.status, 'success');
    assert.equal(continued.states.n_test.waitingReason, undefined);
    assert.equal(continued.states.n_deploy.status, 'success');
    assert.equal(fs.readFileSync(deployLog, 'utf-8').trim(), 'deployed');
  });
});

test('runWorkflow with resolveDoc dynamically picks up tail nodes appended while parent is still running', async () => {
  await withTempHome(async (tmpDir) => {
    const registry = new ToolRegistry(tmpDir);
    const parentStartedFlag = path.join(tmpDir, 'parent-started.flag');

    const slowParentScript = path.join(tmpDir, 'slow-parent.mjs');
    fs.writeFileSync(
      slowParentScript,
      `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(parentStartedFlag)}, '1');\nsetTimeout(() => console.log('parent-done'), 260);\n`,
      'utf-8'
    );
    registry.installManifest({
      id: 'slow-parent',
      name: 'Slow Parent',
      category: 'Test',
      mode: 'oneshot',
      command: `node ${JSON.stringify(slowParentScript)}`,
    });
    registry.installManifest({
      id: 'tail-child',
      name: 'Tail Child',
      category: 'Test',
      mode: 'oneshot',
      command: 'printf "tail-ran"',
    });

    let liveDoc = {
      version: 1,
      id: 'wf_dyn_tail',
      name: 'Dynamic Tail',
      updatedAt: new Date().toISOString(),
      nodes: [
        {
          id: 'root',
          parentId: null,
          kind: 'root',
          title: 'Dynamic Tail',
          params: {},
          createdAt: new Date().toISOString(),
        },
        {
          id: 'n_parent',
          parentId: 'root',
          kind: 'tool',
          toolId: 'slow-parent',
          title: 'Slow Parent',
          params: {},
          createdAt: new Date().toISOString(),
        },
      ],
    };

    const engine = new ExecutionEngine(registry);
    const runPromise = engine.runWorkflow(liveDoc, {
      runId: 'run_dyn_1',
      keepDaemons: true,
      resolveDoc: () => liveDoc,
    });

    // Wait until parent is running, then replace liveDoc.nodes with a new array containing a new tail child
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(parentStartedFlag) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(fs.existsSync(parentStartedFlag), 'Parent node should have started');

    liveDoc = {
      ...liveDoc,
      nodes: [
        ...liveDoc.nodes,
        {
          id: 'n_tail',
          parentId: 'n_parent',
          kind: 'tool',
          toolId: 'tail-child',
          title: 'Dynamic Tail Child',
          params: {},
          createdAt: new Date().toISOString(),
        },
      ],
    };

    const result = await runPromise;
    assert.equal(result.status, 'success');
    assert.equal(result.states.n_parent?.status, 'success');
    assert.equal(result.states.n_tail?.status, 'success');
    assert.match(result.states.n_tail?.output || '', /tail-ran/);
  });
});
