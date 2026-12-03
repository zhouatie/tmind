const TARGET_ENV = 'PRETEST';

const SUCCESS_STATUSES = new Set(['COMPLETED', 'SUCCEEDED', 'SUCCESS']);
const FAILURE_STATUSES = new Set(['FAILED', 'FAIL', 'ERROR', 'CANCELED', 'CANCELLED', 'ABORTED']);
const ACTIVE_STATUSES = new Set(['BUILDING', 'DEPLOYING', 'RUNNING', 'PENDING', 'QUEUED', 'WAITING', 'IN_PROGRESS']);

export const EXIT_CODES = {
  OK: 0,
  ERROR: 1,
  INVALID_INPUT: 2,
  DOMAIN_CONFLICT: 3,
  DEPLOY_FAILED: 4,
  TIMEOUT: 5,
};

export function formatHelp() {
  return `Usage: febase-pretest-deploy [options]

Deploy a Febase project to PRETEST (预发测试环境) only, via deterministic git + mws CLI calls.
Hard guardrail: NEVER touches TEST / REGRESSION / PRE / ONLINE or releases other sprints' domains.

Options:
  --cwd <dir>               Local git repository directory (default: current working directory)
  --app-id <id>             Explicit Febase appId (optional; auto-resolved via git remote)
  --git <url>               Explicit git repository URL (optional; read from origin remote)
  --branch <name>           Target git branch (optional; defaults to current local branch)
  --issue-key <key>         Overmind issue key, e.g. OMMUSIC-4041588 (auto-extracted from branch if omitted)
  --sprint-id <id>          Reuse an existing Febase sprintId (optional)
  --env-name <domain|num>   Explicit PRETEST domain or shorthand number, e.g. 131 (optional; reuses bound or auto-picks)
  --on-conflict <fail|auto> Action when explicit --env-name is occupied (default: fail)
  --poll-interval <sec>     Status polling interval in seconds (default: 20)
  --timeout <sec>           Max wait time in seconds (default: 1200)
  --no-wait                 Trigger deploy and return immediately without polling
  --skip-push-check         Skip checking that local HEAD matches remote branch HEAD
  --dry-run                 Read-only preflight check; prints plan without mutating Febase
  -h, --help                Show this help message
`;
}

