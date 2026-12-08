import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const EXIT_CODES = {
  OK: 0,
  ERROR: 1,
  INVALID_INPUT: 2,
  AUTH_REQUIRED: 3,
  PARTIAL_FAILURE: 4,
};

export const VALID_SOURCES = new Set(['auto', 'ai', 'single', 'json', 'file', 'parent']);
export const VALID_PHASES = new Set(['smoke', 'audit']);
export const VALID_PLAN_TYPES = new Set(['system', 'issue']);
export const VALID_PRIORITIES = new Set(['PS', 'P0', 'P1', 'P2', 'P3']);
export const VALID_ON_EXISTS = new Set(['update', 'create']);
export const VALID_AI_PROVIDERS = new Set(['t3', 'auto', 'claude', 'codex', 'custom']);
export const VALID_FORMATS = new Set(['json', 'text', 'markdown']);

export const ISSUE_TYPE_EXE = 'TESTCASE_EXE';
export const DEFAULT_PRODUCT_ID = 1;
export const OVERMIND_BASE_URL = 'https://music-overmind.hz.netease.com';

const ISSUE_KEY_EXACT_RE = /^[A-Z]+-\d+$/;
const ISSUE_KEY_EXTRACT_RE = /\b([A-Z][A-Z0-9]*-\d+)\b/i;

export class MwsAuthError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MwsAuthError';
    this.exitCode = EXIT_CODES.AUTH_REQUIRED;
  }
}

export class InvalidInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InvalidInputError';
    this.exitCode = EXIT_CODES.INVALID_INPUT;
  }
}

