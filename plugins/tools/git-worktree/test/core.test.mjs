import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  computeDefaultWorktreePath,
  parseArgs,
  parseWorktreeListPorcelain,
  runEnsureWorktree,
  runListWorktrees,
  runRemoveWorktree,
  safeRealpath,
  sanitizeBranchSlug,
} from '../src/core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, '../bin/git-worktree-cli.mjs');

function makeTempDir(prefix = 'git-wt-test-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function removeTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

const CLEAN_GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};

function gitSync(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: CLEAN_GIT_ENV,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initGitRepo(baseDir, name = 'demo-app') {
  const repoDir = path.join(baseDir, name);
  fs.mkdirSync(repoDir, { recursive: true });
  gitSync(repoDir, ['init', '-b', 'main']);
  gitSync(repoDir, ['config', 'core.fsmonitor', 'false']);
  gitSync(repoDir, ['config', 'user.email', 'test@example.com']);
  gitSync(repoDir, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# demo\n', 'utf-8');
  fs.writeFileSync(path.join(repoDir, '.gitignore'), '.env\n.env.local\n', 'utf-8');
  gitSync(repoDir, ['add', '.']);
  gitSync(repoDir, ['commit', '-m', 'init']);
  return repoDir;
}

function execGitAsync(args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd: options.cwd || process.cwd(),
      env: CLEAN_GIT_ENV,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (buf) => {
      stdout += buf.toString('utf-8');
    });
    child.stderr.on('data', (buf) => {
      stderr += buf.toString('utf-8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0 || options.allowNonZero) {
        resolve({ stdout, stderr, exitCode: code ?? 1 });
      } else {
        reject(new Error(`git ${args.join(' ')} failed (${code}): ${stderr || stdout}`));
      }
    });
  });
}

test('parseArgs parses ensure, list, remove, and options', () => {
  const e1 = parseArgs(['ensure', '--branch', 'feat/login', '--base-branch', 'main', '--copy-files', '.env,.env.local']);
  assert.equal(e1.subcommand, 'ensure');
  assert.equal(e1.branch, 'feat/login');
  assert.equal(e1.baseBranch, 'main');
  assert.deepEqual(e1.copyFiles, ['.env', '.env.local']);

  const e2 = parseArgs(['feat/quick', '--repo', '/tmp/my-repo', '--fetch']);
  assert.equal(e2.subcommand, 'ensure');
  assert.equal(e2.branch, 'feat/quick');
  assert.equal(e2.repo, '/tmp/my-repo');
  assert.equal(e2.fetch, true);

  const l1 = parseArgs(['list', '--cwd', '/tmp/my-repo']);
  assert.equal(l1.subcommand, 'list');
  assert.equal(l1.repo, '/tmp/my-repo');

  const r1 = parseArgs(['remove', '-b', 'feat/old', '--force', '--delete-branch']);
  assert.equal(r1.subcommand, 'remove');
  assert.equal(r1.branch, 'feat/old');
  assert.equal(r1.force, true);
  assert.equal(r1.deleteBranch, true);
});

test('sanitizeBranchSlug and computeDefaultWorktreePath handle slashes and collisions', () => {
  assert.equal(sanitizeBranchSlug('feat/user-auth'), 'feat-user-auth');
  assert.equal(sanitizeBranchSlug('fix/BUG:123'), 'fix-BUG-123');

  const tmp = makeTempDir();
  try {
    const repo = path.join(tmp, 'my-app');
    fs.mkdirSync(repo);

    const p1 = computeDefaultWorktreePath(repo, 'feat/foo', []);
    assert.equal(p1, path.join(tmp, 'my-app-worktrees', 'feat-foo'));

    // If feat/foo already occupies feat-foo, feat-foo gets a deterministic hash suffix
    const p2 = computeDefaultWorktreePath(repo, 'feat-foo', [
      { path: p1, branch: 'feat/foo' },
    ]);
    assert.notEqual(p2, p1);
    assert.ok(p2.startsWith(path.join(tmp, 'my-app-worktrees', 'feat-foo-')));
  } finally {
    removeTempDir(tmp);
  }
});

