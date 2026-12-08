import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const EXIT_CODES = {
  OK: 0,
  ERROR: 1,
  INVALID_INPUT: 2,
  NEEDS_FORCE: 3,
};

const LOCK_STALE_MS = 60_000;
const LOCK_TIMEOUT_MS = 30_000;

export const VALID_DEPS_MODES = new Set(['none', 'auto', 'install', 'clone', 'symlink']);

export function formatHelp() {
  return `git-worktree-cli — 独立 Git Worktree 管理 CLI（幂等创建/复用/列表/删除，支持并发安全与依赖同步）

用法:
  git-worktree-cli ensure --branch <分支名> [options]
  git-worktree-cli list [--repo <仓库目录>]
  git-worktree-cli remove (--branch <分支名> | --path <worktree目录>) [options]

ensure 选项:
  --branch, -b <name>        必填：目标分支名（已存在则复用，不存在则新建）
  --base, --base-branch <ref> 可选：新建分支的基准引用（留空默认当前 HEAD）
  --repo, --cwd <dir>        可选：Git 仓库目录或其任意子目录/worktree（默认当前目录）
  --path, --dir <dir>        可选：Worktree 目标目录（默认 <仓库父目录>/<仓库名>-worktrees/<分支>）
  --copy-files <csv>         可选：从主仓库复制的忽略文件相对路径，逗号分隔（优先 CoW 克隆）
  --link-files <csv>         可选：从主仓库软链共享的文件/目录相对路径，逗号分隔
  --deps <mode>              可选：依赖处理策略：none | auto | install | clone | symlink（默认 none；auto 优先遵循 .worktree.json）
  --setup-cmd <cmd>          可选：新建 worktree 后执行的初始化命令（仅在 created 时运行）
  --fetch                    可选：创建前先执行 git fetch --prune origin

仓库级配置 (.worktree.json):
  可在仓库根目录放置 .worktree.json 声明默认 copyFiles / linkFiles / deps / setupCmd。

list 选项:
  --repo, --cwd <dir>        可选：Git 仓库目录（默认当前目录）

remove 选项:
  --repo, --cwd <dir>        可选：Git 仓库目录（默认当前目录）
  --branch, -b <name>        按分支名定位要删除的 worktree
  --path, --dir <dir>        按目录路径定位要删除的 worktree
  --force, -f                强制删除（存在未提交改动或未合并分支时）
  --delete-branch            删除 worktree 后同时删除本地分支
  --if-exists                worktree 不存在时幂等返回成功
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
    linkFiles: [],
    deps: '',
    setupCmd: '',
    fetch: false,
    force: false,
    deleteBranch: false,
    ifExists: false,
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
    } else if (token === '--link-files' || token === '--link') {
      opts.linkFiles.push(...splitCsv(nextValue()));
    } else if (token === '--deps') {
      const mode = nextValue().trim().toLowerCase();
      if (!VALID_DEPS_MODES.has(mode)) {
        throw new Error(
          `不支持的 --deps 模式 "${mode}"（可选: ${Array.from(VALID_DEPS_MODES).join(', ')}）`
        );
      }
      opts.deps = mode;
    } else if (token === '--setup-cmd' || token === '--setup') {
      opts.setupCmd = nextValue().trim();
    } else if (token === '--fetch') {
      opts.fetch = true;
    } else if (token === '--force' || token === '-f') {
      opts.force = true;
    } else if (token === '--delete-branch') {
      opts.deleteBranch = true;
    } else if (token === '--if-exists') {
      opts.ifExists = true;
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

function pathExistsOrSymlink(targetPath, fsImpl = fs) {
  try {
    fsImpl.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function mergeUniqueList(...lists) {
  const seen = new Set();
  const merged = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const item = String(raw || '').trim();
      if (!item || seen.has(item)) continue;
      seen.add(item);
      merged.push(item);
    }
  }
  return merged;
}

function normalizeStringArray(raw, fieldName, configPath) {
  if (raw === undefined || raw === null) return [];
  if (typeof raw === 'string') return splitCsv(raw);
  if (!Array.isArray(raw)) {
    throw new Error(`.worktree.json (${configPath}) 中的 "${fieldName}" 必须是字符串数组或逗号分隔字符串`);
  }
  return raw.map((x) => String(x || '').trim()).filter(Boolean);
}

export function readWorktreeConfig(worktreePath, repoRoot, fsImpl = fs) {
  const candidates = [
    path.join(worktreePath, '.worktree.json'),
    ...(safeRealpath(worktreePath, fsImpl) !== safeRealpath(repoRoot, fsImpl)
      ? [path.join(repoRoot, '.worktree.json')]
      : []),
  ];

  const configPath = candidates.find((p) => fsImpl.existsSync(p));
  if (!configPath) {
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(fsImpl.readFileSync(configPath, 'utf-8'));
  } catch (err) {
    throw new Error(
      `解析 .worktree.json 失败 (${configPath}): ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`.worktree.json (${configPath}) 顶层必须是 JSON 对象`);
  }

  let deps = '';
  if (parsed.deps !== undefined && parsed.deps !== null && String(parsed.deps).trim() !== '') {
    deps = String(parsed.deps).trim().toLowerCase();
    if (!VALID_DEPS_MODES.has(deps)) {
      throw new Error(
        `.worktree.json (${configPath}) 中不支持的 deps 模式 "${deps}"（可选: ${Array.from(VALID_DEPS_MODES).join(', ')}）`
      );
    }
  }

  const setupCmd =
    typeof parsed.setupCmd === 'string'
      ? parsed.setupCmd.trim()
      : typeof parsed.setup === 'string'
        ? parsed.setup.trim()
        : '';

  return {
    configPath,
    copyFiles: normalizeStringArray(parsed.copyFiles, 'copyFiles', configPath),
    linkFiles: normalizeStringArray(parsed.linkFiles, 'linkFiles', configPath),
    deps,
    setupCmd,
  };
}

