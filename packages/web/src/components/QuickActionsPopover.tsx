import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { QuickActionEntry } from '../quick-actions';
import type { WorkflowNode } from '../types';
import { Icon } from './Icon';

const POPOVER_WIDTH = 304;
const POPOVER_EST_HEIGHT = 260;
const VIEWPORT_MARGIN = 16;
const ANCHOR_GAP = 8;

export interface QuickActionsAnchorRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface QuickActionsPopoverProps {
  parentNode: WorkflowNode;
  parentTitle: string;
  anchorRect: QuickActionsAnchorRect;
  entries: QuickActionEntry[];
  isExpandedOnCanvas: boolean;
  canEditEntry?: (entry: QuickActionEntry) => boolean;
  onRunEntry: (entry: QuickActionEntry) => void;
  onStopEntry: (entry: QuickActionEntry) => void;
  onInspectEntry: (entry: QuickActionEntry) => void;
  onEditEntry?: (entry: QuickActionEntry) => void;
  onDeleteEntry?: (entry: QuickActionEntry) => void;
  onQuickRunNew?: () => void;
  onToggleExpandOnCanvas: () => void;
  onClose: () => void;
}

export const QuickActionsPopover: React.FC<QuickActionsPopoverProps> = ({
  parentTitle,
  anchorRect,
  entries,
  isExpandedOnCanvas,
  canEditEntry,
  onRunEntry,
  onStopEntry,
  onInspectEntry,
  onEditEntry,
  onDeleteEntry,
  onQuickRunNew,
  onToggleExpandOnCanvas,
  onClose,
}) => {
  const popoverRef = useRef<HTMLDivElement>(null);
  const [focusedIndex, setFocusedIndex] = useState<number>(-1);
  const [pos, setPos] = useState<{ left: number; top: number }>(() => {
    const rawLeft = anchorRect.left;
    const rawTop = anchorRect.bottom + ANCHOR_GAP;
    return {
      left: Math.min(
        Math.max(VIEWPORT_MARGIN, rawLeft),
        Math.max(VIEWPORT_MARGIN, window.innerWidth - POPOVER_WIDTH - VIEWPORT_MARGIN)
      ),
      top: Math.min(
        Math.max(VIEWPORT_MARGIN, rawTop),
        Math.max(VIEWPORT_MARGIN, window.innerHeight - POPOVER_EST_HEIGHT - VIEWPORT_MARGIN)
      ),
    };
  });

  useLayoutEffect(() => {
    const el = popoverRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const width = rect.width || POPOVER_WIDTH;
    const height = rect.height || POPOVER_EST_HEIGHT;

    let left = anchorRect.left;
    if (left + width > window.innerWidth - VIEWPORT_MARGIN) {
      left = anchorRect.right - width;
    }
    left = Math.min(
      Math.max(VIEWPORT_MARGIN, left),
      Math.max(VIEWPORT_MARGIN, window.innerWidth - width - VIEWPORT_MARGIN)
    );

    const fitsBelow = anchorRect.bottom + ANCHOR_GAP + height <= window.innerHeight - VIEWPORT_MARGIN;
    const fitsAbove = anchorRect.top - ANCHOR_GAP - height >= VIEWPORT_MARGIN;
    const rawTop = fitsBelow
      ? anchorRect.bottom + ANCHOR_GAP
      : fitsAbove
        ? anchorRect.top - height - ANCHOR_GAP
        : window.innerHeight - height - VIEWPORT_MARGIN;
    const top = Math.max(VIEWPORT_MARGIN, rawTop);

    setPos((prev) => (prev.left === left && prev.top === top ? prev : { left, top }));
  }, [anchorRect, entries.length]);

  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (popoverRef.current?.contains(target)) {
        return;
      }
      onClose();
    };
    window.addEventListener('mousedown', handleOutside);
    return () => window.removeEventListener('mousedown', handleOutside);
  }, [onClose]);

  const activateEntry = useCallback(
    (entry: QuickActionEntry) => {
      const isActive =
        entry.status === 'running' ||
        entry.status === 'ready' ||
        entry.status === 'waiting';
      if (isActive) {
        onInspectEntry(entry);
      } else {
        onRunEntry(entry);
      }
      onClose();
    },
    [onInspectEntry, onRunEntry, onClose]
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
      if (e.key === 'ArrowDown' && entries.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        setFocusedIndex((prev) => (prev < 0 ? 0 : (prev + 1) % entries.length));
        return;
      }
      if (e.key === 'ArrowUp' && entries.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        setFocusedIndex((prev) =>
          prev < 0 ? entries.length - 1 : (prev - 1 + entries.length) % entries.length
        );
        return;
      }
      if (e.key === 'Enter' && focusedIndex >= 0 && entries[focusedIndex]) {
        e.preventDefault();
        e.stopPropagation();
        activateEntry(entries[focusedIndex]);
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [entries, focusedIndex, activateEntry, onClose]);

  return (
    <div
      ref={popoverRef}
      className="quick-actions-popover"
      role="dialog"
      aria-label={`${parentTitle} 快捷操作`}
      style={{ left: pos.left, top: pos.top }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="quick-actions-header">
        <span className="quick-actions-header-title" title={parentTitle}>
          <Icon name="bolt" color="#0071E3" />
          <span className="quick-actions-header-text">{parentTitle}</span>
          <span className="quick-actions-header-count">{entries.length}</span>
        </span>
        <div className="quick-actions-header-actions">
          {onQuickRunNew && (
            <button
              type="button"
              className="node-action-btn"
              title="基于此上下文临时运行一次"
              aria-label="临时运行一次"
              onClick={() => {
                onClose();
                onQuickRunNew();
              }}
            >
              <Icon name="add" />
            </button>
          )}
          <button
            type="button"
            className={`node-action-btn ${isExpandedOnCanvas ? 'accent' : ''}`}
            title={isExpandedOnCanvas ? '收起到胶囊' : '在画布中展开编辑'}
            aria-label={isExpandedOnCanvas ? '收起到胶囊' : '在画布中展开编辑'}
            onClick={() => {
              onToggleExpandOnCanvas();
              onClose();
            }}
          >
            <Icon
              name={isExpandedOnCanvas ? 'minus' : 'hierarchy'}
              color={isExpandedOnCanvas ? '#0071E3' : undefined}
            />
          </button>
        </div>
      </div>

      <div className="quick-actions-list" role="menu">
        {entries.map((entry, idx) => {
          const isFocused = idx === focusedIndex;
          const isActive =
            entry.status === 'running' ||
            entry.status === 'ready' ||
            entry.status === 'waiting';
          const isIdle = entry.status === 'idle';
          const metaText = entry.contextLabel || entry.detail;
          const editable = Boolean(onEditEntry && (canEditEntry ? canEditEntry(entry) : true));

          return (
            <div
              key={entry.id}
              className={`quick-action-row ${isFocused ? 'is-focused' : ''} ${isActive ? 'is-active' : ''}`}
              role="menuitem"
              onMouseEnter={() => setFocusedIndex(idx)}
              onClick={() => activateEntry(entry)}
            >
              <span className="quick-action-main">
                <Icon
                  name={entry.tool?.icon || 'command'}
                  color={isFocused || isActive ? '#0071E3' : undefined}
                />
                <span className="quick-action-text">
                  <span className="quick-action-title" title={entry.title}>
                    {entry.title}
                  </span>
                  {metaText && (
                    <span className="quick-action-meta" title={metaText}>
                      {metaText}
                    </span>
                  )}
                </span>
              </span>

              <span className="quick-action-right">
                {!isIdle && (
                  <span
                    className={`status-dot ${entry.status}`}
                    aria-hidden="true"
                  />
                )}
                <span
                  className="quick-action-row-actions"
                  onClick={(e) => e.stopPropagation()}
                >
                  {!isIdle && (
                    <button
                      type="button"
                      className="node-action-btn"
                      title="查看日志"
                      aria-label="查看日志"
                      onClick={() => {
                        onInspectEntry(entry);
                        onClose();
                      }}
                    >
                      <Icon name="terminal" />
                    </button>
                  )}
                  {editable && (
                    <button
                      type="button"
                      className="node-action-btn"
                      title="编辑参数"
                      aria-label="编辑参数"
                      onClick={() => {
                        onEditEntry?.(entry);
                        onClose();
                      }}
                    >
                      <Icon name="edit" />
                    </button>
                  )}
                  {isActive ? (
                    <button
                      type="button"
                      className="node-action-btn"
                      title="停止"
                      aria-label="停止"
                      onClick={() => {
                        onStopEntry(entry);
                      }}
                    >
                      <Icon name="stop" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="node-action-btn accent"
                      title="执行"
                      aria-label="执行"
                      onClick={() => {
                        onRunEntry(entry);
                        onClose();
                      }}
                    >
                      <Icon name="play" color="#0071E3" />
                    </button>
                  )}
                  {onDeleteEntry && (
                    <button
                      type="button"
                      className="node-action-btn danger"
                      title="删除"
                      aria-label="删除"
                      onClick={() => {
                        onDeleteEntry(entry);
                      }}
                    >
                      <Icon name="trash" />
                    </button>
                  )}
                </span>
              </span>
            </div>
          );
        })}
      </div>

      <div className="quick-actions-footer">
        {onQuickRunNew && (
          <button
            type="button"
            className="quick-actions-footer-btn"
            onClick={() => {
              onClose();
              onQuickRunNew();
            }}
          >
            <Icon name="bolt" color="#0071E3" />
            <span>临时运行一次…</span>
          </button>
        )}
        <button
          type="button"
          className="quick-actions-footer-btn"
          onClick={() => {
            onToggleExpandOnCanvas();
            onClose();
          }}
        >
          <Icon name={isExpandedOnCanvas ? 'minus' : 'hierarchy'} />
          <span>{isExpandedOnCanvas ? '收起快捷支线' : '在画布中展开'}</span>
        </button>
      </div>
    </div>
  );
};
