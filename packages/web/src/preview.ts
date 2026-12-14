import type { ToolManifest, ToolParamField } from './types';

function shellEscapePreview(value: string): string {
  if (value.length === 0) {
    return "''";
  }
  if (
    (value.startsWith('<') && value.endsWith('>')) ||
    /^[A-Za-z0-9_./:@+=,-]+$/.test(value)
  ) {
    return value;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function basenamePosix(value: string): string {
  const normalized = value.replace(/\/+$/, '');
  if (!normalized) {
    return value ? '/' : '';
  }
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

export function formatToolMode(mode: ToolManifest['mode']): string {
  if (mode === 'daemon') return '后台常驻';
  if (mode === 'config') return '配置工具';
  if (mode === 'supervisor') return '监工插件';
  return '单次执行';
}

export function formatCwdLabel(cwd?: string): string | null {
  if (!cwd || !cwd.trim()) {
    return null;
  }
  return basenamePosix(cwd.trim());
}

export function formatToolMeta(
  manifest: ToolManifest,
  context: Record<string, string> = {}
): string {
  const parts = [formatToolMode(manifest.mode)];
  const cwdLabel = formatCwdLabel(context.cwd);
  if (cwdLabel) {
    parts.push(cwdLabel);
  }
  return parts.join(' · ');
}

export function renderCommandPreview(
  manifest: ToolManifest,
  context: Record<string, string> = {},
  values?: Record<string, unknown>,
  workflowInputs?: ToolParamField[],
  inputValues?: Record<string, unknown>
): string {
  const inputsMap: Record<string, string> = {};
  for (const field of workflowInputs || []) {
    const raw =
      inputValues && inputValues[field.key] !== undefined
        ? inputValues[field.key]
        : field.default;
    const str =
      raw === undefined || raw === null
        ? ''
        : typeof raw === 'boolean'
          ? raw
            ? 'true'
            : ''
          : String(raw);
    inputsMap[field.key] = str.trim() ? str : `<${field.label || field.key}>`;
  }

  const resolveParamTokens = (raw: string): string =>
    raw
      .replace(/\{\{\s*inputs\.([^}]+?)\s*\}\}/g, (_m, key: string) => {
        const k = key.trim();
        return inputsMap[k] ?? `<${k}>`;
      })
      .replace(/\{\{\s*context\.([^}]+?)\s*\}\}/g, (_m, key: string) => {
        const k = key.trim();
        const val = context[k];
        if (val && val.trim()) {
          return val.trim();
        }
        return k === 'cwd' ? '<上游目录>' : `<${k}>`;
      });

  const paramsMap: Record<string, string> = {};
  for (const field of manifest.params || []) {
    const rawVal = values !== undefined ? values[field.key] : field.default;
    const str =
      rawVal === undefined || rawVal === null
        ? ''
        : typeof rawVal === 'boolean'
          ? rawVal
            ? 'true'
            : ''
          : resolveParamTokens(String(rawVal));

    if (str.trim()) {
      paramsMap[field.key] = str;
    } else if (field.required) {
      paramsMap[field.key] = `<${field.label}>`;
    } else {
      paramsMap[field.key] = '';
    }
  }

  const lookup = (expr: string): string => {
    const dot = expr.indexOf('.');
    if (dot < 0) return '';
    const root = expr.slice(0, dot);
    const key = expr.slice(dot + 1);

    if (root === 'params') {
      return paramsMap[key] ?? '';
    }
    if (root === 'inputs') {
      return inputsMap[key] ?? `<${key}>`;
    }
    if (root === 'context') {
      return context[key] ?? '';
    }
    if (root === 'parent') {
      if (key === 'output' || key === 'outputFile') {
        return '<上游输出>';
      }
    }
    return '';
  };

  const evalSingle = (rawCandidate: string): { hasValue: boolean; rendered: string } => {
    const trimmed = rawCandidate.trim();
    if (
      (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"'))
    ) {
      const literal = trimmed.slice(1, -1);
      return { hasValue: literal.length > 0, rendered: literal };
    }

    const colonIndex = trimmed.indexOf(':');
    let filter: string | null = null;
    let keyExpr = trimmed;
    if (colonIndex > 0) {
      filter = trimmed.slice(0, colonIndex).trim();
      keyExpr = trimmed.slice(colonIndex + 1).trim();
    }

    const value = lookup(keyExpr);
    const hasValue = value.trim().length > 0;

    if (filter === 'shell') {
      return { hasValue, rendered: shellEscapePreview(value) };
    }
    if (filter === 'basename') {
      const base = basenamePosix(value);
      return { hasValue: base.trim().length > 0, rendered: base };
    }
    if (filter === 'trim') {
      const out = value.trim();
      return { hasValue: out.length > 0, rendered: out };
    }

    return { hasValue, rendered: value };
  };

  return (manifest.command || '')
    .replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_match, rawExpr: string) => {
      const candidates = rawExpr.split('||');
      if (candidates.length === 1) {
        return evalSingle(candidates[0]).rendered;
      }

      let lastRendered = '';
      for (const candidate of candidates) {
        const evaluated = evalSingle(candidate);
        lastRendered = evaluated.rendered;
        if (evaluated.hasValue) {
          return evaluated.rendered;
        }
      }
      return lastRendered;
    })
    .trim();
}
