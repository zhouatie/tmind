import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DuplicateIssueError,
  EXIT_CODES,
  InvalidInputError,
  applyTitlePrefix,
  buildCreateRequest,
  composeStructuredDescription,
  extractIssueKey,
  normalizeCorpEmail,
  parseArgs,
  runCreateTask,
} from '../src/core.mjs';

function makeAuthOk(email = 'zhoushitie@corp.netease.com') {
  return async () => ({
    credentials_exists: true,
    live_status: { ok: true, user: { email } },
    user: { email },
  });
}

test('parseArgs defaults to dry-run unless --yes is provided, and --dry-run overrides --yes', () => {
  const defaultOpts = parseArgs(['create', '--title', '测试任务', '--desc', '测试描述']);
  assert.equal(defaultOpts.effectiveDryRun, true);
  assert.equal(defaultOpts.onExists, 'fail');
  assert.equal(defaultOpts.ai, 't3');

  const yesOpts = parseArgs(['--title', '测试任务', '--desc', '测试描述', '--yes']);
  assert.equal(yesOpts.effectiveDryRun, false);

  const overrideOpts = parseArgs(['--title', '测试任务', '--desc', '测试描述', '--yes', '--dry-run']);
  assert.equal(overrideOpts.effectiveDryRun, true);
});

test('parseArgs rejects invalid priority, category, and estimate hours > 16', () => {
  assert.throws(() => parseArgs(['--priority', 'P9']), InvalidInputError);
  assert.throws(() => parseArgs(['--category', '未知分类']), InvalidInputError);
  assert.throws(() => parseArgs(['--estimate', '17']), InvalidInputError);
  assert.throws(() => parseArgs(['--estimate', '0']), InvalidInputError);
});

test('applyTitlePrefix avoids duplicating existing prefix and extractIssueKey handles URLs', () => {
  assert.equal(
    applyTitlePrefix('修复按钮样式', '【基础社区-大前端-前端发布】'),
    '【基础社区-大前端-前端发布】修复按钮样式'
  );
  assert.equal(
    applyTitlePrefix('【基础社区-大前端-前端发布】修复按钮样式', '【基础社区-大前端-前端发布】'),
    '【基础社区-大前端-前端发布】修复按钮样式'
  );
  assert.equal(
    extractIssueKey('https://music-overmind.hz.netease.com/1/requirement/issues/OMMUSIC-4050681'),
    'OMMUSIC-4050681'
  );
  assert.equal(normalizeCorpEmail('zhoushitie'), 'zhoushitie@corp.netease.com');
  assert.equal(normalizeCorpEmail('loubin@corp.netease.com'), 'loubin@corp.netease.com');
});

test('composeStructuredDescription assembles standard 4-section format', () => {
  const desc = composeStructuredDescription({
    symptom: '按钮换行异常',
    rootCause: '缺少 flex-shrink: 0',
    fixScope: 'src/Button.tsx',
    acceptance: '单行展示不折行',
  });
  assert.match(desc, /【问题现象】\n按钮换行异常/);
  assert.match(desc, /【根因】\n缺少 flex-shrink: 0/);
  assert.match(desc, /【修复范围】\nsrc\/Button\.tsx/);
  assert.match(desc, /【验收标准】\n单行展示不折行/);
});

test('buildCreateRequest enforces TASK vs SUB_TASK schema quirks', () => {
  const taskReq = buildCreateRequest({
    issueType: 'TASK',
    productName: '网易云音乐',
    parentKey: 'OMMUSIC-1000',
    title: '【前缀】主任务',
    description: '描述',
    assignee: 'a@corp.netease.com',
    reporter: 'a@corp.netease.com',
    verifier: 'a@corp.netease.com',
    priority: 'P2',
    requirementCategory: '技术类型',
    requirementType: '【研发】技术需求',
    team: '基础社区-大前端',
    estimateHours: 2,
  });
  assert.equal(taskReq.method, 'issue-create-task');
  assert.equal(taskReq.payload.productName, '网易云音乐');
  assert.equal(taskReq.payload.storyId, 'OMMUSIC-1000');
  assert.strictEqual(taskReq.payload.fields['预估工时'], 2);

  const subReq = buildCreateRequest({
    issueType: 'SUB_TASK',
    productName: '网易云音乐',
    parentKey: 'OMMUSIC-2000',
    title: '【前缀】子任务',
    description: '描述',
    assignee: 'a@corp.netease.com',
    reporter: 'a@corp.netease.com',
    verifier: 'a@corp.netease.com',
    priority: 'P2',
    requirementCategory: '技术类型',
    requirementType: '【研发】技术需求',
    team: '基础社区-大前端',
    estimateHours: 2,
  });
  assert.equal(subReq.method, 'issue-create-subtask');
  assert.equal(subReq.payload.taskId, 'OMMUSIC-2000');
  assert.equal('productName' in subReq.payload, false);
  // Critical pitfall #2: must be a string for issue-create-subtask
  assert.strictEqual(subReq.payload.fields['预估工时'], '2');
});

