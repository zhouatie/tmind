import path from 'node:path';

export interface TemplateScope {
  params: Record<string, unknown>;
  context: Record<string, string>;
  parent: {
    output: string;
    outputFile: string;
  };
  node: {
    id: string;
    title: string;
  };
}

export function shellEscape(value: string): string {
  if (value.length === 0) {
    return "''";
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function lookupValue(expr: string, scope: TemplateScope): string {
  const parts = expr.split('.');
  const rootKey = parts[0];
  const restKey = parts.slice(1).join('.');

  let raw: unknown;
  if (rootKey === 'params') {
    raw = scope.params[restKey];
  } else if (rootKey === 'context') {
    raw = scope.context[restKey];
  } else if (rootKey === 'parent') {
    if (restKey === 'output') raw = scope.parent.output;
    else if (restKey === 'outputFile') raw = scope.parent.outputFile;
  } else if (rootKey === 'node') {
    if (restKey === 'id') raw = scope.node.id;
    else if (restKey === 'title') raw = scope.node.title;
  }

  if (raw === undefined || raw === null) {
    return '';
  }
  return String(raw);
}

export function renderTemplate(template: string, scope: TemplateScope): string {
  return template.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_match, rawExpr: string) => {
    const colonIndex = rawExpr.indexOf(':');
    let filter: string | null = null;
    let keyExpr = rawExpr.trim();

    if (colonIndex > 0) {
      filter = rawExpr.slice(0, colonIndex).trim();
      keyExpr = rawExpr.slice(colonIndex + 1).trim();
    }

    const value = lookupValue(keyExpr, scope);

    if (filter === 'shell') {
      return shellEscape(value);
    }
    if (filter === 'basename') {
      const normalized = value.replace(/\/+$/, '');
      return normalized ? path.basename(normalized) : value;
    }
    if (filter === 'trim') {
      return value.trim();
    }

    return value;
  });
}
