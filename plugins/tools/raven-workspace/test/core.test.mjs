import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  extractJsonFromStdout,
  findExistingWorkspace,
  findLocalPoolRemote,
  formatCommandErrorDetail,
  parseArgs,
  parseManifestYaml,
  parseRepoInput,
  parseTarget,
  resolveWorkflowConfig,
  runAddRepo,
  runArchiveWorkspace,
  runEnsureWorkspace,
} from '../src/core.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'raven-ws-test-'));
}

test('parseTarget handles issueKey, Overmind URL, and free workspace name', () => {
  assert.deepEqual(parseTarget('OMMUSIC-4041588'), {
    raw: 'OMMUSIC-4041588',
    kind: 'issue',
    issueKey: 'OMMUSIC-4041588',
    workspaceName: null,
  });

  assert.deepEqual(
    parseTarget('https://overmind.hz.netease.com/project/OMMUSIC/issue/ommusic-3966895?tab=detail'),
    {
      raw: 'https://overmind.hz.netease.com/project/OMMUSIC/issue/ommusic-3966895?tab=detail',
      kind: 'issue',
      issueKey: 'OMMUSIC-3966895',
      workspaceName: null,
    }
  );

  assert.deepEqual(parseTarget('quick-perf-fix'), {
    raw: 'quick-perf-fix',
    kind: 'named',
    issueKey: '',
    workspaceName: 'quick-perf-fix',
  });
});

test('parseManifestYaml parses platforms and nested repos', () => {
  const yaml = `
name: 【基础社区】年报笔记发布
issueKey: OMMUSIC-3966895
iteration: 基础社区20261117-20261130
platforms:
  - febase
  - ios
repos:
  febase:
    - name: rn-community-note-publish
      remote: ssh://git@g.hz.netease.com:22222/cloudmusic-frontend/febase-projects/rn-community-note-publish.git
      branch: feat/OMMUSIC-3966895
      base_branch: master
  ios:
    - name: CloudMusiciPhone
      remote: ssh://git@g.hz.netease.com:22222/cloudmusic-ios-music/CloudMusiciPhone.git
      branch: feat/OMMUSIC-3966895
      base_branch: release/20261130
`;
  const parsed = parseManifestYaml(yaml);
  assert.equal(parsed.issueKey, 'OMMUSIC-3966895');
  assert.equal(parsed.iteration, '基础社区20261117-20261130');
  assert.deepEqual(parsed.platforms, ['febase', 'ios']);
  assert.equal(parsed.repos.febase.length, 1);
  assert.equal(parsed.repos.febase[0].name, 'rn-community-note-publish');
  assert.equal(parsed.repos.ios[0].base_branch, 'release/20261130');
});

test('parseRepoInput handles direct URL, platform:URL, platform:name, and short name', () => {
  const r1 = parseRepoInput('rn-community-note-publish', 'febase');
  assert.equal(r1.platform, 'febase');
  assert.equal(r1.queryName, 'rn-community-note-publish');
  assert.equal(r1.isDirectUrl, false);

  const r2 = parseRepoInput('ios:NMCommentKit', 'febase');
  assert.equal(r2.platform, 'ios');
  assert.equal(r2.queryName, 'NMCommentKit');
  assert.equal(r2.isDirectUrl, false);

  const r3 = parseRepoInput('febase:ssh://git@g.hz.netease.com:22222/a/b.git', 'ios');
  assert.equal(r3.platform, 'febase');
  assert.equal(r3.remote, 'ssh://git@g.hz.netease.com:22222/a/b.git');
  assert.equal(r3.queryName, 'b');
  assert.equal(r3.isDirectUrl, true);
});

test('extractJsonFromStdout strips update banner around JSON', () => {
  const raw = `{
  "ok": true,
  "data": { "sprintName": "基础社区20261201-20261214" }
}

  ╭────────────────────╮
  │ New version!       │
  ╰────────────────────╯`;
  const parsed = extractJsonFromStdout(raw);
  assert.equal(parsed.data.sprintName, '基础社区20261201-20261214');
});