export function resolveEffectiveDepsMode(cliDeps, configDeps) {
  const cli = String(cliDeps || '').trim().toLowerCase();
  const cfg = String(configDeps || '').trim().toLowerCase();

  if (cli && cli !== 'auto') {
    return cli;
  }
  if (cfg) {
    return cfg;
  }
  if (cli === 'auto') {
    return 'auto';
  }
  return 'none';
}

function validateRelativeRepoPath(realRepoRoot, rel, actionLabel) {
  if (path.isAbsolute(rel)) {
    throw new Error(`${actionLabel}必须使用相对路径: ${rel}`);
  }

  const src = path.resolve(realRepoRoot, rel);
  const relativeCheck = path.relative(realRepoRoot, src);
  if (!relativeCheck || relativeCheck.startsWith('..') || path.isAbsolute(relativeCheck)) {
    throw new Error(`${actionLabel}路径越界: ${rel}`);
  }

  return { src, relativePath: relativeCheck };
}

export async function copyPathWithCow(src, dest, options = {}) {
  const fsImpl = options.fs || fs;
  const platform = options.platform || process.platform;
  const execCmd = options.execCmd;

  const stat = fsImpl.lstatSync(src);
  fsImpl.mkdirSync(path.dirname(dest), { recursive: true });

  if (stat.isSymbolicLink()) {
    const linkTarget = fsImpl.readlinkSync(src);
    fsImpl.symlinkSync(linkTarget, dest);
    return 'symlink';
  }

  if (stat.isFile()) {
    const ficloneFlag = fsImpl.constants?.COPYFILE_FICLONE ?? fs.constants.COPYFILE_FICLONE;
    if (ficloneFlag) {
      try {
        fsImpl.copyFileSync(src, dest, ficloneFlag);
        return 'cow';
      } catch {
        // Fallback to standard copy on filesystems without clone support
      }
    }
    fsImpl.copyFileSync(src, dest);
    return 'copy';
  }

  if (stat.isDirectory() && execCmd && fsImpl === fs) {
    if (platform === 'darwin') {
      const res = await execCmd('cp', ['-cRp', src, dest], { allowNonZero: true });
      if (res.exitCode === 0) {
        return 'cow';
      }
      if (pathExistsOrSymlink(dest, fsImpl)) {
        fsImpl.rmSync(dest, { recursive: true, force: true });
      }
    } else if (platform === 'linux') {
      const res = await execCmd('cp', ['-a', '--reflink=auto', src, dest], { allowNonZero: true });
      if (res.exitCode === 0) {
        return 'cow';
      }
      if (pathExistsOrSymlink(dest, fsImpl)) {
        fsImpl.rmSync(dest, { recursive: true, force: true });
      }
    }
  }

  fsImpl.cpSync(src, dest, { recursive: true, verbatimSymlinks: true });
  return 'copy';
}

