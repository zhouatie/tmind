export interface ContainsLike {
  contains: (node: Node | null) => boolean;
}

interface LabelLike {
  control?: unknown;
}

interface ElementLike {
  closest?: (selector: string) => LabelLike | null;
}

export interface OutsidePressEventLike {
  target: EventTarget | null;
  button?: number;
  composedPath?: () => EventTarget[];
}

export interface EscapeKeyEventLike {
  key: string;
  preventDefault: () => void;
  stopPropagation: () => void;
}

export interface ScrollEventLike {
  target: EventTarget | null;
}

export interface DismissWindowLike {
  addEventListener: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions
  ) => void;
  removeEventListener: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions
  ) => void;
}

export function isInsideDropdownInteraction(
  event: OutsidePressEventLike,
  trigger: ContainsLike | null,
  menu: ContainsLike | null
): boolean {
  const target = event.target;
  const path = typeof event.composedPath === 'function' ? event.composedPath() : null;

  const isWithin = (el: ContainsLike | null): boolean => {
    if (!el) return false;
    if (path && path.includes(el as unknown as EventTarget)) {
      return true;
    }
    if (target && typeof el.contains === 'function') {
      try {
        return el.contains(target as Node);
      } catch {
        return false;
      }
    }
    return false;
  };

  if (isWithin(trigger) || isWithin(menu)) {
    return true;
  }

  // Primary press on a <label> linked to the trigger synthesizes a click on the
  // trigger button, which toggles the dropdown closed cleanly instead of re-opening it.
  const isPrimaryButton = event.button === undefined || event.button === 0;
  if (
    isPrimaryButton &&
    trigger &&
    target &&
    typeof (target as ElementLike).closest === 'function'
  ) {
    const label = (target as ElementLike).closest!('label');
    if (label && label.control === trigger) {
      return true;
    }
  }

  return false;
}

export interface SubscribeDropdownDismissOptions {
  targetWindow: DismissWindowLike;
  getTrigger: () => ContainsLike | null;
  getMenu: () => ContainsLike | null;
  onDismiss: () => void;
  onEscape: () => void;
  onResize: () => void;
  onScrollOutside: () => void;
}

export function subscribeDropdownDismiss({
  targetWindow,
  getTrigger,
  getMenu,
  onDismiss,
  onEscape,
  onResize,
  onScrollOutside,
}: SubscribeDropdownDismissOptions): () => void {
  const handleOutsidePress = (e: Event) => {
    if (isInsideDropdownInteraction(e as unknown as OutsidePressEventLike, getTrigger(), getMenu())) {
      return;
    }
    onDismiss();
  };

  const handleKeyDown = (e: Event) => {
    const keyEvent = e as unknown as EscapeKeyEventLike;
    if (keyEvent.key !== 'Escape') return;
    keyEvent.preventDefault();
    keyEvent.stopPropagation();
    onEscape();
  };

  const handleScroll = (e: Event) => {
    const menu = getMenu();
    const target = (e as unknown as ScrollEventLike).target;
    if (menu && target) {
      try {
        if (menu.contains(target as Node)) return;
      } catch {
        // Ignore non-Node targets
      }
    }
    onScrollOutside();
  };

  // Capture phase ensures canvas pan/zoom handlers (e.g. d3-zoom stopImmediatePropagation)
  // and modal panels cannot block outside clicks from closing the open dropdown.
  targetWindow.addEventListener('pointerdown', handleOutsidePress, true);
  targetWindow.addEventListener('mousedown', handleOutsidePress, true);
  targetWindow.addEventListener('keydown', handleKeyDown, true);
  targetWindow.addEventListener('resize', onResize);
  targetWindow.addEventListener('scroll', handleScroll, true);

  return () => {
    targetWindow.removeEventListener('pointerdown', handleOutsidePress, true);
    targetWindow.removeEventListener('mousedown', handleOutsidePress, true);
    targetWindow.removeEventListener('keydown', handleKeyDown, true);
    targetWindow.removeEventListener('resize', onResize);
    targetWindow.removeEventListener('scroll', handleScroll, true);
  };
}