test('parseWorktreeListPorcelain parses main, linked, detached, and prunable entries', () => {
  const sample = `worktree /Users/dev/code/my app
HEAD 1111111111111111111111111111111111111111
branch refs/heads/main

worktree /Users/dev/code/my app-worktrees/feat-a
HEAD 2222222222222222222222222222222222222222
branch refs/heads/feat/a
locked reason

worktree /Users/dev/code/my app-worktrees/detached-1
HEAD 3333333333333333333333333333333333333333
detached
prunable gitdir file points to non-existent location
`;
  const parsed = parseWorktreeListPorcelain(sample);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].path, '/Users/dev/code/my app');
  assert.equal(parsed[0].branch, 'main');
  assert.equal(parsed[1].branch, 'feat/a');
  assert.equal(parsed[1].locked, true);
  assert.equal(parsed[2].detached, true);
  assert.equal(parsed[2].prunable, true);
});

test('runEnsureWorktree creates, idempotently reuses, copies ignored files, and supports nested invocation', async () => {
  const tmp = makeTempDir();
  const lockRoot = path.join(tmp, 'locks');
  try {
    const repo = initGitRepo(tmp, 'demo-app');
    fs.writeFileSync(path.join(repo, '.env.local'), 'PORT=3000\n', 'utf-8');

    const deps = { execGit: execGitAsync, lockRoot, log: () => {} };

    // 1. Create first worktree
    const created = await runEnsureWorktree(
      { branch: 'feat/login', repo, copyFiles: ['.env.local', '.env.missing'] },
      deps
    );
    assert.equal(created.ok, true);
    assert.equal(created.action, 'created');
    assert.equal(created.branch, 'feat/login');
    assert.equal(created.repoRoot, safeRealpath(repo));
    assert.equal(created.cwd, path.join(tmp, 'demo-app-worktrees', 'feat-login'));
    assert.deepEqual(created.copiedFiles, ['.env.local']);
    assert.equal(fs.readFileSync(path.join(created.cwd, '.env.local'), 'utf-8'), 'PORT=3000\n');

    // Modify copied file in worktree to verify reuse does NOT overwrite it
    fs.writeFileSync(path.join(created.cwd, '.env.local'), 'PORT=3001\n', 'utf-8');

    // 2. Idempotent reuse
    const reused = await runEnsureWorktree(
      { branch: 'feat/login', repo, copyFiles: ['.env.local'] },
      deps
    );
    assert.equal(reused.ok, true);
    assert.equal(reused.action, 'reused');
    assert.equal(reused.cwd, created.cwd);
    assert.equal(fs.readFileSync(path.join(reused.cwd, '.env.local'), 'utf-8'), 'PORT=3001\n');

    // 3. Create second worktree from INSIDE the first worktree (resolves main repo root!)
    const second = await runEnsureWorktree(
      { branch: 'feat/payment', repo: created.cwd, baseBranch: 'main' },
      deps
    );
    assert.equal(second.ok, true);
    assert.equal(second.action, 'created');
    assert.equal(second.repoRoot, safeRealpath(repo));
    assert.equal(second.cwd, path.join(tmp, 'demo-app-worktrees', 'feat-payment'));

    // 4. Reject path traversal in copyFiles
    await assert.rejects(
      () => runEnsureWorktree({ branch: 'feat/login', repo, copyFiles: ['../secret'] }, deps),
      /越界/
    );

    // 5. Reject explicit path conflict when branch is already checked out elsewhere
    await assert.rejects(
      () =>
        runEnsureWorktree(
          { branch: 'feat/login', repo, path: path.join(tmp, 'other-dir') },
          deps
        ),
      /冲突/
    );
  } finally {
    removeTempDir(tmp);
  }
});

