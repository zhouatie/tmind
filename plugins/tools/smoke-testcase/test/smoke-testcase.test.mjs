import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildRefinePrompt,
  buildSmokePrompt,
  buildTreeFromParentCases,
  collectProjectDocsSummary,
  computeTreeCounts,
  extractJsonFromAiReply,
  mergeRefinedTree,
  normalizeGeneratedTree,
  parseFlowItem,
  parseSmokeArgs,
  runSmokeTestcase,
} from '../src/core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../../..');

function makeTmpDir(prefix = 'smoke-tc-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('parseSmokeArgs parses subcommands, flags, and rejects invalid mode or target-type', () => {
  const gen = parseSmokeArgs([
    'generate',
    '--cwd',
    '/tmp/demo',
    '--name',
    'cli-tool',
    '--target-type',
    'cli',
    '--ai-provider',
    't3',
    '--ai-profile',
    'coding',
    '--dry-run',
  ]);
  assert.equal(gen.subcommand, 'generate');
  assert.equal(gen.mode, 'ai');
  assert.equal(gen.name, 'cli-tool');
  assert.equal(gen.targetType, 'cli');
  assert.equal(gen.aiProvider, 't3');
  assert.equal(gen.aiProfile, 'coding');
  assert.equal(gen.dryRun, true);

  const follow = parseSmokeArgs([
    'follow-up',
    '--tree-file',
    '/tmp/a.tree.json',
    '-m',
    '补充异常场景',
    '--target-node-id',
    'entry-1',
  ]);
  assert.equal(follow.subcommand, 'refine');
  assert.equal(follow.mode, 'refine');
  assert.equal(follow.message, '补充异常场景');
  assert.equal(follow.targetNodeId, 'entry-1');

  const reuse = parseSmokeArgs(['reuse', '--reset-status']);
  assert.equal(reuse.mode, 'reuse');
  assert.equal(reuse.resetStatus, true);

  assert.throws(() => parseSmokeArgs(['--mode', 'pull']), /不支持的 --mode/);
  assert.throws(() => parseSmokeArgs(['--target-type', 'unknown']), /不支持的 --target-type/);
  assert.throws(() => parseSmokeArgs(['--unknown-flag']), /未知参数/);
});

test('normalizeGeneratedTree preserves ordered flow interleaving steps and asserts with unique IDs', () => {
  assert.deepEqual(parseFlowItem('断言：返回退出码 0'), {
    kind: 'assert',
    title: '返回退出码 0',
  });
  assert.deepEqual(parseFlowItem('1. 运行 init 命令'), {
    kind: 'step',
    title: '运行 init 命令',
  });

  const tree = normalizeGeneratedTree(
    {
      title: 'CLI 工具 冒烟用例',
      entries: [
        {
          id: 'entry-1',
          title: 'CLI 初始化流程',
          cases: [
            {
              id: 'c1',
              title: '默认参数初始化',
              flow: [
                { id: 'dup', kind: 'step', title: '运行 tool init' },
                { id: 'dup', kind: 'assert', title: '生成配置文件且退出码为 0' },
                'expect: stderr 无报错输出',
                '步骤：重复执行 tool init',
                { kind: 'assert', title: '幂等跳过不覆盖已有配置' },
              ],
            },
          ],
        },
      ],
    },
    'fallback'
  );

  const leaves = tree.root.children[0].children[0].children;
  assert.deepEqual(
    leaves.map((n) => [n.kind, n.title]),
    [
      ['step', '运行 tool init'],
      ['assert', '生成配置文件且退出码为 0'],
      ['assert', 'stderr 无报错输出'],
      ['step', '重复执行 tool init'],
      ['assert', '幂等跳过不覆盖已有配置'],
    ]
  );
  // Duplicate IDs are made unique
  assert.notEqual(leaves[0].id, leaves[1].id);

  const stats = computeTreeCounts(tree);
  assert.equal(stats.entries, 1);
  assert.equal(stats.cases, 1);
  assert.equal(stats.leaves, 5);
  assert.equal(stats.pending, 5);
});

test('extractJsonFromAiReply parses fenced and prose-wrapped JSON cleanly', () => {
  const fenced = '好的，以下是冒烟用例：\n```json\n{"title":"Demo","entries":[]}\n```\n';
  assert.deepEqual(extractJsonFromAiReply(fenced), { title: 'Demo', entries: [] });

  const inline = '结果如下 {"title":"Inline","entries":[]} 结束';
  assert.deepEqual(extractJsonFromAiReply(inline), { title: 'Inline', entries: [] });
});

