import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BUILTIN_CONFIG,
  loadConfig,
  parseModelSpec,
  resolveExecutionConfig,
  saveConfig,
} from '../src/config.mjs';
import { extractReplyText, extractThreadMetadata, parseT3Json } from '../src/t3.mjs';
import {
  buildClaudeArgs,
  buildCodexArgs,
  buildT3StartArgs,
  runCli,
  selectNewlyStartedT3Thread,
} from '../src/core.mjs';

test('parseModelSpec parses plain model, provider/model, and backend:model shorthands', () => {
  assert.deepEqual(parseModelSpec('gemini-4-neon'), {
    backend: '',
    provider: '',
    model: 'gemini-4-neon',
  });
  assert.deepEqual(parseModelSpec('antigravity_2/gemini-3-flash'), {
    backend: '',
    provider: 'antigravity_2',
    model: 'gemini-3-flash',
  });
  assert.deepEqual(parseModelSpec('claude:haiku'), {
    backend: 'claude',
    provider: '',
    model: 'haiku',
  });
  assert.deepEqual(parseModelSpec('t3:codex/gpt-5-mini'), {
    backend: 't3',
    provider: 'codex',
    model: 'gpt-5-mini',
  });
});

test('resolveExecutionConfig honors priority: flag > env > callerDefaults > defaultProfile', () => {
  const userConfig = {
    defaultProfile: 'balanced',
    profiles: {
      fast: {
        backend: 't3',
        provider: 'antigravity_2',
        model: 'gemini-3-flash',
        options: { effort: 'low' },
      },
      coding: {
        backend: 't3',
        provider: 'antigravity_2',
        model: 'gemini-4-neon',
        options: { effort: 'high' },
      },
    },
    callerDefaults: {
      'git-commit': 'fast',
      'git-merge': 'coding',
    },
  };

  // callerDefaults applies automatically
  const commitCfg = resolveExecutionConfig({ caller: 'git-commit' }, userConfig, {});
  assert.equal(commitCfg.profile, 'fast');
  assert.equal(commitCfg.provider, 'antigravity_2');
  assert.equal(commitCfg.model, 'gemini-3-flash');
  assert.deepEqual(commitCfg.options, { effort: 'low' });

  // explicit profile overrides callerDefault
  const overrideProfile = resolveExecutionConfig(
    { caller: 'git-commit', profile: 'coding' },
    userConfig,
    {}
  );
  assert.equal(overrideProfile.profile, 'coding');
  assert.equal(overrideProfile.model, 'gemini-4-neon');
  assert.deepEqual(overrideProfile.options, { effort: 'high' });

  // explicit model override drops incompatible profile options unless --option is also passed
  const overrideModel = resolveExecutionConfig(
    { caller: 'git-commit', model: 'codex/gpt-5-mini' },
    userConfig,
    {}
  );
  assert.equal(overrideModel.provider, 'codex');
  assert.equal(overrideModel.model, 'gpt-5-mini');
  assert.deepEqual(overrideModel.options, {});

  // forcing incompatible backend does not leak another backend's model
  const crossBackend = resolveExecutionConfig(
    { caller: 'git-commit', backend: 'claude' },
    userConfig,
    {}
  );
  assert.equal(crossBackend.backend, 'claude');
  assert.equal(crossBackend.model, '');

  // env override works when flags are absent
  const envCfg = resolveExecutionConfig(
    { caller: 'git-commit' },
    userConfig,
    { AGENT_PROFILE: 'coding' }
  );
  assert.equal(envCfg.profile, 'coding');
  assert.equal(envCfg.model, 'gemini-4-neon');
});

test('buildT3StartArgs / buildClaudeArgs / buildCodexArgs map model and options accurately', () => {
  const t3Args = buildT3StartArgs({
    cwd: '/repo',
    title: 'Commit msg',
    provider: 'antigravity_2',
    model: 'gemini-3-flash',
    options: { effort: 'low' },
  });
  assert.deepEqual(t3Args, [
    'thread',
    'start',
    '--wait',
    '--json',
    '--title',
    'Commit msg',
    '--provider',
    'antigravity_2',
    '--model',
    'gemini-3-flash',
    '--option',
    'effort=low',
    '/repo',
    '-',
  ]);

  const claudeTextArgs = buildClaudeArgs({
    mode: 'text',
    model: 'haiku',
    options: { effort: 'low' },
  });
  assert.ok(claudeTextArgs.includes('--tools'));
  assert.ok(claudeTextArgs.includes('--no-session-persistence'));
  assert.ok(claudeTextArgs.includes('--model'));
  assert.ok(claudeTextArgs.includes('haiku'));
  assert.ok(claudeTextArgs.includes('--effort'));

  const codexEditArgs = buildCodexArgs(
    {
      cwd: '/repo',
      mode: 'edit',
      addDir: '/repo/.git',
      model: 'gpt-5',
      options: { reasoningEffort: 'high' },
    },
    '/tmp/out.txt'
  );
  assert.ok(codexEditArgs.includes('workspace-write'));
  assert.ok(codexEditArgs.includes('--add-dir'));
  assert.ok(codexEditArgs.includes('/repo/.git'));
  assert.ok(codexEditArgs.includes('-m'));
  assert.ok(codexEditArgs.includes('gpt-5'));
  assert.ok(codexEditArgs.includes('model_reasoning_effort=high'));
});

test('parseT3Json, extractThreadMetadata, and extractReplyText handle nested payloads', () => {
  const parsed = parseT3Json(
    'banner\n{"thread":{"id":"th_9","link":"https://app.t3.codes/threads/e/th_9","providerInstanceId":"antigravity_2","model":"gemini-3-flash"},"reply":"feat: ok"}'
  );
  assert.deepEqual(extractThreadMetadata(parsed), {
    t3ThreadId: 'th_9',
    t3ThreadLink: 'https://app.t3.codes/threads/e/th_9',
    providerInstanceId: 'antigravity_2',
    model: 'gemini-3-flash',
  });
  assert.equal(extractReplyText(parsed), 'feat: ok');
});

