import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createEmptyWorkflow,
  planWorkflowRun,
  resolveWorkflowReference,
} from '../dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const projectDirManifest = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'plugins/project-dir.json'), 'utf-8')
);

test('resolveWorkflowReference matches exact id, exact name, unique substring, and reports ambiguity', () => {
  const wf1 = { ...createEmptyWorkflow('冒烟验证流'), id: 'wf_smoke' };
  const wf2 = { ...createEmptyWorkflow('发布验证流'), id: 'wf_release' };
  const wf3 = { ...createEmptyWorkflow('Build Pipeline'), id: 'wf_build' };
  const list = [wf1, wf2, wf3];

  assert.equal(resolveWorkflowReference(list, 'wf_smoke').workflow?.id, 'wf_smoke');
  assert.equal(resolveWorkflowReference(list, '冒烟验证流').workflow?.id, 'wf_smoke');
  assert.equal(resolveWorkflowReference(list, 'build pipeline').workflow?.id, 'wf_build');
  assert.equal(resolveWorkflowReference(list, '冒烟').workflow?.id, 'wf_smoke');

  const amb = resolveWorkflowReference(list, '验证流');
  assert.equal(amb.workflow, undefined);
  assert.equal(amb.ambiguous?.length, 2);

  assert.equal(resolveWorkflowReference(list, 'non-existent').notFound, true);
});

test('planWorkflowRun injects cwd into baseContext, directory inputs, and root workspace node without mutating blueprint', () => {
  const printPwdManifest = {
    id: 'print-pwd',
    name: 'Print PWD',
    category: '开发',
    mode: 'oneshot',
    params: [{ key: 'env', label: '环境', type: 'text', required: true }],
    command: 'echo {{params.env}} && pwd',
  };
  const toolsById = new Map([
    ['project-dir', projectDirManifest],
    ['print-pwd', printPwdManifest],
  ]);

  const doc = createEmptyWorkflow('Deploy Flow');
  doc.inputs = [
    { key: 'repoDir', label: '仓库目录', type: 'directory', required: true },
    { key: 'env', label: '目标环境', type: 'text', required: true },
  ];
  doc.nodes.push(
    {
      id: 'n_dir',
      parentId: 'root',
      kind: 'tool',
      toolId: 'project-dir',
      title: 'Old Repo',
      params: { path: '/old/hardcoded/repo' },
      createdAt: new Date().toISOString(),
    },
    {
      id: 'n_run',
      parentId: 'n_dir',
      kind: 'tool',
      toolId: 'print-pwd',
      title: 'Run',
      params: { env: '{{inputs.env}}' },
      createdAt: new Date().toISOString(),
    }
  );

  // Missing required non-directory input -> ready=false, but cwd bindings already prepared
  const planMissing = planWorkflowRun(doc, toolsById, {
    cwd: '/tmp/current-project',
  });
  assert.equal(planMissing.ready, false);
  assert.equal(planMissing.baseContext.cwd, path.resolve('/tmp/current-project'));
  assert.equal(planMissing.inputs.repoDir, path.resolve('/tmp/current-project'));
  assert.equal(planMissing.paramOverridesByNode.n_dir.path, path.resolve('/tmp/current-project'));
  assert.equal(planMissing.missingInputs.length, 1);
  assert.equal(planMissing.missingInputs[0].key, 'env');
  assert.equal(planMissing.missingNodeParams.length, 0);
  // Original blueprint untouched
  assert.equal(doc.nodes.find((n) => n.id === 'n_dir')?.params.path, '/old/hardcoded/repo');

  // Providing missing input -> ready=true
  const planReady = planWorkflowRun(doc, toolsById, {
    cwd: '/tmp/current-project',
    inputs: { env: 'staging' },
  });
  assert.equal(planReady.ready, true);
  assert.equal(planReady.inputs.env, 'staging');
  assert.equal(planReady.inputs.repoDir, path.resolve('/tmp/current-project'));
  assert.equal(planReady.autoAppliedCwdBindings.length, 2);

  // base-only mode does not override static node params or directory inputs
  const planBaseOnly = planWorkflowRun(doc, toolsById, {
    cwd: '/tmp/current-project',
    cwdMode: 'base-only',
    inputs: { env: 'staging', repoDir: '/explicit/dir' },
  });
  assert.equal(planBaseOnly.ready, true);
  assert.equal(planBaseOnly.baseContext.cwd, path.resolve('/tmp/current-project'));
  assert.equal(planBaseOnly.inputs.repoDir, '/explicit/dir');
  assert.equal(planBaseOnly.paramOverridesByNode.n_dir, undefined);
});