test('runCreateTask auto-detects SUB_TASK under parent TASK, validates dry-run, creates, and verifies via issue-list-children', async () => {
  const calls = [];
  const callMws = async (service, method, payload) => {
    calls.push({ service, method, payload });
    if (method === 'issue-getbykey' && payload.json.issueKey === 'OMMUSIC-3966895') {
      return {
        code: 200,
        result: {
          issueDetail: {
            jiraKey: 'OMMUSIC-3966895',
            issueType: 'TASK',
            title: '【年报】笔记发布相关需求',
            productId: 1,
          },
        },
      };
    }
    if (method === 'issue-list-children' && calls.filter((c) => c.method === 'issue-list-children').length === 1) {
      return { code: 200, result: { children: [] } };
    }
    if (method === 'issue-search-issue-by-title') {
      return { code: 200, result: { records: [] } };
    }
    if (method === 'issue-create-subtask' && payload.dryRun) {
      return { dry_run: true, method: 'POST', body: payload.json };
    }
    if (method === 'issue-create-subtask' && !payload.dryRun) {
      return {
        code: 200,
        message: 'success',
        result: {
          key: 'OMMUSIC-9000001',
          link: 'https://music-overmind.hz.netease.com/1/requirement/issues/OMMUSIC-9000001',
        },
      };
    }
    if (method === 'issue-getbykey' && payload.json.issueKey === 'OMMUSIC-9000001') {
      // Simulate Pitfall #5: SUB_TASK detail omits priority and team
      return {
        code: 200,
        result: {
          issueDetail: {
            jiraKey: 'OMMUSIC-9000001',
            issueType: 'SUB_TASK',
            title: '【基础社区-大前端-前端发布】双列流分页优化',
            parent: 'OMMUSIC-3966895',
            status: '1',
            assignee: 'zhoushitie@corp.netease.com',
            productId: 1,
          },
        },
      };
    }
    if (method === 'issue-list-children') {
      return {
        code: 200,
        result: {
          children: [
            {
              key: 'OMMUSIC-9000001',
              title: '【基础社区-大前端-前端发布】双列流分页优化',
              status: '待处理',
              assignee: '周世铁',
              link: 'https://music-overmind.hz.netease.com/1/requirement/issues/OMMUSIC-9000001',
            },
          ],
        },
      };
    }
    throw new Error(`Unexpected mws call: ${method}`);
  };

  const opts = parseArgs([
    'create',
    '--parent',
    'https://music-overmind.hz.netease.com/1/requirement/issues/OMMUSIC-3966895',
    '--title',
    '双列流分页优化',
    '--title-prefix',
    '【基础社区-大前端-前端发布】',
    '--team',
    '基础社区-大前端',
    '--desc',
    '【问题现象】仅单页\n【根因】缺少分页\n【修复范围】PrizeModule\n【验收标准】4+可滑动',
    '--estimate',
    '2',
    '--yes',
  ]);

  const { exitCode, result } = await runCreateTask(opts, {
    checkMwsAuth: makeAuthOk(),
    callMws,
  });

  assert.equal(exitCode, EXIT_CODES.OK);
  assert.equal(result.ok, true);
  assert.equal(result.key, 'OMMUSIC-9000001');
  assert.equal(result.issueType, 'SUB_TASK');
  assert.equal(result.parent, 'OMMUSIC-3966895');
  assert.equal(result.method, 'issue-create-subtask');
  assert.strictEqual(result.payload.fields['预估工时'], '2');
  assert.equal('productName' in result.payload, false);
  assert.equal(result.mwsDryRunValidated, true);
  assert.equal(result.verification.verified, true);
  assert.equal(result.verification.parentVerified, true);
});

test('runCreateTask fails fast when trying to create TASK with a parent TASK as storyId', async () => {
  const opts = parseArgs([
    '--type',
    'TASK',
    '--story',
    'OMMUSIC-3966895',
    '--title',
    '测试任务',
    '--desc',
    '测试描述',
    '--yes',
  ]);

  await assert.rejects(
    () =>
      runCreateTask(opts, {
        checkMwsAuth: makeAuthOk(),
        callMws: async (_s, method) => {
          if (method === 'issue-getbykey') {
            return {
              code: 200,
              result: {
                issueDetail: {
                  jiraKey: 'OMMUSIC-3966895',
                  issueType: 'TASK',
                  title: '主任务',
                },
              },
            };
          }
          throw new Error(`Unexpected call: ${method}`);
        },
      }),
    (err) => err instanceof InvalidInputError && /SUB_TASK/.test(err.message)
  );
});

