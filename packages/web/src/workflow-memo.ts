export type MemoLine =
  | {
      kind: 'checklist';
      lineIndex: number;
      indent: string;
      checked: boolean;
      content: string;
    }
  | {
      kind: 'text';
      lineIndex: number;
      content: string;
    };

const CHECKLIST_LINE_RE = /^(\s*)([-*])\s+\[([ xX])\](?:\s(.*))?$/;

export function normalizeMemoText(raw?: string | null): string {
  if (typeof raw !== 'string') return '';
  const normalized = raw.replace(/\r\n?/g, '\n');
  return normalized.trim().length > 0 ? normalized : '';
}

export function hasWorkflowMemo(raw?: string | null): boolean {
  return normalizeMemoText(raw).length > 0;
}

export function parseMemoLines(raw: string): MemoLine[] {
  const normalized = normalizeMemoText(raw);
  if (!normalized) return [];

  return normalized.split('\n').map((line, lineIndex) => {
    const match = CHECKLIST_LINE_RE.exec(line);
    if (match) {
      return {
        kind: 'checklist',
        lineIndex,
        indent: match[1] || '',
        checked: match[3].toLowerCase() === 'x',
        content: match[4] ?? '',
      };
    }
    return {
      kind: 'text',
      lineIndex,
      content: line,
    };
  });
}

export function toggleMemoChecklistLine(raw: string, lineIndex: number): string {
  const normalized = raw.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  if (lineIndex < 0 || lineIndex >= lines.length) {
    return normalized;
  }
  const line = lines[lineIndex];
  const match = CHECKLIST_LINE_RE.exec(line);
  if (!match) {
    return normalized;
  }
  const [, indent, bullet, mark, content] = match;
  const nextMark = mark.toLowerCase() === 'x' ? ' ' : 'x';
  lines[lineIndex] =
    content !== undefined ? `${indent}${bullet} [${nextMark}] ${content}` : `${indent}${bullet} [${nextMark}]`;
  return lines.join('\n');
}

export function continueChecklistOnEnter(
  value: string,
  selectionStart: number,
  selectionEnd: number
): { value: string; cursor: number } | null {
  if (selectionStart !== selectionEnd) {
    return null;
  }
  const lineStart = value.lastIndexOf('\n', selectionStart - 1) + 1;
  const nextNewline = value.indexOf('\n', selectionStart);
  const lineEnd = nextNewline === -1 ? value.length : nextNewline;
  const currentLine = value.slice(lineStart, lineEnd);
  const match = CHECKLIST_LINE_RE.exec(currentLine);
  if (!match) {
    return null;
  }

  const [, indent, bullet, , content] = match;
  const prefixLen = currentLine.length - (content?.length ?? 0);
  if (selectionStart < lineStart + prefixLen) {
    return null;
  }

  // Pressing Enter on an empty checklist item exits the checklist cleanly
  if (!(content ?? '').trim() && selectionStart === lineEnd) {
    const nextValue = value.slice(0, lineStart) + value.slice(lineEnd);
    return { value: nextValue, cursor: lineStart };
  }

  const insertion = `\n${indent}${bullet} [ ] `;
  const nextValue = value.slice(0, selectionStart) + insertion + value.slice(selectionEnd);
  return {
    value: nextValue,
    cursor: selectionStart + insertion.length,
  };
}

export function insertChecklistItem(
  value: string,
  selectionStart: number,
  selectionEnd: number
): { value: string; cursor: number } {
  const safeStart = Math.max(0, Math.min(selectionStart, value.length));
  const safeEnd = Math.max(safeStart, Math.min(selectionEnd, value.length));
  const lineStart = value.lastIndexOf('\n', safeStart - 1) + 1;
  const nextNewline = value.indexOf('\n', safeEnd);
  const lineEnd = nextNewline === -1 ? value.length : nextNewline;
  const currentLine = value.slice(lineStart, lineEnd);

  // Empty line: insert prefix directly at line start
  if (currentLine.trim().length === 0) {
    const prefix = '- [ ] ';
    const nextValue = value.slice(0, lineStart) + prefix + value.slice(lineEnd);
    return { value: nextValue, cursor: lineStart + prefix.length };
  }

  // Already a checklist line: append a new checklist line below
  if (CHECKLIST_LINE_RE.test(currentLine)) {
    const match = CHECKLIST_LINE_RE.exec(currentLine)!;
    const indent = match[1] || '';
    const insertion = `\n${indent}- [ ] `;
    const nextValue = value.slice(0, lineEnd) + insertion + value.slice(lineEnd);
    return { value: nextValue, cursor: lineEnd + insertion.length };
  }

  // Non-empty plain text line: convert current line into a checklist item
  const leadingWhitespace = currentLine.match(/^\s*/)?.[0] || '';
  const insertAt = lineStart + leadingWhitespace.length;
  const prefix = '- [ ] ';
  const nextValue = value.slice(0, insertAt) + prefix + value.slice(insertAt);
  const nextCursor = safeStart >= insertAt ? safeStart + prefix.length : insertAt + prefix.length;
  return { value: nextValue, cursor: nextCursor };
}
