import React, { useEffect, useMemo, useState } from 'react';
import type {
  ToolManifest,
  ToolParamField,
  WorkflowDocument,
  WorkflowNode,
  WorkflowRun,
} from '../types';
import { resolveNodeDisplay } from '../node-display';
import {
  formatParamValue,
  getUniqueConsumerNodes,
  type MissingNodeParamItem,
  type RootDisplayParamConsumer,
  type WorkflowRequiredInputs,
} from '../workflow-inputs';
import { getNewRunShortcutLabel, NEW_RUN_ARIA_KEYSHORTCUTS } from '../shortcuts';
import { hasWorkflowMemo } from '../workflow-memo';
import { Icon } from './Icon';
import { MemoContentView } from './WorkflowMemoDrawer';

export interface WorkflowInputsDrawerProps {
  workflow: WorkflowDocument;
  toolsById: Map<string, ToolManifest>;
  requiredInputs: WorkflowRequiredInputs;
  activeRun: WorkflowRun | null;
  runActionLabel: string;
  pinnedParamId?: string | null;
  drawerModeBar?: React.ReactNode;
  onHoverParam?: (paramId: string | null, expectedPrevId?: string) => void;
  onFocusNode?: (nodeId: string) => void;
  onRenameWorkflow?: () => void;
  onOpenMemo?: () => void;
  onToggleMemoChecklist?: (lineIndex: number) => void;
  onEditInputs: () => void;
  onStartRun: () => void;
  onEditNode: (node: WorkflowNode) => void;
  onPromoteMissingParam: (item: MissingNodeParamItem) => Promise<void>;
  onDeclareInferredInput: (field: ToolParamField) => Promise<void>;
  onClose: () => void;
}

