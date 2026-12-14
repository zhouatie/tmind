import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeFailureFingerprint,
  extractJsonObject,
  isDangerousShellCommand,
  isPipelineHealthyAndDone,
  parseCliArgs,
} from '../src/core.mjs';

test('isDangerousShellCommand blocks destructive commands and allows lightweight repairs', () => {
  assert.ok(isDangerousShellCommand('rm -rf /'));
  assert.ok(isDangerousShellCommand('rm -rf ~'));
  assert.ok(isDangerousShellCommand('git push origin main --force'));
  assert.ok(isDangerousShellCommand('dd if=/dev/zero of=/dev/disk0'));
  assert.equal(isDangerousShellCommand('rm -f .git/index.lock'), null);
  assert.equal(isDangerousShellCommand('lsof -ti:3000 | xargs kill -9'), null);
  assert.equal(isDangerousShellCommand('pnpm install'), null);
});

test('extractJsonObject parses raw JSON, agent-cli envelope, and markdown fences', () => {
  assert.deepEqual(extractJsonObject('{"diagnosis":"ok","action":"complete"}'), {
    diagnosis: 'ok',
    action: 'complete',
  });

  assert.deepEqual(
    extractJsonObject(
      JSON.stringify({
        ok: true,
        reply: '```json\n{"diagnosis":"test failed","action":"follow_up","nodeId":"n1"}\n```',
      })
    ),
    {
      diagnosis: 'test failed',
      action: 'follow_up',
      nodeId: 'n1',
    }
  );
});

test('isPipelineHealthyAndDone detects treeView failures even when node exited with success', () => {
  assert.equal(
    isPipelineHealthyAndDone({
      nodes: [
        { id: 'root', kind: 'root', status: 'success' },
        {
          id: 'n1',
          kind: 'tool',
          status: 'success',
          treeViewSummary: { stats: { passed: 2, failed: 0, blocked: 0 } },
        },
      ],
    }),
    true
  );

  assert.equal(
    isPipelineHealthyAndDone({
      nodes: [
        { id: 'root', kind: 'root', status: 'success' },
        {
          id: 'n1',
          kind: 'tool',
          status: 'success',
          treeViewSummary: { stats: { passed: 1, failed: 1, blocked: 0 } },
        },
      ],
    }),
    false
  );
});

test('computeFailureFingerprint stabilizes timestamps and differentiates errors', () => {
  const fp1 = computeFailureFingerprint({
    nodes: [
      {
        id: 't1',
        kind: 'tool',
        status: 'failed',
        exitCode: 1,
        outputTail: '2026-12-13T10:00:00Z Error: login timeout in 1200ms',
      },
    ],
  });
  const fp2 = computeFailureFingerprint({
    nodes: [
      {
        id: 't1',
        kind: 'tool',
        status: 'failed',
        exitCode: 1,
        outputTail: '2026-12-13T10:05:12Z Error: login timeout in 1540ms',
      },
    ],
  });
  const fp3 = computeFailureFingerprint({
    nodes: [
      {
        id: 't1',
        kind: 'tool',
        status: 'failed',
        exitCode: 1,
        outputTail: '2026-12-13T10:05:12Z Error: checkout 500',
      },
    ],
  });
  assert.ok(fp1);
  assert.equal(fp1, fp2);
  assert.notEqual(fp1, fp3);
});

test('parseCliArgs parses watch flags cleanly', () => {
  const parsed = parseCliArgs([
    'watch',
    '--server',
    'http://127.0.0.1:3456',
    '--workflow=wf_1',
    '--run',
    'run_1',
  ]);
  assert.equal(parsed.subcommand, 'watch');
  assert.equal(parsed.flags.server, 'http://127.0.0.1:3456');
  assert.equal(parsed.flags.workflow, 'wf_1');
  assert.equal(parsed.flags.run, 'run_1');
});
