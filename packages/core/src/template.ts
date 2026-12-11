import path from 'node:path';

export interface TemplateOutputScope {
  raw: string;
  json?: unknown;
  context?: Record<string, string>;
}

export interface TemplateScope {
  params: Record<string, unknown>;
  inputs?: Record<string, unknown>;
  context: Record<string, string>;
  parent: {
    output: string;
    outputFile: string;
  };
  node: {
    id: string;
    title: string;
  };
  tree?: {
    nodeId?: string;
    nodeTitle?: string;
    nodePath?: string;
  };
  input?: string;
  output?: TemplateOutputScope;
}

export function shellEscape(value: string): string {
  if (value.length === 0) {
    return "''";
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function parseOutputJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through to line/tail extraction
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line.startsWith('{') || line.startsWith('[')) {
      try {
        return JSON.parse(line);
      } catch {
        // continue searching earlier lines
      }
    }
  }

  // Handle pretty-printed JSON block at the end of stdout
  if (trimmed.endsWith('}')) {
    let idx = trimmed.lastIndexOf('\n{');
    while (idx >= 0) {
      try {
        return JSON.parse(trimmed.slice(idx + 1));
      } catch {
        idx = trimmed.lastIndexOf('\n{', idx - 1);
      }
    }
  }

  return undefined;
}

export function hasOutputPlaceholder(template: string): boolean {
  return /\{\{(?:[^}]*[\s:|])?output\./.test(template);
}

export function hasDynamicTemplatePlaceholder(template: string): boolean {
  return /\{\{(?:[^}]*[\s:|])?(?:output|context|inputs)\./.test(template);
}

export function hasInputPlaceholder(template: string): boolean {
  return /\{\{(?:[^}]*[\s:|])?inputs\./.test(template);
}

function lookupJsonPath(root: unknown, dotPath: string): unknown {
  if (root === undefined || root === null) {
    return undefined;
  }
  if (!dotPath) {
    return root;
  }
  const segments = dotPath.split('.');
  let current: unknown = root;
  for (const segment of segments) {
    if (current === undefined || current === null) {
      return undefined;
    }
    if (Array.isArray(current)) {
      const idx = Number.parseInt(segment, 10);
      if (Number.isNaN(idx) || idx < 0 || idx >= current.length) {
        return undefined;
      }
      current = current[idx];
    } else if (typeof current === 'object') {
      current = (current as Record<string, unknown>)[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

function lookupValue(expr: string, scope: TemplateScope): string {
  const parts = expr.split('.');
  const rootKey = parts[0];
  const restKey = parts.slice(1).join('.');

  let raw: unknown;
  if (rootKey === 'params') {
    raw = scope.params[restKey];
  } else if (rootKey === 'inputs') {
    raw = scope.inputs?.[restKey];
  } else if (rootKey === 'context') {
    raw = scope.context[restKey];
  } else if (rootKey === 'parent') {
    if (restKey === 'output') raw = scope.parent.output;
    else if (restKey === 'outputFile') raw = scope.parent.outputFile;
  } else if (rootKey === 'node') {
    if (restKey === 'id') raw = scope.node.id;
    else if (restKey === 'title') raw = scope.node.title;
  } else if (rootKey === 'tree') {
    if (restKey === 'nodeId') raw = scope.tree?.nodeId;
    else if (restKey === 'nodeTitle') raw = scope.tree?.nodeTitle;
    else if (restKey === 'nodePath') raw = scope.tree?.nodePath;
  } else if (rootKey === 'input' && !restKey) {
    raw = scope.input;
  } else if (rootKey === 'output') {
    const out = scope.output;
    if (!out) {
      raw = '';
    } else if (restKey === 'raw') {
      raw = out.raw;
    } else if (restKey === 'trim') {
      raw = out.raw.trim();
    } else if (restKey === 'lastLine') {
      const lines = out.raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      raw = lines.length > 0 ? lines[lines.length - 1] : '';
    } else if (restKey === 'json') {
      raw = out.json;
    } else if (restKey.startsWith('json.')) {
      raw = lookupJsonPath(out.json, restKey.slice('json.'.length));
    } else if (restKey === 'context') {
      raw = out.context;
    } else if (restKey.startsWith('context.')) {
      raw = lookupJsonPath(out.context, restKey.slice('context.'.length));
    }
  }

  if (raw === undefined || raw === null) {
    return '';
  }
  if (typeof raw === 'object') {
    return JSON.stringify(raw);
  }
  return String(raw);
}

function evaluateSingleExpr(
  rawCandidate: string,
  scope: TemplateScope
): { hasValue: boolean; rendered: string } {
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

  const value = lookupValue(keyExpr, scope);
  const hasValue = value.trim().length > 0;

  if (filter === 'shell') {
    return { hasValue, rendered: shellEscape(value) };
  }
  if (filter === 'basename') {
    const normalized = value.replace(/\/+$/, '');
    const base = normalized ? path.basename(normalized) : value;
    return { hasValue: base.trim().length > 0, rendered: base };
  }
  if (filter === 'trim') {
    const out = value.trim();
    return { hasValue: out.length > 0, rendered: out };
  }

  return { hasValue, rendered: value };
}

export function renderTemplate(template: string, scope: TemplateScope): string {
  return template.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_match, rawExpr: string) => {
    const candidates = rawExpr.split('||');
    if (candidates.length === 1) {
      return evaluateSingleExpr(candidates[0], scope).rendered;
    }

    let lastRendered = '';
    for (const candidate of candidates) {
      const evaluated = evaluateSingleExpr(candidate, scope);
      lastRendered = evaluated.rendered;
      if (evaluated.hasValue) {
        return evaluated.rendered;
      }
    }

    return lastRendered;
  });
}
