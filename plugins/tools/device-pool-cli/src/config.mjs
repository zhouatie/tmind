import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_LOCAL_HOST = {
  id: 'local',
  label: '本机',
  kind: 'local',
  enabled: true,
  t3HostId: 'local',
  sshTarget: '',
  lanIp: '',
};

export const VALID_DEVICE_STATUSES = new Set(['enabled', 'paused', 'disabled']);
export const VALID_DEFAULT_DEVICE_POLICIES = new Set(['all-enabled', 'allowlist']);

export const DEFAULT_CONFIG = {
  version: 1,
  leaseTtlMinutes: 180,
  allowPhysicalInAuto: false,
  defaultDevicePolicy: 'all-enabled',
  sshTimeoutSec: 5,
  hosts: [DEFAULT_LOCAL_HOST],
  accounts: [],
  deviceSettings: {},
};

const HOST_ID_RE = /^[a-z0-9][a-z0-9-_]*$/i;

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

export function normalizePlatform(raw, fallback = 'auto') {
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!v) return fallback;
  if (v === 'iphone' || v === 'apple') return 'ios';
  if (v === 'auto' || v === 'ios' || v === 'android') return v;
  return fallback;
}

export function getConfigDir(env = process.env, homeDir = os.homedir()) {
  const explicit =
    typeof env?.DEVICE_POOL_CONFIG === 'string' ? env.DEVICE_POOL_CONFIG.trim() : '';
  if (explicit) {
    return path.dirname(expandHome(explicit, homeDir));
  }
  const xdg = typeof env?.XDG_CONFIG_HOME === 'string' ? env.XDG_CONFIG_HOME.trim() : '';
  const baseDir = xdg ? expandHome(xdg, homeDir) : path.join(homeDir, '.config');
  return path.join(baseDir, 'device-pool');
}

export function getConfigPath(env = process.env, homeDir = os.homedir()) {
  const explicit =
    typeof env?.DEVICE_POOL_CONFIG === 'string' ? env.DEVICE_POOL_CONFIG.trim() : '';
  if (explicit) {
    return expandHome(explicit, homeDir);
  }
  return path.join(getConfigDir(env, homeDir), 'config.json');
}

export function getLeasesPath(env = process.env, homeDir = os.homedir(), configPath = '') {
  const explicit =
    typeof env?.DEVICE_POOL_LEASES === 'string' ? env.DEVICE_POOL_LEASES.trim() : '';
  if (explicit) {
    return expandHome(explicit, homeDir);
  }
  const dir = configPath ? path.dirname(configPath) : getConfigDir(env, homeDir);
  return path.join(dir, 'leases.json');
}

export function normalizeHost(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = String(raw.id || '').trim();
  if (!id || !HOST_ID_RE.test(id)) return null;
  const kind = String(raw.kind || (id === 'local' ? 'local' : 'ssh')).trim().toLowerCase() === 'local'
    ? 'local'
    : 'ssh';
  const sshTarget = kind === 'ssh' ? String(raw.sshTarget || '').trim() : '';
  if (kind === 'ssh' && !sshTarget) return null;
  return {
    id,
    label: String(raw.label || (kind === 'local' ? '本机' : id)).trim(),
    kind,
    enabled: toBool(raw.enabled, true),
    t3HostId: String(raw.t3HostId || id).trim(),
    sshTarget,
    lanIp: String(raw.lanIp || '').trim(),
  };
}

