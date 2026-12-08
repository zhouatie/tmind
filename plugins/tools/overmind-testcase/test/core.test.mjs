import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EXIT_CODES,
  InvalidInputError,
  MwsAuthError,
  buildDefaultPlanTitle,
  checkMwsAuth,
  cleanTaskTitleForPlan,
  extractIssueKey,
  extractJsonPayloadFromText,
  formatMarkdownSummary,
  formatTextSummary,
  normalizeTestCase,
  parseArgs,
  runCreateTestcases,
  unwrapCasesPayload,
} from '../src/core.mjs';

function makeAuthOk(email = 'zhoushitie@corp.netease.com') {
  return {
    credentials_exists: true,
    ds_expire_at: Math.floor(Date.now() / 1000) + 3600,
    live_status: { ok: true, user: { email, username: 'zhoushitie' } },
    user: { email, username: 'zhoushitie' },
  };
}

function makeTaskDetail(refKey, title, description = '修复手机号输入校验与提交交互') {
  return {
    code: 200,
    message: 'success',
    result: {
      key: refKey,
      link: `https://music-overmind.hz.netease.com/1/requirement/issues/${refKey}`,
      fields: [
        { name: '所属项目', value: '1' },
        { name: '类型', value: 'TASK' },
        { name: '优先级', value: 'P1' },
        { name: '标题', value: title },
        { name: '描述', value: description },
      ],
    },
  };
}

describe('extractIssueKey & plan title helpers', () => {
  it('extracts issue keys from URLs, branches, and raw inputs', () => {
    assert.equal(
      extractIssueKey('https://music-overmind.hz.netease.com/1/requirement/issues/OMMUSIC-4037990'),
      'OMMUSIC-4037990'
    );
    assert.equal(
      extractIssueKey('https://music-overmind.hz.netease.com/1/requirement/issues/ommusic-3966895/testing'),
      'OMMUSIC-3966895'
    );
    assert.equal(extractIssueKey('feat/OMMUSIC-4037990-phone-check'), 'OMMUSIC-4037990');
    assert.equal(extractIssueKey('OMMUSIC-123'), 'OMMUSIC-123');
    assert.equal(extractIssueKey('no-key-here'), '');
  });

  it('strips leading org bracket tag when building default plan title', () => {
    assert.equal(
      cleanTaskTitleForPlan('【基础社区-大前端-前端发布】【二次元作者入驻】报名表单优化'),
      '【二次元作者入驻】报名表单优化'
    );
    assert.equal(
      buildDefaultPlanTitle(
        '【基础社区-大前端-前端发布】【二次元作者入驻】报名表单优化',
        'OMMUSIC-4037990',
        'smoke'
      ),
      '【二次元作者入驻】报名表单优化-冒烟测试计划'
    );
    assert.equal(
      buildDefaultPlanTitle('【单一标题】登录改造', 'OMMUSIC-4037990', 'audit'),
      '【单一标题】登录改造-验证测试计划'
    );
  });
});

describe('parseArgs & case normalization', () => {
  it('parses CLI options and shorthand flags', () => {
    const opts = parseArgs([
      'create',
      '--issue',
      'https://music-overmind.hz.netease.com/1/requirement/issues/OMMUSIC-4037990',
      '--phase',
      'audit',
      '--mark-pass',
      '--source',
      'single',
      '--case-title',
      '【冒烟】测试标题',
      '--case-priority',
      'p0',
      '--case-smoke',
      '--case-precondition',
      '1. 已登录',
      '--case-steps',
      '1. 点击提交',
      '--case-expected',
      '1. 提示成功',
    ]);
    assert.equal(opts.refKey, 'OMMUSIC-4037990');
    assert.equal(opts.testPhase, 'audit');
    assert.equal(opts.targetStatus, '测试通过');
    assert.equal(opts.casePriority, 'P0');
    assert.equal(opts.caseIsSmoke, true);
  });

  it('rejects missing body sections (precondition / steps / expected)', () => {
    assert.throws(
      () => normalizeTestCase({ title: '只有标题', priority: 'P0' }, 0, 'smoke'),
      InvalidInputError
    );
  });

  it('normalizes Chinese/English fields, smoke inference, and array multiline fields', () => {
    const c = normalizeTestCase(
      {
        标题: '【冒烟】手机号校验',
        前置条件: ['1. 打开报名页', '2. 已登录'],
        执行步骤: '1. 输入字母',
        预期结果: '1. 自动过滤',
      },
      0,
      'audit'
    );
    assert.equal(c.issueType, 'TESTCASE_EXE');
    assert.equal(c.isSmoke, true);
    assert.equal(c.smokeLabel, '是');
    assert.equal(c.priority, 'P0');
    assert.deepEqual(c.labels, ['冒烟']);
    assert.equal(c.precondition, '1. 打开报名页\n2. 已登录');
  });

  it('extracts JSON from fenced markdown blocks', () => {
    const raw = `下面是生成的测试用例：
\`\`\`json
{"refKey": "OMMUSIC-4037990", "cases": [{"title": "【冒烟】测试", "precondition": "1. a", "steps": "1. b", "expected": "1. c"}]}
\`\`\`
请查收。`;
    const parsed = extractJsonPayloadFromText(raw, 'parent');
    const unwrapped = unwrapCasesPayload(parsed, 'parent');
    assert.equal(unwrapped.meta.refKey, 'OMMUSIC-4037990');
    assert.equal(unwrapped.cases.length, 1);
  });
});

