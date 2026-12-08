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

async function loadDropdownDismissModule() {
  const res = await build({
    entryPoints: [path.join(webDir, 'src/dropdown-dismiss.ts')],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'neutral',
  });
  const code = res.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

function makeFakeElement(children = []) {
  const el = {
    contains(node) {
      return node === el || children.includes(node);
    },
  };
  return el;
}

function makeFakeWindow() {
  const listeners = [];
  return {
    listeners,
    addEventListener(type, listener, options) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
      listeners.push({ type, listener, capture });
    },
    removeEventListener(type, listener, options) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
      const idx = listeners.findIndex(
        (item) => item.type === type && item.listener === listener && item.capture === capture
      );
      if (idx >= 0) listeners.splice(idx, 1);
    },
    /**
     * Simulates DOM event dispatch across capture -> target (with optional stopImmediatePropagation
     * like d3-zoom on ReactFlow pane) -> bubble phases.
     */
    dispatchAcrossTree(type, event, onTarget) {
      let stopped = false;
      const evt = {
        ...event,
        stopImmediatePropagation() {
          stopped = true;
          event.stopImmediatePropagation?.();
        },
        stopPropagation() {
          stopped = true;
          event.stopPropagation?.();
        },
      };

      // 1. Capture phase on window
      for (const item of [...listeners]) {
        if (item.type === type && item.capture) {
          item.listener(evt);
        }
      }

      // 2. Target phase (e.g. .react-flow__pane calling stopImmediatePropagation)
      if (!stopped && onTarget) {
        onTarget(evt);
      }

      // 3. Bubble phase on window
      if (!stopped) {
        for (const item of [...listeners]) {
          if (item.type === type && !item.capture) {
            item.listener(evt);
          }
        }
      }
    },
  };
}

test('isInsideDropdownInteraction distinguishes trigger, menu, associated label, and outside targets', async () => {
  const mod = await loadDropdownDismissModule();

  const triggerChild = {};
  const trigger = makeFakeElement([triggerChild]);
  const optionEl = {};
  const menu = makeFakeElement([optionEl]);
  const blankPane = {};

  assert.equal(mod.isInsideDropdownInteraction({ target: trigger }, trigger, menu), true);
  assert.equal(mod.isInsideDropdownInteraction({ target: triggerChild }, trigger, menu), true);
  assert.equal(mod.isInsideDropdownInteraction({ target: menu }, trigger, menu), true);
  assert.equal(mod.isInsideDropdownInteraction({ target: optionEl }, trigger, menu), true);
  assert.equal(mod.isInsideDropdownInteraction({ target: blankPane }, trigger, menu), false);

  // composedPath fallback
  assert.equal(
    mod.isInsideDropdownInteraction(
      { target: blankPane, composedPath: () => [blankPane, menu] },
      trigger,
      menu
    ),
    true
  );

  // Primary click on associated <label> is treated as trigger interaction so click toggles closed
  const linkedLabel = { control: trigger };
  const labelTextTarget = {
    closest(selector) {
      return selector === 'label' ? linkedLabel : null;
    },
  };
  assert.equal(
    mod.isInsideDropdownInteraction({ target: labelTextTarget, button: 0 }, trigger, menu),
    true
  );

  // Right-click on associated <label> still dismisses
  assert.equal(
    mod.isInsideDropdownInteraction({ target: labelTextTarget, button: 2 }, trigger, menu),
    false
  );

  // Unrelated <label> dismisses
  const otherLabel = { control: {} };
  const otherLabelTarget = {
    closest(selector) {
      return selector === 'label' ? otherLabel : null;
    },
  };
  assert.equal(
    mod.isInsideDropdownInteraction({ target: otherLabelTarget, button: 0 }, trigger, menu),
    false
  );
});

test('outside clicks close dropdown even when canvas pane calls stopImmediatePropagation (d3-zoom)', async () => {
  const mod = await loadDropdownDismissModule();

  const fakeWindow = makeFakeWindow();
  const trigger = makeFakeElement();
  const menu = makeFakeElement();
  const pane = {};

  let dismissCount = 0;
  let escapeCount = 0;
  let resizeCount = 0;
  let scrollOutsideCount = 0;

  const unsubscribe = mod.subscribeDropdownDismiss({
    targetWindow: fakeWindow,
    getTrigger: () => trigger,
    getMenu: () => menu,
    onDismiss: () => {
      dismissCount += 1;
    },
    onEscape: () => {
      escapeCount += 1;
    },
    onResize: () => {
      resizeCount += 1;
    },
    onScrollOutside: () => {
      scrollOutsideCount += 1;
    },
  });

  // Simulate clicking the ReactFlow blank canvas pane where d3-zoom calls stopImmediatePropagation()
  fakeWindow.dispatchAcrossTree('mousedown', { target: pane, button: 0 }, (evt) => {
    evt.stopImmediatePropagation();
  });
  assert.equal(dismissCount, 1);

  // Simulate touch/pointer press on blank area where target stops propagation
  fakeWindow.dispatchAcrossTree('pointerdown', { target: pane, button: 0 }, (evt) => {
    evt.stopImmediatePropagation();
  });
  assert.equal(dismissCount, 2);

  // Pressing trigger or menu option does NOT dismiss
  fakeWindow.dispatchAcrossTree('pointerdown', { target: trigger, button: 0 });
  fakeWindow.dispatchAcrossTree('mousedown', { target: menu, button: 0 });
  assert.equal(dismissCount, 2);

  // Escape in capture phase closes dropdown and stops propagation
  let prevented = false;
  let stopped = false;
  fakeWindow.dispatchAcrossTree('keydown', {
    key: 'Escape',
    preventDefault() {
      prevented = true;
    },
    stopPropagation() {
      stopped = true;
    },
  });
  assert.equal(escapeCount, 1);
  assert.equal(prevented, true);
  assert.equal(stopped, true);

  // Scrolling inside menu does not trigger reposition; scrolling outside does
  fakeWindow.dispatchAcrossTree('scroll', { target: menu });
  assert.equal(scrollOutsideCount, 0);
  fakeWindow.dispatchAcrossTree('scroll', { target: pane });
  assert.equal(scrollOutsideCount, 1);

  // Resize updates position
  fakeWindow.dispatchAcrossTree('resize', { target: fakeWindow });
  assert.equal(resizeCount, 1);

  // Cleanup removes all listeners
  unsubscribe();
  assert.equal(fakeWindow.listeners.length, 0);
});
