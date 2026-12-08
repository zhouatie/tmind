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

async function loadSelectionModule() {
  const res = await build({
    entryPoints: [path.join(webDir, 'src/selection.ts')],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'neutral',
  });
  const code = res.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

test('resolveContextMenuSelection does not select an unselected node or clear empty/single selection', async () => {
  const mod = await loadSelectionModule();

  // Empty selection -> right-click node A -> no multi-select, no selection created
  assert.deepEqual(mod.resolveContextMenuSelection(new Set(), 'n_1'), {
    isMultiSelect: false,
    shouldClearSelection: false,
  });

  // Single selection on same node -> keeps current selection untouched
  assert.deepEqual(mod.resolveContextMenuSelection(new Set(['n_1']), 'n_1'), {
    isMultiSelect: false,
    shouldClearSelection: false,
  });

  // Single selection on another node -> does not switch selection to right-clicked node
  assert.deepEqual(mod.resolveContextMenuSelection(new Set(['n_1']), 'n_2'), {
    isMultiSelect: false,
    shouldClearSelection: false,
  });
});

test('resolveContextMenuSelection preserves multi-select on member node and clears when right-clicking outside', async () => {
  const mod = await loadSelectionModule();

  // Multi-select containing target node -> multi-select menu, preserve selection
  assert.deepEqual(mod.resolveContextMenuSelection(new Set(['n_1', 'n_2']), 'n_1'), {
    isMultiSelect: true,
    shouldClearSelection: false,
  });

  // Multi-select NOT containing target node -> single-node menu, clear multi-select (no drawer)
  assert.deepEqual(mod.resolveContextMenuSelection(new Set(['n_1', 'n_2']), 'n_3'), {
    isMultiSelect: false,
    shouldClearSelection: true,
  });
});

test('shouldClearSelectionOnOpenPicker only clears multi-selection and never selects a single node', async () => {
  const mod = await loadSelectionModule();

  assert.equal(mod.shouldClearSelectionOnOpenPicker(new Set()), false);
  assert.equal(mod.shouldClearSelectionOnOpenPicker(new Set(['n_1'])), false);
  assert.equal(mod.shouldClearSelectionOnOpenPicker(new Set(['n_1', 'n_2'])), true);
});