export function normalizeAccount(raw, fallbackIdx = 0) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const envNotes = String(raw.envNotes || raw.notes || '').replace(/\r\n/g, '\n').trim();
  const id = String(raw.id || `account-${fallbackIdx + 1}`).trim();
  const username = typeof raw.username === 'string' ? raw.username.trim() : '';
  const password = typeof raw.password === 'string' ? raw.password : '';
  const loginType = typeof raw.loginType === 'string' ? raw.loginType.trim() : '';
  const env = typeof raw.env === 'string' ? raw.env.trim() : '';
  const role = typeof raw.role === 'string' ? raw.role.trim() : '';
  const deviceKey = typeof raw.deviceKey === 'string' ? raw.deviceKey.trim() : '';
  if (!id || (!envNotes && !username)) return null;
  return {
    id,
    label: String(raw.label || id).trim(),
    enabled: toBool(raw.enabled, true),
    envNotes,
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
    ...(loginType ? { loginType } : {}),
    ...(env ? { env } : {}),
    ...(role ? { role } : {}),
    ...(deviceKey ? { deviceKey } : {}),
  };
}

export function normalizeDeviceSetting(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawStatus = String(raw.status || '').trim().toLowerCase();
  const status = VALID_DEVICE_STATUSES.has(rawStatus) ? rawStatus : '';
  const alias = typeof raw.alias === 'string' ? raw.alias.trim() : '';
  const reason = typeof raw.reason === 'string' ? raw.reason.trim() : '';
  if (!status && !alias && !reason) return null;
  return {
    ...(status ? { status } : {}),
    ...(alias ? { alias } : {}),
    ...(reason ? { reason } : {}),
  };
}

export function resolveDeviceAvailability(deviceKey, config) {
  const policy = VALID_DEFAULT_DEVICE_POLICIES.has(config?.defaultDevicePolicy)
    ? config.defaultDevicePolicy
    : 'all-enabled';
  const entry =
    config?.deviceSettings && typeof config.deviceSettings === 'object'
      ? config.deviceSettings[deviceKey]
      : null;
  const defaultStatus = policy === 'allowlist' ? 'disabled' : 'enabled';
  const status =
    entry?.status && VALID_DEVICE_STATUSES.has(entry.status) ? entry.status : defaultStatus;
  return {
    status,
    alias: typeof entry?.alias === 'string' ? entry.alias.trim() : '',
    reason: typeof entry?.reason === 'string' ? entry.reason.trim() : '',
    explicit: Boolean(entry?.status),
  };
}

export function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const ttlRaw = Number(src.leaseTtlMinutes);
  const leaseTtlMinutes =
    Number.isFinite(ttlRaw) && ttlRaw >= 5 && ttlRaw <= 1440
      ? Math.round(ttlRaw)
      : DEFAULT_CONFIG.leaseTtlMinutes;
  const sshTimeoutRaw = Number(src.sshTimeoutSec);
  const sshTimeoutSec =
    Number.isFinite(sshTimeoutRaw) && sshTimeoutRaw >= 2 && sshTimeoutRaw <= 30
      ? Math.round(sshTimeoutRaw)
      : DEFAULT_CONFIG.sshTimeoutSec;
  const rawPolicy = String(src.defaultDevicePolicy || '').trim().toLowerCase();
  const defaultDevicePolicy = VALID_DEFAULT_DEVICE_POLICIES.has(rawPolicy)
    ? rawPolicy
    : DEFAULT_CONFIG.defaultDevicePolicy;

  const hosts = [];
  const seenHosts = new Set();
  if (Array.isArray(src.hosts)) {
    for (const item of src.hosts) {
      const norm = normalizeHost(item);
      if (!norm || seenHosts.has(norm.id)) continue;
      seenHosts.add(norm.id);
      hosts.push(norm);
    }
  }
  if (!seenHosts.has('local')) {
    hosts.unshift({ ...DEFAULT_LOCAL_HOST });
  }

  const accounts = [];
  const seenAccounts = new Set();
  if (Array.isArray(src.accounts)) {
    src.accounts.forEach((item, idx) => {
      const norm = normalizeAccount(item, idx);
      if (!norm || seenAccounts.has(norm.id)) return;
      seenAccounts.add(norm.id);
      accounts.push(norm);
    });
  }

  const deviceSettings = {};
  if (src.deviceSettings && typeof src.deviceSettings === 'object' && !Array.isArray(src.deviceSettings)) {
    for (const [key, val] of Object.entries(src.deviceSettings)) {
      const k = String(key || '').trim();
      if (!k) continue;
      const norm = normalizeDeviceSetting(val);
      if (norm) {
        deviceSettings[k] = norm;
      }
    }
  }

  return {
    version: 1,
    leaseTtlMinutes,
    allowPhysicalInAuto: toBool(src.allowPhysicalInAuto, false),
    defaultDevicePolicy,
    sshTimeoutSec,
    hosts,
    accounts,
    deviceSettings,
  };
}

