import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { GlobalRunItem } from '../types';
import { copyTextToClipboard } from '../clipboard';
import { formatGlobalRunItemReference } from '../run-reference';
import {
  filterGlobalRuns,
  formatRelativeTime,
  getArchivedRuns,
  getRunStatusLabel,
  getWorkflowMonogram,
  groupActiveRunsByWorkflow,
  shouldShowRunStatusLabel,
} from '../runs-sidebar';
import { STANDALONE_WORKFLOW_ID } from '../standalone-tool';
import { Icon } from './Icon';
import { Logo } from './Logo';

export interface RunsSidebarProps {
  open: boolean;
  items: GlobalRunItem[];
  activeWorkflowId: string | null;
  activeRunId: string | null;
  activeToolRunId?: string | null;
  openToolsShortcutLabel?: string;
  onBrandClick: () => void;
  onCreateWorkflow: () => void;
  onOpenTools: () => void;
  onOpenSettings: () => void;
  onSelectRun: (item: GlobalRunItem) => void;
  onStopRun: (item: GlobalRunItem) => void;
  onCleanupRun: (item: GlobalRunItem) => void;
  onArchiveRun: (item: GlobalRunItem) => void;
  onUnarchiveRun: (item: GlobalRunItem) => void;
  onDeleteRun: (item: GlobalRunItem) => void;
  onClose: () => void;
}

