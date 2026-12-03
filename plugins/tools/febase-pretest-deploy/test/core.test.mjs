import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EXIT_CODES,
  evaluateDeployProgress,
  extractCandidatePretestDomains,
  extractIssueKey,
  findMatchingSprint,
  parseArgs,
  parseDeployEnvsStatusText,
  resolvePretestEnvName,
  runPretestDeploy,
} from '../src/core.mjs';

test('parseArgs parses options and enforces validation', () => {
  const opts = parseArgs([
    '--cwd', '/tmp/demo',
    '--app-id', '14891',
    '--branch', 'feat/OMMUSIC-4041588',
    '--issue-key', 'ommusic-4041588',
    '--env-name', 'qa-test132.pretest.igame.163.com',
    '--on-conflict', 'auto',
    '--poll-interval', '5',
    '--timeout', '600',
    '--dry-run',
    '--no-wait',
  ]);
  assert.equal(opts.cwd, '/tmp/demo');
  assert.equal(opts.appId, 14891);
  assert.equal(opts.issueKey, 'OMMUSIC-4041588');
  assert.equal(opts.onConflict, 'auto');
  assert.equal(opts.pollIntervalSec, 5);
  assert.equal(opts.timeoutSec, 600);
  assert.equal(opts.dryRun, true);
  assert.equal(opts.wait, false);

  assert.throws(() => parseArgs(['--on-conflict', 'force']), /fail.*auto/);
  assert.throws(() => parseArgs(['--app-id', 'abc']), /positive integer/);
  assert.throws(() => parseArgs(['--unknown']), /Unknown argument/);
});

test('extractIssueKey extracts Overmind keys from branch names', () => {
  assert.equal(extractIssueKey('feat/OMMUSIC-4041588'), 'OMMUSIC-4041588');
  assert.equal(extractIssueKey('fix/ommusic-123-hotfix'), 'OMMUSIC-123');
  assert.equal(extractIssueKey('feature/DUBHE-9988'), 'DUBHE-9988');
  assert.equal(extractIssueKey('main'), undefined);
});

test('parseDeployEnvsStatusText parses both Web and multi-provider RN output', () => {
  const webText = `sprintId: 80423 环境 PRETEST 部署状态:
env,status,build/deploy,domain,version,branch,operator
TEST: INITIAL | 域名: st.qa-gems.igame.163.com
ONLINE: COMPLETED | 域名: st.qa-test131.pretest.igame.163.com | 版本: 1796094953252 | 分支: feat/OMMUSIC-4037990 | 操作人: 周世铁`;
  const webEntries = parseDeployEnvsStatusText(webText);
  assert.equal(webEntries.length, 2);
  assert.deepEqual(webEntries[1], {
    provider: 'ONLINE',
    status: 'COMPLETED',
    domain: 'st.qa-test131.pretest.igame.163.com',
    version: '1796094953252',
    branch: 'feat/OMMUSIC-4037990',
    operator: '周世铁',
  });

  const rnText = `sprintId: 80482 环境 PRETEST 部署状态:
env,status,build/deploy,domain,version,branch,operator
IOS(云音乐): BUILDING | 域名: qa-test132.pretest.igame.163.com | 版本: 1796118780183 | 分支: feat/OMMUSIC-4041588 | 操作人: 周世铁
IOS(云音乐): INITIAL | 域名: qa-uuu.igame.163.com
AOS(云音乐): COMPLETED | 域名: qa-test132.pretest.igame.163.com | 版本: 1796118780183 | 分支: feat/OMMUSIC-4041588 | 操作人: 周世铁
MAGICOS(云音乐): COMPLETED | 域名: qa-test132.pretest.igame.163.com | 版本: 1796118780183 | 分支: feat/OMMUSIC-4041588 | 操作人: 周世铁`;
  const rnEntries = parseDeployEnvsStatusText(rnText);
  const progress = evaluateDeployProgress(
    rnEntries,
    'qa-test132.pretest.igame.163.com',
    new Map(),
    false,
    5_000
  );
  assert.equal(progress.phase, 'running');
  assert.equal(progress.sawProgress, true);
  assert.equal(progress.matched.length, 3);
});

