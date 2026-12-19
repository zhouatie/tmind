import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildRunReportMarkdown, formatDuration, main } from '../src/core.mjs';
import {
  runParallelCasePool,
  selectInheritedDeviceSlots,
} from '../src/parallel.mjs';
import {
  formatDeviceOptions,
  inferPlatformFromDeviceId,
  parseAdbDevicesOutput,
  parseSimctlDevicesJson,
} from '../src/devices.mjs';
import {
  extractLearningsFromReply,
  sanitizeSensitiveText,
} from '../src/knowledge.mjs';
import {
  formatTokenCount,
  readT3ThreadsTokenUsage,
} from '../src/usage.mjs';

function makeTmpDir(prefix = 't3-autotest-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createRunner(tmpDir, extraDeps = {}) {
  const configPath = path.join(tmpDir, 'config', 'config.json');
  const playbooksDir = path.join(tmpDir, 'config', 'playbooks');
  const knowledgeDir = path.join(tmpDir, 'config', 'knowledge');
  return async (argv, callDeps = {}) => {
    let stdout = '';
    let stderr = '';
    const code = await main(argv, {
      configPath,
      playbooksDir,
      knowledgeDir,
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
    return { code, stdout, stderr, configPath, playbooksDir, knowledgeDir };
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
  assert.equal(typeof out.durationMs, 'number');
  assert.equal(typeof out.timing?.totalMs, 'number');
  assert.equal(out.timing.cases.length, 2);
  const singleReportMd = fs.readFileSync(out.reportPath, 'utf-8');
  assert.match(singleReportMd, /- \*\*总耗时\*\*:/);
  assert.match(singleReportMd, /## 耗时拆解/);
  assert.match(singleReportMd, /## 场景耗时明细（按耗时降序）/);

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

test('run executes decoupled case groups in parallel across MBP and Mac mini devices with flaky retry & lease release', async () => {
  const tmp = makeTmpDir();
  const contextFile = path.join(tmp, 'tmind-context.json');
  const treeFile = path.join(tmp, 'batch.tree.json');
  fs.writeFileSync(
    treeFile,
    JSON.stringify({
      version: 1,
      root: {
        id: 'root',
        title: 'Batch Regression',
        kind: 'suite',
        children: [
          {
            id: 'case-1',
            title: 'Feed Flow',
            kind: 'case',
            enabled: true,
            children: [
              { id: 'c1-s1', title: 'Step 1', kind: 'step', enabled: true },
              { id: 'c1-s2', title: 'Step 2', kind: 'assert', enabled: true },
            ],
          },
          {
            id: 'case-2',
            title: 'Search Flow',
            kind: 'case',
            enabled: true,
            children: [
              { id: 'c2-s1', title: 'Step 1', kind: 'step', enabled: true },
              { id: 'c2-s2', title: 'Step 2', kind: 'assert', enabled: true },
            ],
          },
          {
            id: 'case-3',
            title: 'Profile Flow',
            kind: 'case',
            enabled: true,
            children: [{ id: 'c3-s1', title: 'Step 1', kind: 'step', enabled: true }],
          },
        ],
      },
    }),
    'utf-8'
  );

  let releasedLeaseId = '';
  let threadSeq = 0;
  let case2Attempts = 0;
  const caseExecutedByThread = {};
  const mockExecCmd = async (cmd, args, opts) => {
    if (cmd === 'device-pool' && args[0] === 'acquire') {
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          leaseId: 'lease-batch-1',
          devices: [
            {
              key: 'local/MBP-IOS-1',
              hostId: 'local',
              t3HostId: 'local',
              hostLabel: 'MBP',
              hostKind: 'local',
              deviceId: 'MBP-IOS-1',
              name: 'iPhone 16 Pro #1',
              platform: 'ios',
              kind: 'simulator',
              booted: true,
              accountId: 'qa-1',
              accountEnvNotes: '账号 qa_1',
            },
            {
              key: 'macmini/MINI-IOS-1',
              hostId: 'macmini',
              t3HostId: 'macmini',
              hostLabel: 'Mac mini',
              hostKind: 'ssh',
              sshTarget: 'dev@macmini.local',
              deviceId: 'MINI-IOS-1',
              name: 'iPhone 16 Pro #1',
              platform: 'ios',
              kind: 'simulator',
              booted: true,
              accountId: 'qa-2',
              accountEnvNotes: '账号 qa_2',
            },
          ],
        }),
        stderr: '',
      };
    }
    if (cmd === 'device-pool' && args[0] === 'release') {
      releasedLeaseId = args[args.indexOf('--lease') + 1];
      return { code: 0, stdout: JSON.stringify({ ok: true, released: true }), stderr: '' };
    }
    if (cmd === 'agent-cli' && args[0] === 'start') {
      threadSeq += 1;
      const tid = `thread-w${threadSeq}`;
      const prompt = String(opts.stdinText || '');
      const caseMatch = prompt.match(/case-\d+/);
      const cid = caseMatch ? caseMatch[0] : 'case-1';
      caseExecutedByThread[cid] = (caseExecutedByThread[cid] || []).concat(tid);
      if (cid === 'case-2') {
        case2Attempts += 1;
        if (case2Attempts === 1) {
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              exitCode: 0,
              threadId: tid,
              threadLink: `t3://thread/${tid}`,
              reply: `Flaky failure.\n<!-- T3_AUTOTEST_CASE_RESULT {"caseId":"case-2","status":"failed"} -->`,
            }),
            stderr: '',
          };
        }
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          exitCode: 0,
          threadId: tid,
          threadLink: `t3://thread/${tid}`,
          reply: `${cid} passed.\n<!-- T3_AUTOTEST_CASE_RESULT {"caseId":"${cid}","status":"passed"} -->`,
        }),
        stderr: '',
      };
    }
    if (cmd === 'agent-cli' && args[0] === 'send') {
      const tid = args[args.indexOf('--thread') + 1];
      const msg = args[args.indexOf('--message') + 1] || '';
      if (msg.includes('全部并行测试场景已执行完毕')) {
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, exitCode: 0, threadId: tid, reply: 'Closed cleanly.' }),
          stderr: '',
        };
      }
      const caseMatch = msg.match(/case-\d+/);
      const cid = caseMatch ? caseMatch[0] : 'case-3';
      caseExecutedByThread[cid] = (caseExecutedByThread[cid] || []).concat(tid);
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          exitCode: 0,
          threadId: tid,
          threadLink: `t3://thread/${tid}`,
          reply: `${cid} passed on retry/next.\n<!-- T3_AUTOTEST_CASE_RESULT {"caseId":"${cid}","status":"passed"} -->`,
        }),
        stderr: '',
      };
    }
    return { code: 127, stdout: '', stderr: '' };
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
    '--device-mode',
    'auto',
    '--concurrency',
    '2',
    '--tree-file',
    treeFile,
  ]);
  assert.equal(res.code, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.parallel, true);
  assert.equal(out.workers.length, 2);
  assert.equal(out.externalLinks.length, 2);
  assert.equal(out.treeStats.passed, 5);
  assert.equal(out.treeStats.failed, 0);
  assert.equal(releasedLeaseId, 'lease-batch-1');
  // case-2 failed on its first worker and was retried on the OTHER worker!
  assert.equal(caseExecutedByThread['case-2'].length, 2);
  assert.notEqual(caseExecutedByThread['case-2'][0], caseExecutedByThread['case-2'][1]);
  assert.equal(typeof out.durationMs, 'number');
  assert.equal(typeof out.timing?.casesWallMs, 'number');
  assert.ok(out.timing.cases.length >= 4);
  for (const w of out.workers) {
    assert.equal(typeof w.activeDurationMs, 'number');
    assert.equal(typeof w.idleWaitMs, 'number');
    assert.equal(typeof w.finalizeDurationMs, 'number');
  }
  const parallelReportMd = fs.readFileSync(out.reportPath, 'utf-8');
  assert.match(parallelReportMd, /- \*\*总耗时\*\*:/);
  assert.match(parallelReportMd, /## 耗时拆解/);
  assert.match(parallelReportMd, /\| 设备 \| 平台 \| 场景通过 \| 实际执行 \| 等待同步 \| 收尾耗时 \| 总占用 \| 状态 \| T3 会话 \|/);
  assert.match(parallelReportMd, /第 2 次\(重试\)/);

  const ctx = JSON.parse(fs.readFileSync(contextFile, 'utf-8'));
  const ctxLinks = JSON.parse(ctx.externalLinks);
  assert.equal(ctxLinks.length, 2);
});

