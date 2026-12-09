import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import {
  buildInitialParamValues,
  collectVisibleParamValues,
  isParamFieldModified,
  isParamFieldVisible,
  mergeSelectOptions,
} from '../param-visibility';
import type { InstalledTool, ToolParamField, ToolParamOption } from '../types';
import { useModalEscape } from '../use-modal-escape';
import { Dropdown } from './Dropdown';
import { Icon } from './Icon';

export interface ToolConfigModalProps {
  tool: InstalledTool;
  onCancel: () => void;
  onSaved?: () => Promise<void> | void;
}

export const ToolConfigModal: React.FC<ToolConfigModalProps> = ({
  tool,
  onCancel,
  onSaved,
}) => {
  const configure = tool.manifest.configure;
  const fields = configure?.params || [];

  const [values, setValues] = useState<Record<string, unknown>>(() =>
    buildInitialParamValues(fields)
  );
  const [optionsByKey, setOptionsByKey] = useState<Record<string, ToolParamOption[]>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [pickingKey, setPickingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useModalEscape(onCancel, { disabled: saving });

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    api
      .getToolConfig(tool.manifest.id)
      .then((res) => {
        if (!active) return;
        setOptionsByKey(res.optionsByKey || {});
        setValues(buildInitialParamValues(fields, res.values));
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
    setValues((prev) => ({ ...prev, [key]: val }));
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
      if (f.required) {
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
    try {
      const submitted = collectVisibleParamValues(fields, values);
      await api.saveToolConfig(tool.manifest.id, submitted);
      await onSaved?.();
      onCancel();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  };

  const renderField = (field: ToolParamField) => {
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
    <div className="modal-backdrop" onMouseDown={onCancel}>
      <div className="modal-panel" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 className="modal-title">{configure?.title || tool.manifest.name}</h2>
          <button type="button" className="node-action-btn" onClick={onCancel}>
            <Icon name="close" />
          </button>
        </div>

        <form onSubmit={handleSubmit}>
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

          {error && <p className="error-text">{error}</p>}

          <div className="modal-footer">
            <button type="button" className="icon-btn" onClick={onCancel} disabled={saving}>
              取消
            </button>
            <button type="submit" className="primary-btn" disabled={loading || saving}>
              {saving ? '保存中…' : '保存'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
