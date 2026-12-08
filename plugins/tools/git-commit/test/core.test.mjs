import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildCommitPrompt,
  detectLanguage,
  extractT3ReplyText,
  generateHeuristicCommitMessage,
  parseArgs,
  parseT3JsonOutput,
  resolveAiProviderCandidates,
  runCommit,
  sanitizeCommitMessage,
} from '../src/core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, '../bin/git-commit-cli.mjs');

function makeTempDir(prefix = 'git-commit-test-') {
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
  gitSync(repoDir, ['add', '.']);
  gitSync(repoDir, ['commit', '-m', 'chore: init repo']);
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
  assert.equal(d.subcommand, 'commit');
  assert.equal(d.stage, 'all');
  assert.equal(d.ai, 'auto');
  assert.equal(d.style, 'conventional');
  assert.equal(d.lang, 'auto');
  assert.equal(d.ifClean, 'skip');
  assert.equal(d.noVerify, false);
  assert.equal(d.dryRun, false);

  const o = parseArgs([
    'commit',
    '--repo=/tmp/repo',
    '--stage',
    'tracked',
    '-m',
    'feat: hello',
    '--ai',
    'custom',
    '--ai-cmd',
    'echo feat: custom',
    '--ai-prompt',
    'mention JIRA-123',
    '--style',
    'detailed',
    '--lang',
    'en',
    '--if-clean',
    'fail',
    '--no-verify',
    '--dry-run',
  ]);
  assert.equal(o.repo, '/tmp/repo');
  assert.equal(o.stage, 'tracked');
  assert.equal(o.message, 'feat: hello');
  assert.equal(o.ai, 'custom');
  assert.equal(o.aiCmd, 'echo feat: custom');
  assert.equal(o.aiPrompt, 'mention JIRA-123');
  assert.equal(o.style, 'detailed');
  assert.equal(o.lang, 'en');
  assert.equal(o.ifClean, 'fail');
  assert.equal(o.noVerify, true);
  assert.equal(o.dryRun, true);

  const t3Opt = parseArgs(['--ai', 't3']);
  assert.equal(t3Opt.ai, 't3');

  assert.throws(() => parseArgs(['--stage', 'weird']), /--stage/);
  assert.throws(() => parseArgs(['--ai', 'gpt99']), /--ai/);
  assert.throws(() => parseArgs(['--style', 'poem']), /--style/);
  assert.throws(() => parseArgs(['--lang', 'jp']), /--lang/);
  assert.throws(() => parseArgs(['--if-clean', 'ignore']), /--if-clean/);
  assert.throws(() => parseArgs(['--unknown']), /不支持的参数/);
});

test('sanitizeCommitMessage strips fences, preambles, quotes, and respects style', () => {
  assert.equal(
    sanitizeCommitMessage('```text\nfeat(auth): 添加登录重试\n```', 'conventional'),
    'feat(auth): 添加登录重试'
  );
  assert.equal(
    sanitizeCommitMessage('Here is the commit message:\n\n"fix(api): handle empty payload"\nExtra note', 'conventional'),
    'fix(api): handle empty payload'
  );
  assert.equal(
    sanitizeCommitMessage('<commit_message>\nfeat(ui): 优化按钮间距\n\n- 调整边距\n- 补充测试\n</commit_message>', 'detailed'),
    'feat(ui): 优化按钮间距\n\n- 调整边距\n- 补充测试'
  );
  assert.equal(sanitizeCommitMessage('   \n  ', 'conventional'), '');
});

test('detectLanguage matches recent commits in auto mode', () => {
  assert.equal(detectLanguage('zh', ['feat: english commit']), 'zh');
  assert.equal(detectLanguage('en', ['feat: 中文提交']), 'en');
  assert.equal(detectLanguage('auto', ['feat: 新增登录', 'fix: 修复缓存']), 'zh');
  assert.equal(detectLanguage('auto', ['feat: add login', 'fix: cache bug']), 'en');
  assert.equal(detectLanguage('auto', []), 'zh');
});

test('generateHeuristicCommitMessage infers type, scope, language, and detailed bullets', () => {
  const msg1 = generateHeuristicCommitMessage({
    files: [{ status: 'A', path: 'plugins/tools/git-commit/src/core.mjs' }],
    branch: 'feat/git-commit',
    style: 'conventional',
    lang: 'zh',
  });
  assert.equal(msg1, 'feat(git-commit): 新增 core.mjs');

  const msg2 = generateHeuristicCommitMessage({
    files: [
      { status: 'M', path: 'docs/guide.md' },
      { status: 'M', path: 'README.md' },
    ],
    branch: 'main',
    style: 'detailed',
    lang: 'en',
  });
  assert.match(msg2, /^docs: update guide\.md, README\.md \(2 files\)\n\n- Update docs\/guide\.md\n- Update README\.md$/);
});

