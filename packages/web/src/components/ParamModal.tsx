import React, { useMemo, useState } from 'react';
import { api } from '../api';
import { formatToolMeta, renderCommandPreview } from '../preview';
import type { InstalledTool, ToolParamField } from '../types';
import { extractReferencedInputKeys, suggestInputKey } from '../workflow-inputs';
import { Dropdown } from './Dropdown';
import { Icon } from './Icon';

export interface ParamModalProps {
  tool: InstalledTool;
  parentContext?: Record<string, string>;
  workflowInputs?: ToolParamField[];
  inputValues?: Record<string, unknown>;
  initialValues?: Record<string, unknown>;
  initialPauseAfter?: boolean;
  mode?: 'create' | 'edit';
  onCancel: () => void;
  onSave: (
    params: Record<string, unknown>,
    pauseAfter: boolean,
    autoRun: boolean,
    newWorkflowInputs?: ToolParamField[]
  ) => Promise<void>;
}

export const ParamModal: React.FC<ParamModalProps> = ({
  tool,
  parentContext,
  workflowInputs = [],
  inputValues,
  initialValues,
  initialPauseAfter = false,
  mode = 'create',
  onCancel,
  onSave,
}) => {
  const fields = tool.manifest.params || [];
  const [values, setValues] = useState<Record<string, unknown>>(() => {
    const initial: Record<string, unknown> = {};
    for (const f of fields) {
      if (initialValues && initialValues[f.key] !== undefined) {
        initial[f.key] = initialValues[f.key];
      } else if (f.default !== undefined) {
        initial[f.key] = f.default;
      } else if (f.type === 'boolean') {
        initial[f.key] = false;
      } else {
        initial[f.key] = '';
      }
    }
    return initial;
  });

  const [pauseAfter, setPauseAfter] = useState<boolean>(initialPauseAfter);
  const [pendingInputs, setPendingInputs] = useState<ToolParamField[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [pickingKey, setPickingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const allWorkflowInputs = useMemo(
    () => [...workflowInputs, ...pendingInputs],
    [workflowInputs, pendingInputs]
  );

  const previewMeta = useMemo(
    () => formatToolMeta(tool.manifest, parentContext),
    [tool.manifest, parentContext]
  );

  const commandPreview = useMemo(
    () =>
      renderCommandPreview(
        tool.manifest,
        parentContext,
        values,
        allWorkflowInputs,
        inputValues
      ),
    [tool.manifest, parentContext, values, allWorkflowInputs, inputValues]
  );

  const usesInputTemplate = useMemo(
    () =>
      Object.values(values).some(
        (v) => typeof v === 'string' && /\{\{\s*inputs\./.test(v)
      ),
    [values]
  );

  const preferSaveOnly = usesInputTemplate && !inputValues;

  const setField = (key: string, val: unknown) => {
    setValues((prev) => ({ ...prev, [key]: val }));
  };

  const insertInputToken = (fieldKey: string, inputKey: string) => {
    const token = `{{inputs.${inputKey}}}`;
    const current = String(values[fieldKey] ?? '');
    if (!current.trim()) {
      setField(fieldKey, token);
      return;
    }
    if (current.includes(token)) return;
    setField(fieldKey, `${current}${current.endsWith(' ') ? '' : ' '}${token}`);
  };

  const promoteFieldToInput = (field: ToolParamField) => {
    const key = suggestInputKey(
      field.key,
      allWorkflowInputs.map((i) => i.key)
    );
    const currentText = String(values[field.key] ?? '').trim();
    const hasLiteralDefault =
      currentText.length > 0 && !/\{\{\s*inputs\./.test(currentText);
    const nextInput: ToolParamField = {
      key,
      label: field.label || key,
      type: field.type,
      required: field.required ?? true,
      ...(field.placeholder ? { placeholder: field.placeholder } : {}),
      ...(hasLiteralDefault ? { default: currentText } : {}),
    };
    setPendingInputs((prev) => [...prev, nextInput]);
    setField(field.key, `{{inputs.${key}}}`);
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

  const validateAndSubmit = async (autoRun: boolean) => {
    for (const f of fields) {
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
      const referencedKeys = new Set<string>();
      for (const v of Object.values(values)) {
        if (typeof v === 'string') {
          for (const k of extractReferencedInputKeys(v)) {
            referencedKeys.add(k);
          }
        }
      }
      const createdInputs = pendingInputs.filter((inp) => referencedKeys.has(inp.key));
      await onSave(
        values,
        pauseAfter,
        autoRun,
        createdInputs.length > 0 ? createdInputs : undefined
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  };

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void validateAndSubmit(!preferSaveOnly);
  };

  return (
    <div className="modal-backdrop" onMouseDown={onCancel}>
      <div className="modal-panel" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 className="modal-title">{tool.manifest.name}</h2>
          <button type="button" className="node-action-btn" onClick={onCancel}>
            <Icon name="close" />
          </button>
        </div>

        <form onSubmit={handleFormSubmit}>
          <div className="form-stack">
            {fields.map((field, idx) => {
              const supportsInputTemplate =
                field.type === 'text' ||
                field.type === 'textarea' ||
                field.type === 'directory' ||
                field.type === 'file';
              const fieldValStr = String(values[field.key] ?? '');
              const alreadyUsesInput = /\{\{\s*inputs\./.test(fieldValStr);

              return (
                <div key={field.key} className="field-group">
                  <div className="field-label-row">
                    <label className="field-label" htmlFor={`field-${field.key}`}>
                      {field.label}
                    </label>
                    {supportsInputTemplate && (
                      <div className="input-chip-list">
                        {allWorkflowInputs.map((inp) => (
                          <button
                            key={inp.key}
                            type="button"
                            className="input-chip"
                            title={`插入 {{inputs.${inp.key}}}`}
                            onClick={() => insertInputToken(field.key, inp.key)}
                          >
                            {inp.label || inp.key}
                          </button>
                        ))}
                        {!alreadyUsesInput && (
                          <button
                            type="button"
                            className="input-chip input-chip--accent"
                            title="设为工作流执行时的入口输入"
                            onClick={() => promoteFieldToInput(field)}
                          >
                            + 设为输入
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {field.type === 'directory' ? (
                    <div className="field-row">
                      <input
                        id={`field-${field.key}`}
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
                      id={`field-${field.key}`}
                      className="textarea-input"
                      value={String(values[field.key] ?? '')}
                      placeholder={field.placeholder || ''}
                      onChange={(e) => setField(field.key, e.target.value)}
                      autoFocus={idx === 0}
                    />
                  ) : field.type === 'select' ? (
                    <Dropdown
                      id={`field-${field.key}`}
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
                    <input
                      id={`field-${field.key}`}
                      type="checkbox"
                      checked={Boolean(values[field.key])}
                      onChange={(e) => setField(field.key, e.target.checked)}
                    />
                  ) : (
                    <input
                      id={`field-${field.key}`}
                      type={field.type === 'number' ? 'number' : 'text'}
                      className="text-input"
                      value={String(values[field.key] ?? '')}
                      placeholder={field.placeholder || ''}
                      onChange={(e) => setField(field.key, e.target.value)}
                      autoFocus={idx === 0}
                    />
                  )}
                </div>
              );
            })}

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={pauseAfter}
                onChange={(e) => setPauseAfter(e.target.checked)}
              />
              <span>执行后暂停</span>
            </label>
          </div>

          <div className="command-preview">
            <div className="command-preview-meta">{previewMeta}</div>
            <div className="command-preview-code">$ {commandPreview}</div>
          </div>

          {error && <p className="error-text">{error}</p>}

          <div className="modal-footer">
            <button type="button" className="icon-btn" onClick={onCancel}>
              取消
            </button>
            {preferSaveOnly ? (
              <button type="submit" className="primary-btn" disabled={submitting}>
                {mode === 'edit' ? '保存' : '添加'}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="icon-btn"
                  disabled={submitting}
                  onClick={() => void validateAndSubmit(false)}
                >
                  {mode === 'edit' ? '仅保存' : '仅添加'}
                </button>
                <button type="submit" className="primary-btn" disabled={submitting}>
                  {mode === 'edit' ? '保存并执行' : '添加并执行'}
                </button>
              </>
            )}
          </div>
        </form>
      </div>
    </div>
  );
};
