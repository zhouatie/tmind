import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Handle,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type NodeProps,
  type NodeTypes,
} from '@xyflow/react';
import { api } from '../api';
import {
  ACCEPTED_IMAGE_INPUT,
  composeTextWithImages,
  extractImageFilesFromDataTransfer,
  isSupportedImageFile,
  type ImageAttachment,
} from '../image-attachments';
import type {
  ToolFollowUpConfig,
  TreeFollowUpTarget,
  TreeViewDocument,
  TreeViewNode,
  TreeViewStats,
} from '../types';
import {
  buildTreeNodePath,
  buildTreeViewGraph,
  collectActiveRunners,
  computeOutlineChildLayout,
  computeTreeViewDiff,
  formatStepDuration,
  type TreeFlowNodeData,
  type TreeNodeDiffKind,
  type TreeNodeMeta,
  type TreeViewDiff,
} from '../tree-view-utils';
import { Icon } from './Icon';

interface TreeViewModalProps {
  workflowId: string;
  nodeId: string;
  runId?: string;
  nodeTitle: string;
  selectable?: boolean;
  editable?: boolean;
  isNodeRunning?: boolean;
  activeTreeFilePath?: string;
  followUp?: ToolFollowUpConfig;
  canFollowUp?: boolean;
  liveStatusText?: string;
  liveUpdate?: {
    filePath: string;
    tree: TreeViewDocument;
    stats: TreeViewStats | null;
  } | null;
  onFollowUp?: (input: string, targetTreeNode?: TreeFollowUpTarget) => Promise<void>;
  onStop?: () => void;
  onOpenExternal?: (url: string) => void;
  onClose: () => void;
}

const STATUS_LABEL: Record<string, string> = {
  pending: '待执行',
  running: '执行中',
  passed: '已通过',
  failed: '失败',
  blocked: '阻塞',
  skipped: '已跳过',
};

function collectDefaultCollapsedCaseIds(root: TreeViewNode): Set<string> {
  const collapsed = new Set<string>();
  const hasActiveOrProblemDescendant = (node: TreeViewNode): boolean => {
    const st = node.status;
    if (st === 'running' || st === 'failed' || st === 'blocked') return true;
    return Boolean(node.children?.some(hasActiveOrProblemDescendant));
  };

  const walk = (node: TreeViewNode, depth: number) => {
    const children = node.children || [];
    if (children.length === 0) return;
    const isCase =
      node.kind === 'case' ||
      (depth >= 2 && children.every((c) => !c.children || c.children.length === 0));
    if (isCase && !hasActiveOrProblemDescendant(node)) {
      collapsed.add(node.id);
      return;
    }
    for (const c of children) walk(c, depth + 1);
  };
  walk(root, 0);
  return collapsed;
}

function collectCollapsibleCaseIds(root: TreeViewNode): Set<string> {
  const ids = new Set<string>();
  const walk = (node: TreeViewNode, depth: number) => {
    const children = node.children || [];
    if (children.length === 0) return;
    if (
      node.kind === 'case' ||
      (depth >= 2 && children.every((c) => !c.children || c.children.length === 0))
    ) {
      ids.add(node.id);
      return;
    }
    for (const c of children) walk(c, depth + 1);
  };
  walk(root, 0);
  if (ids.size === 0 && root.children) {
    for (const child of root.children) {
      if (child.children && child.children.length > 0) ids.add(child.id);
    }
  }
  return ids;
}

function defaultChildKindFor(node: TreeViewNode, depth: number): string | null {
  if (depth === 0) return 'entry';
  if (node.kind === 'entry') return 'case';
  if (node.kind === 'case' || (depth >= 2 && node.children && node.children.length > 0)) {
    return 'step';
  }
  return null;
}

const TreeStepNode: React.FC<NodeProps> = ({ data }) => {
  const {
    meta,
    width,
    height,
    isSelected,
    isCollapsed,
    hasChildren,
    visibleChildCount,
    showCheckbox,
    diffKind,
    onSelect,
    onToggleEnabled,
    onToggleCollapse,
  } = data as unknown as TreeFlowNodeData;

  const {
    node,
    checkState,
    derivedStatus,
    depth,
    siblingStepIndex,
    enabledLeafCount,
    leafCount,
    passedLeafCount,
  } = meta;
  const durationLabel = formatStepDuration(node.durationMs);
  const isDirectProblem =
    !hasChildren && (derivedStatus === 'failed' || derivedStatus === 'blocked');
  const isDirectRunning = derivedStatus === 'running' && (!hasChildren || meta.showRunnerBadge);
  const kindClass = node.kind ? `tv-kind-${node.kind}` : '';

  const handleCheckboxClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    const nextEnabled = checkState !== 'checked';
    onToggleEnabled(node.id, nextEnabled);
  };

  const trailingMeta = hasChildren
    ? leafCount > 0
      ? showCheckbox
        ? `${enabledLeafCount}/${leafCount}`
        : `${passedLeafCount}/${enabledLeafCount || leafCount}`
      : ''
    : durationLabel;

  return (
    <div
      className={[
        'tv-node',
        `tv-status-${derivedStatus}`,
        kindClass,
        depth === 0 ? 'tv-node-root' : '',
        isSelected ? 'is-selected' : '',
        isDirectProblem ? 'is-direct-problem' : '',
        isDirectRunning ? 'is-direct-running' : '',
        diffKind ? `is-diff-${diffKind}` : '',
        showCheckbox && checkState === 'unchecked' ? 'is-disabled' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      style={{ width: `${width}px`, height: `${height}px` }}
      onClick={() => onSelect(node.id)}
      title={node.title}
    >
      {depth > 0 && <Handle type="target" position={Position.Left} className="tv-handle" />}

      {showCheckbox && (
        <button
          type="button"
          className={`tv-checkbox nodrag nopan is-${checkState}`}
          title={checkState === 'checked' ? '取消选中' : '选中此分支'}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={handleCheckboxClick}
          aria-label={checkState === 'checked' ? '取消选中' : '选中'}
        >
          {checkState === 'checked' && <span className="tv-checkbox-mark">✓</span>}
          {checkState === 'indeterminate' && <span className="tv-checkbox-mark">−</span>}
        </button>
      )}

      {depth === 0 ? (
        <span className="tv-root-icon" aria-hidden="true">
          <Icon name="hierarchy" color="#181818" />
        </span>
      ) : node.kind === 'assert' ? (
        <span
          className={`tv-assert-icon tv-assert-${derivedStatus}`}
          title={`断言 · ${STATUS_LABEL[derivedStatus] || derivedStatus}`}
        >
          <Icon
            name="check"
            color={
              derivedStatus === 'passed'
                ? '#16A34A'
                : derivedStatus === 'failed' || derivedStatus === 'blocked'
                  ? '#DC2626'
                  : derivedStatus === 'running'
                    ? '#0071E3'
                    : '#A1A1AA'
            }
          />
        </span>
      ) : !hasChildren && siblingStepIndex ? (
        <span
          className={`tv-step-num tv-step-num-${derivedStatus}`}
          title={STATUS_LABEL[derivedStatus] || derivedStatus}
        >
          {siblingStepIndex}
        </span>
      ) : (
        <span
          className={`tv-dot tv-dot-${derivedStatus}`}
          title={STATUS_LABEL[derivedStatus] || derivedStatus}
        />
      )}

      <span className="tv-node-title-text">{node.title}</span>

      {meta.showRunnerBadge && meta.runner && (
        <span
          className={`tv-runner-tag tv-node-runner ${derivedStatus === 'running' ? 'is-running' : ''}`}
          title={meta.runner}
        >
          {derivedStatus === 'running' && <span className="tv-runner-dot" aria-hidden="true" />}
          <span className="tv-runner-text">{meta.runner}</span>
        </span>
      )}

      {trailingMeta && <span className="tv-node-trailing">{trailingMeta}</span>}

      {hasChildren && (
        <button
          type="button"
          className={`tv-collapse-btn nodrag nopan ${isCollapsed ? 'is-collapsed' : ''}`}
          title={isCollapsed ? `展开 ${visibleChildCount} 项` : '收起'}
          aria-label={isCollapsed ? `展开 ${visibleChildCount} 项` : '收起'}
          aria-expanded={!isCollapsed}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onToggleCollapse(node.id);
          }}
        >
          {isCollapsed ? (
            <span className="tv-collapse-count">+{visibleChildCount}</span>
          ) : (
            <Icon name="chevron-down" />
          )}
        </button>
      )}

      {hasChildren && <Handle type="source" position={Position.Right} className="tv-handle" />}
    </div>
  );
};

const NODE_TYPES: NodeTypes = {
  treeStepNode: TreeStepNode,
};