test('runCli run uses callerDefaults profile from config and outputs structured JSON', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-test-'));
  const configPath = path.join(tmpDir, 'config.json');
  saveConfig(configPath, {
    ...BUILTIN_CONFIG,
    profiles: {
      ...BUILTIN_CONFIG.profiles,
      fast: {
        label: 'Fast',
        backend: 't3',
        provider: 'antigravity_2',
        model: 'gemini-3-flash',
        options: { effort: 'low' },
      },
    },
  });

  const calls = [];
  let stdout = '';
  const code = await runCli(
    ['run', '--caller', 'git-commit', '--cwd', tmpDir, '--prompt', 'gen commit', '--json'],
    {
      configPath,
      checkBinary: async (bin) => bin === 't3',
      execCmd: async (bin, args, opts) => {
        calls.push({ bin, args, opts });
        if (bin === 't3' && args[0] === 'project') {
          return { code: 0, stdout: '', stderr: '' };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            threadId: 'th_fast_1',
            link: 'https://app.t3.codes/threads/e/th_fast_1',
            providerInstanceId: 'antigravity_2',
            model: 'gemini-3-flash',
            reply: 'feat(core): support profiles',
          }),
          stderr: '',
        };
      },
      stdoutWrite: (s) => {
        stdout += s;
      },
      stderrWrite: () => {},
    }
  );

  assert.equal(code, 0);
  const startCall = calls.find((c) => c.bin === 't3' && c.args[0] === 'thread');
  assert.ok(startCall);
  assert.ok(startCall.args.includes('--provider'));
  assert.ok(startCall.args.includes('antigravity_2'));
  assert.ok(startCall.args.includes('--model'));
  assert.ok(startCall.args.includes('gemini-3-flash'));
  assert.ok(startCall.args.includes('effort=low'));

  const payload = JSON.parse(stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.profile, 'fast');
  assert.equal(payload.reply, 'feat(core): support profiles');
  assert.equal(payload.threadLink, 'https://app.t3.codes/threads/e/th_fast_1');
});

test('runCli start writes TMIND_CONTEXT_FILE and preserves exit code 2', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-start-'));
  const contextFile = path.join(tmpDir, 'context.json');
  const configPath = path.join(tmpDir, 'config.json');

  let stdout = '';
  const code = await runCli(
    ['start', '--cwd', tmpDir, '--prompt', 'build feature', '--profile', 'coding', '--model', 'antigravity_2/gemini-4-neon'],
    {
      configPath,
      contextFile,
      checkBinary: async (bin) => bin === 't3',
      execCmd: async (bin, args) => {
        if (bin === 't3' && args[0] === 'project') {
          return { code: 0, stdout: '', stderr: '' };
        }
        return {
          code: 2,
          stdout: JSON.stringify({
            threadId: 'th_code_1',
            link: 'https://app.t3.codes/threads/e/th_code_1',
            question: '选择方案 A 还是 B？',
          }),
          stderr: '',
        };
      },
      stdoutWrite: (s) => {
        stdout += s;
      },
      stderrWrite: () => {},
    }
  );

  assert.equal(code, 2);
  assert.match(stdout, /选择方案 A 还是 B/);
  const savedCtx = JSON.parse(fs.readFileSync(contextFile, 'utf-8'));
  assert.equal(savedCtx.t3ThreadId, 'th_code_1');
  assert.equal(savedCtx.t3ThreadLink, 'https://app.t3.codes/threads/e/th_code_1');
  assert.equal(savedCtx.agentProfile, 'coding');
  assert.equal(savedCtx.agentModel, 'gemini-4-neon');
});

test('runCli send forwards follow-up message and updates context file', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-send-'));
  const contextFile = path.join(tmpDir, 'context.json');
  let stdout = '';

  const code = await runCli(
    ['send', '--thread', 'th_123', '--message', '选方案 A'],
    {
      contextFile,
      execCmd: async (bin, args) => {
        assert.equal(bin, 't3');
        assert.equal(args[0], 'thread');
        assert.equal(args[1], 'send');
        return {
          code: 0,
          stdout: JSON.stringify({
            threadId: 'th_123',
            link: 'https://app.t3.codes/threads/e/th_123',
            reply: '已完成修改',
          }),
          stderr: '',
        };
      },
      stdoutWrite: (s) => {
        stdout += s;
      },
      stderrWrite: () => {},
    }
  );

  assert.equal(code, 0);
  assert.equal(stdout.trim(), '已完成修改');
  const savedCtx = JSON.parse(fs.readFileSync(contextFile, 'utf-8'));
  assert.equal(savedCtx.t3ThreadLink, 'https://app.t3.codes/threads/e/th_123');
});

test('config init / set / set-caller and profiles --format options work end-to-end', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-cfg-'));
  const configPath = path.join(tmpDir, 'config.json');

  let out = '';
  const initCode = await runCli(['config', 'init', '--json'], {
    configPath,
    checkBinary: async () => false,
    stdoutWrite: (s) => {
      out += s;
    },
    stderrWrite: () => {},
  });
  assert.equal(initCode, 0);
  assert.equal(fs.existsSync(configPath), true);

  out = '';
  const setCode = await runCli(
    ['config', 'set', 'fast', '--model', 'antigravity_2/gemini-3-flash', '--option', 'effort=low', '--json'],
    {
      configPath,
      stdoutWrite: (s) => {
        out += s;
      },
      stderrWrite: () => {},
    }
  );
  assert.equal(setCode, 0);

  const loaded = loadConfig({ configPath });
  assert.equal(loaded.config.profiles.fast.provider, 'antigravity_2');
  assert.equal(loaded.config.profiles.fast.model, 'gemini-3-flash');
  assert.deepEqual(loaded.config.profiles.fast.options, { effort: 'low' });

  out = '';
  const optCode = await runCli(['profiles', '--format', 'options'], {
    configPath,
    stdoutWrite: (s) => {
      out += s;
    },
    stderrWrite: () => {},
  });
  assert.equal(optCode, 0);
  const options = JSON.parse(out);
  assert.equal(options[0].value, '');
  assert.ok(options.some((o) => o.value === 'fast' && o.label.includes('gemini-3-flash')));
});

