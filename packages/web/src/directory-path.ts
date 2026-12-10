const CONTEXT_CWD_TOKEN_RE = /\{\{\s*context\.cwd\s*\}\}/g;
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;

export function isAbsoluteOrHomePath(value: string): boolean {
  return value.startsWith('/') || value.startsWith('~') || WINDOWS_ABS_RE.test(value);
}

export function normalizePosixPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (!trimmed.startsWith('/')) {
    return trimmed.replace(/\/+$/, '');
  }
  const parts = trimmed.split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(part);
    }
  }
  return `/${stack.join('/')}`;
}

export function resolveContextCwdClient(rendered: string, parentCwd?: string): string {
  const trimmed = rendered.trim();
  if (!trimmed || trimmed.includes('{{')) {
    return '';
  }
  if (isAbsoluteOrHomePath(trimmed)) {
    return trimmed.startsWith('/') ? normalizePosixPath(trimmed) : trimmed;
  }
  const base = parentCwd?.trim();
  if (!base || base.includes('{{')) {
    return '';
  }
  if (base.startsWith('/')) {
    return normalizePosixPath(`${base}/${trimmed}`);
  }
  if (base === '~' || base.startsWith('~/')) {
    const suffix = trimmed.replace(/^\.\//, '');
    return suffix && suffix !== '.' ? `${base.replace(/\/+$/, '')}/${suffix}` : base;
  }
  return '';
}

export function hasContextCwdToken(value: string): boolean {
  CONTEXT_CWD_TOKEN_RE.lastIndex = 0;
  return CONTEXT_CWD_TOKEN_RE.test(value);
}

export function resolveDirectoryInitialPath(
  currentValue: string | undefined,
  parentCwd?: string
): string | undefined {
  const base = parentCwd?.trim() || undefined;
  const raw = currentValue?.trim() || '';
  if (!raw) {
    return base;
  }

  let expanded = raw;
  if (hasContextCwdToken(expanded)) {
    if (!base) {
      return undefined;
    }
    expanded = expanded.replace(CONTEXT_CWD_TOKEN_RE, base.replace(/\/+$/, '') || '/');
  }

  if (expanded.includes('{{')) {
    return base;
  }

  if (isAbsoluteOrHomePath(expanded)) {
    return expanded.startsWith('/') ? normalizePosixPath(expanded) : expanded;
  }

  const resolved = resolveContextCwdClient(expanded, base);
  return resolved || base;
}

export function formatPickedDirectoryValue(
  pickedPath: string,
  parentCwd?: string
): string {
  const cleanedPicked = pickedPath.trim().startsWith('/')
    ? normalizePosixPath(pickedPath)
    : pickedPath.trim().replace(/\/+$/, '');
  if (!cleanedPicked) {
    return '';
  }

  const rawBase = parentCwd?.trim();
  if (!rawBase || !rawBase.startsWith('/') || !cleanedPicked.startsWith('/')) {
    return cleanedPicked;
  }

  const base = normalizePosixPath(rawBase);
  if (base === '/') {
    return cleanedPicked;
  }
  if (cleanedPicked === base) {
    return '{{context.cwd}}';
  }
  if (cleanedPicked.startsWith(`${base}/`)) {
    const rel = cleanedPicked.slice(base.length + 1);
    return `{{context.cwd}}/${rel}`;
  }
  return cleanedPicked;
}