test('knowledge guardrails redact secrets and filter unverified or one-off business bugs', () => {
  const redacted = sanitizeSensitiveText(
    '使用密码: MySecret1234 和 Bearer abcdefghijklmnop 手机号 13812345678 登录'
  );
  assert.doesNotMatch(redacted, /MySecret1234/);
  assert.doesNotMatch(redacted, /abcdefghijklmnop/);
  assert.doesNotMatch(redacted, /13812345678/);
  assert.match(redacted, /138\*\*\*\*5678/);

  const extracted = extractLearningsFromReply(`测试完毕。
<!-- T3_AUTOTEST_LEARNINGS {"learnings":[
  {"category":"popup","platform":"ios","trigger":"冷启动进入首页弹出青少年模式提示","workaround":"优先点击弹窗底部的我知道了按钮再继续","verified":true},
  {"category":"locator","platform":"ios","trigger":"猜测某个按钮不可点","workaround":"未验证猜测","verified":false},
  {"category":"general","platform":"ios","trigger":"本次需求收藏按钮崩溃","workaround":"代码缺陷","verified":true,"isOneOffBug":true}
],"usedIds":["K-01"],"invalidatedIds":["K-02"]} -->`);

  assert.equal(extracted.learnings.length, 1);
  assert.equal(extracted.learnings[0].category, 'popup');
  assert.deepEqual(extracted.usedIds, ['K-01']);
  assert.deepEqual(extracted.invalidatedIds, ['K-02']);
});

test('end-to-end knowledge capture, prompt injection, feedback invalidation, suggest/approve, and promote', async () => {
  const tmp = makeTmpDir();
  const pbFile = path.join(tmp, 'cloudmusic.json');
  fs.writeFileSync(
    pbFile,
    JSON.stringify({
      id: 'cloudmusic',
      name: '云音乐 App',
      platforms: ['ios', 'android'],
      defaultTargets: { ios: 'com.netease.cloudmusic' },
      prompt: '基础规则：优先用 schema 跳转页面。',
    }),
    'utf-8'
  );

  let runTurn = 0;
  const mockExecCmd = async (cmd, args) => {
    if (cmd === 'agent-cli' && args[0] === 'start') {
      runTurn += 1;
      if (runTurn === 1) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            exitCode: 0,
            threadId: 'th-k1',
            threadLink: 't3://thread/k1',
            reply:
              '全部通过。\n<!-- T3_AUTOTEST_LEARNINGS {"learnings":[{"category":"popup","platform":"ios","trigger":"冷启动首页出现黑胶VIP促销全屏浮层","workaround":"查找 snapshot 中关闭图标或点击右上角跳过按钮关闭浮层","verified":true}],"usedIds":[],"invalidatedIds":[]} -->',
          }),
          stderr: '',
        };
      }
      // Second run reports K-01 invalidated once
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          exitCode: 0,
          threadId: 'th-k2',
          threadLink: 't3://thread/k2',
          reply:
            '通过。\n<!-- T3_AUTOTEST_LEARNINGS {"learnings":[],"usedIds":[],"invalidatedIds":["K-01"]} -->',
        }),
        stderr: '',
      };
    }
    if (cmd === 'agent-cli' && args[0] === 'send') {
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          exitCode: 0,
          threadId: 'th-k1',
          reply:
            '按纠偏切到深链成功。\n<!-- T3_AUTOTEST_LEARNINGS {"learnings":[{"category":"navigation","platform":"ios","trigger":"从首页直接点搜索Tab容易被推荐流遮挡","workaround":"直接调用 orpheus://search 深链进入搜索页","verified":true}],"usedIds":["K-01"],"invalidatedIds":[]} -->',
        }),
        stderr: '',
      };
    }
    // Simulate agent-cli distill fallback (non-zero -> deterministic distill)
    return { code: 1, stdout: '', stderr: 'no ai in unit test' };
  };

  const run = createRunner(tmp, { execCmd: mockExecCmd });
  assert.equal((await run(['playbooks', 'register', '--file', pbFile])).code, 0);

  // 1. First run captures K-01 automatically
  const r1 = await run(['run', '--cwd', tmp, '--platform', 'ios', '--playbook', 'cloudmusic', '--no-ai']);
  assert.equal(r1.code, 0, r1.stderr);
  const out1 = JSON.parse(r1.stdout);
  assert.equal(out1.knowledge.scope, 'cloudmusic');
  assert.equal(out1.knowledge.addedCount, 1);
  assert.equal(out1.knowledge.activeTotal, 1);
  assert.equal(out1.knowledge.addedItems.length, 1);
  assert.equal(out1.knowledge.addedItems[0].id, 'K-01');
  const r1ReportMd = fs.readFileSync(out1.reportPath, 'utf-8');
  assert.match(r1ReportMd, /## 经验沉淀明细/);
  assert.match(r1ReportMd, /\| 新增 \| K-01 \| ios \/ 弹窗与权限处理 \| 冷启动首页出现黑胶VIP促销全屏浮层 \|/);

  // 2. Dry-run of next test automatically injects [K-01] into prompt
  const dry = await run(['run', '--cwd', tmp, '--platform', 'ios', '--playbook', 'cloudmusic', '--dry-run']);
  assert.equal(dry.code, 0);
  const dryOut = JSON.parse(dry.stdout);
  assert.equal(dryOut.knowledgeInjectedCount, 1);
  assert.match(dryOut.prompt, /历史实操经验 \(cloudmusic\)/);
  assert.match(dryOut.prompt, /\[K-01\]/);
  assert.match(dryOut.prompt, /黑胶VIP促销全屏浮层/);

  // 3. Follow-up in suggest mode records pending K-02 and increments K-01 hits
  const fu = await run([
    'follow-up',
    '--cwd',
    tmp,
    '--thread',
    'th-k1',
    '--message',
    '直接用 orpheus://search 深链打开搜索页',
    '--playbook',
    'cloudmusic',
    '--platform',
    'ios',
    '--knowledge-mode',
    'suggest',
    '--no-ai',
  ]);
  assert.equal(fu.code, 0, fu.stderr);
  const fuOut = JSON.parse(fu.stdout);
  assert.equal(fuOut.knowledge.usedCount, 1);
  assert.equal(fuOut.knowledge.pendingTotal, 1);
  assert.equal(fuOut.knowledge.usedItems.length, 1);
  assert.equal(fuOut.knowledge.usedItems[0].id, 'K-01');
  assert.equal(fuOut.knowledge.addedItems.length, 1);
  assert.equal(fuOut.knowledge.addedItems[0].id, 'K-02');
  assert.equal(fuOut.knowledge.addedItems[0].status, 'pending');

  // 4. Approve K-02 and promote K-01 into static playbook
  const app = await run(['knowledge', 'approve', '--playbook', 'cloudmusic', '--all']);
  assert.equal(app.code, 0);
  assert.deepEqual(JSON.parse(app.stdout).approvedIds, ['K-02']);

  const prom = await run(['knowledge', 'promote', '--playbook', 'cloudmusic', '--id', 'K-01']);
  assert.equal(prom.code, 0, prom.stderr);
  const promOut = JSON.parse(prom.stdout);
  assert.equal(promOut.playbookUpdated, true);
  const showPb = JSON.parse((await run(['playbooks', 'show', 'cloudmusic'])).stdout);
  assert.match(showPb.prompt, /沉淀操作经验（Promoted）/);
  assert.match(showPb.prompt, /黑胶VIP促销全屏浮层/);

  // 5. Two invalidation feedbacks auto-archive K-01
  assert.equal((await run(['run', '--cwd', tmp, '--platform', 'ios', '--playbook', 'cloudmusic', '--no-ai'])).code, 0);
  assert.equal((await run(['run', '--cwd', tmp, '--platform', 'ios', '--playbook', 'cloudmusic', '--no-ai'])).code, 0);
  const listed = JSON.parse((await run(['knowledge', 'list', '--playbook', 'cloudmusic', '--json'])).stdout);
  const k1 = listed.items.find((i) => i.id === 'K-01');
  assert.equal(k1.status, 'archived');
  assert.equal(k1.failCount, 2);
});

