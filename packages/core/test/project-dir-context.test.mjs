import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ExecutionEngine,
  ToolRegistry,
  computeNodeTitle,
  createEmptyWorkflow,
  resolveNodeContext,
} from '../dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const projectDirManifest = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'plugins/project-dir.json'), 'utf-8')
);

function withTempHome(fn) {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-project-dir-test-'));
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

test('resolveNodeContext resolves relative cwd, preserves runtime cwd, and avoids bogus paths for unresolved context tokens', () => {
  const workspaceManifest = {
    id: 'fake-ws',
    name: 'Workspace',
    category: '工作区',
    mode: 'oneshot',
    provides: { cwd: '{{output.json.cwd}}' },
    command: 'echo ok',
  };
  const toolsById = new Map([
    ['fake-ws', workspaceManifest],
    ['project-dir', projectDirManifest],
  ]);

  const doc = createEmptyWorkflow('Context Chain');
  doc.nodes.push(
    {
      id: 'ws',
      parentId: 'root',
      kind: 'tool',
      toolId: 'fake-ws',
      title: 'ws',
      params: {},
      resolvedContext: { cwd: '/tmp/ws-alpha' },
      createdAt: new Date().toISOString(),
    },
    {
      id: 'sub_rel',
      parentId: 'ws',
      kind: 'tool',
      toolId: 'project-dir',
      title: 'app',
      params: { path: 'febase/app' },
      createdAt: new Date().toISOString(),
    },
    {
      id: 'sub_tpl',
      parentId: 'ws',
      kind: 'tool',
      toolId: 'project-dir',
      title: 'api',
      params: { path: '{{context.cwd}}/server/api' },
      createdAt: new Date().toISOString(),
    },
    {
      id: 'sub_empty',
      parentId: 'ws',
      kind: 'tool',
      toolId: 'project-dir',
      title: 'ws-alpha',
      params: { path: '' },
      createdAt: new Date().toISOString(),
    }
  );

  assert.equal(resolveNodeContext(doc, 'sub_rel', toolsById).cwd, '/tmp/ws-alpha/febase/app');
  assert.equal(resolveNodeContext(doc, 'sub_tpl', toolsById).cwd, '/tmp/ws-alpha/server/api');
  assert.equal(resolveNodeContext(doc, 'sub_empty', toolsById).cwd, '/tmp/ws-alpha');

  // Runtime resolvedContext must not be overwritten by static fallback
  const runtimeStates = {
    sub_rel: {
      workflowId: doc.id,
      nodeId: 'sub_rel',
      status: 'success',
      output: '',
      resolvedContext: { cwd: '/real/runtime/path/febase/app' },
    },
  };
  assert.equal(
    resolveNodeContext(doc, 'sub_rel', toolsById, true, runtimeStates).cwd,
    '/real/runtime/path/febase/app'
  );

  // Unrun upstream workspace: {{context.cwd}}/server/api must not turn into bogus /server/api
  const unrunDoc = {
    ...doc,
    nodes: doc.nodes.map((n) => (n.id === 'ws' ? { ...n, resolvedContext: undefined } : n)),
  };
  assert.equal(resolveNodeContext(unrunDoc, 'sub_tpl', toolsById).cwd, undefined);
  assert.equal(resolveNodeContext(unrunDoc, 'sub_rel', toolsById).cwd, undefined);
});

test('computeNodeTitle expands known context.cwd inside params.path', () => {
  assert.equal(
    computeNodeTitle(projectDirManifest, { path: '{{context.cwd}}' }, { cwd: '/Users/me/raven/OM-1' }),
    'OM-1'
  );
  assert.equal(
    computeNodeTitle(
      projectDirManifest,
      { path: '{{context.cwd}}/febase/cloudmusic' },
      { cwd: '/Users/me/raven/OM-1' }
    ),
    'cloudmusic'
  );
  assert.equal(
    computeNodeTitle(projectDirManifest, { path: '' }, { cwd: '/Users/me/raven/OM-1' }),
    'OM-1'
  );
  assert.equal(
    computeNodeTitle(projectDirManifest, { path: '{{context.cwd}}' }, {}),
    '{{context.cwd}}'
  );
});

test('project-dir plugin supports upstream inheritance, relative subpaths, {{context.cwd}}/sub, and multi-run dynamic workspaces', async () => {
  await withTempHome(async (tmpDir) => {
    const ws1 = path.join(tmpDir, 'ws-1');
    const ws1Sub = path.join(ws1, 'febase', 'app');
    const ws2 = path.join(tmpDir, 'ws-2');
    const ws2Sub = path.join(ws2, 'febase', 'app');
    fs.mkdirSync(ws1Sub, { recursive: true });
    fs.mkdirSync(ws2Sub, { recursive: true });

    const registry = new ToolRegistry(tmpDir);
    registry.installManifest(projectDirManifest);
    registry.installManifest({
      id: 'fake-workspace',
      name: 'Fake Workspace',
      category: '工作区',
      mode: 'oneshot',
      provides: { cwd: '{{output.json.cwd}}' },
      params: [{ key: 'dir', label: 'Dir', type: 'text', required: true }],
      command:
        'node -e "console.log(JSON.stringify({ ok: true, cwd: process.argv[1] }))" {{shell:params.dir}}',
    });
    registry.installManifest({
      id: 'print-pwd',
      name: 'Print PWD',
      category: '开发',
      mode: 'oneshot',
      command: 'pwd',
    });

    const engine = new ExecutionEngine(registry);
    const doc = createEmptyWorkflow('Workspace Subdir Pipeline');
    doc.inputs = [{ key: 'wsDir', label: '工作区目录', type: 'directory', required: true }];
    doc.nodes.push(
      {
        id: 'ws',
        parentId: 'root',
        kind: 'tool',
        toolId: 'fake-workspace',
        title: 'Workspace',
        params: { dir: '{{inputs.wsDir}}' },
        createdAt: new Date().toISOString(),
      },
      {
        id: 'dir_empty',
        parentId: 'ws',
        kind: 'tool',
        toolId: 'project-dir',
        title: 'Inherit',
        params: { path: '' },
        createdAt: new Date().toISOString(),
      },
      {
        id: 'pwd_empty',
        parentId: 'dir_empty',
        kind: 'tool',
        toolId: 'print-pwd',
        title: 'PWD empty',
        params: {},
        createdAt: new Date().toISOString(),
      },
      {
        id: 'dir_rel',
        parentId: 'ws',
        kind: 'tool',
        toolId: 'project-dir',
        title: 'Relative',
        params: { path: 'febase/app' },
        createdAt: new Date().toISOString(),
      },
      {
        id: 'pwd_rel',
        parentId: 'dir_rel',
        kind: 'tool',
        toolId: 'print-pwd',
        title: 'PWD rel',
        params: {},
        createdAt: new Date().toISOString(),
      },
      {
        id: 'dir_tpl',
        parentId: 'ws',
        kind: 'tool',
        toolId: 'project-dir',
        title: 'Template',
        params: { path: '{{context.cwd}}/febase/app' },
        createdAt: new Date().toISOString(),
      },
      {
        id: 'pwd_tpl',
        parentId: 'dir_tpl',
        kind: 'tool',
        toolId: 'print-pwd',
        title: 'PWD tpl',
        params: {},
        createdAt: new Date().toISOString(),
      }
    );

    const run1 = await engine.runWorkflow(doc, { runId: 'run-1', inputs: { wsDir: ws1 } });
    assert.equal(run1.ok, true);
    assert.equal(fs.realpathSync(run1.states.pwd_empty.output.trim()), fs.realpathSync(ws1));
    assert.equal(fs.realpathSync(run1.states.pwd_rel.output.trim()), fs.realpathSync(ws1Sub));
    assert.equal(fs.realpathSync(run1.states.pwd_tpl.output.trim()), fs.realpathSync(ws1Sub));

    // Re-running with a different workspace dynamically retargets all three branches
    const run2 = await engine.runWorkflow(doc, { runId: 'run-2', inputs: { wsDir: ws2 } });
    assert.equal(run2.ok, true);
    assert.equal(fs.realpathSync(run2.states.pwd_empty.output.trim()), fs.realpathSync(ws2));
    assert.equal(fs.realpathSync(run2.states.pwd_rel.output.trim()), fs.realpathSync(ws2Sub));
    assert.equal(fs.realpathSync(run2.states.pwd_tpl.output.trim()), fs.realpathSync(ws2Sub));

    // Standalone/root project-dir with empty path fails cleanly with exit code 2
    const rootErrDoc = createEmptyWorkflow('Empty Root Dir');
    rootErrDoc.nodes.push({
      id: 'd1',
      parentId: 'root',
      kind: 'tool',
      toolId: 'project-dir',
      title: 'Empty',
      params: { path: '' },
      createdAt: new Date().toISOString(),
    });
    const emptyRes = await engine.runNode(rootErrDoc, 'd1');
    assert.equal(emptyRes.status, 'failed');
    assert.equal(emptyRes.exitCode, 2);
  });
});
