import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildConflictPrompt,
  hasConflictMarkersInContent,
  parseAgentJsonOutput,
  parseArgs,
  resolveAiProvider,
  runMerge,
} from '../src/core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, '../bin/git-merge-cli.mjs');

function makeTempDir(prefix = 'git-merge-test-') {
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
  fs.writeFileSync(path.join(repoDir, 'app.txt'), 'line1\nline2\n', 'utf-8');
  fs.writeFileSync(path.join(repoDir, '.gitignore'), 'node_modules/\n.env\n', 'utf-8');
  gitSync(repoDir, ['add', '.']);
  gitSync(repoDir, ['commit', '-m', 'init']);
  return repoDir;
}

function execCmdAsync(bin, args, options = {}) {
  return new Promise((resolve, reject) => {
    const hasStdin = typeof options.input === 'string';
    const child = spawn(bin, args, {
      cwd: options.cwd || process.cwd(),
      env: options.env || CLEAN_GIT_ENV,
      stdio: [hasStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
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
    if (hasStdin && child.stdin) {
      child.stdin.end(options.input, 'utf-8');
    }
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

function execShellAsync(command, options = {}) {
  const shell = process.env.SHELL || '/bin/sh';
  return execCmdAsync(shell, ['-lc', command], options);
}

test('parseArgs parses options, defaults, inline values, and rejects invalid inputs', () => {
  const d = parseArgs([]);
  assert.equal(d.subcommand, 'merge');
  assert.equal(d.strategy, 'merge');
  assert.equal(d.ai, 'auto');
  assert.equal(d.deleteSource, 'local');
  assert.equal(d.abortOnFail, true);
  assert.equal(d.maxAiRetries, 1);

  const o = parseArgs([
    'merge',
    '--repo=/tmp/repo',
    '--repo-root',
    '/tmp/root',
    '-s',
    'feat/a',
    '-t',
    'main',
    '--strategy',
    'no-ff',
    '--ai',
    'custom',
    '--ai-cmd',
    'echo hi',
    '--ai-prompt',
    'prefer feature',
    '--delete-source',
    'local-and-remote',
    '--pull-target',
    '--push',
    '-m',
    'custom msg',
    '--max-ai-retries',
    '3',
    '--no-abort-on-fail',
  ]);
  assert.equal(o.repo, '/tmp/repo');
  assert.equal(o.repoRootFallback, '/tmp/root');
  assert.equal(o.source, 'feat/a');
  assert.equal(o.target, 'main');
  assert.equal(o.strategy, 'no-ff');
  assert.equal(o.ai, 'custom');
  assert.equal(o.aiCmd, 'echo hi');
  assert.equal(o.aiPrompt, 'prefer feature');
  assert.equal(o.deleteSource, 'local-and-remote');
  assert.equal(o.pullTarget, true);
  assert.equal(o.push, true);
  assert.equal(o.message, 'custom msg');
  assert.equal(o.maxAiRetries, 3);
  assert.equal(o.abortOnFail, false);

  const t3Opt = parseArgs([
    '--ai',
    't3',
    '--ai-profile',
    'coding',
    '--ai-model',
    'antigravity_2/gemini-4-neon',
    '--ai-option',
    'effort=high',
  ]);
  assert.equal(t3Opt.ai, 't3');
  assert.equal(t3Opt.aiProfile, 'coding');
  assert.equal(t3Opt.aiModel, 'antigravity_2/gemini-4-neon');
  assert.deepEqual(t3Opt.aiOptions, ['effort=high']);

  const keep = parseArgs(['--keep-branch']);
  assert.equal(keep.deleteSource, 'keep');

  assert.throws(() => parseArgs(['--strategy', 'rebase']), /不支持的 --strategy/);
  assert.throws(() => parseArgs(['--ai', 'gpt']), /不支持的 --ai/);
  assert.throws(() => parseArgs(['--delete-source', 'remote']), /不支持的 --delete-source/);
  assert.throws(() => parseArgs(['--max-ai-retries', '9']), /0 到 5/);
  assert.throws(() => parseArgs(['--unknown-flag']), /不支持的参数/);
});

test('hasConflictMarkersInContent detects standard and diff3 markers and skips binary', () => {
  assert.equal(hasConflictMarkersInContent('hello\nworld\n'), false);
  assert.equal(
    hasConflictMarkersInContent('<<<<<<< HEAD\na\n=======\nb\n>>>>>>> feat/x\n'),
    true
  );
  assert.equal(
    hasConflictMarkersInContent(
      '<<<<<<< HEAD\na\n||||||| base\norig\n=======\nb\n>>>>>>> feat/x\n'
    ),
    true
  );
  const bin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a]);
  assert.equal(hasConflictMarkersInContent(bin), false);
});

test('resolveAiProvider delegates AI modes to agent-cli and validates custom/missing CLI', async () => {
  assert.equal(await resolveAiProvider('none', '', {}), 'none');
  assert.equal(await resolveAiProvider('custom', 'my-cmd', {}), 'custom');
  await assert.rejects(() => resolveAiProvider('custom', '', {}), /--ai-cmd/);

  const agentDeps = {
    checkBinary: async (bin) => bin === 'agent-cli',
  };
  assert.equal(await resolveAiProvider('auto', '', agentDeps), 'agent');
  assert.equal(await resolveAiProvider('agent', '', agentDeps), 'agent');
  assert.equal(await resolveAiProvider('t3', '', agentDeps), 't3');
  assert.equal(await resolveAiProvider('claude', '', agentDeps), 'claude');
  assert.equal(await resolveAiProvider('codex', '', agentDeps), 'codex');

  const missing = { checkBinary: async () => false };
  await assert.rejects(() => resolveAiProvider('auto', '', missing), /agent-cli/);
  await assert.rejects(() => resolveAiProvider('t3', '', missing), /agent-cli/);
});

test('parseAgentJsonOutput parses direct and trailing JSON output', () => {
  assert.deepEqual(parseAgentJsonOutput('{"threadId":"th_1","threadLink":"t3://th_1"}'), {
    threadId: 'th_1',
    threadLink: 't3://th_1',
  });
  assert.deepEqual(
    parseAgentJsonOutput('some log line\n{"threadId":"th_2","reply":"done"}\n'),
    { threadId: 'th_2', reply: 'done' }
  );
  assert.equal(parseAgentJsonOutput('plain text'), null);
});

test('buildConflictPrompt includes files, commits, custom prompt, and retry reason', () => {
  const prompt = buildConflictPrompt({
    mergeCwd: '/tmp/repo',
    sourceBranch: 'feat/pay',
    targetBranch: 'main',
    strategy: 'merge',
    conflictEntries: [{ file: 'src/pay.ts', status: 'UU' }],
    sourceCommits: 'abc1234 feat: pay',
    targetCommits: 'def5678 fix: tax',
    aiPrompt: '保留两边的逻辑',
    attempt: 2,
    retryReason: '仍残留冲突标记的文件: src/pay.ts',
  });
  assert.match(prompt, /feat\/pay/);
  assert.match(prompt, /\[UU\] src\/pay\.ts/);
  assert.match(prompt, /保留两边的逻辑/);
  assert.match(prompt, /第 2 次尝试/);
});

test('merges clean dev branch from linked worktree into main and removes worktree & branch', async () => {
  const tmp = makeTempDir();
  try {
    const repo = initGitRepo(tmp);
    const wt = path.join(tmp, 'wt-feat');
    gitSync(repo, ['worktree', 'add', '-b', 'feat/clean', wt, 'main']);
    fs.writeFileSync(path.join(wt, 'feature.txt'), 'hello feature\n', 'utf-8');
    // Ignored files in worktree should not block worktree cleanup
    fs.mkdirSync(path.join(wt, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
    gitSync(wt, ['add', 'feature.txt']);
    gitSync(wt, ['commit', '-m', 'feat: add feature']);

    const res = await runMerge(
      {
        repo: wt,
        deleteSource: 'local',
        strategy: 'merge',
        ai: 'none',
      },
      { execGit: execGitAsync, lockRoot: path.join(tmp, 'locks') }
    );

    assert.equal(res.ok, true);
    assert.equal(res.action, 'merged');
    assert.equal(res.sourceBranch, 'feat/clean');
    assert.equal(res.targetBranch, 'main');
    assert.equal(res.cwd, repo);
    assert.equal(res.hadConflicts, false);
    assert.equal(res.sourceWorktreeRemoved, true);
    assert.equal(res.sourceBranchDeleted, true);
    assert.equal(fs.existsSync(wt), false);
    assert.equal(fs.readFileSync(path.join(repo, 'feature.txt'), 'utf-8'), 'hello feature\n');

    const branches = gitSync(repo, ['branch', '--list', 'feat/clean']);
    assert.equal(branches, '');
  } finally {
    removeTempDir(tmp);
  }
});

test('merges dev branch in single repo (no worktree), switches to main, and deletes dev branch', async () => {
  const tmp = makeTempDir();
  try {
    const repo = initGitRepo(tmp);
    gitSync(repo, ['checkout', '-b', 'feat/single']);
    fs.writeFileSync(path.join(repo, 'single.txt'), 'single\n', 'utf-8');
    gitSync(repo, ['add', 'single.txt']);
    gitSync(repo, ['commit', '-m', 'feat: single']);

    const res = await runMerge(
      {
        repo,
        strategy: 'no-ff',
        deleteSource: 'local',
        ai: 'none',
      },
      { execGit: execGitAsync, lockRoot: path.join(tmp, 'locks') }
    );

    assert.equal(res.ok, true);
    assert.equal(res.sourceBranch, 'feat/single');
    assert.equal(res.targetBranch, 'main');
    assert.equal(res.sourceBranchDeleted, true);
    assert.equal(res.sourceWorktreeRemoved, false);
    assert.equal(gitSync(repo, ['branch', '--show-current']), 'main');
    assert.equal(gitSync(repo, ['branch', '--list', 'feat/single']), '');
    // no-ff creates a 2-parent merge commit
    const parents = gitSync(repo, ['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ');
    assert.equal(parents.length, 3);
  } finally {
    removeTempDir(tmp);
  }
});

test('resolves merge conflict via AI resolver, commits merge, and deletes dev branch & worktree', async () => {
  const tmp = makeTempDir();
  try {
    const repo = initGitRepo(tmp);
    const wt = path.join(tmp, 'wt-conflict');
    gitSync(repo, ['worktree', 'add', '-b', 'feat/conflict', wt, 'main']);

    // Edit same file on main and feat/conflict
    fs.writeFileSync(path.join(repo, 'app.txt'), 'line1-main\nline2\n', 'utf-8');
    gitSync(repo, ['add', 'app.txt']);
    gitSync(repo, ['commit', '-m', 'main change']);

    fs.writeFileSync(path.join(wt, 'app.txt'), 'line1-feat\nline2\n', 'utf-8');
    gitSync(wt, ['add', 'app.txt']);
    gitSync(wt, ['commit', '-m', 'feat change']);

    let capturedPrompt = '';
    const res = await runMerge(
      {
        repo: wt,
        ai: 'claude',
        deleteSource: 'local',
      },
      {
        execGit: execGitAsync,
        checkBinary: async () => true,
        lockRoot: path.join(tmp, 'locks'),
        runAiResolver: async ({ mergeCwd, prompt }) => {
          capturedPrompt = prompt;
          fs.writeFileSync(path.join(mergeCwd, 'app.txt'), 'line1-main+feat\nline2\n', 'utf-8');
          gitSync(mergeCwd, ['add', 'app.txt']);
          return { exitCode: 0, stdout: 'resolved', stderr: '' };
        },
      }
    );

    assert.equal(res.ok, true);
    assert.equal(res.hadConflicts, true);
    assert.deepEqual(res.conflictFiles, ['app.txt']);
    assert.equal(res.aiResolver, 'claude');
    assert.equal(res.aiAttempts, 1);
    assert.equal(res.sourceWorktreeRemoved, true);
    assert.equal(res.sourceBranchDeleted, true);
    assert.match(capturedPrompt, /app\.txt/);
    assert.equal(fs.readFileSync(path.join(repo, 'app.txt'), 'utf-8'), 'line1-main+feat\nline2\n');
    assert.equal(fs.existsSync(wt), false);
    assert.equal(gitSync(repo, ['branch', '--list', 'feat/conflict']), '');
  } finally {
    removeTempDir(tmp);
  }
});

test('auto-stages conflicted file edited by AI without git add and retries when markers remain', async () => {
  const tmp = makeTempDir();
  try {
    const repo = initGitRepo(tmp);
    const wt = path.join(tmp, 'wt-retry');
    gitSync(repo, ['worktree', 'add', '-b', 'feat/retry', wt, 'main']);

    fs.writeFileSync(path.join(repo, 'app.txt'), 'main-v\n', 'utf-8');
    gitSync(repo, ['add', 'app.txt']);
    gitSync(repo, ['commit', '-m', 'main-v']);

    fs.writeFileSync(path.join(wt, 'app.txt'), 'feat-v\n', 'utf-8');
    gitSync(wt, ['add', 'app.txt']);
    gitSync(wt, ['commit', '-m', 'feat-v']);

    let calls = 0;
    const res = await runMerge(
      {
        repo: wt,
        ai: 'codex',
        maxAiRetries: 1,
        deleteSource: 'local',
      },
      {
        execGit: execGitAsync,
        checkBinary: async () => true,
        lockRoot: path.join(tmp, 'locks'),
        runAiResolver: async ({ mergeCwd, attempt }) => {
          calls += 1;
          if (attempt === 1) {
            // Leave conflict markers on attempt 1
            return { exitCode: 0, stdout: 'partial', stderr: '' };
          }
          // Edit file cleanly WITHOUT running git add (tests auto-stage)
          fs.writeFileSync(path.join(mergeCwd, 'app.txt'), 'main-v + feat-v\n', 'utf-8');
          return { exitCode: 0, stdout: 'done', stderr: '' };
        },
      }
    );

    assert.equal(calls, 2);
    assert.equal(res.ok, true);
    assert.equal(res.aiAttempts, 2);
    assert.equal(res.aiResolver, 'codex');
    assert.equal(res.sourceBranchDeleted, true);
    assert.equal(fs.readFileSync(path.join(repo, 'app.txt'), 'utf-8'), 'main-v + feat-v\n');
  } finally {
    removeTempDir(tmp);
  }
});

test('aborts merge cleanly when --ai none encounters a conflict and keeps source branch', async () => {
  const tmp = makeTempDir();
  try {
    const repo = initGitRepo(tmp);
    const wt = path.join(tmp, 'wt-none');
    gitSync(repo, ['worktree', 'add', '-b', 'feat/none', wt, 'main']);

    fs.writeFileSync(path.join(repo, 'app.txt'), 'main-only\n', 'utf-8');
    gitSync(repo, ['add', 'app.txt']);
    gitSync(repo, ['commit', '-m', 'main-only']);

    fs.writeFileSync(path.join(wt, 'app.txt'), 'feat-only\n', 'utf-8');
    gitSync(wt, ['add', 'app.txt']);
    gitSync(wt, ['commit', '-m', 'feat-only']);

    await assert.rejects(
      () =>
        runMerge(
          { repo: wt, ai: 'none', deleteSource: 'local' },
          { execGit: execGitAsync, lockRoot: path.join(tmp, 'locks') }
        ),
      /已禁用 AI 自动解决/
    );

    // Main repo must be clean and source branch must still exist
    assert.equal(gitSync(repo, ['status', '--porcelain']), '');
    assert.match(gitSync(repo, ['branch', '--list', 'feat/none']), /feat\/none/);
    assert.equal(fs.existsSync(wt), true);
  } finally {
    removeTempDir(tmp);
  }
});

test('supports squash merge with conflict resolution and keep/delete branch modes', async () => {
  const tmp = makeTempDir();
  try {
    const repo = initGitRepo(tmp);
    const wt = path.join(tmp, 'wt-squash');
    gitSync(repo, ['worktree', 'add', '-b', 'feat/squash', wt, 'main']);

    fs.writeFileSync(path.join(repo, 'app.txt'), 'main-sq\n', 'utf-8');
    gitSync(repo, ['add', 'app.txt']);
    gitSync(repo, ['commit', '-m', 'main-sq']);

    fs.writeFileSync(path.join(wt, 'app.txt'), 'feat-sq\n', 'utf-8');
    gitSync(wt, ['add', 'app.txt']);
    gitSync(wt, ['commit', '-m', 'feat-sq-1']);
    fs.writeFileSync(path.join(wt, 'extra.txt'), 'extra\n', 'utf-8');
    gitSync(wt, ['add', 'extra.txt']);
    gitSync(wt, ['commit', '-m', 'feat-sq-2']);

    const res = await runMerge(
      {
        repo: wt,
        strategy: 'squash',
        ai: 'claude',
        deleteSource: 'local',
        message: 'squash feat/squash into main',
      },
      {
        execGit: execGitAsync,
        checkBinary: async () => true,
        lockRoot: path.join(tmp, 'locks'),
        runAiResolver: async ({ mergeCwd }) => {
          fs.writeFileSync(path.join(mergeCwd, 'app.txt'), 'main-sq + feat-sq\n', 'utf-8');
          gitSync(mergeCwd, ['add', 'app.txt']);
          return { exitCode: 0, stdout: 'ok', stderr: '' };
        },
      }
    );

    assert.equal(res.ok, true);
    assert.equal(res.strategy, 'squash');
    assert.equal(res.hadConflicts, true);
    assert.equal(res.sourceBranchDeleted, true);
    assert.equal(gitSync(repo, ['log', '-1', '--pretty=%s']), 'squash feat/squash into main');
    // Squash commit has only 1 parent
    const parents = gitSync(repo, ['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ');
    assert.equal(parents.length, 2);
    assert.equal(gitSync(repo, ['branch', '--list', 'feat/squash']), '');
  } finally {
    removeTempDir(tmp);
  }
});

test('deletes source branch safely even when repoRoot is checked out on another unrelated branch', async () => {
  const tmp = makeTempDir();
  try {
    const repo = initGitRepo(tmp);
    const wt = path.join(tmp, 'wt-dev');
    gitSync(repo, ['worktree', 'add', '-b', 'feat/dev', wt, 'main']);
    fs.writeFileSync(path.join(wt, 'dev.txt'), 'dev\n', 'utf-8');
    gitSync(wt, ['add', 'dev.txt']);
    gitSync(wt, ['commit', '-m', 'feat: dev']);

    // Switch main repo to a completely different branch so main is not checked out anywhere
    gitSync(repo, ['checkout', '-b', 'feat/other']);

    const res = await runMerge(
      {
        repo: wt,
        target: 'main',
        deleteSource: 'local',
        ai: 'none',
      },
      { execGit: execGitAsync, lockRoot: path.join(tmp, 'locks') }
    );

    assert.equal(res.ok, true);
    assert.equal(res.sourceBranch, 'feat/dev');
    assert.equal(res.targetBranch, 'main');
    assert.equal(res.sourceWorktreeRemoved, true);
    assert.equal(res.sourceBranchDeleted, true);
    // Main repo stayed on feat/other untouched
    assert.equal(gitSync(repo, ['branch', '--show-current']), 'feat/other');
    // main has dev.txt
    assert.equal(gitSync(repo, ['show', 'main:dev.txt']), 'dev');
    assert.equal(gitSync(repo, ['branch', '--list', 'feat/dev']), '');
  } finally {
    removeTempDir(tmp);
  }
});

test('supports pullTarget, push, and deleting remote source branch against origin', async () => {
  const tmp = makeTempDir();
  try {
    const originDir = path.join(tmp, 'origin.git');
    fs.mkdirSync(originDir, { recursive: true });
    gitSync(originDir, ['init', '--bare', '-b', 'main']);

    const repo = initGitRepo(tmp);
    gitSync(repo, ['remote', 'add', 'origin', originDir]);
    gitSync(repo, ['push', '-u', 'origin', 'main']);

    const wt = path.join(tmp, 'wt-remote');
    gitSync(repo, ['worktree', 'add', '-b', 'feat/remote', wt, 'main']);
    fs.writeFileSync(path.join(wt, 'remote.txt'), 'remote\n', 'utf-8');
    gitSync(wt, ['add', 'remote.txt']);
    gitSync(wt, ['commit', '-m', 'feat: remote']);
    gitSync(wt, ['push', '-u', 'origin', 'feat/remote']);

    const res = await runMerge(
      {
        repo: wt,
        pullTarget: true,
        push: true,
        deleteSource: 'local-and-remote',
        ai: 'none',
      },
      { execGit: execGitAsync, lockRoot: path.join(tmp, 'locks') }
    );

    assert.equal(res.ok, true);
    assert.equal(res.pushed, true);
    assert.equal(res.sourceBranchDeleted, true);
    assert.equal(res.remoteBranchDeleted, true);

    const remoteHeads = gitSync(originDir, ['branch']);
    assert.match(remoteHeads, /main/);
    assert.doesNotMatch(remoteHeads, /feat\/remote/);
  } finally {
    removeTempDir(tmp);
  }
});

test('refuses to merge if source worktree has uncommitted changes', async () => {
  const tmp = makeTempDir();
  try {
    const repo = initGitRepo(tmp);
    const wt = path.join(tmp, 'wt-dirty');
    gitSync(repo, ['worktree', 'add', '-b', 'feat/dirty', wt, 'main']);
    fs.writeFileSync(path.join(wt, 'uncommitted.txt'), 'wip\n', 'utf-8');

    await assert.rejects(
      () =>
        runMerge(
          { repo: wt, deleteSource: 'local', ai: 'none' },
          { execGit: execGitAsync, lockRoot: path.join(tmp, 'locks') }
        ),
      /存在未提交改动/
    );
  } finally {
    removeTempDir(tmp);
  }
});

test('end-to-end CLI binary resolves conflict with --ai custom and outputs clean JSON on stdout', async () => {
  const tmp = makeTempDir();
  try {
    const repo = initGitRepo(tmp);
    const wt = path.join(tmp, 'wt-cli');
    gitSync(repo, ['worktree', 'add', '-b', 'feat/cli', wt, 'main']);

    fs.writeFileSync(path.join(repo, 'app.txt'), 'from-main\n', 'utf-8');
    gitSync(repo, ['add', 'app.txt']);
    gitSync(repo, ['commit', '-m', 'main edit']);

    fs.writeFileSync(path.join(wt, 'app.txt'), 'from-cli\n', 'utf-8');
    gitSync(wt, ['add', 'app.txt']);
    gitSync(wt, ['commit', '-m', 'cli edit']);

    const resolverScript = path.join(tmp, 'resolve.mjs');
    fs.writeFileSync(
      resolverScript,
      `import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
if (!process.env.GIT_MERGE_SOURCE_BRANCH || !process.env.GIT_MERGE_CONFLICT_FILES) {
  process.exit(1);
}
fs.writeFileSync(path.join(process.cwd(), 'app.txt'), 'resolved-by-custom-cli\\n', 'utf-8');
execFileSync('git', ['add', 'app.txt']);
console.log('custom ai log should not pollute stdout JSON');
`,
      'utf-8'
    );

    const cliRes = await execCmdAsync(
      process.execPath,
      [
        BIN_PATH,
        'merge',
        '--repo',
        wt,
        '--ai',
        'custom',
        '--ai-cmd',
        `node ${resolverScript}`,
        '--delete-source',
        'local',
      ],
      { cwd: wt, env: CLEAN_GIT_ENV }
    );

    assert.equal(cliRes.exitCode, 0);
    // stdout must be pure JSON parseable by tmind's {{output.json.*}}
    const parsed = JSON.parse(cliRes.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.hadConflicts, true);
    assert.equal(parsed.aiResolver, 'custom');
    assert.equal(parsed.sourceBranch, 'feat/cli');
    assert.equal(parsed.targetBranch, 'main');
    assert.equal(parsed.sourceBranchDeleted, true);
    assert.equal(parsed.sourceWorktreeRemoved, true);
    assert.equal(parsed.cwd, repo);
    assert.equal(
      fs.readFileSync(path.join(repo, 'app.txt'), 'utf-8'),
      'resolved-by-custom-cli\n'
    );
    assert.equal(fs.existsSync(wt), false);
    // AI stdout was redirected to stderr so stdout stays pure JSON
    assert.match(cliRes.stderr, /custom ai log should not pollute stdout JSON/);
  } finally {
    removeTempDir(tmp);
  }
});

test('handles already-merged branch and supports --delete-source keep', async () => {
  const tmp = makeTempDir();
  try {
    const repo = initGitRepo(tmp);
    const wt = path.join(tmp, 'wt-keep');
    gitSync(repo, ['worktree', 'add', '-b', 'feat/keep', wt, 'main']);
    fs.writeFileSync(path.join(wt, 'keep.txt'), 'keep\n', 'utf-8');
    gitSync(wt, ['add', 'keep.txt']);
    gitSync(wt, ['commit', '-m', 'feat: keep']);

    // First run with deleteSource: 'keep'
    const res1 = await runMerge(
      { repo: wt, deleteSource: 'keep', ai: 'none' },
      { execGit: execGitAsync, lockRoot: path.join(tmp, 'locks') }
    );
    assert.equal(res1.ok, true);
    assert.equal(res1.action, 'merged');
    assert.equal(res1.sourceBranchDeleted, false);
    assert.equal(res1.sourceWorktreeRemoved, false);
    assert.equal(fs.existsSync(wt), true);
    assert.match(gitSync(repo, ['branch', '--list', 'feat/keep']), /feat\/keep/);

    // Second run on already-merged branch with deleteSource: 'local' cleans up branch & worktree
    const res2 = await runMerge(
      { repo: wt, deleteSource: 'local', ai: 'none' },
      { execGit: execGitAsync, lockRoot: path.join(tmp, 'locks') }
    );
    assert.equal(res2.ok, true);
    assert.equal(res2.action, 'already-merged');
    assert.equal(res2.sourceBranchDeleted, true);
    assert.equal(res2.sourceWorktreeRemoved, true);
    assert.equal(fs.existsSync(wt), false);
    assert.equal(gitSync(repo, ['branch', '--list', 'feat/keep']), '');
  } finally {
    removeTempDir(tmp);
  }
});

test('resolves merge conflict via agent-cli with profile/model and exposes thread link', async () => {
  const tmp = makeTempDir();
  try {
    const repo = initGitRepo(tmp);
    const wt = path.join(tmp, 'wt-t3');
    gitSync(repo, ['worktree', 'add', '-b', 'feat/t3', wt, 'main']);

    fs.writeFileSync(path.join(repo, 'app.txt'), 'main-version\n', 'utf-8');
    gitSync(repo, ['add', 'app.txt']);
    gitSync(repo, ['commit', '-m', 'main edit']);

    fs.writeFileSync(path.join(wt, 'app.txt'), 'feat-version\n', 'utf-8');
    gitSync(wt, ['add', 'app.txt']);
    gitSync(wt, ['commit', '-m', 'feat edit']);

    const agentCalls = [];
    const logs = [];
    const res = await runMerge(
      {
        repo: wt,
        ai: 'agent',
        aiProfile: 'coding',
        aiModel: 'antigravity_2/gemini-4-neon',
        deleteSource: 'local',
      },
      {
        execGit: execGitAsync,
        checkBinary: async (bin) => bin === 'agent-cli',
        execCmd: async (bin, args, options) => {
          agentCalls.push({ bin, args, cwd: options.cwd, input: options.input });
          if (bin === 'agent-cli' && args[0] === 'run') {
            fs.writeFileSync(path.join(options.cwd, 'app.txt'), 'merged-by-t3\n', 'utf-8');
            gitSync(options.cwd, ['add', 'app.txt']);
            return {
              stdout: JSON.stringify({
                ok: true,
                exitCode: 0,
                backend: 't3',
                profile: 'coding',
                model: 'gemini-4-neon',
                threadId: 'th_merge_1',
                threadLink: 't3://thread/th_merge_1',
                reply: 'Resolved app.txt conflict',
              }),
              stderr: '',
              exitCode: 0,
            };
          }
          throw new Error(`Unexpected command: ${bin} ${args.join(' ')}`);
        },
        log: (line) => logs.push(line),
        lockRoot: path.join(tmp, 'locks'),
      }
    );

    assert.equal(res.ok, true);
    assert.equal(res.hadConflicts, true);
    assert.equal(res.aiResolver, 't3');
    assert.equal(res.aiThreadLink, 't3://thread/th_merge_1');
    assert.equal(res.aiProfile, 'coding');
    assert.equal(res.aiModel, 'gemini-4-neon');
    assert.equal(res.sourceBranchDeleted, true);
    assert.equal(res.sourceWorktreeRemoved, true);
    assert.equal(fs.readFileSync(path.join(repo, 'app.txt'), 'utf-8'), 'merged-by-t3\n');

    assert.equal(agentCalls.length, 1);
    assert.equal(agentCalls[0].bin, 'agent-cli');
    assert.ok(agentCalls[0].args.includes('--caller'));
    assert.ok(agentCalls[0].args.includes('git-merge'));
    assert.ok(agentCalls[0].args.includes('--mode'));
    assert.ok(agentCalls[0].args.includes('edit'));
    assert.ok(agentCalls[0].args.includes('--profile'));
    assert.ok(agentCalls[0].args.includes('coding'));
    assert.ok(agentCalls[0].args.includes('--model'));
    assert.ok(agentCalls[0].args.includes('antigravity_2/gemini-4-neon'));
    assert.ok(agentCalls[0].args.includes('--json'));
    assert.match(agentCalls[0].input, /feat\/t3/);
    assert.match(agentCalls[0].input, /不要向用户提问或等待确认/);
    assert.ok(logs.some((l) => l.includes('t3://thread/th_merge_1')));
  } finally {
    removeTempDir(tmp);
  }
});
