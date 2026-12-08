import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const EXIT_CODES = {
  OK: 0,
  ERROR: 1,
  INVALID_INPUT: 2,
  AUTH_REQUIRED: 3,
  DUPLICATE_FOUND: 4,
  PARTIAL_FAILURE: 5,
};

export const VALID_SOURCES = new Set(['auto', 'manual', 'ai', 'json', 'file', 'parent']);
export const VALID_TYPES = new Set(['auto', 'TASK', 'SUB_TASK']);
export const VALID_PRIORITIES = new Set(['PS', 'P0', 'P1', 'P2', 'P3']);
export const VALID_CATEGORIES = new Set([
  '功能类型',
  '算法类型',
  '数据类型',
  '设计类型',
  'BI类型',
  '技术类型',
]);
export const VALID_ON_EXISTS = new Set(['fail', 'reuse', 'create']);
export const VALID_AI_PROVIDERS = new Set(['t3', 'auto', 'claude', 'codex', 'custom']);
export const VALID_FORMATS = new Set(['json', 'text', 'markdown']);

export const DEFAULT_PRODUCT_NAME = '网易云音乐';
export const DEFAULT_PRODUCT_ID = 1;
export const DEFAULT_PRIORITY = 'P2';
export const DEFAULT_REQUIREMENT_CATEGORY = '技术类型';
export const DEFAULT_REQUIREMENT_TYPE = '【研发】技术需求';
export const DEFAULT_ESTIMATE_HOURS = 2;
export const MAX_ESTIMATE_HOURS = 16;
export const OVERMIND_BASE_URL = 'https://music-overmind.hz.netease.com';

const ISSUE_KEY_EXACT_RE = /^[A-Z][A-Z0-9]*-\d+$/;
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

export class DuplicateIssueError extends Error {
  constructor(message, matches = []) {
    super(message);
    this.name = 'DuplicateIssueError';
    this.exitCode = EXIT_CODES.DUPLICATE_FOUND;
    this.matches = matches;
  }
}

