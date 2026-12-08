export const EXIT_CODES = {
  OK: 0,
  ERROR: 1,
  INVALID_INPUT: 2,
  NOT_FOUND: 3,
};

export const APP_NAMES = {
  android: 'CloudMusicAndroid',
  ios: 'CloudMusiciPhone',
};

export function formatHelp() {
  return `Usage: music-test-pkg [latest] [options]

Fetch the latest NetEase CloudMusic Android / iOS test packages via mws,
returning scannable QR code image URLs, Martin detail page links, and direct APK/IPA download URLs.

Options:
  --platform <both|android|ios>   Target platform (default: both)
  --issue, --issue-key <key|url>  Overmind issue key/URL; checks client branches first, falls back to latest release
  --cwd <dir>                     Local git directory (used with --from-git or --issue fallback)
  --from-git                      Infer Overmind issue key from current git branch in --cwd
  --branch <name>                 Explicit branch name for the selected platform(s)
  --android-branch <name>         Explicit CloudMusicAndroid branch (e.g. release-20261207)
  --ios-branch <name>             Explicit CloudMusiciPhone branch (e.g. release/20261207)
  --release-date <YYYYMMDD>       Explicit release branch date (8 digits, e.g. 20261207)
  --weeks-back <n>                Weeks to probe backwards when searching release branches (default: 8)
  --arch <x32x64|x64|x32>         Android APK architecture preference (default: x32x64)
  --template <keyword>            Prefer/filter packer template name matching keyword
  --no-fallback                   Do not fall back to latest release when --issue/--branch has no package
  --format <json|text|markdown>   Stdout output format (default: json)
  --html [path]                   Write a standalone HTML download/QR page (defaults to temp path)
  --open                          Open package detail page (or generated HTML page for both) in browser
  --mws-update                    Run "mws update" before querying
  -h, --help                      Show this help message
`;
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

export function parseDevChangeBranch(branchName) {
  const raw = String(branchName || '').trim();
  if (!raw) return { gitBranch: '', sprintId: undefined };
  const idx = raw.lastIndexOf('$$');
  if (idx >= 0) {
    const gitBranch = raw.slice(0, idx).trim();
    const sprintCandidate = raw.slice(idx + 2).trim();
    const sprintId = /^\d+$/.test(sprintCandidate) ? Number(sprintCandidate) : undefined;
    return { gitBranch, sprintId };
  }
  return { gitBranch: raw, sprintId: undefined };
}

export function extractIssueFields(detailResp) {
  const fields = detailResp?.result?.fields;
  const map = {};
  if (Array.isArray(fields)) {
    for (const item of fields) {
      if (item && typeof item.name === 'string' && item.value !== undefined && item.value !== null) {
        map[item.name.trim()] = item.value;
      }
    }
  }
  return map;
}

export function parseArgs(argv) {
  const opts = {
    subcommand: 'latest',
    platform: 'both',
    issueKey: undefined,
    cwd: undefined,
    fromGit: false,
    branch: undefined,
    androidBranch: undefined,
    iosBranch: undefined,
    releaseDate: undefined,
    weeksBack: 8,
    arch: 'x32x64',
    template: undefined,
    noFallback: false,
    format: 'json',
    html: false,
    htmlPath: undefined,
    open: false,
    mwsUpdate: false,
    help: false,
  };

  let startIdx = 0;
  if (argv[0] && !argv[0].startsWith('-')) {
    if (argv[0] === 'latest' || argv[0] === 'get') {
      opts.subcommand = argv[0];
      startIdx = 1;
    } else if (argv[0] === 'help') {
      opts.help = true;
      return opts;
    } else {
      throw new Error(`Unknown subcommand: ${argv[0]}`);
    }
  }

  const readValue = (flag, idx) => {
    const val = argv[idx + 1];
    if (val === undefined || val.startsWith('-')) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };

  for (let i = startIdx; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--platform') {
      const val = readValue(arg, i).trim().toLowerCase();
      if (val !== 'both' && val !== 'android' && val !== 'ios') {
        throw new Error('--platform must be "both", "android", or "ios"');
      }
      opts.platform = val;
      i += 1;
    } else if (arg === '--issue' || arg === '--issue-key') {
      const raw = readValue(arg, i).trim();
      opts.issueKey = extractIssueKey(raw) || raw.toUpperCase();
      i += 1;
    } else if (arg === '--cwd') {
      opts.cwd = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--from-git') {
      opts.fromGit = true;
    } else if (arg === '--branch') {
      opts.branch = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--android-branch') {
      opts.androidBranch = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--ios-branch') {
      opts.iosBranch = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--release-date') {
      const val = readValue(arg, i).trim();
      if (!/^\d{8}$/.test(val)) {
        throw new Error('--release-date must be YYYYMMDD (8 digits)');
      }
      opts.releaseDate = val;
      i += 1;
    } else if (arg === '--weeks-back') {
      const raw = readValue(arg, i).trim();
      const num = Number(raw);
      if (!Number.isInteger(num) || num < 1 || num > 26) {
        throw new Error('--weeks-back must be an integer between 1 and 26');
      }
      opts.weeksBack = num;
      i += 1;
    } else if (arg === '--arch') {
      const val = readValue(arg, i).trim().toLowerCase();
      if (val !== 'x32x64' && val !== 'x64' && val !== 'x32') {
        throw new Error('--arch must be "x32x64", "x64", or "x32"');
      }
      opts.arch = val;
      i += 1;
    } else if (arg === '--template') {
      opts.template = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--no-fallback') {
      opts.noFallback = true;
    } else if (arg === '--format') {
      const val = readValue(arg, i).trim().toLowerCase();
      if (val !== 'json' && val !== 'text' && val !== 'markdown') {
        throw new Error('--format must be "json", "text", or "markdown"');
      }
      opts.format = val;
      i += 1;
    } else if (arg === '--html') {
      opts.html = true;
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        opts.htmlPath = next.trim();
        i += 1;
      }
    } else if (arg === '--open') {
      opts.open = true;
    } else if (arg === '--mws-update') {
      opts.mwsUpdate = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

export function formatBytes(rawBytes) {
  const num = Number(rawBytes);
  if (!Number.isFinite(num) || num <= 0) return '';
  if (num >= 1024 * 1024 * 1024) {
    return `${(num / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  if (num >= 1024 * 1024) {
    return `${(num / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (num >= 1024) {
    return `${(num / 1024).toFixed(1)} KB`;
  }
  return `${num} B`;
}

export function formatTimestamp(ts) {
  const num = Number(ts);
  if (!Number.isFinite(num) || num <= 0) return '';
  const d = new Date(num);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString();
}

export function generateCandidateReleaseDates(now = new Date(), weeksBack = 8) {
  const dates = [];
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const day = base.getDay(); // 0=Sun, 1=Mon, ...
  const diffToMonday = day === 0 ? 6 : day - 1;
  base.setDate(base.getDate() - diffToMonday);

  // Start from next Monday (+7d) because release branches are often cut over the weekend before Monday
  for (let w = -1; w < weeksBack; w += 1) {
    const d = new Date(base.getTime());
    d.setDate(base.getDate() - w * 7);
    const yyyy = String(d.getFullYear());
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    dates.push(`${yyyy}${mm}${dd}`);
  }
  return dates;
}

function pickAndroidFields(record, arch = 'x32x64') {
  const variants = {
    x32x64: {
      qrUrl: record.qrUrlX32X64 || '',
      detailUrl: record.hzAppUrlX32X64 || '',
      downloadUrl: record.downloadUrlX32X64 || '',
      apkSize: record.apkSizeX32X64 || '',
      md5: record.md5X32X64 || record.MD5X32X64 || '',
    },
    x64: {
      qrUrl: record.qrUrlX64 || '',
      detailUrl: record.hzAppUrlX64 || '',
      downloadUrl: record.downloadUrlX64 || '',
      apkSize: record.apkSizeX64 || '',
      md5: record.md5X64 || record.MD5X64 || '',
    },
    x32: {
      qrUrl: record.qrUrl || '',
      detailUrl: record.hzAppUrl || '',
      downloadUrl: record.downloadUrl || '',
      apkSize: record.apkSize || '',
      md5: record.md5 || record.MD5 || '',
    },
  };

  const order =
    arch === 'x64'
      ? ['x64', 'x32x64', 'x32']
      : arch === 'x32'
        ? ['x32', 'x32x64', 'x64']
        : ['x32x64', 'x64', 'x32'];

  let resolvedArch = arch;
  let picked = variants[arch];
  for (const key of order) {
    const candidate = variants[key];
    if (candidate.qrUrl || candidate.downloadUrl || candidate.detailUrl) {
      resolvedArch = key;
      picked = candidate;
      break;
    }
  }

  return {
    arch: resolvedArch,
    qrUrl: picked.qrUrl || variants.x32x64.qrUrl || variants.x64.qrUrl || variants.x32.qrUrl || '',
    detailUrl:
      picked.detailUrl ||
      variants.x32x64.detailUrl ||
      variants.x64.detailUrl ||
      variants.x32.detailUrl ||
      '',
    downloadUrl:
      picked.downloadUrl ||
      variants.x32x64.downloadUrl ||
      variants.x64.downloadUrl ||
      variants.x32.downloadUrl ||
      '',
    apkSize: picked.apkSize || '',
    md5: picked.md5 || '',
    variants,
  };
}

export function isPreferredTestTemplate(templateName, platform) {
  const tpl = String(templateName || '');
  if (platform === 'android') {
    return /测试包/.test(tpl);
  }
  return /测试包|内测/.test(tpl);
}

export function selectBestPackerRecord(records, platform, options = {}) {
  if (!Array.isArray(records) || records.length === 0) return null;

  const arch = options.arch || 'x32x64';
  const templateFilter = options.template ? String(options.template).trim().toLowerCase() : '';

  const valid = records
    .filter((r) => {
      if (!r || typeof r !== 'object') return false;
      if (String(r.result || '').toLowerCase() !== 'success') return false;
      if (r.offline === true) return false;
      const tpl = String(r.templateName || '');
      if (templateFilter) {
        return tpl.toLowerCase().includes(templateFilter);
      }
      if (/勿用|模拟器/.test(tpl)) return false;
      return true;
    })
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));

  if (valid.length === 0) return null;

  const hasAnyLink = (r) => {
    if (platform === 'android') {
      const f = pickAndroidFields(r, arch);
      return Boolean(f.qrUrl || f.detailUrl || f.downloadUrl);
    }
    return Boolean(r.qrUrl || r.hzAppUrl || r.downloadUrl);
  };

  const hasQr = (r) => {
    if (platform === 'android') {
      return Boolean(pickAndroidFields(r, arch).qrUrl);
    }
    return Boolean(r.qrUrl);
  };

  let chosen = null;
  if (templateFilter) {
    chosen =
      valid.find((r) => String(r.templateName || '').toLowerCase() === templateFilter && hasQr(r)) ||
      valid.find((r) => hasQr(r)) ||
      valid.find((r) => hasAnyLink(r)) ||
      valid[0];
  } else if (platform === 'android') {
    chosen =
      valid.find((r) => String(r.templateName || '') === 'Android测试包' && hasQr(r)) ||
      valid.find((r) => /测试包/.test(String(r.templateName || '')) && hasQr(r)) ||
      valid.find((r) => hasQr(r)) ||
      valid.find((r) => hasAnyLink(r)) ||
      valid[0];
  } else {
    chosen =
      valid.find((r) => String(r.templateName || '') === 'iOS_测试包_new1' && hasQr(r)) ||
      valid.find((r) => String(r.templateName || '') === 'iOS企业内测' && hasQr(r)) ||
      valid.find((r) => /测试包|内测/.test(String(r.templateName || '')) && hasQr(r)) ||
      valid.find((r) => hasQr(r)) ||
      valid.find((r) => hasAnyLink(r)) ||
      valid[0];
  }

  if (!chosen) return null;

  const createdAtNum = Number(chosen.createdAt || 0) || null;
  const createdAtIso = createdAtNum ? formatTimestamp(createdAtNum) : '';

  if (platform === 'android') {
    const picked = pickAndroidFields(chosen, arch);
    return {
      platform: 'android',
      appName: chosen.appName || APP_NAMES.android,
      templateName: chosen.templateName || '',
      isTestTemplate: isPreferredTestTemplate(chosen.templateName, 'android'),
      branch: chosen.gitBranch || '',
      appVer: chosen.appVer || chosen.versionName || '',
      buildVer: chosen.buildVer || '',
      arch: picked.arch,
      apkSize: picked.apkSize || null,
      apkSizeHuman: formatBytes(picked.apkSize) || null,
      md5: picked.md5 || null,
      createdAt: createdAtNum,
      createdAtIso: createdAtIso || null,
      qrUrl: picked.qrUrl,
      detailUrl: picked.detailUrl,
      downloadUrl: picked.downloadUrl,
      buildUrl: chosen.buildUrl || '',
      gitCommit: chosen.gitCommit || '',
    };
  }

  return {
    platform: 'ios',
    appName: chosen.appName || APP_NAMES.ios,
    templateName: chosen.templateName || '',
    isTestTemplate: isPreferredTestTemplate(chosen.templateName, 'ios'),
    branch: chosen.gitBranch || '',
    appVer: chosen.appVer || chosen.versionName || '',
    buildVer: chosen.buildVer || '',
    arch: null,
    apkSize: chosen.apkSize || null,
    apkSizeHuman: formatBytes(chosen.apkSize) || null,
    md5: chosen.md5 || chosen.MD5 || null,
    createdAt: createdAtNum,
    createdAtIso: createdAtIso || null,
    qrUrl: chosen.qrUrl || '',
    detailUrl: chosen.hzAppUrl || '',
    downloadUrl: chosen.downloadUrl || '',
    buildUrl: chosen.buildUrl || '',
    gitCommit: chosen.gitCommit || '',
  };
}

async function queryPackerForBranch(appName, branchName, platform, opts, deps) {
  const resp = await deps.callMws(
    'overmind',
    'list-packer-record',
    { params: { appName, branchName } },
    `查询 ${appName} 分支 ${branchName} 测试包`
  );
  const records = Array.isArray(resp?.result)
    ? resp.result
    : Array.isArray(resp?.data)
      ? resp.data
      : [];
  return selectBestPackerRecord(records, platform, {
    arch: opts.arch,
    template: opts.template,
  });
}

async function extractClientBranchesFromIssueKey(issueKey, wantedPlatforms, deps, warnings) {
  const found = { android: null, ios: null };

  try {
    const dc = await deps.callMws(
      'overmind',
      'devchange-get-dev-change',
      { json: { entityId: issueKey, loadBranchInfo: true } },
      '检查需求关联的客户端代码分支'
    );
    const dtos = dc?.result?.branchDtos || [];
    for (const dto of dtos) {
      const appName = String(dto?.applicationName || '');
      const { gitBranch } = parseDevChangeBranch(dto?.branchName);
      if (!gitBranch) continue;
      if (wantedPlatforms.has('android') && !found.android && /CloudMusicAndroid|android/i.test(appName)) {
        found.android = gitBranch;
      }
      if (wantedPlatforms.has('ios') && !found.ios && /CloudMusiciPhone|iphone|ios/i.test(appName)) {
        found.ios = gitBranch;
      }
    }
  } catch (err) {
    warnings.push(`检查客户端分支 (${issueKey}) devchange 失败: ${err.message}`);
  }

  for (const platform of wantedPlatforms) {
    if (found[platform]) continue;
    try {
      const cr = await deps.callMws(
        'overmind',
        'issue-listmobiletriplecr',
        { params: { issueKey } },
        '检查客户端 MR 列表'
      );
      const list = Array.isArray(cr?.result)
        ? cr.result
        : Array.isArray(cr?.result?.list)
          ? cr.result.list
          : [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const appName = String(item.appName || item.applicationName || item.repoName || '');
        const branch = item.sourceBranch || item.publishBranch || '';
        if (!branch) continue;
        if (
          platform === 'android' &&
          (!appName || /CloudMusicAndroid|android/i.test(appName))
        ) {
          found.android = branch;
          break;
        }
        if (
          platform === 'ios' &&
          (!appName || /CloudMusiciPhone|iphone|ios/i.test(appName))
        ) {
          found.ios = branch;
          break;
        }
      }
    } catch (err) {
      warnings.push(`检查客户端 MR (${issueKey}) 失败: ${err.message}`);
    }
  }

  return found;
}

export async function detectIssueClientBranches(issueKey, wantedPlatforms, deps, warnings) {
  const branches = { android: null, ios: null };
  let parentKey;
  let issueTitle = '';

  try {
    const detail = await deps.callMws(
      'overmind',
      'issue-get-issue-detail',
      { json: { issueKey } },
      '查询 Overmind 需求详情'
    );
    const fields = extractIssueFields(detail);
    issueTitle = String(fields['标题'] || '');
    if (fields['关联父需求']) {
      parentKey = extractIssueKey(String(fields['关联父需求']));
    }
  } catch (err) {
    warnings.push(`查询 Overmind 需求详情 (${issueKey}) 失败: ${err.message}`);
  }

  // First check the issue itself if it looks like a client subtask or directly has mobile branches
  const selfPlatforms = new Set();
  if (wantedPlatforms.has('android') && /android|安卓/i.test(issueTitle)) {
    selfPlatforms.add('android');
  }
  if (wantedPlatforms.has('ios') && /iphone|ios/i.test(issueTitle)) {
    selfPlatforms.add('ios');
  }
  if (selfPlatforms.size > 0) {
    const direct = await extractClientBranchesFromIssueKey(issueKey, selfPlatforms, deps, warnings);
    if (direct.android) branches.android = direct.android;
    if (direct.ios) branches.ios = direct.ios;
  }

  // Check children under parentKey (or under issueKey itself if it's a parent story)
  const listTargetKey = parentKey || issueKey;
  let children = [];
  if (listTargetKey) {
    try {
      const childrenResp = await deps.callMws(
        'overmind',
        'issue-list-children',
        { json: { parentKey: listTargetKey } },
        '查询关联客户端子任务'
      );
      children = Array.isArray(childrenResp?.result?.children)
        ? childrenResp.result.children
        : [];
    } catch (err) {
      warnings.push(`查询子任务列表 (${listTargetKey}) 失败: ${err.message}`);
    }
  }

  const clientSubtasks = [];
  for (const child of children) {
    const title = String(child?.title || '');
    const key = String(child?.key || '');
    if (!key || key === issueKey) continue;
    if (wantedPlatforms.has('android') && !branches.android && /android|安卓/i.test(title)) {
      clientSubtasks.push({ platform: 'android', key });
    } else if (wantedPlatforms.has('ios') && !branches.ios && /iphone|ios/i.test(title)) {
      clientSubtasks.push({ platform: 'ios', key });
    }
  }

  for (const task of clientSubtasks) {
    if (branches[task.platform]) continue;
    const extracted = await extractClientBranchesFromIssueKey(
      task.key,
      new Set([task.platform]),
      deps,
      warnings
    );
    if (extracted[task.platform]) {
      branches[task.platform] = extracted[task.platform];
    }
  }

  return {
    parentKey: parentKey || null,
    hasClientChanges: Boolean(branches.android || branches.ios),
    branches,
  };
}

async function probeLatestReleaseForPlatform(platform, candidateDates, opts, deps, warnings) {
  const appName = APP_NAMES[platform];
  let fallbackCandidate = null;

  for (const ymd of candidateDates) {
    const branchName = platform === 'android' ? `release-${ymd}` : `release/${ymd}`;
    try {
      const found = await queryPackerForBranch(appName, branchName, platform, opts, deps);
      if (!found) continue;
      if (opts.template || found.isTestTemplate) {
        return { ...found, branchSource: 'latest-release' };
      }
      if (!fallbackCandidate) {
        fallbackCandidate = { ...found, branchSource: 'latest-release' };
      }
    } catch (err) {
      warnings.push(`探测 ${platform === 'android' ? 'Android' : 'iOS'} ${branchName} 失败: ${err.message}`);
    }
  }

  return fallbackCandidate;
}

export function buildSummaryTitle(result) {
  const parts = [];
  if (result.android) {
    const ver = result.android.appVer || result.android.branch;
    parts.push(`Android ${ver}`.trim());
  }
  if (result.ios) {
    const ver = result.ios.appVer || result.ios.branch;
    parts.push(`iOS ${ver}`.trim());
  }
  return parts.length > 0 ? parts.join(' / ') : '云音乐测试包';
}

function formatPackageLines(label, pkg) {
  const lines = [];
  if (!pkg) {
    lines.push(`${label}: 未找到可用测试包`);
    return lines;
  }
  const meta = [pkg.appVer, pkg.branch, pkg.templateName, pkg.apkSizeHuman]
    .filter(Boolean)
    .join(' · ');
  lines.push(`${label}${meta ? ` (${meta})` : ''}`);
  if (pkg.buildVer) {
    lines.push(`  构建号: ${pkg.buildVer}${pkg.createdAtIso ? ` (${pkg.createdAtIso})` : ''}`);
  }
  if (pkg.detailUrl) {
    lines.push(`  详情页: ${pkg.detailUrl}`);
  }
  if (pkg.downloadUrl) {
    lines.push(`  直链下载: ${pkg.downloadUrl}`);
  }
  if (pkg.qrUrl) {
    const caption = [label, pkg.appVer, pkg.branch].filter(Boolean).join(' ');
    lines.push(`  二维码: ![${caption}](${pkg.qrUrl})`);
  }
  return lines;
}

export function formatTextSummary(result) {
  const lines = [];
  const header = result.issueKey
    ? `云音乐测试包 (${result.issueKey}${result.noClientChanges ? ' · 无客户端改动，已取最新 release' : ''})`
    : `云音乐最新测试包`;
  lines.push(header);
  if (result.platform === 'both' || result.platform === 'android') {
    lines.push(...formatPackageLines('Android', result.android));
  }
  if (result.platform === 'both' || result.platform === 'ios') {
    lines.push(...formatPackageLines('iOS', result.ios));
  }
  if (result.htmlFile) {
    lines.push(`本地二维码页: file://${result.htmlFile}`);
  }
  return lines.join('\n');
}

export function formatMarkdownSummary(result) {
  const sections = [];
  const heading = result.issueKey
    ? `## 云音乐测试包（${result.issueKey}）`
    : '## 云音乐最新测试包';
  sections.push(heading);

  const renderOne = (label, dlLabel, pkg) => {
    if (!pkg) {
      return `### ${label}\n\n未找到可用测试包`;
    }
    const meta = [
      pkg.appVer ? `\`${pkg.appVer}\`` : '',
      pkg.branch ? `\`${pkg.branch}\`` : '',
      pkg.buildVer ? `构建号 \`${pkg.buildVer}\`` : '',
      pkg.apkSizeHuman || '',
    ]
      .filter(Boolean)
      .join(' · ');
    const links = [
      pkg.detailUrl ? `[安装包详情](${pkg.detailUrl})` : '',
      pkg.downloadUrl ? `[${dlLabel}](${pkg.downloadUrl})` : '',
    ]
      .filter(Boolean)
      .join(' | ');
    const lines = [`### ${label}${meta ? `（${meta}）` : ''}`];
    if (links) lines.push('', links);
    if (pkg.qrUrl) {
      const alt = [label, pkg.appVer, pkg.branch].filter(Boolean).join(' ');
      lines.push('', `![${alt}](${pkg.qrUrl})`);
    }
    return lines.join('\n');
  };

  if (result.platform === 'both' || result.platform === 'android') {
    sections.push(renderOne('Android', 'APK 下载', result.android));
  }
  if (result.platform === 'both' || result.platform === 'ios') {
    sections.push(renderOne('iOS', 'IPA 下载', result.ios));
  }
  return sections.join('\n\n');
}

function escHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderPackagesHtml(result) {
  const items = [];
  if (result.platform === 'both' || result.platform === 'android') {
    items.push({ label: 'Android', dlLabel: '下载 APK', pkg: result.android });
  }
  if (result.platform === 'both' || result.platform === 'ios') {
    items.push({ label: 'iOS', dlLabel: '下载 IPA', pkg: result.ios });
  }

  const columnsHtml = items
    .map(({ label, dlLabel, pkg }) => {
      if (!pkg) {
        return `<section class="pkg-col">
      <h2>${escHtml(label)}</h2>
      <p class="muted">未找到可用测试包</p>
    </section>`;
      }
      const meta = [pkg.appVer, pkg.branch, pkg.buildVer ? `#${pkg.buildVer}` : '', pkg.apkSizeHuman]
        .filter(Boolean)
        .join(' · ');
      const qrImg = pkg.qrUrl
        ? `<a class="qr-wrap" href="${escHtml(pkg.detailUrl || pkg.qrUrl)}" target="_blank" rel="noopener noreferrer"><img src="${escHtml(pkg.qrUrl)}" alt="${escHtml(label)} 二维码" /></a>`
        : '';
      const actions = [
        pkg.downloadUrl
          ? `<a class="btn primary" href="${escHtml(pkg.downloadUrl)}" target="_blank" rel="noopener noreferrer">${escHtml(dlLabel)}</a>`
          : '',
        pkg.detailUrl
          ? `<a class="btn" href="${escHtml(pkg.detailUrl)}" target="_blank" rel="noopener noreferrer">安装包详情</a>`
          : '',
      ]
        .filter(Boolean)
        .join('');
      return `<section class="pkg-col">
      <h2>${escHtml(label)}</h2>
      <div class="meta">${escHtml(meta || pkg.templateName || '')}</div>
      ${qrImg}
      <div class="actions">${actions}</div>
    </section>`;
    })
    .join('\n');

  const pageTitle = buildSummaryTitle(result);
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escHtml(pageTitle)}</title>
  <style>
    :root { color-scheme: light; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: "Geist", -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif;
      background: #FFFFFF;
      color: #181818;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 48px 24px;
    }
    main {
      width: 100%;
      max-width: 720px;
    }
    h1 {
      font-size: 20px;
      font-weight: 600;
      letter-spacing: -0.01em;
      margin-bottom: 32px;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
      gap: 40px;
    }
    .pkg-col {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 16px;
    }
    h2 {
      font-size: 18px;
      font-weight: 600;
    }
    .meta {
      font-size: 14px;
      color: #6A6A6A;
      word-break: break-all;
    }
    .muted {
      font-size: 14px;
      color: #6A6A6A;
    }
    .qr-wrap {
      display: block;
      background: #F5F5F7;
      padding: 16px;
      border-radius: 20px;
    }
    .qr-wrap img {
      display: block;
      width: 220px;
      height: 220px;
      object-fit: contain;
      background: #FFFFFF;
      border-radius: 12px;
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      height: 36px;
      padding: 0 16px;
      border-radius: 10px;
      font-size: 14px;
      font-weight: 500;
      text-decoration: none;
      color: #181818;
      background: #F5F5F7;
    }
    .btn.primary {
      background: #0071E3;
      color: #FFFFFF;
    }
  </style>
</head>
<body>
  <main>
    <h1>${escHtml(pageTitle)}</h1>
    <div class="grid">
      ${columnsHtml}
    </div>
  </main>
</body>
</html>
`;
}

export async function runFetchPackages(opts, deps) {
  const log = deps.log || (() => {});
  const warnings = [];
  const wantedPlatforms = new Set(
    opts.platform === 'both' ? ['android', 'ios'] : [opts.platform]
  );

  if (opts.mwsUpdate && typeof deps.mwsUpdate === 'function') {
    try {
      await deps.mwsUpdate();
    } catch (err) {
      warnings.push(`mws update 跳过 (${err.message})`);
    }
  }

  let issueKey = opts.issueKey;
  if (!issueKey && opts.fromGit && typeof deps.execGit === 'function') {
    try {
      const branch = (
        await deps.execGit(['rev-parse', '--abbrev-ref', 'HEAD'], opts.cwd || process.cwd())
      ).trim();
      issueKey = extractIssueKey(branch);
      if (issueKey) {
        log(`从当前 Git 分支 ${branch} 提取 Overmind 单号: ${issueKey}`);
      }
    } catch {
      // Non-git cwd is fine
    }
  }

  const packages = { android: null, ios: null };
  let source = 'latest-release';
  let noClientChanges = true;

  // 1. Explicit branch(es)
  const explicitBranches = {
    android: opts.androidBranch || (opts.platform !== 'ios' ? opts.branch : undefined),
    ios: opts.iosBranch || (opts.platform !== 'android' ? opts.branch : undefined),
  };

  if (explicitBranches.android || explicitBranches.ios) {
    source = 'explicit-branch';
    noClientChanges = false;
    await Promise.all(
      [...wantedPlatforms].map(async (platform) => {
        const branchName = explicitBranches[platform];
        if (!branchName) return;
        try {
          const found = await queryPackerForBranch(
            APP_NAMES[platform],
            branchName,
            platform,
            opts,
            deps
          );
          if (found) {
            packages[platform] = { ...found, branchSource: 'explicit-branch' };
          } else {
            warnings.push(`${APP_NAMES[platform]} 分支 ${branchName} 未找到可用测试包`);
          }
        } catch (err) {
          warnings.push(`查询 ${APP_NAMES[platform]} 分支 ${branchName} 失败: ${err.message}`);
        }
      })
    );
  } else if (issueKey) {
    // 2. Issue-based client branch detection
    source = 'issue';
    const detected = await detectIssueClientBranches(issueKey, wantedPlatforms, deps, warnings);
    if (detected.hasClientChanges) {
      noClientChanges = false;
      await Promise.all(
        [...wantedPlatforms].map(async (platform) => {
          const branchName = detected.branches[platform];
          if (!branchName) return;
          try {
            const found = await queryPackerForBranch(
              APP_NAMES[platform],
              branchName,
              platform,
              opts,
              deps
            );
            if (found) {
              packages[platform] = { ...found, branchSource: 'issue-branch' };
            } else {
              warnings.push(`需求 ${issueKey} 客户端分支 ${branchName} 暂无可用测试包`);
            }
          } catch (err) {
            warnings.push(`查询需求客户端分支 ${branchName} 失败: ${err.message}`);
          }
        })
      );
    }
  }

  // 3. Probe latest release branches for any still-missing requested platform
  const missingPlatforms = [...wantedPlatforms].filter((p) => !packages[p]);
  if (missingPlatforms.length > 0 && !opts.noFallback) {
    const candidateDates = opts.releaseDate
      ? [opts.releaseDate]
      : generateCandidateReleaseDates(deps.now ? deps.now() : new Date(), opts.weeksBack ?? 8);

    await Promise.all(
      missingPlatforms.map(async (platform) => {
        const found = await probeLatestReleaseForPlatform(
          platform,
          candidateDates,
          opts,
          deps,
          warnings
        );
        if (found) {
          packages[platform] = found;
        } else {
          warnings.push(
            `未在最近 ${candidateDates.length} 个 release 分支中找到 ${platform === 'android' ? 'Android' : 'iOS'} 测试包`
          );
        }
      })
    );
  }

  const foundAny = [...wantedPlatforms].some((p) => Boolean(packages[p]));
  const primaryPkg =
    opts.platform === 'ios'
      ? packages.ios
      : opts.platform === 'android'
        ? packages.android
        : packages.android || packages.ios;
  const primaryUrl = primaryPkg
    ? primaryPkg.detailUrl || primaryPkg.downloadUrl || primaryPkg.qrUrl || ''
    : '';

  const result = {
    ok: foundAny,
    source,
    issueKey: issueKey || null,
    noClientChanges,
    platform: opts.platform,
    url: primaryUrl || null,
    summary: '',
    android: packages.android,
    ios: packages.ios,
    htmlFile: null,
    openedUrl: null,
    warnings,
  };
  result.summary = buildSummaryTitle(result);

  if (!foundAny) {
    return {
      exitCode: EXIT_CODES.NOT_FOUND,
      result: {
        ...result,
        error: '未找到可用的云音乐测试安装包',
      },
    };
  }

  // Optional HTML output (explicit --html, or --open with both platforms available)
  const bothPresent = Boolean(packages.android && packages.ios);
  const needHtml = Boolean(opts.html || (opts.open && bothPresent));
  if (needHtml && typeof deps.writeHtml === 'function') {
    const htmlContent = renderPackagesHtml(result);
    result.htmlFile = await deps.writeHtml(htmlContent, opts.htmlPath);
  }

  if (opts.open && typeof deps.openUrl === 'function') {
    const target = result.htmlFile ? `file://${result.htmlFile}` : primaryUrl;
    if (target) {
      try {
        await deps.openUrl(target);
        result.openedUrl = target;
      } catch (err) {
        warnings.push(`打开浏览器失败: ${err.message}`);
      }
    }
  }

  if (opts.format === 'json') {
    log(formatTextSummary(result));
  }

  return {
    exitCode: EXIT_CODES.OK,
    result,
  };
}
