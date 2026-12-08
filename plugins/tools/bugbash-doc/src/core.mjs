export const DEFAULT_PERSONAL_ROOT_ID = 'e0ebff65eaf242978136aafe11d45b11';
export const DEFAULT_DEV_RECORDS_FOLDER_ID = '605d3509cdf64b9bb1634c821233ec73';
export const DEFAULT_TEMPLATE_FOLDER_ID = '759220534588468f94aebff40489abc5';
export const DEFAULT_BUGBASH_TEMPLATE_ID = '0e7a57ea5b534fa9adf84c5a611f11ac';
export const DEFAULT_WHITELIST_URL =
  'https://docs.popo.netease.com/team/pc/technology_center/pageDetail/703d99a88311491ba28230646669ad76?popo_locale=zh&xyz=1778577536354&tab=0';

export const REQUIRED_CHAPTERS = [
  '基本信息',
  '需求简介',
  '测试准备',
  '功能验证要点',
  '产品验收问题',
  'Bugbash 问题清单',
  'Bug 统计',
  '上线 Checklist',
  '备注',
];

export const EXIT_CODES = {
  OK: 0,
  ERROR: 1,
  INVALID_INPUT: 2,
  AUTH_REQUIRED: 3,
  EXISTS_CONFLICT: 4,
};

const HARD_AUTH_ERROR_CODES = new Set([
  'FABRIC_AUTH_LOGIN_REQUIRED',
  'FABRIC_PENDING',
  'FABRIC_UNAUTHORIZED',
]);

export class PopoAuthError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PopoAuthError';
    this.authCode = code;
    this.exitCode = EXIT_CODES.AUTH_REQUIRED;
  }
}

export function formatHelp() {
  return `Usage: bugbash-doc [create] [options]

Create or update a standardized POPO Bugbash document in personal space ("私人文档 / 开发记录"),
automatically enriching Overmind metadata, Febase sprint links, and client test package QR codes via mws + popo-cli.

Options:
  --issue, --issue-key <key|url>     Overmind issue key or URL (e.g. OMMUSIC-3966895; inferred from git branch if omitted)
  --cwd <dir>                        Local git directory used to infer Overmind issue key from current branch
  --name, --requirement-name <name>  Requirement name (auto-extracted from Overmind title if omitted)
  --title <title>                    Document title (default: "<requirementName> Bugbash 文档")
  --iteration <ver>                  Iteration / version label (e.g. 0511)
  --requirement-type <type>          Requirement type & priority (e.g. "客户端需求 / P0")
  --owner <name>                     Owner / tech lead (e.g. "@周世铁")
  --date, --bugbash-date <date>      Bugbash date (YYYY-MM-DD)
  --participants <text>              Participants list
  --summary <text>                   Requirement summary
  --prd-url <url>                    PRD document URL
  --prd-title <title>                PRD link text
  --overmind-url <url>               Overmind issue URL (auto-built from --issue if omitted)
  --overmind-title <title>           Overmind link text
  --interaction-url <url>            Figma / interaction doc URL
  --visual-url <url>                 Figma / visual doc URL
  --test-env <text>                  Test environment (e.g. qa-test131.pretest)
  --notes <text>                     Notes section text
  --folder, --folder-id <id>         Explicit POPO target folder ID (skips lookup/creation under 开发记录)
  --root-folder-id <id>              Override "开发记录" root folder ID (default: ${DEFAULT_DEV_RECORDS_FOLDER_ID})
  --template-folder-id <id>          Override "_模板" folder ID (default: ${DEFAULT_TEMPLATE_FOLDER_ID})
  --template-mode <structured|remote> Document rendering mode (default: structured)
  --on-exists <update|new|fail>      Behavior when same-title doc exists in folder (default: update)
  --new                              Shorthand for --on-exists new
  --input-json <path>                Structured JSON file matching bugbash-guide.md schema
  --release-date <YYYYMMDD>          Explicit release branch date when no client code changes exist
  --skip-mws                         Skip Overmind / Febase / client package lookups
  --no-mws-update                    Skip initial "mws update"
  --dry-run                          Read-only preview without mutating POPO
  -h, --help                         Show this help message
`;
}

