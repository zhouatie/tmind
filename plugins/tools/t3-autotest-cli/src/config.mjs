import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const VALID_PLATFORMS = new Set(['auto', 'ios', 'android', 'web']);
export const VALID_KNOWLEDGE_MODES = new Set(['auto', 'suggest', 'off']);
const PLAYBOOK_ID_RE = /^[a-z0-9][a-z0-9-_]*$/i;

export const DEFAULT_CONFIG = {
  version: 1,
  defaultPlaybook: '',
  defaultPlatform: 'auto',
  defaultTimeoutMinutes: 60,
  orchestrateCases: true,
  knowledgeMode: 'auto',
  knowledgeAiDistill: true,
  knowledgeMaxItems: 30,
  systemPrompt: '',
  promptFiles: [],
};

export function expandHome(rawPath, homeDir = os.homedir()) {
  if (!rawPath || typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

export function toBool(value, fallback = false) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (v === 'true' || v === '1' || v === 'yes' || v === 'on') return true;
    if (v === 'false' || v === '0' || v === 'no' || v === 'off') return false;
  }
  return fallback;
}

export function getConfigPath(env = process.env, homeDir = os.homedir()) {
  const explicit =
    typeof env?.T3_AUTOTEST_CONFIG === 'string' ? env.T3_AUTOTEST_CONFIG.trim() : '';
  if (explicit) {
    return expandHome(explicit, homeDir);
  }
  const xdg = typeof env?.XDG_CONFIG_HOME === 'string' ? env.XDG_CONFIG_HOME.trim() : '';
  const baseDir = xdg ? expandHome(xdg, homeDir) : path.join(homeDir, '.config');
  return path.join(baseDir, 't3-autotest', 'config.json');
}

export function getPlaybooksDir(env = process.env, homeDir = os.homedir(), configPath = '') {
  const explicit =
    typeof env?.T3_AUTOTEST_PLAYBOOKS_DIR === 'string'
      ? env.T3_AUTOTEST_PLAYBOOKS_DIR.trim()
      : '';
  if (explicit) {
    return expandHome(explicit, homeDir);
  }
  const resolvedConfig = configPath || getConfigPath(env, homeDir);
  return path.join(path.dirname(resolvedConfig), 'playbooks');
}

export function getKnowledgeDir(env = process.env, homeDir = os.homedir(), configPath = '') {
  const explicit =
    typeof env?.T3_AUTOTEST_KNOWLEDGE_DIR === 'string'
      ? env.T3_AUTOTEST_KNOWLEDGE_DIR.trim()
      : '';
  if (explicit) {
    return expandHome(explicit, homeDir);
  }
  const resolvedConfig = configPath || getConfigPath(env, homeDir);
  return path.join(path.dirname(resolvedConfig), 'knowledge');
}

export function parseLineList(raw) {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/\r?\n/)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.startsWith('#') || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function normalizePlatform(raw, fallback = 'auto') {
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!v) return fallback;
  if (v === 'iphone' || v === 'apple') return 'ios';
  if (v === 'browser' || v === 'h5') return 'web';
  return VALID_PLATFORMS.has(v) ? v : fallback;
}

