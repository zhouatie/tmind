import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/core.mjs';
import {
  formatDeviceOptions,
  inferPlatformFromDeviceId,
  parseAdbDevicesOutput,
  parseSimctlDevicesJson,
} from '../src/devices.mjs';

function makeTmpDir(prefix = 't3-autotest-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createRunner(tmpDir, extraDeps = {}) {
  const configPath = path.join(tmpDir, 'config', 'config.json');
  const playbooksDir = path.join(tmpDir, 'config', 'playbooks');
  return async (argv, callDeps = {}) => {
    let stdout = '';
    let stderr = '';
    const code = await main(argv, {
      configPath,
      playbooksDir,
      env: { ...process.env, ...(extraDeps.env || {}), ...(callDeps.env || {}) },
      stdoutWrite: (s) => {
        stdout += s;
      },
      stderrWrite: (s) => {
        stderr += s;
      },
      ...extraDeps,
      ...callDeps,
    });
    return { code, stdout, stderr, configPath, playbooksDir };
  };
}

test('playbooks register (.json and .md), list options, show, and remove', async () => {
  const tmp = makeTmpDir();
  const run = createRunner(tmp);

  const jsonSrc = path.join(tmp, 'sample-app.json');
  fs.writeFileSync(
    jsonSrc,
    JSON.stringify({
      id: 'sample-app',
      name: 'Sample App',
      description: 'Sample domain instructions',
      platforms: ['ios', 'android'],
      defaultTargets: { ios: 'com.example.ios', android: 'com.example.android' },
      prompt: 'Always open deeplink sample://home first.',
    }),
    'utf-8'
  );

  const mdSrc = path.join(tmp, 'web-guide.md');
  fs.writeFileSync(
    mdSrc,
    `---\nid: web-guide\nname: Web Guide\ndescription: Markdown playbook\nplatforms: web\n---\n\nCheck console errors before asserting.`,
    'utf-8'
  );

  const reg1 = await run(['playbooks', 'register', '--file', jsonSrc]);
  assert.equal(reg1.code, 0, reg1.stderr);
  assert.equal(JSON.parse(reg1.stdout).id, 'sample-app');

  const reg2 = await run(['playbooks', 'register', '--file', mdSrc]);
  assert.equal(reg2.code, 0, reg2.stderr);
  assert.equal(JSON.parse(reg2.stdout).id, 'web-guide');

  const listOpt = await run([
    'playbooks',
    'list',
    '--format',
    'options',
    '--include-default',
  ]);
  assert.equal(listOpt.code, 0);
  const options = JSON.parse(listOpt.stdout);
  assert.equal(options[0].value, '');
  assert.equal(options[1].value, 'none');
  assert.ok(options.some((o) => o.value === 'sample-app'));
  assert.ok(options.some((o) => o.value === 'web-guide'));

  const showRes = await run(['playbooks', 'show', 'sample-app']);
  assert.equal(showRes.code, 0);
  assert.match(JSON.parse(showRes.stdout).prompt, /sample:\/\/home/);

  const rmRes = await run(['playbooks', 'remove', 'web-guide']);
  assert.equal(rmRes.code, 0);
  assert.equal(JSON.parse(rmRes.stdout).removed, true);
});

test('config read-form --schema and write-form --stdin roundtrip', async () => {
  const tmp = makeTmpDir();
  const run = createRunner(tmp);

  const pbSrc = path.join(tmp, 'my-domain.json');
  fs.writeFileSync(
    pbSrc,
    JSON.stringify({ id: 'my-domain', name: 'My Domain', prompt: 'Use test account A.' }),
    'utf-8'
  );
  await run(['playbooks', 'register', '--file', pbSrc]);

  const writeRes = await run(['config', 'write-form', '--stdin'], {
    stdinText: JSON.stringify({
      defaultPlaybook: 'my-domain',
      defaultPlatform: 'ios',
      systemPrompt: 'Always capture screenshot after tap.',
      promptFiles: '/tmp/a.md\n/tmp/b.md',
      orchestrateCases: false,
      defaultTimeoutMinutes: 30,
    }),
  });
  assert.equal(writeRes.code, 0, writeRes.stderr);

  const readRes = await run(['config', 'read-form', '--schema']);
  assert.equal(readRes.code, 0);
  const form = JSON.parse(readRes.stdout);
  assert.equal(form.values.defaultPlaybook, 'my-domain');
  assert.equal(form.values.defaultPlatform, 'ios');
  assert.equal(form.values.systemPrompt, 'Always capture screenshot after tap.');
  assert.equal(form.values.promptFiles, '/tmp/a.md\n/tmp/b.md');
  assert.equal(form.values.orchestrateCases, false);
  assert.equal(form.values.defaultTimeoutMinutes, 30);
  assert.ok(Array.isArray(form.params));
  assert.ok(form.optionsByKey.defaultPlaybook.some((o) => o.value === 'my-domain'));
});