export async function copyIgnoredFiles(repoRoot, worktreePath, rawFiles, depsOrFs = fs, maybeLog) {
  const isOptionsObj =
    depsOrFs &&
    typeof depsOrFs === 'object' &&
    typeof depsOrFs.existsSync !== 'function';
  const fsImpl = isOptionsObj ? depsOrFs.fs || fs : depsOrFs || fs;
  const log = isOptionsObj ? depsOrFs.log : maybeLog;
  const execCmd = isOptionsObj ? depsOrFs.execCmd : undefined;
  const platform = isOptionsObj ? depsOrFs.platform : undefined;

  const copied = [];
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
    return copied;
  }

  const realRepoRoot = safeRealpath(repoRoot, fsImpl);
  const realWorktree = safeRealpath(worktreePath, fsImpl);
  if (realRepoRoot === realWorktree) {
    return copied;
  }

  for (const item of rawFiles) {
    const rel = String(item || '').trim();
    if (!rel) continue;

    const { src, relativePath } = validateRelativeRepoPath(realRepoRoot, rel, '同步文件');

    if (!pathExistsOrSymlink(src, fsImpl)) {
      log?.(`[git-worktree] 跳过不存在的源文件: ${rel}`);
      continue;
    }

    const dest = path.resolve(realWorktree, relativePath);
    if (pathExistsOrSymlink(dest, fsImpl)) {
      log?.(`[git-worktree] 目标已存在，保留原文件: ${rel}`);
      continue;
    }

    const method = await copyPathWithCow(src, dest, { fs: fsImpl, execCmd, platform });
    copied.push(relativePath);
    log?.(`[git-worktree] 已复制${method === 'cow' ? '（CoW）' : ''}: ${relativePath}`);
  }

  return copied;
}

export function isJsWorkspaceRepo(dir, fsImpl = fs) {
  if (fsImpl.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) {
    return true;
  }
  const pkgPath = path.join(dir, 'package.json');
  if (!fsImpl.existsSync(pkgPath)) {
    return false;
  }
  try {
    const pkg = JSON.parse(fsImpl.readFileSync(pkgPath, 'utf-8'));
    if (Array.isArray(pkg?.workspaces) && pkg.workspaces.length > 0) {
      return true;
    }
    if (
      pkg?.workspaces &&
      typeof pkg.workspaces === 'object' &&
      Array.isArray(pkg.workspaces.packages) &&
      pkg.workspaces.packages.length > 0
    ) {
      return true;
    }
  } catch {
    // ignore invalid package.json
  }
  return false;
}

export function linkIgnoredFiles(repoRoot, worktreePath, rawFiles, deps = {}) {
  const fsImpl = deps.fs || fs;
  const log = deps.log;

  const linked = [];
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
    return linked;
  }

  const realRepoRoot = safeRealpath(repoRoot, fsImpl);
  const realWorktree = safeRealpath(worktreePath, fsImpl);
  if (realRepoRoot === realWorktree) {
    return linked;
  }

  const workspaceRepo = isJsWorkspaceRepo(realWorktree, fsImpl);

  for (const item of rawFiles) {
    const rel = String(item || '').trim();
    if (!rel) continue;

    const { src, relativePath } = validateRelativeRepoPath(realRepoRoot, rel, '软链文件');

    if (!pathExistsOrSymlink(src, fsImpl)) {
      log?.(`[git-worktree] 跳过不存在的软链源: ${rel}`);
      continue;
    }

    const dest = path.resolve(realWorktree, relativePath);
    if (pathExistsOrSymlink(dest, fsImpl)) {
      log?.(`[git-worktree] 目标已存在，跳过软链: ${rel}`);
      continue;
    }

    if (workspaceRepo && (relativePath === 'node_modules' || relativePath.endsWith('/node_modules'))) {
      log?.(
        `[git-worktree] 警告: 检测到 monorepo/workspace，软链 ${relativePath} 可能导致本地包指向主仓库，建议改用 --deps auto 或 install`
      );
    }

    fsImpl.mkdirSync(path.dirname(dest), { recursive: true });
    const srcStat = fsImpl.statSync(src);
    fsImpl.symlinkSync(src, dest, srcStat.isDirectory() ? 'junction' : 'file');
    linked.push(relativePath);
    log?.(`[git-worktree] 已创建软链: ${relativePath} -> ${src}`);
  }

  return linked;
}