test('findLocalPoolRemote resolves repo origin from local clone pool', () => {
  const root = makeTempDir();
  try {
    const repoGit = path.join(root, 'repos', 'febase', 'cube-h5-demo', '.git');
    fs.mkdirSync(repoGit, { recursive: true });
    fs.writeFileSync(
      path.join(repoGit, 'config'),
      `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ssh://git@g.hz.netease.com:22222/demo/cube-h5-demo.git\n`,
      'utf-8'
    );

    const found = findLocalPoolRemote(root, 'febase', 'cube-h5-demo');
    assert.equal(found?.remote, 'ssh://git@g.hz.netease.com:22222/demo/cube-h5-demo.git');
    assert.equal(found?.source, 'local-pool');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runEnsureWorkspace reuses existing workspace idempotently', async () => {
  const root = makeTempDir();
  try {
    const wsDir = path.join(root, 'active', '标题提醒修复-OMMUSIC-4041588');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(
      path.join(wsDir, 'manifest.yaml'),
      `name: 发布器标题提醒修复\nissueKey: OMMUSIC-4041588\niteration: 基础社区20261117-20261130\nplatforms:\n  - febase\nrepos:\n  febase:\n    - name: rn-community-note-publish\n      remote: ssh://git@example/rn-community-note-publish.git\n      branch: feat/OMMUSIC-4041588\n      base_branch: master\n`,
      'utf-8'
    );

    const calls = [];
    const opts = parseArgs([
      'ensure',
      '--target',
      'https://overmind.hz.netease.com/issues/OMMUSIC-4041588',
      '--raven-root',
      root,
    ]);

    const { exitCode, result } = await runEnsureWorkspace(opts, {
      homeDir: root,
      execRaven: async (args) => {
        calls.push(args);
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    });

    assert.equal(exitCode, 0);
    assert.equal(result.action, 'reused');
    assert.equal(result.cwd, wsDir);
    assert.equal(result.issueKey, 'OMMUSIC-4041588');
    assert.equal(calls.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runEnsureWorkspace uses lightweight --agent-bootstrap when repos are omitted', async () => {
  const root = makeTempDir();
  try {
    const calls = [];
    const expectedDir = path.join(root, 'active', '新需求-OMMUSIC-9990001');
    const opts = parseArgs([
      'ensure',
      '--target',
      'OMMUSIC-9990001',
      '--platform',
      'febase',
      '--raven-root',
      root,
    ]);

    const { exitCode, result } = await runEnsureWorkspace(opts, {
      homeDir: root,
      execRaven: async (args) => {
        calls.push(args);
        if (args[0] === 'om' && args[1] === 'info') {
          return {
            stdout: JSON.stringify({
              ok: true,
              data: {
                issueKey: 'OMMUSIC-9990001',
                title: '新需求标题',
                sprintName: '基础社区20261201-20261214',
              },
            }),
            stderr: '',
            exitCode: 0,
          };
        }
        if (args[0] === 'new') {
          fs.mkdirSync(expectedDir, { recursive: true });
          fs.writeFileSync(
            path.join(expectedDir, 'manifest.yaml'),
            `name: 新需求标题\nissueKey: OMMUSIC-9990001\niteration: 基础社区20261201-20261214\n`,
            'utf-8'
          );
          return { stdout: `created ${expectedDir}`, stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    });

    assert.equal(exitCode, 0);
    assert.equal(result.action, 'created');
    assert.equal(result.cwd, expectedDir);
    assert.equal(result.workspaceName, '新需求-OMMUSIC-9990001');
    assert.equal(result.branch, 'feat/OMMUSIC-9990001');
    assert.equal(result.iteration, '基础社区20261201-20261214');
    assert.deepEqual(calls[1], [
      'new',
      'OMMUSIC-9990001',
      '--yes',
      '--agent-bootstrap',
      '--branch',
      'feat/OMMUSIC-9990001',
      '--iteration',
      '基础社区20261201-20261214',
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runEnsureWorkspace resolves short repo names and passes --repo to raven new', async () => {
  const root = makeTempDir();
  try {
    const repoGit = path.join(root, 'repos', 'febase', 'cube-h5-demo', '.git');
    fs.mkdirSync(repoGit, { recursive: true });
    fs.writeFileSync(
      path.join(repoGit, 'config'),
      `[remote "origin"]\n\turl = ssh://git@g.hz.netease.com:22222/reach/cube-h5-demo.git\n`,
      'utf-8'
    );

    const calls = [];
    const expectedDir = path.join(root, 'active', '带仓需求-OMMUSIC-9990002');
    const opts = parseArgs([
      'ensure',
      '--target',
      'OMMUSIC-9990002',
      '--platform',
      'febase',
      '--repos',
      'cube-h5-demo',
      '--raven-root',
      root,
    ]);

    const { result } = await runEnsureWorkspace(opts, {
      homeDir: root,
      execRaven: async (args) => {
        calls.push(args);
        if (args[0] === 'om') {
          return {
            stdout: JSON.stringify({
              ok: true,
              data: { issueKey: 'OMMUSIC-9990002', title: '带仓需求', sprintName: '迭代A' },
            }),
            stderr: '',
            exitCode: 0,
          };
        }
        if (args[0] === 'new') {
          fs.mkdirSync(expectedDir, { recursive: true });
          fs.writeFileSync(
            path.join(expectedDir, 'manifest.yaml'),
            `name: 带仓需求\nissueKey: OMMUSIC-9990002\niteration: 迭代A\nplatforms:\n  - febase\nrepos:\n  febase:\n    - name: cube-h5-demo\n      remote: ssh://git@g.hz.netease.com:22222/reach/cube-h5-demo.git\n      branch: feat/OMMUSIC-9990002\n`,
            'utf-8'
          );
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    });

    assert.equal(result.cwd, expectedDir);
    assert.deepEqual(calls[1], [
      'new',
      'OMMUSIC-9990002',
      '--yes',
      '--platform',
      'febase',
      '--repo',
      'febase:ssh://git@g.hz.netease.com:22222/reach/cube-h5-demo.git',
      '--branch',
      'feat/OMMUSIC-9990002',
      '--iteration',
      '迭代A',
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runAddRepo skips already existing repos and adds missing ones', async () => {
  const root = makeTempDir();
  try {
    const wsDir = path.join(root, 'active', '测试区-OMMUSIC-777');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(
      path.join(wsDir, 'manifest.yaml'),
      `name: 测试区\nissueKey: OMMUSIC-777\niteration: 迭代1\nplatforms:\n  - febase\nrepos:\n  febase:\n    - name: repo-a\n      remote: ssh://git@example/repo-a.git\n      branch: feat/OMMUSIC-777\n`,
      'utf-8'
    );

    const calls = [];
    const opts = parseArgs([
      'add-repo',
      '--cwd',
      wsDir,
      '--platform',
      'febase',
      '--repos',
      'ssh://git@example/repo-a.git,ssh://git@example/repo-b.git',
      '--raven-root',
      root,
    ]);

    const { result } = await runAddRepo(opts, {
      homeDir: root,
      execRaven: async (args) => {
        calls.push(args);
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    });

    assert.equal(result.skippedRepos.length, 1);
    assert.equal(result.addedRepos.length, 1);
    assert.equal(result.addedRepos[0].name, 'repo-b');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], [
      'ws',
      'add-repo',
      '--platform',
      'febase',
      '--remote',
      'ssh://git@example/repo-b.git',
      '--branch',
      'feat/OMMUSIC-777',
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runArchiveWorkspace refuses directory without manifest.yaml', async () => {
  const dir = makeTempDir();
  try {
    const opts = parseArgs(['archive', '--cwd', dir]);
    await assert.rejects(
      () => runArchiveWorkspace(opts, { execRaven: async () => ({ stdout: '', stderr: '' }) }),
      /拒绝归档/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('findExistingWorkspace falls back to suffix match when manifest is missing', () => {
  const root = makeTempDir();
  try {
    const wsDir = path.join(root, 'active', '某需求-OMMUSIC-12345');
    fs.mkdirSync(wsDir, { recursive: true });
    const found = findExistingWorkspace(root, parseTarget('OMMUSIC-12345'));
    assert.equal(found?.cwd, wsDir);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveWorkflowConfig follows flag > env > config.json > workflow-config.json > workflow-history.json', () => {
  const home = makeTempDir();
  try {
    const ravenDir = path.join(home, '.raven');
    fs.mkdirSync(ravenDir, { recursive: true });

    // Empty when nothing configured
    assert.deepEqual(resolveWorkflowConfig({}, home, fs, {}), { name: '', source: '' });

    // Falls back to workflow-history.json sorted by lastUsedAt desc
    fs.writeFileSync(
      path.join(ravenDir, 'workflow-history.json'),
      JSON.stringify({
        entries: [
          { configName: '旧工作流', lastUsedAt: '2026-11-01T00:00:00.000Z' },
          { configName: '最新工作流', lastUsedAt: '2026-12-02T00:00:00.000Z' },
        ],
      }),
      'utf-8'
    );
    assert.deepEqual(resolveWorkflowConfig({}, home, fs, {}), {
      name: '最新工作流',
      source: 'workflow-history',
    });

    // workflow-config.json overrides workflow-history.json
    fs.writeFileSync(
      path.join(ravenDir, 'workflow-config.json'),
      JSON.stringify({ configName: '社区终端组 SDD 工作流' }),
      'utf-8'
    );
    assert.deepEqual(resolveWorkflowConfig({}, home, fs, {}), {
      name: '社区终端组 SDD 工作流',
      source: 'workflow-config',
    });

    // config.json overrides workflow-config.json
    fs.writeFileSync(
      path.join(ravenDir, 'config.json'),
      JSON.stringify({ 'init.defaultWorkflowConfig': '全局默认工作流' }),
      'utf-8'
    );
    assert.deepEqual(resolveWorkflowConfig({}, home, fs, {}), {
      name: '全局默认工作流',
      source: 'raven-config',
    });

    // RAVEN_WORKFLOW_CONFIG env defers to raven natively
    assert.deepEqual(
      resolveWorkflowConfig({}, home, fs, { RAVEN_WORKFLOW_CONFIG: '环境变量工作流' }),
      { name: '', source: 'env' }
    );

    // Explicit flag overrides everything
    assert.deepEqual(
      resolveWorkflowConfig(
        { workflowConfig: '显式指定工作流' },
        home,
        fs,
        { RAVEN_WORKFLOW_CONFIG: '环境变量工作流' }
      ),
      { name: '显式指定工作流', source: 'flag' }
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('runEnsureWorkspace forwards saved ~/.raven/workflow-config.json to raven new', async () => {
  const root = makeTempDir();
  try {
    fs.mkdirSync(path.join(root, '.raven'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.raven', 'workflow-config.json'),
      JSON.stringify({ configName: '社区终端组 SDD 工作流' }),
      'utf-8'
    );

    const calls = [];
    const expectedDir = path.join(root, 'active', '无迭代工单-OMMUSIC-4060301');
    const opts = parseArgs([
      'ensure',
      '--target',
      'OMMUSIC-4060301',
      '--platform',
      'febase',
      '--raven-root',
      root,
    ]);

    const { exitCode } = await runEnsureWorkspace(opts, {
      homeDir: root,
      env: {},
      execRaven: async (args) => {
        calls.push(args);
        if (args[0] === 'om') {
          return {
            stdout: JSON.stringify({
              ok: true,
              data: { issueKey: 'OMMUSIC-4060301', title: '无迭代工单', sprintName: '' },
            }),
            stderr: '',
            exitCode: 0,
          };
        }
        if (args[0] === 'new') {
          fs.mkdirSync(expectedDir, { recursive: true });
          fs.writeFileSync(
            path.join(expectedDir, 'manifest.yaml'),
            `name: 无迭代工单\nissueKey: OMMUSIC-4060301\n`,
            'utf-8'
          );
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    });

    assert.equal(exitCode, 0);
    assert.deepEqual(calls[1], [
      'new',
      'OMMUSIC-4060301',
      '--yes',
      '--agent-bootstrap',
      '--branch',
      'feat/OMMUSIC-4060301',
      '--workflow-config',
      '社区终端组 SDD 工作流',
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('formatCommandErrorDetail keeps the tail of long failure output', () => {
  const longPrefix = 'Step 1/17 ok\n'.repeat(200);
  const actualError = 'Step 12/17 failed: 安装 skills 失败';
  const detail = formatCommandErrorDetail(`${longPrefix}${actualError}`, '', 200);
  assert.ok(detail.startsWith('...'));
  assert.ok(detail.includes(actualError));
  assert.ok(detail.length <= 203);
});