test('config read-form and write-form visualize, add, edit, promote, and delete learned knowledge table rows', async () => {
  const tmp = makeTmpDir();
  const pbFile = path.join(tmp, 'cloudmusic.json');
  fs.writeFileSync(
    pbFile,
    JSON.stringify({
      id: 'cloudmusic',
      name: '云音乐 App',
      prompt: '基础提示词',
    }),
    'utf-8'
  );
  const run = createRunner(tmp);
  assert.equal((await run(['playbooks', 'register', '--file', pbFile])).code, 0);

  // 1. Add a new knowledge entry via write-form __new__ row
  const writeAdd = await run(['config', 'write-form', '--stdin'], {
    stdinText: JSON.stringify({
      defaultPlaybook: 'cloudmusic',
      defaultPlatform: 'ios',
      knowledgeMode: 'auto',
      learnedKnowledge: {
        __new__: {
          platform: 'ios',
          trigger: '进入发现页弹出年度歌单全屏活动页',
          workaround: '点击右上角关闭按钮退出活动页再继续',
          status: 'active',
        },
      },
    }),
  });
  assert.equal(writeAdd.code, 0, writeAdd.stderr);
  assert.equal(JSON.parse(writeAdd.stdout).knowledgeUpdates.added, 1);

  // 2. read-form --schema exposes learnedKnowledge table with the newly created row
  const read1 = await run(['config', 'read-form', '--schema']);
  assert.equal(read1.code, 0);
  const form1 = JSON.parse(read1.stdout);
  assert.deepEqual(form1.tabs, [
    { id: 'config', label: '配置' },
    { id: 'knowledge', label: '知识库', badge: '1' },
  ]);
  assert.equal(form1.params.find((p) => p.key === 'defaultPlaybook')?.tab, 'config');
  assert.equal(form1.params.find((p) => p.key === 'knowledgeMode')?.tab, 'knowledge');
  const tableField = form1.params.find((p) => p.key === 'learnedKnowledge');
  assert.ok(tableField && tableField.type === 'table');
  assert.equal(tableField.tab, 'knowledge');
  assert.deepEqual(tableField.rowDelete, {
    column: 'status',
    value: 'delete',
    label: '删除经验',
  });
  assert.ok(tableField.rows.some((r) => r.id === 'cloudmusic::K-01'));
  assert.equal(
    form1.values.learnedKnowledge['cloudmusic::K-01'].trigger,
    '进入发现页弹出年度歌单全屏活动页'
  );

  // 3. Edit + promote row via write-form
  const writeProm = await run(['config', 'write-form', '--stdin'], {
    stdinText: JSON.stringify({
      defaultPlaybook: 'cloudmusic',
      knowledgeMode: 'auto',
      learnedKnowledge: {
        'cloudmusic::K-01': {
          platform: 'ios',
          trigger: '进入发现页弹出年度歌单全屏活动页',
          workaround: '先点击右上角跳过或关闭图标再执行用例',
          status: 'promote',
        },
      },
    }),
  });
  assert.equal(writeProm.code, 0, writeProm.stderr);
  assert.equal(JSON.parse(writeProm.stdout).knowledgeUpdates.promoted, 1);

  // 4. Delete row via write-form
  const writeDel = await run(['config', 'write-form', '--stdin'], {
    stdinText: JSON.stringify({
      defaultPlaybook: 'cloudmusic',
      knowledgeMode: 'auto',
      learnedKnowledge: {
        'cloudmusic::K-01': {
          platform: 'ios',
          trigger: '进入发现页弹出年度歌单全屏活动页',
          workaround: '先点击右上角跳过或关闭图标再执行用例',
          status: 'delete',
        },
      },
    }),
  });
  assert.equal(writeDel.code, 0);
  assert.equal(JSON.parse(writeDel.stdout).knowledgeUpdates.deleted, 1);

  const read2 = JSON.parse((await run(['config', 'read-form', '--schema'])).stdout);
  const tableField2 = read2.params.find((p) => p.key === 'learnedKnowledge');
  assert.equal(tableField2.rows.some((r) => r.id === 'cloudmusic::K-01'), false);
});

test('parallel pool trips login-blocked slot immediately, inherits slot appTarget/deviceEnvNotes, and caps per-case timeout', async () => {
  const tmp = makeTmpDir();
  const treeFile = path.join(tmp, 'cases.tree.json');
  fs.writeFileSync(
    treeFile,
    JSON.stringify({
      version: 1,
      title: '并行熔断测试',
      root: {
        id: 'root',
        title: '并行熔断测试',
        kind: 'root',
        enabled: true,
        status: 'pending',
        children: [
          {
            id: 'e1',
            title: 'iOS 入口',
            kind: 'entry',
            enabled: true,
            status: 'pending',
            children: [
              {
                id: 'c1',
                title: '场景 1',
                kind: 'case',
                enabled: true,
                status: 'pending',
                children: [
                  { id: 'c1-s1', title: '步骤 1', kind: 'step', enabled: true, status: 'pending' },
                  { id: 'c1-a1', title: '断言 1', kind: 'assert', enabled: true, status: 'pending' },
                ],
              },
              {
                id: 'c2',
                title: '场景 2',
                kind: 'case',
                enabled: true,
                status: 'pending',
                children: [
                  { id: 'c2-s1', title: '步骤 1', kind: 'step', enabled: true, status: 'pending' },
                ],
              },
            ],
          },
        ],
      },
    }),
    'utf-8'
  );

  const pbFile = path.join(tmp, 'demo.json');
  fs.writeFileSync(
    pbFile,
    JSON.stringify({
      id: 'demo',
      name: 'Demo App',
      defaultTargets: { ios: 'com.example.inhouse' },
      prompt: 'demo playbook',
    }),
    'utf-8'
  );

  const observedPrompts = [];
  const observedTimeouts = [];
  const leasedDevices = [
    {
      key: 'macmini/DEV-GOOD',
      hostId: 'macmini',
      t3HostId: 'host-mini',
      hostLabel: 'Mac mini',
      hostKind: 'ssh',
      deviceId: 'DEV-GOOD',
      name: 'iPhone 16',
      platform: 'ios',
      appTarget: 'com.example.dev',
      deviceEnvNotes: 'NETestBridge=http://127.0.0.1:9876，已登录 uid=1001',
      accountId: 'acc-1',
      accountEnvNotes: '备用账号 1',
      accountPolicy: 'reuse-first',
    },
    {
      key: 'macmini/DEV-CAPTCHA',
      hostId: 'macmini',
      t3HostId: 'host-mini',
      hostLabel: 'Mac mini',
      hostKind: 'ssh',
      deviceId: 'DEV-CAPTCHA',
      name: 'iPhone 17',
      platform: 'ios',
      appTarget: 'com.example.dev',
      deviceEnvNotes: 'NETestBridge=http://127.0.0.1:9877，未登录',
      accountId: 'acc-2',
      accountEnvNotes: '备用账号 2',
      accountPolicy: 'reuse-first',
    },
  ];

  const run = createRunner(tmp, {
    execCmd: async (cmd, args, opts) => {
      if (cmd !== 'agent-cli') return { code: 0, stdout: '', stderr: '' };
      const msgIdx = args.indexOf('--message');
      const prompt = opts.stdinText || (msgIdx >= 0 ? args[msgIdx + 1] || '' : '');
      const timeoutIdx = args.indexOf('--timeout-ms');
      observedPrompts.push(prompt);
      if (timeoutIdx >= 0) observedTimeouts.push(Number(args[timeoutIdx + 1]));
      const isFinalize = prompt.includes('全部并行测试场景已执行完毕');
      if (isFinalize) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            threadId: 'thread-good',
            reply: '收尾完成',
          }),
          stderr: '',
        };
      }
      const isBadDevice = prompt.includes('DEV-CAPTCHA');
      const caseMatch = prompt.match(/\(c(\d+)\)/);
      const caseId = caseMatch ? `c${caseMatch[1]}` : 'c1';
      if (isBadDevice) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            threadId: 'thread-bad',
            reply: `登录遇到易盾滑块与短信验证风控，立即阻塞。\n<!-- T3_AUTOTEST_CASE_RESULT {"caseId":"${caseId}","status":"blocked","nodes":{"${caseId}-s1":"blocked"}} -->`,
          }),
          stderr: '',
        };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          threadId: 'thread-good',
          reply: `通过。\n<!-- T3_AUTOTEST_CASE_RESULT {"caseId":"${caseId}","status":"passed","nodes":{"${caseId}-s1":"passed"${
            caseId === 'c1' ? ',"c1-a1":"passed"' : ''
          }}} -->`,
        }),
        stderr: '',
      };
    },
  });

  assert.equal((await run(['playbooks', 'register', '--file', pbFile])).code, 0);

  const res = await run([
    'run',
    '--cwd',
    tmp,
    '--platform',
    'ios',
    '--playbook',
    'demo',
    '--tree-file',
    treeFile,
    '--leased-devices-json',
    JSON.stringify(leasedDevices),
    '--timeout-minutes',
    '60',
    '--case-timeout-minutes',
    '8',
    '--no-learn',
  ]);
  assert.equal(res.code, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.target, 'com.example.dev');
  assert.equal(out.treeStats.passed, 3);
  assert.equal(out.treeStats.blocked, 0);

  const goodWorker = out.workers.find((w) => w.deviceId === 'DEV-GOOD');
  const badWorker = out.workers.find((w) => w.deviceId === 'DEV-CAPTCHA');
  assert.equal(badWorker.status, 'failed');
  assert.equal(badWorker.casesRun, 1);
  assert.equal(goodWorker.status, 'passed');
  assert.equal(goodWorker.casesPassed, 2);

  // Verify prompts inherited slot target, deviceEnvNotes, reuse-first wording, and 8m cap
  assert.ok(observedPrompts.some((p) => p.includes('com.example.dev')));
  assert.ok(observedPrompts.some((p) => p.includes('NETestBridge=http://127.0.0.1:9876')));
  assert.ok(observedPrompts.some((p) => p.includes('优先复用已有登录态')));
  assert.ok(observedPrompts.some((p) => p.includes('前置阻塞快速止损红线')));
  assert.ok(observedTimeouts.some((ms) => ms === 8 * 60 * 1000));
});

