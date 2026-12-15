import type { WorkflowDocument, WorkflowNode } from './types';

export const TMIND_CLIPBOARD_MARKER = 'tmind-nodes';
export const TMIND_CLIPBOARD_VERSION = 1;
export const TMIND_CLIPBOARD_STORAGE_KEY = 'tmind:clipboard:v1';

export interface ClipboardNodePayload {
  id: string;
  parentId: string | null;
  toolId: string;
  title: string;
  params: Record<string, unknown>;
  pauseAfter?: boolean;
  manualOnly?: boolean;
  runOnce?: boolean;
}

export interface NodeClipboardEnvelope {
  type: typeof TMIND_CLIPBOARD_MARKER;
  version: typeof TMIND_CLIPBOARD_VERSION;
  sourceWorkflowId?: string;
  rootCount: number;
  nodes: ClipboardNodePayload[];
}

function toIdSet(selectedIds: ReadonlySet<string> | Iterable<string>): Set<string> {
  return selectedIds instanceof Set ? new Set(selectedIds) : new Set(selectedIds);
}

function cloneParams(params: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return {};
  }
  try {
    return structuredClone(params);
  } catch {
    return JSON.parse(JSON.stringify(params)) as Record<string, unknown>;
  }
}

/**
 * Returns selected tool node IDs whose ancestors are NOT also selected,
 * preserving workflow document order. Excludes the root node.
 */
export function getTopLevelSelectedToolIds(
  doc: WorkflowDocument,
  selectedIds: ReadonlySet<string> | Iterable<string>
): string[] {
  const selected = toIdSet(selectedIds);
  if (selected.size === 0) return [];

  const byId = new Map<string, WorkflowNode>(doc.nodes.map((n) => [n.id, n]));
  const selectedToolIds = new Set<string>();
  for (const id of selected) {
    const node = byId.get(id);
    if (node && node.kind === 'tool' && node.id !== 'root') {
      selectedToolIds.add(id);
    }
  }

  if (selectedToolIds.size === 0) return [];

  const hasSelectedAncestor = (node: WorkflowNode): boolean => {
    let cursor = node.parentId ? byId.get(node.parentId) : undefined;
    const seen = new Set<string>([node.id]);
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      if (selectedToolIds.has(cursor.id)) {
        return true;
      }
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
    }
    return false;
  };

  const result: string[] = [];
  for (const node of doc.nodes) {
    if (selectedToolIds.has(node.id) && !hasSelectedAncestor(node)) {
      result.push(node.id);
    }
  }
  return result;
}

/**
 * Builds a serializable clipboard envelope containing every top-level selected tool node
 * along with its complete descendant subtree. Runtime `resolvedContext` is stripped.
 */
export function buildClipboardEnvelope(
  doc: WorkflowDocument,
  selectedIds: ReadonlySet<string> | Iterable<string>
): NodeClipboardEnvelope | null {
  const topLevelIds = getTopLevelSelectedToolIds(doc, selectedIds);
  if (topLevelIds.length === 0) return null;

  const byId = new Map<string, WorkflowNode>(doc.nodes.map((n) => [n.id, n]));
  const childrenByParent = new Map<string, WorkflowNode[]>();
  for (const node of doc.nodes) {
    if (!node.parentId) continue;
    const list = childrenByParent.get(node.parentId) || [];
    list.push(node);
    childrenByParent.set(node.parentId, list);
  }

  const visited = new Set<string>();
  const nodes: ClipboardNodePayload[] = [];

  const collect = (node: WorkflowNode, isRoot: boolean) => {
    if (visited.has(node.id) || node.kind !== 'tool' || !node.toolId) return;
    visited.add(node.id);
    nodes.push({
      id: node.id,
      parentId: isRoot ? null : node.parentId,
      toolId: node.toolId,
      title: node.title,
      params: cloneParams(node.params),
      ...(node.pauseAfter ? { pauseAfter: true } : {}),
      ...(node.manualOnly ? { manualOnly: true } : {}),
      ...(node.runOnce && !node.manualOnly ? { runOnce: true } : {}),
    });

    const children = childrenByParent.get(node.id) || [];
    for (const child of children) {
      collect(child, false);
    }
  };

  for (const rootId of topLevelIds) {
    const node = byId.get(rootId);
    if (node) {
      collect(node, true);
    }
  }

  if (nodes.length === 0) return null;

  return {
    type: TMIND_CLIPBOARD_MARKER,
    version: TMIND_CLIPBOARD_VERSION,
    sourceWorkflowId: doc.id,
    rootCount: topLevelIds.length,
    nodes,
  };
}

export function serializeClipboardEnvelope(envelope: NodeClipboardEnvelope): string {
  return JSON.stringify(envelope);
}

