import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const EXIT_CODES = {
  OK: 0,
  ERROR: 1,
  INVALID_INPUT: 2,
};

export const VALID_STAGE_MODES = new Set(['all', 'tracked', 'staged']);
export const VALID_AI_PROVIDERS = new Set([
  'agent',
  'auto',
  't3',
  'claude',
  'codex',
  'custom',
  'heuristic',
]);
export const VALID_STYLES = new Set(['conventional', 'concise', 'detailed']);
export const VALID_LANGS = new Set(['auto', 'zh', 'en']);
export const VALID_IF_CLEAN = new Set(['skip', 'fail']);

const MAX_DIFF_CHARS = 24_000;
const LOCKFILE_EXCLUDES = [
  ':!package-lock.json',
  ':!pnpm-lock.yaml',
  ':!yarn.lock',
  ':!bun.lockb',
  ':!bun.lock',
  ':!Cargo.lock',
  ':!poetry.lock',
  ':!uv.lock',
  ':!composer.lock',
  ':!Gemfile.lock',
  ':!*.min.js',
  ':!*.min.css',
  ':!*.map',
];

export function formatHelp() {
  return `git-commit-cli — 自动暂存代码变更并生成提交信息完成 Git 提交（支持 AI 与内置规则生成）

用法:
  git-commit-cli [commit] [options]

选项:
  --repo, --cwd, -C <dir>       可选：Git 仓库目录或其任意 worktree/子目录（默认当前目录）
  --stage <mode>                可选：暂存策略：all（默认，git add -A）| tracked（git add -u）| staged（仅提交已暂存）
  --message, -m <text>          可选：显式指定提交信息（填写后直接提交，不再自动生成）
  --ai <provider>               可选：提交信息生成方式：agent | auto（默认，走统一 agent-cli，不可用时回退内置规则）
                                      | t3 | claude | codex | custom | heuristic
  --ai-profile <profile>        可选：统一 Agent 模型档位（如 fast / balanced / coding，留空走 agent-cli 默认）
  --ai-model <model>            可选：临时指定模型（如 provider/model 或 claude:haiku，覆盖档位）
  --ai-provider-id <id>         可选：显式指定 T3 Provider 实例 ID
  --ai-option <k=v>             可选：透传给 agent-cli 的模型选项（可重复，如 effort=low）
  --ai-cmd <cmd>                可选：--ai custom 时执行的自定义命令（支持 GIT_COMMIT_* 环境变量，stdout 作为提交信息）
  --ai-prompt <text>            可选：追加给 AI 的补充说明（如需求背景、关联单号、风格偏好）
  --style <style>               可选：提交信息风格：conventional（默认）| concise | detailed
  --lang <lang>                 可选：提交信息语言：auto（默认，自动匹配近期提交语言）| zh | en
  --if-clean <mode>             可选：无变更时的处理：skip（默认，跳过并返回退出码 0）| fail（报错返回非 0）
  --no-verify                   可选：提交时跳过 pre-commit / commit-msg 钩子
  --amend                       可选：修正最近一次提交（git commit --amend）
  --dry-run                     可选：仅预览变更与生成的提交信息，不执行 git add / git commit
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
  let subcommand = 'commit';

  if (args.length > 0 && !args[0].startsWith('-')) {
    const first = args[0].toLowerCase();
    if (first === 'commit') {
      subcommand = 'commit';
      args.shift();
    } else if (first === 'help') {
      return { help: true, subcommand: 'help' };
    }
  }

  const opts = {
    help: false,
    subcommand,
    repo: '',
    stage: 'all',
    message: '',
    ai: 'auto',
    aiProfile: '',
    aiModel: '',
    aiProviderId: '',
    aiOptions: [],
    aiCmd: '',
    aiPrompt: '',
    style: 'conventional',
    lang: 'auto',
    ifClean: 'skip',
    noVerify: false,
    amend: false,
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
    } else if (token === '--stage') {
      const val = nextValue().trim().toLowerCase();
      if (!VALID_STAGE_MODES.has(val)) {
        throw new Error(
          `不支持的 --stage "${val}"（可选: ${Array.from(VALID_STAGE_MODES).join(', ')}）`
        );
      }
      opts.stage = val;
    } else if (token === '--message' || token === '-m') {
      opts.message = nextValue().trim();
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
    } else if (token === '--style') {
      const val = nextValue().trim().toLowerCase();
      if (!VALID_STYLES.has(val)) {
        throw new Error(
          `不支持的 --style "${val}"（可选: ${Array.from(VALID_STYLES).join(', ')}）`
        );
      }
      opts.style = val;
    } else if (token === '--lang') {
      const val = nextValue().trim().toLowerCase();
      if (!VALID_LANGS.has(val)) {
        throw new Error(
          `不支持的 --lang "${val}"（可选: ${Array.from(VALID_LANGS).join(', ')}）`
        );
      }
      opts.lang = val;
    } else if (token === '--if-clean') {
      const val = nextValue().trim().toLowerCase();
      if (!VALID_IF_CLEAN.has(val)) {
        throw new Error(
          `不支持的 --if-clean "${val}"（可选: ${Array.from(VALID_IF_CLEAN).join(', ')}）`
        );
      }
      opts.ifClean = val;
    } else if (token === '--no-verify') {
      opts.noVerify = true;
    } else if (token === '--amend') {
      opts.amend = true;
    } else if (token === '--dry-run') {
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

export async function resolveRepoInfo(rawRepoDir, deps) {
  const fsImpl = deps.fs || fs;
  const homeDir = deps.homeDir || os.homedir();
  const cwd = deps.cwd || process.cwd();

  const candidateDir = path.resolve(expandHome(rawRepoDir || cwd, homeDir));
  if (!fsImpl.existsSync(candidateDir) || !fsImpl.statSync(candidateDir).isDirectory()) {
    throw new Error(`仓库目录不存在或不是目录: ${candidateDir}`);
  }

  const topRes = await deps.execGit(['-C', candidateDir, 'rev-parse', '--show-toplevel'], {
    allowNonZero: true,
  });
  if (topRes.exitCode !== 0 || !topRes.stdout.trim()) {
    throw new Error(`目录不是有效的 Git 工作区: ${candidateDir}`);
  }
  const worktreeRoot = safeRealpath(topRes.stdout.trim(), fsImpl);

  const commonRes = await deps.execGit(['-C', worktreeRoot, 'rev-parse', '--git-common-dir'], {
    allowNonZero: true,
  });
  const rawCommonDir = commonRes.stdout.trim();
  const gitCommonDir = rawCommonDir
    ? safeRealpath(
        path.isAbsolute(rawCommonDir)
          ? rawCommonDir
          : path.resolve(worktreeRoot, rawCommonDir),
        fsImpl
      )
    : path.join(worktreeRoot, '.git');

  const listRes = await deps.execGit(['-C', worktreeRoot, 'worktree', 'list', '--porcelain'], {
    allowNonZero: true,
  });
  const worktrees = listRes.exitCode === 0 ? parseWorktreeListPorcelain(listRes.stdout) : [];

  let repoRoot = worktreeRoot;
  if (worktrees.length > 0 && !worktrees[0].bare) {
    repoRoot = safeRealpath(worktrees[0].path, fsImpl);
  } else if (path.basename(gitCommonDir) === '.git') {
    repoRoot = safeRealpath(path.dirname(gitCommonDir), fsImpl);
  }

  const branchRes = await deps.execGit(['-C', worktreeRoot, 'symbolic-ref', '--quiet', '--short', 'HEAD'], {
    allowNonZero: true,
  });
  let branch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : '';
  if (!branch) {
    const revBranch = await deps.execGit(['-C', worktreeRoot, 'rev-parse', '--abbrev-ref', 'HEAD'], {
      allowNonZero: true,
    });
    if (revBranch.exitCode === 0 && revBranch.stdout.trim() && revBranch.stdout.trim() !== 'HEAD') {
      branch = revBranch.stdout.trim();
    }
  }

  const headRes = await deps.execGit(['-C', worktreeRoot, 'rev-parse', '--verify', 'HEAD'], {
    allowNonZero: true,
  });
  const hasHead = headRes.exitCode === 0 && Boolean(headRes.stdout.trim());
  const headCommit = hasHead ? headRes.stdout.trim() : '';

  return {
    worktreeRoot,
    repoRoot,
    gitCommonDir,
    branch,
    hasHead,
    headCommit,
  };
}

export function detectLanguage(requestedLang, recentCommits = []) {
  const normalized = String(requestedLang || 'auto').trim().toLowerCase();
  if (normalized === 'zh' || normalized === 'en') {
    return normalized;
  }

  const subjects = recentCommits.map((s) => String(s || '').trim()).filter(Boolean);
  if (subjects.length === 0) {
    return 'zh';
  }

  let cjkCount = 0;
  for (const s of subjects) {
    if (/[\u4e00-\u9fff]/.test(s)) {
      cjkCount += 1;
    }
  }
  return cjkCount * 2 >= subjects.length ? 'zh' : 'en';
}

export function parseNameStatus(rawOutput) {
  if (!rawOutput || typeof rawOutput !== 'string') {
    return [];
  }
  const items = [];
  for (const line of rawOutput.replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split('\t');
    if (parts.length < 2) continue;
    const rawStatus = parts[0].trim();
    const status = rawStatus[0] || 'M';
    if ((status === 'R' || status === 'C') && parts.length >= 3) {
      items.push({ status, oldPath: parts[1].trim(), path: parts[2].trim() });
    } else {
      items.push({ status, path: parts[1].trim() });
    }
  }
  return items;
}

export function parsePorcelainForDryRun(rawOutput, stageMode) {
  if (!rawOutput || typeof rawOutput !== 'string') {
    return [];
  }
  const items = [];
  const seen = new Set();
  for (const line of rawOutput.replace(/\r\n/g, '\n').split('\n')) {
    if (line.length < 4) continue;
    const x = line[0];
    const y = line[1];
    let filePath = line.slice(3).trim();
    let oldPath;
    if (filePath.includes(' -> ')) {
      const [from, to] = filePath.split(' -> ');
      oldPath = from.replace(/^"|"$/g, '').trim();
      filePath = to.replace(/^"|"$/g, '').trim();
    } else {
      filePath = filePath.replace(/^"|"$/g, '').trim();
    }
    if (!filePath || seen.has(filePath)) continue;

    if (stageMode === 'tracked' && x === '?' && y === '?') {
      continue;
    }
    if (stageMode === 'staged' && (x === ' ' || x === '?')) {
      continue;
    }

    let status = 'M';
    if (x === '?' && y === '?') {
      status = 'A';
    } else if (x === 'A' || y === 'A') {
      status = 'A';
    } else if (x === 'D' || y === 'D') {
      status = 'D';
    } else if (x === 'R' || y === 'R') {
      status = 'R';
    }

    seen.add(filePath);
    items.push(oldPath ? { status, oldPath, path: filePath } : { status, path: filePath });
  }
  return items;
}

function isDocPath(filePath) {
  const normalized = filePath.replace(/\\/g, '/').toLowerCase();
  const base = path.posix.basename(normalized);
  return (
    normalized.endsWith('.md') ||
    normalized.endsWith('.mdx') ||
    normalized.endsWith('.rst') ||
    normalized.startsWith('docs/') ||
    normalized.includes('/docs/') ||
    base.startsWith('readme') ||
    base.startsWith('changelog') ||
    base.startsWith('license')
  );
}

function isTestPath(filePath) {
  const lower = filePath.toLowerCase();
  return (
    lower.includes('.test.') ||
    lower.includes('.spec.') ||
    lower.startsWith('test/') ||
    lower.startsWith('tests/') ||
    lower.includes('/test/') ||
    lower.includes('/tests/') ||
    lower.includes('/__tests__/')
  );
}

function isConfigOrChorePath(filePath) {
  const base = path.posix.basename(filePath.replace(/\\/g, '/')).toLowerCase();
  return (
    base === 'package.json' ||
    base === 'pnpm-lock.yaml' ||
    base === 'package-lock.json' ||
    base === 'yarn.lock' ||
    base === '.gitignore' ||
    base.startsWith('tsconfig') ||
    base.startsWith('.eslintrc') ||
    base.startsWith('eslint.config') ||
    base.startsWith('prettier') ||
    base.startsWith('vite.config') ||
    filePath.startsWith('.github/')
  );
}

function inferScope(files) {
  const paths = files.map((f) => f.path.replace(/\\/g, '/'));
  if (paths.length === 0) return '';

  const scopes = new Set();
  for (const p of paths) {
    const segs = p.split('/').filter(Boolean);
    if (segs.length >= 3 && (segs[0] === 'packages' || segs[0] === 'apps')) {
      scopes.add(segs[1]);
    } else if (segs.length >= 3 && segs[0] === 'plugins' && segs[1] === 'tools') {
      scopes.add(segs[2]);
    } else if (segs.length === 2 && segs[0] === 'plugins' && segs[1].endsWith('.json')) {
      scopes.add(segs[1].replace(/\.json$/i, ''));
    } else if (segs.length >= 2) {
      scopes.add(segs[0]);
    } else {
      scopes.add('');
    }
  }

  if (scopes.has('')) {
    return '';
  }
  if (scopes.size === 1) {
    const [only] = Array.from(scopes);
    if (/^[a-zA-Z0-9._-]+$/.test(only) && only.length <= 24) {
      return only;
    }
  }
  return '';
}

function inferCommitType(files, branch = '') {
  if (files.length === 0) return 'chore';

  if (files.every((f) => isDocPath(f.path))) {
    return 'docs';
  }
  if (files.every((f) => isTestPath(f.path))) {
    return 'test';
  }
  if (files.every((f) => isConfigOrChorePath(f.path))) {
    return 'chore';
  }

  const lowerBranch = String(branch || '').toLowerCase();
  if (/^(fix|bugfix|hotfix)\b/.test(lowerBranch)) {
    return 'fix';
  }
  if (/^(refactor)\b/.test(lowerBranch)) {
    return 'refactor';
  }
  if (/^(docs)\b/.test(lowerBranch)) {
    return 'docs';
  }
  if (/^(test)\b/.test(lowerBranch)) {
    return 'test';
  }
  if (/^(chore|ci|build)\b/.test(lowerBranch)) {
    return 'chore';
  }
  if (/^(feat|feature)\b/.test(lowerBranch)) {
    return 'feat';
  }

  const nonDocNonTest = files.filter((f) => !isDocPath(f.path) && !isTestPath(f.path));
  if (nonDocNonTest.length > 0 && nonDocNonTest.every((f) => f.status === 'A')) {
    return 'feat';
  }
  if (files.every((f) => f.status === 'D')) {
    return 'chore';
  }
  return 'chore';
}

export function generateHeuristicCommitMessage({ files, branch = '', style = 'conventional', lang = 'zh' }) {
  const entries = Array.isArray(files) ? files : [];
  const type = inferCommitType(entries, branch);
  const rawScope = inferScope(entries);
  const scope = rawScope && rawScope.toLowerCase() !== type.toLowerCase() ? rawScope : '';
  const prefix = scope ? `${type}(${scope}): ` : `${type}: `;

  const added = entries.filter((f) => f.status === 'A');
  const modified = entries.filter((f) => f.status === 'M');
  const deleted = entries.filter((f) => f.status === 'D');
  const renamed = entries.filter((f) => f.status === 'R');

  const sampleNames = entries
    .slice(0, 2)
    .map((f) => path.posix.basename(f.path.replace(/\\/g, '/')))
    .join('、');
  const sampleNamesEn = entries
    .slice(0, 2)
    .map((f) => path.posix.basename(f.path.replace(/\\/g, '/')))
    .join(', ');

  let desc;
  if (lang === 'en') {
    if (entries.length === 1) {
      const f = entries[0];
      const name = path.posix.basename(f.path.replace(/\\/g, '/'));
      if (f.status === 'A') desc = `add ${name}`;
      else if (f.status === 'D') desc = `remove ${name}`;
      else if (f.status === 'R') desc = `rename ${name}`;
      else desc = `update ${name}`;
    } else if (added.length === entries.length) {
      desc = `add ${scope || sampleNamesEn} (${entries.length} files)`;
    } else if (deleted.length === entries.length) {
      desc = `remove ${scope || sampleNamesEn} (${entries.length} files)`;
    } else {
      desc = `update ${scope || sampleNamesEn} (${entries.length} files)`;
    }
  } else {
    if (entries.length === 1) {
      const f = entries[0];
      const name = path.posix.basename(f.path.replace(/\\/g, '/'));
      if (f.status === 'A') desc = `新增 ${name}`;
      else if (f.status === 'D') desc = `删除 ${name}`;
      else if (f.status === 'R') desc = `重命名 ${name}`;
      else desc = `更新 ${name}`;
    } else if (added.length === entries.length) {
      desc = `新增 ${scope || sampleNames} 等 ${entries.length} 个文件`;
    } else if (deleted.length === entries.length) {
      desc = `删除 ${scope || sampleNames} 等 ${entries.length} 个文件`;
    } else if (added.length > 0 && modified.length > 0 && deleted.length === 0) {
      desc = `新增与更新 ${scope || sampleNames} 等 ${entries.length} 个文件`;
    } else {
      desc = `更新 ${scope || sampleNames} 等 ${entries.length} 个文件`;
    }
  }

  const subject = style === 'concise' ? desc : `${prefix}${desc}`;

  if (style !== 'detailed' || entries.length === 0) {
    return subject;
  }

  const bullets = entries.slice(0, 8).map((f) => {
    const tag =
      lang === 'en'
        ? f.status === 'A'
          ? 'Add'
          : f.status === 'D'
            ? 'Remove'
            : f.status === 'R'
              ? 'Rename'
              : 'Update'
        : f.status === 'A'
          ? '新增'
          : f.status === 'D'
            ? '删除'
            : f.status === 'R'
              ? '重命名'
              : '更新';
    return `- ${tag} ${f.path}`;
  });
  if (entries.length > 8) {
    bullets.push(
      lang === 'en'
        ? `- ...and ${entries.length - 8} more files`
        : `- 以及其余 ${entries.length - 8} 个文件`
    );
  }
  if (renamed.length > 0 && bullets.length === 0) {
    bullets.push(`- ${renamed[0].path}`);
  }

  return `${subject}\n\n${bullets.join('\n')}`;
}

const CONVENTIONAL_HEADER_RE =
  /^(?:feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(?:\([^)\r\n]+\))?!?:\s+\S/i;

const PREAMBLE_LINE_RE =
  /^(?:here(?:'s| is)(?: (?:a |the )?(?:suggested )?commit message)?|suggested commit message|commit message|提交信息|建议的?提交信息|生成的?提交信息)[:：]?$/i;

const DIAGNOSTIC_NOISE_PATTERNS = [
  /^(?:monitor|telemetry|metrics|trace|debug|info|warn|warning|notice|verbose)\s*:\s+/i,
  /^\[(?:monitor|telemetry|metrics|trace|debug|info|warn|warning|notice|verbose|log)\b[^\]]*\]/i,
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\s+/i,
];

export function isDiagnosticNoiseLine(line) {
  const trimmed = typeof line === 'string' ? line.trim() : '';
  if (!trimmed) return false;
  return DIAGNOSTIC_NOISE_PATTERNS.some((re) => re.test(trimmed));
}

function isPreambleLine(line) {
  const trimmed = typeof line === 'string' ? line.trim() : '';
  if (!trimmed) return false;
  return PREAMBLE_LINE_RE.test(trimmed);
}

export function sanitizeCommitMessage(raw, style = 'conventional') {
  if (!raw || typeof raw !== 'string') {
    return '';
  }

  let text = raw.replace(/\r\n/g, '\n').trim();
  if (!text) return '';

  // Strip single-line wrapping quotes or backticks
  const cleanLine = (line) => {
    let s = line.trim();
    if (
      (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
      (s.startsWith("'") && s.endsWith("'") && s.length >= 2) ||
      (s.startsWith('`') && s.endsWith('`') && s.length >= 2)
    ) {
      s = s.slice(1, -1).trim();
    }
    return s;
  };

  // Extract explicit XML-like wrapper tags first (take the last non-empty match so leading/trailing CLI logs are ignored)
  let hasExplicitTag = false;
  const tagMatches = Array.from(
    text.matchAll(/<commit[_-]?message>\s*([\s\S]*?)\s*<\/commit[_-]?message>/gi)
  )
    .map((m) => (m[1] || '').trim())
    .filter(Boolean);
  if (tagMatches.length > 0) {
    text = tagMatches[tagMatches.length - 1];
    hasExplicitTag = true;
  }

  // Extract fenced code block if present
  const fenceMatch = text.match(/```(?:[a-zA-Z0-9_-]+)?\n([\s\S]*?)```/);
  if (fenceMatch && fenceMatch[1] && fenceMatch[1].trim()) {
    text = fenceMatch[1].trim();
  }

  if (style !== 'detailed') {
    const cleanedLines = text
      .split('\n')
      .map((l) => cleanLine(l))
      .filter((l) => l.length > 0 && !isPreambleLine(l) && (hasExplicitTag || !isDiagnosticNoiseLine(l)));

    if (cleanedLines.length === 0) return '';

    if (style === 'conventional') {
      const conventionalLine = cleanedLines.find((l) => CONVENTIONAL_HEADER_RE.test(l));
      if (conventionalLine) {
        return conventionalLine;
      }
    }

    return cleanedLines[0];
  }

  const normalizedLines = text.split('\n');
  while (normalizedLines.length > 0) {
    const first = cleanLine(normalizedLines[0]);
    if (!first || isPreambleLine(first) || (!hasExplicitTag && isDiagnosticNoiseLine(first))) {
      normalizedLines.shift();
      continue;
    }
    break;
  }
  while (normalizedLines.length > 0) {
    const last = cleanLine(normalizedLines[normalizedLines.length - 1]);
    if (!last || (!hasExplicitTag && isDiagnosticNoiseLine(last))) {
      normalizedLines.pop();
      continue;
    }
    break;
  }
  if (normalizedLines.length === 0) return '';

  // Skip leading non-bullet wrapper noise lines when a Conventional Commits header appears below them
  if (!hasExplicitTag && !CONVENTIONAL_HEADER_RE.test(cleanLine(normalizedLines[0]))) {
    const convIdx = normalizedLines.findIndex((l) => {
      const c = cleanLine(l);
      return c.length > 0 && !/^[-*]\s+/.test(c) && CONVENTIONAL_HEADER_RE.test(c);
    });
    if (convIdx > 0) {
      const beforeHasBullet = normalizedLines
        .slice(0, convIdx)
        .some((l) => /^[-*]\s+/.test(l.trim()));
      if (!beforeHasBullet) {
        normalizedLines.splice(0, convIdx);
      }
    }
  }

  const subject = cleanLine(normalizedLines[0]);
  const rest = normalizedLines
    .slice(1)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return rest ? `${subject}\n\n${rest}` : subject;
}

export function buildCommitPrompt(ctx) {
  const langLabel = ctx.lang === 'en' ? 'English' : '简体中文';
  const styleRule =
    ctx.style === 'detailed'
      ? `遵循 Conventional Commits 规范：第 1 行为不超过 72 字符的标题（如 feat(scope): ... / fix(scope): ... / refactor(scope): ... / docs: ... / chore: ...），空一行后给出 2~5 条简洁的要点说明（每条以 "- " 开头）。`
      : ctx.style === 'concise'
        ? `输出单行简洁提交信息（不超过 72 字符），不要多行正文，不要前缀说明。`
        : `遵循 Conventional Commits 规范，仅输出单行标题（不超过 72 字符，格式：<type>(<scope>): <summary>，scope 可选；常用 type：feat / fix / refactor / docs / test / chore / perf / style），不要附加正文。`;

  const lines = [
    `你正在协助自动化流水线生成一条准确、具体的 Git commit message。`,
    ``,
    `- 分支: ${ctx.branch || '(detached)'}`,
    `- 语言: ${langLabel}`,
    `- 格式要求: ${styleRule}`,
    `- 自动化约束: 当前运行在无人值守流水线中，不要向用户提问或等待确认。`,
    `- 只读约束: 严禁修改任何文件，严禁执行 git add、git commit、git push、git reset 等写操作；提交将由外层脚本完成。`,
    `- 输出约束: 请将最终的 commit message 原文包裹在 <commit_message> 和 </commit_message> 标签中输出，标签内只放 commit message 原文，不要包含 Markdown 代码块、引号、解释性前后缀或多余内容。`,
    ``,
  ];

  if (ctx.recentCommits && ctx.recentCommits.length > 0) {
    lines.push(
      `近期提交记录（供参考风格与用词）：`,
      ...ctx.recentCommits.slice(0, 6).map((c) => `- ${c}`),
      ``
    );
  }

  if (ctx.aiPrompt) {
    lines.push(`用户补充说明：`, ctx.aiPrompt, ``);
  }

  if (ctx.nameStatus) {
    lines.push(`变更文件列表（name-status）：`, ctx.nameStatus, ``);
  }

  if (ctx.diffStat) {
    lines.push(`变更统计（diff --stat）：`, ctx.diffStat, ``);
  }

  if (ctx.diffExcerpt) {
    lines.push(`变更内容（diff）：`, ctx.diffExcerpt, ``);
  }

  return lines.join('\n');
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

export async function resolveAiProviderCandidates(requested, aiCmd, deps) {
  const mode = String(requested || 'auto').trim().toLowerCase();
  if (mode === 'heuristic') {
    return ['heuristic'];
  }
  if (mode === 'custom') {
    if (!aiCmd || !aiCmd.trim()) {
      throw new Error('选择 --ai custom 时必须同时提供 --ai-cmd 命令');
    }
    return ['custom'];
  }
  if (mode === 'agent' || mode === 't3' || mode === 'claude' || mode === 'codex') {
    const ok = await isBinaryAvailable('agent-cli', deps);
    if (!ok) {
      throw new Error(
        '未检测到统一 Agent CLI "agent-cli"，请先安装：npm install -g ./plugins/tools/agent-cli'
      );
    }
    return [mode];
  }
  if (mode === 'auto') {
    const candidates = [];
    if (await isBinaryAvailable('agent-cli', deps)) {
      candidates.push('agent');
    }
    candidates.push('heuristic');
    return candidates;
  }
  throw new Error(`不支持的 AI 模式: ${mode}`);
}

async function invokeAiMessageGenerator(provider, ctx, deps) {
  const fsImpl = deps.fs || fs;
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const prompt = buildCommitPrompt(ctx);

  if (typeof deps.runAiGenerator === 'function') {
    return deps.runAiGenerator({ provider, prompt, ...ctx });
  }

  const baseEnv = { ...process.env };
  delete baseEnv.CLAUDECODE;

  if (provider === 'agent' || provider === 't3' || provider === 'claude' || provider === 'codex') {
    const scopeLabel = ctx.branch || path.basename(ctx.worktreeRoot) || 'repo';
    const title = `生成提交信息: ${scopeLabel}`;
    const args = [
      'run',
      '--caller',
      'git-commit',
      '--mode',
      'text',
      '--cwd',
      ctx.worktreeRoot,
      '--title',
      title,
      '--json',
    ];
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
      cwd: ctx.worktreeRoot,
      env: baseEnv,
      input: prompt,
      forwardStderr: true,
      allowNonZero: true,
    });

    const parsed = parseAgentJsonOutput(res?.stdout);
    const reply = typeof parsed?.reply === 'string' ? parsed.reply.trim() : '';
    const t3ThreadLink = typeof parsed?.threadLink === 'string' ? parsed.threadLink.trim() : '';
    const t3ThreadId = typeof parsed?.threadId === 'string' ? parsed.threadId.trim() : '';
    const aiProfile = typeof parsed?.profile === 'string' ? parsed.profile.trim() : '';
    const aiModel = typeof parsed?.model === 'string' ? parsed.model.trim() : '';
    const aiBackend = typeof parsed?.backend === 'string' ? parsed.backend.trim() : '';

    if (t3ThreadLink) {
      log(`[git-commit] Agent 会话: ${t3ThreadLink}`);
    }
    if (aiProfile || aiModel) {
      log(
        `[git-commit] Agent 配置: backend=${aiBackend || provider} profile=${aiProfile || 'default'}${aiModel ? ` model=${aiModel}` : ''}`
      );
    }
    if (res?.exitCode === 2 && reply) {
      log('[git-commit] Agent 返回等待输入状态（退出码 2），尝试提取已生成的提交信息...');
    }

    const effectiveExitCode = res?.exitCode === 2 && reply ? 0 : res?.exitCode ?? 1;
    const errorText = (typeof parsed?.error === 'string' && parsed.error.trim()) || res?.stderr || '';

    return {
      ...res,
      exitCode: effectiveExitCode,
      stdout: reply || (parsed ? '' : res?.stdout || ''),
      stderr: errorText,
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
    const stamp = `${process.pid}-${Date.now()}`;
    const promptFile = path.join(os.tmpdir(), `git-commit-prompt-${stamp}.txt`);
    const diffFile = path.join(os.tmpdir(), `git-commit-diff-${stamp}.patch`);
    fsImpl.writeFileSync(promptFile, prompt, 'utf-8');
    fsImpl.writeFileSync(diffFile, ctx.fullDiff || ctx.diffExcerpt || '', 'utf-8');
    try {
      const env = {
        ...baseEnv,
        GIT_COMMIT_CWD: ctx.worktreeRoot,
        GIT_COMMIT_REPO_ROOT: ctx.repoRoot,
        GIT_COMMIT_BRANCH: ctx.branch,
        GIT_COMMIT_STYLE: ctx.style,
        GIT_COMMIT_LANG: ctx.lang,
        GIT_COMMIT_STAT: ctx.diffStat || '',
        GIT_COMMIT_FILES: ctx.files.map((f) => f.path).join('\n'),
        GIT_COMMIT_DIFF_FILE: diffFile,
        GIT_COMMIT_PROMPT: prompt,
        GIT_COMMIT_PROMPT_FILE: promptFile,
      };
      return await deps.execShell(ctx.aiCmd, {
        cwd: ctx.worktreeRoot,
        env,
        allowNonZero: true,
      });
    } finally {
      try {
        fsImpl.rmSync(promptFile, { force: true });
        fsImpl.rmSync(diffFile, { force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }

  throw new Error(`不支持的 AI 提供方: ${provider}`);
}

async function generateCommitMessage(opts, ctx, deps, log) {
  if (opts.message && opts.message.trim()) {
    return {
      message: opts.message.trim(),
      source: 'manual',
    };
  }

  const candidates = await resolveAiProviderCandidates(opts.ai, opts.aiCmd, deps);
  const errors = [];

  for (const provider of candidates) {
    if (provider === 'heuristic') {
      const msg = generateHeuristicCommitMessage({
        files: ctx.files,
        branch: ctx.branch,
        style: ctx.style,
        lang: ctx.lang,
      });
      const source = errors.length > 0 ? 'heuristic-fallback' : 'heuristic';
      if (errors.length > 0) {
        log(`⚠ AI 生成 commit message 失败，已回退到内置规则生成: ${errors.join('；')}`);
      }
      return { message: msg, source };
    }

    log(`正在调用 ${provider} 生成 commit message...`);
    try {
      const res = await invokeAiMessageGenerator(provider, ctx, deps);
      if (res.exitCode !== 0) {
        const detail = (res.stderr || res.stdout || '').trim().slice(0, 400);
        throw new Error(`${provider} 退出码 ${res.exitCode}${detail ? `: ${detail}` : ''}`);
      }
      const cleaned = sanitizeCommitMessage(res.stdout, ctx.style);
      if (!cleaned) {
        throw new Error(`${provider} 返回了空的 commit message`);
      }
      return {
        message: cleaned,
        source: res.aiBackend || provider,
        ...(res.t3ThreadLink ? { aiThreadLink: res.t3ThreadLink } : {}),
        ...(res.t3ThreadId ? { aiThreadId: res.t3ThreadId } : {}),
        ...(res.aiProfile ? { aiProfile: res.aiProfile } : {}),
        ...(res.aiModel ? { aiModel: res.aiModel } : {}),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(msg);
      if (opts.ai !== 'auto') {
        throw new Error(`使用 ${provider} 生成 commit message 失败: ${msg}`);
      }
    }
  }

  throw new Error(`生成 commit message 失败: ${errors.join('；')}`);
}

function truncateDiff(rawDiff) {
  if (!rawDiff || typeof rawDiff !== 'string') return '';
  if (rawDiff.length <= MAX_DIFF_CHARS) return rawDiff;
  return `${rawDiff.slice(0, MAX_DIFF_CHARS)}\n\n... [diff 已截断，原始长度 ${rawDiff.length} 字符]`;
}

async function collectChangeContext(worktreeRoot, opts, hasHead, deps) {
  if (opts.dryRun && opts.stage !== 'staged') {
    const statusRes = await deps.execGit(['-C', worktreeRoot, 'status', '--porcelain=v1', '-uall']);
    const files = parsePorcelainForDryRun(statusRes.stdout, opts.stage);
    const nameStatus = files.map((f) => `${f.status}\t${f.path}`).join('\n');

    const diffArgs = hasHead
      ? ['-C', worktreeRoot, 'diff', 'HEAD', '--stat']
      : ['-C', worktreeRoot, 'diff', '--cached', '--stat'];
    const statRes = await deps.execGit(diffArgs, { allowNonZero: true });

    const fullDiffArgs = hasHead
      ? ['-C', worktreeRoot, 'diff', 'HEAD', '--', '.', ...LOCKFILE_EXCLUDES]
      : ['-C', worktreeRoot, 'diff', '--cached', '--', '.', ...LOCKFILE_EXCLUDES];
    const diffRes = await deps.execGit(fullDiffArgs, { allowNonZero: true });

    return {
      files,
      nameStatus,
      diffStat: (statRes.stdout || '').trim(),
      fullDiff: (diffRes.stdout || '').trim(),
      diffExcerpt: truncateDiff((diffRes.stdout || '').trim()),
    };
  }

  const nameStatusRes = await deps.execGit(['-C', worktreeRoot, 'diff', '--cached', '--name-status']);
  const files = parseNameStatus(nameStatusRes.stdout);
  const statRes = await deps.execGit(['-C', worktreeRoot, 'diff', '--cached', '--stat'], {
    allowNonZero: true,
  });
  const diffRes = await deps.execGit(
    ['-C', worktreeRoot, 'diff', '--cached', '--', '.', ...LOCKFILE_EXCLUDES],
    { allowNonZero: true }
  );

  return {
    files,
    nameStatus: (nameStatusRes.stdout || '').trim(),
    diffStat: (statRes.stdout || '').trim(),
    fullDiff: (diffRes.stdout || '').trim(),
    diffExcerpt: truncateDiff((diffRes.stdout || '').trim()),
  };
}

export async function runCommit(opts, deps) {
  const fsImpl = deps.fs || fs;
  const log = typeof deps.log === 'function' ? deps.log : () => {};

  const repoInfo = await resolveRepoInfo(opts.repo, deps);
  const { worktreeRoot, repoRoot, branch, hasHead, headCommit } = repoInfo;

  // Guard against committing unresolved merge conflicts
  const unmergedRes = await deps.execGit(
    ['-C', worktreeRoot, 'diff', '--name-only', '--diff-filter=U'],
    { allowNonZero: true }
  );
  const unmergedFiles = (unmergedRes.stdout || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (unmergedFiles.length > 0) {
    throw new Error(`存在未解决的合并冲突文件，请先解决冲突后再提交: ${unmergedFiles.join(', ')}`);
  }

  if (!opts.dryRun) {
    if (opts.stage === 'all') {
      await deps.execGit(['-C', worktreeRoot, 'add', '-A']);
    } else if (opts.stage === 'tracked') {
      await deps.execGit(['-C', worktreeRoot, 'add', '-u']);
    }
  }

  const changeCtx = await collectChangeContext(worktreeRoot, opts, hasHead, deps);

  if (changeCtx.files.length === 0 && !opts.amend) {
    const shortCommit = headCommit ? headCommit.slice(0, 7) : '';
    if (opts.ifClean === 'fail') {
      throw new Error(`工作区没有可提交的变更 (${worktreeRoot})`);
    }
    log(`工作区无待提交变更，跳过提交 (${branch || worktreeRoot})`);
    return {
      exitCode: EXIT_CODES.OK,
      result: {
        ok: true,
        committed: false,
        skipped: true,
        reason: 'nothing-to-commit',
        dryRun: Boolean(opts.dryRun),
        cwd: worktreeRoot,
        repoRoot,
        branch,
        commit: headCommit,
        shortCommit,
        subject: '',
        summary: '无变更（跳过提交）',
        message: '',
        messageSource: 'none',
        stage: opts.stage,
        filesChanged: 0,
        files: [],
      },
    };
  }

  let recentCommits = [];
  if (hasHead) {
    const logRes = await deps.execGit(
      ['-C', worktreeRoot, 'log', '-n', '12', '--pretty=format:%s'],
      { allowNonZero: true }
    );
    if (logRes.exitCode === 0 && logRes.stdout.trim()) {
      const allSubjects = logRes.stdout
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      const cleanSubjects = allSubjects.filter((s) => !isDiagnosticNoiseLine(s));
      recentCommits = (cleanSubjects.length > 0 ? cleanSubjects : allSubjects).slice(0, 8);
    }
  }

  const effectiveLang = detectLanguage(opts.lang, recentCommits);
  const {
    message,
    source: messageSource,
    aiThreadLink,
    aiThreadId,
    aiProfile,
    aiModel,
  } = await generateCommitMessage(
    opts,
    {
      worktreeRoot,
      repoRoot,
      branch,
      style: opts.style,
      lang: effectiveLang,
      aiProfile: opts.aiProfile,
      aiModel: opts.aiModel,
      aiProviderId: opts.aiProviderId,
      aiOptions: opts.aiOptions,
      aiCmd: opts.aiCmd,
      aiPrompt: opts.aiPrompt,
      recentCommits,
      ...changeCtx,
    },
    deps,
    log
  );

  const subject = message.split('\n')[0].trim();

  if (opts.dryRun) {
    log(`[dry-run] 预览提交信息 (${messageSource}): ${subject}`);
    return {
      exitCode: EXIT_CODES.OK,
      result: {
        ok: true,
        committed: false,
        skipped: false,
        dryRun: true,
        cwd: worktreeRoot,
        repoRoot,
        branch,
        commit: headCommit,
        shortCommit: headCommit ? headCommit.slice(0, 7) : '',
        subject,
        summary: subject,
        message,
        messageSource,
        ...(aiThreadLink ? { aiThreadLink } : {}),
        ...(aiThreadId ? { aiThreadId } : {}),
        ...(aiProfile ? { aiProfile } : {}),
        ...(aiModel ? { aiModel } : {}),
        stage: opts.stage,
        filesChanged: changeCtx.files.length,
        files: changeCtx.files.map((f) => f.path),
      },
    };
  }

  const msgFile = path.join(os.tmpdir(), `git-commit-msg-${process.pid}-${Date.now()}.txt`);
  fsImpl.writeFileSync(msgFile, `${message}\n`, 'utf-8');
  try {
    const commitArgs = ['-C', worktreeRoot, 'commit', '-F', msgFile];
    if (opts.noVerify) {
      commitArgs.push('--no-verify');
    }
    if (opts.amend) {
      commitArgs.push('--amend');
    }
    await deps.execGit(commitArgs);
  } finally {
    try {
      fsImpl.rmSync(msgFile, { force: true });
    } catch {
      // ignore cleanup error
    }
  }

  const newHeadRes = await deps.execGit(['-C', worktreeRoot, 'rev-parse', 'HEAD']);
  const newCommit = newHeadRes.stdout.trim();
  const shortCommit = newCommit.slice(0, 7);

  log(`✓ 已提交 ${shortCommit} (${messageSource}): ${subject}`);

  return {
    exitCode: EXIT_CODES.OK,
    result: {
      ok: true,
      committed: true,
      skipped: false,
      dryRun: false,
      cwd: worktreeRoot,
      repoRoot,
      branch,
      commit: newCommit,
      shortCommit,
      subject,
      summary: subject,
      message,
      messageSource,
      ...(aiThreadLink ? { aiThreadLink } : {}),
      ...(aiThreadId ? { aiThreadId } : {}),
      ...(aiProfile ? { aiProfile } : {}),
      ...(aiModel ? { aiModel } : {}),
      stage: opts.stage,
      filesChanged: changeCtx.files.length,
      files: changeCtx.files.map((f) => f.path),
    },
  };
}

export async function runCommand(opts, deps) {
  if (opts.help || opts.subcommand === 'help') {
    return { exitCode: EXIT_CODES.OK, result: { ok: true, help: formatHelp() } };
  }
  return runCommit(opts, deps);
}
