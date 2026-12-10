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

test('buildRootDisplayParams and computeParamHighlightState resolve bidirectional parameter dependencies', async () => {
  const mod = await loadWorkflowInputsModule();
  const doc = {
    version: 1,
    id: 'wf_3',
    name: '依赖高亮测试',
    updatedAt: '',
    inputs: [
      { key: 'ticket', label: '工单号', type: 'text', required: true },
      { key: 'unused', label: '冗余参数', type: 'text', required: false },
    ],
    nodes: [
      { id: 'root', parentId: null, kind: 'root', title: '依赖高亮测试', params: {}, createdAt: '' },
      {
        id: 'n1',
        parentId: 'root',
        kind: 'tool',
        toolId: 'ws',
        title: 'Workspace',
        params: { target: '{{inputs.ticket}}', platform: '{{inputs.ticket}}' },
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
        params: { issueKey: '{{inputs.ticket}}' },
        createdAt: '',
      },
    ],
  };

  const required = mod.analyzeWorkflowRequiredInputs(doc, SAMPLE_TOOLS);
  const rootParams = mod.buildRootDisplayParams(doc, SAMPLE_TOOLS, required, null);

  // ticket is referenced twice in n1 and once in n3 -> deduplicated to [n1, n3]
  const ticketParam = rootParams.find((p) => p.id === 'input:ticket');
  assert.ok(ticketParam);
  assert.deepEqual(ticketParam.consumerNodeIds, ['n1', 'n3']);
  assert.equal(mod.formatConsumerSummary(ticketParam.consumers), 'Workspace 等 2 个节点');

  const unusedParam = rootParams.find((p) => p.id === 'input:unused');
  assert.ok(unusedParam);
  assert.deepEqual(unusedParam.consumerNodeIds, []);
  assert.equal(mod.formatConsumerSummary(unusedParam.consumers), undefined);

  const promptParam = rootParams.find((p) => p.id === 'missing:n2:prompt');
  assert.ok(promptParam);
  assert.deepEqual(promptParam.consumerNodeIds, ['n2']);
  assert.equal(mod.formatConsumerSummary(promptParam.consumers), 'Agent');

  // Param -> Nodes: missing:n2:prompt highlights n2 as target, root->n1->n2 as path
  const promptHighlight = mod.computeParamHighlightState(doc, rootParams, 'missing:n2:prompt', null);
  assert.equal(promptHighlight.mode, 'param');
  assert.deepEqual(Array.from(promptHighlight.targetNodeIds), ['n2']);
  assert.deepEqual(Array.from(promptHighlight.pathNodeIds).sort(), ['n1', 'n2', 'root']);
  assert.deepEqual(Array.from(promptHighlight.highlightedEdgeIds).sort(), ['n1->n2', 'root->n1']);

  // Param -> Nodes: unused param highlights no targets or edges
  const unusedHighlight = mod.computeParamHighlightState(doc, rootParams, 'input:unused', null);
  assert.equal(unusedHighlight.mode, 'param');
  assert.equal(unusedHighlight.targetNodeIds.size, 0);
  assert.equal(unusedHighlight.highlightedEdgeIds.size, 0);

  // Node -> Params (reverse): hovering n3 highlights input:ticket
  const reverseN3 = mod.computeParamHighlightState(doc, rootParams, null, 'n3');
  assert.equal(reverseN3.mode, 'node');
  assert.deepEqual(Array.from(reverseN3.highlightedParamIds), ['input:ticket']);

  // Node -> Params (reverse): hovering n2 highlights missing:n2:prompt
  const reverseN2 = mod.computeParamHighlightState(doc, rootParams, null, 'n2');
  assert.equal(reverseN2.mode, 'node');
  assert.deepEqual(Array.from(reverseN2.highlightedParamIds), ['missing:n2:prompt']);

  // Precedence: activeParamId takes priority over activeNodeId
  const precedence = mod.computeParamHighlightState(doc, rootParams, 'input:ticket', 'n2');
  assert.equal(precedence.mode, 'param');
  assert.deepEqual(Array.from(precedence.highlightedParamIds), ['input:ticket']);
  assert.deepEqual(Array.from(precedence.targetNodeIds).sort(), ['n1', 'n3']);
});

test('hasAncestorInputTemplate detects ancestors using {{inputs.*}} without affecting sibling branches', async () => {
  const mod = await loadWorkflowInputsModule();
  const nodes = [
    { id: 'root', parentId: null, params: {} },
    { id: 'proj', parentId: 'root', params: { path: '/repo' } },
    { id: 'wt', parentId: 'proj', params: { branch: '{{inputs.branch}}' } },
    { id: 'commit', parentId: 'wt', params: { message: '' } },
    { id: 'push', parentId: 'commit', params: { remote: '' } },
    { id: 'sibling', parentId: 'root', params: { path: '/other' } },
  ];

  assert.equal(mod.hasAncestorInputTemplate(nodes, 'proj', true), false);
  assert.equal(mod.hasAncestorInputTemplate(nodes, 'wt', true), true);
  assert.equal(mod.hasAncestorInputTemplate(nodes, 'wt', false), false);
  assert.equal(mod.hasAncestorInputTemplate(nodes, 'commit', true), true);
  assert.equal(mod.hasAncestorInputTemplate(nodes, 'push', true), true);
  assert.equal(mod.hasAncestorInputTemplate(nodes, 'sibling', true), false);
});
