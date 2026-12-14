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

async function loadRunsSidebarModule() {
  const res = await build({
    entryPoints: [path.join(webDir, 'src/runs-sidebar.ts')],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'neutral',
  });
  const code = res.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

function makeItem(overrides) {
  return {
    id: 'run_1',
    workflowId: 'wf_1',
    workflowName: 'Release Flow',
    name: '#1',
    status: 'running',
    createdAt: '2026-12-08T10:00:00.000Z',
    updatedAt: '2026-12-08T10:01:00.000Z',
    startedAt: '2026-12-08T10:00:00.000Z',
    ...overrides,
  };
}

test('summarizeGlobalRuns distinguishes live active, unarchived, and archived runs', async () => {
  const mod = await loadRunsSidebarModule();

  const items = [
    makeItem({ id: 'r1', status: 'running' }),
    makeItem({ id: 'r2', status: 'waiting' }),
    makeItem({ id: 'r3', status: 'ready' }),
    makeItem({ id: '__blueprint__', isBlueprint: true, status: 'running' }),
    makeItem({ id: 'r4', status: 'success' }),
    makeItem({ id: 'r5', status: 'failed' }),
    makeItem({ id: 'r6', status: 'stopped', archivedAt: '2026-12-08T10:10:00.000Z' }),
    makeItem({ id: 'r7', status: 'success', archivedAt: '2026-12-08T10:12:00.000Z' }),
  ];

  const summary = mod.summarizeGlobalRuns(items);
  assert.equal(summary.runningCount, 2);
  assert.equal(summary.waitingCount, 1);
  assert.equal(summary.readyCount, 1);
  assert.equal(summary.activeCount, 4);
  assert.equal(summary.unarchivedCount, 6);
  assert.equal(summary.archivedCount, 2);
  assert.equal(summary.finishedCount, 2);
  assert.equal(summary.totalCount, 8);

  assert.equal(
    mod.getGlobalRunsTooltip(summary, '⌘B'),
    '2 运行中 · 1 待继续 · 1 就绪 (⌘B)'
  );
  assert.equal(
    mod.getGlobalRunsTooltip(mod.summarizeGlobalRuns([]), '⌘B'),
    '执行列表 (⌘B)'
  );
});

test('groupActiveRunsByWorkflow keeps all unarchived runs (including failed/success/stopped) and separates archived runs', async () => {
  const mod = await loadRunsSidebarModule();

  const items = [
    makeItem({
      id: 'r_ready',
      workflowId: 'wf_service',
      workflowName: 'Dev Server',
      status: 'ready',
      updatedAt: '2026-12-08T10:10:00.000Z',
    }),
    makeItem({
      id: 'r_wait',
      workflowId: 'wf_deploy',
      workflowName: 'Deploy',
      status: 'waiting',
      updatedAt: '2026-12-08T10:05:00.000Z',
    }),
    makeItem({
      id: 'r_run',
      workflowId: 'wf_deploy',
      workflowName: 'Deploy',
      status: 'running',
      updatedAt: '2026-12-08T10:04:00.000Z',
    }),
    makeItem({
      id: 'r_failed_unarchived',
      workflowId: 'wf_deploy',
      workflowName: 'Deploy',
      status: 'failed',
      updatedAt: '2026-12-08T10:25:00.000Z',
    }),
    makeItem({
      id: 'r_done_unarchived',
      workflowId: 'wf_deploy',
      workflowName: 'Deploy',
      status: 'success',
      updatedAt: '2026-12-08T10:20:00.000Z',
    }),
    makeItem({
      id: 'r_archived',
      workflowId: 'wf_deploy',
      workflowName: 'Deploy',
      status: 'success',
      updatedAt: '2026-12-08T10:30:00.000Z',
      archivedAt: '2026-12-08T10:31:00.000Z',
    }),
  ];

  const groups = mod.groupActiveRunsByWorkflow(items);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].workflowId, 'wf_deploy');
  assert.deepEqual(
    groups[0].runs.map((r) => r.id),
    ['r_run', 'r_wait', 'r_failed_unarchived', 'r_done_unarchived']
  );
  assert.equal(groups[1].workflowId, 'wf_service');
  assert.deepEqual(
    groups[1].runs.map((r) => r.id),
    ['r_ready']
  );

  const archived = mod.getArchivedRuns(items);
  assert.deepEqual(
    archived.map((r) => r.id),
    ['r_archived']
  );
});