test('evaluateDeployProgress guards against stale COMPLETED version right after re-deploy', () => {
  const entries = [
    { provider: 'ONLINE', status: 'COMPLETED', domain: 'd1.pretest.igame.163.com', version: 'v1' },
  ];
  const pre = new Map([['ONLINE', 'v1']]);
  // Immediately after trigger with same version -> still running
  const p1 = evaluateDeployProgress(entries, 'd1.pretest.igame.163.com', pre, false, 2_000);
  assert.equal(p1.phase, 'running');
  // Once version changes -> completed
  const entriesNew = [
    { provider: 'ONLINE', status: 'COMPLETED', domain: 'd1.pretest.igame.163.com', version: 'v2' },
  ];
  const p2 = evaluateDeployProgress(entriesNew, 'd1.pretest.igame.163.com', pre, false, 4_000);
  assert.equal(p2.phase, 'completed');
});

test('findMatchingSprint ignores finished sprints and picks latest matching active sprint', () => {
  const sprints = [
    { id: 100, branch: 'feat/OMMUSIC-1', isFinished: true },
    { id: 101, branch: 'feat/OMMUSIC-1', isFinished: false },
    { id: 105, branch: 'feat/OMMUSIC-1', isFinished: false, exts: { issue: { key: 'OMMUSIC-1' } } },
  ];
  assert.equal(findMatchingSprint(sprints, { branch: 'feat/OMMUSIC-1', issueKey: 'OMMUSIC-1' })?.id, 105);
});

test('extractCandidatePretestDomains prioritizes isBusy === false and excludes requested domain', () => {
  const domains = [
    { name: 'qa-test1.pretest.igame.163.com', isBusy: true },
    { name: 'qa-test2.pretest.igame.163.com', isBusy: false },
    { name: 'qa-test3.pretest.igame.163.com', isBusy: true },
  ];
  assert.deepEqual(
    extractCandidatePretestDomains(domains, { exclude: ['qa-test1.pretest.igame.163.com'], limit: 10 }),
    ['qa-test2.pretest.igame.163.com', 'qa-test3.pretest.igame.163.com']
  );
});

function createBaseMockDeps(overrides = {}) {
  const calls = [];
  let clock = 0;

  const execGit = async (args) => {
    if (args[0] === 'remote') return 'ssh://git@g.hz.netease.com:22222/cloudmusic-frontend/demo.git\n';
    if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return 'feat/OMMUSIC-4041588\n';
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') return '63a52cde3e5dc53c376025dc34954136abfff88c\n';
    if (args[0] === 'ls-remote') return '63a52cde3e5dc53c376025dc34954136abfff88c\trefs/heads/feat/OMMUSIC-4041588\n';
    throw new Error(`Unexpected git args: ${args.join(' ')}`);
  };

  const defaultHandlers = {
    'febase.app-get-by-git': () => ({
      code: 200,
      data: JSON.stringify([{ id: 14891, name: 'rn-demo', tenantId: 1, groupId: 114, git: 'cloudmusic-frontend/demo', ssh: 'ssh://git@g.hz.netease.com:22222' }]),
      message: 'success',
    }),
    'overmind.issue-getbykey': () => ({
      result: { issueDetail: { title: 'Test Demand', issueType: 'SUB_TASK' } },
    }),
    'febase.sprint-list': () => ({ code: 200, data: '[]', message: 'success' }),
    'febase.sprint-create': () => ({ code: 200, data: JSON.stringify({ id: 80482 }), message: 'success' }),
    'febase.sprint-info': () => ({
      code: 200,
      data: JSON.stringify({
        id: 80482,
        branch: 'feat/OMMUSIC-4041588',
        sprintEnvs: [{ envType: 'TEST', envName: 'qa-uuu.igame.163.com' }],
      }),
      message: 'success',
    }),
    'febase.sprint-domain-list': () => ({
      code: 200,
      data: JSON.stringify([
        { name: 'qa-test131.pretest.igame.163.com', isBusy: true },
        { name: 'qa-test132.pretest.igame.163.com', isBusy: false },
        { name: 'qa-test133.pretest.igame.163.com', isBusy: false },
      ]),
      message: 'success',
    }),
    'febase.sprint-env-create': (payload) => ({
      code: 200,
      data: `环境创建成功\nsprintId: ${payload.sprintId}\nenvType: PRETEST\nenvName: ${payload.envName || 'qa-test132.pretest.igame.163.com'}\nautoDeploy: false`,
      message: 'success',
    }),
    'febase.sprint-deploy': (payload) => ({
      code: 200,
      data: `部署已触发\nsprintId: ${payload.sprintId}\n环境: ${payload.env}\n域名: ${payload.envName}`,
      message: 'success',
    }),
    'febase.deploy-envs-status': () => ({
      code: 200,
      data: 'IOS(云音乐): COMPLETED | 域名: qa-test132.pretest.igame.163.com | 版本: 1796118780183\nAOS(云音乐): COMPLETED | 域名: qa-test132.pretest.igame.163.com | 版本: 1796118780183',
      message: 'success',
    }),
    'febase.deploy-logs': () => ({
      code: 200,
      data: '[IOS] Failed: npm run build exited 1',
      message: 'success',
    }),
    ...overrides.handlers,
  };

  const callMws = async (service, method, payload, reason) => {
    calls.push({ service, method, payload, reason });
    const key = `${service}.${method}`;
    if (!defaultHandlers[key]) throw new Error(`Unhandled mws call: ${key}`);
    return defaultHandlers[key](payload);
  };

  return {
    calls,
    deps: {
      execGit: overrides.execGit || execGit,
      callMws,
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
      log: () => {},
    },
  };
}