export function stripAnsi(text) {
  return String(text || '').replace(/\u001b\[[0-9;]*m/g, '');
}

export function extractIssueKey(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';

  // Overmind URLs like https://music-overmind.hz.netease.com/1/requirement/issues/OMMUSIC-4037990(/testing)
  const urlMatch = trimmed.match(/\/issues\/([A-Z][A-Z0-9]*-\d+)/i);
  if (urlMatch) {
    return urlMatch[1].toUpperCase();
  }

  const directMatch = trimmed.match(ISSUE_KEY_EXTRACT_RE);
  if (directMatch) {
    return directMatch[1].toUpperCase();
  }

  return '';
}

export function isValidIssueKey(key) {
  return typeof key === 'string' && ISSUE_KEY_EXACT_RE.test(key);
}

export function buildOvermindIssueUrl(issueKey, productId = DEFAULT_PRODUCT_ID) {
  const pid = Number.isInteger(Number(productId)) && Number(productId) > 0
    ? Number(productId)
    : DEFAULT_PRODUCT_ID;
  return `${OVERMIND_BASE_URL}/${pid}/requirement/issues/${issueKey}`;
}

export function buildOvermindTestingUrl(refKey, productId = DEFAULT_PRODUCT_ID) {
  return `${buildOvermindIssueUrl(refKey, productId)}/testing`;
}

export function formatHelp() {
  return `Usage: overmind-testcase [create] [options]

通过 mws 在 Overmind 上为指定需求 / Task 自动查询或创建测试计划、批量添加 TESTCASE_EXE 测试用例、
写入前置条件/执行步骤/预期结果/是否冒烟，可选更新测试状态并执行回读校验。

Options:
  --issue, --issue-key, --ref-key <key|url>
                                  Overmind 单号或链接（如 OMMUSIC-4037990；留空从 Git 分支提取）
  --cwd <dir>                     本地 Git 目录（用于推断单号与 AI 生成时采集变更上下文）
  --source <mode>                 用例来源：auto（默认）| ai | single | json | file | parent
  --plan-id <id>                  指定已有测试计划 ID（跳过自动查询与建计划）
  --plan-title <title>            测试计划标题（默认：<需求标题>-冒烟测试计划 / -验证测试计划）
  --phase, --test-phase <phase>   测试阶段：smoke（默认，冒烟）| audit（验证）
  --plan-type <type>              测试计划类型：system（默认）| issue
  --testcase-set-id <id>          测试集 ID（整数；仅 plan-type=issue 时需要）
  --owner <email>                 测试计划负责人邮箱（默认取 mws 当前登录用户邮箱）
  --product-id <id>               产品 ID（默认由服务端上下文决定，云音乐为 1）

单条用例模式（--source single）:
  --case-title <title>            用例标题
  --case-priority <level>         优先级：PS | P0 | P1 | P2 | P3（默认冒烟 P0 / 普通 P1）
  --case-smoke / --no-case-smoke  是否为冒烟用例（或 --case-is-smoke true|false）
  --case-labels <csv>             标签列表，逗号分隔（冒烟用例默认含「冒烟」）
  --case-precondition <text>      前置条件
  --case-steps <text>             执行步骤
  --case-expected <text>          预期结果

JSON / 文件 / 上游输出模式（--source json | file | parent）:
  --cases-json <json>             JSON 数组或 {"cases":[...]} 字符串
  --cases-file, --input-json <p>  JSON 文件路径或上游输出文件路径（支持自动提取 \`\`\`json 代码块）

AI 自动生成模式（--source ai）:
  --ai <provider>                 AI 提供方：t3（默认，T3 Code）| auto（优先 t3，其次 claude/codex）| claude | codex | custom
  --ai-cmd <cmd>                  --ai custom 时执行的自定义命令（注入 OVERMIND_TESTCASE_* 环境变量）
  --ai-prompt <text>              给 AI 的补充测试关注点 / 业务说明
  --max-cases <n>                 建议 AI 生成的最大用例数（1-30）
  --no-git-diff                   AI 生成时不读取当前目录 Git 变更上下文

状态流转与幂等控制:
  --status, --target-status <s>   创建后目标状态（如「测试通过」；传 keep 或留空表示保持「未执行」）
  --mark-pass                     等价于 --status 测试通过
  --on-exists <update|create>     同名 TESTCASE_EXE 已存在时：update（默认，幂等复用并补写）| create（强制新建）
  --no-verify                     跳过回读单据详情校验
  --skip-auth-check               跳过 mws auth status 前置检查
  --dry-run                       仅查询/生成并输出执行计划，不写入 Overmind
  --format <json|text|markdown>   输出格式（默认 json，便于 tmind 下游解析）
  -h, --help                      显示帮助信息
`;
}

function parseBoolString(raw, flagName) {
  const normalized = String(raw || '').trim().toLowerCase();
  if (['1', 'true', 'yes', 'y', '是'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'n', '否'].includes(normalized)) return false;
  throw new InvalidInputError(`Invalid boolean value for ${flagName}: ${raw}`);
}

function parsePositiveInt(raw, flagName) {
  const num = Number.parseInt(String(raw || '').trim(), 10);
  if (!Number.isInteger(num) || num <= 0) {
    throw new InvalidInputError(`Invalid positive integer for ${flagName}: ${raw}`);
  }
  return num;
}

export function parseArgs(argv) {
  const opts = {
    subcommand: 'create',
    help: false,
    refKey: '',
    issueRaw: '',
    cwd: '',
    source: 'auto',
    planId: undefined,
    planTitle: '',
    testPhase: 'smoke',
    planType: '',
    testcaseSetId: undefined,
    owner: '',
    productId: undefined,
    caseTitle: '',
    casePriority: '',
    caseIsSmoke: undefined,
    caseLabels: '',
    casePrecondition: '',
    caseSteps: '',
    caseExpected: '',
    casesJson: '',
    casesFile: '',
    ai: 't3',
    aiCmd: '',
    aiPrompt: '',
    maxCases: undefined,
    noGitDiff: false,
    targetStatus: '',
    onExists: 'update',
    verify: true,
    skipAuthCheck: false,
    dryRun: false,
    format: 'json',
  };

  let startIdx = 0;
  if (argv[0] && !argv[0].startsWith('-')) {
    const first = argv[0].toLowerCase();
    if (first === 'create') {
      opts.subcommand = 'create';
      startIdx = 1;
    } else if (first === 'help') {
      opts.help = true;
      return opts;
    } else {
      throw new InvalidInputError(`Unknown subcommand: ${argv[0]}`);
    }
  }

  const readValue = (flag, idx) => {
    const val = argv[idx + 1];
    if (val === undefined) {
      throw new InvalidInputError(`Missing value for ${flag}`);
    }
    return val;
  };

  for (let i = startIdx; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--issue' || arg === '--issue-key' || arg === '--ref-key') {
      const raw = readValue(arg, i).trim();
      opts.issueRaw = raw;
      opts.refKey = extractIssueKey(raw) || raw.toUpperCase();
      i += 1;
    } else if (arg === '--cwd' || arg === '-C') {
      opts.cwd = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--source') {
      const val = readValue(arg, i).trim().toLowerCase();
      if (!VALID_SOURCES.has(val)) {
        throw new InvalidInputError(`Invalid --source "${val}". Expected one of: ${[...VALID_SOURCES].join(', ')}`);
      }
      opts.source = val;
      i += 1;
    } else if (arg === '--plan-id') {
      opts.planId = parsePositiveInt(readValue(arg, i), '--plan-id');
      i += 1;
    } else if (arg === '--plan-title') {
      opts.planTitle = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--phase' || arg === '--test-phase') {
      const val = readValue(arg, i).trim().toLowerCase();
      if (!VALID_PHASES.has(val)) {
        throw new InvalidInputError(`Invalid --phase "${val}". Expected: smoke | audit`);
      }
      opts.testPhase = val;
      i += 1;
    } else if (arg === '--plan-type') {
      const val = readValue(arg, i).trim().toLowerCase();
      if (!VALID_PLAN_TYPES.has(val)) {
        throw new InvalidInputError(`Invalid --plan-type "${val}". Expected: system | issue`);
      }
      opts.planType = val;
      i += 1;
    } else if (arg === '--testcase-set-id') {
      opts.testcaseSetId = parsePositiveInt(readValue(arg, i), '--testcase-set-id');
      i += 1;
    } else if (arg === '--owner') {
      opts.owner = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--product-id') {
      opts.productId = parsePositiveInt(readValue(arg, i), '--product-id');
      i += 1;
    } else if (arg === '--case-title') {
      opts.caseTitle = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--case-priority') {
      opts.casePriority = readValue(arg, i).trim().toUpperCase();
      if (opts.casePriority && !VALID_PRIORITIES.has(opts.casePriority)) {
        throw new InvalidInputError(`Invalid --case-priority "${opts.casePriority}". Expected: PS | P0 | P1 | P2 | P3`);
      }
      i += 1;
    } else if (arg === '--case-smoke') {
      opts.caseIsSmoke = true;
    } else if (arg === '--no-case-smoke') {
      opts.caseIsSmoke = false;
    } else if (arg === '--case-is-smoke') {
      opts.caseIsSmoke = parseBoolString(readValue(arg, i), '--case-is-smoke');
      i += 1;
    } else if (arg === '--case-labels') {
      opts.caseLabels = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--case-precondition') {
      opts.casePrecondition = readValue(arg, i);
      i += 1;
    } else if (arg === '--case-steps') {
      opts.caseSteps = readValue(arg, i);
      i += 1;
    } else if (arg === '--case-expected') {
      opts.caseExpected = readValue(arg, i);
      i += 1;
    } else if (arg === '--cases-json') {
      opts.casesJson = readValue(arg, i);
      i += 1;
    } else if (arg === '--cases-file' || arg === '--input-json') {
      opts.casesFile = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--ai') {
      const val = readValue(arg, i).trim().toLowerCase();
      if (!VALID_AI_PROVIDERS.has(val)) {
        throw new InvalidInputError(`Invalid --ai "${val}". Expected: t3 | auto | claude | codex | custom`);
      }
      opts.ai = val;
      i += 1;
    } else if (arg === '--ai-cmd') {
      opts.aiCmd = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--ai-prompt') {
      opts.aiPrompt = readValue(arg, i).trim();
      i += 1;
    } else if (arg === '--max-cases') {
      const n = parsePositiveInt(readValue(arg, i), '--max-cases');
      if (n > 30) {
        throw new InvalidInputError('--max-cases must be between 1 and 30');
      }
      opts.maxCases = n;
      i += 1;
    } else if (arg === '--no-git-diff') {
      opts.noGitDiff = true;
    } else if (arg === '--status' || arg === '--target-status') {
      const val = readValue(arg, i).trim();
      opts.targetStatus = val.toLowerCase() === 'keep' ? '' : val;
      i += 1;
    } else if (arg === '--mark-pass') {
      opts.targetStatus = '测试通过';
    } else if (arg === '--on-exists') {
      const val = readValue(arg, i).trim().toLowerCase();
      if (!VALID_ON_EXISTS.has(val)) {
        throw new InvalidInputError(`Invalid --on-exists "${val}". Expected: update | create`);
      }
      opts.onExists = val;
      i += 1;
    } else if (arg === '--no-verify') {
      opts.verify = false;
    } else if (arg === '--verify') {
      opts.verify = true;
    } else if (arg === '--skip-auth-check') {
      opts.skipAuthCheck = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--format') {
      const val = readValue(arg, i).trim().toLowerCase();
      if (!VALID_FORMATS.has(val)) {
        throw new InvalidInputError(`Invalid --format "${val}". Expected: json | text | markdown`);
      }
      opts.format = val;
      i += 1;
    } else {
      throw new InvalidInputError(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

export function cleanTaskTitleForPlan(rawTitle) {
  const title = String(rawTitle || '').trim();
  if (!title) return '';
  // Strip leading org tag like "【基础社区-大前端-前端发布】【二次元作者入驻】..." -> "【二次元作者入驻】..."
  const stripped = title.replace(/^【[^】]+】(?=【)/, '').trim();
  return stripped || title;
}

export function buildDefaultPlanTitle(taskTitle, refKey, testPhase = 'smoke') {
  const base = cleanTaskTitleForPlan(taskTitle) || refKey;
  const suffix = testPhase === 'audit' ? '验证测试计划' : '冒烟测试计划';
  if (base.endsWith(`-${suffix}`) || base.endsWith(suffix)) {
    return base;
  }
  return `${base}-${suffix}`;
}

export function parseIssueDetailFields(detailResp) {
  const fieldsArr = Array.isArray(detailResp?.result?.fields)
    ? detailResp.result.fields
    : [];
  const fieldMap = {};
  for (const entry of fieldsArr) {
    if (!entry || typeof entry.name !== 'string') continue;
    const key = entry.name.trim();
    if (!key) continue;
    fieldMap[key] = entry.value === undefined || entry.value === null ? '' : String(entry.value);
  }
  return {
    key: detailResp?.result?.key || '',
    link: detailResp?.result?.link || '',
    fields: fieldMap,
    title: fieldMap['标题'] || '',
    description: fieldMap['描述'] || '',
    issueType: fieldMap['类型'] || '',
    priority: fieldMap['优先级'] || '',
    productId: fieldMap['所属项目'] ? Number.parseInt(fieldMap['所属项目'], 10) : undefined,
    assignee: fieldMap['经办人'] || '',
    status: fieldMap['状态'] || '',
  };
}

function normalizeMultilineField(val) {
  if (Array.isArray(val)) {
    return val
      .map((item) => String(item ?? '').trim())
      .filter(Boolean)
      .join('\n');
  }
  if (val === undefined || val === null) return '';
  return String(val).trim();
}

function parseOptionalSmoke(raw) {
  if (typeof raw === 'boolean') return raw;
  if (raw === undefined || raw === null || raw === '') return undefined;
  const normalized = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'y', '是', 'smoke', '冒烟'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'n', '否'].includes(normalized)) return false;
  return undefined;
}

function normalizeLabels(raw) {
  let list = [];
  if (Array.isArray(raw)) {
    list = raw.map((x) => String(x ?? '').trim()).filter(Boolean);
  } else if (typeof raw === 'string' && raw.trim()) {
    list = raw
      .split(/[,，、]/)
      .map((x) => x.trim())
      .filter(Boolean);
  }
  return [...new Set(list)];
}

export function normalizeTestCase(raw, index, defaultTestPhase = 'smoke') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new InvalidInputError(`用例 #${index + 1} 格式无效：应为对象`);
  }

  const title = String(raw.title ?? raw['标题'] ?? raw.name ?? '').trim();
  if (!title) {
    throw new InvalidInputError(`用例 #${index + 1} 缺少标题（title）`);
  }

  const precondition = normalizeMultilineField(
    raw.precondition ?? raw.preconditions ?? raw['前置条件']
  );
  const steps = normalizeMultilineField(
    raw.steps ?? raw.executionSteps ?? raw['执行步骤']
  );
  const expected = normalizeMultilineField(
    raw.expected ?? raw.expectedResult ?? raw.expectedResults ?? raw['预期结果']
  );

  const missingBody = [];
  if (!precondition) missingBody.push('前置条件(precondition)');
  if (!steps) missingBody.push('执行步骤(steps)');
  if (!expected) missingBody.push('预期结果(expected)');
  if (missingBody.length > 0) {
    throw new InvalidInputError(
      `用例 #${index + 1}「${title}」缺少必填正文段：${missingBody.join('、')}。Overmind 用例必须写全前置条件/执行步骤/预期结果三段`
    );
  }

  const labels = normalizeLabels(raw.labels ?? raw.label ?? raw['标签']);
  const explicitSmoke = parseOptionalSmoke(raw.isSmoke ?? raw.smoke ?? raw['是否冒烟']);
  let isSmoke;
  if (explicitSmoke !== undefined) {
    isSmoke = explicitSmoke;
  } else if (labels.includes('冒烟') || /冒烟/.test(title)) {
    isSmoke = true;
  } else {
    isSmoke = defaultTestPhase === 'smoke';
  }

  if (isSmoke && !labels.includes('冒烟')) {
    labels.unshift('冒烟');
  }

  const rawPriority = String(raw.priority ?? raw['优先级'] ?? '').trim().toUpperCase();
  let priority = rawPriority || (isSmoke ? 'P0' : 'P1');
  if (!VALID_PRIORITIES.has(priority)) {
    throw new InvalidInputError(
      `用例 #${index + 1}「${title}」的优先级 "${rawPriority}" 无效，可选值：PS | P0 | P1 | P2 | P3`
    );
  }

  return {
    title,
    issueType: ISSUE_TYPE_EXE,
    priority,
    isSmoke,
    smokeLabel: isSmoke ? '是' : '否',
    labels,
    precondition,
    steps,
    expected,
  };
}

