import React, { useState } from 'react';
import type { WorkflowDocument } from '../types';
import { useModalEscape } from '../use-modal-escape';
import { Icon } from './Icon';

export interface SaveModalProps {
  workflow: WorkflowDocument;
  isRunMode?: boolean;
  onSaveCurrent: (name: string) => Promise<void>;
  onSaveAsWorkflow: (name: string) => Promise<void>;
  onSaveAsTemplate: (name: string, clearParams: boolean) => Promise<void>;
  onClose: () => void;
}

export const SaveModal: React.FC<SaveModalProps> = ({
  workflow,
  isRunMode = false,
  onSaveCurrent,
  onSaveAsWorkflow,
  onSaveAsTemplate,
  onClose,
}) => {
  const [mode, setMode] = useState<'workflow' | 'template'>('workflow');
  const [name, setName] = useState(workflow.name);
  const [clearParams, setClearParams] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useModalEscape(onClose, { disabled: submitting });

  const handlePrimarySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setError('请填写名称');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      if (mode === 'template') {
        await onSaveAsTemplate(trimmed, clearParams);
      } else if (isRunMode) {
        await onSaveAsWorkflow(trimmed);
      } else {
        await onSaveCurrent(trimmed);
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  };

  const handleSaveAsCopy = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setError('请填写名称');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await onSaveAsWorkflow(trimmed);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal-panel modal-panel--narrow"
        role="dialog"
        aria-modal="true"
        aria-label="保存"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h2 className="modal-title">保存</h2>
          <button type="button" className="node-action-btn" title="关闭" onClick={onClose}>
            <Icon name="close" />
          </button>
        </div>

        <form onSubmit={handlePrimarySubmit} className="modal-form">
          <div className="modal-body">
            <div className="segment-group" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'workflow'}
                className={`segment-btn ${mode === 'workflow' ? 'is-active' : ''}`}
                onClick={() => setMode('workflow')}
              >
                工作流
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'template'}
                className={`segment-btn ${mode === 'template' ? 'is-active' : ''}`}
                onClick={() => setMode('template')}
              >
                模板
              </button>
            </div>

            <div className="form-stack">
              <div className="field-group">
                <label className="field-label" htmlFor="save-target-name">
                  名称
                </label>
                <input
                  id="save-target-name"
                  type="text"
                  className="text-input"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  autoFocus
                />
              </div>

              {mode === 'template' && (
                <label className="toggle-row">
                  <span className="toggle-label">清空节点参数</span>
                  <span className="toggle-control">
                    <input
                      type="checkbox"
                      className="toggle-input"
                      checked={clearParams}
                      onChange={(e) => setClearParams(e.target.checked)}
                    />
                    <span className="toggle-track" aria-hidden="true" />
                  </span>
                </label>
              )}
            </div>
          </div>

          {error && <p className="modal-error">{error}</p>}

          <div className="modal-footer">
            <button type="button" className="icon-btn" onClick={onClose}>
              取消
            </button>
            {mode === 'workflow' && !isRunMode && (
              <button
                type="button"
                className="icon-btn"
                disabled={submitting || !name.trim()}
                onClick={() => void handleSaveAsCopy()}
              >
                另存为新工作流
              </button>
            )}
            <button
              type="submit"
              className="primary-btn"
              disabled={submitting || !name.trim()}
            >
              {mode === 'template' ? '存为模板' : isRunMode ? '另存为新工作流' : '保存'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
