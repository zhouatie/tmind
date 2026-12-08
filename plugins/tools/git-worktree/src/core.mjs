import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const EXIT_CODES = {
  OK: 0,
  ERROR: 1,
  INVALID_INPUT: 2,
};

const LOCK_STALE_MS = 60_000;
const LOCK_TIMEOUT_MS = 30_000;

export function formatHelp() {
  return `git-worktree-cli — 独立 Git Worktree 管理 CLI（幂等创建/复用/列表/删除，支持并发安全）

用法:
  git-worktree-cli ensure --branch <分支名> [options]
  git-worktree-cli list [--repo <仓库目录>]
  git-worktree-cli remove (--branch <分支名> | --path <worktree目录>) [options]

ensure 选项:
  --branch, -b <name>        必填：目标分支名（已存在则复用，不存在则新建）
  --base, --base-branch <ref> 可选：新建分支的基准引用（留空默认当前 HEAD）
  --repo, --cwd <dir>        可选：Git 仓库目录或其任意子目录/worktree（默认当前目录）
  --path, --dir <dir>        可选：Worktree 目标目录（默认 <仓库父目录>/<仓库名>-worktrees/<分支>）
  --copy-files <csv>         可选：从主仓库复制的忽略文件相对路径，逗号分隔（如 .env,.env.local）
  --fetch                    可选：创建前先执行 git fetch --prune origin

list 选项:
  --repo, --cwd <dir>        可选：Git 仓库目录（默认当前目录）

remove 选项:
  --repo, --cwd <dir>        可选：Git 仓库目录（默认当前目录）
  --branch, -b <name>        按分支名定位要删除的 worktree
  --path, --dir <dir>        按目录路径定位要删除的 worktree
  --force, -f                强制删除（存在未提交改动时）
  --delete-branch            删除 worktree 后同时删除本地分支
`;
}

export function splitCsv(raw) {
  if (!raw || typeof raw !== 'string') return [];
  return raw
    .split(/[\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function expandHome(rawPath, homeDir = os.homedir()) {
  if (!rawPath || typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

export function safeRealpath(targetPath, fsImpl = fs) {
  const abs = path.resolve(targetPath);
  try {
    return fsImpl.realpathSync(abs);
  } catch {
    const trailing = [];
    let cursor = abs;
    while (true) {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return abs;
      }
      trailing.unshift(path.basename(cursor));
      cursor = parent;
      try {
        const realParent = fsImpl.realpathSync(cursor);
        return path.join(realParent, ...trailing);
      } catch {
        // continue walking upward
      }
    }
  }
}

export function sanitizeBranchSlug(branch) {
  const cleaned = String(branch || '')
    .trim()
    .replace(/[\\/:\s]+/g, '-')
    .replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '');
  return cleaned || 'worktree';
}

export function shortHash(input) {
  return crypto.createHash('sha256').update(String(input)).digest('hex').slice(0, 6);
}

export function parseArgs(argv) {
  const args = [...argv];
  let subcommand = 'ensure';

  if (args.length > 0 && !args[0].startsWith('-')) {
    const first = args[0].toLowerCase();
    if (first === 'ensure' || first === 'create' || first === 'add') {
      subcommand = 'ensure';
      args.shift();
    } else if (first === 'list' || first === 'ls') {
      subcommand = 'list';
      args.shift();
    } else if (first === 'remove' || first === 'rm') {
      subcommand = 'remove';
      args.shift();
    } else if (first === 'help') {
      return { help: true, subcommand: 'help' };
    }
  }

  const opts = {
    help: false,
    subcommand,
    branch: '',
    baseBranch: '',
    repo: '',
    path: '',
    copyFiles: [],
    fetch: false,
    force: false,
    deleteBranch: false,
  };

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '-h' || token === '--help') {
      opts.help = true;
      return opts;
    }

    const nextValue = () => {
      if (i + 1 >= args.length) {
        throw new Error(`参数 ${token} 缺少取值`);
      }
      i += 1;
      return args[i];
    };

    if (token === '--branch' || token === '-b') {
      opts.branch = nextValue().trim();
    } else if (token === '--base' || token === '--base-branch') {
      opts.baseBranch = nextValue().trim();
    } else if (token === '--repo' || token === '--cwd' || token === '-C') {
      opts.repo = nextValue().trim();
    } else if (token === '--path' || token === '--dir' || token === '-p') {
      opts.path = nextValue().trim();
    } else if (token === '--copy-files' || token === '--copy') {
      opts.copyFiles.push(...splitCsv(nextValue()));
    } else if (token === '--fetch') {
      opts.fetch = true;
    } else if (token === '--force' || token === '-f') {
      opts.force = true;
    } else if (token === '--delete-branch') {
      opts.deleteBranch = true;
    } else if (!token.startsWith('-') && subcommand === 'ensure' && !opts.branch) {
      opts.branch = token.trim();
    } else {
      throw new Error(`不支持的参数: ${token}`);
    }
  }

  return opts;
}

export function parseWorktreeListPorcelain(output) {
  if (!output || typeof output !== 'string') {
    return [];
  }

  const blocks = output
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);

  const entries = [];
  for (const block of blocks) {
    const entry = {
      path: '',
      head: '',
      branchRef: '',
      branch: '',
      detached: false,
      bare: false,
      locked: false,
      prunable: false,
    };

    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) {
        entry.path = line.slice('worktree '.length).trim();
      } else if (line.startsWith('HEAD ')) {
        entry.head = line.slice('HEAD '.length).trim();
      } else if (line.startsWith('branch ')) {
        entry.branchRef = line.slice('branch '.length).trim();
        entry.branch = entry.branchRef.replace(/^refs\/heads\//, '');
      } else if (line === 'detached') {
        entry.detached = true;
      } else if (line === 'bare') {
        entry.bare = true;
      } else if (line === 'locked' || line.startsWith('locked ')) {
        entry.locked = true;
      } else if (line === 'prunable' || line.startsWith('prunable ')) {
        entry.prunable = true;
      }
    }

    if (entry.path) {
      entries.push(entry);
    }
  }

  return entries;
}

