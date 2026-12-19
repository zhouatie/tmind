import path from 'node:path';
import { resolveToolSupervisorInvocation } from './tool-registry.js';
import type {
  InstalledTool,
  ToolExecutionMode,
  ToolManifest,
  ToolParamField,
  ToolParamOption,
  ToolParamVisibilityCondition,
  ToolSupervisorInvocationPolicy,
} from './types.js';

export interface ToolReferenceResolution {
  tool?: InstalledTool;
  ambiguous?: Array<{ id: string; name: string; category: string; mode: ToolExecutionMode }>;
  notFound?: boolean;
}

export interface PlannedToolParamField {
  key: string;
  label: string;
  type: ToolParamField['type'];
  required: boolean;
  advanced: boolean;
  default?: ToolParamField['default'];
  placeholder?: string;
  options?: ToolParamOption[];
  hasDynamicOptions?: boolean;
  value?: unknown;
}

export interface PlannedMissingToolParam {
  key: string;
  label: string;
  type: ToolParamField['type'];
  placeholder?: string;
  options?: ToolParamOption[];
}

export interface PlannedToolSummary {
  id: string;
  name: string;
  description?: string;
  category: string;
  mode: ToolExecutionMode;
  scope: InstalledTool['scope'];
  available?: boolean;
  capabilities?: string[];
  hasFollowUp: boolean;
  followUpPlaceholder?: string;
  hasCleanup: boolean;
  cleanupResourceLabel?: string;
  hasConfigure: boolean;
  supervisorInvocation: ToolSupervisorInvocationPolicy;
  allowSupervisorContinue?: boolean;
  checkCommand?: string;
  installCommand?: string;
}

export interface StandaloneToolRunPlan {
  ready: boolean;
  runnable: boolean;
  unrunnableReason?: string;
  requiresConfirmation: boolean;
  tool: PlannedToolSummary;
  cwd?: string;
  baseContext: Record<string, string>;
  resolvedParams: Record<string, unknown>;
  visibleParams: PlannedToolParamField[];
  missingParams: PlannedMissingToolParam[];
}

const MUSTACHE_RE = /\{\{\s*([^}]+?)\s*\}\}/g;

function hasNonEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.length > 0;
  return String(value).trim().length > 0;
}

function stripFilter(rawCandidate: string): { isLiteral: boolean; literal: string; keyExpr: string } {
  const trimmed = rawCandidate.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return { isLiteral: true, literal: trimmed.slice(1, -1), keyExpr: '' };
  }
  const colonIdx = trimmed.indexOf(':');
  const keyExpr = colonIdx > 0 ? trimmed.slice(colonIdx + 1).trim() : trimmed;
  return { isLiteral: false, literal: '', keyExpr };
}

function matchesVisibilityCondition(
  cond: ToolParamVisibilityCondition,
  values: Record<string, unknown>
): boolean {
  const actual = values[cond.field];
  if (cond.equals !== undefined && actual !== cond.equals) return false;
  if (cond.notEquals !== undefined && actual === cond.notEquals) return false;
  if (Array.isArray(cond.in) && !cond.in.includes(actual as string | number | boolean)) {
    return false;
  }
  if (Array.isArray(cond.notIn) && cond.notIn.includes(actual as string | number | boolean)) {
    return false;
  }
  return true;
}

function isParamFieldVisible(
  field: ToolParamField,
  values: Record<string, unknown>
): boolean {
  if (!field.visibleWhen) return true;
  const list = Array.isArray(field.visibleWhen) ? field.visibleWhen : [field.visibleWhen];
  return list.every((cond) => matchesVisibilityCondition(cond, values));
}

function isParamSatisfiedByContextFallback(
  command: string,
  paramKey: string,
  availableContextKeys: Set<string>
): boolean {
  if (availableContextKeys.size === 0) return false;
  const targetExpr = `params.${paramKey}`;
  let matchedAny = false;
  MUSTACHE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = MUSTACHE_RE.exec(command)) !== null) {
    const candidates = match[1].split('||').map(stripFilter);
    const refsParam = candidates.some((c) => !c.isLiteral && c.keyExpr === targetExpr);
    if (!refsParam) continue;
    matchedAny = true;

    const hasSatisfiedFallback = candidates.some((c) => {
      if (c.isLiteral) return c.literal.trim().length > 0;
      if (c.keyExpr.startsWith('context.')) {
        const ctxKey = c.keyExpr.slice('context.'.length).trim();
        return Boolean(ctxKey) && availableContextKeys.has(ctxKey);
      }
      return false;
    });

    if (!hasSatisfiedFallback) return false;
  }

  return matchedAny;
}