test('runCreateTask reports PARTIAL_FAILURE if SUB_TASK is missing from parent issue-list-children', async () => {
  const opts = parseArgs([
    '--type',
    'SUB_TASK',
    '--parent-task',
    'OMMUSIC-3966895',
    '--title',
    '孤立子任务',
    '--desc',
    '测试父关联缺失告警',
    '--skip-dedup',
    '--yes',
  ]);

  const { exitCode, result } = await runCreateTask(opts, {
    checkMwsAuth: makeAuthOk(),
    callMws: async (_s, method, payload) => {
      if (method === 'issue-getbykey' && payload.json.issueKey === 'OMMUSIC-3966895') {
        return { code: 200, result: { issueDetail: { jiraKey: 'OMMUSIC-3966895', issueType: 'TASK' } } };
      }
      if (method === 'issue-create-subtask' && payload.dryRun) {
        return { dry_run: true };
      }
      if (method === 'issue-create-subtask') {
        return {
          code: 200,
          result: {
            key: 'OMMUSIC-9000002',
            link: 'https://music-overmind.hz.netease.com/1/requirement/issues/OMMUSIC-9000002',
          },
        };
      }
      if (method === 'issue-getbykey' && payload.json.issueKey === 'OMMUSIC-9000002') {
        return {
          code: 200,
          result: {
            issueDetail: {
              jiraKey: 'OMMUSIC-9000002',
              issueType: 'SUB_TASK',
              title: '孤立子任务',
              parent: null,
            },
          },
        };
      }
      if (method === 'issue-list-children') {
        return { code: 200, result: { children: [] } };
      }
      throw new Error(`Unexpected call: ${method}`);
    },
  });

  assert.equal(exitCode, EXIT_CODES.PARTIAL_FAILURE);
  assert.equal(result.ok, false);
  assert.equal(result.verification.parentVerified, false);
  assert.equal(result.verification.verified, false);
});

test('runCreateTask deduplication respects fail, reuse, and create modes', async () => {
  const duplicateSearchResp = {
    code: 200,
    result: {
      records: [
        {
          key: 'OMMUSIC-4050681',
          link: 'https://music-overmind.hz.netease.com/1/requirement/issues/OMMUSIC-4050681',
          fields: [
            { name: '类型', value: 'TASK' },
            { name: '标题', value: '【基础社区-大前端-前端发布】多奖品分页' },
            { name: '状态', value: '开发中' },
          ],
        },
      ],
    },
  };

  // fail (default)
  await assert.rejects(
    () =>
      runCreateTask(
        parseArgs([
          '--title',
          '多奖品分页',
          '--title-prefix',
          '【基础社区-大前端-前端发布】',
          '--desc',
          '测试描述',
          '--yes',
        ]),
        {
          checkMwsAuth: makeAuthOk(),
          callMws: async (_s, method) => {
            if (method === 'issue-search-issue-by-title') return duplicateSearchResp;
            throw new Error(`Should not call ${method} on duplicate fail`);
          },
        }
      ),
    (err) => err instanceof DuplicateIssueError && err.matches[0]?.key === 'OMMUSIC-4050681'
  );

  // reuse
  const reuseRes = await runCreateTask(
    parseArgs([
      '--title',
      '多奖品分页',
      '--title-prefix',
      '【基础社区-大前端-前端发布】',
      '--desc',
      '测试描述',
      '--on-exists',
      'reuse',
      '--yes',
    ]),
    {
      checkMwsAuth: makeAuthOk(),
      callMws: async (_s, method) => {
        if (method === 'issue-search-issue-by-title') return duplicateSearchResp;
        throw new Error(`Should not call ${method} on reuse`);
      },
    }
  );
  assert.equal(reuseRes.exitCode, EXIT_CODES.OK);
  assert.equal(reuseRes.result.reused, true);
  assert.equal(reuseRes.result.key, 'OMMUSIC-4050681');
});

