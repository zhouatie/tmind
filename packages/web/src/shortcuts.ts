export interface KeyEventLike {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  isComposing?: boolean;
  repeat?: boolean;
}

export interface TargetElementLike {
  closest?: (selector: string) => unknown;
  isContentEditable?: boolean;
}

export type CanvasShortcutAction =
  | 'new-run'
  | 'execute-selected'
  | 'execute-multi-selected'
  | 'toggle-collapse'
  | 'copy'
  | 'cut'
  | 'paste'
  | 'select-all'
  | 'delete'
  | null;

export interface CanvasShortcutContext {
  hasActiveWorkflow: boolean;
  hasBlockingOverlay: boolean;
  hasOpenDropdown: boolean;
  isEditable: boolean;
  selectedNodeKind: 'root' | 'tool' | null;
  selectedCount?: number;
  selectedHasChildren?: boolean;
  hasSelectedToolNodes?: boolean;
  hasClipboardNodes?: boolean;
  hasTextSelection?: boolean;
  isTopbarOrPopover?: boolean;
  isDrawerTarget?: boolean;
}

const EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [contenteditable=""]';
const TOPBAR_OR_POPOVER_SELECTOR =
  '.topbar, .dropdown-menu, [role="combobox"], .canvas-view-dock, .quick-actions-popover';
const DRAWER_SELECTOR = '.output-drawer, .runs-sidebar';

export const NEW_RUN_ARIA_KEYSHORTCUTS = 'Meta+Shift+Enter Control+Shift+Enter';
export const EXECUTE_ARIA_KEYSHORTCUTS = 'Meta+Enter Control+Enter';

export function isMacPlatform(
  platform: string = typeof navigator !== 'undefined'
    ? navigator.platform || navigator.userAgent || ''
    : ''
): boolean {
  return /mac|iphone|ipad|ipod/i.test(platform);
}

export function getNewRunShortcutLabel(isMac = isMacPlatform()): string {
  return isMac ? '⌘⇧↵' : 'Ctrl+Shift+Enter';
}

export function getExecuteShortcutLabel(isMac = isMacPlatform()): string {
  return isMac ? '⌘↵' : 'Ctrl+Enter';
}

export function getCopyShortcutLabel(isMac = isMacPlatform()): string {
  return isMac ? '⌘C' : 'Ctrl+C';
}

export function getCutShortcutLabel(isMac = isMacPlatform()): string {
  return isMac ? '⌘X' : 'Ctrl+X';
}

export function getPasteShortcutLabel(isMac = isMacPlatform()): string {
  return isMac ? '⌘V' : 'Ctrl+V';
}

export function getDeleteShortcutLabel(isMac = isMacPlatform()): string {
  return isMac ? '⌫' : 'Del';
}

export function getToggleSidebarShortcutLabel(isMac = isMacPlatform()): string {
  return isMac ? '⌘B' : 'Ctrl+B';
}

export function getOpenToolsShortcutLabel(isMac = isMacPlatform()): string {
  return isMac ? '⌘K' : 'Ctrl+K';
}

export function getToggleCollapseShortcutLabel(isMac = isMacPlatform()): string {
  return isMac ? '⌘/' : 'Ctrl+/';
}

export function isToggleSidebarShortcut(e: KeyEventLike): boolean {
  return (
    !e.isComposing &&
    !e.repeat &&
    (e.metaKey || e.ctrlKey) &&
    !e.shiftKey &&
    !e.altKey &&
    e.key.toLowerCase() === 'b'
  );
}

export function isOpenToolsShortcut(e: KeyEventLike): boolean {
  return (
    !e.isComposing &&
    !e.repeat &&
    (e.metaKey || e.ctrlKey) &&
    !e.shiftKey &&
    !e.altKey &&
    e.key.toLowerCase() === 'k'
  );
}

export function isToggleCollapseShortcut(e: KeyEventLike): boolean {
  return (
    !e.isComposing &&
    !e.repeat &&
    (e.metaKey || e.ctrlKey) &&
    !e.shiftKey &&
    !e.altKey &&
    e.key === '/'
  );
}

export function isEditableTarget(target: TargetElementLike | null | undefined): boolean {
  if (!target) return false;
  if (target.isContentEditable) return true;
  return Boolean(target.closest?.(EDITABLE_SELECTOR));
}

export function isTopbarOrPopoverTarget(target: TargetElementLike | null | undefined): boolean {
  if (!target) return false;
  return Boolean(target.closest?.(TOPBAR_OR_POPOVER_SELECTOR));
}

export function isDrawerTarget(target: TargetElementLike | null | undefined): boolean {
  if (!target) return false;
  return Boolean(target.closest?.(DRAWER_SELECTOR));
}

