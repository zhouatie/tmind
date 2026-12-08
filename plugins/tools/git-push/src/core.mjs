import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const EXIT_CODES = {
  OK: 0,
  ERROR: 1,
  INVALID_INPUT: 2,
};

export const VALID_FORCE_MODES = new Set(['none', 'force-with-lease', 'force']);
export const VALID_TAG_MODES = new Set(['none', 'follow', 'all']);
export const VALID_IF_UP_TO_DATE = new Set(['skip', 'fail']);

export function formatHelp() {
  return `git-push-cli — 将本地分支推送到远程仓库（支持上游关联、安全强推、标签与结构化 JSON 输出）

用法:
  git-push-cli [push] [options]

选项:
  --repo, --cwd, -C <dir>       可选：Git 仓库目录或其任意 worktree/子目录（默认当前目录）
  --repo-root <dir>             可选：备用主仓库目录（当 --repo 指向已清理的 worktree 时回退）
  --remote, -r <name>           可选：远程仓库名（留空自动识别 branch.<name>.pushRemote / remote.pushDefault / upstream / origin）
  --branch, -b <branch>         可选：要推送的本地分支名（留空推送当前所在分支）
  --remote-branch <branch>      可选：远程目标分支名（留空与本地分支同名）
  --set-upstream, -u            默认开启：推送时自动建立上游跟踪关联
  --no-set-upstream             关闭自动建立上游跟踪关联
  --force-mode <mode>           可选：强推策略：none（默认，常规推送）| force-with-lease | force
  --force-with-lease            等价于 --force-mode force-with-lease
  --force, -f                   等价于 --force-mode force
  --tags [mode]                 可选：标签推送策略：none（默认）| follow（--follow-tags）| all（--tags）；不带值时等价于 all
  --follow-tags                 等价于 --tags follow
  --if-up-to-date <mode>        可选：远程已是最新时的处理：skip（默认，跳过并返回 0）| fail（报错返回非 0）
  --no-verify                   可选：跳过 pre-push Git 钩子
  --atomic                      可选：启用原子推送（git push --atomic）
  --dry-run, -n                 可选：仅演练推送（git push --dry-run），不修改远端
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
  let subcommand = 'push';

  if (args.length > 0 && !args[0].startsWith('-')) {
    const first = args[0].toLowerCase();
    if (first === 'push') {
      subcommand = 'push';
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
    remote: '',
    branch: '',
    remoteBranch: '',
    setUpstream: true,
    forceMode: 'none',
    tags: 'none',
    ifUpToDate: 'skip',
    noVerify: false,
    atomic: false,
    dryRun: false,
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
    } else if (token === '--remote' || token === '-r') {
      opts.remote = nextValue().trim();
    } else if (token === '--branch' || token === '-b') {
      opts.branch = nextValue().trim();
    } else if (token === '--remote-branch') {
      opts.remoteBranch = nextValue().trim();
    } else if (token === '--set-upstream' || token === '-u') {
      opts.setUpstream = true;
    } else if (token === '--no-set-upstream') {
      opts.setUpstream = false;
    } else if (token === '--force-mode') {
      const val = nextValue().trim().toLowerCase();
      if (!VALID_FORCE_MODES.has(val)) {
        throw new Error(
          `不支持的 --force-mode "${val}"（可选: ${Array.from(VALID_FORCE_MODES).join(', ')}）`
        );
      }
      opts.forceMode = val;
    } else if (token === '--force-with-lease') {
      opts.forceMode = 'force-with-lease';
    } else if (token === '--force' || token === '-f') {
      opts.forceMode = 'force';
    } else if (token === '--tags') {
      if (inlineVal !== undefined) {
        const val = inlineVal.trim().toLowerCase();
        if (!VALID_TAG_MODES.has(val)) {
          throw new Error(
            `不支持的 --tags "${val}"（可选: ${Array.from(VALID_TAG_MODES).join(', ')}）`
          );
        }
        opts.tags = val;
      } else if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        const val = args[i + 1].trim().toLowerCase();
        if (!VALID_TAG_MODES.has(val)) {
          throw new Error(
            `不支持的 --tags "${val}"（可选: ${Array.from(VALID_TAG_MODES).join(', ')}）`
          );
        }
        i += 1;
        opts.tags = val;
      } else {
        opts.tags = 'all';
      }
    } else if (token === '--follow-tags') {
      opts.tags = 'follow';
    } else if (token === '--if-up-to-date') {
      const val = nextValue().trim().toLowerCase();
      if (!VALID_IF_UP_TO_DATE.has(val)) {
        throw new Error(
          `不支持的 --if-up-to-date "${val}"（可选: ${Array.from(VALID_IF_UP_TO_DATE).join(', ')}）`
        );
      }
      opts.ifUpToDate = val;
    } else if (token === '--no-verify') {
      opts.noVerify = true;
    } else if (token === '--atomic') {
      opts.atomic = true;
    } else if (token === '--dry-run' || token === '-n') {
      opts.dryRun = true;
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
      }
    }

    if (entry.path) {
      entries.push(entry);
    }
  }

  return entries;
}

export function sanitizeRemoteUrl(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!url) return '';
  if (/^https?:\/\//i.test(url)) {
    try {
      const parsed = new URL(url);
      if (parsed.username || parsed.password) {
        parsed.username = '';
        parsed.password = '';
        return parsed.toString();
      }
      return url;
    } catch {
      return url.replace(/^(https?:\/\/)[^/@]+@/i, '$1');
    }
  }
  return url;
}

export function deriveRemoteWebUrl(rawUrl, remoteBranch = '') {
  const sanitized = sanitizeRemoteUrl(rawUrl);
  if (!sanitized) return '';

  let host = '';
  let repoPath = '';

  const scpMatch = sanitized.match(/^(?:[^@\s]+@)?([a-zA-Z0-9.-]+):([^\s]+)$/);
  if (scpMatch && !/^https?:\/\//i.test(sanitized) && !/^ssh:\/\//i.test(sanitized) && !/^file:\/\//i.test(sanitized) && !path.isAbsolute(sanitized)) {
    host = scpMatch[1];
    repoPath = scpMatch[2];
  } else if (/^(?:https?|ssh):\/\//i.test(sanitized)) {
    try {
      const parsed = new URL(sanitized);
      host = parsed.hostname;
      repoPath = parsed.pathname.replace(/^\/+/, '');
    } catch {
      return '';
    }
  } else {
    return '';
  }

  if (!host || !repoPath) return '';
  repoPath = repoPath.replace(/\.git$/i, '').replace(/\/+$/, '');
  if (!repoPath.includes('/')) return '';

  const baseUrl = `https://${host}/${repoPath}`;
  if (!remoteBranch) {
    return baseUrl;
  }

  const encodedBranch = remoteBranch
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');

  const lowerHost = host.toLowerCase();
  if (lowerHost.includes('gitlab')) {
    return `${baseUrl}/-/tree/${encodedBranch}`;
  }
  if (lowerHost.includes('bitbucket')) {
    return `${baseUrl}/src/${encodedBranch}`;
  }
  return `${baseUrl}/tree/${encodedBranch}`;
}

