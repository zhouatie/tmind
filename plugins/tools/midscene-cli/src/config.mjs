import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const VALID_RUNNERS = new Set(['auto', 'midscene', 'midscene-test']);

export const DEFAULT_CONFIG = {
  version: 1,
  modelBaseUrl: '',
  modelApiKey: '',
  modelName: '',
  modelFamily: '',
  defaultRunner: 'auto',
  defaultHeaded: false,
  defaultCache: true,
  defaultOpenReport: false,
  extraEnv: '',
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

export function getConfigPath(env = process.env, homeDir = os.homedir()) {
  const explicit =
    typeof env?.MIDSCENE_CLI_CONFIG === 'string' ? env.MIDSCENE_CLI_CONFIG.trim() : '';
  if (explicit) {
    return expandHome(explicit, homeDir);
  }
  const xdg = typeof env?.XDG_CONFIG_HOME === 'string' ? env.XDG_CONFIG_HOME.trim() : '';
  const baseDir = xdg ? expandHome(xdg, homeDir) : path.join(homeDir, '.config');
  return path.join(baseDir, 'midscene-cli', 'config.json');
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

export function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const runnerRaw =
    typeof src.defaultRunner === 'string' ? src.defaultRunner.trim().toLowerCase() : 'auto';
  return {
    version: 1,
    modelBaseUrl: typeof src.modelBaseUrl === 'string' ? src.modelBaseUrl.trim() : '',
    modelApiKey: typeof src.modelApiKey === 'string' ? src.modelApiKey.trim() : '',
    modelName: typeof src.modelName === 'string' ? src.modelName.trim() : '',
    modelFamily: typeof src.modelFamily === 'string' ? src.modelFamily.trim() : '',
    defaultRunner: VALID_RUNNERS.has(runnerRaw) ? runnerRaw : 'auto',
    defaultHeaded: toBool(src.defaultHeaded, false),
    defaultCache: toBool(src.defaultCache, true),
    defaultOpenReport: toBool(src.defaultOpenReport, false),
    extraEnv: typeof src.extraEnv === 'string' ? src.extraEnv.trim() : '',
  };
}

export function readConfig({ env = process.env, homeDir = os.homedir(), configPath } = {}) {
  const filePath = configPath || getConfigPath(env, homeDir);
  if (!fs.existsSync(filePath)) {
    return { path: filePath, exists: false, config: { ...DEFAULT_CONFIG } };
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    return { path: filePath, exists: true, config: normalizeConfig(parsed) };
  } catch {
    return { path: filePath, exists: false, config: { ...DEFAULT_CONFIG } };
  }
}

export function writeConfig(nextConfig, { env = process.env, homeDir = os.homedir(), configPath } = {}) {
  const filePath = configPath || getConfigPath(env, homeDir);
  const normalized = normalizeConfig(nextConfig);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, `${JSON.stringify(normalized, null, 2)}\n`, {
    encoding: 'utf-8',
    mode: 0o600,
  });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore chmod failures on filesystems that do not support POSIX permissions.
  }
  return { path: filePath, config: normalized };
}

export function parseKeyValueLines(raw) {
  const result = {};
  if (typeof raw !== 'string' || !raw.trim()) {
    return result;
  }
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    let trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('export ')) {
      trimmed = trimmed.slice('export '.length).trim();
    }
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = trimmed.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') {
        value = value.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      }
    } else {
      const commentIdx = value.indexOf(' #');
      if (commentIdx >= 0) {
        value = value.slice(0, commentIdx).trim();
      }
    }
    result[key] = value;
  }
  return result;
}

export function readProjectDotEnv(cwd) {
  if (!cwd) return {};
  const envPath = path.join(cwd, '.env');
  if (!fs.existsSync(envPath)) return {};
  try {
    return parseKeyValueLines(fs.readFileSync(envPath, 'utf-8'));
  } catch {
    return {};
  }
}

export function redactSecret(secret) {
  if (typeof secret !== 'string' || !secret.trim()) return '';
  const trimmed = secret.trim();
  if (trimmed.length <= 8) return '****';
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

export function resolveRuntimeEnv({
  config = DEFAULT_CONFIG,
  cwd = '',
  processEnv = process.env,
  overrides = {},
  runDir = '',
  cacheEnabled,
} = {}) {
  const merged = { ...processEnv };
  const dotEnv = readProjectDotEnv(cwd);
  const extraFromConfig = parseKeyValueLines(config.extraEnv || '');

  // Priority (low -> high): global config < project .env < existing process.env < explicit CLI overrides
  const applyIfUnset = (key, value) => {
    if (value === undefined || value === null) return;
    const str = String(value).trim();
    if (!str) return;
    if (!merged[key] || !String(merged[key]).trim()) {
      merged[key] = str;
    }
  };

  for (const [k, v] of Object.entries(dotEnv)) {
    applyIfUnset(k, v);
  }
  for (const [k, v] of Object.entries(extraFromConfig)) {
    applyIfUnset(k, v);
  }

  applyIfUnset('MIDSCENE_MODEL_BASE_URL', config.modelBaseUrl);
  applyIfUnset('MIDSCENE_MODEL_API_KEY', config.modelApiKey);
  applyIfUnset('MIDSCENE_MODEL_NAME', config.modelName);
  applyIfUnset('MIDSCENE_MODEL_FAMILY', config.modelFamily);

  const overrideMap = {
    MIDSCENE_MODEL_BASE_URL: overrides.modelBaseUrl,
    MIDSCENE_MODEL_API_KEY: overrides.modelApiKey,
    MIDSCENE_MODEL_NAME: overrides.modelName,
    MIDSCENE_MODEL_FAMILY: overrides.modelFamily,
  };
  for (const [k, v] of Object.entries(overrideMap)) {
    if (typeof v === 'string' && v.trim()) {
      merged[k] = v.trim();
    }
  }

  if (runDir && typeof runDir === 'string' && runDir.trim()) {
    merged.MIDSCENE_RUN_DIR = runDir.trim();
  }

  if (typeof cacheEnabled === 'boolean') {
    merged.MIDSCENE_CACHE = cacheEnabled ? 'true' : 'false';
  }

  const hasModelKey = Boolean(
    (merged.MIDSCENE_MODEL_API_KEY && String(merged.MIDSCENE_MODEL_API_KEY).trim()) ||
      (merged.OPENAI_API_KEY && String(merged.OPENAI_API_KEY).trim())
  );

  const summary = {
    MIDSCENE_MODEL_BASE_URL: merged.MIDSCENE_MODEL_BASE_URL || '',
    MIDSCENE_MODEL_API_KEY: redactSecret(merged.MIDSCENE_MODEL_API_KEY || merged.OPENAI_API_KEY || ''),
    MIDSCENE_MODEL_NAME: merged.MIDSCENE_MODEL_NAME || '',
    MIDSCENE_MODEL_FAMILY: merged.MIDSCENE_MODEL_FAMILY || '',
    MIDSCENE_RUN_DIR: merged.MIDSCENE_RUN_DIR || '',
    MIDSCENE_CACHE: merged.MIDSCENE_CACHE || '',
  };

  return {
    env: merged,
    hasModelKey,
    summary,
  };
}
