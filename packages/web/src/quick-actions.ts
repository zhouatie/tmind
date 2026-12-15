import { resolveNodeDisplay } from './node-display';
import type {
  NodeRunStatus,
  NodeRuntimeState,
  ToolManifest,
  WorkflowDocument,
  WorkflowNode,
} from './types';

export const SHOW_MANUAL_BRANCHES_STORAGE_KEY = 'tmind.showManualBranches';
export const MAX_VISIBLE_SATELLITE_ACTIONS = 3;

export interface QuickActionEntry {
  /** Leaf / target node ID */
  id: string;
  /** Target node represented by this quick action */
  node: WorkflowNode;
  /** Tool manifest of the target node if installed */
  tool?: ToolManifest;
  /** Primary title of the target node */
  title: string;
  /** Optional secondary detail of the target node */
  detail?: string;
  /** Compact prefix label derived from intermediate manual chain nodes */
  contextLabel?: string;
  /** Ordered node IDs from direct manual child down to target node */
  chainNodeIds: string[];
  /** Effective status of this action */
  status: NodeRunStatus;
  /** Node ID to open in OutputDrawer when inspecting/running this entry */
  focusNodeId: string;
  /** Direct manual child ID under parent */
  manualRootId: string;
}

export interface ParentQuickActionsSummary {
  parentId: string;
  /** Number of flattened runnable quick action entries */
  actionCount: number;
  /** Total nodes across direct manual subtrees */
  totalNodeCount: number;
  /** Highest-priority non-idle status across direct manual subtrees */
  status?: NodeRunStatus;
  /** Direct manual child node IDs */
  manualRootIds: string[];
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
 * Returns true if the document contains at least one tool node marked `manualOnly`.
 */
export function hasManualNodes(doc: WorkflowDocument | null | undefined): boolean {
  if (!doc) return false;
  return doc.nodes.some((n) => n.kind === 'tool' && Boolean(n.manualOnly));
}

/**
 * Count total `manualOnly` root branches (direct manual children of non-manual nodes).
 */
export function countManualSubtreeRoots(doc: WorkflowDocument | null | undefined): number {
  if (!doc) return 0;
  const byId = new Map(doc.nodes.map((n) => [n.id, n]));
  let count = 0;
  for (const node of doc.nodes) {
    if (node.kind !== 'tool' || !node.manualOnly) continue;
    let ancestorManual = false;
    let cursor = node.parentId ? byId.get(node.parentId) : undefined;
    const seen = new Set<string>([node.id]);
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      if (cursor.kind === 'tool' && cursor.manualOnly) {
        ancestorManual = true;
        break;
      }
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
    }
    if (!ancestorManual) {
      count += 1;
    }
  }
  return count;
}

/**
 * Given any node inside a manualOnly subtree, returns the ID of the nearest non-manual
 * ancestor whose Quick Actions capsule owns that subtree (or null if the node is not manual).
 */
export function findManualAnchorParentId(
  doc: WorkflowDocument | null | undefined,
  nodeId: string
): string | null {
  if (!doc) return null;
  const byId = new Map(doc.nodes.map((n) => [n.id, n]));
  const start = byId.get(nodeId);
  if (!start || start.kind !== 'tool') return null;

  const chain: WorkflowNode[] = [];
  const seen = new Set<string>();
  let cursor: WorkflowNode | undefined = start;
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    chain.unshift(cursor);
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }

  for (const n of chain) {
    if (n.kind === 'tool' && n.manualOnly) {
      return n.parentId;
    }
  }
  return null;
}

/**
 * Build flattened Quick Actions entries for all direct `manualOnly` children under `parentId`.
 * Single leaves map 1:1; linear or branching subtrees flatten to one clickable action per leaf
 * with intermediate nodes summarized into a compact `contextLabel`.
 */
export function collectQuickActionsForParent(
  doc: WorkflowDocument,
  parentId: string,
  toolsById: Map<string, ToolManifest>,
  states: Record<string, NodeRuntimeState> = {},
  options: { isRunMode?: boolean } = {}
): QuickActionEntry[] {
  const byParent = buildChildrenByParent(doc);
  const directManualChildren = (byParent.get(parentId) || []).filter(
    (child) => child.kind === 'tool' && Boolean(child.manualOnly)
  );
  if (directManualChildren.length === 0) return [];

  const entries: QuickActionEntry[] = [];
  const visited = new Set<string>();

  const formatSegment = (node: WorkflowNode): string => {
    const display = resolveNodeDisplay(
      node,
      node.toolId ? toolsById.get(node.toolId) : undefined,
      states[node.id],
      doc.inputs,
      { isRunMode: options.isRunMode }
    );
    return display.detail || display.primary;
  };

  const walk = (node: WorkflowNode, manualRootId: string, path: WorkflowNode[]) => {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    const nextPath = [...path, node];
    const children = (byParent.get(node.id) || []).filter((c) => c.kind === 'tool');

    if (children.length === 0) {
      const manifest = node.toolId ? toolsById.get(node.toolId) : undefined;
      const display = resolveNodeDisplay(
        node,
        manifest,
        states[node.id],
        doc.inputs,
        { isRunMode: options.isRunMode }
      );
      const intermediates = nextPath.slice(0, -1);
      const contextLabel =
        intermediates.length > 0
          ? intermediates.map(formatSegment).filter(Boolean).join(' / ')
          : undefined;

      const chainNodeIds = nextPath.map((n) => n.id);
      const leafStatus = states[node.id]?.status || 'idle';
      let effectiveStatus: NodeRunStatus = leafStatus;
      let focusNodeId = node.id;

      // If the leaf itself is idle/stopped, surface an active/failed intermediate node's status
      if (effectiveStatus === 'idle' || effectiveStatus === 'stopped') {
        for (const n of nextPath) {
          const st = states[n.id]?.status;
          if (st === 'running' || st === 'waiting' || st === 'failed') {
            effectiveStatus = st;
            focusNodeId = n.id;
            break;
          }
        }
      }

      entries.push({
        id: node.id,
        node,
        tool: manifest,
        title: display.primary,
        ...(display.detail ? { detail: display.detail } : {}),
        ...(contextLabel ? { contextLabel } : {}),
        chainNodeIds,
        status: effectiveStatus,
        focusNodeId,
        manualRootId,
      });
      return;
    }

    for (const child of children) {
      walk(child, manualRootId, nextPath);
    }
  };

  for (const manualRoot of directManualChildren) {
    walk(manualRoot, manualRoot.id, []);
  }

  return entries;
}

