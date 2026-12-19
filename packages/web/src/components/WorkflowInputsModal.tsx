import React, { useState } from 'react';
import type { ToolParamField, ToolParamType } from '../types';
import { useModalEscape } from '../use-modal-escape';
import { Dropdown } from './Dropdown';
import { Icon } from './Icon';

export interface WorkflowInputsModalProps {
  initialInputs: ToolParamField[];
  onCancel: () => void;
  onSave: (inputs: ToolParamField[]) => Promise<void>;
}

interface DraftInputField {
  id: string;
  key: string;
  label: string;
  type: ToolParamType;
  defaultValue: string;
  required: boolean;
}

const INPUT_TYPE_OPTIONS = [
  { value: 'text', label: '文本' },
  { value: 'textarea', label: '多行文本' },
  { value: 'directory', label: '目录' },
  { value: 'number', label: '数字' },
  { value: 'boolean', label: '开关' },
];

const KEY_RE = /^[a-zA-Z_][a-zA-Z0-9_-]*$/;

let draftSeq = 0;
function nextDraftId(): string {
  draftSeq += 1;
  return `inp_${draftSeq}`;
}

export const WorkflowInputsModal: React.FC<WorkflowInputsModalProps> = ({
  initialInputs,
  onCancel,
  onSave,
}) => {
  const [rows, setRows] = useState<DraftInputField[]>(() =>
    initialInputs.map((f) => ({
      id: nextDraftId(),
      key: f.key,
      label: f.label,
      type: f.type,
      defaultValue: f.default === undefined ? '' : String(f.default),
      required: Boolean(f.required),
    }))
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useModalEscape(onCancel, { disabled: submitting });

  const addRow = () => {
    setRows((prev) => [
      ...prev,
      {
        id: nextDraftId(),
        key: '',
        label: '',
        type: 'text',
        defaultValue: '',
        required: true,
      },
    ]);
  };

  const updateRow = (id: string, patch: Partial<DraftInputField>) => {
    setRows((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  };

  const removeRow = (id: string) => {
    setRows((prev) => prev.filter((r) => r.id !== id));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const seen = new Set<string>();
    const normalized: ToolParamField[] = [];

    for (const row of rows) {
      const key = row.key.trim();
      const label = row.label.trim();
      if (!key && !label) continue;
      if (!key || !KEY_RE.test(key)) {
        setError(`变量名无效：${key || '不能为空'}`);
        return;
      }
      if (seen.has(key)) {
        setError(`变量名重复：${key}`);
        return;
      }
      seen.add(key);

      let defaultVal: string | number | boolean | undefined;
      if (row.type === 'boolean') {
        defaultVal = row.defaultValue === 'true';
      } else if (row.type === 'number') {
        if (row.defaultValue.trim() !== '') {
          const parsed = Number(row.defaultValue);
          if (!Number.isNaN(parsed)) {
            defaultVal = parsed;
          }
        }
      } else if (row.defaultValue !== '') {
        defaultVal = row.defaultValue;
      }

      normalized.push({
        key,
        label: label || key,
        type: row.type,
        ...(row.required ? { required: true } : {}),
        ...(defaultVal !== undefined ? { default: defaultVal } : {}),
      });
    }

    setSubmitting(true);
    setError(null);
    try {
      await onSave(normalized);
      onCancel();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={onCancel}>
      <div
        className="modal-panel modal-panel--medium"
        role="dialog"
        aria-modal="true"
        aria-label="工作流输入"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h2 className="modal-title">工作流输入</h2>
          <button type="button" className="node-action-btn" title="关闭" onClick={onCancel}>
            <Icon name="close" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="modal-form">
          <div className="modal-body">
            <div className="form-stack">
              <div className="inputs-editor-list">
                {rows.map((row, idx) => (
                  <div key={row.id} className="inputs-editor-item">
                    <div className="inputs-editor-row">
                      <input
                        type="text"
                        className="text-input"
                        value={row.label}
                        placeholder="名称"
                        aria-label="名称"
                        autoFocus={idx === rows.length - 1}
                        onChange={(e) => updateRow(row.id, { label: e.target.value })}
                      />
                      <input
                        type="text"
                        className="text-input input-mono"
                        value={row.key}
                        placeholder="变量名 (如 branch)"
                        aria-label="变量名"
                        onChange={(e) => updateRow(row.id, { key: e.target.value })}
                      />
                      <button
                        type="button"
                        className="node-action-btn danger"
                        title="删除"
                        onClick={() => removeRow(row.id)}
                      >
                        <Icon name="trash" />
                      </button>
                    </div>

                    <div className="inputs-editor-row inputs-editor-row--secondary">
                      <div className="inputs-editor-type">
                        <Dropdown
                          value={row.type}
                          options={INPUT_TYPE_OPTIONS}
                          onChange={(val) => updateRow(row.id, { type: val as ToolParamType })}
                          ariaLabel="类型"
                          variant="field"
                        />
                      </div>
                      {row.type !== 'boolean' ? (
                        <input
                          type={row.type === 'number' ? 'number' : 'text'}
                          className="text-input"
                          value={row.defaultValue}
                          placeholder="默认值"
                          aria-label="默认值"
                          onChange={(e) => updateRow(row.id, { defaultValue: e.target.value })}
                        />
                      ) : (
                        <label className="checkbox-row inputs-editor-bool-default">
                          <input
                            type="checkbox"
                            checked={row.defaultValue === 'true'}
                            onChange={(e) =>
                              updateRow(row.id, {
                                defaultValue: e.target.checked ? 'true' : 'false',
                              })
                            }
                          />
                          <span>默认开启</span>
                        </label>
                      )}
                      <label className="checkbox-row inputs-editor-required">
                        <input
                          type="checkbox"
                          checked={row.required}
                          onChange={(e) => updateRow(row.id, { required: e.target.checked })}
                        />
                        <span>必填</span>
                      </label>
                    </div>
                  </div>
                ))}
              </div>

              <div>
                <button type="button" className="icon-btn" onClick={addRow}>
                  <Icon name="add" />
                  <span>添加输入</span>
                </button>
              </div>
            </div>
          </div>

          {error && <p className="modal-error">{error}</p>}

          <div className="modal-footer">
            <button type="button" className="icon-btn" onClick={onCancel}>
              取消
            </button>
            <button type="submit" className="primary-btn" disabled={submitting}>
              保存
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
