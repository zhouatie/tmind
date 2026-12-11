import type { ToolParamField, ToolParamOption, ToolParamVisibilityCondition } from './types';

export function getDefaultParamValue(field: ToolParamField): unknown {
  if (field.default !== undefined) {
    return field.default;
  }
  if (field.type === 'boolean') {
    return false;
  }
  if (field.type === 'table') {
    return {};
  }
  return '';
}

export function buildInitialParamValues(
  fields: ToolParamField[],
  initialValues?: Record<string, unknown>
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const field of fields) {
    const raw = initialValues ? initialValues[field.key] : undefined;
    if (raw !== undefined) {
      if (
        field.type === 'select' &&
        !field.optionsCommand &&
        field.options &&
        field.options.length > 0 &&
        !field.options.some((opt) => opt.value === String(raw))
      ) {
        result[field.key] =
          field.default !== undefined ? field.default : field.options[0].value;
      } else {
        result[field.key] = raw;
      }
    } else {
      result[field.key] = getDefaultParamValue(field);
    }
  }
  return result;
}

function resolveFieldValue(
  key: string,
  values: Record<string, unknown>,
  fieldsByKey?: Map<string, ToolParamField>
): unknown {
  const val = values[key];
  if (val !== undefined) {
    return val;
  }
  const field = fieldsByKey?.get(key);
  return field ? getDefaultParamValue(field) : undefined;
}

function matchesCondition(
  cond: ToolParamVisibilityCondition,
  values: Record<string, unknown>,
  fieldsByKey?: Map<string, ToolParamField>
): boolean {
  const actual = resolveFieldValue(cond.field, values, fieldsByKey);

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

export function isParamFieldVisible(
  field: ToolParamField,
  values: Record<string, unknown>,
  allFields?: ToolParamField[]
): boolean {
  if (!field.visibleWhen) {
    return true;
  }
  const conditions = Array.isArray(field.visibleWhen)
    ? field.visibleWhen
    : [field.visibleWhen];
  if (conditions.length === 0) {
    return true;
  }
  const fieldsByKey = allFields
    ? new Map(allFields.map((f) => [f.key, f]))
    : undefined;
  return conditions.every((cond) => matchesCondition(cond, values, fieldsByKey));
}

export function isParamFieldModified(field: ToolParamField, value: unknown): boolean {
  const fallback = getDefaultParamValue(field);
  if (field.type === 'boolean') {
    return Boolean(value) !== Boolean(fallback);
  }
  if (field.type === 'table') {
    return Boolean(value && typeof value === 'object' && Object.keys(value as object).length > 0);
  }
  return String(value ?? '').trim() !== String(fallback ?? '').trim();
}

export function mergeSelectOptions(
  staticOptions: ToolParamOption[] | undefined,
  dynamicOptions: ToolParamOption[] | undefined,
  currentValue: unknown
): ToolParamOption[] {
  const base =
    dynamicOptions && dynamicOptions.length > 0 ? dynamicOptions : staticOptions || [];
  const current = typeof currentValue === 'string' ? currentValue : String(currentValue ?? '');
  if (current && !base.some((opt) => opt.value === current)) {
    return [...base, { label: current, value: current }];
  }
  return base;
}

export function collectVisibleParamValues(
  fields: ToolParamField[],
  values: Record<string, unknown>
): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  for (const field of fields) {
    if (isParamFieldVisible(field, values, fields)) {
      next[field.key] = values[field.key];
    } else {
      next[field.key] = field.type === 'boolean' ? false : field.type === 'table' ? {} : '';
    }
  }
  return next;
}