export function extractPullRequestUrl(stderrText) {
  if (!stderrText || typeof stderrText !== 'string') return '';
  const match = stderrText.match(
    /https?:\/\/[^\s"'<>]+\/(?:pull\/new|merge_requests\/new|pull-requests\/new|compare)\/[^\s"'<>]*/i
  );
  return match ? match[0].replace(/[.,;)]+$/, '') : '';
}

const PORCELAIN_FLAG_STATUS = {
  ' ': 'updated',
  '+': 'forced',
  '*': 'created',
  '-': 'deleted',
  '=': 'up-to-date',
  '!': 'rejected',
};

export function parsePushPorcelain(stdoutText) {
  if (!stdoutText || typeof stdoutText !== 'string') {
    return { destination: '', refs: [] };
  }

  let destination = '';
  const refs = [];

  for (const rawLine of stdoutText.replace(/\r\n/g, '\n').split('\n')) {
    if (!rawLine || rawLine === 'Done') continue;
    if (rawLine.startsWith('To ')) {
      destination = rawLine.slice(3).trim();
      continue;
    }

    const match = rawLine.match(/^([ +*\-!=])\t([^\t]+)\t?(.*)$/);
    if (!match) continue;

    const flag = match[1];
    const refSpec = match[2];
    const summary = (match[3] || '').trim();
    const colonIdx = refSpec.indexOf(':');
    const from = colonIdx >= 0 ? refSpec.slice(0, colonIdx) : refSpec;
    const to = colonIdx >= 0 ? refSpec.slice(colonIdx + 1) : '';

    refs.push({
      flag,
      status: PORCELAIN_FLAG_STATUS[flag] || 'unknown',
      from,
      to,
      summary,
    });
  }

  return { destination, refs };
}