test('buildTreeFromParentCases supports flat cases, entries, and full tree documents', () => {
  const flat = buildTreeFromParentCases(
    {
      cases: [
        {
          title: '登录页 - 正常登录',
          steps: '1. 输入账号密码\n2. 点击登录',
          expected: '跳转至首页',
        },
      ],
    },
    'Demo 冒烟用例'
  );
  assert.equal(flat.root.children.length, 1);
  assert.equal(flat.root.children[0].title, '登录页');
  assert.equal(flat.root.children[0].children[0].children.length, 3);

  const fromEntries = buildTreeFromParentCases(
    {
      title: '直接条目',
      entries: [
        {
          title: '入口 A',
          cases: [{ title: '场景 A', flow: [{ kind: 'step', title: '操作' }] }],
        },
      ],
    },
    'fallback'
  );
  assert.equal(fromEntries.title, '直接条目');
  assert.equal(fromEntries.root.children[0].title, '入口 A');
});

test('runSmokeTestcase generates local tree via agent-cli using git & project docs context', async () => {
  const tmpDir = makeTmpDir();
  const wsDir = path.join(tmpDir, 'my-dev-tool');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(
    path.join(wsDir, 'package.json'),
    JSON.stringify({ name: 'my-dev-tool', description: 'Local helper CLI', bin: { mytool: './bin.js' } }),
    'utf-8'
  );
  fs.writeFileSync(path.join(wsDir, 'spec.md'), '# Spec\nSupports `mytool run` and `mytool check`.', 'utf-8');

  const agentCalls = [];
  const mockDeps = {
    checkBinary: async (bin) => bin === 'agent-cli',
    execGit: async (args) => {
      if (args[0] === 'rev-parse') return 'feat/my-tool\n';
      if (args[0] === 'status') return ' M src/cli.js\n';
      if (args[0] === 'diff') return ' src/cli.js | 42 ++++\n';
      return '';
    },
    execCmd: async (bin, args, options) => {
      assert.equal(bin, 'agent-cli');
      agentCalls.push({ args, input: options.input });
      const generatedJson = JSON.stringify({
        title: 'my-dev-tool 冒烟用例',
        entries: [
          {
            title: 'mytool run 主命令',
            description: '在项目根目录执行 CLI 命令',
            cases: [
              {
                title: '默认配置正常执行',
                flow: [
                  { kind: 'step', title: '执行 mytool run' },
                  { kind: 'assert', title: '退出码为 0 且输出结构化结果' },
                ],
              },
            ],
          },
        ],
      });
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          exitCode: 0,
          reply: `\`\`\`json\n${generatedJson}\n\`\`\``,
          threadId: 'thread-smoke-001',
          backend: 't3',
          model: 'gemini-3-flash',
        }),
        stderr: '',
      };
    },
    log: () => {},
  };

  try {
    const res = await runSmokeTestcase(
      parseSmokeArgs([
        'generate',
        '--cwd',
        wsDir,
        '--target-type',
        'cli',
        '--spec-file',
        './spec.md',
        '--prompt',
        '重点验证参数缺失时的错误提示',
      ]),
      mockDeps
    );

    assert.equal(res.exitCode, 0);
    assert.equal(res.result.ok, true);
    assert.equal(res.result.name, 'my-dev-tool');
    assert.equal(res.result.targetType, 'cli');
    assert.equal(res.result.aiThreadId, 'thread-smoke-001');
    assert.equal(res.result.aiBackend, 't3');
    assert.equal(res.result.treeViewFile, res.result.testcaseTreeFile);
    assert.equal(fs.existsSync(res.result.treeViewFile), true);
    assert.equal(res.result.stats.entries, 1);
    assert.equal(res.result.stats.cases, 1);
    assert.equal(res.result.stats.leaves, 2);

    assert.equal(agentCalls.length, 1);
    assert.deepEqual(agentCalls[0].args.slice(0, 5), [
      'run',
      '--caller',
      'smoke-testcase',
      '--cwd',
      wsDir,
    ]);
    assert.ok(agentCalls[0].args.includes('--json'));
    assert.match(agentCalls[0].input, /mytool run/);
    assert.match(agentCalls[0].input, /重点验证参数缺失时的错误提示/);
    assert.match(agentCalls[0].input, /feat\/my-tool/);

    // Reuse mode with --reset-status resets node statuses while keeping disabled nodes skipped
    const written = JSON.parse(fs.readFileSync(res.result.treeViewFile, 'utf-8'));
    written.root.children[0].children[0].children[0].status = 'passed';
    written.root.children[0].children[0].children[0].error = 'old err';
    written.root.children[0].children[0].children[1].enabled = false;
    fs.writeFileSync(res.result.treeViewFile, JSON.stringify(written, null, 2), 'utf-8');

    const reuseRes = await runSmokeTestcase(
      parseSmokeArgs(['reuse', '--cwd', wsDir, '--tree-file', res.result.treeViewFile, '--reset-status']),
      mockDeps
    );
    assert.equal(reuseRes.exitCode, 0);
    const resetTree = JSON.parse(fs.readFileSync(res.result.treeViewFile, 'utf-8'));
    assert.equal(resetTree.root.children[0].children[0].children[0].status, 'pending');
    assert.equal(resetTree.root.children[0].children[0].children[0].error, undefined);
    assert.equal(resetTree.root.children[0].children[0].children[1].status, 'skipped');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runSmokeTestcase refine preserves untouched sibling branches, runtime status, and falls back if thread resume fails', async () => {
  const tmpDir = makeTmpDir();
  const wsDir = path.join(tmpDir, 'web-app');
  fs.mkdirSync(wsDir, { recursive: true });
  const treeFile = path.join(wsDir, '.tmind-testcases', 'web-app.tree.json');
  fs.mkdirSync(path.dirname(treeFile), { recursive: true });

  const initialTree = {
    version: 1,
    title: 'web-app 冒烟用例',
    root: {
      id: 'root',
      kind: 'root',
      title: 'web-app 冒烟用例',
      status: 'pending',
      enabled: true,
      children: [
        {
          id: 'entry-1',
          kind: 'entry',
          title: '工作台首页',
          status: 'pending',
          enabled: true,
          children: [
            {
              id: 'entry-1-case-1',
              kind: 'case',
              title: '新建节点并运行',
              status: 'pending',
              enabled: true,
              children: [
                { id: 's1', kind: 'step', title: '右键点击画布新建节点', status: 'passed', enabled: true },
                { id: 'a1', kind: 'assert', title: '节点成功创建并开始执行', status: 'passed', enabled: true },
              ],
            },
          ],
        },
        {
          id: 'entry-2',
          kind: 'entry',
          title: '设置弹窗',
          status: 'pending',
          enabled: false,
          children: [
            {
              id: 'entry-2-case-1',
              kind: 'case',
              title: '保存配置',
              status: 'pending',
              enabled: false,
              children: [
                { id: 's2', kind: 'step', title: '打开设置弹窗', status: 'pending', enabled: false },
              ],
            },
          ],
        },
      ],
    },
  };
  fs.writeFileSync(treeFile, JSON.stringify(initialTree, null, 2), 'utf-8');

  const calls = [];
  const mockDeps = {
    checkBinary: async () => true,
    execGit: async () => '',
    log: () => {},
    env: {
      TMIND_INPUT: '补充空参数校验断言',
      TMIND_TREE_NODE_ID: 'entry-1-case-1',
      TMIND_TREE_NODE_TITLE: '新建节点并运行',
    },
    execCmd: async (bin, args, options) => {
      assert.equal(bin, 'agent-cli');
      calls.push({ args, input: options.input });
      if (args.includes('--thread')) {
        return { exitCode: 1, stdout: JSON.stringify({ ok: false, error: 'thread expired' }), stderr: '' };
      }
      // Return only the targeted entry-1 to test scope safety-net splice
      const refined = JSON.stringify({
        title: 'web-app 冒烟用例',
        entries: [
          {
            id: 'entry-1',
            title: '工作台首页',
            cases: [
              {
                id: 'entry-1-case-1',
                title: '新建节点并运行',
                flow: [
                  { id: 's1', kind: 'step', title: '右键点击画布新建节点' },
                  { id: 'a1', kind: 'assert', title: '节点成功创建并开始执行' },
                  { id: 'a2', kind: 'assert', title: '必填参数为空时阻止提交并给出提示' },
                ],
              },
            ],
          },
        ],
      });
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, exitCode: 0, reply: refined, threadId: 'thread-new-2', backend: 't3' }),
        stderr: '',
      };
    },
  };

  try {
    const res = await runSmokeTestcase(
      parseSmokeArgs([
        'refine',
        '--cwd',
        wsDir,
        '--tree-file',
        treeFile,
        '--ai-thread-id',
        'thread-old-expired',
      ]),
      mockDeps
    );

    assert.equal(res.exitCode, 0);
    assert.equal(res.result.aiThreadId, 'thread-new-2');
    assert.equal(calls.length, 2);
    assert.ok(calls[0].args.includes('--thread'));
    assert.equal(calls[1].args.includes('--thread'), false);
    assert.match(calls[1].input, /entry-1-case-1/);
    assert.match(calls[1].input, /补充空参数校验断言/);

    const updated = JSON.parse(fs.readFileSync(treeFile, 'utf-8'));
    assert.equal(updated.root.children.length, 2);
    assert.equal(updated.root.children[1].id, 'entry-2');
    assert.equal(updated.root.children[1].enabled, false);

    const leaves = updated.root.children[0].children[0].children;
    assert.equal(leaves.length, 3);
    assert.equal(leaves[0].status, 'passed');
    assert.equal(leaves[1].status, 'passed');
    assert.equal(leaves[2].id, 'a2');
    assert.equal(leaves[2].kind, 'assert');

    // Direct sanity check on mergeRefinedTree & prompts
    const direct = mergeRefinedTree(initialTree, updated);
    assert.equal(direct.root.children.length, 2);
    assert.match(buildRefinePrompt({ existingTree: initialTree, userMessage: '更新' }), /web-app 冒烟用例/);
    assert.match(buildSmokePrompt({ featureName: 'demo', targetType: 'api' }), /后端|接口/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runSmokeTestcase supports custom AI command, none mode from parent output, and dry-run', async () => {
  const tmpDir = makeTmpDir();
  const wsDir = path.join(tmpDir, 'custom-tool');
  fs.mkdirSync(wsDir, { recursive: true });
  const parentOut = path.join(tmpDir, 'parent.json');
  fs.writeFileSync(
    parentOut,
    JSON.stringify({
      cases: [
        {
          entry: '核心命令',
          title: '帮助信息输出',
          steps: '运行 tool --help',
          expected: '打印用法说明并返回 0',
        },
      ],
    }),
    'utf-8'
  );

  try {
    // 1. Dry-run does not invoke AI or write tree file
    let invoked = false;
    const dryRes = await runSmokeTestcase(
      parseSmokeArgs(['generate', '--cwd', wsDir, '--dry-run']),
      {
        execCmd: async () => {
          invoked = true;
          return { exitCode: 0, stdout: '', stderr: '' };
        },
        execGit: async () => '',
        log: () => {},
      }
    );
    assert.equal(dryRes.exitCode, 0);
    assert.equal(dryRes.result.dryRun, true);
    assert.equal(invoked, false);
    assert.equal(fs.existsSync(dryRes.result.treeViewFile), false);
    assert.ok(dryRes.result.promptPreview.length > 50);

    // 2. none mode converts parent output without AI
    const noneRes = await runSmokeTestcase(
      parseSmokeArgs([
        'generate',
        '--cwd',
        wsDir,
        '--ai-provider',
        'none',
        '--parent-output-file',
        parentOut,
      ]),
      { execGit: async () => '', log: () => {} }
    );
    assert.equal(noneRes.exitCode, 0);
    assert.equal(noneRes.result.stats.entries, 1);
    assert.equal(noneRes.result.stats.leaves, 2);

    // 3. custom provider runs shell command
    const customRes = await runSmokeTestcase(
      parseSmokeArgs([
        'generate',
        '--cwd',
        wsDir,
        '--ai-provider',
        'custom',
        '--ai-cmd',
        'fake-ai',
      ]),
      {
        execGit: async () => '',
        execShell: async (cmd) => {
          assert.equal(cmd, 'fake-ai');
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              title: '自定义生成',
              entries: [
                {
                  title: '入口 1',
                  cases: [{ title: '场景 1', flow: [{ kind: 'step', title: '执行' }] }],
                },
              ],
            }),
            stderr: '',
          };
        },
        log: () => {},
      }
    );
    assert.equal(customRes.exitCode, 0);
    assert.equal(customRes.result.aiBackend, 'custom');
    assert.equal(customRes.result.stats.leaves, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('collectProjectDocsSummary throws when explicit specFile does not exist', () => {
  const tmpDir = makeTmpDir();
  try {
    assert.throws(
      () => collectProjectDocsSummary(tmpDir, './missing-spec.md'),
      /找不到指定的需求\/规格文档/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('plugins/smoke-testcase.json manifest is valid, generic, and has no remote sync', async () => {
  const manifestPath = path.join(REPO_ROOT, 'plugins', 'smoke-testcase.json');
  const rawText = fs.readFileSync(manifestPath, 'utf-8');
  const raw = JSON.parse(rawText);

  // Zero business-specific coupling
  assert.doesNotMatch(rawText, /popo|raven|overmind|ommusic|netease/i);
  assert.equal(raw.treeViewEditable, true);
  assert.equal(raw.treeViewSyncCommand, undefined);
  assert.equal(raw.treeViewSyncLabel, undefined);
  assert.equal(raw.externalUrl, undefined);
  assert.deepEqual(raw.consumes, ['agent-cli']);

  // Validate against @tmind/core manifest validator
  const { validateToolManifest } = await import(
    path.join(REPO_ROOT, 'packages/core/dist/tool-registry.js')
  );
  const validated = validateToolManifest(raw);
  assert.equal(validated.id, 'smoke-testcase');
  assert.equal(validated.treeViewEditable, true);
  assert.equal(validated.treeViewSyncCommand, undefined);
  assert.ok(validated.followUp?.command);
});