interface OutlineBranchProps {
  node: TreeViewNode;
  metaById: Map<string, TreeNodeMeta>;
  selectedId: string | null;
  collapsedIds: Set<string>;
  depth: number;
  nowMs: number;
  onlyEnabled: boolean;
  showCheckbox: boolean;
  canInlineEdit: boolean;
  canFollowUpNode?: boolean;
  nodeDiffById?: Map<string, TreeNodeDiffKind>;
  inlineEditId: string | null;
  inlineEditValue: string;
  inlineAddParentId: string | null;
  inlineAddAfterId: string | null;
  inlineAddKind: string;
  inlineAddValue: string;
  mutating: boolean;
  siblingIndex?: number;
  siblingCount?: number;
  nestedUnderStep?: boolean;
  isFirstNestedAssert?: boolean;
  isLastNestedAssert?: boolean;
  isStepGroupStart?: boolean;
  isAssertBlockStart?: boolean;
  onSelect: (id: string) => void;
  onToggleCollapse: (id: string) => void;
  onToggleEnabled: (id: string, nextEnabled: boolean) => void;
  onStartInlineEdit: (node: TreeViewNode) => void;
  onChangeInlineEdit: (value: string) => void;
  onCommitInlineEdit: () => void;
  onCancelInlineEdit: () => void;
  onStartInlineAdd: (parentId: string, kind: string, afterId?: string) => void;
  onChangeInlineAddKind: (kind: string) => void;
  onChangeInlineAddValue: (value: string) => void;
  onCommitInlineAdd: () => void;
  onCancelInlineAdd: () => void;
  onDeleteNode: (nodeId: string) => void;
  onMoveNode: (nodeId: string, direction: 'up' | 'down') => void;
  onFocusFollowUpForNode?: (nodeId: string) => void;
  onOpenExternal?: (url: string) => void;
}