export const RunsSidebar: React.FC<RunsSidebarProps> = ({
  open,
  items,
  activeWorkflowId,
  activeRunId,
  activeToolRunId = null,
  openToolsShortcutLabel,
  onBrandClick,
  onCreateWorkflow,
  onOpenTools,
  onOpenSettings,
  onSelectRun,
  onStopRun,
  onCleanupRun,
  onArchiveRun,
  onUnarchiveRun,
  onDeleteRun,
  onClose,
}) => {
  const [collapsedWorkflowIds, setCollapsedWorkflowIds] = useState<Set<string>>(() => new Set());
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [copiedItemKey, setCopiedItemKey] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const handleCopyItemReference = async (itemKey: string, item: GlobalRunItem) => {
    const text = formatGlobalRunItemReference(item);
    if (!text) return;
    const ok = await copyTextToClipboard(text);
    if (!mountedRef.current || !ok) return;
    setCopiedItemKey(itemKey);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      if (mountedRef.current) {
        setCopiedItemKey(null);
      }
    }, 1800);
  };

  const filteredItems = useMemo(
    () => filterGlobalRuns(items, searchQuery),
    [items, searchQuery]
  );
  const activeGroups = useMemo(
    () => groupActiveRunsByWorkflow(filteredItems),
    [filteredItems]
  );
  const archivedRuns = useMemo(() => getArchivedRuns(filteredItems), [filteredItems]);
  const totalArchivedCount = useMemo(() => getArchivedRuns(items).length, [items]);

  // Keep relative timestamps fresh while sidebar is open
  useEffect(() => {
    if (!open) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [open]);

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

  const hasSearch = searchQuery.trim().length > 0;

  return (
    <aside className="runs-sidebar is-pinned" aria-label="任务侧边栏">
      <div className="runs-sidebar-header">
        <div className="runs-sidebar-heading">
          <button
            type="button"
            className="node-action-btn"
            title="收起侧边栏"
            aria-label="收起侧边栏"
            onClick={onClose}
          >
            <Icon name="sidebar-collapse" />
          </button>
          <button
            type="button"
            className="runs-sidebar-brand"
            title="tmind"
            aria-label="tmind"
            onClick={onBrandClick}
          >
            <Logo size={16} />
            <span className="runs-sidebar-brand-name">tmind</span>
          </button>
        </div>
      </div>

      <div className="runs-sidebar-search-row">
        <div className="runs-sidebar-search">
          <Icon name="search" color="#6A6A6A" />
          <input
            type="text"
            className="runs-sidebar-search-input"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="搜索"
            aria-label="搜索任务"
          />
          {hasSearch && (
            <button
              type="button"
              className="node-action-btn runs-sidebar-search-clear"
              title="清空搜索"
              aria-label="清空搜索"
              onClick={() => setSearchQuery('')}
            >
              <Icon name="close" color="#6A6A6A" />
            </button>
          )}
        </div>

        <div className="runs-sidebar-quick-actions">
          <button
            type="button"
            className="node-action-btn"
            title="新建工作流"
            aria-label="新建工作流"
            onClick={onCreateWorkflow}
          >
            <Icon name="add" />
          </button>
          <button
            type="button"
            className="node-action-btn"
            title={openToolsShortcutLabel ? `CLI 工具 (${openToolsShortcutLabel})` : 'CLI 工具'}
            aria-label="CLI 工具"
            onClick={onOpenTools}
          >
            <Icon name="box" />
          </button>
          <button
            type="button"
            className="node-action-btn"
            title="设置"
            aria-label="设置"
            onClick={onOpenSettings}
          >
            <Icon name="settings" />
          </button>
        </div>
      </div>

      <div className="runs-sidebar-body">
        {activeGroups.length === 0 ? (
          <div className="runs-sidebar-empty">{hasSearch ? '无匹配任务' : '暂无任务'}</div>
        ) : (
          <div className="runs-sidebar-groups">
            {activeGroups.map((group) => {
              const collapsed = !hasSearch && collapsedWorkflowIds.has(group.workflowId);
              const isStandaloneGroup = group.workflowId === STANDALONE_WORKFLOW_ID;
              return (
                <section key={group.workflowId} className="runs-sidebar-group">
                  <button
                    type="button"
                    className="runs-sidebar-group-header"
                    aria-expanded={!collapsed}
                    onClick={() => toggleGroup(group.workflowId)}
                  >
                    <span className="runs-sidebar-group-badge" aria-hidden="true">
                      {isStandaloneGroup ? (
                        <Icon name="terminal" color="#181818" />
                      ) : (
                        getWorkflowMonogram(group.workflowName)
                      )}
                    </span>
                    <span className="runs-sidebar-group-name" title={group.workflowName}>
                      {group.workflowName}
                    </span>
                    <span className="runs-sidebar-group-meta">
                      {collapsed && group.runs.length > 0 && (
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
                        const itemKey = `${item.workflowId}:${item.id}`;
                        const selected = isSelectedItem(item);
                        const isCopied = copiedItemKey === itemKey;
                        const canCopy = Boolean(formatGlobalRunItemReference(item));
                        const canStop = item.status === 'running' || item.status === 'ready';
                        const canCleanup = (item.cleanableCount || 0) > 0;
                        const canArchive = !item.isBlueprint;
                        const hasActions = canCopy || canStop || canCleanup || canArchive;
                        const showStatusText = shouldShowRunStatusLabel(item.status);
                        const statusLabel = getRunStatusLabel(item.status);
                        const relTime = formatRelativeTime(
                          item.updatedAt || item.endedAt || item.createdAt,
                          nowMs
                        );
                        const titleText =
                          item.isStandaloneTool &&
                          item.toolName &&
                          item.toolName !== item.name
                            ? `${item.toolName} · ${item.name}`
                            : item.name;
                        const copyTitle = isCopied
                          ? '已复制'
                          : item.isBlueprint
                            ? '复制流水线信息'
                            : '复制流水线与运行时信息';
                        return (
                          <div
                            key={itemKey}
                            role="button"
                            tabIndex={0}
                            className={`runs-sidebar-item ${selected ? 'is-selected' : ''} ${
                              hasActions ? 'has-hover-action' : ''
                            } ${isCopied ? 'is-copied-item' : ''}`}
                            onClick={() => onSelectRun(item)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                onSelectRun(item);
                              }
                            }}
                          >
                            <span
                              className={`status-dot runs-sidebar-item-dot ${item.status}`}
                              title={statusLabel}
                              aria-hidden="true"
                            />
                            <span className="runs-sidebar-item-lead">
                              <span className="runs-sidebar-item-name" title={titleText}>
                                {item.name}
                              </span>
                            </span>

                            <span className="runs-sidebar-item-trailing">
                              {showStatusText ? (
                                <span
                                  className={`runs-sidebar-item-status is-${item.status}`}
                                  title={`${statusLabel}${relTime ? ` · ${relTime}` : ''}`}
                                >
                                  {statusLabel}
                                </span>
                              ) : (
                                <span
                                  className="runs-sidebar-item-time"
                                  title={`${statusLabel}${relTime ? ` · ${relTime}` : ''}`}
                                >
                                  {relTime || statusLabel}
                                </span>
                              )}
                              {hasActions && (
                                <span className="runs-sidebar-item-actions">
                                  {canCopy && (
                                    <button
                                      type="button"
                                      className={`node-action-btn${isCopied ? ' is-copied' : ''}`}
                                      title={copyTitle}
                                      aria-label={`${copyTitle} ${item.name}`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void handleCopyItemReference(itemKey, item);
                                      }}
                                    >
                                      <Icon
                                        name={isCopied ? 'check' : 'copy'}
                                        color={isCopied ? '#248A3D' : undefined}
                                      />
                                    </button>
                                  )}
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
                                  {canArchive && (
                                    <button
                                      type="button"
                                      className="node-action-btn"
                                      title="归档"
                                      aria-label={`归档 ${item.name}`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        onArchiveRun(item);
                                      }}
                                    >
                                      <Icon name="check" />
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

      {totalArchivedCount > 0 && (
        <div className="runs-sidebar-footer">
          <button
            type="button"
            className="runs-sidebar-history-toggle"
            aria-expanded={archivedExpanded || (hasSearch && archivedRuns.length > 0)}
            onClick={() => setArchivedExpanded((v) => !v)}
          >
            <span className="runs-sidebar-history-label">已归档</span>
            <span className="runs-sidebar-history-meta">
              <span className="runs-sidebar-history-count">
                {hasSearch ? archivedRuns.length : totalArchivedCount}
              </span>
              <span
                className={`runs-sidebar-history-chevron ${
                  archivedExpanded || (hasSearch && archivedRuns.length > 0) ? 'is-open' : ''
                }`}
              >
                <Icon name="chevron-right" color="#6A6A6A" />
              </span>
            </span>
          </button>

          {(archivedExpanded || (hasSearch && archivedRuns.length > 0)) && (
            <div className="runs-sidebar-history-list">
              {archivedRuns.map((item) => {
                const itemKey = `${item.workflowId}:${item.id}`;
                const selected = isSelectedItem(item);
                const isCopied = copiedItemKey === itemKey;
                const canCopy = Boolean(formatGlobalRunItemReference(item));
                const relTime = formatRelativeTime(
                  item.archivedAt || item.endedAt || item.updatedAt,
                  nowMs
                );
                const copyTitle = isCopied ? '已复制' : '复制流水线与运行时信息';
                return (
                  <div
                    key={itemKey}
                    role="button"
                    tabIndex={0}
                    className={`runs-sidebar-item is-history has-hover-action ${
                      selected ? 'is-selected' : ''
                    } ${isCopied ? 'is-copied-item' : ''}`}
                    onClick={() => onSelectRun(item)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectRun(item);
                      }
                    }}
                  >
                    <span
                      className={`status-dot runs-sidebar-item-dot ${item.status}`}
                      aria-hidden="true"
                    />
                    <span className="runs-sidebar-item-lead">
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
                        {canCopy && (
                          <button
                            type="button"
                            className={`node-action-btn${isCopied ? ' is-copied' : ''}`}
                            title={copyTitle}
                            aria-label={`${copyTitle} ${item.name}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleCopyItemReference(itemKey, item);
                            }}
                          >
                            <Icon
                              name={isCopied ? 'check' : 'copy'}
                              color={isCopied ? '#248A3D' : undefined}
                            />
                          </button>
                        )}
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
                          className="node-action-btn"
                          title="取消归档"
                          aria-label={`取消归档 ${item.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onUnarchiveRun(item);
                          }}
                        >
                          <Icon name="undo" />
                        </button>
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
