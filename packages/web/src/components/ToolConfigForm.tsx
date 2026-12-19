import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import {
  buildInitialParamValues,
  collectVisibleParamValues,
  isParamFieldModified,
  isParamFieldVisible,
  mergeSelectOptions,
} from '../param-visibility';
import {
  applyTableCellChange,
  buildTableRowDeletePayload,
  canDeleteListRow,
  classifyListTableColumns,
  hasListRowTextContent,
  isTableCellEditable,
  mergeFormValuesAfterRowDelete,
  resolveInheritedCellDisplay,
  resolveListMetaSelectOptions,
  resolveListRowDeleteAction,
  resolveListRowTone,
  resolveTableCellOptions,
} from '../config-table';
import {
  filterFieldsForTab,
  resolveActiveConfigTabId,
  resolveConfigTabs,
  resolveFieldTabId,
} from '../config-tabs';
import type {
  InstalledTool,
  ToolConfigTab,
  ToolConfigTableColumn,
  ToolConfigTableRowDelete,
  ToolConfigTableRowMeta,
  ToolParamField,
  ToolParamOption,
} from '../types';
import { Dropdown } from './Dropdown';
import { Icon } from './Icon';

export interface ToolConfigFormProps {
  tool: InstalledTool;
  embedded?: boolean;
  heading?: string;
  externalError?: string | null;
  onCancel?: () => void;
  onSaved?: () => Promise<void> | void;
  onSavingChange?: (saving: boolean) => void;
  onSchemaChange?: (fields: ToolParamField[]) => void;
}

type TableValueMap = Record<string, Record<string, unknown>>;

interface ConfigTreeNode {
  key: string;
  label: string;
  depth: number;
  children: ConfigTreeNode[];
  rows: ToolConfigTableRowMeta[];
  allRows: ToolConfigTableRowMeta[];
}

function buildConfigRowTree(rows: ToolConfigTableRowMeta[]): ConfigTreeNode[] {
  const roots: ConfigTreeNode[] = [];
  const rootMap = new Map<string, ConfigTreeNode>();

  for (const row of rows) {
    const path =
      Array.isArray(row.groupPath) && row.groupPath.length > 0
        ? row.groupPath
        : row.group
          ? [row.group]
          : [];
    if (path.length === 0) {
      const key = '__root__';
      let bucket = rootMap.get(key);
      if (!bucket) {
        bucket = { key, label: '', depth: 0, children: [], rows: [], allRows: [] };
        rootMap.set(key, bucket);
        roots.push(bucket);
      }
      bucket.rows.push(row);
      bucket.allRows.push(row);
      continue;
    }

    let siblings = roots;
    let map = rootMap;
    let prefix = '';
    let current: ConfigTreeNode | null = null;
    for (let depth = 0; depth < path.length; depth += 1) {
      const segment = path[depth];
      prefix = prefix ? `${prefix}/${segment}` : segment;
      let node = map.get(prefix);
      if (!node) {
        node = { key: prefix, label: segment, depth, children: [], rows: [], allRows: [] };
        map.set(prefix, node);
        siblings.push(node);
      }
      node.allRows.push(row);
      current = node;
      siblings = node.children;
      const nextMap = new Map<string, ConfigTreeNode>();
      for (const child of node.children) {
        nextMap.set(child.key, child);
      }
      map = nextMap;
    }
    if (current) {
      current.rows.push(row);
    }
  }
  return roots;
}

const TreeCheckbox: React.FC<{
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  onChange: (nextChecked: boolean) => void;
}> = ({ checked, indeterminate = false, disabled = false, ariaLabel, onChange }) => {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) {
      ref.current.indeterminate = indeterminate && !checked;
    }
  }, [indeterminate, checked]);

  return (
    <input
      ref={ref}
      type="checkbox"
      className="multiselect-checkbox"
      checked={checked}
      disabled={disabled}
      aria-label={ariaLabel}
      onChange={(e) => onChange(e.target.checked)}
    />
  );
};

