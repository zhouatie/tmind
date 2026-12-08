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

async function loadWorkflowInputsModule() {
  const res = await build({
    entryPoints: [path.join(webDir, 'src/workflow-inputs.ts')],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'neutral',
  });
  const code = res.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

const SAMPLE_TOOLS = new Map([
  [
    'ws',
    {
      id: 'ws',
      name: 'Workspace',
      category: '工作区',
      mode: 'oneshot',
      provides: {
        cwd: '{{output.json.cwd}}',
        issueKey: '{{output.json.issueKey}}',
      },
      params: [
        { key: 'target', label: '工单号', type: 'text', required: true },
        { key: 'platform', label: '平台', type: 'text', required: false, default: 'febase' },
      ],
      command: 'ws --target {{shell:params.target}}',
    },
  ],
  [
    'agent',
    {
      id: 'agent',
      name: 'Agent',
      category: 'AI',
      mode: 'oneshot',
      params: [
        { key: 'prompt', label: '开发指令', type: 'textarea', required: true },
        { key: 'repoDir', label: '目录', type: 'directory', required: true },
      ],
      command:
        'agent --cwd {{shell:params.repoDir || shell:context.cwd}} --prompt {{shell:params.prompt}}',
    },
  ],
  [
    'deploy',
    {
      id: 'deploy',
      name: 'Deploy',
      category: '部署',
      mode: 'oneshot',
      params: [{ key: 'issueKey', label: '单号', type: 'text', required: false }],
      command:
        'deploy --cwd {{shell:context.cwd}} --issue {{shell:params.issueKey || shell:context.issueKey}}',
    },
  ],
]);

test('analyzeWorkflowRequiredInputs excludes upstream-readable and optional params while surfacing declared and missing required params', async () => {
  const mod = await loadWorkflowInputsModule();
  const doc = {
    version: 1,
    id: 'wf_1',
    name: '发布流水线',
    updatedAt: '',
    inputs: [{ key: 'ticket', label: '工单号', type: 'text', required: true }],
    nodes: [
      { id: 'root', parentId: null, kind: 'root', title: '发布流水线', params: {}, createdAt: '' },
      {
        id: 'n1',
        parentId: 'root',
        kind: 'tool',
        toolId: 'ws',
        title: 'Workspace',
        params: { target: '{{inputs.ticket}}' },
        createdAt: '',
      },
      {
        id: 'n2',
        parentId: 'n1',
        kind: 'tool',
        toolId: 'agent',
        title: 'Agent',
        params: { prompt: '', repoDir: '' },
        createdAt: '',
      },
      {
        id: 'n3',
        parentId: 'n2',
        kind: 'tool',
        toolId: 'deploy',
        title: 'Deploy',
        params: { issueKey: '' },
        createdAt: '',
      },
    ],
  };

  const result = mod.analyzeWorkflowRequiredInputs(doc, SAMPLE_TOOLS);
  assert.equal(result.inputs.length, 1);
  assert.equal(result.inputs[0].field.key, 'ticket');
  assert.equal(result.inputs[0].source, 'declared');
  assert.equal(result.inputs[0].usedByNodes.length, 1);

  // repoDir has upstream context.cwd fallback -> excluded
  // deploy.issueKey is optional -> excluded
  // agent.prompt is required & empty with no upstream fallback -> included
  assert.equal(result.missingNodeParams.length, 1);
  assert.equal(result.missingNodeParams[0].nodeId, 'n2');
  assert.equal(result.missingNodeParams[0].field.key, 'prompt');
  assert.equal(result.totalCount, 2);

  const blueprintItems = mod.buildRootDisplayParams(doc, SAMPLE_TOOLS, result, null);
  assert.deepEqual(
    blueprintItems.map((i) => [i.label, i.required, i.kind]),
    [
      ['工单号', true, 'declared'],
      ['开发指令', true, 'missing'],
    ]
  );

  const run = {
    version: 1,
    id: 'run_1',
    workflowId: 'wf_1',
    name: 'OM-123',
    status: 'running',
    inputs: { ticket: 'OM-123' },
    paramOverridesByNode: { n2: { prompt: '修复登录态' } },
    createdAt: '',
    updatedAt: '',
    startedAt: '',
    states: {},
  };
  const runItems = mod.buildRootDisplayParams(doc, SAMPLE_TOOLS, result, run);
  assert.deepEqual(
    runItems.map((i) => [i.label, i.value, i.kind]),
    [
      ['工单号', 'OM-123', 'declared'],
      ['开发指令', '修复登录态', 'override'],
    ]
  );
});

test('analyzeWorkflowRequiredInputs infers undeclared {{inputs.*}} references from node params', async () => {
  const mod = await loadWorkflowInputsModule();
  const doc = {
    version: 1,
    id: 'wf_2',
    name: 'Inferred Inputs',
    updatedAt: '',
    inputs: [],
    nodes: [
      { id: 'root', parentId: null, kind: 'root', title: 'Inferred Inputs', params: {}, createdAt: '' },
      {
        id: 'n1',
        parentId: 'root',
        kind: 'tool',
        toolId: 'ws',
        title: 'Workspace',
        params: { target: '{{inputs.issueId}}' },
        createdAt: '',
      },
    ],
  };

  const result = mod.analyzeWorkflowRequiredInputs(doc, SAMPLE_TOOLS);
  assert.equal(result.inputs.length, 1);
  assert.equal(result.inputs[0].source, 'inferred');
  assert.equal(result.inputs[0].field.key, 'issueId');
  assert.equal(result.inputs[0].field.label, '工单号');
  assert.equal(result.missingNodeParams.length, 0);
});