export async function resolveRepoInfo(rawRepoDir, rawFallbackRoot, deps) {
  const fsImpl = deps.fs || fs;
  const homeDir = deps.homeDir || os.homedir();
  const cwd = deps.cwd || process.cwd();

  let candidateDir = path.resolve(expandHome(rawRepoDir || cwd, homeDir));
  if (!fsImpl.existsSync(candidateDir) || !fsImpl.statSync(candidateDir).isDirectory()) {
    const fallback = rawFallbackRoot
      ? path.resolve(expandHome(rawFallbackRoot, homeDir))
      : '';
    if (fallback && fsImpl.existsSync(fallback) && fsImpl.statSync(fallback).isDirectory()) {
      candidateDir = fallback;
    } else {
      throw new Error(`仓库目录不存在或不是目录: ${candidateDir}`);
    }
  }

  const commonRes = await deps.execGit(['-C', candidateDir, 'rev-parse', '--git-common-dir'], {
    allowNonZero: true,
  });
  if (commonRes.exitCode !== 0 || !commonRes.stdout.trim()) {
    throw new Error(`目录不是有效的 Git 仓库: ${candidateDir}`);
  }

  const rawCommonDir = commonRes.stdout.trim();
  const gitCommonDir = safeRealpath(
    path.isAbsolute(rawCommonDir) ? rawCommonDir : path.resolve(candidateDir, rawCommonDir),
    fsImpl
  );

  const bareRes = await deps.execGit(['-C', candidateDir, 'rev-parse', '--is-bare-repository'], {
    allowNonZero: true,
  });
  const isBare = bareRes.stdout.trim() === 'true';

  let worktreeRoot = safeRealpath(candidateDir, fsImpl);
  if (!isBare) {
    const topRes = await deps.execGit(['-C', candidateDir, 'rev-parse', '--show-toplevel'], {
      allowNonZero: true,
    });
    if (topRes.exitCode === 0 && topRes.stdout.trim()) {
      worktreeRoot = safeRealpath(topRes.stdout.trim(), fsImpl);
    }
  }

  const listRes = await deps.execGit(['-C', worktreeRoot, 'worktree', 'list', '--porcelain'], {
    allowNonZero: true,
  });
  const worktrees = listRes.exitCode === 0 ? parseWorktreeListPorcelain(listRes.stdout) : [];

  let repoRoot = worktreeRoot;
  if (worktrees.length > 0 && !worktrees[0].bare) {
    repoRoot = safeRealpath(worktrees[0].path, fsImpl);
  } else if (isBare) {
    repoRoot = gitCommonDir;
  } else if (path.basename(gitCommonDir) === '.git') {
    repoRoot = safeRealpath(path.dirname(gitCommonDir), fsImpl);
  }

  const branchRes = await deps.execGit(
    ['-C', worktreeRoot, 'symbolic-ref', '--quiet', '--short', 'HEAD'],
    { allowNonZero: true }
  );
  let currentBranch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : '';
  if (!currentBranch) {
    const revBranch = await deps.execGit(['-C', worktreeRoot, 'rev-parse', '--abbrev-ref', 'HEAD'], {
      allowNonZero: true,
    });
    if (
      revBranch.exitCode === 0 &&
      revBranch.stdout.trim() &&
      revBranch.stdout.trim() !== 'HEAD'
    ) {
      currentBranch = revBranch.stdout.trim();
    }
  }

  return {
    worktreeRoot,
    repoRoot,
    gitCommonDir,
    isBare,
    currentBranch,
  };
}

async function getGitConfig(repoDir, key, deps) {
  const res = await deps.execGit(['-C', repoDir, 'config', '--get', key], {
    allowNonZero: true,
  });
  return res.exitCode === 0 ? res.stdout.trim() : '';
}

function looksLikeRemoteUrl(value) {
  return (
    /^(?:https?|ssh|git|file):\/\//i.test(value) ||
    /^[^@\s]+@[^:\s]+:[^\s]+$/.test(value) ||
    value.startsWith('/') ||
    value.startsWith('./') ||
    value.startsWith('../')
  );
}

