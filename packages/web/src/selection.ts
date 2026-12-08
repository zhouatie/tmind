export interface ContextMenuSelectionResult {
  isMultiSelect: boolean;
  shouldClearSelection: boolean;
}

/**
 * Right-clicking a node opens the context menu without selecting a single node,
 * so it never summons the right-hand inspector/log drawer.
 * When multiple nodes are selected and the user right-clicks a node outside the
 * selection, the stale multi-selection is cleared instead.
 */
export function resolveContextMenuSelection(
  currentSelected: ReadonlySet<string>,
  targetNodeId: string
): ContextMenuSelectionResult {
  const isMultiSelect = currentSelected.size > 1 && currentSelected.has(targetNodeId);
  const shouldClearSelection = !isMultiSelect && currentSelected.size > 1;
  return { isMultiSelect, shouldClearSelection };
}

/**
 * Opening the child-node picker (via context menu, hover '+', or Tab) must not
 * select the target node or summon the right-hand drawer. Only a multi-selection
 * is cleared so the multi-select toolbar does not linger behind the picker.
 */
export function shouldClearSelectionOnOpenPicker(currentSelected: ReadonlySet<string>): boolean {
  return currentSelected.size > 1;
}
