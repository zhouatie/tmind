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

async function loadModalDismissModule() {
  const res = await build({
    entryPoints: [path.join(webDir, 'src/modal-dismiss.ts')],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'neutral',
  });
  const code = res.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

function makeKeyEvent(overrides = {}) {
  const state = {
    prevented: false,
    stopped: false,
  };
  const event = {
    key: 'Escape',
    keyCode: 27,
    isComposing: false,
    repeat: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    defaultPrevented: false,
    preventDefault() {
      state.prevented = true;
      event.defaultPrevented = true;
    },
    stopPropagation() {
      state.stopped = true;
    },
    ...overrides,
  };
  return { event, state };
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
    dispatchKeyDown(event) {
      for (const item of [...listeners]) {
        if (item.type === 'keydown' && item.capture) {
          item.listener(event);
        }
      }
    },
  };
}

test('isModalEscapeEvent validates plain Escape and ignores IME, repeat, modifiers, and prevented events', async () => {
  const mod = await loadModalDismissModule();

  assert.equal(mod.isModalEscapeEvent(makeKeyEvent().event), true);
  assert.equal(mod.isModalEscapeEvent(makeKeyEvent({ key: 'Enter' }).event), false);
  assert.equal(mod.isModalEscapeEvent(makeKeyEvent({ defaultPrevented: true }).event), false);
  assert.equal(mod.isModalEscapeEvent(makeKeyEvent({ isComposing: true }).event), false);
  assert.equal(mod.isModalEscapeEvent(makeKeyEvent({ keyCode: 229 }).event), false);
  assert.equal(mod.isModalEscapeEvent(makeKeyEvent({ repeat: true }).event), false);
  assert.equal(mod.isModalEscapeEvent(makeKeyEvent({ metaKey: true }).event), false);
  assert.equal(mod.isModalEscapeEvent(makeKeyEvent({ ctrlKey: true }).event), false);
  assert.equal(mod.isModalEscapeEvent(makeKeyEvent({ altKey: true }).event), false);
  assert.equal(mod.isModalEscapeEvent(makeKeyEvent({ shiftKey: true }).event), false);
});

test('subscribeModalEscape dismisses modal on Escape, respects open popovers and disabled state, and cleans up', async () => {
  const mod = await loadModalDismissModule();
  const fakeWindow = makeFakeWindow();

  let popoverOpen = true;
  let disabled = false;
  let dismissed = 0;

  const unsubscribe = mod.subscribeModalEscape({
    targetWindow: fakeWindow,
    onDismiss: () => {
      dismissed += 1;
    },
    isDisabled: () => disabled,
    hasOpenPopover: () => popoverOpen,
  });

  assert.equal(fakeWindow.listeners.length, 1);
  assert.equal(fakeWindow.listeners[0].capture, true);

  // While a dropdown popover is open, modal Escape yields without consuming the event
  const first = makeKeyEvent();
  fakeWindow.dispatchKeyDown(first.event);
  assert.equal(dismissed, 0);
  assert.equal(first.state.prevented, false);
  assert.equal(first.state.stopped, false);

  // Once popover closes, disabled modal ignores Escape
  popoverOpen = false;
  disabled = true;
  const second = makeKeyEvent();
  fakeWindow.dispatchKeyDown(second.event);
  assert.equal(dismissed, 0);
  assert.equal(second.state.prevented, false);

  // When enabled, Escape dismisses and stops propagation
  disabled = false;
  const third = makeKeyEvent();
  fakeWindow.dispatchKeyDown(third.event);
  assert.equal(dismissed, 1);
  assert.equal(third.state.prevented, true);
  assert.equal(third.state.stopped, true);

  // Unsubscribe removes window listener and is idempotent
  unsubscribe();
  unsubscribe();
  assert.equal(fakeWindow.listeners.length, 0);
});

test('subscribeModalEscape closes stacked modals in LIFO order and does not fall through when topmost is disabled', async () => {
  const mod = await loadModalDismissModule();
  const fakeWindow = makeFakeWindow();

  const closed = [];
  let topDisabled = true;

  const unsubBottom = mod.subscribeModalEscape({
    targetWindow: fakeWindow,
    onDismiss: () => {
      closed.push('bottom');
      unsubBottom();
    },
  });

  const unsubTop = mod.subscribeModalEscape({
    targetWindow: fakeWindow,
    onDismiss: () => {
      closed.push('top');
      unsubTop();
    },
    isDisabled: () => topDisabled,
  });

  // Still only one shared capture-phase listener on window
  assert.equal(fakeWindow.listeners.length, 1);

  // When topmost is busy/disabled, bottom modal must NOT close
  fakeWindow.dispatchKeyDown(makeKeyEvent().event);
  assert.deepEqual(closed, []);

  // Re-enable top modal: first Escape closes top, second Escape closes bottom
  topDisabled = false;
  fakeWindow.dispatchKeyDown(makeKeyEvent().event);
  assert.deepEqual(closed, ['top']);
  assert.equal(fakeWindow.listeners.length, 1);

  fakeWindow.dispatchKeyDown(makeKeyEvent().event);
  assert.deepEqual(closed, ['top', 'bottom']);
  assert.equal(fakeWindow.listeners.length, 0);
});