export function coerceToolParamValue(field: ToolParamField, rawValue: unknown): unknown {
  if (rawValue === undefined || rawValue === null) {
    return rawValue;
  }
  if (field.type === 'boolean') {
    if (typeof rawValue === 'boolean') return rawValue;
    if (typeof rawValue === 'string') {
      const lower = rawValue.trim().toLowerCase();
      if (lower === 'true' || lower === '1' || lower === 'yes') return true;
      if (lower === 'false' || lower === '0' || lower === 'no') return false;
    }
    return rawValue;
  }
  if (field.type === 'number') {
    if (typeof rawValue === 'number') return rawValue;
    if (typeof rawValue === 'string') {
      const trimmed = rawValue.trim();
      if (trimmed) {
        const parsed = Number(trimmed);
        if (Number.isFinite(parsed)) return parsed;
      }
    }
    return rawValue;
  }
  if (field.type === 'multiselect') {
    if (Array.isArray(rawValue)) return rawValue;
    if (typeof rawValue === 'string') {
      const trimmed = rawValue.trim();
      if (!trimmed) return [];
      if (trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) return parsed;
        } catch {
          // fallback to comma split
        }
      }
      return trimmed
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  return rawValue;
}

export function isToolRunnableStandalone(manifest: Pick<ToolManifest, 'mode'>): boolean {
  return manifest.mode === 'oneshot' || manifest.mode === 'daemon';
}

export function resolveToolReference(
  tools: readonly InstalledTool[],
  rawRef: string
): ToolReferenceResolution {
  const ref = String(rawRef || '').trim();
  if (!ref) {
    return { notFound: true };
  }

  const toCandidate = (t: InstalledTool) => ({
    id: t.manifest.id,
    name: t.manifest.name,
    category: t.manifest.category,
    mode: t.manifest.mode,
  });

  const exactId = tools.find((t) => t.manifest.id === ref);
  if (exactId) return { tool: exactId };

  const lower = ref.toLowerCase();
  const ciId = tools.filter((t) => t.manifest.id.toLowerCase() === lower);
  if (ciId.length === 1) return { tool: ciId[0] };
  if (ciId.length > 1) return { ambiguous: ciId.map(toCandidate) };

  const exactName = tools.filter((t) => t.manifest.name === ref);
  if (exactName.length === 1) return { tool: exactName[0] };
  if (exactName.length > 1) return { ambiguous: exactName.map(toCandidate) };

  const ciName = tools.filter((t) => t.manifest.name.toLowerCase() === lower);
  if (ciName.length === 1) return { tool: ciName[0] };
  if (ciName.length > 1) return { ambiguous: ciName.map(toCandidate) };

  const partial = tools.filter(
    (t) =>
      t.manifest.id.toLowerCase().includes(lower) ||
      t.manifest.name.toLowerCase().includes(lower)
  );
  if (partial.length === 1) return { tool: partial[0] };
  if (partial.length > 1) return { ambiguous: partial.map(toCandidate) };

  return { notFound: true };
}

