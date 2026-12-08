import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { InstalledTool, NodeRunStatus, ToolParamField, WorkflowNode } from '../types';
import { formatToolMeta, renderCommandPreview } from '../preview';
import {
  getCopyShortcutLabel,
  getCutShortcutLabel,
  getDeleteShortcutLabel,
  getNewRunShortcutLabel,
  getPasteShortcutLabel,
  NEW_RUN_ARIA_KEYSHORTCUTS,
} from '../shortcuts';
import { Icon } from './Icon';

interface Point {
  x: number;
  y: number;
}

type PrimaryMenuItem =
  | { kind: 'install-tools'; id: string }
  | { kind: 'category'; id: string; category: string; items: InstalledTool[] }
  | { kind: 'edit-inputs'; id: string }
  | { kind: 'start-run'; id: string }
  | { kind: 'continue'; id: string }
  | { kind: 'external'; id: string }
  | { kind: 'edit'; id: string }
  | { kind: 'stop'; id: string }
  | { kind: 'run'; id: string }
  | { kind: 'toggle-pause'; id: string }
  | { kind: 'copy'; id: string }
  | { kind: 'cut'; id: string }
  | { kind: 'paste'; id: string }
  | { kind: 'delete'; id: string };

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
const PREVIEW_OPEN_DELAY_MS = 300;
const PREVIEW_SWITCH_DELAY_MS = 80;
const PREVIEW_WIDTH = 280;

export interface ContextMenuProps {
  x: number;
  y: number;
  targetNode: WorkflowNode;
  parentContext?: Record<string, string>;
  workflowInputs?: ToolParamField[];
  inputValues?: Record<string, unknown>;
  tools: InstalledTool[];
  nodeStatus?: NodeRunStatus;
  hasChildren?: boolean;
  externalUrl?: string;
  isRunning: boolean;
  canEditNode?: boolean;
  canPaste?: boolean;
  isMultiSelect?: boolean;
  multiSelectToolCount?: number;
  openedByKeyboard?: boolean;
  onSelectTool: (tool: InstalledTool) => void;
  onEditNode?: (node: WorkflowNode) => void;
  onEditInputs?: () => void;
  onStartRun?: () => void;
  onRunNode: (nodeId: string) => void;
  onContinueNode?: (nodeId: string) => void;
  onStopNode: (nodeId: string) => void;
  onTogglePauseAfter?: (node: WorkflowNode) => void;
  onOpenExternal?: (url: string) => void;
  onCopyNodes?: () => void;
  onCutNodes?: () => void;
  onPasteNodes?: (parentId: string) => void;
  onDeleteNode: (nodeId: string) => void;
  onDeleteSelectedNodes?: () => void;
  onOpenToolsModal: () => void;
  onClose: () => void;
}

