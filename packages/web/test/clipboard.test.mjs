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

async function loadClipboardModule() {
  const res = await build({
    entryPoints: [path.join(webDir, 'src/clipboard.ts')],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'neutral',
  });
  const code = res.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

function makeDoc() {
  return {
    version: 1,
    id: 'wf_1',
    name: 'Test Workflow',
    updatedAt: '2026-01-01T00:00:00.000Z',
    nodes: [
      {
        id: 'root',
        parentId: null,
        kind: 'root',
        title: 'Test Workflow',
        params: {},
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'n_a',
        parentId: 'root',
        kind: 'tool',
        toolId: 'shell-command',
        title: 'Node A',
        params: { cmd: 'echo A', nested: { flag: true } },
        pauseAfter: true,
        resolvedContext: { cwd: '/stale/path' },
        createdAt: '2026-01-01T00:00:01.000Z',
      },
      {
        id: 'n_a1',
        parentId: 'n_a',
        kind: 'tool',
        toolId: 'shell-command',
        title: 'Node A1',
        params: { cmd: 'echo A1' },
        createdAt: '2026-01-01T00:00:02.000Z',
      },
      {
        id: 'n_a2',
        parentId: 'n_a1',
        kind: 'tool',
        toolId: 'shell-command',
        title: 'Node A2',
        params: { cmd: 'echo A2' },
        createdAt: '2026-01-01T00:00:03.000Z',
      },
      {
        id: 'n_b',
        parentId: 'root',
        kind: 'tool',
        toolId: 'shell-command',
        title: 'Node B',
        params: { cmd: 'echo B' },
        createdAt: '2026-01-01T00:00:04.000Z',
      },
      {
        id: 'n_b1',
        parentId: 'n_b',
        kind: 'tool',
        toolId: 'shell-command',
        title: 'Node B1',
        params: { cmd: 'echo B1' },
        createdAt: '2026-01-01T00:00:05.000Z',
      },
    ],
  };
}

test('getTopLevelSelectedToolIds excludes root and deduplicates descendants of selected ancestors', async () => {
  const mod = await loadClipboardModule();
  const doc = makeDoc();

  // Root alone -> empty
  assert.deepEqual(mod.getTopLevelSelectedToolIds(doc, ['root']), []);

  // Ancestor + descendant + root -> only ancestor
  assert.deepEqual(mod.getTopLevelSelectedToolIds(doc, ['root', 'n_a', 'n_a1', 'n_a2']), ['n_a']);

  // Sibling branches -> preserves document order
  assert.deepEqual(mod.getTopLevelSelectedToolIds(doc, ['n_b', 'n_a']), ['n_a', 'n_b']);
});

test('buildClipboardEnvelope copies complete subtrees, strips resolvedContext, and deep-clones params', async () => {
  const mod = await loadClipboardModule();
  const doc = makeDoc();

  const env = mod.buildClipboardEnvelope(doc, ['n_a', 'n_a2', 'n_b1']);
  assert.ok(env);
  assert.equal(env.type, 'tmind-nodes');
  assert.equal(env.version, 1);
  assert.equal(env.rootCount, 2);
  assert.deepEqual(
    env.nodes.map((n) => ({ id: n.id, parentId: n.parentId, title: n.title, pauseAfter: n.pauseAfter })),
    [
      { id: 'n_a', parentId: null, title: 'Node A', pauseAfter: true },
      { id: 'n_a1', parentId: 'n_a', title: 'Node A1', pauseAfter: undefined },
      { id: 'n_a2', parentId: 'n_a1', title: 'Node A2', pauseAfter: undefined },
      { id: 'n_b1', parentId: null, title: 'Node B1', pauseAfter: undefined },
    ]
  );

  // Runtime resolvedContext must never be copied
  assert.equal('resolvedContext' in env.nodes[0], false);

  // Deep clone check
  env.nodes[0].params.nested.flag = false;
  assert.equal(doc.nodes[1].params.nested.flag, true);
});

test('serializeClipboardEnvelope and parseClipboardEnvelope round-trip and reject invalid payloads', async () => {
  const mod = await loadClipboardModule();
  const doc = makeDoc();

  const env = mod.buildClipboardEnvelope(doc, ['n_a']);
  const serialized = mod.serializeClipboardEnvelope(env);
  const parsed = mod.parseClipboardEnvelope(serialized);
  assert.deepEqual(parsed, env);

  // Invalid / unrelated clipboard text
  assert.equal(mod.parseClipboardEnvelope('hello world'), null);
  assert.equal(mod.parseClipboardEnvelope('{"foo":1}'), null);
  assert.equal(
    mod.parseClipboardEnvelope(JSON.stringify({ type: 'tmind-nodes', version: 99, nodes: [] })),
    null
  );
  assert.equal(
    mod.parseClipboardEnvelope(JSON.stringify({ type: 'tmind-nodes', version: 1, nodes: [] })),
    null
  );
});

test('resolvePasteTargetParentId selects single node, root when empty, or common parent for multi-selection', async () => {
  const mod = await loadClipboardModule();
  const doc = makeDoc();

  // Empty -> root
  assert.equal(mod.resolvePasteTargetParentId(doc, []), 'root');

  // Single tool node -> paste as child of that tool node
  assert.equal(mod.resolvePasteTargetParentId(doc, ['n_a1']), 'n_a1');

  // Single root -> root
  assert.equal(mod.resolvePasteTargetParentId(doc, ['root']), 'root');

  // Multiple siblings under same parent -> attach to their common parent
  assert.equal(mod.resolvePasteTargetParentId(doc, ['n_a', 'n_b']), 'root');

  // Multiple nodes across different parents -> fallback to root
  assert.equal(mod.resolvePasteTargetParentId(doc, ['n_a1', 'n_b1']), 'root');
});

test('copyTextToClipboard uses navigator.clipboard.writeText and falls back to execCommand when unavailable', async () => {
  const mod = await loadClipboardModule();
  const prevNavigator = globalThis.navigator;
  const prevDocument = globalThis.document;

  try {
    // Empty text does nothing
    assert.equal(await mod.copyTextToClipboard(''), false);

    // Primary path: navigator.clipboard.writeText
    const written = [];
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (text) => {
            written.push(text);
          },
        },
      },
    });
    assert.equal(await mod.copyTextToClipboard('line 1\nline 2'), true);
    assert.deepEqual(written, ['line 1\nline 2']);

    // Fallback path when navigator.clipboard.writeText rejects
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async () => {
            throw new Error('NotAllowedError');
          },
        },
      },
    });

    const appended = [];
    let removed = false;
    let selectedRange = null;
    let execCalledWith = null;
    let focusRestored = false;
    const prevFocus = {
      focus: () => {
        focusRestored = true;
      },
    };
    const fakeTextarea = {
      value: '',
      style: {},
      attributes: {},
      setAttribute(k, v) {
        this.attributes[k] = v;
      },
      select() {},
      setSelectionRange(start, end) {
        selectedRange = [start, end];
      },
    };

    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        activeElement: prevFocus,
        body: {
          appendChild: (el) => appended.push(el),
          removeChild: (el) => {
            if (el === fakeTextarea) removed = true;
          },
        },
        createElement: (tag) => {
          assert.equal(tag, 'textarea');
          return fakeTextarea;
        },
        execCommand: (cmd) => {
          execCalledWith = cmd;
          return true;
        },
      },
    });

    assert.equal(await mod.copyTextToClipboard('fallback log'), true);
    assert.equal(appended[0], fakeTextarea);
    assert.equal(fakeTextarea.value, 'fallback log');
    assert.deepEqual(selectedRange, [0, 'fallback log'.length]);
    assert.equal(execCalledWith, 'copy');
    assert.equal(removed, true);
    assert.equal(focusRestored, true);
  } finally {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: prevNavigator,
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: prevDocument,
    });
  }
});