/**
 * Summarize direct `manualOnly` subtrees under `parentId` for rendering the Quick Actions capsule.
 */
export function summarizeQuickActionsForParent(
  doc: WorkflowDocument,
  parentId: string,
  toolsById: Map<string, ToolManifest>,
  states: Record<string, NodeRuntimeState> = {},
  options: { isRunMode?: boolean } = {}
): ParentQuickActionsSummary | null {
  const byParent = buildChildrenByParent(doc);
  const directManualChildren = (byParent.get(parentId) || []).filter(
    (child) => child.kind === 'tool' && Boolean(child.manualOnly)
  );
  if (directManualChildren.length === 0) return null;

  const entries = collectQuickActionsForParent(doc, parentId, toolsById, states, options);
  const allHiddenIds = new Set<string>();
  const stack = [...directManualChildren];
  while (stack.length > 0) {
    const curr = stack.pop()!;
    if (allHiddenIds.has(curr.id)) continue;
    allHiddenIds.add(curr.id);
    for (const child of byParent.get(curr.id) || []) {
      if (child.kind === 'tool' && !allHiddenIds.has(child.id)) {
        stack.push(child);
      }
    }
  }

  let bestStatus: NodeRunStatus | undefined;
  let bestPriority = 0;
  for (const id of allHiddenIds) {
    const st = states[id]?.status;
    if (!st) continue;
    const priority = STATUS_PRIORITY[st] ?? 0;
    if (priority > bestPriority) {
      bestPriority = priority;
      bestStatus = st;
    }
  }

  return {
    parentId,
    actionCount: entries.length,
    totalNodeCount: allHiddenIds.size,
    ...(bestStatus ? { status: bestStatus } : {}),
    manualRootIds: directManualChildren.map((c) => c.id),
  };
}

/**
 * Partition quick action entries into directly visible satellite chips (up to `maxVisible`,
 * prioritizing active/failed items while preserving relative order) and overflow count.
 */
export function selectVisibleQuickActions(
  entries: QuickActionEntry[],
  maxVisible: number = MAX_VISIBLE_SATELLITE_ACTIONS
): { visible: QuickActionEntry[]; overflowCount: number } {
  if (entries.length <= maxVisible) {
    return { visible: entries, overflowCount: 0 };
  }

  const isPriority = (entry: QuickActionEntry) =>
    entry.status === 'running' ||
    entry.status === 'waiting' ||
    entry.status === 'ready' ||
    entry.status === 'failed';

  const pickedIds = new Set<string>();
  for (const entry of entries) {
    if (pickedIds.size >= maxVisible) break;
    if (isPriority(entry)) {
      pickedIds.add(entry.id);
    }
  }
  for (const entry of entries) {
    if (pickedIds.size >= maxVisible) break;
    pickedIds.add(entry.id);
  }

  const visible = entries.filter((e) => pickedIds.has(e.id));
  return {
    visible,
    overflowCount: Math.max(0, entries.length - visible.length),
  };
}

/**
 * Collect node IDs that are currently folded into Quick Actions capsules when manual branches are hidden.
 */
export function getFoldedManualNodeIds(
  doc: WorkflowDocument,
  options: {
    showManualBranches?: boolean;
    expandedManualParentIds?: ReadonlySet<string>;
  } = {}
): Set<string> {
  if (options.showManualBranches) {
    return new Set();
  }
  const byParent = buildChildrenByParent(doc);
  const folded = new Set<string>();
  const visited = new Set<string>();
  const rootNode = doc.nodes.find((n) => n.parentId === null) || doc.nodes[0];
  if (!rootNode) return folded;

  const markSubtreeFolded = (nodeId: string) => {
    if (folded.has(nodeId)) return;
    folded.add(nodeId);
    for (const child of byParent.get(nodeId) || []) {
      markSubtreeFolded(child.id);
    }
  };

  const walk = (node: WorkflowNode) => {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    const parentExpanded = Boolean(options.expandedManualParentIds?.has(node.id));
    for (const child of byParent.get(node.id) || []) {
      if (child.kind === 'tool' && child.manualOnly && !parentExpanded) {
        markSubtreeFolded(child.id);
      } else {
        walk(child);
      }
    }
  };

  walk(rootNode);
  return folded;
}

export function readShowManualBranchesPreference(
  storage?: Pick<Storage, 'getItem'> | null
): boolean {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
    if (!store) return false;
    return store.getItem(SHOW_MANUAL_BRANCHES_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeShowManualBranchesPreference(
  show: boolean,
  storage?: Pick<Storage, 'setItem'> | null
): void {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
    if (!store) return;
    store.setItem(SHOW_MANUAL_BRANCHES_STORAGE_KEY, show ? '1' : '0');
  } catch {
    // ignore storage errors
  }
}