test('resolveAiProviderCandidates resolves auto priority (t3 first) and validates explicit providers', async () => {
  const autoAll = await resolveAiProviderCandidates('auto', '', {
    checkBinary: async () => true,
  });
  assert.deepEqual(autoAll, ['t3', 'claude', 'codex', 'heuristic']);

  const autoNone = await resolveAiProviderCandidates('auto', '', {
    checkBinary: async () => false,
  });
  assert.deepEqual(autoNone, ['heuristic']);

  const explicitT3 = await resolveAiProviderCandidates('t3', '', {
    checkBinary: async (bin) => bin === 't3',
  });
  assert.deepEqual(explicitT3, ['t3']);

  await assert.rejects(
    () => resolveAiProviderCandidates('t3', '', { checkBinary: async () => false }),
    /未检测到 AI CLI "t3"/
  );
  await assert.rejects(
    () => resolveAiProviderCandidates('claude', '', { checkBinary: async () => false }),
    /未检测到 AI CLI/
  );
  await assert.rejects(
    () => resolveAiProviderCandidates('custom', '', {}),
    /--ai-cmd/
  );
});

test('parseT3JsonOutput and extractT3ReplyText parse T3 JSON output reliably', () => {
  const parsed = parseT3JsonOutput(
    'some banner line\n{"threadId":"th_123","link":"t3://thread/th_123","reply":"feat(core): 支持 T3 自动提交"}'
  );
  assert.equal(parsed?.threadId, 'th_123');
  assert.equal(extractT3ReplyText(parsed), 'feat(core): 支持 T3 自动提交');

  assert.equal(
    extractT3ReplyText({
      messages: [
        { role: 'user', text: 'hi' },
        { role: 'assistant', text: 'fix(ui): 修复弹窗滚动' },
      ],
    }),
    'fix(ui): 修复弹窗滚动'
  );
});

test('runCommit invokes T3 Code CLI natively and exposes aiThreadLink / aiThreadId', async () => {
  const tmp = makeTempDir();
  try {
    const repoDir = initGitRepo(tmp);
    fs.writeFileSync(path.join(repoDir, 't3-feature.ts'), 'export const ok = true;\n', 'utf-8');

    const calls = [];
    const res = await runCommit(parseArgs(['--repo', repoDir, '--ai', 't3', '--lang', 'zh']), {
      execGit: execGitAsync,
      execShell: execShellAsync,
      checkBinary: async (bin) => bin === 't3',
      execCmd: async (bin, args, options) => {
        calls.push({ bin, args, input: options?.input });
        if (bin === 't3' && args[0] === 'project') {
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (bin === 't3' && args[0] === 'thread') {
          assert.ok(args.includes('start'));
          assert.ok(args.includes('--wait'));
          assert.ok(args.includes('--json'));
          assert.match(options?.input || '', /严禁修改任何文件/);
          assert.match(options?.input || '', /t3-feature\.ts/);
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              threadId: 'th_commit_01',
              link: 't3://thread/th_commit_01',
              reply: '```text\nfeat(git-commit): 新增 t3-feature 导出\n```',
            }),
            stderr: '',
          };
        }
        return execCmdAsync(bin, args, options);
      },
    });

    assert.equal(calls.length, 2);
    assert.equal(calls[0].bin, 't3');
    assert.deepEqual(calls[0].args, ['project', 'add', fs.realpathSync(repoDir)]);
    assert.equal(res.exitCode, 0);
    assert.equal(res.result.committed, true);
    assert.equal(res.result.messageSource, 't3');
    assert.equal(res.result.subject, 'feat(git-commit): 新增 t3-feature 导出');
    assert.equal(res.result.aiThreadLink, 't3://thread/th_commit_01');
    assert.equal(res.result.aiThreadId, 'th_commit_01');
    assert.equal(gitSync(repoDir, ['log', '-1', '--pretty=%B']), 'feat(git-commit): 新增 t3-feature 导出');
  } finally {
    removeTempDir(tmp);
  }
});