export function parseArgs(argv) {
  const opts = {
    subcommand: 'create',
    cwd: undefined,
    issueKey: undefined,
    requirementName: undefined,
    title: undefined,
    iteration: undefined,
    requirementType: undefined,
    owner: undefined,
    bugbashDate: undefined,
    participants: undefined,
    summary: undefined,
    prdUrl: undefined,
    prdTitle: undefined,
    overmindUrl: undefined,
    overmindTitle: undefined,
    interactionUrl: undefined,
    visualUrl: undefined,
    testEnv: undefined,
    notes: undefined,
    folderId: undefined,
    rootFolderId: process.env.BUGBASH_ROOT_FOLDER_ID || DEFAULT_DEV_RECORDS_FOLDER_ID,
    templateFolderId: process.env.BUGBASH_TEMPLATE_FOLDER_ID || DEFAULT_TEMPLATE_FOLDER_ID,
    templateMode: 'structured',
    onExists: 'update',
    inputJson: undefined,
    releaseDate: undefined,
    skipMws: false,
    noMwsUpdate: false,
    dryRun: false,
    help: false,
  };

  let startIdx = 0;
  if (argv[0] && !argv[0].startsWith('-')) {
    if (argv[0] === 'create') {
      opts.subcommand = 'create';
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
    if (val === undefined || val.startsWith('--')) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };

  for (let i = startIdx; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--cwd') {
      opts.cwd = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--issue' || arg === '--issue-key') {
      const raw = readValue(arg, i).trim();
      opts.issueKey = extractIssueKey(raw) || raw.toUpperCase();
      if (/^https?:\/\//i.test(raw) && !opts.overmindUrl) {
        opts.overmindUrl = raw;
      }
      i += 1;
    } else if (arg === '--name' || arg === '--requirement-name') {
      opts.requirementName = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--title') {
      opts.title = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--iteration') {
      opts.iteration = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--requirement-type') {
      opts.requirementType = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--owner') {
      opts.owner = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--date' || arg === '--bugbash-date') {
      opts.bugbashDate = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--participants') {
      opts.participants = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--summary') {
      opts.summary = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--prd-url') {
      opts.prdUrl = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--prd-title') {
      opts.prdTitle = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--overmind-url') {
      opts.overmindUrl = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--overmind-title') {
      opts.overmindTitle = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--interaction-url') {
      opts.interactionUrl = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--visual-url') {
      opts.visualUrl = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--test-env') {
      opts.testEnv = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--notes') {
      opts.notes = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--folder' || arg === '--folder-id') {
      opts.folderId = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--root-folder-id') {
      opts.rootFolderId = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--template-folder-id') {
      opts.templateFolderId = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--template-mode') {
      const mode = readValue(arg, i).trim().toLowerCase();
      if (mode !== 'structured' && mode !== 'remote') {
        throw new Error('--template-mode must be "structured" or "remote"');
      }
      opts.templateMode = mode;
      i += 1;
    } else if (arg === '--on-exists') {
      const mode = readValue(arg, i).trim().toLowerCase();
      if (mode !== 'update' && mode !== 'new' && mode !== 'fail') {
        throw new Error('--on-exists must be "update", "new", or "fail"');
      }
      opts.onExists = mode;
      i += 1;
    } else if (arg === '--new') {
      opts.onExists = 'new';
    } else if (arg === '--input-json') {
      opts.inputJson = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--release-date') {
      const val = readValue(arg, i).trim();
      if (!/^\d{8}$/.test(val)) {
        throw new Error('--release-date must be YYYYMMDD (8 digits)');
      }
      opts.releaseDate = val;
      i += 1;
    } else if (arg === '--skip-mws') {
      opts.skipMws = true;
    } else if (arg === '--no-mws-update') {
      opts.noMwsUpdate = true;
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

export function cleanRequirementTitle(rawTitle) {
  if (!rawTitle || typeof rawTitle !== 'string') return '';
  let title = rawTitle.trim();
  // Strip leading team/platform routing prefix such as 【基础社区-大前端-前端发布】
  const teamPrefixRe =
    /^【[^】]*(?:前端|大前端|Android|iPhone|iOS|服务端|客户端|发布|测试|QA|鸿蒙|Harmony)[^】]*】\s*/i;
  while (teamPrefixRe.test(title)) {
    title = title.replace(teamPrefixRe, '').trim();
  }
  return title || rawTitle.trim();
}

export function parseSprintDtoName(raw) {
  if (!raw || typeof raw !== 'string') return undefined;
  const match = raw.match(/name='([^']+)'/);
  if (match) return match[1].trim();
  const trimmed = raw.trim();
  return trimmed || undefined;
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

export function normalizeGitPath(gitUrl) {
  if (!gitUrl || typeof gitUrl !== 'string') return '';
  return gitUrl
    .trim()
    .replace(/^ssh:\/\/git@[^/]+\//i, '')
    .replace(/^https?:\/\/[^/]+\//i, '')
    .replace(/^git@[^:]+:/i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+/, '');
}

export function findFabricErrorCode(payload) {
  let cur = payload;
  const visited = new Set();
  while (cur && typeof cur === 'object' && !visited.has(cur)) {
    visited.add(cur);
    if (typeof cur.code === 'string' && cur.code !== 'FABRIC_OK') {
      if (HARD_AUTH_ERROR_CODES.has(cur.code) || cur.code === 'FABRIC_EXPIRED') {
        return cur.code;
      }
    }
    if ('data' in cur) {
      cur = cur.data;
    } else {
      break;
    }
  }
  return undefined;
}

export function unwrapPopoResponse(payload, label = 'popo-cli') {
  if (!payload || typeof payload !== 'object') {
    throw new Error(`${label}: empty or invalid JSON response`);
  }

  const authCode = findFabricErrorCode(payload);
  if (authCode) {
    const hint =
      authCode === 'FABRIC_EXPIRED'
        ? 'POPO Fabric 登录态已过期，请执行 popo-cli auth refresh 或 popo-cli auth login'
        : `POPO Fabric 鉴权失败 (${authCode})，请先执行 popo-cli auth login 并在 POPO Fabric 机器人确认授权`;
    throw new PopoAuthError(authCode, `${label}: ${hint}`);
  }

  let cur = payload;
  const visited = new Set();
  while (cur && typeof cur === 'object' && !visited.has(cur)) {
    visited.add(cur);
    if ('status' in cur && typeof cur.status === 'number') {
      if (cur.status !== 1) {
        throw new Error(`${label}: downstream error (status=${cur.status}): ${cur.message || 'unknown'}`);
      }
      return cur.data;
    }
    if (cur.ok === false && typeof cur.message === 'string') {
      throw new Error(`${label}: ${cur.code ? `${cur.code} - ` : ''}${cur.message}`);
    }
    if ('data' in cur && cur.data !== undefined && cur.data !== null) {
      cur = cur.data;
    } else {
      break;
    }
  }
  return cur;
}

export function extractPopoDocMeta(data, fallbackTitle = '') {
  if (!data || typeof data !== 'object') {
    return { docId: '', url: '', title: fallbackTitle };
  }
  const docId = String(data.docId || data.id || data.documentId || '').trim();
  const url =
    String(data.url || '').trim() || (docId ? `https://docs.popo.netease.com/lingxi/${docId}` : '');
  const title = String(data.title || data.name || fallbackTitle || '').trim();
  return { docId, url, title };
}

export function extractUploadedUrl(data) {
  if (typeof data === 'string') {
    const trimmed = data.trim();
    return /^https?:\/\//i.test(trimmed) ? trimmed : '';
  }
  if (data && typeof data === 'object') {
    const candidate = data.url || data.downloadUrl || data.fileUrl || data.src || data.data;
    if (typeof candidate === 'string' && /^https?:\/\//i.test(candidate.trim())) {
      return candidate.trim();
    }
  }
  return '';
}

export function escText(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function escAttrUrl(url) {
  // POPO rule: NEVER escape '&' as '&amp;' inside URL attributes
  return String(url || '')
    .trim()
    .replace(/"/g, '%22');
}

export function renderLinkOrText(value, label, placeholder = '') {
  const raw = value === null || value === undefined ? '' : String(value).trim();
  if (!raw) {
    return escText(placeholder);
  }
  if (/^https?:\/\//i.test(raw)) {
    const linkText = label && String(label).trim() ? escText(String(label).trim()) : escText(raw);
    return `<a href="${escAttrUrl(raw)}">${linkText}</a>`;
  }
  return escText(raw);
}

export function stripTagIds(html) {
  let text = String(html || '');
  text = text.replace(/^\s*<doc(?:\s+[^>]*)?>\s*/i, '');
  text = text.replace(/\s*<\/doc>\s*$/i, '');
  return text
    .replace(/<([a-zA-Z][a-zA-Z0-9-]*)(\s+[^<>]*)?>/g, (full, tagName, attrs) => {
      if (!attrs) return full;
      const cleaned = attrs.replace(/\s+id\s*=\s*(?:"[^"]*"|'[^']*')/g, '');
      return `<${tagName}${cleaned}>`;
    })
    .trim();
}

function renderTable(colWidths, headers, rows) {
  const cols = colWidths.map((w) => `<col style="width: ${w};" />`).join('');
  const headerCells = headers.map((cell) => `<td><p>${cell}</p></td>`).join('');
  const bodyRows = [`<tr style="height: 40px;">${headerCells}</tr>`];
  for (const row of rows) {
    const cells = row.map((cell) => `<td><p>${cell}</p></td>`).join('');
    bodyRows.push(`<tr style="height: 40px;">${cells}</tr>`);
  }
  return `<table title-line-open><colgroup>${cols}</colgroup><tbody>${bodyRows.join('')}</tbody></table>`;
}

function renderIssueTable(samplePlatform, samplePriority, sampleStatus) {
  const widths = [
    '55px',
    '100px',
    '90px',
    '140px',
    '90px',
    '120px',
    '70px',
    '75px',
    '70px',
    '75px',
    '75px',
    '90px',
  ];
  const headers = [
    '序号',
    '所属端',
    '所属页面',
    '问题描述',
    '现状截图',
    '期待效果',
    '反馈人',
    '优先级',
    '开发',
    '开发完成',
    '验收完成',
    '备注',
  ];
  const rows = [
    [
      '1',
      escText(samplePlatform),
      '页面名',
      '描述问题',
      '',
      '期望表现',
      '@xx',
      escText(samplePriority),
      '@xx',
      escText(sampleStatus),
      escText(sampleStatus),
      '',
    ],
    ['2', '', '', '', '', '', '', '', '', '', '', ''],
  ];
  return renderTable(widths, headers, rows);
}

function renderSinglePackageNodes(platformLabel, downloadLabel, pkg, fallbackValue, fallbackTitle) {
  const nodes = [];
  if (pkg && (pkg.detailUrl || pkg.downloadUrl || pkg.branch || pkg.popoQrUrl)) {
    const metaParts = [];
    if (pkg.appVer) metaParts.push(`<code>${escText(pkg.appVer)}</code>`);
    if (pkg.branch) metaParts.push(`<code>${escText(pkg.branch)}</code>`);
    if (pkg.buildVer) metaParts.push(`构建号 <code>${escText(pkg.buildVer)}</code>`);
    const metaText = metaParts.length > 0 ? `（${metaParts.join(' · ')}）` : '';

    const links = [];
    if (pkg.detailUrl) {
      links.push(`<a href="${escAttrUrl(pkg.detailUrl)}">安装包详情</a>`);
    }
    if (pkg.downloadUrl) {
      links.push(`<a href="${escAttrUrl(pkg.downloadUrl)}">${escText(downloadLabel)}</a>`);
    }
    const linksText = links.length > 0 ? links.join(' | ') : escText('[二维码/链接]');
    nodes.push(`<p><b>${escText(platformLabel)}</b>${metaText}：${linksText}</p>`);

    // Hard POPO rule: <img> MUST be a standalone top-level node and MUST use POPO-uploaded URL
    if (pkg.popoQrUrl) {
      nodes.push(`<img src="${escAttrUrl(pkg.popoQrUrl)}" />`);
    }
    return nodes;
  }

  const fallbackHtml = renderLinkOrText(fallbackValue, fallbackTitle, '[二维码/链接]');
  nodes.push(`<p><b>${escText(platformLabel)}</b>：${fallbackHtml}</p>`);
  return nodes;
}

export function renderTestPackageNodes(data, pkgState = {}) {
  const nodes = [];
  const android = pkgState.android || null;
  const ios = pkgState.ios || null;

  if (pkgState.noClientChanges) {
    const branchPieces = [];
    if (android?.branch) branchPieces.push(android.branch);
    if (ios?.branch && ios.branch !== android?.branch) branchPieces.push(ios.branch);
    const version = android?.appVer || ios?.appVer || '';
    const detailParts = [];
    if (branchPieces.length > 0) detailParts.push(branchPieces.join(' / '));
    if (version) detailParts.push(version);
    const suffix = detailParts.length > 0 ? `（${escText(detailParts.join(' / '))}）` : '';
    nodes.push(
      `<p><b>说明：</b>本次需求无客户端代码修改，提供最新 release 分支${suffix}测试包。</p>`
    );
  }

  nodes.push(
    ...renderSinglePackageNodes('安卓', 'APK 下载', android, data.android_pkg, data.android_pkg_title)
  );
  nodes.push(
    ...renderSinglePackageNodes('iOS', 'IPA 下载', ios, data.ios_pkg, data.ios_pkg_title)
  );

  return nodes;
}

export function buildBugbashHtml(data = {}, pkgState = {}) {
  const reqName = String(data.requirement_name || '').trim() || '[需求名称]';
  const iteration = String(data.iteration || '').trim() || '如：0511';
  const reqType =
    String(data.requirement_type || '').trim() ||
    '客户端需求 / PS / P0 （均需发起，看视图中优先级）';
  const owner = String(data.owner || '').trim() || '@xxx（前端开发第一位）';
  const bugbashDate = String(data.bugbash_date || '').trim() || 'YYYY-MM-DD';
  const participants =
    String(data.participants || '').trim() || '开发：@xx、业务：@xx、策划：@xx、QA：@xx';
  const summary =
    String(data.summary || '').trim() || '简要描述本次需求的功能点和影响范围。';

  const prdHtml = renderLinkOrText(data.prd_url, data.prd_title, '[需求文档链接]');
  const overmindHtml = renderLinkOrText(data.overmind_url, data.overmind_title, '[Overmind 任务链接]');
  const interactionHtml = renderLinkOrText(
    data.interaction_url,
    data.interaction_title,
    '[Figma/交互稿链接，无则标注"无"]'
  );
  const visualHtml = renderLinkOrText(
    data.visual_url,
    data.visual_title,
    '[Figma/视觉稿链接，无则标注"无"]'
  );

  const bundles = Array.isArray(data.bundles) && data.bundles.length > 0 ? data.bundles : null;
  const bundleRows = bundles
    ? bundles
        .filter((item) => item && typeof item === 'object')
        .map((item) => [
          escText(item.module || ''),
          escText(item.version || ''),
          renderLinkOrText(item.febase_url, item.febase_title, '[febase 链接]'),
        ])
    : [
        ['模块1', 'xxx', '[febase 链接]'],
        ['模块2', 'xxx', '[febase 链接]'],
      ];

  const testEnv =
    String(data.test_env || '').trim() || '如：qa-test3.pretest / qa-test105 环境';

  const accounts =
    Array.isArray(data.test_accounts) && data.test_accounts.length > 0 ? data.test_accounts : null;
  const accountRows = accounts
    ? accounts
        .filter((item) => item && typeof item === 'object')
        .map((item) => [
          escText(item.account || ''),
          escText(item.password || ''),
          escText(item.note || ''),
        ])
    : [['xxx', 'xxx', '需加白名单']];

  const whitelistUrl = String(data.whitelist_url || '').trim() || DEFAULT_WHITELIST_URL;
  const customExpNotes =
    Array.isArray(data.experiment_notes) && data.experiment_notes.length > 0
      ? data.experiment_notes
      : null;
  const expItems = customExpNotes
    ? customExpNotes.map(
        (note) =>
          `<doc-li list-id="exp1" list-type="unordered" list-level="1">${escText(note)}</doc-li>`
      )
    : [
        '<doc-li list-id="exp1" list-type="unordered" list-level="1">客户端实验：需加白名单</doc-li>',
        `<doc-li list-id="exp1" list-type="unordered" list-level="2">AB实验，白名单列表见 <a href="${escAttrUrl(
          whitelistUrl
        )}"><span style="text-decoration: underline;">白名单登记</span></a></doc-li>`,
        '<doc-li list-id="exp1" list-type="unordered" list-level="1">或：使用测试包，无需切实验</doc-li>',
      ];

  const testEntries =
    Array.isArray(data.test_entries) && data.test_entries.length > 0 ? data.test_entries : null;
  const entryItems = testEntries
    ? testEntries.map(
        (item) =>
          `<doc-li list-id="entry1" list-type="ordered" list-level="1">${escText(item)}</doc-li>`
      )
    : [
        '<doc-li list-id="entry1" list-type="ordered" list-level="1">入口1说明</doc-li>',
        '<doc-li list-id="entry1" list-type="ordered" list-level="1">入口2说明</doc-li>',
        '<doc-li list-id="entry1" list-type="ordered" list-level="1">入口3说明</doc-li>',
      ];

  const vpList =
    Array.isArray(data.verification_points) && data.verification_points.length > 0
      ? data.verification_points
      : null;
  const vpRows = vpList
    ? vpList
        .filter((item) => item && typeof item === 'object')
        .map((item, idx) => [
          String(idx + 1),
          escText(item.point || ''),
          escText(item.expected || ''),
        ])
    : [
        ['1', '核心功能描述', '预期行为描述'],
        ['2', '边界情况', '预期行为描述'],
      ];

  const checklistVer =
    String(data.checklist_version || '').trim() ||
    (String(data.iteration || '').trim() ? String(data.iteration).trim() : 'XX');
  const notes = String(data.notes || '').trim() || '（补充说明、遗留问题、后续优化记录等）';

  const basicTable = renderTable(
    ['331px', '419px'],
    ['项目', '内容'],
    [
      ['<b>迭代/版本</b>', escText(iteration)],
      ['<b>需求类型</b>', escText(reqType)],
      ['<b>发起人（技术负责人）</b>', escText(owner)],
      ['<b>Bugbash 日期</b>', escText(bugbashDate)],
      ['<b>参与人员</b>', escText(participants)],
    ]
  );

  const bundleTable = renderTable(
    ['240px', '220px', '260px'],
    ['应用/模块', '版本号/构建号', 'febase 地址'],
    bundleRows
  );

  const accountTable = renderTable(
    ['220px', '220px', '220px'],
    ['账号', '密码', '备注'],
    accountRows
  );

  const vpTable = renderTable(
    ['80px', '290px', '290px'],
    ['序号', '验证点', '预期结果'],
    vpRows
  );

  const acceptTable = renderIssueTable('双端/Android/iOS', 'P0/P1/P2/Normal', '✅/❌');
  const bugbashTable = renderIssueTable('Android', 'P0', '❌');

  const statsTable = renderTable(
    ['110px', '110px', '110px', '110px', '110px', '110px'],
    ['严重程度', 'P0', 'P1', 'P2', 'Normal', '合计'],
    [
      ['数量', '0', '0', '0', '0', '0'],
      ['已修复', '0', '0', '0', '0', '0'],
      ['待修复', '0', '0', '0', '0', '0'],
    ]
  );

  const packageNodes = renderTestPackageNodes(data, pkgState);

  const parts = [
    `<h1>${escText(reqName)} Bugbash 文档</h1>`,
    '<h2>基本信息</h2>',
    basicTable,
    '<hr />',
    '<h2>需求简介</h2>',
    `<p>${escText(summary)}</p>`,
    `<p><b>需求稿：</b> ${prdHtml}</p>`,
    `<p><b>Task/Overmind 单：</b> ${overmindHtml}</p>`,
    `<p><b>交互稿：</b> ${interactionHtml}</p>`,
    `<p><b>视觉稿：</b> ${visualHtml}</p>`,
    '<hr />',
    '<h2>测试准备</h2>',
    '<h3>Bundle 包 / 安装包版本</h3>',
    bundleTable,
    '<h3>测试包</h3>',
    ...packageNodes,
    '<h3>测试环境</h3>',
    `<p>${escText(testEnv)}</p>`,
    '<h3>测试账号</h3>',
    accountTable,
    '<h3>实验切换说明</h3>',
    ...expItems,
    '<h3>测试入口</h3>',
    ...entryItems,
    '<hr />',
    '<h2>功能验证要点</h2>',
    vpTable,
    '<hr />',
    '<h2>产品验收问题</h2>',
    acceptTable,
    '<hr />',
    '<h2>Bugbash 问题清单</h2>',
    `<blockquote><p>识别到的问题记录到赏金猎人平台【客户端${escText(
      checklistVer
    )}版本功能内测】提交，问题描述：【需求】+story单号。Overmind 建 Bug 单时标签选择 <code>Bugbash</code>。</p></blockquote>`,
    bugbashTable,
    '<hr />',
    '<h2>Bug 统计</h2>',
    statsTable,
    '<hr />',
    '<h2>上线 Checklist</h2>',
    '<todo-item checked="">Bugbash 已完成，文档已登记</todo-item>',
    `<todo-item checked="">赏金猎人平台【客户端${escText(
      checklistVer
    )}版本功能内测】已提交问题</todo-item>`,
    '<todo-item checked="">Overmind Bug 单已选择 <code>Bugbash</code> 标签</todo-item>',
    '<todo-item checked="">Normal 及以上 Bug 已全部修复</todo-item>',
    '<hr />',
    '<h2>备注</h2>',
    `<p>${escText(notes)}</p>`,
  ];

  return parts.join('\n');
}

export function applyRemoteTemplate(templateHtml, data = {}, pkgState = {}) {
  let html = stripTagIds(templateHtml);
  const replacements = [
    ['[需求名称]', data.requirement_name],
    ['如：0511', data.iteration],
    ['@xxx（前端开发第一位）', data.owner],
    ['YYYY-MM-DD', data.bugbash_date],
    ['开发：@xx、业务：@xx、策划：@xx、QA：@xx', data.participants],
    ['简要描述本次需求的功能点和影响范围。', data.summary],
    ['如：qa-test3.pretest / qa-test105 环境', data.test_env],
    ['（补充说明、遗留问题、后续优化记录等）', data.notes],
  ];
  for (const [placeholder, value] of replacements) {
    if (value && String(value).trim()) {
      html = html.split(placeholder).join(escText(String(value).trim()));
    }
  }
  const linkReplacements = [
    ['[需求文档链接]', data.prd_url, data.prd_title],
    ['[Overmind 任务链接]', data.overmind_url, data.overmind_title],
    ['[Figma/交互稿链接，无则标注"无"]', data.interaction_url, data.interaction_title],
    ['[Figma/视觉稿链接，无则标注"无"]', data.visual_url, data.visual_title],
  ];
  for (const [placeholder, url, label] of linkReplacements) {
    if (url && String(url).trim()) {
      html = html.split(placeholder).join(renderLinkOrText(url, label, placeholder));
    }
  }

  // If packages were resolved, replace the 测试包 subsection body cleanly with top-level nodes
  if (pkgState.android || pkgState.ios || pkgState.noClientChanges) {
    const pkgHtml = renderTestPackageNodes(data, pkgState).join('\n');
    html = html.replace(
      /(<h3[^>]*>\s*测试包\s*<\/h3>)[\s\S]*?(?=<h3[^>]*>\s*测试环境\s*<\/h3>)/i,
      `$1\n${pkgHtml}\n`
    );
  }
  return html;
}

export function verifyBugbashHtml(html, expectedImgCount = 0) {
  const source = String(html || '');
  const h2Matches = [...source.matchAll(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi)].map((m) =>
    m[1].replace(/<[^>]+>/g, '').trim()
  );
  const missingChapters = REQUIRED_CHAPTERS.filter((ch) => !h2Matches.includes(ch));
  const imgMatches = [...source.matchAll(/<img\b[^>]*>/gi)];
  const imgCount = imgMatches.length;
  const linkMatches = [...source.matchAll(/<a\b[^>]*href=(?:"([^"]*)"|'([^']*)')[^>]*>/gi)];
  const corruptedLinks = linkMatches
    .map((m) => m[1] ?? m[2] ?? '')
    .filter((href) => href.includes('&amp;'));

  const nestedImgRe = /<(p|td|doc-li)\b[^>]*>(?:(?!<\/\1>)[\s\S])*?<img\b/i;
  const hasNestedImg = nestedImgRe.test(source);

  return {
    ok:
      missingChapters.length === 0 &&
      imgCount >= expectedImgCount &&
      corruptedLinks.length === 0 &&
      !hasNestedImg,
    chaptersFound: h2Matches,
    missingChapters,
    imgCount,
    expectedImgCount,
    linkCount: linkMatches.length,
    corruptedLinks,
    hasNestedImg,
  };
}

export function computeMissingFields(data = {}, pkgState = {}, { dryRun = false } = {}) {
  const missing = [];
  if (!String(data.requirement_name || '').trim()) missing.push('需求名称');
  if (!String(data.iteration || '').trim()) missing.push('迭代/版本');
  if (!String(data.requirement_type || '').trim()) missing.push('需求类型');
  if (!String(data.owner || '').trim()) missing.push('发起人（技术负责人）');
  if (!String(data.bugbash_date || '').trim()) missing.push('Bugbash 日期');
  if (!String(data.participants || '').trim()) missing.push('参与人员');
  if (!String(data.summary || '').trim()) missing.push('需求简介');
  if (!String(data.prd_url || '').trim()) missing.push('需求稿链接');
  if (!String(data.overmind_url || '').trim()) missing.push('Overmind 任务链接');
  if (!String(data.interaction_url || '').trim()) missing.push('交互稿链接');
  if (!String(data.visual_url || '').trim()) missing.push('视觉稿链接');
  if (!Array.isArray(data.bundles) || data.bundles.length === 0) {
    missing.push('Bundle 包 / Febase 发布单地址');
  }
  const hasAndroidQr = Boolean(pkgState.android?.popoQrUrl || (dryRun && pkgState.android?.qrUrl));
  if (!hasAndroidQr && !String(data.android_pkg || '').trim()) {
    missing.push(pkgState.android ? '安卓测试包二维码图片' : '安卓测试包');
  }
  const hasIosQr = Boolean(pkgState.ios?.popoQrUrl || (dryRun && pkgState.ios?.qrUrl));
  if (!hasIosQr && !String(data.ios_pkg || '').trim()) {
    missing.push(pkgState.ios ? 'iOS 测试包二维码图片' : 'iOS 测试包');
  }
  if (!String(data.test_env || '').trim()) missing.push('测试环境');
  if (!Array.isArray(data.test_accounts) || data.test_accounts.length === 0) {
    missing.push('测试账号');
  }
  if (!Array.isArray(data.test_entries) || data.test_entries.length === 0) {
    missing.push('测试入口');
  }
  if (!Array.isArray(data.verification_points) || data.verification_points.length === 0) {
    missing.push('功能验证要点');
  }
  return missing;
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

export function extractResourcesLinks(rawValue) {
  const parsed = tryParseJson(rawValue);
  const links = {};
  if (!Array.isArray(parsed)) return links;
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const tag = String(item.tag || '').trim();
    const url =
      item.url ||
      item.link ||
      (Array.isArray(item.links) && item.links[0]?.url) ||
      (Array.isArray(item.resources) && item.resources[0]?.url) ||
      '';
    if (!url || !/^https?:\/\//i.test(String(url))) continue;
    if (tag.includes('需求')) links.prdUrl = String(url);
    else if (tag.includes('交互')) links.interactionUrl = String(url);
    else if (tag.includes('视觉')) links.visualUrl = String(url);
  }
  return links;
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

export function isPureNpmComponent(dto) {
  const appName = String(dto?.applicationName || '');
  const gitUrl = String(dto?.gitUrl || '');
  if (/@music\/ct-/i.test(appName) || /ct-[a-z0-9-]+/i.test(appName)) {
    return !dto?.febaseAppId;
  }
  if (/\/ct-[a-z0-9-]+(?:\.git)?$/i.test(gitUrl)) {
    return !dto?.febaseAppId;
  }
  return false;
}

export function generateCandidateReleaseDates(now = new Date(), weeksBack = 8) {
  const dates = [];
  // Find most recent Monday (UTC+8 friendly using local date components)
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const day = base.getDay(); // 0=Sun, 1=Mon, ...
  const diffToMonday = day === 0 ? 6 : day - 1;
  base.setDate(base.getDate() - diffToMonday);

  for (let w = 0; w < weeksBack; w += 1) {
    const d = new Date(base.getTime());
    d.setDate(base.getDate() - w * 7);
    const yyyy = String(d.getFullYear());
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    dates.push(`${yyyy}${mm}${dd}`);
  }
  return dates;
}

export function selectBestPackerRecord(records, platform) {
  if (!Array.isArray(records) || records.length === 0) return null;

  const valid = records
    .filter((r) => {
      if (!r || typeof r !== 'object') return false;
      if (String(r.result || '').toLowerCase() !== 'success') return false;
      if (r.offline === true) return false;
      const tpl = String(r.templateName || '');
      if (/勿用|模拟器/.test(tpl)) return false;
      return true;
    })
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));

  if (valid.length === 0) return null;

  let chosen = null;
  if (platform === 'android') {
    chosen =
      valid.find(
        (r) => String(r.templateName || '') === 'Android测试包' && (r.qrUrlX32X64 || r.qrUrl)
      ) ||
      valid.find((r) => /测试包/.test(String(r.templateName || '')) && (r.qrUrlX32X64 || r.qrUrl)) ||
      valid.find((r) => r.qrUrlX32X64 || r.qrUrl) ||
      valid[0];
    return {
      platform: 'android',
      appName: chosen.appName || 'CloudMusicAndroid',
      templateName: chosen.templateName || '',
      branch: chosen.gitBranch || '',
      appVer: chosen.appVer || chosen.versionName || '',
      buildVer: chosen.buildVer || '',
      createdAt: chosen.createdAt || null,
      qrUrl: chosen.qrUrlX32X64 || chosen.qrUrl || '',
      detailUrl: chosen.hzAppUrlX32X64 || chosen.hzAppUrl || '',
      downloadUrl: chosen.downloadUrlX32X64 || chosen.downloadUrl || '',
      popoQrUrl: '',
    };
  }

  chosen =
    valid.find((r) => String(r.templateName || '') === 'iOS_测试包_new1' && r.qrUrl) ||
    valid.find((r) => String(r.templateName || '') === 'iOS企业内测' && r.qrUrl) ||
    valid.find((r) => /测试包|内测/.test(String(r.templateName || '')) && r.qrUrl) ||
    valid.find((r) => r.qrUrl) ||
    valid[0];

  return {
    platform: 'ios',
    appName: chosen.appName || 'CloudMusiciPhone',
    templateName: chosen.templateName || '',
    branch: chosen.gitBranch || '',
    appVer: chosen.appVer || chosen.versionName || '',
    buildVer: chosen.buildVer || '',
    createdAt: chosen.createdAt || null,
    qrUrl: chosen.qrUrl || '',
    detailUrl: chosen.hzAppUrl || '',
    downloadUrl: chosen.downloadUrl || '',
    popoQrUrl: '',
  };
}

export function matchRequirementFolder(children, requirementName, issueKey) {
  const folders = (Array.isArray(children) ? children : []).filter(
    (item) =>
      item &&
      typeof item === 'object' &&
      Number(item.type) === 0 &&
      String(item.name || '').trim() !== '_模板'
  );

  const norm = (s) =>
    String(s || '')
      .replace(/^\[[^\]]+\]\s*/, '')
      .trim()
      .toLowerCase();

  const targetNorm = norm(requirementName);
  const targetKey = issueKey ? issueKey.toLowerCase() : '';

  if (targetNorm) {
    const exact = folders.find((f) => norm(f.name) === targetNorm);
    if (exact) return exact;
  }
  if (targetKey) {
    const byKey = folders.find((f) => String(f.name || '').toLowerCase().includes(targetKey));
    if (byKey) return byKey;
  }
  if (targetNorm && targetNorm.length >= 4) {
    const partial = folders.find(
      (f) => norm(f.name).includes(targetNorm) || targetNorm.includes(norm(f.name))
    );
    if (partial) return partial;
  }
  return null;
}

export function matchExistingBugbashDoc(children, docTitle) {
  const docs = (Array.isArray(children) ? children : []).filter(
    (item) => item && typeof item === 'object' && Number(item.type) === 1
  );
  const target = String(docTitle || '').trim().toLowerCase();
  if (!target) return null;
  return docs.find((d) => String(d.name || '').trim().toLowerCase() === target) || null;
}

async function callPopoWithAuthRetry(deps, method, params, authState) {
  try {
    const raw = await deps.callPopo(method, params);
    return unwrapPopoResponse(raw, `popo-cli ${method}`);
  } catch (err) {
    if (err instanceof PopoAuthError && err.authCode === 'FABRIC_EXPIRED' && !authState.refreshed) {
      authState.refreshed = true;
      deps.log?.('POPO Fabric token expired; running popo-cli auth refresh once...');
      await deps.refreshPopoAuth();
      const retryRaw = await deps.callPopo(method, params);
      return unwrapPopoResponse(retryRaw, `popo-cli ${method}`);
    }
    throw err;
  }
}

async function resolveFebaseBundles(issueKey, deps, warnings) {
  const devChange = await deps.callMws(
    'overmind',
    'devchange-get-dev-change',
    { json: { entityId: issueKey, loadBranchInfo: true } },
    '查询需求关联的前端应用与 Febase sprintId'
  );
  const branchDtos = devChange?.result?.branchDtos;
  if (!Array.isArray(branchDtos) || branchDtos.length === 0) {
    return [];
  }

  // Lazily load my sprints once to map appId/sprintId -> groupId
  let mySprints = null;
  const loadMySprints = async () => {
    if (mySprints !== null) return mySprints;
    try {
      const resp = await deps.callMws(
        'febase',
        'sprint-my-list',
        { json: { fullResponse: true } },
        '查询 Febase 发布单 groupId'
      );
      const parsed = tryParseJson(resp?.data ?? resp?.result ?? resp);
      mySprints = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.list)
          ? parsed.list
          : Array.isArray(parsed?.rows)
            ? parsed.rows
            : [];
    } catch (err) {
      warnings.push(`febase sprint-my-list 失败: ${err.message}`);
      mySprints = [];
    }
    return mySprints;
  };

  const bundles = [];
  for (const dto of branchDtos) {
    if (!dto || typeof dto !== 'object') continue;
    const { gitBranch, sprintId } = parseDevChangeBranch(dto.branchName);
    const appName = dto.applicationName || normalizeGitPath(dto.gitUrl) || '未知应用';
    const febaseAppId = dto.febaseAppId ? Number(dto.febaseAppId) : undefined;
    const version = gitBranch || dto.branchName || '待确认';

    if (isPureNpmComponent(dto)) {
      bundles.push({
        module: appName,
        version,
        febase_url: 'npm 组件库，跟随宿主应用构建（无独立 febase 发布单）',
      });
      continue;
    }

    let groupId;
    let resolvedAppId = febaseAppId;

    const sprints = await loadMySprints();
    if (sprintId || febaseAppId) {
      const matched = sprints.find(
        (s) =>
          (sprintId && Number(s?.id ?? s?.sprintId) === sprintId) ||
          (febaseAppId && Number(s?.appId ?? s?.applicationId) === febaseAppId)
      );
      if (matched) {
        groupId = matched.groupId ?? matched.app?.groupId;
        if (!resolvedAppId && matched.appId) resolvedAppId = Number(matched.appId);
      }
    }

    if (!groupId && dto.gitUrl) {
      try {
        const appResp = await deps.callMws(
          'febase',
          'app-get-by-git',
          { json: { git: dto.gitUrl, fullResponse: true } },
          '按 git 地址查询 Febase 应用 groupId'
        );
        const appList = tryParseJson(appResp?.data ?? appResp?.result ?? appResp);
        const firstApp = Array.isArray(appList) ? appList[0] : appList;
        if (firstApp && typeof firstApp === 'object') {
          groupId = firstApp.groupId;
          if (!resolvedAppId && firstApp.id) resolvedAppId = Number(firstApp.id);
        } else if (!febaseAppId && /ct-/i.test(appName + dto.gitUrl)) {
          bundles.push({
            module: appName,
            version,
            febase_url: 'npm 组件库，跟随宿主应用构建（无独立 febase 发布单）',
          });
          continue;
        }
      } catch (err) {
        warnings.push(`febase app-get-by-git (${appName}) 失败: ${err.message}`);
      }
    }

    if (groupId && resolvedAppId && sprintId) {
      bundles.push({
        module: appName,
        version,
        febase_url: `https://febase.netease.com/application/sprint/detail?tenantId=1&groupId=${groupId}&appId=${resolvedAppId}&sprintId=${sprintId}`,
        febase_title: `febase 发布单 (#${sprintId})`,
      });
    } else if (groupId && resolvedAppId) {
      bundles.push({
        module: appName,
        version,
        febase_url: `https://febase.netease.com/application/detail?tenantId=1&groupId=${groupId}&appId=${resolvedAppId}`,
        febase_title: `febase 应用 (#${resolvedAppId})`,
      });
    } else if (!febaseAppId) {
      bundles.push({
        module: appName,
        version,
        febase_url: 'npm 组件库，跟随宿主应用构建（无独立 febase 发布单）',
      });
    } else {
      bundles.push({
        module: appName,
        version,
        febase_url: '',
      });
    }
  }
  return bundles;
}

async function detectClientBranches(issueKey, parentKey, children, deps, warnings) {
  const candidates = { android: null, ios: null };

  const clientIssues = [];
  if (Array.isArray(children)) {
    for (const child of children) {
      const title = String(child?.title || '');
      const key = String(child?.key || '');
      if (!key) continue;
      if (/android|安卓/i.test(title)) {
        clientIssues.push({ platform: 'android', key });
      } else if (/iphone|ios/i.test(title)) {
        clientIssues.push({ platform: 'ios', key });
      }
    }
  }

  for (const ci of clientIssues) {
    if (candidates[ci.platform]) continue;
    try {
      const dc = await deps.callMws(
        'overmind',
        'devchange-get-dev-change',
        { json: { entityId: ci.key, loadBranchInfo: true } },
        '检查客户端子任务是否有代码分支'
      );
      const dtos = dc?.result?.branchDtos || [];
      for (const dto of dtos) {
        const appName = String(dto?.applicationName || '');
        const { gitBranch } = parseDevChangeBranch(dto?.branchName);
        if (!gitBranch) continue;
        if (ci.platform === 'android' && /CloudMusicAndroid|android/i.test(appName)) {
          candidates.android = gitBranch;
          break;
        }
        if (ci.platform === 'ios' && /CloudMusiciPhone|iphone|ios/i.test(appName)) {
          candidates.ios = gitBranch;
          break;
        }
      }
    } catch (err) {
      warnings.push(`检查客户端分支 (${ci.key}) devchange 失败: ${err.message}`);
    }

    if (!candidates[ci.platform]) {
      try {
        const cr = await deps.callMws(
          'overmind',
          'issue-listmobiletriplecr',
          { params: { issueKey: ci.key } },
          '检查客户端子任务 MR 列表'
        );
        const list = Array.isArray(cr?.result)
          ? cr.result
          : Array.isArray(cr?.result?.list)
            ? cr.result.list
            : [];
        const activeMr = list.find((m) => m && (m.sourceBranch || m.publishBranch));
        if (activeMr) {
          candidates[ci.platform] = activeMr.sourceBranch || activeMr.publishBranch;
        }
      } catch (err) {
        warnings.push(`检查客户端 MR (${ci.key}) 失败: ${err.message}`);
      }
    }
  }

  return {
    hasClientChanges: Boolean(candidates.android || candidates.ios),
    branches: candidates,
  };
}

async function queryPackerForBranch(appName, branchName, platform, deps) {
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
  return selectBestPackerRecord(records, platform);
}

async function resolveClientPackages(issueKey, parentKey, children, opts, deps, warnings) {
  const pkgState = {
    noClientChanges: false,
    android: null,
    ios: null,
  };

  let clientCheck = { hasClientChanges: false, branches: { android: null, ios: null } };
  if (issueKey || parentKey) {
    clientCheck = await detectClientBranches(issueKey, parentKey, children, deps, warnings);
  }

  if (clientCheck.hasClientChanges) {
    pkgState.noClientChanges = false;
    if (clientCheck.branches.android) {
      try {
        pkgState.android = await queryPackerForBranch(
          'CloudMusicAndroid',
          clientCheck.branches.android,
          'android',
          deps
        );
      } catch (err) {
        warnings.push(`查询 Android 分支测试包失败: ${err.message}`);
      }
    }
    if (clientCheck.branches.ios) {
      try {
        pkgState.ios = await queryPackerForBranch(
          'CloudMusiciPhone',
          clientCheck.branches.ios,
          'ios',
          deps
        );
      } catch (err) {
        warnings.push(`查询 iOS 分支测试包失败: ${err.message}`);
      }
    }
    if (pkgState.android && pkgState.ios) {
      return pkgState;
    }
  } else {
    pkgState.noClientChanges = true;
  }

  // Probe latest release branches for missing platform(s)
  const candidateDates = opts.releaseDate
    ? [opts.releaseDate]
    : generateCandidateReleaseDates(deps.now ? deps.now() : new Date(), 8);

  for (const ymd of candidateDates) {
    if (!pkgState.android) {
      try {
        const found = await queryPackerForBranch(
          'CloudMusicAndroid',
          `release-${ymd}`,
          'android',
          deps
        );
        if (found) pkgState.android = found;
      } catch (err) {
        warnings.push(`探测 Android release-${ymd} 失败: ${err.message}`);
      }
    }
    if (!pkgState.ios) {
      try {
        const found = await queryPackerForBranch(
          'CloudMusiciPhone',
          `release/${ymd}`,
          'ios',
          deps
        );
        if (found) pkgState.ios = found;
      } catch (err) {
        warnings.push(`探测 iOS release/${ymd} 失败: ${err.message}`);
      }
    }
    if (pkgState.android && pkgState.ios) break;
  }

  return pkgState;
}

async function enrichFromMws(issueKey, opts, deps, warnings) {
  const enriched = {
    data: {},
    pkgState: { noClientChanges: false, android: null, ios: null },
  };

  if (!opts.noMwsUpdate && typeof deps.mwsUpdate === 'function') {
    try {
      await deps.mwsUpdate();
    } catch (err) {
      warnings.push(`mws update 跳过 (${err.message})`);
    }
  }

  let parentKey;
  let children = [];

  if (issueKey) {
    enriched.data.overmind_url = `https://music-overmind.hz.netease.com/1/requirement/issues/${issueKey}`;
    enriched.data.overmind_title = issueKey;

    try {
      const detail = await deps.callMws(
        'overmind',
        'issue-get-issue-detail',
        { json: { issueKey } },
        '查询 Overmind 需求详情'
      );
      const fields = extractIssueFields(detail);
      if (fields['标题']) {
        enriched.data.requirement_name = cleanRequirementTitle(fields['标题']);
      }
      if (fields['所属迭代']) {
        enriched.data.iteration = parseSprintDtoName(fields['所属迭代']);
      }
      if (fields['优先级']) {
        enriched.data.requirement_type = fields['优先级'];
      }
      if (fields['经办人']) {
        const name = String(fields['经办人']).trim();
        enriched.data.owner = name.startsWith('@') ? name : `@${name}`;
      }
      if (fields['关联父需求']) {
        parentKey = extractIssueKey(String(fields['关联父需求']));
      }
      const resLinks = extractResourcesLinks(fields['关联资源']);
      if (resLinks.prdUrl) enriched.data.prd_url = resLinks.prdUrl;
      if (resLinks.interactionUrl) enriched.data.interaction_url = resLinks.interactionUrl;
      if (resLinks.visualUrl) enriched.data.visual_url = resLinks.visualUrl;

      const participantParts = [];
      if (fields['经办人']) participantParts.push(`开发：@${fields['经办人']}`);
      if (fields['报告人']) participantParts.push(`产品/策划：@${fields['报告人']}`);
      if (fields['验证人']) participantParts.push(`QA：@${fields['验证人']}`);

      if (parentKey) {
        try {
          const parentDetail = await deps.callMws(
            'overmind',
            'issue-get-issue-detail',
            { json: { issueKey: parentKey } },
            '查询父需求详情补全资源链接'
          );
          const pFields = extractIssueFields(parentDetail);
          if (!enriched.data.requirement_name && pFields['标题']) {
            enriched.data.requirement_name = cleanRequirementTitle(pFields['标题']);
          }
          if (!enriched.data.requirement_type && pFields['优先级']) {
            enriched.data.requirement_type = pFields['优先级'];
          }
          const pLinks = extractResourcesLinks(pFields['关联资源']);
          if (!enriched.data.prd_url && pLinks.prdUrl) enriched.data.prd_url = pLinks.prdUrl;
          if (!enriched.data.interaction_url && pLinks.interactionUrl) {
            enriched.data.interaction_url = pLinks.interactionUrl;
          }
          if (!enriched.data.visual_url && pLinks.visualUrl) {
            enriched.data.visual_url = pLinks.visualUrl;
          }
        } catch (err) {
          warnings.push(`查询父需求 ${parentKey} 详情失败: ${err.message}`);
        }

        try {
          const childrenResp = await deps.callMws(
            'overmind',
            'issue-list-children',
            { json: { parentKey } },
            '检查父需求下客户端与其他子任务'
          );
          children = Array.isArray(childrenResp?.result?.children)
            ? childrenResp.result.children
            : [];
          const serverAssignee = children.find((c) => /服务端/.test(String(c?.title || '')))
            ?.assignee;
          if (serverAssignee) {
            participantParts.push(`服务端：@${serverAssignee}`);
          }
        } catch (err) {
          warnings.push(`查询父需求 ${parentKey} 子任务失败: ${err.message}`);
        }
      }

      if (participantParts.length > 0) {
        enriched.data.participants = [...new Set(participantParts)].join('、');
      }
    } catch (err) {
      warnings.push(`Overmind 需求详情查询失败 (${issueKey}): ${err.message}`);
    }

    try {
      const bundles = await resolveFebaseBundles(issueKey, deps, warnings);
      if (bundles.length > 0) {
        enriched.data.bundles = bundles;
      }
    } catch (err) {
      warnings.push(`Febase 发布单反查失败 (${issueKey}): ${err.message}`);
    }
  }

  try {
    enriched.pkgState = await resolveClientPackages(
      issueKey,
      parentKey,
      children,
      opts,
      deps,
      warnings
    );
  } catch (err) {
    warnings.push(`客户端测试包查询失败: ${err.message}`);
  }

  return enriched;
}

export async function runCreateBugbash(opts, deps) {
  const log = deps.log || (() => {});
  const warnings = [];
  const authState = { refreshed: false };

  // 1. Load optional JSON input file
  let inputData = {};
  if (opts.inputJson) {
    const rawJson = await deps.readFile(opts.inputJson);
    const parsed = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('--input-json must contain a JSON object');
    }
    inputData = parsed;
  }

  // 2. Infer Overmind issueKey if omitted (from inputJson or git branch)
  let issueKey =
    opts.issueKey ||
    extractIssueKey(inputData.overmind_title) ||
    extractIssueKey(inputData.overmind_url);
  if (!issueKey && opts.cwd && typeof deps.execGit === 'function') {
    try {
      const branch = (await deps.execGit(['rev-parse', '--abbrev-ref', 'HEAD'], opts.cwd)).trim();
      issueKey = extractIssueKey(branch);
      if (issueKey) {
        log(`Inferred Overmind issueKey ${issueKey} from git branch ${branch}`);
      }
    } catch {
      // Non-git cwd is fine
    }
  }

  // 3. Dynamic enrichment via mws (unless --skip-mws)
  let mwsData = {};
  let pkgState = { noClientChanges: false, android: null, ios: null };
  if (!opts.skipMws && typeof deps.callMws === 'function') {
    log('Enriching Overmind / Febase / client test packages via mws...');
    const enriched = await enrichFromMws(issueKey, opts, deps, warnings);
    mwsData = enriched.data;
    pkgState = enriched.pkgState;
  }

  // Merge priority: CLI flags > inputJson > mws auto-enrichment
  const merged = {
    ...mwsData,
    ...inputData,
  };
  if (opts.requirementName) merged.requirement_name = opts.requirementName;
  if (opts.iteration) merged.iteration = opts.iteration;
  if (opts.requirementType) merged.requirement_type = opts.requirementType;
  if (opts.owner) merged.owner = opts.owner;
  if (opts.bugbashDate) merged.bugbash_date = opts.bugbashDate;
  if (opts.participants) merged.participants = opts.participants;
  if (opts.summary) merged.summary = opts.summary;
  if (opts.prdUrl) merged.prd_url = opts.prdUrl;
  if (opts.prdTitle) merged.prd_title = opts.prdTitle;
  if (opts.overmindUrl) merged.overmind_url = opts.overmindUrl;
  if (opts.overmindTitle) merged.overmind_title = opts.overmindTitle;
  if (opts.interactionUrl) merged.interaction_url = opts.interactionUrl;
  if (opts.visualUrl) merged.visual_url = opts.visualUrl;
  if (opts.testEnv) merged.test_env = opts.testEnv;
  if (opts.notes) merged.notes = opts.notes;

  const requirementName =
    String(merged.requirement_name || '').trim() || (issueKey ? issueKey : '');
  if (!requirementName && !opts.title) {
    throw new Error(
      'Unable to determine requirement name: please provide --issue <OMMUSIC-XXXX>, --name <需求名称>, or --title <文档标题>'
    );
  }
  merged.requirement_name = requirementName || opts.title.replace(/\s*Bugbash\s*文档$/i, '').trim();

  const docTitle = opts.title || `${merged.requirement_name} Bugbash 文档`;
  const folderTitle = merged.iteration
    ? `[${merged.iteration}] ${merged.requirement_name}`
    : merged.requirement_name;

  // 4. Locate or create requirement folder under 「开发记录」
  let folderId = opts.folderId || '';
  let folderUrl = folderId ? `https://docs.popo.netease.com/drive/folder/${folderId}` : '';
  let folderAction = folderId ? 'provided' : 'reused';
  let resolvedFolderTitle = folderTitle;

  if (!folderId) {
    log(`Listing POPO 开发记录 folder (${opts.rootFolderId})...`);
    const rootData = await callPopoWithAuthRetry(
      deps,
      'doc_get_folder_children',
      { folderId: opts.rootFolderId },
      authState
    );
    const matchedFolder = matchRequirementFolder(rootData?.list, merged.requirement_name, issueKey);
    if (matchedFolder) {
      folderId = matchedFolder.docId;
      folderUrl =
        matchedFolder.url || `https://docs.popo.netease.com/drive/folder/${matchedFolder.docId}`;
      resolvedFolderTitle = matchedFolder.name || folderTitle;
      folderAction = 'reused';
      log(`Reusing existing requirement folder: ${resolvedFolderTitle} (${folderId})`);
    } else if (opts.dryRun) {
      folderAction = 'would-create';
      log(`[dry-run] Would create requirement folder: ${folderTitle}`);
    } else {
      log(`Creating requirement folder: ${folderTitle}`);
      const createdFolder = await callPopoWithAuthRetry(
        deps,
        'doc_create_doc',
        { docType: 0, parentId: opts.rootFolderId, title: folderTitle },
        authState
      );
      const meta = extractPopoDocMeta(createdFolder, folderTitle);
      folderId = meta.docId;
      folderUrl = meta.url || `https://docs.popo.netease.com/drive/folder/${folderId}`;
      resolvedFolderTitle = meta.title || folderTitle;
      folderAction = 'created';
    }
  }

  // 5. Duplicate check in target folder
  let existingDoc = null;
  if (folderId) {
    const folderData = await callPopoWithAuthRetry(
      deps,
      'doc_get_folder_children',
      { folderId },
      authState
    );
    existingDoc = matchExistingBugbashDoc(folderData?.list, docTitle);
    if (existingDoc) {
      log(`Found existing document with same title: ${existingDoc.name} (${existingDoc.docId})`);
      if (opts.onExists === 'fail') {
        return {
          exitCode: EXIT_CODES.EXISTS_CONFLICT,
          result: {
            ok: false,
            action: 'conflict',
            error: `同名文档已存在: ${existingDoc.name} (${existingDoc.docId})`,
            docId: existingDoc.docId,
            url: existingDoc.url || `https://docs.popo.netease.com/lingxi/${existingDoc.docId}`,
            folderId,
            folderUrl,
            title: docTitle,
            issueKey: issueKey || null,
          },
        };
      }
    }
  }

  // 6. Optional remote template fetch
  let remoteTemplateHtml = null;
  if (opts.templateMode === 'remote') {
    try {
      const tplChildren = await callPopoWithAuthRetry(
        deps,
        'doc_get_folder_children',
        { folderId: opts.templateFolderId },
        authState
      );
      const tplItem =
        (tplChildren?.list || []).find((i) => /bugbash/i.test(String(i?.name || ''))) || null;
      const tplId = tplItem?.docId || DEFAULT_BUGBASH_TEMPLATE_ID;
      const tplDetail = await callPopoWithAuthRetry(
        deps,
        'doc_get_doc_detail',
        { docId: tplId },
        authState
      );
      if (tplDetail?.content) {
        remoteTemplateHtml = tplDetail.content;
      }
    } catch (err) {
      warnings.push(`读取远端模板失败，降级使用内置标准模板: ${err.message}`);
    }
  }

  const renderHtml = (currentPkgState) =>
    remoteTemplateHtml
      ? applyRemoteTemplate(remoteTemplateHtml, merged, currentPkgState)
      : buildBugbashHtml(merged, currentPkgState);

  // Dry-run returns full plan without mutating POPO
  if (opts.dryRun) {
    const previewHtml = renderHtml(pkgState);
    const missingFields = computeMissingFields(merged, pkgState, { dryRun: true });
    return {
      exitCode: EXIT_CODES.OK,
      result: {
        ok: true,
        action: 'dry-run',
        plannedAction: existingDoc && opts.onExists === 'update' ? 'update' : 'create',
        docId: existingDoc && opts.onExists === 'update' ? existingDoc.docId : null,
        url:
          existingDoc && opts.onExists === 'update'
            ? existingDoc.url || `https://docs.popo.netease.com/lingxi/${existingDoc.docId}`
            : null,
        title: docTitle,
        folderId: folderId || null,
        folderUrl: folderUrl || null,
        folderTitle: resolvedFolderTitle,
        folderAction,
        issueKey: issueKey || null,
        requirementName: merged.requirement_name,
        iteration: merged.iteration || null,
        bundles: merged.bundles || [],
        packages: pkgState,
        verification: verifyBugbashHtml(previewHtml, 0),
        missingFields,
        warnings,
      },
    };
  }

  // 7. Create or update + two-phase QR upload
  const willUpdateExisting = Boolean(existingDoc && opts.onExists === 'update');
  let docId = willUpdateExisting ? existingDoc.docId : '';
  let docUrl = willUpdateExisting
    ? existingDoc.url || `https://docs.popo.netease.com/lingxi/${existingDoc.docId}`
    : '';
  const action = willUpdateExisting ? 'updated' : 'created';

  const initialHtml = renderHtml({
    ...pkgState,
    android: pkgState.android ? { ...pkgState.android, popoQrUrl: '' } : null,
    ios: pkgState.ios ? { ...pkgState.ios, popoQrUrl: '' } : null,
  });

  if (!willUpdateExisting) {
    log(`Creating POPO Bugbash doc "${docTitle}" in folder ${folderId}...`);
    const createdDoc = await deps.withTempFile('bugbash-create-', '.html', initialHtml, (tmpPath) =>
      callPopoWithAuthRetry(
        deps,
        'doc_create_doc',
        {
          docType: 1,
          parentId: folderId,
          title: docTitle,
          content: `@text:${tmpPath}`,
        },
        authState
      )
    );
    const meta = extractPopoDocMeta(createdDoc, docTitle);
    docId = meta.docId;
    docUrl = meta.url;
    if (!docId) {
      throw new Error('popo-cli doc_create_doc succeeded but returned empty docId');
    }
  }

  // Phase 2: Upload QR images to POPO with docId (NEVER write external CDN URLs into <img>)
  let uploadedImgCount = 0;
  for (const key of ['android', 'ios']) {
    const pkg = pkgState[key];
    if (pkg && pkg.qrUrl) {
      try {
        log(`Uploading ${key} QR image to POPO for doc ${docId}...`);
        const uploadResp = await callPopoWithAuthRetry(
          deps,
          'doc_upload_file_from_url',
          { url: pkg.qrUrl, docId },
          authState
        );
        const popoUrl = extractUploadedUrl(uploadResp);
        if (popoUrl) {
          pkg.popoQrUrl = popoUrl;
          uploadedImgCount += 1;
        } else {
          warnings.push(`${key} 二维码转存未返回有效 URL`);
        }
      } catch (err) {
        warnings.push(`${key} 二维码转存失败 (${err.message})`);
      }
    }
  }

  const finalHtml = renderHtml(pkgState);
  const writeReplacePage = async () => {
    const cmdPayload = JSON.stringify({
      type: 'doc.replace_page',
      content: `<doc>${finalHtml}</doc>`,
    });
    await deps.withTempFile('bugbash-update-', '.json', cmdPayload, (tmpPath) =>
      callPopoWithAuthRetry(
        deps,
        'doc_update_doc',
        {
          docId,
          command: `@file:${tmpPath}`,
        },
        authState
      )
    );
  };

  if (willUpdateExisting || uploadedImgCount > 0) {
    log(`Updating doc ${docId} via doc.replace_page...`);
    await writeReplacePage();
  }

  // 8. Read-back verification (with one automatic replace_page recovery if @text truncated)
  log(`Verifying doc ${docId} via doc_get_doc_detail...`);
  let detail = await callPopoWithAuthRetry(deps, 'doc_get_doc_detail', { docId }, authState);
  let verification = verifyBugbashHtml(detail?.content || '', uploadedImgCount);

  if (!verification.ok && !willUpdateExisting && uploadedImgCount === 0) {
    log('Initial doc_create_doc read-back looked incomplete; retrying full write via doc.replace_page...');
    await writeReplacePage();
    detail = await callPopoWithAuthRetry(deps, 'doc_get_doc_detail', { docId }, authState);
    verification = verifyBugbashHtml(detail?.content || '', uploadedImgCount);
  }

  const missingFields = computeMissingFields(merged, pkgState);
  if (missingFields.length > 0) {
    log(`待补充项: ${missingFields.join('、')}`);
  }
  log(`Done (${action}): ${docUrl}`);

  return {
    exitCode: EXIT_CODES.OK,
    result: {
      ok: true,
      action,
      docId,
      url: docUrl,
      title: docTitle,
      folderId,
      folderUrl,
      folderTitle: resolvedFolderTitle,
      folderAction,
      issueKey: issueKey || null,
      requirementName: merged.requirement_name,
      iteration: merged.iteration || null,
      bundles: merged.bundles || [],
      packages: pkgState,
      verification,
      missingFields,
      warnings,
    },
  };
}
