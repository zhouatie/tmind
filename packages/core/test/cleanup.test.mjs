import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ExecutionEngine,
  RunStore,
  ToolRegistry,
  WorkflowStore,
  countCleanableStates,
  createEmptyWorkflow,
  toRunSummary,
} from '../dist/index.js';

function withTempHome(fn) {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-cleanup-test-'));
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

test('generic cleanup executes in reverse topological order and respects safe check + force confirmation', async () => {
  await withTempHome(async (tmpDir) => {
    const orderFile = path.join(tmpDir, 'cleanup-order.log');
    const workspaceRoot = path.join(tmpDir, 'ws');
    fs.mkdirSync(workspaceRoot, { recursive: true });

    const registry = new ToolRegistry(tmpDir);
    registry.installManifest({
      id: 'temp-workspace',
      name: 'Temp Workspace',
      category: 'Test',
      mode: 'oneshot',
      provides: {
        cwd: '{{output.json.dir}}',
        createdDir: '{{output.json.createdDir}}',
        label: '{{output.json.label}}',
      },
      cleanup: {
        requiresContext: ['createdDir'],
        cwd: workspaceRoot,
        resourceLabel: '{{context.label}}',
        confirmForceExitCodes: [3],
        command: `node -e "
          const fs = require('fs');
          const path = require('path');
          const dir = process.argv[1];
          const label = process.argv[2];
          const orderFile = process.argv[3];
          if (fs.existsSync(path.join(dir, 'dirty.txt'))) {
            console.log(JSON.stringify({ ok: false, needsForce: true, reason: '目录存在未保存文件' }));
            process.exit(3);
          }
          fs.rmSync(dir, { recursive: true, force: true });
          fs.appendFileSync(orderFile, label + '\\n');
        " {{shell:context.createdDir}} {{shell:context.label}} ${JSON.stringify(orderFile)}`,
        forceCommand: `node -e "
          const fs = require('fs');
          const dir = process.argv[1];
          const label = process.argv[2];
          const orderFile = process.argv[3];
          fs.rmSync(dir, { recursive: true, force: true });
          fs.appendFileSync(orderFile, label + ':force\\n');
        " {{shell:context.createdDir}} {{shell:context.label}} ${JSON.stringify(orderFile)}`,
      },
      params: [
        { key: 'name', label: 'Name', type: 'text', required: true },
        { key: 'dirty', label: 'Dirty', type: 'boolean' },
      ],
      command: `node -e "
        const fs = require('fs');
        const path = require('path');
        const base = process.argv[1];
        const name = process.argv[2];
        const dirty = process.argv[3] === 'true';
        const dir = path.join(base, name);
        fs.mkdirSync(dir, { recursive: true });
        if (dirty) fs.writeFileSync(path.join(dir, 'dirty.txt'), 'wip');
        console.log(JSON.stringify({ dir, createdDir: dir, label: name }));
      " ${JSON.stringify(workspaceRoot)} {{shell:params.name}} {{shell:params.dirty}}`,
    });

    const wfStore = new WorkflowStore();
    const doc = createEmptyWorkflow('Cleanup Flow');
    doc.nodes.push(
      {
        id: 'n_parent',
        parentId: 'root',
        kind: 'tool',
        toolId: 'temp-workspace',
        title: 'Parent WS',
        params: { name: 'parent-ws', dirty: true },
        createdAt: new Date().toISOString(),
      },
      {
        id: 'n_child',
        parentId: 'n_parent',
        kind: 'tool',
        toolId: 'temp-workspace',
        title: 'Child WS',
        params: { name: 'child-ws', dirty: false },
        createdAt: new Date().toISOString(),
      }
    );
    wfStore.save(doc);

    const runStore = new RunStore();
    const run = runStore.create(doc, { name: 'r1' });
    const engine = new ExecutionEngine(registry);

    const res = await engine.runWorkflow(doc, { runId: run.id, keepDaemons: true });
    assert.equal(res.ok, true);
    assert.equal(res.states.n_parent.cleanupStatus, 'pending');
    assert.equal(res.states.n_parent.cleanupResourceLabel, 'parent-ws');
    assert.equal(res.states.n_child.cleanupStatus, 'pending');
    assert.equal(countCleanableStates(res.states), 2);

    run.states = res.states;
    const summaryBefore = toRunSummary(run);
    assert.equal(summaryBefore.cleanableCount, 2);

    // 1. Safe cleanup: child succeeds first (reverse topological), parent blocks with needs_force
    const safeCleanup = await engine.cleanupRun(doc, run.id, { force: false });
    assert.equal(safeCleanup.ok, false);
    assert.equal(safeCleanup.needsForce, true);
    assert.deepEqual(safeCleanup.cleanedNodeIds, ['n_child']);
    assert.equal(safeCleanup.blockedNodes.length, 1);
    assert.equal(safeCleanup.blockedNodes[0].nodeId, 'n_parent');
    assert.equal(safeCleanup.blockedNodes[0].resourceLabel, 'parent-ws');
    assert.equal(safeCleanup.blockedNodes[0].reason, '目录存在未保存文件');
    assert.equal(fs.existsSync(path.join(workspaceRoot, 'child-ws')), false);
    assert.equal(fs.existsSync(path.join(workspaceRoot, 'parent-ws')), true);
    assert.equal(safeCleanup.states.n_child.cleanupStatus, 'cleaned');
    assert.equal(safeCleanup.states.n_parent.cleanupStatus, 'needs_force');

    // 2. Force cleanup: cleans remaining blocked parent without re-running already cleaned child
    const forceCleanup = await engine.cleanupRun(doc, run.id, { force: true });
    assert.equal(forceCleanup.ok, true);
    assert.equal(forceCleanup.needsForce, false);
    assert.deepEqual(forceCleanup.cleanedNodeIds, ['n_parent']);
    assert.equal(fs.existsSync(path.join(workspaceRoot, 'parent-ws')), false);
    assert.equal(forceCleanup.states.n_parent.cleanupStatus, 'cleaned');
    assert.equal(countCleanableStates(forceCleanup.states), 0);

    // Verify execution order was child first, then parent:force
    const order = fs.readFileSync(orderFile, 'utf-8').trim().split('\n');
    assert.deepEqual(order, ['child-ws', 'parent-ws:force']);
  });
});

test('mid-run stop captures early TMIND_CONTEXT_FILE so half-created resources can still be cleaned up', async () => {
  await withTempHome(async (tmpDir) => {
    const resourceDir = path.join(tmpDir, 'half-created');
    const registry = new ToolRegistry(tmpDir);
    registry.installManifest({
      id: 'slow-provisioner',
      name: 'Slow Provisioner',
      category: 'Test',
      mode: 'oneshot',
      provides: {
        createdRes: '{{output.json.createdRes || output.context.createdRes}}',
      },
      cleanup: {
        requiresContext: ['createdRes'],
        resourceLabel: '{{basename:context.createdRes}}',
        command:
          'node -e "require(\'fs\').rmSync(process.argv[1], { recursive: true, force: true })" {{shell:context.createdRes}}',
      },
      command: `node -e '
        const fs = require("fs");
        const dir = process.argv[1];
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(process.env.TMIND_CONTEXT_FILE, JSON.stringify({ createdRes: dir }));
        console.error("READY_FOR_STOP");
        setTimeout(() => {}, 30000);
      ' ${JSON.stringify(resourceDir)}`,
    });

    const wfStore = new WorkflowStore();
    const doc = createEmptyWorkflow('Mid-Stop Flow');
    doc.nodes.push({
      id: 'n1',
      parentId: 'root',
      kind: 'tool',
      toolId: 'slow-provisioner',
      title: 'Provision',
      params: {},
      createdAt: new Date().toISOString(),
    });
    wfStore.save(doc);

    const engine = new ExecutionEngine(registry);
    let resolveReady;
    const readyPromise = new Promise((r) => {
      resolveReady = r;
    });
    engine.on('node:log', (ev) => {
      if (ev.chunk.includes('READY_FOR_STOP')) {
        resolveReady();
      }
    });

    const runPromise = engine.runNode(doc, 'n1', { runId: 'run_mid' });
    await readyPromise;

    // Stop node mid-execution before stdout JSON is ever written
    await engine.stopNode(doc.id, 'n1', 'run_mid');
    const finalState = await runPromise;

    assert.equal(finalState.status, 'stopped');
    const captured = engine.getNodeState(doc.id, 'n1', 'run_mid');
    assert.equal(captured?.resolvedContext?.createdRes, resourceDir);
    assert.equal(captured?.cleanupStatus, 'pending');
    assert.equal(captured?.cleanupResourceLabel, 'half-created');
    assert.equal(fs.existsSync(resourceDir), true);

    const cleaned = await engine.cleanupRun(doc, 'run_mid');
    assert.equal(cleaned.ok, true);
    assert.deepEqual(cleaned.cleanedNodeIds, ['n1']);
    assert.equal(fs.existsSync(resourceDir), false);
    assert.equal(cleaned.states.n1.cleanupStatus, 'cleaned');
  });
});

test('end-to-end with real plugins/git-worktree.json: safe check, force delete, and reused protection', async () => {
  await withTempHome(async (tmpDir) => {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const repoRootOfTmind = path.resolve(__dirname, '../../..');
    const manifestPath = path.join(repoRootOfTmind, 'plugins', 'git-worktree.json');
    const cliBinSource = path.join(
      repoRootOfTmind,
      'plugins',
      'tools',
      'git-worktree',
      'bin',
      'git-worktree-cli.mjs'
    );

    // Expose git-worktree-cli on PATH for the test without global install
    const binDir = path.join(tmpDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const shimPath = path.join(binDir, 'git-worktree-cli');
    fs.writeFileSync(
      shimPath,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(cliBinSource)} "$@"\n`,
      { mode: 0o755 }
    );

    const prevPath = process.env.PATH || '';
    process.env.PATH = `${binDir}${path.delimiter}${prevPath}`;

    try {
      const gitEnv = {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      };
      const demoRepo = path.join(tmpDir, 'demo-repo');
      fs.mkdirSync(demoRepo, { recursive: true });
      execFileSync('git', ['init', '-b', 'main'], { cwd: demoRepo, env: gitEnv });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: demoRepo, env: gitEnv });
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: demoRepo, env: gitEnv });
      fs.writeFileSync(path.join(demoRepo, 'README.md'), '# demo\n');
      execFileSync('git', ['add', '.'], { cwd: demoRepo, env: gitEnv });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: demoRepo, env: gitEnv });

      const registry = new ToolRegistry(tmpDir);
      await registry.installFromPath(manifestPath);

      const doc = createEmptyWorkflow('Real Git Worktree Flow');
      doc.nodes.push({
        id: 'n_wt',
        parentId: 'root',
        kind: 'tool',
        toolId: 'git-worktree',
        title: 'Worktree',
        params: {
          repoPath: demoRepo,
          branch: 'feat/e2e-clean',
          baseBranch: 'main',
          deps: 'none',
        },
        createdAt: new Date().toISOString(),
      });

      const engine = new ExecutionEngine(registry);

      // Run 1: creates the worktree -> owns it
      const run1 = await engine.runWorkflow(doc, { runId: 'run_create', keepDaemons: true });
      assert.equal(run1.ok, true);
      const wtPath = run1.states.n_wt.resolvedContext?.cwd;
      assert.ok(wtPath && fs.existsSync(wtPath));
      assert.equal(run1.states.n_wt.cleanupStatus, 'pending');
      assert.equal(run1.states.n_wt.cleanupResourceLabel, 'feat/e2e-clean');

      // Run 2: reuses the exact same worktree -> must NOT own or clean it!
      const run2 = await engine.runWorkflow(doc, { runId: 'run_reuse', keepDaemons: true });
      assert.equal(run2.ok, true);
      assert.equal(run2.states.n_wt.cleanupStatus, undefined);
      const reuseCleanup = await engine.cleanupRun(doc, 'run_reuse', { force: true });
      assert.equal(reuseCleanup.ok, true);
      assert.deepEqual(reuseCleanup.cleanedNodeIds, []);
      assert.equal(fs.existsSync(wtPath), true);

      // Make worktree dirty, then safe-clean Run 1 -> blocked with needsForce=true
      fs.writeFileSync(path.join(wtPath, 'draft.txt'), 'wip');
      const safeRes = await engine.cleanupRun(doc, 'run_create', { force: false });
      assert.equal(safeRes.ok, false);
      assert.equal(safeRes.needsForce, true);
      assert.equal(safeRes.blockedNodes.length, 1);
      assert.match(safeRes.blockedNodes[0].reason, /未提交改动/);
      assert.equal(fs.existsSync(wtPath), true);

      // Force-clean Run 1 -> removes both worktree directory and created local branch
      const forceRes = await engine.cleanupRun(doc, 'run_create', { force: true });
      assert.equal(forceRes.ok, true);
      assert.deepEqual(forceRes.cleanedNodeIds, ['n_wt']);
      assert.equal(fs.existsSync(wtPath), false);
      const branches = execFileSync('git', ['branch', '--list', 'feat/e2e-clean'], {
        cwd: demoRepo,
        env: gitEnv,
        encoding: 'utf-8',
      }).trim();
      assert.equal(branches, '');
    } finally {
      process.env.PATH = prevPath;
    }
  });
});