test('parallel pool deterministically releases external device sessions even when a worker trips/fails', async () => {
  const tmp = makeTmpDir();
  const treeFile = path.join(tmp, 'cases.tree.json');
  fs.writeFileSync(
    treeFile,
    JSON.stringify({
      version: 1,
      title: '失败释放验证',
      root: {
        id: 'root',
        title: '失败释放验证',
        kind: 'root',
        enabled: true,
        status: 'pending',
        children: [
          {
            id: 'e1',
            title: '入口',
            kind: 'entry',
            enabled: true,
            status: 'pending',
            children: [
              {
                id: 'c1',
                title: '场景 1',
                kind: 'case',
                enabled: true,
                status: 'pending',
                children: [{ id: 'c1-s1', title: '步骤 1', kind: 'step', enabled: true, status: 'pending' }],
              },
              {
                id: 'c2',
                title: '场景 2',
                kind: 'case',
                enabled: true,
                status: 'pending',
                children: [{ id: 'c2-s1', title: '步骤 1', kind: 'step', enabled: true, status: 'pending' }],
              },
            ],
          },
        ],
      },
    }),
    'utf-8'
  );

  const leasedDevices = [
    {
      key: 'macmini/DEV-OK',
      hostId: 'macmini',
      t3HostId: 'host-mini',
      hostLabel: 'Mac mini',
      deviceId: 'DEV-OK',
      name: 'iPhone OK',
      platform: 'ios',
    },
    {
      key: 'macmini/DEV-FAIL',
      hostId: 'macmini',
      t3HostId: 'host-mini',
      hostLabel: 'Mac mini',
      deviceId: 'DEV-FAIL',
      name: 'iPhone FAIL',
      platform: 'ios',
    },
  ];

  const externalReleased = [];
  const run = createRunner(tmp, {
    execCmd: async (cmd, args, opts) => {
      if (cmd === 'device-pool' && args[0] === 'force-release') {
        assert.ok(args.includes('--external-only'));
        const devKey = args[args.indexOf('--device') + 1];
        externalReleased.push(devKey);
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            externalRelease: { ok: true, released: true, session: `t3-${devKey}` },
          }),
          stderr: '',
        };
      }
      if (cmd !== 'agent-cli') return { code: 0, stdout: '{}', stderr: '' };
      const titleIdx = args.indexOf('--title');
      const threadTitle = titleIdx >= 0 ? args[titleIdx + 1] : '';
      const promptText = opts?.stdinText || args[args.indexOf('--message') + 1] || '';
      const caseMatch = promptText.match(/场景\s+([12])/);
      const caseId = caseMatch ? `c${caseMatch[1]}` : 'c1';
      if (threadTitle.includes('iPhone FAIL')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            threadId: 'thread-fail',
            reply: `登录触发短信验证码阻塞。\n<!-- T3_AUTOTEST_CASE_RESULT {"caseId":"${caseId}","status":"blocked","nodes":{"${caseId}-s1":"blocked"}} -->`,
          }),
          stderr: '',
        };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          threadId: 'thread-ok',
          reply: `通过。\n<!-- T3_AUTOTEST_CASE_RESULT {"caseId":"${caseId}","status":"passed","nodes":{"${caseId}-s1":"passed"}} -->`,
        }),
        stderr: '',
      };
    },
  });

  const res = await run([
    'run',
    '--cwd',
    tmp,
    '--platform',
    'ios',
    '--playbook',
    'none',
    '--tree-file',
    treeFile,
    '--leased-devices-json',
    JSON.stringify(leasedDevices),
    '--no-learn',
  ]);
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(externalReleased.sort(), ['macmini/DEV-FAIL', 'macmini/DEV-OK']);
});

test('parallel execution stamps live simulator runner on each case while running and updates runner on retry', async () => {
  const tmp = makeTmpDir();
  const treeFile = path.join(tmp, 'live-runner.tree.json');
  fs.writeFileSync(
    treeFile,
    JSON.stringify({
      version: 1,
      title: '多设备实时标识',
      root: {
        id: 'root',
        title: '多设备实时标识',
        kind: 'root',
        enabled: true,
        status: 'pending',
        children: [
          {
            id: 'e1',
            title: '入口',
            kind: 'entry',
            enabled: true,
            status: 'pending',
            children: [
              {
                id: 'c1',
                title: '场景 A',
                kind: 'case',
                enabled: true,
                status: 'pending',
                children: [
                  { id: 'c1-s1', title: '步骤 1', kind: 'step', enabled: true, status: 'pending' },
                  { id: 'c1-s2', title: '步骤 2', kind: 'assert', enabled: true, status: 'pending' },
                ],
              },
              {
                id: 'c2',
                title: '场景 B',
                kind: 'case',
                enabled: true,
                status: 'pending',
                children: [
                  { id: 'c2-s1', title: '步骤 1', kind: 'step', enabled: true, status: 'pending' },
                ],
              },
            ],
          },
        ],
      },
    }),
    'utf-8'
  );

  const leasedDevices = [
    {
      key: 'local/SIM-A',
      hostId: 'local',
      t3HostId: 'local',
      hostLabel: 'MBP',
      deviceId: 'SIM-A',
      name: 'iPhone 16 Pro',
      platform: 'ios',
    },
    {
      key: 'macmini/SIM-B',
      hostId: 'macmini',
      t3HostId: 'host-mini',
      hostLabel: 'Mac mini',
      deviceId: 'SIM-B',
      name: 'iPhone 17',
      platform: 'ios',
    },
  ];

  const liveObserved = [];
  let c2Attempt = 0;

  const findCaseInTree = (doc, id) => {
    const walk = (n) => {
      if (!n) return null;
      if (n.id === id) return n;
      for (const c of n.children || []) {
        const hit = walk(c);
        if (hit) return hit;
      }
      return null;
    };
    return walk(doc?.root);
  };

  const run = createRunner(tmp, {
    execCmd: async (cmd, args, opts) => {
      if (cmd !== 'agent-cli') return { code: 0, stdout: '{}', stderr: '' };
      const msgIdx = args.indexOf('--message');
      const prompt = opts?.stdinText || (msgIdx >= 0 ? args[msgIdx + 1] || '' : '');
      if (prompt.includes('全部并行测试场景已执行完毕')) {
        return { code: 0, stdout: JSON.stringify({ ok: true, reply: 'done' }), stderr: '' };
      }
      const treePathMatch = prompt.match(/`([^`]*progress\.tree\.json)`/);
      const caseMatch = prompt.match(/\((c\d+)\)/);
      const caseId = caseMatch ? caseMatch[1] : 'c1';
      if (treePathMatch && fs.existsSync(treePathMatch[1])) {
        const liveDoc = JSON.parse(fs.readFileSync(treePathMatch[1], 'utf-8'));
        const liveCase = findCaseInTree(liveDoc, caseId);
        liveObserved.push({
          caseId,
          status: liveCase?.status,
          runner: liveCase?.runner,
        });
      }

      const isSimA = prompt.includes('SIM-A') || args.includes('th-sim-a');
      const tid = isSimA ? 'th-sim-a' : 'th-sim-b';
      if (caseId === 'c2') {
        c2Attempt += 1;
        if (c2Attempt === 1) {
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              threadId: tid,
              threadLink: `t3://thread/${tid}`,
              reply: `偶发失败\n<!-- T3_AUTOTEST_CASE_RESULT {"caseId":"c2","status":"failed"} -->`,
            }),
            stderr: '',
          };
        }
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          threadId: tid,
          threadLink: `t3://thread/${tid}`,
          reply: `通过\n<!-- T3_AUTOTEST_CASE_RESULT {"caseId":"${caseId}","status":"passed"} -->`,
        }),
        stderr: '',
      };
    },
  });

  const res = await run([
    'run',
    '--cwd',
    tmp,
    '--platform',
    'ios',
    '--playbook',
    'none',
    '--tree-file',
    treeFile,
    '--leased-devices-json',
    JSON.stringify(leasedDevices),
    '--no-learn',
  ]);
  assert.equal(res.code, 0, res.stderr);
  const out = JSON.parse(res.stdout);

  // Every case was stamped as running with its owning simulator BEFORE invokeT3 completed
  const c1Live = liveObserved.find((e) => e.caseId === 'c1');
  const c2Lives = liveObserved.filter((e) => e.caseId === 'c2');
  assert.equal(c1Live?.status, 'running');
  assert.equal(c1Live?.runner, 'MBP · iPhone 16 Pro');
  assert.equal(c2Lives.length, 2);
  assert.equal(c2Lives[0].status, 'running');
  assert.equal(c2Lives[0].runner, 'Mac mini · iPhone 17');
  assert.equal(c2Lives[1].status, 'running');
  assert.equal(c2Lives[1].runner, 'MBP · iPhone 16 Pro');

  // Final tree file retains final simulator runner + runnerUrl on each case
  const finalDoc = JSON.parse(fs.readFileSync(out.treeViewFile, 'utf-8'));
  const finalC1 = findCaseInTree(finalDoc, 'c1');
  const finalC2 = findCaseInTree(finalDoc, 'c2');
  assert.equal(finalC1.status, 'passed');
  assert.equal(finalC1.runner, 'MBP · iPhone 16 Pro');
  assert.equal(finalC1.runnerUrl, 't3://thread/th-sim-a');
  assert.equal(finalC2.status, 'passed');
  assert.equal(finalC2.runner, 'MBP · iPhone 16 Pro');
  assert.equal(finalC2.runnerUrl, 't3://thread/th-sim-a');

  // tree mark CLI supports --runner and --runner-url
  const markRes = await run([
    'tree',
    'mark',
    '--file',
    out.treeViewFile,
    '--node',
    'c1-s1',
    '--status',
    'running',
    '--runner',
    'Mac mini · Pixel 9',
    '--runner-url',
    't3://thread/custom',
  ]);
  assert.equal(markRes.code, 0, markRes.stderr);
  const afterMark = JSON.parse(fs.readFileSync(out.treeViewFile, 'utf-8'));
  const markedLeaf = findCaseInTree(afterMark, 'c1-s1');
  assert.equal(markedLeaf.runner, 'Mac mini · Pixel 9');
  assert.equal(markedLeaf.runnerUrl, 't3://thread/custom');
});

