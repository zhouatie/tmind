import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const EXIT_CODES = {
  OK: 0,
  ERROR: 1,
  INVALID_INPUT: 2,
};

export const VALID_STRATEGIES = new Set(['merge', 'no-ff', 'squash']);
export const VALID_AI_PROVIDERS = new Set(['agent', 'auto', 't3', 'claude', 'codex', 'custom', 'none']);
export const VALID_DELETE_MODES = new Set(['local', 'local-and-remote', 'keep']);

const LOCK_STALE_ALIVE_MS = 30 * 60_000;
const LOCK_STALE_UNKNOWN_MS = 60_000;
const LOCK_TIMEOUT_MS = 10 * 60_000;

const CONFLICT_BLOCK_RE = /^<{7} .*\r?\n[\s\S]*?^={7}\r?\n[\s\S]*?^>{7} /m;

export function formatHelp() {
  return `git-merge-cli — 将开发分支合并到主干分支（支持 AI 自动解决冲突与合并后清理开发分支）

用法:
  git-merge-cli [merge] [options]

选项:
  --repo, --cwd, -C <dir>       可选：Git 仓库目录或其任意 worktree/子目录（默认当前目录）
  --repo-root <dir>             可选：备用主仓库目录（当 --repo 指向已清理的 worktree 时回退）
  --source, -s <branch>         可选：开发分支名（留空自动取当前目录所在分支）
  --target, -t <branch>         可选：目标主干分支名（留空自动识别 origin/HEAD、main 或 master）
  --strategy <mode>             可选：合并策略：merge（默认）| no-ff | squash
  --ai <provider>               可选：冲突解决 AI：agent | auto（默认，通过统一 agent-cli 调用）| t3 | claude | codex | custom | none
  --ai-profile <profile>        可选：统一 Agent 模型档位（如 coding / balanced / fast，留空走 agent-cli 默认）
  --ai-model <model>            可选：临时指定模型（如 provider/model 或 claude:sonnet，覆盖档位）
  --ai-provider-id <id>         可选：显式指定 T3 Provider 实例 ID
  --ai-option <k=v>             可选：透传给 agent-cli 的模型选项（可重复，如 effort=high）
  --ai-cmd <cmd>                可选：--ai custom 时执行的自定义命令（可通过 GIT_MERGE_* 环境变量获取上下文）
  --ai-prompt <text>            可选：追加给 AI 的额外冲突解决指令或业务上下文
  --delete-source <mode>        可选：合并后清理开发分支：local（默认，含关联 worktree）| local-and-remote | keep
  --keep-branch                 等价于 --delete-source keep
  --pull-target                 可选：合并前先尝试 git pull --ff-only origin <target>
  --push                        可选：合并成功后推送目标分支到 origin
  --message, -m <text>          可选：自定义合并提交信息
  --max-ai-retries <n>          可选：AI 解决冲突后仍有残余时的最大重试次数（默认 1）
  --no-abort-on-fail            可选：冲突解决失败时不自动回滚（保留冲突现场）
  -h, --help                    显示帮助信息
`;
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

export function parseArgs(argv) {
  const args = [...argv];
  let subcommand = 'merge';

  if (args.length > 0 && !args[0].startsWith('-')) {
    const first = args[0].toLowerCase();
    if (first === 'merge') {
      subcommand = 'merge';
      args.shift();
    } else if (first === 'help') {
      return { help: true, subcommand: 'help' };
    }
  }

  const opts = {
    help: false,
    subcommand,
    repo: '',
    repoRootFallback: '',
    source: '',
    target: '',
    strategy: 'merge',
    ai: 'auto',
    aiProfile: '',
    aiModel: '',
    aiProviderId: '',
    aiOptions: [],
    aiCmd: '',
    aiPrompt: '',
    deleteSource: 'local',
    pullTarget: false,
    push: false,
    message: '',
    maxAiRetries: 1,
    abortOnFail: true,
  };

  for (let i = 0; i < args.length; i += 1) {
    const rawToken = args[i];
    if (rawToken === '-h' || rawToken === '--help') {
      opts.help = true;
      return opts;
    }

    let token = rawToken;
    let inlineVal;
    if (rawToken.startsWith('--') && rawToken.includes('=')) {
      const eqIdx = rawToken.indexOf('=');
      token = rawToken.slice(0, eqIdx);
      inlineVal = rawToken.slice(eqIdx + 1);
    }

    const nextValue = () => {
      if (inlineVal !== undefined) {
        return inlineVal;
      }
      if (i + 1 >= args.length) {
        throw new Error(`参数 ${token} 缺少取值`);
      }
      i += 1;
      return args[i];
    };

    if (token === '--repo' || token === '--cwd' || token === '-C') {
      opts.repo = nextValue().trim();
    } else if (token === '--repo-root') {
      opts.repoRootFallback = nextValue().trim();
    } else if (token === '--source' || token === '-s') {
      opts.source = nextValue().trim();
    } else if (token === '--target' || token === '-t') {
      opts.target = nextValue().trim();
    } else if (token === '--strategy') {
      const val = nextValue().trim().toLowerCase();
      if (!VALID_STRATEGIES.has(val)) {
        throw new Error(
          `不支持的 --strategy "${val}"（可选: ${Array.from(VALID_STRATEGIES).join(', ')}）`
        );
      }
      opts.strategy = val;
    } else if (token === '--ai') {
      const val = nextValue().trim().toLowerCase();
      if (!VALID_AI_PROVIDERS.has(val)) {
        throw new Error(
          `不支持的 --ai "${val}"（可选: ${Array.from(VALID_AI_PROVIDERS).join(', ')}）`
        );
      }
      opts.ai = val;
    } else if (token === '--ai-profile') {
      opts.aiProfile = nextValue().trim();
    } else if (token === '--ai-model') {
      opts.aiModel = nextValue().trim();
    } else if (token === '--ai-provider-id' || token === '--ai-provider') {
      opts.aiProviderId = nextValue().trim();
    } else if (token === '--ai-option') {
      opts.aiOptions.push(nextValue().trim());
    } else if (token === '--ai-cmd') {
      opts.aiCmd = nextValue().trim();
    } else if (token === '--ai-prompt') {
      opts.aiPrompt = nextValue().trim();
    } else if (token === '--delete-source') {
      const val = nextValue().trim().toLowerCase();
      if (!VALID_DELETE_MODES.has(val)) {
        throw new Error(
          `不支持的 --delete-source "${val}"（可选: ${Array.from(VALID_DELETE_MODES).join(', ')}）`
        );
      }
      opts.deleteSource = val;
    } else if (token === '--keep-branch') {
      opts.deleteSource = 'keep';
    } else if (token === '--pull-target') {
      opts.pullTarget = true;
    } else if (token === '--push') {
      opts.push = true;
    } else if (token === '--message' || token === '-m') {
      opts.message = nextValue().trim();
    } else if (token === '--max-ai-retries') {
      const n = Number.parseInt(nextValue().trim(), 10);
      if (!Number.isInteger(n) || n < 0 || n > 5) {
        throw new Error('--max-ai-retries 必须是 0 到 5 之间的整数');
      }
      opts.maxAiRetries = n;
    } else if (token === '--no-abort-on-fail') {
      opts.abortOnFail = false;
    } else {
      throw new Error(`不支持的参数: ${rawToken}`);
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
  const lockRoot = options.lockRoot || path.join(os.tmpdir(), 'git-merge-cli-locks');
  const timeoutMs = options.timeoutMs ?? LOCK_TIMEOUT_MS;
  const staleAliveMs = options.staleAliveMs ?? LOCK_STALE_ALIVE_MS;
  const staleUnknownMs = options.staleUnknownMs ?? LOCK_STALE_UNKNOWN_MS;

  fsImpl.mkdirSync(lockRoot, { recursive: true });
  const key = crypto
    .createHash('sha256')
    .update(safeRealpath(gitCommonDir, fsImpl))
    .digest('hex')
    .slice(0, 20);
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
          if (owner.pid && !isProcessAlive(owner.pid)) {
            isStale = true;
          } else if (age > staleAliveMs) {
            isStale = true;
          }
        } else {
          const stat = fsImpl.statSync(lockDir);
          if (Date.now() - stat.mtimeMs > staleUnknownMs) {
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
        throw new Error(`等待仓库合并锁超时 (${lockDir})`);
      }

      await sleep(80 + Math.floor(Math.random() * 80));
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

export async function resolveRepoInfo(rawRepoDir, rawFallbackRoot, deps) {
  const fsImpl = deps.fs || fs;
  const homeDir = deps.homeDir || os.homedir();
  const cwd = deps.cwd || process.cwd();

  let repoDir = path.resolve(expandHome(rawRepoDir || cwd, homeDir));
  if (!fsImpl.existsSync(repoDir) || !fsImpl.statSync(repoDir).isDirectory()) {
    const fallback = rawFallbackRoot
      ? path.resolve(expandHome(rawFallbackRoot, homeDir))
      : '';
    if (fallback && fsImpl.existsSync(fallback) && fsImpl.statSync(fallback).isDirectory()) {
      repoDir = fallback;
    } else {
      throw new Error(`仓库目录不存在或不是目录: ${repoDir}`);
    }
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

  return {
    repoDir: safeRealpath(repoDir, fsImpl),
    repoRoot,
    gitCommonDir,
    isBare,
  };
}

async function refExists(repoDir, ref, deps) {
  const res = await deps.execGit(['-C', repoDir, 'rev-parse', '--verify', '--quiet', ref], {
    allowNonZero: true,
  });
  return res.exitCode === 0;
}

export async function detectTargetBranch(repoDir, deps) {
  const symRes = await deps.execGit(
    ['-C', repoDir, 'symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'],
    { allowNonZero: true }
  );
  if (symRes.exitCode === 0 && symRes.stdout.trim()) {
    const candidate = symRes.stdout.trim().replace(/^origin\//, '');
    if (
      candidate &&
      ((await refExists(repoDir, `refs/heads/${candidate}`, deps)) ||
        (await refExists(repoDir, `refs/remotes/origin/${candidate}`, deps)))
    ) {
      return candidate;
    }
  }

  for (const candidate of ['main', 'master']) {
    if (await refExists(repoDir, `refs/heads/${candidate}`, deps)) {
      return candidate;
    }
  }

  for (const candidate of ['main', 'master']) {
    if (await refExists(repoDir, `refs/remotes/origin/${candidate}`, deps)) {
      return candidate;
    }
  }

  throw new Error('无法自动识别目标主干分支（未找到 origin/HEAD、main 或 master），请通过 --target 指定');
}

export async function detectSourceBranch(repoDir, deps) {
  const res = await deps.execGit(['-C', repoDir, 'branch', '--show-current'], {
    allowNonZero: true,
  });
  const current = res.exitCode === 0 ? res.stdout.trim() : '';
  if (!current) {
    throw new Error(`当前目录 (${repoDir}) 处于 detached HEAD 状态，请通过 --source 指定开发分支`);
  }
  return current;
}

async function getOngoingGitOp(worktreeDir, deps) {
  const fsImpl = deps.fs || fs;
  const markers = [
    ['MERGE_HEAD', '合并 (merge)'],
    ['REBASE_HEAD', '变基 (rebase)'],
    ['CHERRY_PICK_HEAD', '拣选 (cherry-pick)'],
    ['REVERT_HEAD', '回滚 (revert)'],
  ];

  for (const [marker, label] of markers) {
    const res = await deps.execGit(['-C', worktreeDir, 'rev-parse', '--git-path', marker], {
      allowNonZero: true,
    });
    if (res.exitCode !== 0 || !res.stdout.trim()) continue;
    const raw = res.stdout.trim();
    const resolved = path.isAbsolute(raw) ? raw : path.resolve(worktreeDir, raw);
    if (fsImpl.existsSync(resolved)) {
      return label;
    }
  }

  return null;
}

async function getDirtyLines(worktreeDir, deps) {
  const res = await deps.execGit(['-C', worktreeDir, 'status', '--porcelain'], {
    allowNonZero: true,
  });
  if (res.exitCode !== 0) {
    throw new Error(`检查工作区状态失败 (${worktreeDir}): ${(res.stderr || res.stdout).trim()}`);
  }
  return res.stdout
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter(Boolean);
}

async function assertCleanWorktree(worktreeDir, label, deps) {
  const ongoing = await getOngoingGitOp(worktreeDir, deps);
  if (ongoing) {
    throw new Error(`${label} (${worktreeDir}) 存在未完成的 Git ${ongoing} 操作，请先处理`);
  }
  const dirty = await getDirtyLines(worktreeDir, deps);
  if (dirty.length > 0) {
    const preview = dirty.slice(0, 8).join('; ');
    const more = dirty.length > 8 ? ` 等共 ${dirty.length} 项` : '';
    throw new Error(`${label} (${worktreeDir}) 存在未提交改动，请先提交或清理: ${preview}${more}`);
  }
}

export function hasConflictMarkersInContent(bufferOrText) {
  let text;
  if (Buffer.isBuffer(bufferOrText)) {
    const probeLen = Math.min(bufferOrText.length, 8192);
    for (let i = 0; i < probeLen; i += 1) {
      if (bufferOrText[i] === 0) {
        return false; // binary file
      }
    }
    text = bufferOrText.toString('utf-8');
  } else {
    text = String(bufferOrText ?? '');
  }
  return CONFLICT_BLOCK_RE.test(text);
}

export function fileHasConflictMarkers(filePath, fsImpl = fs) {
  if (!fsImpl.existsSync(filePath)) {
    return false;
  }
  const stat = fsImpl.lstatSync(filePath);
  if (!stat.isFile()) {
    return false;
  }
  const buf = fsImpl.readFileSync(filePath);
  return hasConflictMarkersInContent(buf);
}

function hashFileContent(filePath, fsImpl = fs) {
  if (!fsImpl.existsSync(filePath)) return '';
  const stat = fsImpl.lstatSync(filePath);
  if (!stat.isFile()) return '';
  return crypto.createHash('sha256').update(fsImpl.readFileSync(filePath)).digest('hex');
}

async function getUnmergedEntries(mergeCwd, deps) {
  const diffRes = await deps.execGit(['-C', mergeCwd, 'diff', '--name-only', '--diff-filter=U'], {
    allowNonZero: true,
  });
  const unmergedSet = new Set(
    (diffRes.stdout || '')
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
  );

  const statusRes = await deps.execGit(['-C', mergeCwd, 'status', '--porcelain'], {
    allowNonZero: true,
  });
  const statusMap = new Map();
  const unmergedCodes = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
  for (const line of (statusRes.stdout || '').replace(/\r\n/g, '\n').split('\n')) {
    if (line.length < 4) continue;
    const xy = line.slice(0, 2);
    let filePath = line.slice(3).trim();
    if (filePath.includes(' -> ')) {
      filePath = filePath.split(' -> ').pop().trim();
    }
    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      filePath = filePath.slice(1, -1);
    }
    if (unmergedCodes.has(xy)) {
      unmergedSet.add(filePath);
      statusMap.set(filePath, xy);
    }
  }

  return Array.from(unmergedSet).map((file) => ({
    file,
    status: statusMap.get(file) || 'UU',
  }));
}

async function isBinaryAvailable(bin, deps) {
  if (typeof deps.checkBinary === 'function') {
    return Boolean(await deps.checkBinary(bin));
  }
  if (!deps.execCmd) {
    return false;
  }
  const checker = process.platform === 'win32' ? 'where' : 'which';
  const res = await deps.execCmd(checker, [bin], { allowNonZero: true });
  return res.exitCode === 0;
}

export async function resolveAiProvider(requested, aiCmd, deps) {
  const mode = String(requested || 'auto').trim().toLowerCase();
  if (mode === 'none') {
    return 'none';
  }
  if (mode === 'custom') {
    if (!aiCmd || !aiCmd.trim()) {
      throw new Error('选择 --ai custom 时必须同时提供 --ai-cmd 命令');
    }
    return 'custom';
  }
  if (mode === 'agent' || mode === 'auto' || mode === 't3' || mode === 'claude' || mode === 'codex') {
    const ok = await isBinaryAvailable('agent-cli', deps);
    if (!ok) {
      throw new Error(
        '遇到合并冲突，但未检测到统一 Agent CLI "agent-cli"。请先安装：npm install -g ./plugins/tools/agent-cli，或通过 --ai custom --ai-cmd 指定自定义命令'
      );
    }
    return mode === 'auto' ? 'agent' : mode;
  }
  throw new Error(`不支持的 AI 模式: ${mode}`);
}

export function buildConflictPrompt(ctx) {
  const lines = [
    `你正在协助自动化流水线解决 Git 合并冲突。`,
    ``,
    `- 工作目录: ${ctx.mergeCwd}`,
    `- 开发分支 (source): ${ctx.sourceBranch}`,
    `- 目标主干分支 (target): ${ctx.targetBranch}`,
    `- 合并策略: ${ctx.strategy}`,
    ``,
  ];

  if (ctx.attempt > 1) {
    lines.push(
      `【第 ${ctx.attempt} 次尝试 — 请重点处理上次遗留的问题】`,
      ctx.retryReason || '仍有未解决的冲突文件或残留冲突标记。',
      ``
    );
  }

  lines.push(`当前冲突文件列表（含 git status 状态码）：`);
  for (const item of ctx.conflictEntries) {
    lines.push(`- [${item.status}] ${item.file}`);
  }
  lines.push('');

  if (ctx.sourceCommits) {
    lines.push(`开发分支 (${ctx.sourceBranch}) 近期提交摘要：`, ctx.sourceCommits, '');
  }
  if (ctx.targetCommits) {
    lines.push(`目标分支 (${ctx.targetBranch}) 近期提交摘要：`, ctx.targetCommits, '');
  }

  if (ctx.aiPrompt) {
    lines.push(`用户补充说明：`, ctx.aiPrompt, '');
  }

  lines.push(
    `请严格遵循以下规则完成冲突解决：`,
    `1. 逐一检查上述所有冲突文件（必要时可用 git diff / git log 了解两侧修改意图），合理合并双方逻辑，避免误删有效功能。`,
    `2. 彻底清除所有冲突标记（<<<<<<<、|||||||、=======、>>>>>>>），确保文件语法正确、逻辑完整。`,
    `3. 解决每个文件后，立即执行 git add <file>（若冲突结论是删除该文件则执行 git rm <file>），使所有未合并条目全部清零。`,
    `4. 严禁执行 git commit、git push、git merge --abort、git reset --hard 或切换分支；合并提交由外层脚本校验通过后统一完成。`,
    `5. 仅修改与冲突解决直接相关的文件，不要做无关重构。`,
    `6. 这是自动合并流程，请直接做出合理判断并完成文件编辑与 git add，不要向用户提问或等待确认。`
  );

  return lines.join('\n');
}

export function parseAgentJsonOutput(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return null;

  const tryParse = (text) => {
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  };

  const direct = tryParse(trimmed);
  if (direct) return direct;

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].startsWith('{')) {
      const parsed = tryParse(lines[i]);
      if (parsed) return parsed;
    }
  }

  return null;
}

async function invokeAiResolver(provider, ctx, deps) {
  const fsImpl = deps.fs || fs;
  const log = deps.log || (() => {});
  const prompt = buildConflictPrompt(ctx);

  if (typeof deps.runAiResolver === 'function') {
    return deps.runAiResolver({ provider, prompt, ...ctx });
  }

  const baseEnv = { ...process.env };
  delete baseEnv.CLAUDECODE;

  if (provider === 'agent' || provider === 't3' || provider === 'claude' || provider === 'codex') {
    const title = `解决合并冲突: ${ctx.sourceBranch} → ${ctx.targetBranch}`;
    const args = [
      'run',
      '--caller',
      'git-merge',
      '--mode',
      'edit',
      '--cwd',
      ctx.mergeCwd,
      '--title',
      title,
      '--json',
    ];
    if (ctx.gitCommonDir) {
      args.push('--add-dir', ctx.gitCommonDir);
    }
    if (provider !== 'agent') {
      args.push('--backend', provider);
    }
    if (ctx.aiProfile) {
      args.push('--profile', ctx.aiProfile);
    }
    if (ctx.aiProviderId) {
      args.push('--provider', ctx.aiProviderId);
    }
    if (ctx.aiModel) {
      args.push('--model', ctx.aiModel);
    }
    for (const opt of ctx.aiOptions || []) {
      if (opt) args.push('--option', opt);
    }

    const res = await deps.execCmd('agent-cli', args, {
      cwd: ctx.mergeCwd,
      env: baseEnv,
      input: prompt,
      forwardStderr: true,
      allowNonZero: true,
    });

    const parsed = parseAgentJsonOutput(res?.stdout);
    const t3ThreadLink = typeof parsed?.threadLink === 'string' ? parsed.threadLink.trim() : '';
    const t3ThreadId = typeof parsed?.threadId === 'string' ? parsed.threadId.trim() : '';
    const reply = typeof parsed?.reply === 'string' ? parsed.reply.trim() : '';
    const aiProfile = typeof parsed?.profile === 'string' ? parsed.profile.trim() : '';
    const aiModel = typeof parsed?.model === 'string' ? parsed.model.trim() : '';
    const aiBackend = typeof parsed?.backend === 'string' ? parsed.backend.trim() : '';

    if (t3ThreadLink) {
      log(`[git-merge] Agent 会话: ${t3ThreadLink}`);
    }
    if (aiProfile || aiModel) {
      log(
        `[git-merge] Agent 配置: backend=${aiBackend || provider} profile=${aiProfile || 'default'}${aiModel ? ` model=${aiModel}` : ''}`
      );
    }
    if (reply) {
      log(`[git-merge] Agent 回复: ${reply.slice(0, 600)}`);
    } else if (!parsed && res?.stdout?.trim()) {
      log(res.stdout.trim());
    }
    if (res?.exitCode === 2) {
      log('[git-merge] Agent 返回等待输入状态（退出码 2），继续校验当前冲突解决结果...');
    }

    return {
      ...res,
      ...(t3ThreadLink ? { t3ThreadLink } : {}),
      ...(t3ThreadId ? { t3ThreadId } : {}),
      ...(aiProfile ? { aiProfile } : {}),
      ...(aiModel ? { aiModel } : {}),
      ...(aiBackend ? { aiBackend } : {}),
    };
  }

  if (provider === 'custom') {
    if (!deps.execShell) {
      throw new Error('自定义 AI 命令需要 execShell 执行器');
    }
    const promptFile = path.join(
      os.tmpdir(),
      `git-merge-prompt-${process.pid}-${Date.now()}.txt`
    );
    fsImpl.writeFileSync(promptFile, prompt, 'utf-8');
    try {
      const env = {
        ...baseEnv,
        GIT_MERGE_CWD: ctx.mergeCwd,
        GIT_MERGE_REPO_ROOT: ctx.repoRoot,
        GIT_MERGE_SOURCE_BRANCH: ctx.sourceBranch,
        GIT_MERGE_TARGET_BRANCH: ctx.targetBranch,
        GIT_MERGE_STRATEGY: ctx.strategy,
        GIT_MERGE_CONFLICT_FILES: ctx.conflictEntries.map((c) => c.file).join('\n'),
        GIT_MERGE_PROMPT: prompt,
        GIT_MERGE_PROMPT_FILE: promptFile,
      };
      return await deps.execShell(ctx.aiCmd, {
        cwd: ctx.mergeCwd,
        env,
        forwardStdout: true,
        forwardStderr: true,
        allowNonZero: true,
      });
    } finally {
      try {
        fsImpl.rmSync(promptFile, { force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }

  throw new Error(`未知 AI 执行器: ${provider}`);
}

async function abortInProgressMerge(mergeCwd, strategy, deps) {
  if (strategy === 'squash') {
    await deps.execGit(['-C', mergeCwd, 'reset', '--merge'], { allowNonZero: true });
    return;
  }
  const abortRes = await deps.execGit(['-C', mergeCwd, 'merge', '--abort'], {
    allowNonZero: true,
  });
  if (abortRes.exitCode !== 0) {
    await deps.execGit(['-C', mergeCwd, 'reset', '--merge'], { allowNonZero: true });
  }
}

async function hasMergeHead(mergeCwd, deps) {
  const res = await deps.execGit(['-C', mergeCwd, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'], {
    allowNonZero: true,
  });
  return res.exitCode === 0;
}

function isPathInside(childPath, parentPath, fsImpl = fs) {
  const childReal = safeRealpath(childPath, fsImpl);
  const parentReal = safeRealpath(parentPath, fsImpl);
  const rel = path.relative(parentReal, childReal);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export async function runMerge(opts, deps) {
  const fsImpl = deps.fs || fs;
  const log = deps.log || (() => {});

  const strategy = opts.strategy || 'merge';
  const aiMode = opts.ai || 'auto';
  const deleteSource = opts.deleteSource || 'local';
  const maxAiRetries = opts.maxAiRetries ?? 1;
  const abortOnFail = opts.abortOnFail !== false;

  const repoInfo = await resolveRepoInfo(opts.repo, opts.repoRootFallback, deps);
  const { repoDir, repoRoot, gitCommonDir, isBare } = repoInfo;

  return withRepoLock(
    gitCommonDir,
    async () => {
      await deps.execGit(['-C', repoRoot, 'worktree', 'prune'], { allowNonZero: true });

      const sourceBranch = opts.source || (await detectSourceBranch(repoDir, deps));
      const targetBranch = opts.target || (await detectTargetBranch(repoRoot, deps));

      if (sourceBranch === targetBranch) {
        throw new Error(`开发分支与目标主干分支相同 (${sourceBranch})，无需合并`);
      }

      if (!(await refExists(repoRoot, `refs/heads/${sourceBranch}`, deps))) {
        throw new Error(`开发分支不存在: ${sourceBranch}`);
      }

      if (!(await refExists(repoRoot, `refs/heads/${targetBranch}`, deps))) {
        if (await refExists(repoRoot, `refs/remotes/origin/${targetBranch}`, deps)) {
          log(`[git-merge] 本地缺少 ${targetBranch}，基于 origin/${targetBranch} 创建本地追踪分支`);
          await deps.execGit([
            '-C',
            repoRoot,
            'branch',
            '--track',
            targetBranch,
            `origin/${targetBranch}`,
          ]);
        } else {
          throw new Error(`目标主干分支不存在: ${targetBranch}`);
        }
      }

      const wtListRes = await deps.execGit(['-C', repoRoot, 'worktree', 'list', '--porcelain']);
      const worktrees = parseWorktreeListPorcelain(wtListRes.stdout);

      const sourceWorktree = worktrees.find((wt) => !wt.bare && wt.branch === sourceBranch);
      const targetWorktree = worktrees.find((wt) => !wt.bare && wt.branch === targetBranch);

      // Safety check: ensure source worktree has no uncommitted work before merging/deleting
      if (sourceWorktree && fsImpl.existsSync(sourceWorktree.path)) {
        await assertCleanWorktree(sourceWorktree.path, `开发分支 (${sourceBranch}) 工作区`, deps);
      }

      let mergeCwd = '';
      let usingTempWorktree = false;
      let checkedOutTargetInMain = false;
      let finalCwd = repoRoot;

      if (targetWorktree && fsImpl.existsSync(targetWorktree.path)) {
        await assertCleanWorktree(targetWorktree.path, `主干分支 (${targetBranch}) 工作区`, deps);
        mergeCwd = safeRealpath(targetWorktree.path, fsImpl);
        finalCwd = mergeCwd;
      } else if (
        !isBare &&
        sourceWorktree &&
        safeRealpath(sourceWorktree.path, fsImpl) === repoRoot
      ) {
        // Single-repo checkout currently on sourceBranch -> switch main repo to targetBranch
        log(`[git-merge] 切换主仓库到主干分支 ${targetBranch}`);
        await deps.execGit(['-C', repoRoot, 'checkout', targetBranch]);
        mergeCwd = repoRoot;
        finalCwd = repoRoot;
        checkedOutTargetInMain = true;
      } else {
        // Create an isolated temporary worktree for targetBranch without touching main repo's current branch
        const tempDir = fsImpl.mkdtempSync(path.join(os.tmpdir(), 'git-merge-cli-wt-'));
        fsImpl.rmSync(tempDir, { recursive: true, force: true });
        log(`[git-merge] 创建临时工作树合并到 ${targetBranch}: ${tempDir}`);
        await deps.execGit(['-C', repoRoot, 'worktree', 'add', tempDir, targetBranch]);
        mergeCwd = safeRealpath(tempDir, fsImpl);
        usingTempWorktree = true;
        finalCwd = repoRoot;
      }

      let hadConflicts = false;
      let conflictFiles = [];
      let usedAiResolver = null;
      let aiThreadLink = '';
      let aiProfile = '';
      let aiModel = '';
      let aiAttempts = 0;
      let action = 'merged';
      let mergeCommit = '';
      let pushed = false;
      let mergeSucceeded = false;

      try {
        if (opts.pullTarget) {
          const hasOrigin =
            (
              await deps.execGit(['-C', repoRoot, 'remote', 'get-url', 'origin'], {
                allowNonZero: true,
              })
            ).exitCode === 0;
          if (hasOrigin) {
            const remoteHasTarget =
              (await refExists(repoRoot, `refs/remotes/origin/${targetBranch}`, deps)) ||
              Boolean(
                (
                  await deps.execGit(
                    ['-C', repoRoot, 'ls-remote', '--heads', 'origin', targetBranch],
                    { allowNonZero: true }
                  )
                ).stdout.trim()
              );
            if (remoteHasTarget) {
              log(`[git-merge] 拉取最新 origin/${targetBranch} (--ff-only)`);
              await deps.execGit(['-C', mergeCwd, 'pull', '--ff-only', 'origin', targetBranch]);
            } else {
              log(`[git-merge] 远程 origin 不存在分支 ${targetBranch}，跳过 pull`);
            }
          } else {
            log('[git-merge] 未配置远程 origin，跳过 pull');
          }
        }

        const targetHeadBefore = (
          await deps.execGit(['-C', mergeCwd, 'rev-parse', 'HEAD'])
        ).stdout.trim();
        const sourceHead = (
          await deps.execGit(['-C', repoRoot, 'rev-parse', `refs/heads/${sourceBranch}`])
        ).stdout.trim();

        const ancestorRes = await deps.execGit(
          ['-C', mergeCwd, 'merge-base', '--is-ancestor', sourceHead, targetHeadBefore],
          { allowNonZero: true }
        );

        if (ancestorRes.exitCode === 0) {
          action = 'already-merged';
          mergeCommit = targetHeadBefore;
          log(`[git-merge] 分支 ${sourceBranch} 的提交已全部包含在 ${targetBranch} 中，无需重复合并`);
        } else {
          log(`[git-merge] 开始合并 ${sourceBranch} -> ${targetBranch} (策略: ${strategy})`);

          const mergeArgs = ['-C', mergeCwd, 'merge'];
          if (strategy === 'no-ff') {
            mergeArgs.push('--no-ff');
          } else if (strategy === 'squash') {
            mergeArgs.push('--squash');
          }
          if (opts.message && strategy !== 'squash') {
            mergeArgs.push('-m', opts.message);
          }
          mergeArgs.push(sourceBranch);

          const mergeRes = await deps.execGit(mergeArgs, { allowNonZero: true });
          const defaultCommitMsg =
            opts.message || `Merge branch '${sourceBranch}' into ${targetBranch}`;

          if (mergeRes.exitCode === 0) {
            if (strategy === 'squash') {
              const stagedRes = await deps.execGit(
                ['-C', mergeCwd, 'diff', '--cached', '--quiet'],
                { allowNonZero: true }
              );
              if (stagedRes.exitCode !== 0) {
                await deps.execGit(['-C', mergeCwd, 'commit', '-m', defaultCommitMsg]);
              }
            }
            mergeCommit = (
              await deps.execGit(['-C', mergeCwd, 'rev-parse', 'HEAD'])
            ).stdout.trim();
            log(`[git-merge] 合并成功（无冲突），提交: ${mergeCommit.slice(0, 8)}`);
          } else {
            const initialConflicts = await getUnmergedEntries(mergeCwd, deps);
            if (initialConflicts.length === 0) {
              const detail = (mergeRes.stderr || mergeRes.stdout).trim();
              throw new Error(`git merge 失败: ${detail || `退出码 ${mergeRes.exitCode}`}`);
            }

            hadConflicts = true;
            conflictFiles = initialConflicts.map((c) => c.file);
            log(
              `[git-merge] 检测到 ${conflictFiles.length} 个冲突文件: ${conflictFiles.join(', ')}`
            );

            const provider = await resolveAiProvider(aiMode, opts.aiCmd, deps);
            if (provider === 'none') {
              if (abortOnFail) {
                await abortInProgressMerge(mergeCwd, strategy, deps);
              }
              throw new Error(
                `合并存在冲突且已禁用 AI 自动解决，冲突文件: ${conflictFiles.join(', ')}`
              );
            }

            usedAiResolver = provider;

            const sourceCommits = (
              await deps.execGit(
                [
                  '-C',
                  mergeCwd,
                  'log',
                  '--oneline',
                  '-n',
                  '10',
                  `${targetHeadBefore}..${sourceHead}`,
                ],
                { allowNonZero: true }
              )
            ).stdout.trim();
            const targetCommits = (
              await deps.execGit(
                [
                  '-C',
                  mergeCwd,
                  'log',
                  '--oneline',
                  '-n',
                  '10',
                  `${sourceHead}..${targetHeadBefore}`,
                ],
                { allowNonZero: true }
              )
            ).stdout.trim();

            const conflictedSnapshots = new Map();
            for (const rel of conflictFiles) {
              conflictedSnapshots.set(rel, hashFileContent(path.join(mergeCwd, rel), fsImpl));
            }

            const totalAttempts = 1 + maxAiRetries;
            let resolvedAndCommitted = false;
            let currentEntries = initialConflicts;
            let retryReason = '';

            for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
              aiAttempts = attempt;
              log(
                `[git-merge] 调用 AI (${provider}) 解决冲突（第 ${attempt}/${totalAttempts} 次）...`
              );

              const aiRes = await invokeAiResolver(
                provider,
                {
                  mergeCwd,
                  repoRoot,
                  gitCommonDir,
                  sourceBranch,
                  targetBranch,
                  strategy,
                  conflictEntries: currentEntries,
                  sourceCommits,
                  targetCommits,
                  aiPrompt: opts.aiPrompt,
                  aiProfile: opts.aiProfile,
                  aiModel: opts.aiModel,
                  aiProviderId: opts.aiProviderId,
                  aiOptions: opts.aiOptions,
                  aiCmd: opts.aiCmd,
                  attempt,
                  retryReason,
                },
                deps
              );

              if (aiRes && aiRes.t3ThreadLink) {
                aiThreadLink = aiRes.t3ThreadLink;
              }
              if (aiRes && aiRes.aiBackend) {
                usedAiResolver = aiRes.aiBackend;
              }
              if (aiRes && aiRes.aiProfile) {
                aiProfile = aiRes.aiProfile;
              }
              if (aiRes && aiRes.aiModel) {
                aiModel = aiRes.aiModel;
              }

              if (aiRes && aiRes.exitCode !== 0) {
                log(`[git-merge] AI (${provider}) 返回非零退出码: ${aiRes.exitCode}`);
              }

              // Check if AI already committed cleanly
              const headNow = (
                await deps.execGit(['-C', mergeCwd, 'rev-parse', 'HEAD'])
              ).stdout.trim();
              const mergeHeadActive = await hasMergeHead(mergeCwd, deps);
              let remaining = await getUnmergedEntries(mergeCwd, deps);

              // Auto-stage any remaining unmerged file that AI clearly edited/deleted and removed all conflict markers from
              if (remaining.length > 0) {
                for (const item of remaining) {
                  const fullPath = path.join(mergeCwd, item.file);
                  const oldHash = conflictedSnapshots.get(item.file);
                  if (!fsImpl.existsSync(fullPath)) {
                    if (oldHash) {
                      log(
                        `[git-merge] 检测到冲突文件已被 AI 删除但未暂存，自动执行 git rm: ${item.file}`
                      );
                      await deps.execGit(['-C', mergeCwd, 'rm', '-f', '--', item.file], {
                        allowNonZero: true,
                      });
                    }
                    continue;
                  }
                  const stat = fsImpl.lstatSync(fullPath);
                  if (!stat.isFile()) continue;
                  const newHash = hashFileContent(fullPath, fsImpl);
                  if (newHash && newHash !== oldHash && !fileHasConflictMarkers(fullPath, fsImpl)) {
                    log(`[git-merge] 检测到已清理冲突标记但未暂存的文件，自动执行 git add: ${item.file}`);
                    await deps.execGit(['-C', mergeCwd, 'add', '--', item.file]);
                  }
                }
                remaining = await getUnmergedEntries(mergeCwd, deps);
              }

              // Scan all initially conflicted files for leftover conflict markers
              const filesWithMarkers = conflictFiles.filter((rel) =>
                fileHasConflictMarkers(path.join(mergeCwd, rel), fsImpl)
              );

              if (strategy !== 'squash' && !mergeHeadActive) {
                // Either AI already committed the merge, or AI aborted the merge!
                const isAnc =
                  headNow !== targetHeadBefore &&
                  (
                    await deps.execGit(
                      ['-C', mergeCwd, 'merge-base', '--is-ancestor', sourceHead, headNow],
                      { allowNonZero: true }
                    )
                  ).exitCode === 0;
                const dirtyNow = await getDirtyLines(mergeCwd, deps);

                if (isAnc && remaining.length === 0 && filesWithMarkers.length === 0 && dirtyNow.length === 0) {
                  mergeCommit = headNow;
                  resolvedAndCommitted = true;
                  log(`[git-merge] AI 已完成冲突解决并提交，提交: ${mergeCommit.slice(0, 8)}`);
                  break;
                }

                throw new Error(
                  `AI 执行过程中意外中断或回滚了合并状态（MERGE_HEAD 已丢失，未产生有效合并提交）`
                );
              }

              if (remaining.length === 0 && filesWithMarkers.length === 0) {
                if (strategy === 'squash' && headNow !== targetHeadBefore) {
                  const dirtyNow = await getDirtyLines(mergeCwd, deps);
                  if (dirtyNow.length === 0) {
                    mergeCommit = headNow;
                    resolvedAndCommitted = true;
                    log(`[git-merge] AI 已完成 squash 冲突解决并提交，提交: ${mergeCommit.slice(0, 8)}`);
                    break;
                  }
                }

                // Commit the resolved merge!
                log(`[git-merge] 所有冲突已校验清零，正在提交合并结果...`);
                if (strategy === 'squash') {
                  const stagedRes = await deps.execGit(
                    ['-C', mergeCwd, 'diff', '--cached', '--quiet'],
                    { allowNonZero: true }
                  );
                  if (stagedRes.exitCode !== 0) {
                    await deps.execGit(['-C', mergeCwd, 'commit', '-m', defaultCommitMsg]);
                  } else {
                    log(`[git-merge] squash 解决冲突后与目标分支无净差异，跳过空提交`);
                  }
                } else if (opts.message) {
                  await deps.execGit(['-C', mergeCwd, 'commit', '-m', opts.message]);
                } else {
                  await deps.execGit(['-C', mergeCwd, 'commit', '--no-edit']);
                }
                mergeCommit = (
                  await deps.execGit(['-C', mergeCwd, 'rev-parse', 'HEAD'])
                ).stdout.trim();
                resolvedAndCommitted = true;
                log(`[git-merge] AI 冲突解决并合并成功，提交: ${mergeCommit.slice(0, 8)}`);
                break;
              }

              const issues = [];
              if (remaining.length > 0) {
                issues.push(`未解决/未暂存的冲突文件: ${remaining.map((r) => r.file).join(', ')}`);
              }
              if (filesWithMarkers.length > 0) {
                issues.push(`仍残留冲突标记的文件: ${filesWithMarkers.join(', ')}`);
              }
              retryReason = issues.join('；');

              if (attempt < totalAttempts) {
                log(`[git-merge] 第 ${attempt} 次校验未通过（${retryReason}），准备重试...`);
                const nextEntryMap = new Map(remaining.map((r) => [r.file, r]));
                for (const rel of filesWithMarkers) {
                  if (!nextEntryMap.has(rel)) {
                    nextEntryMap.set(rel, { file: rel, status: 'UU' });
                  }
                }
                currentEntries = Array.from(nextEntryMap.values());
              } else {
                throw new Error(`AI 解决冲突未完成：${retryReason}`);
              }
            }

            if (!resolvedAndCommitted) {
              throw new Error('AI 未能完成冲突解决与合并');
            }
          }
        }

        if (opts.push) {
          log(`[git-merge] 推送主干分支 ${targetBranch} 到 origin`);
          await deps.execGit(['-C', mergeCwd, 'push', 'origin', targetBranch]);
          pushed = true;
        }
        mergeSucceeded = true;
      } catch (err) {
        if (abortOnFail && !usingTempWorktree) {
          await abortInProgressMerge(mergeCwd, strategy, deps);
          if (checkedOutTargetInMain) {
            await deps.execGit(['-C', repoRoot, 'checkout', sourceBranch], {
              allowNonZero: true,
            });
          }
        } else if (!abortOnFail && usingTempWorktree && mergeCwd) {
          log(`[git-merge] 已保留临时冲突现场工作区: ${mergeCwd}`);
        }
        throw err;
      } finally {
        if (usingTempWorktree && mergeCwd && (mergeSucceeded || abortOnFail)) {
          try {
            if (isPathInside(process.cwd(), mergeCwd, fsImpl)) {
              process.chdir(repoRoot);
            }
          } catch {
            // ignore chdir error
          }
          await deps.execGit(['-C', repoRoot, 'worktree', 'remove', '--force', mergeCwd], {
            allowNonZero: true,
          });
          if (fsImpl.existsSync(mergeCwd)) {
            fsImpl.rmSync(mergeCwd, { recursive: true, force: true });
          }
        }
      }

      // Post-merge cleanup: remove source worktree (if linked) and delete source branch
      let sourceWorktreeRemoved = false;
      let removedWorktreePath = '';
      let sourceBranchDeleted = false;
      let remoteBranchDeleted = false;

      if (deleteSource === 'local' || deleteSource === 'local-and-remote') {
        const refreshedWtRes = await deps.execGit([
          '-C',
          repoRoot,
          'worktree',
          'list',
          '--porcelain',
        ]);
        const refreshedWorktrees = parseWorktreeListPorcelain(refreshedWtRes.stdout);
        const currentSourceWt = refreshedWorktrees.find(
          (wt) => !wt.bare && wt.branch === sourceBranch
        );

        if (currentSourceWt) {
          const wtReal = safeRealpath(currentSourceWt.path, fsImpl);
          if (wtReal === repoRoot) {
            // Rare case: target was in a linked worktree while main repo held sourceBranch.
            // Detach HEAD in main repo so sourceBranch can be deleted safely.
            log(`[git-merge] 主仓库当前检出 ${sourceBranch}，分离 HEAD 以便删除开发分支`);
            await deps.execGit(['-C', repoRoot, 'checkout', '--detach', 'HEAD']);
          } else {
            try {
              if (isPathInside(process.cwd(), wtReal, fsImpl)) {
                process.chdir(repoRoot);
              }
            } catch {
              // ignore chdir error
            }
            log(`[git-merge] 清理开发分支关联的 Worktree: ${wtReal}`);
            await deps.execGit(['-C', repoRoot, 'worktree', 'remove', wtReal]);
            sourceWorktreeRemoved = true;
            removedWorktreePath = wtReal;
          }
        }

        if (strategy !== 'squash') {
          const mergedCheck = await deps.execGit(
            [
              '-C',
              repoRoot,
              'merge-base',
              '--is-ancestor',
              `refs/heads/${sourceBranch}`,
              `refs/heads/${targetBranch}`,
            ],
            { allowNonZero: true }
          );
          if (mergedCheck.exitCode !== 0) {
            throw new Error(
              `安全校验失败：开发分支 ${sourceBranch} 尚未成为 ${targetBranch} 的祖先提交，拒绝删除`
            );
          }
        }
        log(`[git-merge] 删除本地开发分支: ${sourceBranch}`);
        await deps.execGit(['-C', repoRoot, 'branch', '-D', sourceBranch]);
        sourceBranchDeleted = true;

        if (deleteSource === 'local-and-remote') {
          const remoteCheck = await deps.execGit(
            ['-C', repoRoot, 'ls-remote', '--heads', 'origin', sourceBranch],
            { allowNonZero: true }
          );
          if (remoteCheck.exitCode === 0 && remoteCheck.stdout.trim()) {
            log(`[git-merge] 删除远程开发分支: origin/${sourceBranch}`);
            await deps.execGit(['-C', repoRoot, 'push', 'origin', '--delete', sourceBranch]);
            remoteBranchDeleted = true;
          } else {
            log(`[git-merge] 远程 origin 不存在分支 ${sourceBranch}，跳过远程删除`);
          }
        }
      }

      return {
        ok: true,
        action,
        repoRoot,
        cwd: finalCwd,
        sourceBranch,
        targetBranch,
        strategy,
        mergeCommit,
        hadConflicts,
        conflictFiles,
        aiResolver: usedAiResolver,
        ...(aiThreadLink ? { aiThreadLink } : {}),
        ...(aiProfile ? { aiProfile } : {}),
        ...(aiModel ? { aiModel } : {}),
        aiAttempts,
        pushed,
        sourceWorktreeRemoved,
        ...(removedWorktreePath ? { removedWorktreePath } : {}),
        sourceBranchDeleted,
        remoteBranchDeleted,
      };
    },
    {
      fs: fsImpl,
      lockRoot: deps.lockRoot,
      timeoutMs: deps.lockTimeoutMs,
    }
  );
}

export async function runCommand(opts, deps) {
  if (opts.subcommand === 'merge') {
    const result = await runMerge(opts, deps);
    return { exitCode: EXIT_CODES.OK, result };
  }
  throw new Error(`未知子命令: ${opts.subcommand}`);
}
