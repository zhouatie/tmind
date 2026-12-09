import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../dist/index.js';

test('server supports POST /api/tools/:id/options and GET/POST /api/tools/:id/config', async () => {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-tool-cfg-api-'));
  const storeFile = path.join(tmpDir, 'plugin-cfg.json');
  process.env.TMIND_HOME = tmpDir;

  let server;
  try {
    server = await startServer({ port: 0, host: '127.0.0.1', workspaceCwd: tmpDir });
    const base = server.url;

    const installRes = await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'cfg-demo',
          name: 'Cfg Demo',
          category: 'Test',
          mode: 'oneshot',
          command: 'echo ok',
          params: [
            {
              key: 'preset',
              label: 'Preset',
              type: 'select',
              optionsCommand: `printf '%s' '[{"label":"Alpha","value":"alpha"},{"label":"Beta","value":"beta"}]'`,
            },
          ],
          configure: {
            title: 'Cfg Demo Settings',
            params: [
              {
                key: 'active',
                label: 'Active',
                type: 'select',
                optionsCommand: `printf '%s' '[{"label":"Alpha","value":"alpha"},{"label":"Beta","value":"beta"}]'`,
              },
            ],
            readCommand: `cat ${JSON.stringify(storeFile)} 2>/dev/null || echo '{"active":"alpha"}'`,
            saveCommand: `node -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({ active: process.argv[2] }))' ${JSON.stringify(storeFile)} {{shell:params.active}}`,
          },
        },
      }),
    });
    assert.equal(installRes.status, 200);

    // Dynamic options for node params
    const optsRes = await fetch(`${base}/api/tools/cfg-demo/options`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'params' }),
    });
    assert.equal(optsRes.status, 200);
    const optsJson = await optsRes.json();
    assert.deepEqual(optsJson.optionsByKey.preset, [
      { label: 'Alpha', value: 'alpha' },
      { label: 'Beta', value: 'beta' },
    ]);

    // Read tool config
    const cfgGet1 = await fetch(`${base}/api/tools/cfg-demo/config`);
    assert.equal(cfgGet1.status, 200);
    const cfg1 = await cfgGet1.json();
    assert.deepEqual(cfg1.values, { active: 'alpha' });
    assert.equal(cfg1.optionsByKey.active.length, 2);

    // Save tool config
    const cfgSave = await fetch(`${base}/api/tools/cfg-demo/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ params: { active: 'beta' } }),
    });
    assert.equal(cfgSave.status, 200);
    const savedJson = await cfgSave.json();
    assert.equal(savedJson.ok, true);

    // Verify persisted value
    const cfgGet2 = await fetch(`${base}/api/tools/cfg-demo/config`);
    assert.equal(cfgGet2.status, 200);
    const cfg2 = await cfgGet2.json();
    assert.deepEqual(cfg2.values, { active: 'beta' });

    // Install a config-only tool (mode: "config") and verify it can be configured but not added as a node
    const cfgOnlyInstall = await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'cfg-only',
          name: 'Cfg Only',
          category: 'Test',
          mode: 'config',
          configure: {
            params: [{ key: 'k', label: 'K', type: 'text' }],
            readCommand: 'echo \'{"k":"v1"}\'',
            saveCommand: 'echo {{shell:params.k}}',
          },
        },
      }),
    });
    assert.equal(cfgOnlyInstall.status, 200);

    const cfgOnlyGet = await fetch(`${base}/api/tools/cfg-only/config`);
    assert.equal(cfgOnlyGet.status, 200);
    const cfgOnlyJson = await cfgOnlyGet.json();
    assert.deepEqual(cfgOnlyJson.values, { k: 'v1' });

    const wfRes = await fetch(`${base}/api/workflows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Config Tool Rejection Test' }),
    });
    assert.equal(wfRes.status, 201);
    const wfPayload = await wfRes.json();
    const wf = wfPayload.workflow || wfPayload;
    const rootNode = wf.nodes.find((n) => n.kind === 'root');

    const addNodeRes = await fetch(`${base}/api/workflows/${wf.id}/nodes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        parentId: rootNode.id,
        toolId: 'cfg-only',
        params: {},
        autoRun: false,
      }),
    });
    assert.equal(addNodeRes.status, 400);
  } finally {
    if (server) await server.close();
    if (prevHome === undefined) delete process.env.TMIND_HOME;
    else process.env.TMIND_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
