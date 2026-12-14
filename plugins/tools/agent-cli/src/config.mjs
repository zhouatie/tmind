import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const VALID_BACKENDS = new Set(['auto', 't3', 'claude', 'codex', 'custom']);

export const BUILTIN_CONFIG = {
  version: 1,
  defaultProfile: 'balanced',
  profiles: {
    fast: {
      label: '轻量快速（Commit / 摘要）',
      backend: 'auto',
      provider: '',
      model: '',
      options: {},
    },
    balanced: {
      label: '均衡（任务起草 / 测试用例）',
      backend: 'auto',
      provider: '',
      model: '',
      options: {},
    },
    coding: {
      label: '强推理（代码开发 / 解冲突）',
      backend: 'auto',
      provider: '',
      model: '',
      options: {},
    },
  },
  callerDefaults: {
    'git-commit': 'fast',
    'git-merge': 'coding',
    'midscene': 'balanced',
    't3-thread': 'coding',
    't3-session': 'coding',
  },
};

export function getBackendsDir(configPath) {
  return path.join(path.dirname(configPath), 'backends');
}

function normalizeBackendModelEntry(entry) {
  if (typeof entry === 'string') {
    const v = entry.trim();
    return v ? { value: v, label: v } : null;
  }
  if (!entry || typeof entry !== 'object') return null;
  const value = typeof entry.value === 'string' ? entry.value.trim() : '';
  if (!value) return null;
  const label = typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : value;
  return { value, label };
}

export function normalizeRegisteredBackend(id, raw) {
  const key = String(id || '').trim().toLowerCase();
  if (!key || VALID_BACKENDS.has(key) || !/^[a-z0-9][a-z0-9-_]*$/.test(key)) {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : key;
  const command = typeof raw.command === 'string' ? raw.command.trim() : '';
  const checkCommand = typeof raw.checkCommand === 'string' ? raw.checkCommand.trim() : '';
  const models = Array.isArray(raw.models)
    ? raw.models.map(normalizeBackendModelEntry).filter(Boolean)
    : [];
  const optionKey = typeof raw.optionKey === 'string' ? raw.optionKey.trim() : '';
  const rawOutputFormat =
    typeof raw.outputFormat === 'string' ? raw.outputFormat.trim().toLowerCase() : '';
  const outputFormat =
    rawOutputFormat === 'json' || rawOutputFormat === 'text' ? rawOutputFormat : '';
  return {
    id: key,
    label,
    ...(command ? { command } : {}),
    ...(checkCommand ? { checkCommand } : {}),
    ...(optionKey ? { optionKey } : {}),
    ...(outputFormat ? { outputFormat } : {}),
    models,
  };
}

export function loadRegisteredBackends(configPath, inlineBackends = null, fsImpl = fs) {
  const result = {};
  const dir = getBackendsDir(configPath);
  if (fsImpl.existsSync(dir)) {
    try {
      const entries = fsImpl.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        try {
          const parsed = JSON.parse(fsImpl.readFileSync(path.join(dir, entry.name), 'utf-8'));
          const fallbackId = entry.name.replace(/\.json$/i, '');
          const normalized = normalizeRegisteredBackend(parsed?.id || fallbackId, parsed);
          if (normalized) {
            result[normalized.id] = normalized;
          }
        } catch {
          // ignore malformed drop-in backend files
        }
      }
    } catch {
      // ignore unreadable directory
    }
  }
  if (inlineBackends && typeof inlineBackends === 'object' && !Array.isArray(inlineBackends)) {
    for (const [id, raw] of Object.entries(inlineBackends)) {
      const normalized = normalizeRegisteredBackend(id, raw);
      if (normalized) {
        result[normalized.id] = normalized;
      }
    }
  }
  return result;
}

export function isValidBackendName(name, extraBackends = null) {
  const normalized = String(name || '').trim().toLowerCase();
  if (!normalized) return false;
  if (VALID_BACKENDS.has(normalized)) return true;
  if (extraBackends instanceof Set) return extraBackends.has(normalized);
  if (extraBackends && typeof extraBackends === 'object') {
    return Object.prototype.hasOwnProperty.call(extraBackends, normalized);
  }
  return false;
}

