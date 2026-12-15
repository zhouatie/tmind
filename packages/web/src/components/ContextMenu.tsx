import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { NodeRunStatus, WorkflowNode } from '../types';
import {
  getCopyShortcutLabel,
  getCutShortcutLabel,
  getDeleteShortcutLabel,
  getExecuteShortcutLabel,
  getNewRunShortcutLabel,
  getPasteShortcutLabel,
  getToggleCollapseShortcutLabel,
  NEW_RUN_ARIA_KEYSHORTCUTS,
} from '../shortcuts';
import { Icon } from './Icon';

type MenuItem =
  | { kind: 'add-child'; id: string }
  | { kind: 'quick-run'; id: string }
  | { kind: 'toggle-collapse'; id: string }
  | { kind: 'rename-workflow'; id: string }
  | { kind: 'edit-memo'; id: string }
  | { kind: 'edit-inputs'; id: string }
  | { kind: 'start-run'; id: string }
  | { kind: 'run-scope'; id: string }
  | { kind: 'attach-supervisor'; id: string }
  | { kind: 'supervise-scope'; id: string }
  | { kind: 'start-scoped-run'; id: string }
  | { kind: 'continue'; id: string }
  | { kind: 'external'; id: string }
  | { kind: 'edit'; id: string }
  | { kind: 'stop'; id: string }
  | { kind: 'run'; id: string }
  | { kind: 'toggle-pause'; id: string }
  | { kind: 'toggle-once'; id: string }
  | { kind: 'toggle-manual'; id: string }
  | { kind: 'copy'; id: string }
  | { kind: 'cut'; id: string }
  | { kind: 'paste'; id: string }
  | { kind: 'delete'; id: string };

export interface ContextMenuProps {
  x: number;
  y: number;
  targetNode: WorkflowNode;
  nodeStatus?: NodeRunStatus;
  hasChildren?: boolean;
  isCollapsed?: boolean;
  collapsedCount?: number;
  externalUrl?: string;
  isRunning: boolean;
  canEditNode?: boolean;
  canPaste?: boolean;
  isMultiSelect?: boolean;
  multiSelectToolCount?: number;
  multiSelectAllManual?: boolean;
  multiSelectAllRunOnce?: boolean;
  isRunMode?: boolean;
  onAddChild?: (node: WorkflowNode) => void;
  onQuickRunChild?: (node: WorkflowNode) => void;
  onToggleCollapse?: (nodeId: string) => void;
  onRenameWorkflow?: () => void;
  onOpenMemo?: () => void;
  onEditNode?: (node: WorkflowNode) => void;
  onEditInputs?: () => void;
  onStartRun?: () => void;
  onRunScope?: (nodeId?: string) => void;
  onAttachSupervisor?: (node: WorkflowNode) => void;
  onSuperviseScope?: (nodeId?: string) => void;
  onStartScopedRun?: (nodeId?: string) => void;
  onPreviewScope?: (nodeId?: string | null) => void;
  onRunNode: (nodeId: string) => void;
  onContinueNode?: (nodeId: string) => void;
  onStopNode: (nodeId: string) => void;
  onTogglePauseAfter?: (node: WorkflowNode) => void;
  onToggleRunOnce?: (node?: WorkflowNode) => void;
  onToggleManualOnly?: (node?: WorkflowNode) => void;
  onOpenExternal?: (url: string) => void;
  onCopyNodes?: () => void;
  onCutNodes?: () => void;
  onPasteNodes?: (parentId: string) => void;
  onDeleteNode: (nodeId: string) => void;
  onDeleteSelectedNodes?: () => void;
  onClose: () => void;
}