describe('checkMwsAuth', () => {
  it('throws MwsAuthError when credentials missing or token expired', async () => {
    await assert.rejects(
      () => checkMwsAuth({ checkMwsAuth: async () => ({ credentials_exists: false }) }),
      MwsAuthError
    );
    await assert.rejects(
      () =>
        checkMwsAuth(
          { checkMwsAuth: async () => ({ credentials_exists: true, ds_expire_at: 1000 }) },
          2000
        ),
      MwsAuthError
    );
  });
});

describe('runCreateTestcases end-to-end orchestration', () => {
  it('runs all 7 Overmind steps: create plan, add TESTCASE_EXE, diff key, write fields, mark pass, verify', async () => {
    const calls = [];
    let searchCount = 0;

    const deps = {
      checkMwsAuth: async () => makeAuthOk('zhoushitie@corp.netease.com'),
      sleep: async () => {},
      callMws: async (service, method, payload) => {
        calls.push({ service, method, payload });
        if (method === 'issue-get-issue-detail' && payload.json.issueKey === 'OMMUSIC-4037990') {
          return makeTaskDetail(
            'OMMUSIC-4037990',
            '【基础社区-大前端-前端发布】【二次元作者入驻】报名表单手机号校验'
          );
        }
        if (method === 'testcase-plan-get') {
          return { code: 200, message: null, result: null };
        }
        if (method === 'testcase-plan-create') {
          assert.equal(payload.json.type, 'system');
          assert.equal(payload.json.refKey, 'OMMUSIC-4037990');
          assert.equal(payload.json.issueKey, 'OMMUSIC-4037990');
          assert.equal(payload.json.owner, 'zhoushitie@corp.netease.com');
          assert.equal(payload.json.testPhase, 'smoke');
          return { code: 200, message: null, result: 51554 };
        }
        if (method === 'issue-searchbytitle') {
          searchCount += 1;
          if (searchCount === 1) {
            return { code: 200, result: { records: [] } };
          }
          return {
            code: 200,
            result: {
              records: [
                {
                  jiraKey: 'OMMUSIC-4037997',
                  issueType: 'TESTCASE_EXE',
                  deleted: 0,
                  title: '【冒烟】报名表单手机号校验',
                },
              ],
            },
          };
        }
        if (method === 'testcase-plan-testcases') {
          assert.equal(payload.json.planId, 51554);
          assert.equal(payload.json.issueDTOList[0].issueType, 'TESTCASE_EXE');
          return { code: 200, result: true };
        }
        if (method === 'issue-update') {
          assert.equal(payload.json.issueKey, 'OMMUSIC-4037997');
          assert.equal(payload.json.fields['是否冒烟'], '是');
          return {
            code: 200,
            result: {
              issueKey: 'OMMUSIC-4037997',
              issueUrl: 'https://music-overmind.hz.netease.com/1/requirement/issues/OMMUSIC-4037997',
              failedFields: [],
            },
          };
        }
        if (method === 'issue-get-issue-statuses') {
          const alreadyUpdated = calls.some((c) => c.method === 'issue-update-status');
          return {
            code: 200,
            result: {
              currentStatus: alreadyUpdated ? '测试通过' : '未执行',
              targets: [{ statusId: 12102, statusName: '测试通过' }],
            },
          };
        }
        if (method === 'issue-update-status') {
          assert.equal(payload.json.statusName, '测试通过');
          return {
            code: 200,
            result: {
              key: 'OMMUSIC-4037997',
              oldStatus: '未执行',
              newStatus: '测试通过',
              link: 'https://music-overmind.hz.netease.com/1/requirement/issues/OMMUSIC-4037997',
            },
          };
        }
        if (method === 'issue-get-issue-detail' && payload.json.issueKey === 'OMMUSIC-4037997') {
          return {
            code: 200,
            result: {
              key: 'OMMUSIC-4037997',
              link: 'https://music-overmind.hz.netease.com/1/requirement/issues/OMMUSIC-4037997',
              fields: [
                { name: '前置条件', value: '1. 打开报名浮层' },
                { name: '执行步骤', value: '1. 输入非法字符' },
                { name: '预期结果', value: '1. 自动过滤仅留数字' },
                { name: '是否冒烟', value: '是' },
              ],
            },
          };
        }
        if (method === 'testmodel-tc-statistic') {
          return {
            code: 200,
            result: {
              tcUrl: 'https://music-overmind.hz.netease.com/1/requirement/issues/OMMUSIC-4037990/testing',
              smokeResult: { casesCount: 1, testPassCount: 1, failedCount: 0, undoneCount: 0 },
              checkResult: { casesCount: 1, testPassCount: 1, failedCount: 0, undoneCount: 0 },
            },
          };
        }
        throw new Error(`Unexpected mws call: ${method}`);
      },
    };

    const opts = parseArgs([
      '--issue',
      'OMMUSIC-4037990',
      '--source',
      'single',
      '--case-title',
      '【冒烟】报名表单手机号校验',
      '--case-precondition',
      '1. 打开报名浮层',
      '--case-steps',
      '1. 输入非法字符',
      '--case-expected',
      '1. 自动过滤仅留数字',
      '--mark-pass',
    ]);

    const { exitCode, result } = await runCreateTestcases(opts, deps);
    assert.equal(exitCode, EXIT_CODES.OK);
    assert.equal(result.ok, true);
    assert.equal(result.planId, 51554);
    assert.equal(result.planCreated, true);
    assert.deepEqual(result.createdKeys, ['OMMUSIC-4037997']);
    assert.equal(result.cases[0].action, 'created');
    assert.equal(result.cases[0].statusBefore, '未执行');
    assert.equal(result.cases[0].statusAfter, '测试通过');
    assert.equal(result.cases[0].statusUpdated, true);
    assert.equal(result.cases[0].verified, true);
    assert.equal(result.statistic.smokeResult.testPassCount, 1);

    const textOut = formatTextSummary(result);
    assert.match(textOut, /OMMUSIC-4037997/);
    const mdOut = formatMarkdownSummary(result);
    assert.match(mdOut, /\| created \|/);
  });

  it('is idempotent on rerun: reuses existing plan, skips duplicate creation, skips status transition if already passed', async () => {
    const methodsCalled = [];
    const deps = {
      checkMwsAuth: async () => makeAuthOk(),
      sleep: async () => {},
      callMws: async (_service, method, payload) => {
        methodsCalled.push(method);
        if (method === 'issue-get-issue-detail' && payload.json.issueKey === 'OMMUSIC-4037990') {
          return makeTaskDetail('OMMUSIC-4037990', '报名表单优化');
        }
        if (method === 'testcase-plan-get') {
          return { code: 200, result: { id: 51554, title: '报名表单优化-冒烟测试计划' } };
        }
        if (method === 'issue-searchbytitle') {
          return {
            code: 200,
            result: {
              records: [
                {
                  jiraKey: 'OMMUSIC-4037997',
                  issueType: 'TESTCASE_EXE',
                  deleted: 0,
                  title: '【冒烟】报名表单手机号校验',
                },
              ],
            },
          };
        }
        if (method === 'issue-update') {
          return { code: 200, result: { issueKey: 'OMMUSIC-4037997', failedFields: [] } };
        }
        if (method === 'issue-get-issue-statuses') {
          return { code: 200, result: { currentStatus: '测试通过', targets: [] } };
        }
        if (method === 'issue-get-issue-detail' && payload.json.issueKey === 'OMMUSIC-4037997') {
          return {
            code: 200,
            result: {
              key: 'OMMUSIC-4037997',
              fields: [
                { name: '前置条件', value: '1. A' },
                { name: '执行步骤', value: '1. B' },
                { name: '预期结果', value: '1. C' },
                { name: '是否冒烟', value: '是' },
              ],
            },
          };
        }
        if (method === 'testmodel-tc-statistic') {
          return { code: 200, result: { tcUrl: 'https://music-overmind.hz.netease.com/1/requirement/issues/OMMUSIC-4037990/testing' } };
        }
        throw new Error(`Should not have called ${method}`);
      },
    };

    const opts = parseArgs([
      '--issue',
      'OMMUSIC-4037990',
      '--cases-json',
      JSON.stringify([
        {
          title: '【冒烟】报名表单手机号校验',
          precondition: '1. A',
          steps: '1. B',
          expected: '1. C',
        },
      ]),
      '--mark-pass',
    ]);

    const { exitCode, result } = await runCreateTestcases(opts, deps);
    assert.equal(exitCode, EXIT_CODES.OK);
    assert.equal(result.planCreated, false);
    assert.deepEqual(result.createdKeys, []);
    assert.deepEqual(result.updatedKeys, ['OMMUSIC-4037997']);
    assert.equal(result.cases[0].statusUpdated, false);
    assert.ok(!methodsCalled.includes('testcase-plan-create'));
    assert.ok(!methodsCalled.includes('testcase-plan-testcases'));
    assert.ok(!methodsCalled.includes('issue-update-status'));
  });

  it('supports dry-run without calling any mutating Overmind endpoints', async () => {
    const methodsCalled = [];
    const deps = {
      checkMwsAuth: async () => makeAuthOk(),
      execGit: async () => 'feat/OMMUSIC-4037990-test\n',
      callMws: async (_service, method, payload) => {
        methodsCalled.push(method);
        if (method === 'issue-get-issue-detail') {
          return makeTaskDetail(payload.json.issueKey, '需求标题');
        }
        if (method === 'testcase-plan-get') {
          return { code: 200, result: null };
        }
        if (method === 'issue-searchbytitle') {
          return { code: 200, result: { records: [] } };
        }
        throw new Error(`Mutating method called in dry-run: ${method}`);
      },
    };

    const opts = parseArgs([
      '--cases-json',
      JSON.stringify([
        {
          title: '【冒烟】预演用例',
          precondition: '1. 前置',
          steps: '1. 步骤',
          expected: '1. 预期',
        },
      ]),
      '--dry-run',
    ]);

    const { exitCode, result } = await runCreateTestcases(opts, deps);
    assert.equal(exitCode, EXIT_CODES.OK);
    assert.equal(result.dryRun, true);
    assert.equal(result.refKey, 'OMMUSIC-4037990');
    assert.equal(result.cases[0].action, 'would-create');
    assert.ok(!methodsCalled.includes('testcase-plan-create'));
    assert.ok(!methodsCalled.includes('testcase-plan-testcases'));
    assert.ok(!methodsCalled.includes('issue-update'));
  });

  it('defaults to T3 Code (t3) for AI generation and extracts reply + thread link', async () => {
    const cmdCalls = [];
    const deps = {
      checkMwsAuth: async () => makeAuthOk(),
      hasCommand: async (cmd) => cmd === 't3',
      execGit: async () => 'feat/OMMUSIC-4034307-demo\n',
      execCmd: async (bin, args, options) => {
        cmdCalls.push({ bin, args, hasClaudeCodeEnv: Boolean(options?.env?.CLAUDECODE) });
        if (bin === 't3' && args[0] === 'project') {
          return { stdout: '{}', stderr: '', exitCode: 0 };
        }
        if (bin === 't3' && args[0] === 'thread') {
          return {
            stdout: JSON.stringify({
              threadId: 'thr_test_123',
              link: 'http://127.0.0.1:3773/threads/thr_test_123',
              reply: JSON.stringify({
                cases: [
                  {
                    title: '【冒烟】T3 Code 生成的核心冒烟用例',
                    priority: 'P0',
                    isSmoke: true,
                    labels: ['冒烟'],
                    precondition: '1. 测试环境已就绪',
                    steps: '1. 进入页面并触发操作',
                    expected: '1. 页面响应正确无报错',
                  },
                ],
              }),
            }),
            stderr: '',
            exitCode: 0,
          };
        }
        throw new Error(`Unexpected command: ${bin} ${args.join(' ')}`);
      },
      callMws: async (_service, method, payload) => {
        if (method === 'issue-get-issue-detail') {
          return makeTaskDetail(payload.json.issueKey, 'T3 默认生成测试');
        }
        if (method === 'testcase-plan-get') {
          return { code: 200, result: null };
        }
        if (method === 'issue-searchbytitle') {
          return { code: 200, result: { records: [] } };
        }
        throw new Error(`Unexpected call: ${method}`);
      },
    };

    const opts = parseArgs(['--source', 'ai', '--dry-run']);
    assert.equal(opts.ai, 't3');
    const { exitCode, result } = await runCreateTestcases(opts, deps);
    assert.equal(exitCode, EXIT_CODES.OK);
    assert.equal(result.aiProvider, 't3');
    assert.equal(result.aiThreadLink, 'http://127.0.0.1:3773/threads/thr_test_123');
    assert.equal(result.aiThreadId, 'thr_test_123');
    assert.equal(result.cases[0].title, '【冒烟】T3 Code 生成的核心冒烟用例');
    assert.equal(cmdCalls.length, 2);
    assert.equal(cmdCalls[0].args[0], 'project');
    assert.equal(cmdCalls[1].args[0], 'thread');
    assert.equal(cmdCalls[1].hasClaudeCodeEnv, false);
  });

  it('supports AI generation mode with mocked claude CLI', async () => {
    let aiPromptReceived = '';
    const deps = {
      checkMwsAuth: async () => makeAuthOk(),
      hasCommand: async (cmd) => cmd === 'claude',
      execGit: async (args) => {
        if (args[0] === 'rev-parse') return 'feat/OMMUSIC-4037990-demo\n';
        if (args[0] === 'status') return 'M src/SignupSheet.tsx\n';
        return '';
      },
      execCmd: async (bin, _args, options) => {
        assert.equal(bin, 'claude');
        aiPromptReceived = options.input;
        return {
          stdout: `\`\`\`json
{
  "cases": [
    {
      "title": "【冒烟】AI 生成手机号校验用例",
      "priority": "P0",
      "isSmoke": true,
      "labels": ["冒烟"],
      "precondition": "1. 已打开报名表单",
      "steps": "1. 输入非数字字符",
      "expected": "1. 自动过滤非数字"
    }
  ]
}
\`\`\``,
          stderr: '',
          exitCode: 0,
        };
      },
      callMws: async (_service, method, payload) => {
        if (method === 'issue-get-issue-detail') {
          return makeTaskDetail(payload.json.issueKey, '报名表单手机号校验');
        }
        if (method === 'testcase-plan-get') {
          return { code: 200, result: { id: 51554, title: '报名表单手机号校验-冒烟测试计划' } };
        }
        if (method === 'issue-searchbytitle') {
          return { code: 200, result: { records: [] } };
        }
        throw new Error(`Unexpected call: ${method}`);
      },
    };

    const opts = parseArgs(['--source', 'ai', '--ai', 'auto', '--ai-prompt', '重点测全角数字', '--dry-run']);
    const { exitCode, result } = await runCreateTestcases(opts, deps);
    assert.equal(exitCode, EXIT_CODES.OK);
    assert.equal(result.source, 'ai');
    assert.equal(result.aiProvider, 'claude');
    assert.equal(result.cases.length, 1);
    assert.equal(result.cases[0].title, '【冒烟】AI 生成手机号校验用例');
    assert.match(aiPromptReceived, /重点测全角数字/);
    assert.match(aiPromptReceived, /SignupSheet\.tsx/);
  });

  it('returns PARTIAL_FAILURE when issue-update reports failedFields', async () => {
    const deps = {
      checkMwsAuth: async () => makeAuthOk(),
      sleep: async () => {},
      callMws: async (_service, method, payload) => {
        if (method === 'issue-get-issue-detail' && payload.json.issueKey === 'OMMUSIC-4037990') {
          return makeTaskDetail('OMMUSIC-4037990', '部分字段失败测试');
        }
        if (method === 'testcase-plan-get') {
          return { code: 200, result: { id: 51554, title: '计划' } };
        }
        if (method === 'issue-searchbytitle') {
          return {
            code: 200,
            result: {
              records: [
                { jiraKey: 'OMMUSIC-4037999', issueType: 'TESTCASE_EXE', deleted: 0, title: '【冒烟】测试' },
              ],
            },
          };
        }
        if (method === 'issue-update') {
          return {
            code: 200,
            result: { issueKey: 'OMMUSIC-4037999', failedFields: ['是否冒烟'] },
          };
        }
        if (method === 'testmodel-tc-statistic') {
          return { code: 200, result: { tcUrl: 'https://music-overmind.hz.netease.com/1/requirement/issues/OMMUSIC-4037990/testing' } };
        }
        throw new Error(`Unexpected call: ${method}`);
      },
    };

    const opts = parseArgs([
      '--issue',
      'OMMUSIC-4037990',
      '--no-verify',
      '--cases-json',
      JSON.stringify([
        { title: '【冒烟】测试', precondition: '1. a', steps: '1. b', expected: '1. c' },
      ]),
    ]);

    const { exitCode, result } = await runCreateTestcases(opts, deps);
    assert.equal(exitCode, EXIT_CODES.PARTIAL_FAILURE);
    assert.equal(result.ok, false);
    assert.deepEqual(result.cases[0].failedFields, ['是否冒烟']);
  });
});