export async function resolveRemote(repoDir, branch, requestedRemote, deps) {
  const remoteListRes = await deps.execGit(['-C', repoDir, 'remote'], {
    allowNonZero: true,
  });
  const remotes =
    remoteListRes.exitCode === 0
      ? remoteListRes.stdout
          .replace(/\r\n/g, '\n')
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
      : [];

  let remote = requestedRemote ? requestedRemote.trim() : '';

  if (remote) {
    if (!remotes.includes(remote) && !looksLikeRemoteUrl(remote)) {
      if (remotes.length === 0) {
        throw new Error(`远程仓库 "${remote}" 不存在（当前仓库尚未配置任何远程仓库）`);
      }
      throw new Error(`远程仓库 "${remote}" 不存在（已配置: ${remotes.join(', ')}）`);
    }
  } else {
    if (remotes.length === 0) {
      throw new Error('当前仓库未配置任何远程仓库，请先执行 git remote add <name> <url>');
    }

    const candidates = [
      await getGitConfig(repoDir, `branch.${branch}.pushRemote`, deps),
      await getGitConfig(repoDir, 'remote.pushDefault', deps),
      await getGitConfig(repoDir, `branch.${branch}.remote`, deps),
    ].filter(Boolean);

    const matched = candidates.find((c) => remotes.includes(c) || looksLikeRemoteUrl(c));
    if (matched) {
      remote = matched;
    } else if (remotes.includes('origin')) {
      remote = 'origin';
    } else if (remotes.length === 1) {
      remote = remotes[0];
    } else {
      throw new Error(
        `检测到多个远程仓库（${remotes.join(', ')}）且未设置默认推送远端，请显式指定 --remote`
      );
    }
  }

  let remoteUrl = '';
  if (remotes.includes(remote)) {
    const pushUrlRes = await deps.execGit(['-C', repoDir, 'remote', 'get-url', '--push', remote], {
      allowNonZero: true,
    });
    if (pushUrlRes.exitCode === 0 && pushUrlRes.stdout.trim()) {
      remoteUrl = pushUrlRes.stdout.trim();
    } else {
      const urlRes = await deps.execGit(['-C', repoDir, 'remote', 'get-url', remote], {
        allowNonZero: true,
      });
      if (urlRes.exitCode === 0 && urlRes.stdout.trim()) {
        remoteUrl = urlRes.stdout.trim();
      }
    }
  } else {
    remoteUrl = remote;
  }

  return {
    remote,
    remoteUrl: sanitizeRemoteUrl(remoteUrl),
  };
}

