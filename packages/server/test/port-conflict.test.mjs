import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { startServer } from '../dist/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const cliEntry = path.resolve(__dirname, '../../cli/dist/index.js');

function runCli(args, { env = {} } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [cliEntry, ...args],
      {
        env: { ...process.env, ...env },
        timeout: 15_000,
      },
      (err, stdout, stderr) => {
        if (err) {
          resolve({
            code: typeof err.code === 'number' ? err.code : 1,
            stdout,
            stderr,
          });
          return;
        }
        resolve({ code: 0, stdout, stderr });
      }
    );
  });
}

function listenMockHttp(host, port = 0) {
  const server = http.createServer((req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        message: `Route ${req.method}:${req.url} not found`,
        error: 'Not Found',
        statusCode: 404,
      })
    );
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        close: () =>
          new Promise((r) => {
            server.close(() => r());
            server.closeAllConnections?.();
          }),
      });
    });
  });
}

test('startServer on 0.0.0.0 rejects when 127.0.0.1 already has another service', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-port-conflict-'));
  const prevHome = process.env.TMIND_HOME;
  process.env.TMIND_HOME = tmpDir;
  const mock = await listenMockHttp('127.0.0.1');
  try {
    await assert.rejects(
      () => startServer({ host: '0.0.0.0', port: mock.port, workspaceCwd: tmpDir }),
      (err) => {
        assert.equal(err?.code, 'EADDRINUSE');
        assert.match(err.message, /端口/);
        return true;
      }
    );
  } finally {
    await mock.close();
    if (prevHome === undefined) delete process.env.TMIND_HOME;
    else process.env.TMIND_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('startServer on 127.0.0.1 rejects when 0.0.0.0 already has another service', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-wildcard-conflict-'));
  const prevHome = process.env.TMIND_HOME;
  process.env.TMIND_HOME = tmpDir;
  const mock = await listenMockHttp('0.0.0.0');
  try {
    await assert.rejects(
      () => startServer({ host: '127.0.0.1', port: mock.port, workspaceCwd: tmpDir }),
      (err) => {
        assert.equal(err?.code, 'EADDRINUSE');
        assert.match(err.message, /端口/);
        return true;
      }
    );
  } finally {
    await mock.close();
    if (prevHome === undefined) delete process.env.TMIND_HOME;
    else process.env.TMIND_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('startServer on 0.0.0.0 guards 127.0.0.1 against later hijacking and serves HTTP + WS', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-loopback-guard-'));
  const prevHome = process.env.TMIND_HOME;
  process.env.TMIND_HOME = tmpDir;
  let server;
  try {
    server = await startServer({ host: '0.0.0.0', port: 0, workspaceCwd: tmpDir });
    assert.equal(server.url, `http://127.0.0.1:${server.port}`);

    const healthRes = await fetch(`${server.url}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.service, 'tmind');
    assert.equal(health.pid, process.pid);

    // WebSocket connection over /ws works on loopback
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
      ws.once('open', () => {
        ws.close();
        resolve();
      });
      ws.once('error', reject);
    });

    // Another process attempting to bind 127.0.0.1:<port> later must be rejected with EADDRINUSE
    await new Promise((resolve, reject) => {
      const intruder = net.createServer();
      intruder.once('error', (err) => {
        try {
          assert.equal(err.code, 'EADDRINUSE');
          resolve();
        } catch (assertionErr) {
          reject(assertionErr);
        }
      });
      intruder.listen(server.port, '127.0.0.1', () => {
        intruder.close(() => {
          reject(new Error('Expected 127.0.0.1 bind to fail with EADDRINUSE'));
        });
      });
    });
  } finally {
    if (server) await server.close();
    if (prevHome === undefined) delete process.env.TMIND_HOME;
    else process.env.TMIND_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('tmind ctl ensure-server detects non-tmind service occupying port instead of spawning duplicate server', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-ctl-occupied-'));
  const mock = await listenMockHttp('127.0.0.1');
  try {
    const targetUrl = `http://127.0.0.1:${mock.port}`;
    const res = await runCli(['ctl', '--server', targetUrl, 'ensure-server'], {
      env: { TMIND_HOME: tmpDir, TMIND_SERVER_URL: '' },
    });
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /已被其他非 tmind 服务占用或劫持/);
    assert.match(res.stderr, /HTTP 404/);
    // Should fail fast without trying to spawn a background tmind server
    assert.equal(fs.existsSync(path.join(tmpDir, 'server.log')), false);
  } finally {
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('tmind CLI and core default port is 5456', async () => {
  const { DEFAULT_SERVER_PORT } = await import('../../core/dist/index.js');
  const { resolveControlServerUrl } = await import('../../cli/dist/ctl-helpers.js');
  assert.equal(DEFAULT_SERVER_PORT, 5456);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-default-port-'));
  const prevHome = process.env.TMIND_HOME;
  const prevUrl = process.env.TMIND_SERVER_URL;
  process.env.TMIND_HOME = tmpDir;
  delete process.env.TMIND_SERVER_URL;
  try {
    assert.equal(resolveControlServerUrl(), 'http://127.0.0.1:5456');
    const helpRes = await runCli(['--help'], {
      env: { TMIND_HOME: tmpDir, TMIND_SERVER_URL: '' },
    });
    assert.equal(helpRes.code, 0);
    assert.match(helpRes.stdout, /-p, --port <port>.*default: "5456"/);
  } finally {
    if (prevHome === undefined) delete process.env.TMIND_HOME;
    else process.env.TMIND_HOME = prevHome;
    if (prevUrl === undefined) delete process.env.TMIND_SERVER_URL;
    else process.env.TMIND_SERVER_URL = prevUrl;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