test('models and config read-form / write-form round-trip seamlessly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-form-'));
  const configPath = path.join(tmpDir, 'config.json');
  const t3UserdataDir = path.join(tmpDir, 't3-userdata');
  fs.mkdirSync(t3UserdataDir, { recursive: true });
  fs.writeFileSync(
    path.join(t3UserdataDir, 'settings.json'),
    JSON.stringify({
      favorites: [
        { provider: 'antigravity_2', model: 'gemini-4-neon' },
        { provider: 'antigravity_2', model: 'gemini-4-hydrogen' },
      ],
      providerInstances: {
        antigravity_2: { enabled: true, displayName: 'Antigravity' },
      },
    }),
    'utf-8'
  );

  let out = '';
  const writeCode = await runCli(
    [
      'config',
      'write-form',
      '--coding-model',
      'antigravity_2/gemini-4-neon',
      '--coding-level',
      'high',
      '--balanced-model',
      'antigravity_2/gemini-4-hydrogen',
      '--balanced-level',
      'medium',
      '--fast-model',
      'claude:haiku',
      '--fast-level',
      'low',
    ],
    {
      configPath,
      stdoutWrite: (s) => {
        out += s;
      },
      stderrWrite: () => {},
    }
  );
  assert.equal(writeCode, 0);

  const loaded = loadConfig({ configPath });
  assert.equal(loaded.config.profiles.coding.backend, 't3');
  assert.equal(loaded.config.profiles.coding.provider, 'antigravity_2');
  assert.equal(loaded.config.profiles.coding.model, 'gemini-4-neon');
  assert.deepEqual(loaded.config.profiles.coding.options, { thought_level: 'high' });
  assert.equal(loaded.config.profiles.fast.backend, 'claude');
  assert.equal(loaded.config.profiles.fast.model, 'haiku');
  assert.deepEqual(loaded.config.profiles.fast.options, { effort: 'low' });

  out = '';
  const readCode = await runCli(['config', 'read-form'], {
    configPath,
    stdoutWrite: (s) => {
      out += s;
    },
    stderrWrite: () => {},
  });
  assert.equal(readCode, 0);
  assert.deepEqual(JSON.parse(out), {
    codingModel: 'antigravity_2/gemini-4-neon',
    codingLevel: 'high',
    balancedModel: 'antigravity_2/gemini-4-hydrogen',
    balancedLevel: 'medium',
    fastModel: 'claude:haiku',
    fastLevel: 'low',
  });

  out = '';
  const modelsCode = await runCli(['models', '--format', 'options', '--include-empty'], {
    configPath,
    t3UserdataDir,
    checkBinary: async (bin) => bin === 'claude',
    stdoutWrite: (s) => {
      out += s;
    },
    stderrWrite: () => {},
  });
  assert.equal(modelsCode, 0);
  const modelOpts = JSON.parse(out);
  assert.equal(modelOpts[0].value, '');
  assert.ok(modelOpts.some((o) => o.value === 'antigravity_2/gemini-4-neon'));
  assert.ok(modelOpts.some((o) => o.value === 'claude:haiku'));
});

test('buildT3StartArgs omits --wait when wait is false', () => {
  const args = buildT3StartArgs({
    cwd: '/repo',
    wait: false,
    title: 'tmind/t3code',
    provider: 'antigravity_2',
    model: 'gemini-4-neon',
  });
  assert.equal(args.includes('--wait'), false);
  assert.deepEqual(args, [
    'thread',
    'start',
    '--json',
    '--title',
    'tmind/t3code',
    '--provider',
    'antigravity_2',
    '--model',
    'gemini-4-neon',
    '/repo',
    '-',
  ]);
});

test('runCli create starts T3 thread non-blocking, backfills link, writes context, opens URL, and pauses with code 2', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-create-'));
  const configPath = path.join(tmpDir, 'config.json');
  const contextFile = path.join(tmpDir, 'ctx.json');
  const parentOutputFile = path.join(tmpDir, 'parent.out');
  fs.writeFileSync(parentOutputFile, '{"branch":"feat/chat","cwd":"/tmp/wt"}\n', 'utf-8');

  saveConfig(configPath, {
    ...BUILTIN_CONFIG,
    profiles: {
      ...BUILTIN_CONFIG.profiles,
      coding: {
        label: 'Coding',
        backend: 't3',
        provider: 'antigravity_2',
        model: 'gemini-4-neon',
        options: { thought_level: 'high' },
      },
    },
  });

  const calls = [];
  const openedUrls = [];
  let stdout = '';
  let stderr = '';

  const code = await runCli(
    [
      'create',
      '--cwd',
      tmpDir,
      '--title',
      'feat/chat',
      '--parent-output-file',
      parentOutputFile,
      '--open',
      '--wait-continue',
    ],
    {
      configPath,
      contextFile,
      checkBinary: async (bin) => bin === 't3',
      openUrl: async (url) => {
        openedUrls.push(url);
        return true;
      },
      execCmd: async (bin, args, opts) => {
        calls.push({ bin, args, opts });
        if (args[0] === 'project' && args[1] === 'add') {
          return { code: 0, stdout: '', stderr: '' };
        }
        if (args[0] === 'thread' && args[1] === 'start') {
          // Simulate t3 thread start --json returning only threadId
          return { code: 0, stdout: JSON.stringify({ threadId: 'mcp:sess-1' }), stderr: '' };
        }
        if (args[0] === 'thread' && args[1] === 'show') {
          return {
            code: 0,
            stdout: JSON.stringify({
              thread: {
                threadId: 'mcp:sess-1',
                title: 'feat/chat',
                link: 'https://app.t3.codes/threads/env-1/mcp%3Asess-1',
                providerInstanceId: 'antigravity_2',
                model: 'gemini-4-neon',
              },
            }),
            stderr: '',
          };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
      stdoutWrite: (s) => {
        stdout += s;
      },
      stderrWrite: (s) => {
        stderr += s;
      },
    }
  );

  assert.equal(code, 2);
  assert.equal(stderr, '');
  assert.ok(stdout.includes('已创建并关联 T3 会话'));
  assert.ok(stdout.includes('https://app.t3.codes/threads/env-1/mcp%3Asess-1'));

  const startCall = calls.find((c) => c.args[0] === 'thread' && c.args[1] === 'start');
  assert.ok(startCall);
  assert.equal(startCall.args.includes('--wait'), false);
  assert.ok(startCall.args.includes('--title'));
  assert.ok(startCall.args.includes('feat/chat'));
  assert.ok(startCall.opts.stdinText.includes('请先记住背景但暂不读取其他文件'));
  assert.ok(startCall.opts.stdinText.includes('"branch":"feat/chat"'));

  assert.deepEqual(openedUrls, ['https://app.t3.codes/threads/env-1/mcp%3Asess-1']);

  const savedCtx = JSON.parse(fs.readFileSync(contextFile, 'utf-8'));
  assert.deepEqual(savedCtx, {
    t3ThreadId: 'mcp:sess-1',
    t3ThreadLink: 'https://app.t3.codes/threads/env-1/mcp%3Asess-1',
    t3ThreadTitle: 'feat/chat',
    agentProfile: 'coding',
    agentModel: 'gemini-4-neon',
    agentProvider: 'antigravity_2',
  });
});

test('runCli create --thread attaches existing thread and rejects non-t3 explicit models', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-attach-'));
  const configPath = path.join(tmpDir, 'config.json');
  const contextFile = path.join(tmpDir, 'ctx.json');
  const calls = [];
  let stdout = '';

  const attachCode = await runCli(
    ['create', '--cwd', tmpDir, '--thread', 'mcp:existing-42', '--json'],
    {
      configPath,
      contextFile,
      checkBinary: async (bin) => bin === 't3',
      execCmd: async (bin, args) => {
        calls.push({ bin, args });
        return {
          code: 0,
          stdout: JSON.stringify({
            thread: {
              threadId: 'mcp:existing-42',
              title: 'Existing Thread',
              link: 'https://app.t3.codes/threads/env-1/mcp%3Aexisting-42',
              providerInstanceId: 'antigravity_2',
              model: 'gemini-4-neon',
            },
          }),
          stderr: '',
        };
      },
      stdoutWrite: (s) => {
        stdout += s;
      },
      stderrWrite: () => {},
    }
  );

  assert.equal(attachCode, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['thread', 'show', 'mcp:existing-42', '--messages', '1', '--json']);

  const payload = JSON.parse(stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.action, 'attached');
  assert.equal(payload.waitingForInput, false);
  assert.equal(payload.threadId, 'mcp:existing-42');
  assert.equal(payload.threadLink, 'https://app.t3.codes/threads/env-1/mcp%3Aexisting-42');
  assert.equal(payload.title, 'Existing Thread');

  let errOut = '';
  const invalidModelCode = await runCli(
    ['create', '--cwd', tmpDir, '--model', 'claude:sonnet'],
    {
      configPath,
      checkBinary: async (bin) => bin === 't3',
      stdoutWrite: () => {},
      stderrWrite: (s) => {
        errOut += s;
      },
    }
  );
  assert.equal(invalidModelCode, 1);
  assert.ok(errOut.includes('仅支持 T3 模型'));
});

