import type {
  ToolConfigTableColumn,
  ToolConfigTableRowMeta,
  ToolParamField,
  ToolParamOption,
  ToolParamOptionBadgeTone,
  ToolParamVisibilityCondition,
} from './types';

export interface ClassifiedListTableColumns {
  primaryColumn: ToolConfigTableColumn | null;
  secondaryColumns: ToolConfigTableColumn[];
  textColumns: ToolConfigTableColumn[];
  metaColumns: ToolConfigTableColumn[];
}

export function classifyListTableColumns(
  columns: ToolConfigTableColumn[]
): ClassifiedListTableColumns {
  const textColumns: ToolConfigTableColumn[] = [];
  const metaColumns: ToolConfigTableColumn[] = [];

  for (const col of columns) {
    const isTextLike = col.type === 'text' || col.type === 'textarea';
    if (isTextLike && col.role !== 'meta') {
      textColumns.push(col);
    } else {
      metaColumns.push(col);
    }
  }

  const primaryColumn =
    textColumns.find((col) => col.role === 'primary') ?? textColumns[0] ?? null;
  const secondaryColumns = primaryColumn
    ? textColumns.filter((col) => col.key !== primaryColumn.key)
    : [];

  return {
    primaryColumn,
    secondaryColumns,
    textColumns,
    metaColumns,
  };
}

export function hasListRowTextContent(
  columns: ToolConfigTableColumn[],
  rowValue: Record<string, unknown>
): boolean {
  for (const col of columns) {
    if (col.type !== 'text' && col.type !== 'textarea') continue;
    const raw = rowValue[col.key];
    if (typeof raw === 'string' && raw.trim().length > 0) {
      return true;
    }
  }
  return false;
}

const TONE_PRIORITY: Record<ToolParamOptionBadgeTone, number> = {
  neutral: 0,
  success: 1,
  accent: 2,
  warning: 3,
  danger: 4,
};

export function resolveListRowTone(
  metaColumns: ToolConfigTableColumn[],
  rowMeta: ToolConfigTableRowMeta,
  rowValue: Record<string, unknown>
): ToolParamOptionBadgeTone | null {
  let best: ToolParamOptionBadgeTone | null = null;
  let bestScore = 0;

  for (const col of metaColumns) {
    if (col.type !== 'select') continue;
    const opts = resolveTableCellOptions(col, rowMeta, rowValue);
    const val = String(rowValue[col.key] ?? '');
    const selected = opts.find((o) => o.value === val);
    const tone = selected?.badgeTone;
    if (tone && TONE_PRIORITY[tone] > bestScore) {
      best = tone;
      bestScore = TONE_PRIORITY[tone];
    }
  }

  return best;
}

type TableValueMap = Record<string, Record<string, unknown>>;

function matchesCellCondition(
  cond: ToolParamVisibilityCondition,
  rowValue: Record<string, unknown>
): boolean {
  const actual = rowValue[cond.field];
  if (cond.equals !== undefined && actual !== cond.equals) {
    return false;
  }
  if (cond.notEquals !== undefined && actual === cond.notEquals) {
    return false;
  }
  if (Array.isArray(cond.in) && !cond.in.some((item) => item === actual)) {
    return false;
  }
  if (Array.isArray(cond.notIn) && cond.notIn.some((item) => item === actual)) {
    return false;
  }
  return true;
}

export function isTableCellEditable(
  column: ToolConfigTableColumn,
  rowValue: Record<string, unknown>
): boolean {
  if (!column.editableWhen) {
    return true;
  }
  const conditions = Array.isArray(column.editableWhen)
    ? column.editableWhen
    : [column.editableWhen];
  if (conditions.length === 0) {
    return true;
  }
  return conditions.every((cond) => matchesCellCondition(cond, rowValue));
}

export function resolveTableCellOptions(
  column: ToolConfigTableColumn,
  rowMeta: ToolConfigTableRowMeta,
  rowValue: Record<string, unknown>
): ToolParamOption[] {
  let base: ToolParamOption[] = column.options || [];
  if (column.dependsOn && column.optionsByDependsOn) {
    const depVal = String(rowValue[column.dependsOn] ?? '');
    const dependentOpts =
      column.optionsByDependsOn[depVal] ?? column.optionsByDependsOn['*'];
    if (dependentOpts) {
      base = dependentOpts;
    }
  }
  const allowed = rowMeta.allowedOptions?.[column.key];
  if (Array.isArray(allowed) && allowed.length > 0) {
    const allowedSet = new Set(allowed);
    base = base.filter((opt) => allowedSet.has(opt.value));
  }
  const current = String(rowValue[column.key] ?? '');
  if (current && !base.some((opt) => opt.value === current)) {
    return [...base, { label: current, value: current }];
  }
  return base;
}

