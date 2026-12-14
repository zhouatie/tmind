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

async function loadViewSwitchModule() {
  const res = await build({
    entryPoints: [path.join(webDir, 'src/view-switch.ts')],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'neutral',
  });
  const code = res.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('cross-workflow switch survives re-renders while api.getWorkflow is in flight', async () => {
  const { createViewSwitchGuard } = await loadViewSwitchModule();
  const guard = createViewSwitchGuard();

  // Simulates WorkspaceCanvas state where activeWorkflowIdRef is synced on every render.
  let committedWorkflowId = 'wf_a';
  let activeWorkflowIdRef = committedWorkflowId;
  const simulateRender = () => {
    activeWorkflowIdRef = committedWorkflowId;
  };

  const getWorkflowB = createDeferred();

  // User clicks workflow B while workflow A has a selected node / WS updates firing.
  const token = guard.begin();
  const switchPromise = (async () => {
    // Clearing selection / receiving WS updates triggers re-renders before fetch resolves.
    simulateRender();
    const wf = await getWorkflowB.promise;
    if (!guard.isCurrent(token)) return false;
    committedWorkflowId = wf.id;
    activeWorkflowIdRef = wf.id;
    return true;
  })();

  // Another WS-driven re-render occurs while still awaiting getWorkflowB.
  simulateRender();
  assert.equal(activeWorkflowIdRef, 'wf_a');

  getWorkflowB.resolve({ id: 'wf_b' });
  const committed = await switchPromise;

  assert.equal(committed, true);
  assert.equal(committedWorkflowId, 'wf_b');
  assert.equal(activeWorkflowIdRef, 'wf_b');
});

test('out-of-order rapid switches commit only the latest target', async () => {
  const { createViewSwitchGuard } = await loadViewSwitchModule();
  const guard = createViewSwitchGuard();

  let committedWorkflowId = 'wf_a';
  const fetchB = createDeferred();
  const fetchC = createDeferred();

  const startSwitch = async (deferred) => {
    const token = guard.begin();
    const wf = await deferred.promise;
    if (!guard.isCurrent(token)) return false;
    committedWorkflowId = wf.id;
    return true;
  };

  const pB = startSwitch(fetchB);
  const pC = startSwitch(fetchC);

  // C finishes before B
  fetchC.resolve({ id: 'wf_c' });
  assert.equal(await pC, true);
  assert.equal(committedWorkflowId, 'wf_c');

  // Stale B finishes later and must be ignored
  fetchB.resolve({ id: 'wf_b' });
  assert.equal(await pB, false);
  assert.equal(committedWorkflowId, 'wf_c');
});

test('background refresh is discarded if user starts switching away before it completes', async () => {
  const { createViewSwitchGuard } = await loadViewSwitchModule();
  const guard = createViewSwitchGuard();

  let committedWorkflowId = 'wf_a';

  // Background refresh starts while on wf_a (does not advance guard token)
  const bgBaseToken = guard.current();
  assert.equal(guard.isBackgroundCurrent(bgBaseToken, 'wf_a', committedWorkflowId), true);

  // User clicks wf_b (advances token even though wf_b hasn't committed yet)
  const switchToken = guard.begin();
  assert.equal(committedWorkflowId, 'wf_a');
  assert.equal(guard.isBackgroundCurrent(bgBaseToken, 'wf_a', committedWorkflowId), false);
  assert.equal(guard.isCurrent(switchToken), true);

  // After wf_b commits, background refresh for wf_a is still invalid
  committedWorkflowId = 'wf_b';
  assert.equal(guard.isBackgroundCurrent(bgBaseToken, 'wf_a', committedWorkflowId), false);

  // A new background refresh started on wf_b with no subsequent switch is valid
  const bgTokenOnB = guard.current();
  assert.equal(guard.isBackgroundCurrent(bgTokenOnB, 'wf_b', committedWorkflowId), true);
  assert.equal(guard.isBackgroundCurrent(bgTokenOnB, 'wf_a', committedWorkflowId), false);
});

test('shouldSkipRunSwitch only skips when the target run is both active and already loaded', async () => {
  const { shouldSkipRunSwitch } = await loadViewSwitchModule();

  // Switching to a different run: never skip
  assert.equal(shouldSkipRunSwitch('run_2', 'run_1', 'run_1'), false);
  // Double-clicking a run whose detail is still loading (activeRun === null): do NOT skip
  assert.equal(shouldSkipRunSwitch('run_2', 'run_2', null), false);
  assert.equal(shouldSkipRunSwitch('run_2', 'run_2', 'run_1'), false);
  // Clicking the run that is already active and loaded: safe to skip redundant fetch
  assert.equal(shouldSkipRunSwitch('run_2', 'run_2', 'run_2'), true);
});