export function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const timeoutRaw = Number(src.defaultTimeoutMinutes);
  const defaultTimeoutMinutes =
    Number.isFinite(timeoutRaw) && timeoutRaw >= 1 && timeoutRaw <= 600
      ? Math.round(timeoutRaw)
      : DEFAULT_CONFIG.defaultTimeoutMinutes;

  const knowledgeModeRaw =
    typeof src.knowledgeMode === 'string' ? src.knowledgeMode.trim().toLowerCase() : '';
  const knowledgeMode = VALID_KNOWLEDGE_MODES.has(knowledgeModeRaw)
    ? knowledgeModeRaw
    : DEFAULT_CONFIG.knowledgeMode;

  const maxItemsRaw = Number(src.knowledgeMaxItems);
  const knowledgeMaxItems =
    Number.isFinite(maxItemsRaw) && maxItemsRaw >= 5 && maxItemsRaw <= 100
      ? Math.round(maxItemsRaw)
      : DEFAULT_CONFIG.knowledgeMaxItems;

  return {
    version: 1,
    defaultPlaybook:
      typeof src.defaultPlaybook === 'string' ? src.defaultPlaybook.trim() : '',
    defaultPlatform: normalizePlatform(src.defaultPlatform, 'auto'),
    defaultTimeoutMinutes,
    orchestrateCases: toBool(src.orchestrateCases, true),
    knowledgeMode,
    knowledgeAiDistill: toBool(src.knowledgeAiDistill, true),
    knowledgeMaxItems,
    systemPrompt:
      typeof src.systemPrompt === 'string'
        ? src.systemPrompt.replace(/\r\n/g, '\n').trim()
        : '',
    promptFiles: parseLineList(src.promptFiles),
  };
}

export function readConfig({
  env = process.env,
  homeDir = os.homedir(),
  configPath,
  fs: fsImpl = fs,
} = {}) {
  const filePath = configPath || getConfigPath(env, homeDir);
  if (!fsImpl.existsSync(filePath)) {
    return { path: filePath, exists: false, config: { ...DEFAULT_CONFIG, promptFiles: [] } };
  }
  try {
    const parsed = JSON.parse(fsImpl.readFileSync(filePath, 'utf-8'));
    return { path: filePath, exists: true, config: normalizeConfig(parsed) };
  } catch {
    return { path: filePath, exists: false, config: { ...DEFAULT_CONFIG, promptFiles: [] } };
  }
}

export function writeConfig(
  nextConfig,
  { env = process.env, homeDir = os.homedir(), configPath, fs: fsImpl = fs } = {}
) {
  const filePath = configPath || getConfigPath(env, homeDir);
  const normalized = normalizeConfig(nextConfig);
  fsImpl.mkdirSync(path.dirname(filePath), { recursive: true });
  fsImpl.writeFileSync(filePath, `${JSON.stringify(normalized, null, 2)}\n`, 'utf-8');
  return { path: filePath, config: normalized };
}

function parseMarkdownFrontmatter(raw) {
  const text = String(raw || '').replace(/\r\n/g, '\n');
  if (!text.startsWith('---\n')) {
    return { meta: {}, body: text.trim() };
  }
  const endIdx = text.indexOf('\n---\n', 4);
  if (endIdx < 0) {
    return { meta: {}, body: text.trim() };
  }
  const header = text.slice(4, endIdx);
  const body = text.slice(endIdx + 5).trim();
  const meta = {};
  for (const line of header.split('\n')) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const val = line.slice(colon + 1).trim().replace(/^["']|["']$/g, '');
    if (key) meta[key] = val;
  }
  return { meta, body };
}

export function normalizePlaybook(raw, fallbackId = '', sourcePath = '') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const id = String(raw.id || fallbackId || '')
    .trim()
    .toLowerCase();
  if (!id || id === 'none' || id === 'default' || !PLAYBOOK_ID_RE.test(id)) {
    return null;
  }
  const name =
    typeof raw.name === 'string' && raw.name.trim()
      ? raw.name.trim()
      : typeof raw.label === 'string' && raw.label.trim()
        ? raw.label.trim()
        : id;
  const description =
    typeof raw.description === 'string' ? raw.description.trim() : '';
  const platforms = Array.isArray(raw.platforms)
    ? raw.platforms.map((p) => normalizePlatform(p, '')).filter(Boolean)
    : typeof raw.platforms === 'string'
      ? raw.platforms
          .split(/[,，\s]+/)
          .map((p) => normalizePlatform(p, ''))
          .filter(Boolean)
      : [];
  const prompt =
    typeof raw.prompt === 'string'
      ? raw.prompt.replace(/\r\n/g, '\n').trim()
      : typeof raw.instructions === 'string'
        ? raw.instructions.replace(/\r\n/g, '\n').trim()
        : '';
  const promptFiles = parseLineList(raw.promptFiles);
  const defaultTargets =
    raw.defaultTargets && typeof raw.defaultTargets === 'object' && !Array.isArray(raw.defaultTargets)
      ? Object.fromEntries(
          Object.entries(raw.defaultTargets)
            .map(([k, v]) => [normalizePlatform(k, ''), String(v || '').trim()])
            .filter(([k, v]) => k && v)
        )
      : {};

  if (!prompt && promptFiles.length === 0) {
    return null;
  }

  return {
    id,
    name,
    description,
    platforms,
    defaultTargets,
    prompt,
    promptFiles,
    ...(sourcePath ? { sourcePath } : {}),
  };
}