export function resolveInheritedCellDisplay(
  column: ToolConfigTableColumn,
  rowMeta: ToolConfigTableRowMeta,
  rowValue: Record<string, unknown>,
  allFields: ToolParamField[],
  allValues: Record<string, unknown>
): string {
  const locked = rowMeta.lockedColumns?.[column.key];
  if (typeof locked === 'string' && locked.trim()) {
    return locked.trim();
  }
  const inherit = column.inheritDisplay;
  if (!inherit) {
    return String(rowValue[column.key] ?? '');
  }
  const sourceField = allFields.find((f) => f.key === inherit.tableKey);
  const sourceTable =
    allValues[inherit.tableKey] &&
    typeof allValues[inherit.tableKey] === 'object' &&
    !Array.isArray(allValues[inherit.tableKey])
      ? (allValues[inherit.tableKey] as TableValueMap)
      : {};
  const sourceRowId = String(rowValue[inherit.rowField] ?? '');
  const sourceRow =
    sourceRowId && sourceTable[sourceRowId] && typeof sourceTable[sourceRowId] === 'object'
      ? sourceTable[sourceRowId]
      : {};
  const sourceColKey = inherit.sourceColumnKey || column.key;
  const rawVal = String(sourceRow[sourceColKey] ?? '');
  if (!rawVal && inherit.emptyLabel) {
    return inherit.emptyLabel;
  }

  const sourceColumn = sourceField?.columns?.find((c) => c.key === sourceColKey);
  const sourceRowMeta = sourceField?.rows?.find((r) => r.id === sourceRowId) || {
    id: sourceRowId,
    label: sourceRowId,
  };
  if (sourceColumn && sourceColumn.type === 'select') {
    const opts = resolveTableCellOptions(sourceColumn, sourceRowMeta, sourceRow);
    const matched = opts.find((o) => o.value === rawVal);
    if (matched) {
      return matched.label;
    }
  }

  return rawVal || inherit.emptyLabel || '';
}

export function applyTableCellChange(
  columns: ToolConfigTableColumn[],
  rowMeta: ToolConfigTableRowMeta,
  currentRow: Record<string, unknown>,
  columnKey: string,
  nextVal: unknown,
  allValues: Record<string, unknown> = {}
): Record<string, unknown> {
  const prevRow = { ...currentRow };
  const updated: Record<string, unknown> = {
    ...currentRow,
    [columnKey]: nextVal,
  };

  for (const col of columns) {
    if (!col.seedFromInheritOnEnable || !col.inheritDisplay) continue;
    const wasEditable = isTableCellEditable(col, prevRow);
    const nowEditable = isTableCellEditable(col, updated);
    if (!wasEditable && nowEditable) {
      const locked = rowMeta.lockedColumns?.[col.key];
      if (locked !== undefined && locked !== false) continue;
      const existingVal = String(updated[col.key] ?? '');
      if (existingVal) continue;

      const sourceTable =
        allValues[col.inheritDisplay.tableKey] &&
        typeof allValues[col.inheritDisplay.tableKey] === 'object' &&
        !Array.isArray(allValues[col.inheritDisplay.tableKey])
          ? (allValues[col.inheritDisplay.tableKey] as TableValueMap)
          : {};
      const sourceRowId = String(prevRow[col.inheritDisplay.rowField] ?? '');
      const sourceRow =
        sourceRowId && sourceTable[sourceRowId] && typeof sourceTable[sourceRowId] === 'object'
          ? sourceTable[sourceRowId]
          : {};
      const sourceColKey = col.inheritDisplay.sourceColumnKey || col.key;
      const inheritedVal = sourceRow[sourceColKey];
      if (inheritedVal !== undefined && inheritedVal !== '') {
        const allowed = rowMeta.allowedOptions?.[col.key];
        if (!Array.isArray(allowed) || allowed.includes(String(inheritedVal))) {
          updated[col.key] = inheritedVal;
        }
      }
    }
  }

  for (const col of columns) {
    if (col.dependsOn !== columnKey || col.type !== 'select') continue;
    const depVal = String(updated[columnKey] ?? '');
    let nextOpts =
      col.optionsByDependsOn?.[depVal] ??
      col.optionsByDependsOn?.['*'] ??
      col.options ??
      [];
    const allowed = rowMeta.allowedOptions?.[col.key];
    if (Array.isArray(allowed) && allowed.length > 0) {
      const allowedSet = new Set(allowed);
      nextOpts = nextOpts.filter((opt) => allowedSet.has(opt.value));
    }
    const existingChildVal = String(updated[col.key] ?? '');
    if (existingChildVal && !nextOpts.some((opt) => opt.value === existingChildVal)) {
      updated[col.key] = nextOpts.some((opt) => opt.value === '') ? '' : nextOpts[0]?.value ?? '';
    }
  }
  return updated;
}