test('formatDuration and buildRunReportMarkdown render phase breakdown, worker split, sorted cases, and optimization hints', () => {
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(450), '450ms');
  assert.equal(formatDuration(4200), '4.2s');
  assert.equal(formatDuration(25_400), '25s');
  assert.equal(formatDuration(59_600), '1m 0s');
  assert.equal(formatDuration(642_300), '10m 42s');
  assert.equal(formatDuration(3_725_000), '1h 2m 5s');

  const md = buildRunReportMarkdown({
    status: 'passed',
    platform: 'ios',
    device: 'Mac mini · iPhone 16 Pro, Mac mini · iPhone 16e',
    parallel: true,
    target: 'com.netease.cloudmusicdev',
    playbook: 'cloudmusic',
    durationMs: 642_300,
    timing: {
      startedAt: '2026-12-19T10:30:39.404Z',
      endedAt: '2026-12-19T10:41:21.745Z',
      totalMs: 642_300,
      setupMs: 200,
      casesWallMs: 598_100,
      finalizeMs: 20_900,
      knowledgeMs: 23_100,
      cases: [
        {
          caseId: 'c1',
          title: '1.1 切换云村页签',
          runner: 'Mac mini · iPhone 16e',
          platform: 'ios',
          attempt: 1,
          status: 'passed',
          durationMs: 198_200,
        },
        {
          caseId: 'c4',
          title: '1.4 首页上下滑动',
          runner: 'Mac mini · iPhone 16 Pro',
          platform: 'ios',
          attempt: 1,
          status: 'passed',
          durationMs: 595_300,
        },
        {
          caseId: 'c2',
          title: '1.2 搜索晴天',
          runner: 'Mac mini · iPhone 16',
          platform: 'ios',
          attempt: 2,
          status: 'passed',
          durationMs: 120_000,
        },
      ],
    },
    workers: [
      {
        slotKey: 'macmini/16pro',
        deviceLabel: 'Mac mini · iPhone 16 Pro',
        platform: 'ios',
        casesPassed: 1,
        casesRun: 1,
        activeDurationMs: 595_300,
        idleWaitMs: 0,
        finalizeDurationMs: 20_900,
        durationMs: 616_200,
        status: 'passed',
        t3ThreadLink: 'https://app.t3.codes/threads/1/a',
      },
      {
        slotKey: 'macmini/16e',
        deviceLabel: 'Mac mini · iPhone 16e',
        platform: 'ios',
        casesPassed: 1,
        casesRun: 1,
        activeDurationMs: 198_200,
        idleWaitMs: 398_400,
        finalizeDurationMs: 9_200,
        durationMs: 605_800,
        status: 'passed',
        t3ThreadLink: 'https://app.t3.codes/threads/1/b',
      },
    ],
    knowledge: {
      scope: 'cloudmusic',
      mode: 'auto',
      injectedCount: 7,
      addedCount: 2,
      mergedCount: 1,
      usedCount: 1,
      invalidatedCount: 1,
      learnedMdPath: '/tmp/knowledge/cloudmusic/learned.md',
      addedItems: [
        {
          id: 'K-10',
          status: 'active',
          category: 'popup',
          platform: 'ios',
          trigger: '首页弹出新用户领30天会员浮层',
          workaround: '点击遮罩空白处 press 200 200 关闭',
        },
        {
          id: 'K-11',
          status: 'pending',
          category: 'timing',
          platform: 'ios',
          trigger: '搜索框已聚焦但软键盘未弹出',
          workaround: '直接使用 agent-device type 输入中文',
        },
      ],
      mergedItems: [
        {
          id: 'K-08',
          status: 'active',
          category: 'navigation',
          platform: 'ios',
          trigger: '底部导航栏查找云村页签',
          prevTrigger: '底部导航栏查找云村页签',
          workaround: '点击底部「笔记」页签进入 page_yuncun（含推荐与关注流）',
          prevWorkaround: '点击底部「笔记」页签进入云村',
          hits: 3,
        },
      ],
      usedItems: [
        {
          id: 'K-03',
          status: 'active',
          category: 'env',
          platform: 'ios',
          trigger: 'Debug 包查询登录态',
          workaround: '通过 NETestBridge 调 Account.info 核验',
          hits: 4,
        },
      ],
      invalidatedItems: [
        {
          id: 'K-02',
          status: 'archived',
          category: 'locator',
          platform: 'ios',
          trigger: '旧版关闭按钮定位',
          workaround: 'press @btn_old_close',
          failCount: 2,
          confidence: 0.25,
          archived: true,
        },
      ],
      archivedItems: [
        {
          id: 'K-02',
          status: 'archived',
          category: 'locator',
          platform: 'ios',
          trigger: '旧版关闭按钮定位',
          workaround: 'press @btn_old_close',
          reason: 'fail_threshold',
        },
        {
          id: 'K-01',
          status: 'archived',
          category: 'popup',
          platform: 'ios',
          trigger: '历史旧版开屏引导',
          workaround: '点击跳过',
          reason: 'ai_archive',
        },
      ],
    },
    reply: '全部通过',
  });

  assert.match(md, /- \*\*总耗时\*\*: 10m 42s/);
  assert.match(md, /\| 用例执行（并行墙钟） \| 9m 58s \| 93% \| 2 台并行，瓶颈设备：Mac mini · iPhone 16 Pro \|/);
  assert.match(md, /\| 统一收尾（关闭设备会话） \| 21s \| 3% \|/);
  assert.match(md, /\| 经验沉淀（AI 提炼入库） \| 23s \| 4% \|/);
  assert.match(md, /\*\*耗时关注点（可优先优化）\*\*/);
  assert.match(md, /并行负载不均：最慢设备 \*\*Mac mini · iPhone 16 Pro\*\*/);
  assert.match(md, /空等同步屏障 6m 38s/);
  assert.match(md, /发生 1 次换设备重试/);
  assert.match(md, /\| Mac mini · iPhone 16e \| ios \| 1\/1 \| 3m 18s \| 6m 38s \| 9\.2s \| 10m 6s \| passed \|/);
  assert.match(md, /## 经验沉淀明细/);
  assert.match(md, /\| 新增 \| K-10 \| ios \/ 弹窗与权限处理 \| 首页弹出新用户领30天会员浮层 \| 点击遮罩空白处 press 200 200 关闭 \|/);
  assert.match(md, /\| 新增（待审核） \| K-11 \| ios \/ 等待时机与状态同步 \| 搜索框已聚焦但软键盘未弹出 \|/);
  assert.match(md, /\| 更新合并 \| K-08 \| ios \/ 页面导航与深链入口 \| 底部导航栏查找云村页签 \| 点击底部「笔记」页签进入 page_yuncun（含推荐与关注流）（原：点击底部「笔记」页签进入云村；命中 3 次） \|/);
  assert.match(md, /\| 命中复用 \| K-03 \| ios \/ 环境、账号与调试入口 \| Debug 包查询登录态 \| 通过 NETestBridge 调 Account\.info 核验（累计命中 4 次） \|/);
  assert.match(md, /\| 失效归档 \| K-02 \| ios \/ 控件定位与交互坑点 \| 旧版关闭按钮定位 \|/);
  assert.match(md, /\| 自动归档 \| K-01 \| ios \/ 弹窗与权限处理 \| 历史旧版开屏引导 \| 点击跳过（AI 精炼判定过时归档） \|/);

  // Cases table must be sorted by duration descending (c4 -> c1 -> c2)
  const idxC4 = md.indexOf('1.4 首页上下滑动');
  const idxC1 = md.indexOf('1.1 切换云村页签');
  const idxC2 = md.indexOf('1.2 搜索晴天');
  assert.ok(idxC4 > 0 && idxC1 > idxC4 && idxC2 > idxC1);
});

