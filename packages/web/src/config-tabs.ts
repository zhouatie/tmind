import type { ToolConfigTab, ToolParamField } from './types';

export function resolveConfigTabs(
  declaredTabs: ToolConfigTab[] | undefined,
  fields: ToolParamField[]
): ToolConfigTab[] {
  if (Array.isArray(declaredTabs) && declaredTabs.length > 0) {
    const seen = new Set<string>();
    const normalized: ToolConfigTab[] = [];
    for (const tab of declaredTabs) {
      const id = typeof tab?.id === 'string' ? tab.id.trim() : '';
      const label = typeof tab?.label === 'string' ? tab.label.trim() : '';
      if (!id || !label || seen.has(id)) continue;
      seen.add(id);
      const badge =
        typeof tab.badge === 'string' && tab.badge.trim() ? tab.badge.trim() : undefined;
      normalized.push({ id, label, ...(badge ? { badge } : {}) });
    }
    if (normalized.length >= 2) {
      return normalized;
    }
  }

  const derived: ToolConfigTab[] = [];
  const seen = new Set<string>();
  for (const field of fields) {
    const id = typeof field.tab === 'string' ? field.tab.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    derived.push({ id, label: id });
  }
  return derived.length >= 2 ? derived : [];
}

export function resolveFieldTabId(
  field: ToolParamField,
  tabs: ToolConfigTab[]
): string | null {
  if (tabs.length < 2) {
    return null;
  }
  const declared = typeof field.tab === 'string' ? field.tab.trim() : '';
  if (declared && tabs.some((t) => t.id === declared)) {
    return declared;
  }
  return tabs[0].id;
}

export function resolveActiveConfigTabId(
  tabs: ToolConfigTab[],
  requestedTabId: string
): string {
  if (tabs.length < 2) {
    return '';
  }
  if (requestedTabId && tabs.some((t) => t.id === requestedTabId)) {
    return requestedTabId;
  }
  return tabs[0].id;
}

export function filterFieldsForTab(
  fields: ToolParamField[],
  tabs: ToolConfigTab[],
  activeTabId: string
): ToolParamField[] {
  if (tabs.length < 2) {
    return fields;
  }
  const effectiveTabId = resolveActiveConfigTabId(tabs, activeTabId);
  return fields.filter((field) => resolveFieldTabId(field, tabs) === effectiveTabId);
}
