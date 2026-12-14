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

async function loadShortcutsModule() {
  const res = await build({
    entryPoints: [path.join(webDir, 'src/shortcuts.ts')],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'neutral',
  });
  const code = res.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

function makeKeyEvent(overrides = {}) {
  return {
    key: 'Enter',
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    isComposing: false,
    repeat: false,
    ...overrides,
  };
}

test('Cmd/Ctrl + Shift + Enter always resolves to new-run regardless of selection or editable focus', async () => {
  const mod = await loadShortcutsModule();

  const baseCtx = {
    hasActiveWorkflow: true,
    hasBlockingOverlay: false,
    hasOpenDropdown: false,
    isEditable: false,
    selectedNodeKind: 'tool',
  };

  // Mac Cmd+Shift+Enter on tool node -> new-run
  assert.equal(
    mod.resolveCanvasShortcutAction(
      makeKeyEvent({ metaKey: true, shiftKey: true }),
      baseCtx
    ),
    'new-run'
  );

  // Win/Linux Ctrl+Shift+Enter on root node -> new-run
  assert.equal(
    mod.resolveCanvasShortcutAction(
      makeKeyEvent({ ctrlKey: true, shiftKey: true }),
      { ...baseCtx, selectedNodeKind: 'root' }
    ),
    'new-run'
  );

  // No selection -> new-run
  assert.equal(
    mod.resolveCanvasShortcutAction(
      makeKeyEvent({ metaKey: true, shiftKey: true }),
      { ...baseCtx, selectedNodeKind: null }
    ),
    'new-run'
  );

  // Auto-focused drawer composer textarea (non-modal) still allows global Cmd+Shift+Enter
  assert.equal(
    mod.resolveCanvasShortcutAction(
      makeKeyEvent({ metaKey: true, shiftKey: true }),
      { ...baseCtx, isEditable: true }
    ),
    'new-run'
  );
});

test('Cmd/Ctrl + Enter resolves to new-run when no node or root is selected, and execute-selected on tool node', async () => {
  const mod = await loadShortcutsModule();

  const baseCtx = {
    hasActiveWorkflow: true,
    hasBlockingOverlay: false,
    hasOpenDropdown: false,
    isEditable: false,
    selectedNodeKind: null,
  };

  assert.equal(
    mod.resolveCanvasShortcutAction(makeKeyEvent({ metaKey: true }), baseCtx),
    'new-run'
  );
  assert.equal(
    mod.resolveCanvasShortcutAction(makeKeyEvent({ ctrlKey: true }), {
      ...baseCtx,
      selectedNodeKind: 'root',
    }),
    'new-run'
  );
  assert.equal(
    mod.resolveCanvasShortcutAction(makeKeyEvent({ metaKey: true }), {
      ...baseCtx,
      selectedNodeKind: 'tool',
    }),
    'execute-selected'
  );

  // Blocked inside editable inputs (e.g. OutputDrawer follow-up composer)
  assert.equal(
    mod.resolveCanvasShortcutAction(makeKeyEvent({ metaKey: true }), {
      ...baseCtx,
      isEditable: true,
      selectedNodeKind: 'tool',
    }),
    null
  );
});

test('shortcuts respect overlays, dropdowns, IME composition, repeat, and modifier guards', async () => {
  const mod = await loadShortcutsModule();

  const validCtx = {
    hasActiveWorkflow: true,
    hasBlockingOverlay: false,
    hasOpenDropdown: false,
    isEditable: false,
    selectedNodeKind: null,
  };

  // Blocking overlay (modal or context menu)
  assert.equal(
    mod.resolveCanvasShortcutAction(
      makeKeyEvent({ metaKey: true, shiftKey: true }),
      { ...validCtx, hasBlockingOverlay: true }
    ),
    null
  );

  // Open dropdown menu
  assert.equal(
    mod.resolveCanvasShortcutAction(
      makeKeyEvent({ metaKey: true, shiftKey: true }),
      { ...validCtx, hasOpenDropdown: true }
    ),
    null
  );

  // No active workflow
  assert.equal(
    mod.resolveCanvasShortcutAction(
      makeKeyEvent({ metaKey: true, shiftKey: true }),
      { ...validCtx, hasActiveWorkflow: false }
    ),
    null
  );

  // IME composing
  assert.equal(
    mod.resolveCanvasShortcutAction(
      makeKeyEvent({ metaKey: true, shiftKey: true, isComposing: true }),
      validCtx
    ),
    null
  );

  // Held key repeat
  assert.equal(
    mod.resolveCanvasShortcutAction(
      makeKeyEvent({ metaKey: true, shiftKey: true, repeat: true }),
      validCtx
    ),
    null
  );

  // Alt modifier rejected
  assert.equal(
    mod.resolveCanvasShortcutAction(
      makeKeyEvent({ metaKey: true, shiftKey: true, altKey: true }),
      validCtx
    ),
    null
  );

  // Plain Enter or Shift+Enter ignored
  assert.equal(mod.resolveCanvasShortcutAction(makeKeyEvent(), validCtx), null);
  assert.equal(
    mod.resolveCanvasShortcutAction(makeKeyEvent({ shiftKey: true }), validCtx),
    null
  );
});

test('modal submit shortcut and platform labels work as expected', async () => {
  const mod = await loadShortcutsModule();

  assert.equal(mod.isModalSubmitShortcut(makeKeyEvent({ metaKey: true })), true);
  assert.equal(mod.isModalSubmitShortcut(makeKeyEvent({ ctrlKey: true })), true);
  assert.equal(mod.isModalSubmitShortcut(makeKeyEvent({ metaKey: true, shiftKey: true })), true);
  assert.equal(mod.isModalSubmitShortcut(makeKeyEvent({ metaKey: true, altKey: true })), false);
  assert.equal(mod.isModalSubmitShortcut(makeKeyEvent({ metaKey: true, repeat: true })), false);
  assert.equal(mod.isModalSubmitShortcut(makeKeyEvent({ metaKey: true, isComposing: true })), false);
  assert.equal(mod.isModalSubmitShortcut(makeKeyEvent()), false);

  assert.equal(mod.isMacPlatform('MacIntel'), true);
  assert.equal(mod.isMacPlatform('Win32'), false);
  assert.equal(mod.getNewRunShortcutLabel(true), '⌘⇧↵');
  assert.equal(mod.getNewRunShortcutLabel(false), 'Ctrl+Shift+Enter');
  assert.equal(mod.getExecuteShortcutLabel(true), '⌘↵');
  assert.equal(mod.getExecuteShortcutLabel(false), 'Ctrl+Enter');
  assert.equal(mod.getCopyShortcutLabel(true), '⌘C');
  assert.equal(mod.getCopyShortcutLabel(false), 'Ctrl+C');
  assert.equal(mod.getCutShortcutLabel(true), '⌘X');
  assert.equal(mod.getCutShortcutLabel(false), 'Ctrl+X');
  assert.equal(mod.getPasteShortcutLabel(true), '⌘V');
  assert.equal(mod.getPasteShortcutLabel(false), 'Ctrl+V');
  assert.equal(mod.getDeleteShortcutLabel(true), '⌫');
  assert.equal(mod.getDeleteShortcutLabel(false), 'Del');
});

test('copy, cut, paste, select-all, and delete shortcuts respect selection and focus guards', async () => {
  const mod = await loadShortcutsModule();

  const ctx = {
    hasActiveWorkflow: true,
    hasBlockingOverlay: false,
    hasOpenDropdown: false,
    isEditable: false,
    selectedNodeKind: 'tool',
    selectedCount: 1,
    hasSelectedToolNodes: true,
    hasClipboardNodes: true,
    hasTextSelection: false,
    isTopbarOrPopover: false,
    isDrawerTarget: false,
  };

  // Copy & Cut
  assert.equal(mod.resolveCanvasShortcutAction(makeKeyEvent({ key: 'c', metaKey: true }), ctx), 'copy');
  assert.equal(mod.resolveCanvasShortcutAction(makeKeyEvent({ key: 'C', ctrlKey: true }), ctx), 'copy');
  assert.equal(mod.resolveCanvasShortcutAction(makeKeyEvent({ key: 'x', metaKey: true }), ctx), 'cut');

  // Do not hijack Copy/Cut when DOM text is selected (e.g., copying logs in OutputDrawer)
  assert.equal(
    mod.resolveCanvasShortcutAction(makeKeyEvent({ key: 'c', metaKey: true }), {
      ...ctx,
      hasTextSelection: true,
    }),
    null
  );
  assert.equal(
    mod.resolveCanvasShortcutAction(makeKeyEvent({ key: 'x', metaKey: true }), {
      ...ctx,
      hasTextSelection: true,
    }),
    null
  );

  // Do not Copy/Cut/Delete when only root or nothing is selected
  assert.equal(
    mod.resolveCanvasShortcutAction(makeKeyEvent({ key: 'c', metaKey: true }), {
      ...ctx,
      selectedNodeKind: 'root',
      hasSelectedToolNodes: false,
    }),
    null
  );
  assert.equal(
    mod.resolveCanvasShortcutAction(makeKeyEvent({ key: 'Backspace' }), {
      ...ctx,
      selectedNodeKind: 'root',
      hasSelectedToolNodes: false,
    }),
    null
  );

  // Paste
  assert.equal(mod.resolveCanvasShortcutAction(makeKeyEvent({ key: 'v', metaKey: true }), ctx), 'paste');
  assert.equal(
    mod.resolveCanvasShortcutAction(makeKeyEvent({ key: 'v', ctrlKey: true }), {
      ...ctx,
      hasClipboardNodes: false,
    }),
    null
  );

  // Delete / Backspace
  assert.equal(mod.resolveCanvasShortcutAction(makeKeyEvent({ key: 'Backspace' }), ctx), 'delete');
  assert.equal(mod.resolveCanvasShortcutAction(makeKeyEvent({ key: 'Delete' }), ctx), 'delete');
  assert.equal(
    mod.resolveCanvasShortcutAction(makeKeyEvent({ key: 'Backspace' }), { ...ctx, isEditable: true }),
    null
  );

  // Select All blocked inside drawer, allowed on canvas
  assert.equal(
    mod.resolveCanvasShortcutAction(makeKeyEvent({ key: 'a', metaKey: true }), ctx),
    'select-all'
  );
  assert.equal(
    mod.resolveCanvasShortcutAction(makeKeyEvent({ key: 'a', metaKey: true }), {
      ...ctx,
      isDrawerTarget: true,
    }),
    null
  );

  // Multi-select maps Cmd+Enter to execute-multi-selected when tool nodes are selected
  assert.equal(
    mod.resolveCanvasShortcutAction(makeKeyEvent({ key: 'Enter', metaKey: true }), {
      ...ctx,
      selectedNodeKind: null,
      selectedCount: 3,
      hasSelectedToolNodes: true,
    }),
    'execute-multi-selected'
  );
  assert.equal(
    mod.resolveCanvasShortcutAction(makeKeyEvent({ key: 'Enter', metaKey: true }), {
      ...ctx,
      selectedNodeKind: null,
      selectedCount: 2,
      hasSelectedToolNodes: false,
    }),
    null
  );

  // Delete blocked inside drawers / runs sidebar
  assert.equal(
    mod.resolveCanvasShortcutAction(makeKeyEvent({ key: 'Backspace' }), {
      ...ctx,
      isDrawerTarget: true,
    }),
    null
  );

  // Toggle sidebar shortcut (Cmd/Ctrl + B)
  assert.equal(mod.isToggleSidebarShortcut(makeKeyEvent({ key: 'b', metaKey: true })), true);
  assert.equal(mod.isToggleSidebarShortcut(makeKeyEvent({ key: 'B', ctrlKey: true })), true);
  assert.equal(
    mod.isToggleSidebarShortcut(makeKeyEvent({ key: 'b', metaKey: true, shiftKey: true })),
    false
  );
  assert.equal(mod.getToggleSidebarShortcutLabel(true), '⌘B');
  assert.equal(mod.getToggleSidebarShortcutLabel(false), 'Ctrl+B');
});