export function computeDefaultWorktreePath(repoRoot, branch, existingWorktrees = [], fsImpl = fs) {
  const realRepoRoot = safeRealpath(repoRoot, fsImpl);
  const repoName = path.basename(realRepoRoot).replace(/\.git$/i, '') || 'repo';
  const parentDir = path.dirname(realRepoRoot);
  const worktreesBaseDir = path.join(parentDir, `${repoName}-worktrees`);
  const slug = sanitizeBranchSlug(branch);

  const primary = path.join(worktreesBaseDir, slug);
  const primaryReal = safeRealpath(primary, fsImpl);

  const occupiedByOtherBranch = existingWorktrees.some((wt) => {
    if (!wt.path) return false;
    return safeRealpath(wt.path, fsImpl) === primaryReal && wt.branch !== branch;
  });

  if (!occupiedByOtherBranch) {
    return primary;
  }

  return path.join(worktreesBaseDir, `${slug}-${shortHash(branch)}`);
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withRepoLock(gitCommonDir, fn, options = {}) {
  const fsImpl = options.fs || fs;
  const lockRoot = options.lockRoot || path.join(os.tmpdir(), 'git-worktree-cli-locks');
  const timeoutMs = options.timeoutMs ?? LOCK_TIMEOUT_MS;
  const staleMs = options.staleMs ?? LOCK_STALE_MS;

  fsImpl.mkdirSync(lockRoot, { recursive: true });
  const key = crypto.createHash('sha256').update(safeRealpath(gitCommonDir, fsImpl)).digest('hex').slice(0, 20);
  const lockDir = path.join(lockRoot, `${key}.lock`);
  const ownerFile = path.join(lockDir, 'owner.json');

  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (!acquired) {
    try {
      fsImpl.mkdirSync(lockDir);
      fsImpl.writeFileSync(
        ownerFile,
        JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
        'utf-8'
      );
      acquired = true;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        throw err;
      }

      let isStale = false;
      try {
        if (fsImpl.existsSync(ownerFile)) {
          const owner = JSON.parse(fsImpl.readFileSync(ownerFile, 'utf-8'));
          const age = Date.now() - Number(owner.createdAt || 0);
          if ((owner.pid && !isProcessAlive(owner.pid)) || age > staleMs) {
            isStale = true;
          }
        } else {
          const stat = fsImpl.statSync(lockDir);
          if (Date.now() - stat.mtimeMs > staleMs) {
            isStale = true;
          }
        }
      } catch {
        // lock might have just been removed; retry
      }

      if (isStale) {
        try {
          fsImpl.rmSync(lockDir, { recursive: true, force: true });
        } catch {
          // ignore race
        }
        continue;
      }

      if (Date.now() >= deadline) {
        throw new Error(`等待仓库 worktree 锁超时 (${lockDir})`);
      }

      await sleep(60 + Math.floor(Math.random() * 60));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      fsImpl.rmSync(lockDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

export async function resolveRepoInfo(rawRepoDir, deps) {
  const fsImpl = deps.fs || fs;
  const homeDir = deps.homeDir || os.homedir();
  const cwd = deps.cwd || process.cwd();
  const repoDir = path.resolve(expandHome(rawRepoDir || cwd, homeDir));

  if (!fsImpl.existsSync(repoDir) || !fsImpl.statSync(repoDir).isDirectory()) {
    throw new Error(`仓库目录不存在或不是目录: ${repoDir}`);
  }

  const commonRes = await deps.execGit(['-C', repoDir, 'rev-parse', '--git-common-dir'], {
    allowNonZero: true,
  });
  if (commonRes.exitCode !== 0 || !commonRes.stdout.trim()) {
    throw new Error(`目录不是有效的 Git 仓库: ${repoDir}`);
  }

  const rawCommonDir = commonRes.stdout.trim();
  const gitCommonDir = safeRealpath(
    path.isAbsolute(rawCommonDir) ? rawCommonDir : path.resolve(repoDir, rawCommonDir),
    fsImpl
  );

  const bareRes = await deps.execGit(['-C', repoDir, 'rev-parse', '--is-bare-repository'], {
    allowNonZero: true,
  });
  const isBare = bareRes.stdout.trim() === 'true';

  const listRes = await deps.execGit(['-C', repoDir, 'worktree', 'list', '--porcelain']);
  const worktrees = parseWorktreeListPorcelain(listRes.stdout);

  let repoRoot;
  if (worktrees.length > 0 && !worktrees[0].bare) {
    repoRoot = safeRealpath(worktrees[0].path, fsImpl);
  } else if (isBare) {
    repoRoot = gitCommonDir;
  } else {
    repoRoot = safeRealpath(path.dirname(gitCommonDir), fsImpl);
  }

  const repoName = path.basename(repoRoot).replace(/\.git$/i, '') || 'repo';

  return {
    repoDir,
    repoRoot,
    repoName,
    gitCommonDir,
    isBare,
  };
}

export function copyIgnoredFiles(repoRoot, worktreePath, rawFiles, fsImpl = fs, log) {
  const copied = [];
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
    return copied;
  }

  const realRepoRoot = safeRealpath(repoRoot, fsImpl);
  const realWorktree = safeRealpath(worktreePath, fsImpl);

  for (const item of rawFiles) {
    const rel = String(item || '').trim();
    if (!rel) continue;

    if (path.isAbsolute(rel)) {
      throw new Error(`同步文件必须使用相对路径: ${rel}`);
    }

    const src = path.resolve(realRepoRoot, rel);
    const relativeCheck = path.relative(realRepoRoot, src);
    if (!relativeCheck || relativeCheck.startsWith('..') || path.isAbsolute(relativeCheck)) {
      throw new Error(`同步文件路径越界: ${rel}`);
    }

    if (!fsImpl.existsSync(src)) {
      log?.(`[git-worktree] 跳过不存在的源文件: ${rel}`);
      continue;
    }

    const dest = path.resolve(realWorktree, relativeCheck);
    if (fsImpl.existsSync(dest)) {
      log?.(`[git-worktree] 目标已存在，保留原文件: ${rel}`);
      continue;
    }

    fsImpl.mkdirSync(path.dirname(dest), { recursive: true });
    fsImpl.cpSync(src, dest, { recursive: true });
    copied.push(relativeCheck);
    log?.(`[git-worktree] 已复制文件: ${relativeCheck}`);
  }

  return copied;
}

async function gitRefExists(repoRoot, ref, deps) {
  const res = await deps.execGit(['-C', repoRoot, 'show-ref', '--verify', '--quiet', ref], {
    allowNonZero: true,
  });
  return res.exitCode === 0;
}

async function resolveCommitSha(dir, ref, deps) {
  const res = await deps.execGit(['-C', dir, 'rev-parse', '--verify', `${ref}^{commit}`], {
    allowNonZero: true,
  });
  if (res.exitCode !== 0) {
    return '';
  }
  return res.stdout.trim();
}

export async function runEnsureWorktree(opts, deps) {
  const fsImpl = deps.fs || fs;
  const homeDir = deps.homeDir || os.homedir();

  const branch = String(opts.branch || '').trim();
  if (!branch) {
    throw new Error('缺少 --branch 参数（请提供目标分支名）');
  }

  const repoInfo = await resolveRepoInfo(opts.repo, deps);
  const { repoRoot, repoName, gitCommonDir } = repoInfo;

  const refCheck = await deps.execGit(
    ['-C', repoRoot, 'check-ref-format', '--branch', branch],
    { allowNonZero: true }
  );
  if (refCheck.exitCode !== 0) {
    throw new Error(`分支名 "${branch}" 不符合 Git 规范`);
  }

  return withRepoLock(
    gitCommonDir,
    async () => {
      if (opts.fetch) {
        deps.log?.('[git-worktree] 正在同步远端分支 (git fetch --prune origin)...');
        await deps.execGit(['-C', repoRoot, 'fetch', '--prune', 'origin'], {
          forwardStderr: true,
        });
      }

      // Clean up stale administrative records for manually deleted worktree folders
      await deps.execGit(['-C', repoRoot, 'worktree', 'prune'], {
        allowNonZero: true,
      });

      const listRes = await deps.execGit(['-C', repoRoot, 'worktree', 'list', '--porcelain']);
      const existingWorktrees = parseWorktreeListPorcelain(listRes.stdout);

      const explicitPath = opts.path
        ? path.resolve(expandHome(opts.path, homeDir))
        : '';

      // 1. Idempotent reuse: branch is already checked out in a worktree
      const matchingByBranch = existingWorktrees.find((wt) => wt.branch === branch);
      if (matchingByBranch) {
        const existingReal = safeRealpath(matchingByBranch.path, fsImpl);
        if (explicitPath) {
          const explicitReal = safeRealpath(explicitPath, fsImpl);
          if (existingReal !== explicitReal) {
            throw new Error(
              `分支 "${branch}" 已检出在 ${existingReal}，与指定的目录 ${explicitReal} 冲突。请留空目录以复用，或更换分支名。`
            );
          }
        }

        deps.log?.(`[git-worktree] 复用已有 worktree: ${existingReal} (${branch})`);
        const copiedFiles = copyIgnoredFiles(
          repoRoot,
          existingReal,
          opts.copyFiles,
          fsImpl,
          deps.log
        );
        const commit = await resolveCommitSha(existingReal, 'HEAD', deps);

        return {
          ok: true,
          action: 'reused',
          cwd: existingReal,
          branch,
          baseBranch: opts.baseBranch || '',
          repoRoot,
          repoName,
          commit,
          ...(copiedFiles.length > 0 ? { copiedFiles } : {}),
        };
      }

      // 2. Determine target path
      const targetPath = explicitPath
        ? explicitPath
        : computeDefaultWorktreePath(repoRoot, branch, existingWorktrees, fsImpl);
      const targetReal = safeRealpath(targetPath, fsImpl);

      // Guard against conflict with another registered worktree at targetPath
      const occupyingWt = existingWorktrees.find(
        (wt) => safeRealpath(wt.path, fsImpl) === targetReal
      );
      if (occupyingWt) {
        throw new Error(
          `目标目录 ${targetReal} 已被另一个 worktree（分支: ${occupyingWt.branch || 'detached'}）占用`
        );
      }

      // Guard against overwriting an unrelated non-empty directory
      if (fsImpl.existsSync(targetPath)) {
        const stat = fsImpl.statSync(targetPath);
        if (!stat.isDirectory()) {
          throw new Error(`目标路径已存在且不是目录: ${targetPath}`);
        }
        const entries = fsImpl.readdirSync(targetPath);
        if (entries.length > 0) {
          throw new Error(`目标目录已存在且非空: ${targetPath}`);
        }
      }

      fsImpl.mkdirSync(path.dirname(targetPath), { recursive: true });

      // 3. Decide how to attach/create the branch
      const localExists = await gitRefExists(repoRoot, `refs/heads/${branch}`, deps);
      const remoteExists = !localExists
        ? await gitRefExists(repoRoot, `refs/remotes/origin/${branch}`, deps)
        : false;

      let gitArgs;
      let effectiveBase = opts.baseBranch || '';
      let branchSource;

      if (localExists) {
        if (opts.baseBranch) {
          deps.log?.(
            `[git-worktree] 本地分支 "${branch}" 已存在，将直接检出已有分支（忽略基准分支 "${opts.baseBranch}"）`
          );
        }
        gitArgs = ['-C', repoRoot, 'worktree', 'add', targetPath, branch];
        branchSource = 'local';
      } else if (!opts.baseBranch && remoteExists) {
        effectiveBase = `origin/${branch}`;
        gitArgs = [
          '-C',
          repoRoot,
          'worktree',
          'add',
          '--track',
          '-b',
          branch,
          targetPath,
          effectiveBase,
        ];
        branchSource = 'remote';
      } else {
        const startPoint = opts.baseBranch || 'HEAD';
        const resolvedCommit = await resolveCommitSha(repoRoot, startPoint, deps);
        if (!resolvedCommit) {
          throw new Error(
            `找不到基准分支或提交 "${startPoint}"，请确认名称正确或先执行 git fetch`
          );
        }
        effectiveBase = startPoint;
        gitArgs = ['-C', repoRoot, 'worktree', 'add', '-b', branch, targetPath, startPoint];
        branchSource = opts.baseBranch ? 'base' : 'head';
      }

      deps.log?.(`[git-worktree] 创建 worktree: ${targetPath} (branch=${branch})`);
      await deps.execGit(gitArgs, { forwardStdout: true, forwardStderr: true });

      const finalCwd = safeRealpath(targetPath, fsImpl);
      const copiedFiles = copyIgnoredFiles(
        repoRoot,
        finalCwd,
        opts.copyFiles,
        fsImpl,
        deps.log
      );
      const commit = await resolveCommitSha(finalCwd, 'HEAD', deps);

      return {
        ok: true,
        action: 'created',
        cwd: finalCwd,
        branch,
        baseBranch: effectiveBase,
        branchSource,
        repoRoot,
        repoName,
        commit,
        ...(copiedFiles.length > 0 ? { copiedFiles } : {}),
      };
    },
    { fs: fsImpl, lockRoot: deps.lockRoot }
  );
}

export async function runListWorktrees(opts, deps) {
  const repoInfo = await resolveRepoInfo(opts.repo, deps);
  const listRes = await deps.execGit(['-C', repoInfo.repoRoot, 'worktree', 'list', '--porcelain']);
  const worktrees = parseWorktreeListPorcelain(listRes.stdout);

  return {
    ok: true,
    repoRoot: repoInfo.repoRoot,
    repoName: repoInfo.repoName,
    worktrees,
  };
}

export async function runRemoveWorktree(opts, deps) {
  const fsImpl = deps.fs || fs;
  const homeDir = deps.homeDir || os.homedir();

  if (!opts.branch && !opts.path) {
    throw new Error('删除 worktree 需要指定 --branch 或 --path');
  }

  const repoInfo = await resolveRepoInfo(opts.repo, deps);
  const { repoRoot, repoName, gitCommonDir } = repoInfo;

  return withRepoLock(
    gitCommonDir,
    async () => {
      const listRes = await deps.execGit(['-C', repoRoot, 'worktree', 'list', '--porcelain']);
      const worktrees = parseWorktreeListPorcelain(listRes.stdout);

      let target;
      if (opts.path) {
        const wantedReal = safeRealpath(expandHome(opts.path, homeDir), fsImpl);
        target = worktrees.find((wt) => safeRealpath(wt.path, fsImpl) === wantedReal);
      } else {
        target = worktrees.find((wt) => wt.branch === opts.branch);
      }

      if (!target) {
        throw new Error(
          `未找到匹配的 worktree (${opts.path ? `path=${opts.path}` : `branch=${opts.branch}`})`
        );
      }

      const targetReal = safeRealpath(target.path, fsImpl);
      if (targetReal === safeRealpath(repoRoot, fsImpl)) {
        throw new Error(`不能删除主仓库目录: ${targetReal}`);
      }

      const removeArgs = ['-C', repoRoot, 'worktree', 'remove'];
      if (opts.force) {
        removeArgs.push('--force');
      }
      removeArgs.push(targetReal);

      deps.log?.(`[git-worktree] 删除 worktree: ${targetReal}`);
      await deps.execGit(removeArgs, { forwardStdout: true, forwardStderr: true });

      let branchDeleted = false;
      if (opts.deleteBranch && target.branch) {
        const delArgs = [
          '-C',
          repoRoot,
          'branch',
          opts.force ? '-D' : '-d',
          target.branch,
        ];
        await deps.execGit(delArgs, { forwardStdout: true, forwardStderr: true });
        branchDeleted = true;
      }

      return {
        ok: true,
        action: 'removed',
        removedPath: targetReal,
        branch: target.branch || opts.branch || '',
        branchDeleted,
        repoRoot,
        repoName,
      };
    },
    { fs: fsImpl, lockRoot: deps.lockRoot }
  );
}

export async function runCommand(opts, deps) {
  if (opts.subcommand === 'list') {
    const result = await runListWorktrees(opts, deps);
    return { exitCode: EXIT_CODES.OK, result };
  }
  if (opts.subcommand === 'remove') {
    const result = await runRemoveWorktree(opts, deps);
    return { exitCode: EXIT_CODES.OK, result };
  }
  const result = await runEnsureWorktree(opts, deps);
  return { exitCode: EXIT_CODES.OK, result };
}
