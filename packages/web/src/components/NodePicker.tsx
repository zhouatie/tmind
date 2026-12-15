import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { InstalledTool, ToolParamField } from '../types';
import { formatToolMeta, renderCommandPreview } from '../preview';
import {
  readRecentToolIds,
  recordRecentToolId,
  searchTools,
  splitHighlightSegments,
  type HighlightRange,
} from '../tool-search';
import { Icon } from './Icon';

const PICKER_WIDTH = 280;
const PICKER_EST_MAX_HEIGHT = 360;
const PREVIEW_WIDTH = 280;
const PREVIEW_OPEN_DELAY_MS = 300;
const PREVIEW_SWITCH_DELAY_MS = 80;
const VIEWPORT_MARGIN = 16;
const ANCHOR_GAP = 12;

export interface PickerAnchorRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface NodePickerProps {
  x: number;
  y: number;
  anchorRect?: PickerAnchorRect;
  mode?: 'add' | 'quick-run';
  tools: InstalledTool[];
  parentContext?: Record<string, string>;
  workflowInputs?: ToolParamField[];
  inputValues?: Record<string, unknown>;
  onSelectTool: (tool: InstalledTool) => void;
  onQuickRunTool?: (tool: InstalledTool) => void;
  onOpenToolsModal: () => void;
  onClose: (options?: { restoreFocus?: boolean }) => void;
}

function renderHighlightedText(text: string, ranges: HighlightRange[]): React.ReactNode {
  if (!ranges.length) return text;
  return splitHighlightSegments(text, ranges).map((seg, idx) =>
    seg.highlighted ? (
      <mark key={idx} className="node-picker-mark">
        {seg.text}
      </mark>
    ) : (
      <React.Fragment key={idx}>{seg.text}</React.Fragment>
    )
  );
}