test('runEnsureWorktree handles existing local branch, remote tracking branch, and manual deletion recovery', async () => {
  const tmp = makeTempDir();
  const lockRoot = path.join(tmp, 'locks');
  try {
    const bareRemote = path.join(tmp, 'origin.git');
    fs.mkdirSync(bareRemote, { recursive: true });
    gitSync(bareRemote, ['init', '--bare', '-b', 'main']);

    const repo = initGitRepo(tmp, 'proj');
    gitSync(repo, ['remote', 'add', 'origin', bareRemote]);
    gitSync(repo, ['push', '-u', 'origin', 'main']);

    // Create a local-only branch (not checked out)
    gitSync(repo, ['branch', 'feat/existing-local']);

    // Create a remote-only branch
    gitSync(repo, ['checkout', '-b', 'feat/from-remote']);
    fs.writeFileSync(path.join(repo, 'remote.txt'), 'hello remote\n', 'utf-8');
    gitSync(repo, ['add', '.']);
    gitSync(repo, ['commit', '-m', 'remote commit']);
    gitSync(repo, ['push', '-u', 'origin', 'feat/from-remote']);
    gitSync(repo, ['checkout', 'main']);
    gitSync(repo, ['branch', '-D', 'feat/from-remote']);

    const deps = { execGit: execGitAsync, lockRoot, log: () => {} };

    // 1. Existing local branch
    const localRes = await runEnsureWorktree({ branch: 'feat/existing-local', repo }, deps);
    assert.equal(localRes.action, 'created');
    assert.equal(localRes.branchSource, 'local');

    // 2. Remote-only branch auto-tracked
    const remoteRes = await runEnsureWorktree({ branch: 'feat/from-remote', repo }, deps);
    assert.equal(remoteRes.action, 'created');
    assert.equal(remoteRes.branchSource, 'remote');
    assert.equal(fs.readFileSync(path.join(remoteRes.cwd, 'remote.txt'), 'utf-8'), 'hello remote\n');

    // 3. Manually delete worktree folder and re-run -> prunes & recreates cleanly
    fs.rmSync(localRes.cwd, { recursive: true, force: true });
    const recreated = await runEnsureWorktree({ branch: 'feat/existing-local', repo }, deps);
    assert.equal(recreated.action, 'created');
    assert.equal(recreated.cwd, localRes.cwd);
    assert.ok(fs.existsSync(recreated.cwd));
  } finally {
    removeTempDir(tmp);
  }
});

test('runEnsureWorktree safely creates multiple sibling worktrees in parallel', async () => {
  const tmp = makeTempDir();
  const lockRoot = path.join(tmp, 'locks');
  try {
    const repo = initGitRepo(tmp, 'parallel-app');
    const deps = { execGit: execGitAsync, lockRoot, log: () => {} };
    const branches = ['feat/a', 'feat/b', 'feat/c', 'feat/d'];

    const results = await Promise.all(
      branches.map((branch) => runEnsureWorktree({ branch, repo }, deps))
    );

    assert.equal(results.length, 4);
    for (let i = 0; i < branches.length; i += 1) {
      assert.equal(results[i].ok, true);
      assert.equal(results[i].action, 'created');
      assert.equal(results[i].branch, branches[i]);
      assert.ok(fs.existsSync(results[i].cwd));
      assert.equal(gitSync(results[i].cwd, ['branch', '--show-current']), branches[i]);
    }

    const listed = await runListWorktrees({ repo }, deps);
    assert.equal(listed.worktrees.length, 5); // main + 4 linked worktrees

    // Remove one worktree and its branch
    const removed = await runRemoveWorktree(
      { repo, branch: 'feat/d', deleteBranch: true },
      deps
    );
    assert.equal(removed.ok, true);
    assert.equal(removed.action, 'removed');
    assert.equal(removed.branchDeleted, true);
    assert.equal(fs.existsSync(results[3].cwd), false);

    // Refuse removing main repo
    await assert.rejects(
      () => runRemoveWorktree({ repo, path: repo }, deps),
      /不能删除主仓库/
    );
  } finally {
    removeTempDir(tmp);
  }
});

test('CLI bin outputs clean JSON on stdout compatible with tmind output.json', () => {
  const tmp = makeTempDir();
  try {
    const repo = initGitRepo(tmp, 'cli-app');
    const stdout = execFileSync(
      process.execPath,
      [BIN_PATH, 'ensure', '--repo', repo, '--branch', 'feat/cli-e2e'],
      { encoding: 'utf-8', env: CLEAN_GIT_ENV }
    );
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.action, 'created');
    assert.equal(parsed.branch, 'feat/cli-e2e');
    assert.equal(parsed.repoRoot, safeRealpath(repo));
    assert.equal(parsed.cwd, path.join(tmp, 'cli-app-worktrees', 'feat-cli-e2e'));
  } finally {
    removeTempDir(tmp);
  }
});