test('tree mark and mark-batch return case-scoped caseStats isolated from sibling running cases', async () => {
  const tmp = makeTmpDir();
  const treeFile = path.join(tmp, 'parallel.tree.json');
  fs.writeFileSync(
    treeFile,
    JSON.stringify({
      version: 1,
      title: '并行树',
      root: {
        id: 'root',
        title: '并行树',
        kind: 'root',
        enabled: true,
        status: 'running',
        children: [
          {
            id: 'e1',
            title: '入口',
            kind: 'entry',
            enabled: true,
            status: 'running',
            children: [
              {
                id: 'c1',
                title: '场景 1',
                kind: 'case',
                enabled: true,
                status: 'running',
                children: [
                  { id: 'c1-s1', title: '步骤 1', kind: 'step', enabled: true, status: 'pending' },
                  { id: 'c1-a1', title: '断言 1', kind: 'assert', enabled: true, status: 'pending' },
                ],
              },
              {
                id: 'c2',
                title: '场景 2',
                kind: 'case',
                enabled: true,
                status: 'running',
                children: [
                  { id: 'c2-s1', title: '步骤 2', kind: 'step', enabled: true, status: 'running' },
                ],
              },
            ],
          },
        ],
      },
    }),
    'utf-8'
  );

  const run = createRunner(tmp);
  const r1 = await run(['tree', 'mark', '--file', treeFile, '--node', 'c1-s1', '--status', 'passed']);
  assert.equal(r1.code, 0, r1.stderr);
  const out1 = JSON.parse(r1.stdout);
  assert.equal(out1.caseStats.caseId, 'c1');
  assert.equal(out1.caseStats.passed, 1);
  assert.equal(out1.caseStats.pending, 1);
  assert.equal(out1.caseStats.running, 0);
  assert.deepEqual(out1.caseStats.remainingIds, ['c1-a1']);
  // Global stats still shows sibling c2 running
  assert.equal(out1.stats.running, 1);

  const r2 = await run([
    'tree',
    'mark-batch',
    '--file',
    treeFile,
    '--nodes',
    'c1-s1,c1-a1',
    '--status',
    'passed',
  ]);
  assert.equal(r2.code, 0, r2.stderr);
  const out2 = JSON.parse(r2.stdout);
  assert.equal(out2.caseStats.caseId, 'c1');
  assert.equal(out2.caseStats.status, 'passed');
  assert.equal(out2.caseStats.passed, 2);
  assert.deepEqual(out2.caseStats.remainingIds, []);
  assert.equal(out2.stats.running, 1);
});

test('parallel pool closes inline without extra Round-2 LLM finalize turn when cases <= devices', async () => {
  const tmp = makeTmpDir();
  const treeFile = path.join(tmp, 'cases.tree.json');
  fs.writeFileSync(
    treeFile,
    JSON.stringify({
      version: 1,
      title: '满载并行验证',
      root: {
        id: 'root',
        title: '满载并行验证',
        kind: 'root',
        enabled: true,
        status: 'pending',
        children: [
          {
            id: 'e1',
            title: '入口',
            kind: 'entry',
            enabled: true,
            status: 'pending',
            children: [
              {
                id: 'c1',
                title: '场景 1',
                kind: 'case',
                enabled: true,
                status: 'pending',
                children: [{ id: 'c1-s1', title: '步骤 1', kind: 'step', enabled: true, status: 'pending' }],
              },
              {
                id: 'c2',
                title: '场景 2',
                kind: 'case',
                enabled: true,
                status: 'pending',
                children: [{ id: 'c2-s1', title: '步骤 2', kind: 'step', enabled: true, status: 'pending' }],
              },
            ],
          },
        ],
      },
    }),
    'utf-8'
  );

  const leasedDevices = [
    {
      key: 'macmini/DEV-1',
      hostId: 'macmini',
      t3HostId: 'host-mini',
      hostLabel: 'Mac mini',
      deviceId: 'DEV-1',
      name: 'iPhone 16',
      platform: 'ios',
    },
    {
      key: 'macmini/DEV-2',
      hostId: 'macmini',
      t3HostId: 'host-mini',
      hostLabel: 'Mac mini',
      deviceId: 'DEV-2',
      name: 'iPhone 17',
      platform: 'ios',
    },
  ];

  const startPrompts = [];
  let sendCount = 0;
  const externalReleased = [];
  const run = createRunner(tmp, {
    execCmd: async (cmd, args, opts) => {
      if (cmd === 'device-pool' && args[0] === 'force-release') {
        externalReleased.push(args[args.indexOf('--device') + 1]);
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      }
      if (cmd === 'agent-cli' && args[0] === 'start') {
        const prompt = String(opts?.stdinText || '');
        startPrompts.push(prompt);
        const m = prompt.match(/\((c\d+)\)/);
        const cid = m ? m[1] : 'c1';
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            threadId: `th-${cid}`,
            threadLink: `t3://thread/th-${cid}`,
            reply: `passed\n<!-- T3_AUTOTEST_CASE_RESULT {"caseId":"${cid}","status":"passed","nodes":{"${cid}-s1":"passed"}} -->`,
          }),
          stderr: '',
        };
      }
      if (cmd === 'agent-cli' && args[0] === 'send') {
        sendCount += 1;
        return { code: 0, stdout: JSON.stringify({ ok: true, reply: 'unexpected' }), stderr: '' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    },
  });

  const res = await run([
    'run',
    '--cwd',
    tmp,
    '--platform',
    'ios',
    '--playbook',
    'none',
    '--tree-file',
    treeFile,
    '--leased-devices-json',
    JSON.stringify(leasedDevices),
    '--no-learn',
  ]);
  assert.equal(res.code, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.treeStats.passed, 2);
  // Zero Round-2 send calls because both workers closed inline on their single case!
  assert.equal(sendCount, 0);
  assert.equal(startPrompts.length, 2);
  for (const p of startPrompts) {
    assert.match(p, /无需先调用 `device_list`/);
    assert.match(p, /本场景完成后直接收尾/);
    assert.match(p, /device_close\(/);
    assert.match(p, /caseStats\.remainingIds/);
  }
  assert.deepEqual(externalReleased.sort(), ['macmini/DEV-1', 'macmini/DEV-2']);
});