export function getConfigPath(env = process.env, homeDir = os.homedir()) {
  const explicit = typeof env?.AGENT_CLI_CONFIG === 'string' ? env.AGENT_CLI_CONFIG.trim() : '';
  if (explicit) {
    return expandHome(explicit, homeDir);
  }
  const xdg = typeof env?.XDG_CONFIG_HOME === 'string' ? env.XDG_CONFIG_HOME.trim() : '';
  const baseDir = xdg ? expandHome(xdg, homeDir) : path.join(homeDir, '.config');
  return path.join(baseDir, 'agent-cli', 'config.json');
}

export function expandHome(rawPath, homeDir = os.homedir()) {
  if (!rawPath || typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

function normalizeOptions(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim();
    if (!key || v === undefined || v === null) continue;
    const val = String(v).trim();
    if (val !== '') {
      out[key] = val;
    }
  }
  return out;
}

function normalizeProfile(name, raw, fallback = {}, extraBackends = null) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const backendRaw =
    typeof src.backend === 'string' && src.backend.trim()
      ? src.backend.trim().toLowerCase()
      : fallback.backend || 'auto';
  const backend = isValidBackendName(backendRaw, extraBackends) ? backendRaw : 'auto';
  return {
    label:
      typeof src.label === 'string' && src.label.trim()
        ? src.label.trim()
        : fallback.label || name,
    backend,
    provider:
      typeof src.provider === 'string'
        ? src.provider.trim()
        : fallback.provider || '',
    model:
      typeof src.model === 'string'
        ? src.model.trim()
        : fallback.model || '',
    options: {
      ...(fallback.options || {}),
      ...normalizeOptions(src.options),
    },
    ...(typeof src.command === 'string' && src.command.trim()
      ? { command: src.command.trim() }
      : {}),
  };
}

function normalizeCallerOverride(raw, extraBackends = null) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const backendRaw =
    typeof raw.backend === 'string' ? raw.backend.trim().toLowerCase() : '';
  const backend = isValidBackendName(backendRaw, extraBackends) ? backendRaw : '';
  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : '';
  const model = typeof raw.model === 'string' ? raw.model.trim() : '';
  const options = normalizeOptions(raw.options);
  if (!backend && !provider && !model && Object.keys(options).length === 0) {
    return null;
  }
  return {
    ...(backend ? { backend } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(Object.keys(options).length > 0 ? { options } : {}),
  };
}

export function mergeWithBuiltinConfig(rawUserConfig, extraBackends = null) {
  const user =
    rawUserConfig && typeof rawUserConfig === 'object' && !Array.isArray(rawUserConfig)
      ? rawUserConfig
      : {};

  const inlineBackends = {};
  if (user.backends && typeof user.backends === 'object' && !Array.isArray(user.backends)) {
    for (const [id, rawBackend] of Object.entries(user.backends)) {
      const normalized = normalizeRegisteredBackend(id, rawBackend);
      if (normalized) {
        inlineBackends[normalized.id] = normalized;
      }
    }
  }

  const allExtraBackends = {
    ...(extraBackends && typeof extraBackends === 'object' && !(extraBackends instanceof Set)
      ? extraBackends
      : {}),
    ...inlineBackends,
  };
  const validExtraSet = new Set([
    ...Object.keys(allExtraBackends),
    ...(extraBackends instanceof Set ? Array.from(extraBackends) : []),
  ]);

  const profiles = {};
  for (const [name, builtinProfile] of Object.entries(BUILTIN_CONFIG.profiles)) {
    profiles[name] = normalizeProfile(name, user.profiles?.[name], builtinProfile, validExtraSet);
  }
  if (user.profiles && typeof user.profiles === 'object' && !Array.isArray(user.profiles)) {
    for (const [name, rawProfile] of Object.entries(user.profiles)) {
      const key = String(name || '').trim();
      if (!key || profiles[key]) continue;
      profiles[key] = normalizeProfile(key, rawProfile, {}, validExtraSet);
    }
  }

  const callerDefaults = { ...BUILTIN_CONFIG.callerDefaults };
  if (
    user.callerDefaults &&
    typeof user.callerDefaults === 'object' &&
    !Array.isArray(user.callerDefaults)
  ) {
    for (const [caller, profileName] of Object.entries(user.callerDefaults)) {
      const k = String(caller || '').trim();
      const v = typeof profileName === 'string' ? profileName.trim() : '';
      if (k && v) {
        callerDefaults[k] = v;
      }
    }
  }

  const callerOverrides = {};
  if (
    user.callerOverrides &&
    typeof user.callerOverrides === 'object' &&
    !Array.isArray(user.callerOverrides)
  ) {
    for (const [caller, rawOverride] of Object.entries(user.callerOverrides)) {
      const k = String(caller || '').trim();
      if (!k) continue;
      const normalizedOverride = normalizeCallerOverride(rawOverride, validExtraSet);
      if (normalizedOverride) {
        callerOverrides[k] = normalizedOverride;
      }
    }
  }

  const defaultProfile =
    typeof user.defaultProfile === 'string' && user.defaultProfile.trim()
      ? user.defaultProfile.trim()
      : BUILTIN_CONFIG.defaultProfile;

  const defaultBackendRaw =
    typeof user.defaultBackend === 'string' ? user.defaultBackend.trim().toLowerCase() : '';
  const defaultBackend = isValidBackendName(defaultBackendRaw, validExtraSet)
    ? defaultBackendRaw
    : '';

  const defaultProvider =
    typeof user.defaultProvider === 'string' ? user.defaultProvider.trim() : '';

  return {
    version: 1,
    defaultProfile,
    ...(defaultBackend ? { defaultBackend } : {}),
    ...(defaultProvider ? { defaultProvider } : {}),
    ...(Object.keys(inlineBackends).length > 0 ? { backends: inlineBackends } : {}),
    profiles,
    callerDefaults,
    ...(Object.keys(callerOverrides).length > 0 ? { callerOverrides } : {}),
  };
}