export const ContextMenu: React.FC<ContextMenuProps> = ({
  x,
  y,
  targetNode,
  parentContext,
  workflowInputs,
  inputValues,
  tools,
  nodeStatus = 'idle',
  hasChildren = false,
  externalUrl,
  isRunning,
  canEditNode,
  canPaste = false,
  isMultiSelect = false,
  multiSelectToolCount = 0,
  openedByKeyboard = false,
  onSelectTool,
  onEditNode,
  onEditInputs,
  onStartRun,
  onRunNode,
  onContinueNode,
  onStopNode,
  onTogglePauseAfter,
  onOpenExternal,
  onCopyNodes,
  onCutNodes,
  onPasteNodes,
  onDeleteNode,
  onDeleteSelectedNodes,
  onOpenToolsModal,
  onClose,
}) => {
  const menuRef = useRef<HTMLDivElement>(null);
  const subMenuRef = useRef<HTMLDivElement>(null);
  const primaryItemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const subItemRefs = useRef<(HTMLButtonElement | null)[]>([]);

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

  const primaryItems = useMemo<PrimaryMenuItem[]>(() => {
    const items: PrimaryMenuItem[] = [];
    if (isMultiSelect) {
      if (multiSelectToolCount > 0) {
        if (onCopyNodes) {
          items.push({ kind: 'copy', id: 'copy' });
        }
        if (onCutNodes) {
          items.push({ kind: 'cut', id: 'cut' });
        }
        if (onDeleteSelectedNodes) {
          items.push({ kind: 'delete', id: 'delete' });
        }
      }
      return items;
    }

    if (categories.length === 0) {
      items.push({ kind: 'install-tools', id: 'install-tools' });
    } else {
      for (const cat of categories) {
        items.push({
          kind: 'category',
          id: `cat:${cat.name}`,
          category: cat.name,
          items: cat.items,
        });
      }
    }

    if (targetNode.kind === 'root') {
      if (onEditInputs) {
        items.push({ kind: 'edit-inputs', id: 'edit-inputs' });
      }
      if (onStartRun) {
        items.push({ kind: 'start-run', id: 'start-run' });
      }
      if (canPaste && onPasteNodes) {
        items.push({ kind: 'paste', id: 'paste' });
      }
    }

    if (targetNode.kind === 'tool') {
      const canContinue =
        nodeStatus !== 'running' &&
        Boolean(onContinueNode) &&
        (nodeStatus === 'waiting' ||
          ((nodeStatus === 'success' || nodeStatus === 'ready') && hasChildren) ||
          nodeStatus === 'failed' ||
          nodeStatus === 'stopped');

      if (canContinue) {
        items.push({ kind: 'continue', id: 'continue' });
      }
      if (externalUrl && onOpenExternal) {
        items.push({ kind: 'external', id: 'external' });
      }
      if (canEditNode && onEditNode) {
        items.push({ kind: 'edit', id: 'edit' });
      }
      if (isRunning) {
        items.push({ kind: 'stop', id: 'stop' });
      } else {
        items.push({ kind: 'run', id: 'run' });
      }
      if (onTogglePauseAfter) {
        items.push({ kind: 'toggle-pause', id: 'toggle-pause' });
      }
      if (onCopyNodes) {
        items.push({ kind: 'copy', id: 'copy' });
      }
      if (onCutNodes) {
        items.push({ kind: 'cut', id: 'cut' });
      }
      if (canPaste && onPasteNodes) {
        items.push({ kind: 'paste', id: 'paste' });
      }
      items.push({ kind: 'delete', id: 'delete' });
    }
    return items;
  }, [
    isMultiSelect,
    multiSelectToolCount,
    categories,
    targetNode.kind,
    nodeStatus,
    hasChildren,
    externalUrl,
    canEditNode,
    canPaste,
    onEditNode,
    onEditInputs,
    onStartRun,
    onContinueNode,
    onOpenExternal,
    onTogglePauseAfter,
    onCopyNodes,
    onCutNodes,
    onPasteNodes,
    onDeleteSelectedNodes,
    isRunning,
  ]);

  const [activeCategory, setActiveCategory] = useState<string | null>(null);
  const [focusedColumn, setFocusedColumn] = useState<'primary' | 'sub'>('primary');
  const [primaryIndex, setPrimaryIndex] = useState<number>(() =>
    openedByKeyboard && primaryItems.length > 0 ? 0 : -1
  );
  const [subIndex, setSubIndex] = useState<number>(0);
  const [subMenuPos, setSubMenuPos] = useState<{ left: number; top: number; flipped: boolean }>({
    left: 0,
    top: 0,
    flipped: false,
  });
  const [previewTool, setPreviewTool] = useState<InstalledTool | null>(null);
  const [previewPos, setPreviewPos] = useState<{ left: number; top: number }>({
    left: 0,
    top: 0,
  });

  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const previewTimerRef = useRef<number | null>(null);
  const previewOpenRef = useRef(false);
  const lastPointerRef = useRef<Point>({ x, y });
  const triangleApexRef = useRef<Point>({ x, y });
  const pendingCategoryRef = useRef<{ category: string; el: HTMLElement; index: number } | null>(
    null
  );

  previewOpenRef.current = previewTool !== null;

  const activeCategoryItems = useMemo(() => {
    if (!activeCategory) return [];
    return categories.find((c) => c.name === activeCategory)?.items || [];
  }, [activeCategory, categories]);

  const clearPreviewTimer = useCallback(() => {
    if (previewTimerRef.current !== null) {
      window.clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
  }, []);

  const hidePreview = useCallback(() => {
    clearPreviewTimer();
    setPreviewTool(null);
  }, [clearPreviewTimer]);

  const clearTimers = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    clearPreviewTimer();
  }, [clearPreviewTimer]);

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
    window.addEventListener('mousedown', handleOutside);
    return () => {
      clearTimers();
      window.removeEventListener('mousedown', handleOutside);
    };
  }, [clearTimers, onClose]);

  // Keep primary menu within viewport bounds
  const clampedPos = useMemo(() => {
    const menuWidth = 176;
    const menuHeight = Math.max(48, primaryItems.length * 32 + 16);
    const left = Math.min(x, window.innerWidth - menuWidth - 16);
    const top = Math.min(y, window.innerHeight - menuHeight - 16);
    return {
      left: Math.max(16, left),
      top: Math.max(16, top),
    };
  }, [x, y, primaryItems.length]);

  const openCategoryNow = useCallback(
    (category: string, anchorEl: HTMLElement) => {
      const rect = anchorEl.getBoundingClientRect();
      const subWidth = 176;
      const itemCount = categories.find((c) => c.name === category)?.items.length ?? 1;
      const subHeight = Math.max(40, itemCount * 32 + 8);
      const fitsRight = rect.right + 8 + subWidth <= window.innerWidth - 16;
      const left = fitsRight ? rect.right + 8 : Math.max(16, rect.left - subWidth - 8);
      const top = Math.min(
        Math.max(16, rect.top - 4),
        Math.max(16, window.innerHeight - subHeight - 16)
      );
      hidePreview();
      setSubMenuPos({ left, top, flipped: !fitsRight });
      setActiveCategory(category);
    },
    [categories, hidePreview]
  );

  const syncSubmenuForPrimaryIndex = useCallback(
    (idx: number) => {
      clearTimers();
      pendingCategoryRef.current = null;
      const item = primaryItems[idx];
      if (item?.kind === 'category' && item.items.length > 0) {
        const el = primaryItemRefs.current[idx];
        if (el) {
          openCategoryNow(item.category, el);
        }
      } else {
        hidePreview();
        setActiveCategory(null);
      }
    },
    [clearTimers, hidePreview, openCategoryNow, primaryItems]
  );

  // When opened via Tab, immediately open the first category's submenu if applicable
  useLayoutEffect(() => {
    if (!openedByKeyboard) return;
    if (primaryItems[0]?.kind === 'category' && primaryItems[0].items.length > 0) {
      const el = primaryItemRefs.current[0];
      if (el) {
        openCategoryNow(primaryItems[0].category, el);
      }
    }
  }, [openedByKeyboard, primaryItems, openCategoryNow]);

  const activatePrimaryItem = useCallback(
    (idx: number) => {
      const item = primaryItems[idx];
      if (!item) return;
      switch (item.kind) {
        case 'install-tools':
          onClose();
          onOpenToolsModal();
          break;
        case 'category':
          if (item.items.length > 0) {
            clearTimers();
            pendingCategoryRef.current = null;
            if (activeCategory !== item.category) {
              const el = primaryItemRefs.current[idx];
              if (el) {
                openCategoryNow(item.category, el);
              }
            }
            setFocusedColumn('sub');
            setSubIndex(0);
          }
          break;
        case 'edit-inputs':
          onEditInputs?.();
          onClose();
          break;
        case 'start-run':
          onStartRun?.();
          onClose();
          break;
        case 'continue':
          onContinueNode?.(targetNode.id);
          onClose();
          break;
        case 'external':
          if (externalUrl) {
            onOpenExternal?.(externalUrl);
          }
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
      primaryItems,
      activeCategory,
      clearTimers,
      openCategoryNow,
      onClose,
      onOpenToolsModal,
      onEditInputs,
      onStartRun,
      onContinueNode,
      onOpenExternal,
      externalUrl,
      onEditNode,
      onStopNode,
      onRunNode,
      onTogglePauseAfter,
      onCopyNodes,
      onCutNodes,
      onPasteNodes,
      onDeleteNode,
      onDeleteSelectedNodes,
      isMultiSelect,
      targetNode,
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

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        clearTimers();
        pendingCategoryRef.current = null;

        if (focusedColumn === 'sub') {
          if (activeCategoryItems.length > 0) {
            setSubIndex((prev) => (prev + 1) % activeCategoryItems.length);
          }
        } else if (primaryItems.length > 0) {
          const next = primaryIndex < 0 ? 0 : (primaryIndex + 1) % primaryItems.length;
          setPrimaryIndex(next);
          syncSubmenuForPrimaryIndex(next);
        }
        return;
      }

      if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        clearTimers();
        pendingCategoryRef.current = null;

        if (focusedColumn === 'sub') {
          if (activeCategoryItems.length > 0) {
            setSubIndex(
              (prev) => (prev - 1 + activeCategoryItems.length) % activeCategoryItems.length
            );
          }
        } else if (primaryItems.length > 0) {
          const next =
            primaryIndex < 0
              ? primaryItems.length - 1
              : (primaryIndex - 1 + primaryItems.length) % primaryItems.length;
          setPrimaryIndex(next);
          syncSubmenuForPrimaryIndex(next);
        }
        return;
      }

      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        e.stopPropagation();
        clearTimers();
        pendingCategoryRef.current = null;

        const enterSubKey = subMenuPos.flipped ? 'ArrowLeft' : 'ArrowRight';
        const exitSubKey = subMenuPos.flipped ? 'ArrowRight' : 'ArrowLeft';

        if (e.key === enterSubKey) {
          if (focusedColumn === 'primary' && primaryItems.length > 0) {
            const idx = primaryIndex < 0 ? 0 : primaryIndex;
            const item = primaryItems[idx];
            if (item?.kind === 'category' && item.items.length > 0) {
              setPrimaryIndex(idx);
              if (activeCategory !== item.category) {
                const el = primaryItemRefs.current[idx];
                if (el) openCategoryNow(item.category, el);
              }
              setFocusedColumn('sub');
              setSubIndex(0);
            }
          }
        } else if (e.key === exitSubKey) {
          if (focusedColumn === 'sub') {
            hidePreview();
            setFocusedColumn('primary');
          }
        }
        return;
      }

      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        clearTimers();
        pendingCategoryRef.current = null;

        if (focusedColumn === 'sub') {
          const tool = activeCategoryItems[subIndex];
          if (tool) {
            hidePreview();
            onSelectTool(tool);
            onClose();
          }
        } else if (primaryIndex >= 0) {
          activatePrimaryItem(primaryIndex);
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [
    focusedColumn,
    primaryIndex,
    subIndex,
    primaryItems,
    activeCategory,
    activeCategoryItems,
    subMenuPos.flipped,
    clearTimers,
    hidePreview,
    openCategoryNow,
    syncSubmenuForPrimaryIndex,
    activatePrimaryItem,
    onSelectTool,
    onClose,
  ]);

  const computePreviewPos = useCallback(
    (itemEl: HTMLElement): { left: number; top: number } => {
      const itemRect = itemEl.getBoundingClientRect();
      const subRect = subMenuRef.current?.getBoundingClientRect() ?? itemRect;
      const menuRect = menuRef.current?.getBoundingClientRect();
      const margin = 16;
      const gap = 8;
      const estHeight = 132;
      const sideTop = Math.min(
        Math.max(margin, itemRect.top - 4),
        window.innerHeight - estHeight - margin
      );

      if (!subMenuPos.flipped && subRect.right + gap + PREVIEW_WIDTH <= window.innerWidth - margin) {
        return { left: subRect.right + gap, top: sideTop };
      }
      if (subMenuPos.flipped && subRect.left - PREVIEW_WIDTH - gap >= margin) {
        return { left: subRect.left - PREVIEW_WIDTH - gap, top: sideTop };
      }
      if (!subMenuPos.flipped && menuRect && menuRect.left - PREVIEW_WIDTH - gap >= margin) {
        return { left: menuRect.left - PREVIEW_WIDTH - gap, top: sideTop };
      }
      if (
        subMenuPos.flipped &&
        menuRect &&
        menuRect.right + gap + PREVIEW_WIDTH <= window.innerWidth - margin
      ) {
        return { left: menuRect.right + gap, top: sideTop };
      }

      const fallbackLeft = Math.min(
        Math.max(margin, subRect.left),
        window.innerWidth - PREVIEW_WIDTH - margin
      );
      if (subRect.bottom + gap + estHeight <= window.innerHeight - margin) {
        return { left: fallbackLeft, top: subRect.bottom + gap };
      }
      return { left: fallbackLeft, top: Math.max(margin, subRect.top - estHeight - gap) };
    },
    [subMenuPos.flipped]
  );

  const schedulePreview = useCallback(
    (tool: InstalledTool, itemEl: HTMLElement) => {
      clearPreviewTimer();
      const delay = previewOpenRef.current ? PREVIEW_SWITCH_DELAY_MS : PREVIEW_OPEN_DELAY_MS;
      previewTimerRef.current = window.setTimeout(() => {
        setPreviewPos(computePreviewPos(itemEl));
        setPreviewTool(tool);
      }, delay);
    },
    [clearPreviewTimer, computePreviewPos]
  );

  useEffect(() => {
    if (!activeCategory || focusedColumn !== 'sub') {
      hidePreview();
      return;
    }
    const tool = activeCategoryItems[subIndex];
    const itemEl = subItemRefs.current[subIndex];
    if (tool && itemEl) {
      schedulePreview(tool, itemEl);
    } else {
      hidePreview();
    }
  }, [activeCategory, focusedColumn, subIndex, activeCategoryItems, schedulePreview, hidePreview]);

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
          setFocusedColumn('primary');
          setPrimaryIndex(pending.index);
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

  const handleCategoryEnter = (
    category: string,
    index: number,
    e: React.MouseEvent<HTMLButtonElement>
  ) => {
    const el = e.currentTarget;
    const current: Point = { x: e.clientX, y: e.clientY };

    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }

    if (activeCategory === category) {
      pendingCategoryRef.current = null;
      setFocusedColumn('primary');
      setPrimaryIndex(index);
      return;
    }

    // If moving toward the open submenu inside the safe triangle, defer switching
    if (activeCategory && isCursorInSafeTriangle(current)) {
      pendingCategoryRef.current = { category, el, index };
      return;
    }

    pendingCategoryRef.current = null;
    setFocusedColumn('primary');
    setPrimaryIndex(index);
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
    }
    triangleApexRef.current = current;
    openTimerRef.current = window.setTimeout(() => {
      openCategoryNow(category, el);
    }, OPEN_DELAY_MS);
  };

  const handleNonCategoryEnter = (index: number, e: React.MouseEvent) => {
    const current: Point = { x: e.clientX, y: e.clientY };
    if (activeCategory && isCursorInSafeTriangle(current)) {
      return;
    }
    setFocusedColumn('primary');
    setPrimaryIndex(index);
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (activeCategory && closeTimerRef.current === null) {
      closeTimerRef.current = window.setTimeout(() => {
        hidePreview();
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
        hidePreview();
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
    hidePreview();
    closeTimerRef.current = window.setTimeout(() => {
      setActiveCategory(null);
    }, CLOSE_DELAY_MS);
  };

  const firstToolActionIndex = useMemo(
    () =>
      primaryItems.findIndex(
        (item) => item.kind !== 'category' && item.kind !== 'install-tools'
      ),
    [primaryItems]
  );

  const previewMeta = useMemo(
    () => (previewTool ? formatToolMeta(previewTool.manifest, parentContext) : ''),
    [previewTool, parentContext]
  );

  const previewCommand = useMemo(
    () =>
      previewTool
        ? renderCommandPreview(
            previewTool.manifest,
            parentContext,
            undefined,
            workflowInputs,
            inputValues
          )
        : '',
    [previewTool, parentContext, workflowInputs, inputValues]
  );

  return (
    <>
      <div
        ref={menuRef}
        className="context-menu"
        style={{ left: clampedPos.left, top: clampedPos.top }}
        onMouseMove={handleParentMouseMove}
        onMouseLeave={handleMenuLeave}
      >
        {primaryItems.map((item, idx) => {
          const isFocused = focusedColumn === 'primary' && primaryIndex === idx;
          const isActiveParent =
            item.kind === 'category' &&
            activeCategory === item.category &&
            focusedColumn === 'sub';
          const stateClass = isFocused ? 'is-focused' : isActiveParent ? 'is-active' : '';

          const showSpacer = !isMultiSelect && idx === firstToolActionIndex;

          if (item.kind === 'install-tools') {
            return (
              <React.Fragment key={item.id}>
                {showSpacer && <div className="context-menu-spacer" />}
                <button
                  ref={(el) => {
                    primaryItemRefs.current[idx] = el;
                  }}
                  type="button"
                  className={`context-menu-item ${stateClass}`}
                  onMouseEnter={(e) => handleNonCategoryEnter(idx, e)}
                  onClick={() => activatePrimaryItem(idx)}
                >
                  <span className="context-menu-item-left">
                    <Icon name="download" color={isFocused ? '#0071E3' : undefined} />
                    <span className="context-menu-item-label">安装 CLI 工具</span>
                  </span>
                </button>
              </React.Fragment>
            );
          }

          if (item.kind === 'category') {
            return (
              <button
                key={item.id}
                ref={(el) => {
                  primaryItemRefs.current[idx] = el;
                }}
                type="button"
                className={`context-menu-item ${stateClass}`}
                onMouseEnter={(e) => handleCategoryEnter(item.category, idx, e)}
                onClick={(e) => {
                  setFocusedColumn('primary');
                  setPrimaryIndex(idx);
                  openCategoryNow(item.category, e.currentTarget);
                }}
              >
                <span className="context-menu-item-left">
                  <Icon
                    name={item.items[0]?.manifest.icon || 'command'}
                    color={isFocused ? '#0071E3' : undefined}
                  />
                  <span className="context-menu-item-label">{item.category}</span>
                </span>
                <Icon name="chevron-right" color={isFocused ? '#0071E3' : '#6A6A6A'} />
              </button>
            );
          }

          const iconName =
            item.kind === 'edit-inputs'
              ? 'settings'
              : item.kind === 'start-run'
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
                            : item.kind === 'copy'
                              ? 'copy'
                              : item.kind === 'cut'
                                ? 'cut'
                                : item.kind === 'paste'
                                  ? 'paste'
                                  : 'trash';
          const label =
            item.kind === 'edit-inputs'
              ? '配置输入'
              : item.kind === 'start-run'
                ? '新一轮'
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
            item.kind === 'start-run'
              ? `新一轮 (${getNewRunShortcutLabel()})`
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
          const isAccent = item.kind === 'continue' && nodeStatus === 'waiting';

          return (
            <React.Fragment key={item.id}>
              {showSpacer && <div className="context-menu-spacer" />}
              <button
                ref={(el) => {
                  primaryItemRefs.current[idx] = el;
                }}
                type="button"
                className={`context-menu-item ${isDanger ? 'is-danger' : ''} ${isAccent ? 'is-accent' : ''} ${stateClass}`}
                title={itemTitle}
                aria-keyshortcuts={item.kind === 'start-run' ? NEW_RUN_ARIA_KEYSHORTCUTS : undefined}
                onMouseEnter={(e) => handleNonCategoryEnter(idx, e)}
                onClick={() => activatePrimaryItem(idx)}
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

      {activeCategory && activeCategoryItems.length > 0 && (
        <div
          ref={subMenuRef}
          className="context-menu"
          style={{ left: subMenuPos.left, top: subMenuPos.top }}
          onMouseEnter={handleSubMenuEnter}
          onMouseLeave={handleSubMenuLeave}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              hidePreview();
            }
          }}
        >
          {activeCategoryItems.map((tool, idx) => {
            const isFocused = focusedColumn === 'sub' && subIndex === idx;
            return (
              <button
                key={tool.manifest.id}
                ref={(el) => {
                  subItemRefs.current[idx] = el;
                }}
                type="button"
                className={`context-menu-item ${isFocused ? 'is-focused' : ''}`}
                onMouseEnter={() => {
                  setFocusedColumn('sub');
                  setSubIndex(idx);
                }}
                onFocus={() => {
                  setFocusedColumn('sub');
                  setSubIndex(idx);
                }}
                onClick={() => {
                  hidePreview();
                  onSelectTool(tool);
                  onClose();
                }}
              >
                <span className="context-menu-item-left">
                  <Icon
                    name={tool.manifest.icon}
                    color={isFocused ? '#0071E3' : undefined}
                  />
                  <span className="context-menu-item-label">{tool.manifest.name}</span>
                </span>
              </button>
            );
          })}
        </div>
      )}

      {activeCategory && previewTool && (
        <div
          className="context-menu-preview"
          role="tooltip"
          style={{ left: previewPos.left, top: previewPos.top }}
        >
          <div className="context-menu-preview-meta">{previewMeta}</div>
          {previewTool.manifest.description && (
            <p className="context-menu-preview-desc">{previewTool.manifest.description}</p>
          )}
          <div className="context-menu-preview-command">$ {previewCommand}</div>
        </div>
      )}
    </>
  );
};