test('reads T3 SQLite token usage per worker/case/distill, ignores stale turns, and renders Token section in report.md', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const tmp = makeTmpDir();
  const dbPath = path.join(tmp, 'statev2.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE orchestration_v2_projection_provider_turns (
      provider_turn_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      provider_thread_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      run_attempt_id TEXT,
      ordinal INTEGER NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      payload_json TEXT NOT NULL
    );
  `);

  const insertTurn = db.prepare(`
    INSERT INTO orchestration_v2_projection_provider_turns
      (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, started_at, completed_at, payload_json)
    VALUES (?, ?, 'pt-1', 'node-1', 'att-1', ?, 'completed', ?, ?, ?)
  `);

  const oldIso = new Date(Date.now() - 600_000).toISOString();
  const nowIso = new Date(Date.now() + 200).toISOString();

  // Stale turn from an earlier run on th-c1 (must be ignored by sinceMs filter)
  insertTurn.run(
    'pt-old-1',
    'th-c1',
    1,
    oldIso,
    oldIso,
    JSON.stringify({
      ordinal: 1,
      model: 'magpie/langbase/deepseek-flash',
      turnTokenUsage: { inputTokens: 999999, cachedInputTokens: 900000, cacheCreationTokens: 0, outputTokens: 5000 },
      tokenUsage: { usedTokens: 90000, maxTokens: 1000000 },
    })
  );

  // Current turns for 2 parallel devices + 1 AI knowledge distill thread
  insertTurn.run(
    'pt-c1',
    'th-c1',
    2,
    nowIso,
    nowIso,
    JSON.stringify({
      ordinal: 2,
      model: 'magpie/langbase/deepseek-flash',
      nativeTurnRef: { driver: 'pi' },
      turnTokenUsage: { inputTokens: 2465453, cachedInputTokens: 2420992, cacheCreationTokens: 0, outputTokens: 9598 },
      tokenUsage: { usedTokens: 81759, maxTokens: 1000000 },
    })
  );
  insertTurn.run(
    'pt-c2',
    'th-c2',
    1,
    nowIso,
    nowIso,
    JSON.stringify({
      ordinal: 1,
      model: 'magpie/langbase/deepseek-flash',
      nativeTurnRef: { driver: 'pi' },
      turnTokenUsage: { inputTokens: 1097376, cachedInputTokens: 1076864, cacheCreationTokens: 0, outputTokens: 5444 },
      tokenUsage: { usedTokens: 56530, maxTokens: 1000000 },
    })
  );
  insertTurn.run(
    'pt-distill',
    'th-distill',
    1,
    nowIso,
    nowIso,
    JSON.stringify({
      ordinal: 1,
      model: 'magpie/langbase/deepseek-flash',
      nativeTurnRef: { driver: 'pi' },
      turnTokenUsage: { inputTokens: 12000, cachedInputTokens: 8000, cacheCreationTokens: 0, outputTokens: 600 },
      tokenUsage: { usedTokens: 12600, maxTokens: 1000000 },
    })
  );
  db.close();

  // Direct helper checks
  assert.equal(formatTokenCount(0), '0');
  assert.equal(formatTokenCount(615), '615');
  assert.equal(formatTokenCount(9598), '9.6k');
  assert.equal(formatTokenCount(2475051), '2.48M');

  // Missing DB degrades gracefully to empty Map
  const missingMap = await readT3ThreadsTokenUsage(['th-c1'], { t3DbPath: path.join(tmp, 'nope.sqlite') });
  assert.equal(missingMap.size, 0);

  // Full parallel run with knowledge distill
  const treeFile = path.join(tmp, 'usage.tree.json');
  fs.writeFileSync(
    treeFile,
    JSON.stringify({
      version: 1,
      root: {
        id: 'root',
        title: 'Token Usage Suite',
        kind: 'suite',
        children: [
          {
            id: 'c1',
            title: '首页上下滑动',
            kind: 'case',
            enabled: true,
            children: [{ id: 'c1-s1', title: 'Step 1', kind: 'step', enabled: true }],
          },
          {
            id: 'c2',
            title: '切换云村页签',
            kind: 'case',
            enabled: true,
            children: [{ id: 'c2-s1', title: 'Step 1', kind: 'step', enabled: true }],
          },
        ],
      },
    }),
    'utf-8'
  );

  const leasedDevices = [
    {
      key: 'macmini/DEV-1',
      hostId: 'macmini',
      t3HostId: 'host-mini',
      hostLabel: 'Mac mini',
      deviceId: 'DEV-1',
      name: 'iPhone 16 Pro',
      platform: 'ios',
    },
    {
      key: 'macmini/DEV-2',
      hostId: 'macmini',
      t3HostId: 'host-mini',
      hostLabel: 'Mac mini',
      deviceId: 'DEV-2',
      name: 'iPhone 16e',
      platform: 'ios',
    },
  ];

  const run = createRunner(tmp, {
    t3DbPath: dbPath,
    execCmd: async (cmd, args, opts) => {
      if (cmd === 'agent-cli' && args[0] === 'start') {
        const prompt = String(opts?.stdinText || '');
        const m = prompt.match(/\((c\d+)\)/);
        const cid = m ? m[1] : 'c1';
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            threadId: `th-${cid}`,
            threadLink: `t3://thread/th-${cid}`,
            reply:
              cid === 'c1'
                ? `passed\n<!-- T3_AUTOTEST_CASE_RESULT {"caseId":"c1","status":"passed","nodes":{"c1-s1":"passed"}} -->\n<!-- T3_AUTOTEST_LEARNINGS {"learnings":[{"category":"popup","platform":"ios","trigger":"首页弹出VIP浮层遮挡操作","workaround":"点击遮罩空白处关闭弹窗","verified":true}],"usedIds":[],"invalidatedIds":[]} -->`
                : `passed\n<!-- T3_AUTOTEST_CASE_RESULT {"caseId":"c2","status":"passed","nodes":{"c2-s1":"passed"}} -->`,
          }),
          stderr: '',
        };
      }
      if (cmd === 'agent-cli' && args[0] === 'run' && args.includes('t3-autotest-distill')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            threadId: 'th-distill',
            reply: JSON.stringify({
              decisions: [
                {
                  action: 'add',
                  category: 'popup',
                  platform: 'ios',
                  trigger: '首页弹出VIP浮层遮挡操作',
                  workaround: '点击遮罩空白处关闭弹窗',
                },
              ],
              archiveIds: [],
            }),
          }),
          stderr: '',
        };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    },
  });

  const res = await run([
    'run',
    '--cwd',
    tmp,
    '--platform',
    'ios',
    '--playbook',
    'none',
    '--tree-file',
    treeFile,
    '--leased-devices-json',
    JSON.stringify(leasedDevices),
  ]);
  assert.equal(res.code, 0, res.stderr);
  const out = JSON.parse(res.stdout);

  // Stale turn (999999) must NOT be counted; only current 3 threads (c1 + c2 + distill)
  assert.equal(out.tokenUsage.inputTokens, 2465453 + 1097376 + 12000);
  assert.equal(out.tokenUsage.outputTokens, 9598 + 5444 + 600);
  assert.equal(out.tokenUsage.peakContextTokens, 81759);
  assert.equal(out.tokenUsage.breakdown.length, 3);
  assert.equal(out.workers[0].tokenUsage.totalTokens, 2465453 + 9598);
  assert.equal(out.workers[1].tokenUsage.totalTokens, 1097376 + 5444);
  assert.equal(out.timing.cases.every((c) => typeof c.tokenUsage?.totalTokens === 'number'), true);

  const md = fs.readFileSync(out.reportPath, 'utf-8');
  assert.match(md, /- \*\*Token 消耗\*\*: 3\.59M（输入 3\.57M，缓存命中 3\.51M \/ 98\.1%，新输入 69\.0k，输出 15\.6k） · 峰值上下文 81\.8k · 模型 `deepseek-flash`/);
  assert.match(md, /\| 设备 \| 平台 \| 场景通过 \| 实际执行 \| 等待同步 \| 收尾耗时 \| 总占用 \| Token 消耗 \| 状态 \| T3 会话 \|/);
  assert.match(md, /\| 场景 \| 执行设备 \| 尝试 \| 耗时 \| 占执行阶段 \| Token 消耗 \| 状态 \|/);
  assert.match(md, /## Token 消耗明细/);
  assert.match(md, /\| Mac mini · iPhone 16 Pro \| deepseek-flash \| 1 \| 2\.48M \| 2\.47M \| 2\.42M \(98\.2%\) \| 44\.5k \| 9\.6k \| 81\.8k \|/);
  assert.match(md, /\| 经验沉淀（AI 提炼） \| deepseek-flash \| 1 \| 12\.6k \|/);
  assert.match(md, /\| \*\*合计\*\* \| \| \*\*3\*\* \| \*\*3\.59M\*\* \|/);
  assert.match(md, /\*\*Token 关注点\*\*/);
  assert.match(md, /单会话峰值上下文达 81\.8k/);
  assert.match(md, /消耗最高对象为 \*\*Mac mini · iPhone 16 Pro\*\*/);
});