test('dry-run performs zero write calls', async () => {
  const { calls, deps } = createBaseMockDeps();
  const { exitCode, result } = await runPretestDeploy(parseArgs(['--dry-run']), deps);
  assert.equal(exitCode, EXIT_CODES.OK);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'dry_run');
  assert.equal(result.sprintAction, 'create');
  assert.deepEqual(result.candidateDomains, [
    'qa-test132.pretest.igame.163.com',
    'qa-test133.pretest.igame.163.com',
    'qa-test131.pretest.igame.163.com',
  ]);
  const writeMethods = calls.filter((c) =>
    ['sprint-create', 'sprint-env-create', 'sprint-deploy'].includes(c.method)
  );
  assert.equal(writeMethods.length, 0);
});

test('happy path creates sprint, binds PRETEST, deploys strictly PRETEST, and polls to completion', async () => {
  let pollCount = 0;
  const { calls, deps } = createBaseMockDeps({
    handlers: {
      'febase.deploy-envs-status': () => {
        pollCount += 1;
        if (pollCount === 1) {
          return {
            code: 200,
            data: 'IOS(云音乐): BUILDING | 域名: qa-test132.pretest.igame.163.com\nAOS(云音乐): BUILDING | 域名: qa-test132.pretest.igame.163.com',
            message: 'success',
          };
        }
        return {
          code: 200,
          data: 'IOS(云音乐): COMPLETED | 域名: qa-test132.pretest.igame.163.com | 版本: 1796118780183\nAOS(云音乐): COMPLETED | 域名: qa-test132.pretest.igame.163.com | 版本: 1796118780183',
          message: 'success',
        };
      },
    },
  });

  const { exitCode, result } = await runPretestDeploy(parseArgs(['--poll-interval', '1']), deps);
  assert.equal(exitCode, EXIT_CODES.OK);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'completed');
  assert.equal(result.sprintId, 80482);
  assert.equal(result.envName, 'qa-test132.pretest.igame.163.com');
  assert.equal(result.providers.length, 2);

  // Hard guardrail verification: only PRETEST ever written
  const envCreate = calls.find((c) => c.method === 'sprint-env-create');
  const deployCall = calls.find((c) => c.method === 'sprint-deploy');
  assert.equal(envCreate.payload.envType, 'PRETEST');
  assert.equal(deployCall.payload.env, 'PRETEST');
});

