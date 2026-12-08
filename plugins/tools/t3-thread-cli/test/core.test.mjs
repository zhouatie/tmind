import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  extractReplyText,
  extractThreadMetadata,
  parseT3Json,
  runCli,
} from '../src/core.mjs';

test('parseT3Json parses clean and tail-embedded JSON', () => {
  assert.deepEqual(parseT3Json('{"threadId":"t1","reply":"ok"}'), {
    threadId: 't1',
    reply: 'ok',
  });
  assert.deepEqual(parseT3Json('some log line\n{"threadId":"t2","reply":"done"}\n'), {
    threadId: 't2',
    reply: 'done',
  });
});

test('extractThreadMetadata supports flat and nested thread shapes', () => {
  assert.deepEqual(
    extractThreadMetadata({
      threadId: 'abc',
      link: 'https://app.t3.codes/threads/1/abc',
    }),
    {
      t3ThreadId: 'abc',
      t3ThreadLink: 'https://app.t3.codes/threads/1/abc',
    }
  );
  assert.deepEqual(
    extractThreadMetadata({
      thread: {
        threadId: 'def',
        link: 'https://app.t3.codes/threads/1/def',
        worktreePath: '/tmp/wt',
      },
    }),
    {
      t3ThreadId: 'def',
      t3ThreadLink: 'https://app.t3.codes/threads/1/def',
      t3WorktreePath: '/tmp/wt',
    }
  );
});

test('extractReplyText handles reply, messages, and question shapes', () => {
  assert.equal(extractReplyText({ reply: 'Done!' }), 'Done!');
  assert.equal(
    extractReplyText({
      messages: [
        { role: 'user', text: 'hi' },
        { role: 'assistant', text: 'hello back' },
      ],
    }),
    'hello back'
  );
  assert.equal(
    extractReplyText({
      question: {
        question: '选择包管理器？',
        options: [{ label: 'pnpm' }, { label: 'npm' }],
      },
    }),
    '选择包管理器？\n  1. pnpm\n  2. npm'
  );
});

test('runCli start writes TMIND_CONTEXT_FILE and preserves exit code 2 (waiting)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 't3-thread-cli-test-'));
  const contextFile = path.join(tmpDir, 'ctx.json');
  const calls = [];
  let out = '';

  const exitCode = await runCli(
    ['start', '--cwd', tmpDir, '--prompt', '实现登录功能'],
    {
      contextFile,
      stdoutWrite: (s) => {
        out += s;
      },
      stderrWrite: () => {},
      runner: async (args, opts) => {
        calls.push({ args, stdinText: opts?.stdinText });
        if (args[0] === 'project') {
          return { code: 0, stdout: '', stderr: '' };
        }
        return {
          code: 2,
          stdout: JSON.stringify({
            threadId: 'thread-123',
            link: 'https://app.t3.codes/threads/env/thread-123',
            reply: '需要支持 OAuth 还是仅支持邮箱密码？',
          }),
          stderr: '',
        };
      },
    }
  );

  assert.equal(exitCode, 2);
  assert.equal(out, '需要支持 OAuth 还是仅支持邮箱密码？\n');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].args, ['thread', 'start', '--wait', '--json', tmpDir, '-']);
  assert.equal(calls[1].stdinText, '实现登录功能');

  const savedCtx = JSON.parse(fs.readFileSync(contextFile, 'utf-8'));
  assert.deepEqual(savedCtx, {
    t3ThreadId: 'thread-123',
    t3ThreadLink: 'https://app.t3.codes/threads/env/thread-123',
  });

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('runCli send calls t3 thread send and falls back to thread show when reply omitted', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 't3-thread-cli-send-'));
  const contextFile = path.join(tmpDir, 'ctx.json');
  let out = '';

  const exitCode = await runCli(
    ['send', '--thread', 'thread-123', '--message', '仅支持邮箱密码'],
    {
      contextFile,
      stdoutWrite: (s) => {
        out += s;
      },
      stderrWrite: () => {},
      runner: async (args) => {
        if (args[1] === 'send') {
          return {
            code: 0,
            stdout: JSON.stringify({ threadId: 'thread-123' }),
            stderr: '',
          };
        }
        if (args[1] === 'show') {
          return {
            code: 0,
            stdout: JSON.stringify({
              thread: {
                threadId: 'thread-123',
                link: 'https://app.t3.codes/threads/env/thread-123',
              },
              messages: [{ role: 'assistant', text: '已完成邮箱密码登录。' }],
            }),
            stderr: '',
          };
        }
        return { code: 1, stdout: '', stderr: '' };
      },
    }
  );

  assert.equal(exitCode, 0);
  assert.equal(out, '已完成邮箱密码登录。\n');
  const savedCtx = JSON.parse(fs.readFileSync(contextFile, 'utf-8'));
  assert.equal(savedCtx.t3ThreadId, 'thread-123');
  assert.equal(savedCtx.t3ThreadLink, 'https://app.t3.codes/threads/env/thread-123');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
