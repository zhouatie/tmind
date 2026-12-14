import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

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

const {
  decodeMemoScopeKey,
  encodeMemoScopeKey,
  getCollapsedScopeKey,
  getEffectiveRunNodeParams,
  resolveDisplayedWorkflow,
} = await loadModule('src/run-snapshot.ts');

test('resolveDisplayedWorkflow isolates run snapshot from blueprint edits and handles legacy runs', () => {
  const blueprint = {
    version: 1,
    id: 'wf_1',
    name: 'Blueprint Flow',
    note: 'Blueprint note',
    updatedAt: '2026-01-02T00:00:00.000Z',
    inputs: [{ key: 'env', label: '环境', type: 'text' }],
    nodes: [
      { id: 'root', parentId: null, kind: 'root', title: 'Blueprint Flow', params: {}, createdAt: '' },
      { id: 'n_1', parentId: 'root', kind: 'tool', toolId: 't1', title: 'Blueprint Node', params: { a: 'bp' }, createdAt: '' },
    ],
  };

  const runWithSnapshot = {
    version: 1,
    id: 'run_1',
    workflowId: 'wf_1',
    name: 'Round 1',
    status: 'waiting',
    inputs: { env: 'prod' },
    snapshot: {
      name: 'Blueprint Flow',
      note: 'Run 1 custom note',
      inputs: [{ key: 'env', label: '环境', type: 'text' }],
      nodes: [
        { id: 'root', parentId: null, kind: 'root', title: 'Blueprint Flow', params: {}, createdAt: '' },
        { id: 'n_1', parentId: 'root', kind: 'tool', toolId: 't1', title: 'Run 1 Node', params: { a: 'run1' }, createdAt: '' },
        { id: 'n_extra', parentId: 'n_1', kind: 'tool', toolId: 't2', title: 'Extra', params: {}, createdAt: '' },
      ],
    },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T01:00:00.000Z',
    startedAt: '2026-01-01T00:00:00.000Z',
    states: {},
  };

  // Blueprint mode always returns blueprint
  assert.equal(resolveDisplayedWorkflow(blueprint, null, runWithSnapshot), blueprint);

  // Run mode returns run's snapshot document
  const displayedRun = resolveDisplayedWorkflow(blueprint, 'run_1', runWithSnapshot);
  assert.equal(displayedRun.id, 'wf_1');
  assert.equal(displayedRun.note, 'Run 1 custom note');
  assert.equal(displayedRun.nodes.length, 3);
  assert.equal(displayedRun.nodes.find((n) => n.id === 'n_1')?.params.a, 'run1');

  // Legacy run without snapshot falls back to blueprint
  const legacyRun = { ...runWithSnapshot, id: 'run_legacy', snapshot: undefined };
  assert.equal(resolveDisplayedWorkflow(blueprint, 'run_legacy', legacyRun), blueprint);

  // Mismatched loading run falls back to blueprint until detail loads
  assert.equal(resolveDisplayedWorkflow(blueprint, 'run_2', runWithSnapshot), blueprint);
});

test('getEffectiveRunNodeParams merges run paramOverridesByNode only in run mode', () => {
  const node = { id: 'n_1', params: { a: 'base', b: 'keep' } };
  const run = {
    id: 'run_1',
    paramOverridesByNode: {
      n_1: { a: 'override', c: 'added' },
    },
  };

  assert.deepEqual(getEffectiveRunNodeParams(node, null, run), { a: 'base', b: 'keep' });
  assert.deepEqual(getEffectiveRunNodeParams(node, 'run_1', run), {
    a: 'override',
    b: 'keep',
    c: 'added',
  });
  assert.deepEqual(getEffectiveRunNodeParams(node, 'run_other', run), { a: 'base', b: 'keep' });
});

test('collapsed scope keys and memo scope keys separate blueprint from runs cleanly', () => {
  assert.equal(getCollapsedScopeKey('wf_1', null), 'wf_1');
  assert.equal(getCollapsedScopeKey('wf_1', 'run_1'), 'wf_1:run_1');

  const bpMemoKey = encodeMemoScopeKey('wf_1', null);
  assert.deepEqual(decodeMemoScopeKey(bpMemoKey), { workflowId: 'wf_1', runId: null });

  const runMemoKey = encodeMemoScopeKey('wf_1', 'run_1');
  assert.notEqual(runMemoKey, bpMemoKey);
  assert.deepEqual(decodeMemoScopeKey(runMemoKey), { workflowId: 'wf_1', runId: 'run_1' });
});
