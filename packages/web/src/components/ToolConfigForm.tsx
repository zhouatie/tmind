import React, { useEffect, useMemo, useState } from 'react';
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
  isTableCellEditable,
  resolveInheritedCellDisplay,
  resolveTableCellOptions,
} from '../config-table';
import type {
  InstalledTool,
  ToolConfigTableRowMeta,
  ToolParamField,
  ToolParamOption,
} from '../types';
import { Dropdown } from './Dropdown';
import { Icon } from './Icon';

export interface ToolConfigFormProps {
  tool: InstalledTool;
  embedded?: boolean;
  onCancel?: () => void;
  onSaved?: () => Promise<void> | void;
  onSavingChange?: (saving: boolean) => void;
  onSchemaChange?: (fields: ToolParamField[]) => void;
}

type TableValueMap = Record<string, Record<string, unknown>>;

export const ToolConfigForm: React.FC<ToolConfigFormProps> = ({
  tool,
  embedded = false,
  onCancel,
  onSaved,
  onSavingChange,
  onSchemaChange,
}) => {
  const staticFields = tool.manifest.configure?.params || [];

  const [fields, setFields] = useState<ToolParamField[]>(staticFields);
  const [values, setValues] = useState<Record<string, unknown>>(() =>
    buildInitialParamValues(staticFields)
  );
  const [optionsByKey, setOptionsByKey] = useState<Record<string, ToolParamOption[]>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [pickingKey, setPickingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    onSavingChange?.(saving);
  }, [saving, onSavingChange]);

  useEffect(() => {
    let active = true;
    const initialStatic = tool.manifest.configure?.params || [];
    setFields(initialStatic);
    setValues(buildInitialParamValues(initialStatic));
    setOptionsByKey({});
    setAdvancedOpen(false);
    setSavedNotice(false);
    setLoading(true);
    setError(null);

    api
      .getToolConfig(tool.manifest.id)
      .then((res) => {
        if (!active) return;
        const effectiveFields =
          Array.isArray(res.params) && res.params.length > 0 ? res.params : initialStatic;
        setFields(effectiveFields);
        onSchemaChange?.(effectiveFields);
        setOptionsByKey(res.optionsByKey || {});
        setValues(buildInitialParamValues(effectiveFields, res.values));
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

  const visibleFields = useMemo(
    () => fields.filter((f) => isParamFieldVisible(f, values, fields)),
    [fields, values]
  );

  const primaryFields = useMemo(
    () => visibleFields.filter((f) => !f.advanced),
    [visibleFields]
  );

  const advancedFields = useMemo(
    () => visibleFields.filter((f) => Boolean(f.advanced)),
    [visibleFields]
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
    if (saving || loading) return;

    for (const f of visibleFields) {
      if (f.required && f.type !== 'table') {
        const val = values[f.key];
        if (val === undefined || val === null || String(val).trim() === '') {
          if (f.advanced) setAdvancedOpen(true);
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

  const renderTableField = (field: ToolParamField) => {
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

    return (
      <section key={field.key} className="config-table-section">
        <div className="config-table-title">{field.label}</div>
        <div className="config-table">
          <div className="config-table-head" style={{ gridTemplateColumns }}>
            <div className="config-table-th">名称</div>
            {columns.map((col) => (
              <div key={col.key} className="config-table-th">
                {col.label}
              </div>
            ))}
          </div>

          <div className="config-table-body">
            {rows.map((rowMeta) => {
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
                          <span className="config-table-locked">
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
            })}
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

  return (
    <form
      onSubmit={handleSubmit}
      className={embedded ? 'settings-form' : undefined}
    >
      <div className={embedded ? 'settings-form-scroll' : undefined}>
        {loading && fields.length === 0 ? (
          <div className="settings-loading">加载中…</div>
        ) : (
          <>
            <div className="form-stack">
              {primaryFields.map((field) => renderField(field))}
            </div>

            {advancedFields.length > 0 && (
              <div className="modal-disclosure-bar">
                <button
                  type="button"
                  className={`disclosure-btn ${advancedOpen ? 'is-open' : ''}`}
                  aria-expanded={advancedOpen}
                  onClick={() => setAdvancedOpen((prev) => !prev)}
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
      </div>

      <div className={embedded ? 'settings-form-footer' : 'modal-footer'}>
        {embedded && savedNotice && <span className="settings-saved-notice">已保存</span>}
        {!embedded && onCancel && (
          <button type="button" className="icon-btn" onClick={onCancel} disabled={saving}>
            取消
          </button>
        )}
        <button type="submit" className="primary-btn" disabled={loading || saving}>
          {saving ? '保存中…' : '保存'}
        </button>
      </div>
    </form>
  );
};
