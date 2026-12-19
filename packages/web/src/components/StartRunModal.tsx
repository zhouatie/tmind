import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import type { SupervisorConfig, ToolParamField } from '../types';
import {
  formatConsumerSummary,
  type MissingNodeParamItem,
  type RootDisplayParamConsumer,
} from '../workflow-inputs';
import {
  EXECUTE_ARIA_KEYSHORTCUTS,
  getExecuteShortcutLabel,
  isModalSubmitShortcut,
} from '../shortcuts';
import { useModalEscape } from '../use-modal-escape';
import { Dropdown } from './Dropdown';
import { Icon } from './Icon';
import { ImageTextarea } from './ImageTextarea';

export interface StartRunModalProps {
  workflowName: string;
  inputs: ToolParamField[];
  inputConsumersByKey?: Record<string, RootDisplayParamConsumer[]>;
  missingNodeParams?: MissingNodeParamItem[];
  scopedNodeCount?: number;
  initialSuperviseEnabled?: boolean;
  nextRunIndex: number;
  onCancel: () => void;
  onOpenInputsConfig: () => void;
  onSubmit: (payload: {
    name?: string;
    inputs: Record<string, unknown>;
    paramOverridesByNode?: Record<string, Record<string, unknown>>;
    supervisor?: Partial<SupervisorConfig>;
  }) => Promise<void>;
}

function overrideStateKey(nodeId: string, paramKey: string): string {
  return `${nodeId}::${paramKey}`;
}

