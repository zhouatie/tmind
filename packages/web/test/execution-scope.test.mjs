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

function makeWorkflow() {
  const now = new Date().toISOString();
  return {
    version: 1,
    id: 'wf_test',
    name: '年报',
    updatedAt: now,
    inputs: [
      { key: 'workspace', label: '工作区', type: 'text', required: true },
      { key: 'deployEnv', label: '部署环境', type: 'text', required: true },
    ],
    nodes: [
      { id: 'root', parentId: null, kind: 'root', title: '年报', params: {}, createdAt: now },
      {
        id: 'raven',
        parentId: 'root',
        kind: 'tool',
        toolId: 'ws',
        title: 'Raven 工作区',
        params: { name: '{{inputs.workspace}}' },
        createdAt: now,
      },
      {
        id: 'deploy',
        parentId: 'raven',
        kind: 'tool',
        toolId: 'deploy',
        title: 'Febase 预发测试部署',
        params: { env: '{{inputs.deployEnv}}' },
        manualOnly: true,
        createdAt: now,
      },
      {
        id: 't3',
        parentId: 'raven',
        kind: 'tool',
        toolId: 'chat',
        title: 'T3 对话会话',
        params: { prompt: '' },
        createdAt: now,
      },
      {
        id: 'mara',
        parentId: 't3',
        kind: 'tool',
        toolId: 'test',
        title: 'Mara 自动化测试',
        params: {},
        createdAt: now,
      },
    ],
  };
}

test('web execution-scope computes preview highlights and filters required inputs to execution scope', async () => {
  const scopeMod = await loadModule('src/execution-scope.ts');
  const inputsMod = await loadModule('src/workflow-inputs.ts');

  const doc = makeWorkflow();
  const toolsById = new Map([
    [
      'ws',
      {
        id: 'ws',
        name: 'WS',
        category: 'Test',
        mode: 'oneshot',
        params: [{ key: 'name', label: '名称', type: 'text', required: true }],
        command: 'echo {{params.name}}',
      },
    ],
    [
      'deploy',
      {
        id: 'deploy',
        name: 'Deploy',
        category: 'Test',
        mode: 'oneshot',
        params: [
          { key: 'env', label: '环境', type: 'text', required: true },
          { key: 'target', label: '目标', type: 'text', required: true },
        ],
        command: 'echo {{params.env}} {{params.target}}',
      },
    ],
    [
      'chat',
      {
        id: 'chat',
        name: 'Chat',
        category: 'Test',
        mode: 'oneshot',
        params: [{ key: 'prompt', label: '提示词', type: 'text', required: true }],
        command: 'echo {{params.prompt}}',
      },
    ],
    [
      'test',
      {
        id: 'test',
        name: 'Test',
        category: 'Test',
        mode: 'oneshot',
        params: [],
        command: 'echo ok',
      },
    ],
  ]);

  // 1. Default auto scope skips manualOnly node 'deploy'
  const autoIds = scopeMod.resolveDefaultAutoExecutionScope(doc, 'root');
  assert.deepEqual(autoIds, ['raven', 't3', 'mara']);

  // 2. Scoped required inputs exclude 'deployEnv' and deploy's missing 'target' param
  const autoRequired = inputsMod.analyzeWorkflowRequiredInputs(doc, toolsById, undefined, false, {
    includedNodeIds: new Set(autoIds),
  });
  assert.deepEqual(
    autoRequired.inputs.map((i) => i.field.key),
    ['workspace']
  );
  assert.deepEqual(
    autoRequired.missingNodeParams.map((m) => `${m.nodeId}:${m.field.key}`),
    ['t3:prompt']
  );

  // 3. Targeting 'deploy' explicitly includes deployEnv + deploy:target, excludes t3:prompt
  const deployScope = scopeMod.resolveSelectionExecutionScope(doc, ['deploy']);
  assert.deepEqual(deployScope.includedNodeIds, ['raven', 'deploy']);
  const deployRequired = inputsMod.analyzeWorkflowRequiredInputs(doc, toolsById, undefined, false, {
    includedNodeIds: new Set(deployScope.includedNodeIds),
  });
  assert.deepEqual(
    deployRequired.inputs.map((i) => i.field.key),
    ['workspace', 'deployEnv']
  );
  assert.deepEqual(
    deployRequired.missingNodeParams.map((m) => `${m.nodeId}:${m.field.key}`),
    ['deploy:target']
  );

  // 4. Preview highlight includes exact edges root->raven and raven->deploy
  const preview = scopeMod.buildExecutionPreviewHighlight(doc, deployScope);
  assert.deepEqual(Array.from(preview.includedNodeIds).sort(), ['deploy', 'raven']);
  assert.deepEqual(Array.from(preview.highlightedEdgeIds).sort(), [
    'raven->deploy',
    'root->raven',
  ]);
});

test('multi-select Cmd/Ctrl+Enter resolves to execute-multi-selected when tool nodes are selected', async () => {
  const shortcutsMod = await loadModule('src/shortcuts.ts');
  const evt = {
    key: 'Enter',
    metaKey: true,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    isComposing: false,
    repeat: false,
  };
  assert.equal(
    shortcutsMod.resolveCanvasShortcutAction(evt, {
      hasActiveWorkflow: true,
      hasBlockingOverlay: false,
      hasOpenDropdown: false,
      isEditable: false,
      selectedNodeKind: null,
      selectedCount: 3,
      hasSelectedToolNodes: true,
    }),
    'execute-multi-selected'
  );
  assert.equal(
    shortcutsMod.resolveCanvasShortcutAction(evt, {
      hasActiveWorkflow: true,
      hasBlockingOverlay: false,
      hasOpenDropdown: false,
      isEditable: false,
      selectedNodeKind: null,
      selectedCount: 2,
      hasSelectedToolNodes: false,
    }),
    null
  );
});