test('upsert, remove, workflow delete, and rename keep global run items consistent', async () => {
  const mod = await loadRunsSidebarModule();

  let items = [
    makeItem({ id: 'r1', workflowId: 'wf_1', workflowName: 'Alpha', status: 'running' }),
    makeItem({ id: 'r2', workflowId: 'wf_2', workflowName: 'Beta', status: 'waiting' }),
  ];

  items = mod.upsertGlobalRun(items, 'wf_1', 'Alpha', {
    id: 'r1',
    workflowId: 'wf_1',
    name: '#1',
    status: 'success',
    inputs: {},
    createdAt: '2026-12-08T10:00:00.000Z',
    updatedAt: '2026-12-08T10:05:00.000Z',
    startedAt: '2026-12-08T10:00:00.000Z',
    endedAt: '2026-12-08T10:05:00.000Z',
  });
  assert.equal(items.length, 2);
  assert.equal(items.find((i) => i.id === 'r1')?.status, 'success');

  items = mod.renameWorkflowInGlobalRuns(items, 'wf_1', 'Alpha Renamed');
  assert.equal(items.find((i) => i.id === 'r1')?.workflowName, 'Alpha Renamed');

  items = mod.removeGlobalRun(items, 'wf_1', 'r1');
  assert.equal(items.length, 1);

  items = mod.removeWorkflowGlobalRuns(items, 'wf_2');
  assert.equal(items.length, 0);
});

test('formatRelativeTime produces concise Chinese relative labels', async () => {
  const mod = await loadRunsSidebarModule();
  const now = Date.parse('2026-12-08T12:00:00.000Z');

  assert.equal(mod.formatRelativeTime('2026-12-08T11:59:30.000Z', now), '刚刚');
  assert.equal(mod.formatRelativeTime('2026-12-08T11:45:00.000Z', now), '15 分钟');
  assert.equal(mod.formatRelativeTime('2026-12-08T09:00:00.000Z', now), '3 小时');
  assert.equal(mod.formatRelativeTime('2026-12-06T12:00:00.000Z', now), '2 天');
  assert.equal(mod.formatRelativeTime(undefined, now), '');
});

test('getWorkflowMonogram, filterGlobalRuns, and shouldShowRunStatusLabel support T3-style sidebar', async () => {
  const mod = await loadRunsSidebarModule();

  assert.equal(mod.getWorkflowMonogram('搜索结果页间距优化'), '搜');
  assert.equal(mod.getWorkflowMonogram('raven workspace 开发'), 'RW');
  assert.equal(mod.getWorkflowMonogram('cloudmusic-frontend/febase'), 'CF');
  assert.equal(mod.getWorkflowMonogram('tmind'), 'TM');
  assert.equal(mod.getWorkflowMonogram(''), 'T');

  assert.equal(mod.shouldShowRunStatusLabel('running'), true);
  assert.equal(mod.shouldShowRunStatusLabel('waiting'), true);
  assert.equal(mod.shouldShowRunStatusLabel('ready'), true);
  assert.equal(mod.shouldShowRunStatusLabel('failed'), true);
  assert.equal(mod.shouldShowRunStatusLabel('success'), false);
  assert.equal(mod.shouldShowRunStatusLabel('stopped'), false);

  const items = [
    makeItem({ id: 'r1', workflowName: 'raven workspace', name: '搜索结果页' }),
    makeItem({ id: 'r2', workflowName: 'Release Flow', name: 'Deploy v2' }),
    makeItem({
      id: 'tr1',
      isStandaloneTool: true,
      workflowName: '独立工具',
      toolName: 'Shell 命令',
      name: 'git status',
    }),
  ];
  assert.equal(mod.filterGlobalRuns(items, '').length, 3);
  assert.deepEqual(
    mod.filterGlobalRuns(items, '搜索').map((i) => i.id),
    ['r1']
  );
  assert.deepEqual(
    mod.filterGlobalRuns(items, 'RAVEN').map((i) => i.id),
    ['r1']
  );
  assert.deepEqual(
    mod.filterGlobalRuns(items, 'shell').map((i) => i.id),
    ['tr1']
  );
});

test('getGlobalRunsTriggerLabel reflects running vs waiting vs ready accurately', async () => {
  const mod = await loadRunsSidebarModule();

  assert.equal(
    mod.getGlobalRunsTriggerLabel(
      mod.summarizeGlobalRuns([
        makeItem({ id: 'r1', status: 'running' }),
        makeItem({ id: 'r2', status: 'waiting' }),
      ])
    ),
    '2 执行中'
  );
  assert.equal(
    mod.getGlobalRunsTriggerLabel(
      mod.summarizeGlobalRuns([
        makeItem({ id: 'r1', status: 'waiting' }),
        makeItem({ id: 'r2', status: 'success' }),
      ])
    ),
    '1 待继续'
  );
  assert.equal(
    mod.getGlobalRunsTriggerLabel(
      mod.summarizeGlobalRuns([makeItem({ id: 'r1', status: 'ready' })])
    ),
    '1 就绪'
  );
  assert.equal(
    mod.getGlobalRunsTriggerLabel(
      mod.summarizeGlobalRuns([makeItem({ id: 'r1', status: 'success' })])
    ),
    ''
  );
});