export function parseArgs(argv) {
  const opts = {
    cwd: process.cwd(),
    appId: undefined,
    git: undefined,
    branch: undefined,
    issueKey: undefined,
    sprintId: undefined,
    envName: undefined,
    onConflict: 'fail',
    pollIntervalSec: 20,
    timeoutSec: 1200,
    wait: true,
    skipPushCheck: false,
    dryRun: false,
    help: false,
  };

  const readValue = (flag, idx) => {
    const val = argv[idx + 1];
    if (val === undefined || val.startsWith('-')) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--cwd') {
      opts.cwd = readValue(arg, i);
      i += 1;
    } else if (arg === '--app-id') {
      const n = Number(readValue(arg, i));
      if (!Number.isInteger(n) || n <= 0) throw new Error('--app-id must be a positive integer');
      opts.appId = n;
      i += 1;
    } else if (arg === '--git') {
      opts.git = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--branch') {
      opts.branch = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--issue-key') {
      opts.issueKey = readValue(arg, i).trim().toUpperCase();
      i += 1;
    } else if (arg === '--sprint-id') {
      const n = Number(readValue(arg, i));
      if (!Number.isInteger(n) || n <= 0) throw new Error('--sprint-id must be a positive integer');
      opts.sprintId = n;
      i += 1;
    } else if (arg === '--env-name') {
      opts.envName = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--on-conflict') {
      const mode = readValue(arg, i).trim().toLowerCase();
      if (mode !== 'fail' && mode !== 'auto') {
        throw new Error('--on-conflict must be "fail" or "auto"');
      }
      opts.onConflict = mode;
      i += 1;
    } else if (arg === '--poll-interval') {
      const n = Number(readValue(arg, i));
      if (!Number.isFinite(n) || n <= 0) throw new Error('--poll-interval must be a positive number');
      opts.pollIntervalSec = n;
      i += 1;
    } else if (arg === '--timeout') {
      const n = Number(readValue(arg, i));
      if (!Number.isFinite(n) || n <= 0) throw new Error('--timeout must be a positive number');
      opts.timeoutSec = n;
      i += 1;
    } else if (arg === '--no-wait') {
      opts.wait = false;
    } else if (arg === '--skip-push-check') {
      opts.skipPushCheck = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

export function stripAnsi(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/\u001b\[[0-9;]*m/g, '');
}

export function extractIssueKey(text) {
  if (!text || typeof text !== 'string') return undefined;
  const match = text.match(/(?:^|[^A-Za-z0-9])((?:OM[A-Z]+|DUBHE)-\d+)(?:$|[^0-9])/i);
  return match ? match[1].toUpperCase() : undefined;
}

export function tryParseJson(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return value;
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

export function unwrapMwsResponse(resp, label) {
  if (!resp || typeof resp !== 'object') {
    throw new Error(`${label}: empty response from mws`);
  }
  if (typeof resp.code === 'number' && resp.code !== 200) {
    const detail =
      typeof resp.data === 'string' && resp.data.trim()
        ? `${resp.message || 'error'} (${resp.data.trim()})`
        : resp.message || `HTTP ${resp.code}`;
    const err = new Error(`${label}: ${detail}`);
    err.mwsCode = resp.code;
    err.mwsResponse = resp;
    throw err;
  }
  return tryParseJson(resp.data);
}

export function isDomainConflictError(err) {
  const msg = String(err?.message || '') + ' ' + String(err?.mwsResponse?.message || '');
  return /占用|occupied|already.*in.*use|已被.*使用|已被发布流程/i.test(msg);
}

export function parseSprintId(data) {
  if (typeof data === 'number' && Number.isInteger(data)) return data;
  if (data && typeof data === 'object') {
    const candidate = data.sprintId ?? data.id ?? data?.sprint?.id;
    if (candidate !== undefined && Number.isInteger(Number(candidate))) {
      return Number(candidate);
    }
  }
  if (typeof data === 'string') {
    const match =
      data.match(/sprintId\s*[:=：]\s*(\d+)/i) ||
      data.match(/发布单(?:ID|号)?\s*[:=：]\s*(\d+)/i) ||
      data.match(/\bid\s*[:=：]\s*(\d+)/i);
    if (match) return Number(match[1]);
  }
  return undefined;
}

export function parseEnvName(data) {
  if (data && typeof data === 'object') {
    const candidate = data.envName ?? data.domain ?? data.name;
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  if (typeof data === 'string') {
    const match =
      data.match(/envName\s*[:=：]\s*([^\s,\n]+)/i) ||
      data.match(/域名\s*[:=：]\s*([^\s,\n]+)/);
    if (match) return match[1].trim();
  }
  return undefined;
}

export function mapOvermindIssueType(rawType) {
  const upper = String(rawType || '').toUpperCase();
  if (upper === 'BUG') return 'BUG';
  if (upper === 'FAULT') return 'FAULT';
  if (upper === 'DATA_ABNORMAL') return 'DATA_ABNORMAL';
  return 'TASK';
}

export function findMatchingSprint(sprints, { branch, issueKey }) {
  if (!Array.isArray(sprints)) return undefined;
  const active = sprints.filter((s) => s && !s.isFinished);
  const byBranch = active.filter((s) => s.branch === branch);
  if (byBranch.length > 0) {
    byBranch.sort((a, b) => Number(b.id || 0) - Number(a.id || 0));
    if (issueKey) {
      const exact = byBranch.find((s) => {
        const k = s?.exts?.issue?.key || s?.source;
        return typeof k === 'string' && k.toUpperCase() === issueKey.toUpperCase();
      });
      if (exact) return exact;
    }
    return byBranch[0];
  }
  return undefined;
}

export function resolvePretestEnvName(input, { poolDomains = [], boundDomains = [] } = {}) {
  if (!input || typeof input !== 'string') {
    return { ok: true, envName: undefined };
  }
  const trimmed = input.trim();
  if (!trimmed) {
    return { ok: true, envName: undefined };
  }

  // Full domain name (contains a dot) -> use as-is
  if (trimmed.includes('.')) {
    return { ok: true, envName: trimmed, matchedBy: 'exact' };
  }

  // Deduplicated candidate pool: sprint's bound PRETEST domains + app's PRETEST domain pool
  const seen = new Set();
  const allDomains = [];
  for (const raw of [...boundDomains, ...poolDomains]) {
    const name = typeof raw === 'string' ? raw.trim() : typeof raw?.name === 'string' ? raw.name.trim() : '';
    if (name && !seen.has(name)) {
      seen.add(name);
      allDomains.push(name);
    }
  }

  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let pattern;
  if (/^\d+$/.test(trimmed)) {
    // Pure number like "131" -> matches qa-test131.pretest... or st.qa-test131.pretest..., not 1310
    pattern = new RegExp(`(?:^|[.-])(?:qa-)?test${escaped}(?:\\.|$)`, 'i');
  } else {
    // Shorthand like "test131" or "qa-test131" -> matches as exact label or with qa- prefix
    pattern = new RegExp(`(?:^|\\.)(?:qa-)?${escaped}(?:\\.|$)`, 'i');
  }

  const matches = allDomains.filter((d) => pattern.test(d));
  if (matches.length === 1) {
    return { ok: true, envName: matches[0], matchedBy: 'shorthand' };
  }
  if (matches.length === 0) {
    return {
      ok: false,
      status: 'domain_not_found',
      error: `No PRETEST domain matching "${trimmed}" found in this app's domain pool.`,
      matches: [],
    };
  }
  return {
    ok: false,
    status: 'ambiguous_domain',
    error: `Multiple PRETEST domains match "${trimmed}": ${matches.join(', ')}. Pass the full domain explicitly.`,
    matches,
  };
}

export function extractCandidatePretestDomains(domainsPayload, { exclude = [], limit = 10 } = {}) {
  if (!Array.isArray(domainsPayload)) return [];
  const excluded = new Set(exclude.filter(Boolean));
  const idle = [];
  const rest = [];
  for (const item of domainsPayload) {
    if (!item || typeof item !== 'object') continue;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name || excluded.has(name)) continue;
    if (item.isBusy === false) {
      idle.push(name);
    } else {
      rest.push(name);
    }
  }
  return [...idle, ...rest].slice(0, limit);
}

export function parseDeployEnvsStatusText(text) {
  if (typeof text !== 'string') return [];
  const entries = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes('域名:')) continue;
    const m = line.match(
      /^([^:：]+)[:：]\s*([A-Z_]+)\s*\|\s*域名[:：]\s*([^\s|]+)(.*)$/
    );
    if (!m) continue;
    const provider = m[1].trim();
    const status = m[2].trim().toUpperCase();
    const domain = m[3].trim();
    const rest = m[4] || '';
    const versionMatch = rest.match(/版本[:：]\s*([^\s|]+)/);
    const branchMatch = rest.match(/分支[:：]\s*([^\s|]+)/);
    const operatorMatch = rest.match(/操作人[:：]\s*([^|]+)/);
    entries.push({
      provider,
      status,
      domain,
      version: versionMatch ? versionMatch[1].trim() : undefined,
      branch: branchMatch ? branchMatch[1].trim() : undefined,
      operator: operatorMatch ? operatorMatch[1].trim() : undefined,
    });
  }
  return entries;
}

export function evaluateDeployProgress(entries, targetDomain, preVersions, sawProgress, elapsedMs) {
  const matched = entries.filter((e) => e.domain === targetDomain);
  if (matched.length === 0) {
    return { phase: 'running', sawProgress, matched };
  }

  let nextSawProgress = sawProgress;
  for (const item of matched) {
    if (ACTIVE_STATUSES.has(item.status)) {
      nextSawProgress = true;
    }
    const prevVer = preVersions.get(item.provider);
    if (item.version && prevVer && item.version !== prevVer) {
      nextSawProgress = true;
    }
    if (!prevVer && item.version && SUCCESS_STATUSES.has(item.status)) {
      nextSawProgress = true;
    }
  }

  const failed = matched.filter((e) => FAILURE_STATUSES.has(e.status));
  if (failed.length > 0 && (nextSawProgress || elapsedMs >= 15_000)) {
    return { phase: 'failed', sawProgress: nextSawProgress, matched };
  }

  const anyActive = matched.some((e) => ACTIVE_STATUSES.has(e.status));
  if (anyActive) {
    return { phase: 'running', sawProgress: true, matched };
  }

  const allSucceeded = matched.every((e) => SUCCESS_STATUSES.has(e.status));
  if (allSucceeded) {
    // Guard against reading stale COMPLETED status right after triggering a re-deploy
    const hadPreviousVersion = matched.some((e) => preVersions.has(e.provider));
    const versionUpdated = matched.every((e) => {
      const prev = preVersions.get(e.provider);
      return !prev || (e.version && e.version !== prev);
    });
    if (!hadPreviousVersion || nextSawProgress || versionUpdated || elapsedMs >= 30_000) {
      return { phase: 'completed', sawProgress: nextSawProgress, matched };
    }
  }

  return { phase: 'running', sawProgress: nextSawProgress, matched };
}

export function buildFebaseSprintUrl({ tenantId, groupId, appId, sprintId, febaseUrl }) {
  if (typeof febaseUrl === 'string' && febaseUrl.startsWith('http')) {
    return febaseUrl;
  }
  const params = new URLSearchParams();
  if (tenantId) params.set('tenantId', String(tenantId));
  if (groupId) params.set('groupId', String(groupId));
  params.set('appId', String(appId));
  params.set('sprintId', String(sprintId));
  return `https://febase.netease.com/application/sprint/detail?${params.toString()}`;
}

function buildResult(partial) {
  return {
    ok: false,
    env: TARGET_ENV,
    ...partial,
  };
}

export async function runPretestDeploy(options, deps) {
  const {
    execGit,
    callMws,
    sleep,
    now = () => Date.now(),
    log = () => {},
  } = deps;

  const cwd = options.cwd || process.cwd();

  // Step 1: Resolve git remote + branch + verify remote push
  let gitUrl = options.git;
  let branch = options.branch;
  let localCommit;
  let remoteCommit;

  if (!gitUrl && !options.appId) {
    gitUrl = (await execGit(['remote', 'get-url', 'origin'], cwd)).trim();
  }
  if (!branch) {
    branch = (await execGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd)).trim();
    if (!branch || branch === 'HEAD') {
      return {
        exitCode: EXIT_CODES.INVALID_INPUT,
        result: buildResult({
          status: 'invalid_input',
          error: 'Current git HEAD is detached; pass --branch explicitly.',
        }),
      };
    }
  }

  // Step 2: Resolve Febase app metadata
  log(`[1/6] Resolving Febase app...`);
  let app;
  if (options.appId) {
    const resp = await callMws(
      'febase',
      'app-info',
      { appId: options.appId, fullResponse: true },
      'Resolve Febase app info by appId'
    );
    app = unwrapMwsResponse(resp, 'febase.app-info');
  } else {
    const resp = await callMws(
      'febase',
      'app-get-by-git',
      { git: gitUrl, fullResponse: true },
      'Resolve Febase appId by git remote URL'
    );
    const list = unwrapMwsResponse(resp, 'febase.app-get-by-git');
    app = Array.isArray(list) ? list[0] : list;
  }

  if (!app || !app.id) {
    return {
      exitCode: EXIT_CODES.INVALID_INPUT,
      result: buildResult({
        status: 'app_not_found',
        git: gitUrl,
        branch,
        error: `No Febase app found for ${options.appId ? `appId=${options.appId}` : `git=${gitUrl}`}.`,
      }),
    };
  }

  const appId = Number(app.id);
  const appName = app.name || String(appId);
  const tenantId = app.tenantId || 1;
  const groupId = app.groupId;
  const repoSshUrl =
    gitUrl ||
    (app.ssh && app.git ? `${app.ssh.replace(/\/$/, '')}/${app.git.replace(/^\//, '')}.git` : undefined);

  log(`      App: ${appName} (appId=${appId}, groupId=${groupId ?? 'n/a'})`);

  // Verify remote branch exists & matches local HEAD
  if (repoSshUrl) {
    log(`[2/6] Verifying remote branch "${branch}"...`);
    const lsRemoteOut = (
      await execGit(['ls-remote', repoSshUrl, `refs/heads/${branch}`], cwd)
    ).trim();
    const firstLine = lsRemoteOut.split(/\r?\n/).find(Boolean);
    remoteCommit = firstLine ? firstLine.split(/\s+/)[0] : undefined;

    if (!remoteCommit) {
      return {
        exitCode: EXIT_CODES.INVALID_INPUT,
        result: buildResult({
          status: 'branch_not_found',
          appId,
          appName,
          branch,
          error: `Remote branch "${branch}" not found in ${repoSshUrl}. Push the branch first.`,
        }),
      };
    }

    if (!options.skipPushCheck) {
      try {
        const currentLocalBranch = (await execGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd)).trim();
        if (currentLocalBranch === branch) {
          localCommit = (await execGit(['rev-parse', 'HEAD'], cwd)).trim();
          if (localCommit && localCommit !== remoteCommit) {
            return {
              exitCode: EXIT_CODES.INVALID_INPUT,
              result: buildResult({
                status: 'unpushed_commits',
                appId,
                appName,
                branch,
                localCommit,
                remoteCommit,
                error: `Local HEAD (${localCommit.slice(0, 8)}) differs from remote (${remoteCommit.slice(0, 8)}). Push first or pass --skip-push-check.`,
              }),
            };
          }
        }
      } catch {
        // cwd may not be a local clone of repoSshUrl when --app-id/--git was explicitly passed
      }
    }
    log(`      Remote HEAD: ${remoteCommit}`);
  } else {
    log(`[2/6] Skipping remote check (no git URL available).`);
  }

  // Step 3: Resolve Overmind issue metadata (when issueKey available or extractable)
  const issueKey = options.issueKey || extractIssueKey(branch);
  let issueTitle;
  let issueType = 'TASK';

  if (issueKey) {
    log(`[3/6] Fetching Overmind issue ${issueKey}...`);
    try {
      const omResp = await callMws(
        'overmind',
        'issue-getbykey',
        { issueKey },
        `Fetch Overmind issue metadata for ${issueKey}`
      );
      const detail = omResp?.result?.issueDetail;
      if (detail) {
        issueTitle = detail.title;
        issueType = mapOvermindIssueType(detail.issueType);
        log(`      Issue: ${issueKey} (${detail.issueType || issueType}) ${issueTitle || ''}`);
      }
    } catch (err) {
      log(`      Warning: failed to query Overmind issue ${issueKey} (${err.message}); continuing with key only.`);
    }
  } else {
    log(`[3/6] No Overmind issueKey provided or detected in branch "${branch}".`);
  }

  // Step 4: Find or create sprint
  log(`[4/6] Resolving Febase sprint for branch "${branch}"...`);
  let sprintId = options.sprintId;
  let sprintCreated = false;
  let sprintInfo;

  if (!sprintId) {
    const listResp = await callMws(
      'febase',
      'sprint-list',
      { appId, fullResponse: true },
      'Check existing active Febase sprints for branch'
    );
    const sprints = unwrapMwsResponse(listResp, 'febase.sprint-list');
    const existing = findMatchingSprint(sprints, { branch, issueKey });
    if (existing && existing.id) {
      sprintId = Number(existing.id);
      log(`      Reusing active sprint #${sprintId} (${existing.name || existing.branch})`);
    }
  }

  if (sprintId) {
    const infoResp = await callMws(
      'febase',
      'sprint-info',
      { appId, sprintId, fullResponse: true },
      `Inspect existing Febase sprint ${sprintId}`
    );
    sprintInfo = unwrapMwsResponse(infoResp, 'febase.sprint-info');
  } else {
    if (tenantId === 1 && !issueKey) {
      return {
        exitCode: EXIT_CODES.INVALID_INPUT,
        result: buildResult({
          status: 'missing_issue_key',
          appId,
          appName,
          branch,
          remoteCommit,
          error:
            'Creating a new Febase sprint under Cloud Music tenant requires an Overmind issueKey. Pass --issue-key OMMUSIC-xxxx or include it in the branch name.',
        }),
      };
    }

    if (options.dryRun) {
      log(`      [dry-run] Would create sprint for branch="${branch}", issueKey="${issueKey || ''}"`);
    } else {
      const createBody = {
        appId,
        branch,
        fullResponse: true,
        ...(issueKey ? { issueKey, issueType } : {}),
        ...(issueTitle ? { issueTitle } : {}),
      };
      const createResp = await callMws(
        'febase',
        'sprint-create',
        createBody,
        `Create Febase sprint for ${appName} branch ${branch}`
      );
      const createData = unwrapMwsResponse(createResp, 'febase.sprint-create');
      sprintId = parseSprintId(createData);
      if (!sprintId) {
        // Fallback: re-query sprint-list for the newly created sprint
        const listResp = await callMws(
          'febase',
          'sprint-list',
          { appId, fullResponse: true },
          'Re-query sprint-list after sprint-create'
        );
        const sprints = unwrapMwsResponse(listResp, 'febase.sprint-list');
        const created = findMatchingSprint(sprints, { branch, issueKey });
        sprintId = created?.id ? Number(created.id) : undefined;
      }
      if (!sprintId) {
        throw new Error('febase.sprint-create succeeded but sprintId could not be resolved');
      }
      sprintCreated = true;
      log(`      Created sprint #${sprintId}`);
      const infoResp = await callMws(
        'febase',
        'sprint-info',
        { appId, sprintId, fullResponse: true },
        `Inspect newly created sprint ${sprintId}`
      );
      sprintInfo = unwrapMwsResponse(infoResp, 'febase.sprint-info');
    }
  }

  // Step 5: Resolve / bind PRETEST domain
  log(`[5/6] Resolving PRETEST domain...`);
  const boundPretestEnvs = Array.isArray(sprintInfo?.sprintEnvs)
    ? sprintInfo.sprintEnvs.filter((e) => String(e?.envType || '').toUpperCase() === TARGET_ENV)
    : [];
  const boundPretestNames = boundPretestEnvs.map((e) => e.envName).filter(Boolean);

  let cachedDomainPool;
  const loadDomainPool = async (reason) => {
    if (cachedDomainPool !== undefined) return cachedDomainPool;
    const domResp = await callMws(
      'febase',
      'sprint-domain-list',
      { appId, envType: TARGET_ENV, fullResponse: true },
      reason
    );
    const domains = unwrapMwsResponse(domResp, 'febase.sprint-domain-list');
    cachedDomainPool = Array.isArray(domains) ? domains : [];
    return cachedDomainPool;
  };

  let resolvedEnvName = options.envName;
  let envBoundNow = false;
  let alreadyBound = false;

  if (resolvedEnvName && !resolvedEnvName.includes('.')) {
    const pool = await loadDomainPool(`Resolve PRETEST domain shorthand "${resolvedEnvName}"`);
    const resolved = resolvePretestEnvName(resolvedEnvName, {
      poolDomains: pool,
      boundDomains: boundPretestNames,
    });
    if (!resolved.ok) {
      const candidates =
        resolved.matches.length > 0
          ? resolved.matches
          : extractCandidatePretestDomains(pool, { limit: 10 });
      log(`      ${resolved.error}`);
      return {
        exitCode: EXIT_CODES.INVALID_INPUT,
        result: buildResult({
          status: resolved.status,
          appId,
          appName,
          branch,
          remoteCommit,
          issueKey: issueKey || null,
          sprintId: sprintId || null,
          requestedEnvName: options.envName,
          error: resolved.error,
          candidateDomains: candidates,
        }),
      };
    }
    log(`      Resolved shorthand "${resolvedEnvName}" -> ${resolved.envName}`);
    resolvedEnvName = resolved.envName;
  }

  if (resolvedEnvName) {
    alreadyBound = boundPretestEnvs.some((e) => e.envName === resolvedEnvName);
  } else if (boundPretestEnvs.length > 0 && boundPretestEnvs[0].envName) {
    resolvedEnvName = boundPretestEnvs[0].envName;
    alreadyBound = true;
    log(`      Reusing bound PRETEST domain: ${resolvedEnvName}`);
  }

  if (options.dryRun) {
    let candidates = [];
    let domainInPool;
    try {
      const domains = await loadDomainPool('Inspect PRETEST domain pool for dry-run');
      candidates = extractCandidatePretestDomains(domains, {
        exclude: resolvedEnvName ? [resolvedEnvName] : [],
        limit: 10,
      });
      if (resolvedEnvName) {
        domainInPool = alreadyBound || domains.some((d) => d && d.name === resolvedEnvName);
      }
    } catch (err) {
      log(`      Warning: failed to query domain pool in dry-run (${err.message})`);
    }

    return {
      exitCode: EXIT_CODES.OK,
      result: buildResult({
        ok: true,
        status: 'dry_run',
        dryRun: true,
        appId,
        appName,
        branch,
        remoteCommit,
        issueKey: issueKey || null,
        issueTitle: issueTitle || null,
        sprintId: sprintId || null,
        sprintAction: sprintId ? 'reuse' : 'create',
        febaseUrl: sprintId
          ? buildFebaseSprintUrl({ tenantId, groupId, appId, sprintId, febaseUrl: sprintInfo?.febaseUrl })
          : null,
        envName: resolvedEnvName || '(auto-select PRETEST domain)',
        domainAction: alreadyBound ? 'reuse' : 'bind',
        domainInPool,
        candidateDomains: candidates,
      }),
    };
  }

  if (!alreadyBound) {
    const createEnv = async (envNameToBind) => {
      const body = {
        appId,
        sprintId,
        envType: TARGET_ENV,
        branch,
        ...(envNameToBind ? { envName: envNameToBind } : {}),
      };
      const envResp = await callMws(
        'febase',
        'sprint-env-create',
        body,
        `Bind PRETEST domain on sprint ${sprintId}`
      );
      const envData = unwrapMwsResponse(envResp, 'febase.sprint-env-create');
      return parseEnvName(envData) || envNameToBind;
    };

    try {
      resolvedEnvName = await createEnv(resolvedEnvName);
      envBoundNow = true;
    } catch (err) {
      if (resolvedEnvName && isDomainConflictError(err)) {
        let candidates = [];
        try {
          const domains = await loadDomainPool('List candidate PRETEST domains after conflict');
          candidates = extractCandidatePretestDomains(domains, {
            exclude: [resolvedEnvName],
            limit: 10,
          });
        } catch {
          // best effort
        }

        if (options.onConflict === 'auto') {
          log(`      Domain "${resolvedEnvName}" is occupied; --on-conflict=auto picking an available PRETEST domain...`);
          resolvedEnvName = await createEnv(undefined);
          envBoundNow = true;
        } else {
          log(`      Conflict: ${err.message}`);
          if (candidates.length > 0) {
            log(`      Candidate PRETEST domains:\n        - ${candidates.join('\n        - ')}`);
          }
          return {
            exitCode: EXIT_CODES.DOMAIN_CONFLICT,
            result: buildResult({
              status: 'conflict',
              appId,
              appName,
              branch,
              remoteCommit,
              issueKey: issueKey || null,
              sprintId,
              sprintCreated,
              febaseUrl: buildFebaseSprintUrl({
                tenantId,
                groupId,
                appId,
                sprintId,
                febaseUrl: sprintInfo?.febaseUrl,
              }),
              requestedEnvName: resolvedEnvName,
              error: err.message,
              candidateDomains: candidates,
            }),
          };
        }
      } else {
        throw err;
      }
    }

    if (!resolvedEnvName) {
      // Fallback: re-read sprint-info to get auto-assigned PRETEST domain
      const refreshed = unwrapMwsResponse(
        await callMws(
          'febase',
          'sprint-info',
          { appId, sprintId, fullResponse: true },
          'Read bound PRETEST domain from sprint-info'
        ),
        'febase.sprint-info'
      );
      const pretestEnv = Array.isArray(refreshed?.sprintEnvs)
        ? refreshed.sprintEnvs.find((e) => String(e?.envType || '').toUpperCase() === TARGET_ENV)
        : undefined;
      resolvedEnvName = pretestEnv?.envName;
    }

    if (!resolvedEnvName) {
      throw new Error('Bound PRETEST environment but could not resolve assigned envName.');
    }
    log(`      Bound PRETEST domain: ${resolvedEnvName}`);
  }

  const febaseUrl = buildFebaseSprintUrl({
    tenantId,
    groupId,
    appId,
    sprintId,
    febaseUrl: sprintInfo?.febaseUrl,
  });

  // Snapshot pre-deploy status/versions so polling doesn't misread stale COMPLETED runs
  // and so re-running mid-build attaches cleanly without triggering a duplicate deploy
  const preVersions = new Map();
  let alreadyBuilding = false;
  if (!envBoundNow) {
    try {
      const snapResp = await callMws(
        'febase',
        'deploy-envs-status',
        { appId, sprintId, env: TARGET_ENV },
        'Snapshot pre-deploy PRETEST status and versions'
      );
      const snapText = unwrapMwsResponse(snapResp, 'febase.deploy-envs-status');
      for (const item of parseDeployEnvsStatusText(snapText)) {
        if (item.domain !== resolvedEnvName) continue;
        if (ACTIVE_STATUSES.has(item.status)) {
          alreadyBuilding = true;
        }
        if (item.version) {
          preVersions.set(item.provider, item.version);
        }
      }
    } catch {
      // best effort
    }
  }

  // Step 6: Trigger PRETEST deploy (HARDCODED env = PRETEST), or attach if already running
  if (alreadyBuilding) {
    log(`[6/6] PRETEST deploy already in progress on ${resolvedEnvName} (sprint #${sprintId}); attaching to status polling...`);
    log(`      Sprint URL: ${febaseUrl}`);
  } else {
    log(`[6/6] Triggering PRETEST deploy -> ${resolvedEnvName} (sprint #${sprintId})...`);
    const deployResp = await callMws(
      'febase',
      'sprint-deploy',
      {
        appId,
        sprintId,
        env: TARGET_ENV,
        envName: resolvedEnvName,
      },
      `Deploy sprint ${sprintId} to PRETEST (${resolvedEnvName})`
    );
    unwrapMwsResponse(deployResp, 'febase.sprint-deploy');
    log(`      Deploy triggered: ${febaseUrl}`);
  }

  if (!options.wait) {
    return {
      exitCode: EXIT_CODES.OK,
      result: buildResult({
        ok: true,
        status: alreadyBuilding ? 'running' : 'triggered',
        appId,
        appName,
        branch,
        remoteCommit,
        issueKey: issueKey || null,
        sprintId,
        sprintCreated,
        envName: resolvedEnvName,
        febaseUrl,
      }),
    };
  }

  // Poll until all providers on resolvedEnvName complete or fail
  const startedAt = now();
  const timeoutMs = options.timeoutSec * 1000;
  const pollIntervalMs = options.pollIntervalSec * 1000;
  const maxConsecutivePollErrors = options.maxConsecutivePollErrors ?? 5;
  let sawProgress = alreadyBuilding;
  let lastProviders = [];
  let lastSummary = '';
  let consecutivePollErrors = 0;

  while (true) {
    const elapsedMs = now() - startedAt;
    let statusText;
    try {
      const statusResp = await callMws(
        'febase',
        'deploy-envs-status',
        { appId, sprintId, env: TARGET_ENV },
        `Poll PRETEST deploy status for sprint ${sprintId}`
      );
      statusText = unwrapMwsResponse(statusResp, 'febase.deploy-envs-status');
      consecutivePollErrors = 0;
    } catch (err) {
      consecutivePollErrors += 1;
      const cleanErr = stripAnsi(err instanceof Error ? err.message : String(err)).split('\n')[0];
      log(
        `      [${Math.round(elapsedMs / 1000)}s] Poll error (${consecutivePollErrors}/${maxConsecutivePollErrors}): ${cleanErr}`
      );
      if (consecutivePollErrors >= maxConsecutivePollErrors) {
        return {
          exitCode: EXIT_CODES.ERROR,
          result: buildResult({
            status: 'poll_error',
            appId,
            appName,
            branch,
            remoteCommit,
            issueKey: issueKey || null,
            sprintId,
            sprintCreated,
            envName: resolvedEnvName,
            febaseUrl,
            elapsedSec: Math.round(elapsedMs / 1000),
            providers: lastProviders,
            error: `Status polling failed ${consecutivePollErrors} consecutive times (build may still be running on Febase): ${cleanErr}`,
          }),
        };
      }
      if (elapsedMs >= timeoutMs) {
        return {
          exitCode: EXIT_CODES.TIMEOUT,
          result: buildResult({
            status: 'timeout',
            appId,
            appName,
            branch,
            remoteCommit,
            issueKey: issueKey || null,
            sprintId,
            sprintCreated,
            envName: resolvedEnvName,
            febaseUrl,
            elapsedSec: Math.round(elapsedMs / 1000),
            providers: lastProviders,
            error: `Timed out after ${options.timeoutSec}s waiting for PRETEST deploy.`,
          }),
        };
      }
      await sleep(pollIntervalMs);
      continue;
    }

    const entries = parseDeployEnvsStatusText(typeof statusText === 'string' ? statusText : '');
    const progress = evaluateDeployProgress(entries, resolvedEnvName, preVersions, sawProgress, elapsedMs);
    sawProgress = progress.sawProgress;
    lastProviders = progress.matched;

    const summary = progress.matched.map((p) => `${p.provider}=${p.status}`).join(', ') || 'waiting';
    if (summary !== lastSummary) {
      log(`      [${Math.round(elapsedMs / 1000)}s] ${summary}`);
      lastSummary = summary;
    }

    if (progress.phase === 'completed') {
      log(`      Deploy COMPLETED on ${resolvedEnvName}`);
      return {
        exitCode: EXIT_CODES.OK,
        result: buildResult({
          ok: true,
          status: 'completed',
          appId,
          appName,
          branch,
          remoteCommit,
          issueKey: issueKey || null,
          sprintId,
          sprintCreated,
          envName: resolvedEnvName,
          febaseUrl,
          elapsedSec: Math.round((now() - startedAt) / 1000),
          providers: progress.matched,
        }),
      };
    }

    if (progress.phase === 'failed') {
      log(`      Deploy FAILED on ${resolvedEnvName}; fetching build logs...`);
      let deployLogs = '';
      try {
        const logsResp = await callMws(
          'febase',
          'deploy-logs',
          { appId, sprintId, env: TARGET_ENV, envName: resolvedEnvName },
          `Fetch failed PRETEST build logs for sprint ${sprintId}`
        );
        const rawLogs = unwrapMwsResponse(logsResp, 'febase.deploy-logs');
        deployLogs = typeof rawLogs === 'string' ? rawLogs : JSON.stringify(rawLogs);
      } catch (err) {
        deployLogs = `Failed to fetch deploy logs: ${err.message}`;
      }
      return {
        exitCode: EXIT_CODES.DEPLOY_FAILED,
        result: buildResult({
          status: 'failed',
          appId,
          appName,
          branch,
          remoteCommit,
          issueKey: issueKey || null,
          sprintId,
          sprintCreated,
          envName: resolvedEnvName,
          febaseUrl,
          elapsedSec: Math.round((now() - startedAt) / 1000),
          providers: progress.matched,
          deployLogs,
          error: `PRETEST deploy failed (${summary})`,
        }),
      };
    }

    if (elapsedMs >= timeoutMs) {
      return {
        exitCode: EXIT_CODES.TIMEOUT,
        result: buildResult({
          status: 'timeout',
          appId,
          appName,
          branch,
          remoteCommit,
          issueKey: issueKey || null,
          sprintId,
          sprintCreated,
          envName: resolvedEnvName,
          febaseUrl,
          elapsedSec: Math.round(elapsedMs / 1000),
          providers: lastProviders,
          error: `Timed out after ${options.timeoutSec}s waiting for PRETEST deploy (${summary}).`,
        }),
      };
    }

    await sleep(pollIntervalMs);
  }
}
