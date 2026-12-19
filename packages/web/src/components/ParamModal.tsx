import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import {
  buildInitialParamValues,
  collectVisibleParamValues,
  isParamFieldModified,
  isParamFieldVisible,
  mergeSelectOptions,
} from '../param-visibility';
import {
  formatPickedDirectoryValue,
  hasContextCwdToken,
  isAbsoluteOrHomePath,
  resolveDirectoryInitialPath,
} from '../directory-path';
import { insertTokenIntoTextWithImages } from '../image-attachments';
import { formatToolMeta, renderCommandPreview } from '../preview';
import { isModalSubmitShortcut } from '../shortcuts';
import type { InstalledTool, ToolParamField, ToolParamOption } from '../types';
import { extractReferencedInputKeys, suggestInputKey } from '../workflow-inputs';
import { useModalEscape } from '../use-modal-escape';
import { Dropdown } from './Dropdown';
import { Icon } from './Icon';
import { ImageTextarea } from './ImageTextarea';
import { MultiSelectList, parseMultiSelectValue } from './MultiSelectList';
import { ToolConfigModal } from './ToolConfigModal';

export interface ParamModalProps {
  tool: InstalledTool;
  parentContext?: Record<string, string>;
  parentCapabilities?: Set<string>;
  workflowInputs?: ToolParamField[];
  inputValues?: Record<string, unknown>;
  ancestorUsesInputs?: boolean;
  initialValues?: Record<string, unknown>;
  initialPauseAfter?: boolean;
  initialManualOnly?: boolean;
  initialRunOnce?: boolean;
  initialCwd?: string;
  showStandaloneCwd?: boolean;
  mode?: 'create' | 'edit' | 'quick-run' | 'standalone' | 'standalone-edit';
  onCancel: () => void;
  onSave?: (
    params: Record<string, unknown>,
    pauseAfter: boolean,
    autoRun: boolean,
    newWorkflowInputs?: ToolParamField[],
    manualOnly?: boolean,
    runOnce?: boolean
  ) => Promise<void>;
  onQuickRun?: (params: Record<string, unknown>) => Promise<void>;
  onRunStandalone?: (
    params: Record<string, unknown>,
    cwd: string
  ) => Promise<void>;
}

