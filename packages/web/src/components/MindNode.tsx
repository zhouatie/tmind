import React from 'react';
import { Handle, Position, type NodeProps, type Node } from '@xyflow/react';
import type { MindNodeData } from '../layout';
import {
  getCopyShortcutLabel,
  getNewRunShortcutLabel,
  getToggleCollapseShortcutLabel,
  NEW_RUN_ARIA_KEYSHORTCUTS,
} from '../shortcuts';
import { Icon } from './Icon';

export const MindNode: React.FC<NodeProps<Node<MindNodeData>>> = ({ data, selected }) => {
  const {
    node,
    displayTitle,
    displayDetail,
    hasChildren,
    isCollapsed = false,
    collapsedCount = 0,
    collapsedStatus,
    layoutDirection,
    tool,
    runtime,
    rootParams,
    hasWorkflowMemo,
    isRunMode,
    isSupervisorActive,
    anchoredSupervisor,
    anchoredSupervisorLive,
    isMultiSelected,
    isManualSubtree,
    isSideRailManual = false,
    hasSideRailManualChildren = false,
    isExcludedFromRun,
    paramHighlightRole,
    paramHighlightMode,
    highlightedRootParamIds,
    pinnedRootParamId,
    onOpenMenu,
    onOpenPicker,
    onRun,
    onContinue,
    onStop,
    onEdit,
    onCopy,
    onDelete,
    onOpenExternal,
    onOpenTreeView,
    onClickSupervisor,
    onRenameWorkflow,
    onOpenMemo,
    onEditInputs,
    onStartRun,
    onToggleCollapse,
    onSelectRoot,
    onHoverRootParam,
    onClickRootParam,
  } = data;
  const isRoot = node.kind === 'root';
  const isVertical = layoutDirection === 'vertical';
  const visibleRootParams = isRoot && rootParams ? rootParams.slice(0, 5) : [];
  const hiddenRootParams =
    isRoot && rootParams && rootParams.length > 5 ? rootParams.slice(5) : [];
  const hiddenRootParamCount = hiddenRootParams.length;
  const hasHighlightedHiddenParam = hiddenRootParams.some((item) =>
    highlightedRootParamIds?.has(item.id)
  );
  const anyRootParamHighlighted = Boolean(
    highlightedRootParamIds && highlightedRootParamIds.size > 0
  );
  const status = runtime?.status || 'idle';
  const isLiveWaiting = status === 'waiting' && !runtime?.endedAt && Boolean(runtime?.pid);
  const isActive = status === 'running' || status === 'ready' || isLiveWaiting;
  const isRunning = status === 'running';
  const isWaiting = status === 'waiting';
  const isPausedWaiting = isWaiting && runtime?.waitingReason === 'pause';
  const isIssuesWaiting = isWaiting && runtime?.waitingReason === 'issues';
  const isSupervisorWaiting = isWaiting && runtime?.waitingReason === 'supervisor';
  const statusDotClass = isPausedWaiting ? 'success' : isIssuesWaiting ? 'issues' : status;
  const statusDotTitle = isPausedWaiting
    ? '已完成，暂停等待继续下游'
    : isIssuesWaiting
      ? '存在失败或阻塞用例，已暂停下游'
      : isSupervisorWaiting
        ? isSupervisorActive
          ? '监工按指令执行中'
          : '待监工执行'
        : status === 'running'
          ? '执行中'
          : status === 'waiting'
            ? '等待输入或确认'
            : status === 'ready'
              ? '运行就绪'
              : status === 'success'
                ? '已完成'
                : status === 'failed'
                  ? '执行失败'
                  : status === 'stopped'
                    ? '已停止'
                    : undefined;
  const externalUrl = runtime?.externalUrl;
  const treeViewFile = runtime?.treeViewFile;
  const showContinue =
    !isRoot &&
    !isRunning &&
    (isWaiting ||
      ((status === 'success' || status === 'ready') && hasChildren) ||
      status === 'failed' ||
      status === 'stopped');

  const continueTitle = isIssuesWaiting
    ? hasChildren
      ? '跳过异常并继续下游'
      : '标记完成'
    : isWaiting
      ? hasChildren
        ? '完成并继续下游'
        : '标记完成'
      : status === 'success' || status === 'ready'
        ? '继续下游'
        : '从此继续';

  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    onOpenMenu(node, e.clientX, e.clientY);
  };

  const handleAddClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    const nodeEl = (e.currentTarget as HTMLElement).closest<HTMLElement>('.mind-node');
    const rect = (nodeEl ?? (e.currentTarget as HTMLElement)).getBoundingClientRect();
    onOpenPicker(node, {
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
    });
  };

  const paramRoleClass =
    paramHighlightRole === 'target'
      ? 'is-param-target'
      : paramHighlightRole === 'path'
        ? 'is-param-path'
        : paramHighlightRole === 'dimmed'
          ? 'is-param-dimmed'
          : '';

  const hasDetail = !isRoot && Boolean(displayDetail);
  const collapseShortcutLabel = getToggleCollapseShortcutLabel();
  const hasActiveCollapsedSubtree =
    isCollapsed &&
    (collapsedStatus === 'running' ||
      collapsedStatus === 'waiting' ||
      collapsedStatus === 'ready');
  const hasFailedCollapsedSubtree = isCollapsed && collapsedStatus === 'failed';
  const showCollapsedStatusDot = hasActiveCollapsedSubtree || hasFailedCollapsedSubtree;
  const isRunOnceDone =
    !isRoot &&
    Boolean(node.runOnce) &&
    !node.manualOnly &&
    (status === 'success' || status === 'ready');
  const isManualProminent =
    !isRoot &&
    Boolean(isManualSubtree) &&
    (status === 'running' || status === 'waiting' || status === 'ready' || status === 'failed');

  const hasNodeSupervisor = Boolean(node.supervisor?.enabled || anchoredSupervisor);
  const supervisorBadgeStatus = anchoredSupervisor?.status;
  const supervisorBadgeColor = (() => {
    if (anchoredSupervisorLive) return isRoot ? '#4DA3FF' : '#0071E3';
    if (supervisorBadgeStatus === 'escalated' || supervisorBadgeStatus === 'failed') {
      return isRoot ? '#FF6B60' : '#C93B2B';
    }
    if (supervisorBadgeStatus === 'completed') {
      return isRoot ? '#4CD964' : '#1E8E3E';
    }
    return isRoot ? 'rgba(255,255,255,0.78)' : '#6A6A6A';
  })();
  const supervisorBadgeTitle = (() => {
    const goalText = anchoredSupervisor?.config?.goal || node.supervisor?.goal;
    const statusText = anchoredSupervisorLive
      ? '巡检中'
      : supervisorBadgeStatus === 'escalated'
        ? '待介入'
        : supervisorBadgeStatus === 'completed'
          ? '已完成'
          : supervisorBadgeStatus === 'paused'
            ? '已暂停'
            : supervisorBadgeStatus === 'failed'
              ? '异常'
              : '已挂载监工';
    return goalText ? `监工 · ${statusText} · ${goalText}` : `监工 · ${statusText}`;
  })();

  const nodePill = (
    <div
      className={`mind-node ${isRoot ? 'is-root' : ''} ${isVertical ? 'is-vertical' : ''} ${hasDetail ? 'has-detail' : ''} ${isCollapsed ? 'is-collapsed' : ''} ${selected ? 'is-selected' : ''} ${isMultiSelected ? 'is-multi-selected' : ''} ${isWaiting ? 'is-waiting' : ''} ${isIssuesWaiting ? 'is-waiting-issues' : ''} ${isSupervisorActive ? 'is-supervisor-active' : ''} ${!isRoot && node.manualOnly ? 'is-manual-only' : ''} ${!isRoot && isManualSubtree ? 'is-manual-subtree' : ''} ${isSideRailManual ? 'is-side-rail-manual' : ''} ${isManualProminent ? 'is-manual-prominent' : ''} ${status === 'failed' ? 'is-failed' : ''} ${isRunOnceDone ? 'is-run-once-done' : ''} ${!isRoot && isExcludedFromRun ? 'is-excluded-from-run' : ''} ${paramRoleClass}`}
      data-node-id={node.id}
      onContextMenu={handleContextMenu}
      onDoubleClick={
        isRoot && onRenameWorkflow
          ? (e) => {
              e.stopPropagation();
              onRenameWorkflow();
            }
          : undefined
      }
    >
      {!isRoot && (
        <Handle
          id={isSideRailManual ? 'manual-in' : undefined}
          type="target"
          position={isSideRailManual ? Position.Left : isVertical ? Position.Top : Position.Left}
        />
      )}

      <Icon
        name={isRoot ? 'hierarchy' : tool?.icon || 'command'}
        color={isRoot ? '#FFFFFF' : '#181818'}
      />

      <span className="mind-node-label">
        <span className="mind-node-title" title={displayTitle}>
          {displayTitle}
        </span>
        {hasDetail && (
          <span className="mind-node-detail" title={displayDetail}>
            {displayDetail}
          </span>
        )}
      </span>

      {hasNodeSupervisor && (
        <button
          type="button"
          className={`mind-node-supervisor-badge ${anchoredSupervisorLive ? 'is-live' : ''} ${
            supervisorBadgeStatus === 'escalated' ? 'is-escalated' : ''
          }`}
          title={supervisorBadgeTitle}
          onClick={(e) => {
            e.stopPropagation();
            onClickSupervisor?.(node);
          }}
        >
          <Icon name="sparkles" color={supervisorBadgeColor} />
        </button>
      )}

      {!isRoot && node.manualOnly && (
        <span className="mind-node-manual" title="仅手动执行">
          <Icon name="hand" color="#6A6A6A" />
        </span>
      )}

      {!isRoot && node.runOnce && !node.manualOnly && (
        <span
          className={`mind-node-once ${isRunOnceDone ? 'is-done' : ''}`}
          title={
            isRunOnceDone
              ? '仅执行一次 · 已完成（后续自动跳过）'
              : '仅执行一次（成功后自动跳过）'
          }
        >
          <Icon name="repeat-once" color={isRunOnceDone ? '#1E8E3E' : '#6A6A6A'} />
        </span>
      )}

      {!isRoot && (node.pauseAfter || isPausedWaiting) && (
        <span
          className={`mind-node-pause ${isPausedWaiting ? 'is-active' : ''}`}
          title={isPausedWaiting ? '已完成，暂停等待继续下游' : '执行后暂停'}
        >
          <Icon name="pause" color={isPausedWaiting ? '#0071E3' : '#6A6A6A'} />
        </span>
      )}

      {!isRoot && runtime?.attemptCount && runtime.attemptCount > 1 && (
        <span className="mind-node-attempts" title={`已执行 ${runtime.attemptCount} 次`}>
          ×{runtime.attemptCount}
        </span>
      )}

      {!isRoot && status !== 'idle' && (
        <span className={`status-dot ${statusDotClass}`} title={statusDotTitle} />
      )}

      <div className="mind-node-actions" onDoubleClick={(e) => e.stopPropagation()}>
        <button
          type="button"
          className="node-action-btn"
          title="添加子节点"
          onClick={handleAddClick}
        >
          <Icon name="add" />
        </button>

        {isRoot && (
          <>
            {onRenameWorkflow && (
              <button
                type="button"
                className="node-action-btn"
                title="重命名工作流"
                onClick={(e) => {
                  e.stopPropagation();
                  onRenameWorkflow();
                }}
              >
                <Icon name="edit" />
              </button>
            )}
            {onOpenMemo && (
              <button
                type="button"
                className={`node-action-btn ${hasWorkflowMemo ? 'accent' : ''}`}
                title="流水线备注"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenMemo();
                }}
              >
                <Icon name="note" color={hasWorkflowMemo ? '#0071E3' : undefined} />
              </button>
            )}
            <button
              type="button"
              className="node-action-btn"
              title="配置输入"
              onClick={(e) => {
                e.stopPropagation();
                onEditInputs();
              }}
            >
              <Icon name="settings" />
            </button>
            <button
              type="button"
              className="node-action-btn accent"
              title={`开始新一轮 (${getNewRunShortcutLabel()})`}
              aria-keyshortcuts={NEW_RUN_ARIA_KEYSHORTCUTS}
              onClick={(e) => {
                e.stopPropagation();
                onStartRun();
              }}
            >
              <Icon name="play" color="#0071E3" />
            </button>
          </>
        )}

        {!isRoot && treeViewFile && onOpenTreeView && (
          <button
            type="button"
            className="node-action-btn accent"
            title="打开导图视图"
            onClick={(e) => {
              e.stopPropagation();
              onOpenTreeView(node);
            }}
          >
            <Icon name="hierarchy" color="#0071E3" />
          </button>
        )}

        {!isRoot && externalUrl && (
          <button
            type="button"
            className="node-action-btn"
            title="外部打开"
            onClick={(e) => {
              e.stopPropagation();
              onOpenExternal(externalUrl);
            }}
          >
            <Icon name="external" />
          </button>
        )}

        {showContinue && (
          <button
            type="button"
            className={`node-action-btn ${isWaiting ? 'accent' : ''}`}
            title={continueTitle}
            onClick={(e) => {
              e.stopPropagation();
              onContinue(node.id);
            }}
          >
            <Icon name="continue" color={isWaiting ? '#0071E3' : undefined} />
          </button>
        )}

        {!isRoot && tool && onEdit && (
          <button
            type="button"
            className="node-action-btn"
            title="编辑"
            aria-label="编辑"
            onClick={(e) => {
              e.stopPropagation();
              onEdit(node);
            }}
          >
            <Icon name="edit" />
          </button>
        )}

        {!isRoot && !isActive && (
          <button
            type="button"
            className="node-action-btn"
            title="执行"
            onClick={(e) => {
              e.stopPropagation();
              onRun(node.id);
            }}
          >
            <Icon name="play" />
          </button>
        )}

        {!isRoot && isActive && (
          <button
            type="button"
            className="node-action-btn"
            title="停止"
            onClick={(e) => {
              e.stopPropagation();
              onStop(node.id);
            }}
          >
            <Icon name="stop" />
          </button>
        )}

        {!isRoot && (
          <button
            type="button"
            className="node-action-btn"
            title={`复制 (${getCopyShortcutLabel()})`}
            onClick={(e) => {
              e.stopPropagation();
              onCopy(node.id);
            }}
          >
            <Icon name="copy" />
          </button>
        )}

        {!isRoot && (
          <button
            type="button"
            className="node-action-btn danger"
            title="删除"
            onClick={(e) => {
              e.stopPropagation();
              onDelete(node.id);
            }}
          >
            <Icon name="trash" />
          </button>
        )}
      </div>

      {hasChildren && onToggleCollapse && (
        <div
          className={`mind-node-collapse-wrap ${isCollapsed ? 'is-collapsed' : ''} ${hasActiveCollapsedSubtree ? 'is-active' : ''} ${hasFailedCollapsedSubtree ? 'is-failed' : ''}`}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          {isCollapsed && <span className="mind-node-collapse-stub" aria-hidden="true" />}
          <button
            type="button"
            className={`mind-node-collapse-btn nodrag nopan ${isCollapsed ? 'is-collapsed' : ''}`}
            title={
              isCollapsed
                ? `展开 ${collapsedCount} 个子节点 (${collapseShortcutLabel})`
                : `收起子节点 (${collapseShortcutLabel})`
            }
            aria-label={isCollapsed ? `展开 ${collapsedCount} 个子节点` : '收起子节点'}
            aria-expanded={!isCollapsed}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onToggleCollapse(node.id);
            }}
          >
            {isCollapsed ? (
              <>
                {showCollapsedStatusDot && collapsedStatus && (
                  <span
                    className={`mind-node-collapse-dot ${collapsedStatus}`}
                    aria-hidden="true"
                  />
                )}
                <span className="mind-node-collapse-count">{collapsedCount}</span>
              </>
            ) : (
              <Icon name="minus" />
            )}
          </button>
        </div>
      )}

      {isSideRailManual ? (
        <Handle
          id="manual-child-out"
          type="source"
          position={Position.Bottom}
          className="manual-child-source-handle"
        />
      ) : (
        <>
          <Handle type="source" position={isVertical ? Position.Bottom : Position.Right} />
          {isVertical && hasSideRailManualChildren && (
            <Handle id="manual-out" type="source" position={Position.Right} />
          )}
        </>
      )}
    </div>
  );

  if (isRoot && visibleRootParams.length > 0) {
    return (
      <div className={`mind-node-root-wrap ${isVertical ? 'is-vertical' : ''}`}>
        <div
          className="root-inputs-anchor"
          onClick={(e) => {
            e.stopPropagation();
            onSelectRoot?.();
          }}
        >
          <div className="root-inputs-list">
            {visibleRootParams.map((item) => {
              const isHighlighted = Boolean(highlightedRootParamIds?.has(item.id));
              const isPinned = pinnedRootParamId === item.id;
              const isDimmed = paramHighlightMode === 'param' && !isHighlighted;
              const isUnused =
                !isRunMode && item.kind === 'declared' && item.consumerNodeIds.length === 0;
              const baseTitle = item.value ? `${item.label}: ${item.value}` : item.label;
              const consumerNames = item.consumers.map((c) => c.nodeTitle).join('、');
              const titleText = consumerNames ? `${baseTitle} → ${consumerNames}` : baseTitle;

              return (
                <div
                  key={item.id}
                  className={`root-input-item ${isRunMode ? 'is-run' : ''} ${isHighlighted ? 'is-highlighted' : ''} ${isPinned ? 'is-pinned' : ''} ${isDimmed ? 'is-dimmed' : ''} ${isUnused ? 'is-unused' : ''}`}
                  data-param-id={item.id}
                  title={titleText}
                  onMouseEnter={() => onHoverRootParam?.(item.id)}
                  onMouseLeave={() => onHoverRootParam?.(null, item.id)}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (onClickRootParam) {
                      onClickRootParam(item);
                    } else {
                      onSelectRoot?.();
                    }
                  }}
                >
                  {!isRunMode && item.required && <span className="root-input-dot" />}
                  <span className="root-input-label">{item.label}</span>
                  {item.value && <span className="root-input-value">{item.value}</span>}
                </div>
              );
            })}
            {hiddenRootParamCount > 0 && (
              <div
                className={`root-input-item root-input-more ${hasHighlightedHiddenParam ? 'is-highlighted' : ''} ${paramHighlightMode === 'param' && !hasHighlightedHiddenParam ? 'is-dimmed' : ''}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectRoot?.();
                }}
              >
                +{hiddenRootParamCount}
              </div>
            )}
          </div>
          <span
            className={`root-inputs-connector ${anyRootParamHighlighted ? 'is-highlighted' : ''}`}
            aria-hidden="true"
          />
        </div>
        {nodePill}
      </div>
    );
  }

  return nodePill;
};
