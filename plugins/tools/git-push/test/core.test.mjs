import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  EXIT_CODES,
  deriveRemoteWebUrl,
  extractPullRequestUrl,
  parseArgs,
  parsePushPorcelain,
  runCommand,
  sanitizeRemoteUrl,
} from '../src/core.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BIN_PATH = path.resolve(__dirname, '../bin/git-push-cli.mjs');

function makeTempDir(prefix = 'git-push-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function gitSync(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createExecGit() {
  return async (args, options = {}) => {
    const res = spawnSync('git', args, {
      cwd: options.cwd || process.cwd(),
      encoding: 'utf-8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(options.env || {}) },
    });
    const exitCode = res.status ?? 1;
    if (exitCode !== 0 && !options.allowNonZero) {
      throw new Error(`git ${args.join(' ')} failed (${exitCode}): ${res.stderr || res.stdout}`);
    }
    return {
      stdout: res.stdout || '',
      stderr: res.stderr || '',
      exitCode,
    };
  };
}

function initRepoWithBareRemote(baseDir) {
  const remoteDir = path.join(baseDir, 'remote.git');
  const repoDir = path.join(baseDir, 'repo');
  fs.mkdirSync(remoteDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  gitSync(remoteDir, ['init', '--bare', '-b', 'main']);
  gitSync(repoDir, ['init', '-b', 'main']);
  gitSync(repoDir, ['config', 'user.name', 'Test User']);
  gitSync(repoDir, ['config', 'user.email', 'test@example.com']);
  gitSync(repoDir, ['remote', 'add', 'origin', remoteDir]);

  fs.writeFileSync(path.join(repoDir, 'README.md'), '# hello\n', 'utf-8');
  gitSync(repoDir, ['add', '-A']);
  gitSync(repoDir, ['commit', '-m', 'chore: init']);

  return {
    repoDir: fs.realpathSync(repoDir),
    remoteDir: fs.realpathSync(remoteDir),
  };
}

test('parseArgs handles defaults, options, shorthands, and validation errors', () => {
  const defaults = parseArgs([]);
  assert.equal(defaults.subcommand, 'push');
  assert.equal(defaults.setUpstream, true);
  assert.equal(defaults.forceMode, 'none');
  assert.equal(defaults.tags, 'none');
  assert.equal(defaults.ifUpToDate, 'skip');
  assert.equal(defaults.noVerify, false);
  assert.equal(defaults.dryRun, false);

  const parsed = parseArgs([
    'push',
    '--repo',
    '/tmp/repo',
    '--remote=upstream',
    '-b',
    'feat/push',
    '--remote-branch',
    'release',
    '--no-set-upstream',
    '--force-with-lease',
    '--tags',
    'follow',
    '--if-up-to-date',
    'fail',
    '--no-verify',
    '--atomic',
    '-n',
  ]);
  assert.equal(parsed.repo, '/tmp/repo');
  assert.equal(parsed.remote, 'upstream');
  assert.equal(parsed.branch, 'feat/push');
  assert.equal(parsed.remoteBranch, 'release');
  assert.equal(parsed.setUpstream, false);
  assert.equal(parsed.forceMode, 'force-with-lease');
  assert.equal(parsed.tags, 'follow');
  assert.equal(parsed.ifUpToDate, 'fail');
  assert.equal(parsed.noVerify, true);
  assert.equal(parsed.atomic, true);
  assert.equal(parsed.dryRun, true);

  assert.equal(parseArgs(['--tags']).tags, 'all');
  assert.equal(parseArgs(['--follow-tags']).tags, 'follow');
  assert.equal(parseArgs(['-f']).forceMode, 'force');
  assert.equal(parseArgs(['--help']).help, true);

  assert.throws(() => parseArgs(['--force-mode', 'invalid']), /不支持的 --force-mode/);
  assert.throws(() => parseArgs(['--tags=invalid']), /不支持的 --tags/);
  assert.throws(() => parseArgs(['--if-up-to-date', 'weird']), /不支持的 --if-up-to-date/);
  assert.throws(() => parseArgs(['--unknown-flag']), /不支持的参数/);
});

test('parsePushPorcelain accurately parses all git push status flags', () => {
  const sample = [
    'To git@github.com:owner/repo.git',
    ' \trefs/heads/main:refs/heads/main\t060da7e..a1b2c3d',
    '*\trefs/heads/feat/x:refs/heads/feat/x\t[new branch]',
    '+\trefs/heads/fix/y:refs/heads/fix/y\t1111111...2222222 (forced update)',
    '=\trefs/tags/v1.0.0:refs/tags/v1.0.0\t[up to date]',
    'Done',
  ].join('\n');

  const parsed = parsePushPorcelain(sample);
  assert.equal(parsed.destination, 'git@github.com:owner/repo.git');
  assert.equal(parsed.refs.length, 4);
  assert.equal(parsed.refs[0].status, 'updated');
  assert.equal(parsed.refs[0].from, 'refs/heads/main');
  assert.equal(parsed.refs[0].to, 'refs/heads/main');
  assert.equal(parsed.refs[1].status, 'created');
  assert.equal(parsed.refs[2].status, 'forced');
  assert.equal(parsed.refs[3].status, 'up-to-date');
});

test('sanitizeRemoteUrl, deriveRemoteWebUrl, and extractPullRequestUrl handle common hosts safely', () => {
  assert.equal(
    sanitizeRemoteUrl('https://user:secret_token@github.com/owner/repo.git'),
    'https://github.com/owner/repo.git'
  );
  assert.equal(
    deriveRemoteWebUrl('git@github.com:owner/repo.git', 'feat/git-push'),
    'https://github.com/owner/repo/tree/feat/git-push'
  );
  assert.equal(
    deriveRemoteWebUrl('ssh://git@gitlab.com/group/sub/repo.git', 'main'),
    'https://gitlab.com/group/sub/repo/-/tree/main'
  );
  assert.equal(
    deriveRemoteWebUrl('https://user:pass@bitbucket.org/team/app.git', 'dev'),
    'https://bitbucket.org/team/app/src/dev'
  );
  assert.equal(deriveRemoteWebUrl('/tmp/local-remote.git', 'main'), '');

  assert.equal(
    extractPullRequestUrl(
      'remote: Create a pull request for feat/push on GitHub by visiting:\nremote:   https://github.com/owner/repo/pull/new/feat/push\n'
    ),
    'https://github.com/owner/repo/pull/new/feat/push'
  );
});

test('pushes new branch with upstream tracking and handles up-to-date skip vs fail', async () => {
  const tmp = makeTempDir();
  try {
    const { repoDir, remoteDir } = initRepoWithBareRemote(tmp);
    const execGit = createExecGit();

    // First push creates remote branch & sets upstream
    const first = await runCommand(parseArgs(['--repo', repoDir]), { execGit });
    assert.equal(first.exitCode, EXIT_CODES.OK);
    assert.equal(first.result.ok, true);
    assert.equal(first.result.pushed, true);
    assert.equal(first.result.createdRemoteBranch, true);
    assert.equal(first.result.skipped, false);
    assert.equal(first.result.branch, 'main');
    assert.equal(first.result.remote, 'origin');
    assert.equal(first.result.remoteBranch, 'main');
    assert.equal(first.result.remoteTarget, 'origin');
    assert.equal(first.result.upstream, 'origin/main');
    assert.equal(gitSync(remoteDir, ['rev-parse', 'refs/heads/main']), first.result.commit);

    // Second push with no new commits -> skipped
    const second = await runCommand(parseArgs(['--repo', repoDir]), { execGit });
    assert.equal(second.exitCode, EXIT_CODES.OK);
    assert.equal(second.result.pushed, false);
    assert.equal(second.result.skipped, true);
    assert.equal(second.result.upToDate, true);

    // Third push with --if-up-to-date fail -> throws
    await assert.rejects(
      () => runCommand(parseArgs(['--repo', repoDir, '--if-up-to-date', 'fail']), { execGit }),
      /已是最新/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('supports dry-run, custom remote branch, non-checked-out branch, and worktree repoRoot', async () => {
  const tmp = makeTempDir();
  try {
    const { repoDir, remoteDir } = initRepoWithBareRemote(tmp);
    const execGit = createExecGit();

    // Dry run should not push anything to remote
    const dry = await runCommand(parseArgs(['--repo', repoDir, '--dry-run']), { execGit });
    assert.equal(dry.result.ok, true);
    assert.equal(dry.result.dryRun, true);
    assert.equal(dry.result.pushed, false);
    assert.throws(() => gitSync(remoteDir, ['rev-parse', '--verify', 'refs/heads/main']));

    // Push main to remote branch "release"
    const renamed = await runCommand(
      parseArgs(['--repo', repoDir, '--remote-branch', 'release', '--no-set-upstream']),
      { execGit }
    );
    assert.equal(renamed.result.pushed, true);
    assert.equal(renamed.result.remoteBranch, 'release');
    assert.equal(renamed.result.remoteTarget, 'origin/release');
    assert.equal(renamed.result.upstream, undefined);
    assert.equal(gitSync(remoteDir, ['rev-parse', 'refs/heads/release']), renamed.result.commit);

    // Create another branch and push it while still checked out on main
    gitSync(repoDir, ['branch', 'feat/side']);
    const sideRes = await runCommand(parseArgs(['--repo', repoDir, '--branch', 'feat/side']), {
      execGit,
    });
    assert.equal(sideRes.result.pushed, true);
    assert.equal(sideRes.result.branch, 'feat/side');
    assert.equal(gitSync(remoteDir, ['rev-parse', 'refs/heads/feat/side']), sideRes.result.commit);
    assert.equal(gitSync(repoDir, ['symbolic-ref', '--short', 'HEAD']), 'main');

    // Create a linked worktree and push from inside it
    const wtDir = path.join(tmp, 'wt-feature');
    gitSync(repoDir, ['worktree', 'add', '-b', 'feat/wt', wtDir]);
    fs.writeFileSync(path.join(wtDir, 'wt.txt'), 'hello worktree\n', 'utf-8');
    gitSync(wtDir, ['add', '-A']);
    gitSync(wtDir, ['commit', '-m', 'feat: worktree commit']);

    const wtPush = await runCommand(parseArgs(['--repo', wtDir]), { execGit });
    assert.equal(wtPush.result.pushed, true);
    assert.equal(wtPush.result.cwd, fs.realpathSync(wtDir));
    assert.equal(wtPush.result.repoRoot, repoDir);
    assert.equal(wtPush.result.branch, 'feat/wt');
    assert.equal(wtPush.result.upstream, 'origin/feat/wt');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('supports force-with-lease, force push, tags, and --no-verify', async () => {
  const tmp = makeTempDir();
  try {
    const { repoDir, remoteDir } = initRepoWithBareRemote(tmp);
    const execGit = createExecGit();

    // Initial push
    await runCommand(parseArgs(['--repo', repoDir]), { execGit });

    // Amend commit locally -> normal push should fail, force-with-lease should succeed
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# amended\n', 'utf-8');
    gitSync(repoDir, ['add', '-A']);
    gitSync(repoDir, ['commit', '--amend', '-m', 'chore: amended']);

    await assert.rejects(
      () => runCommand(parseArgs(['--repo', repoDir]), { execGit }),
      /推送 main → origin\/main 失败/
    );

    const fwl = await runCommand(parseArgs(['--repo', repoDir, '--force-with-lease']), {
      execGit,
    });
    assert.equal(fwl.result.pushed, true);
    assert.equal(fwl.result.forced, true);
    assert.equal(fwl.result.forceMode, 'force-with-lease');

    // Push annotated tag with --follow-tags and lightweight tag with --tags all
    gitSync(repoDir, ['tag', '-a', 'v1.0.0', '-m', 'release 1.0.0']);
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'a\n', 'utf-8');
    gitSync(repoDir, ['add', '-A']);
    gitSync(repoDir, ['commit', '-m', 'feat: add a']);
    gitSync(repoDir, ['tag', 'light-tag']);

    const followRes = await runCommand(parseArgs(['--repo', repoDir, '--follow-tags']), {
      execGit,
    });
    assert.equal(followRes.result.pushed, true);
    assert.ok(gitSync(remoteDir, ['tag', '-l', 'v1.0.0']).includes('v1.0.0'));
    assert.equal(gitSync(remoteDir, ['tag', '-l', 'light-tag']), '');

    const allTagsRes = await runCommand(parseArgs(['--repo', repoDir, '--tags', 'all']), {
      execGit,
    });
    assert.equal(allTagsRes.result.pushed, true);
    assert.ok(gitSync(remoteDir, ['tag', '-l', 'light-tag']).includes('light-tag'));

    // Test --no-verify bypasses failing pre-push hook
    const hookPath = path.join(repoDir, '.git', 'hooks', 'pre-push');
    fs.writeFileSync(hookPath, '#!/bin/sh\necho "blocked by hook" >&2\nexit 1\n', 'utf-8');
    fs.chmodSync(hookPath, 0o755);

    fs.writeFileSync(path.join(repoDir, 'b.txt'), 'b\n', 'utf-8');
    gitSync(repoDir, ['add', '-A']);
    gitSync(repoDir, ['commit', '-m', 'feat: add b']);

    await assert.rejects(
      () => runCommand(parseArgs(['--repo', repoDir]), { execGit }),
      /blocked by hook/
    );

    const bypassed = await runCommand(parseArgs(['--repo', repoDir, '--no-verify']), { execGit });
    assert.equal(bypassed.result.pushed, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('reports clear errors for detached HEAD, missing remote, and nonexistent branch', async () => {
  const tmp = makeTempDir();
  try {
    const { repoDir } = initRepoWithBareRemote(tmp);
    const execGit = createExecGit();

    // Nonexistent branch
    await assert.rejects(
      () => runCommand(parseArgs(['--repo', repoDir, '--branch', 'no-such-branch']), { execGit }),
      /本地分支 "no-such-branch" 不存在/
    );

    // Nonexistent remote
    await assert.rejects(
      () => runCommand(parseArgs(['--repo', repoDir, '--remote', 'upstream']), { execGit }),
      /远程仓库 "upstream" 不存在/
    );

    // Detached HEAD without --branch
    const head = gitSync(repoDir, ['rev-parse', 'HEAD']);
    gitSync(repoDir, ['checkout', '--detach', head]);
    await assert.rejects(
      () => runCommand(parseArgs(['--repo', repoDir]), { execGit }),
      /detached HEAD/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI binary prints valid JSON to stdout and logs progress to stderr', () => {
  const tmp = makeTempDir();
  try {
    const { repoDir } = initRepoWithBareRemote(tmp);
    // Add an untracked file to also verify dirty working tree non-blocking notice
    fs.writeFileSync(path.join(repoDir, 'untracked.txt'), 'draft\n', 'utf-8');

    const res = spawnSync(process.execPath, [BIN_PATH, 'push', '--repo', repoDir], {
      encoding: 'utf-8',
    });
    assert.equal(res.status, 0, res.stderr);

    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.pushed, true);
    assert.equal(payload.workingTreeDirty, true);
    assert.equal(payload.branch, 'main');
    assert.equal(payload.remote, 'origin');
    assert.match(res.stderr, /\[git-push\]/);
    assert.match(res.stderr, /未提交变更/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