const OutlineBranch: React.FC<OutlineBranchProps> = ({
  node,
  metaById,
  selectedId,
  collapsedIds,
  depth,
  nowMs,
  onlyEnabled,
  showCheckbox,
  canInlineEdit,
  canFollowUpNode,
  nodeDiffById,
  inlineEditId,
  inlineEditValue,
  inlineAddParentId,
  inlineAddAfterId,
  inlineAddKind,
  inlineAddValue,
  mutating,
  siblingIndex = 0,
  siblingCount = 1,
  nestedUnderStep = false,
  isFirstNestedAssert = false,
  isLastNestedAssert = false,
  isStepGroupStart = false,
  isAssertBlockStart = false,
  onSelect,
  onToggleCollapse,
  onToggleEnabled,
  onStartInlineEdit,
  onChangeInlineEdit,
  onCommitInlineEdit,
  onCancelInlineEdit,
  onStartInlineAdd,
  onChangeInlineAddKind,
  onChangeInlineAddValue,
  onCommitInlineAdd,
  onCancelInlineAdd,
  onDeleteNode,
  onMoveNode,
  onFocusFollowUpForNode,
  onOpenExternal,
}) => {
  const meta = metaById.get(node.id);
  if (!meta) return null;
  if (onlyEnabled && depth > 0 && meta.enabledLeafCount === 0) return null;

  const visibleChildren = (node.children || []).filter((child) => {
    if (!onlyEnabled) return true;
    const cm = metaById.get(child.id);
    return cm ? cm.enabledLeafCount > 0 : child.enabled !== false;
  });
  const hasChildren = visibleChildren.length > 0;
  const isCollapsed = collapsedIds.has(node.id);
  const isEditingSelf = inlineEditId === node.id;
  const isLeaf = !node.children || node.children.length === 0;
  const isAssert = node.kind === 'assert';
  const isAddingUnderSelf = inlineAddParentId === node.id && !inlineAddAfterId;
  const isAddingAfterSelf = inlineAddAfterId === node.id;
  const addKindDefault = defaultChildKindFor(node, depth);
  const canAddChild = Boolean(canInlineEdit && addKindDefault);
  const canInsertAfter = Boolean(canInlineEdit && isLeaf && depth > 0 && meta.parentId);
  const isCaseLevel = addKindDefault === 'step';
  const nestedOffset = 24;
  const isStepLeaf = isLeaf && !isAssert && depth > 0;
  const rowIndent = depth * 20 + 8 + (isAssert && nestedUnderStep ? nestedOffset : 0);
  const railLeft = depth * 20 + (showCheckbox ? 42 : 43);

  const durationLabel = formatStepDuration(
    node.durationMs,
    meta.derivedStatus === 'running' ? node.startedAt : undefined,
    nowMs
  );

  const countLabel = hasChildren
    ? showCheckbox
      ? `${meta.enabledLeafCount}/${meta.leafCount}`
      : isCollapsed
        ? `${meta.passedLeafCount}/${meta.enabledLeafCount || meta.leafCount} · ${visibleChildren.length} 项`
        : `${meta.passedLeafCount}/${meta.enabledLeafCount || meta.leafCount}`
    : '';

  const hasDetailInfo = Boolean(
    node.error || node.screenshotPath || node.reportPath || node.description || node.logSnippet
  );
  const diffKind = nodeDiffById?.get(node.id);

  return (
    <div className="tv-outline-group">
      <div
        data-tree-node-id={node.id}
        className={[
          'tv-outline-row',
          depth === 0 ? 'is-root' : '',
          hasChildren ? 'is-branch' : '',
          depth === 1 ? 'is-entry-level' : '',
          node.kind === 'case' ? 'is-case-level' : '',
          isStepLeaf ? 'is-step' : '',
          selectedId === node.id ? 'is-selected' : '',
          isEditingSelf ? 'is-editing' : '',
          diffKind ? `is-diff-${diffKind}` : '',
          isAssert ? 'is-assert' : '',
          isAssert && nestedUnderStep ? 'is-nested-assert' : '',
          isFirstNestedAssert ? 'is-first-nested' : '',
          isLastNestedAssert ? 'is-last-nested' : '',
          isStepGroupStart ? 'is-step-group-start' : '',
          isAssertBlockStart ? 'is-assert-block-start' : '',
          showCheckbox && meta.checkState === 'unchecked' ? 'is-disabled' : '',
          `tv-status-${meta.derivedStatus}`,
        ]
          .filter(Boolean)
          .join(' ')}
        style={
          {
            paddingLeft: `${rowIndent}px`,
            ...(isAssert && nestedUnderStep ? { '--tv-rail-left': `${railLeft}px` } : {}),
          } as React.CSSProperties
        }
        onClick={() => {
          if (isEditingSelf) return;
          if (canInlineEdit) {
            onStartInlineEdit(node);
          } else {
            onSelect(node.id);
          }
        }}
      >
        {hasChildren ? (
          <button
            type="button"
            className="tv-outline-toggle"
            title={isCollapsed ? '展开' : '收起'}
            onClick={(e) => {
              e.stopPropagation();
              onToggleCollapse(node.id);
            }}
          >
            <Icon name={isCollapsed ? 'chevron-right' : 'chevron-down'} />
          </button>
        ) : (
          <span className="tv-outline-toggle-spacer" aria-hidden="true" />
        )}

        {showCheckbox && (
          <button
            type="button"
            className={`tv-checkbox is-${meta.checkState}`}
            onClick={(e) => {
              e.stopPropagation();
              onToggleEnabled(node.id, meta.checkState !== 'checked');
            }}
          >
            {meta.checkState === 'checked' && <span className="tv-checkbox-mark">✓</span>}
            {meta.checkState === 'indeterminate' && <span className="tv-checkbox-mark">−</span>}
          </button>
        )}

        {node.kind === 'assert' ? (
          <span
            className={`tv-assert-icon tv-assert-${meta.derivedStatus}`}
            onClick={(e) => {
              e.stopPropagation();
              onSelect(node.id);
            }}
          >
            <Icon
              name="check"
              color={
                meta.derivedStatus === 'passed'
                  ? '#16A34A'
                  : meta.derivedStatus === 'failed' || meta.derivedStatus === 'blocked'
                    ? '#DC2626'
                    : meta.derivedStatus === 'running'
                      ? '#0071E3'
                      : '#A1A1AA'
              }
            />
          </span>
        ) : !hasChildren && meta.siblingStepIndex ? (
          <span
            className={`tv-step-num tv-step-num-${meta.derivedStatus}`}
            onClick={(e) => {
              e.stopPropagation();
              onSelect(node.id);
            }}
          >
            {meta.siblingStepIndex}
          </span>
        ) : (
          <span
            className={`tv-dot tv-dot-${meta.derivedStatus}`}
            onClick={(e) => {
              e.stopPropagation();
              onSelect(node.id);
            }}
          />
        )}

        {isEditingSelf ? (
          <input
            type="text"
            className="tv-inline-input"
            autoFocus
            value={inlineEditValue}
            disabled={mutating}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => onChangeInlineEdit(e.target.value)}
            onBlur={() => onCommitInlineEdit()}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                onCommitInlineEdit();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                onCancelInlineEdit();
              }
            }}
          />
        ) : (
          <span
            className={[
              'tv-outline-title',
              depth <= 1 ? 'is-heading' : '',
              node.kind === 'case' ? 'is-case' : '',
              canInlineEdit ? 'is-editable' : '',
            ]
              .filter(Boolean)
              .join(' ')}
          >
            {node.title}
          </span>
        )}

        {!isEditingSelf && (
          <div className="tv-outline-trailing">
            <span className="tv-outline-meta-group">
              {diffKind && (
                <span className={`tv-diff-tag is-${diffKind}`}>
                  {diffKind === 'added' ? '新增' : '已改'}
                </span>
              )}
              {meta.showRunnerBadge && meta.runner &&
                (meta.runnerUrl && onOpenExternal ? (
                  <button
                    type="button"
                    className={`tv-runner-tag is-link ${meta.derivedStatus === 'running' ? 'is-running' : ''}`}
                    title={`打开执行会话 · ${meta.runner}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenExternal(meta.runnerUrl!);
                    }}
                  >
                    {meta.derivedStatus === 'running' && (
                      <span className="tv-runner-dot" aria-hidden="true" />
                    )}
                    <span className="tv-runner-text">{meta.runner}</span>
                  </button>
                ) : (
                  <span
                    className={`tv-runner-tag ${meta.derivedStatus === 'running' ? 'is-running' : ''}`}
                    title={meta.runner}
                  >
                    {meta.derivedStatus === 'running' && (
                      <span className="tv-runner-dot" aria-hidden="true" />
                    )}
                    <span className="tv-runner-text">{meta.runner}</span>
                  </span>
                ))}
              {countLabel && <span className="tv-outline-time">{countLabel}</span>}
              {durationLabel && <span className="tv-outline-time">{durationLabel}</span>}
            </span>

            <div className="tv-outline-hover-actions" onClick={(e) => e.stopPropagation()}>
              {canFollowUpNode && depth > 0 && onFocusFollowUpForNode && (
                <button
                  type="button"
                  className="tv-hover-icon-btn is-accent"
                  title="对话修改此分支"
                  onClick={() => onFocusFollowUpForNode(node.id)}
                >
                  <Icon name="sparkles" />
                </button>
              )}
              {canAddChild && (
                <button
                  type="button"
                  className="tv-hover-icon-btn"
                  title={
                    addKindDefault === 'entry'
                      ? '添加入口'
                      : addKindDefault === 'case'
                        ? '添加场景'
                        : '添加步骤或断言'
                  }
                  onClick={() => onStartInlineAdd(node.id, addKindDefault!)}
                >
                  <Icon name="add" />
                </button>
              )}
              {canInsertAfter && (
                <button
                  type="button"
                  className="tv-hover-icon-btn"
                  title={isAssert ? '在下方插入断言或步骤' : '在此步之后插入断言'}
                  onClick={() => onStartInlineAdd(meta.parentId!, 'assert', node.id)}
                >
                  <Icon name="add" />
                </button>
              )}
              {canInlineEdit && depth > 0 && siblingCount > 1 && (
                <>
                  <button
                    type="button"
                    className="tv-hover-icon-btn"
                    title="上移"
                    disabled={mutating || siblingIndex === 0}
                    onClick={() => onMoveNode(node.id, 'up')}
                  >
                    <Icon name="chevron-up" />
                  </button>
                  <button
                    type="button"
                    className="tv-hover-icon-btn"
                    title="下移"
                    disabled={mutating || siblingIndex >= siblingCount - 1}
                    onClick={() => onMoveNode(node.id, 'down')}
                  >
                    <Icon name="chevron-down" />
                  </button>
                </>
              )}
              {(canInlineEdit || hasDetailInfo) && (
                <button
                  type="button"
                  className="tv-hover-icon-btn"
                  title="查看/编辑详情"
                  onClick={() => onSelect(node.id)}
                >
                  <Icon name={canInlineEdit ? 'edit' : 'document'} />
                </button>
              )}
              {canInlineEdit && depth > 0 && (
                <button
                  type="button"
                  className="tv-hover-icon-btn is-danger"
                  title="删除"
                  disabled={mutating}
                  onClick={() => onDeleteNode(node.id)}
                >
                  <Icon name="trash" />
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {(isAddingUnderSelf || isAddingAfterSelf) && (
        <div
          className="tv-outline-add-row"
          style={{
            paddingLeft: `${
              isAddingAfterSelf
                ? depth * 20 + 36 + (inlineAddKind === 'assert' ? nestedOffset : 0)
                : (depth + 1) * 20 + 36
            }px`,
          }}
          onClick={(e) => e.stopPropagation()}
        >
          {(isCaseLevel || isAddingAfterSelf) && (
            <div className="tv-inline-kind-toggle">
              <button
                type="button"
                className={inlineAddKind === 'step' ? 'is-active' : ''}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onChangeInlineAddKind('step')}
              >
                步骤
              </button>
              <button
                type="button"
                className={inlineAddKind === 'assert' ? 'is-active' : ''}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onChangeInlineAddKind('assert')}
              >
                断言
              </button>
            </div>
          )}
          <input
            type="text"
            className="tv-inline-input"
            autoFocus
            value={inlineAddValue}
            disabled={mutating}
            placeholder={
              inlineAddKind === 'entry'
                ? '输入入口路径，回车添加…'
                : inlineAddKind === 'case'
                  ? '输入场景名称，回车添加…'
                  : inlineAddKind === 'assert'
                    ? '输入预期视觉断言，回车添加…'
                    : '输入操作步骤，回车添加…'
            }
            onChange={(e) => onChangeInlineAddValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                onCommitInlineAdd();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                onCancelInlineAdd();
              }
            }}
          />
          <button
            type="button"
            className="tv-pill-btn is-primary"
            disabled={mutating || !inlineAddValue.trim()}
            onClick={() => onCommitInlineAdd()}
          >
            添加
          </button>
          <button
            type="button"
            className="tv-pill-btn"
            disabled={mutating}
            onClick={() => onCancelInlineAdd()}
          >
            取消
          </button>
        </div>
      )}

      {!isCollapsed &&
        (() => {
          const childLayouts = computeOutlineChildLayout(visibleChildren);
          return visibleChildren.map((child, idx) => {
            const layout = childLayouts[idx];
            return (
              <OutlineBranch
                key={child.id}
                node={child}
                metaById={metaById}
                selectedId={selectedId}
                collapsedIds={collapsedIds}
                depth={depth + 1}
                nowMs={nowMs}
                onlyEnabled={onlyEnabled}
                showCheckbox={showCheckbox}
                canInlineEdit={canInlineEdit}
                canFollowUpNode={canFollowUpNode}
                nodeDiffById={nodeDiffById}
                inlineEditId={inlineEditId}
                inlineEditValue={inlineEditValue}
                inlineAddParentId={inlineAddParentId}
                inlineAddAfterId={inlineAddAfterId}
                inlineAddKind={inlineAddKind}
                inlineAddValue={inlineAddValue}
                mutating={mutating}
                siblingIndex={idx}
                siblingCount={visibleChildren.length}
                nestedUnderStep={layout.nestedUnderStep}
                isFirstNestedAssert={layout.isFirstNestedAssert}
                isLastNestedAssert={layout.isLastNestedAssert}
                isStepGroupStart={layout.isStepGroupStart}
                isAssertBlockStart={layout.isAssertBlockStart}
                onSelect={onSelect}
                onToggleCollapse={onToggleCollapse}
                onToggleEnabled={onToggleEnabled}
                onStartInlineEdit={onStartInlineEdit}
                onChangeInlineEdit={onChangeInlineEdit}
                onCommitInlineEdit={onCommitInlineEdit}
                onCancelInlineEdit={onCancelInlineEdit}
                onStartInlineAdd={onStartInlineAdd}
                onChangeInlineAddKind={onChangeInlineAddKind}
                onChangeInlineAddValue={onChangeInlineAddValue}
                onCommitInlineAdd={onCommitInlineAdd}
                onCancelInlineAdd={onCancelInlineAdd}
                onDeleteNode={onDeleteNode}
                onMoveNode={onMoveNode}
                onFocusFollowUpForNode={onFocusFollowUpForNode}
                onOpenExternal={onOpenExternal}
              />
            );
          });
        })()}
    </div>
  );
};

const TreeViewModalInner: React.FC<TreeViewModalProps> = ({
  workflowId,
  nodeId,
  runId,
  nodeTitle,
  selectable = false,
  editable = false,
  isNodeRunning = false,
  activeTreeFilePath,
  followUp,
  canFollowUp = false,
  liveStatusText,
  liveUpdate,
  onFollowUp,
  onStop,
  onOpenExternal,
  onClose,
}) => {
  const { fitView, setCenter, getNode } = useReactFlow();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filePath, setFilePath] = useState('');
  const [tree, setTree] = useState<TreeViewDocument | null>(null);
  const [stats, setStats] = useState<TreeViewStats | null>(null);
  const [viewMode, setViewMode] = useState<'outline' | 'mindmap'>('outline');
  const [isSelecting, setIsSelecting] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const [zoomedImg, setZoomedImg] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Right detail edit state
  const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [addingKind, setAddingKind] = useState<string | null>(null);
  const [newChildTitle, setNewChildTitle] = useState('');

  // Outline inline edit & inline add state
  const [inlineEditId, setInlineEditId] = useState<string | null>(null);
  const [inlineEditOrig, setInlineEditOrig] = useState('');
  const [inlineEditValue, setInlineEditValue] = useState('');
  const [inlineAddParentId, setInlineAddParentId] = useState<string | null>(null);
  const [inlineAddAfterId, setInlineAddAfterId] = useState<string | null>(null);
  const [inlineAddKind, setInlineAddKind] = useState<string>('step');
  const [inlineAddValue, setInlineAddValue] = useState('');

  const [mutating, setMutating] = useState(false);
  const [syncSupported, setSyncSupported] = useState(false);
  const [syncLabel, setSyncLabel] = useState('同步文档');
  const [hasUnsyncedChanges, setHasUnsyncedChanges] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncNotice, setSyncNotice] = useState<'synced' | null>(null);

  // Follow-up command bar, node scope, diff & undo state
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<ImageAttachment[]>([]);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  const [sendingFollowUp, setSendingFollowUp] = useState(false);
  const [followUpPending, setFollowUpPending] = useState(false);
  const [scopeDismissedForId, setScopeDismissedForId] = useState<string | null>(null);
  const [undoSnapshot, setUndoSnapshot] = useState<TreeViewDocument | null>(null);
  const [undoWasClean, setUndoWasClean] = useState(false);
  const [lastDiff, setLastDiff] = useState<TreeViewDiff | null>(null);
  const [undoing, setUndoing] = useState(false);

  const composerInputRef = useRef<HTMLTextAreaElement>(null);
  const composerFileInputRef = useRef<HTMLInputElement>(null);
  const composerDragDepthRef = useRef(0);
  const mountedRef = useRef(true);
  const pendingBeforeTreeRef = useRef<TreeViewDocument | null>(null);
  const pendingWasCleanRef = useRef(false);
  const prevIsNodeRunningRef = useRef(isNodeRunning);
  const syncNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasInitializedCollapseRef = useRef(false);
  const hasFittedRef = useRef(false);
  const lastTrackedRunningIdRef = useRef<string | null>(null);

  const isRunning =
    isNodeRunning || Boolean(stats && stats.running > 0) || tree?.root.status === 'running';
  const effectiveSelecting = Boolean(selectable && isSelecting && !isRunning);
  const onlyEnabled = Boolean(
    selectable && !effectiveSelecting && stats && stats.enabledLeaves > 0
  );
  const showCheckboxes = effectiveSelecting;
  const canInlineEdit = Boolean(editable && !isRunning && !effectiveSelecting);
  const showFollowUpBar = Boolean(followUp && canFollowUp && onFollowUp && !effectiveSelecting);
  const isFollowUpBusy = sendingFollowUp || followUpPending || isNodeRunning;

  const markLocalDirty = useCallback((clearDiff = true) => {
    setHasUnsyncedChanges(true);
    setSyncNotice(null);
    if (clearDiff) {
      setLastDiff(null);
      setUndoSnapshot(null);
    }
  }, []);

  const applyFollowUpTreeDiff = useCallback(
    (nextTree: TreeViewDocument | null) => {
      const before = pendingBeforeTreeRef.current;
      if (!before || !nextTree) return;
      const diff = computeTreeViewDiff(before, nextTree);
      if (diff.hasChanges) {
        setUndoSnapshot(before);
        setUndoWasClean(pendingWasCleanRef.current);
        setLastDiff(diff);
        markLocalDirty(false);
        if (diff.ancestorOfDiffIds.size > 0) {
          setCollapsedIds((prev) => {
            if (prev.size === 0) return prev;
            const next = new Set(prev);
            for (const ancId of diff.ancestorOfDiffIds) {
              next.delete(ancId);
            }
            return next;
          });
        }
        pendingBeforeTreeRef.current = null;
      }
    },
    [markLocalDirty]
  );

  const loadTree = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getNodeTree(workflowId, nodeId, runId);
      setFilePath(res.filePath || '');
      setTree(res.tree);
      setStats(res.stats);
      applyFollowUpTreeDiff(res.tree);
      setSyncSupported(Boolean(res.syncSupported));
      if (res.syncLabel && res.syncLabel.trim()) {
        setSyncLabel(res.syncLabel.trim());
      }
      if (selectable && !isNodeRunning && res.stats && res.stats.enabledLeaves === 0) {
        setIsSelecting(true);
      }
      if (res.tree && !hasInitializedCollapseRef.current) {
        hasInitializedCollapseRef.current = true;
        // For large full test suites (> 20 leaves), default-collapse cases (keeping active/failed expanded)
        const visibleLeafCount =
          selectable && res.stats && res.stats.enabledLeaves > 0
            ? res.stats.enabledLeaves
            : res.stats?.totalLeaves || 0;
        if (visibleLeafCount > 20) {
          setCollapsedIds(collectDefaultCollapsedCaseIds(res.tree.root));
        }
      }
      if (!res.exists || !res.tree) {
        setError('导图文件尚未生成或内容无效');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [workflowId, nodeId, runId, selectable, isNodeRunning, applyFollowUpTreeDiff]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    void loadTree();
  }, [loadTree]);

  useEffect(() => {
    if (activeTreeFilePath && filePath && activeTreeFilePath !== filePath) {
      void loadTree();
    }
  }, [activeTreeFilePath, filePath, loadTree]);

  useEffect(() => {
    if (isRunning && isSelecting) {
      setIsSelecting(false);
    }
  }, [isRunning, isSelecting]);

  useEffect(() => {
    if (!liveUpdate || !filePath) return;
    if (liveUpdate.filePath === filePath) {
      setTree(liveUpdate.tree);
      setStats(liveUpdate.stats);
      setError(null);
      applyFollowUpTreeDiff(liveUpdate.tree);
    }
  }, [liveUpdate, filePath, applyFollowUpTreeDiff]);

  useEffect(() => {
    const wasRunning = prevIsNodeRunningRef.current;
    prevIsNodeRunningRef.current = isNodeRunning;
    if (wasRunning && !isNodeRunning) {
      setFollowUpPending(false);
      void loadTree().finally(() => {
        pendingBeforeTreeRef.current = null;
      });
    }
  }, [isNodeRunning, loadTree]);

  useEffect(() => {
    const el = composerInputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 108)}px`;
  }, [draft]);

  useEffect(() => {
    if (!isRunning) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [isRunning]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k' && showFollowUpBar) {
        e.preventDefault();
        composerInputRef.current?.focus();
        return;
      }
      if (e.key === 'Escape') {
        if (zoomedImg) {
          setZoomedImg(null);
        } else if (document.activeElement === composerInputRef.current) {
          composerInputRef.current?.blur();
        } else if (inlineEditId) {
          setInlineEditId(null);
        } else if (inlineAddParentId) {
          setInlineAddParentId(null);
          setInlineAddAfterId(null);
          setInlineAddValue('');
        } else if (editingNodeId) {
          setEditingNodeId(null);
        } else if (addingKind) {
          setAddingKind(null);
          setNewChildTitle('');
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    onClose,
    zoomedImg,
    inlineEditId,
    inlineAddParentId,
    editingNodeId,
    addingKind,
    showFollowUpBar,
  ]);

  const handleToggleEnabled = useCallback(
    async (targetId: string, nextEnabled: boolean) => {
      try {
        const res = await api.updateNodeTreeSelection(
          workflowId,
          nodeId,
          { nodeId: targetId, enabled: nextEnabled, cascade: true },
          runId
        );
        setTree(res.tree);
        setStats(res.stats);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [workflowId, nodeId, runId]
  );

  const handleToggleCollapse = useCallback((targetId: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(targetId)) {
        next.delete(targetId);
      } else {
        next.add(targetId);
      }
      return next;
    });
  }, []);

  const handleToggleCollapseAll = useCallback(() => {
    if (!tree) return;
    setCollapsedIds((prev) => {
      if (prev.size > 0) {
        return new Set();
      }
      return collectCollapsibleCaseIds(tree.root);
    });
  }, [tree]);

  const handleSelectNode = useCallback((nextId: string | null) => {
    setSelectedId(nextId);
    setScopeDismissedForId(null);
  }, []);

  const handleFocusFollowUpForNode = useCallback((targetId: string) => {
    setSelectedId(targetId);
    setScopeDismissedForId(null);
    window.requestAnimationFrame(() => {
      composerInputRef.current?.focus();
    });
  }, []);

  const graph = useMemo(() => {
    if (!tree) return null;
    return buildTreeViewGraph(tree, {
      selectedId,
      collapsedIds,
      onlyEnabled,
      showCheckboxes,
      nodeDiffById: lastDiff?.nodeDiffById,
      onSelect: handleSelectNode,
      onToggleEnabled: handleToggleEnabled,
      onToggleCollapse: handleToggleCollapse,
    });
  }, [
    tree,
    selectedId,
    collapsedIds,
    onlyEnabled,
    showCheckboxes,
    lastDiff,
    handleSelectNode,
    handleToggleEnabled,
    handleToggleCollapse,
  ]);

  const activeRunners = useMemo(
    () => (graph ? collectActiveRunners(graph.metaById, onlyEnabled) : []),
    [graph, onlyEnabled]
  );

  const handleFocusNode = useCallback(
    (targetId: string) => {
      if (!graph) return;
      setCollapsedIds((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set(prev);
        let cur: string | null = targetId;
        while (cur) {
          next.delete(cur);
          cur = graph.metaById.get(cur)?.parentId ?? null;
        }
        return next;
      });
      setSelectedId(targetId);
      if (viewMode === 'mindmap') {
        const target = getNode(targetId);
        if (target) {
          void setCenter(target.position.x + 80, target.position.y + 20, {
            zoom: 0.95,
            duration: 280,
          });
        }
      } else {
        window.requestAnimationFrame(() => {
          const rows = document.querySelectorAll<HTMLElement>('.tv-outline-row[data-tree-node-id]');
          for (const row of rows) {
            if (row.dataset.treeNodeId === targetId) {
              row.scrollIntoView({ behavior: 'smooth', block: 'center' });
              break;
            }
          }
        });
      }
    },
    [graph, viewMode, getNode, setCenter]
  );

  useEffect(() => {
    if (!graph || viewMode !== 'mindmap') return;
    const timer = setTimeout(() => {
      if (!effectiveSelecting && graph.focusNodeId) {
        const target = getNode(graph.focusNodeId);
        if (target) {
          void setCenter(target.position.x + 80, target.position.y + 20, {
            zoom: 0.92,
            duration: 240,
          });
          if (!hasFittedRef.current) {
            setSelectedId(graph.focusNodeId);
          }
          hasFittedRef.current = true;
          return;
        }
      }
      hasFittedRef.current = true;
      void fitView({ padding: 0.16, duration: 220 });
    }, 45);
    return () => clearTimeout(timer);
  }, [effectiveSelecting, viewMode, Boolean(graph), fitView, getNode, setCenter]);

  useEffect(() => {
    if (!isRunning || effectiveSelecting || !graph?.focusNodeId || viewMode !== 'mindmap') {
      return;
    }
    if (lastTrackedRunningIdRef.current === graph.focusNodeId) return;
    lastTrackedRunningIdRef.current = graph.focusNodeId;
    const target = getNode(graph.focusNodeId);
    if (target) {
      void setCenter(target.position.x + 80, target.position.y + 20, {
        zoom: 0.95,
        duration: 280,
      });
    }
  }, [isRunning, effectiveSelecting, graph?.focusNodeId, viewMode, getNode, setCenter]);

  const handleFocusActive = useCallback(() => {
    if (!graph?.focusNodeId) {
      if (viewMode === 'mindmap') {
        void fitView({ padding: 0.16, duration: 240 });
      }
      return;
    }
    handleFocusNode(graph.focusNodeId);
  }, [graph, viewMode, fitView, handleFocusNode]);

  useEffect(() => {
    return () => {
      if (syncNoticeTimerRef.current) {
        clearTimeout(syncNoticeTimerRef.current);
      }
    };
  }, []);

  const handleSyncTree = useCallback(async () => {
    if (!syncSupported || syncing || mutating || isFollowUpBusy) return;
    setSyncing(true);
    setError(null);
    setSyncNotice(null);
    try {
      const res = await api.syncNodeTree(workflowId, nodeId, runId);
      if (res.tree) setTree(res.tree);
      if (res.stats) setStats(res.stats);
      setHasUnsyncedChanges(false);
      setLastDiff(null);
      setUndoSnapshot(null);
      setSyncNotice('synced');
      if (syncNoticeTimerRef.current) {
        clearTimeout(syncNoticeTimerRef.current);
      }
      syncNoticeTimerRef.current = setTimeout(() => {
        setSyncNotice(null);
      }, 3000);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncing(false);
    }
  }, [syncSupported, syncing, mutating, isFollowUpBusy, workflowId, nodeId, runId]);

  // Inline edit handlers for Outline rows
  const handleStartInlineEdit = useCallback((node: TreeViewNode) => {
    setInlineAddParentId(null);
    setInlineEditId(node.id);
    setInlineEditOrig(node.title || '');
    setInlineEditValue(node.title || '');
  }, []);

  const handleCommitInlineEdit = useCallback(async () => {
    if (!inlineEditId || mutating) {
      setInlineEditId(null);
      return;
    }
    const trimmed = inlineEditValue.trim();
    const targetId = inlineEditId;
    setInlineEditId(null);
    if (!trimmed || trimmed === inlineEditOrig.trim()) {
      return;
    }
    setMutating(true);
    setError(null);
    try {
      const res = await api.mutateNodeTreeNode(
        workflowId,
        nodeId,
        { action: 'update', nodeId: targetId, title: trimmed },
        runId
      );
      setTree(res.tree);
      setStats(res.stats);
      markLocalDirty();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setMutating(false);
    }
  }, [
    inlineEditId,
    inlineEditValue,
    inlineEditOrig,
    mutating,
    workflowId,
    nodeId,
    runId,
    markLocalDirty,
  ]);

  const handleStartInlineAdd = useCallback((parentId: string, kind: string, afterId?: string) => {
    setInlineEditId(null);
    setCollapsedIds((prev) => {
      if (!prev.has(parentId)) return prev;
      const next = new Set(prev);
      next.delete(parentId);
      return next;
    });
    setInlineAddParentId(parentId);
    setInlineAddAfterId(afterId || null);
    setInlineAddKind(kind);
    setInlineAddValue('');
  }, []);

  const handleCancelInlineAdd = useCallback(() => {
    setInlineAddParentId(null);
    setInlineAddAfterId(null);
    setInlineAddValue('');
  }, []);

  const handleMoveNode = useCallback(
    async (targetId: string, direction: 'up' | 'down') => {
      if (mutating) return;
      setMutating(true);
      setError(null);
      try {
        const res = await api.mutateNodeTreeNode(
          workflowId,
          nodeId,
          { action: 'move', nodeId: targetId, direction },
          runId
        );
        setTree(res.tree);
        setStats(res.stats);
        markLocalDirty();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setMutating(false);
      }
    },
    [mutating, workflowId, nodeId, runId, markLocalDirty]
  );

  const handleCommitInlineAdd = useCallback(async () => {
    if (!inlineAddParentId || !inlineAddValue.trim() || mutating) return;
    setMutating(true);
    setError(null);
    try {
      const res = await api.mutateNodeTreeNode(
        workflowId,
        nodeId,
        {
          action: 'addChild',
          parentId: inlineAddParentId,
          title: inlineAddValue.trim(),
          kind: inlineAddKind,
          ...(inlineAddAfterId ? { afterId: inlineAddAfterId } : {}),
        },
        runId
      );
      setTree(res.tree);
      setStats(res.stats);
      setInlineAddValue('');
      if (inlineAddAfterId && res.affectedNodeId) {
        // Keep inserting after the newly added item for fast consecutive entry
        setInlineAddAfterId(res.affectedNodeId);
      } else {
        setInlineAddParentId(null);
        setInlineAddAfterId(null);
      }
      markLocalDirty();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setMutating(false);
    }
  }, [
    inlineAddParentId,
    inlineAddAfterId,
    inlineAddKind,
    inlineAddValue,
    mutating,
    workflowId,
    nodeId,
    runId,
    markLocalDirty,
  ]);

  const handleDeleteNodeById = useCallback(
    async (targetId: string) => {
      if (mutating) return;
      setMutating(true);
      setError(null);
      try {
        const res = await api.mutateNodeTreeNode(
          workflowId,
          nodeId,
          { action: 'delete', nodeId: targetId },
          runId
        );
        setTree(res.tree);
        setStats(res.stats);
        markLocalDirty();
        if (selectedId === targetId) {
          setSelectedId(null);
        }
        if (inlineEditId === targetId) {
          setInlineEditId(null);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setMutating(false);
      }
    },
    [mutating, workflowId, nodeId, runId, selectedId, inlineEditId, markLocalDirty]
  );

  const selectedMeta = selectedId && graph ? graph.metaById.get(selectedId) || null : null;
  const selectedScreenshotUrl = selectedMeta?.node.screenshotPath
    ? api.getTreeAssetUrl(workflowId, nodeId, selectedMeta.node.screenshotPath, runId)
    : '';
  const selectedReportUrl = selectedMeta?.node.reportPath
    ? api.getTreeReportUrl(workflowId, nodeId, selectedMeta.node.reportPath, runId)
    : '';
  const selectedDuration = selectedMeta
    ? formatStepDuration(
        selectedMeta.node.durationMs,
        selectedMeta.derivedStatus === 'running' ? selectedMeta.node.startedAt : undefined,
        nowMs
      )
    : '';

  const allChecked = Boolean(
    tree && stats && stats.enabledLeaves === stats.totalLeaves && stats.totalLeaves > 0
  );
  const canEditSelected = Boolean(editable && !isRunning && selectedMeta);

  useEffect(() => {
    setEditingNodeId(null);
    setAddingKind(null);
    setNewChildTitle('');
  }, [selectedId]);

  const handleStartEditSelected = useCallback(() => {
    if (!selectedMeta) return;
    setEditingNodeId(selectedMeta.node.id);
    setEditTitle(selectedMeta.node.title || '');
    setEditDescription(selectedMeta.node.description || '');
    setAddingKind(null);
  }, [selectedMeta]);

  const handleSaveEditSelected = useCallback(async () => {
    if (!selectedMeta || !editTitle.trim() || mutating) return;
    setMutating(true);
    setError(null);
    try {
      const res = await api.mutateNodeTreeNode(
        workflowId,
        nodeId,
        {
          action: 'update',
          nodeId: selectedMeta.node.id,
          title: editTitle.trim(),
          description: editDescription.trim(),
        },
        runId
      );
      setTree(res.tree);
      setStats(res.stats);
      setEditingNodeId(null);
      markLocalDirty();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setMutating(false);
    }
  }, [
    selectedMeta,
    editTitle,
    editDescription,
    mutating,
    workflowId,
    nodeId,
    runId,
    markLocalDirty,
  ]);

  const handleAddChild = useCallback(async () => {
    if (!selectedMeta || !addingKind || !newChildTitle.trim() || mutating) return;
    setMutating(true);
    setError(null);
    try {
      const res = await api.mutateNodeTreeNode(
        workflowId,
        nodeId,
        {
          action: 'addChild',
          parentId: selectedMeta.node.id,
          title: newChildTitle.trim(),
          kind: addingKind,
        },
        runId
      );
      setTree(res.tree);
      setStats(res.stats);
      setAddingKind(null);
      setNewChildTitle('');
      markLocalDirty();
      if (res.affectedNodeId) {
        setSelectedId(res.affectedNodeId);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setMutating(false);
    }
  }, [selectedMeta, addingKind, newChildTitle, mutating, workflowId, nodeId, runId, markLocalDirty]);

  const hasCollapsed = collapsedIds.size > 0;
  const scopedMeta =
    selectedMeta &&
    selectedMeta.depth > 0 &&
    scopeDismissedForId !== selectedMeta.node.id
      ? selectedMeta
      : null;

  const handleUploadComposerFiles = useCallback(
    async (rawFiles: File[]) => {
      if (isFollowUpBusy || rawFiles.length === 0) return;
      const validFiles = rawFiles.filter(isSupportedImageFile);
      if (validFiles.length === 0) {
        setError('仅支持 PNG、JPG、GIF、WebP、BMP、AVIF 图片');
        return;
      }
      setError(null);
      setUploadingCount((c) => c + validFiles.length);
      try {
        const results = await Promise.allSettled(
          validFiles.map((file) => api.uploadImage(file))
        );
        if (!mountedRef.current) return;
        const uploaded: ImageAttachment[] = [];
        let firstErr: string | null = null;
        for (const res of results) {
          if (res.status === 'fulfilled') {
            const item = res.value.upload;
            uploaded.push({
              id: item.id,
              name: item.name,
              path: item.path,
              url: item.url,
            });
          } else if (!firstErr) {
            firstErr =
              res.reason instanceof Error ? res.reason.message : String(res.reason);
          }
        }
        if (uploaded.length > 0) {
          setAttachments((prev) => [...prev, ...uploaded]);
        }
        if (firstErr) setError(firstErr);
      } finally {
        if (mountedRef.current) {
          setUploadingCount((c) => Math.max(0, c - validFiles.length));
        }
      }
    },
    [isFollowUpBusy]
  );

  const handleComposerPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = extractImageFilesFromDataTransfer(e.clipboardData);
    if (files.length === 0) return;
    e.preventDefault();
    void handleUploadComposerFiles(files);
  };

  const handleComposerDragEnter = (e: React.DragEvent<HTMLFormElement>) => {
    if (isFollowUpBusy) return;
    if (!Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
    composerDragDepthRef.current += 1;
    setDragOver(true);
  };

  const handleComposerDragOver = (e: React.DragEvent<HTMLFormElement>) => {
    if (isFollowUpBusy) return;
    if (!Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };

  const handleComposerDragLeave = (e: React.DragEvent<HTMLFormElement>) => {
    if (isFollowUpBusy) return;
    if (!Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
    composerDragDepthRef.current = Math.max(0, composerDragDepthRef.current - 1);
    if (composerDragDepthRef.current === 0) {
      setDragOver(false);
    }
  };

  const handleComposerDrop = (e: React.DragEvent<HTMLFormElement>) => {
    if (isFollowUpBusy) return;
    composerDragDepthRef.current = 0;
    setDragOver(false);
    const files = extractImageFilesFromDataTransfer(e.dataTransfer);
    if (files.length === 0) {
      if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        e.preventDefault();
        setError('仅支持 PNG、JPG、GIF、WebP、BMP、AVIF 图片');
      }
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    void handleUploadComposerFiles(files);
  };

  const handleComposerFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    if (files.length > 0) {
      void handleUploadComposerFiles(files);
    }
  };

  const canSendFollowUp =
    Boolean(draft.trim() || attachments.length > 0) &&
    !isFollowUpBusy &&
    !mutating &&
    !undoing &&
    uploadingCount === 0;

  const handleSubmitFollowUp = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!onFollowUp || !canSendFollowUp) return;
    const payload = composeTextWithImages(draft.trim(), attachments);
    if (!payload) return;

    const targetTreeNode: TreeFollowUpTarget | undefined =
      scopedMeta && graph
        ? {
            nodeId: scopedMeta.node.id,
            nodeTitle: scopedMeta.node.title,
            nodePath: buildTreeNodePath(scopedMeta.node.id, graph.metaById),
          }
        : undefined;

    if (tree) {
      pendingBeforeTreeRef.current = JSON.parse(JSON.stringify(tree)) as TreeViewDocument;
      pendingWasCleanRef.current = !hasUnsyncedChanges;
    }
    setSendingFollowUp(true);
    setFollowUpPending(true);
    setLastDiff(null);
    setUndoSnapshot(null);
    setError(null);
    try {
      await onFollowUp(payload, targetTreeNode);
      setDraft('');
      setAttachments([]);
    } catch (err) {
      pendingBeforeTreeRef.current = null;
      setFollowUpPending(false);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSendingFollowUp(false);
    }
  };

  const handleUndoFollowUp = useCallback(async () => {
    if (!undoSnapshot || undoing || isFollowUpBusy || mutating) return;
    setUndoing(true);
    setError(null);
    try {
      const res = await api.restoreNodeTree(workflowId, nodeId, undoSnapshot, runId);
      setTree(res.tree);
      setStats(res.stats);
      setHasUnsyncedChanges(!undoWasClean);
      setUndoSnapshot(null);
      setLastDiff(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setUndoing(false);
    }
  }, [undoSnapshot, undoing, isFollowUpBusy, mutating, workflowId, nodeId, runId, undoWasClean]);

  const diffSummaryParts = useMemo(() => {
    if (!lastDiff || !lastDiff.hasChanges) return [];
    const parts: string[] = [];
    if (lastDiff.addedCount > 0) parts.push(`+${lastDiff.addedCount} 新增`);
    if (lastDiff.modifiedCount > 0) parts.push(`${lastDiff.modifiedCount} 修改`);
    if (lastDiff.removedCount > 0) parts.push(`-${lastDiff.removedCount} 删除`);
    return parts;
  }, [lastDiff]);

  return (
    <div className="modal-backdrop tv-backdrop" onClick={onClose}>
      <div className="tv-modal" onClick={(e) => e.stopPropagation()}>
        <header className="tv-header">
          <div className="tv-header-left">
            <h2 className="tv-title">{tree?.title || nodeTitle}</h2>
            {stats && (
              <div className="tv-stats">
                {effectiveSelecting ? (
                  <span className="tv-stat-item">
                    已选 <strong>{stats.enabledLeaves}</strong>/{stats.totalLeaves}
                  </span>
                ) : (
                  <>
                    <span className="tv-stat-item">
                      <strong>{stats.passed}</strong>/
                      {onlyEnabled ? stats.enabledLeaves : stats.totalLeaves} 通过
                    </span>
                    {(stats.running > 0 || activeRunners.length > 0) && (
                      <span className="tv-stat-item is-running">
                        {stats.running > 0 ? stats.running : activeRunners.length} 进行中
                      </span>
                    )}
                    {stats.failed + stats.blocked > 0 && (
                      <span className="tv-stat-item is-problem">
                        {stats.failed + stats.blocked} 卡点
                      </span>
                    )}
                  </>
                )}
              </div>
            )}
          </div>

          <div className="tv-header-actions">
            {tree && (
              <>
                {syncSupported && !isRunning && (
                  <button
                    type="button"
                    className={[
                      'tv-pill-btn',
                      'tv-sync-btn',
                      hasUnsyncedChanges ? 'is-dirty' : '',
                      syncNotice === 'synced' ? 'is-synced' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    disabled={syncing || mutating}
                    title={
                      hasUnsyncedChanges
                        ? '本地用例已修改，点击同步到远程文档'
                        : `将当前用例同步到远程文档（${syncLabel}）`
                    }
                    onClick={() => void handleSyncTree()}
                  >
                    {hasUnsyncedChanges && !syncing && (
                      <span className="tv-sync-dot" aria-hidden="true" />
                    )}
                    <span>
                      {syncing ? '同步中…' : syncNotice === 'synced' ? '已同步 ✓' : syncLabel}
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  className="tv-pill-btn"
                  onClick={handleToggleCollapseAll}
                >
                  {hasCollapsed ? '全部展开' : '收起到场景'}
                </button>
                {selectable && !isRunning && (
                  effectiveSelecting ? (
                    <>
                      <button
                        type="button"
                        className="tv-pill-btn"
                        onClick={() => handleToggleEnabled(tree.root.id, !allChecked)}
                      >
                        {allChecked ? '取消全选' : '全选'}
                      </button>
                      <button
                        type="button"
                        className="tv-pill-btn is-primary"
                        onClick={() => setIsSelecting(false)}
                      >
                        完成筛选
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="tv-pill-btn"
                      onClick={() => setIsSelecting(true)}
                    >
                      筛选用例
                    </button>
                  )
                )}
                {!effectiveSelecting && (graph?.focusNodeId || viewMode === 'mindmap') && (
                  <button type="button" className="tv-pill-btn" onClick={handleFocusActive}>
                    {graph?.focusNodeId ? (isRunning ? '定位当前' : '定位卡点') : '适应画布'}
                  </button>
                )}
                <div className="tv-segmented">
                  <button
                    type="button"
                    className={viewMode === 'outline' ? 'is-active' : ''}
                    onClick={() => setViewMode('outline')}
                  >
                    大纲
                  </button>
                  <button
                    type="button"
                    className={viewMode === 'mindmap' ? 'is-active' : ''}
                    onClick={() => setViewMode('mindmap')}
                  >
                    导图
                  </button>
                </div>
              </>
            )}
            {tree?.externalUrl && onOpenExternal && (
              <button
                type="button"
                className="icon-btn icon-btn-square"
                title="打开关联文档"
                onClick={() => onOpenExternal(tree.externalUrl!)}
              >
                <Icon name="external" />
              </button>
            )}
            <button
              type="button"
              className="icon-btn icon-btn-square"
              title="关闭"
              onClick={onClose}
            >
              <Icon name="close" />
            </button>
          </div>
        </header>

        <div className="tv-body">
          <div className="tv-main">
            {tree && !effectiveSelecting && activeRunners.length > 0 && (
              <div className="tv-runners-bar" aria-label="当前执行分配">
                {activeRunners.map((item) => (
                  <button
                    key={`${item.runner}-${item.nodeId}`}
                    type="button"
                    className={`tv-active-runner-chip ${selectedId === item.nodeId ? 'is-selected' : ''}`}
                    title={`${item.runner} · ${item.nodeTitle}`}
                    onClick={() => handleFocusNode(item.nodeId)}
                  >
                    <span className="tv-runner-dot" aria-hidden="true" />
                    <span className="tv-active-runner-name">{item.runner}</span>
                    <span className="tv-active-runner-sep" aria-hidden="true">·</span>
                    <span className="tv-active-runner-case">{item.nodeTitle}</span>
                  </button>
                ))}
              </div>
            )}
            <div className="tv-main-stage">
              {error && tree && (
                <div className="tv-error-banner" role="alert">
                  <span className="tv-error-banner-text">{error}</span>
                  <button
                    type="button"
                    className="tv-error-banner-close"
                    aria-label="关闭错误提示"
                    onClick={() => setError(null)}
                  >
                    <Icon name="close" />
                  </button>
                </div>
              )}
              {loading && !tree && <div className="tv-empty">正在加载…</div>}
              {!loading && error && !tree && (
                <div className="tv-empty">
                  <span>{error}</span>
                  <button
                    type="button"
                    className="tv-pill-btn"
                    onClick={() => void loadTree()}
                  >
                    重新加载
                  </button>
                </div>
              )}
              {tree && graph && viewMode === 'mindmap' && (
                <ReactFlow
                  nodes={graph.nodes}
                  edges={graph.edges}
                  nodeTypes={NODE_TYPES}
                  onNodeClick={(_e, rfNode) => handleSelectNode(rfNode.id)}
                  nodesDraggable={false}
                  nodesConnectable={false}
                  elementsSelectable={false}
                  minZoom={0.25}
                  maxZoom={1.6}
                  proOptions={{ hideAttribution: true }}
                />
              )}
              {tree && graph && viewMode === 'outline' && (
                <div className="tv-outline-scroll">
                  <OutlineBranch
                    node={tree.root}
                    metaById={graph.metaById}
                    selectedId={selectedId}
                    collapsedIds={collapsedIds}
                    depth={0}
                    nowMs={nowMs}
                    onlyEnabled={onlyEnabled}
                    showCheckbox={showCheckboxes}
                    canInlineEdit={canInlineEdit}
                    canFollowUpNode={showFollowUpBar && !isFollowUpBusy}
                    nodeDiffById={lastDiff?.nodeDiffById}
                    inlineEditId={inlineEditId}
                    inlineEditValue={inlineEditValue}
                    inlineAddParentId={inlineAddParentId}
                    inlineAddAfterId={inlineAddAfterId}
                    inlineAddKind={inlineAddKind}
                    inlineAddValue={inlineAddValue}
                    mutating={mutating}
                    onSelect={handleSelectNode}
                    onToggleCollapse={handleToggleCollapse}
                    onToggleEnabled={handleToggleEnabled}
                    onStartInlineEdit={handleStartInlineEdit}
                    onChangeInlineEdit={setInlineEditValue}
                    onCommitInlineEdit={() => void handleCommitInlineEdit()}
                    onCancelInlineEdit={() => setInlineEditId(null)}
                    onStartInlineAdd={handleStartInlineAdd}
                    onChangeInlineAddKind={setInlineAddKind}
                    onChangeInlineAddValue={setInlineAddValue}
                    onCommitInlineAdd={() => void handleCommitInlineAdd()}
                    onCancelInlineAdd={handleCancelInlineAdd}
                    onDeleteNode={(id) => void handleDeleteNodeById(id)}
                    onMoveNode={(id, dir) => void handleMoveNode(id, dir)}
                    onFocusFollowUpForNode={handleFocusFollowUpForNode}
                    onOpenExternal={onOpenExternal}
                  />
                </div>
              )}
            </div>

            {showFollowUpBar && tree && (
              <div className="tv-composer-shell">
                {lastDiff?.hasChanges && undoSnapshot && !isFollowUpBusy && (
                  <div className="tv-diff-bar">
                    <span className="tv-diff-bar-summary">
                      <span className="tv-diff-bar-dot" aria-hidden="true" />
                      <span>已更新 · {diffSummaryParts.join(' · ')}</span>
                    </span>
                    <div className="tv-diff-bar-actions">
                      <button
                        type="button"
                        className="tv-diff-undo-btn"
                        disabled={undoing}
                        onClick={() => void handleUndoFollowUp()}
                      >
                        <Icon name="undo" />
                        <span>{undoing ? '撤销中…' : '撤销本次更新'}</span>
                      </button>
                      <button
                        type="button"
                        className="tv-diff-dismiss-btn"
                        title="收起变更提示"
                        aria-label="收起变更提示"
                        onClick={() => {
                          setLastDiff(null);
                          setUndoSnapshot(null);
                        }}
                      >
                        <Icon name="close" />
                      </button>
                    </div>
                  </div>
                )}

                {isFollowUpBusy ? (
                  <div className="tv-composer-running">
                    <span className="tv-composer-running-dot" aria-hidden="true" />
                    <span className="tv-composer-running-text" title={liveStatusText || '正在更新内容…'}>
                      {liveStatusText || '正在更新内容…'}
                    </span>
                    {onStop && (
                      <button
                        type="button"
                        className="tv-pill-btn tv-composer-stop-btn"
                        onClick={onStop}
                      >
                        <Icon name="stop" />
                        <span>停止</span>
                      </button>
                    )}
                  </div>
                ) : (
                  <form
                    className={`tv-composer ${dragOver ? 'is-drag-over' : ''}`}
                    onSubmit={(e) => void handleSubmitFollowUp(e)}
                    onDragEnter={handleComposerDragEnter}
                    onDragOver={handleComposerDragOver}
                    onDragLeave={handleComposerDragLeave}
                    onDrop={handleComposerDrop}
                  >
                    {(attachments.length > 0 || uploadingCount > 0) && (
                      <div className="attachment-strip attachment-strip--compact">
                        {attachments.map((img, idx) => (
                          <div key={`${img.id}-${idx}`} className="attachment-thumb">
                            <a
                              href={img.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="attachment-thumb-link"
                              title={img.name}
                            >
                              <img src={img.url} alt={img.name} className="attachment-thumb-img" />
                            </a>
                            <button
                              type="button"
                              className="attachment-remove-btn"
                              title="移除图片"
                              aria-label={`移除 ${img.name}`}
                              onClick={() =>
                                setAttachments((prev) => prev.filter((_, i) => i !== idx))
                              }
                            >
                              <Icon name="close" color="#FFFFFF" />
                            </button>
                          </div>
                        ))}
                        {Array.from({ length: uploadingCount }).map((_, idx) => (
                          <div
                            key={`uploading-${idx}`}
                            className="attachment-thumb attachment-thumb--loading"
                            aria-label="正在上传图片"
                          />
                        ))}
                      </div>
                    )}

                    <div className="tv-composer-row">
                      <input
                        ref={composerFileInputRef}
                        type="file"
                        accept={ACCEPTED_IMAGE_INPUT}
                        multiple
                        hidden
                        onChange={handleComposerFileInputChange}
                      />
                      <button
                        type="button"
                        className="tv-composer-icon-btn"
                        title="上传图片（支持粘贴或拖拽）"
                        aria-label="上传图片"
                        onClick={() => composerFileInputRef.current?.click()}
                      >
                        <Icon name="image" />
                      </button>

                      {scopedMeta && (
                        <span className="tv-scope-chip" title={scopedMeta.node.title}>
                          <Icon name="focus-target" color="#0071E3" />
                          <span className="tv-scope-chip-text">{scopedMeta.node.title}</span>
                          <button
                            type="button"
                            className="tv-scope-chip-clear"
                            title="切换为修改整棵树"
                            aria-label="取消局部限定"
                            onClick={() => setScopeDismissedForId(scopedMeta.node.id)}
                          >
                            <Icon name="close" color="#0071E3" />
                          </button>
                        </span>
                      )}

                      <textarea
                        ref={composerInputRef}
                        className="tv-composer-input"
                        rows={1}
                        value={draft}
                        placeholder={
                          scopedMeta
                            ? '描述对当前分支的修改…'
                            : followUp?.placeholder || '输入指令更新内容…'
                        }
                        onChange={(e) => setDraft(e.target.value)}
                        onPaste={handleComposerPaste}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing) return;
                          if (e.key === 'Enter' && !e.shiftKey) {
                            e.preventDefault();
                            void handleSubmitFollowUp();
                          }
                        }}
                      />

                      <button
                        type="submit"
                        className="tv-composer-send-btn"
                        title="发送（Enter）"
                        disabled={!canSendFollowUp}
                      >
                        <Icon name="send" color="#FFFFFF" />
                      </button>
                    </div>
                  </form>
                )}
              </div>
            )}
          </div>

          {selectedMeta && (
            <aside className="tv-detail">
              <div className="tv-detail-header">
                <div className="tv-detail-status-row">
                  <span className={`tv-dot tv-dot-${selectedMeta.derivedStatus}`} />
                  <span className="tv-detail-status-text">
                    {STATUS_LABEL[selectedMeta.derivedStatus] || selectedMeta.derivedStatus}
                  </span>
                  {selectedDuration && <span className="tv-detail-time">{selectedDuration}</span>}
                </div>
                <div className="tv-detail-header-actions">
                  {canEditSelected && editingNodeId !== selectedMeta.node.id && (
                    <button
                      type="button"
                      className="icon-btn icon-btn-square"
                      title="编辑内容与说明"
                      onClick={handleStartEditSelected}
                    >
                      <Icon name="edit" />
                    </button>
                  )}
                  {canEditSelected && selectedMeta.depth > 0 && (
                    <button
                      type="button"
                      className="icon-btn icon-btn-square"
                      title="删除节点"
                      disabled={mutating}
                      onClick={() => void handleDeleteNodeById(selectedMeta.node.id)}
                    >
                      <Icon name="trash" />
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-btn icon-btn-square"
                    title="关闭详情"
                    onClick={() => setSelectedId(null)}
                  >
                    <Icon name="close" />
                  </button>
                </div>
              </div>

              {editingNodeId === selectedMeta.node.id ? (
                <div className="tv-edit-form">
                  <textarea
                    className="tv-edit-input"
                    rows={3}
                    value={editTitle}
                    placeholder="节点内容"
                    onChange={(e) => setEditTitle(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                        e.preventDefault();
                        void handleSaveEditSelected();
                      }
                    }}
                  />
                  <textarea
                    className="tv-edit-input"
                    rows={2}
                    value={editDescription}
                    placeholder="前置条件或说明（可选）"
                    onChange={(e) => setEditDescription(e.target.value)}
                  />
                  <div className="tv-edit-actions">
                    <button
                      type="button"
                      className="tv-pill-btn"
                      onClick={() => setEditingNodeId(null)}
                      disabled={mutating}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="tv-pill-btn is-primary"
                      onClick={() => void handleSaveEditSelected()}
                      disabled={mutating || !editTitle.trim()}
                    >
                      保存
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <h3 className="tv-detail-title">{selectedMeta.node.title}</h3>

                  {selectedMeta.runner &&
                    selectedMeta.derivedStatus !== 'pending' &&
                    selectedMeta.derivedStatus !== 'skipped' && (
                      <div className="tv-detail-runner-row">
                        {selectedMeta.runnerUrl && onOpenExternal ? (
                          <button
                            type="button"
                            className={`tv-runner-tag is-link tv-detail-runner-pill ${
                              selectedMeta.derivedStatus === 'running' ? 'is-running' : ''
                            }`}
                            title={`打开执行会话 · ${selectedMeta.runner}`}
                            onClick={() => onOpenExternal(selectedMeta.runnerUrl!)}
                          >
                            {selectedMeta.derivedStatus === 'running' && (
                              <span className="tv-runner-dot" aria-hidden="true" />
                            )}
                            <span className="tv-runner-text">{selectedMeta.runner}</span>
                            <Icon
                              name="external"
                              color={
                                selectedMeta.derivedStatus === 'running' ? '#0071E3' : '#6A6A6A'
                              }
                            />
                          </button>
                        ) : (
                          <span
                            className={`tv-runner-tag tv-detail-runner-pill ${
                              selectedMeta.derivedStatus === 'running' ? 'is-running' : ''
                            }`}
                            title={selectedMeta.runner}
                          >
                            {selectedMeta.derivedStatus === 'running' && (
                              <span className="tv-runner-dot" aria-hidden="true" />
                            )}
                            <span className="tv-runner-text">{selectedMeta.runner}</span>
                          </span>
                        )}
                      </div>
                    )}

                  {selectedMeta.node.description && (
                    <p className="tv-detail-text">{selectedMeta.node.description}</p>
                  )}
                </>
              )}

              {canEditSelected && editingNodeId !== selectedMeta.node.id && (
                <div className="tv-detail-add-row">
                  {selectedMeta.depth === 0 && (
                    <button
                      type="button"
                      className="tv-pill-btn"
                      onClick={() => {
                        setAddingKind('entry');
                        setNewChildTitle('');
                      }}
                    >
                      + 添加入口
                    </button>
                  )}
                  {selectedMeta.node.kind === 'entry' && (
                    <button
                      type="button"
                      className="tv-pill-btn"
                      onClick={() => {
                        setAddingKind('case');
                        setNewChildTitle('');
                      }}
                    >
                      + 添加场景
                    </button>
                  )}
                  {(selectedMeta.node.kind === 'case' ||
                    (selectedMeta.depth >= 2 &&
                      Boolean(
                        selectedMeta.node.children && selectedMeta.node.children.length > 0
                      ))) && (
                    <>
                      <button
                        type="button"
                        className="tv-pill-btn"
                        onClick={() => {
                          setAddingKind('step');
                          setNewChildTitle('');
                        }}
                      >
                        + 添加步骤
                      </button>
                      <button
                        type="button"
                        className="tv-pill-btn"
                        onClick={() => {
                          setAddingKind('assert');
                          setNewChildTitle('');
                        }}
                      >
                        + 添加断言
                      </button>
                    </>
                  )}
                </div>
              )}

              {addingKind && (
                <div className="tv-edit-form">
                  <textarea
                    className="tv-edit-input"
                    rows={2}
                    autoFocus
                    value={newChildTitle}
                    placeholder={
                      addingKind === 'entry'
                        ? '输入入口路径…'
                        : addingKind === 'case'
                          ? '输入测试场景…'
                          : addingKind === 'assert'
                            ? '输入预期视觉断言…'
                            : '输入操作步骤…'
                    }
                    onChange={(e) => setNewChildTitle(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                        e.preventDefault();
                        void handleAddChild();
                      }
                    }}
                  />
                  <div className="tv-edit-actions">
                    <button
                      type="button"
                      className="tv-pill-btn"
                      onClick={() => {
                        setAddingKind(null);
                        setNewChildTitle('');
                      }}
                      disabled={mutating}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="tv-pill-btn is-primary"
                      onClick={() => void handleAddChild()}
                      disabled={mutating || !newChildTitle.trim()}
                    >
                      添加
                    </button>
                  </div>
                </div>
              )}

              {selectedMeta.node.error && (
                <div className="tv-detail-reason">{selectedMeta.node.error}</div>
              )}

              {selectedMeta.node.note &&
                !/^报告[:：]\s*\//.test(selectedMeta.node.note.trim()) && (
                  <p className="tv-detail-note">{selectedMeta.node.note}</p>
                )}

              {selectedScreenshotUrl && (
                <div className="tv-detail-shot">
                  <img
                    src={selectedScreenshotUrl}
                    alt={selectedMeta.node.title}
                    onClick={() => setZoomedImg(selectedScreenshotUrl)}
                  />
                </div>
              )}

              {selectedReportUrl && (
                <div className="tv-detail-actions">
                  <button
                    type="button"
                    className="tv-primary-btn"
                    onClick={() => window.open(selectedReportUrl, '_blank', 'noopener,noreferrer')}
                  >
                    <span>打开可视化报告</span>
                    <Icon name="external" color="#FFFFFF" />
                  </button>
                </div>
              )}

              {selectedMeta.node.logSnippet && (
                <details className="tv-log-details">
                  <summary>原始执行日志</summary>
                  <pre className="tv-detail-log">{selectedMeta.node.logSnippet}</pre>
                </details>
              )}
            </aside>
          )}
        </div>
      </div>

      {zoomedImg && (
        <div className="tv-lightbox" onClick={() => setZoomedImg(null)}>
          <img src={zoomedImg} alt="截图放大" />
        </div>
      )}
    </div>
  );
};

export const TreeViewModal: React.FC<TreeViewModalProps> = (props) => (
  <ReactFlowProvider>
    <TreeViewModalInner {...props} />
  </ReactFlowProvider>
);
