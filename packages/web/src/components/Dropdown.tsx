import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { subscribeDropdownDismiss } from '../dropdown-dismiss';
import { Icon } from './Icon';

export interface DropdownOption {
  value: string;
  label: string;
  meta?: string;
  badge?: string;
  disabled?: boolean;
  statusDot?: string;
  renamable?: boolean;
  deletable?: boolean;
}

export interface DropdownProps {
  id?: string;
  value: string;
  options: DropdownOption[];
  onChange: (value: string) => void;
  onRenameOption?: (option: DropdownOption) => void;
  renameOptionTitle?: string;
  onDeleteOption?: (option: DropdownOption) => void;
  deleteOptionTitle?: string;
  placeholder?: string;
  ariaLabel?: string;
  variant?: 'topbar' | 'field' | 'compact';
  disabled?: boolean;
}

interface MenuLayout {
  left: number;
  top?: number;
  bottom?: number;
  minWidth?: number;
  width?: number;
  maxWidth: number;
  maxHeight: number;
  placement: 'bottom' | 'top';
}

const MENU_GAP = 8;
const VIEWPORT_PADDING = 16;
const MAX_MENU_HEIGHT = 320;
const TOPBAR_MIN_MENU_WIDTH = 200;
const TOPBAR_MAX_MENU_WIDTH = 320;

