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

test('resolveDirectoryInitialPath falls back to parentCwd and resolves relative or {{context.cwd}} paths', async () => {
  const { resolveDirectoryInitialPath } = await loadModule('src/directory-path.ts');

  assert.equal(resolveDirectoryInitialPath('', '/Users/me/raven/OM-1'), '/Users/me/raven/OM-1');
  assert.equal(resolveDirectoryInitialPath(undefined, '/Users/me/raven/OM-1'), '/Users/me/raven/OM-1');
  assert.equal(
    resolveDirectoryInitialPath('febase/app', '/Users/me/raven/OM-1'),
    '/Users/me/raven/OM-1/febase/app'
  );
  assert.equal(
    resolveDirectoryInitialPath('{{context.cwd}}/febase/app', '/Users/me/raven/OM-1'),
    '/Users/me/raven/OM-1/febase/app'
  );
  assert.equal(
    resolveDirectoryInitialPath('{{context.cwd}}', '/Users/me/raven/OM-1'),
    '/Users/me/raven/OM-1'
  );
  assert.equal(resolveDirectoryInitialPath('{{context.cwd}}/sub', undefined), undefined);
  assert.equal(
    resolveDirectoryInitialPath('{{inputs.dir}}/sub', '/Users/me/raven/OM-1'),
    '/Users/me/raven/OM-1'
  );
  assert.equal(
    resolveDirectoryInitialPath('/Users/me/other', '/Users/me/raven/OM-1'),
    '/Users/me/other'
  );
});

test('formatPickedDirectoryValue converts parentCwd and descendants to {{context.cwd}} templates without prefix false positives', async () => {
  const { formatPickedDirectoryValue } = await loadModule('src/directory-path.ts');

  assert.equal(
    formatPickedDirectoryValue('/Users/me/raven/OM-1', '/Users/me/raven/OM-1'),
    '{{context.cwd}}'
  );
  assert.equal(
    formatPickedDirectoryValue('/Users/me/raven/OM-1/', '/Users/me/raven/OM-1'),
    '{{context.cwd}}'
  );
  assert.equal(
    formatPickedDirectoryValue('/Users/me/raven/OM-1/febase/app/', '/Users/me/raven/OM-1'),
    '{{context.cwd}}/febase/app'
  );
  // Sibling with shared prefix must stay absolute
  assert.equal(
    formatPickedDirectoryValue('/Users/me/raven/OM-10/febase/app', '/Users/me/raven/OM-1'),
    '/Users/me/raven/OM-10/febase/app'
  );
  // Outside path stays absolute
  assert.equal(
    formatPickedDirectoryValue('/Users/me/other-repo', '/Users/me/raven/OM-1'),
    '/Users/me/other-repo'
  );
  // Root "/" parent should not rewrite arbitrary paths
  assert.equal(formatPickedDirectoryValue('/Users/me/repo', '/'), '/Users/me/repo');
  // Without parentCwd, keep absolute path
  assert.equal(formatPickedDirectoryValue('/Users/me/repo', undefined), '/Users/me/repo');
});

