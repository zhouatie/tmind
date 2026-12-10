import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseKeyValueLines,
  readConfig,
  redactSecret,
  resolveRuntimeEnv,
} from '../src/config.mjs';
import { formatDeviceOptions, parseAdbDevices } from '../src/devices.mjs';
import {
  buildQuickYaml,
  extractYamlFromAiOutput,
  parseNaturalSteps,
  parseViewport,
} from '../src/yaml.mjs';
import {
  EXIT_CODES,
  detectRunnerKind,
  parseArgs,
  runCommand,
} from '../src/core.mjs';
import { extractHumanError, parseMidsceneHtmlReport } from '../src/report-parser.mjs';
import { prepareIsolatedRunTree, readTreeFile } from '../src/tree.mjs';

function makeTmpDir(prefix = 'midscene-cli-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('parseKeyValueLines & resolveRuntimeEnv respect precedence and redact keys', () => {
  const tmpDir = makeTmpDir();
  try {
    fs.writeFileSync(
      path.join(tmpDir, '.env'),
      [
        '# comment',
        'export MIDSCENE_MODEL_NAME="qwen-from-dotenv"',
        'MIDSCENE_MODEL_API_KEY="sk-dotenv-12345678"',
        'CUSTOM_FLAG=hello # inline comment',
      ].join('\n'),
      'utf-8'
    );

    const parsed = parseKeyValueLines('FOO=bar\nQUOTED="a\\nb"');
    assert.equal(parsed.FOO, 'bar');
    assert.equal(parsed.QUOTED, 'a\nb');

    const resolved = resolveRuntimeEnv({
      config: {
        modelBaseUrl: 'https://cfg.example/v1',
        modelApiKey: 'sk-config-99999999',
        modelName: 'qwen-from-config',
        modelFamily: 'qwen3-vl',
        extraEnv: 'MIDSCENE_EXTRA=from-cfg',
      },
      cwd: tmpDir,
      processEnv: {
        MIDSCENE_MODEL_BASE_URL: 'https://proc.example/v1',
      },
      overrides: {
        modelName: 'override-model',
      },
      runDir: path.join(tmpDir, 'out'),
      cacheEnabled: true,
    });

    assert.equal(resolved.hasModelKey, true);
    assert.equal(resolved.env.MIDSCENE_MODEL_BASE_URL, 'https://proc.example/v1');
    assert.equal(resolved.env.MIDSCENE_MODEL_API_KEY, 'sk-dotenv-12345678');
    assert.equal(resolved.env.MIDSCENE_MODEL_NAME, 'override-model');
    assert.equal(resolved.env.MIDSCENE_MODEL_FAMILY, 'qwen3-vl');
    assert.equal(resolved.env.MIDSCENE_EXTRA, 'from-cfg');
    assert.equal(resolved.env.CUSTOM_FLAG, 'hello');
    assert.equal(resolved.env.MIDSCENE_CACHE, 'true');
    assert.equal(resolved.summary.MIDSCENE_MODEL_API_KEY, redactSecret('sk-dotenv-12345678'));
    assert.ok(!resolved.summary.MIDSCENE_MODEL_API_KEY.includes('dotenv'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('config write-form / read-form / show round-trip and allow clearing fields', async () => {
  const tmpDir = makeTmpDir();
  const cfgPath = path.join(tmpDir, 'config.json');
  const env = { MIDSCENE_CLI_CONFIG: cfgPath };
  try {
    const writeRes = await runCommand(
      parseArgs([
        'config',
        'write-form',
        '--model-base-url',
        'https://ark.example/v3',
        '--model-api-key',
        'sk-secret-key-9876',
        '--model-name',
        'doubao-seed',
        '--model-family',
        'doubao-seed',
        '--default-headed',
        'true',
        '--default-cache',
        'false',
      ]),
      { env }
    );
    assert.equal(writeRes.exitCode, EXIT_CODES.OK);
    assert.equal(writeRes.result.ok, true);

    const readRes = await runCommand(parseArgs(['config', 'read-form']), { env });
    assert.equal(readRes.result.modelBaseUrl, 'https://ark.example/v3');
    assert.equal(readRes.result.modelApiKey, 'sk-secret-key-9876');
    assert.equal(readRes.result.defaultHeaded, true);
    assert.equal(readRes.result.defaultCache, false);

    // Clear modelApiKey explicitly
    await runCommand(parseArgs(['config', 'write-form', '--model-api-key', '']), { env });
    const afterClear = readConfig({ env });
    assert.equal(afterClear.config.modelApiKey, '');
    assert.equal(afterClear.config.modelName, 'doubao-seed');

    const showRes = await runCommand(parseArgs(['config', 'show']), { env });
    assert.equal(showRes.result.exists, true);
    assert.equal(showRes.result.config.modelApiKey, '');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseAdbDevices & formatDeviceOptions sort physical/online first', () => {
  const raw = `List of devices attached
emulator-5554          device product:sdk_gphone64_arm64 model:Pixel_6_API_34 device:emu64a transport_id:2
R5CR12345AB            device usb:1-1 product:b0q model:SM_S9080 device:b0q transport_id:1
emulator-5556          offline transport_id:3
`;
  const devices = parseAdbDevices(raw);
  assert.equal(devices.length, 3);
  const options = formatDeviceOptions(devices, { includeAuto: true });
  assert.equal(options[0].value, '');
  assert.equal(options[1].value, 'R5CR12345AB');
  assert.match(options[1].label, /真机/);
  assert.equal(options[2].value, 'emulator-5554');
  assert.match(options[2].label, /模拟器/);
  assert.equal(options[3].value, 'emulator-5556');
  assert.match(options[3].label, /\[offline\]/);
});

test('parseNaturalSteps & buildQuickYaml generate valid YAML for web, android, and ios', () => {
  assert.deepEqual(parseViewport('1440x900'), { width: 1440, height: 900 });
  assert.equal(parseViewport('bad'), null);

  const flow = parseNaturalSteps(
    [
      '1. 点击搜索框并输入 "headphones"',
      'wait: 搜索结果列表出现',
      'tap: 第一个商品卡片',
      'sleep: 500',
      'query: 提取商品标题和价格',
      'assert: 页面顶部显示「商品详情」',
    ].join('\n'),
    '无报错弹窗'
  );
  assert.deepEqual(
    flow.map((f) => f.type),
    ['ai', 'aiWaitFor', 'aiTap', 'sleep', 'aiQuery', 'aiAssert', 'aiAssert']
  );

  const webYaml = buildQuickYaml({
    platform: 'web',
    url: 'http://127.0.0.1:3468',
    viewport: '1280x800',
    taskName: '工作台冒烟',
    stepsText: '点击新建节点\nassert: 弹出工具菜单',
    cacheId: 'tmind-smoke',
  });
  assert.match(webYaml, /^web:/m);
  assert.match(webYaml, /url: "http:\/\/127\.0\.0\.1:3468"/);
  assert.match(webYaml, /viewportWidth: 1280/);
  assert.match(webYaml, /id: "tmind-smoke"/);
  assert.match(webYaml, /- aiAssert: "弹出工具菜单"/);

  const androidYaml = buildQuickYaml({
    platform: 'android',
    device: 'emulator-5554',
    app: 'com.example.app',
    stepsText: '打开我的页面',
    assertText: '头像正常展示',
  });
  assert.match(androidYaml, /^android:/m);
  assert.match(androidYaml, /deviceId: "emulator-5554"/);
  assert.match(androidYaml, /launch: "com\.example\.app"/);

  const iosYaml = buildQuickYaml({
    platform: 'ios',
    device: '00008110-0011223344',
    app: 'com.example.ios',
    wdaHost: '127.0.0.1',
    wdaPort: '8100',
    stepsText: '点击登录按钮',
  });
  assert.match(iosYaml, /^ios:/m);
  assert.match(iosYaml, /udid: "00008110-0011223344"/);
  assert.match(iosYaml, /wdaPort: 8100/);
});

test('extractYamlFromAiOutput strips markdown fences and validates structure', () => {
  const yaml = extractYamlFromAiOutput(
    'Here is your YAML:\n```yaml\nweb:\n  url: "https://example.com"\ntasks:\n  - name: smoke\n    flow:\n      - ai: click login\n```\n'
  );
  assert.match(yaml, /^web:/);
  assert.match(yaml, /tasks:/);

  assert.throws(() => extractYamlFromAiOutput('just plain text without yaml'), /tasks:|cases:/);
});

test('detectRunnerKind identifies midscene-test vs midscene automatically', () => {
  const tmpDir = makeTmpDir();
  try {
    const newYaml = path.join(tmpDir, 'modern.yaml');
    fs.writeFileSync(newYaml, 'cases:\n  - name: test\n    steps:\n      - aiAct: click\n', 'utf-8');
    assert.equal(
      detectRunnerKind({ requestedRunner: 'auto', files: newYaml, cwd: tmpDir }),
      'midscene-test'
    );

    const legacyYaml = path.join(tmpDir, 'legacy.yaml');
    fs.writeFileSync(legacyYaml, 'tasks:\n  - name: test\n    flow:\n      - ai: click\n', 'utf-8');
    assert.equal(
      detectRunnerKind({ requestedRunner: 'auto', files: legacyYaml, cwd: tmpDir }),
      'midscene'
    );

    fs.writeFileSync(path.join(tmpDir, 'midscene.config.ts'), 'export default {};\n', 'utf-8');
    assert.equal(detectRunnerKind({ requestedRunner: 'auto', cwd: tmpDir }), 'midscene-test');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runCommand quick mode supports dry-run without API key', async () => {
  const tmpDir = makeTmpDir();
  const cfgPath = path.join(tmpDir, 'empty-config.json');
  try {
    const res = await runCommand(
      parseArgs([
        'run',
        '--cwd',
        tmpDir,
        '--mode',
        'quick',
        '--platform',
        'web',
        '--url',
        'http://127.0.0.1:3456',
        '--steps',
        '点击新建工作流',
        '--assert',
        '出现画布根节点',
        '--save-yaml',
        './e2e/smoke.yaml',
        '--dry-run',
      ]),
      {
        env: { MIDSCENE_CLI_CONFIG: cfgPath },
        isBinaryAvailable: async (bin) => bin === 'midscene',
      }
    );

    assert.equal(res.exitCode, EXIT_CODES.OK);
    assert.equal(res.result.status, 'dry-run');
    assert.equal(res.result.hasModelKey, false);
    assert.equal(res.result.yamlPath, path.join(tmpDir, 'e2e/smoke.yaml'));
    assert.equal(fs.existsSync(res.result.yamlPath), true);
    assert.match(res.result.command, /^midscene /);

    // Without --save-yaml, dry-run must not write generated files to disk
    const resNoWrite = await runCommand(
      parseArgs([
        'run',
        '--cwd',
        tmpDir,
        '--mode',
        'quick',
        '--platform',
        'web',
        '--url',
        'http://127.0.0.1:3456',
        '--steps',
        '检查首页',
        '--dry-run',
      ]),
      {
        env: { MIDSCENE_CLI_CONFIG: cfgPath },
        isBinaryAvailable: async (bin) => bin === 'midscene',
      }
    );
    assert.equal(resNoWrite.exitCode, EXIT_CODES.OK);
    assert.equal(fs.existsSync(resNoWrite.result.yamlPath), false);
    assert.match(resNoWrite.result.generatedYaml, /检查首页/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runCommand executes midscene, inherits parent cases, and collects newest HTML report', async () => {
  const tmpDir = makeTmpDir();
  const cfgPath = path.join(tmpDir, 'config.json');
  const parentOut = path.join(tmpDir, 'parent.out');
  try {
    fs.writeFileSync(
      parentOut,
      JSON.stringify({
        cases: [
          {
            title: '搜索歌曲',
            steps: '点击搜索栏输入周杰伦',
            expected: '展示歌曲搜索结果列表',
          },
        ],
      }),
      'utf-8'
    );

    const invoked = [];
    const res = await runCommand(
      parseArgs([
        'run',
        '--cwd',
        tmpDir,
        '--mode',
        'quick',
        '--platform',
        'android',
        '--device',
        'emulator-5554',
        '--app',
        'com.example.music',
        '--parent-output-file',
        parentOut,
      ]),
      {
        env: {
          MIDSCENE_CLI_CONFIG: cfgPath,
          MIDSCENE_MODEL_API_KEY: 'sk-test-1234567890',
          MIDSCENE_MODEL_NAME: 'qwen3-vl-plus',
        },
        isBinaryAvailable: async (bin) => bin === 'midscene',
        execCmd: async (bin, args, options) => {
          invoked.push({ bin, args, env: options.env });
          const reportDir = path.join(options.env.MIDSCENE_RUN_DIR, 'report');
          fs.mkdirSync(reportDir, { recursive: true });
          fs.writeFileSync(path.join(reportDir, 'android-run.html'), '<html>ok</html>', 'utf-8');
          return { exitCode: 0, stdout: 'done', stderr: '' };
        },
      }
    );

    assert.equal(res.exitCode, EXIT_CODES.OK);
    assert.equal(res.result.status, 'passed');
    assert.equal(invoked.length, 1);
    assert.equal(invoked[0].bin, 'midscene');
    assert.match(res.result.reportPath, /android-run\.html$/);
    assert.equal(fs.existsSync(res.result.yamlPath), true);
    const yamlContent = fs.readFileSync(res.result.yamlPath, 'utf-8');
    assert.match(yamlContent, /- name: "搜索歌曲"/);
    assert.match(yamlContent, /- ai: "点击搜索栏输入周杰伦"/);
    assert.match(yamlContent, /- aiAssert: "展示歌曲搜索结果列表"/);
    assert.match(yamlContent, /deviceId: "emulator-5554"/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runCommand fails with CONFIG_MISSING when model key is absent in non-dry-run mode', async () => {
  const tmpDir = makeTmpDir();
  const cfgPath = path.join(tmpDir, 'config.json');
  try {
    await assert.rejects(
      () =>
        runCommand(
          parseArgs([
            'run',
            '--cwd',
            tmpDir,
            '--mode',
            'quick',
            '--platform',
            'web',
            '--url',
            'https://example.com',
            '--steps',
            '查看页面',
          ]),
          {
            env: { MIDSCENE_CLI_CONFIG: cfgPath },
            isBinaryAvailable: async (bin) => bin === 'midscene',
          }
        ),
      (err) => err.exitCode === EXIT_CODES.CONFIG_MISSING && /MIDSCENE_MODEL_API_KEY/.test(err.message)
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runCommand ai-gen mode invokes agent-cli, writes YAML, and reports failure cleanly', async () => {
  const tmpDir = makeTmpDir();
  const cfgPath = path.join(tmpDir, 'config.json');
  try {
    const res = await runCommand(
      parseArgs([
        'run',
        '--cwd',
        tmpDir,
        '--mode',
        'ai-gen',
        '--platform',
        'web',
        '--url',
        'http://127.0.0.1:3456',
        '--steps',
        '验证页面标题与按钮交互',
        '--headed',
      ]),
      {
        env: {
          MIDSCENE_CLI_CONFIG: cfgPath,
          MIDSCENE_MODEL_API_KEY: 'sk-test-1234567890',
        },
        isBinaryAvailable: async (bin) => bin === 'agent-cli' || bin === 'midscene',
        execCmd: async (bin, args, options) => {
          if (bin === 'agent-cli') {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                reply:
                  '```yaml\nweb:\n  url: "http://127.0.0.1:3456"\ntasks:\n  - name: "ai-smoke"\n    flow:\n      - aiAssert: "页面正常显示"\n```',
              }),
              stderr: '',
            };
          }
          if (bin === 'midscene') {
            const reportDir = path.join(options.env.MIDSCENE_RUN_DIR, 'report');
            fs.mkdirSync(reportDir, { recursive: true });
            fs.writeFileSync(path.join(reportDir, 'failed.html'), '<html>fail</html>', 'utf-8');
            return { exitCode: 1, stdout: '', stderr: 'assertion failed' };
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      }
    );

    assert.equal(res.exitCode, 1);
    assert.equal(res.result.status, 'failed');
    assert.match(res.result.reportPath, /failed\.html$/);
    assert.match(fs.readFileSync(res.result.yamlPath, 'utf-8'), /ai-smoke/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('midscene-cli tree mark/reset and tree-driven execution skips disabled branches and updates live status', async () => {
  const tmpDir = makeTmpDir();
  const cfgPath = path.join(tmpDir, 'config.json');
  const treeFile = path.join(tmpDir, 'suite.tree.json');
  try {
    fs.writeFileSync(
      treeFile,
      JSON.stringify(
        {
          version: 1,
          title: '年报测试',
          root: {
            id: 'root',
            kind: 'root',
            title: '年报测试',
            enabled: true,
            children: [
              {
                id: 'entry-1',
                kind: 'entry',
                title: '分享入口',
                enabled: true,
                children: [
                  {
                    id: 'case-enabled',
                    kind: 'case',
                    title: '已勾选场景',
                    enabled: true,
                    children: [
                      { id: 's1', kind: 'step', title: '滑动找到目标评论', enabled: true, status: 'pending' },
                      { id: 'a1', kind: 'assert', title: '昵称显示为纯色', enabled: true, status: 'pending' },
                      { id: 's2', kind: 'step', title: '点击昵称', enabled: true, status: 'pending' },
                      { id: 'a2', kind: 'assert', title: '跳转到个人主页', enabled: true, status: 'pending' },
                    ],
                  },
                  {
                    id: 'case-disabled',
                    kind: 'case',
                    title: '未勾选场景',
                    enabled: false,
                    children: [
                      { id: 's2', kind: 'step', title: '不应执行', enabled: false, status: 'pending' },
                    ],
                  },
                ],
              },
            ],
          },
        },
        null,
        2
      ),
      'utf-8'
    );

    const invoked = [];
    const runRes = await runCommand(
      parseArgs([
        'run',
        '--cwd',
        tmpDir,
        '--mode',
        'quick',
        '--platform',
        'android',
        '--app',
        'com.example.music',
        '--tree-file',
        treeFile,
      ]),
      {
        env: {
          MIDSCENE_CLI_CONFIG: cfgPath,
          MIDSCENE_MODEL_API_KEY: 'sk-test-12345678',
        },
        isBinaryAvailable: async (bin) => bin === 'midscene',
        execCmd: async (bin, args) => {
          invoked.push({ bin, args });
          return { exitCode: 0, stdout: 'ok', stderr: '' };
        },
      }
    );

    assert.equal(runRes.exitCode, EXIT_CODES.OK);
    assert.equal(runRes.result.totalUnits, 1);
    assert.equal(runRes.result.passedUnits, 1);
    assert.equal(invoked.length, 1);

    // Verify interleaved step -> assert -> step -> assert order in generated Midscene YAML
    const generatedYamlPath = invoked[0].args[0];
    const generatedYaml = fs.readFileSync(generatedYamlPath, 'utf-8');
    const idxS1 = generatedYaml.indexOf('- ai: "滑动找到目标评论"');
    const idxA1 = generatedYaml.indexOf('- aiAssert: "昵称显示为纯色"');
    const idxS2 = generatedYaml.indexOf('- ai: "点击昵称"');
    const idxA2 = generatedYaml.indexOf('- aiAssert: "跳转到个人主页"');
    assert.ok(idxS1 > 0 && idxA1 > idxS1 && idxS2 > idxA1 && idxA2 > idxS2);

    const updatedTree = JSON.parse(fs.readFileSync(treeFile, 'utf-8'));
    const entry = updatedTree.root.children[0];
    assert.equal(entry.children[0].status, 'passed');
    assert.equal(entry.children[1].status, 'skipped');

    // Manual tree mark subcommand
    const markRes = await runCommand(
      parseArgs([
        'tree',
        'mark',
        '--file',
        treeFile,
        '--node',
        'a1',
        '--status',
        'blocked',
        '--error',
        '弹窗遮挡',
      ])
    );
    assert.equal(markRes.exitCode, EXIT_CODES.OK);
    assert.equal(markRes.result.stats.blocked, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseMidsceneHtmlReport extracts per-step pass/fail, AI thought reason, and inline screenshots', () => {
  const tmpDir = makeTmpDir();
  try {
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const dump = {
      groupName: 'SVIP 昵称',
      executions: [
        {
          name: 'Launch',
          tasks: [{ type: 'Action Space', subType: 'Launch', status: 'finished', timing: { cost: 1000 } }],
        },
        {
          name: 'Act - 进入评论区',
          tasks: [
            {
              type: 'Planning',
              subType: 'Plan',
              status: 'finished',
              timing: { cost: 2100 },
              recorder: [{ screenshot: { type: 'midscene_screenshot_ref', id: 'img-1', storage: 'inline' } }],
            },
          ],
        },
        {
          name: 'Assert - 昵称展示纯色',
          tasks: [
            {
              type: 'Insight',
              subType: 'Assert',
              status: 'finished',
              output: false,
              thought: '截图中昵称仍为默认深灰色，未显示配置纯色',
              timing: { cost: 1500 },
              recorder: [{ screenshot: { type: 'midscene_screenshot_ref', id: 'img-2', storage: 'inline' } }],
            },
          ],
        },
      ],
    };
    const reportPath = path.join(tmpDir, 'sample.html');
    fs.writeFileSync(
      reportPath,
      [
        '<html><body>',
        `<script type="midscene-image" data-id="img-1">data:image/png;base64,${pngBase64}</script>`,
        `<script type="midscene-image" data-id="img-2">data:image/png;base64,${pngBase64}</script>`,
        `<script type="midscene_web_dump" type="application/json">${JSON.stringify(dump)}</script>`,
        '</body></html>',
      ].join('\n'),
      'utf-8'
    );

    const parsed = parseMidsceneHtmlReport(reportPath, {
      screenshotsDir: path.join(tmpDir, 'shots'),
      unitId: 'case-1',
    });
    assert.ok(parsed);
    assert.equal(parsed.steps.length, 2);
    assert.equal(parsed.steps[0].status, 'passed');
    assert.equal(parsed.steps[0].durationMs, 2100);
    assert.equal(fs.existsSync(parsed.steps[0].screenshotPath), true);
    assert.equal(parsed.steps[1].status, 'failed');
    assert.match(parsed.steps[1].error, /默认深灰色/);
    assert.equal(fs.existsSync(parsed.steps[1].screenshotPath), true);

    assert.equal(
      extractHumanError('', 'AssertionError: 断言失败\n    at Object.runTests (file:///a.js:1:1)'),
      'AssertionError: 断言失败'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('prepareIsolatedRunTree isolates midscene execution tree and publishes TMIND_CONTEXT_FILE', () => {
  const tmpDir = makeTmpDir();
  try {
    const sourceTreeFile = path.join(tmpDir, 'suite.tree.json');
    const contextFile = path.join(tmpDir, 'node.context.json');
    fs.writeFileSync(
      sourceTreeFile,
      JSON.stringify({
        version: 1,
        title: '示例套件',
        root: {
          id: 'root',
          kind: 'root',
          title: '示例套件',
          enabled: true,
          children: [
            {
              id: 's1',
              kind: 'step',
              title: '步骤 1',
              status: 'failed',
              error: '旧错误',
              enabled: true,
            },
          ],
        },
      }),
      'utf-8'
    );

    const prepared = prepareIsolatedRunTree(sourceTreeFile, {
      toolTag: 'midscene',
      nodeId: 'n_mid_1',
      contextFile,
    });
    assert.equal(prepared.isolated, true);
    assert.notEqual(prepared.treeFile, sourceTreeFile);
    const runDoc = readTreeFile(prepared.treeFile);
    assert.equal(runDoc.root.children[0].status, 'pending');
    assert.equal(runDoc.root.children[0].error, undefined);

    const ctx = JSON.parse(fs.readFileSync(contextFile, 'utf-8'));
    assert.equal(ctx.treeViewFile, prepared.treeFile);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