export function readConfig({
  env = process.env,
  homeDir = os.homedir(),
  configPath = '',
  fs: fsImpl = fs,
} = {}) {
  const filePath = configPath || getConfigPath(env, homeDir);
  if (!fsImpl.existsSync(filePath)) {
    return {
      path: filePath,
      exists: false,
      config: normalizeConfig(DEFAULT_CONFIG),
    };
  }
  try {
    const parsed = JSON.parse(fsImpl.readFileSync(filePath, 'utf-8'));
    return {
      path: filePath,
      exists: true,
      config: normalizeConfig(parsed),
    };
  } catch {
    return {
      path: filePath,
      exists: false,
      config: normalizeConfig(DEFAULT_CONFIG),
    };
  }
}

export function writeConfig(
  nextConfig,
  { env = process.env, homeDir = os.homedir(), configPath = '', fs: fsImpl = fs } = {}
) {
  const filePath = configPath || getConfigPath(env, homeDir);
  const normalized = normalizeConfig(nextConfig);
  fsImpl.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fsImpl.writeFileSync(tmp, `${JSON.stringify(normalized, null, 2)}\n`, 'utf-8');
  fsImpl.renameSync(tmp, filePath);
  return { path: filePath, config: normalized };
}

export function formatHostsText(hosts) {
  return (hosts || [])
    .filter((h) => h.kind === 'ssh')
    .map((h) => {
      const parts = [h.id, h.sshTarget, h.label || h.id];
      if (h.t3HostId && h.t3HostId !== h.id) {
        parts.push(h.t3HostId);
      }
      return `${h.enabled === false ? '# ' : ''}${parts.join(' | ')}`;
    })
    .join('\n');
}

