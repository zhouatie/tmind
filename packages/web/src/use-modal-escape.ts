import { useEffect, useRef } from 'react';
import { subscribeModalEscape } from './modal-dismiss';

export interface UseModalEscapeOptions {
  enabled?: boolean;
  disabled?: boolean;
}

export function useModalEscape(
  onDismiss: () => void,
  options: UseModalEscapeOptions = {}
): void {
  const { enabled = true, disabled = false } = options;
  const onDismissRef = useRef(onDismiss);
  const disabledRef = useRef(disabled);

  onDismissRef.current = onDismiss;
  disabledRef.current = disabled;

  useEffect(() => {
    if (!enabled) return;
    return subscribeModalEscape({
      targetWindow: window,
      onDismiss: () => onDismissRef.current(),
      isDisabled: () => disabledRef.current,
      hasOpenPopover: () => Boolean(document.querySelector('.dropdown-menu')),
    });
  }, [enabled]);
}