export function loadConfig(options = {}) {
  const fsImpl = options.fs || fs;
  const env = options.env || process.env;
  const homeDir = options.homeDir || os.homedir();
  const configPath = options.configPath || getConfigPath(env, homeDir);

  if (!fsImpl.existsSync(configPath)) {
    const registeredBackends = loadRegisteredBackends(configPath, null, fsImpl);
    return {
      configPath,
      exists: false,
      config: mergeWithBuiltinConfig(null, registeredBackends),
      registeredBackends,
    };
  }

  let parsed;
  try {
    const raw = fsImpl.readFileSync(configPath, 'utf-8');
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `读取配置文件失败 (${configPath}): ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const registeredBackends = loadRegisteredBackends(configPath, parsed?.backends, fsImpl);
  return {
    configPath,
    exists: true,
    config: mergeWithBuiltinConfig(parsed, registeredBackends),
    registeredBackends,
  };
}

export function saveConfig(configPath, config, fsImpl = fs, extraBackends = null) {
  const registeredBackends =
    extraBackends || loadRegisteredBackends(configPath, config?.backends, fsImpl);
  const normalized = mergeWithBuiltinConfig(config, registeredBackends);
  fsImpl.mkdirSync(path.dirname(configPath), { recursive: true });
  fsImpl.writeFileSync(configPath, `${JSON.stringify(normalized, null, 2)}\n`, 'utf-8');
  return normalized;
}

/**
 * Parse a model specification such as:
 *   - "gemini-4-neon"                  -> { provider: "", model: "gemini-4-neon" }
 *   - "antigravity_2/gemini-4-neon"    -> { provider: "antigravity_2", model: "gemini-4-neon" }
 *   - "claude:haiku"                   -> { backend: "claude", provider: "", model: "haiku" }
 *   - "t3:antigravity_2/gemini-4-neon" -> { backend: "t3", provider: "antigravity_2", model: "gemini-4-neon" }
 */
export function parseModelSpec(
  rawModel,
  explicitProvider = '',
  explicitBackend = '',
  extraBackends = null
) {
  const trimmed = typeof rawModel === 'string' ? rawModel.trim() : '';
  const providerOut = typeof explicitProvider === 'string' ? explicitProvider.trim() : '';
  const backendOut = typeof explicitBackend === 'string' ? explicitBackend.trim().toLowerCase() : '';

  if (!trimmed) {
    return { backend: backendOut, provider: providerOut, model: '' };
  }

  let working = trimmed;
  let parsedBackend = backendOut;

  // Support optional backend prefix: "t3:...", "claude:...", "codex:...", or registered "<backend>:..."
  const colonIdx = working.indexOf(':');
  if (!parsedBackend && colonIdx > 0) {
    const maybeBackend = working.slice(0, colonIdx).trim().toLowerCase();
    if (
      maybeBackend === 't3' ||
      maybeBackend === 'claude' ||
      maybeBackend === 'codex' ||
      (maybeBackend !== 'auto' &&
        maybeBackend !== 'custom' &&
        isValidBackendName(maybeBackend, extraBackends))
    ) {
      parsedBackend = maybeBackend;
      working = working.slice(colonIdx + 1).trim();
    }
  }

  // Split "provider/model" when provider not explicitly specified and backend is t3/auto/unset
  if (!providerOut && (!parsedBackend || parsedBackend === 't3' || parsedBackend === 'auto')) {
    const slashIdx = working.indexOf('/');
    if (slashIdx > 0 && slashIdx < working.length - 1) {
      return {
        backend: parsedBackend,
        provider: working.slice(0, slashIdx).trim(),
        model: working.slice(slashIdx + 1).trim(),
      };
    }
  }

  return {
    backend: parsedBackend,
    provider: providerOut,
    model: working,
  };
}

export function resolveExecutionConfig(
  flags = {},
  configInput = null,
  env = process.env,
  extraBackends = null
) {
  const registeredBackends = {
    ...(configInput?.backends && typeof configInput.backends === 'object' ? configInput.backends : {}),
    ...(extraBackends && typeof extraBackends === 'object' && !(extraBackends instanceof Set)
      ? extraBackends
      : {}),
  };
  const config = configInput
    ? mergeWithBuiltinConfig(configInput, registeredBackends)
    : mergeWithBuiltinConfig(null, registeredBackends);
  const caller = typeof flags.caller === 'string' ? flags.caller.trim() : '';

  const rawRequestedProfile = typeof flags.profile === 'string' ? flags.profile.trim() : '';
  const normalizedRequestedProfile =
    rawRequestedProfile === 'default' || rawRequestedProfile === 'auto'
      ? ''
      : rawRequestedProfile;

  const envProfile =
    typeof env?.AGENT_PROFILE === 'string' ? env.AGENT_PROFILE.trim() : '';

  let profileName = normalizedRequestedProfile;
  let profileSource = 'flag';

  if (!profileName && envProfile && envProfile !== 'default' && envProfile !== 'auto') {
    profileName = envProfile;
    profileSource = 'env';
  }
  if (!profileName && caller && config.callerDefaults?.[caller]) {
    profileName = config.callerDefaults[caller];
    profileSource = 'callerDefault';
  }
  if (!profileName) {
    profileName = config.defaultProfile || 'balanced';
    profileSource = 'defaultProfile';
  }

  const profileCfg = config.profiles[profileName];
  if (!profileCfg) {
    const available = Object.keys(config.profiles).join(', ');
    if (normalizedRequestedProfile) {
      throw new Error(`未找到模型档位 "${profileName}"（可用档位: ${available}）`);
    }
  }

  const resolvedProfile = profileCfg || {
    label: profileName,
    backend: 'auto',
    provider: '',
    model: '',
    options: {},
  };

  const explicitBackendRaw =
    typeof flags.backend === 'string' ? flags.backend.trim().toLowerCase() : '';
  const explicitBackend =
    explicitBackendRaw && explicitBackendRaw !== 'agent' ? explicitBackendRaw : '';
  const envBackend =
    typeof env?.AGENT_BACKEND === 'string' ? env.AGENT_BACKEND.trim().toLowerCase() : '';

  const flagModelRaw = typeof flags.model === 'string' ? flags.model.trim() : '';
  const flagProviderRaw = typeof flags.provider === 'string' ? flags.provider.trim() : '';
  const envModelRaw = typeof env?.AGENT_MODEL === 'string' ? env.AGENT_MODEL.trim() : '';
  const envProviderRaw = typeof env?.AGENT_PROVIDER === 'string' ? env.AGENT_PROVIDER.trim() : '';

  const parsedFlagSpec = parseModelSpec(
    flagModelRaw,
    flagProviderRaw,
    explicitBackend,
    registeredBackends
  );
  const parsedEnvSpec = !flagModelRaw && envModelRaw
    ? parseModelSpec(envModelRaw, envProviderRaw, envBackend, registeredBackends)
    : { backend: envBackend, provider: envProviderRaw, model: '' };

  const rawCallerOverride =
    caller && config.callerOverrides?.[caller] ? config.callerOverrides[caller] : null;
  const callerOverrideApplies =
    Boolean(rawCallerOverride) && profileSource !== 'flag' && profileSource !== 'env';

  const callerOverrideBackendMatches =
    callerOverrideApplies &&
    (!explicitBackend ||
      explicitBackend === 'auto' ||
      !rawCallerOverride.backend ||
      rawCallerOverride.backend === 'auto' ||
      rawCallerOverride.backend === explicitBackend);

  const effectiveBackendBeforeFlag =
    (callerOverrideBackendMatches && rawCallerOverride.backend) ||
    resolvedProfile.backend ||
    config.defaultBackend ||
    'auto';

  // Only inherit profile's provider/model/options if the effective backend is compatible with the profile's backend
  const profileBackendMatches =
    (!explicitBackend ||
      explicitBackend === 'auto' ||
      resolvedProfile.backend === 'auto' ||
      resolvedProfile.backend === explicitBackend) &&
    (!callerOverrideBackendMatches ||
      !rawCallerOverride.backend ||
      resolvedProfile.backend === rawCallerOverride.backend);

  const callerHasOwnModel = Boolean(callerOverrideBackendMatches && rawCallerOverride.model);
  const callerSameAsProfileModel =
    !callerHasOwnModel ||
    (rawCallerOverride.model === resolvedProfile.model &&
      (!rawCallerOverride.provider || rawCallerOverride.provider === resolvedProfile.provider));

  const baseBackend = effectiveBackendBeforeFlag;

  let backend =
    parsedFlagSpec.backend ||
    parsedEnvSpec.backend ||
    baseBackend;

  if (!isValidBackendName(backend, registeredBackends)) {
    const validList = [...Array.from(VALID_BACKENDS), ...Object.keys(registeredBackends)];
    throw new Error(
      `不支持的 backend "${backend}"（可选: ${validList.join(', ')}）`
    );
  }

  const baseModel = callerHasOwnModel
    ? rawCallerOverride.model
    : profileBackendMatches
      ? resolvedProfile.model
      : '';

  const baseProvider = callerHasOwnModel
    ? rawCallerOverride.provider || ''
    : (callerOverrideBackendMatches && rawCallerOverride.provider) ||
      (profileBackendMatches ? resolvedProfile.provider : '') ||
      '';

  const baseProfileOptions =
    profileBackendMatches && callerSameAsProfileModel
      ? normalizeOptions(resolvedProfile.options)
      : {};
  const baseOptions = callerOverrideBackendMatches
    ? {
        ...baseProfileOptions,
        ...normalizeOptions(rawCallerOverride.options),
      }
    : profileBackendMatches
      ? normalizeOptions(resolvedProfile.options)
      : {};

  const modelOverridden = Boolean(parsedFlagSpec.model || parsedEnvSpec.model);
  const providerOverridden = Boolean(parsedFlagSpec.provider || parsedEnvSpec.provider);

  const model =
    parsedFlagSpec.model ||
    parsedEnvSpec.model ||
    baseModel ||
    '';

  const allowDefaultProvider = backend === 't3' || backend === 'auto';
  const provider =
    parsedFlagSpec.provider ||
    parsedEnvSpec.provider ||
    baseProvider ||
    (allowDefaultProvider ? config.defaultProvider : '') ||
    '';

  const flagOptions = normalizeOptions(flags.options);
  const hasFlagOptions = Object.keys(flagOptions).length > 0;

  // If the caller explicitly overrode the model to a different model without passing --option,
  // do not carry over potentially model-specific options (e.g. effort vs reasoningEffort) from the profile/override.
  const sameAsBaseModel =
    !modelOverridden ||
    (model === baseModel && (!providerOverridden || provider === baseProvider));

  const inheritedOptions = sameAsBaseModel ? baseOptions : {};

  const options = {
    ...inheritedOptions,
    ...(hasFlagOptions ? flagOptions : {}),
  };

  const registeredBackend = registeredBackends[backend] || null;
  const customCmd =
    (typeof flags.customCmd === 'string' && flags.customCmd.trim()) ||
    (profileBackendMatches && resolvedProfile.command ? resolvedProfile.command : '') ||
    (registeredBackend?.command ? registeredBackend.command : '') ||
    '';

  return {
    caller,
    profile: profileName,
    profileLabel: resolvedProfile.label || profileName,
    profileSource,
    backend,
    provider,
    model,
    options,
    customCmd,
    ...(registeredBackend ? { registeredBackend } : {}),
  };
}