test('explicit envName conflict with --on-conflict fail returns exit 3 and idle candidates without deploying', async () => {
  const { calls, deps } = createBaseMockDeps({
    handlers: {
      'febase.sprint-env-create': () => ({
        code: 500,
        data: null,
        message: '该环境已被发布流程 年报笔记发布需求 占用，请至该发布详情释放环境或完成该发布流程 (code: 400)',
      }),
    },
  });

  const { exitCode, result } = await runPretestDeploy(
    parseArgs(['--env-name', 'qa-test131.pretest.igame.163.com', '--on-conflict', 'fail']),
    deps
  );
  assert.equal(exitCode, EXIT_CODES.DOMAIN_CONFLICT);
  assert.equal(result.ok, false);
  assert.equal(result.status, 'conflict');
  assert.deepEqual(result.candidateDomains, [
    'qa-test132.pretest.igame.163.com',
    'qa-test133.pretest.igame.163.com',
  ]);
  assert.equal(calls.some((c) => c.method === 'sprint-deploy'), false);
});

test('explicit envName conflict with --on-conflict auto falls back to auto-picked idle domain', async () => {
  let envAttempts = 0;
  const { deps } = createBaseMockDeps({
    handlers: {
      'febase.sprint-env-create': (payload) => {
        envAttempts += 1;
        if (payload.envName === 'qa-test131.pretest.igame.163.com') {
          return { code: 500, data: null, message: '该环境已被发布流程占用 (code: 400)' };
        }
        return {
          code: 200,
          data: '环境创建成功\nsprintId: 80482\nenvType: PRETEST\nenvName: qa-test132.pretest.igame.163.com',
          message: 'success',
        };
      },
    },
  });

  const { exitCode, result } = await runPretestDeploy(
    parseArgs(['--env-name', 'qa-test131.pretest.igame.163.com', '--on-conflict', 'auto', '--no-wait']),
    deps
  );
  assert.equal(envAttempts, 2);
  assert.equal(exitCode, EXIT_CODES.OK);
  assert.equal(result.envName, 'qa-test132.pretest.igame.163.com');
});

test('build failure fetches deploy-logs and returns EXIT_CODES.DEPLOY_FAILED', async () => {
  const { deps } = createBaseMockDeps({
    handlers: {
      'febase.deploy-envs-status': () => ({
        code: 200,
        data: 'IOS(云音乐): FAILED | 域名: qa-test132.pretest.igame.163.com | 版本: 1796118780183',
        message: 'success',
      }),
    },
  });

  const { exitCode, result } = await runPretestDeploy(parseArgs(['--poll-interval', '1']), deps);
  assert.equal(exitCode, EXIT_CODES.DEPLOY_FAILED);
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.match(result.deployLogs, /npm run build exited 1/);
});

test('resolvePretestEnvName resolves numeric shorthand against app pool without prefix hardcoding', () => {
  const rnPool = [
    { name: 'qa-test131.pretest.igame.163.com' },
    { name: 'qa-test1310.pretest.igame.163.com' },
    { name: 'qa-test132.pretest.igame.163.com' },
  ];
  assert.equal(resolvePretestEnvName('131', { poolDomains: rnPool }).envName, 'qa-test131.pretest.igame.163.com');
  assert.equal(resolvePretestEnvName('test131', { poolDomains: rnPool }).envName, 'qa-test131.pretest.igame.163.com');
  assert.equal(resolvePretestEnvName('qa-test131', { poolDomains: rnPool }).envName, 'qa-test131.pretest.igame.163.com');

  const h5Pool = [
    { name: 'st.qa-test131.pretest.igame.163.com' },
    { name: 'st.qa-test132.pretest.igame.163.com' },
  ];
  assert.equal(resolvePretestEnvName('131', { poolDomains: h5Pool }).envName, 'st.qa-test131.pretest.igame.163.com');

  const missing = resolvePretestEnvName('999', { poolDomains: h5Pool });
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 'domain_not_found');

  const ambiguous = resolvePretestEnvName('131', {
    poolDomains: [{ name: 'qa-test131.pretest.igame.163.com' }, { name: 'st.qa-test131.pretest.igame.163.com' }],
  });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.status, 'ambiguous_domain');
});

test('runPretestDeploy resolves numeric --env-name 132 before binding and deploying', async () => {
  const { calls, deps } = createBaseMockDeps();
  const { exitCode, result } = await runPretestDeploy(
    parseArgs(['--env-name', '132', '--no-wait']),
    deps
  );
  assert.equal(exitCode, EXIT_CODES.OK);
  assert.equal(result.envName, 'qa-test132.pretest.igame.163.com');
  const envCreate = calls.find((c) => c.method === 'sprint-env-create');
  assert.equal(envCreate.payload.envName, 'qa-test132.pretest.igame.163.com');
});

