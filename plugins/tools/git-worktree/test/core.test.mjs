import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  EXIT_CODES,
  computeDefaultWorktreePath,
  detectProjectDeps,
  parseArgs,
  parseWorktreeListPorcelain,
  resolveEffectiveDepsMode,
  runCommand,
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

function execCmdAsync(bin, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: options.cwd || process.cwd(),
      env: options.env || CLEAN_GIT_ENV,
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
        reject(new Error(`${bin} ${args.join(' ')} failed (${code}): ${stderr || stdout}`));
      }
    });
  });
}

function execGitAsync(args, options = {}) {
  return execCmdAsync('git', args, options);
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

test('parseArgs and resolveEffectiveDepsMode handle deps, link-files, and setup-cmd', () => {
  const opts = parseArgs([
    'ensure',
    '--branch',
    'feat/deps',
    '--deps',
    'auto',
    '--link-files',
    '.cache/models,.npmrc',
    '--setup-cmd',
    'pnpm build',
  ]);
  assert.equal(opts.deps, 'auto');
  assert.deepEqual(opts.linkFiles, ['.cache/models', '.npmrc']);
  assert.equal(opts.setupCmd, 'pnpm build');

  assert.throws(() => parseArgs(['ensure', '--branch', 'feat/x', '--deps', 'invalid']), /不支持的 --deps/);

  // 6 combinations of (cliDeps, configDeps)
  assert.equal(resolveEffectiveDepsMode('', ''), 'none');
  assert.equal(resolveEffectiveDepsMode('', 'install'), 'install');
  assert.equal(resolveEffectiveDepsMode('auto', ''), 'auto');
  assert.equal(resolveEffectiveDepsMode('auto', 'clone'), 'clone');
  assert.equal(resolveEffectiveDepsMode('auto', 'none'), 'none');
  assert.equal(resolveEffectiveDepsMode('install', 'clone'), 'install');
  assert.equal(resolveEffectiveDepsMode('none', 'install'), 'none');
});

test('detectProjectDeps identifies pnpm/npm/yarn/uv, workspaces, and lockfile equality', () => {
  const tmp = makeTempDir();
  try {
    const mainDir = path.join(tmp, 'main');
    const wtDir = path.join(tmp, 'wt');
    fs.mkdirSync(mainDir, { recursive: true });
    fs.mkdirSync(wtDir, { recursive: true });

    // pnpm monorepo
    fs.writeFileSync(path.join(mainDir, 'package.json'), JSON.stringify({ name: 'root' }));
    fs.writeFileSync(path.join(wtDir, 'package.json'), JSON.stringify({ name: 'root' }));
    fs.writeFileSync(path.join(mainDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
    fs.writeFileSync(path.join(wtDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
    fs.writeFileSync(path.join(wtDir, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');

    const pnpmInfo = detectProjectDeps(mainDir, wtDir);
    assert.equal(pnpmInfo.manager, 'pnpm');
    assert.equal(pnpmInfo.isWorkspace, true);
    assert.equal(pnpmInfo.lockfileMatches, true);

    // uv python project
    const pyMain = path.join(tmp, 'py-main');
    const pyWt = path.join(tmp, 'py-wt');
    fs.mkdirSync(pyMain, { recursive: true });
    fs.mkdirSync(pyWt, { recursive: true });
    fs.writeFileSync(path.join(pyMain, 'uv.lock'), 'version = 1\n');
    fs.writeFileSync(path.join(pyWt, 'uv.lock'), 'version = 1\n');

    const uvInfo = detectProjectDeps(pyMain, pyWt);
    assert.equal(uvInfo.manager, 'uv');
    assert.equal(uvInfo.depDir, '.venv');
    assert.equal(uvInfo.supportsCloneOrLink, false);
  } finally {
    removeTempDir(tmp);
  }
});

test('runEnsureWorktree auto deps: pnpm runs offline install; npm single-repo clones CoW on matching lockfile and installs on diff/workspace', async () => {
  const tmp = makeTempDir();
  const lockRoot = path.join(tmp, 'locks');
  try {
    // Case 1: pnpm repo -> runs pnpm install --prefer-offline
    const pnpmRepo = initGitRepo(tmp, 'pnpm-app');
    fs.writeFileSync(path.join(pnpmRepo, 'package.json'), JSON.stringify({ name: 'pnpm-app' }));
    fs.writeFileSync(path.join(pnpmRepo, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
    gitSync(pnpmRepo, ['add', '.']);
    gitSync(pnpmRepo, ['commit', '-m', 'add pnpm manifest']);

    const invoked = [];
    const mockDeps = {
      execGit: execGitAsync,
      execCmd: async (bin, args, options) => {
        invoked.push({ bin, args, cwd: options?.cwd });
        if (bin === 'pnpm' || bin === 'npm') {
          fs.mkdirSync(path.join(options.cwd, 'node_modules'), { recursive: true });
          return { stdout: 'ok', stderr: '', exitCode: 0 };
        }
        return execCmdAsync(bin, args, options);
      },
      lockRoot,
      log: () => {},
    };

    const pnpmRes = await runEnsureWorktree(
      { branch: 'feat/pnpm', repo: pnpmRepo, deps: 'auto' },
      mockDeps
    );
    assert.equal(pnpmRes.deps.strategy, 'install');
    assert.equal(pnpmRes.deps.manager, 'pnpm');
    assert.equal(pnpmRes.deps.status, 'installed');
    assert.equal(invoked[0].bin, 'pnpm');
    assert.deepEqual(invoked[0].args, ['install', '--prefer-offline']);

    // Reusing when node_modules already exists skips reinstall
    const pnpmReuse = await runEnsureWorktree(
      { branch: 'feat/pnpm', repo: pnpmRepo, deps: 'auto' },
      mockDeps
    );
    assert.equal(pnpmReuse.action, 'reused');
    assert.equal(pnpmReuse.deps.status, 'skipped-existing');
    assert.equal(invoked.length, 1);

    // Case 2: npm single-repo with matching package-lock.json -> CoW clones node_modules
    const npmRepo = initGitRepo(tmp, 'npm-app');
    fs.writeFileSync(path.join(npmRepo, '.gitignore'), 'node_modules\n.env\n');
    fs.writeFileSync(path.join(npmRepo, 'package.json'), JSON.stringify({ name: 'npm-app' }));
    fs.writeFileSync(path.join(npmRepo, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }));
    gitSync(npmRepo, ['add', '.']);
    gitSync(npmRepo, ['commit', '-m', 'add npm manifest']);

    // Simulate installed node_modules in main repo (with a nested symlink to verify preservation)
    fs.mkdirSync(path.join(npmRepo, 'node_modules', 'pkg-a'), { recursive: true });
    fs.writeFileSync(path.join(npmRepo, 'node_modules', 'pkg-a', 'index.js'), 'module.exports = 1;\n');
    fs.symlinkSync('pkg-a', path.join(npmRepo, 'node_modules', 'pkg-link'));

    invoked.length = 0;
    const npmCloneRes = await runEnsureWorktree(
      { branch: 'feat/same-lock', repo: npmRepo, deps: 'auto' },
      mockDeps
    );
    assert.equal(npmCloneRes.deps.strategy, 'clone');
    assert.equal(npmCloneRes.deps.status, 'cloned');
    assert.equal(
      fs.readFileSync(path.join(npmCloneRes.cwd, 'node_modules', 'pkg-a', 'index.js'), 'utf-8'),
      'module.exports = 1;\n'
    );
    assert.equal(fs.lstatSync(path.join(npmCloneRes.cwd, 'node_modules', 'pkg-link')).isSymbolicLink(), true);
    // Ensure isolation: editing worktree node_modules does NOT mutate main repo
    fs.writeFileSync(path.join(npmCloneRes.cwd, 'node_modules', 'pkg-a', 'index.js'), 'module.exports = 2;\n');
    assert.equal(
      fs.readFileSync(path.join(npmRepo, 'node_modules', 'pkg-a', 'index.js'), 'utf-8'),
      'module.exports = 1;\n'
    );

    // Case 3: branch with modified package-lock.json -> falls back to npm ci --prefer-offline
    gitSync(npmRepo, ['checkout', '-b', 'feat/diff-lock']);
    fs.writeFileSync(
      path.join(npmRepo, 'package-lock.json'),
      JSON.stringify({ lockfileVersion: 3, packages: { foo: {} } })
    );
    gitSync(npmRepo, ['add', 'package-lock.json']);
    gitSync(npmRepo, ['commit', '-m', 'update lockfile']);
    gitSync(npmRepo, ['checkout', 'main']);

    invoked.length = 0;
    const npmDiffRes = await runEnsureWorktree(
      { branch: 'feat/diff-lock', repo: npmRepo, deps: 'auto' },
      mockDeps
    );
    assert.equal(npmDiffRes.deps.strategy, 'install');
    assert.equal(npmDiffRes.deps.manager, 'npm');
    assert.equal(invoked.some((c) => c.bin === 'npm' && c.args[0] === 'ci'), true);

    // Case 4: npm workspace monorepo -> auto prefers install even when lockfile matches
    gitSync(npmRepo, ['checkout', '-b', 'feat/monorepo']);
    fs.writeFileSync(
      path.join(npmRepo, 'package.json'),
      JSON.stringify({ name: 'npm-app', workspaces: ['packages/*'] })
    );
    gitSync(npmRepo, ['add', 'package.json']);
    gitSync(npmRepo, ['commit', '-m', 'enable workspaces']);
    gitSync(npmRepo, ['checkout', 'main']);

    invoked.length = 0;
    const npmWsRes = await runEnsureWorktree(
      { branch: 'feat/monorepo', repo: npmRepo, deps: 'auto' },
      mockDeps
    );
    assert.equal(npmWsRes.deps.strategy, 'install');
    assert.equal(invoked.some((c) => c.bin === 'npm' && c.args[0] === 'ci'), true);
  } finally {
    removeTempDir(tmp);
  }
});

test('runEnsureWorktree supports linkFiles, symlink deps, .worktree.json config, and created-only setupCmd', async () => {
  const tmp = makeTempDir();
  const lockRoot = path.join(tmp, 'locks');
  try {
    const repo = initGitRepo(tmp, 'cfg-app');
    fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n.cache\nnode_modules\nsetup-marker.txt\n');
    fs.writeFileSync(
      path.join(repo, 'package.json'),
      JSON.stringify({ name: 'cfg-app', workspaces: ['packages/*'] })
    );
    fs.writeFileSync(
      path.join(repo, '.worktree.json'),
      JSON.stringify({
        copyFiles: ['.env'],
        linkFiles: ['.cache/shared'],
        deps: 'symlink',
        setupCmd: 'echo setup-ran',
      })
    );
    gitSync(repo, ['add', '.']);
    gitSync(repo, ['commit', '-m', 'add .worktree.json']);

    fs.writeFileSync(path.join(repo, '.env'), 'KEY=1\n');
    fs.mkdirSync(path.join(repo, '.cache', 'shared'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.cache', 'shared', 'data.bin'), 'shared-bytes');
    fs.mkdirSync(path.join(repo, 'node_modules'), { recursive: true });

    const logs = [];
    const shellCalls = [];
    const deps = {
      execGit: execGitAsync,
      execCmd: execCmdAsync,
      execShell: async (cmd, options) => {
        shellCalls.push({ cmd, cwd: options.cwd, env: options.env });
        return { stdout: 'setup-ran\n', stderr: '', exitCode: 0 };
      },
      lockRoot,
      log: (line) => logs.push(line),
    };

    // CLI passes deps='auto', which respects .worktree.json deps='symlink'
    const created = await runEnsureWorktree({ branch: 'feat/cfg', repo, deps: 'auto' }, deps);
    assert.equal(created.action, 'created');
    assert.deepEqual(created.copiedFiles, ['.env']);
    assert.deepEqual(created.linkedFiles, ['.cache/shared']);
    assert.equal(fs.lstatSync(path.join(created.cwd, '.cache', 'shared')).isSymbolicLink(), true);
    assert.equal(created.deps.strategy, 'symlink');
    assert.equal(created.deps.status, 'symlinked');
    assert.equal(fs.lstatSync(path.join(created.cwd, 'node_modules')).isSymbolicLink(), true);
    // Warned about monorepo symlink
    assert.ok(logs.some((l) => l.includes('monorepo/workspace')));
    // Setup ran once on created with WORKTREE_* env vars
    assert.equal(created.setup.status, 'executed');
    assert.equal(shellCalls.length, 1);
    assert.equal(shellCalls[0].env.WORKTREE_BRANCH, 'feat/cfg');
    assert.equal(shellCalls[0].env.WORKTREE_PATH, created.cwd);
    assert.equal(shellCalls[0].env.WORKTREE_REPO_ROOT, safeRealpath(repo));

    // Reuse does NOT re-run setupCmd
    const reused = await runEnsureWorktree({ branch: 'feat/cfg', repo, deps: 'auto' }, deps);
    assert.equal(reused.action, 'reused');
    assert.equal(reused.setup, undefined);
    assert.equal(shellCalls.length, 1);

    // Reject path traversal in linkFiles
    await assert.rejects(
      () => runEnsureWorktree({ branch: 'feat/cfg', repo, linkFiles: ['../outside'] }, deps),
      /越界/
    );
  } finally {
    removeTempDir(tmp);
  }
});

test('CLI bin keeps stdout pure JSON even when setupCmd writes noisy output', () => {
  const tmp = makeTempDir();
  try {
    const repo = initGitRepo(tmp, 'cli-setup-app');
    fs.writeFileSync(path.join(repo, '.gitignore'), '.cache\nmarker.txt\n');
    gitSync(repo, ['add', '.']);
    gitSync(repo, ['commit', '-m', 'ignore cache']);

    fs.mkdirSync(path.join(repo, '.cache'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.cache', 'hello.txt'), 'world');

    const stdout = execFileSync(
      process.execPath,
      [
        BIN_PATH,
        'ensure',
        '--repo',
        repo,
        '--branch',
        'feat/setup-e2e',
        '--link-files',
        '.cache',
        '--setup-cmd',
        'echo "NOISY STDOUT THAT MUST GO TO STDERR" && printf "%s" "$WORKTREE_BRANCH" > marker.txt',
      ],
      { encoding: 'utf-8', env: CLEAN_GIT_ENV }
    );
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.action, 'created');
    assert.deepEqual(parsed.linkedFiles, ['.cache']);
    assert.equal(parsed.setup.status, 'executed');
    assert.equal(fs.readFileSync(path.join(parsed.cwd, 'marker.txt'), 'utf-8'), 'feat/setup-e2e');
    assert.equal(fs.lstatSync(path.join(parsed.cwd, '.cache')).isSymbolicLink(), true);
  } finally {
    removeTempDir(tmp);
  }
});

test('ensure writes early TMIND_CONTEXT_FILE before setupCmd and omits ownership keys on reuse', async () => {
  const tmp = makeTempDir();
  try {
    const repo = initGitRepo(tmp, 'early-ctx-app');
    const contextFile = path.join(tmp, 'ctx.json');
    const deps = { execGit: execGitAsync, execCmd: execCmdAsync, lockRoot: path.join(tmp, 'locks') };

    // Simulate setupCmd failing AFTER git worktree add succeeded
    await assert.rejects(
      () =>
        runEnsureWorktree(
          { branch: 'feat/interrupted', repo, baseBranch: 'main', setupCmd: 'exit 1' },
          {
            ...deps,
            contextFile,
            execShell: async () => {
              // Verify contextFile already exists before setup finishes
              assert.equal(fs.existsSync(contextFile), true);
              throw new Error('setup failed');
            },
          }
        ),
      /setup failed/
    );

    const earlyCtx = JSON.parse(fs.readFileSync(contextFile, 'utf-8'));
    assert.equal(earlyCtx.branch, 'feat/interrupted');
    assert.equal(earlyCtx.repoRoot, repo);
    assert.ok(earlyCtx.createdWorktreePath);
    assert.equal(earlyCtx.createdWorktreeBranch, 'true');

    // Reusing the same worktree must NOT emit createdWorktreePath
    const reuseCtxFile = path.join(tmp, 'reuse-ctx.json');
    const reused = await runEnsureWorktree(
      { branch: 'feat/interrupted', repo },
      { ...deps, contextFile: reuseCtxFile }
    );
    assert.equal(reused.action, 'reused');
    assert.equal(reused.createdWorktreePath, undefined);
    assert.equal(reused.createdWorktreeBranch, undefined);
    assert.equal(fs.existsSync(reuseCtxFile), false);
  } finally {
    removeTempDir(tmp);
  }
});

test('remove performs atomic safety check (NEEDS_FORCE=3) for dirty worktree and unmerged branch, and supports --force and --if-exists', async () => {
  const tmp = makeTempDir();
  try {
    const repo = initGitRepo(tmp, 'safe-rm-app');
    const deps = { execGit: execGitAsync, execCmd: execCmdAsync, lockRoot: path.join(tmp, 'locks') };

    const created = await runEnsureWorktree({ branch: 'feat/dirty-check', repo }, deps);
    assert.equal(created.action, 'created');
    assert.equal(created.createdWorktreePath, created.cwd);
    assert.equal(created.createdWorktreeBranch, true);

    // 1. Clean worktree with no extra commits can be removed safely
    const safeRes = await runCommand(
      parseArgs([
        'remove',
        '--repo',
        repo,
        '--path',
        created.cwd,
        '--branch',
        'feat/dirty-check',
        '--delete-branch',
        '--if-exists',
      ]),
      deps
    );
    assert.equal(safeRes.exitCode, EXIT_CODES.OK);
    assert.equal(safeRes.result.action, 'removed');
    assert.equal(safeRes.result.branchDeleted, true);
    assert.equal(fs.existsSync(created.cwd), false);

    // 2. Idempotent --if-exists returns OK when already removed
    const repeatRes = await runCommand(
      parseArgs([
        'remove',
        '--repo',
        repo,
        '--path',
        created.cwd,
        '--branch',
        'feat/dirty-check',
        '--delete-branch',
        '--if-exists',
      ]),
      deps
    );
    assert.equal(repeatRes.exitCode, EXIT_CODES.OK);
    assert.equal(repeatRes.result.action, 'already_removed');

    // 3. Dirty worktree blocks with NEEDS_FORCE and leaves worktree intact
    const created2 = await runEnsureWorktree({ branch: 'feat/dirty-block', repo }, deps);
    fs.writeFileSync(path.join(created2.cwd, 'untracked.txt'), 'wip');

    const blockedDirty = await runCommand(
      parseArgs([
        'remove',
        '--repo',
        repo,
        '--path',
        created2.cwd,
        '--branch',
        'feat/dirty-block',
        '--delete-branch',
      ]),
      deps
    );
    assert.equal(blockedDirty.exitCode, EXIT_CODES.NEEDS_FORCE);
    assert.equal(blockedDirty.result.ok, false);
    assert.equal(blockedDirty.result.needsForce, true);
    assert.equal(blockedDirty.result.dirty, true);
    assert.equal(fs.existsSync(created2.cwd), true);

    // 4. Unmerged commit (even with clean working tree) blocks atomically without deleting worktree
    gitSync(created2.cwd, ['add', 'untracked.txt']);
    gitSync(created2.cwd, ['commit', '-m', 'unmerged work']);

    const blockedUnmerged = await runCommand(
      parseArgs([
        'remove',
        '--repo',
        repo,
        '--path',
        created2.cwd,
        '--branch',
        'feat/dirty-block',
        '--delete-branch',
      ]),
      deps
    );
    assert.equal(blockedUnmerged.exitCode, EXIT_CODES.NEEDS_FORCE);
    assert.equal(blockedUnmerged.result.needsForce, true);
    assert.equal(blockedUnmerged.result.dirty, false);
    assert.equal(blockedUnmerged.result.unmergedBranch, true);
    assert.equal(fs.existsSync(created2.cwd), true);

    // 5. --force deletes both worktree and unmerged branch
    const forced = await runCommand(
      parseArgs([
        'remove',
        '--repo',
        repo,
        '--path',
        created2.cwd,
        '--branch',
        'feat/dirty-block',
        '--delete-branch',
        '--force',
      ]),
      deps
    );
    assert.equal(forced.exitCode, EXIT_CODES.OK);
    assert.equal(forced.result.action, 'removed');
    assert.equal(forced.result.branchDeleted, true);
    assert.equal(fs.existsSync(created2.cwd), false);
  } finally {
    removeTempDir(tmp);
  }
});
