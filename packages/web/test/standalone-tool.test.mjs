import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(__dirname, '..');
const req = createRequire(import.meta.url);
const vitePkgPath = req.resolve(path.join(webDir, 'node_modules/vite/package.json'));
const viteReq = createRequire(vitePkgPath);
const { build } = viteReq('esbuild');

async function loadModule(relPath) {
  const res = await build({
    entryPoints: [path.join(webDir, relPath)],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'neutral',
  });
  const code = res.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

test('shouldShowStandaloneCwd and shouldPromptBeforeStandaloneRun follow manifest capabilities', async () => {
  const mod = await loadModule('src/standalone-tool.ts');

  // Tool with capability:cwd always shows working directory even if it has an advanced directory param
  assert.equal(
    mod.shouldShowStandaloneCwd({
      id: 'git-commit',
      name: 'Git Commit',
      category: 'Workspace',
      mode: 'oneshot',
      applicableParents: ['capability:cwd', '*'],
      params: [{ key: 'repoPath', label: 'Repo', type: 'directory', advanced: true }],
      command: 'echo ok',
    }),
    true
  );

  // Tool with primary directory field and no capability:cwd avoids duplicate working directory input
  assert.equal(
    mod.shouldShowStandaloneCwd({
      id: 'project-dir',
      name: 'Project Dir',
      category: 'Workspace',
      mode: 'oneshot',
      applicableParents: ['root', '*'],
      params: [{ key: 'path', label: 'Path', type: 'directory', required: true }],
      command: 'pwd',
    }),
    false
  );

  // Tool with no params still prompts for working directory when no primary directory param exists
  assert.equal(
    mod.shouldPromptBeforeStandaloneRun({
      id: 'shell-info',
      name: 'Shell Info',
      category: 'Dev',
      mode: 'oneshot',
      command: 'pwd',
    }),
    true
  );
});

test('resolveStandaloneFollowUp checks required context against cwd and resolvedContext', async () => {
  const mod = await loadModule('src/standalone-tool.ts');

  const manifest = {
    id: 'chat-tool',
    name: 'Chat Tool',
    category: 'AI',
    mode: 'oneshot',
    command: 'echo ok',
    followUp: {
      command: 'echo {{input}}',
      requiresContext: ['threadId'],
    },
  };

  const baseRun = {
    version: 1,
    id: 'trun_1',
    toolId: 'chat-tool',
    toolName: 'Chat Tool',
    name: 'Hello',
    cwd: '/tmp',
    params: {},
    status: 'waiting',
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    startedAt: '2026-12-09T00:00:00.000Z',
    state: {
      workflowId: mod.STANDALONE_WORKFLOW_ID,
      runId: 'trun_1',
      nodeId: mod.STANDALONE_NODE_ID,
      status: 'waiting',
      output: '',
    },
  };

  assert.equal(mod.resolveStandaloneFollowUp(baseRun, manifest).canFollowUp, false);

  const readyRun = {
    ...baseRun,
    state: {
      ...baseRun.state,
      resolvedContext: { threadId: 't_1' },
    },
  };
  assert.equal(mod.resolveStandaloneFollowUp(readyRun, manifest).canFollowUp, true);
});

test('upsertStandaloneToolRun and removeStandaloneToolRun sync global sidebar list', async () => {
  const sidebarMod = await loadModule('src/runs-sidebar.ts');
  const standaloneMod = await loadModule('src/standalone-tool.ts');

  const initial = [
    {
      id: 'run_wf_1',
      workflowId: 'wf_1',
      workflowName: 'Release',
      name: '#1',
      status: 'running',
      createdAt: '2026-12-09T10:00:00.000Z',
      updatedAt: '2026-12-09T10:00:00.000Z',
      startedAt: '2026-12-09T10:00:00.000Z',
    },
  ];

  const next = sidebarMod.upsertStandaloneToolRun(initial, {
    id: 'trun_1',
    toolId: 'shell-command',
    toolName: 'Shell 命令',
    name: 'echo hi',
    status: 'running',
    createdAt: '2026-12-09T10:05:00.000Z',
    updatedAt: '2026-12-09T10:05:00.000Z',
    startedAt: '2026-12-09T10:05:00.000Z',
  });

  assert.equal(next.length, 2);
  assert.equal(next[0].isStandaloneTool, true);
  assert.equal(next[0].workflowId, standaloneMod.STANDALONE_WORKFLOW_ID);
  assert.equal(next[0].workflowName, standaloneMod.STANDALONE_GROUP_NAME);

  const groups = sidebarMod.groupActiveRunsByWorkflow(next);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].workflowName, standaloneMod.STANDALONE_GROUP_NAME);

  const afterRemove = sidebarMod.removeStandaloneToolRun(next, 'trun_1');
  assert.equal(afterRemove.length, 1);
  assert.equal(afterRemove[0].id, 'run_wf_1');
});

test('isOpenToolsShortcut detects Cmd/Ctrl+K cleanly', async () => {
  const shortcuts = await loadModule('src/shortcuts.ts');

  assert.equal(
    shortcuts.isOpenToolsShortcut({
      key: 'k',
      metaKey: true,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
    }),
    true
  );
  assert.equal(
    shortcuts.isOpenToolsShortcut({
      key: 'K',
      metaKey: false,
      ctrlKey: true,
      shiftKey: false,
      altKey: false,
    }),
    true
  );
  assert.equal(
    shortcuts.isOpenToolsShortcut({
      key: 'k',
      metaKey: true,
      ctrlKey: false,
      shiftKey: true,
      altKey: false,
    }),
    false
  );
});