test('resolveClientNodeContext resolves fallback provides.cwd with relative paths and preserves runtime cwd', async () => {
  const { resolveClientNodeContext } = await loadModule('src/layout.ts');

  const toolsById = new Map([
    [
      'raven-workspace',
      {
        id: 'raven-workspace',
        name: 'Raven 工作区',
        category: '工作区',
        mode: 'oneshot',
        provides: { cwd: '{{output.json.cwd}}' },
        command: 'raven-workspace',
      },
    ],
    [
      'project-dir',
      {
        id: 'project-dir',
        name: '项目目录',
        category: '工作区',
        mode: 'oneshot',
        provides: { cwd: '{{output.json.cwd || params.path || context.cwd}}' },
        command: 'cd',
      },
    ],
  ]);

  const doc = {
    version: 1,
    id: 'wf1',
    name: 'Test',
    updatedAt: '',
    nodes: [
      { id: 'root', parentId: null, kind: 'root', title: 'Test', params: {}, createdAt: '' },
      {
        id: 'ws',
        parentId: 'root',
        kind: 'tool',
        toolId: 'raven-workspace',
        title: 'OM-1',
        params: {},
        resolvedContext: { cwd: '/Users/me/raven/OM-1' },
        createdAt: '',
      },
      {
        id: 'p_rel',
        parentId: 'ws',
        kind: 'tool',
        toolId: 'project-dir',
        title: 'app',
        params: { path: 'febase/app' },
        createdAt: '',
      },
      {
        id: 'p_tpl',
        parentId: 'ws',
        kind: 'tool',
        toolId: 'project-dir',
        title: 'api',
        params: { path: '{{context.cwd}}/server/api' },
        createdAt: '',
      },
      {
        id: 'p_empty',
        parentId: 'ws',
        kind: 'tool',
        toolId: 'project-dir',
        title: 'OM-1',
        params: { path: '' },
        createdAt: '',
      },
    ],
  };

  assert.equal(
    resolveClientNodeContext(doc, 'p_rel', toolsById).context.cwd,
    '/Users/me/raven/OM-1/febase/app'
  );
  assert.equal(
    resolveClientNodeContext(doc, 'p_tpl', toolsById).context.cwd,
    '/Users/me/raven/OM-1/server/api'
  );
  assert.equal(
    resolveClientNodeContext(doc, 'p_empty', toolsById).context.cwd,
    '/Users/me/raven/OM-1'
  );

  // Runtime state must not be overwritten by static fallback
  const withLive = resolveClientNodeContext(doc, 'p_rel', toolsById, {
    p_rel: {
      workflowId: 'wf1',
      nodeId: 'p_rel',
      status: 'success',
      output: '',
      resolvedContext: { cwd: '/Users/me/raven/OM-2/febase/app' },
    },
  });
  assert.equal(withLive.context.cwd, '/Users/me/raven/OM-2/febase/app');

  // Unrun parent: capabilities still includes cwd, but context.cwd is not polluted with /server/api
  const unrunDoc = {
    ...doc,
    nodes: doc.nodes.map((n) => (n.id === 'ws' ? { ...n, resolvedContext: undefined } : n)),
  };
  const unrunTpl = resolveClientNodeContext(unrunDoc, 'p_tpl', toolsById);
  assert.equal(unrunTpl.capabilities.has('cwd'), true);
  assert.equal(unrunTpl.context.cwd, undefined);
});

test('renderCommandPreview expands {{context.cwd}} inside param values and node-display formats unresolved {{context.cwd}}', async () => {
  const { renderCommandPreview } = await loadModule('src/preview.ts');
  const { resolveNodeDisplay } = await loadModule('src/node-display.ts');

  const manifest = {
    id: 'project-dir',
    name: '项目目录',
    category: '工作区',
    mode: 'oneshot',
    params: [{ key: 'path', label: '目录路径', type: 'directory', required: false }],
    command: 'cd {{shell:params.path || shell:context.cwd}}',
  };

  assert.equal(
    renderCommandPreview(
      manifest,
      { cwd: '/Users/me/raven/OM-1' },
      { path: '{{context.cwd}}/febase/app' }
    ),
    'cd /Users/me/raven/OM-1/febase/app'
  );
  assert.equal(
    renderCommandPreview(manifest, {}, { path: '{{context.cwd}}/febase/app' }),
    "cd '<上游目录>/febase/app'"
  );

  const display = resolveNodeDisplay(
    { id: 'n1', kind: 'tool', toolId: 'project-dir', title: '{{context.cwd}}' },
    { name: '项目目录' }
  );
  assert.deepEqual(display, {
    primary: '项目目录',
    detail: '上游目录',
    fullText: '项目目录 · 上游目录',
  });
});
