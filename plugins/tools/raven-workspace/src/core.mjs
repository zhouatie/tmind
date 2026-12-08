import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const EXIT_CODES = {
  OK: 0,
  ERROR: 1,
  INVALID_INPUT: 2,
};

const ISSUE_KEY_RE = /\b([A-Z][A-Z0-9]+-\d+)\b/i;
const ANSI_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const MAIN_REPO_PLATFORMS = new Set(['ios', 'android', 'harmony']);

export function stripAnsi(text) {
  return typeof text === 'string' ? text.replace(ANSI_RE, '') : '';
}

export function formatCommandErrorDetail(stdout, stderr, maxChars = 1200) {
  const cleanOut = stripAnsi(stdout || '').trim();
  const cleanErr = stripAnsi(stderr || '').trim();
  const combined =
    cleanOut && cleanErr && cleanErr !== cleanOut
      ? `${cleanOut}\n${cleanErr}`
      : cleanErr || cleanOut;
  if (!combined) return '';
  if (combined.length <= maxChars) return combined;
  return `...${combined.slice(-maxChars)}`;
}

function readJsonFileSafe(filePath, fsImpl = fs) {
  if (!fsImpl.existsSync(filePath)) return null;
  try {
    return JSON.parse(fsImpl.readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

/**
 * Resolve workflow config name for non-TTY `raven new` invocations.
 * Priority:
 *  1. explicit --workflow-config flag
 *  2. env RAVEN_WORKFLOW_CONFIG (return '' so raven reads env natively)
 *  3. ~/.raven/config.json (init.defaultWorkflowConfig / agent.workflowConfig)
 *  4. ~/.raven/workflow-config.json (configName)
 *  5. ~/.raven/workflow-history.json (most recently used entry)
 */
export function resolveWorkflowConfig(opts, homeDir, fsImpl = fs, env = process.env) {
  const explicit = typeof opts?.workflowConfig === 'string' ? opts.workflowConfig.trim() : '';
  if (explicit) {
    return { name: explicit, source: 'flag' };
  }

  if (typeof env?.RAVEN_WORKFLOW_CONFIG === 'string' && env.RAVEN_WORKFLOW_CONFIG.trim()) {
    return { name: '', source: 'env' };
  }

  const ravenConfigDir = path.join(homeDir, '.raven');

  const globalConfig = readJsonFileSafe(path.join(ravenConfigDir, 'config.json'), fsImpl);
  if (globalConfig && typeof globalConfig === 'object') {
    const defaultInitCfg =
      typeof globalConfig['init.defaultWorkflowConfig'] === 'string'
        ? globalConfig['init.defaultWorkflowConfig'].trim()
        : '';
    if (defaultInitCfg) {
      return { name: defaultInitCfg, source: 'raven-config' };
    }
    const agentCfg =
      typeof globalConfig['agent.workflowConfig'] === 'string'
        ? globalConfig['agent.workflowConfig'].trim()
        : '';
    if (agentCfg) {
      return { name: agentCfg, source: 'raven-config' };
    }
  }

  const savedWorkflow = readJsonFileSafe(path.join(ravenConfigDir, 'workflow-config.json'), fsImpl);
  if (savedWorkflow && typeof savedWorkflow.configName === 'string' && savedWorkflow.configName.trim()) {
    return { name: savedWorkflow.configName.trim(), source: 'workflow-config' };
  }

  const history = readJsonFileSafe(path.join(ravenConfigDir, 'workflow-history.json'), fsImpl);
  if (history && Array.isArray(history.entries) && history.entries.length > 0) {
    const valid = history.entries
      .filter((entry) => entry && typeof entry.configName === 'string' && entry.configName.trim())
      .map((entry, idx) => ({
        name: entry.configName.trim(),
        ts: Date.parse(entry.lastUsedAt || '') || 0,
        idx,
      }))
      .sort((a, b) => (b.ts !== a.ts ? b.ts - a.ts : a.idx - b.idx));
    if (valid.length > 0) {
      return { name: valid[0].name, source: 'workflow-history' };
    }
  }

  return { name: '', source: '' };
}

export function formatHelp() {
  return `raven-workspace — 独立 Raven Workspace 管理 CLI（支持非交互幂等建区、加仓、归档）

用法:
  raven-workspace ensure --target <OM单号|URL|空间名> [options]
  raven-workspace add-repo --repos <仓库短名或URL,...> [options]
  raven-workspace archive [options]

ensure 选项:
  --target <str>         必填：OM 单号（如 OMMUSIC-4041588）、Overmind URL 或无单工作空间名
  --platform <names>     平台列表，逗号分隔（默认 febase；可选 ios,android,harmony,febase,server,rn,h5）
  --repos <items>        仓库列表，逗号分隔（支持短名、platform:name、git URL、platform:git URL；留空走轻建区）
  --branch <name>        Feature 分支名（默认 feat/<issueKey>）
  --base-branch <name>   Base 分支名（可选；留空走 raven 推荐或默认）
  --iteration <name>     迭代名（可选；绑单时自动从 raven om info 读取 sprintName）
  --scenario <names>     预定义场景名，逗号分隔（可选）
  --workflow-config <n>  指定 Raven 工作流配置名（可选；留空自动复用 ~/.raven 本地配置/历史）
  --raven-root <dir>     Raven 根目录（默认 ~/raven）

add-repo 选项:
  --cwd <dir>            工作空间目录（默认当前目录）
  --platform <name>      目标平台（默认 febase）
  --repos <items>        必填：仓库列表，逗号分隔（支持短名或 git URL）
  --branch <name>        Feature 分支名（可选）
  --base-branch <name>   Base 分支名（可选）
  --raven-root <dir>     Raven 根目录（默认 ~/raven）

archive 选项:
  --cwd <dir>            工作空间目录（默认当前目录）
  --issue <issueKey>     可选：指定归档的工单号（默认从 manifest.yaml 读取）
`;
}

export function splitCsv(raw) {
  if (!raw || typeof raw !== 'string') return [];
  return raw
    .split(/[\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function parseTarget(rawTarget) {
  const trimmed = typeof rawTarget === 'string' ? rawTarget.trim() : '';
  if (!trimmed) {
    throw new Error('缺少 --target 参数（请提供 OM 单号、Overmind URL 或工作空间名）');
  }

  const issueMatch = trimmed.match(ISSUE_KEY_RE);
  if (issueMatch) {
    const issueKey = issueMatch[1].toUpperCase();
    return {
      raw: trimmed,
      kind: 'issue',
      issueKey,
      workspaceName: null,
    };
  }

  return {
    raw: trimmed,
    kind: 'named',
    issueKey: '',
    workspaceName: trimmed,
  };
}

export function parseArgs(argv) {
  const args = [...argv];
  let subcommand = 'ensure';

  if (args.length > 0 && !args[0].startsWith('-')) {
    const first = args[0].toLowerCase();
    if (first === 'ensure' || first === 'add-repo' || first === 'archive') {
      subcommand = first;
      args.shift();
    } else if (first === 'help') {
      return { help: true, subcommand: 'help' };
    }
  }

  const opts = {
    help: false,
    subcommand,
    target: '',
    cwd: '',
    issue: '',
    platform: '',
    repos: [],
    branch: '',
    baseBranch: '',
    iteration: '',
    scenario: [],
    workflowConfig: '',
    ravenRoot: '',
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

    if (token === '--target' || token === '-t') {
      opts.target = nextValue();
    } else if (token === '--cwd') {
      opts.cwd = nextValue();
    } else if (token === '--issue' || token === '--issue-key') {
      opts.issue = nextValue();
    } else if (token === '--platform' || token === '-p') {
      opts.platform = opts.platform ? `${opts.platform},${nextValue()}` : nextValue();
    } else if (token === '--repos' || token === '--repo' || token === '-r') {
      opts.repos.push(...splitCsv(nextValue()));
    } else if (token === '--branch' || token === '-b') {
      opts.branch = nextValue();
    } else if (token === '--base-branch') {
      opts.baseBranch = nextValue();
    } else if (token === '--iteration' || token === '-i') {
      opts.iteration = nextValue();
    } else if (token === '--scenario' || token === '-s') {
      opts.scenario.push(...splitCsv(nextValue()));
    } else if (token === '--workflow-config') {
      opts.workflowConfig = nextValue();
    } else if (token === '--raven-root') {
      opts.ravenRoot = nextValue();
    } else if (!token.startsWith('-') && subcommand === 'ensure' && !opts.target) {
      opts.target = token;
    } else {
      throw new Error(`不支持的参数: ${token}`);
    }
  }

  return opts;
}

export function stripYamlScalar(raw) {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Lightweight, zero-dependency parser for Raven workspace manifest.yaml.
 */
export function parseManifestYaml(content) {
  const result = {
    name: '',
    description: '',
    created: '',
    issueKey: '',
    iteration: '',
    platforms: [],
    repos: {},
  };

  if (!content || typeof content !== 'string') {
    return result;
  }

  const lines = content.split(/\r?\n/);
  let section = null;
  let currentPlatform = null;
  let currentRepo = null;

  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#')) {
      continue;
    }

    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trim();

    if (indent === 0) {
      currentPlatform = null;
      currentRepo = null;
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx <= 0) continue;
      const key = trimmed.slice(0, colonIdx).trim();
      const val = trimmed.slice(colonIdx + 1).trim();

      if (key === 'platforms') {
        section = 'platforms';
      } else if (key === 'repos') {
        section = 'repos';
      } else {
        section = null;
        if (key === 'name' || key === 'description' || key === 'created' || key === 'issueKey' || key === 'iteration') {
          result[key] = stripYamlScalar(val);
        }
      }
      continue;
    }

    if (section === 'platforms') {
      if (trimmed.startsWith('- ')) {
        const plat = stripYamlScalar(trimmed.slice(2));
        if (plat) result.platforms.push(plat);
      }
      continue;
    }

    if (section === 'repos') {
      if (indent === 2 && trimmed.endsWith(':')) {
        currentPlatform = trimmed.slice(0, -1).trim();
        if (!result.repos[currentPlatform]) {
          result.repos[currentPlatform] = [];
        }
        currentRepo = null;
        continue;
      }

      if (currentPlatform && trimmed.startsWith('- ')) {
        currentRepo = {};
        result.repos[currentPlatform].push(currentRepo);
        const rest = trimmed.slice(2).trim();
        const colonIdx = rest.indexOf(':');
        if (colonIdx > 0) {
          const k = rest.slice(0, colonIdx).trim();
          const v = stripYamlScalar(rest.slice(colonIdx + 1));
          currentRepo[k] = v;
        }
        continue;
      }

      if (currentRepo && indent >= 6) {
        const colonIdx = trimmed.indexOf(':');
        if (colonIdx > 0) {
          const k = trimmed.slice(0, colonIdx).trim();
          const v = stripYamlScalar(trimmed.slice(colonIdx + 1));
          currentRepo[k] = v;
        }
      }
    }
  }

  return result;
}

export function flattenManifestRepos(manifest) {
  const list = [];
  if (!manifest?.repos || typeof manifest.repos !== 'object') {
    return list;
  }
  for (const [platform, items] of Object.entries(manifest.repos)) {
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      list.push({
        platform,
        name: item.name || '',
        remote: item.remote || '',
        branch: item.branch || '',
        baseBranch: item.base_branch || item.baseBranch || '',
      });
    }
  }
  return list;
}

export function normalizeRemoteForCompare(remote) {
  return String(remote || '')
    .trim()
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

export function extractRepoNameFromRemote(remote) {
  const cleaned = String(remote || '')
    .trim()
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  const parts = cleaned.split(/[/:]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : '';
}

export function parseRepoInput(rawSpec, defaultPlatform = 'febase') {
  const spec = String(rawSpec || '').trim();
  if (!spec) {
    throw new Error('仓库参数为空');
  }

  // Case 1: platform:url (e.g., febase:ssh://... or ios:https://...)
  const prefixedUrl = spec.match(/^([a-z0-9_-]+):((?:ssh|https?|git):\/\/.+|git@.+)$/i);
  if (prefixedUrl) {
    const platform = prefixedUrl[1].toLowerCase();
    const remote = prefixedUrl[2].trim();
    return {
      platform,
      remote,
      queryName: extractRepoNameFromRemote(remote),
      isDirectUrl: true,
    };
  }

  // Case 2: direct git url (ssh://..., https://..., git@...)
  if (/^(?:ssh|https?|git):\/\//i.test(spec) || /^git@/i.test(spec)) {
    return {
      platform: defaultPlatform,
      remote: spec,
      queryName: extractRepoNameFromRemote(spec),
      isDirectUrl: true,
    };
  }

  // Case 3: platform:shortName (e.g., ios:NMCommentKit)
  const prefixedName = spec.match(/^([a-z0-9_-]+):([^/:]+)$/i);
  if (prefixedName) {
    return {
      platform: prefixedName[1].toLowerCase(),
      remote: '',
      queryName: prefixedName[2].trim(),
      isDirectUrl: false,
    };
  }

  // Case 4: bare shortName (e.g., rn-community-note-publish)
  return {
    platform: defaultPlatform,
    remote: '',
    queryName: spec,
    isDirectUrl: false,
  };
}

export function extractJsonFromStdout(rawStdout) {
  const cleaned = stripAnsi(rawStdout).trim();
  if (!cleaned) return null;
  try {
    return JSON.parse(cleaned);
  } catch {
    // Strip update banner or trailing hints around JSON object
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

export function readGitOriginFromConfig(repoDir, fsImpl = fs) {
  const configPath = path.join(repoDir, '.git', 'config');
  const bareConfigPath = path.join(repoDir, 'config');
  const target = fsImpl.existsSync(configPath)
    ? configPath
    : fsImpl.existsSync(bareConfigPath)
      ? bareConfigPath
      : null;

  if (!target) return null;

  try {
    const text = fsImpl.readFileSync(target, 'utf-8');
    let inOrigin = false;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith('[')) {
        inOrigin = /^\[remote\s+"origin"\]$/i.test(line);
        continue;
      }
      if (inOrigin) {
        const match = line.match(/^url\s*=\s*(.+)$/);
        if (match) {
          return match[1].trim();
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function findLocalPoolRemote(ravenRoot, platform, repoName, fsImpl = fs) {
  const platformDir = path.join(ravenRoot, 'repos', platform);
  if (!fsImpl.existsSync(platformDir)) return null;

  const exactDir = path.join(platformDir, repoName);
  if (fsImpl.existsSync(exactDir)) {
    const url = readGitOriginFromConfig(exactDir, fsImpl);
    if (url) return { name: repoName, remote: url, source: 'local-pool' };
  }

  try {
    const entries = fsImpl.readdirSync(platformDir, { withFileTypes: true });
    const lowerTarget = repoName.toLowerCase();
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.toLowerCase() === lowerTarget) {
        const url = readGitOriginFromConfig(path.join(platformDir, entry.name), fsImpl);
        if (url) return { name: entry.name, remote: url, source: 'local-pool' };
      }
    }
  } catch {
    // ignore scan errors
  }

  return null;
}

export async function resolveRepoSpec(rawSpec, options, deps) {
  const parsed = parseRepoInput(rawSpec, options.defaultPlatform);
  if (parsed.isDirectUrl) {
    return {
      platform: parsed.platform,
      name: parsed.queryName,
      remote: parsed.remote,
      source: 'direct-url',
    };
  }

  const fsImpl = deps.fs || fs;

  // 1. Fast path: local clone pool ~/raven/repos/<platform>/<name>
  const localMatch = findLocalPoolRemote(options.ravenRoot, parsed.platform, parsed.queryName, fsImpl);
  if (localMatch) {
    deps.log?.(`[raven-workspace] 从本地仓库池解析 ${parsed.queryName} → ${localMatch.remote}`);
    return {
      platform: parsed.platform,
      name: localMatch.name,
      remote: localMatch.remote,
      source: 'local-pool',
    };
  }

  // 2. If inside an existing workspace on iOS, try `raven ws components`
  if (options.workspaceDir && parsed.platform === 'ios') {
    try {
      const compRes = await deps.execRaven(
        ['ws', 'components', '--platform', 'ios', '--query', parsed.queryName, '--json'],
        { cwd: options.workspaceDir }
      );
      const payload = extractJsonFromStdout(compRes.stdout);
      const items = Array.isArray(payload) ? payload : Array.isArray(payload?.items) ? payload.items : [];
      const exact = items.find(
        (item) =>
          item &&
          typeof item.name === 'string' &&
          item.name.toLowerCase() === parsed.queryName.toLowerCase() &&
          typeof item.remote === 'string'
      );
      if (exact) {
        return {
          platform: parsed.platform,
          name: exact.name,
          remote: exact.remote,
          source: 'ws-components',
        };
      }
    } catch {
      // fall through to available-repos
    }
  }

  // 3. Fallback: `raven ws available-repos --platform <platform>` (cached per platform)
  if (!options.availableReposCache.has(parsed.platform)) {
    deps.log?.(`[raven-workspace] 正在查询 ${parsed.platform} 平台可用仓库列表...`);
    try {
      const res = await deps.execRaven(['ws', 'available-repos', '--platform', parsed.platform]);
      const payload = extractJsonFromStdout(res.stdout);
      const items = Array.isArray(payload?.items) ? payload.items : Array.isArray(payload) ? payload : [];
      options.availableReposCache.set(parsed.platform, items);
    } catch (err) {
      options.availableReposCache.set(parsed.platform, []);
      deps.log?.(`[raven-workspace] 查询 available-repos 失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const available = options.availableReposCache.get(parsed.platform) || [];
  const lower = parsed.queryName.toLowerCase();
  const exactRemote = available.find(
    (item) =>
      item &&
      typeof item.name === 'string' &&
      item.name.toLowerCase() === lower &&
      typeof item.remote === 'string' &&
      item.remote.trim()
  );

  if (exactRemote) {
    deps.log?.(`[raven-workspace] 从平台目录解析 ${parsed.queryName} → ${exactRemote.remote}`);
    return {
      platform: parsed.platform,
      name: exactRemote.name,
      remote: exactRemote.remote.trim(),
      source: 'available-repos',
    };
  }

  // Suggest up to 5 partial matches if exact name not found
  const fuzzy = available
    .filter((item) => item && typeof item.name === 'string' && item.name.toLowerCase().includes(lower))
    .slice(0, 5)
    .map((item) => item.name);

  const hint = fuzzy.length > 0 ? `；近似仓库：${fuzzy.join(', ')}` : '';
  throw new Error(
    `未在 ${parsed.platform} 平台找到仓库 "${parsed.queryName}"，请确认名称或直接传入完整 git URL${hint}`
  );
}

export function findExistingWorkspace(ravenRoot, target, fsImpl = fs) {
  const activeDir = path.join(ravenRoot, 'active');
  if (!fsImpl.existsSync(activeDir)) {
    return null;
  }

  let entries;
  try {
    entries = fsImpl.readdirSync(activeDir, { withFileTypes: true });
  } catch {
    return null;
  }

  let suffixFallback = null;

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const wsPath = path.join(activeDir, entry.name);
    const manifestPath = path.join(wsPath, 'manifest.yaml');

    if (target.kind === 'named') {
      if (entry.name === target.workspaceName) {
        const manifest = fsImpl.existsSync(manifestPath)
          ? parseManifestYaml(fsImpl.readFileSync(manifestPath, 'utf-8'))
          : null;
        return { cwd: wsPath, manifest };
      }
      continue;
    }

    if (fsImpl.existsSync(manifestPath)) {
      try {
        const manifest = parseManifestYaml(fsImpl.readFileSync(manifestPath, 'utf-8'));
        if (manifest.issueKey && manifest.issueKey.toUpperCase() === target.issueKey) {
          return { cwd: wsPath, manifest };
        }
      } catch {
        // ignore broken manifest
      }
    }

    if (entry.name.toUpperCase().endsWith(`-${target.issueKey}`) || entry.name.toUpperCase() === target.issueKey) {
      suffixFallback = { cwd: wsPath, manifest: null };
    }
  }

  return suffixFallback;
}

export function readLastWorkspaceFile(homeDir, fsImpl = fs) {
  const filePath = path.join(homeDir, '.raven', 'last-workspace');
  if (!fsImpl.existsSync(filePath)) return '';
  try {
    return fsImpl.readFileSync(filePath, 'utf-8').trim();
  } catch {
    return '';
  }
}

export function locateCreatedWorkspace(ravenRoot, homeDir, target, createOutput, fsImpl = fs) {
  // 1. Authoritative scan of ~/raven/active/*/manifest.yaml
  const scanned = findExistingWorkspace(ravenRoot, target, fsImpl);
  if (scanned) {
    return scanned;
  }

  // 2. Fallback: ~/.raven/last-workspace
  const lastWs = readLastWorkspaceFile(homeDir, fsImpl);
  if (lastWs && fsImpl.existsSync(lastWs)) {
    const base = path.basename(lastWs).toUpperCase();
    const matchesTarget =
      target.kind === 'issue'
        ? base.includes(target.issueKey)
        : base === target.workspaceName.toUpperCase();
    if (matchesTarget) {
      const manifestPath = path.join(lastWs, 'manifest.yaml');
      const manifest = fsImpl.existsSync(manifestPath)
        ? parseManifestYaml(fsImpl.readFileSync(manifestPath, 'utf-8'))
        : null;
      return { cwd: lastWs, manifest };
    }
  }

  // 3. Fallback: scan command output for path under activeDir
  const activeDir = path.join(ravenRoot, 'active');
  const cleaned = stripAnsi(createOutput || '');
  const escapedActive = activeDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pathRe = new RegExp(`(${escapedActive}/[^\\s'"\\n]+)`, 'g');
  let match;
  while ((match = pathRe.exec(cleaned)) !== null) {
    const candidate = match[1].replace(/[.,;:)\]]+$/, '');
    if (fsImpl.existsSync(candidate)) {
      const manifestPath = path.join(candidate, 'manifest.yaml');
      const manifest = fsImpl.existsSync(manifestPath)
        ? parseManifestYaml(fsImpl.readFileSync(manifestPath, 'utf-8'))
        : null;
      return { cwd: candidate, manifest };
    }
  }

  return null;
}

async function fetchOmInfo(issueKey, deps) {
  try {
    const res = await deps.execRaven(['om', 'info', issueKey, '--json']);
    const parsed = extractJsonFromStdout(res.stdout);
    const data = parsed?.data || parsed;
    if (data && typeof data === 'object') {
      return {
        issueKey: data.issueKey || issueKey,
        title: typeof data.title === 'string' ? data.title : '',
        sprintName: typeof data.sprintName === 'string' ? data.sprintName.trim() : '',
      };
    }
  } catch (err) {
    deps.log?.(
      `[raven-workspace] 获取 Overmind 工单信息失败（继续降级处理）: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  return { issueKey, title: '', sprintName: '' };
}

async function resolveDefaultBaseBranch(wsDir, platform, iteration, deps) {
  if (!MAIN_REPO_PLATFORMS.has(platform)) {
    return '';
  }
  try {
    const args = ['ws', 'base-branches', '--platform', platform, '--json'];
    if (iteration) {
      args.push('--iteration', iteration);
    }
    const res = await deps.execRaven(args, { cwd: wsDir });
    const parsed = extractJsonFromStdout(res.stdout);
    const candidates = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.branches)
        ? parsed.branches
        : Array.isArray(parsed?.candidates)
          ? parsed.candidates
          : [];
    if (candidates.length > 0) {
      const first = candidates[0];
      if (typeof first === 'string') return first.trim();
      if (first && typeof first.branch === 'string') return first.branch.trim();
      if (first && typeof first.name === 'string') return first.name.trim();
    }
  } catch {
    // ignore and let raven decide
  }
  return '';
}

function isRepoAlreadyPresent(existingRepos, candidate) {
  const targetRemote = normalizeRemoteForCompare(candidate.remote);
  const targetName = String(candidate.name || '').toLowerCase();
  return existingRepos.some((repo) => {
    if (repo.platform !== candidate.platform) return false;
    if (targetRemote && normalizeRemoteForCompare(repo.remote) === targetRemote) return true;
    if (targetName && repo.name.toLowerCase() === targetName) return true;
    return false;
  });
}

async function addMissingRepos(wsDir, resolvedRepos, options, deps) {
  const fsImpl = deps.fs || fs;
  const manifestPath = path.join(wsDir, 'manifest.yaml');
  const currentManifest = fsImpl.existsSync(manifestPath)
    ? parseManifestYaml(fsImpl.readFileSync(manifestPath, 'utf-8'))
    : null;
  const existingRepos = flattenManifestRepos(currentManifest);

  const added = [];
  const skipped = [];

  for (const repo of resolvedRepos) {
    if (isRepoAlreadyPresent(existingRepos, repo)) {
      deps.log?.(`[raven-workspace] 仓库已存在，跳过: ${repo.platform}/${repo.name}`);
      skipped.push(repo);
      continue;
    }

    const args = ['ws', 'add-repo', '--platform', repo.platform, '--remote', repo.remote];
    if (options.branch) {
      args.push('--branch', options.branch);
    }
    let baseBranch = options.baseBranch;
    if (!baseBranch && MAIN_REPO_PLATFORMS.has(repo.platform)) {
      baseBranch = await resolveDefaultBaseBranch(
        wsDir,
        repo.platform,
        options.iteration || currentManifest?.iteration || '',
        deps
      );
    }
    if (baseBranch) {
      args.push('--base-branch', baseBranch);
    }

    deps.log?.(`[raven-workspace] 添加仓库: ${repo.platform}/${repo.name} (${repo.remote})`);
    await deps.execRaven(args, { cwd: wsDir });
    added.push(repo);
    existingRepos.push({
      platform: repo.platform,
      name: repo.name,
      remote: repo.remote,
      branch: options.branch || '',
      baseBranch: baseBranch || '',
    });
  }

  return { added, skipped };
}

function buildEnsureResult(action, wsDir, manifest, extras = {}) {
  const repos = flattenManifestRepos(manifest);
  const primaryBranch =
    extras.branch ||
    repos.find((r) => r.branch)?.branch ||
    (manifest?.issueKey ? `feat/${manifest.issueKey}` : '');

  return {
    ok: true,
    action,
    cwd: wsDir,
    workspaceName: path.basename(wsDir),
    issueKey: manifest?.issueKey || extras.issueKey || '',
    title: manifest?.name || extras.title || path.basename(wsDir),
    branch: primaryBranch,
    iteration: manifest?.iteration || extras.iteration || '',
    platforms: manifest?.platforms?.length ? manifest.platforms : extras.platforms || [],
    repos,
    ...(extras.addedRepos ? { addedRepos: extras.addedRepos } : {}),
    ...(extras.skippedRepos ? { skippedRepos: extras.skippedRepos } : {}),
  };
}

export async function runEnsureWorkspace(opts, deps) {
  const fsImpl = deps.fs || fs;
  const homeDir = deps.homeDir || os.homedir();
  const ravenRoot = path.resolve(opts.ravenRoot || path.join(homeDir, 'raven'));
  const target = parseTarget(opts.target);

  const requestedPlatforms = splitCsv(opts.platform).map((p) => p.toLowerCase());
  const defaultPlatform = requestedPlatforms[0] || 'febase';
  const availableReposCache = new Map();

  // 1. Idempotent reuse check
  const existing = findExistingWorkspace(ravenRoot, target, fsImpl);
  if (existing) {
    deps.log?.(`[raven-workspace] 复用已有工作空间: ${existing.cwd}`);
    let addedRepos;
    let skippedRepos;
    const branch = opts.branch || (target.issueKey ? `feat/${target.issueKey}` : '');

    if (opts.repos.length > 0) {
      const resolvedRepos = [];
      for (const spec of opts.repos) {
        resolvedRepos.push(
          await resolveRepoSpec(
            spec,
            { ravenRoot, defaultPlatform, workspaceDir: existing.cwd, availableReposCache },
            deps
          )
        );
      }
      const addRes = await addMissingRepos(
        existing.cwd,
        resolvedRepos,
        {
          branch,
          baseBranch: opts.baseBranch,
          iteration: opts.iteration || existing.manifest?.iteration || '',
        },
        deps
      );
      addedRepos = addRes.added;
      skippedRepos = addRes.skipped;
    }

    const manifestPath = path.join(existing.cwd, 'manifest.yaml');
    const latestManifest = fsImpl.existsSync(manifestPath)
      ? parseManifestYaml(fsImpl.readFileSync(manifestPath, 'utf-8'))
      : existing.manifest;

    return {
      exitCode: EXIT_CODES.OK,
      result: buildEnsureResult('reused', existing.cwd, latestManifest, {
        issueKey: target.issueKey,
        branch,
        platforms: requestedPlatforms,
        addedRepos,
        skippedRepos,
      }),
    };
  }

  // 2. Create new workspace
  let omInfo = { issueKey: target.issueKey, title: '', sprintName: '' };
  if (target.kind === 'issue') {
    deps.log?.(`[raven-workspace] 查询 Overmind 工单信息: ${target.issueKey}`);
    omInfo = await fetchOmInfo(target.issueKey, deps);
  }

  const iteration = opts.iteration || omInfo.sprintName || '';
  const branch =
    opts.branch ||
    (target.kind === 'issue' ? `feat/${target.issueKey}` : `feat/${target.workspaceName}`);

  const resolvedRepos = [];
  for (const spec of opts.repos) {
    resolvedRepos.push(
      await resolveRepoSpec(spec, { ravenRoot, defaultPlatform, availableReposCache }, deps)
    );
  }

  const allPlatforms = Array.from(
    new Set([...requestedPlatforms, ...resolvedRepos.map((r) => r.platform)])
  );
  const hasMainRepoPlatform = allPlatforms.some((p) => MAIN_REPO_PLATFORMS.has(p));
  const hasExplicitRepoSource =
    resolvedRepos.length > 0 || opts.scenario.length > 0 || hasMainRepoPlatform;

  let createOutput = '';
  let needPostAddRepos = false;

  const resolvedWorkflow = resolveWorkflowConfig(opts, homeDir, fsImpl, deps.env ?? process.env);
  if (resolvedWorkflow.name) {
    deps.log?.(
      `[raven-workspace] 使用工作流配置: ${resolvedWorkflow.name} (${resolvedWorkflow.source})`
    );
  }

  if (target.kind === 'named') {
    const args = ['new', target.workspaceName, '--yes', '--agent-bootstrap'];
    if (opts.branch) {
      args.push('--branch', branch);
    }
    if (iteration) {
      args.push('--iteration', iteration);
    }
    if (resolvedWorkflow.name) {
      args.push('--workflow-config', resolvedWorkflow.name);
    }
    deps.log?.(`[raven-workspace] 创建无单工作空间: raven ${args.join(' ')}`);
    const res = await deps.execRaven(args);
    createOutput = `${res.stdout || ''}\n${res.stderr || ''}`;
    needPostAddRepos = resolvedRepos.length > 0;
  } else if (hasExplicitRepoSource && iteration) {
    const args = ['new', target.issueKey, '--yes'];
    if (opts.scenario.length > 0) {
      args.push('--scenario', opts.scenario.join(','));
    }
    const effectivePlatforms = allPlatforms.length > 0 ? allPlatforms : [defaultPlatform];
    args.push('--platform', effectivePlatforms.join(','));
    for (const repo of resolvedRepos) {
      args.push('--repo', `${repo.platform}:${repo.remote}`);
    }
    args.push('--branch', branch);
    args.push('--iteration', iteration);
    if (opts.baseBranch) {
      args.push('--base-branch', opts.baseBranch);
    }
    if (resolvedWorkflow.name) {
      args.push('--workflow-config', resolvedWorkflow.name);
    }
    deps.log?.(`[raven-workspace] 创建工作空间: raven ${args.join(' ')}`);
    const res = await deps.execRaven(args);
    createOutput = `${res.stdout || ''}\n${res.stderr || ''}`;
  } else {
    // Lightweight / lazy-repo bootstrap mode (also safely handles tickets with no sprint yet)
    const args = ['new', target.issueKey, '--yes', '--agent-bootstrap'];
    if (branch) {
      args.push('--branch', branch);
    }
    if (iteration) {
      args.push('--iteration', iteration);
    }
    if (resolvedWorkflow.name) {
      args.push('--workflow-config', resolvedWorkflow.name);
    }
    deps.log?.(`[raven-workspace] 轻建区模式创建工作空间: raven ${args.join(' ')}`);
    const res = await deps.execRaven(args);
    createOutput = `${res.stdout || ''}\n${res.stderr || ''}`;
    needPostAddRepos = resolvedRepos.length > 0;
  }

  const located = locateCreatedWorkspace(ravenRoot, homeDir, target, createOutput, fsImpl);
  if (!located) {
    throw new Error(
      `raven new 执行完成，但未在 ${path.join(ravenRoot, 'active')} 中定位到新工作空间目录`
    );
  }

  let addedRepos;
  let skippedRepos;
  if (needPostAddRepos) {
    const addRes = await addMissingRepos(
      located.cwd,
      resolvedRepos,
      { branch, baseBranch: opts.baseBranch, iteration },
      deps
    );
    addedRepos = addRes.added;
    skippedRepos = addRes.skipped;
  }

  const manifestPath = path.join(located.cwd, 'manifest.yaml');
  const latestManifest = fsImpl.existsSync(manifestPath)
    ? parseManifestYaml(fsImpl.readFileSync(manifestPath, 'utf-8'))
    : located.manifest;

  return {
    exitCode: EXIT_CODES.OK,
    result: buildEnsureResult('created', located.cwd, latestManifest, {
      issueKey: target.issueKey,
      title: omInfo.title,
      branch,
      iteration,
      platforms: allPlatforms.length > 0 ? allPlatforms : requestedPlatforms,
      addedRepos,
      skippedRepos,
    }),
  };
}

export async function runAddRepo(opts, deps) {
  const fsImpl = deps.fs || fs;
  const homeDir = deps.homeDir || os.homedir();
  const ravenRoot = path.resolve(opts.ravenRoot || path.join(homeDir, 'raven'));
  const wsDir = path.resolve(opts.cwd || process.cwd());

  if (opts.repos.length === 0) {
    throw new Error('缺少 --repos 参数（请提供至少一个仓库短名或 git URL）');
  }

  const manifestPath = path.join(wsDir, 'manifest.yaml');
  if (!fsImpl.existsSync(manifestPath)) {
    throw new Error(`目录不是有效的 Raven 工作空间（缺少 manifest.yaml）: ${wsDir}`);
  }

  const manifest = parseManifestYaml(fsImpl.readFileSync(manifestPath, 'utf-8'));
  const defaultPlatform = splitCsv(opts.platform)[0]?.toLowerCase() || manifest.platforms[0] || 'febase';
  const availableReposCache = new Map();

  const resolvedRepos = [];
  for (const spec of opts.repos) {
    resolvedRepos.push(
      await resolveRepoSpec(
        spec,
        { ravenRoot, defaultPlatform, workspaceDir: wsDir, availableReposCache },
        deps
      )
    );
  }

  const branch = opts.branch || (manifest.issueKey ? `feat/${manifest.issueKey}` : '');
  const { added, skipped } = await addMissingRepos(
    wsDir,
    resolvedRepos,
    {
      branch,
      baseBranch: opts.baseBranch,
      iteration: manifest.iteration,
    },
    deps
  );

  const latestManifest = parseManifestYaml(fsImpl.readFileSync(manifestPath, 'utf-8'));
  return {
    exitCode: EXIT_CODES.OK,
    result: {
      ok: true,
      action: 'add-repo',
      cwd: wsDir,
      issueKey: latestManifest.issueKey || '',
      addedRepos: added,
      skippedRepos: skipped,
      repos: flattenManifestRepos(latestManifest),
    },
  };
}

export async function runArchiveWorkspace(opts, deps) {
  const fsImpl = deps.fs || fs;
  const wsDir = path.resolve(opts.cwd || process.cwd());
  const manifestPath = path.join(wsDir, 'manifest.yaml');

  if (!fsImpl.existsSync(manifestPath)) {
    throw new Error(`安全拦截：目录不含 manifest.yaml，拒绝归档: ${wsDir}`);
  }

  const manifest = parseManifestYaml(fsImpl.readFileSync(manifestPath, 'utf-8'));
  const issueKey = opts.issue || manifest.issueKey || '';

  const args = ['ws', 'archive'];
  if (opts.issue) {
    args.push(opts.issue);
  }

  deps.log?.(`[raven-workspace] 正在归档工作空间: ${wsDir} (${issueKey || path.basename(wsDir)})`);
  await deps.execRaven(args, { cwd: wsDir });

  return {
    exitCode: EXIT_CODES.OK,
    result: {
      ok: true,
      action: 'archived',
      previousCwd: wsDir,
      workspaceName: path.basename(wsDir),
      issueKey,
    },
  };
}

export async function runCommand(opts, deps) {
  if (opts.subcommand === 'add-repo') {
    return runAddRepo(opts, deps);
  }
  if (opts.subcommand === 'archive') {
    return runArchiveWorkspace(opts, deps);
  }
  return runEnsureWorkspace(opts, deps);
}
