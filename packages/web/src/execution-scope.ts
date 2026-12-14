import type { WorkflowDocument, WorkflowNode } from './types';

export interface SelectionExecutionScope {
  includedNodeIds: string[];
  explicitNodeIds: string[];
  autoAncestorIds: string[];
}

export interface ExecutionPreviewHighlight {
  includedNodeIds: Set<string>;
  explicitNodeIds: Set<string>;
  autoAncestorIds: Set<string>;
  highlightedEdgeIds: Set<string>;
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

export function getManualBlockedNodeIds(doc: WorkflowDocument | null | undefined): Set<string> {
  if (!doc) return new Set();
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

export function resolveDefaultAutoExecutionScope(
  doc: WorkflowDocument | null | undefined,
  fromNodeId: string = 'root'
): string[] {
  if (!doc) return [];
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

export function resolveSelectionExecutionScope(
  doc: WorkflowDocument | null | undefined,
  selectedNodeIds: Iterable<string>,
  options: { includeSubtreeOnSingle?: boolean } = {}
): SelectionExecutionScope {
  if (!doc) {
    return { includedNodeIds: [], explicitNodeIds: [], autoAncestorIds: [] };
  }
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

export function buildExecutionPreviewHighlight(
  doc: WorkflowDocument | null | undefined,
  scope: SelectionExecutionScope | null | undefined
): ExecutionPreviewHighlight | null {
  if (!doc || !scope || scope.includedNodeIds.length === 0) {
    return null;
  }
  const includedNodeIds = new Set(scope.includedNodeIds);
  const explicitNodeIds = new Set(scope.explicitNodeIds);
  const autoAncestorIds = new Set(scope.autoAncestorIds);
  const highlightedEdgeIds = new Set<string>();

  for (const node of doc.nodes) {
    if (node.kind === 'tool' && includedNodeIds.has(node.id) && node.parentId) {
      highlightedEdgeIds.add(`${node.parentId}->${node.id}`);
    }
  }

  return {
    includedNodeIds,
    explicitNodeIds,
    autoAncestorIds,
    highlightedEdgeIds,
  };
}