test('selectInheritedDeviceSlots and run prune inherited devices by selected case platform, explicit platform, and concurrency', async () => {
  const mixedDevices = [
    {
      key: 'macmini/IOS-1',
      hostId: 'macmini',
      t3HostId: 'host-mm',
      hostLabel: 'Mac mini',
      deviceId: 'IOS-1',
      name: 'iPhone 16',
      platform: 'ios',
      appTarget: 'com.netease.cloudmusicdev',
    },
    {
      key: 'macmini/IOS-2',
      hostId: 'macmini',
      t3HostId: 'host-mm',
      hostLabel: 'Mac mini',
      deviceId: 'IOS-2',
      name: 'iPhone 16e',
      platform: 'ios',
      appTarget: 'com.netease.cloudmusicdev',
    },
    {
      key: 'macmini/IOS-3',
      hostId: 'macmini',
      t3HostId: 'host-mm',
      hostLabel: 'Mac mini',
      deviceId: 'IOS-3',
      name: 'iPhone 17',
      platform: 'ios',
      appTarget: 'com.netease.cloudmusicdev',
    },
    {
      key: 'macmini/AND-1',
      hostId: 'macmini',
      t3HostId: 'host-mm',
      hostLabel: 'Mac mini',
      deviceId: 'AND-1',
      name: 'XQ DE72',
      platform: 'android',
      appTarget: 'com.netease.cloudmusic',
    },
  ];

  // 1) Only 1 Android case selected (even with platform=auto) -> ONLY Android device kept
  const androidOnly = selectInheritedDeviceSlots(mixedDevices, {
    explicitPlatform: 'auto',
    selectedCases: [
      { id: 'entry-2-case-1', title: '入口 2（Android） / 2.1 正文着色' },
    ],
  });
  assert.deepEqual(
    androidOnly.slots.map((s) => s.key),
    ['macmini/AND-1']
  );
  assert.equal(androidOnly.filteredOutCount, 3);

  // 2) Explicit --platform ios + --concurrency 2 -> 2 iOS devices kept
  const iosCapped = selectInheritedDeviceSlots(mixedDevices, {
    explicitPlatform: 'ios',
    concurrency: 2,
    hasExplicitConcurrency: true,
    selectedCases: [
      { id: 'c1', title: '入口 1（iPhone） / 1.1' },
      { id: 'c2', title: '入口 1（iPhone） / 1.2' },
      { id: 'c3', title: '入口 1（iPhone） / 1.3' },
    ],
  });
  assert.deepEqual(
    iosCapped.slots.map((s) => s.key),
    ['macmini/IOS-1', 'macmini/IOS-2']
  );

  // 3) Mixed cases (1 iOS + 1 Android) -> 1 iOS + 1 Android kept (drops 2 idle iOS devices)
  const mixedPruned = selectInheritedDeviceSlots(mixedDevices, {
    explicitPlatform: 'auto',
    selectedCases: [
      { id: 'c1', title: '入口 1（iPhone） / 1.1' },
      { id: 'c2', title: '入口 2（Android） / 2.1' },
    ],
  });
  assert.deepEqual(
    mixedPruned.slots.map((s) => s.key),
    ['macmini/IOS-1', 'macmini/AND-1']
  );

  // 4) End-to-end CLI run with 4 inherited devices and only 1 Android case enabled in treeFile
  const tmp = makeTmpDir();
  const treeFile = path.join(tmp, 'only-android.tree.json');
  fs.writeFileSync(
    treeFile,
    JSON.stringify({
      version: 1,
      title: '正文着色',
      root: {
        id: 'root',
        kind: 'root',
        title: '正文着色',
        status: 'pending',
        enabled: true,
        children: [
          {
            id: 'entry-1',
            kind: 'entry',
            title: '入口 1（iPhone）',
            status: 'skipped',
            enabled: false,
            children: [
              {
                id: 'entry-1-case-1',
                kind: 'case',
                title: '1.1 iOS 场景',
                status: 'skipped',
                enabled: false,
                children: [
                  { id: 'entry-1-case-1-step-1', kind: 'step', title: '步骤1', status: 'skipped', enabled: false },
                ],
              },
            ],
          },
          {
            id: 'entry-2',
            kind: 'entry',
            title: '入口 2（Android）',
            status: 'pending',
            enabled: true,
            children: [
              {
                id: 'entry-2-case-1',
                kind: 'case',
                title: '2.1 Android 场景',
                status: 'pending',
                enabled: true,
                children: [
                  { id: 'entry-2-case-1-step-1', kind: 'step', title: '步骤1', status: 'pending', enabled: true },
                ],
              },
            ],
          },
        ],
      },
    }),
    'utf-8'
  );

  const startedTitles = [];
  const run = createRunner(tmp, {
    execCmd: async (cmd, args) => {
      if (cmd === 'agent-cli' && args[0] === 'start') {
        const tIdx = args.indexOf('--title');
        startedTitles.push(tIdx >= 0 ? args[tIdx + 1] : '');
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            threadId: 'mcp:and-only',
            threadLink: 't3://thread/and-only',
            reply: '<!-- T3_AUTOTEST_CASE_RESULT {"caseId":"entry-2-case-1","status":"passed","nodes":{"entry-2-case-1-step-1":"passed"}} -->',
          }),
          stderr: '',
        };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    },
  });

  const res = await run([
    'run',
    '--cwd',
    tmp,
    '--platform',
    'auto',
    '--playbook',
    'none',
    '--tree-file',
    treeFile,
    '--leased-devices-json',
    JSON.stringify(mixedDevices),
  ]);
  assert.equal(res.code, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.parallel, false);
  assert.equal(out.platform, 'android');
  assert.equal(out.device, 'macmini/AND-1');
  assert.equal(out.target, 'com.netease.cloudmusic');
  assert.equal(startedTitles.length, 1);
  assert.match(startedTitles[0], /\(android\)/);
});

test('runParallelCasePool does not retry or finalize when aborted mid-flight', async () => {
  let aborted = false;
  let invokeCount = 0;
  let inFlight = 0;
  const resolvers = [];

  const res = await runParallelCasePool({
    slots: [
      { key: 'mm/D1', hostId: 'mm', t3HostId: 'mm', hostLabel: 'Mac mini', deviceId: 'D1', name: 'iPhone 16', platform: 'ios' },
      { key: 'mm/D2', hostId: 'mm', t3HostId: 'mm', hostLabel: 'Mac mini', deviceId: 'D2', name: 'iPhone 17', platform: 'ios' },
    ],
    cases: [
      { id: 'c1', title: '入口 1（iPhone） / 1.1', leafIds: ['c1-s1'], lines: ['- (c1-s1) [step] 步骤1'] },
      { id: 'c2', title: '入口 1（iPhone） / 1.2', leafIds: ['c2-s1'], lines: ['- (c2-s1) [step] 步骤1'] },
      { id: 'c3', title: '入口 1（iPhone） / 1.3', leafIds: ['c3-s1'], lines: ['- (c3-s1) [step] 步骤1'] },
    ],
    basePromptCtx: { cwd: '/tmp', platform: 'ios' },
    invokeT3: async () => {
      invokeCount += 1;
      inFlight += 1;
      return new Promise((resolve) => {
        resolvers.push(resolve);
        if (inFlight === 2) {
          // Simulate SIGTERM arriving while BOTH workers are simultaneously in flight
          aborted = true;
          for (const r of resolvers.splice(0)) {
            r({ ok: false, exitCode: 143, error: 'agent-cli exit 143', reply: '' });
          }
        }
      });
    },
    cwd: '/tmp',
    title: 'Abort Test',
    profile: 'fast',
    model: '',
    timeoutMs: 60_000,
    activeTreeFile: '',
    retryFlaky: true,
    finalizeCloseDevice: true,
    knowledgeEnabled: false,
    isAborted: () => aborted,
    stderrWrite: () => {},
  });

  // Must NOT spawn retry/wave-2 calls or finalize calls after abort
  assert.equal(invokeCount, 2);
  assert.equal(res.workers.every((w) => w.status === 'stopped'), true);
});