test('runCommit skips cleanly when working tree is clean (default) and fails with --if-clean fail', async () => {
  const tmp = makeTempDir();
  try {
    const repoDir = initGitRepo(tmp);

    const skipped = await runCommit(parseArgs(['--repo', repoDir, '--ai', 'heuristic']), {
      execGit: execGitAsync,
      execCmd: execCmdAsync,
      execShell: execShellAsync,
    });
    assert.equal(skipped.exitCode, 0);
    assert.equal(skipped.result.ok, true);
    assert.equal(skipped.result.committed, false);
    assert.equal(skipped.result.skipped, true);
    assert.equal(skipped.result.reason, 'nothing-to-commit');
    assert.equal(skipped.result.branch, 'main');

    await assert.rejects(
      () =>
        runCommit(parseArgs(['--repo', repoDir, '--if-clean', 'fail']), {
          execGit: execGitAsync,
          execCmd: execCmdAsync,
          execShell: execShellAsync,
        }),
      /没有可提交的变更/
    );
  } finally {
    removeTempDir(tmp);
  }
});

test('runCommit stages changes, invokes AI generator, and creates commit', async () => {
  const tmp = makeTempDir();
  try {
    const repoDir = initGitRepo(tmp);
    fs.writeFileSync(path.join(repoDir, 'feature.js'), 'export const answer = 42;\n', 'utf-8');

    let capturedPrompt = '';
    const res = await runCommit(
      parseArgs(['--repo', repoDir, '--ai', 'claude', '--lang', 'zh', '--ai-prompt', '关联需求 #42']),
      {
        execGit: execGitAsync,
        execCmd: execCmdAsync,
        execShell: execShellAsync,
        checkBinary: async (bin) => bin === 'claude',
        runAiGenerator: async ({ provider, prompt }) => {
          assert.equal(provider, 'claude');
          capturedPrompt = prompt;
          return {
            exitCode: 0,
            stdout: '```\nfeat: 新增 answer 常量导出 (#42)\n```',
            stderr: '',
          };
        },
      }
    );

    assert.match(capturedPrompt, /关联需求 #42/);
    assert.match(capturedPrompt, /feature\.js/);
    assert.equal(res.exitCode, 0);
    assert.equal(res.result.committed, true);
    assert.equal(res.result.messageSource, 'claude');
    assert.equal(res.result.subject, 'feat: 新增 answer 常量导出 (#42)');
    assert.deepEqual(res.result.files, ['feature.js']);

    const lastMsg = gitSync(repoDir, ['log', '-1', '--pretty=%B']);
    assert.equal(lastMsg, 'feat: 新增 answer 常量导出 (#42)');
    assert.equal(gitSync(repoDir, ['status', '--porcelain']), '');
  } finally {
    removeTempDir(tmp);
  }
});

test('runCommit in auto mode falls back to heuristic when AI fails', async () => {
  const tmp = makeTempDir();
  try {
    const repoDir = initGitRepo(tmp);
    fs.writeFileSync(path.join(repoDir, 'app.txt'), 'line1\nline2\nline3\n', 'utf-8');

    const res = await runCommit(parseArgs(['--repo', repoDir, '--ai', 'auto', '--lang', 'en']), {
      execGit: execGitAsync,
      execCmd: execCmdAsync,
      execShell: execShellAsync,
      checkBinary: async (bin) => bin === 'claude',
      runAiGenerator: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'rate limited',
      }),
    });

    assert.equal(res.result.committed, true);
    assert.equal(res.result.messageSource, 'heuristic-fallback');
    assert.equal(res.result.subject, 'chore: update app.txt');
  } finally {
    removeTempDir(tmp);
  }
});

test('runCommit supports --stage tracked and --stage staged', async () => {
  const tmp = makeTempDir();
  try {
    const repoDir = initGitRepo(tmp);
    fs.writeFileSync(path.join(repoDir, 'app.txt'), 'modified\n', 'utf-8');
    fs.writeFileSync(path.join(repoDir, 'untracked.txt'), 'new file\n', 'utf-8');

    const trackedRes = await runCommit(
      parseArgs(['--repo', repoDir, '--stage', 'tracked', '-m', 'chore: update tracked']),
      {
        execGit: execGitAsync,
        execCmd: execCmdAsync,
        execShell: execShellAsync,
      }
    );
    assert.equal(trackedRes.result.committed, true);
    assert.deepEqual(trackedRes.result.files, ['app.txt']);
    assert.match(gitSync(repoDir, ['status', '--porcelain']), /\?\? untracked\.txt/);

    const stagedSkipped = await runCommit(
      parseArgs(['--repo', repoDir, '--stage', 'staged', '--ai', 'heuristic']),
      {
        execGit: execGitAsync,
        execCmd: execCmdAsync,
        execShell: execShellAsync,
      }
    );
    assert.equal(stagedSkipped.result.skipped, true);
  } finally {
    removeTempDir(tmp);
  }
});

