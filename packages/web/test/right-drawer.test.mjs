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

async function loadRightDrawerModule() {
  const res = await build({
    entryPoints: [path.join(webDir, 'src/right-drawer.ts')],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'neutral',
  });
  const code = res.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

function makeWorkflow() {
  return {
    id: 'wf_1',
    name: 'Demo',
    createdAt: '2026-12-17T10:00:00.000Z',
    updatedAt: '2026-12-17T10:00:00.000Z',
    nodes: [
      { id: 'root', parentId: null, kind: 'root', title: 'Demo' },
      { id: 'n1', parentId: 'root', kind: 'tool', title: 'Build', toolId: 'shell' },
      { id: 'n2', parentId: 'n1', kind: 'tool', title: 'Test', toolId: 'shell' },
      { id: 'n3', parentId: 'n2', kind: 'tool', title: 'Deploy', toolId: 'shell' },
    ],
  };
}

test('resolveNodeLogTabTarget preserves existing tool node selection or standalone tool run', async () => {
  const mod = await loadRightDrawerModule();
  const wf = makeWorkflow();

  assert.equal(
    mod.resolveNodeLogTabTarget({
      workflow: wf,
      hasActiveToolRun: true,
      selectedNode: null,
      states: {},
      activeSupervisorSession: null,
      activeSupervisorEvents: [],
    }),
    null
  );

  assert.equal(
    mod.resolveNodeLogTabTarget({
      workflow: wf,
      hasActiveToolRun: false,
      selectedNode: wf.nodes[1],
      states: {},
      activeSupervisorSession: null,
      activeSupervisorEvents: [],
    }),
    null
  );
});

test('resolveNodeLogTabTarget prioritizes supervisor activeNodeId, recent event node, anchor, then runtime status', async () => {
  const mod = await loadRightDrawerModule();
  const wf = makeWorkflow();

  // 1. Active node on supervisor
  assert.equal(
    mod.resolveNodeLogTabTarget({
      workflow: wf,
      hasActiveToolRun: false,
      selectedNode: null,
      states: { n1: { nodeId: 'n1', status: 'running', output: '' } },
      activeSupervisorSession: { id: 'sup_1', activeNodeId: 'n2', anchorNodeId: 'n3' },
      activeSupervisorEvents: [{ id: 'e1', nodeId: 'n1' }],
    }),
    'n2'
  );

  // 2. Most recent supervisor event nodeId
  assert.equal(
    mod.resolveNodeLogTabTarget({
      workflow: wf,
      hasActiveToolRun: false,
      selectedNode: wf.nodes[0], // root selected
      states: { n1: { nodeId: 'n1', status: 'running', output: '' } },
      activeSupervisorSession: { id: 'sup_1', anchorNodeId: 'n1' },
      activeSupervisorEvents: [
        { id: 'e1', nodeId: 'n1' },
        { id: 'e2', nodeId: 'n3' },
      ],
    }),
    'n3'
  );

  // 3. Running / waiting / failed node from runtime states
  assert.equal(
    mod.resolveNodeLogTabTarget({
      workflow: wf,
      hasActiveToolRun: false,
      selectedNode: null,
      states: {
        n1: { nodeId: 'n1', status: 'success', output: '', endedAt: '2026-12-17T10:01:00.000Z' },
        n2: { nodeId: 'n2', status: 'failed', output: '', endedAt: '2026-12-17T10:02:00.000Z' },
      },
      activeSupervisorSession: null,
      activeSupervisorEvents: [],
    }),
    'n2'
  );

  // 4. Latest executed tool node when all succeeded
  assert.equal(
    mod.resolveNodeLogTabTarget({
      workflow: wf,
      hasActiveToolRun: false,
      selectedNode: null,
      states: {
        n1: { nodeId: 'n1', status: 'success', output: '', endedAt: '2026-12-17T10:01:00.000Z' },
        n3: { nodeId: 'n3', status: 'success', output: '', endedAt: '2026-12-17T10:05:00.000Z' },
      },
      activeSupervisorSession: null,
      activeSupervisorEvents: [],
    }),
    'n3'
  );

  // 5. First tool node when none executed
  assert.equal(
    mod.resolveNodeLogTabTarget({
      workflow: wf,
      hasActiveToolRun: false,
      selectedNode: null,
      states: {},
      activeSupervisorSession: null,
      activeSupervisorEvents: [],
    }),
    'n1'
  );
});

test('getSupervisorTabDot prioritizes approval/escalated over live, paused, and completed', async () => {
  const mod = await loadRightDrawerModule();

  assert.equal(mod.getSupervisorTabDot([], []), null);

  assert.equal(
    mod.getSupervisorTabDot(
      [
        { id: 's1', status: 'watching' },
        { id: 's2', status: 'escalated' },
      ],
      ['s1']
    ),
    'failed'
  );

  assert.equal(
    mod.getSupervisorTabDot(
      [
        { id: 's1', status: 'watching', pendingToolApproval: { id: 'a1' } },
      ],
      ['s1']
    ),
    'failed'
  );

  assert.equal(
    mod.getSupervisorTabDot([{ id: 's1', status: 'watching' }], ['s1']),
    'running'
  );

  assert.equal(
    mod.getSupervisorTabDot([{ id: 's1', status: 'paused' }], []),
    'waiting'
  );

  assert.equal(
    mod.getSupervisorTabDot([{ id: 's1', status: 'completed' }], []),
    'success'
  );
});

test('formatDurationText formats seconds, minutes, and hours cleanly', async () => {
  const mod = await loadRightDrawerModule();
  const start = '2026-12-17T10:00:00.000Z';

  assert.equal(mod.formatDurationText(start, '2026-12-17T10:00:42.000Z'), '42s');
  assert.equal(mod.formatDurationText(start, '2026-12-17T10:03:05.000Z'), '3m05s');
  assert.equal(mod.formatDurationText(start, '2026-12-17T11:08:10.000Z'), '1h08m');
  assert.equal(mod.formatDurationText(undefined, undefined), '');
});

test('isSupervisorBudgetExhausted checks interventions and per-node retries accurately', async () => {
  const mod = await loadRightDrawerModule();

  assert.equal(mod.isSupervisorBudgetExhausted(null), false);
  assert.equal(
    mod.isSupervisorBudgetExhausted({
      interventions: 3,
      maxInterventions: 10,
      nodeRetries: {},
      config: { maxNodeRetries: 3 },
    }),
    false
  );
  assert.equal(
    mod.isSupervisorBudgetExhausted({
      interventions: 10,
      maxInterventions: 10,
      nodeRetries: {},
      config: { maxNodeRetries: 3 },
    }),
    true
  );
  assert.equal(
    mod.isSupervisorBudgetExhausted({
      interventions: 2,
      maxInterventions: 10,
      nodeRetries: { n1: 3 },
      config: { maxNodeRetries: 3 },
    }),
    true
  );
});
