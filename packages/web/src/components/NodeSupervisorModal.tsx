import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { SupervisorConfig, WorkflowNode } from '../types';
import {
  EXECUTE_ARIA_KEYSHORTCUTS,
  getExecuteShortcutLabel,
  isModalSubmitShortcut,
} from '../shortcuts';
import { useModalEscape } from '../use-modal-escape';
import { Icon } from './Icon';

export interface NodeSupervisorModalProps {
  node: WorkflowNode;
  isRunMode: boolean;
  onCancel: () => void;
  onSave: (config: Partial<SupervisorConfig>) => Promise<void>;
  onRemove?: () => Promise<void>;
}

export const NodeSupervisorModal: React.FC<NodeSupervisorModalProps> = ({
  node,
  isRunMode,
  onCancel,
  onSave,
  onRemove,
}) => {
  const existing = node.supervisor?.enabled ? node.supervisor : undefined;
  const [goal, setGoal] = useState(existing?.goal || '');
  const [systemPrompt, setSystemPrompt] = useState(existing?.systemPrompt || '');
  const [showAdvanced, setShowAdvanced] = useState(
    Boolean(
      existing?.systemPrompt ||
        existing?.autoApproveTools === true ||
        existing?.allowToolInvocation === false
    )
  );
  const [maxInterventions, setMaxInterventions] = useState(
    String(existing?.maxInterventions ?? 10)
  );
  const [maxNodeRetries, setMaxNodeRetries] = useState(
    String(existing?.maxNodeRetries ?? 3)
  );
  const [idleSeconds, setIdleSeconds] = useState(
    String(Math.round((existing?.idleTimeoutMs ?? 120_000) / 1000))
  );
  const [allowShell, setAllowShell] = useState(existing?.allowShell !== false);
  const [allowToolInvocation, setAllowToolInvocation] = useState(
    existing?.allowToolInvocation !== false
  );
  const [autoApproveTools, setAutoApproveTools] = useState(existing?.autoApproveTools === true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const executeShortcutLabel = useMemo(() => getExecuteShortcutLabel(), []);
  const submitRef = useRef<() => Promise<void>>(async () => {});

  const submitForm = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const parsedMaxInterventions = Number.parseInt(maxInterventions, 10);
      const parsedMaxRetries = Number.parseInt(maxNodeRetries, 10);
      const parsedIdleSec = Number.parseInt(idleSeconds, 10);
      await onSave({
        enabled: true,
        anchorNodeId: node.id,
        ...(goal.trim() ? { goal: goal.trim() } : {}),
        ...(systemPrompt.trim() ? { systemPrompt: systemPrompt.trim() } : {}),
        ...(Number.isFinite(parsedMaxInterventions) && parsedMaxInterventions > 0
          ? { maxInterventions: parsedMaxInterventions }
          : {}),
        ...(Number.isFinite(parsedMaxRetries) && parsedMaxRetries > 0
          ? { maxNodeRetries: parsedMaxRetries }
          : {}),
        ...(Number.isFinite(parsedIdleSec) && parsedIdleSec >= 0
          ? { idleTimeoutMs: parsedIdleSec * 1000 }
          : {}),
        allowShell,
        allowToolInvocation,
        ...(autoApproveTools
          ? { autoApproveTools: true }
          : existing?.autoApproveTools === true
            ? { autoApproveTools: false }
            : {}),
      });
      onCancel();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  submitRef.current = submitForm;

  const handleRemove = async () => {
    if (busy || !onRemove) return;
    setBusy(true);
    setError(null);
    try {
      await onRemove();
      onCancel();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  useModalEscape(onCancel, { disabled: busy });

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (isModalSubmitShortcut(e)) {
        if (busy) return;
        e.preventDefault();
        e.stopPropagation();
        void submitRef.current();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [busy]);

  const displayTitle = node.kind === 'root' ? '全流程' : node.resolvedTitle || node.title;

  return (
    <div className="modal-backdrop" onMouseDown={onCancel}>
      <div
        className="modal-panel"
        onMouseDown={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={existing ? '监工设置' : '添加监工'}
      >
        <div className="modal-header">
          <h2 className="modal-title" title={`${existing ? '监工设置' : '添加监工'} · ${displayTitle}`}>
            {existing ? '监工设置' : '添加监工'} · {displayTitle}
          </h2>
          <button type="button" className="node-action-btn" title="关闭" onClick={onCancel}>
            <Icon name="close" />
          </button>
        </div>

        <form
          className="modal-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submitForm();
          }}
        >
          <div className="modal-body">
            <div className="form-stack">
              <div className="field-group">
                <label className="field-label" htmlFor="node-supervisor-goal">
                  目标
                </label>
                <textarea
                  id="node-supervisor-goal"
                  className="textarea-input supervisor-goal-input"
                  rows={3}
                  autoFocus
                  value={goal}
                  placeholder="留空默认：该节点及后续子节点全部通过且无失败用例"
                  onChange={(e) => setGoal(e.target.value)}
                />
              </div>
            </div>

            <div className="modal-disclosure-bar">
              <button
                type="button"
                className={`disclosure-btn ${showAdvanced ? 'is-open' : ''}`}
                aria-expanded={showAdvanced}
                onClick={() => setShowAdvanced((v) => !v)}
              >
                <span className={`disclosure-chevron ${showAdvanced ? 'is-open' : ''}`}>
                  <Icon name="chevron-right" />
                </span>
                <span>高级选项</span>
              </button>
            </div>

            {showAdvanced && (
              <div className="supervisor-advanced-grid modal-advanced-stack">
                <div className="field-group">
                  <label className="field-label" htmlFor="node-sup-max-interventions">
                    最大介入次数
                  </label>
                  <input
                    id="node-sup-max-interventions"
                    type="number"
                    min={1}
                    max={50}
                    className="text-input"
                    value={maxInterventions}
                    onChange={(e) => setMaxInterventions(e.target.value)}
                  />
                </div>
                <div className="field-group">
                  <label className="field-label" htmlFor="node-sup-max-retries">
                    单节点最大重试
                  </label>
                  <input
                    id="node-sup-max-retries"
                    type="number"
                    min={1}
                    max={20}
                    className="text-input"
                    value={maxNodeRetries}
                    onChange={(e) => setMaxNodeRetries(e.target.value)}
                  />
                </div>
                <div className="field-group">
                  <label className="field-label" htmlFor="node-sup-idle-sec">
                    卡住判定（秒）
                  </label>
                  <input
                    id="node-sup-idle-sec"
                    type="number"
                    min={0}
                    max={3600}
                    className="text-input"
                    value={idleSeconds}
                    onChange={(e) => setIdleSeconds(e.target.value)}
                  />
                </div>
                <div className="field-group supervisor-advanced-check">
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={allowShell}
                      onChange={(e) => setAllowShell(e.target.checked)}
                    />
                    <span>允许 Shell 修环境</span>
                  </label>
                </div>
                <div className="field-group supervisor-advanced-check">
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={allowToolInvocation}
                      onChange={(e) => setAllowToolInvocation(e.target.checked)}
                    />
                    <span>允许按需调用插件</span>
                  </label>
                </div>
                <div className="field-group supervisor-advanced-check">
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={autoApproveTools}
                      disabled={!allowToolInvocation}
                      onChange={(e) => setAutoApproveTools(e.target.checked)}
                    />
                    <span>高风险插件免确认</span>
                  </label>
                </div>
                <div className="field-group supervisor-advanced-full">
                  <label className="field-label" htmlFor="node-sup-system-prompt">
                    系统提示词
                  </label>
                  <textarea
                    id="node-sup-system-prompt"
                    className="textarea-input supervisor-goal-input"
                    rows={3}
                    value={systemPrompt}
                    placeholder="可选，工作流或分支专用监工规则"
                    onChange={(e) => setSystemPrompt(e.target.value)}
                  />
                </div>
              </div>
            )}
          </div>

          {error && <p className="modal-error">{error}</p>}

          <div className="modal-footer node-supervisor-footer">
            {existing && onRemove ? (
              <button
                type="button"
                className="icon-btn node-supervisor-remove-btn"
                disabled={busy}
                onClick={() => void handleRemove()}
              >
                <Icon name="trash" color="#D70015" />
                <span>移除</span>
              </button>
            ) : (
              <span />
            )}
            <div className="node-supervisor-footer-right">
              <button type="button" className="icon-btn" onClick={onCancel}>
                取消
              </button>
              <button
                type="submit"
                className="primary-btn"
                title={`确认 (${executeShortcutLabel})`}
                aria-keyshortcuts={EXECUTE_ARIA_KEYSHORTCUTS}
                disabled={busy}
              >
                <Icon name="sparkles" color="#FFFFFF" />
                <span>{isRunMode ? '立即接管' : '保存'}</span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