export function extractJsonPayloadFromText(text, label = 'input') {
  const trimmed = String(text || '').trim();
  if (!trimmed) {
    throw new InvalidInputError(`${label} 为空，无法解析测试用例 JSON`);
  }

  // 1. Direct JSON parse
  try {
    return JSON.parse(trimmed);
  } catch {
    // continue
  }

  // 2. Fenced code blocks ```json ... ``` or ``` ... ```
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  const candidates = [];
  let match;
  while ((match = fenceRegex.exec(trimmed)) !== null) {
    if (match[1] && match[1].trim()) {
      candidates.push(match[1].trim());
    }
  }
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    try {
      return JSON.parse(candidates[i]);
    } catch {
      // try previous block
    }
  }

  // 3. Outermost JSON object or array
  const firstObj = trimmed.indexOf('{');
  const lastObj = trimmed.lastIndexOf('}');
  const firstArr = trimmed.indexOf('[');
  const lastArr = trimmed.lastIndexOf(']');

  const spans = [];
  if (firstArr >= 0 && lastArr > firstArr) {
    spans.push(trimmed.slice(firstArr, lastArr + 1));
  }
  if (firstObj >= 0 && lastObj > firstObj) {
    spans.push(trimmed.slice(firstObj, lastObj + 1));
  }
  // Prefer whichever starts earlier in text
  spans.sort((a, b) => trimmed.indexOf(a) - trimmed.indexOf(b));

  for (const span of spans) {
    try {
      return JSON.parse(span);
    } catch {
      // continue
    }
  }

  throw new InvalidInputError(
    `无法从 ${label} 中解析出合法 JSON：${stripAnsi(trimmed).slice(0, 260)}`
  );
}

export function unwrapCasesPayload(payload, label = 'input') {
  if (Array.isArray(payload)) {
    return { cases: payload, meta: {} };
  }
  if (payload && typeof payload === 'object') {
    const arr = payload.cases ?? payload.testcases ?? payload.items;
    if (Array.isArray(arr)) {
      return {
        cases: arr,
        meta: {
          refKey: extractIssueKey(String(payload.refKey || payload.issueKey || '')),
          planId: payload.planId ? Number(payload.planId) : undefined,
          planTitle: typeof payload.planTitle === 'string' ? payload.planTitle.trim() : '',
          testPhase: typeof payload.testPhase === 'string' ? payload.testPhase.trim().toLowerCase() : '',
          owner: typeof payload.owner === 'string' ? payload.owner.trim() : '',
          targetStatus: typeof payload.targetStatus === 'string' ? payload.targetStatus.trim() : '',
        },
      };
    }
    // Single case object convenience
    if (payload.title || payload['标题']) {
      return { cases: [payload], meta: {} };
    }
  }
  throw new InvalidInputError(`${label} 必须是 JSON 数组或包含 "cases" 数组的对象`);
}

export function resolveEffectiveSource(opts) {
  if (opts.source && opts.source !== 'auto') {
    return opts.source;
  }
  if (opts.casesFile) return 'file';
  if (opts.casesJson) return 'json';
  if (opts.caseTitle || opts.casePrecondition || opts.caseSteps || opts.caseExpected) {
    return 'single';
  }
  return 'ai';
}

export async function checkMwsAuth(deps, nowSec = Math.floor(Date.now() / 1000)) {
  const status = await deps.checkMwsAuth();
  if (!status || typeof status !== 'object') {
    throw new MwsAuthError('mws auth status 返回无效结果。请先执行 mws auth login 登录。');
  }
  if (status.credentials_exists === false) {
    throw new MwsAuthError(
      'mws 未检测到有效登录凭证（credentials_exists=false）。请执行 mws auth login 或 mws auth set-token --stdin 登录。'
    );
  }
  if (status.live_status && status.live_status.ok === false) {
    throw new MwsAuthError(
      'mws 登录态已失效（live_status.ok=false）。请执行 mws auth login 重新授权。'
    );
  }
  const expireAt = Number(status.ds_expire_at || status.live_status?.expire_at || 0);
  if (expireAt > 0 && expireAt <= nowSec) {
    throw new MwsAuthError(
      `mws DS token 已过期（ds_expire_at=${expireAt}）。请执行 mws auth login 或 mws auth set-token --stdin 刷新登录态。`
    );
  }
  const ownerEmail =
    status.user?.email ||
    status.live_status?.user?.email ||
    '';
  return {
    ok: true,
    ownerEmail: String(ownerEmail || '').trim(),
    username: status.user?.username || status.live_status?.user?.username || '',
    expireAt,
  };
}