function hashFileSha256(filePath, fsImpl = fs) {
  if (!fsImpl.existsSync(filePath)) return '';
  const data = fsImpl.readFileSync(filePath);
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function detectProjectDeps(repoRoot, worktreePath, fsImpl = fs) {
  const pkgPath = path.join(worktreePath, 'package.json');
  if (fsImpl.existsSync(pkgPath)) {
    let pkg = {};
    try {
      pkg = JSON.parse(fsImpl.readFileSync(pkgPath, 'utf-8')) || {};
    } catch {
      pkg = {};
    }

    const pmField = typeof pkg.packageManager === 'string' ? pkg.packageManager.trim() : '';
    const isWorkspace = isJsWorkspaceRepo(worktreePath, fsImpl);

    let manager = 'npm';
    let lockfile = '';
    let installCmd = 'npm';
    let installArgs = ['install', '--prefer-offline'];

    if (fsImpl.existsSync(path.join(worktreePath, 'pnpm-lock.yaml')) || pmField.startsWith('pnpm@')) {
      manager = 'pnpm';
      lockfile = fsImpl.existsSync(path.join(worktreePath, 'pnpm-lock.yaml')) ? 'pnpm-lock.yaml' : '';
      installCmd = 'pnpm';
      installArgs = ['install', '--prefer-offline'];
    } else if (fsImpl.existsSync(path.join(worktreePath, 'yarn.lock')) || pmField.startsWith('yarn@')) {
      manager = 'yarn';
      lockfile = fsImpl.existsSync(path.join(worktreePath, 'yarn.lock')) ? 'yarn.lock' : '';
      installCmd = 'yarn';
      installArgs = ['install', '--prefer-offline'];
    } else if (
      fsImpl.existsSync(path.join(worktreePath, 'bun.lock')) ||
      fsImpl.existsSync(path.join(worktreePath, 'bun.lockb')) ||
      pmField.startsWith('bun@')
    ) {
      manager = 'bun';
      lockfile = fsImpl.existsSync(path.join(worktreePath, 'bun.lock'))
        ? 'bun.lock'
        : fsImpl.existsSync(path.join(worktreePath, 'bun.lockb'))
          ? 'bun.lockb'
          : '';
      installCmd = 'bun';
      installArgs = ['install'];
    } else if (fsImpl.existsSync(path.join(worktreePath, 'package-lock.json'))) {
      manager = 'npm';
      lockfile = 'package-lock.json';
      installCmd = 'npm';
      installArgs = ['ci', '--prefer-offline'];
    } else if (fsImpl.existsSync(path.join(worktreePath, 'npm-shrinkwrap.json'))) {
      manager = 'npm';
      lockfile = 'npm-shrinkwrap.json';
      installCmd = 'npm';
      installArgs = ['ci', '--prefer-offline'];
    }

    const compareTarget = lockfile || 'package.json';
    const mainHash = hashFileSha256(path.join(repoRoot, compareTarget), fsImpl);
    const wtHash = hashFileSha256(path.join(worktreePath, compareTarget), fsImpl);
    const lockfileMatches = Boolean(mainHash && wtHash && mainHash === wtHash);

    return {
      ecosystem: 'node',
      manager,
      lockfile,
      lockfileMatches,
      isWorkspace,
      depDir: 'node_modules',
      supportsCloneOrLink: true,
      mainDepsExist: pathExistsOrSymlink(path.join(repoRoot, 'node_modules'), fsImpl),
      worktreeDepsExist: pathExistsOrSymlink(path.join(worktreePath, 'node_modules'), fsImpl),
      installCmd,
      installArgs,
    };
  }

  if (fsImpl.existsSync(path.join(worktreePath, 'uv.lock'))) {
    const mainHash = hashFileSha256(path.join(repoRoot, 'uv.lock'), fsImpl);
    const wtHash = hashFileSha256(path.join(worktreePath, 'uv.lock'), fsImpl);
    return {
      ecosystem: 'python',
      manager: 'uv',
      lockfile: 'uv.lock',
      lockfileMatches: Boolean(mainHash && wtHash && mainHash === wtHash),
      isWorkspace: false,
      depDir: '.venv',
      supportsCloneOrLink: false,
      mainDepsExist: pathExistsOrSymlink(path.join(repoRoot, '.venv'), fsImpl),
      worktreeDepsExist: pathExistsOrSymlink(path.join(worktreePath, '.venv'), fsImpl),
      installCmd: 'uv',
      installArgs: ['sync'],
    };
  }

  return null;
}

export async function syncDependencies(repoRoot, worktreePath, mode, deps = {}) {
  if (!mode || mode === 'none') {
    return null;
  }

  const fsImpl = deps.fs || fs;
  const log = deps.log;
  const realRepoRoot = safeRealpath(repoRoot, fsImpl);
  const realWorktree = safeRealpath(worktreePath, fsImpl);

  if (realRepoRoot === realWorktree) {
    return { mode, status: 'skipped-main-repo' };
  }

  const info = detectProjectDeps(realRepoRoot, realWorktree, fsImpl);
  if (!info) {
    log?.(`[git-worktree] 未检测到受支持的依赖清单（package.json / uv.lock），跳过依赖同步 (${mode})`);
    return { mode, status: 'skipped-no-manifest' };
  }

  if (info.worktreeDepsExist) {
    log?.(`[git-worktree] 依赖目录 ${info.depDir} 已存在，跳过依赖同步`);
    return {
      mode,
      manager: info.manager,
      depDir: info.depDir,
      status: 'skipped-existing',
    };
  }

  const runInstall = async () => {
    if (!deps.execCmd) {
      throw new Error('缺少命令执行器 execCmd，无法安装依赖');
    }
    const cmdStr = `${info.installCmd} ${info.installArgs.join(' ')}`;
    log?.(`[git-worktree] 正在通过 ${info.manager} 安装依赖: ${cmdStr}`);
    await deps.execCmd(info.installCmd, info.installArgs, {
      cwd: realWorktree,
      forwardStdout: true,
      forwardStderr: true,
    });
    return {
      mode,
      strategy: 'install',
      manager: info.manager,
      depDir: info.depDir,
      command: cmdStr,
      status: 'installed',
    };
  };

  const runClone = async () => {
    if (!info.supportsCloneOrLink) {
      log?.(`[git-worktree] ${info.manager} 的 ${info.depDir} 包含路径绑定，改为执行离线安装`);
      return runInstall();
    }
    const src = path.join(realRepoRoot, info.depDir);
    const dest = path.join(realWorktree, info.depDir);
    if (!info.mainDepsExist) {
      log?.(`[git-worktree] 主仓库不存在 ${info.depDir}，跳过克隆`);
      return {
        mode,
        strategy: 'clone',
        manager: info.manager,
        depDir: info.depDir,
        status: 'skipped-missing-source',
      };
    }
    if (info.isWorkspace) {
      log?.(
        `[git-worktree] 警告: 检测到 monorepo/workspace，直接克隆 ${info.depDir} 可能需要补跑一次 install 校准子包链接`
      );
    }
    log?.(`[git-worktree] 正在从主仓库克隆 ${info.depDir}...`);
    const method = await copyPathWithCow(src, dest, {
      fs: fsImpl,
      execCmd: deps.execCmd,
      platform: deps.platform,
    });
    log?.(`[git-worktree] 已克隆 ${info.depDir}（${method === 'cow' ? 'CoW' : 'copy'}）`);
    return {
      mode,
      strategy: 'clone',
      copyMethod: method,
      manager: info.manager,
      depDir: info.depDir,
      status: 'cloned',
    };
  };

  const runSymlink = () => {
    if (!info.supportsCloneOrLink) {
      throw new Error(`${info.manager} 的 ${info.depDir} 不支持 symlink 模式，请使用 auto 或 install`);
    }
    const src = path.join(realRepoRoot, info.depDir);
    const dest = path.join(realWorktree, info.depDir);
    if (!info.mainDepsExist) {
      log?.(`[git-worktree] 主仓库不存在 ${info.depDir}，跳过软链`);
      return {
        mode,
        strategy: 'symlink',
        manager: info.manager,
        depDir: info.depDir,
        status: 'skipped-missing-source',
      };
    }
    if (info.isWorkspace) {
      log?.(
        `[git-worktree] 警告: 检测到 monorepo/workspace，软链 ${info.depDir} 可能导致本地 workspace 包指向主仓库，建议改用 auto 或 install`
      );
    }
    fsImpl.symlinkSync(src, dest, 'junction');
    log?.(`[git-worktree] 已创建依赖软链: ${info.depDir} -> ${src}`);
    return {
      mode,
      strategy: 'symlink',
      manager: info.manager,
      depDir: info.depDir,
      status: 'symlinked',
    };
  };

  if (mode === 'install') {
    return runInstall();
  }
  if (mode === 'clone') {
    return runClone();
  }
  if (mode === 'symlink') {
    return runSymlink();
  }

  // mode === 'auto'
  // pnpm / bun / uv use fast global content-addressable stores + hardlinks, safe for monorepos
  if (info.manager === 'pnpm' || info.manager === 'bun' || info.manager === 'uv') {
    return runInstall();
  }

  // npm / yarn single-package repos with matching lockfile -> fast CoW clone
  if (info.mainDepsExist && info.lockfileMatches && !info.isWorkspace) {
    return runClone();
  }

  return runInstall();
}

export async function runSetupCommand(setupCmd, context, deps = {}) {
  const cmd = String(setupCmd || '').trim();
  if (!cmd) {
    return null;
  }
  if (!deps.execShell) {
    throw new Error('缺少 Shell 执行器 execShell，无法执行 setupCmd');
  }

  deps.log?.(`[git-worktree] 执行初始化命令: ${cmd}`);
  await deps.execShell(cmd, {
    cwd: context.worktreePath,
    env: {
      ...process.env,
      WORKTREE_PATH: context.worktreePath,
      WORKTREE_BRANCH: context.branch,
      WORKTREE_REPO_ROOT: context.repoRoot,
    },
    forwardStdout: true,
    forwardStderr: true,
  });

  return {
    command: cmd,
    status: 'executed',
  };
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

  if (opts.deps && !VALID_DEPS_MODES.has(String(opts.deps).trim().toLowerCase())) {
    throw new Error(
      `不支持的 --deps 模式 "${opts.deps}"（可选: ${Array.from(VALID_DEPS_MODES).join(', ')}）`
    );
  }

  const gitResult = await withRepoLock(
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
        const commit = await resolveCommitSha(existingReal, 'HEAD', deps);

        return {
          action: 'reused',
          cwd: existingReal,
          baseBranch: opts.baseBranch || '',
          branchSource: undefined,
          commit,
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
      const commit = await resolveCommitSha(finalCwd, 'HEAD', deps);

      return {
        action: 'created',
        cwd: finalCwd,
        baseBranch: effectiveBase,
        branchSource,
        commit,
      };
    },
    { fs: fsImpl, lockRoot: deps.lockRoot }
  );

  const branchCreated =
    gitResult.action === 'created' &&
    (gitResult.branchSource === 'base' || gitResult.branchSource === 'head');

  // Persist created resource metadata immediately so mid-run cancellation during
  // dependency installation or setup can still reclaim the created worktree.
  if (gitResult.action === 'created' && deps.contextFile) {
    try {
      const earlyContext = {
        cwd: gitResult.cwd,
        branch,
        repoRoot,
        createdWorktreePath: gitResult.cwd,
        ...(branchCreated ? { createdWorktreeBranch: 'true' } : {}),
      };
      fsImpl.mkdirSync(path.dirname(deps.contextFile), { recursive: true });
      fsImpl.writeFileSync(deps.contextFile, `${JSON.stringify(earlyContext, null, 2)}\n`, 'utf-8');
    } catch {
      // ignore non-fatal context file write errors
    }
  }

  // Post-worktree steps run OUTSIDE the git metadata lock so parallel sibling worktrees
  // can copy files, install dependencies, and run setup commands concurrently.
  const repoConfig = readWorktreeConfig(gitResult.cwd, repoRoot, fsImpl);
  if (repoConfig) {
    deps.log?.(`[git-worktree] 已加载仓库配置: ${repoConfig.configPath}`);
  }

  const effectiveCopyFiles = mergeUniqueList(repoConfig?.copyFiles, opts.copyFiles);
  const effectiveLinkFiles = mergeUniqueList(repoConfig?.linkFiles, opts.linkFiles);
  const effectiveDepsMode = resolveEffectiveDepsMode(opts.deps, repoConfig?.deps);
  const effectiveSetupCmd = String(opts.setupCmd || repoConfig?.setupCmd || '').trim();

  const copiedFiles = await copyIgnoredFiles(repoRoot, gitResult.cwd, effectiveCopyFiles, {
    fs: fsImpl,
    log: deps.log,
    execCmd: deps.execCmd,
    platform: deps.platform,
  });

  const linkedFiles = linkIgnoredFiles(repoRoot, gitResult.cwd, effectiveLinkFiles, {
    fs: fsImpl,
    log: deps.log,
  });

  const depsResult = await syncDependencies(repoRoot, gitResult.cwd, effectiveDepsMode, {
    fs: fsImpl,
    log: deps.log,
    execCmd: deps.execCmd,
    platform: deps.platform,
  });

  const setupResult =
    gitResult.action === 'created' && effectiveSetupCmd
      ? await runSetupCommand(
          effectiveSetupCmd,
          { worktreePath: gitResult.cwd, branch, repoRoot },
          { log: deps.log, execShell: deps.execShell }
        )
      : null;

  return {
    ok: true,
    action: gitResult.action,
    cwd: gitResult.cwd,
    branch,
    baseBranch: gitResult.baseBranch,
    ...(gitResult.branchSource ? { branchSource: gitResult.branchSource } : {}),
    ...(gitResult.action === 'created' ? { createdWorktreePath: gitResult.cwd } : {}),
    ...(branchCreated ? { createdWorktreeBranch: true } : {}),
    repoRoot,
    repoName,
    commit: gitResult.commit,
    ...(copiedFiles.length > 0 ? { copiedFiles } : {}),
    ...(linkedFiles.length > 0 ? { linkedFiles } : {}),
    ...(depsResult ? { deps: depsResult } : {}),
    ...(setupResult ? { setup: setupResult } : {}),
  };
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

async function isBranchSafelyMerged(repoRoot, branch, deps) {
  const headCheck = await deps.execGit(
    ['-C', repoRoot, 'merge-base', '--is-ancestor', `refs/heads/${branch}`, 'HEAD'],
    { allowNonZero: true }
  );
  if (headCheck.exitCode === 0) {
    return true;
  }
  const upstreamCheck = await deps.execGit(
    ['-C', repoRoot, 'rev-parse', '--verify', `refs/heads/${branch}@{upstream}`],
    { allowNonZero: true }
  );
  if (upstreamCheck.exitCode === 0) {
    const mergedUpstream = await deps.execGit(
      [
        '-C',
        repoRoot,
        'merge-base',
        '--is-ancestor',
        `refs/heads/${branch}`,
        `refs/heads/${branch}@{upstream}`,
      ],
      { allowNonZero: true }
    );
    if (mergedUpstream.exitCode === 0) {
      return true;
    }
  }
  return false;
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
      await deps.execGit(['-C', repoRoot, 'worktree', 'prune'], {
        allowNonZero: true,
      });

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
        if (opts.ifExists) {
          let branchDeleted = false;
          if (opts.deleteBranch && opts.branch) {
            const localExists = await gitRefExists(repoRoot, `refs/heads/${opts.branch}`, deps);
            if (localExists) {
              if (!opts.force) {
                const merged = await isBranchSafelyMerged(repoRoot, opts.branch, deps);
                if (!merged) {
                  const reason = `分支 "${opts.branch}" 存在未合并提交`;
                  return {
                    ok: false,
                    needsForce: true,
                    dirty: false,
                    unmergedBranch: true,
                    branch: opts.branch,
                    repoRoot,
                    repoName,
                    reason,
                  };
                }
              }
              const delArgs = [
                '-C',
                repoRoot,
                'branch',
                opts.force ? '-D' : '-d',
                opts.branch,
              ];
              await deps.execGit(delArgs, { forwardStdout: true, forwardStderr: true });
              branchDeleted = true;
            }
          }
          deps.log?.(
            `[git-worktree] worktree 已不存在，跳过删除 (${opts.path ? `path=${opts.path}` : `branch=${opts.branch}`})`
          );
          return {
            ok: true,
            action: 'already_removed',
            removedPath: '',
            branch: opts.branch || '',
            branchDeleted,
            repoRoot,
            repoName,
          };
        }

        throw new Error(
          `未找到匹配的 worktree (${opts.path ? `path=${opts.path}` : `branch=${opts.branch}`})`
        );
      }

      const targetReal = safeRealpath(target.path, fsImpl);
      if (targetReal === safeRealpath(repoRoot, fsImpl)) {
        throw new Error(`不能删除主仓库目录: ${targetReal}`);
      }

      const targetBranch = target.branch || opts.branch || '';

      // Atomic safety check before mutating anything when not forced
      if (!opts.force) {
        let dirtyCount = 0;
        if (fsImpl.existsSync(targetReal)) {
          const statusRes = await deps.execGit(['-C', targetReal, 'status', '--porcelain'], {
            allowNonZero: true,
          });
          if (statusRes.exitCode === 0) {
            const lines = statusRes.stdout
              .replace(/\r\n/g, '\n')
              .split('\n')
              .map((l) => l.trim())
              .filter(Boolean);
            dirtyCount = lines.length;
          }
        }
        const dirty = dirtyCount > 0;

        let unmergedBranch = false;
        if (opts.deleteBranch && targetBranch) {
          const localExists = await gitRefExists(repoRoot, `refs/heads/${targetBranch}`, deps);
          if (localExists) {
            unmergedBranch = !(await isBranchSafelyMerged(repoRoot, targetBranch, deps));
          }
        }

        if (dirty || unmergedBranch) {
          const reason =
            dirty && unmergedBranch
              ? `存在 ${dirtyCount} 处未提交改动，且分支 "${targetBranch}" 有未合并提交`
              : dirty
                ? `存在 ${dirtyCount} 处未提交改动`
                : `分支 "${targetBranch}" 存在未合并提交`;
          deps.log?.(`[git-worktree] 安全检查未通过，需确认强制删除: ${reason}`);
          return {
            ok: false,
            needsForce: true,
            dirty,
            dirtyCount,
            unmergedBranch,
            path: targetReal,
            branch: targetBranch,
            repoRoot,
            repoName,
            reason,
          };
        }
      }

      const removeArgs = ['-C', repoRoot, 'worktree', 'remove'];
      if (opts.force) {
        removeArgs.push('--force');
      }
      removeArgs.push(targetReal);

      deps.log?.(`[git-worktree] 删除 worktree: ${targetReal}`);
      await deps.execGit(removeArgs, { forwardStdout: true, forwardStderr: true });

      let branchDeleted = false;
      if (opts.deleteBranch && targetBranch) {
        const localExists = await gitRefExists(repoRoot, `refs/heads/${targetBranch}`, deps);
        if (localExists) {
          const delArgs = [
            '-C',
            repoRoot,
            'branch',
            opts.force ? '-D' : '-d',
            targetBranch,
          ];
          await deps.execGit(delArgs, { forwardStdout: true, forwardStderr: true });
          branchDeleted = true;
        }
      }

      return {
        ok: true,
        action: 'removed',
        removedPath: targetReal,
        branch: targetBranch,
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
    const exitCode = result.needsForce ? EXIT_CODES.NEEDS_FORCE : EXIT_CODES.OK;
    return { exitCode, result };
  }
  const result = await runEnsureWorktree(opts, deps);
  return { exitCode: EXIT_CODES.OK, result };
}
