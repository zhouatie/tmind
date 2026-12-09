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

const SAMPLE_FIELDS = [
  {
    key: 'aiProvider',
    label: '冲突处理',
    type: 'select',
    default: 't3',
    options: [
      { label: 'T3 Code 自动解决', value: 't3' },
      { label: '直接失败并回滚', value: 'none' },
      { label: '自定义命令', value: 'custom' },
    ],
  },
  {
    key: 'aiCmd',
    label: '自定义命令',
    type: 'text',
    required: true,
    visibleWhen: { field: 'aiProvider', equals: 'custom' },
  },
  {
    key: 'aiPrompt',
    label: '冲突解决补充说明',
    type: 'textarea',
    advanced: true,
    visibleWhen: { field: 'aiProvider', notEquals: 'none' },
  },
  {
    key: 'push',
    label: '合并后推送',
    type: 'boolean',
    default: false,
    advanced: true,
  },
];

test('isParamFieldVisible evaluates equals, notEquals, in, notIn, and array conditions', async () => {
  const mod = await loadModule('src/param-visibility.ts');

  assert.equal(mod.isParamFieldVisible(SAMPLE_FIELDS[1], { aiProvider: 't3' }, SAMPLE_FIELDS), false);
  assert.equal(mod.isParamFieldVisible(SAMPLE_FIELDS[1], { aiProvider: 'custom' }, SAMPLE_FIELDS), true);

  assert.equal(mod.isParamFieldVisible(SAMPLE_FIELDS[2], { aiProvider: 't3' }, SAMPLE_FIELDS), true);
  assert.equal(mod.isParamFieldVisible(SAMPLE_FIELDS[2], { aiProvider: 'none' }, SAMPLE_FIELDS), false);
  // Uses default value when field is missing in values map
  assert.equal(mod.isParamFieldVisible(SAMPLE_FIELDS[2], {}, SAMPLE_FIELDS), true);

  const multiRuleField = {
    key: 'extra',
    label: 'Extra',
    type: 'text',
    visibleWhen: [
      { field: 'aiProvider', in: ['t3', 'custom'] },
      { field: 'push', equals: true },
    ],
  };
  assert.equal(mod.isParamFieldVisible(multiRuleField, { aiProvider: 't3', push: false }, SAMPLE_FIELDS), false);
  assert.equal(mod.isParamFieldVisible(multiRuleField, { aiProvider: 't3', push: true }, SAMPLE_FIELDS), true);

  const notInField = {
    key: 'notInTest',
    label: 'NotIn',
    type: 'text',
    visibleWhen: { field: 'aiProvider', notIn: ['none', 'custom'] },
  };
  assert.equal(mod.isParamFieldVisible(notInField, { aiProvider: 't3' }, SAMPLE_FIELDS), true);
  assert.equal(mod.isParamFieldVisible(notInField, { aiProvider: 'custom' }, SAMPLE_FIELDS), false);
});

test('buildInitialParamValues falls back to default for deprecated select options', async () => {
  const mod = await loadModule('src/param-visibility.ts');

  const initial = mod.buildInitialParamValues(SAMPLE_FIELDS, {
    aiProvider: 'claude',
    push: true,
  });
  assert.equal(initial.aiProvider, 't3');
  assert.equal(initial.push, true);
  assert.equal(initial.aiCmd, '');
});

test('collectVisibleParamValues clears hidden fields and isParamFieldModified detects edits', async () => {
  const mod = await loadModule('src/param-visibility.ts');

  const collected = mod.collectVisibleParamValues(SAMPLE_FIELDS, {
    aiProvider: 'none',
    aiCmd: 'my-cmd',
    aiPrompt: 'prefer feature',
    push: true,
  });
  assert.equal(collected.aiProvider, 'none');
  assert.equal(collected.aiCmd, '');
  assert.equal(collected.aiPrompt, '');
  assert.equal(collected.push, true);

  assert.equal(mod.isParamFieldModified(SAMPLE_FIELDS[3], false), false);
  assert.equal(mod.isParamFieldModified(SAMPLE_FIELDS[3], true), true);
  assert.equal(mod.isParamFieldModified(SAMPLE_FIELDS[2], '  '), false);
  assert.equal(mod.isParamFieldModified(SAMPLE_FIELDS[2], 'keep theirs'), true);
});

test('analyzeWorkflowRequiredInputs skips hidden required fields', async () => {
  const mod = await loadModule('src/workflow-inputs.ts');

  const tools = new Map([
    [
      'git-merge',
      {
        id: 'git-merge',
        name: 'Git 合并主干',
        category: '工作区',
        mode: 'oneshot',
        params: SAMPLE_FIELDS,
        command: 'git-merge-cli --ai {{shell:params.aiProvider}}',
      },
    ],
  ]);

  const docDefault = {
    version: 1,
    id: 'wf_merge',
    name: 'Merge',
    updatedAt: '',
    nodes: [
      { id: 'root', parentId: null, kind: 'root', title: 'Merge', params: {}, createdAt: '' },
      {
        id: 'n1',
        parentId: 'root',
        kind: 'tool',
        toolId: 'git-merge',
        title: 'Git 合并主干',
        params: { aiProvider: 't3', aiCmd: '' },
        createdAt: '',
      },
    ],
  };

  const resDefault = mod.analyzeWorkflowRequiredInputs(docDefault, tools);
  assert.equal(resDefault.missingNodeParams.length, 0);

  const docCustom = {
    ...docDefault,
    nodes: [
      docDefault.nodes[0],
      {
        ...docDefault.nodes[1],
        params: { aiProvider: 'custom', aiCmd: '' },
      },
    ],
  };

  const resCustom = mod.analyzeWorkflowRequiredInputs(docCustom, tools);
  assert.equal(resCustom.missingNodeParams.length, 1);
  assert.equal(resCustom.missingNodeParams[0].field.key, 'aiCmd');
});

test('buildInitialParamValues preserves custom values on dynamic optionsCommand selects and mergeSelectOptions appends missing value', async () => {
  const mod = await loadModule('src/param-visibility.ts');

  const dynamicFields = [
    {
      key: 'aiProfile',
      label: '模型档位',
      type: 'select',
      default: '',
      options: [{ label: '默认', value: '' }],
      optionsCommand: 'agent-cli profiles --format options',
    },
  ];

  const initial = mod.buildInitialParamValues(dynamicFields, { aiProfile: 'custom-tier' });
  assert.equal(initial.aiProfile, 'custom-tier');

  const merged = mod.mergeSelectOptions(
    dynamicFields[0].options,
    [
      { label: '默认', value: '' },
      { label: '强推理', value: 'coding' },
    ],
    'custom-tier'
  );
  assert.deepEqual(merged, [
    { label: '默认', value: '' },
    { label: '强推理', value: 'coding' },
    { label: 'custom-tier', value: 'custom-tier' },
  ]);
});