export function loadPlaybookFile(filePath, fsImpl = fs) {
  if (!filePath || !fsImpl.existsSync(filePath)) {
    return null;
  }
  const ext = path.extname(filePath).toLowerCase();
  const fallbackId = path.basename(filePath, ext).toLowerCase();
  const raw = fsImpl.readFileSync(filePath, 'utf-8');
  if (ext === '.json') {
    const parsed = JSON.parse(raw);
    return normalizePlaybook(parsed, fallbackId, filePath);
  }
  if (ext === '.md' || ext === '.txt') {
    const { meta, body } = parseMarkdownFrontmatter(raw);
    return normalizePlaybook(
      {
        id: meta.id || fallbackId,
        name: meta.name || meta.label || fallbackId,
        description: meta.description || '',
        platforms: meta.platforms || '',
        prompt: body,
      },
      fallbackId,
      filePath
    );
  }
  return null;
}

export function loadRegisteredPlaybooks({
  env = process.env,
  homeDir = os.homedir(),
  configPath = '',
  playbooksDir = '',
  fs: fsImpl = fs,
} = {}) {
  const dir = playbooksDir || getPlaybooksDir(env, homeDir, configPath);
  const result = {};
  if (!fsImpl.existsSync(dir)) {
    return result;
  }
  try {
    const entries = fsImpl.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!/\.(json|md|txt)$/i.test(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      try {
        const pb = loadPlaybookFile(fullPath, fsImpl);
        if (pb) {
          result[pb.id] = pb;
        }
      } catch {
        // ignore malformed playbook file
      }
    }
  } catch {
    // ignore unreadable directory
  }
  return result;
}

export function registerPlaybookFromFile(
  sourceFile,
  {
    idOverride = '',
    env = process.env,
    homeDir = os.homedir(),
    configPath = '',
    playbooksDir = '',
    fs: fsImpl = fs,
  } = {}
) {
  const resolvedSource = path.resolve(expandHome(sourceFile, homeDir));
  if (!fsImpl.existsSync(resolvedSource)) {
    throw new Error(`提示词包文件不存在: ${resolvedSource}`);
  }
  const loaded = loadPlaybookFile(resolvedSource, fsImpl);
  if (!loaded) {
    throw new Error(
      `提示词包格式无效（需包含有效 id 以及 prompt 或 promptFiles）: ${resolvedSource}`
    );
  }
  const finalId = idOverride ? idOverride.trim().toLowerCase() : loaded.id;
  if (!PLAYBOOK_ID_RE.test(finalId) || finalId === 'none' || finalId === 'default') {
    throw new Error(`无效的提示词包 ID: "${finalId}"`);
  }

  const destDir = playbooksDir || getPlaybooksDir(env, homeDir, configPath);
  fsImpl.mkdirSync(destDir, { recursive: true });
  const destPath = path.join(destDir, `${finalId}.json`);
  const toSave = {
    id: finalId,
    name: loaded.name,
    description: loaded.description,
    platforms: loaded.platforms,
    ...(Object.keys(loaded.defaultTargets || {}).length > 0
      ? { defaultTargets: loaded.defaultTargets }
      : {}),
    prompt: loaded.prompt,
    ...(loaded.promptFiles.length > 0 ? { promptFiles: loaded.promptFiles } : {}),
  };
  fsImpl.writeFileSync(destPath, `${JSON.stringify(toSave, null, 2)}\n`, 'utf-8');
  return {
    ...toSave,
    sourcePath: destPath,
  };
}