export function planStandaloneToolRun(
  tool: InstalledTool,
  options: {
    cwd?: string;
    params?: Record<string, unknown>;
    baseContext?: Record<string, string>;
    optionsByKey?: Record<string, ToolParamOption[]>;
  } = {}
): StandaloneToolRunPlan {
  const { manifest } = tool;
  const baseContext: Record<string, string> = {};
  if (
    options.baseContext &&
    typeof options.baseContext === 'object' &&
    !Array.isArray(options.baseContext)
  ) {
    for (const [k, v] of Object.entries(options.baseContext)) {
      if (v === undefined || v === null) continue;
      const trimmed = String(v).trim();
      if (trimmed) {
        baseContext[k] = trimmed;
      }
    }
  }
  const rawCwd =
    typeof options.cwd === 'string' && options.cwd.trim()
      ? options.cwd.trim()
      : baseContext.cwd || undefined;
  const resolvedCwd = rawCwd ? path.resolve(rawCwd) : undefined;
  if (resolvedCwd) {
    baseContext.cwd = resolvedCwd;
  }
  const availableContextKeys = new Set(Object.keys(baseContext));

  const runnable = isToolRunnableStandalone(manifest);
  let unrunnableReason: string | undefined;
  if (manifest.mode === 'config') {
    unrunnableReason = `工具 "${manifest.id}" 为配置型插件（mode=config），不能直接执行，请通过 tmind Web 端配置弹窗或对应配置命令修改。`;
  } else if (manifest.mode === 'supervisor') {
    unrunnableReason = `工具 "${manifest.id}" 为监工插件（mode=supervisor），仅用于工作流监工，不支持独立执行。`;
  }

  const declaredParams = Array.isArray(manifest.params) ? manifest.params : [];
  const fieldsByKey = new Map(declaredParams.map((f) => [f.key, f]));

  const resolvedParams: Record<string, unknown> = {};
  for (const field of declaredParams) {
    if (field.default !== undefined) {
      resolvedParams[field.key] = field.default;
    }
  }

  if (options.params && typeof options.params === 'object' && !Array.isArray(options.params)) {
    for (const [key, rawVal] of Object.entries(options.params)) {
      if (rawVal === undefined) continue;
      const field = fieldsByKey.get(key);
      resolvedParams[key] = field ? coerceToolParamValue(field, rawVal) : rawVal;
    }
  }

  const visibleParams: PlannedToolParamField[] = [];
  const missingParams: PlannedMissingToolParam[] = [];
  const optionsByKey = options.optionsByKey || {};

  for (const field of declaredParams) {
    if (!isParamFieldVisible(field, resolvedParams)) continue;
    const dynamicOptions = optionsByKey[field.key];
    const effectiveOptions =
      Array.isArray(dynamicOptions) && dynamicOptions.length > 0
        ? dynamicOptions
        : field.options;
    const value = resolvedParams[field.key];

    visibleParams.push({
      key: field.key,
      label: field.label,
      type: field.type,
      required: Boolean(field.required),
      advanced: Boolean(field.advanced),
      ...(field.default !== undefined ? { default: field.default } : {}),
      ...(field.placeholder ? { placeholder: field.placeholder } : {}),
      ...(effectiveOptions && effectiveOptions.length > 0 ? { options: effectiveOptions } : {}),
      ...(field.optionsCommand ? { hasDynamicOptions: true } : {}),
      ...(value !== undefined ? { value } : {}),
    });

    if (
      field.required &&
      !hasNonEmptyValue(value) &&
      !isParamSatisfiedByContextFallback(manifest.command || '', field.key, availableContextKeys)
    ) {
      missingParams.push({
        key: field.key,
        label: field.label,
        type: field.type,
        ...(field.placeholder ? { placeholder: field.placeholder } : {}),
        ...(effectiveOptions && effectiveOptions.length > 0 ? { options: effectiveOptions } : {}),
      });
    }
  }

  const supervisorInvocation = resolveToolSupervisorInvocation(manifest);
  const requiresConfirmation =
    manifest.supervisorInvocation === 'confirm' || manifest.allowSupervisorContinue === false;

  const ready = runnable && tool.available !== false && missingParams.length === 0;

  return {
    ready,
    runnable,
    ...(unrunnableReason ? { unrunnableReason } : {}),
    requiresConfirmation,
    tool: {
      id: manifest.id,
      name: manifest.name,
      ...(manifest.description ? { description: manifest.description } : {}),
      category: manifest.category,
      mode: manifest.mode,
      scope: tool.scope,
      ...(tool.available !== undefined ? { available: tool.available } : {}),
      ...(manifest.capabilities?.length ? { capabilities: manifest.capabilities } : {}),
      hasFollowUp: Boolean(manifest.followUp),
      ...(manifest.followUp?.placeholder
        ? { followUpPlaceholder: manifest.followUp.placeholder }
        : {}),
      hasCleanup: Boolean(manifest.cleanup),
      ...(manifest.cleanup?.resourceLabel
        ? { cleanupResourceLabel: manifest.cleanup.resourceLabel }
        : {}),
      hasConfigure: Boolean(manifest.configure),
      supervisorInvocation,
      ...(manifest.allowSupervisorContinue !== undefined
        ? { allowSupervisorContinue: manifest.allowSupervisorContinue }
        : {}),
      ...(manifest.checkCommand ? { checkCommand: manifest.checkCommand } : {}),
      ...(manifest.installCommand ? { installCommand: manifest.installCommand } : {}),
    },
    ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
    baseContext,
    resolvedParams,
    visibleParams,
    missingParams,
  };
}