export function stripAnsi(text) {
  return String(text || '').replace(/\u001b\[[0-9;]*m/g, '');
}

export function pickNonEmptyString(...values) {
  for (const val of values) {
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return '';
}

export function extractIssueKey(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';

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
  const pid =
    Number.isInteger(Number(productId)) && Number(productId) > 0
      ? Number(productId)
      : DEFAULT_PRODUCT_ID;
  return `${OVERMIND_BASE_URL}/${pid}/requirement/issues/${issueKey}`;
}

export function normalizeTitleForCompare(title) {
  return String(title || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export function applyTitlePrefix(title, prefix) {
  const cleanTitle = String(title || '').trim();
  const cleanPrefix = String(prefix || '').trim();
  if (!cleanTitle) return '';
  if (!cleanPrefix) return cleanTitle;
  if (cleanTitle.startsWith(cleanPrefix)) {
    return cleanTitle;
  }
  return `${cleanPrefix}${cleanTitle}`;
}

export function stripTitlePrefix(title, prefix) {
  const cleanTitle = String(title || '').trim();
  const cleanPrefix = String(prefix || '').trim();
  if (!cleanPrefix || !cleanTitle.startsWith(cleanPrefix)) {
    return cleanTitle;
  }
  return cleanTitle.slice(cleanPrefix.length).trim();
}

export function composeStructuredDescription({
  description = '',
  symptom = '',
  rootCause = '',
  fixScope = '',
  acceptance = '',
}) {
  const direct = String(description || '').trim();
  if (direct) return direct;

  const sections = [];
  if (String(symptom || '').trim()) {
    sections.push(`【问题现象】\n${String(symptom).trim()}`);
  }
  if (String(rootCause || '').trim()) {
    sections.push(`【根因】\n${String(rootCause).trim()}`);
  }
  if (String(fixScope || '').trim()) {
    sections.push(`【修复范围】\n${String(fixScope).trim()}`);
  }
  if (String(acceptance || '').trim()) {
    sections.push(`【验收标准】\n${String(acceptance).trim()}`);
  }
  return sections.join('\n\n');
}

export function normalizeIssueType(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  const upper = value.toUpperCase();
  if (upper === 'AUTO') return 'auto';
  if (upper === 'TASK' || value === '任务') return 'TASK';
  if (upper === 'SUB_TASK' || upper === 'SUBTASK' || value === '子任务') return 'SUB_TASK';
  return upper;
}

export function normalizePriority(raw, fallback = DEFAULT_PRIORITY) {
  const value = String(raw || '').trim().toUpperCase();
  if (!value) return fallback;
  if (!VALID_PRIORITIES.has(value)) {
    throw new InvalidInputError(
      `Invalid priority "${raw}". Expected one of: ${Array.from(VALID_PRIORITIES).join(', ')}`
    );
  }
  return value;
}

export function parseEstimateHours(raw, fallback = DEFAULT_ESTIMATE_HOURS) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback;
  }
  const str = String(raw).trim().replace(/h$/i, '');
  const num = Number(str);
  if (!Number.isFinite(num) || num <= 0 || num > MAX_ESTIMATE_HOURS) {
    throw new InvalidInputError(
      `Invalid estimate hours "${raw}". Must be a number > 0 and <= ${MAX_ESTIMATE_HOURS} (hours).`
    );
  }
  return num;
}

export function parseCsvList(raw) {
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item || '').trim()).filter(Boolean);
  }
  return String(raw || '')
    .split(/[,\n，]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function normalizeCorpEmail(raw, defaultDomain = 'corp.netease.com') {
  const value = String(raw || '').trim();
  if (!value) return '';
  if (value.includes('@')) return value;
  if (/^[a-zA-Z0-9._-]+$/.test(value)) {
    return `${value}@${defaultDomain}`;
  }
  return value;
}

export function formatHelp() {
  return `Usage: overmind-task [create] [options]

通过 mws 在 Overmind 创建 TASK 或 SUB_TASK 任务：
- 自动区分 issue-create-task（TASK，可关联 STORY）与 issue-create-subtask（SUB_TASK，挂在父 TASK 下）
- 自动规避已知接口坑（SUB_TASK 不传 productName、预估工时序列化为字符串、不误用 issue-create-generic）
- 默认先 dry-run 预演并执行 mws 本地 schema 校验，传 --yes 才真正提交创建
- 内置建前查重（issue-search-issue-by-title / 子任务列表）与建后回读校验（issue-getbykey + issue-list-children）
- 支持手动填写、AI 辅助起草（默认 T3 Code）、JSON / 文件 / 上游节点输出导入

核心选项:
  --source <mode>                 输入来源：auto（默认）| manual | ai | json | file | parent
  --type <type>                   单据类型：auto（默认）| TASK | SUB_TASK
  --title <title>                 任务标题
  --title-prefix <prefix>         标题前缀（如 【基础社区-大前端-前端发布】，已含前缀时自动去重）
  --desc, --description <text>    任务描述（纯文本，建议四段：【问题现象】【根因】【修复范围】【验收标准】）
  --desc-file <path>              从文件读取任务描述
  --symptom <text>                四段式描述快捷字段：【问题现象】
  --root-cause <text>             四段式描述快捷字段：【根因】
  --fix-scope <text>              四段式描述快捷字段：【修复范围】
  --acceptance <text>             四段式描述快捷字段：【验收标准】

父单关联（三选一）:
  --parent <key|url>              父单号或链接（配合 --type auto 自动按父单类型选择 TASK/SUB_TASK）
  --story <key|url>               关联的 STORY 单号或链接（仅 TASK 使用）
  --parent-task, --task-id <key>  父 TASK 单号或链接（强制 SUB_TASK 时必填）

字段配置:
  --product, --product-name <n>   产品空间名（仅 TASK，默认：网易云音乐）
  --priority <level>              优先级：PS | P0 | P1 | P2（默认）| P3
  --estimate <hours>              预估工时（小时，>0 且 <=16，默认：2）
  --category <name>               需求分类：技术类型（默认）| 功能类型 | 算法类型 | 数据类型 | 设计类型 | BI类型
  --req-type <name>               需求类型（默认：【研发】技术需求）
  --team <name>                   关联团队（如 基础社区-大前端）
  --assignee <email>              经办人邮箱（留空默认取 mws 当前登录用户邮箱）
  --reporter <email>              报告人邮箱（留空默认取 mws 当前登录用户邮箱）
  --verifier <email>              验证人邮箱（留空默认取经办人或当前登录用户邮箱）
  --ai-pipeline-ids <csv>         可选绑定 AI Pipeline ID，逗号分隔

JSON / 文件 / 上游输出模式（--source json | file | parent）:
  --task-json <json>              JSON 对象字符串（包含 title/description 等字段）
  --task-file, --input-json <p>   JSON 文件路径或上游输出文件（自动提取 \`\`\`json 代码块）

AI 辅助起草模式（--source ai）:
  --ai <provider>                 AI 提供方：t3（默认，T3 Code）| auto | claude | codex | custom
  --ai-cmd <cmd>                  --ai custom 时执行的自定义命令（注入 OVERMIND_TASK_* 环境变量）
  --ai-prompt <text>              给 AI 的需求背景 / 问题描述 / 范围说明
  --cwd <dir>                     本地 Git 目录（用于 AI 采集分支/变更上下文）
  --no-git-diff                   AI 起草时不读取本地 Git 变更

查重、预演与建后核验:
  --yes, -y                       确认真实提交创建（CLI 默认仅 dry-run，传 --yes 才写入 Overmind）
  --dry-run                       仅校验 payload 并预演，不写入 Overmind（覆盖 --yes）
  --on-exists <mode>              查重命中同名同类型任务时：fail（默认防重）| reuse（幂等复用）| create（强制新建）
  --skip-dedup                    跳过建前标题查重
  --status, --target-status <s>   创建后流转目标状态（如「进行中」；传 keep 或留空表示不流转）
  --no-verify                     跳过建后回读校验（issue-getbykey / issue-list-children）
  --skip-mws-dry-run              跳过提交前 mws --dry-run 本地校验
  --skip-auth-check               跳过 mws auth status 前置登录检查
  --format <json|text|markdown>   输出格式（默认 json）
  -h, --help                      显示帮助信息
`;
}

export function parseArgs(argv) {
  const opts = {
    subcommand: 'create',
    help: false,
    source: 'auto',
    type: 'auto',
    title: '',
    titlePrefix: process.env.OVERMIND_TASK_TITLE_PREFIX || '',
    description: '',
    descFile: '',
    symptom: '',
    rootCause: '',
    fixScope: '',
    acceptance: '',
    parent: '',
    story: '',
    parentTask: '',
    productName: DEFAULT_PRODUCT_NAME,
    priority: '',
    estimate: '',
    requirementCategory: '',
    requirementType: '',
    team: process.env.OVERMIND_TASK_TEAM || '',
    assignee: '',
    reporter: '',
    verifier: '',
    aiPipelineIds: [],
    taskJson: '',
    taskFile: '',
    ai: 't3',
    aiCmd: '',
    aiPrompt: '',
    cwd: '',
    noGitDiff: false,
    yes: false,
    dryRun: false,
    dryRunExplicit: false,
    onExists: 'fail',
    skipDedup: false,
    targetStatus: '',
    verify: true,
    skipMwsDryRun: false,
    skipAuthCheck: false,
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
    switch (arg) {
      case '-h':
      case '--help':
        opts.help = true;
        return opts;
      case '--source':
        opts.source = readValue(arg, i).trim().toLowerCase();
        i += 1;
        break;
      case '--type':
      case '--issue-type':
        opts.type = normalizeIssueType(readValue(arg, i));
        i += 1;
        break;
      case '--title':
        opts.title = readValue(arg, i);
        i += 1;
        break;
      case '--title-prefix':
        opts.titlePrefix = readValue(arg, i);
        i += 1;
        break;
      case '--no-title-prefix':
        opts.titlePrefix = '';
        break;
      case '--desc':
      case '--description':
        opts.description = readValue(arg, i);
        i += 1;
        break;
      case '--desc-file':
        opts.descFile = readValue(arg, i);
        i += 1;
        break;
      case '--symptom':
        opts.symptom = readValue(arg, i);
        i += 1;
        break;
      case '--root-cause':
        opts.rootCause = readValue(arg, i);
        i += 1;
        break;
      case '--fix-scope':
        opts.fixScope = readValue(arg, i);
        i += 1;
        break;
      case '--acceptance':
        opts.acceptance = readValue(arg, i);
        i += 1;
        break;
      case '--parent':
      case '--parent-key':
        opts.parent = readValue(arg, i);
        i += 1;
        break;
      case '--story':
      case '--story-id':
        opts.story = readValue(arg, i);
        i += 1;
        break;
      case '--parent-task':
      case '--task-id':
        opts.parentTask = readValue(arg, i);
        i += 1;
        break;
      case '--product':
      case '--product-name':
        opts.productName = readValue(arg, i).trim();
        i += 1;
        break;
      case '--priority':
        opts.priority = readValue(arg, i).trim().toUpperCase();
        i += 1;
        break;
      case '--estimate':
      case '--estimate-hours':
        opts.estimate = readValue(arg, i).trim();
        i += 1;
        break;
      case '--category':
      case '--req-category':
        opts.requirementCategory = readValue(arg, i).trim();
        i += 1;
        break;
      case '--req-type':
      case '--requirement-type':
        opts.requirementType = readValue(arg, i).trim();
        i += 1;
        break;
      case '--team':
        opts.team = readValue(arg, i).trim();
        i += 1;
        break;
      case '--assignee':
        opts.assignee = readValue(arg, i).trim();
        i += 1;
        break;
      case '--reporter':
        opts.reporter = readValue(arg, i).trim();
        i += 1;
        break;
      case '--verifier':
        opts.verifier = readValue(arg, i).trim();
        i += 1;
        break;
      case '--ai-pipeline-ids':
        opts.aiPipelineIds = parseCsvList(readValue(arg, i));
        i += 1;
        break;
      case '--task-json':
        opts.taskJson = readValue(arg, i);
        i += 1;
        break;
      case '--task-file':
      case '--input-json':
        opts.taskFile = readValue(arg, i);
        i += 1;
        break;
      case '--ai':
        opts.ai = readValue(arg, i).trim().toLowerCase();
        i += 1;
        break;
      case '--ai-cmd':
        opts.aiCmd = readValue(arg, i);
        i += 1;
        break;
      case '--ai-prompt':
        opts.aiPrompt = readValue(arg, i);
        i += 1;
        break;
      case '--cwd':
        opts.cwd = readValue(arg, i);
        i += 1;
        break;
      case '--no-git-diff':
        opts.noGitDiff = true;
        break;
      case '--yes':
      case '-y':
        opts.yes = true;
        break;
      case '--dry-run':
        opts.dryRun = true;
        opts.dryRunExplicit = true;
        break;
      case '--on-exists':
        opts.onExists = readValue(arg, i).trim().toLowerCase();
        i += 1;
        break;
      case '--skip-dedup':
        opts.skipDedup = true;
        break;
      case '--status':
      case '--target-status':
        opts.targetStatus = readValue(arg, i).trim();
        i += 1;
        break;
      case '--no-verify':
        opts.verify = false;
        break;
      case '--verify':
        opts.verify = true;
        break;
      case '--skip-mws-dry-run':
        opts.skipMwsDryRun = true;
        break;
      case '--skip-auth-check':
        opts.skipAuthCheck = true;
        break;
      case '--format':
        opts.format = readValue(arg, i).trim().toLowerCase();
        i += 1;
        break;
      default:
        throw new InvalidInputError(`Unknown option: ${arg}`);
    }
  }

  if (!VALID_SOURCES.has(opts.source)) {
    throw new InvalidInputError(
      `Invalid --source "${opts.source}". Expected one of: ${Array.from(VALID_SOURCES).join(', ')}`
    );
  }
  if (!VALID_TYPES.has(opts.type)) {
    throw new InvalidInputError(
      `Invalid --type "${opts.type}". Expected one of: auto, TASK, SUB_TASK`
    );
  }
  if (!VALID_ON_EXISTS.has(opts.onExists)) {
    throw new InvalidInputError(
      `Invalid --on-exists "${opts.onExists}". Expected one of: ${Array.from(VALID_ON_EXISTS).join(', ')}`
    );
  }
  if (!VALID_AI_PROVIDERS.has(opts.ai)) {
    throw new InvalidInputError(
      `Invalid --ai "${opts.ai}". Expected one of: ${Array.from(VALID_AI_PROVIDERS).join(', ')}`
    );
  }
  if (!VALID_FORMATS.has(opts.format)) {
    throw new InvalidInputError(
      `Invalid --format "${opts.format}". Expected one of: ${Array.from(VALID_FORMATS).join(', ')}`
    );
  }
  if (opts.priority) {
    opts.priority = normalizePriority(opts.priority);
  }
  if (opts.requirementCategory && !VALID_CATEGORIES.has(opts.requirementCategory)) {
    throw new InvalidInputError(
      `Invalid --category "${opts.requirementCategory}". Expected one of: ${Array.from(VALID_CATEGORIES).join(', ')}`
    );
  }
  if (opts.estimate) {
    parseEstimateHours(opts.estimate);
  }

  // CLI safety rule: default to dry-run unless --yes is passed; explicit --dry-run always wins.
  opts.effectiveDryRun = opts.dryRunExplicit ? true : !opts.yes;

  return opts;
}

export function extractCurrentUserEmail(authStatus) {
  return pickNonEmptyString(
    authStatus?.user?.email,
    authStatus?.live_status?.user?.email,
    authStatus?.email
  );
}

export function assertMwsAuthOk(authStatus) {
  if (!authStatus || typeof authStatus !== 'object') {
    throw new MwsAuthError('mws 未登录或返回格式异常，请先执行 `mws auth login`');
  }
  if (authStatus.live_status && authStatus.live_status.ok === false) {
    throw new MwsAuthError('mws 登录态已失效，请先执行 `mws auth login`');
  }
  if (authStatus.credentials_exists === false && !authStatus.env_ds_token_present) {
    throw new MwsAuthError('未检测到 mws 凭据，请先执行 `mws auth login`');
  }
}

export function ensureMwsOk(resp, label) {
  if (!resp || typeof resp !== 'object') {
    throw new Error(`${label} 返回空响应`);
  }
  if (typeof resp.code === 'number' && resp.code !== 200) {
    const msg = pickNonEmptyString(resp.message, resp.msg, JSON.stringify(resp));
    throw new Error(`${label} 失败 (code=${resp.code}): ${msg}`);
  }
  return resp;
}

export function extractIssueDetail(resp) {
  const detail = resp?.result?.issueDetail || resp?.result || null;
  if (!detail || typeof detail !== 'object') return null;

  const customFields = Array.isArray(detail.customField) ? detail.customField : [];
  const getCustom = (name) => {
    const hit = customFields.find((f) => f && f.name === name);
    return hit && hit.value !== null && hit.value !== undefined ? String(hit.value).trim() : '';
  };

  const key = pickNonEmptyString(detail.jiraKey, detail.key, detail.issueKey);
  const productId = Number(detail.productId) || DEFAULT_PRODUCT_ID;
  const estimateSeconds = Number(detail.originalEstimate);
  const estimateHours =
    Number.isFinite(estimateSeconds) && estimateSeconds > 0
      ? Number((estimateSeconds / 3600).toFixed(2))
      : null;

  return {
    key,
    link: pickNonEmptyString(detail.link, key ? buildOvermindIssueUrl(key, productId) : ''),
    title: pickNonEmptyString(detail.title, detail.summary),
    issueType: normalizeIssueType(pickNonEmptyString(detail.issueType, detail.type)),
    parent: pickNonEmptyString(detail.parent, detail.parentKey),
    parentIssueType: normalizeIssueType(detail.parentIssueType),
    status: pickNonEmptyString(detail.statusName, detail.status),
    priority: pickNonEmptyString(detail.priority, getCustom('优先级')),
    team: pickNonEmptyString(detail.team, getCustom('关联团队')),
    requirementCategory: pickNonEmptyString(
      detail.requirementSource,
      getCustom('需求分类')
    ),
    assignee: pickNonEmptyString(detail.assignee),
    assigneeName: pickNonEmptyString(detail.assigneeName),
    reporter: pickNonEmptyString(detail.reporter),
    verifier: pickNonEmptyString(detail.verifier),
    estimateHours,
    productId,
    raw: detail,
  };
}

export function parseSearchIssueRecord(record) {
  if (!record || typeof record !== 'object') return null;
  const fieldsMap = {};
  if (Array.isArray(record.fields)) {
    for (const item of record.fields) {
      if (item && typeof item.name === 'string') {
        fieldsMap[item.name] =
          item.value === null || item.value === undefined ? '' : String(item.value).trim();
      }
    }
  }
  const key = pickNonEmptyString(record.key, record.jiraKey);
  if (!key) return null;
  return {
    key,
    link: pickNonEmptyString(record.link, buildOvermindIssueUrl(key)),
    title: pickNonEmptyString(fieldsMap['标题'], record.title),
    issueType: normalizeIssueType(pickNonEmptyString(fieldsMap['类型'], record.issueType)),
    status: pickNonEmptyString(fieldsMap['状态'], record.status),
    assignee: pickNonEmptyString(fieldsMap['经办人'], record.assignee),
    team: pickNonEmptyString(fieldsMap['关联团队'], record.team),
  };
}

export function extractJsonPayloadFromText(text, label = 'JSON 输入') {
  const cleaned = stripAnsi(String(text || '')).trim();
  if (!cleaned) {
    throw new InvalidInputError(`${label}为空`);
  }

  try {
    return JSON.parse(cleaned);
  } catch {
    // continue to fenced blocks / balanced braces
  }

  const fenceMatches = [...cleaned.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (let i = fenceMatches.length - 1; i >= 0; i -= 1) {
    const candidate = fenceMatches[i][1]?.trim();
    if (!candidate) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // try earlier block
    }
  }

  const firstObj = cleaned.indexOf('{');
  const lastObj = cleaned.lastIndexOf('}');
  if (firstObj >= 0 && lastObj > firstObj) {
    try {
      return JSON.parse(cleaned.slice(firstObj, lastObj + 1));
    } catch {
      // ignore
    }
  }

  throw new InvalidInputError(`${label}不是合法的 JSON 对象: ${cleaned.slice(0, 240)}`);
}

export function parseT3JsonOutput(stdout) {
  const cleaned = stripAnsi(String(stdout || '')).trim();
  if (!cleaned) return null;
  try {
    return JSON.parse(cleaned);
  } catch {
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

export function extractT3ReplyText(parsed) {
  if (!parsed || typeof parsed !== 'object') return '';
  if (typeof parsed.reply === 'string' && parsed.reply.trim()) return parsed.reply.trim();
  if (typeof parsed.output === 'string' && parsed.output.trim()) return parsed.output.trim();
  if (typeof parsed.result === 'string' && parsed.result.trim()) return parsed.result.trim();
  if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim();
  if (Array.isArray(parsed.messages)) {
    for (let i = parsed.messages.length - 1; i >= 0; i -= 1) {
      const msg = parsed.messages[i];
      if (!msg || typeof msg !== 'object') continue;
      if (msg.role === 'assistant' && typeof msg.content === 'string' && msg.content.trim()) {
        return msg.content.trim();
      }
      if (msg.role === 'assistant' && typeof msg.text === 'string' && msg.text.trim()) {
        return msg.text.trim();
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
    '未检测到可用的 AI CLI（t3 / claude / codex）。请安装 T3 Code（t3）或 claude / codex，或使用 --source manual|json|file 直接传入任务内容。'
  );
}

async function collectGitContext(workDir, deps, log) {
  if (!workDir || !deps.execGit) return '';
  try {
    const branch = (await deps.execGit(['rev-parse', '--abbrev-ref', 'HEAD'], workDir)).trim();
    const status = (await deps.execGit(['status', '--short'], workDir)).trim();
    const logText = (await deps.execGit(['log', '-n', '5', '--oneline'], workDir)).trim();
    const diffStat = (await deps.execGit(['diff', '--stat'], workDir)).trim();
    const parts = [`Git 分支: ${branch}`];
    if (status) parts.push(`工作区状态:\n${status.slice(0, 1500)}`);
    if (diffStat) parts.push(`未暂存 Diff 统计:\n${diffStat.slice(0, 1500)}`);
    if (logText) parts.push(`最近提交:\n${logText.slice(0, 1000)}`);
    return parts.join('\n\n');
  } catch (err) {
    log?.(`[overmind-task] 采集 Git 上下文跳过: ${err instanceof Error ? err.message : String(err)}`);
    return '';
  }
}

export function buildAiPrompt({
  userPrompt,
  titleHint,
  titlePrefix,
  issueType,
  parentInfo,
  gitContext,
}) {
  const lines = [
    '你是资深研发工程助手，请根据以下背景起草一条规范的 Overmind 任务（TASK / SUB_TASK）。',
    '严格只输出一个 JSON 对象，不要附加额外解释或 Markdown 以外的文字。',
    '',
    'JSON 字段规范:',
    '{',
    '  "title": "简洁明确的中文任务标题（无需重复前缀）",',
    '  "description": "纯文本四段结构：【问题现象】...\\n\\n【根因】...\\n\\n【修复范围】...\\n\\n【验收标准】...",',
    '  "priority": "PS|P0|P1|P2|P3（可选，默认 P2）",',
    '  "estimateHours": 2,',
    '  "requirementCategory": "技术类型|功能类型|算法类型|数据类型|设计类型|BI类型（可选，默认 技术类型）"',
    '}',
    '',
    '要求:',
    '1. 不要编造未提及的仓库名、分支名、提交号或单号；信息不足处写清范围边界即可。',
    '2. description 必须是纯文本（不要 HTML 标签），清晰包含【问题现象】【根因】【修复范围】【验收标准】四段。',
    '3. estimateHours 为小时数，必须是 >0 且 <=16 的数字。',
    `4. 目标单据类型: ${issueType || 'TASK'}`,
  ];

  if (titlePrefix) {
    lines.push(`5. 外部会自动拼接前缀「${titlePrefix}」，请勿重复写该前缀。`);
  }
  if (titleHint) {
    lines.push('', `用户给定标题参考: ${titleHint}`);
  }
  if (parentInfo) {
    lines.push(
      '',
      `父单据信息: ${parentInfo.key} (${parentInfo.issueType || 'UNKNOWN'}) - ${parentInfo.title || ''}`
    );
  }
  if (userPrompt) {
    lines.push('', `用户需求/问题说明:\n${userPrompt}`);
  }
  if (gitContext) {
    lines.push('', `当前仓库 Git 上下文:\n${gitContext}`);
  }
  return lines.join('\n');
}

async function draftTaskWithAi({
  opts,
  issueType,
  parentInfo,
  workDir,
  deps,
  log,
}) {
  const provider = await resolveAiProvider(opts.ai, deps);
  const gitContext = opts.noGitDiff ? '' : await collectGitContext(workDir, deps, log);
  if (!opts.aiPrompt && !opts.title && !gitContext) {
    throw new InvalidInputError(
      'AI 模式至少需要提供 --ai-prompt、--title 或有效 Git 目录上下文，避免无依据编造任务内容'
    );
  }

  const prompt = buildAiPrompt({
    userPrompt: opts.aiPrompt,
    titleHint: opts.title,
    titlePrefix: opts.titlePrefix,
    issueType,
    parentInfo,
    gitContext,
  });

  log?.(`[overmind-task] 使用 AI (${provider}) 起草任务内容...`);

  const baseEnv = { ...process.env };
  delete baseEnv.CLAUDECODE;
  const effectiveCwd = path.resolve(workDir || process.cwd());

  let rawOutput = '';
  let aiThreadLink = '';

  if (provider === 't3') {
    await deps
      .execCmd('t3', ['project', 'add', effectiveCwd], {
        cwd: effectiveCwd,
        env: baseEnv,
        allowNonZero: true,
        timeoutMs: 30_000,
      })
      .catch(() => {});

    const title = `起草 Overmind 任务${parentInfo?.key ? `: ${parentInfo.key}` : ''}`;
    const res = await deps.execCmd(
      't3',
      ['thread', 'start', '--wait', '--json', '--title', title, effectiveCwd, '-'],
      {
        cwd: effectiveCwd,
        env: baseEnv,
        input: prompt,
        forwardStderr: true,
        allowNonZero: true,
        timeoutMs: 300_000,
      }
    );

    const parsedT3 = parseT3JsonOutput(res?.stdout);
    const thread =
      parsedT3?.thread && typeof parsedT3.thread === 'object' ? parsedT3.thread : null;
    aiThreadLink = pickNonEmptyString(parsedT3?.link, thread?.link);
    const reply = extractT3ReplyText(parsedT3);

    if (aiThreadLink) {
      log?.(`[overmind-task] T3 会话: ${aiThreadLink}`);
    }

    const errorText = pickNonEmptyString(
      typeof parsedT3?.error === 'string' ? parsedT3.error : '',
      parsedT3?.error && typeof parsedT3.error === 'object' ? parsedT3.error.message : '',
      res?.stderr
    );
    const effectiveExitCode = res?.exitCode === 2 && reply ? 0 : res?.exitCode ?? 1;
    if (effectiveExitCode !== 0) {
      throw new Error(
        `T3 Code 起草任务失败 (exitCode=${effectiveExitCode})${errorText ? `: ${stripAnsi(errorText).slice(0, 800)}` : ''}`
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
      `overmind-task-prompt-${process.pid}-${Date.now()}.txt`
    );
    fsImpl.writeFileSync(promptFile, prompt, 'utf8');
    try {
      const res = await deps.execShell(opts.aiCmd, {
        cwd: effectiveCwd,
        env: {
          ...baseEnv,
          OVERMIND_TASK_CWD: effectiveCwd,
          OVERMIND_TASK_PROMPT_FILE: promptFile,
          OVERMIND_TASK_PARENT_KEY: parentInfo?.key || '',
          OVERMIND_TASK_ISSUE_TYPE: issueType || 'TASK',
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
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`AI (${provider}) 输出必须是 JSON 对象`);
  }

  return {
    draft: parsed,
    aiProvider: provider,
    aiThreadLink,
  };
}

export function buildCreateRequest({
  issueType,
  productName,
  parentKey,
  aiPipelineIds,
  title,
  description,
  assignee,
  reporter,
  verifier,
  priority,
  requirementCategory,
  requirementType,
  team,
  estimateHours,
}) {
  if (issueType !== 'TASK' && issueType !== 'SUB_TASK') {
    throw new InvalidInputError(`Unsupported issueType: ${issueType}`);
  }

  const fields = {
    标题: title,
    描述: description,
    优先级: priority,
    需求分类: requirementCategory,
    需求类型: requirementType,
  };

  if (assignee) fields['经办人'] = assignee;
  if (reporter) fields['报告人'] = reporter;
  if (verifier) fields['验证人'] = verifier;
  if (team) fields['关联团队'] = team;

  if (issueType === 'SUB_TASK') {
    if (!parentKey) {
      throw new InvalidInputError('创建 SUB_TASK 必须提供父 TASK 单号（--parent-task / --parent）');
    }
    // Critical Overmind pitfall: issue-create-subtask requires string value for 预估工时
    // (passing integer throws java.lang.Integer cannot be cast to java.lang.CharSequence),
    // and rejects productName with "Unknown property".
    fields['预估工时'] = String(estimateHours);

    const payload = {
      taskId: parentKey,
      fields,
    };
    if (aiPipelineIds && aiPipelineIds.length > 0) {
      payload.aiPipelineIds = aiPipelineIds;
    }
    return {
      method: 'issue-create-subtask',
      payload,
    };
  }

  // TASK uses issue-create-task with numeric 预估工时
  fields['预估工时'] = Number(estimateHours);

  const payload = {
    productName: productName || DEFAULT_PRODUCT_NAME,
    fields,
  };
  if (parentKey) {
    payload.storyId = parentKey;
  }
  if (aiPipelineIds && aiPipelineIds.length > 0) {
    payload.aiPipelineIds = aiPipelineIds;
  }
  return {
    method: 'issue-create-task',
    payload,
  };
}

async function resolveParentAndType({ opts, imported, deps, log }) {
  const storyRaw = pickNonEmptyString(opts.story, imported?.storyId, imported?.story);
  const parentTaskRaw = pickNonEmptyString(
    opts.parentTask,
    imported?.taskId,
    imported?.parentTask
  );
  const genericParentRaw = pickNonEmptyString(
    opts.parent,
    imported?.parentKey,
    imported?.parent
  );

  if (storyRaw && parentTaskRaw) {
    throw new InvalidInputError('不能同时传入 --story 和 --parent-task，请只指定一个父单');
  }

  const storyKey = storyRaw ? extractIssueKey(storyRaw) : '';
  const parentTaskKey = parentTaskRaw ? extractIssueKey(parentTaskRaw) : '';
  const genericParentKey = genericParentRaw ? extractIssueKey(genericParentRaw) : '';

  if (storyRaw && !storyKey) {
    throw new InvalidInputError(`无法从 --story 解析合法的 Overmind 单号: ${storyRaw}`);
  }
  if (parentTaskRaw && !parentTaskKey) {
    throw new InvalidInputError(`无法从 --parent-task 解析合法的 Overmind 单号: ${parentTaskRaw}`);
  }
  if (genericParentRaw && !genericParentKey) {
    throw new InvalidInputError(`无法从 --parent 解析合法的 Overmind 单号: ${genericParentRaw}`);
  }

  let requestedType =
    opts.type !== 'auto'
      ? opts.type
      : normalizeIssueType(pickNonEmptyString(imported?.issueType, imported?.type)) || 'auto';

  if (requestedType && !VALID_TYPES.has(requestedType)) {
    throw new InvalidInputError(
      `Unsupported issueType "${requestedType}". Expected auto, TASK, or SUB_TASK`
    );
  }

  const effectiveParentKey = parentTaskKey || storyKey || genericParentKey;
  let parentInfo = null;

  if (effectiveParentKey) {
    log?.(`[overmind-task] 查询父单据 ${effectiveParentKey} 校验类型...`);
    const resp = ensureMwsOk(
      await deps.callMws(
        'overmind',
        'issue-getbykey',
        { json: { issueKey: effectiveParentKey } },
        'overmind-task:check-parent'
      ),
      `issue-getbykey(${effectiveParentKey})`
    );
    parentInfo = extractIssueDetail(resp);
    if (!parentInfo || !parentInfo.key) {
      throw new InvalidInputError(`未找到父单据 ${effectiveParentKey}，请确认单号是否正确`);
    }
  }

  if (parentTaskKey) {
    if (requestedType === 'TASK') {
      throw new InvalidInputError(
        '--parent-task 仅适用于 SUB_TASK；如果要挂到父 TASK 下请使用 --type SUB_TASK 或 --type auto'
      );
    }
    requestedType = 'SUB_TASK';
  } else if (storyKey) {
    if (requestedType === 'SUB_TASK') {
      throw new InvalidInputError(
        '--story 仅适用于 TASK；SUB_TASK 必须挂在父 TASK 下，请使用 --parent-task'
      );
    }
    requestedType = 'TASK';
  }

  if (requestedType === 'auto') {
    if (!effectiveParentKey) {
      requestedType = 'TASK';
    } else if (parentInfo.issueType === 'TASK') {
      requestedType = 'SUB_TASK';
    } else if (parentInfo.issueType === 'STORY') {
      requestedType = 'TASK';
    } else {
      throw new InvalidInputError(
        `父单据 ${parentInfo.key} 类型为「${parentInfo.issueType || '未知'}」，无法自动判定为 TASK 或 SUB_TASK（仅支持 STORY 下建 TASK，或 TASK 下建 SUB_TASK）`
      );
    }
  }

  if (requestedType === 'TASK' && effectiveParentKey) {
    if (parentInfo.issueType && parentInfo.issueType !== 'STORY') {
      throw new InvalidInputError(
        `TASK 的 storyId 必须是 STORY，但 ${parentInfo.key} 的实际类型为 ${parentInfo.issueType}。如果要在该 TASK 下建子任务，请改用 --type SUB_TASK 或 --type auto`
      );
    }
  }

  if (requestedType === 'SUB_TASK') {
    if (!effectiveParentKey) {
      throw new InvalidInputError('创建 SUB_TASK 必须提供父 TASK 单号（--parent-task / --parent）');
    }
    if (parentInfo.issueType && parentInfo.issueType !== 'TASK') {
      throw new InvalidInputError(
        `SUB_TASK 必须挂在 TASK 下，但 ${parentInfo.key} 的实际类型为 ${parentInfo.issueType}`
      );
    }
  }

  return {
    issueType: requestedType,
    parentKey: effectiveParentKey,
    parentInfo,
  };
}

async function checkDuplicates({
  title,
  titlePrefix,
  issueType,
  parentKey,
  productName,
  deps,
  log,
}) {
  const coreTitle = stripTitlePrefix(title, titlePrefix);
  const searchKeyword = coreTitle.length >= 4 ? coreTitle : title;
  const targetNormalizedFull = normalizeTitleForCompare(title);
  const targetNormalizedCore = normalizeTitleForCompare(coreTitle);

  const exactMatches = [];
  const fuzzyMatches = [];
  const seenKeys = new Set();

  const recordCandidate = (item, isSameParentContext = false) => {
    if (!item || !item.key || seenKeys.has(item.key)) return;
    seenKeys.add(item.key);
    const normTitle = normalizeTitleForCompare(item.title);
    const normTitleNoPrefix = normalizeTitleForCompare(stripTitlePrefix(item.title, titlePrefix));
    const titleMatched =
      normTitle === targetNormalizedFull ||
      (targetNormalizedCore && normTitle === targetNormalizedCore) ||
      (targetNormalizedCore && normTitleNoPrefix === targetNormalizedCore);
    const typeMatched = !item.issueType || item.issueType === issueType;

    if (titleMatched && (isSameParentContext || typeMatched)) {
      exactMatches.push(item);
    } else {
      fuzzyMatches.push(item);
    }
  };

  // For SUB_TASK, check existing direct children under parent TASK first
  if (issueType === 'SUB_TASK' && parentKey) {
    log?.(`[overmind-task] 检查父任务 ${parentKey} 现有子任务列表...`);
    const childrenResp = ensureMwsOk(
      await deps.callMws(
        'overmind',
        'issue-list-children',
        { json: { parentKey } },
        'overmind-task:dedup-children'
      ),
      `issue-list-children(${parentKey})`
    );
    const children = Array.isArray(childrenResp?.result?.children)
      ? childrenResp.result.children
      : [];
    for (const child of children) {
      if (!child || !child.key) continue;
      recordCandidate(
        {
          key: child.key,
          link: pickNonEmptyString(child.link, buildOvermindIssueUrl(child.key)),
          title: pickNonEmptyString(child.title),
          issueType: 'SUB_TASK',
          status: pickNonEmptyString(child.status),
          assignee: pickNonEmptyString(child.assignee),
          team: '',
        },
        true
      );
    }
  }

  // Fuzzy search by title in product space
  log?.(`[overmind-task] 按标题查重: ${searchKeyword}`);
  const searchPayload = { title: searchKeyword };
  if (productName) {
    searchPayload.productName = productName;
  }
  const searchResp = ensureMwsOk(
    await deps.callMws(
      'overmind',
      'issue-search-issue-by-title',
      { json: searchPayload },
      'overmind-task:dedup-search'
    ),
    'issue-search-issue-by-title'
  );
  const records = Array.isArray(searchResp?.result?.records) ? searchResp.result.records : [];
  for (const rec of records) {
    const parsed = parseSearchIssueRecord(rec);
    if (!parsed) continue;
    recordCandidate(parsed, false);
  }

  return {
    checked: true,
    query: searchKeyword,
    exactMatches,
    fuzzyMatches: fuzzyMatches.slice(0, 10),
  };
}

async function transitionIssueStatus({ issueKey, targetStatus, deps, log }) {
  const desired = String(targetStatus || '').trim();
  if (!desired || desired.toLowerCase() === 'keep') {
    return null;
  }

  log?.(`[overmind-task] 查询 ${issueKey} 可流转状态...`);
  const statusesResp = ensureMwsOk(
    await deps.callMws(
      'overmind',
      'issue-get-issue-statuses',
      { json: { issueKey } },
      'overmind-task:get-statuses'
    ),
    `issue-get-issue-statuses(${issueKey})`
  );
  const currentStatus = pickNonEmptyString(statusesResp?.result?.currentStatus);
  const targets = Array.isArray(statusesResp?.result?.targets) ? statusesResp.result.targets : [];

  if (currentStatus === desired) {
    return {
      changed: false,
      oldStatus: currentStatus,
      newStatus: currentStatus,
    };
  }

  const matched = targets.find((t) => t && t.statusName === desired);
  if (!matched) {
    const available = targets.map((t) => t.statusName).filter(Boolean).join(' / ');
    throw new Error(
      `状态流转失败：${issueKey} 当前状态为「${currentStatus || '未知'}」，无法直接流转到「${desired}」${available ? `（可选目标状态：${available}）` : ''}`
    );
  }

  log?.(`[overmind-task] 将 ${issueKey} 状态流转至「${desired}」...`);
  const updateResp = ensureMwsOk(
    await deps.callMws(
      'overmind',
      'issue-update-status',
      { json: { issueKey, statusName: desired } },
      'overmind-task:update-status'
    ),
    `issue-update-status(${issueKey} -> ${desired})`
  );

  return {
    changed: true,
    oldStatus: pickNonEmptyString(updateResp?.result?.oldStatus, currentStatus),
    newStatus: pickNonEmptyString(updateResp?.result?.newStatus, desired),
  };
}

async function verifyCreatedIssue({
  issueKey,
  expectedTitle,
  expectedType,
  parentKey,
  deps,
  log,
}) {
  const warnings = [];
  log?.(`[overmind-task] 回读校验单据 ${issueKey}...`);
  const detailResp = ensureMwsOk(
    await deps.callMws(
      'overmind',
      'issue-getbykey',
      { json: { issueKey } },
      'overmind-task:verify-getbykey'
    ),
    `issue-getbykey(${issueKey})`
  );
  const readback = extractIssueDetail(detailResp);
  if (!readback || !readback.key) {
    return {
      verified: false,
      readback: null,
      parentVerified: expectedType === 'SUB_TASK' ? false : null,
      warnings: [`回读 ${issueKey} 返回为空`],
    };
  }

  const titleMatched =
    normalizeTitleForCompare(readback.title) === normalizeTitleForCompare(expectedTitle);
  if (!titleMatched) {
    warnings.push(`回读标题与提交不一致: 期望「${expectedTitle}」，实际「${readback.title}」`);
  }

  const issueTypeMatched = !readback.issueType || readback.issueType === expectedType;
  if (!issueTypeMatched) {
    warnings.push(`回读类型与提交不一致: 期望 ${expectedType}，实际 ${readback.issueType}`);
  }

  // Pitfall #5: SUB_TASK detail may not populate priority/team even when created properly.
  if (expectedType === 'SUB_TASK' && (!readback.priority || !readback.team)) {
    log?.(
      '[overmind-task] 提示：SUB_TASK 详情中优先级/关联团队字段可能不回显，属 Overmind 已知行为，不作为失败判定。'
    );
  }

  let parentVerified = null;
  if (expectedType === 'SUB_TASK' && parentKey) {
    log?.(`[overmind-task] 校验父任务 ${parentKey} 的子任务列表是否包含 ${issueKey}...`);
    const childrenResp = ensureMwsOk(
      await deps.callMws(
        'overmind',
        'issue-list-children',
        { json: { parentKey } },
        'overmind-task:verify-children'
      ),
      `issue-list-children(${parentKey})`
    );
    const children = Array.isArray(childrenResp?.result?.children)
      ? childrenResp.result.children
      : [];
    parentVerified = children.some((child) => child && child.key === issueKey);
    if (!parentVerified) {
      warnings.push(
        `父子关联校验失败：在父任务 ${parentKey} 的直接子任务列表中未找到 ${issueKey}`
      );
    }
  } else if (expectedType === 'TASK' && parentKey) {
    parentVerified = !readback.parent || readback.parent === parentKey;
    if (!parentVerified) {
      warnings.push(`父 Story 校验不一致：期望 ${parentKey}，回读为 ${readback.parent}`);
    }
  }

  const verified =
    Boolean(readback.key) &&
    issueTypeMatched &&
    (expectedType !== 'SUB_TASK' || parentVerified === true);

  return {
    verified,
    titleMatched,
    issueTypeMatched,
    parentVerified,
    readback: {
      key: readback.key,
      link: readback.link,
      title: readback.title,
      issueType: readback.issueType,
      status: readback.status,
      priority: readback.priority,
      team: readback.team,
      parent: readback.parent,
      assignee: readback.assignee,
      reporter: readback.reporter,
      verifier: readback.verifier,
      estimateHours: readback.estimateHours,
    },
    warnings,
  };
}

export async function runCreateTask(opts, deps) {
  const log = deps.log || (() => {});

  // 1. Auth check & default current user email
  let currentUserEmail = '';
  if (!opts.skipAuthCheck && deps.checkMwsAuth) {
    const authStatus = await deps.checkMwsAuth();
    assertMwsAuthOk(authStatus);
    currentUserEmail = extractCurrentUserEmail(authStatus);
  }

  // 2. Load imported JSON payload if source is json / file / parent or flags provided
  let effectiveSource = opts.source;
  if (effectiveSource === 'auto') {
    if (opts.taskJson) {
      effectiveSource = 'json';
    } else if (opts.taskFile) {
      effectiveSource = 'file';
    } else if (opts.aiPrompt && !opts.title) {
      effectiveSource = 'ai';
    } else {
      effectiveSource = 'manual';
    }
  }

  let imported = null;
  if (effectiveSource === 'json') {
    if (!opts.taskJson) {
      throw new InvalidInputError('--source json 需要提供 --task-json <json>');
    }
    imported = extractJsonPayloadFromText(opts.taskJson, '--task-json');
  } else if (effectiveSource === 'file' || effectiveSource === 'parent') {
    if (!opts.taskFile) {
      throw new InvalidInputError(
        `--source ${effectiveSource} 需要提供 --task-file <path>`
      );
    }
    const rawContent = await deps.readFile(opts.taskFile);
    imported = extractJsonPayloadFromText(rawContent, opts.taskFile);
  }

  if (imported && (typeof imported !== 'object' || Array.isArray(imported))) {
    throw new InvalidInputError('导入的任务 JSON 必须是一个对象');
  }

  // 3. Resolve parent & issueType (TASK vs SUB_TASK)
  const { issueType, parentKey, parentInfo } = await resolveParentAndType({
    opts,
    imported,
    deps,
    log,
  });

  // 4. Optional AI drafting
  let aiDraft = null;
  let aiProvider = null;
  let aiThreadLink = '';
  if (effectiveSource === 'ai') {
    const aiRes = await draftTaskWithAi({
      opts,
      issueType,
      parentInfo,
      workDir: opts.cwd,
      deps,
      log,
    });
    aiDraft = aiRes.draft;
    aiProvider = aiRes.aiProvider;
    aiThreadLink = aiRes.aiThreadLink;
  }

  // 5. Resolve description (CLI --desc / --desc-file / structured sections > imported > AI draft)
  let fileDesc = '';
  if (opts.descFile) {
    fileDesc = String(await deps.readFile(opts.descFile)).trim();
  }

  const rawTitle = pickNonEmptyString(
    opts.title,
    imported?.title,
    imported?.标题,
    aiDraft?.title
  );
  const titlePrefix = pickNonEmptyString(opts.titlePrefix, imported?.titlePrefix);
  const finalTitle = applyTitlePrefix(rawTitle, titlePrefix);
  if (!finalTitle) {
    throw new InvalidInputError('任务标题不能为空，请传入 --title 或在 JSON/AI 中提供标题');
  }

  const finalDescription = composeStructuredDescription({
    description: pickNonEmptyString(
      opts.description,
      fileDesc,
      imported?.description,
      imported?.desc,
      imported?.描述,
      aiDraft?.description
    ),
    symptom: pickNonEmptyString(opts.symptom, imported?.symptom),
    rootCause: pickNonEmptyString(opts.rootCause, imported?.rootCause),
    fixScope: pickNonEmptyString(opts.fixScope, imported?.fixScope),
    acceptance: pickNonEmptyString(opts.acceptance, imported?.acceptance),
  });
  if (!finalDescription) {
    throw new InvalidInputError(
      '任务描述不能为空，请传入 --desc / --desc-file 或四段式字段（--symptom/--root-cause/--fix-scope/--acceptance）'
    );
  }

  const productName =
    pickNonEmptyString(opts.productName, imported?.productName) || DEFAULT_PRODUCT_NAME;
  const priority = normalizePriority(
    pickNonEmptyString(opts.priority, imported?.priority, imported?.优先级, aiDraft?.priority),
    DEFAULT_PRIORITY
  );
  const estimateHours = parseEstimateHours(
    opts.estimate !== ''
      ? opts.estimate
      : imported?.estimateHours ??
          imported?.estimate ??
          imported?.['预估工时'] ??
          aiDraft?.estimateHours,
    DEFAULT_ESTIMATE_HOURS
  );

  const requirementCategoryRaw =
    pickNonEmptyString(
      opts.requirementCategory,
      imported?.requirementCategory,
      imported?.['需求分类'],
      aiDraft?.requirementCategory
    ) || DEFAULT_REQUIREMENT_CATEGORY;
  if (!VALID_CATEGORIES.has(requirementCategoryRaw)) {
    throw new InvalidInputError(
      `Invalid requirementCategory "${requirementCategoryRaw}". Expected one of: ${Array.from(VALID_CATEGORIES).join(', ')}`
    );
  }

  const requirementType =
    pickNonEmptyString(
      opts.requirementType,
      imported?.requirementType,
      imported?.['需求类型']
    ) || DEFAULT_REQUIREMENT_TYPE;

  const team = pickNonEmptyString(opts.team, imported?.team, imported?.['关联团队']);
  const assignee = normalizeCorpEmail(
    pickNonEmptyString(opts.assignee, imported?.assignee, imported?.['经办人'], currentUserEmail)
  );
  const reporter = normalizeCorpEmail(
    pickNonEmptyString(opts.reporter, imported?.reporter, imported?.['报告人'], currentUserEmail)
  );
  const verifier = normalizeCorpEmail(
    pickNonEmptyString(
      opts.verifier,
      imported?.verifier,
      imported?.['验证人'],
      assignee,
      currentUserEmail
    )
  );
  const aiPipelineIds =
    opts.aiPipelineIds.length > 0
      ? opts.aiPipelineIds
      : parseCsvList(imported?.aiPipelineIds);
  const targetStatus = pickNonEmptyString(
    opts.targetStatus,
    imported?.targetStatus,
    imported?.status
  );

  // 6. Build exact mws request payload
  const { method, payload } = buildCreateRequest({
    issueType,
    productName,
    parentKey,
    aiPipelineIds,
    title: finalTitle,
    description: finalDescription,
    assignee,
    reporter,
    verifier,
    priority,
    requirementCategory: requirementCategoryRaw,
    requirementType,
    team,
    estimateHours,
  });

  // 7. Deduplication check
  let dedup = { checked: false, query: '', exactMatches: [], fuzzyMatches: [] };
  if (!opts.skipDedup) {
    dedup = await checkDuplicates({
      title: finalTitle,
      titlePrefix,
      issueType,
      parentKey,
      productName,
      deps,
      log,
    });

    if (dedup.exactMatches.length > 0) {
      const existing = dedup.exactMatches[0];
      if (opts.onExists === 'reuse') {
        log?.(
          `[overmind-task] 命中同名${issueType}单据 ${existing.key}，按 --on-exists reuse 幂等复用。`
        );
        return {
          exitCode: EXIT_CODES.OK,
          result: {
            ok: true,
            dryRun: opts.effectiveDryRun,
            reused: true,
            key: existing.key,
            link: existing.link || buildOvermindIssueUrl(existing.key),
            issueType: existing.issueType || issueType,
            parent: parentKey || '',
            title: existing.title || finalTitle,
            summary: `${existing.key} · ${existing.title || finalTitle}`,
            productName,
            method,
            payload,
            dedup,
            verification: null,
            statusTransition: null,
            aiProvider,
            aiThreadLink,
          },
        };
      }
      if (opts.onExists === 'fail') {
        const listText = dedup.exactMatches
          .map((m) => `${m.key} (${m.status || '未知状态'}) ${m.title}`)
          .join('; ');
        throw new DuplicateIssueError(
          `检测到同名 ${issueType} 任务已存在，已中断创建以防重复：${listText}。如确认复用请加 --on-exists reuse，强制新建请加 --on-exists create。`,
          dedup.exactMatches
        );
      }
      log?.(
        `[overmind-task] 检测到同名单据 ${existing.key}，因 --on-exists create 将继续新建。`
      );
    }
  }

  // 8. Local mws --dry-run validation before real write (always when supported)
  let mwsDryRunValidated = false;
  if (!opts.skipMwsDryRun) {
    log?.(`[overmind-task] 执行 mws overmind ${method} --dry-run 校验 payload...`);
    await deps.callMws(
      'overmind',
      method,
      { json: payload, dryRun: true },
      'overmind-task:dry-run-validate'
    );
    mwsDryRunValidated = true;
  }

  // 9. Return early if effective dry-run (default without --yes, or explicit --dry-run)
  if (opts.effectiveDryRun) {
    log?.(
      '[overmind-task] 当前为 dry-run 预演模式，未向 Overmind 提交写入（确认创建请传 --yes）。'
    );
    return {
      exitCode: EXIT_CODES.OK,
      result: {
        ok: true,
        dryRun: true,
        reused: false,
        key: '',
        link: '',
        issueType,
        parent: parentKey || '',
        title: finalTitle,
        summary: `[预演] ${finalTitle}`,
        productName,
        method,
        payload,
        mwsDryRunValidated,
        dedup,
        verification: null,
        statusTransition: null,
        aiProvider,
        aiThreadLink,
      },
    };
  }

  // 10. Submit real creation
  log?.(`[overmind-task] 调用 mws overmind ${method} 创建 ${issueType}...`);
  const createResp = ensureMwsOk(
    await deps.callMws(
      'overmind',
      method,
      { json: payload },
      `overmind-task:${method}`
    ),
    `mws overmind ${method}`
  );

  const createdKey = pickNonEmptyString(createResp?.result?.key);
  const createdLink = pickNonEmptyString(
    createResp?.result?.link,
    createdKey ? buildOvermindIssueUrl(createdKey) : ''
  );

  if (!createdKey || !isValidIssueKey(createdKey)) {
    throw new Error(
      `创建接口未返回合法的单据 key，原始响应: ${JSON.stringify(createResp).slice(0, 500)}`
    );
  }
  log?.(`[overmind-task] 已创建 ${issueType}: ${createdKey} (${createdLink})`);

  // 11. Optional status transition
  let statusTransition = null;
  if (targetStatus && targetStatus.toLowerCase() !== 'keep') {
    statusTransition = await transitionIssueStatus({
      issueKey: createdKey,
      targetStatus,
      deps,
      log,
    });
  }

  // 12. Post-create read-back & parent linkage verification
  let verification = null;
  let exitCode = EXIT_CODES.OK;
  if (opts.verify) {
    verification = await verifyCreatedIssue({
      issueKey: createdKey,
      expectedTitle: finalTitle,
      expectedType: issueType,
      parentKey,
      deps,
      log,
    });
    if (!verification.verified) {
      exitCode = EXIT_CODES.PARTIAL_FAILURE;
    }
  }

  const finalLink = pickNonEmptyString(verification?.readback?.link, createdLink);
  const resolvedTitle = pickNonEmptyString(verification?.readback?.title, finalTitle);

  return {
    exitCode,
    result: {
      ok: exitCode === EXIT_CODES.OK,
      dryRun: false,
      reused: false,
      key: createdKey,
      link: finalLink,
      issueType,
      parent: parentKey || '',
      title: resolvedTitle,
      summary: `${createdKey} · ${resolvedTitle}`,
      productName,
      method,
      payload,
      mwsDryRunValidated,
      dedup,
      verification,
      statusTransition,
      aiProvider,
      aiThreadLink,
    },
  };
}

export function formatTextSummary(result) {
  if (!result) return '';
  const lines = [];
  if (result.dryRun) {
    lines.push(`[DRY-RUN] 预演创建 ${result.issueType}: ${result.title}`);
    lines.push(`接口: mws overmind ${result.method}`);
    if (result.parent) lines.push(`父单据: ${result.parent}`);
    if (result.dedup?.fuzzyMatches?.length) {
      lines.push(`相似单据提示 (${result.dedup.fuzzyMatches.length} 条):`);
      for (const m of result.dedup.fuzzyMatches.slice(0, 5)) {
        lines.push(`  - ${m.key} [${m.issueType || ''}] ${m.title}`);
      }
    }
    return lines.join('\n');
  }

  const tag = result.reused ? '复用已有' : '已创建';
  lines.push(`${tag} ${result.issueType}: ${result.key}`);
  lines.push(`标题: ${result.title}`);
  lines.push(`链接: ${result.link}`);
  if (result.parent) lines.push(`父单据: ${result.parent}`);
  if (result.statusTransition?.changed) {
    lines.push(
      `状态流转: ${result.statusTransition.oldStatus} -> ${result.statusTransition.newStatus}`
    );
  }
  if (result.verification) {
    lines.push(`回读校验: ${result.verification.verified ? '通过' : '存在告警'}`);
    if (result.verification.parentVerified !== null) {
      lines.push(`父子挂载校验: ${result.verification.parentVerified ? '通过' : '失败'}`);
    }
    for (const w of result.verification.warnings || []) {
      lines.push(`  ! ${w}`);
    }
  }
  return lines.join('\n');
}

export function formatMarkdownSummary(result) {
  if (!result) return '';
  if (result.dryRun) {
    return [
      `### [预演] 创建 Overmind ${result.issueType}`,
      `- **标题**：${result.title}`,
      `- **接口**：\`mws overmind ${result.method}\``,
      result.parent ? `- **父单据**：\`${result.parent}\`` : null,
      `- **Payload 校验**：${result.mwsDryRunValidated ? '已通过 `mws --dry-run`' : '已跳过'}`,
    ]
      .filter(Boolean)
      .join('\n');
  }

  return [
    `### ${result.reused ? '已复用' : '已创建'} Overmind ${result.issueType}`,
    `- **单号**：[${result.key}](${result.link})`,
    `- **标题**：${result.title}`,
    result.parent ? `- **父单据**：\`${result.parent}\`` : null,
    result.verification
      ? `- **回读校验**：${result.verification.verified ? '通过' : '存在告警'}`
      : null,
  ]
    .filter(Boolean)
    .join('\n');
}