test('resolveExecutionConfig applies callerOverrides on default calls without overriding explicit flags', () => {
  const userConfig = {
    defaultProfile: 'balanced',
    profiles: {
      fast: {
        backend: 't3',
        provider: 'antigravity_2',
        model: 'gemini-3-flash',
        options: { thought_level: 'low' },
      },
      coding: {
        backend: 't3',
        provider: 'antigravity_2',
        model: 'gemini-4-neon',
        options: { thought_level: 'high' },
      },
    },
    callerDefaults: {
      'git-commit': 'fast',
    },
    callerOverrides: {
      'git-commit': {
        backend: 'claude',
        model: 'haiku',
        options: { effort: 'low' },
      },
      't3-thread': {
        options: { thought_level: 'xhigh' },
      },
    },
  };

  // Cross-backend caller override applies cleanly without leaking profile provider/options
  const commitCfg = resolveExecutionConfig({ caller: 'git-commit' }, userConfig, {});
  assert.equal(commitCfg.profile, 'fast');
  assert.equal(commitCfg.backend, 'claude');
  assert.equal(commitCfg.provider, '');
  assert.equal(commitCfg.model, 'haiku');
  assert.deepEqual(commitCfg.options, { effort: 'low' });

  // Explicit --profile bypasses callerOverride
  const explicitProfileCfg = resolveExecutionConfig(
    { caller: 'git-commit', profile: 'coding' },
    userConfig,
    {}
  );
  assert.equal(explicitProfileCfg.profile, 'coding');
  assert.equal(explicitProfileCfg.backend, 't3');
  assert.equal(explicitProfileCfg.provider, 'antigravity_2');
  assert.equal(explicitProfileCfg.model, 'gemini-4-neon');
  assert.deepEqual(explicitProfileCfg.options, { thought_level: 'high' });

  // Explicit --model overrides callerOverride without leaking callerOverride options
  const explicitModelCfg = resolveExecutionConfig(
    { caller: 'git-commit', model: 'codex/gpt-5-mini' },
    userConfig,
    {}
  );
  assert.equal(explicitModelCfg.provider, 'codex');
  assert.equal(explicitModelCfg.model, 'gpt-5-mini');
  assert.deepEqual(explicitModelCfg.options, {});

  // Level-only callerOverride inherits profile model/provider and overrides options
  const levelOnlyCfg = resolveExecutionConfig({ caller: 't3-thread' }, userConfig, {});
  assert.equal(levelOnlyCfg.profile, 'coding');
  assert.equal(levelOnlyCfg.backend, 't3');
  assert.equal(levelOnlyCfg.provider, 'antigravity_2');
  assert.equal(levelOnlyCfg.model, 'gemini-4-neon');
  assert.deepEqual(levelOnlyCfg.options, { thought_level: 'xhigh' });
});