export const StartRunModal: React.FC<StartRunModalProps> = ({
  inputs,
  inputConsumersByKey,
  missingNodeParams = [],
  scopedNodeCount,
  initialSuperviseEnabled = false,
  nextRunIndex,
  onCancel,
  onOpenInputsConfig,
  onSubmit,
}) => {
  const [runName, setRunName] = useState('');
  const [superviseEnabled, setSuperviseEnabled] = useState(initialSuperviseEnabled);
  const [supervisorGoal, setSupervisorGoal] = useState('');
  const [supervisorSystemPrompt, setSupervisorSystemPrompt] = useState('');
  const [showSupervisorAdvanced, setShowSupervisorAdvanced] = useState(false);
  const [supervisorMaxInterventions, setSupervisorMaxInterventions] = useState('10');
  const [supervisorMaxNodeRetries, setSupervisorMaxNodeRetries] = useState('3');
  const [supervisorIdleSeconds, setSupervisorIdleSeconds] = useState('120');
  const [supervisorAllowShell, setSupervisorAllowShell] = useState(true);
  const [supervisorAllowTools, setSupervisorAllowTools] = useState(true);
  const [supervisorAutoApproveTools, setSupervisorAutoApproveTools] = useState(false);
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
  const [overrideValues, setOverrideValues] = useState<Record<string, unknown>>(() => {
    const initial: Record<string, unknown> = {};
    for (const item of missingNodeParams) {
      const k = overrideStateKey(item.nodeId, item.field.key);
      if (item.field.default !== undefined) {
        initial[k] = item.field.default;
      } else if (item.field.type === 'boolean') {
        initial[k] = false;
      } else {
        initial[k] = '';
      }
    }
    return initial;
  });
  const [pickingKey, setPickingKey] = useState<string | null>(null);
  const [uploadingKeys, setUploadingKeys] = useState<Record<string, boolean>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isUploading = useMemo(
    () => Object.values(uploadingKeys).some(Boolean),
    [uploadingKeys]
  );
  const executeShortcutLabel = useMemo(() => getExecuteShortcutLabel(), []);
  const submitFormRef = useRef<() => Promise<void>>(async () => {});

  const setField = (key: string, val: unknown) => {
    setValues((prev) => ({ ...prev, [key]: val }));
  };

  const setOverrideField = (key: string, val: unknown) => {
    setOverrideValues((prev) => ({ ...prev, [key]: val }));
  };

  const handlePickDirectory = async (
    stateKey: string,
    currentValue: unknown,
    setter: (val: string) => void
  ) => {
    setPickingKey(stateKey);
    setError(null);
    try {
      const current = typeof currentValue === 'string' ? currentValue : undefined;
      const res = await api.pickDirectory(current || undefined);
      if (!res.cancelled && res.path) {
        setter(res.path);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPickingKey(null);
    }
  };

  const submitForm = async () => {
    if (submitting || isUploading) return;
    for (const f of inputs) {
      if (f.required) {
        const val = values[f.key];
        if (val === undefined || val === null || String(val).trim() === '') {
          setError(`请填写 ${f.label || f.key}`);
          return;
        }
      }
    }

    const paramOverridesByNode: Record<string, Record<string, unknown>> = {};
    for (const item of missingNodeParams) {
      const k = overrideStateKey(item.nodeId, item.field.key);
      const val = overrideValues[k];
      if (val === undefined || val === null || String(val).trim() === '') {
        setError(`请填写 ${item.field.label || item.field.key}`);
        return;
      }
      if (!paramOverridesByNode[item.nodeId]) {
        paramOverridesByNode[item.nodeId] = {};
      }
      paramOverridesByNode[item.nodeId][item.field.key] = val;
    }

    setSubmitting(true);
    setError(null);
    try {
      const parsedMaxInterventions = Number.parseInt(supervisorMaxInterventions, 10);
      const parsedMaxRetries = Number.parseInt(supervisorMaxNodeRetries, 10);
      const parsedIdleSec = Number.parseInt(supervisorIdleSeconds, 10);
      await onSubmit({
        name: runName.trim() || undefined,
        inputs: values,
        ...(Object.keys(paramOverridesByNode).length > 0 ? { paramOverridesByNode } : {}),
        ...(superviseEnabled
          ? {
              supervisor: {
                enabled: true,
                ...(supervisorGoal.trim() ? { goal: supervisorGoal.trim() } : {}),
                ...(supervisorSystemPrompt.trim()
                  ? { systemPrompt: supervisorSystemPrompt.trim() }
                  : {}),
                ...(Number.isFinite(parsedMaxInterventions) && parsedMaxInterventions > 0
                  ? { maxInterventions: parsedMaxInterventions }
                  : {}),
                ...(Number.isFinite(parsedMaxRetries) && parsedMaxRetries > 0
                  ? { maxNodeRetries: parsedMaxRetries }
                  : {}),
                ...(Number.isFinite(parsedIdleSec) && parsedIdleSec >= 0
                  ? { idleTimeoutMs: parsedIdleSec * 1000 }
                  : {}),
                allowShell: supervisorAllowShell,
                allowToolInvocation: supervisorAllowTools,
                ...(supervisorAutoApproveTools ? { autoApproveTools: true } : {}),
              },
            }
          : {}),
      });
      onCancel();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  };

  submitFormRef.current = submitForm;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void submitForm();
  };

  useModalEscape(onCancel, { disabled: submitting });

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || document.querySelector('.dropdown-menu')) {
        return;
      }
      if (isModalSubmitShortcut(e)) {
        if (submitting || isUploading) return;
        e.preventDefault();
        e.stopPropagation();
        void submitFormRef.current();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [submitting, isUploading]);

  const renderControl = (
    id: string,
    pickId: string,
    field: ToolParamField,
    val: unknown,
    onChange: (next: unknown) => void,
    autoFocus: boolean
  ) => {
    if (field.type === 'directory') {
      return (
        <div className="field-row">
          <input
            id={id}
            type="text"
            className="text-input"
            value={String(val ?? '')}
            placeholder={field.placeholder || ''}
            onChange={(e) => onChange(e.target.value)}
            autoFocus={autoFocus}
          />
          <button
            type="button"
            className="icon-btn"
            onClick={() => void handlePickDirectory(pickId, val, onChange)}
            disabled={pickingKey === pickId}
          >
            <Icon name="folder" />
            <span>选择</span>
          </button>
        </div>
      );
    }
    if (field.type === 'textarea') {
      return (
        <ImageTextarea
          id={id}
          value={String(val ?? '')}
          placeholder={field.placeholder || ''}
          autoFocus={autoFocus}
          onChange={onChange}
          onError={setError}
          onUploadingChange={(uploading) =>
            setUploadingKeys((prev) =>
              Boolean(prev[pickId]) === uploading ? prev : { ...prev, [pickId]: uploading }
            )
          }
        />
      );
    }
    if (field.type === 'select') {
      return (
        <Dropdown
          id={id}
          value={String(val ?? '')}
          options={(field.options || []).map((opt) => ({
            value: opt.value,
            label: opt.label,
          }))}
          onChange={onChange}
          ariaLabel={field.label}
          variant="field"
        />
      );
    }
    if (field.type === 'boolean') {
      return (
        <label className="toggle-row" htmlFor={id}>
          <span className="toggle-label">{field.label || field.key}</span>
          <span className="toggle-control">
            <input
              id={id}
              type="checkbox"
              className="toggle-input"
              checked={Boolean(val)}
              onChange={(e) => onChange(e.target.checked)}
            />
            <span className="toggle-track" aria-hidden="true" />
          </span>
        </label>
      );
    }
    return (
      <input
        id={id}
        type={field.type === 'number' ? 'number' : 'text'}
        className="text-input"
        value={String(val ?? '')}
        placeholder={field.placeholder || ''}
        onChange={(e) => onChange(e.target.value)}
        autoFocus={autoFocus}
      />
    );
  };

  const totalFields = inputs.length + missingNodeParams.length;

  return (
    <div className="modal-backdrop" onMouseDown={onCancel}>
      <div
        className="modal-panel"
        role="dialog"
        aria-modal="true"
        aria-label={scopedNodeCount ? `新一轮 · ${scopedNodeCount} 节点` : '新一轮'}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h2 className="modal-title">
            {scopedNodeCount ? `新一轮 · ${scopedNodeCount} 节点` : '新一轮'}
          </h2>
          <div className="modal-header-actions">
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
            <button type="button" className="node-action-btn" title="关闭" onClick={onCancel}>
              <Icon name="close" />
            </button>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="modal-form">
          <div className="modal-body">
            <div className="form-stack">
              {inputs.map((field, idx) => {
                if (field.type === 'boolean') {
                  return (
                    <React.Fragment key={`in:${field.key}`}>
                      {renderControl(
                        `run-input-${field.key}`,
                        `in:${field.key}`,
                        field,
                        values[field.key],
                        (next) => setField(field.key, next),
                        idx === 0
                      )}
                    </React.Fragment>
                  );
                }
                const consumers = inputConsumersByKey?.[field.key] || [];
                const consumerSummary = formatConsumerSummary(consumers);
                const consumerTitle = consumers.map((c) => c.nodeTitle).join('、');
                return (
                  <div key={`in:${field.key}`} className="field-group">
                    <div className="field-label-row">
                      <label className="field-label" htmlFor={`run-input-${field.key}`}>
                        {field.label || field.key}
                      </label>
                      {consumerSummary && (
                        <span className="field-meta" title={consumerTitle}>
                          {consumerSummary}
                        </span>
                      )}
                    </div>
                    {renderControl(
                      `run-input-${field.key}`,
                      `in:${field.key}`,
                      field,
                      values[field.key],
                      (next) => setField(field.key, next),
                      idx === 0
                    )}
                  </div>
                );
              })}

              {missingNodeParams.map((item, idx) => {
                const stateKey = overrideStateKey(item.nodeId, item.field.key);
                const domId = `run-override-${item.nodeId}-${item.field.key}`;
                if (item.field.type === 'boolean') {
                  return (
                    <React.Fragment key={`ov:${stateKey}`}>
                      {renderControl(
                        domId,
                        `ov:${stateKey}`,
                        item.field,
                        overrideValues[stateKey],
                        (next) => setOverrideField(stateKey, next),
                        inputs.length === 0 && idx === 0
                      )}
                    </React.Fragment>
                  );
                }
                return (
                  <div key={`ov:${stateKey}`} className="field-group">
                    <div className="field-label-row">
                      <label className="field-label" htmlFor={domId}>
                        {item.field.label || item.field.key}
                      </label>
                      <span className="field-meta">{item.nodeTitle}</span>
                    </div>
                    {renderControl(
                      domId,
                      `ov:${stateKey}`,
                      item.field,
                      overrideValues[stateKey],
                      (next) => setOverrideField(stateKey, next),
                      inputs.length === 0 && idx === 0
                    )}
                  </div>
                );
              })}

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
                  autoFocus={totalFields === 0}
                />
              </div>
            </div>

            <div className="modal-section">
              <label className="toggle-row">
                <span className="toggle-label">启用监工</span>
                <span className="toggle-control">
                  <input
                    type="checkbox"
                    className="toggle-input"
                    checked={superviseEnabled}
                    onChange={(e) => setSuperviseEnabled(e.target.checked)}
                  />
                  <span className="toggle-track" aria-hidden="true" />
                </span>
              </label>

              {superviseEnabled && (
                <>
                  <div className="field-group">
                    <label className="field-label" htmlFor="run-supervisor-goal">
                      目标
                    </label>
                    <textarea
                      id="run-supervisor-goal"
                      className="textarea-input supervisor-goal-input"
                      rows={2}
                      value={supervisorGoal}
                      placeholder="留空默认：全部节点成功且无失败用例"
                      onChange={(e) => setSupervisorGoal(e.target.value)}
                    />
                  </div>

                  <div className="modal-disclosure-bar">
                    <button
                      type="button"
                      className={`disclosure-btn ${showSupervisorAdvanced ? 'is-open' : ''}`}
                      aria-expanded={showSupervisorAdvanced}
                      onClick={() => setShowSupervisorAdvanced((v) => !v)}
                    >
                      <span
                        className={`disclosure-chevron ${showSupervisorAdvanced ? 'is-open' : ''}`}
                      >
                        <Icon name="chevron-right" />
                      </span>
                      <span>高级选项</span>
                    </button>
                  </div>

                  {showSupervisorAdvanced && (
                    <div className="supervisor-advanced-grid">
                      <div className="field-group">
                        <label className="field-label" htmlFor="sup-max-interventions">
                          最大介入次数
                        </label>
                        <input
                          id="sup-max-interventions"
                          type="number"
                          min={1}
                          max={50}
                          className="text-input"
                          value={supervisorMaxInterventions}
                          onChange={(e) => setSupervisorMaxInterventions(e.target.value)}
                        />
                      </div>
                      <div className="field-group">
                        <label className="field-label" htmlFor="sup-max-retries">
                          单节点最大重试
                        </label>
                        <input
                          id="sup-max-retries"
                          type="number"
                          min={1}
                          max={20}
                          className="text-input"
                          value={supervisorMaxNodeRetries}
                          onChange={(e) => setSupervisorMaxNodeRetries(e.target.value)}
                        />
                      </div>
                      <div className="field-group">
                        <label className="field-label" htmlFor="sup-idle-sec">
                          卡住判定（秒）
                        </label>
                        <input
                          id="sup-idle-sec"
                          type="number"
                          min={0}
                          max={3600}
                          className="text-input"
                          value={supervisorIdleSeconds}
                          onChange={(e) => setSupervisorIdleSeconds(e.target.value)}
                        />
                      </div>
                      <div className="field-group supervisor-advanced-check">
                        <label className="checkbox-row">
                          <input
                            type="checkbox"
                            checked={supervisorAllowShell}
                            onChange={(e) => setSupervisorAllowShell(e.target.checked)}
                          />
                          <span>允许 Shell 修环境</span>
                        </label>
                      </div>
                      <div className="field-group supervisor-advanced-check">
                        <label className="checkbox-row">
                          <input
                            type="checkbox"
                            checked={supervisorAllowTools}
                            onChange={(e) => setSupervisorAllowTools(e.target.checked)}
                          />
                          <span>允许按需调用插件</span>
                        </label>
                      </div>
                      <div className="field-group supervisor-advanced-check">
                        <label className="checkbox-row">
                          <input
                            type="checkbox"
                            checked={supervisorAutoApproveTools}
                            disabled={!supervisorAllowTools}
                            onChange={(e) => setSupervisorAutoApproveTools(e.target.checked)}
                          />
                          <span>高风险插件免确认</span>
                        </label>
                      </div>
                      <div className="field-group supervisor-advanced-full">
                        <label className="field-label" htmlFor="sup-system-prompt">
                          系统提示词
                        </label>
                        <textarea
                          id="sup-system-prompt"
                          className="textarea-input supervisor-goal-input"
                          rows={2}
                          value={supervisorSystemPrompt}
                          placeholder="可选，本轮专用监工规则"
                          onChange={(e) => setSupervisorSystemPrompt(e.target.value)}
                        />
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>

          {error && <p className="modal-error">{error}</p>}

          <div className="modal-footer">
            <button type="button" className="icon-btn" onClick={onCancel}>
              取消
            </button>
            <button
              type="submit"
              className="primary-btn"
              title={`开始 (${executeShortcutLabel})`}
              aria-keyshortcuts={EXECUTE_ARIA_KEYSHORTCUTS}
              disabled={submitting || isUploading}
            >
              <Icon name="play" color="#FFFFFF" />
              <span>开始</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
