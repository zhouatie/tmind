import React, { useState } from 'react';
import { api } from '../api';
import type { ToolParamField } from '../types';
import { Dropdown } from './Dropdown';
import { Icon } from './Icon';

export interface StartRunModalProps {
  workflowName: string;
  inputs: ToolParamField[];
  nextRunIndex: number;
  onCancel: () => void;
  onOpenInputsConfig: () => void;
  onSubmit: (payload: { name?: string; inputs: Record<string, unknown> }) => Promise<void>;
}

export const StartRunModal: React.FC<StartRunModalProps> = ({
  inputs,
  nextRunIndex,
  onCancel,
  onOpenInputsConfig,
  onSubmit,
}) => {
  const [runName, setRunName] = useState('');
  const [values, setValues] = useState<Record<string, unknown>>(() => {
    const initial: Record<string, unknown> = {};
    for (const f of inputs) {
      if (f.default !== undefined) {
        initial[f.key] = f.default;
      } else if (f.type === 'boolean') {
        initial[f.key] = false;
      } else {
        initial[f.key] = '';
      }
    }
    return initial;
  });
  const [pickingKey, setPickingKey] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
    for (const f of inputs) {
      if (f.required) {
        const val = values[f.key];
        if (val === undefined || val === null || String(val).trim() === '') {
          setError(`请填写 ${f.label}`);
          return;
        }
      }
    }
    setSubmitting(true);
    setError(null);
    try {
      await onSubmit({
        name: runName.trim() || undefined,
        inputs: values,
      });
      onCancel();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={onCancel}>
      <div className="modal-panel" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 className="modal-title">新一轮</h2>
          <div className="drawer-actions">
            <button
              type="button"
              className="node-action-btn"
              title="配置输入"
              onClick={() => {
                onCancel();
                onOpenInputsConfig();
              }}
            >
              <Icon name="settings" />
            </button>
            <button type="button" className="node-action-btn" onClick={onCancel}>
              <Icon name="close" />
            </button>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="form-stack">
          {inputs.map((field, idx) => (
            <div key={field.key} className="field-group">
              <label className="field-label" htmlFor={`run-input-${field.key}`}>
                {field.label}
              </label>

              {field.type === 'directory' ? (
                <div className="field-row">
                  <input
                    id={`run-input-${field.key}`}
                    type="text"
                    className="text-input"
                    value={String(values[field.key] ?? '')}
                    placeholder={field.placeholder || ''}
                    onChange={(e) => setField(field.key, e.target.value)}
                    autoFocus={idx === 0}
                  />
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => handlePickDirectory(field)}
                    disabled={pickingKey === field.key}
                  >
                    <Icon name="folder" />
                    <span>选择</span>
                  </button>
                </div>
              ) : field.type === 'textarea' ? (
                <textarea
                  id={`run-input-${field.key}`}
                  className="textarea-input"
                  value={String(values[field.key] ?? '')}
                  placeholder={field.placeholder || ''}
                  onChange={(e) => setField(field.key, e.target.value)}
                  autoFocus={idx === 0}
                />
              ) : field.type === 'select' ? (
                <Dropdown
                  id={`run-input-${field.key}`}
                  value={String(values[field.key] ?? '')}
                  options={(field.options || []).map((opt) => ({
                    value: opt.value,
                    label: opt.label,
                  }))}
                  onChange={(val) => setField(field.key, val)}
                  ariaLabel={field.label}
                  variant="field"
                />
              ) : field.type === 'boolean' ? (
                <label className="checkbox-row">
                  <input
                    id={`run-input-${field.key}`}
                    type="checkbox"
                    checked={Boolean(values[field.key])}
                    onChange={(e) => setField(field.key, e.target.checked)}
                  />
                  <span>{field.label}</span>
                </label>
              ) : (
                <input
                  id={`run-input-${field.key}`}
                  type={field.type === 'number' ? 'number' : 'text'}
                  className="text-input"
                  value={String(values[field.key] ?? '')}
                  placeholder={field.placeholder || ''}
                  onChange={(e) => setField(field.key, e.target.value)}
                  autoFocus={idx === 0}
                />
              )}
            </div>
          ))}

          <div className="field-group">
            <label className="field-label" htmlFor="run-name-input">
              轮次名称
            </label>
            <input
              id="run-name-input"
              type="text"
              className="text-input"
              value={runName}
              placeholder={`#${nextRunIndex}`}
              onChange={(e) => setRunName(e.target.value)}
              autoFocus={inputs.length === 0}
            />
          </div>

          {error && <p className="error-text">{error}</p>}

          <div className="modal-footer">
            <button type="button" className="icon-btn" onClick={onCancel}>
              取消
            </button>
            <button type="submit" className="primary-btn" disabled={submitting}>
              <Icon name="play" color="#FFFFFF" />
              <span>开始</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