test('config read-form / write-form --caller and profiles --no-default round-trip cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-caller-form-'));
  const configPath = path.join(tmpDir, 'config.json');
  saveConfig(configPath, {
    profiles: {
      fast: {
        backend: 't3',
        provider: 'antigravity_2',
        model: 'gemini-4-hydrogen',
        options: { thought_level: 'low' },
      },
      balanced: {
        backend: 't3',
        provider: 'antigravity_2',
        model: 'gemini-4-hydrogen',
        options: {},
      },
      coding: {
        backend: 't3',
        provider: 'antigravity_2',
        model: 'gemini-4-neon',
        options: { thought_level: 'high' },
      },
    },
  });

  // Initial read-form for git-commit reflects built-in callerDefault (fast) and empty overrides
  let out = '';
  let code = await runCli(['config', 'read-form', '--caller', 'git-commit'], {
    configPath,
    stdoutWrite: (s) => {
      out += s;
    },
    stderrWrite: () => {},
  });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(out), {
    profile: 'fast',
    model: '',
    level: '',
  });

  // profiles --no-default omits the synthetic default ("") option
  out = '';
  code = await runCli(['profiles', '--format', 'options', '--no-default'], {
    configPath,
    stdoutWrite: (s) => {
      out += s;
    },
    stderrWrite: () => {},
  });
  assert.equal(code, 0);
  const noDefaultOpts = JSON.parse(out);
  assert.equal(noDefaultOpts.some((o) => o.value === ''), false);
  assert.ok(noDefaultOpts.some((o) => o.value === 'coding' && o.label.includes('gemini-4-neon')));

  // Save caller profile + model + level override
  out = '';
  code = await runCli(
    [
      'config',
      'write-form',
      '--caller',
      'git-commit',
      '--profile',
      'balanced',
      '--model',
      'claude:haiku',
      '--level',
      'low',
    ],
    {
      configPath,
      stdoutWrite: (s) => {
        out += s;
      },
      stderrWrite: () => {},
    }
  );
  assert.equal(code, 0);

  // Read back caller form
  out = '';
  code = await runCli(['config', 'read-form', '--caller', 'git-commit'], {
    configPath,
    stdoutWrite: (s) => {
      out += s;
    },
    stderrWrite: () => {},
  });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(out), {
    profile: 'balanced',
    model: 'claude:haiku',
    level: 'low',
  });

  // profiles --caller reflects effective override model in the default option label
  out = '';
  code = await runCli(['profiles', '--format', 'options', '--caller', 'git-commit'], {
    configPath,
    stdoutWrite: (s) => {
      out += s;
    },
    stderrWrite: () => {},
  });
  assert.equal(code, 0);
  const callerProfileOpts = JSON.parse(out);
  assert.equal(callerProfileOpts[0].value, '');
  assert.ok(callerProfileOpts[0].label.includes('balanced · haiku'));

  // Clearing model and level deletes callerOverrides[caller] cleanly
  out = '';
  code = await runCli(
    [
      'config',
      'write-form',
      '--caller',
      'git-commit',
      '--profile',
      'fast',
      '--model',
      '',
      '--level',
      '',
    ],
    {
      configPath,
      stdoutWrite: (s) => {
        out += s;
      },
      stderrWrite: () => {},
    }
  );
  assert.equal(code, 0);
  const loadedAfterClear = loadConfig({ configPath });
  assert.equal(loadedAfterClear.config.callerDefaults['git-commit'], 'fast');
  assert.equal(loadedAfterClear.config.callerOverrides, undefined);

  // Unknown profile name fails with exit code 1
  let errMsg = '';
  code = await runCli(
    ['config', 'write-form', '--caller', 'git-commit', '--profile', 'nonexistent'],
    {
      configPath,
      stdoutWrite: () => {},
      stderrWrite: (s) => {
        errMsg += s;
      },
    }
  );
  assert.equal(code, 1);
  assert.ok(errMsg.includes('nonexistent'));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('runCli start and send default to no timeout (0) while run defaults to 300000ms and honors --timeout-ms 0', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-timeout-'));
  const configPath = path.join(tmpDir, 'config.json');
  const seenTimeouts = [];

  const mockExecCmd = async (bin, args, opts = {}) => {
    if (bin === 't3' && args[0] === 'thread' && (args[1] === 'start' || args[1] === 'send')) {
      seenTimeouts.push({ cmd: args[1], timeoutMs: opts.timeoutMs });
      return {
        code: 0,
        stdout: JSON.stringify({
          threadId: 'mcp:t-timeout',
          link: 'https://app.t3.codes/threads/env-1/mcp%3At-timeout',
          reply: 'ok',
        }),
        stderr: '',
      };
    }
    return { code: 0, stdout: '', stderr: '' };
  };

  try {
    // start defaults to unlimited (0)
    let code = await runCli(['start', '--cwd', tmpDir, '--prompt', 'long coding task'], {
      configPath,
      checkBinary: async (bin) => bin === 't3',
      execCmd: mockExecCmd,
      stdoutWrite: () => {},
      stderrWrite: () => {},
    });
    assert.equal(code, 0);

    // send defaults to unlimited (0)
    code = await runCli(['send', '--thread', 'mcp:t-timeout', '--message', 'follow up'], {
      configPath,
      checkBinary: async (bin) => bin === 't3',
      execCmd: mockExecCmd,
      stdoutWrite: () => {},
      stderrWrite: () => {},
    });
    assert.equal(code, 0);

    // run defaults to 300000ms
    code = await runCli(['run', '--cwd', tmpDir, '--prompt', 'short summary'], {
      configPath,
      checkBinary: async (bin) => bin === 't3',
      execCmd: mockExecCmd,
      stdoutWrite: () => {},
      stderrWrite: () => {},
    });
    assert.equal(code, 0);

    // explicit --timeout-ms 0 disables timeout on run, and explicit positive value overrides start
    code = await runCli(['run', '--cwd', tmpDir, '--prompt', 'no limit', '--timeout-ms', '0'], {
      configPath,
      checkBinary: async (bin) => bin === 't3',
      execCmd: mockExecCmd,
      stdoutWrite: () => {},
      stderrWrite: () => {},
    });
    assert.equal(code, 0);

    code = await runCli(['start', '--cwd', tmpDir, '--prompt', 'capped', '--timeout-ms', '45000'], {
      configPath,
      checkBinary: async (bin) => bin === 't3',
      execCmd: mockExecCmd,
      stdoutWrite: () => {},
      stderrWrite: () => {},
    });
    assert.equal(code, 0);

    assert.deepEqual(seenTimeouts, [
      { cmd: 'start', timeoutMs: 0 },
      { cmd: 'send', timeoutMs: 0 },
      { cmd: 'start', timeoutMs: 300_000 },
      { cmd: 'start', timeoutMs: 0 },
      { cmd: 'start', timeoutMs: 45_000 },
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('registered external backends, read-form --schema, write-form --stdin, and resolve work end-to-end', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-schema-'));
  const configPath = path.join(tmpDir, 'config.json');
  const toolsFile = path.join(tmpDir, 'tools.json');

  try {
    // 1. Register an external backend drop-in
    let regOut = '';
    const regCode = await runCli(
      [
        'backends',
        'register',
        'ext-agent',
        '--label',
        'Ext Agent',
        '--command',
        'echo ext-reply',
        '--models',
        'sonnet,opus',
      ],
      {
        configPath,
        stdoutWrite: (s) => {
          regOut += s;
        },
        stderrWrite: () => {},
      }
    );
    assert.equal(regCode, 0);
    assert.equal(JSON.parse(regOut).ok, true);

    // 2. Write a simulated TMIND_TOOLS_FILE with consumers & constraints
    fs.writeFileSync(
      toolsFile,
      JSON.stringify([
        {
          id: 'git-commit',
          name: 'Git 自动提交',
          category: 'Git',
          mode: 'oneshot',
          consumes: ['agent-cli'],
          configMeta: { 'agent-cli': { defaultProfile: 'fast' } },
        },
        {
          id: 't3-thread',
          name: 'T3 开发任务',
          category: 'AI',
          mode: 'oneshot',
          consumes: ['agent-cli'],
          configMeta: { 'agent-cli': { defaultProfile: 'coding', allowedBackends: ['t3'] } },
        },
        {
          id: 'ext-e2e',
          name: '外部 E2E',
          category: 'Test',
          mode: 'oneshot',
          consumes: ['agent-cli'],
          configMeta: {
            'agent-cli': { defaultProfile: 'coding', defaultBackend: 'ext-agent' },
          },
        },
      ]),
      'utf-8'
    );

    // 3. Read dynamic schema
    let schemaOut = '';
    const readCode = await runCli(['config', 'read-form', '--schema'], {
      configPath,
      env: { ...process.env, TMIND_TOOLS_FILE: toolsFile },
      t3UserdataDir: path.join(tmpDir, 'no-t3'),
      checkBinary: async (bin) => bin === 't3' || bin === 'claude',
      stdoutWrite: (s) => {
        schemaOut += s;
      },
      stderrWrite: () => {},
    });
    assert.equal(readCode, 0);
    const schema = JSON.parse(schemaOut);
    assert.equal(schema.__tmindConfigSchema, true);
    assert.equal(schema.params.length, 2);
    const callersTable = schema.params[1];
    const t3Row = callersTable.rows.find((r) => r.id === 't3-thread');
    assert.equal(t3Row.lockedColumns.backend, 'T3 Code');
    assert.equal(schema.values.callers['git-commit'].mode, 'fast');
    assert.equal(schema.values.callers['ext-e2e'].mode, 'custom');
    assert.equal(schema.values.callers['ext-e2e'].backend, 'ext-agent');
    assert.ok(
      callersTable.columns[2].optionsByDependsOn['ext-agent'].some(
        (o) => o.value === 'ext-agent:sonnet'
      )
    );

    // 4. Write via --stdin JSON
    const payload = {
      profiles: {
        coding: { backend: 'claude', model: 'claude:opus', level: 'high' },
        balanced: { backend: 'claude', model: 'claude:sonnet', level: '' },
        fast: { backend: 'claude', model: 'claude:haiku', level: 'low' },
      },
      callers: {
        'git-commit': { mode: 'fast', backend: '', model: '', level: '' },
        't3-thread': { mode: 'coding', backend: 't3', model: '', level: '' },
        'ext-e2e': {
          mode: 'custom',
          backend: 'ext-agent',
          model: 'ext-agent:sonnet',
          level: '',
        },
      },
    };
    let writeOut = '';
    const writeCode = await runCli(['config', 'write-form', '--stdin'], {
      configPath,
      env: { ...process.env, TMIND_TOOLS_FILE: toolsFile },
      readStdin: async () => JSON.stringify(payload),
      stdoutWrite: (s) => {
        writeOut += s;
      },
      stderrWrite: () => {},
    });
    assert.equal(writeCode, 0);
    assert.equal(JSON.parse(writeOut).ok, true);

    // 5. Verify resolve --caller returns exact routing
    let resExt = '';
    const resExtCode = await runCli(['resolve', '--caller', 'ext-e2e', '--json'], {
      configPath,
      checkBinary: async () => true,
      stdoutWrite: (s) => {
        resExt += s;
      },
      stderrWrite: () => {},
    });
    assert.equal(resExtCode, 0);
    const resolvedExt = JSON.parse(resExt);
    assert.equal(resolvedExt.backend, 'ext-agent');
    assert.equal(resolvedExt.model, 'sonnet');

    let resCommit = '';
    const resCommitCode = await runCli(['resolve', '--caller', 'git-commit', '--json'], {
      configPath,
      checkBinary: async () => true,
      stdoutWrite: (s) => {
        resCommit += s;
      },
      stderrWrite: () => {},
    });
    assert.equal(resCommitCode, 0);
    const resolvedCommit = JSON.parse(resCommit);
    assert.equal(resolvedCommit.profile, 'fast');
    assert.equal(resolvedCommit.backend, 'claude');
    assert.equal(resolvedCommit.model, 'haiku');

    // 6. Verify running registered external backend via agent-cli run
    let runShellCmd = '';
    let runOut = '';
    const runCode = await runCli(
      ['run', '--caller', 'ext-e2e', '--cwd', tmpDir, '--prompt', 'hello', '--json'],
      {
        configPath,
        execShell: async (cmd, opts) => {
          runShellCmd = cmd;
          assert.equal(opts.env.AGENT_BACKEND, 'ext-agent');
          assert.equal(opts.env.AGENT_MODEL, 'sonnet');
          return { code: 0, stdout: 'ext-reply\n', stderr: '' };
        },
        stdoutWrite: (s) => {
          runOut += s;
        },
        stderrWrite: () => {},
      }
    );
    assert.equal(runCode, 0);
    assert.equal(runShellCmd, 'echo ext-reply');
    assert.equal(JSON.parse(runOut).reply, 'ext-reply');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runCli run with --thread reuses existing T3 thread via t3 thread send instead of starting a new thread', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-reuse-'));
  const promptFile = path.join(tmpDir, 'prompt.md');
  fs.writeFileSync(promptFile, '第二轮巡检状态更新', 'utf-8');

  const calls = [];
  let stdout = '';
  try {
    const code = await runCli(
      [
        'run',
        '--backend',
        't3',
        '--thread',
        'thr_sup_1',
        '--prompt-file',
        promptFile,
        '--json',
      ],
      {
        checkBinary: async (bin) => bin === 't3',
        execCmd: async (bin, args, opts) => {
          calls.push({ bin, args, stdinText: opts?.stdinText });
          return {
            code: 0,
            stdout: JSON.stringify({
              threadId: 'thr_sup_1',
              link: 'https://app.t3.codes/threads/e/thr_sup_1',
              reply: '### 诊断\n正常推进中。\n\n### 决策\n- 动作：wait\n- 等待秒数：20',
            }),
            stderr: '',
          };
        },
        stdoutWrite: (s) => {
          stdout += s;
        },
        stderrWrite: () => {},
      }
    );

    assert.equal(code, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].bin, 't3');
    assert.deepEqual(calls[0].args, ['thread', 'send', '--wait', '--json', 'thr_sup_1', '-']);
    assert.equal(calls[0].stdinText, '第二轮巡检状态更新');

    const res = JSON.parse(stdout);
    assert.equal(res.ok, true);
    assert.equal(res.threadId, 'thr_sup_1');
    assert.equal(res.threadLink, 'https://app.t3.codes/threads/e/thr_sup_1');
    assert.match(res.reply, /### 诊断/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runCli send supports --prompt-file when --message is omitted', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-send-file-'));
  const promptFile = path.join(tmpDir, 'msg.md');
  fs.writeFileSync(promptFile, '来自文件的跟进消息', 'utf-8');

  let receivedStdin = '';
  let stdout = '';
  try {
    const code = await runCli(
      ['send', '--thread', 'thr_file_1', '--prompt-file', promptFile, '--json'],
      {
        execCmd: async (bin, args, opts) => {
          assert.equal(bin, 't3');
          assert.deepEqual(args, ['thread', 'send', '--wait', '--json', 'thr_file_1', '-']);
          receivedStdin = opts?.stdinText || '';
          return {
            code: 0,
            stdout: JSON.stringify({
              threadId: 'thr_file_1',
              link: 'https://app.t3.codes/threads/e/thr_file_1',
              reply: '收到',
            }),
            stderr: '',
          };
        },
        stdoutWrite: (s) => {
          stdout += s;
        },
        stderrWrite: () => {},
      }
    );

    assert.equal(code, 0);
    assert.equal(receivedStdin, '来自文件的跟进消息');
    assert.equal(JSON.parse(stdout).reply, '收到');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('registered backend with outputFormat json strips leading stdout noise and extracts result', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-ext-json-'));
  const configPath = path.join(tmpDir, 'config.json');
  const backendsDir = path.join(tmpDir, 'backends');
  fs.mkdirSync(backendsDir, { recursive: true });
  fs.writeFileSync(
    path.join(backendsDir, 'wrapped-cli.json'),
    JSON.stringify({
      id: 'wrapped-cli',
      label: 'Wrapped CLI',
      command: 'echo wrapped',
      outputFormat: 'json',
    }),
    'utf-8'
  );

  let stdout = '';
  try {
    const code = await runCli(
      ['run', '--backend', 'wrapped-cli', '--cwd', tmpDir, '--prompt', 'hello', '--json'],
      {
        configPath,
        execShell: async () => ({
          code: 0,
          stdout: 'monitor: ingest batch ok (wrapper: 1)\n{"type":"result","subtype":"success","result":"feat(core): clean reply"}\n',
          stderr: '',
        }),
        stdoutWrite: (s) => {
          stdout += s;
        },
        stderrWrite: () => {},
      }
    );

    assert.equal(code, 0);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.reply, 'feat(core): clean reply');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('custom backend can write clean reply to AGENT_OUTPUT_FILE to bypass noisy stdout', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-out-file-'));
  const configPath = path.join(tmpDir, 'config.json');

  let stdout = '';
  try {
    const code = await runCli(
      [
        'run',
        '--backend',
        'custom',
        '--custom-cmd',
        'mock-cmd',
        '--cwd',
        tmpDir,
        '--prompt',
        'hello',
        '--json',
      ],
      {
        configPath,
        execShell: async (_cmd, opts) => {
          assert.ok(opts?.env?.AGENT_OUTPUT_FILE);
          fs.writeFileSync(opts.env.AGENT_OUTPUT_FILE, 'fix(cli): reply from file\n', 'utf-8');
          return {
            code: 0,
            stdout: 'monitor: ingest batch ok (wrapper: 1)\n',
            stderr: '',
          };
        },
        stdoutWrite: (s) => {
          stdout += s;
        },
        stderrWrite: () => {},
      }
    );

    assert.equal(code, 0);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.reply, 'fix(cli): reply from file');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('selectNewlyStartedT3Thread picks newly created non-web thread and disambiguates parallel starts', () => {
  const known = new Set(['thr_old']);
  const webThread = {
    threadId: 'thr_web',
    title: 'Manual web chat',
    creationSource: 'web',
    status: 'running',
  };
  const cliThreadA = {
    threadId: 'mcp:a',
    title: '修复左侧 tab 切换问题',
    link: 'https://app.t3.codes/threads/e/mcp%3Aa',
    creationSource: 'mcp',
    providerInstanceId: 'antigravity_2',
    model: 'gemini-4-neon',
    status: 'running',
  };
  const cliThreadB = {
    threadId: 'mcp:b',
    title: '优化打包脚本',
    link: 'https://app.t3.codes/threads/e/mcp%3Ab',
    creationSource: 'mcp',
    providerInstanceId: 'antigravity_2',
    model: 'gemini-3-flash',
    status: 'running',
  };

  // Ignores web threads and old threads
  assert.equal(
    selectNewlyStartedT3Thread(
      [{ threadId: 'thr_old', creationSource: 'mcp' }, webThread],
      known,
      { prompt: 'anything' }
    ),
    null
  );

  // Single new non-web thread is selected even if title differs
  assert.equal(
    selectNewlyStartedT3Thread(
      [{ threadId: 'thr_old', creationSource: 'mcp' }, webThread, cliThreadA],
      known,
      { prompt: 'other prompt' }
    )?.threadId,
    'mcp:a'
  );

  // Multiple parallel new threads disambiguate by first line of prompt
  assert.equal(
    selectNewlyStartedT3Thread([cliThreadA, cliThreadB], known, {
      prompt: '修复左侧 tab 切换问题\n\n更多细节...',
    })?.threadId,
    'mcp:a'
  );

  // Multiple parallel new threads with identical prompt disambiguate by model
  assert.equal(
    selectNewlyStartedT3Thread(
      [
        { ...cliThreadA, title: '相同任务' },
        { ...cliThreadB, title: '相同任务' },
      ],
      known,
      { prompt: '相同任务', model: 'gemini-3-flash' }
    )?.threadId,
    'mcp:b'
  );

  // Truly ambiguous parallel threads return null instead of guessing wrong
  assert.equal(
    selectNewlyStartedT3Thread(
      [
        { ...cliThreadA, title: '相同任务', model: 'gemini-4-neon' },
        { ...cliThreadB, title: '相同任务', model: 'gemini-4-neon' },
      ],
      known,
      { prompt: '相同任务', model: 'gemini-4-neon' }
    ),
    null
  );
});

test('runCli start writes early TMIND_CONTEXT_FILE and stderr link while t3 thread start --wait is still running', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-early-link-'));
  const contextFile = path.join(tmpDir, 'context.json');
  const configPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(contextFile, JSON.stringify({ existingKey: 'keep-me' }), 'utf-8');

  let stdout = '';
  let stderr = '';
  let listCalls = 0;
  let releaseStart;
  const startGate = new Promise((resolve) => {
    releaseStart = resolve;
  });
  let earlyContextDuringRun = null;
  let stderrDuringRun = '';

  try {
    const runPromise = runCli(
      ['start', '--cwd', tmpDir, '--prompt', '为什么左边这里的tab有时候消失'],
      {
        configPath,
        contextFile,
        threadDiscoveryDelaysMs: [10, 20, 20],
        checkBinary: async (bin) => bin === 't3',
        execCmd: async (bin, args) => {
          if (bin === 't3' && args[0] === 'project') {
            return { code: 0, stdout: '', stderr: '' };
          }
          if (bin === 't3' && args[0] === 'thread' && args[1] === 'list') {
            listCalls += 1;
            if (listCalls === 1) {
              return {
                code: 0,
                stdout: JSON.stringify([
                  {
                    threadId: 'mcp:older',
                    title: 'Old thread',
                    link: 'https://app.t3.codes/threads/e/mcp%3Aolder',
                    creationSource: 'mcp',
                    status: 'completed',
                  },
                ]),
                stderr: '',
              };
            }
            return {
              code: 0,
              stdout: JSON.stringify([
                {
                  threadId: 'mcp:live-1',
                  title: '为什么左边这里的tab有时候消失',
                  link: 'https://app.t3.codes/threads/e/mcp%3Alive-1',
                  creationSource: 'mcp',
                  providerInstanceId: 'antigravity_2',
                  model: 'gemini-4-neon',
                  status: 'running',
                },
                {
                  threadId: 'mcp:older',
                  title: 'Old thread',
                  link: 'https://app.t3.codes/threads/e/mcp%3Aolder',
                  creationSource: 'mcp',
                  status: 'completed',
                },
              ]),
              stderr: '',
            };
          }
          if (bin === 't3' && args[0] === 'thread' && args[1] === 'start') {
            await startGate;
            return {
              code: 0,
              stdout: JSON.stringify({
                threadId: 'mcp:live-1',
                link: 'https://app.t3.codes/threads/e/mcp%3Alive-1',
                reply: '已定位并修复 tab 切换问题',
              }),
              stderr: '',
            };
          }
          throw new Error(`Unexpected command: ${bin} ${args.join(' ')}`);
        },
        stdoutWrite: (s) => {
          stdout += s;
        },
        stderrWrite: (s) => {
          stderr += s;
        },
      }
    );

    // Wait for early discovery to populate TMIND_CONTEXT_FILE BEFORE startGate resolves
    for (let i = 0; i < 40; i += 1) {
      const current = JSON.parse(fs.readFileSync(contextFile, 'utf-8'));
      if (current.t3ThreadLink) {
        earlyContextDuringRun = current;
        stderrDuringRun = stderr;
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.ok(earlyContextDuringRun, 'TMIND_CONTEXT_FILE should be updated while t3 thread start is still running');
    assert.equal(earlyContextDuringRun.existingKey, 'keep-me');
    assert.equal(earlyContextDuringRun.t3ThreadId, 'mcp:live-1');
    assert.equal(
      earlyContextDuringRun.t3ThreadLink,
      'https://app.t3.codes/threads/e/mcp%3Alive-1'
    );
    assert.match(stderrDuringRun, /https:\/\/app\.t3\.codes\/threads\/e\/mcp%3Alive-1/);
    assert.equal(stdout, '', 'stdout must remain clean while running');

    releaseStart();
    const code = await runPromise;
    assert.equal(code, 0);
    assert.equal(stdout.trim(), '已定位并修复 tab 切换问题');
  } finally {
    releaseStart?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runCli start preserves early-discovered thread link even if t3 thread start exits with error', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-early-fail-'));
  const contextFile = path.join(tmpDir, 'context.json');
  const configPath = path.join(tmpDir, 'config.json');

  let listCalls = 0;
  let releaseStart;
  const startGate = new Promise((resolve) => {
    releaseStart = resolve;
  });

  try {
    const runPromise = runCli(['start', '--cwd', tmpDir, '--prompt', '运行中失败的任务'], {
      configPath,
      contextFile,
      threadDiscoveryDelaysMs: [10],
      checkBinary: async (bin) => bin === 't3',
      execCmd: async (bin, args) => {
        if (bin === 't3' && args[0] === 'project') {
          return { code: 0, stdout: '', stderr: '' };
        }
        if (bin === 't3' && args[0] === 'thread' && args[1] === 'list') {
          listCalls += 1;
          if (listCalls === 1) return { code: 0, stdout: '[]', stderr: '' };
          return {
            code: 0,
            stdout: JSON.stringify([
              {
                threadId: 'mcp:fail-1',
                title: '运行中失败的任务',
                link: 'https://app.t3.codes/threads/e/mcp%3Afail-1',
                creationSource: 'mcp',
                status: 'running',
              },
            ]),
            stderr: '',
          };
        }
        if (bin === 't3' && args[0] === 'thread' && args[1] === 'start') {
          await startGate;
          return { code: 1, stdout: '', stderr: 'provider error' };
        }
        throw new Error(`Unexpected command: ${bin} ${args.join(' ')}`);
      },
      stdoutWrite: () => {},
      stderrWrite: () => {},
    });

    for (let i = 0; i < 40; i += 1) {
      if (fs.existsSync(contextFile)) {
        const cur = JSON.parse(fs.readFileSync(contextFile, 'utf-8'));
        if (cur.t3ThreadLink) break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }

    releaseStart();
    const code = await runPromise;
    assert.equal(code, 1);
    const saved = JSON.parse(fs.readFileSync(contextFile, 'utf-8'));
    assert.equal(saved.t3ThreadId, 'mcp:fail-1');
    assert.equal(saved.t3ThreadLink, 'https://app.t3.codes/threads/e/mcp%3Afail-1');
  } finally {
    releaseStart?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('config write-form / read-form maps pi driver to thinking and avoids effort fallback on unknown T3 providers', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-pi-options-'));
  const configPath = path.join(tmpDir, 'config.json');
  const t3UserdataDir = path.join(tmpDir, 't3-userdata');
  fs.mkdirSync(t3UserdataDir, { recursive: true });
  fs.writeFileSync(
    path.join(t3UserdataDir, 'settings.json'),
    JSON.stringify({
      providerInstances: {
        pi: { driver: 'pi', enabled: true },
        custom_pi: { driver: 'pi', enabled: true },
        kiro: { driver: 'kiro', enabled: true },
      },
    }),
    'utf-8'
  );

  try {
    let writeOut = '';
    const writeCode = await runCli(['config', 'write-form', '--stdin'], {
      configPath,
      t3UserdataDir,
      readStdin: async () =>
        JSON.stringify({
          profiles: {
            fast: {
              backend: 't3',
              model: 'custom_pi/deepseek-flash',
              level: 'low',
            },
          },
          callers: {
            't3-autotest': {
              mode: 'custom',
              backend: 't3',
              model: 'pi/magpie/langbase/deepseek-flash',
              level: 'high',
            },
            'kiro-caller': {
              mode: 'custom',
              backend: 't3',
              model: 'kiro/default',
              level: 'high',
            },
          },
        }),
      stdoutWrite: (s) => {
        writeOut += s;
      },
      stderrWrite: () => {},
    });
    assert.equal(writeCode, 0);
    const written = JSON.parse(writeOut);
    assert.equal(written.ok, true);
    assert.deepEqual(written.config.profiles.fast.options, { thinking: 'low' });
    assert.deepEqual(written.config.callerOverrides['t3-autotest'], {
      backend: 't3',
      provider: 'pi',
      model: 'magpie/langbase/deepseek-flash',
      options: { thinking: 'high' },
    });
    assert.deepEqual(written.config.callerOverrides['kiro-caller'], {
      backend: 't3',
      provider: 'kiro',
      model: 'default',
    });

    let readCallerOut = '';
    const readCallerCode = await runCli(['config', 'read-form', '--caller', 't3-autotest'], {
      configPath,
      t3UserdataDir,
      stdoutWrite: (s) => {
        readCallerOut += s;
      },
      stderrWrite: () => {},
    });
    assert.equal(readCallerCode, 0);
    assert.deepEqual(JSON.parse(readCallerOut), {
      profile: 'balanced',
      model: 'pi/magpie/langbase/deepseek-flash',
      level: 'high',
    });

    let resolveOut = '';
    const resolveCode = await runCli(['resolve', '--caller', 't3-autotest', '--json'], {
      configPath,
      checkBinary: async () => true,
      stdoutWrite: (s) => {
        resolveOut += s;
      },
      stderrWrite: () => {},
    });
    assert.equal(resolveCode, 0);
    const resolved = JSON.parse(resolveOut);
    assert.equal(resolved.provider, 'pi');
    assert.equal(resolved.model, 'magpie/langbase/deepseek-flash');
    assert.deepEqual(resolved.options, { thinking: 'high' });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