export const ParamModal: React.FC<ParamModalProps> = ({
  tool,
  parentContext,
  parentCapabilities,
  workflowInputs = [],
  inputValues,
  ancestorUsesInputs = false,
  initialValues,
  initialPauseAfter = false,
  initialManualOnly = false,
  initialRunOnce = false,
  initialCwd,
  showStandaloneCwd = false,
  mode = 'create',
  onCancel,
  onSave,
  onQuickRun,
  onRunStandalone,
}) => {
  const isStandalone = mode === 'standalone' || mode === 'standalone-edit';
  const isQuickRun = mode === 'quick-run';
  const fields = tool.manifest.params || [];
  const [values, setValues] = useState<Record<string, unknown>>(() =>
    buildInitialParamValues(fields, initialValues)
  );
  const [standaloneCwd, setStandaloneCwd] = useState<string>(
    () => initialCwd ?? parentContext?.cwd ?? ''
  );

  const [pauseAfter, setPauseAfter] = useState<boolean>(initialPauseAfter);
  const [executionPolicy, setExecutionPolicy] = useState<'auto' | 'once' | 'manual'>(() =>
    initialManualOnly ? 'manual' : initialRunOnce ? 'once' : 'auto'
  );
  const [advancedOpen, setAdvancedOpen] = useState<boolean>(() => {
    if (mode !== 'edit' && mode !== 'standalone-edit') return false;
    const initial = buildInitialParamValues(fields, initialValues);
    return fields.some(
      (f) =>
        Boolean(f.advanced) &&
        isParamFieldVisible(f, initial, fields) &&
        isParamFieldModified(f, initial[f.key])
    );
  });
  const [commandOpen, setCommandOpen] = useState<boolean>(false);
  const [pendingInputs, setPendingInputs] = useState<ToolParamField[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [pickingKey, setPickingKey] = useState<string | null>(null);
  const [uploadingKeys, setUploadingKeys] = useState<Record<string, boolean>>({});
  const [dynamicOptionsByKey, setDynamicOptionsByKey] = useState<
    Record<string, ToolParamOption[]>
  >({});
  const [loadingDynamicOptions, setLoadingDynamicOptions] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [openChipFieldKey, setOpenChipFieldKey] = useState<string | null>(null);
  const [chipPopoverPos, setChipPopoverPos] = useState<{
    top?: number;
    bottom?: number;
    right: number;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const chipPopoverRef = useRef<HTMLDivElement>(null);

  const effectiveParentContext = useMemo<Record<string, string> | undefined>(() => {
    if (!isStandalone) return parentContext;
    const trimmedCwd = standaloneCwd.trim();
    if (!trimmedCwd && !parentContext) return undefined;
    return {
      ...(parentContext || {}),
      ...(trimmedCwd ? { cwd: trimmedCwd } : {}),
    };
  }, [isStandalone, parentContext, standaloneCwd]);

  const hasDynamicOptions = useMemo(
    () => fields.some((f) => Boolean(f.optionsCommand)),
    [fields]
  );

  const loadDynamicOptions = useCallback(async () => {
    if (!hasDynamicOptions) return;
    setLoadingDynamicOptions(true);
    try {
      const res = await api.getToolParamOptions(tool.manifest.id, {
        scope: 'params',
        context: effectiveParentContext,
      });
      setDynamicOptionsByKey(res.optionsByKey || {});
    } catch {
      // Silently keep static fallback options
    } finally {
      setLoadingDynamicOptions(false);
    }
  }, [hasDynamicOptions, tool.manifest.id, effectiveParentContext]);

  useEffect(() => {
    void loadDynamicOptions();
  }, [loadDynamicOptions]);

  useEffect(() => {
    if (!openChipFieldKey) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (chipPopoverRef.current && chipPopoverRef.current.contains(e.target as Node)) {
        return;
      }
      setOpenChipFieldKey(null);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpenChipFieldKey(null);
      }
    };
    const handleScrollOrResize = (e: Event) => {
      if (
        e.type === 'scroll' &&
        chipPopoverRef.current &&
        e.target instanceof Node &&
        chipPopoverRef.current.contains(e.target)
      ) {
        return;
      }
      setOpenChipFieldKey(null);
    };
    window.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('resize', handleScrollOrResize);
    window.addEventListener('scroll', handleScrollOrResize, true);
    return () => {
      window.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('resize', handleScrollOrResize);
      window.removeEventListener('scroll', handleScrollOrResize, true);
    };
  }, [openChipFieldKey]);

  useModalEscape(onCancel, {
    disabled: submitting || configOpen || openChipFieldKey !== null,
  });

  const isUploading = useMemo(
    () => Object.values(uploadingKeys).some(Boolean),
    [uploadingKeys]
  );

  const allWorkflowInputs = useMemo(
    () => [...workflowInputs, ...pendingInputs],
    [workflowInputs, pendingInputs]
  );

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
    () =>
      advancedFields.filter((f) => isParamFieldModified(f, values[f.key])).length,
    [advancedFields, values]
  );

  const effectiveValues = useMemo(
    () => collectVisibleParamValues(fields, values),
    [fields, values]
  );

  const previewMeta = useMemo(
    () => formatToolMeta(tool.manifest, effectiveParentContext),
    [tool.manifest, effectiveParentContext]
  );

  const commandPreview = useMemo(
    () =>
      renderCommandPreview(
        tool.manifest,
        effectiveParentContext,
        effectiveValues,
        isStandalone ? undefined : allWorkflowInputs,
        isStandalone ? undefined : inputValues
      ),
    [
      tool.manifest,
      effectiveParentContext,
      effectiveValues,
      isStandalone,
      allWorkflowInputs,
      inputValues,
    ]
  );

  const usesInputTemplate = useMemo(
    () =>
      !isStandalone &&
      Object.values(effectiveValues).some(
        (v) => typeof v === 'string' && /\{\{\s*inputs\./.test(v)
      ),
    [effectiveValues, isStandalone]
  );

  const preferSaveOnly = (usesInputTemplate || ancestorUsesInputs) && !inputValues;

  const setField = (key: string, val: unknown) => {
    setValues((prev) => ({ ...prev, [key]: val }));
  };

  const insertInputToken = (fieldKey: string, inputKey: string) => {
    const token = `{{inputs.${inputKey}}}`;
    const current = String(values[fieldKey] ?? '');
    setField(fieldKey, insertTokenIntoTextWithImages(current, token));
  };

  const insertContextCwdToken = (fieldKey: string) => {
    const current = String(values[fieldKey] ?? '').trim();
    if (!current) {
      setField(fieldKey, '{{context.cwd}}');
      return;
    }
    if (!isAbsoluteOrHomePath(current) && !current.includes('{{')) {
      const cleaned = current.replace(/^\.\//, '');
      setField(
        fieldKey,
        cleaned && cleaned !== '.' ? `{{context.cwd}}/${cleaned}` : '{{context.cwd}}'
      );
      return;
    }
    setField(fieldKey, '{{context.cwd}}');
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
      const parentCwd = effectiveParentContext?.cwd;
      const initialPath = resolveDirectoryInitialPath(current, parentCwd);
      const res = await api.pickDirectory(initialPath);
      if (!res.cancelled && res.path) {
        const nextValue = isStandalone
          ? res.path
          : formatPickedDirectoryValue(res.path, parentCwd);
        setField(field.key, nextValue);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPickingKey(null);
    }
  };

  const handlePickStandaloneCwd = async () => {
    setPickingKey('__standalone_cwd__');
    setError(null);
    try {
      const res = await api.pickDirectory(standaloneCwd.trim() || undefined);
      if (!res.cancelled && res.path) {
        setStandaloneCwd(res.path);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPickingKey(null);
    }
  };

  const validateFields = (): Record<string, unknown> | null => {
    for (const f of visibleFields) {
      if (f.required) {
        const val = values[f.key];
        if (val === undefined || val === null || String(val).trim() === '') {
          if (f.advanced) {
            setAdvancedOpen(true);
          }
          setError(`请填写 ${f.label}`);
          return null;
        }
      }
    }
    return collectVisibleParamValues(fields, values);
  };

  const validateAndQuickRun = async () => {
    if (submitting || isUploading || !onQuickRun) return;
    const submittedValues = validateFields();
    if (!submittedValues) return;
    setSubmitting(true);
    setError(null);
    try {
      await onQuickRun(submittedValues);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  };

  const validateAndSubmit = async (autoRun: boolean) => {
    if (submitting || isUploading) return;
    if (isQuickRun) {
      await validateAndQuickRun();
      return;
    }
    const submittedValues = validateFields();
    if (!submittedValues) return;
    setSubmitting(true);
    setError(null);
    try {
      if (isStandalone && onRunStandalone) {
        await onRunStandalone(submittedValues, standaloneCwd.trim());
        return;
      }
      if (!onSave) {
        setSubmitting(false);
        return;
      }
      const referencedKeys = new Set<string>();
      for (const v of Object.values(submittedValues)) {
        if (typeof v === 'string') {
          for (const k of extractReferencedInputKeys(v)) {
            referencedKeys.add(k);
          }
        }
      }
      const createdInputs = pendingInputs.filter((inp) => referencedKeys.has(inp.key));
      await onSave(
        submittedValues,
        pauseAfter,
        autoRun,
        createdInputs.length > 0 ? createdInputs : undefined,
        executionPolicy === 'manual',
        executionPolicy === 'once'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  };

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (isQuickRun) {
      void validateAndQuickRun();
      return;
    }
    void validateAndSubmit(!preferSaveOnly);
  };

  const handlePanelKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (configOpen) return;
    if (
      mode === 'create' &&
      onQuickRun &&
      e.altKey &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.shiftKey &&
      e.key === 'Enter'
    ) {
      e.preventDefault();
      e.stopPropagation();
      void validateAndQuickRun();
      return;
    }
    if (isModalSubmitShortcut(e)) {
      e.preventDefault();
      e.stopPropagation();
      if (isQuickRun) {
        void validateAndQuickRun();
      } else {
        void validateAndSubmit(!preferSaveOnly);
      }
    }
  };

  const renderField = (field: ToolParamField, shouldAutoFocus: boolean) => {
    if (field.type === 'boolean') {
      return (
        <label key={field.key} className="toggle-row" htmlFor={`field-${field.key}`}>
          <span className="toggle-label">{field.label}</span>
          <span className="toggle-control">
            <input
              id={`field-${field.key}`}
              type="checkbox"
              className="toggle-input"
              checked={Boolean(values[field.key])}
              onChange={(e) => setField(field.key, e.target.checked)}
            />
            <span className="toggle-track" aria-hidden="true" />
          </span>
        </label>
      );
    }

    const supportsInputTemplate =
      !isStandalone &&
      (field.type === 'text' ||
        field.type === 'textarea' ||
        field.type === 'directory' ||
        field.type === 'file');
    const fieldValStr = String(values[field.key] ?? '');
    const alreadyUsesInput = /\{\{\s*inputs\./.test(fieldValStr);
    const showUpstreamCwdChip =
      !isStandalone &&
      field.type === 'directory' &&
      (Boolean(effectiveParentContext?.cwd) || Boolean(parentCapabilities?.has('cwd'))) &&
      !hasContextCwdToken(fieldValStr);

    const chipPopoverOpen = openChipFieldKey === field.key;
    const hasInlineChips =
      supportsInputTemplate &&
      (showUpstreamCwdChip || allWorkflowInputs.length > 0 || !alreadyUsesInput);

    return (
      <div
        key={field.key}
        className={`field-group${chipPopoverOpen ? ' is-chip-open' : ''}`}
      >
        <div className="field-label-row">
          <label className="field-label" htmlFor={`field-${field.key}`}>
            {field.label}
          </label>
          {(field.type === 'multiselect' || field.optionsCommand) && (
            <div className="field-label-tools">
              {field.type === 'multiselect' && (
                <span className="field-selected-count">
                  已选 {parseMultiSelectValue(String(values[field.key] ?? '')).length} 项
                </span>
              )}
              {field.optionsCommand && (
                <button
                  type="button"
                  className="field-refresh-btn"
                  title="刷新可选项"
                  aria-label={`刷新 ${field.label}`}
                  disabled={loadingDynamicOptions}
                  onClick={() => void loadDynamicOptions()}
                >
                  <Icon name="refresh" />
                </button>
              )}
            </div>
          )}
          {hasInlineChips && (
            <div className="input-chip-list">
              {showUpstreamCwdChip && (
                <button
                  type="button"
                  className="input-chip"
                  title={
                    effectiveParentContext?.cwd
                      ? `插入 {{context.cwd}}（${effectiveParentContext.cwd}）`
                      : '插入 {{context.cwd}}'
                  }
                  onClick={() => insertContextCwdToken(field.key)}
                >
                  上游目录
                </button>
              )}
              {allWorkflowInputs.length === 1 && (
                <button
                  type="button"
                  className="input-chip"
                  title={`插入 {{inputs.${allWorkflowInputs[0].key}}}`}
                  onClick={() => insertInputToken(field.key, allWorkflowInputs[0].key)}
                >
                  {allWorkflowInputs[0].label || allWorkflowInputs[0].key}
                </button>
              )}
              {allWorkflowInputs.length >= 2 && (
                <div
                  className="input-chip-anchor"
                  ref={chipPopoverOpen ? chipPopoverRef : undefined}
                >
                  <button
                    type="button"
                    className={`input-chip${chipPopoverOpen ? ' is-open' : ''}`}
                    aria-expanded={chipPopoverOpen}
                    title="插入工作流输入变量"
                    onClick={(e) => {
                      if (chipPopoverOpen) {
                        setOpenChipFieldKey(null);
                        return;
                      }
                      const rect = e.currentTarget.getBoundingClientRect();
                      const right = Math.max(8, window.innerWidth - rect.right);
                      const spaceBelow = window.innerHeight - rect.bottom;
                      if (spaceBelow < 220 && rect.top > spaceBelow) {
                        setChipPopoverPos({
                          bottom: window.innerHeight - rect.top + 4,
                          right,
                        });
                      } else {
                        setChipPopoverPos({
                          top: rect.bottom + 4,
                          right,
                        });
                      }
                      setOpenChipFieldKey(field.key);
                    }}
                  >
                    变量 ({allWorkflowInputs.length})
                  </button>
                  {chipPopoverOpen && chipPopoverPos && (
                    <div
                      className="input-chip-popover"
                      role="menu"
                      style={{
                        top: chipPopoverPos.top,
                        bottom: chipPopoverPos.bottom,
                        right: chipPopoverPos.right,
                      }}
                    >
                      {allWorkflowInputs.map((inp) => (
                        <button
                          key={inp.key}
                          type="button"
                          role="menuitem"
                          className="input-chip-popover-item"
                          title={`插入 {{inputs.${inp.key}}}`}
                          onClick={() => {
                            insertInputToken(field.key, inp.key);
                            setOpenChipFieldKey(null);
                          }}
                        >
                          <span className="input-chip-popover-label">
                            {inp.label || inp.key}
                          </span>
                          <span className="input-chip-popover-key">{inp.key}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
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
              autoFocus={shouldAutoFocus}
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
          <ImageTextarea
            id={`field-${field.key}`}
            value={String(values[field.key] ?? '')}
            placeholder={field.placeholder || ''}
            autoFocus={shouldAutoFocus}
            onChange={(next) => setField(field.key, next)}
            onError={setError}
            onUploadingChange={(uploading) =>
              setUploadingKeys((prev) =>
                Boolean(prev[field.key]) === uploading
                  ? prev
                  : { ...prev, [field.key]: uploading }
              )
            }
          />
        ) : field.type === 'multiselect' ? (
          <MultiSelectList
            id={`field-${field.key}`}
            value={String(values[field.key] ?? '')}
            options={
              dynamicOptionsByKey[field.key] && dynamicOptionsByKey[field.key].length > 0
                ? dynamicOptionsByKey[field.key]
                : field.options || []
            }
            loading={loadingDynamicOptions}
            emptyText={field.placeholder || '暂无可选项'}
            onChange={(val) => setField(field.key, val)}
          />
        ) : field.type === 'select' ? (
          <Dropdown
            id={`field-${field.key}`}
            value={String(values[field.key] ?? '')}
            options={mergeSelectOptions(
              field.options,
              dynamicOptionsByKey[field.key],
              values[field.key]
            ).map((opt) => ({
              value: opt.value,
              label: opt.label,
              badge: opt.badge,
              disabled: opt.disabled,
            }))}
            onChange={(val) => setField(field.key, val)}
            ariaLabel={field.label}
            variant="field"
          />
        ) : (
          <input
            id={`field-${field.key}`}
            type={field.type === 'number' ? 'number' : 'text'}
            className="text-input"
            value={String(values[field.key] ?? '')}
            placeholder={field.placeholder || ''}
            onChange={(e) => setField(field.key, e.target.value)}
            autoFocus={shouldAutoFocus}
          />
        )}
      </div>
    );
  };

  return (
    <div className="modal-backdrop" onMouseDown={onCancel}>
      <div
        className="modal-panel"
        role="dialog"
        aria-modal="true"
        aria-label={tool.manifest.name}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={handlePanelKeyDown}
      >
        <div className="modal-header">
          <h2 className="modal-title" title={tool.manifest.name}>
            {tool.manifest.name}
          </h2>
          <div className="modal-header-actions">
            {tool.manifest.configure && (
              <button
                type="button"
                className="node-action-btn"
                title="工具配置"
                onClick={() => setConfigOpen(true)}
              >
                <Icon name="settings" />
              </button>
            )}
            <button type="button" className="node-action-btn" title="关闭" onClick={onCancel}>
              <Icon name="close" />
            </button>
          </div>
        </div>

        <form className="modal-form" onSubmit={handleFormSubmit}>
          <div className="modal-body">
            {(primaryFields.length > 0 || (isStandalone && showStandaloneCwd)) && (
              <div className="form-stack">
                {primaryFields.map((field, idx) =>
                  renderField(
                    field,
                    idx === 0 &&
                      field.type !== 'select' &&
                      field.type !== 'multiselect' &&
                      field.type !== 'boolean'
                  )
                )}

                {isStandalone && showStandaloneCwd && (
                  <div className="field-group">
                    <div className="field-label-row">
                      <label className="field-label" htmlFor="field-__standalone_cwd__">
                        工作目录
                      </label>
                    </div>
                    <div className="field-row">
                      <input
                        id="field-__standalone_cwd__"
                        type="text"
                        className="text-input"
                        value={standaloneCwd}
                        placeholder="/path/to/workspace"
                        onChange={(e) => setStandaloneCwd(e.target.value)}
                        autoFocus={primaryFields.length === 0}
                      />
                      <button
                        type="button"
                        className="icon-btn"
                        onClick={() => void handlePickStandaloneCwd()}
                        disabled={pickingKey === '__standalone_cwd__'}
                      >
                        <Icon name="folder" />
                        <span>选择</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {!isStandalone && !isQuickRun && (
              <div
                className={
                  primaryFields.length > 0 ? 'modal-section' : 'form-stack'
                }
              >
                <div className="toggle-row policy-row">
                  <span className="toggle-label">执行方式</span>
                  <div className="segmented-control" role="radiogroup" aria-label="执行方式">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={executionPolicy === 'auto'}
                      className={`segmented-option ${executionPolicy === 'auto' ? 'is-active' : ''}`}
                      onClick={() => setExecutionPolicy('auto')}
                    >
                      自动
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={executionPolicy === 'once'}
                      className={`segmented-option ${executionPolicy === 'once' ? 'is-active' : ''}`}
                      title="首次自动执行，成功后再次重跑自动跳过并透传上下文"
                      onClick={() => setExecutionPolicy('once')}
                    >
                      仅一次
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={executionPolicy === 'manual'}
                      className={`segmented-option ${executionPolicy === 'manual' ? 'is-active' : ''}`}
                      title="不参与自动流水线，仅在手动点击时执行"
                      onClick={() => setExecutionPolicy('manual')}
                    >
                      仅手动
                    </button>
                  </div>
                </div>

                <label className="toggle-row">
                  <span className="toggle-label">执行后暂停</span>
                  <span className="toggle-control">
                    <input
                      type="checkbox"
                      className="toggle-input"
                      checked={pauseAfter}
                      onChange={(e) => setPauseAfter(e.target.checked)}
                    />
                    <span className="toggle-track" aria-hidden="true" />
                  </span>
                </label>
              </div>
            )}

            <div className="modal-disclosure-bar">
              {advancedFields.length > 0 && (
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
              )}

              <button
                type="button"
                className={`disclosure-btn ${commandOpen ? 'is-open' : ''}`}
                aria-expanded={commandOpen}
                onClick={() => setCommandOpen((prev) => !prev)}
              >
                <span className={`disclosure-chevron ${commandOpen ? 'is-open' : ''}`}>
                  <Icon name="chevron-right" />
                </span>
                <span>命令</span>
              </button>
            </div>

            {advancedOpen && advancedFields.length > 0 && (
              <div className="form-stack modal-advanced-stack">
                {advancedFields.map((field) => renderField(field, false))}
              </div>
            )}

            {commandOpen && (
              <div className="command-preview">
                <div className="command-preview-meta">{previewMeta}</div>
                <div className="command-preview-code">$ {commandPreview}</div>
              </div>
            )}
          </div>

          {error && <p className="modal-error">{error}</p>}

          <div className="modal-footer">
            <button type="button" className="icon-btn" onClick={onCancel}>
              取消
            </button>
            {isQuickRun ? (
              <button
                type="submit"
                className="primary-btn"
                disabled={submitting || isUploading}
              >
                <Icon name="bolt" color="#FFFFFF" />
                <span>运行一次</span>
              </button>
            ) : isStandalone ? (
              <button
                type="submit"
                className="primary-btn"
                disabled={submitting || isUploading}
              >
                {mode === 'standalone-edit' ? '重新执行' : '执行'}
              </button>
            ) : preferSaveOnly ? (
              <>
                {mode === 'create' && onQuickRun && (
                  <button
                    type="button"
                    className="icon-btn"
                    title="基于当前节点上下文运行一次，不落树 (⌥Enter)"
                    disabled={submitting || isUploading}
                    onClick={() => void validateAndQuickRun()}
                  >
                    <Icon name="bolt" />
                    <span>仅运行一次</span>
                  </button>
                )}
                <button
                  type="submit"
                  className="primary-btn"
                  disabled={submitting || isUploading}
                >
                  {mode === 'edit' ? '保存' : '添加'}
                </button>
              </>
            ) : (
              <>
                {mode === 'create' && onQuickRun && (
                  <button
                    type="button"
                    className="icon-btn"
                    title="基于当前节点上下文运行一次，不落树 (⌥Enter)"
                    disabled={submitting || isUploading}
                    onClick={() => void validateAndQuickRun()}
                  >
                    <Icon name="bolt" />
                    <span>仅运行一次</span>
                  </button>
                )}
                <button
                  type="button"
                  className="icon-btn"
                  disabled={submitting || isUploading}
                  onClick={() => void validateAndSubmit(false)}
                >
                  {mode === 'edit' ? '仅保存' : '仅添加'}
                </button>
                <button
                  type="submit"
                  className="primary-btn"
                  disabled={submitting || isUploading}
                >
                  {mode === 'edit' ? '保存并执行' : '添加并执行'}
                </button>
              </>
            )}
          </div>
        </form>
      </div>

      {configOpen && tool.manifest.configure && (
        <ToolConfigModal
          tool={tool}
          onCancel={() => setConfigOpen(false)}
          onSaved={async () => {
            await loadDynamicOptions();
          }}
        />
      )}
    </div>
  );
};