export function removeRegisteredPlaybook(
  id,
  {
    env = process.env,
    homeDir = os.homedir(),
    configPath = '',
    playbooksDir = '',
    fs: fsImpl = fs,
  } = {}
) {
  const key = String(id || '').trim().toLowerCase();
  if (!key) {
    throw new Error('请指定要移除的提示词包 ID');
  }
  const dir = playbooksDir || getPlaybooksDir(env, homeDir, configPath);
  const candidates = [
    path.join(dir, `${key}.json`),
    path.join(dir, `${key}.md`),
    path.join(dir, `${key}.txt`),
  ];
  let removed = '';
  for (const file of candidates) {
    if (fsImpl.existsSync(file)) {
      fsImpl.rmSync(file, { force: true });
      removed = file;
    }
  }
  return { id: key, removed: Boolean(removed), removedPath: removed };
}

export function formatPlaybookOptions(
  playbooks,
  { includeDefault = true, includeNone = true, defaultPlaybook = '' } = {}
) {
  const list = Object.values(playbooks || {}).sort((a, b) => a.id.localeCompare(b.id));
  const options = [];
  if (includeDefault) {
    const defaultLabel = defaultPlaybook
      ? `跟随全局默认（${playbooks?.[defaultPlaybook]?.name || defaultPlaybook}）`
      : '跟随全局默认（无领域包）';
    options.push({ label: defaultLabel, value: '' });
  }
  if (includeNone) {
    options.push({ label: '不使用领域提示词包（纯通用模式）', value: 'none' });
  }
  for (const pb of list) {
    const desc = pb.description ? ` — ${pb.description.slice(0, 40)}` : '';
    options.push({
      label: `${pb.name} (${pb.id})${desc}`,
      value: pb.id,
    });
  }
  return options;
}

export function buildConfigFormSchema(playbooks = {}) {
  const playbookOptions = [
    { label: '不启用默认领域提示词包（纯通用）', value: '' },
    ...Object.values(playbooks)
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((pb) => ({
        label: `${pb.name} (${pb.id})`,
        value: pb.id,
      })),
  ];

  return [
    {
      key: 'defaultPlaybook',
      label: '默认领域提示词包',
      type: 'select',
      tab: 'config',
      required: false,
      default: '',
      options: playbookOptions,
    },
    {
      key: 'defaultPlatform',
      label: '默认测试平台',
      type: 'select',
      tab: 'config',
      required: false,
      default: 'auto',
      options: [
        { label: '自动识别 / 继承上游（auto）', value: 'auto' },
        { label: 'iOS 模拟器（T3 Device）', value: 'ios' },
        { label: 'Android 模拟器 / 设备（T3 Device）', value: 'android' },
        { label: 'Web 浏览器（T3 Preview）', value: 'web' },
      ],
    },
    {
      key: 'systemPrompt',
      label: '全局底层提示词',
      type: 'textarea',
      tab: 'config',
      required: false,
      placeholder:
        '可选：填写适用于每次 T3 自动化测试的底层操作约定（如常用路由规范、账号说明、弹窗处理、验收口径等）',
    },
    {
      key: 'promptFiles',
      label: '附加提示词文件（每行一个绝对路径）',
      type: 'textarea',
      tab: 'config',
      required: false,
      placeholder: '可选：每行一个 .md/.txt 文件路径，执行时自动读取并注入底层提示词',
      advanced: true,
    },
    {
      key: 'orchestrateCases',
      label: '导图多场景自动逐条推进（同会话复用）',
      type: 'boolean',
      tab: 'config',
      required: false,
      default: true,
      advanced: true,
    },
    {
      key: 'knowledgeMode',
      label: '实操经验自主沉淀模式',
      type: 'select',
      tab: 'knowledge',
      required: false,
      default: 'auto',
      options: [
        { label: '自动提炼并生效（auto）', value: 'auto' },
        { label: '沉淀至待审核区（suggest）', value: 'suggest' },
        { label: '关闭自动沉淀（off）', value: 'off' },
      ],
    },
    {
      key: 'knowledgeAiDistill',
      label: '使用轻量 AI 精炼去重（失败自动降级规则合并）',
      type: 'boolean',
      tab: 'knowledge',
      required: false,
      default: true,
      advanced: true,
      visibleWhen: {
        field: 'knowledgeMode',
        notEquals: 'off',
      },
    },
    {
      key: 'knowledgeMaxItems',
      label: '单领域生效经验上限（条）',
      type: 'number',
      tab: 'knowledge',
      required: false,
      default: 30,
      advanced: true,
      visibleWhen: {
        field: 'knowledgeMode',
        notEquals: 'off',
      },
    },
    {
      key: 'defaultTimeoutMinutes',
      label: '默认单次超时（分钟）',
      type: 'number',
      tab: 'config',
      required: false,
      default: 60,
      advanced: true,
    },
  ];
}

