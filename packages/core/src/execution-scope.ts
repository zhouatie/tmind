import type { WorkflowDocument, WorkflowNode } from './types.js';

export interface SelectionExecutionScope {
  /** Ordered tool node IDs included in the execution scope (ancestors + target nodes). */
  includedNodeIds: string[];
  /** Tool node IDs explicitly targeted by the user (or expanded non-manual branch on single-select). */
  explicitNodeIds: string[];
  /** Missing upstream ancestor tool node IDs auto-included to satisfy context dependencies. */
  autoAncestorIds: string[];
}

export interface ResolveSelectionScopeOptions {
  /**
   * When exactly one tool node is selected, also include its automatic (non-manualOnly)
   * descendant subtree so clicking a branch entry runs the whole branch.
   * Defaults to true.
   */
  includeSubtreeOnSingle?: boolean;
}

function buildTreeMaps(doc: WorkflowDocument): {
  byId: Map<string, WorkflowNode>;
  childrenByParent: Map<string | null, WorkflowNode[]>;
  rootId: string;
} {
  const byId = new Map<string, WorkflowNode>();
  const childrenByParent = new Map<string | null, WorkflowNode[]>();
  let rootId = 'root';

  for (const node of doc.nodes) {
    byId.set(node.id, node);
    const list = childrenByParent.get(node.parentId) || [];
    list.push(node);
    childrenByParent.set(node.parentId, list);
    if (node.kind === 'root' || node.parentId === null) {
      rootId = node.id;
    }
  }

  return { byId, childrenByParent, rootId };
}

function orderToolNodeIds(doc: WorkflowDocument, idSet: ReadonlySet<string>): string[] {
  if (idSet.size === 0) return [];
  const { byId, childrenByParent, rootId } = buildTreeMaps(doc);
  const ordered: string[] = [];
  const visited = new Set<string>();

  const walk = (nodeId: string) => {
    if (visited.has(nodeId)) return;
    visited.add(nodeId);
    const node = byId.get(nodeId);
    if (node && node.kind === 'tool' && idSet.has(node.id)) {
      ordered.push(node.id);
    }
    for (const child of childrenByParent.get(nodeId) || []) {
      walk(child.id);
    }
  };

  if (byId.has(rootId)) {
    walk(rootId);
  }
  for (const node of doc.nodes) {
    if (!visited.has(node.id)) {
      walk(node.id);
    }
  }
  return ordered;
}

/**
 * Returns every tool node ID that is either marked `manualOnly` itself
 * or descends from a `manualOnly` ancestor.
 */
export function getManualBlockedNodeIds(doc: WorkflowDocument): Set<string> {
  const { byId, childrenByParent, rootId } = buildTreeMaps(doc);
  const blocked = new Set<string>();
  const visited = new Set<string>();

  const walk = (nodeId: string, ancestorBlocked: boolean) => {
    if (visited.has(nodeId)) return;
    visited.add(nodeId);
    const node = byId.get(nodeId);
    if (!node) return;
    const isBlocked = node.kind === 'tool' && (ancestorBlocked || Boolean(node.manualOnly));
    if (isBlocked) {
      blocked.add(node.id);
    }
    for (const child of childrenByParent.get(nodeId) || []) {
      walk(child.id, isBlocked);
    }
  };

  if (byId.has(rootId)) {
    walk(rootId, false);
  }
  for (const node of doc.nodes) {
    if (!visited.has(node.id)) {
      walk(node.id, false);
    }
  }
  return blocked;
}

/**
 * Returns ancestor tool node IDs from top (closest to root) to immediate parent,
 * excluding `nodeId` itself and the root node.
 */
export function getAncestorToolIds(doc: WorkflowDocument, nodeId: string): string[] {
  const byId = new Map(doc.nodes.map((n) => [n.id, n]));
  const start = byId.get(nodeId);
  if (!start) return [];

  const ancestors: string[] = [];
  const seen = new Set<string>([start.id]);
  let cursor = start.parentId ? byId.get(start.parentId) : undefined;
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    if (cursor.kind === 'tool') {
      ancestors.push(cursor.id);
    }
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  ancestors.reverse();
  return ancestors;
}