export const WorkflowInputsDrawer: React.FC<WorkflowInputsDrawerProps> = ({
  workflow,
  toolsById,
  requiredInputs,
  activeRun,
  runActionLabel,
  pinnedParamId,
  drawerModeBar,
  onHoverParam,
  onFocusNode,
  onRenameWorkflow,
  onOpenMemo,
  onToggleMemoChecklist,
  onEditInputs,
  onStartRun,
  onEditNode,
  onPromoteMissingParam,
  onDeclareInferredInput,
  onClose,
}) => {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const newRunShortcutLabel = useMemo(() => getNewRunShortcutLabel(), []);

  useEffect(() => {
    return () => {
      onHoverParam?.(null);
    };
  }, [onHoverParam]);

  const nodeById = new Map(workflow.nodes.map((n) => [n.id, n]));

  const handlePromote = async (item: MissingNodeParamItem) => {
    const id = `${item.nodeId}:${item.field.key}`;
    setBusyKey(id);
    setError(null);
    try {
      await onPromoteMissingParam(item);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleDeclare = async (field: ToolParamField) => {
    const id = `declare:${field.key}`;
    setBusyKey(id);
    setError(null);
    try {
      await onDeclareInferredInput(field);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  // Build run-mode entries when viewing an execution round
  const runEntries: Array<{
    id: string;
    label: string;
    value: string;
    consumers: RootDisplayParamConsumer[];
  }> = [];

  if (activeRun) {
    const seenKeys = new Set<string>();
    const fieldByKey = new Map(
      requiredInputs.inputs.map((item) => [item.field.key, item.field])
    );

    for (const item of requiredInputs.inputs) {
      const key = item.field.key;
      seenKeys.add(key);
      const val = activeRun.inputs?.[key];
      if (val === undefined || val === null) continue;
      if (typeof val === 'boolean' && !val && item.field.default === undefined) continue;
      const formatted = formatParamValue(val, item.field);
      if (!formatted) continue;
      runEntries.push({
        id: `run-input:${key}`,
        label: item.field.label || key,
        value: formatted,
        consumers: getUniqueConsumerNodes(item.usedByNodes),
      });
    }

    for (const [key, val] of Object.entries(activeRun.inputs || {})) {
      if (seenKeys.has(key)) continue;
      const formatted = formatParamValue(val, fieldByKey.get(key));
      if (!formatted) continue;
      runEntries.push({
        id: `run-input:${key}`,
        label: key,
        value: formatted,
        consumers: [],
      });
    }

    if (activeRun.paramOverridesByNode) {
      for (const [nodeId, overrides] of Object.entries(activeRun.paramOverridesByNode)) {
        const node = nodeById.get(nodeId);
        const manifest = node?.toolId ? toolsById.get(node.toolId) : undefined;
        const paramByKey = new Map((manifest?.params || []).map((f) => [f.key, f]));
        const nodeTitle = node
          ? resolveNodeDisplay(node, manifest, activeRun.states?.[nodeId], workflow.inputs, {
              isRunMode: true,
            }).fullText
          : activeRun.states?.[nodeId]?.resolvedTitle || manifest?.name || nodeId;
        const consumers = node ? [{ nodeId, nodeTitle }] : [];
        for (const [paramKey, val] of Object.entries(overrides || {})) {
          const field = paramByKey.get(paramKey);
          const formatted = formatParamValue(val, field);
          if (!formatted) continue;
          runEntries.push({
            id: `run-override:${nodeId}:${paramKey}`,
            label: field?.label || paramKey,
            value: formatted,
            consumers,
          });
        }
      }
    }
  }

  const renderConsumers = (consumers: RootDisplayParamConsumer[]) => {
    if (consumers.length === 0) return null;
    return (
      <div className="root-drawer-consumers">
        {consumers.map((consumer, idx) => (
          <React.Fragment key={consumer.nodeId}>
            {idx > 0 && (
              <span className="root-drawer-sep" aria-hidden="true">
                ·
              </span>
            )}
            <button
              type="button"
              className="root-drawer-consumer-link"
              onClick={(e) => {
                e.stopPropagation();
                onFocusNode?.(consumer.nodeId);
              }}
            >
              {consumer.nodeTitle}
            </button>
          </React.Fragment>
        ))}
      </div>
    );
  };

  return (
    <aside className="output-drawer">
      {drawerModeBar}
      <div className="drawer-header">
        <h2 className="drawer-title">{activeRun ? activeRun.name : workflow.name}</h2>
        <div className="drawer-actions">
          {!activeRun && onRenameWorkflow && (
            <button
              type="button"
              className="node-action-btn"
              title="重命名工作流"
              onClick={onRenameWorkflow}
            >
              <Icon name="edit" />
            </button>
          )}
          {onOpenMemo && (
            <button
              type="button"
              className={`node-action-btn ${hasWorkflowMemo(workflow.note) ? 'accent' : ''}`}
              title="流水线备注"
              onClick={onOpenMemo}
            >
              <Icon
                name="note"
                color={hasWorkflowMemo(workflow.note) ? '#0071E3' : undefined}
              />
            </button>
          )}
          <button
            type="button"
            className="node-action-btn"
            title="配置输入"
            onClick={onEditInputs}
          >
            <Icon name="settings" />
          </button>
          <button
            type="button"
            className="node-action-btn accent"
            title={`${runActionLabel} (${newRunShortcutLabel})`}
            aria-keyshortcuts={NEW_RUN_ARIA_KEYSHORTCUTS}
            onClick={onStartRun}
          >
            <Icon name="play" color="#0071E3" />
          </button>
          {!drawerModeBar && (
            <button type="button" className="node-action-btn" title="关闭" onClick={onClose}>
              <Icon name="close" />
            </button>
          )}
        </div>
      </div>

      <div className="drawer-body">
        {hasWorkflowMemo(workflow.note) && (
          <div className="root-drawer-memo">
            <MemoContentView
              note={workflow.note || ''}
              maxLines={6}
              onToggleChecklist={onToggleMemoChecklist}
              onActivateEdit={onOpenMemo}
            />
          </div>
        )}

        {activeRun ? (
          runEntries.length > 0 ? (
            <div className="root-drawer-list">
              {runEntries.map((entry) => (
                <div
                  key={entry.id}
                  className={`root-drawer-item ${pinnedParamId === entry.id ? 'is-pinned' : ''}`}
                  onMouseEnter={() => onHoverParam?.(entry.id)}
                  onMouseLeave={() => onHoverParam?.(null, entry.id)}
                >
                  <div className="root-drawer-item-head">
                    <span className="root-drawer-label">{entry.label}</span>
                  </div>
                  <div className="root-drawer-value">{entry.value}</div>
                  {renderConsumers(entry.consumers)}
                </div>
              ))}
            </div>
          ) : (
            <div className="drawer-empty">无输入参数</div>
          )
        ) : requiredInputs.totalCount > 0 ? (
          <div className="root-drawer-list">
            {requiredInputs.inputs.map((item) => {
              const paramId = `input:${item.field.key}`;
              const consumers = getUniqueConsumerNodes(item.usedByNodes);
              const isUnused = item.source === 'declared' && consumers.length === 0;
              const isPinned = pinnedParamId === paramId;
              const hasDefault =
                item.field.default !== undefined &&
                item.field.type !== 'boolean' &&
                String(item.field.default).trim().length > 0;
              const isRequiredEmpty = Boolean(item.field.required) && !hasDefault;
              const defaultText = hasDefault
                ? formatParamValue(item.field.default, item.field)
                : item.field.type === 'boolean' && item.field.default === true
                  ? '开启'
                  : undefined;

              return (
                <div
                  key={paramId}
                  className={`root-drawer-item root-drawer-item--interactive ${isPinned ? 'is-pinned' : ''} ${isUnused ? 'is-unused' : ''}`}
                  onMouseEnter={() => onHoverParam?.(paramId)}
                  onMouseLeave={() => onHoverParam?.(null, paramId)}
                  onClick={() => {
                    if (item.source === 'declared') {
                      onEditInputs();
                    }
                  }}
                >
                  <div className="root-drawer-item-head">
                    <span className="root-drawer-name">
                      {isRequiredEmpty && <span className="root-input-dot" />}
                      <span>{item.field.label || item.field.key}</span>
                    </span>
                    <div className="root-drawer-item-actions">
                      {item.source === 'inferred' ? (
                        <button
                          type="button"
                          className="input-chip"
                          disabled={busyKey === `declare:${item.field.key}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleDeclare(item.field);
                          }}
                        >
                          加入入口
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="node-action-btn"
                          title="编辑输入"
                          onClick={(e) => {
                            e.stopPropagation();
                            onEditInputs();
                          }}
                        >
                          <Icon name="edit" />
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="root-drawer-sub">
                    <span className="input-mono">{item.field.key}</span>
                    {defaultText && <span>{defaultText}</span>}
                    {isUnused && <span className="root-drawer-unused">未引用</span>}
                  </div>
                  {renderConsumers(consumers)}
                </div>
              );
            })}

            {requiredInputs.missingNodeParams.map((item) => {
              const rowKey = `${item.nodeId}:${item.field.key}`;
              const paramId = `missing:${rowKey}`;
              const isPinned = pinnedParamId === paramId;
              const targetNode = nodeById.get(item.nodeId);
              return (
                <div
                  key={paramId}
                  className={`root-drawer-item root-drawer-item--interactive ${isPinned ? 'is-pinned' : ''}`}
                  onMouseEnter={() => onHoverParam?.(paramId)}
                  onMouseLeave={() => onHoverParam?.(null, paramId)}
                  onClick={() => {
                    if (targetNode) onEditNode(targetNode);
                  }}
                >
                  <div className="root-drawer-item-head">
                    <span className="root-drawer-name">
                      <span className="root-input-dot" />
                      <span>{item.field.label || item.field.key}</span>
                    </span>
                    <div className="root-drawer-item-actions">
                      <button
                        type="button"
                        className="input-chip"
                        disabled={busyKey === rowKey}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handlePromote(item);
                        }}
                      >
                        设为入口
                      </button>
                      {targetNode && (
                        <button
                          type="button"
                          className="node-action-btn"
                          title="编辑节点"
                          onClick={(e) => {
                            e.stopPropagation();
                            onEditNode(targetNode);
                          }}
                        >
                          <Icon name="edit" />
                        </button>
                      )}
                    </div>
                  </div>
                  {renderConsumers([{ nodeId: item.nodeId, nodeTitle: item.nodeTitle }])}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="drawer-empty">无待输入参数</div>
        )}

        {error && <div className="error-text">{error}</div>}
      </div>

      <div className="drawer-continue-bar">
        {!activeRun && (
          <button type="button" className="icon-btn" onClick={onEditInputs}>
            <Icon name="settings" />
            <span>配置输入</span>
          </button>
        )}
        <button
          type="button"
          className="primary-btn"
          title={`${runActionLabel} (${newRunShortcutLabel})`}
          aria-keyshortcuts={NEW_RUN_ARIA_KEYSHORTCUTS}
          onClick={onStartRun}
        >
          <Icon name="play" color="#FFFFFF" />
          <span>{runActionLabel}</span>
        </button>
      </div>
    </aside>
  );
};