function assertMwsSuccess(resp, label) {
  if (!resp || typeof resp !== 'object') {
    throw new Error(`${label} 返回空响应`);
  }
  if (typeof resp.code === 'number' && resp.code !== 200) {
    const msg = resp.message || resp.error?.message || JSON.stringify(resp).slice(0, 300);
    if (resp.code === 401 || /未登录|鉴权|unauthorized|token/i.test(String(msg))) {
      throw new MwsAuthError(`${label} 鉴权失败 (code=${resp.code}): ${msg}。请执行 mws auth login。`);
    }
    throw new Error(`${label} 失败 (code=${resp.code}): ${msg}`);
  }
  return resp;
}

export function normalizeTitleForMatch(title) {
  return String(title || '').trim().replace(/\s+/g, ' ');
}

export function getRecordKey(record) {
  return String(record?.jiraKey || record?.issueKey || '').trim().toUpperCase();
}

export function buildSearchKeyword(title) {
  const cleaned = String(title || '').trim();
  if (cleaned.length <= 40) return cleaned;
  // Strip bracket prefixes like 【冒烟】 and take a distinctive middle/leading slice
  const noPrefix = cleaned.replace(/^【[^】]+】\s*/, '').trim();
  return (noPrefix || cleaned).slice(0, 36).trim();
}

export async function searchExactTestcasesByTitle(title, deps) {
  const targetNormalized = normalizeTitleForMatch(title);

  const runSearch = async (queryTitle) => {
    const resp = assertMwsSuccess(
      await deps.callMws(
        'overmind',
        'issue-searchbytitle',
        { json: { title: queryTitle } },
        'overmind-testcase locate testcase'
      ),
      'overmind issue-searchbytitle'
    );
    const records = Array.isArray(resp?.result?.records) ? resp.result.records : [];
    return records.filter((rec) => {
      if (!rec || rec.issueType !== ISSUE_TYPE_EXE) return false;
      if (rec.deleted && rec.deleted !== 0) return false;
      const key = getRecordKey(rec);
      if (!isValidIssueKey(key)) return false;
      return normalizeTitleForMatch(rec.title) === targetNormalized;
    });
  };

  let matches = await runSearch(title);
  if (matches.length === 0) {
    const fallbackQuery = buildSearchKeyword(title);
    if (fallbackQuery && fallbackQuery !== title) {
      matches = await runSearch(fallbackQuery);
    }
  }
  return matches;
}

export function buildAiPrompt({
  refKey,
  taskInfo,
  gitContext,
  testPhase,
  maxCases,
  extraPrompt,
}) {
  const phaseDesc = testPhase === 'audit' ? '验证测试（audit）' : '冒烟测试（smoke）';
  const countHint = maxCases
    ? `请生成不超过 ${maxCases} 条高质量测试用例（聚焦最核心场景，避免冗余）。`
    : '请根据需求复杂度生成 2~6 条高质量、互不重复的测试用例，优先覆盖核心主流程、关键校验/边界条件与异常交互。';

  const sections = [
    '你是资深 QA 测试工程师。请根据以下 Overmind 任务信息，输出可直接写入 Overmind 测试计划的测试用例 JSON。',
    '',
    '## 目标任务',
    `- 单号: ${refKey}`,
    `- 类型: ${taskInfo.issueType || 'TASK'}`,
    `- 优先级: ${taskInfo.priority || '未知'}`,
    `- 标题: ${taskInfo.title || refKey}`,
    `- 目标阶段: ${phaseDesc}`,
    '',
    '## 任务描述',
    taskInfo.description ? taskInfo.description.slice(0, 6000) : '（无详细描述）',
  ];

  if (gitContext) {
    sections.push('', '## 本地 Git 变更上下文（供参考验证范围）', gitContext.slice(0, 5000));
  }

  if (extraPrompt) {
    sections.push('', '## 用户补充测试要求', extraPrompt);
  }

  sections.push(
    '',
    '## 输出规范（严格遵守）',
    `1. ${countHint}`,
    '2. 每条用例必须包含以下字段：',
    '   - "title": string，简洁且具辨识度（包含本需求核心功能关键词，便于按标题检索）；冒烟用例建议以 "【冒烟】" 开头。',
    '   - "priority": "PS" | "P0" | "P1" | "P2" | "P3"（冒烟用例默认 P0，普通用例默认 P1）。',
    '   - "isSmoke": boolean（是否为冒烟用例）。',
    '   - "labels": string[]（冒烟用例必须包含 "冒烟"）。',
    '   - "precondition": string，编号列出测试前置条件（账号状态、入口、数据准备等），不能为空。',
    '   - "steps": string，按 1. 2. 3. 编号列出可执行的操作步骤，不能为空。',
    '   - "expected": string，按 1. 2. 3. 编号列出与步骤一一对应、可客观判定的预期结果，不能为空。',
    '3. 仅输出一个合法的 JSON 对象，不要包含任何多余解释或前后缀文字，格式如下：',
    '{',
    '  "cases": [',
    '    {',
    '      "title": "【冒烟】...",',
    '      "priority": "P0",',
    '      "isSmoke": true,',
    '      "labels": ["冒烟"],',
    '      "precondition": "1. ...\\n2. ...",',
    '      "steps": "1. ...\\n2. ...",',
    '      "expected": "1. ...\\n2. ..."',
    '    }',
    '  ]',
    '}'
  );

  return sections.join('\n');
}

async function collectGitContext(cwd, deps, log) {
  if (!cwd || !deps.execGit) return '';
  try {
    const branch = (await deps.execGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd)).trim();
    const status = (await deps.execGit(['status', '--short'], cwd)).trim();
    let recentCommits = '';
    try {
      recentCommits = (await deps.execGit(['log', '-n', '5', '--oneline'], cwd)).trim();
    } catch {
      // ignore
    }
    let diffStat = '';
    try {
      diffStat = (await deps.execGit(['diff', '--stat', 'HEAD'], cwd)).trim();
    } catch {
      // ignore
    }
    const parts = [];
    if (branch) parts.push(`当前分支: ${branch}`);
    if (recentCommits) parts.push(`最近提交:\n${recentCommits}`);
    if (status) parts.push(`工作区变更:\n${status}`);
    if (diffStat) parts.push(`未提交 diff 统计:\n${diffStat}`);
    return parts.join('\n\n');
  } catch (err) {
    log(`[overmind-testcase] 跳过 Git 上下文采集: ${err.message}`);
    return '';
  }
}

