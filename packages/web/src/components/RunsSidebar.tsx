import React, { useEffect, useMemo, useState } from 'react';
import type { GlobalRunItem } from '../types';
import {
  formatRelativeTime,
  getFinishedRuns,
  getRunStatusLabel,
  groupActiveRunsByWorkflow,
  summarizeGlobalRuns,
} from '../runs-sidebar';
import { Icon } from './Icon';

export interface RunsSidebarProps {
  open: boolean;
  pinned: boolean;
  items: GlobalRunItem[];
  activeWorkflowId: string | null;
  activeRunId: string | null;
  activeToolRunId?: string | null;
  onSelectRun: (item: GlobalRunItem) => void;
  onStopRun: (item: GlobalRunItem) => void;
  onCleanupRun: (item: GlobalRunItem) => void;
  onDeleteRun: (item: GlobalRunItem) => void;
  onTogglePin: () => void;
  onClose: () => void;
}

export const RunsSidebar: React.FC<RunsSidebarProps> = ({
  open,
  pinned,
  items,
  activeWorkflowId,
  activeRunId,
  activeToolRunId = null,
  onSelectRun,
  onStopRun,
  onCleanupRun,
  onDeleteRun,
  onTogglePin,
  onClose,
}) => {
  const [collapsedWorkflowIds, setCollapsedWorkflowIds] = useState<Set<string>>(() => new Set());
  const [historyExpanded, setHistoryExpanded] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const summary = useMemo(() => summarizeGlobalRuns(items), [items]);
  const activeGroups = useMemo(() => groupActiveRunsByWorkflow(items), [items]);
  const finishedRuns = useMemo(() => getFinishedRuns(items), [items]);

  // Keep relative timestamps fresh while history is visible
  useEffect(() => {
    if (!open || !historyExpanded) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [open, historyExpanded]);

  if (!open) return null;

  const toggleGroup = (workflowId: string) => {
    setCollapsedWorkflowIds((prev) => {
      const next = new Set(prev);
      if (next.has(workflowId)) {
        next.delete(workflowId);
      } else {
        next.add(workflowId);
      }
      return next;
    });
  };

  const isSelectedItem = (item: GlobalRunItem): boolean => {
    if (item.isStandaloneTool) {
      return activeToolRunId === item.id;
    }
    if (activeToolRunId) return false;
    if (item.workflowId !== activeWorkflowId) return false;
    return item.isBlueprint ? !activeRunId : activeRunId === item.id;
  };

  return (
    <aside
      className={`runs-sidebar ${pinned ? 'is-pinned' : 'is-floating'}`}
      aria-label="执行列表"
    >
      <div className="runs-sidebar-header">
        <div className="runs-sidebar-heading">
          <h2 className="runs-sidebar-title">执行</h2>
          {summary.activeCount > 0 && (
            <span className="runs-sidebar-badge">{summary.activeCount}</span>
          )}
        </div>

        <div className="runs-sidebar-controls">
          <button
            type="button"
            className={`node-action-btn runs-sidebar-pin-btn ${pinned ? 'is-active' : ''}`}
            title={pinned ? '取消钉住' : '钉住侧边栏'}
            aria-label={pinned ? '取消钉住' : '钉住侧边栏'}
            aria-pressed={pinned}
            onClick={onTogglePin}
          >
            <Icon name="pin" color={pinned ? '#0071E3' : undefined} />
          </button>
          <button
            type="button"
            className="node-action-btn"
            title="收起"
            aria-label="收起侧边栏"
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </div>
      </div>

      <div className="runs-sidebar-body">
        {activeGroups.length === 0 ? (
          <div className="runs-sidebar-empty">暂无执行中</div>
        ) : (
          <div className="runs-sidebar-groups">
            {activeGroups.map((group) => {
              const collapsed = collapsedWorkflowIds.has(group.workflowId);
              return (
                <section key={group.workflowId} className="runs-sidebar-group">
                  <button
                    type="button"
                    className="runs-sidebar-group-header"
                    aria-expanded={!collapsed}
                    onClick={() => toggleGroup(group.workflowId)}
                  >
                    <span className="runs-sidebar-group-name">{group.workflowName}</span>
                    <span className="runs-sidebar-group-meta">
                      {group.runs.length > 1 && (
                        <span className="runs-sidebar-group-count">{group.runs.length}</span>
                      )}
                      <span
                        className={`runs-sidebar-chevron ${collapsed ? 'is-collapsed' : ''}`}
                      >
                        <Icon name="chevron-down" color="#6A6A6A" />
                      </span>
                    </span>
                  </button>

                  {!collapsed && (
                    <div className="runs-sidebar-list">
                      {group.runs.map((item) => {
                        const selected = isSelectedItem(item);
                        const canStop = item.status === 'running' || item.status === 'ready';
                        const canCleanup = (item.cleanableCount || 0) > 0;
                        const hasActions = canStop || canCleanup;
                        return (
                          <div
                            key={`${item.workflowId}:${item.id}`}
                            role="button"
                            tabIndex={0}
                            className={`runs-sidebar-item ${selected ? 'is-selected' : ''} ${
                              hasActions ? 'has-hover-action' : ''
                            }`}
                            onClick={() => onSelectRun(item)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                onSelectRun(item);
                              }
                            }}
                          >
                            <span className="runs-sidebar-item-lead">
                              <span className={`status-dot ${item.status}`} />
                              <span
                                className="runs-sidebar-item-name"
                                title={
                                  item.isStandaloneTool &&
                                  item.toolName &&
                                  item.toolName !== item.name
                                    ? `${item.toolName} · ${item.name}`
                                    : item.name
                                }
                              >
                                {item.name}
                              </span>
                            </span>

                            <span className="runs-sidebar-item-trailing">
                              <span
                                className={`runs-sidebar-item-status is-${item.status}`}
                              >
                                {getRunStatusLabel(item.status)}
                              </span>
                              {hasActions && (
                                <span className="runs-sidebar-item-actions">
                                  {canCleanup && (
                                    <button
                                      type="button"
                                      className="node-action-btn"
                                      title="清理资源"
                                      aria-label={`清理 ${item.name}`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        onCleanupRun(item);
                                      }}
                                    >
                                      <Icon name="cleanup" />
                                    </button>
                                  )}
                                  {canStop && (
                                    <button
                                      type="button"
                                      className="node-action-btn"
                                      title="停止"
                                      aria-label={`停止 ${item.name}`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        onStopRun(item);
                                      }}
                                    >
                                      <Icon name="stop" />
                                    </button>
                                  )}
                                </span>
                              )}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </div>

      {finishedRuns.length > 0 && (
        <div className="runs-sidebar-footer">
          <button
            type="button"
            className="runs-sidebar-history-toggle"
            aria-expanded={historyExpanded}
            onClick={() => setHistoryExpanded((v) => !v)}
          >
            <span className="runs-sidebar-history-label">已结束</span>
            <span className="runs-sidebar-history-meta">
              <span className="runs-sidebar-history-count">{finishedRuns.length}</span>
              <span
                className={`runs-sidebar-history-chevron ${historyExpanded ? 'is-open' : ''}`}
              >
                <Icon name="chevron-right" color="#6A6A6A" />
              </span>
            </span>
          </button>

          {historyExpanded && (
            <div className="runs-sidebar-history-list">
              {finishedRuns.map((item) => {
                const selected = isSelectedItem(item);
                const relTime = formatRelativeTime(item.endedAt || item.updatedAt, nowMs);
                return (
                  <div
                    key={`${item.workflowId}:${item.id}`}
                    role="button"
                    tabIndex={0}
                    className={`runs-sidebar-item is-history has-hover-action ${
                      selected ? 'is-selected' : ''
                    }`}
                    onClick={() => onSelectRun(item)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectRun(item);
                      }
                    }}
                  >
                    <span className="runs-sidebar-item-lead">
                      <span className={`status-dot ${item.status}`} />
                      <span className="runs-sidebar-item-text">
                        <span className="runs-sidebar-item-name" title={item.name}>
                          {item.name}
                        </span>
                        <span
                          className="runs-sidebar-item-workflow"
                          title={
                            item.isStandaloneTool
                              ? item.toolName || item.workflowName
                              : item.workflowName
                          }
                        >
                          {item.isStandaloneTool
                            ? item.toolName || item.workflowName
                            : item.workflowName}
                        </span>
                      </span>
                    </span>

                    <span className="runs-sidebar-item-trailing">
                      <span className="runs-sidebar-item-time">{relTime}</span>
                      <span className="runs-sidebar-item-actions">
                        {(item.cleanableCount || 0) > 0 && (
                          <button
                            type="button"
                            className="node-action-btn"
                            title="清理资源"
                            aria-label={`清理 ${item.name}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onCleanupRun(item);
                            }}
                          >
                            <Icon name="cleanup" />
                          </button>
                        )}
                        <button
                          type="button"
                          className="node-action-btn danger"
                          title={item.isStandaloneTool ? '删除记录' : '删除轮次'}
                          aria-label={`删除 ${item.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onDeleteRun(item);
                          }}
                        >
                          <Icon name="trash" />
                        </button>
                      </span>
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </aside>
  );
};
