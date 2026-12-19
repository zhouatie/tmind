import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { planStandaloneToolRun, resolveToolReference } from '../dist/index.js';

function makeInstalledTool(manifest, overrides = {}) {
  return {
    manifest,
    sourcePath: `/tmp/tools/${manifest.id}.json`,
    scope: 'global',
    ...overrides,
  };
}

test('resolveToolReference matches exact id, case-insensitive id, exact name, unique substring, and reports ambiguity', () => {
  const tools = [
    makeInstalledTool({
      id: 'git-commit',
      name: 'Git 自动提交',
      category: '工作区',
      mode: 'oneshot',
      command: 'echo commit',
    }),
    makeInstalledTool({
      id: 'git-push',
      name: 'Git 推送远程',
      category: '工作区',
      mode: 'oneshot',
      command: 'echo push',
    }),
    makeInstalledTool({
      id: 'smoke-testcase',
      name: '冒烟测试用例',
      category: '测试',
      mode: 'oneshot',
      command: 'echo smoke',
    }),
  ];

  assert.equal(resolveToolReference(tools, 'git-commit').tool?.manifest.id, 'git-commit');
  assert.equal(resolveToolReference(tools, 'GIT-PUSH').tool?.manifest.id, 'git-push');
  assert.equal(resolveToolReference(tools, '冒烟测试用例').tool?.manifest.id, 'smoke-testcase');
  assert.equal(resolveToolReference(tools, '冒烟').tool?.manifest.id, 'smoke-testcase');

  const amb = resolveToolReference(tools, 'git');
  assert.equal(amb.tool, undefined);
  assert.equal(amb.ambiguous?.length, 2);

  assert.equal(resolveToolReference(tools, 'unknown-tool').notFound, true);
});

test('planStandaloneToolRun evaluates defaults, type coercion, visibleWhen, cwd fallback, confirmation, and non-runnable modes', () => {
  const conditionalTool = makeInstalledTool(
    {
      id: 'deploy-cli',
      name: 'Deploy CLI',
      category: '发布',
      mode: 'oneshot',
      supervisorInvocation: 'confirm',
      params: [
        {
          key: 'mode',
          label: '模式',
          type: 'select',
          default: 'auto',
          options: [
            { label: '自动', value: 'auto' },
            { label: '手动', value: 'manual' },
          ],
        },
        {
          key: 'tag',
          label: '发布标签',
          type: 'text',
          required: true,
          visibleWhen: { field: 'mode', equals: 'manual' },
        },
        {
          key: 'repoDir',
          label: '仓库目录',
          type: 'directory',
          required: true,
        },
        {
          key: 'dryRun',
          label: '演练模式',
          type: 'boolean',
          default: false,
        },
        {
          key: 'retries',
          label: '重试次数',
          type: 'number',
          default: 1,
        },
      ],
      command: 'echo {{shell:params.repoDir || shell:context.cwd}} {{shell:params.tag}}',
    },
    { available: true }
  );

  // Default mode='auto': tag is hidden, repoDir satisfied by context.cwd fallback -> ready=true
  const planAuto = planStandaloneToolRun(conditionalTool, {
    cwd: '/tmp/my-app',
    params: { dryRun: 'true', retries: '3' },
  });
  assert.equal(planAuto.ready, true);
  assert.equal(planAuto.runnable, true);
  assert.equal(planAuto.requiresConfirmation, true);
  assert.equal(planAuto.cwd, path.resolve('/tmp/my-app'));
  assert.equal(planAuto.resolvedParams.mode, 'auto');
  assert.equal(planAuto.resolvedParams.dryRun, true);
  assert.equal(planAuto.resolvedParams.retries, 3);
  assert.equal(planAuto.missingParams.length, 0);
  assert.equal(planAuto.visibleParams.some((p) => p.key === 'tag'), false);

  // mode='manual' without tag -> tag becomes visible & required -> ready=false
  const planManualMissing = planStandaloneToolRun(conditionalTool, {
    cwd: '/tmp/my-app',
    params: { mode: 'manual' },
  });
  assert.equal(planManualMissing.ready, false);
  assert.deepEqual(
    planManualMissing.missingParams.map((m) => m.key),
    ['tag']
  );

  // mode='manual' with tag -> ready=true
  const planManualReady = planStandaloneToolRun(conditionalTool, {
    cwd: '/tmp/my-app',
    params: { mode: 'manual', tag: 'v1.2.3' },
  });
  assert.equal(planManualReady.ready, true);
  assert.equal(planManualReady.missingParams.length, 0);

  // Unavailable CLI -> ready=false even when params are satisfied
  const unavailableTool = makeInstalledTool(conditionalTool.manifest, { available: false });
  const planUnavailable = planStandaloneToolRun(unavailableTool, { cwd: '/tmp/my-app' });
  assert.equal(planUnavailable.ready, false);
  assert.equal(planUnavailable.tool.available, false);

  // Config-only tool -> runnable=false, ready=false
  const configTool = makeInstalledTool({
    id: 'agent-cli',
    name: 'Agent Config',
    category: 'AI',
    mode: 'config',
    command: '',
    configure: {
      saveCommand: 'echo ok',
      params: [{ key: 'model', label: 'Model', type: 'text' }],
    },
  });
  const planConfig = planStandaloneToolRun(configTool, { cwd: '/tmp/my-app' });
  assert.equal(planConfig.runnable, false);
  assert.equal(planConfig.ready, false);
  assert.ok(planConfig.unrunnableReason);

  // Downstream tool satisfied by inherited baseContext key (e.g. context.treeViewFile)
  const consumerTool = makeInstalledTool(
    {
      id: 'tree-runner',
      name: 'Tree Runner',
      category: '测试',
      mode: 'oneshot',
      params: [
        { key: 'treeFile', label: '用例树', type: 'file', required: true },
      ],
      command: 'echo {{shell:params.treeFile || shell:context.treeViewFile}}',
    },
    { available: true }
  );
  const planWithoutCtx = planStandaloneToolRun(consumerTool, { cwd: '/tmp/my-app' });
  assert.equal(planWithoutCtx.ready, false);
  assert.deepEqual(
    planWithoutCtx.missingParams.map((m) => m.key),
    ['treeFile']
  );

  const planWithCtx = planStandaloneToolRun(consumerTool, {
    baseContext: { cwd: '/tmp/inherited-dir', treeViewFile: '/tmp/a.tree.json' },
  });
  assert.equal(planWithCtx.ready, true);
  assert.equal(planWithCtx.cwd, path.resolve('/tmp/inherited-dir'));
  assert.equal(planWithCtx.baseContext.treeViewFile, '/tmp/a.tree.json');
  assert.equal(planWithCtx.missingParams.length, 0);
});