export function parseClipboardEnvelope(
  raw: string | null | undefined
): NodeClipboardEnvelope | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return null;

  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.type !== TMIND_CLIPBOARD_MARKER ||
      parsed.version !== TMIND_CLIPBOARD_VERSION ||
      !Array.isArray(parsed.nodes)
    ) {
      return null;
    }

    const seenIds = new Set<string>();
    const validNodes: ClipboardNodePayload[] = [];

    for (const item of parsed.nodes) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      const id = typeof obj.id === 'string' ? obj.id.trim() : '';
      const toolId = typeof obj.toolId === 'string' ? obj.toolId.trim() : '';
      if (!id || !toolId || seenIds.has(id)) continue;
      seenIds.add(id);

      const parentId =
        typeof obj.parentId === 'string' && obj.parentId.trim() ? obj.parentId.trim() : null;
      const title = typeof obj.title === 'string' && obj.title.trim() ? obj.title : toolId;
      const params =
        obj.params && typeof obj.params === 'object' && !Array.isArray(obj.params)
          ? cloneParams(obj.params as Record<string, unknown>)
          : {};

      validNodes.push({
        id,
        parentId,
        toolId,
        title,
        params,
        ...(obj.pauseAfter ? { pauseAfter: true } : {}),
        ...(obj.manualOnly ? { manualOnly: true } : {}),
        ...(obj.runOnce && !obj.manualOnly ? { runOnce: true } : {}),
      });
    }

    if (validNodes.length === 0) return null;

    const rootCount = validNodes.filter(
      (n) => !n.parentId || !seenIds.has(n.parentId)
    ).length;

    return {
      type: TMIND_CLIPBOARD_MARKER,
      version: TMIND_CLIPBOARD_VERSION,
      ...(typeof parsed.sourceWorkflowId === 'string'
        ? { sourceWorkflowId: parsed.sourceWorkflowId }
        : {}),
      rootCount: Math.max(1, rootCount),
      nodes: validNodes,
    };
  } catch {
    return null;
  }
}

/**
 * Resolves the target parent node ID when pasting via keyboard shortcut.
 * - 1 selected node -> attach as children of that node
 * - 0 selected nodes -> attach to root
 * - >1 selected nodes -> if all top-level selected tool nodes share a parent, attach there; else root
 */
export function resolvePasteTargetParentId(
  doc: WorkflowDocument,
  selectedIds: ReadonlySet<string> | Iterable<string>
): string | null {
  const byId = new Map<string, WorkflowNode>(doc.nodes.map((n) => [n.id, n]));
  const rootNode = doc.nodes.find((n) => n.parentId === null) || doc.nodes[0];
  if (!rootNode) return null;

  const validSelected = Array.from(toIdSet(selectedIds)).filter((id) => byId.has(id));
  if (validSelected.length === 0) {
    return rootNode.id;
  }
  if (validSelected.length === 1) {
    return validSelected[0];
  }

  const topLevelIds = getTopLevelSelectedToolIds(doc, validSelected);
  if (topLevelIds.length > 0) {
    const parentIds = new Set(
      topLevelIds.map((id) => byId.get(id)?.parentId).filter((pid): pid is string => Boolean(pid))
    );
    if (parentIds.size === 1) {
      const onlyParent = Array.from(parentIds)[0];
      if (byId.has(onlyParent)) {
        return onlyParent;
      }
    }
  }

  return rootNode.id;
}

export function readClipboardStorage(): NodeClipboardEnvelope | null {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    return parseClipboardEnvelope(window.localStorage.getItem(TMIND_CLIPBOARD_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function writeClipboardStorage(envelope: NodeClipboardEnvelope): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(
      TMIND_CLIPBOARD_STORAGE_KEY,
      serializeClipboardEnvelope(envelope)
    );
  } catch {
    // ignore storage quota / privacy restrictions
  }
}

export function writeSystemClipboard(envelope: NodeClipboardEnvelope): void {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
  try {
    void navigator.clipboard.writeText(serializeClipboardEnvelope(envelope)).catch(() => {});
  } catch {
    // ignore clipboard restrictions
  }
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;

  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback for non-secure contexts or permission quirks.
    }
  }

  if (typeof document === 'undefined' || !document.body) {
    return false;
  }

  const previousFocus = document.activeElement;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);

  let copied = false;
  try {
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    copied = typeof document.execCommand === 'function' && document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    document.body.removeChild(textarea);
    if (previousFocus && typeof (previousFocus as HTMLElement).focus === 'function') {
      try {
        (previousFocus as HTMLElement).focus({ preventScroll: true });
      } catch {
        // ignore focus restoration failures
      }
    }
  }

  return copied;
}