export const ToolConfigForm: React.FC<ToolConfigFormProps> = ({
  tool,
  embedded = false,
  heading,
  externalError,
  onCancel,
  onSaved,
  onSavingChange,
  onSchemaChange,
}) => {
  const staticFields = tool.manifest.configure?.params || [];
  const staticTabs = tool.manifest.configure?.tabs;

  const [fields, setFields] = useState<ToolParamField[]>(staticFields);
  const [declaredTabs, setDeclaredTabs] = useState<ToolConfigTab[] | undefined>(staticTabs);
  const [activeTabId, setActiveTabId] = useState<string>('');
  const [values, setValues] = useState<Record<string, unknown>>(() =>
    buildInitialParamValues(staticFields)
  );
  const [optionsByKey, setOptionsByKey] = useState<Record<string, ToolParamOption[]>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [deletingRowKey, setDeletingRowKey] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);
  const [advancedOpenByTab, setAdvancedOpenByTab] = useState<Record<string, boolean>>({});
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [expandedRows, setExpandedRows] = useState<Record<string, boolean>>({});
  const [pickingKey, setPickingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const persistedValuesRef = useRef<Record<string, unknown>>(
    buildInitialParamValues(staticFields)
  );
  const valuesRef = useRef<Record<string, unknown>>(values);
  valuesRef.current = values;

  const isMutating = saving || deletingRowKey !== null;

  useEffect(() => {
    onSavingChange?.(isMutating);
  }, [isMutating, onSavingChange]);

  useEffect(() => {
    let active = true;
    const initialStatic = tool.manifest.configure?.params || [];
    const initialStaticTabs = tool.manifest.configure?.tabs;
    const initialBuilt = buildInitialParamValues(initialStatic);
    persistedValuesRef.current = initialBuilt;
    setFields(initialStatic);
    setDeclaredTabs(initialStaticTabs);
    setActiveTabId('');
    setValues(initialBuilt);
    setOptionsByKey({});
    setAdvancedOpenByTab({});
    setExpandedRows({});
    setDeletingRowKey(null);
    setSavedNotice(false);
    setLoading(true);
    setError(null);

    api
      .getToolConfig(tool.manifest.id)
      .then((res) => {
        if (!active) return;
        const effectiveFields =
          Array.isArray(res.params) && res.params.length > 0 ? res.params : initialStatic;
        const effectiveDeclaredTabs =
          Array.isArray(res.tabs) && res.tabs.length > 0 ? res.tabs : initialStaticTabs;
        const resolvedTabs = resolveConfigTabs(effectiveDeclaredTabs, effectiveFields);
        const loadedValues = buildInitialParamValues(effectiveFields, res.values);
        persistedValuesRef.current = loadedValues;
        setFields(effectiveFields);
        setDeclaredTabs(effectiveDeclaredTabs);
        setActiveTabId((prev) => resolveActiveConfigTabId(resolvedTabs, prev));
        onSchemaChange?.(effectiveFields);
        setOptionsByKey(res.optionsByKey || {});
        setValues(loadedValues);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [tool.manifest.id]);

  const tabs = useMemo(
    () => resolveConfigTabs(declaredTabs, fields),
    [declaredTabs, fields]
  );

  const effectiveTabId = useMemo(
    () => resolveActiveConfigTabId(tabs, activeTabId),
    [tabs, activeTabId]
  );

  const advancedTabKey = effectiveTabId || '__default__';
  const advancedOpen = Boolean(advancedOpenByTab[advancedTabKey]);

  const visibleFields = useMemo(
    () => fields.filter((f) => isParamFieldVisible(f, values, fields)),
    [fields, values]
  );

  const tabVisibleFields = useMemo(
    () => filterFieldsForTab(visibleFields, tabs, effectiveTabId),
    [visibleFields, tabs, effectiveTabId]
  );

  const primaryFields = useMemo(
    () => tabVisibleFields.filter((f) => !f.advanced),
    [tabVisibleFields]
  );

  const advancedFields = useMemo(
    () => tabVisibleFields.filter((f) => Boolean(f.advanced)),
    [tabVisibleFields]
  );

  const modifiedAdvancedCount = useMemo(
    () => advancedFields.filter((f) => isParamFieldModified(f, values[f.key])).length,
    [advancedFields, values]
  );

  const setField = (key: string, val: unknown) => {
    setSavedNotice(false);
    setValues((prev) => ({ ...prev, [key]: val }));
  };

  const setTableCell = (
    field: ToolParamField,
    rowMeta: ToolConfigTableRowMeta,
    columnKey: string,
    nextVal: unknown
  ) => {
    setSavedNotice(false);
    const columns = field.columns || [];
    setValues((prev) => {
      const prevTable =
        prev[field.key] && typeof prev[field.key] === 'object' && !Array.isArray(prev[field.key])
          ? (prev[field.key] as TableValueMap)
          : {};
      const currentRow =
        prevTable[rowMeta.id] && typeof prevTable[rowMeta.id] === 'object'
          ? prevTable[rowMeta.id]
          : {};
      const nextRow = applyTableCellChange(
        columns,
        rowMeta,
        currentRow,
        columnKey,
        nextVal,
        prev
      );
      return {
        ...prev,
        [field.key]: {
          ...prevTable,
          [rowMeta.id]: nextRow,
        },
      };
    });
  };

  const handlePickDirectory = async (field: ToolParamField) => {
    setPickingKey(field.key);
    setError(null);
    try {
      const current =
        typeof values[field.key] === 'string' ? (values[field.key] as string) : undefined;
      const res = await api.pickDirectory(current || undefined);
      if (!res.cancelled && res.path) {
        setField(field.key, res.path);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPickingKey(null);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isMutating || loading) return;

    for (const f of visibleFields) {
      if (f.required && f.type !== 'table') {
        const val = values[f.key];
        if (val === undefined || val === null || String(val).trim() === '') {
          const targetTabId = resolveFieldTabId(f, tabs);
          if (targetTabId) {
            setActiveTabId(targetTabId);
          }
          if (f.advanced) {
            const key = targetTabId || '__default__';
            setAdvancedOpenByTab((prev) => ({ ...prev, [key]: true }));
          }
          setError(`请填写 ${f.label}`);
          return;
        }
      }
    }

    setSaving(true);
    setError(null);
    setSavedNotice(false);
    try {
      const submitted = collectVisibleParamValues(fields, values);
      await api.saveToolConfig(tool.manifest.id, submitted);
      await onSaved?.();
      if (embedded) {
        try {
          const refreshed = await api.getToolConfig(tool.manifest.id);
          const effectiveFields =
            Array.isArray(refreshed.params) && refreshed.params.length > 0
              ? refreshed.params
              : staticFields;
          const effectiveDeclaredTabs =
            Array.isArray(refreshed.tabs) && refreshed.tabs.length > 0
              ? refreshed.tabs
              : staticTabs;
          const resolvedTabs = resolveConfigTabs(effectiveDeclaredTabs, effectiveFields);
          const nextPersisted = buildInitialParamValues(effectiveFields, refreshed.values);
          persistedValuesRef.current = nextPersisted;
          setFields(effectiveFields);
          setDeclaredTabs(effectiveDeclaredTabs);
          setActiveTabId((prev) => resolveActiveConfigTabId(resolvedTabs, prev));
          onSchemaChange?.(effectiveFields);
          setOptionsByKey(refreshed.optionsByKey || {});
          setValues(nextPersisted);
          setExpandedRows({});
        } catch {
          // ignore best-effort post-save refresh error
        }
        setSaving(false);
        setSavedNotice(true);
      } else {
        onCancel?.();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  };

  const handleDeleteTableRow = async (
    field: ToolParamField,
    rowMeta: ToolConfigTableRowMeta,
    deleteAction: ToolConfigTableRowDelete
  ) => {
    if (loading || isMutating) return;
    const expandKey = `${field.key}:${rowMeta.id}`;
    setDeletingRowKey(expandKey);
    setError(null);
    setSavedNotice(false);

    const prevPersisted = persistedValuesRef.current;
    try {
      const baseVisible = collectVisibleParamValues(fields, prevPersisted);
      const deletePayload = buildTableRowDeletePayload(
        baseVisible,
        prevPersisted,
        field.key,
        rowMeta.id,
        deleteAction
      );
      await api.saveToolConfig(tool.manifest.id, deletePayload);
      await onSaved?.();

      setExpandedRows((prev) => {
        if (!prev[expandKey]) return prev;
        const next = { ...prev };
        delete next[expandKey];
        return next;
      });

      try {
        const refreshed = await api.getToolConfig(tool.manifest.id);
        const effectiveFields =
          Array.isArray(refreshed.params) && refreshed.params.length > 0
            ? refreshed.params
            : staticFields;
        const effectiveDeclaredTabs =
          Array.isArray(refreshed.tabs) && refreshed.tabs.length > 0
            ? refreshed.tabs
            : staticTabs;
        const resolvedTabs = resolveConfigTabs(effectiveDeclaredTabs, effectiveFields);
        const nextPersisted = buildInitialParamValues(effectiveFields, refreshed.values);
        const mergedValues = mergeFormValuesAfterRowDelete(
          effectiveFields,
          prevPersisted,
          valuesRef.current,
          nextPersisted,
          field.key,
          rowMeta.id
        );
        persistedValuesRef.current = nextPersisted;
        setFields(effectiveFields);
        setDeclaredTabs(effectiveDeclaredTabs);
        setActiveTabId((prev) => resolveActiveConfigTabId(resolvedTabs, prev));
        onSchemaChange?.(effectiveFields);
        setOptionsByKey(refreshed.optionsByKey || {});
        setValues(mergedValues);
      } catch {
        setFields((prev) =>
          prev.map((item) =>
            item.key === field.key && Array.isArray(item.rows)
              ? { ...item, rows: item.rows.filter((r) => r.id !== rowMeta.id) }
              : item
          )
        );
        setValues((prev) => {
          const prevTable =
            prev[field.key] && typeof prev[field.key] === 'object' && !Array.isArray(prev[field.key])
              ? { ...(prev[field.key] as TableValueMap) }
              : {};
          delete prevTable[rowMeta.id];
          return { ...prev, [field.key]: prevTable };
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingRowKey(null);
    }
  };

  const setTableRowsBatchCell = (
    field: ToolParamField,
    targetRows: ToolConfigTableRowMeta[],
    columnKey: string,
    nextVal: unknown
  ) => {
    setSavedNotice(false);
    const columns = field.columns || [];
    setValues((prev) => {
      const prevTable =
        prev[field.key] && typeof prev[field.key] === 'object' && !Array.isArray(prev[field.key])
          ? (prev[field.key] as TableValueMap)
          : {};
      const nextTable: TableValueMap = { ...prevTable };
      for (const rowMeta of targetRows) {
        const currentRow =
          nextTable[rowMeta.id] && typeof nextTable[rowMeta.id] === 'object'
            ? nextTable[rowMeta.id]
            : {};
        nextTable[rowMeta.id] = applyTableCellChange(
          columns,
          rowMeta,
          currentRow,
          columnKey,
          nextVal,
          prev
        );
      }
      return {
        ...prev,
        [field.key]: nextTable,
      };
    });
  };

  const renderTreeTableField = (field: ToolParamField) => {
    const checkColKey = field.treeCheckColumn!;
    const allColumns = field.columns || [];
    const inlineColumns = allColumns.filter((c) => c.key !== checkColKey);
    const rows = field.rows || [];
    const tableVal =
      values[field.key] && typeof values[field.key] === 'object' && !Array.isArray(values[field.key])
        ? (values[field.key] as TableValueMap)
        : {};
    const tree = buildConfigRowTree(rows);

    const isRowChecked = (rowId: string) => Boolean(tableVal[rowId]?.[checkColKey]);
    const totalChecked = rows.filter((r) => isRowChecked(r.id)).length;

    const renderLeafRow = (rowMeta: ToolConfigTableRowMeta, depth: number) => {
      const rowVal =
        tableVal[rowMeta.id] && typeof tableVal[rowMeta.id] === 'object'
          ? tableVal[rowMeta.id]
          : {};
      const checked = Boolean(rowVal[checkColKey]);

      return (
        <div
          key={rowMeta.id}
          className={`config-tree-leaf${checked ? ' is-enabled' : ' is-disabled'}`}
          style={{ paddingLeft: `${12 + depth * 16}px` }}
        >
          <TreeCheckbox
            checked={checked}
            disabled={loading || saving}
            ariaLabel={`启用 ${rowMeta.label}`}
            onChange={(next) => setTableCell(field, rowMeta, checkColKey, next)}
          />
          <div className="config-tree-leaf-main" title={rowMeta.meta || rowMeta.label}>
            <span className="config-tree-leaf-name">{rowMeta.label}</span>
            {rowMeta.badge && (
              <span className={`config-tree-leaf-meta is-${rowMeta.badgeTone || 'neutral'}`}>
                {rowMeta.badge}
              </span>
            )}
          </div>
          {checked && (
            <div className="config-tree-leaf-controls">
              {inlineColumns.map((col) => {
                const editable = isTableCellEditable(col, rowVal);
                if (!editable) return null;

                if (col.type === 'boolean') {
                  const isActive = Boolean(rowVal[col.key]);
                  return (
                    <button
                      key={col.key}
                      type="button"
                      className={`config-tree-chip${isActive ? ' is-active' : ''}`}
                      disabled={loading || saving}
                      title={isActive ? `点击恢复可用` : `点击设为${col.label}`}
                      onClick={() => setTableCell(field, rowMeta, col.key, !isActive)}
                    >
                      <span
                        className={`config-tree-chip-dot${isActive ? ' is-paused' : ' is-ready'}`}
                        aria-hidden="true"
                      />
                      <span>{isActive ? col.label : '可用'}</span>
                    </button>
                  );
                }

                if (col.type === 'select') {
                  const opts = resolveTableCellOptions(col, rowMeta, rowVal);
                  return (
                    <div key={col.key} style={{ width: col.width || '108px' }}>
                      <Dropdown
                        value={String(rowVal[col.key] ?? '')}
                        options={opts}
                        onChange={(val) => setTableCell(field, rowMeta, col.key, val)}
                        placeholder={col.placeholder || ''}
                        ariaLabel={`${rowMeta.label} ${col.label}`}
                        variant="compact"
                        disabled={loading || saving}
                      />
                    </div>
                  );
                }

                if (col.type === 'readonly') {
                  return (
                    <span key={col.key} className="config-tree-leaf-meta">
                      {String(rowVal[col.key] ?? '')}
                    </span>
                  );
                }

                return (
                  <input
                    key={col.key}
                    type="text"
                    className="text-input config-tree-input"
                    style={{ width: col.width || '104px' }}
                    value={String(rowVal[col.key] ?? '')}
                    placeholder={col.placeholder || col.label}
                    aria-label={`${rowMeta.label} ${col.label}`}
                    disabled={loading || saving}
                    onChange={(e) => setTableCell(field, rowMeta, col.key, e.target.value)}
                  />
                );
              })}
            </div>
          )}
        </div>
      );
    };

    const renderTreeNode = (node: ConfigTreeNode): React.ReactNode => {
      if (!node.label) {
        return node.rows.map((r) => renderLeafRow(r, 0));
      }
      const groupKey = `${field.key}:${node.key}`;
      const isCollapsed = Boolean(collapsedGroups[groupKey]);
      const checkedCount = node.allRows.filter((r) => isRowChecked(r.id)).length;
      const allChecked = node.allRows.length > 0 && checkedCount === node.allRows.length;
      const someChecked = checkedCount > 0 && !allChecked;

      return (
        <div key={groupKey} className={`config-tree-branch depth-${node.depth}`}>
          <div
            className={`config-tree-header depth-${node.depth}`}
            style={{ paddingLeft: `${8 + node.depth * 16}px` }}
          >
            <button
              type="button"
              className="multiselect-tree-toggle"
              aria-expanded={!isCollapsed}
              aria-label={isCollapsed ? `展开 ${node.label}` : `收起 ${node.label}`}
              onClick={() =>
                setCollapsedGroups((prev) => ({
                  ...prev,
                  [groupKey]: !prev[groupKey],
                }))
              }
            >
              <Icon name={isCollapsed ? 'chevron-right' : 'chevron-down'} color="#6A6A6A" />
            </button>
            <TreeCheckbox
              checked={allChecked}
              indeterminate={someChecked}
              disabled={loading || saving}
              ariaLabel={`全选 ${node.label}`}
              onChange={(next) => setTableRowsBatchCell(field, node.allRows, checkColKey, next)}
            />
            <button
              type="button"
              className="config-tree-header-title"
              onClick={() =>
                setCollapsedGroups((prev) => ({
                  ...prev,
                  [groupKey]: !prev[groupKey],
                }))
              }
            >
              {node.label}
            </button>
            <span className="config-table-group-count">
              {checkedCount}/{node.allRows.length} 已启用
            </span>
          </div>
          {!isCollapsed && (
            <div className="config-tree-children">
              {node.children.map((child) => renderTreeNode(child))}
              {node.rows.map((r) => renderLeafRow(r, node.depth + 1))}
            </div>
          )}
        </div>
      );
    };

    return (
      <section key={field.key} className="config-table-section">
        <div className="config-tree-title-row">
          <span className="config-table-title">{field.label}</span>
          <span className="config-table-group-count">
            已启用 {totalChecked}/{rows.length}
          </span>
        </div>
        <div className="config-tree-box">
          {tree.map((node) => renderTreeNode(node))}
        </div>
      </section>
    );
  };

  const clearTableRowTextFields = (
    field: ToolParamField,
    rowMeta: ToolConfigTableRowMeta
  ) => {
    setSavedNotice(false);
    const columns = field.columns || [];
    setValues((prev) => {
      const prevTable =
        prev[field.key] && typeof prev[field.key] === 'object' && !Array.isArray(prev[field.key])
          ? (prev[field.key] as TableValueMap)
          : {};
      const currentRow =
        prevTable[rowMeta.id] && typeof prevTable[rowMeta.id] === 'object'
          ? prevTable[rowMeta.id]
          : {};
      const nextRow: Record<string, unknown> = { ...currentRow };
      for (const col of columns) {
        if (col.type === 'text' || col.type === 'textarea') {
          nextRow[col.key] = '';
        }
      }
      return {
        ...prev,
        [field.key]: {
          ...prevTable,
          [rowMeta.id]: nextRow,
        },
      };
    });
  };

  const renderListTableField = (field: ToolParamField) => {
    const columns = field.columns || [];
    const rows = field.rows || [];
    const tableVal =
      values[field.key] && typeof values[field.key] === 'object' && !Array.isArray(values[field.key])
        ? (values[field.key] as TableValueMap)
        : {};

    const { primaryColumn, secondaryColumns, textColumns, metaColumns } =
      classifyListTableColumns(columns);
    const deleteAction = resolveListRowDeleteAction(field, columns);

    const itemRows = rows.filter((r) => r.kind !== 'create');
    const createRows = rows.filter((r) => r.kind === 'create');

    const hasGroups = itemRows.some((r) => Boolean(r.group));
    const groupedRows: Array<{ group: string; items: ToolConfigTableRowMeta[] }> = [];
    if (hasGroups) {
      const byGroup = new Map<string, ToolConfigTableRowMeta[]>();
      for (const r of itemRows) {
        const g = r.group || '其他';
        if (!byGroup.has(g)) {
          const bucket: ToolConfigTableRowMeta[] = [];
          byGroup.set(g, bucket);
          groupedRows.push({ group: g, items: bucket });
        }
        byGroup.get(g)!.push(r);
      }
    } else if (itemRows.length > 0) {
      groupedRows.push({ group: '', items: itemRows });
    }

    const toggleExpanded = (expandKey: string) => {
      setExpandedRows((prev) => ({
        ...prev,
        [expandKey]: !prev[expandKey],
      }));
    };

    const renderMetaControl = (
      col: ToolConfigTableColumn,
      rowMeta: ToolConfigTableRowMeta,
      rowVal: Record<string, unknown>
    ) => {
      const locked = rowMeta.lockedColumns?.[col.key];
      const editable = isTableCellEditable(col, rowVal);

      if (!editable) {
        const inheritedText = resolveInheritedCellDisplay(col, rowMeta, rowVal, fields, values);
        return (
          <span key={col.key} className="config-list-meta-readonly" title={inheritedText}>
            {inheritedText}
          </span>
        );
      }

      if (locked !== undefined && locked !== false) {
        const lockedText =
          typeof locked === 'string' && locked.trim() ? locked : String(rowVal[col.key] ?? '');
        return (
          <span key={col.key} className="config-list-meta-readonly">
            {lockedText}
          </span>
        );
      }

      if (col.type === 'readonly') {
        return (
          <span key={col.key} className="config-list-meta-readonly">
            {String(rowVal[col.key] ?? '')}
          </span>
        );
      }

      if (col.type === 'select') {
        const opts = resolveListMetaSelectOptions(col, rowMeta, rowVal, deleteAction);
        const currentVal = String(rowVal[col.key] ?? '');
        if (
          deleteAction &&
          col.key === deleteAction.column &&
          opts.length === 1 &&
          opts[0].value === currentVal
        ) {
          return (
            <span key={col.key} className="config-list-meta-readonly">
              {opts[0].label}
            </span>
          );
        }
        return (
          <div
            key={col.key}
            className="config-list-editor-select"
            style={col.width ? { width: col.width } : undefined}
          >
            <Dropdown
              value={currentVal}
              options={opts}
              onChange={(val) => setTableCell(field, rowMeta, col.key, val)}
              placeholder={col.placeholder || col.label}
              ariaLabel={`${rowMeta.label} ${col.label}`}
              variant="compact"
              disabled={loading || isMutating}
            />
          </div>
        );
      }

      if (col.type === 'boolean') {
        return (
          <label key={col.key} className="config-list-editor-toggle">
            <span>{col.label}</span>
            <span className="toggle-control">
              <input
                type="checkbox"
                className="toggle-input"
                checked={Boolean(rowVal[col.key])}
                disabled={loading || isMutating}
                aria-label={`${rowMeta.label} ${col.label}`}
                onChange={(e) => setTableCell(field, rowMeta, col.key, e.target.checked)}
              />
              <span className="toggle-track" aria-hidden="true" />
            </span>
          </label>
        );
      }

      return (
        <input
          key={col.key}
          type="text"
          className="text-input config-list-input"
          style={col.width ? { width: col.width } : undefined}
          value={String(rowVal[col.key] ?? '')}
          placeholder={col.placeholder || col.label}
          aria-label={`${rowMeta.label} ${col.label}`}
          disabled={loading || isMutating}
          onChange={(e) => setTableCell(field, rowMeta, col.key, e.target.value)}
        />
      );
    };

    const renderExpandedEditor = (
      rowMeta: ToolConfigTableRowMeta,
      rowVal: Record<string, unknown>,
      expandKey: string,
      isCreate: boolean
    ) => {
      const cleanCreateLabel = rowMeta.label.replace(/^\+\s*/, '');
      const canDelete = !isCreate && canDeleteListRow(deleteAction, columns, rowMeta, rowVal);
      const isDeleting = deletingRowKey === expandKey;
      const deleteLabel = deleteAction?.label || '删除';
      return (
        <div
          key={rowMeta.id}
          className={`config-list-editor${isDeleting ? ' is-deleting' : ''}`}
        >
          <div className="config-list-editor-head">
            <div className="config-list-editor-lead" title={rowMeta.meta || rowMeta.label}>
              {rowMeta.code ? (
                <span className="config-list-code">{rowMeta.code}</span>
              ) : (
                <span className="config-list-editor-title">
                  {isCreate ? cleanCreateLabel : rowMeta.label}
                </span>
              )}
              {rowMeta.badge && <span className="config-list-badge">{rowMeta.badge}</span>}
            </div>

            <div className="config-list-editor-controls">
              {metaColumns.map((col) => renderMetaControl(col, rowMeta, rowVal))}
              {canDelete && deleteAction && (
                <button
                  type="button"
                  className="config-list-delete-btn node-action-btn danger"
                  title={deleteLabel}
                  aria-label={`${deleteLabel} ${rowMeta.label}`}
                  disabled={loading || isMutating}
                  onClick={() => void handleDeleteTableRow(field, rowMeta, deleteAction)}
                >
                  <Icon name="trash" />
                </button>
              )}
              <button
                type="button"
                className="config-list-collapse-btn"
                disabled={isDeleting}
                onClick={() => {
                  if (isCreate) {
                    clearTableRowTextFields(field, rowMeta);
                  }
                  toggleExpanded(expandKey);
                }}
              >
                {isCreate ? '取消' : '收起'}
              </button>
            </div>
          </div>

          <div className="config-list-editor-fields">
            {textColumns.map((col) => {
              const editable = isTableCellEditable(col, rowVal);
              const locked = rowMeta.lockedColumns?.[col.key];
              const isDisabled =
                loading || isMutating || !editable || (locked !== undefined && locked !== false);
              const val = String(rowVal[col.key] ?? '');
              const inputId = `cfg-list-${field.key}-${rowMeta.id}-${col.key}`;

              return (
                <div key={col.key} className="config-list-field">
                  <label className="config-list-field-label" htmlFor={inputId}>
                    {col.label}
                  </label>
                  {col.type === 'textarea' ? (
                    <textarea
                      id={inputId}
                      className="text-input config-list-textarea"
                      rows={Math.min(5, Math.max(2, Math.ceil(val.length / 64)))}
                      value={val}
                      placeholder={col.placeholder || ''}
                      disabled={isDisabled}
                      onChange={(e) => setTableCell(field, rowMeta, col.key, e.target.value)}
                    />
                  ) : (
                    <input
                      id={inputId}
                      type="text"
                      className="text-input config-list-input"
                      value={val}
                      placeholder={col.placeholder || ''}
                      disabled={isDisabled}
                      onChange={(e) => setTableCell(field, rowMeta, col.key, e.target.value)}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>
      );
    };

    const renderItemRow = (rowMeta: ToolConfigTableRowMeta) => {
      const rowVal =
        tableVal[rowMeta.id] && typeof tableVal[rowMeta.id] === 'object'
          ? tableVal[rowMeta.id]
          : {};
      const expandKey = `${field.key}:${rowMeta.id}`;
      const isExpanded = Boolean(expandedRows[expandKey]);

      if (isExpanded) {
        return renderExpandedEditor(rowMeta, rowVal, expandKey, false);
      }

      const primaryText = primaryColumn
        ? String(rowVal[primaryColumn.key] ?? '').trim()
        : rowMeta.label;
      const secondaryText = secondaryColumns
        .map((col) => String(rowVal[col.key] ?? '').trim())
        .filter(Boolean)
        .join(' · ');
      const rowTone = resolveListRowTone(metaColumns, rowMeta, rowVal);
      const canDelete = canDeleteListRow(deleteAction, columns, rowMeta, rowVal);
      const isDeleting = deletingRowKey === expandKey;
      const deleteLabel = deleteAction?.label || '删除';

      return (
        <div
          key={rowMeta.id}
          role="button"
          tabIndex={0}
          className={`config-list-item${rowTone ? ` is-tone-${rowTone}` : ''}${isDeleting ? ' is-deleting' : ''}`}
          title={rowMeta.meta || primaryText || rowMeta.label}
          onClick={() => {
            if (isDeleting) return;
            toggleExpanded(expandKey);
          }}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget || isDeleting) return;
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              toggleExpanded(expandKey);
            }
          }}
        >
          <div className="config-list-item-top">
            {rowMeta.code && <span className="config-list-code">{rowMeta.code}</span>}
            <span className="config-list-primary">
              {primaryText || primaryColumn?.placeholder || rowMeta.label}
            </span>
            <div className="config-list-meta-group">
              {metaColumns.map((col) => {
                if (col.type === 'select') {
                  const opts = resolveTableCellOptions(col, rowMeta, rowVal);
                  const currentVal = String(rowVal[col.key] ?? '');
                  const selected = opts.find((o) => o.value === currentVal);
                  const display = selected?.label || currentVal;
                  if (!display) return null;
                  const tone = selected?.badgeTone;
                  return (
                    <span
                      key={col.key}
                      className={`config-list-meta-token${tone ? ` is-${tone}` : ''}`}
                    >
                      {tone && tone !== 'neutral' && (
                        <span className={`config-list-dot is-${tone}`} aria-hidden="true" />
                      )}
                      <span>{display}</span>
                    </span>
                  );
                }
                if (col.type === 'boolean') {
                  return rowVal[col.key] ? (
                    <span key={col.key} className="config-list-meta-token">
                      {col.label}
                    </span>
                  ) : null;
                }
                const txt = String(rowVal[col.key] ?? '').trim();
                return txt ? (
                  <span key={col.key} className="config-list-meta-token">
                    {txt}
                  </span>
                ) : null;
              })}
              <span className={`config-list-item-actions${canDelete ? ' has-delete' : ''}`}>
                <span className="config-list-edit-hint" aria-hidden="true">
                  <Icon name="edit" color="#6A6A6A" />
                </span>
                {canDelete && deleteAction && (
                  <button
                    type="button"
                    className="config-list-delete-btn node-action-btn danger"
                    title={deleteLabel}
                    aria-label={`${deleteLabel} ${primaryText || rowMeta.label}`}
                    disabled={loading || isMutating}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleDeleteTableRow(field, rowMeta, deleteAction);
                    }}
                    onKeyDown={(e) => {
                      e.stopPropagation();
                    }}
                  >
                    <Icon name="trash" />
                  </button>
                )}
              </span>
            </div>
          </div>

          {(secondaryText || rowMeta.badge) && (
            <div className={`config-list-item-sub${rowMeta.code ? ' has-code-indent' : ''}`}>
              <span className="config-list-secondary">{secondaryText}</span>
              {rowMeta.badge && <span className="config-list-badge">{rowMeta.badge}</span>}
            </div>
          )}
        </div>
      );
    };

    const renderCreateRow = (rowMeta: ToolConfigTableRowMeta) => {
      const rowVal =
        tableVal[rowMeta.id] && typeof tableVal[rowMeta.id] === 'object'
          ? tableVal[rowMeta.id]
          : {};
      const expandKey = `${field.key}:${rowMeta.id}`;
      const isExpanded = Boolean(expandedRows[expandKey]);

      if (isExpanded) {
        return renderExpandedEditor(rowMeta, rowVal, expandKey, true);
      }

      const hasDraft = hasListRowTextContent(columns, rowVal);
      const cleanLabel = rowMeta.label.replace(/^\+\s*/, '');

      return (
        <button
          key={rowMeta.id}
          type="button"
          className="config-list-add-btn"
          disabled={loading || isMutating}
          title={rowMeta.meta || cleanLabel}
          onClick={() => toggleExpanded(expandKey)}
        >
          <span className="config-list-add-lead">
            <Icon name="add" color="currentColor" />
            <span>{cleanLabel}</span>
            {hasDraft && <span className="config-list-draft-pill">待保存</span>}
          </span>
          {rowMeta.badge && <span className="config-list-add-meta">{rowMeta.badge}</span>}
        </button>
      );
    };

    return (
      <section key={field.key} className="config-table-section">
        <div className="config-table-title-row">
          <span className="config-table-title">{field.label}</span>
          {(field.summary || itemRows.length > 0) && (
            <span className="config-table-group-count">
              {field.summary || `${itemRows.length} 条`}
            </span>
          )}
        </div>

        <div className="config-list">
          {groupedRows.map(({ group, items }) => {
            if (!group) {
              return (
                <div key="__ungrouped__" className="config-list-group">
                  {items.map(renderItemRow)}
                </div>
              );
            }
            const groupKey = `${field.key}:${group}`;
            const isCollapsed = Boolean(collapsedGroups[groupKey]);
            return (
              <div key={groupKey} className="config-list-group">
                <button
                  type="button"
                  className="config-table-group-header"
                  aria-expanded={!isCollapsed}
                  onClick={() =>
                    setCollapsedGroups((prev) => ({
                      ...prev,
                      [groupKey]: !prev[groupKey],
                    }))
                  }
                >
                  <span className="config-table-group-lead">
                    <Icon name={isCollapsed ? 'chevron-right' : 'chevron-down'} color="#6A6A6A" />
                    <span className="config-table-group-title">{group}</span>
                  </span>
                  <span className="config-table-group-count">{items.length}</span>
                </button>
                {!isCollapsed && items.map(renderItemRow)}
              </div>
            );
          })}

          {createRows.length > 0 && (
            <div className="config-list-create-wrap">
              {createRows.map(renderCreateRow)}
            </div>
          )}
        </div>
      </section>
    );
  };

  const renderTableField = (field: ToolParamField) => {
    if (field.treeCheckColumn) {
      return renderTreeTableField(field);
    }
    if (field.layout === 'list') {
      return renderListTableField(field);
    }
    const columns = field.columns || [];
    const rows = field.rows || [];
    const tableVal =
      values[field.key] && typeof values[field.key] === 'object' && !Array.isArray(values[field.key])
        ? (values[field.key] as TableValueMap)
        : {};

    const gridTemplateColumns = [
      'minmax(128px, 1.15fr)',
      ...columns.map((col) => col.width || 'minmax(156px, 1.4fr)'),
    ].join(' ');

    const hasGroups = rows.some((r) => Boolean(r.group));
    const groupedRows: Array<{ group: string; items: ToolConfigTableRowMeta[] }> = [];
    if (hasGroups) {
      const byGroup = new Map<string, ToolConfigTableRowMeta[]>();
      for (const r of rows) {
        const g = r.group || '其他';
        if (!byGroup.has(g)) {
          const bucket: ToolConfigTableRowMeta[] = [];
          byGroup.set(g, bucket);
          groupedRows.push({ group: g, items: bucket });
        }
        byGroup.get(g)!.push(r);
      }
    } else {
      groupedRows.push({ group: '', items: rows });
    }

    const renderRow = (rowMeta: ToolConfigTableRowMeta) => {
      const rowVal =
        tableVal[rowMeta.id] && typeof tableVal[rowMeta.id] === 'object'
          ? tableVal[rowMeta.id]
          : {};
      return (
        <div
          key={rowMeta.id}
          className="config-table-row"
          style={{ gridTemplateColumns }}
        >
          <div className="config-table-row-label" title={rowMeta.meta || rowMeta.label}>
            <span className="config-table-row-name">{rowMeta.label}</span>
          </div>

          {columns.map((col) => {
            const locked = rowMeta.lockedColumns?.[col.key];
            const editable = isTableCellEditable(col, rowVal);

            if (!editable) {
              const inheritedText = resolveInheritedCellDisplay(
                col,
                rowMeta,
                rowVal,
                fields,
                values
              );
              return (
                <div key={col.key} className="config-table-cell">
                  <span className="config-table-inherited" title={inheritedText}>
                    {inheritedText}
                  </span>
                </div>
              );
            }

            if (locked !== undefined && locked !== false) {
              const lockedText =
                typeof locked === 'string' && locked.trim()
                  ? locked
                  : String(rowVal[col.key] ?? '');
              return (
                <div key={col.key} className="config-table-cell">
                  <span className="config-table-locked">{lockedText}</span>
                </div>
              );
            }

            if (col.type === 'readonly') {
              return (
                <div key={col.key} className="config-table-cell">
                  <span className="config-table-locked" title={String(rowVal[col.key] ?? '')}>
                    {String(rowVal[col.key] ?? '')}
                  </span>
                </div>
              );
            }

            if (col.type === 'select') {
              const opts = resolveTableCellOptions(col, rowMeta, rowVal);
              return (
                <div key={col.key} className="config-table-cell">
                  <Dropdown
                    value={String(rowVal[col.key] ?? '')}
                    options={opts}
                    onChange={(val) => setTableCell(field, rowMeta, col.key, val)}
                    placeholder={col.placeholder || ''}
                    ariaLabel={`${rowMeta.label} ${col.label}`}
                    variant="compact"
                    disabled={loading || saving}
                  />
                </div>
              );
            }

            if (col.type === 'boolean') {
              return (
                <div key={col.key} className="config-table-cell">
                  <label className="toggle-control">
                    <input
                      type="checkbox"
                      className="toggle-input"
                      checked={Boolean(rowVal[col.key])}
                      disabled={loading || saving}
                      aria-label={`${rowMeta.label} ${col.label}`}
                      onChange={(e) =>
                        setTableCell(field, rowMeta, col.key, e.target.checked)
                      }
                    />
                    <span className="toggle-track" aria-hidden="true" />
                  </label>
                </div>
              );
            }

            return (
              <div key={col.key} className="config-table-cell">
                <input
                  type="text"
                  className="text-input config-table-input"
                  value={String(rowVal[col.key] ?? '')}
                  placeholder={col.placeholder || ''}
                  aria-label={`${rowMeta.label} ${col.label}`}
                  disabled={loading || saving}
                  onChange={(e) => setTableCell(field, rowMeta, col.key, e.target.value)}
                />
              </div>
            );
          })}
        </div>
      );
    };

    return (
      <section key={field.key} className="config-table-section">
        <div className="config-table-title-row">
          <span className="config-table-title">{field.label}</span>
          {field.summary && <span className="config-table-group-count">{field.summary}</span>}
        </div>
        <div className="config-table">
          <div className="config-table-inner">
            <div className="config-table-head" style={{ gridTemplateColumns }}>
              <div className="config-table-th">名称</div>
              {columns.map((col) => (
                <div key={col.key} className="config-table-th">
                  {col.label}
                </div>
              ))}
            </div>

            <div className="config-table-body">
              {groupedRows.map(({ group, items }) => {
                if (!group) {
                  return items.map(renderRow);
                }
                const groupKey = `${field.key}:${group}`;
                const isCollapsed = Boolean(collapsedGroups[groupKey]);
                return (
                  <div key={groupKey} className="config-table-group">
                    <button
                      type="button"
                      className="config-table-group-header"
                      aria-expanded={!isCollapsed}
                      onClick={() =>
                        setCollapsedGroups((prev) => ({
                          ...prev,
                          [groupKey]: !prev[groupKey],
                        }))
                      }
                    >
                      <span className="config-table-group-lead">
                        <Icon name={isCollapsed ? 'chevron-right' : 'chevron-down'} color="#6A6A6A" />
                        <span className="config-table-group-title">{group}</span>
                      </span>
                      <span className="config-table-group-count">{items.length}</span>
                    </button>
                    {!isCollapsed && items.map(renderRow)}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </section>
    );
  };

  const renderField = (field: ToolParamField) => {
    if (field.type === 'table') {
      return renderTableField(field);
    }

    if (field.type === 'boolean') {
      return (
        <label key={field.key} className="toggle-row" htmlFor={`cfg-field-${field.key}`}>
          <span className="toggle-label">{field.label}</span>
          <span className="toggle-control">
            <input
              id={`cfg-field-${field.key}`}
              type="checkbox"
              className="toggle-input"
              checked={Boolean(values[field.key])}
              disabled={loading || saving}
              onChange={(e) => setField(field.key, e.target.checked)}
            />
            <span className="toggle-track" aria-hidden="true" />
          </span>
        </label>
      );
    }

    const selectOptions =
      field.type === 'select'
        ? mergeSelectOptions(field.options, optionsByKey[field.key], values[field.key])
        : [];

    return (
      <div key={field.key} className="field-group">
        <label className="field-label" htmlFor={`cfg-field-${field.key}`}>
          {field.label}
        </label>

        {field.type === 'directory' ? (
          <div className="field-row">
            <input
              id={`cfg-field-${field.key}`}
              type="text"
              className="text-input"
              value={String(values[field.key] ?? '')}
              placeholder={field.placeholder || ''}
              disabled={loading || saving}
              onChange={(e) => setField(field.key, e.target.value)}
            />
            <button
              type="button"
              className="icon-btn"
              onClick={() => handlePickDirectory(field)}
              disabled={loading || saving || pickingKey === field.key}
            >
              <Icon name="folder" />
              <span>选择</span>
            </button>
          </div>
        ) : field.type === 'textarea' ? (
          <textarea
            id={`cfg-field-${field.key}`}
            className="text-input textarea-input"
            value={String(values[field.key] ?? '')}
            placeholder={field.placeholder || ''}
            disabled={loading || saving}
            onChange={(e) => setField(field.key, e.target.value)}
          />
        ) : field.type === 'select' ? (
          <Dropdown
            id={`cfg-field-${field.key}`}
            value={String(values[field.key] ?? '')}
            options={selectOptions.map((opt) => ({ value: opt.value, label: opt.label }))}
            onChange={(val) => setField(field.key, val)}
            placeholder={field.placeholder || ''}
            ariaLabel={field.label}
            variant="field"
            disabled={loading || saving}
          />
        ) : (
          <input
            id={`cfg-field-${field.key}`}
            type={field.type === 'number' ? 'number' : 'text'}
            className="text-input"
            value={String(values[field.key] ?? '')}
            placeholder={field.placeholder || ''}
            disabled={loading || saving}
            onChange={(e) => setField(field.key, e.target.value)}
          />
        )}
      </div>
    );
  };

  const formBody = (
    <>
      {embedded && heading && (
        <div className={`settings-content-header${tabs.length >= 2 ? ' has-subtabs' : ''}`}>
          <h1 className="settings-content-title">{heading}</h1>
        </div>
      )}
      {externalError && <p className="error-text">{externalError}</p>}
      {loading && fields.length === 0 ? (
        <div className="settings-loading">加载中…</div>
      ) : (
        <>
          {tabs.length >= 2 && (
            <div className="config-subtabs" role="tablist" aria-label={heading || tool.manifest.name}>
              {tabs.map((tab) => {
                const isActive = tab.id === effectiveTabId;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    className={`config-subtab ${isActive ? 'is-active' : ''}`}
                    onClick={() => setActiveTabId(tab.id)}
                  >
                    <span>{tab.label}</span>
                    {tab.badge && <span className="config-subtab-badge">{tab.badge}</span>}
                  </button>
                );
              })}
            </div>
          )}

          <div className="form-stack">
            {primaryFields.map((field) => renderField(field))}
          </div>

          {advancedFields.length > 0 && (
            <div className="modal-disclosure-bar">
              <button
                type="button"
                className={`disclosure-btn ${advancedOpen ? 'is-open' : ''}`}
                aria-expanded={advancedOpen}
                onClick={() =>
                  setAdvancedOpenByTab((prev) => ({
                    ...prev,
                    [advancedTabKey]: !prev[advancedTabKey],
                  }))
                }
              >
                <span className={`disclosure-chevron ${advancedOpen ? 'is-open' : ''}`}>
                  <Icon name="chevron-right" />
                </span>
                <span>高级选项</span>
                {!advancedOpen && modifiedAdvancedCount > 0 && (
                  <span className="disclosure-dot" aria-hidden="true" />
                )}
              </button>
            </div>
          )}

          {advancedOpen && advancedFields.length > 0 && (
            <div className="form-stack modal-advanced-stack">
              {advancedFields.map((field) => renderField(field))}
            </div>
          )}
        </>
      )}

      {error && <p className="error-text">{error}</p>}
    </>
  );

  return (
    <form
      onSubmit={handleSubmit}
      className={embedded ? 'settings-form' : 'modal-form'}
    >
      <div className={embedded ? 'settings-form-scroll' : 'modal-body'}>
        {embedded ? <div className="settings-page-container">{formBody}</div> : formBody}
      </div>

      <div className={embedded ? 'settings-form-footer' : 'modal-footer'}>
        {embedded ? (
          <div className="settings-page-footer-inner">
            {savedNotice && <span className="settings-saved-notice">已保存</span>}
            <button type="submit" className="primary-btn" disabled={loading || isMutating}>
              {saving ? '保存中…' : '保存'}
            </button>
          </div>
        ) : (
          <>
            {onCancel && (
              <button type="button" className="icon-btn" onClick={onCancel} disabled={isMutating}>
                取消
              </button>
            )}
            <button type="submit" className="primary-btn" disabled={loading || isMutating}>
              {saving ? '保存中…' : '保存'}
            </button>
          </>
        )}
      </div>
    </form>
  );
};
