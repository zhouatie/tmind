export interface ModalEscapeKeyEventLike {
  key: string;
  keyCode?: number;
  isComposing?: boolean;
  repeat?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  defaultPrevented?: boolean;
  preventDefault: () => void;
  stopPropagation: () => void;
}

export interface ModalDismissWindowLike {
  addEventListener: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions
  ) => void;
  removeEventListener: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions
  ) => void;
}

export interface SubscribeModalEscapeOptions {
  targetWindow: ModalDismissWindowLike;
  onDismiss: () => void;
  isDisabled?: () => boolean;
  hasOpenPopover?: () => boolean;
}

interface ModalEscapeEntry {
  onDismiss: () => void;
  isDisabled?: () => boolean;
  hasOpenPopover?: () => boolean;
}

interface WindowEscapeState {
  stack: ModalEscapeEntry[];
  listener: (e: Event) => void;
}

const windowStates = new WeakMap<object, WindowEscapeState>();

export function isModalEscapeEvent(e: ModalEscapeKeyEventLike): boolean {
  return (
    e.key === 'Escape' &&
    !e.defaultPrevented &&
    !e.isComposing &&
    e.keyCode !== 229 &&
    !e.repeat &&
    !e.metaKey &&
    !e.ctrlKey &&
    !e.altKey &&
    !e.shiftKey
  );
}

/**
 * Registers a modal on a per-window LIFO Escape stack using a single capture-phase
 * keydown listener. Only the topmost modal responds to Escape, and open popovers
 * (e.g. `.dropdown-menu`) take priority so Escape closes the popover before the modal.
 */
export function subscribeModalEscape({
  targetWindow,
  onDismiss,
  isDisabled,
  hasOpenPopover,
}: SubscribeModalEscapeOptions): () => void {
  let state = windowStates.get(targetWindow);
  if (!state) {
    const stack: ModalEscapeEntry[] = [];
    const listener = (e: Event) => {
      const keyEvent = e as unknown as ModalEscapeKeyEventLike;
      if (!isModalEscapeEvent(keyEvent)) return;

      const top = stack[stack.length - 1];
      if (!top) return;

      if (top.hasOpenPopover?.()) {
        return;
      }

      if (top.isDisabled?.()) {
        return;
      }

      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      top.onDismiss();
    };
    state = { stack, listener };
    windowStates.set(targetWindow, state);
  }

  const entry: ModalEscapeEntry = {
    onDismiss,
    isDisabled,
    hasOpenPopover,
  };

  if (state.stack.length === 0) {
    targetWindow.addEventListener('keydown', state.listener, true);
  }
  state.stack.push(entry);

  let active = true;
  return () => {
    if (!active) return;
    active = false;

    const currentState = windowStates.get(targetWindow);
    if (!currentState) return;

    const idx = currentState.stack.indexOf(entry);
    if (idx >= 0) {
      currentState.stack.splice(idx, 1);
    }

    if (currentState.stack.length === 0) {
      targetWindow.removeEventListener('keydown', currentState.listener, true);
    }
  };
}