/**
 * Returns ordered tool node IDs that would run automatically under default rules
 * (skipping any `manualOnly` child branch and its descendants).
 *
 * When `fromNodeId` is a tool node, `fromNodeId` itself is always included even if
 * marked `manualOnly` (explicit trigger), while its `manualOnly` children are still skipped.
 */
export function resolveDefaultAutoExecutionScope(
  doc: WorkflowDocument,
  fromNodeId: string = 'root'
): string[] {
  const { byId, childrenByParent, rootId } = buildTreeMaps(doc);
  const startId = byId.has(fromNodeId) ? fromNodeId : rootId;
  const startNode = byId.get(startId);
  if (!startNode) return [];

  const result: string[] = [];
  const visited = new Set<string>();

  const walkChildren = (parentId: string) => {
    for (const child of childrenByParent.get(parentId) || []) {
      if (visited.has(child.id)) continue;
      if (child.kind !== 'tool' || child.manualOnly) continue;
      visited.add(child.id);
      result.push(child.id);
      walkChildren(child.id);
    }
  };

  visited.add(startNode.id);
  if (startNode.kind === 'tool') {
    result.push(startNode.id);
  }
  walkChildren(startNode.id);
  return result;
}

/**
 * Normalizes an explicit `includedNodeIds` list into a valid, ancestor-closed set of
 * tool node IDs present in `doc`. Returns `undefined` if `includedNodeIds` is omitted.
 */
export function normalizeIncludedNodeIds(
  doc: WorkflowDocument,
  includedNodeIds?: Iterable<string>
): string[] | undefined {
  if (includedNodeIds === undefined) {
    return undefined;
  }
  const byId = new Map(doc.nodes.map((n) => [n.id, n]));
  const closed = new Set<string>();

  for (const rawId of includedNodeIds) {
    const node = byId.get(rawId);
    if (!node || node.kind !== 'tool') continue;
    closed.add(node.id);
    for (const ancId of getAncestorToolIds(doc, node.id)) {
      closed.add(ancId);
    }
  }

  return orderToolNodeIds(doc, closed);
}

/**
 * Resolves the execution scope for a user's canvas selection (single node or multi-selection):
 * - Single tool node: includes the node itself (even if manualOnly), its non-manualOnly
 *   descendants (when `includeSubtreeOnSingle !== false`), and all upstream tool ancestors.
 * - Multiple tool nodes: includes exactly the selected tool nodes plus any missing upstream
 *   tool ancestors (never pulls in unselected sibling branches or unselected descendants).
 */
export function resolveSelectionExecutionScope(
  doc: WorkflowDocument,
  selectedNodeIds: Iterable<string>,
  options: ResolveSelectionScopeOptions = {}
): SelectionExecutionScope {
  const { byId, childrenByParent } = buildTreeMaps(doc);
  const selectedToolIds = new Set<string>();

  for (const rawId of selectedNodeIds) {
    const node = byId.get(rawId);
    if (node && node.kind === 'tool') {
      selectedToolIds.add(node.id);
    }
  }

  if (selectedToolIds.size === 0) {
    return { includedNodeIds: [], explicitNodeIds: [], autoAncestorIds: [] };
  }

  const explicitSet = new Set<string>(selectedToolIds);

  if (selectedToolIds.size === 1 && options.includeSubtreeOnSingle !== false) {
    const [onlyId] = Array.from(selectedToolIds);
    const walkNonManualDescendants = (parentId: string) => {
      for (const child of childrenByParent.get(parentId) || []) {
        if (child.kind !== 'tool' || child.manualOnly) continue;
        if (!explicitSet.has(child.id)) {
          explicitSet.add(child.id);
          walkNonManualDescendants(child.id);
        }
      }
    };
    walkNonManualDescendants(onlyId);
  }

  const includedSet = new Set<string>(explicitSet);
  const autoAncestorSet = new Set<string>();

  for (const id of explicitSet) {
    for (const ancId of getAncestorToolIds(doc, id)) {
      if (!explicitSet.has(ancId)) {
        autoAncestorSet.add(ancId);
      }
      includedSet.add(ancId);
    }
  }

  return {
    includedNodeIds: orderToolNodeIds(doc, includedSet),
    explicitNodeIds: orderToolNodeIds(doc, explicitSet),
    autoAncestorIds: orderToolNodeIds(doc, autoAncestorSet),
  };
}