export const Dropdown: React.FC<DropdownProps> = ({
  id,
  value,
  options,
  onChange,
  onRenameOption,
  renameOptionTitle = '重命名',
  onDeleteOption,
  deleteOptionTitle = '删除',
  placeholder = '',
  ariaLabel,
  variant = 'topbar',
  disabled = false,
}) => {
  const [open, setOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState<number>(-1);
  const [menuLayout, setMenuLayout] = useState<MenuLayout | null>(null);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<Array<HTMLDivElement | null>>([]);
  const listboxId = useId();

  const selectedIndex = options.findIndex((opt) => opt.value === value);
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : null;
  const displayLabel = selectedOption?.label ?? placeholder;

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;

    const rect = trigger.getBoundingClientRect();
    const estimatedHeight = Math.min(MAX_MENU_HEIGHT, options.length * 40 + 16);
    const spaceBelow = window.innerHeight - rect.bottom - VIEWPORT_PADDING - MENU_GAP;
    const spaceAbove = rect.top - VIEWPORT_PADDING - MENU_GAP;
    const placement: 'bottom' | 'top' =
      spaceBelow < estimatedHeight && spaceAbove > spaceBelow ? 'top' : 'bottom';

    const maxViewportWidth = Math.max(160, window.innerWidth - VIEWPORT_PADDING * 2);

    if (variant === 'compact') {
      const minWidth = Math.min(Math.max(rect.width, 180), maxViewportWidth);
      const maxWidth = Math.min(360, maxViewportWidth);
      const left = Math.max(
        VIEWPORT_PADDING,
        Math.min(rect.left, window.innerWidth - minWidth - VIEWPORT_PADDING)
      );
      setMenuLayout({
        left,
        ...(placement === 'bottom'
          ? { top: rect.bottom + 4 }
          : { bottom: window.innerHeight - rect.top + 4 }),
        minWidth,
        maxWidth,
        maxHeight: Math.min(
          MAX_MENU_HEIGHT,
          Math.max(120, placement === 'bottom' ? spaceBelow : spaceAbove)
        ),
        placement,
      });
      return;
    }

    if (variant === 'field') {
      const width = Math.min(rect.width, maxViewportWidth);
      const left = Math.max(
        VIEWPORT_PADDING,
        Math.min(rect.left, window.innerWidth - width - VIEWPORT_PADDING)
      );
      setMenuLayout({
        left,
        ...(placement === 'bottom'
          ? { top: rect.bottom + MENU_GAP }
          : { bottom: window.innerHeight - rect.top + MENU_GAP }),
        width,
        maxWidth: maxViewportWidth,
        maxHeight: Math.min(
          MAX_MENU_HEIGHT,
          Math.max(120, placement === 'bottom' ? spaceBelow : spaceAbove)
        ),
        placement,
      });
      return;
    }

    const minWidth = Math.min(Math.max(rect.width, TOPBAR_MIN_MENU_WIDTH), maxViewportWidth);
    const maxWidth = Math.min(TOPBAR_MAX_MENU_WIDTH, maxViewportWidth);
    const left = Math.max(
      VIEWPORT_PADDING,
      Math.min(rect.left, window.innerWidth - minWidth - VIEWPORT_PADDING)
    );

    setMenuLayout({
      left,
      ...(placement === 'bottom'
        ? { top: rect.bottom + MENU_GAP }
        : { bottom: window.innerHeight - rect.top + MENU_GAP }),
      minWidth,
      maxWidth,
      maxHeight: Math.min(
        MAX_MENU_HEIGHT,
        Math.max(120, placement === 'bottom' ? spaceBelow : spaceAbove)
      ),
      placement,
    });
  }, [options.length, variant]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;

    return subscribeDropdownDismiss({
      targetWindow: window,
      getTrigger: () => triggerRef.current,
      getMenu: () => menuRef.current,
      onDismiss: () => setOpen(false),
      onEscape: () => {
        setOpen(false);
        triggerRef.current?.focus();
      },
      onResize: updatePosition,
      onScrollOutside: updatePosition,
    });
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open || highlightedIndex < 0) return;
    const el = optionRefs.current[highlightedIndex];
    el?.scrollIntoView({ block: 'nearest' });
  }, [open, highlightedIndex]);

  const openMenu = (initialIndex?: number) => {
    if (disabled || options.length === 0) return;
    const nextIndex =
      initialIndex !== undefined
        ? initialIndex
        : selectedIndex >= 0
          ? selectedIndex
          : 0;
    setHighlightedIndex(nextIndex);
    setOpen(true);
  };

  const closeMenu = (restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  };

  const commitSelection = (opt: DropdownOption) => {
    closeMenu(true);
    if (opt.value !== value) {
      onChange(opt.value);
    }
  };

  const handleTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!open) {
        openMenu(selectedIndex >= 0 ? selectedIndex : 0);
      } else if (options.length > 0) {
        setHighlightedIndex((prev) => (prev + 1) % options.length);
      }
      return;
    }

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) {
        openMenu(selectedIndex >= 0 ? selectedIndex : options.length - 1);
      } else if (options.length > 0) {
        setHighlightedIndex((prev) => (prev <= 0 ? options.length - 1 : prev - 1));
      }
      return;
    }

    if (e.key === 'Home' && open && options.length > 0) {
      e.preventDefault();
      setHighlightedIndex(0);
      return;
    }

    if (e.key === 'End' && open && options.length > 0) {
      e.preventDefault();
      setHighlightedIndex(options.length - 1);
      return;
    }

    if ((e.key === 'Enter' || e.key === ' ') && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      if (!open) {
        openMenu();
      } else if (highlightedIndex >= 0 && options[highlightedIndex]) {
        commitSelection(options[highlightedIndex]);
      }
      return;
    }

    if (e.key === 'Escape' && open) {
      e.preventDefault();
      e.stopPropagation();
      closeMenu(true);
      return;
    }

    if (e.key === 'Tab' && open) {
      closeMenu(false);
    }
  };

  const activeOptionId =
    open && highlightedIndex >= 0 ? `${listboxId}-opt-${highlightedIndex}` : undefined;

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={activeOptionId}
        aria-label={ariaLabel}
        disabled={disabled}
        className={`dropdown-trigger dropdown-trigger--${variant} ${open ? 'is-open' : ''}`}
        onClick={() => (open ? closeMenu() : openMenu())}
        onKeyDown={handleTriggerKeyDown}
      >
        {selectedOption?.statusDot && (
          <span className={`status-dot ${selectedOption.statusDot}`} aria-hidden="true" />
        )}
        <span className={`dropdown-trigger-label ${!selectedOption ? 'is-placeholder' : ''}`}>
          {displayLabel}
        </span>
        <span className={`dropdown-chevron ${open ? 'is-open' : ''}`}>
          <Icon name="chevron-down" color="#6A6A6A" />
        </span>
      </button>

      {open &&
        menuLayout &&
        createPortal(
          <div
            ref={menuRef}
            id={listboxId}
            role="listbox"
            aria-label={ariaLabel}
            className={`dropdown-menu dropdown-menu--${menuLayout.placement}`}
            style={{
              left: menuLayout.left,
              top: menuLayout.top,
              bottom: menuLayout.bottom,
              minWidth: menuLayout.minWidth,
              width: menuLayout.width,
              maxWidth: menuLayout.maxWidth,
              maxHeight: menuLayout.maxHeight,
            }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            {options.map((opt, idx) => {
              const isSelected = opt.value === value;
              const isHighlighted = idx === highlightedIndex;
              const canRename = Boolean(onRenameOption && opt.renamable !== false);
              const canDelete = Boolean(onDeleteOption && opt.deletable !== false);
              const hasActions = canRename || canDelete;
              return (
                <div
                  key={opt.value}
                  ref={(el) => {
                    optionRefs.current[idx] = el;
                  }}
                  id={`${listboxId}-opt-${idx}`}
                  role="option"
                  aria-selected={isSelected}
                  aria-disabled={opt.disabled ? true : undefined}
                  tabIndex={-1}
                  className={`dropdown-option ${isSelected ? 'is-selected' : ''} ${isHighlighted ? 'is-highlighted' : ''} ${opt.disabled ? 'is-disabled' : ''} ${hasActions ? 'has-actions' : ''}`}
                  onMouseEnter={() => {
                    if (!opt.disabled) setHighlightedIndex(idx);
                  }}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    if (!opt.disabled) commitSelection(opt);
                  }}
                >
                  <span className="dropdown-option-lead">
                    {opt.statusDot && (
                      <span className={`status-dot ${opt.statusDot}`} aria-hidden="true" />
                    )}
                    <span className="dropdown-option-label">{opt.label}</span>
                  </span>
                  <span className="dropdown-option-trailing">
                    {opt.badge && (
                      <span className="dropdown-option-badge">{opt.badge}</span>
                    )}
                    <span className="dropdown-option-check" aria-hidden="true">
                      {isSelected && <Icon name="check" color="#0071E3" />}
                    </span>
                    {hasActions && (
                      <span className="dropdown-option-actions">
                        {canRename && onRenameOption && (
                          <button
                            type="button"
                            className="dropdown-option-action node-action-btn"
                            title={renameOptionTitle}
                            aria-label={`${renameOptionTitle} ${opt.label}`}
                            tabIndex={-1}
                            onMouseDown={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                            }}
                            onClick={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              closeMenu(false);
                              onRenameOption(opt);
                            }}
                          >
                            <Icon name="edit" />
                          </button>
                        )}
                        {canDelete && onDeleteOption && (
                          <button
                            type="button"
                            className="dropdown-option-action dropdown-option-delete node-action-btn danger"
                            title={deleteOptionTitle}
                            aria-label={`${deleteOptionTitle} ${opt.label}`}
                            tabIndex={-1}
                            onMouseDown={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                            }}
                            onClick={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              closeMenu(false);
                              onDeleteOption(opt);
                            }}
                          >
                            <Icon name="trash" />
                          </button>
                        )}
                      </span>
                    )}
                  </span>
                </div>
              );
            })}
          </div>,
          document.body
        )}
    </>
  );
};