test('reuses existing active sprint and already-bound PRETEST domain without creating duplicates', async () => {
  const { calls, deps } = createBaseMockDeps({
    handlers: {
      'febase.sprint-list': () => ({
        code: 200,
        data: JSON.stringify([{ id: 80482, branch: 'feat/OMMUSIC-4041588', isFinished: false }]),
        message: 'success',
      }),
      'febase.sprint-info': () => ({
        code: 200,
        data: JSON.stringify({
          id: 80482,
          branch: 'feat/OMMUSIC-4041588',
          sprintEnvs: [
            { envType: 'TEST', envName: 'qa-uuu.igame.163.com' },
            { envType: 'PRETEST', envName: 'qa-test132.pretest.igame.163.com' },
          ],
        }),
        message: 'success',
      }),
    },
  });

  const { exitCode, result } = await runPretestDeploy(parseArgs(['--no-wait']), deps);
  assert.equal(exitCode, EXIT_CODES.OK);
  assert.equal(result.sprintCreated, false);
  assert.equal(result.envName, 'qa-test132.pretest.igame.163.com');
  assert.equal(calls.some((c) => c.method === 'sprint-create'), false);
  assert.equal(calls.some((c) => c.method === 'sprint-env-create'), false);
  assert.equal(calls.some((c) => c.method === 'sprint-deploy'), true);
});

test('transient deploy-envs-status transportError during polling is retried and recovers', async () => {
  let pollAttempt = 0;
  const { deps } = createBaseMockDeps({
    handlers: {
      'febase.deploy-envs-status': () => {
        pollAttempt += 1;
        if (pollAttempt === 1) {
          return {
            code: 200,
            data: 'IOS(云音乐): BUILDING | 域名: qa-test132.pretest.igame.163.com',
            message: 'success',
          };
        }
        if (pollAttempt === 2 || pollAttempt === 3) {
          throw new Error('mws febase deploy-envs-status failed: HTTP request failed (transportError)');
        }
        return {
          code: 200,
          data: 'IOS(云音乐): COMPLETED | 域名: qa-test132.pretest.igame.163.com | 版本: 1796118780183',
          message: 'success',
        };
      },
    },
  });

  const { exitCode, result } = await runPretestDeploy(parseArgs(['--poll-interval', '1']), deps);
  assert.equal(exitCode, EXIT_CODES.OK);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'completed');
  assert.equal(pollAttempt, 4);
});

test('re-running while target PRETEST domain is already BUILDING attaches to poll without re-triggering sprint-deploy', async () => {
  let statusCalls = 0;
  const { calls, deps } = createBaseMockDeps({
    handlers: {
      'febase.sprint-list': () => ({
        code: 200,
        data: JSON.stringify([{ id: 80777, branch: 'feat/OMMUSIC-4041588', isFinished: false }]),
        message: 'success',
      }),
      'febase.sprint-info': () => ({
        code: 200,
        data: JSON.stringify({
          id: 80777,
          branch: 'feat/OMMUSIC-4041588',
          sprintEnvs: [{ envType: 'PRETEST', envName: 'qa-test131.pretest.igame.163.com' }],
        }),
        message: 'success',
      }),
      'febase.deploy-envs-status': () => {
        statusCalls += 1;
        if (statusCalls <= 2) {
          return {
            code: 200,
            data: 'IOS(云音乐): BUILDING | 域名: qa-test131.pretest.igame.163.com',
            message: 'success',
          };
        }
        return {
          code: 200,
          data: 'IOS(云音乐): COMPLETED | 域名: qa-test131.pretest.igame.163.com | 版本: 1796301500000',
          message: 'success',
        };
      },
    },
  });

  const { exitCode, result } = await runPretestDeploy(parseArgs(['--poll-interval', '1']), deps);
  assert.equal(exitCode, EXIT_CODES.OK);
  assert.equal(result.status, 'completed');
  assert.equal(calls.some((c) => c.method === 'sprint-deploy'), false);
});
