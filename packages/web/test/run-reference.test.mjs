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

async function loadRunReferenceModule() {
  const res = await build({
    entryPoints: [path.join(webDir, 'src/run-reference.ts')],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'neutral',
  });
  const code = res.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

test('formatWorkflowRunReference formats workflow and run names with IDs', async () => {
  const mod = await loadRunReferenceModule();

  assert.equal(
    mod.formatWorkflowRunReference({
      workflowId: 'wf_demo123',
      workflowName: 'iOS 冒烟测试',
      runId: 'run_abc456',
      runName: '第 3 轮 · main',
    }),
    'workflow: iOS 冒烟测试 (wf_demo123)\nrun: 第 3 轮 · main (run_abc456)'
  );
});

test('formatWorkflowRunReference omits run line in blueprint view or falls back when names are missing', async () => {
  const mod = await loadRunReferenceModule();

  assert.equal(
    mod.formatWorkflowRunReference({
      workflowId: 'wf_demo123',
      workflowName: '发布流水线',
      runId: null,
      runName: null,
    }),
    'workflow: 发布流水线 (wf_demo123)'
  );

  assert.equal(
    mod.formatWorkflowRunReference({
      workflowId: 'wf_demo123',
      workflowName: '  ',
      runId: 'run_only_id',
      runName: '',
    }),
    'workflow: wf_demo123\nrun: run_only_id'
  );

  assert.equal(mod.formatWorkflowRunReference({}), '');
});

test('formatGlobalRunItemReference handles blueprint, workflow run, and standalone tool items', async () => {
  const mod = await loadRunReferenceModule();

  assert.equal(
    mod.formatGlobalRunItemReference({
      id: '__blueprint__:wf_1',
      workflowId: 'wf_1',
      workflowName: 'Android 构建',
      name: '编排',
      isBlueprint: true,
    }),
    'workflow: Android 构建 (wf_1)'
  );

  assert.equal(
    mod.formatGlobalRunItemReference({
      id: 'run_9',
      workflowId: 'wf_1',
      workflowName: 'Android 构建',
      name: 'PR #42',
    }),
    'workflow: Android 构建 (wf_1)\nrun: PR #42 (run_9)'
  );

  assert.equal(
    mod.formatGlobalRunItemReference({
      id: 'tr_88',
      workflowId: '__standalone_tools__',
      workflowName: '单独运行',
      name: 'codex · fix bug',
      isStandaloneTool: true,
      toolId: 'codex-cli',
      toolName: 'Codex CLI',
    }),
    'tool: Codex CLI (codex-cli)\nrun: codex · fix bug (tr_88)'
  );
});
