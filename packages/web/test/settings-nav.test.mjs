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

function makeTool(id, mode, order) {
  return {
    manifest: {
      id,
      name: id,
      category: 'Test',
      mode,
      command: mode === 'config' ? '' : 'echo ok',
      configure: {
        ...(order !== undefined ? { order } : {}),
        params: [{ key: 'k', label: 'K', type: 'text' }],
        saveCommand: 'echo ok',
      },
    },
    sourcePath: `/tmp/${id}.json`,
    scope: 'global',
  };
}

test('groupSettingsTools sorts global and plugin tabs by configure.order while preserving relative order on ties', async () => {
  const mod = await loadModule('src/settings-nav.ts');

  const tools = [
    makeTool('midscene', 'oneshot', 100),
    makeTool('device-pool', 'config'),
    makeTool('t3-autotest', 'oneshot'),
    makeTool('agent-cli', 'config', -1),
    makeTool('supervisor', 'supervisor'),
    {
      manifest: {
        id: 'no-configure',
        name: 'no-configure',
        category: 'Test',
        mode: 'oneshot',
        command: 'echo ok',
      },
      sourcePath: '/tmp/no-configure.json',
      scope: 'global',
    },
  ];

  const grouped = mod.groupSettingsTools(tools);
  assert.deepEqual(
    grouped.globalTools.map((t) => t.manifest.id),
    ['agent-cli', 'device-pool']
  );
  assert.deepEqual(
    grouped.pluginTools.map((t) => t.manifest.id),
    ['t3-autotest', 'supervisor', 'midscene']
  );
  assert.deepEqual(
    grouped.orderedTools.map((t) => t.manifest.id),
    ['agent-cli', 'device-pool', 't3-autotest', 'supervisor', 'midscene']
  );
});
