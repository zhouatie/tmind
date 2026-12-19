import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function getSupervisorHomeDir(env = process.env) {
  const custom = typeof env.TMIND_HOME === 'string' ? env.TMIND_HOME.trim() : '';
  return custom ? path.resolve(custom) : path.join(os.homedir(), '.tmind');
}

export function getSupervisorConfigPath(env = process.env) {
  const explicit = typeof env.TMIND_SUPERVISOR_CONFIG === 'string' ? env.TMIND_SUPERVISOR_CONFIG.trim() : '';
  if (explicit) return path.resolve(explicit);
  return path.join(getSupervisorHomeDir(env), 'supervisor-config.json');
}

export function parseToolIdList(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[,，、\s]+/)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function normalizeSupervisorGlobalConfig(raw) {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const systemPrompt = typeof obj.systemPrompt === 'string' ? obj.systemPrompt.replace(/\r\n/g, '\n').trim() : '';
  const autoApproveTools = Boolean(obj.autoApproveTools);
  const autoApproveToolIds = parseToolIdList(obj.autoApproveToolIds);
  const enableRunbook = obj.enableRunbook === undefined ? true : Boolean(obj.enableRunbook);
  return {
    version: 1,
    systemPrompt,
    autoApproveTools,
    autoApproveToolIds,
    enableRunbook,
  };
}

export function loadSupervisorGlobalConfig(configPath = getSupervisorConfigPath()) {
  if (!fs.existsSync(configPath)) {
    return normalizeSupervisorGlobalConfig({});
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    return normalizeSupervisorGlobalConfig(parsed);
  } catch {
    return normalizeSupervisorGlobalConfig({});
  }
}

export function saveSupervisorGlobalConfig(nextRaw, configPath = getSupervisorConfigPath()) {
  const normalized = normalizeSupervisorGlobalConfig(nextRaw);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(normalized, null, 2)}\n`, 'utf-8');
  return normalized;
}

export function buildSupervisorConfigFormTabs({ runbookCount = 0 } = {}) {
  return [
    { id: 'config', label: '配置' },
    {
      id: 'knowledge',
      label: '知识库',
      ...(runbookCount > 0 ? { badge: String(runbookCount) } : {}),
    },
  ];
}

export function buildSupervisorConfigFormSchema() {
  return [
    {
      key: 'systemPrompt',
      label: '系统提示词',
      type: 'textarea',
      tab: 'config',
      required: false,
      placeholder: '全局监工规则与交付约定（仅显式配置生效，不自动读取工作区 AGENTS.md）',
    },
    {
      key: 'autoApproveTools',
      label: '高风险插件免确认自动执行',
      type: 'boolean',
      tab: 'config',
      required: false,
      default: false,
    },
    {
      key: 'autoApproveToolIds',
      label: '免确认插件 ID',
      type: 'text',
      tab: 'config',
      required: false,
      placeholder: '逗号分隔，如 git-push,git-merge',
      visibleWhen: {
        field: 'autoApproveTools',
        equals: false,
      },
    },
    {
      key: 'enableRunbook',
      label: '自主沉淀跨节点自愈与纠偏经验',
      type: 'boolean',
      tab: 'knowledge',
      required: false,
      default: true,
    },
  ];
}

export function readSupervisorConfigForm(configPath = getSupervisorConfigPath(), includeSchema = false) {
  const cfg = loadSupervisorGlobalConfig(configPath);
  return {
    values: {
      systemPrompt: cfg.systemPrompt,
      autoApproveTools: cfg.autoApproveTools,
      autoApproveToolIds: cfg.autoApproveToolIds.join(', '),
      enableRunbook: cfg.enableRunbook,
    },
    optionsByKey: {},
    ...(includeSchema
      ? { tabs: buildSupervisorConfigFormTabs(), params: buildSupervisorConfigFormSchema() }
      : {}),
  };
}

export function writeSupervisorConfigForm(formValues, configPath = getSupervisorConfigPath()) {
  const raw = formValues && typeof formValues === 'object' ? formValues : {};
  return saveSupervisorGlobalConfig(
    {
      systemPrompt: typeof raw.systemPrompt === 'string' ? raw.systemPrompt : '',
      autoApproveTools: Boolean(raw.autoApproveTools),
      autoApproveToolIds: parseToolIdList(raw.autoApproveToolIds),
      enableRunbook: raw.enableRunbook === undefined ? true : Boolean(raw.enableRunbook),
    },
    configPath
  );
}