export function parseHostsText(rawText, existingHosts = []) {
  const localHost =
    (existingHosts || []).find((h) => h.id === 'local') || { ...DEFAULT_LOCAL_HOST };
  const hosts = [localHost];
  const seen = new Set(['local']);

  for (const rawLine of String(rawText || '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const parts = trimmed.split('|').map((p) => p.trim());
    if (parts.length < 2) continue;
    const id = parts[0];
    const sshTarget = parts[1];
    const label = parts[2] || id;
    const t3HostId = parts[3] || id;
    const norm = normalizeHost({
      id,
      kind: 'ssh',
      sshTarget,
      label,
      t3HostId,
      enabled: true,
    });
    if (norm && !seen.has(norm.id)) {
      seen.add(norm.id);
      hosts.push(norm);
    }
  }
  return hosts;
}

export function formatAccountsText(accounts) {
  return (accounts || [])
    .filter((a) => a && a.envNotes)
    .map((a) => `${a.id} | ${a.envNotes.replace(/\n/g, ' ; ')}`)
    .join('\n');
}

export function parseAccountsText(rawText, existingAccounts = []) {
  const existingById = new Map();
  for (const acc of existingAccounts || []) {
    if (acc?.id) existingById.set(acc.id, acc);
  }
  const accounts = [];
  const seen = new Set();
  let idx = 0;
  for (const rawLine of String(rawText || '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    idx += 1;
    const pipeIdx = trimmed.indexOf('|');
    let id = `qa-${idx}`;
    let envNotes = trimmed;
    if (pipeIdx > 0) {
      id = trimmed.slice(0, pipeIdx).trim() || id;
      envNotes = trimmed.slice(pipeIdx + 1).trim();
    }
    if (!envNotes || seen.has(id)) continue;
    seen.add(id);
    const prev = existingById.get(id);
    accounts.push({
      ...(prev?.username ? { username: prev.username } : {}),
      ...(prev?.password ? { password: prev.password } : {}),
      ...(prev?.loginType ? { loginType: prev.loginType } : {}),
      ...(prev?.env ? { env: prev.env } : {}),
      ...(prev?.role ? { role: prev.role } : {}),
      ...(prev?.deviceKey ? { deviceKey: prev.deviceKey } : {}),
      id,
      label: prev?.label || id,
      enabled: prev?.enabled !== undefined ? prev.enabled : true,
      envNotes,
    });
  }
  return accounts;
}

export function readConfigForm({
  env = process.env,
  homeDir = os.homedir(),
  configPath = '',
  fs: fsImpl = fs,
  includeSchema = false,
  discoveredDevices = [],
} = {}) {
  const { config } = readConfig({ env, homeDir, configPath, fs: fsImpl });
  const localHost = config.hosts.find((h) => h.id === 'local') || DEFAULT_LOCAL_HOST;

  // Build sorted device table rows (discovered live devices + any saved offline device settings)
  const devMap = new Map();
  for (const dev of discoveredDevices || []) {
    if (dev?.key) devMap.set(dev.key, dev);
  }
  for (const key of Object.keys(config.deviceSettings || {})) {
    if (!devMap.has(key)) {
      const slash = key.indexOf('/');
      const hostId = slash > 0 ? key.slice(0, slash) : 'local';
      const deviceId = slash > 0 ? key.slice(slash + 1) : key;
      const hostCfg = config.hosts.find((h) => h.id === hostId);
      devMap.set(key, {
        key,
        hostId,
        hostLabel: hostCfg?.label || hostId,
        deviceId,
        name: deviceId,
        platform: '',
        physical: false,
        booted: false,
        osVersion: '',
        offlineSaved: true,
      });
    }
  }

  const platformRank = (p) => (p === 'ios' ? 0 : p === 'android' ? 1 : 2);
  const statusRank = { enabled: 0, paused: 1, disabled: 2 };
  const sortedDevs = Array.from(devMap.values()).sort((a, b) => {
    // 1. Host first (local first, then alphabetical)
    if (a.hostId !== b.hostId) {
      if (a.hostId === 'local') return -1;
      if (b.hostId === 'local') return 1;
      return a.hostId.localeCompare(b.hostId);
    }
    // 2. Platform dimension second (iOS, Android)
    const pa = platformRank(a.platform);
    const pb = platformRank(b.platform);
    if (pa !== pb) return pa - pb;
    // 3. Within host+platform: enabled/booted/physical first
    const sa = resolveDeviceAvailability(a.key, config).status;
    const sb = resolveDeviceAvailability(b.key, config).status;
    if (statusRank[sa] !== statusRank[sb]) return statusRank[sa] - statusRank[sb];
    if (a.booted !== b.booted) return a.booted ? -1 : 1;
    if (a.physical !== b.physical) return a.physical ? -1 : 1;
    return String(a.name || a.deviceId).localeCompare(String(b.name || b.deviceId));
  });

  // Count duplicate names within the same host so we only append short ID suffix when needed
  const nameCountByHost = new Map();
  for (const dev of sortedDevs) {
    const k = `${dev.hostId}::${dev.name}`;
    nameCountByHost.set(k, (nameCountByHost.get(k) || 0) + 1);
  }

  const deviceTableValues = {};
  const deviceTableRows = [];
  for (const dev of sortedDevs) {
    const resolved = resolveDeviceAvailability(dev.key, config);
    const platLabel =
      dev.platform === 'ios' ? 'iOS' : dev.platform === 'android' ? 'Android' : '其他';
    const kindLabel = dev.offlineSaved ? '离线' : dev.physical ? '真机' : '模拟器';
    const bootTag = dev.offlineSaved ? '' : dev.booted ? ' · 已启动' : '';
    const isDupName = (nameCountByHost.get(`${dev.hostId}::${dev.name}`) || 0) > 1;
    const shortId = dev.deviceId.length > 6 ? dev.deviceId.slice(0, 4) : dev.deviceId;
    const displayLabel = isDupName ? `${dev.name} (${shortId})` : dev.name;

    deviceTableRows.push({
      id: dev.key,
      group: `${dev.hostLabel} (${dev.hostId})`,
      groupPath: [`${dev.hostLabel} (${dev.hostId})`, platLabel],
      label: displayLabel,
      badge: `${kindLabel}${bootTag}`,
      badgeTone: dev.booted ? 'success' : 'neutral',
      meta: `${dev.key}${dev.osVersion ? ` · ${dev.osVersion}` : ''}`,
    });
    deviceTableValues[dev.key] = {
      enabled: resolved.status !== 'disabled',
      paused: resolved.status === 'paused',
      alias: resolved.alias,
      reason: resolved.reason,
    };
  }

  const values = {
    localLabel: localHost.label || '本机',
    remoteHosts: formatHostsText(config.hosts),
    defaultDevicePolicy: config.defaultDevicePolicy,
    devices: deviceTableValues,
    accounts: formatAccountsText(config.accounts),
    allowPhysicalInAuto: Boolean(config.allowPhysicalInAuto),
    leaseTtlMinutes: config.leaseTtlMinutes,
    sshTimeoutSec: config.sshTimeoutSec,
  };

  if (!includeSchema) {
    return { values, optionsByKey: {} };
  }

  const params = [
    {
      key: 'localLabel',
      label: '本机显示名',
      type: 'text',
      default: '本机',
      placeholder: '如 MBP · 本机',
    },
    {
      key: 'remoteHosts',
      label: '远程 SSH 设备宿主机（每行：hostId | user@host | 显示名 | 可选t3HostId）',
      type: 'textarea',
      default: '',
      placeholder: 'macmini | user@macmini.local | Mac mini',
    },
    {
      key: 'defaultDevicePolicy',
      label: '新发现设备默认状态',
      type: 'select',
      default: 'all-enabled',
      options: [
        { label: '默认启用（按需将单个设备设为暂不可用或停用）', value: 'all-enabled' },
        { label: '仅显式启用的设备入池（精选白名单模式）', value: 'allowlist' },
      ],
    },
    ...(deviceTableRows.length > 0
      ? [
          {
            key: 'devices',
            label: '设备池（按 宿主 / 端维度 管理）',
            type: 'table',
            treeCheckColumn: 'enabled',
            rows: deviceTableRows,
            columns: [
              {
                key: 'enabled',
                label: '启用',
                type: 'boolean',
              },
              {
                key: 'alias',
                label: '别名',
                type: 'text',
                width: '104px',
                placeholder: '可选别名',
                editableWhen: { field: 'enabled', equals: true },
              },
              {
                key: 'paused',
                label: '暂不可用',
                type: 'boolean',
                editableWhen: { field: 'enabled', equals: true },
              },
              {
                key: 'reason',
                label: '原因',
                type: 'text',
                width: '104px',
                placeholder: '不可用原因',
                editableWhen: [
                  { field: 'enabled', equals: true },
                  { field: 'paused', equals: true },
                ],
              },
            ],
          },
        ]
      : []),
    {
      key: 'accounts',
      label: '并行隔离测试账号池（可选，每行：账号ID | 账号与环境说明）',
      type: 'textarea',
      default: '',
      placeholder: 'qa-1 | 测试账号 qa_01 / 密码 123456\nqa-2 | 测试账号 qa_02 / 密码 123456',
    },
    {
      key: 'allowPhysicalInAuto',
      label: '自动分配时允许使用真机',
      type: 'boolean',
      default: false,
    },
    {
      key: 'leaseTtlMinutes',
      label: '设备租约自动过期时长（分钟）',
      type: 'number',
      default: 180,
      advanced: true,
    },
    {
      key: 'sshTimeoutSec',
      label: 'SSH 扫描超时（秒）',
      type: 'number',
      default: 5,
      advanced: true,
    },
  ];

  return { values, optionsByKey: {}, params };
}

export function writeConfigForm(
  payload,
  { env = process.env, homeDir = os.homedir(), configPath = '', fs: fsImpl = fs } = {}
) {
  const { config: current } = readConfig({ env, homeDir, configPath, fs: fsImpl });
  const src = payload && typeof payload === 'object' ? payload : {};
  const existingLocal = current.hosts.find((h) => h.id === 'local') || { ...DEFAULT_LOCAL_HOST };
  const nextLocal = {
    ...existingLocal,
    label:
      typeof src.localLabel === 'string' && src.localLabel.trim()
        ? src.localLabel.trim()
        : existingLocal.label || '本机',
  };

  const nextHosts =
    src.remoteHosts !== undefined
      ? parseHostsText(src.remoteHosts, [nextLocal])
      : [nextLocal, ...current.hosts.filter((h) => h.id !== 'local')];

  const nextAccounts =
    src.accounts !== undefined ? parseAccountsText(src.accounts, current.accounts) : current.accounts;

  const nextPolicy =
    src.defaultDevicePolicy !== undefined && VALID_DEFAULT_DEVICE_POLICIES.has(src.defaultDevicePolicy)
      ? src.defaultDevicePolicy
      : current.defaultDevicePolicy;
  const defaultStatusForPolicy = nextPolicy === 'allowlist' ? 'disabled' : 'enabled';

  let nextDeviceSettings = { ...(current.deviceSettings || {}) };
  if (src.devices && typeof src.devices === 'object' && !Array.isArray(src.devices)) {
    for (const [devKey, rowVal] of Object.entries(src.devices)) {
      if (!devKey || !rowVal || typeof rowVal !== 'object') continue;
      let status = defaultStatusForPolicy;
      if (rowVal.enabled !== undefined) {
        if (!toBool(rowVal.enabled, false)) {
          status = 'disabled';
        } else {
          status = toBool(rowVal.paused, false) ? 'paused' : 'enabled';
        }
      } else if (VALID_DEVICE_STATUSES.has(rowVal.status)) {
        status = rowVal.status;
      }
      const alias = typeof rowVal.alias === 'string' ? rowVal.alias.trim() : '';
      const reason = status === 'paused' && typeof rowVal.reason === 'string' ? rowVal.reason.trim() : '';
      // Keep config compact: omit entries that match default status and have no custom alias/reason
      if (status === defaultStatusForPolicy && !alias && !reason) {
        delete nextDeviceSettings[devKey];
      } else {
        nextDeviceSettings[devKey] = {
          status,
          ...(alias ? { alias } : {}),
          ...(reason ? { reason } : {}),
        };
      }
    }
  }

  return writeConfig(
    {
      ...current,
      hosts: nextHosts,
      accounts: nextAccounts,
      defaultDevicePolicy: nextPolicy,
      deviceSettings: nextDeviceSettings,
      ...(src.allowPhysicalInAuto !== undefined
        ? { allowPhysicalInAuto: toBool(src.allowPhysicalInAuto, false) }
        : {}),
      ...(src.leaseTtlMinutes !== undefined ? { leaseTtlMinutes: Number(src.leaseTtlMinutes) } : {}),
      ...(src.sshTimeoutSec !== undefined ? { sshTimeoutSec: Number(src.sshTimeoutSec) } : {}),
    },
    { env, homeDir, configPath, fs: fsImpl }
  );
}