export async function runPush(opts, deps) {
  const log = deps.log || (() => {});

  const { worktreeRoot, repoRoot, isBare, currentBranch } = await resolveRepoInfo(
    opts.repo,
    opts.repoRootFallback,
    deps
  );

  const branch = opts.branch || currentBranch;
  if (!branch) {
    throw new Error('当前处于 detached HEAD 状态，请指定要推送的本地分支 (--branch)');
  }

  const branchRef = `refs/heads/${branch}`;
  const commitRes = await deps.execGit(['-C', worktreeRoot, 'rev-parse', '--verify', '--quiet', branchRef], {
    allowNonZero: true,
  });
  if (commitRes.exitCode !== 0 || !commitRes.stdout.trim()) {
    const headRes = await deps.execGit(['-C', worktreeRoot, 'rev-parse', '--verify', '--quiet', 'HEAD'], {
      allowNonZero: true,
    });
    if (headRes.exitCode !== 0 && branch === currentBranch) {
      throw new Error(`当前分支 "${branch}" 尚无任何提交记录，请先提交后再推送`);
    }
    throw new Error(`本地分支 "${branch}" 不存在`);
  }

  const commit = commitRes.stdout.trim();
  const shortCommit = commit.slice(0, 7);

  let workingTreeDirty = false;
  if (!isBare && branch === currentBranch) {
    const statusRes = await deps.execGit(['-C', worktreeRoot, 'status', '--porcelain'], {
      allowNonZero: true,
    });
    if (statusRes.exitCode === 0 && statusRes.stdout.trim().length > 0) {
      workingTreeDirty = true;
      log('[git-push] 提示: 当前工作区存在未提交变更，本次仅推送已提交记录');
    }
  }

  const { remote, remoteUrl } = await resolveRemote(worktreeRoot, branch, opts.remote, deps);
  const remoteBranch = opts.remoteBranch || branch;
  const remoteTarget = remoteBranch === branch ? remote : `${remote}/${remoteBranch}`;
  const refspec = `refs/heads/${branch}:refs/heads/${remoteBranch}`;

  const pushArgs = ['-C', worktreeRoot, 'push', '--porcelain'];
  if (opts.setUpstream) {
    pushArgs.push('--set-upstream');
  }
  if (opts.forceMode === 'force-with-lease') {
    pushArgs.push('--force-with-lease');
  } else if (opts.forceMode === 'force') {
    pushArgs.push('--force');
  }
  if (opts.tags === 'follow') {
    pushArgs.push('--follow-tags');
  } else if (opts.tags === 'all') {
    pushArgs.push('--tags');
  }
  if (opts.noVerify) {
    pushArgs.push('--no-verify');
  }
  if (opts.atomic) {
    pushArgs.push('--atomic');
  }
  if (opts.dryRun) {
    pushArgs.push('--dry-run');
  }
  pushArgs.push(remote, refspec);

  const modeLabel = [
    opts.dryRun ? 'dry-run' : '',
    opts.forceMode !== 'none' ? opts.forceMode : '',
    opts.tags !== 'none' ? `tags=${opts.tags}` : '',
  ]
    .filter(Boolean)
    .join(', ');

  log(
    `[git-push] 正在推送 ${branch} (${shortCommit}) → ${remote}/${remoteBranch}${modeLabel ? ` [${modeLabel}]` : ''}...`
  );

  const pushRes = await deps.execGit(pushArgs, {
    allowNonZero: true,
    forwardStderr: true,
  });

  if (pushRes.exitCode !== 0) {
    const detail = (pushRes.stderr || pushRes.stdout || '').trim();
    throw new Error(
      `推送 ${branch} → ${remote}/${remoteBranch} 失败 (退出码 ${pushRes.exitCode})${detail ? `: ${detail.slice(0, 1200)}` : ''}`
    );
  }

  const parsed = parsePushPorcelain(pushRes.stdout);
  const branchUpdate = parsed.refs.find(
    (item) => item.to === `refs/heads/${remoteBranch}` || item.from === `refs/heads/${branch}`
  );

  const updatedRefs = parsed.refs.filter(
    (item) => item.status !== 'up-to-date' && item.status !== 'rejected'
  );
  const allUpToDate =
    updatedRefs.length === 0 &&
    (parsed.refs.length > 0 || /everything up-to-date/i.test(`${pushRes.stdout}\n${pushRes.stderr}`));

  if (allUpToDate && opts.ifUpToDate === 'fail') {
    throw new Error(`远程分支 ${remote}/${remoteBranch} 已是最新，无可推送的新提交`);
  }

  const pushed = !opts.dryRun && !allUpToDate;
  const skipped = allUpToDate;
  const createdRemoteBranch = branchUpdate?.status === 'created';
  const forced = branchUpdate?.status === 'forced';
  const remoteWebUrl = deriveRemoteWebUrl(remoteUrl, remoteBranch);
  const pullRequestUrl = extractPullRequestUrl(pushRes.stderr);

  const upstreamRes = await deps.execGit(
    ['-C', worktreeRoot, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', `${branch}@{upstream}`],
    { allowNonZero: true }
  );
  const upstream = upstreamRes.exitCode === 0 ? upstreamRes.stdout.trim() : '';

  let summary;
  if (opts.dryRun) {
    summary = allUpToDate
      ? `[dry-run] ${branch} → ${remote}/${remoteBranch} 已是最新`
      : `[dry-run] 预览推送 ${branch} (${shortCommit}) → ${remote}/${remoteBranch}`;
  } else if (allUpToDate) {
    summary = `${branch} → ${remote}/${remoteBranch} 已是最新`;
  } else if (createdRemoteBranch) {
    summary = `已新建并推送 ${branch} (${shortCommit}) → ${remote}/${remoteBranch}`;
  } else if (forced) {
    summary = `已强推 ${branch} (${shortCommit}) → ${remote}/${remoteBranch}`;
  } else {
    summary = `已推送 ${branch} (${shortCommit}) → ${remote}/${remoteBranch}`;
  }

  log(`[git-push] ✓ ${summary}`);

  return {
    exitCode: EXIT_CODES.OK,
    result: {
      ok: true,
      pushed,
      skipped,
      upToDate: allUpToDate,
      dryRun: opts.dryRun,
      createdRemoteBranch,
      forced,
      cwd: worktreeRoot,
      repoRoot,
      branch,
      remote,
      remoteBranch,
      remoteTarget,
      remoteUrl,
      ...(remoteWebUrl ? { remoteWebUrl } : {}),
      ...(pullRequestUrl ? { pullRequestUrl } : {}),
      ...(upstream ? { upstream } : {}),
      commit,
      shortCommit,
      forceMode: opts.forceMode,
      tags: opts.tags,
      setUpstream: opts.setUpstream,
      workingTreeDirty,
      summary,
      refUpdates: parsed.refs,
    },
  };
}

export async function runCommand(opts, deps) {
  if (opts.help || opts.subcommand === 'help') {
    return { exitCode: EXIT_CODES.OK, result: { ok: true, help: formatHelp() } };
  }
  return runPush(opts, deps);
}