/**
 * Global shortcut to always trigger a new workflow run ("新一轮"):
 * Cmd + Shift + Enter (macOS) / Ctrl + Shift + Enter (Windows / Linux).
 */
export function isNewRunShortcut(e: KeyEventLike): boolean {
  return (
    !e.isComposing &&
    !e.repeat &&
    e.key === 'Enter' &&
    (e.metaKey || e.ctrlKey) &&
    e.shiftKey &&
    !e.altKey
  );
}

/**
 * Contextual execute shortcut:
 * Cmd + Enter (macOS) / Ctrl + Enter (Windows / Linux).
 */
export function isExecuteShortcut(e: KeyEventLike): boolean {
  return (
    !e.isComposing &&
    !e.repeat &&
    e.key === 'Enter' &&
    (e.metaKey || e.ctrlKey) &&
    !e.shiftKey &&
    !e.altKey
  );
}

/**
 * Modal confirm shortcut inside StartRunModal:
 * Cmd/Ctrl + Enter (with or without Shift).
 */
export function isModalSubmitShortcut(e: KeyEventLike): boolean {
  return (
    !e.isComposing &&
    !e.repeat &&
    e.key === 'Enter' &&
    (e.metaKey || e.ctrlKey) &&
    !e.altKey
  );
}

export function isCopyShortcut(e: KeyEventLike): boolean {
  return (
    !e.isComposing &&
    !e.repeat &&
    (e.metaKey || e.ctrlKey) &&
    !e.shiftKey &&
    !e.altKey &&
    e.key.toLowerCase() === 'c'
  );
}

export function isCutShortcut(e: KeyEventLike): boolean {
  return (
    !e.isComposing &&
    !e.repeat &&
    (e.metaKey || e.ctrlKey) &&
    !e.shiftKey &&
    !e.altKey &&
    e.key.toLowerCase() === 'x'
  );
}

export function isPasteShortcut(e: KeyEventLike): boolean {
  return (
    !e.isComposing &&
    !e.repeat &&
    (e.metaKey || e.ctrlKey) &&
    !e.shiftKey &&
    !e.altKey &&
    e.key.toLowerCase() === 'v'
  );
}

export function isSelectAllShortcut(e: KeyEventLike): boolean {
  return (
    !e.isComposing &&
    !e.repeat &&
    (e.metaKey || e.ctrlKey) &&
    !e.shiftKey &&
    !e.altKey &&
    e.key.toLowerCase() === 'a'
  );
}

export function isDeleteSelectionShortcut(e: KeyEventLike): boolean {
  return (
    !e.isComposing &&
    !e.repeat &&
    !e.metaKey &&
    !e.ctrlKey &&
    !e.shiftKey &&
    !e.altKey &&
    (e.key === 'Backspace' || e.key === 'Delete')
  );
}

export function resolveCanvasShortcutAction(
  e: KeyEventLike,
  ctx: CanvasShortcutContext
): CanvasShortcutAction {
  if (!ctx.hasActiveWorkflow || ctx.hasBlockingOverlay || ctx.hasOpenDropdown) {
    return null;
  }

  if (isNewRunShortcut(e)) {
    return 'new-run';
  }

  if (ctx.isEditable) {
    return null;
  }

  if (isExecuteShortcut(e)) {
    const selectedCount = ctx.selectedCount ?? (ctx.selectedNodeKind ? 1 : 0);
    if (selectedCount > 1) {
      return ctx.hasSelectedToolNodes ? 'execute-multi-selected' : null;
    }
    if (!ctx.selectedNodeKind || ctx.selectedNodeKind === 'root') {
      return 'new-run';
    }
    return 'execute-selected';
  }

  if (ctx.isTopbarOrPopover) {
    return null;
  }

  if (isToggleCollapseShortcut(e)) {
    const selectedCount = ctx.selectedCount ?? (ctx.selectedNodeKind ? 1 : 0);
    if (!ctx.isDrawerTarget && selectedCount === 1 && ctx.selectedHasChildren) {
      return 'toggle-collapse';
    }
    return null;
  }

  if (isCopyShortcut(e)) {
    if (!ctx.hasTextSelection && ctx.hasSelectedToolNodes) {
      return 'copy';
    }
    return null;
  }

  if (isCutShortcut(e)) {
    if (!ctx.hasTextSelection && ctx.hasSelectedToolNodes) {
      return 'cut';
    }
    return null;
  }

  if (isPasteShortcut(e)) {
    if (ctx.hasClipboardNodes) {
      return 'paste';
    }
    return null;
  }

  if (isSelectAllShortcut(e)) {
    if (!ctx.isDrawerTarget) {
      return 'select-all';
    }
    return null;
  }

  if (isDeleteSelectionShortcut(e)) {
    if (!ctx.isDrawerTarget && ctx.hasSelectedToolNodes) {
      return 'delete';
    }
    return null;
  }

  return null;
}