export function buildConfigFormTabs({ knowledgeCount = 0 } = {}) {
  return [
    { id: 'config', label: '配置' },
    {
      id: 'knowledge',
      label: '知识库',
      ...(knowledgeCount > 0 ? { badge: String(knowledgeCount) } : {}),
    },
  ];
}

export function readConfigForm(opts = {}) {
  const { config } = readConfig(opts);
  const playbooks = loadRegisteredPlaybooks(opts);
  const schema = buildConfigFormSchema(playbooks);
  const playbookOptions = schema.find((f) => f.key === 'defaultPlaybook')?.options || [];
  return {
    values: {
      defaultPlaybook: config.defaultPlaybook,
      defaultPlatform: config.defaultPlatform,
      systemPrompt: config.systemPrompt,
      promptFiles: config.promptFiles.join('\n'),
      orchestrateCases: config.orchestrateCases,
      knowledgeMode: config.knowledgeMode,
      knowledgeAiDistill: config.knowledgeAiDistill,
      knowledgeMaxItems: config.knowledgeMaxItems,
      defaultTimeoutMinutes: config.defaultTimeoutMinutes,
    },
    optionsByKey: {
      defaultPlaybook: playbookOptions,
    },
    ...(opts.includeSchema ? { tabs: buildConfigFormTabs(), params: schema } : {}),
  };
}

export function writeConfigForm(formValues, opts = {}) {
  const raw = formValues && typeof formValues === 'object' ? formValues : {};
  const { config: current } = readConfig(opts);
  const next = {
    ...current,
    ...(raw.defaultPlaybook !== undefined ? { defaultPlaybook: String(raw.defaultPlaybook || '').trim() } : {}),
    ...(raw.defaultPlatform !== undefined ? { defaultPlatform: String(raw.defaultPlatform || 'auto').trim() } : {}),
    ...(raw.systemPrompt !== undefined ? { systemPrompt: String(raw.systemPrompt || '') } : {}),
    ...(raw.promptFiles !== undefined ? { promptFiles: parseLineList(raw.promptFiles) } : {}),
    ...(raw.orchestrateCases !== undefined ? { orchestrateCases: toBool(raw.orchestrateCases, true) } : {}),
    ...(raw.knowledgeMode !== undefined ? { knowledgeMode: String(raw.knowledgeMode || 'auto').trim().toLowerCase() } : {}),
    ...(raw.knowledgeAiDistill !== undefined ? { knowledgeAiDistill: toBool(raw.knowledgeAiDistill, true) } : {}),
    ...(raw.knowledgeMaxItems !== undefined ? { knowledgeMaxItems: Number(raw.knowledgeMaxItems) } : {}),
    ...(raw.defaultTimeoutMinutes !== undefined
      ? { defaultTimeoutMinutes: Number(raw.defaultTimeoutMinutes) }
      : {}),
  };
  return writeConfig(next, opts);
}