function pickNonEmptyString(...values) {
  for (const val of values) {
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return '';
}

export function parseT3JsonOutput(raw) {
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

  if (trimmed.endsWith('}')) {
    let idx = trimmed.lastIndexOf('\n{');
    while (idx >= 0) {
      const parsed = tryParse(trimmed.slice(idx + 1));
      if (parsed) return parsed;
      idx = trimmed.lastIndexOf('\n{', idx - 1);
    }
  }

  return null;
}

export function extractT3ReplyText(parsed) {
  if (!parsed || typeof parsed !== 'object') {
    return '';
  }

  const direct = pickNonEmptyString(
    parsed.reply,
    parsed.text,
    parsed.message,
    parsed.response,
    parsed.result,
    parsed.answer,
    typeof parsed.output === 'string' ? parsed.output : ''
  );
  if (direct) {
    return direct;
  }

  if (parsed.output && typeof parsed.output === 'object') {
    const nested = pickNonEmptyString(
      parsed.output.reply,
      parsed.output.text,
      parsed.output.message
    );
    if (nested) {
      return nested;
    }
  }

  if (Array.isArray(parsed.messages)) {
    for (let i = parsed.messages.length - 1; i >= 0; i -= 1) {
      const msg = parsed.messages[i];
      if (!msg || typeof msg !== 'object') continue;
      if (msg.role === 'assistant') {
        const text = pickNonEmptyString(msg.text, msg.content, msg.message);
        if (text) return text;
      }
    }
  }

  return '';
}

export async function resolveAiProvider(requested, deps) {
  const mode = String(requested || 't3').trim().toLowerCase();
  if (mode === 'custom') return 'custom';
  if (mode === 't3' || mode === 'claude' || mode === 'codex') {
    const ok = await deps.hasCommand(mode);
    if (!ok) {
      throw new Error(`未检测到 ${mode} CLI，请先安装或切换 --ai 提供方`);
    }
    return mode;
  }
  for (const candidate of ['t3', 'claude', 'codex']) {
    if (await deps.hasCommand(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    '未检测到可用的 AI CLI（t3 / claude / codex）。请安装 T3 Code（t3）或 claude / codex，或使用 --source single|json|file 直接传入用例，或使用 --ai custom --ai-cmd 指定自定义命令。'
  );
}

async function generateCasesWithAi({
  opts,
  refKey,
  taskInfo,
  workDir,
  deps,
  log,
}) {
  const provider = await resolveAiProvider(opts.ai, deps);
  const gitContext = opts.noGitDiff ? '' : await collectGitContext(workDir, deps, log);
  const prompt = buildAiPrompt({
    refKey,
    taskInfo,
    gitContext,
    testPhase: opts.testPhase,
    maxCases: opts.maxCases,
    extraPrompt: opts.aiPrompt,
  });

  log(`[overmind-testcase] 使用 AI (${provider}) 根据任务 ${refKey} 生成测试用例...`);

  const baseEnv = { ...process.env };
  delete baseEnv.CLAUDECODE;
  const effectiveCwd = path.resolve(workDir || process.cwd());

  let rawOutput = '';
  let aiThreadLink = '';
  let aiThreadId = '';

  if (provider === 't3') {
    // Ensure working directory is registered in T3 Code (best-effort)
    await deps
      .execCmd('t3', ['project', 'add', effectiveCwd], {
        cwd: effectiveCwd,
        env: baseEnv,
        allowNonZero: true,
        timeoutMs: 30_000,
      })
      .catch(() => {});

    const title = `生成测试用例: ${refKey}`;
    const args = [
      'thread',
      'start',
      '--wait',
      '--json',
      '--title',
      title,
      effectiveCwd,
      '-',
    ];
    const res = await deps.execCmd('t3', args, {
      cwd: effectiveCwd,
      env: baseEnv,
      input: prompt,
      forwardStderr: true,
      allowNonZero: true,
      timeoutMs: 300_000,
    });

    const parsedT3 = parseT3JsonOutput(res?.stdout);
    const thread =
      parsedT3?.thread && typeof parsedT3.thread === 'object' ? parsedT3.thread : null;
    aiThreadLink = pickNonEmptyString(parsedT3?.link, thread?.link);
    aiThreadId = pickNonEmptyString(
      parsedT3?.threadId,
      parsedT3?.id,
      thread?.threadId,
      thread?.id
    );
    const reply = extractT3ReplyText(parsedT3);

    if (aiThreadLink) {
      log(`[overmind-testcase] T3 会话: ${aiThreadLink}`);
    }
    if (res?.exitCode === 2 && reply) {
      log('[overmind-testcase] T3 返回等待输入状态（退出码 2），尝试解析已生成的测试用例...');
    }

    const errorText = pickNonEmptyString(
      typeof parsedT3?.error === 'string' ? parsedT3.error : '',
      parsedT3?.error && typeof parsedT3.error === 'object' ? parsedT3.error.message : '',
      res?.stderr
    );
    const effectiveExitCode = res?.exitCode === 2 && reply ? 0 : res?.exitCode ?? 1;
    if (effectiveExitCode !== 0) {
      throw new Error(
        `T3 Code 生成测试用例失败 (exitCode=${effectiveExitCode})${errorText ? `: ${stripAnsi(errorText).slice(0, 800)}` : ''}`
      );
    }

    rawOutput = reply || (parsedT3 ? '' : res?.stdout || '');
  } else if (provider === 'claude') {
    const res = await deps.execCmd('claude', ['-p', '--output-format', 'text'], {
      cwd: effectiveCwd,
      env: baseEnv,
      input: prompt,
      timeoutMs: 300_000,
    });
    rawOutput = res.stdout;
  } else if (provider === 'codex') {
    const res = await deps.execCmd(
      'codex',
      ['exec', '--sandbox', 'read-only', '--ephemeral', '-'],
      {
        cwd: effectiveCwd,
        env: baseEnv,
        input: prompt,
        timeoutMs: 300_000,
      }
    );
    rawOutput = res.stdout;
  } else if (provider === 'custom') {
    if (!opts.aiCmd) {
      throw new InvalidInputError('--ai custom 必须同时传入 --ai-cmd <cmd>');
    }
    const fsImpl = deps.fs || fs;
    const promptFile = path.join(
      os.tmpdir(),
      `overmind-testcase-prompt-${process.pid}-${Date.now()}.txt`
    );
    fsImpl.writeFileSync(promptFile, prompt, 'utf8');
    try {
      const res = await deps.execShell(opts.aiCmd, {
        cwd: effectiveCwd,
        env: {
          ...baseEnv,
          OVERMIND_TESTCASE_ISSUE_KEY: refKey,
          OVERMIND_TESTCASE_CWD: effectiveCwd,
          OVERMIND_TESTCASE_PROMPT_FILE: promptFile,
          OVERMIND_TESTCASE_PHASE: opts.testPhase,
        },
        input: prompt,
        timeoutMs: 300_000,
      });
      rawOutput = res.stdout;
    } finally {
      try {
        fsImpl.unlinkSync(promptFile);
      } catch {
        // ignore cleanup error
      }
    }
  }

  const parsed = extractJsonPayloadFromText(rawOutput, `AI (${provider}) 输出`);
  const { cases } = unwrapCasesPayload(parsed, `AI (${provider}) 输出`);
  if (!Array.isArray(cases) || cases.length === 0) {
    throw new Error(`AI (${provider}) 未生成任何有效测试用例`);
  }
  return {
    provider,
    rawCases: cases,
    ...(aiThreadLink ? { aiThreadLink } : {}),
    ...(aiThreadId ? { aiThreadId } : {}),
  };
}

async function resolveCasesInput({ opts, refKey, taskInfo, workDir, deps, log }) {
  const source = resolveEffectiveSource(opts);
  let meta = {};
  let rawCases = [];
  let aiProvider;
  let aiThreadLink;
  let aiThreadId;

  if (source === 'single') {
    rawCases = [
      {
        title: opts.caseTitle,
        priority: opts.casePriority || undefined,
        isSmoke: opts.caseIsSmoke,
        labels: opts.caseLabels || undefined,
        precondition: opts.casePrecondition,
        steps: opts.caseSteps,
        expected: opts.caseExpected,
      },
    ];
  } else if (source === 'json') {
    const parsed = extractJsonPayloadFromText(opts.casesJson, '--cases-json');
    const unwrapped = unwrapCasesPayload(parsed, '--cases-json');
    rawCases = unwrapped.cases;
    meta = unwrapped.meta;
  } else if (source === 'file' || source === 'parent') {
    if (!opts.casesFile) {
      throw new InvalidInputError(
        source === 'parent'
          ? '上游节点没有可读取的输出文件（parent.outputFile 为空）'
          : '使用 --source file 时必须传入 --cases-file <path>'
      );
    }
    const content = await deps.readFile(opts.casesFile);
    const label = source === 'parent' ? '上游节点输出' : `文件 ${opts.casesFile}`;
    const parsed = extractJsonPayloadFromText(content, label);
    const unwrapped = unwrapCasesPayload(parsed, label);
    rawCases = unwrapped.cases;
    meta = unwrapped.meta;
  } else if (source === 'ai') {
    const generated = await generateCasesWithAi({
      opts,
      refKey,
      taskInfo,
      workDir,
      deps,
      log,
    });
    rawCases = generated.rawCases;
    aiProvider = generated.provider;
    aiThreadLink = generated.aiThreadLink;
    aiThreadId = generated.aiThreadId;
  }

  if (!Array.isArray(rawCases) || rawCases.length === 0) {
    throw new InvalidInputError('用例列表为空，至少需要提供 1 条测试用例');
  }

  const effectivePhase = opts.testPhase || meta.testPhase || 'smoke';
  const normalizedCases = rawCases.map((item, idx) =>
    normalizeTestCase(item, idx, effectivePhase)
  );

  // Guard against duplicate titles in the same batch
  const seenTitles = new Set();
  for (const c of normalizedCases) {
    const normTitle = normalizeTitleForMatch(c.title);
    if (seenTitles.has(normTitle)) {
      throw new InvalidInputError(`输入用例中存在重复标题：「${c.title}」，请确保每条用例标题唯一`);
    }
    seenTitles.add(normTitle);
  }

  return {
    source,
    aiProvider,
    aiThreadLink,
    aiThreadId,
    cases: normalizedCases,
    meta,
  };
}

export async function runCreateTestcases(opts, deps) {
  const log = deps.log || (() => {});
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const workDir = opts.cwd || process.cwd();
  const warnings = [];

  // 0. Check mws auth
  let authInfo = { ok: true, ownerEmail: '', username: '', expireAt: 0 };
  if (!opts.skipAuthCheck) {
    log('[overmind-testcase] 检查 mws 登录态...');
    authInfo = await checkMwsAuth(deps);
    log(
      `[overmind-testcase] mws 登录有效${authInfo.ownerEmail ? ` (${authInfo.ownerEmail})` : ''}`
    );
  }

  // 0.5 Peek file/json meta if refKey was not passed on CLI
  let fileMetaRefKey = '';
  let fileMeta = {};
  const preliminarySource = resolveEffectiveSource(opts);
  if (!opts.refKey && (preliminarySource === 'file' || preliminarySource === 'parent') && opts.casesFile) {
    try {
      const content = await deps.readFile(opts.casesFile);
      const parsed = extractJsonPayloadFromText(content, opts.casesFile);
      const unwrapped = unwrapCasesPayload(parsed, opts.casesFile);
      fileMeta = unwrapped.meta;
      fileMetaRefKey = unwrapped.meta.refKey || '';
    } catch {
      // let full parser report proper error later
    }
  } else if (!opts.refKey && preliminarySource === 'json' && opts.casesJson) {
    try {
      const parsed = extractJsonPayloadFromText(opts.casesJson, '--cases-json');
      const unwrapped = unwrapCasesPayload(parsed, '--cases-json');
      fileMeta = unwrapped.meta;
      fileMetaRefKey = unwrapped.meta.refKey || '';
    } catch {
      // ignore
    }
  }

  // 1. Resolve refKey
  let refKey = opts.refKey || fileMetaRefKey;
  if (!refKey && deps.execGit) {
    try {
      const branch = (await deps.execGit(['rev-parse', '--abbrev-ref', 'HEAD'], workDir)).trim();
      const inferred = extractIssueKey(branch);
      if (inferred) {
        refKey = inferred;
        log(`[overmind-testcase] 从当前 Git 分支 "${branch}" 提取到单号: ${refKey}`);
      }
    } catch {
      // ignore if not a git repo
    }
  }

  if (!refKey) {
    throw new InvalidInputError(
      '缺少 Overmind 任务单号（--issue），且无法从当前 Git 分支或输入数据中自动推断。请传入如 --issue OMMUSIC-4037990 或完整链接。'
    );
  }
  if (!isValidIssueKey(refKey)) {
    throw new InvalidInputError(
      `Overmind 单号格式无效："${refKey}"。期望格式如 OMMUSIC-4037990（^[A-Z]+-\\d+$）。`
    );
  }

  // 2. Fetch task detail from Overmind
  log(`[overmind-testcase] 读取 Overmind 任务详情: ${refKey}...`);
  const detailResp = assertMwsSuccess(
    await deps.callMws(
      'overmind',
      'issue-get-issue-detail',
      { json: { issueKey: refKey } },
      'overmind-testcase fetch task detail'
    ),
    `overmind issue-get-issue-detail (${refKey})`
  );
  const taskInfo = parseIssueDetailFields(detailResp);
  const productId = opts.productId || taskInfo.productId || DEFAULT_PRODUCT_ID;
  const taskUrl = taskInfo.link || buildOvermindIssueUrl(refKey, productId);

  // 3. Resolve & normalize test cases (AI / single / json / file / parent)
  const resolvedInput = await resolveCasesInput({
    opts,
    refKey,
    taskInfo,
    workDir,
    deps,
    log,
  });
  const cases = resolvedInput.cases;
  const meta = { ...fileMeta, ...resolvedInput.meta };

  const testPhase = opts.testPhase || meta.testPhase || 'smoke';
  const owner = opts.owner || meta.owner || authInfo.ownerEmail || '';
  const targetStatus = opts.targetStatus || meta.targetStatus || '';
  const desiredPlanTitle =
    opts.planTitle || meta.planTitle || buildDefaultPlanTitle(taskInfo.title, refKey, testPhase);
  const effectivePlanType =
    opts.planType || (opts.testcaseSetId ? 'issue' : 'system');

  // 4. Step 1: Query existing test plan
  let planId = opts.planId || meta.planId;
  let planTitle = desiredPlanTitle;
  let planCreated = false;
  let existingPlan = null;

  if (!planId) {
    log(`[overmind-testcase] Step 1/7 查询任务 ${refKey} 已有测试计划...`);
    const planGetResp = assertMwsSuccess(
      await deps.callMws(
        'overmind',
        'testcase-plan-get',
        { params: { refKey } },
        'overmind-testcase get test plan'
      ),
      `overmind testcase-plan-get (${refKey})`
    );
    if (planGetResp.result && planGetResp.result.id) {
      existingPlan = planGetResp.result;
      planId = existingPlan.id;
      planTitle = existingPlan.title || desiredPlanTitle;
      log(`[overmind-testcase] 复用已有测试计划 #${planId}: ${planTitle}`);
    }
  } else {
    log(`[overmind-testcase] 使用指定测试计划 ID: #${planId}`);
  }

  // Dry-run path: inspect existing cases without mutating Overmind
  if (opts.dryRun) {
    const plannedCases = [];
    for (const c of cases) {
      const existing = await searchExactTestcasesByTitle(c.title, deps);
      const matchedKey = existing.length > 0 ? getRecordKey(existing[0]) : '';
      const willUpdate = Boolean(matchedKey && opts.onExists === 'update');
      plannedCases.push({
        issueKey: willUpdate ? matchedKey : null,
        url: willUpdate ? buildOvermindIssueUrl(matchedKey, productId) : null,
        action: willUpdate ? 'would-update' : 'would-create',
        title: c.title,
        issueType: c.issueType,
        priority: c.priority,
        isSmoke: c.isSmoke,
        labels: c.labels,
        precondition: c.precondition,
        steps: c.steps,
        expected: c.expected,
        targetStatus: targetStatus || null,
      });
    }

    const tcUrl = buildOvermindTestingUrl(refKey, productId);
    const result = {
      ok: true,
      dryRun: true,
      refKey,
      taskTitle: taskInfo.title,
      taskUrl,
      tcUrl,
      planId: planId || null,
      planTitle,
      planCreated: !planId,
      testPhase,
      planType: effectivePlanType,
      owner,
      source: resolvedInput.source,
      ...(resolvedInput.aiProvider ? { aiProvider: resolvedInput.aiProvider } : {}),
      ...(resolvedInput.aiThreadLink ? { aiThreadLink: resolvedInput.aiThreadLink } : {}),
      ...(resolvedInput.aiThreadId ? { aiThreadId: resolvedInput.aiThreadId } : {}),
      targetStatus: targetStatus || null,
      summary: `[预演] ${refKey} 计划处理 ${plannedCases.length} 条用例`,
      createdKeys: [],
      updatedKeys: [],
      allKeys: plannedCases.map((c) => c.issueKey).filter(Boolean),
      createdKeysCsv: '',
      cases: plannedCases,
      statistic: null,
      warnings,
    };
    return { exitCode: EXIT_CODES.OK, result };
  }

  // 5. Step 2: Create test plan if not found
  if (!planId) {
    log(`[overmind-testcase] Step 2/7 创建测试计划「${desiredPlanTitle}」...`);
    const createPayload = {
      refKey,
      issueKey: refKey,
      title: desiredPlanTitle,
      type: effectivePlanType,
      testPhase,
    };
    if (owner) createPayload.owner = owner;
    if (opts.testcaseSetId) createPayload.testcaseSetId = opts.testcaseSetId;
    if (opts.productId) createPayload.productId = opts.productId;

    const createResp = assertMwsSuccess(
      await deps.callMws(
        'overmind',
        'testcase-plan-create',
        { json: createPayload },
        'overmind-testcase create test plan'
      ),
      'overmind testcase-plan-create'
    );

    const newPlanId = Number(createResp.result);
    if (!Number.isInteger(newPlanId) || newPlanId <= 0) {
      throw new Error(
        `overmind testcase-plan-create 未返回有效的整数 planId: ${JSON.stringify(createResp)}`
      );
    }
    planId = newPlanId;
    planTitle = desiredPlanTitle;
    planCreated = true;
    log(`[overmind-testcase] 已创建测试计划 #${planId}`);
  }

  // 6. Step 3, 4, 5, 6: Process each test case
  const caseResults = [];
  const createdKeys = [];
  const updatedKeys = [];
  const sessionProcessedKeys = new Set();
  let hasFieldFailure = false;

  for (let idx = 0; idx < cases.length; idx += 1) {
    const c = cases[idx];
    log(`[overmind-testcase] (${idx + 1}/${cases.length}) 处理用例: ${c.title}`);

    // Pre-search existing TESTCASE_EXE by title
    const beforeMatches = await searchExactTestcasesByTitle(c.title, deps);
    const beforeKeys = new Set(beforeMatches.map(getRecordKey));
    const reusable = beforeMatches.find((r) => !sessionProcessedKeys.has(getRecordKey(r)));

    let caseKey = '';
    let action = 'created';

    if (reusable && opts.onExists === 'update') {
      caseKey = getRecordKey(reusable);
      action = 'updated';
      log(`[overmind-testcase] 命中已有用例 ${caseKey}（幂等跳过重复创建，将补写字段）`);
    } else {
      // Step 3: Add testcase to plan
      log(`[overmind-testcase] Step 3/7 添加 TESTCASE_EXE 到测试计划 #${planId}...`);
      const dto = {
        title: c.title,
        issueType: ISSUE_TYPE_EXE,
        priority: c.priority,
        label: c.labels,
      };
      const addResp = assertMwsSuccess(
        await deps.callMws(
          'overmind',
          'testcase-plan-testcases',
          {
            json: {
              planId,
              issueDTOList: [dto],
            },
          },
          'overmind-testcase add testcase to plan'
        ),
        `overmind testcase-plan-testcases (${c.title})`
      );
      if (addResp.result === false) {
        throw new Error(`添加用例「${c.title}」返回 result=false`);
      }

      // Step 4: Locate newly created testcase key via diff
      log(`[overmind-testcase] Step 4/7 按标题差集定位新建用例 Key...`);
      const delays = [0, 350, 900];
      for (let attempt = 0; attempt < delays.length; attempt += 1) {
        if (delays[attempt] > 0) {
          await sleep(delays[attempt]);
        }
        const afterMatches = await searchExactTestcasesByTitle(c.title, deps);
        const fresh = afterMatches.find((r) => {
          const k = getRecordKey(r);
          return k && !beforeKeys.has(k) && !sessionProcessedKeys.has(k);
        });
        if (fresh) {
          caseKey = getRecordKey(fresh);
          break;
        }
      }

      if (!caseKey) {
        throw new Error(
          `用例「${c.title}」已添加到测试计划 #${planId}，但通过 issue-searchbytitle 差集未能定位新建的 TESTCASE_EXE Key。请确保标题包含独特关键词。`
        );
      }
      log(`[overmind-testcase] 定位到新建用例: ${caseKey}`);
    }

    sessionProcessedKeys.add(caseKey);
    if (action === 'created') createdKeys.push(caseKey);
    else updatedKeys.push(caseKey);

    // Step 5: Write testcase body fields
    log(`[overmind-testcase] Step 5/7 写入 ${caseKey} 用例正文（前置条件/执行步骤/预期结果/是否冒烟）...`);
    const updateResp = assertMwsSuccess(
      await deps.callMws(
        'overmind',
        'issue-update',
        {
          json: {
            issueKey: caseKey,
            fields: {
              '前置条件': c.precondition,
              '执行步骤': c.steps,
              '预期结果': c.expected,
              '是否冒烟': c.smokeLabel,
            },
          },
        },
        'overmind-testcase update testcase body'
      ),
      `overmind issue-update (${caseKey})`
    );
    const failedFields = Array.isArray(updateResp?.result?.failedFields)
      ? updateResp.result.failedFields
      : [];
    if (failedFields.length > 0) {
      hasFieldFailure = true;
      warnings.push(`${caseKey} 字段写入失败: ${failedFields.join(', ')}`);
      log(`[overmind-testcase] ⚠️ ${caseKey} 存在写入失败字段: ${failedFields.join(', ')}`);
    }

    // Step 6: Optional status transition (idempotent)
    let statusBefore = '';
    let statusAfter = '';
    let statusUpdated = false;

    if (targetStatus) {
      const statusesResp = assertMwsSuccess(
        await deps.callMws(
          'overmind',
          'issue-get-issue-statuses',
          { json: { issueKey: caseKey } },
          'overmind-testcase check testcase status'
        ),
        `overmind issue-get-issue-statuses (${caseKey})`
      );
      statusBefore = String(statusesResp?.result?.currentStatus || '').trim();
      if (statusBefore === targetStatus) {
        statusAfter = statusBefore;
        log(`[overmind-testcase] Step 6/7 ${caseKey} 当前状态已是「${targetStatus}」，跳过流转`);
      } else {
        log(`[overmind-testcase] Step 6/7 流转 ${caseKey} 状态: ${statusBefore || '未执行'} -> ${targetStatus}`);
        const statusUpdateResp = assertMwsSuccess(
          await deps.callMws(
            'overmind',
            'issue-update-status',
            { json: { issueKey: caseKey, statusName: targetStatus } },
            'overmind-testcase update testcase status'
          ),
          `overmind issue-update-status (${caseKey})`
        );
        statusAfter = String(statusUpdateResp?.result?.newStatus || targetStatus).trim();
        statusUpdated = true;
      }
    }

    // Step 7 (per case): Read-back verification
    let verified = false;
    const verifyWarnings = [];
    if (opts.verify) {
      log(`[overmind-testcase] Step 7/7 回读校验 ${caseKey}...`);
      const readbackDetail = parseIssueDetailFields(
        assertMwsSuccess(
          await deps.callMws(
            'overmind',
            'issue-get-issue-detail',
            { json: { issueKey: caseKey } },
            'overmind-testcase verify testcase detail'
          ),
          `overmind issue-get-issue-detail (${caseKey})`
        )
      );
      if (readbackDetail.fields['前置条件']?.trim() !== c.precondition.trim()) {
        verifyWarnings.push('前置条件回读不一致');
      }
      if (readbackDetail.fields['执行步骤']?.trim() !== c.steps.trim()) {
        verifyWarnings.push('执行步骤回读不一致');
      }
      if (readbackDetail.fields['预期结果']?.trim() !== c.expected.trim()) {
        verifyWarnings.push('预期结果回读不一致');
      }
      if (readbackDetail.fields['是否冒烟']?.trim() !== c.smokeLabel) {
        verifyWarnings.push(
          `是否冒烟回读不一致（期望 "${c.smokeLabel}"，实际 "${readbackDetail.fields['是否冒烟'] || ''}"）`
        );
      }

      const readbackStatusResp = assertMwsSuccess(
        await deps.callMws(
          'overmind',
          'issue-get-issue-statuses',
          { json: { issueKey: caseKey } },
          'overmind-testcase verify testcase status'
        ),
        `overmind issue-get-issue-statuses (${caseKey})`
      );
      const currentStatus = String(readbackStatusResp?.result?.currentStatus || '').trim();
      if (!statusAfter) statusAfter = currentStatus;
      if (targetStatus && currentStatus !== targetStatus) {
        verifyWarnings.push(
          `状态回读不一致（期望 "${targetStatus}"，实际 "${currentStatus}"）`
        );
      }
      verified = verifyWarnings.length === 0 && failedFields.length === 0;
      for (const w of verifyWarnings) {
        warnings.push(`${caseKey}: ${w}`);
      }
    }

    const caseUrl =
      updateResp?.result?.issueUrl || buildOvermindIssueUrl(caseKey, productId);

    caseResults.push({
      issueKey: caseKey,
      url: caseUrl,
      action,
      title: c.title,
      issueType: ISSUE_TYPE_EXE,
      priority: c.priority,
      isSmoke: c.isSmoke,
      labels: c.labels,
      precondition: c.precondition,
      steps: c.steps,
      expected: c.expected,
      failedFields,
      statusBefore: statusBefore || null,
      statusAfter: statusAfter || null,
      statusUpdated,
      verified,
      verifyWarnings,
    });
  }

  // Step 7 (requirement-level): Fetch testmodel-tc-statistic
  let statistic = null;
  let tcUrl = buildOvermindTestingUrl(refKey, productId);
  try {
    const statResp = assertMwsSuccess(
      await deps.callMws(
        'overmind',
        'testmodel-tc-statistic',
        { params: { issueKey: refKey } },
        'overmind-testcase fetch tc statistic'
      ),
      `overmind testmodel-tc-statistic (${refKey})`
    );
    if (statResp?.result) {
      statistic = {
        tcUrl: statResp.result.tcUrl || tcUrl,
        smokeResult: statResp.result.smokeResult || null,
        checkResult: statResp.result.checkResult || null,
      };
      if (statResp.result.tcUrl) {
        tcUrl = statResp.result.tcUrl;
      }
    }
  } catch (err) {
    warnings.push(`获取需求用例统计失败: ${err.message}`);
  }

  const allKeys = [...createdKeys, ...updatedKeys];
  const summaryParts = [];
  if (createdKeys.length > 0) summaryParts.push(`新建 ${createdKeys.length}`);
  if (updatedKeys.length > 0) summaryParts.push(`更新 ${updatedKeys.length}`);
  const summary = `${refKey} 测试用例（${summaryParts.join(' / ') || '0'}）`;

  log(`[overmind-testcase] 完成: ${summary} -> ${tcUrl}`);

  const result = {
    ok: !hasFieldFailure,
    dryRun: false,
    refKey,
    taskTitle: taskInfo.title,
    taskUrl,
    tcUrl,
    planId,
    planTitle,
    planCreated,
    testPhase,
    planType: effectivePlanType,
    owner,
    source: resolvedInput.source,
    ...(resolvedInput.aiProvider ? { aiProvider: resolvedInput.aiProvider } : {}),
    ...(resolvedInput.aiThreadLink ? { aiThreadLink: resolvedInput.aiThreadLink } : {}),
    ...(resolvedInput.aiThreadId ? { aiThreadId: resolvedInput.aiThreadId } : {}),
    targetStatus: targetStatus || null,
    summary,
    createdKeys,
    updatedKeys,
    allKeys,
    createdKeysCsv: allKeys.join(','),
    cases: caseResults,
    statistic,
    warnings,
  };

  return {
    exitCode: hasFieldFailure ? EXIT_CODES.PARTIAL_FAILURE : EXIT_CODES.OK,
    result,
  };
}

export function formatTextSummary(result) {
  const lines = [
    `${result.summary}${result.dryRun ? ' [DRY-RUN]' : ''}`,
    `任务: ${result.refKey}${result.taskTitle ? ` ${result.taskTitle}` : ''}`,
    `测试页: ${result.tcUrl}`,
    `测试计划: ${result.planId ? `#${result.planId}` : '(待创建)'} ${result.planTitle} (${result.testPhase})`,
    '',
    '用例清单:',
  ];
  for (const c of result.cases || []) {
    const statusTag = c.statusAfter ? ` [${c.statusAfter}]` : '';
    const verifyTag = result.dryRun ? '' : c.verified ? ' ✓' : '';
    lines.push(
      `- [${c.action}] ${c.issueKey || '(new)'} (${c.priority}${c.isSmoke ? '/冒烟' : ''})${statusTag}${verifyTag} ${c.title}${c.url ? ` ${c.url}` : ''}`
    );
  }
  if (result.statistic?.smokeResult) {
    const s = result.statistic.smokeResult;
    lines.push(
      '',
      `需求汇总 (smoke): 总数=${s.casesCount ?? 0}, 通过=${s.testPassCount ?? 0}, 失败=${s.failedCount ?? 0}, 未执行=${s.undoneCount ?? 0}`
    );
  }
  if (result.warnings?.length) {
    lines.push('', '告警:', ...result.warnings.map((w) => `- ${w}`));
  }
  return lines.join('\n');
}

export function formatMarkdownSummary(result) {
  const lines = [
    `### ${result.summary}${result.dryRun ? ' (预演)' : ''}`,
    '',
    `- **关联任务**: [${result.refKey}](${result.taskUrl}) ${result.taskTitle || ''}`,
    `- **测试计划**: ${result.planId ? `#${result.planId}` : '待创建'} ${result.planTitle}（阶段：\`${result.testPhase}\`）`,
    `- **测试汇总页**: ${result.tcUrl}`,
    '',
    '| 操作 | 用例 Key | 优先级 | 冒烟 | 状态 | 标题 |',
    '| :--- | :--- | :--- | :--- | :--- | :--- |',
  ];
  for (const c of result.cases || []) {
    const keyCell = c.issueKey && c.url ? `[${c.issueKey}](${c.url})` : (c.issueKey || '待创建');
    lines.push(
      `| ${c.action} | ${keyCell} | ${c.priority} | ${c.isSmoke ? '是' : '否'} | ${c.statusAfter || '-'} | ${c.title.replace(/\|/g, '\\|')} |`
    );
  }
  if (result.statistic?.smokeResult) {
    const s = result.statistic.smokeResult;
    lines.push(
      '',
      `> 需求级冒烟统计：总数 **${s.casesCount ?? 0}**，通过 **${s.testPassCount ?? 0}**，失败 **${s.failedCount ?? 0}**，未执行 **${s.undoneCount ?? 0}**`
    );
  }
  if (result.warnings?.length) {
    lines.push('', '#### 告警', ...result.warnings.map((w) => `- ${w}`));
  }
  return lines.join('\n');
}