export const NodePicker: React.FC<NodePickerProps> = ({
  x,
  y,
  anchorRect,
  mode = 'add',
  tools,
  parentContext,
  workflowInputs,
  inputValues,
  onSelectTool,
  onQuickRunTool,
  onOpenToolsModal,
  onClose,
}) => {
  const pickerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<(HTMLElement | null)[]>([]);
  const composingRef = useRef(false);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const previewTimerRef = useRef<number | null>(null);
  const previewOpenRef = useRef(false);
  const suppressPreviewRef = useRef(true);

  const [query, setQuery] = useState('');
  const [recentIds] = useState<string[]>(() => readRecentToolIds());
  const [activeIndex, setActiveIndex] = useState(0);
  const [pos, setPos] = useState<{ left: number; top: number; flipped: boolean }>(() => {
    const fitsRight = anchorRect
      ? anchorRect.right + ANCHOR_GAP + PICKER_WIDTH <= window.innerWidth - VIEWPORT_MARGIN
      : x + PICKER_WIDTH <= window.innerWidth - VIEWPORT_MARGIN;
    const rawLeft = anchorRect
      ? fitsRight
        ? anchorRect.right + ANCHOR_GAP
        : anchorRect.left - PICKER_WIDTH - ANCHOR_GAP
      : x;
    const rawTop = anchorRect ? anchorRect.top : y;
    return {
      left: Math.min(
        Math.max(VIEWPORT_MARGIN, rawLeft),
        Math.max(VIEWPORT_MARGIN, window.innerWidth - PICKER_WIDTH - VIEWPORT_MARGIN)
      ),
      top: Math.min(
        Math.max(VIEWPORT_MARGIN, rawTop),
        Math.max(VIEWPORT_MARGIN, window.innerHeight - PICKER_EST_MAX_HEIGHT - VIEWPORT_MARGIN)
      ),
      flipped: !fitsRight,
    };
  });

  const [previewTool, setPreviewTool] = useState<InstalledTool | null>(null);
  const [previewPos, setPreviewPos] = useState<{ left: number; top: number }>({
    left: 0,
    top: 0,
  });

  previewOpenRef.current = previewTool !== null;

  const results = useMemo(
    () => searchTools(tools, query, recentIds),
    [tools, query, recentIds]
  );

  const isInstallFallback = tools.length === 0;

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

  // Focus search input immediately on mount
  useLayoutEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, []);

  // Re-clamp top/left once actual rendered picker height is known
  useLayoutEffect(() => {
    const el = pickerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const actualHeight = rect.height || PICKER_EST_MAX_HEIGHT;
    const actualWidth = rect.width || PICKER_WIDTH;

    const fitsRight = anchorRect
      ? anchorRect.right + ANCHOR_GAP + actualWidth <= window.innerWidth - VIEWPORT_MARGIN
      : x + actualWidth <= window.innerWidth - VIEWPORT_MARGIN;
    const rawLeft = anchorRect
      ? fitsRight
        ? anchorRect.right + ANCHOR_GAP
        : anchorRect.left - actualWidth - ANCHOR_GAP
      : x;
    const rawTop = anchorRect ? anchorRect.top : y;

    const nextLeft = Math.min(
      Math.max(VIEWPORT_MARGIN, rawLeft),
      Math.max(VIEWPORT_MARGIN, window.innerWidth - actualWidth - VIEWPORT_MARGIN)
    );
    const nextTop = Math.min(
      Math.max(VIEWPORT_MARGIN, rawTop),
      Math.max(VIEWPORT_MARGIN, window.innerHeight - actualHeight - VIEWPORT_MARGIN)
    );

    setPos((prev) =>
      prev.left === nextLeft && prev.top === nextTop && prev.flipped === !fitsRight
        ? prev
        : { left: nextLeft, top: nextTop, flipped: !fitsRight }
    );
  }, [anchorRect, x, y, results.length, isInstallFallback]);

  // Reset active highlight to first result whenever query or tool list changes
  useEffect(() => {
    setActiveIndex(0);
  }, [query, tools]);

  // Keep activeIndex in bounds
  const safeActiveIndex =
    results.length > 0 ? Math.min(activeIndex, results.length - 1) : -1;

  // Close on outside click
  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (pickerRef.current?.contains(target)) {
        return;
      }
      onClose();
    };
    window.addEventListener('mousedown', handleOutside);
    return () => {
      clearPreviewTimer();
      window.removeEventListener('mousedown', handleOutside);
    };
  }, [clearPreviewTimer, onClose]);

  const selectTool = useCallback(
    (tool: InstalledTool, asQuickRun = false) => {
      hidePreview();
      recordRecentToolId(tool.manifest.id);
      if ((asQuickRun || mode === 'quick-run') && onQuickRunTool) {
        onQuickRunTool(tool);
      } else {
        onSelectTool(tool);
      }
      onClose();
    },
    [hidePreview, mode, onQuickRunTool, onSelectTool, onClose]
  );

  const computePreviewPos = useCallback(
    (itemEl: HTMLElement): { left: number; top: number } => {
      const itemRect = itemEl.getBoundingClientRect();
      const pickerRect = pickerRef.current?.getBoundingClientRect() ?? itemRect;
      const gap = 8;
      const estHeight = 132;
      const sideTop = Math.min(
        Math.max(VIEWPORT_MARGIN, itemRect.top - 4),
        window.innerHeight - estHeight - VIEWPORT_MARGIN
      );

      if (!pos.flipped && pickerRect.right + gap + PREVIEW_WIDTH <= window.innerWidth - VIEWPORT_MARGIN) {
        return { left: pickerRect.right + gap, top: sideTop };
      }
      if (pos.flipped && pickerRect.left - PREVIEW_WIDTH - gap >= VIEWPORT_MARGIN) {
        return { left: pickerRect.left - PREVIEW_WIDTH - gap, top: sideTop };
      }
      if (pickerRect.right + gap + PREVIEW_WIDTH <= window.innerWidth - VIEWPORT_MARGIN) {
        return { left: pickerRect.right + gap, top: sideTop };
      }
      if (pickerRect.left - PREVIEW_WIDTH - gap >= VIEWPORT_MARGIN) {
        return { left: pickerRect.left - PREVIEW_WIDTH - gap, top: sideTop };
      }

      const fallbackLeft = Math.min(
        Math.max(VIEWPORT_MARGIN, pickerRect.left),
        window.innerWidth - PREVIEW_WIDTH - VIEWPORT_MARGIN
      );
      if (pickerRect.bottom + gap + estHeight <= window.innerHeight - VIEWPORT_MARGIN) {
        return { left: fallbackLeft, top: pickerRect.bottom + gap };
      }
      return {
        left: fallbackLeft,
        top: Math.max(VIEWPORT_MARGIN, pickerRect.top - estHeight - gap),
      };
    },
    [pos.flipped]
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
    if (suppressPreviewRef.current || isInstallFallback || safeActiveIndex < 0) {
      hidePreview();
      return;
    }
    const entry = results[safeActiveIndex];
    const itemEl = itemRefs.current[safeActiveIndex];
    if (entry && itemEl) {
      schedulePreview(entry.tool, itemEl);
    } else {
      hidePreview();
    }
  }, [isInstallFallback, safeActiveIndex, results, schedulePreview, hidePreview]);

  const scrollItemIntoView = useCallback((idx: number) => {
    const el = itemRefs.current[idx];
    el?.scrollIntoView({ block: 'nearest' });
  }, []);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || composingRef.current) {
      return;
    }

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (query.length > 0) {
        suppressPreviewRef.current = true;
        hidePreview();
        setQuery('');
        return;
      }
      hidePreview();
      onClose({ restoreFocus: true });
      return;
    }

    if (e.key === 'Tab') {
      e.preventDefault();
      e.stopPropagation();
      return;
    }

    if (e.key === 'ArrowDown' || (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'n')) {
      e.preventDefault();
      e.stopPropagation();
      if (results.length > 0) {
        suppressPreviewRef.current = false;
        const next = (safeActiveIndex + 1) % results.length;
        setActiveIndex(next);
        scrollItemIntoView(next);
      }
      return;
    }

    if (e.key === 'ArrowUp' || (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'p')) {
      e.preventDefault();
      e.stopPropagation();
      if (results.length > 0) {
        suppressPreviewRef.current = false;
        const next = (safeActiveIndex - 1 + results.length) % results.length;
        setActiveIndex(next);
        scrollItemIntoView(next);
      }
      return;
    }

    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      if (isInstallFallback) {
        hidePreview();
        onClose();
        onOpenToolsModal();
        return;
      }
      const chosen = safeActiveIndex >= 0 ? results[safeActiveIndex] : undefined;
      if (chosen) {
        selectTool(chosen.tool, e.altKey && Boolean(onQuickRunTool));
      }
    }
  };

  // Global Escape / Tab guard in case focus momentarily leaves the input while inside picker
  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || composingRef.current) return;
      if (e.target === inputRef.current) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        hidePreview();
        onClose({ restoreFocus: true });
      }
    };
    window.addEventListener('keydown', handleGlobalKeyDown, true);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown, true);
  }, [hidePreview, onClose]);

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

  const listboxId = 'node-picker-listbox';
  const activeOptionId =
    !isInstallFallback && safeActiveIndex >= 0 && results[safeActiveIndex]
      ? `node-picker-opt-${results[safeActiveIndex].tool.manifest.id}`
      : undefined;

  return (
    <>
      <div
        ref={pickerRef}
        className="node-picker"
        style={{ left: pos.left, top: pos.top }}
        onMouseDown={(e) => {
          // Keep focus inside the search input when clicking non-input areas
          if (e.target !== inputRef.current) {
            e.preventDefault();
          }
        }}
        onMouseLeave={() => {
          hidePreview();
        }}
      >
        <div className="node-picker-search">
          <Icon name={mode === 'quick-run' ? 'bolt' : 'search'} color={mode === 'quick-run' ? '#0071E3' : '#6A6A6A'} />
          <input
            ref={inputRef}
            type="text"
            className="node-picker-input"
            value={query}
            placeholder={mode === 'quick-run' ? '快捷运行（不落树）' : '搜索节点'}
            aria-label={mode === 'quick-run' ? '搜索快捷运行工具' : '搜索节点'}
            role="combobox"
            aria-expanded="true"
            aria-autocomplete="list"
            aria-controls={listboxId}
            aria-activedescendant={activeOptionId}
            spellCheck={false}
            autoComplete="off"
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onChange={(e) => {
              suppressPreviewRef.current = true;
              hidePreview();
              setQuery(e.target.value);
            }}
            onKeyDown={handleKeyDown}
          />
          {query.length > 0 && (
            <button
              type="button"
              className="node-picker-clear"
              aria-label="清空搜索"
              onClick={() => {
                suppressPreviewRef.current = true;
                hidePreview();
                setQuery('');
                inputRef.current?.focus({ preventScroll: true });
              }}
            >
              <Icon name="close" color="#6A6A6A" />
            </button>
          )}
        </div>

        <div id={listboxId} className="node-picker-list" role="listbox">
          {isInstallFallback ? (
            <button
              type="button"
              role="option"
              aria-selected="true"
              className="node-picker-item is-focused"
              onClick={() => {
                hidePreview();
                onClose();
                onOpenToolsModal();
              }}
            >
              <span className="node-picker-item-left">
                <Icon name="download" color="#0071E3" />
                <span className="node-picker-item-name">安装 CLI 工具</span>
              </span>
            </button>
          ) : results.length === 0 ? (
            <div className="node-picker-empty">无匹配节点</div>
          ) : (
            results.map((entry, idx) => {
              const { tool, nameHighlights, categoryHighlights } = entry;
              const isFocused = idx === safeActiveIndex;
              return (
                <div
                  key={tool.manifest.id}
                  id={`node-picker-opt-${tool.manifest.id}`}
                  ref={(el) => {
                    itemRefs.current[idx] = el;
                  }}
                  role="option"
                  aria-selected={isFocused}
                  className={`node-picker-item ${isFocused ? 'is-focused' : ''}`}
                  onMouseMove={(e) => {
                    const last = lastPointerRef.current;
                    if (last && last.x === e.clientX && last.y === e.clientY) {
                      return;
                    }
                    lastPointerRef.current = { x: e.clientX, y: e.clientY };
                    suppressPreviewRef.current = false;
                    if (activeIndex !== idx) {
                      setActiveIndex(idx);
                    } else if (!previewOpenRef.current && previewTimerRef.current === null) {
                      schedulePreview(tool, e.currentTarget);
                    }
                  }}
                  onClick={() => selectTool(tool)}
                >
                  <span className="node-picker-item-left">
                    <Icon
                      name={tool.manifest.icon}
                      color={isFocused ? '#0071E3' : undefined}
                    />
                    <span className="node-picker-item-name">
                      {renderHighlightedText(tool.manifest.name, nameHighlights)}
                    </span>
                  </span>
                  <span className="node-picker-item-right">
                    <span className="node-picker-item-category">
                      {renderHighlightedText(tool.manifest.category, categoryHighlights)}
                    </span>
                    {mode === 'add' && onQuickRunTool && (
                      <button
                        type="button"
                        className="node-picker-quick-btn"
                        title="仅运行一次（不落树，⌥Enter）"
                        aria-label={`仅运行一次 ${tool.manifest.name}`}
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          selectTool(tool, true);
                        }}
                      >
                        <Icon name="bolt" color="#0071E3" />
                      </button>
                    )}
                  </span>
                </div>
              );
            })
          )}
        </div>
      </div>

      {previewTool && (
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