test('runCommit --dry-run previews without mutating index or creating commits', async () => {
  const tmp = makeTempDir();
  try {
    const repoDir = initGitRepo(tmp);
    const beforeHead = gitSync(repoDir, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(repoDir, 'draft.txt'), 'draft\n', 'utf-8');

    const res = await runCommit(
      parseArgs(['--repo', repoDir, '--dry-run', '--ai', 'heuristic', '--lang', 'zh']),
      {
        execGit: execGitAsync,
        execCmd: execCmdAsync,
        execShell: execShellAsync,
      }
    );

    assert.equal(res.result.dryRun, true);
    assert.equal(res.result.committed, false);
    assert.equal(res.result.filesChanged, 1);
    assert.equal(gitSync(repoDir, ['rev-parse', 'HEAD']), beforeHead);
    assert.match(gitSync(repoDir, ['status', '--porcelain']), /\?\? draft\.txt/);
  } finally {
    removeTempDir(tmp);
  }
});

test('runCommit supports worktrees and exposes worktree cwd + main repoRoot', async () => {
  const tmp = makeTempDir();
  try {
    const repoDir = initGitRepo(tmp);
    const wtDir = path.join(tmp, 'wt-feat');
    gitSync(repoDir, ['worktree', 'add', '-b', 'feat/demo', wtDir]);
    fs.writeFileSync(path.join(wtDir, 'work.txt'), 'worktree change\n', 'utf-8');

    const res = await runCommit(
      parseArgs(['--repo', wtDir, '--ai', 'custom', '--ai-cmd', 'echo "feat(wt): $GIT_COMMIT_BRANCH change"']),
      {
        execGit: execGitAsync,
        execCmd: execCmdAsync,
        execShell: execShellAsync,
      }
    );

    assert.equal(res.result.committed, true);
    assert.equal(res.result.cwd, fs.realpathSync(wtDir));
    assert.equal(res.result.repoRoot, fs.realpathSync(repoDir));
    assert.equal(res.result.branch, 'feat/demo');
    assert.equal(res.result.messageSource, 'custom');
    assert.equal(res.result.subject, 'feat(wt): feat/demo change');
  } finally {
    removeTempDir(tmp);
  }
});

test('runCommit rejects committing when unresolved merge conflicts exist', async () => {
  const tmp = makeTempDir();
  try {
    const repoDir = initGitRepo(tmp);
    gitSync(repoDir, ['checkout', '-b', 'feat/conflict']);
    fs.writeFileSync(path.join(repoDir, 'app.txt'), 'branch-change\n', 'utf-8');
    gitSync(repoDir, ['commit', '-am', 'feat: branch change']);

    gitSync(repoDir, ['checkout', 'main']);
    fs.writeFileSync(path.join(repoDir, 'app.txt'), 'main-change\n', 'utf-8');
    gitSync(repoDir, ['commit', '-am', 'feat: main change']);

    try {
      gitSync(repoDir, ['merge', 'feat/conflict']);
    } catch {
      // expected conflict
    }

    await assert.rejects(
      () =>
        runCommit(parseArgs(['--repo', repoDir, '-m', 'should fail']), {
          execGit: execGitAsync,
          execCmd: execCmdAsync,
          execShell: execShellAsync,
        }),
      /未解决的合并冲突/
    );
  } finally {
    removeTempDir(tmp);
  }
});

test('CLI binary runs end-to-end and outputs valid JSON', async () => {
  const tmp = makeTempDir();
  try {
    const repoDir = initGitRepo(tmp);
    fs.writeFileSync(path.join(repoDir, 'hello.md'), '# Hello\n', 'utf-8');

    const res = await execCmdAsync(process.execPath, [
      BIN_PATH,
      'commit',
      '--repo',
      repoDir,
      '--ai',
      'heuristic',
      '--lang',
      'zh',
    ]);

    assert.equal(res.exitCode, 0);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.committed, true);
    assert.equal(parsed.subject, 'docs: 新增 hello.md');
    assert.equal(parsed.filesChanged, 1);

    // buildCommitPrompt sanity check
    const prompt = buildCommitPrompt({
      branch: 'feat/x',
      lang: 'zh',
      style: 'conventional',
      recentCommits: ['feat: a'],
      nameStatus: 'A\thello.md',
      diffStat: ' hello.md | 1 +',
      diffExcerpt: '+# Hello',
    });
    assert.match(prompt, /Conventional Commits/);
  } finally {
    removeTempDir(tmp);
  }
});
