import type { NodeRunStatus, NodeRuntimeState, WorkflowDocument, WorkflowNode } from './types';

export const COLLAPSED_NODES_STORAGE_KEY = 'tmind.collapsedNodesByWorkflow';

export interface HiddenSubtreeSummary {
  count: number;
  status?: NodeRunStatus;
}

const STATUS_PRIORITY: Record<NodeRunStatus, number> = {
  waiting: 6,
  running: 5,
  failed: 4,
  ready: 3,
  success: 2,
  stopped: 1,
  idle: 0,
};

function buildChildrenByParent(doc: WorkflowDocument): Map<string | null, WorkflowNode[]> {
  const byParent = new Map<string | null, WorkflowNode[]>();
  for (const node of doc.nodes) {
    const list = byParent.get(node.parentId) || [];
    list.push(node);
    byParent.set(node.parentId, list);
  }
  return byParent;
}

/**
 * Toggle only the target node's own collapsed state without modifying
 * any child, descendant, or sibling collapse states.
 */
export function toggleNodeCollapsed(
  collapsedIds: ReadonlySet<string>,
  nodeId: string
): Set<string> {
  const next = new Set(collapsedIds);
  if (next.has(nodeId)) {
    next.delete(nodeId);
  } else {
    next.add(nodeId);
  }
  return next;
}

/**
 * Collect all descendant node IDs strictly below parentId (excluding parentId).
 */
export function getDescendantNodeIds(doc: WorkflowDocument, parentId: string): Set<string> {
  const byParent = buildChildrenByParent(doc);
  const descendants = new Set<string>();
  const stack = [...(byParent.get(parentId) || [])];

  while (stack.length > 0) {
    const curr = stack.pop()!;
    if (curr.id === parentId || descendants.has(curr.id)) continue;
    descendants.add(curr.id);
    const children = byParent.get(curr.id);
    if (children) {
      for (const child of children) {
        if (!descendants.has(child.id)) {
          stack.push(child);
        }
      }
    }
  }

  return descendants;
}

/**
 * Collect ancestor node IDs from immediate parent up to root (excluding nodeId).
 */
export function getAncestorNodeIds(doc: WorkflowDocument, nodeId: string): string[] {
  const byId = new Map(doc.nodes.map((n) => [n.id, n]));
  const ancestors: string[] = [];
  const visited = new Set<string>([nodeId]);
  let cursor = byId.get(nodeId);

  while (cursor?.parentId && byId.has(cursor.parentId) && !visited.has(cursor.parentId)) {
    visited.add(cursor.parentId);
    ancestors.push(cursor.parentId);
    cursor = byId.get(cursor.parentId);
  }

  return ancestors;
}

/**
 * Expand any collapsed ancestors of nodeId so that nodeId becomes visible.
 * Returns { next, changed }.
 */
export function expandAncestorsOfNode(
  doc: WorkflowDocument,
  collapsedIds: ReadonlySet<string>,
  nodeId: string
): { next: Set<string>; changed: boolean } {
  if (collapsedIds.size === 0) {
    return { next: new Set(collapsedIds), changed: false };
  }
  const ancestors = getAncestorNodeIds(doc, nodeId);
  let changed = false;
  const next = new Set(collapsedIds);
  for (const ancestorId of ancestors) {
    if (next.delete(ancestorId)) {
      changed = true;
    }
  }
  return { next, changed };
}

/**
 * Expand nodeId itself and all its collapsed ancestors (used when adding or pasting children under nodeId).
 */
export function expandNodeAndAncestors(
  doc: WorkflowDocument,
  collapsedIds: ReadonlySet<string>,
  nodeId: string
): { next: Set<string>; changed: boolean } {
  if (collapsedIds.size === 0) {
    return { next: new Set(collapsedIds), changed: false };
  }
  const { next, changed: ancestorsChanged } = expandAncestorsOfNode(doc, collapsedIds, nodeId);
  const selfChanged = next.delete(nodeId);
  return { next, changed: ancestorsChanged || selfChanged };
}

/**
 * Keep only collapsed node IDs that still exist in doc and still have at least one child.
 */
export function pruneCollapsedNodeIds(
  doc: WorkflowDocument | null,
  collapsedIds: ReadonlySet<string>
): { next: Set<string>; changed: boolean } {
  if (!doc || collapsedIds.size === 0) {
    return { next: new Set<string>(), changed: collapsedIds.size > 0 };
  }

  const parentIds = new Set<string>();
  const existingIds = new Set<string>();
  for (const node of doc.nodes) {
    existingIds.add(node.id);
    if (node.parentId) {
      parentIds.add(node.parentId);
    }
  }

  const next = new Set<string>();
  let changed = false;
  for (const id of collapsedIds) {
    if (existingIds.has(id) && parentIds.has(id)) {
      next.add(id);
    } else {
      changed = true;
    }
  }

  return { next, changed };
}

/**
 * Summarize total descendant count and highest-priority non-idle runtime status under parentId.
 */
export function summarizeHiddenSubtree(
  doc: WorkflowDocument,
  parentId: string,
  states?: Record<string, NodeRuntimeState>
): HiddenSubtreeSummary {
  const descendants = getDescendantNodeIds(doc, parentId);
  let bestStatus: NodeRunStatus | undefined;
  let bestPriority = 0;

  if (states) {
    for (const id of descendants) {
      const st = states[id]?.status;
      if (!st) continue;
      const p = STATUS_PRIORITY[st] ?? 0;
      if (p > bestPriority) {
        bestPriority = p;
        bestStatus = st;
      }
    }
  }

  return {
    count: descendants.size,
    ...(bestStatus ? { status: bestStatus } : {}),
  };
}

/**
 * Compute an updated viewport that keeps a toggled node anchored at the exact same screen pixel.
 */
export function computeAnchoredViewportForNode(
  prevViewport: { x: number; y: number; zoom: number },
  oldPos: { x: number; y: number },
  newPos: { x: number; y: number }
): { x: number; y: number; zoom: number } {
  const dx = newPos.x - oldPos.x;
  const dy = newPos.y - oldPos.y;
  return {
    x: prevViewport.x - dx * prevViewport.zoom,
    y: prevViewport.y - dy * prevViewport.zoom,
    zoom: prevViewport.zoom,
  };
}

export function readCollapsedNodesPreference(
  workflowId: string,
  storage?: Pick<Storage, 'getItem'> | null
): Set<string> {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
    if (!store) return new Set();
    const raw = store.getItem(COLLAPSED_NODES_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const list = parsed?.[workflowId];
    if (!Array.isArray(list)) return new Set();
    return new Set(list.filter((item): item is string => typeof item === 'string' && item.length > 0));
  } catch {
    return new Set();
  }
}

export function writeCollapsedNodesPreference(
  workflowId: string,
  collapsedIds: ReadonlySet<string>,
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
): void {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
    if (!store) return;
    let map: Record<string, string[]> = {};
    const raw = store.getItem(COLLAPSED_NODES_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        map = parsed as Record<string, string[]>;
      }
    }
    if (collapsedIds.size === 0) {
      delete map[workflowId];
    } else {
      map[workflowId] = Array.from(collapsedIds);
    }
    store.setItem(COLLAPSED_NODES_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}