export const ContextMenu: React.FC<ContextMenuProps> = ({
  x,
  y,
  targetNode,
  nodeStatus = 'idle',
  hasChildren = false,
  isCollapsed = false,
  collapsedCount = 0,
  externalUrl,
  isRunning,
  canEditNode,
  canPaste = false,
  isMultiSelect = false,
  multiSelectToolCount = 0,
  multiSelectAllManual = false,
  multiSelectAllRunOnce = false,
  isRunMode = false,
  onAddChild,
  onQuickRunChild,
  onToggleCollapse,
  onRenameWorkflow,
  onOpenMemo,
  onEditNode,
  onEditInputs,
  onStartRun,
  onRunScope,
  onAttachSupervisor,
  onSuperviseScope,
  onStartScopedRun,
  onPreviewScope,
  onRunNode,
  onContinueNode,
  onStopNode,
  onTogglePauseAfter,
  onToggleRunOnce,
  onToggleManualOnly,
  onOpenExternal,
  onCopyNodes,
  onCutNodes,
  onPasteNodes,
  onDeleteNode,
  onDeleteSelectedNodes,
  onClose,
}) => {
  const menuRef = useRef<HTMLDivElement>(null);
  const [focusedIndex, setFocusedIndex] = useState<number>(-1);

  const items = useMemo<MenuItem[]>(() => {
    const list: MenuItem[] = [];
    if (isMultiSelect) {
      if (multiSelectToolCount > 0) {
        if (onRunScope) list.push({ kind: 'run-scope', id: 'run-scope' });
        if (onSuperviseScope) list.push({ kind: 'supervise-scope', id: 'supervise-scope' });
        if (isRunMode && onStartScopedRun) {
          list.push({ kind: 'start-scoped-run', id: 'start-scoped-run' });
        }
        if (onToggleRunOnce) list.push({ kind: 'toggle-once', id: 'toggle-once' });
        if (onToggleManualOnly) list.push({ kind: 'toggle-manual', id: 'toggle-manual' });
        if (onCopyNodes) list.push({ kind: 'copy', id: 'copy' });
        if (onCutNodes) list.push({ kind: 'cut', id: 'cut' });
        if (onDeleteSelectedNodes) list.push({ kind: 'delete', id: 'delete' });
      }
      return list;
    }

    if (onAddChild) {
      list.push({ kind: 'add-child', id: 'add-child' });
    }
    if (onQuickRunChild) {
      list.push({ kind: 'quick-run', id: 'quick-run' });
    }
    if (hasChildren && onToggleCollapse) {
      list.push({ kind: 'toggle-collapse', id: 'toggle-collapse' });
    }

    if (targetNode.kind === 'root') {
      if (onRenameWorkflow) list.push({ kind: 'rename-workflow', id: 'rename-workflow' });
      if (onOpenMemo) list.push({ kind: 'edit-memo', id: 'edit-memo' });
      if (onEditInputs) list.push({ kind: 'edit-inputs', id: 'edit-inputs' });
      if (onStartRun) list.push({ kind: 'start-run', id: 'start-run' });
      if (onAttachSupervisor) list.push({ kind: 'attach-supervisor', id: 'attach-supervisor' });
      if (canPaste && onPasteNodes) list.push({ kind: 'paste', id: 'paste' });
      return list;
    }

    const canContinue =
      nodeStatus !== 'running' &&
      Boolean(onContinueNode) &&
      (nodeStatus === 'waiting' ||
        ((nodeStatus === 'success' || nodeStatus === 'ready') && hasChildren) ||
        nodeStatus === 'failed' ||
        nodeStatus === 'stopped');

    if (canContinue) list.push({ kind: 'continue', id: 'continue' });
    if (externalUrl && onOpenExternal) list.push({ kind: 'external', id: 'external' });
    if (canEditNode && onEditNode) list.push({ kind: 'edit', id: 'edit' });
    if (isRunning) {
      list.push({ kind: 'stop', id: 'stop' });
    } else {
      list.push({ kind: 'run', id: 'run' });
    }
    if (!isRunning && onRunScope) list.push({ kind: 'run-scope', id: 'run-scope' });
    if (onAttachSupervisor) list.push({ kind: 'attach-supervisor', id: 'attach-supervisor' });
    if (!isRunning && onSuperviseScope) list.push({ kind: 'supervise-scope', id: 'supervise-scope' });
    if (onTogglePauseAfter) list.push({ kind: 'toggle-pause', id: 'toggle-pause' });
    if (onToggleRunOnce) list.push({ kind: 'toggle-once', id: 'toggle-once' });
    if (onToggleManualOnly) list.push({ kind: 'toggle-manual', id: 'toggle-manual' });
    if (onCopyNodes) list.push({ kind: 'copy', id: 'copy' });
    if (onCutNodes) list.push({ kind: 'cut', id: 'cut' });
    if (canPaste && onPasteNodes) list.push({ kind: 'paste', id: 'paste' });
    list.push({ kind: 'delete', id: 'delete' });
    return list;
  }, [
    isMultiSelect,
    multiSelectToolCount,
    isRunMode,
    targetNode.kind,
    nodeStatus,
    hasChildren,
    externalUrl,
    canEditNode,
    canPaste,
    isRunning,
    onAddChild,
    onQuickRunChild,
    onToggleCollapse,
    onRenameWorkflow,
    onOpenMemo,
    onEditInputs,
    onStartRun,
    onRunScope,
    onAttachSupervisor,
    onSuperviseScope,
    onStartScopedRun,
    onContinueNode,
    onOpenExternal,
    onEditNode,
    onTogglePauseAfter,
    onToggleRunOnce,
    onToggleManualOnly,
    onCopyNodes,
    onCutNodes,
    onPasteNodes,
    onDeleteSelectedNodes,
  ]);

  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (menuRef.current?.contains(target)) {
        return;
      }
      onClose();
    };
    window.addEventListener('mousedown', handleOutside);
    return () => {
      window.removeEventListener('mousedown', handleOutside);
    };
  }, [onClose]);

  const clampedPos = useMemo(() => {
    const menuWidth = 176;
    const menuHeight = Math.max(48, items.length * 32 + 16);
    const left = Math.min(x, window.innerWidth - menuWidth - 16);
    const top = Math.min(y, window.innerHeight - menuHeight - 16);
    return {
      left: Math.max(16, left),
      top: Math.max(16, top),
    };
  }, [x, y, items.length]);

  const activateItem = useCallback(
    (idx: number) => {
      const item = items[idx];
      if (!item) return;
      switch (item.kind) {
        case 'add-child':
          onClose();
          onAddChild?.(targetNode);
          break;
        case 'quick-run':
          onClose();
          onQuickRunChild?.(targetNode);
          break;
        case 'toggle-collapse':
          onToggleCollapse?.(targetNode.id);
          onClose();
          break;
        case 'rename-workflow':
          onRenameWorkflow?.();
          onClose();
          break;
        case 'edit-memo':
          onOpenMemo?.();
          onClose();
          break;
        case 'edit-inputs':
          onEditInputs?.();
          onClose();
          break;
        case 'start-run':
          onStartRun?.();
          onClose();
          break;
        case 'run-scope':
          onPreviewScope?.(null);
          onRunScope?.(isMultiSelect ? undefined : targetNode.id);
          onClose();
          break;
        case 'attach-supervisor':
          onPreviewScope?.(null);
          onAttachSupervisor?.(targetNode);
          onClose();
          break;
        case 'supervise-scope':
          onPreviewScope?.(null);
          onSuperviseScope?.(
            isMultiSelect || targetNode.kind === 'root' ? undefined : targetNode.id
          );
          onClose();
          break;
        case 'start-scoped-run':
          onPreviewScope?.(null);
          onStartScopedRun?.(isMultiSelect ? undefined : targetNode.id);
          onClose();
          break;
        case 'continue':
          onContinueNode?.(targetNode.id);
          onClose();
          break;
        case 'external':
          if (externalUrl) onOpenExternal?.(externalUrl);
          onClose();
          break;
        case 'edit':
          onEditNode?.(targetNode);
          onClose();
          break;
        case 'stop':
          onStopNode(targetNode.id);
          onClose();
          break;
        case 'run':
          onRunNode(targetNode.id);
          onClose();
          break;
        case 'toggle-pause':
          onTogglePauseAfter?.(targetNode);
          onClose();
          break;
        case 'toggle-once':
          onToggleRunOnce?.(isMultiSelect ? undefined : targetNode);
          onClose();
          break;
        case 'toggle-manual':
          onToggleManualOnly?.(isMultiSelect ? undefined : targetNode);
          onClose();
          break;
        case 'copy':
          onCopyNodes?.();
          onClose();
          break;
        case 'cut':
          onCutNodes?.();
          onClose();
          break;
        case 'paste':
          onPasteNodes?.(targetNode.id);
          onClose();
          break;
        case 'delete':
          if (isMultiSelect && onDeleteSelectedNodes) {
            onDeleteSelectedNodes();
          } else {
            onDeleteNode(targetNode.id);
          }
          onClose();
          break;
      }
    },
    [
      items,
      targetNode,
      externalUrl,
      isMultiSelect,
      onClose,
      onAddChild,
      onQuickRunChild,
      onToggleCollapse,
      onRenameWorkflow,
      onOpenMemo,
      onEditInputs,
      onStartRun,
      onRunScope,
      onStartScopedRun,
      onPreviewScope,
      onContinueNode,
      onOpenExternal,
      onEditNode,
      onStopNode,
      onRunNode,
      onTogglePauseAfter,
      onToggleRunOnce,
      onToggleManualOnly,
      onCopyNodes,
      onCutNodes,
      onPasteNodes,
      onDeleteNode,
      onDeleteSelectedNodes,
    ]
  );

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }

      if (e.key === 'Tab') {
        e.preventDefault();
        e.stopPropagation();
        return;
      }

      if (e.key === 'ArrowDown' && items.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        setFocusedIndex((prev) => (prev < 0 ? 0 : (prev + 1) % items.length));
        return;
      }

      if (e.key === 'ArrowUp' && items.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        setFocusedIndex((prev) =>
          prev < 0 ? items.length - 1 : (prev - 1 + items.length) % items.length
        );
        return;
      }

      if (e.key === 'Enter' && focusedIndex >= 0) {
        e.preventDefault();
        e.stopPropagation();
        activateItem(focusedIndex);
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [items.length, focusedIndex, activateItem, onClose]);

  useEffect(() => {
    return () => {
      onPreviewScope?.(null);
    };
  }, [onPreviewScope]);

  if (items.length === 0) return null;

  return (
    <div
      ref={menuRef}
      className="context-menu"
      style={{ left: clampedPos.left, top: clampedPos.top }}
      onMouseLeave={() => onPreviewScope?.(null)}
    >
      {items.map((item, idx) => {
        const isFocused = focusedIndex === idx;
        const showSpacer =
          (!isMultiSelect &&
            (((items[idx - 1]?.kind === 'add-child' || items[idx - 1]?.kind === 'quick-run') &&
              item.kind !== 'quick-run' &&
              item.kind !== 'toggle-collapse') ||
              items[idx - 1]?.kind === 'toggle-collapse')) ||
          (isMultiSelect &&
            (items[idx - 1]?.kind === 'run-scope' ||
              items[idx - 1]?.kind === 'supervise-scope' ||
              items[idx - 1]?.kind === 'start-scoped-run') &&
            item.kind !== 'supervise-scope' &&
            item.kind !== 'start-scoped-run');

        const iconName =
          item.kind === 'add-child'
            ? 'add'
            : item.kind === 'quick-run'
              ? 'bolt'
              : item.kind === 'toggle-collapse'
              ? isCollapsed
                ? 'chevron-right'
                : 'minus'
              : item.kind === 'rename-workflow'
              ? 'edit'
              : item.kind === 'edit-memo'
                ? 'note'
                : item.kind === 'edit-inputs'
                ? 'settings'
              : item.kind === 'start-run'
                ? 'play'
                : item.kind === 'run-scope'
                  ? 'route'
                  : item.kind === 'attach-supervisor' || item.kind === 'supervise-scope'
                    ? 'sparkles'
                    : item.kind === 'start-scoped-run'
                    ? 'play'
                    : item.kind === 'continue'
                      ? 'continue'
                      : item.kind === 'external'
                        ? 'external'
                        : item.kind === 'edit'
                          ? 'edit'
                          : item.kind === 'stop'
                            ? 'stop'
                            : item.kind === 'run'
                              ? 'play'
                              : item.kind === 'toggle-pause'
                                ? 'pause'
                                : item.kind === 'toggle-once'
                                  ? 'repeat-once'
                                  : item.kind === 'toggle-manual'
                                    ? 'hand'
                                  : item.kind === 'copy'
                                    ? 'copy'
                                    : item.kind === 'cut'
                                      ? 'cut'
                                      : item.kind === 'paste'
                                        ? 'paste'
                                        : 'trash';

        const label =
          item.kind === 'add-child'
            ? '添加子节点'
            : item.kind === 'quick-run'
              ? '快捷运行…'
              : item.kind === 'toggle-collapse'
              ? isCollapsed
                ? collapsedCount > 0
                  ? `展开子节点 (${collapsedCount})`
                  : '展开子节点'
                : '收起子节点'
              : item.kind === 'rename-workflow'
              ? '重命名'
              : item.kind === 'edit-memo'
                ? '备注'
                : item.kind === 'edit-inputs'
                ? '配置输入'
              : item.kind === 'start-run'
                ? '新一轮'
                : item.kind === 'run-scope'
                  ? isMultiSelect
                    ? `执行选中 (${multiSelectToolCount})`
                    : '仅执行此链路'
                  : item.kind === 'attach-supervisor'
                    ? targetNode.supervisor?.enabled
                      ? '监工设置'
                      : '添加监工'
                    : item.kind === 'supervise-scope'
                    ? targetNode.kind === 'root'
                      ? '监工执行'
                      : isMultiSelect
                        ? `监工执行 (${multiSelectToolCount})`
                        : '监工执行此链路'
                    : item.kind === 'start-scoped-run'
                    ? '新一轮 · 仅选中'
                    : item.kind === 'continue'
                      ? nodeStatus === 'waiting'
                        ? hasChildren
                          ? '完成并继续'
                          : '标记完成'
                        : nodeStatus === 'success' || nodeStatus === 'ready'
                          ? '继续下游'
                          : '从此继续'
                      : item.kind === 'external'
                        ? '外部打开'
                        : item.kind === 'edit'
                          ? '编辑'
                          : item.kind === 'stop'
                            ? '停止'
                            : item.kind === 'run'
                              ? '执行'
                              : item.kind === 'toggle-pause'
                                ? targetNode.pauseAfter
                                  ? '取消暂停点'
                                  : '执行后暂停'
                                : item.kind === 'toggle-once'
                                  ? isMultiSelect
                                    ? multiSelectAllRunOnce
                                      ? '恢复自动执行'
                                      : '设为仅一次'
                                    : targetNode.runOnce && !targetNode.manualOnly
                                      ? '恢复自动执行'
                                      : '设为仅一次'
                                  : item.kind === 'toggle-manual'
                                  ? isMultiSelect
                                    ? multiSelectAllManual
                                      ? '恢复自动执行'
                                      : '设为手动节点'
                                    : targetNode.manualOnly
                                      ? '恢复自动执行'
                                      : '设为手动节点'
                                  : item.kind === 'copy'
                                    ? isMultiSelect
                                      ? `复制 (${multiSelectToolCount})`
                                      : '复制'
                                    : item.kind === 'cut'
                                      ? isMultiSelect
                                        ? `剪切 (${multiSelectToolCount})`
                                        : '剪切'
                                      : item.kind === 'paste'
                                        ? '粘贴'
                                        : isMultiSelect
                                          ? `删除 (${multiSelectToolCount})`
                                          : '删除';

        const itemTitle =
          item.kind === 'add-child'
            ? '添加子节点 (Tab)'
            : item.kind === 'toggle-collapse'
              ? `${isCollapsed ? '展开子节点' : '收起子节点'} (${getToggleCollapseShortcutLabel()})`
              : item.kind === 'start-run'
              ? `新一轮 (${getNewRunShortcutLabel()})`
              : item.kind === 'run-scope' && isMultiSelect
                ? `执行选中 (${getExecuteShortcutLabel()})`
                : item.kind === 'copy'
                  ? `复制 (${getCopyShortcutLabel()})`
                  : item.kind === 'cut'
                    ? `剪切 (${getCutShortcutLabel()})`
                    : item.kind === 'paste'
                      ? `粘贴 (${getPasteShortcutLabel()})`
                      : item.kind === 'delete'
                        ? `删除 (${getDeleteShortcutLabel()})`
                        : undefined;

        const isDanger = item.kind === 'delete';
        const isAccent =
          (item.kind === 'continue' && nodeStatus === 'waiting') ||
          (item.kind === 'run-scope' && isMultiSelect);
        const isScopePreviewItem =
          item.kind === 'run-scope' ||
          (item.kind === 'supervise-scope' && targetNode.kind !== 'root') ||
          item.kind === 'start-scoped-run';

        return (
          <React.Fragment key={item.id}>
            {showSpacer && <div className="context-menu-spacer" />}
            <button
              type="button"
              className={`context-menu-item ${isDanger ? 'is-danger' : ''} ${isAccent ? 'is-accent' : ''} ${isFocused ? 'is-focused' : ''}`}
              title={itemTitle}
              aria-keyshortcuts={item.kind === 'start-run' ? NEW_RUN_ARIA_KEYSHORTCUTS : undefined}
              onMouseEnter={() => {
                setFocusedIndex(idx);
                if (isScopePreviewItem) {
                  onPreviewScope?.(isMultiSelect ? undefined : targetNode.id);
                } else {
                  onPreviewScope?.(null);
                }
              }}
              onClick={() => activateItem(idx)}
            >
              <span className="context-menu-item-left">
                <Icon
                  name={iconName}
                  color={
                    isDanger
                      ? '#D70015'
                      : isAccent || isFocused
                        ? '#0071E3'
                        : undefined
                  }
                />
                <span className="context-menu-item-label">{label}</span>
              </span>
            </button>
          </React.Fragment>
        );
      })}
    </div>
  );
};