test('devices parsing for iOS simctl and Android adb', () => {
  const simJson = JSON.stringify({
    devices: {
      'com.apple.CoreSimulator.SimRuntime.iOS-18-2': [
        { udid: '3F226612-C5BB-44A3-B0C7-18A230000694', name: 'iPhone 16 Pro', state: 'Booted', isAvailable: true },
        { udid: 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE', name: 'iPhone 15', state: 'Shutdown', isAvailable: true },
      ],
      'com.apple.CoreSimulator.SimRuntime.watchOS-11-0': [
        { udid: 'WATCH-1', name: 'Apple Watch', state: 'Shutdown', isAvailable: true },
      ],
    },
  });
  const iosDevs = parseSimctlDevicesJson(simJson);
  assert.equal(iosDevs.length, 2);
  assert.equal(iosDevs[0].booted, true);
  assert.equal(iosDevs[0].osVersion, 'iOS 18.2');

  const adbRaw = `List of devices attached
emulator-5554          device product:sdk_gphone model:Pixel_8 device:emu64a
R58N12345              device product:b0q model:SM_S9080
`;
  const androidDevs = parseAdbDevicesOutput(adbRaw);
  assert.equal(androidDevs.length, 2);
  assert.equal(androidDevs[0].kind, 'emulator');
  assert.equal(androidDevs[1].kind, 'device');

  const opts = formatDeviceOptions([...iosDevs, ...androidDevs], { includeAuto: true });
  assert.equal(opts[0].value, '');
  // Booted devices come first
  assert.equal(opts[1].value, '3F226612-C5BB-44A3-B0C7-18A230000694');
  assert.equal(inferPlatformFromDeviceId('3F226612-C5BB-44A3-B0C7-18A230000694'), 'ios');
  assert.equal(inferPlatformFromDeviceId('emulator-5554'), 'android');
});

test('run --dry-run injects playbook, global prompt, envNotes, and respects --playbook none', async () => {
  const tmp = makeTmpDir();
  const run = createRunner(tmp);

  const pbFile = path.join(tmp, 'domain.json');
  fs.writeFileSync(
    pbFile,
    JSON.stringify({
      id: 'domain',
      name: 'Domain Pack',
      defaultTargets: { ios: 'com.acme.ios' },
      prompt: 'DOMAIN_SECRET_RULE: open acme://debug first.',
    }),
    'utf-8'
  );
  await run(['playbooks', 'register', '--file', pbFile]);
  await run(['config', 'write-form', '--stdin'], {
    stdinText: JSON.stringify({
      defaultPlaybook: 'domain',
      systemPrompt: 'GLOBAL_RULE: never skip screenshots.',
    }),
  });

  const dry1 = await run([
    'run',
    '--cwd',
    tmp,
    '--platform',
    'ios',
    '--device',
    '3F226612-C5BB-44A3-B0C7-18A230000694',
    '--metro-port',
    '8085',
    '--env-notes',
    'Metro already running on 8085',
    '--cases',
    'Verify highlight color on mention input',
    '--dry-run',
  ]);
  assert.equal(dry1.code, 0, dry1.stderr);
  const out1 = JSON.parse(dry1.stdout);
  assert.equal(out1.playbook, 'domain');
  assert.equal(out1.target, 'com.acme.ios');
  assert.match(out1.prompt, /DOMAIN_SECRET_RULE/);
  assert.match(out1.prompt, /GLOBAL_RULE/);
  assert.match(out1.prompt, /device_open/);
  assert.match(out1.prompt, /8085/);

  const dry2 = await run([
    'run',
    '--cwd',
    tmp,
    '--platform',
    'web',
    '--playbook',
    'none',
    '--target',
    'http://127.0.0.1:3000',
    '--dry-run',
  ]);
  assert.equal(dry2.code, 0);
  const out2 = JSON.parse(dry2.stdout);
  assert.equal(out2.playbook, '');
  assert.doesNotMatch(out2.prompt, /DOMAIN_SECRET_RULE/);
  assert.match(out2.prompt, /preview_open/);
});

test('run orchestrates multi-case tree in a single T3 thread and updates progress tree & context', async () => {
  const tmp = makeTmpDir();
  const contextFile = path.join(tmp, 'tmind-context.json');
  const treeFile = path.join(tmp, 'cases.tree.json');
  fs.writeFileSync(
    treeFile,
    JSON.stringify({
      version: 1,
      root: {
        id: 'root',
        title: 'Smoke Suite',
        kind: 'suite',
        children: [
          {
            id: 'case-1',
            title: 'Login Flow',
            kind: 'case',
            enabled: true,
            children: [
              { id: 'step-1a', title: 'Open login page', kind: 'step', enabled: true },
              { id: 'step-1b', title: 'Assert logged in', kind: 'assert', enabled: true },
            ],
          },
          {
            id: 'case-2',
            title: 'Publish Note',
            kind: 'case',
            enabled: true,
            children: [
              { id: 'step-2a', title: 'Type @mention', kind: 'step', enabled: true },
            ],
          },
          {
            id: 'case-3',
            title: 'Disabled Case',
            kind: 'case',
            enabled: false,
            children: [{ id: 'step-3a', title: 'Should skip', kind: 'step', enabled: true }],
          },
        ],
      },
    }),
    'utf-8'
  );

  const calls = [];
  const mockExecCmd = async (cmd, args, opts) => {
    calls.push({ cmd, args, stdinText: opts.stdinText });
    if (args[0] === 'start') {
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          exitCode: 0,
          threadId: 'thread-abc',
          threadLink: 't3://thread/abc',
          threadTitle: 'T3 Test Run',
          reply:
            'Case 1 passed.\n<!-- T3_AUTOTEST_CASE_RESULT {"caseId":"case-1","status":"passed","nodes":{"step-1a":"passed","step-1b":"passed"}} -->',
        }),
        stderr: '',
      };
    }
    if (args[0] === 'send' && calls.length === 2) {
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          exitCode: 0,
          threadId: 'thread-abc',
          threadLink: 't3://thread/abc',
          reply:
            'Case 2 passed.\n<!-- T3_AUTOTEST_CASE_RESULT {"caseId":"case-2","status":"passed","nodes":{"step-2a":"passed"}} -->',
        }),
        stderr: '',
      };
    }
    return {
      code: 0,
      stdout: JSON.stringify({
        ok: true,
        exitCode: 0,
        threadId: 'thread-abc',
        threadLink: 't3://thread/abc',
        reply: 'Final summary: 3/3 passed.',
      }),
      stderr: '',
    };
  };

  const run = createRunner(tmp, {
    execCmd: mockExecCmd,
    env: { TMIND_CONTEXT_FILE: contextFile },
  });

  const res = await run([
    'run',
    '--cwd',
    tmp,
    '--platform',
    'ios',
    '--tree-file',
    treeFile,
  ]);
  assert.equal(res.code, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.t3ThreadId, 'thread-abc');
  assert.equal(out.t3ThreadLink, 't3://thread/abc');
  assert.equal(out.treeStats.total, 3);
  assert.equal(out.treeStats.passed, 3);
  assert.equal(out.treeStats.skipped, 1);
  assert.ok(fs.existsSync(out.reportPath));

  // Should have 3 calls: start (case-1), send (case-2), send (finalize)
  assert.equal(calls.length, 3);
  assert.equal(calls[0].args[0], 'start');
  assert.ok(calls[0].args.includes('--backend'));
  assert.ok(calls[0].args.includes('t3'));
  assert.equal(calls[1].args[0], 'send');
  assert.ok(calls[1].args.includes('thread-abc'));

  const ctx = JSON.parse(fs.readFileSync(contextFile, 'utf-8'));
  assert.equal(ctx.t3ThreadId, 'thread-abc');
  assert.equal(ctx.t3AutotestStatus, 'passed');

  // Verify follow-up works on the same thread
  const followRes = await run([
    'follow-up',
    '--cwd',
    tmp,
    '--thread',
    'thread-abc',
    '--message',
    'Re-check dark mode',
    '--tree-file',
    out.treeViewFile,
  ]);
  assert.equal(followRes.code, 0);
  assert.equal(calls.length, 4);
  assert.equal(calls[3].args[0], 'send');
});