test('runCreateTask supports AI drafting via T3 Code by default and applies explicit overrides', async () => {
  const execCalls = [];
  const opts = parseArgs([
    '--source',
    'ai',
    '--ai-prompt',
    '修复发布器关闭按钮过大的样式问题',
    '--title-prefix',
    '【基础社区-大前端-前端发布】',
    '--priority',
    'P1',
    '--skip-dedup',
  ]);

  const { exitCode, result } = await runCreateTask(opts, {
    checkMwsAuth: makeAuthOk(),
    hasCommand: async (cmd) => cmd === 't3',
    execCmd: async (bin, args) => {
      execCalls.push({ bin, args });
      if (args[0] === 'project') {
        return { stdout: '{}', stderr: '', exitCode: 0 };
      }
      return {
        stdout: JSON.stringify({
          threadId: 'th-1',
          link: 't3://thread/th-1',
          reply: JSON.stringify({
            title: '修复发布器关闭按钮过大样式问题',
            description:
              '【问题现象】关闭按钮偏大\n\n【根因】宽高配置异常\n\n【修复范围】发布器头部\n\n【验收标准】视觉还原一致',
            priority: 'P3',
            estimateHours: 1,
          }),
        }),
        stderr: '',
        exitCode: 0,
      };
    },
    callMws: async (_s, method, payload) => {
      if (method === 'issue-create-task' && payload.dryRun) {
        return { dry_run: true };
      }
      throw new Error(`Unexpected live call in dry-run: ${method}`);
    },
  });

  assert.equal(exitCode, EXIT_CODES.OK);
  assert.equal(result.dryRun, true);
  assert.equal(result.aiProvider, 't3');
  assert.equal(result.aiThreadLink, 't3://thread/th-1');
  assert.equal(result.title, '【基础社区-大前端-前端发布】修复发布器关闭按钮过大样式问题');
  // Explicit --priority P1 overrides AI suggested P3
  assert.equal(result.payload.fields['优先级'], 'P1');
  assert.strictEqual(result.payload.fields['预估工时'], 1);
  assert.equal(execCalls.some((c) => c.bin === 't3' && c.args[0] === 'thread'), true);
});

test('runCreateTask supports status transition after creation and propagates API errors without fabricating keys', async () => {
  // Status transition success
  const okOpts = parseArgs([
    '--title',
    '新建任务并流转状态',
    '--desc',
    '详细描述',
    '--status',
    '开发中',
    '--skip-dedup',
    '--yes',
  ]);
  const okRes = await runCreateTask(okOpts, {
    checkMwsAuth: makeAuthOk(),
    callMws: async (_s, method, payload) => {
      if (method === 'issue-create-task' && payload.dryRun) return { dry_run: true };
      if (method === 'issue-create-task') {
        return {
          code: 200,
          result: {
            key: 'OMMUSIC-9000010',
            link: 'https://music-overmind.hz.netease.com/1/requirement/issues/OMMUSIC-9000010',
          },
        };
      }
      if (method === 'issue-get-issue-statuses') {
        return {
          code: 200,
          result: {
            currentStatus: '待处理',
            targets: [{ statusId: 2, statusName: '开发中' }],
          },
        };
      }
      if (method === 'issue-update-status') {
        return {
          code: 200,
          result: {
            key: 'OMMUSIC-9000010',
            oldStatus: '待处理',
            newStatus: '开发中',
          },
        };
      }
      if (method === 'issue-getbykey') {
        return {
          code: 200,
          result: {
            issueDetail: {
              jiraKey: 'OMMUSIC-9000010',
              issueType: 'TASK',
              title: '新建任务并流转状态',
              status: '开发中',
            },
          },
        };
      }
      throw new Error(`Unexpected call: ${method}`);
    },
  });
  assert.equal(okRes.exitCode, EXIT_CODES.OK);
  assert.equal(okRes.result.statusTransition.newStatus, '开发中');

  // Non-200 error must throw rather than return ok
  await assert.rejects(
    () =>
      runCreateTask(
        parseArgs(['--title', '失败任务', '--desc', '描述', '--skip-dedup', '--yes']),
        {
          checkMwsAuth: makeAuthOk(),
          callMws: async (_s, method, payload) => {
            if (method === 'issue-create-task' && payload.dryRun) return { dry_run: true };
            if (method === 'issue-create-task') {
              return { code: 500, message: '所属团队不存在' };
            }
            throw new Error(`Unexpected call: ${method}`);
          },
        }
      ),
    /所属团队不存在/
  );
});

test('runCreateTask imports task JSON from fenced markdown file output', async () => {
  const opts = parseArgs(['--source', 'parent', '--task-file', '/tmp/parent.out', '--skip-dedup']);
  const { exitCode, result } = await runCreateTask(opts, {
    checkMwsAuth: makeAuthOk(),
    readFile: async () => '前置分析完成：\n```json\n{"title":"从上游导入的任务","description":"【问题现象】测试\\n【验收标准】通过","priority":"P0","estimateHours":4}\n```',
    callMws: async (_s, method, payload) => {
      if (method === 'issue-create-task' && payload.dryRun) return { dry_run: true };
      throw new Error(`Unexpected call: ${method}`);
    },
  });

  assert.equal(exitCode, EXIT_CODES.OK);
  assert.equal(result.dryRun, true);
  assert.equal(result.title, '从上游导入的任务');
  assert.equal(result.payload.fields['优先级'], 'P0');
  assert.strictEqual(result.payload.fields['预估工时'], 4);
});
