import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { InstalledTool, WorkflowNode } from '../types';
import { Icon } from './Icon';

interface Point {
  x: number;
  y: number;
}

function cross(o: Point, a: Point, b: Point): number {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

/**
 * Safe triangle test: checks whether pointer p lies inside triangle (a, b, c).
 */
function isPointInTriangle(p: Point, a: Point, b: Point, c: Point): boolean {
  const d1 = cross(p, a, b);
  const d2 = cross(p, b, c);
  const d3 = cross(p, c, a);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

const OPEN_DELAY_MS = 100;
const CLOSE_DELAY_MS = 220;

export interface ContextMenuProps {
  x: number;
  y: number;
  targetNode: WorkflowNode;
  tools: InstalledTool[];
  isRunning: boolean;
  canEditNode?: boolean;
  onSelectTool: (tool: InstalledTool) => void;
  onEditNode?: (node: WorkflowNode) => void;
  onRunNode: (nodeId: string) => void;
  onStopNode: (nodeId: string) => void;
  onDeleteNode: (nodeId: string) => void;
  onOpenToolsModal: () => void;
  onClose: () => void;
}

export const ContextMenu: React.FC<ContextMenuProps> = ({
  x,
  y,
  targetNode,
  tools,
  isRunning,
  canEditNode,
  onSelectTool,
  onEditNode,
  onRunNode,
  onStopNode,
  onDeleteNode,
  onOpenToolsModal,
  onClose,
}) => {
  const menuRef = useRef<HTMLDivElement>(null);
  const subMenuRef = useRef<HTMLDivElement>(null);

  const [activeCategory, setActiveCategory] = useState<string | null>(null);
  const [subMenuPos, setSubMenuPos] = useState<{ left: number; top: number; flipped: boolean }>({
    left: 0,
    top: 0,
    flipped: false,
  });

  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const lastPointerRef = useRef<Point>({ x, y });
  const triangleApexRef = useRef<Point>({ x, y });
  const pendingCategoryRef = useRef<{ category: string; el: HTMLElement } | null>(null);

  const categories = useMemo(() => {
    const grouped = new Map<string, InstalledTool[]>();
    for (const tool of tools) {
      const cat = tool.manifest.category;
      const list = grouped.get(cat) || [];
      list.push(tool);
      grouped.set(cat, list);
    }
    return Array.from(grouped.entries()).map(([name, items]) => ({ name, items }));
  }, [tools]);

  const activeCategoryItems = useMemo(() => {
    if (!activeCategory) return [];
    return categories.find((c) => c.name === activeCategory)?.items || [];
  }, [activeCategory, categories]);

  const clearTimers = () => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        menuRef.current?.contains(target) ||
        subMenuRef.current?.contains(target)
      ) {
        return;
      }
      onClose();
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('mousedown', handleOutside);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      clearTimers();
      window.removeEventListener('mousedown', handleOutside);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [onClose]);

  // Keep primary menu within viewport bounds
  const clampedPos = useMemo(() => {
    const menuWidth = 176;
    const menuHeight = Math.max(128, (categories.length + 4) * 36);
    const left = Math.min(x, window.innerWidth - menuWidth - 16);
    const top = Math.min(y, window.innerHeight - menuHeight - 16);
    return {
      left: Math.max(16, left),
      top: Math.max(16, top),
    };
  }, [x, y, categories.length]);

  const openCategoryNow = (category: string, anchorEl: HTMLElement) => {
    const rect = anchorEl.getBoundingClientRect();
    const subWidth = 176;
    const fitsRight = rect.right + 8 + subWidth <= window.innerWidth - 16;
    const left = fitsRight ? rect.right + 8 : Math.max(16, rect.left - subWidth - 8);
    const top = Math.min(
      Math.max(16, rect.top - 4),
      window.innerHeight - 240
    );
    setSubMenuPos({ left, top, flipped: !fitsRight });
    setActiveCategory(category);
  };

  const isCursorInSafeTriangle = (current: Point): boolean => {
    if (!activeCategory || !subMenuRef.current) return false;
    const subRect = subMenuRef.current.getBoundingClientRect();
    const apex = triangleApexRef.current;
    const edgeX = subMenuPos.flipped ? subRect.right : subRect.left;
    const topCorner: Point = { x: edgeX, y: subRect.top - 12 };
    const bottomCorner: Point = { x: edgeX, y: subRect.bottom + 12 };
    return isPointInTriangle(current, apex, topCorner, bottomCorner);
  };

  const handleParentMouseMove = (e: React.MouseEvent) => {
    const current: Point = { x: e.clientX, y: e.clientY };

    if (activeCategory && subMenuRef.current) {
      const inTriangle = isCursorInSafeTriangle(current);
      if (!inTriangle) {
        triangleApexRef.current = lastPointerRef.current;
        if (pendingCategoryRef.current) {
          const pending = pendingCategoryRef.current;
          pendingCategoryRef.current = null;
          clearTimers();
          openTimerRef.current = window.setTimeout(() => {
            openCategoryNow(pending.category, pending.el);
          }, OPEN_DELAY_MS);
        }
      }
    } else {
      triangleApexRef.current = current;
    }

    lastPointerRef.current = current;
  };

  const handleCategoryEnter = (category: string, e: React.MouseEvent<HTMLButtonElement>) => {
    const el = e.currentTarget;
    const current: Point = { x: e.clientX, y: e.clientY };

    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }

    if (activeCategory === category) {
      pendingCategoryRef.current = null;
      return;
    }

    // If moving toward the open submenu inside the safe triangle, defer switching
    if (activeCategory && isCursorInSafeTriangle(current)) {
      pendingCategoryRef.current = { category, el };
      return;
    }

    pendingCategoryRef.current = null;
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
    }
    triangleApexRef.current = current;
    openTimerRef.current = window.setTimeout(() => {
      openCategoryNow(category, el);
    }, OPEN_DELAY_MS);
  };

  const handleNonCategoryEnter = (e: React.MouseEvent) => {
    const current: Point = { x: e.clientX, y: e.clientY };
    if (activeCategory && isCursorInSafeTriangle(current)) {
      return;
    }
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (activeCategory && closeTimerRef.current === null) {
      closeTimerRef.current = window.setTimeout(() => {
        setActiveCategory(null);
      }, CLOSE_DELAY_MS);
    }
  };

  const handleMenuLeave = () => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (activeCategory) {
      closeTimerRef.current = window.setTimeout(() => {
        setActiveCategory(null);
      }, CLOSE_DELAY_MS);
    }
  };

  const handleSubMenuEnter = () => {
    pendingCategoryRef.current = null;
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const handleSubMenuLeave = () => {
    closeTimerRef.current = window.setTimeout(() => {
      setActiveCategory(null);
    }, CLOSE_DELAY_MS);
  };

  return (
    <>
      <div
        ref={menuRef}
        className="context-menu"
        style={{ left: clampedPos.left, top: clampedPos.top }}
        onMouseMove={handleParentMouseMove}
        onMouseLeave={handleMenuLeave}
      >
        {categories.length === 0 ? (
          <button
            type="button"
            className="context-menu-item"
            onClick={() => {
              onClose();
              onOpenToolsModal();
            }}
          >
            <span className="context-menu-item-left">
              <Icon name="download" />
              <span className="context-menu-item-label">安装 CLI 工具</span>
            </span>
          </button>
        ) : (
          categories.map((cat) => (
            <button
              key={cat.name}
              type="button"
              className={`context-menu-item ${activeCategory === cat.name ? 'is-active' : ''}`}
              onMouseEnter={(e) => handleCategoryEnter(cat.name, e)}
              onClick={(e) => openCategoryNow(cat.name, e.currentTarget)}
            >
              <span className="context-menu-item-left">
                <Icon name={cat.items[0]?.manifest.icon || 'command'} />
                <span className="context-menu-item-label">{cat.name}</span>
              </span>
              <Icon name="chevron-right" color="#6A6A6A" />
            </button>
          ))
        )}

        {targetNode.kind === 'tool' && (
          <>
            <div className="context-menu-spacer" />
            {canEditNode && onEditNode && (
              <button
                type="button"
                className="context-menu-item"
                onMouseEnter={handleNonCategoryEnter}
                onClick={() => {
                  onEditNode(targetNode);
                  onClose();
                }}
              >
                <span className="context-menu-item-left">
                  <Icon name="edit" />
                  <span className="context-menu-item-label">编辑</span>
                </span>
              </button>
            )}
            {isRunning ? (
              <button
                type="button"
                className="context-menu-item"
                onMouseEnter={handleNonCategoryEnter}
                onClick={() => {
                  onStopNode(targetNode.id);
                  onClose();
                }}
              >
                <span className="context-menu-item-left">
                  <Icon name="stop" />
                  <span className="context-menu-item-label">停止</span>
                </span>
              </button>
            ) : (
              <button
                type="button"
                className="context-menu-item"
                onMouseEnter={handleNonCategoryEnter}
                onClick={() => {
                  onRunNode(targetNode.id);
                  onClose();
                }}
              >
                <span className="context-menu-item-left">
                  <Icon name="play" />
                  <span className="context-menu-item-label">执行</span>
                </span>
              </button>
            )}

            <button
              type="button"
              className="context-menu-item is-danger"
              onMouseEnter={handleNonCategoryEnter}
              onClick={() => {
                onDeleteNode(targetNode.id);
                onClose();
              }}
            >
              <span className="context-menu-item-left">
                <Icon name="trash" color="#D70015" />
                <span className="context-menu-item-label">删除</span>
              </span>
            </button>
          </>
        )}
      </div>

      {activeCategory && activeCategoryItems.length > 0 && (
        <div
          ref={subMenuRef}
          className="context-menu"
          style={{ left: subMenuPos.left, top: subMenuPos.top }}
          onMouseEnter={handleSubMenuEnter}
          onMouseLeave={handleSubMenuLeave}
        >
          {activeCategoryItems.map((tool) => (
            <button
              key={tool.manifest.id}
              type="button"
              className="context-menu-item"
              onClick={() => {
                onSelectTool(tool);
                onClose();
              }}
            >
              <span className="context-menu-item-left">
                <Icon name={tool.manifest.icon} />
                <span className="context-menu-item-label">{tool.manifest.name}</span>
              </span>
            </button>
          ))}
        </div>
      )}
    </>
  );
};
