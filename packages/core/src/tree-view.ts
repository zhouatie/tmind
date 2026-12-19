import fs from 'node:fs';
import path from 'node:path';
import type {
  TreeViewDocument,
  TreeViewNode,
  TreeViewNodeStatus,
  TreeViewStats,
} from './types.js';

const VALID_STATUSES = new Set<TreeViewNodeStatus>([
  'pending',
  'running',
  'passed',
  'failed',
  'blocked',
  'skipped',
]);

function normalizeStatus(raw: unknown): TreeViewNodeStatus {
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase() as TreeViewNodeStatus;
    if (VALID_STATUSES.has(lower)) {
      return lower;
    }
  }
  return 'pending';
}

function normalizeNode(raw: unknown, fallbackId: string): TreeViewNode {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  const id =
    typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : fallbackId;
  const title =
    typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : id;
  const childrenRaw = Array.isArray(obj.children) ? obj.children : [];
  const children = childrenRaw.map((child, idx) =>
    normalizeNode(child, `${id}.${idx + 1}`)
  );

  const node: TreeViewNode = {
    id,
    title,
    status: normalizeStatus(obj.status),
    enabled: obj.enabled === false ? false : true,
  };

  if (typeof obj.kind === 'string' && obj.kind.trim()) {
    node.kind = obj.kind.trim();
  }
  if (typeof obj.description === 'string' && obj.description.trim()) {
    node.description = obj.description.trim();
  }
  if (typeof obj.runner === 'string' && obj.runner.trim()) {
    node.runner = obj.runner.trim();
  }
  if (typeof obj.runnerUrl === 'string' && obj.runnerUrl.trim()) {
    node.runnerUrl = obj.runnerUrl.trim();
  }
  if (typeof obj.durationMs === 'number' && Number.isFinite(obj.durationMs) && obj.durationMs >= 0) {
    node.durationMs = obj.durationMs;
  }
  if (typeof obj.startedAt === 'string' && obj.startedAt.trim()) {
    node.startedAt = obj.startedAt.trim();
  }
  if (typeof obj.finishedAt === 'string' && obj.finishedAt.trim()) {
    node.finishedAt = obj.finishedAt.trim();
  }
  if (typeof obj.error === 'string' && obj.error.trim()) {
    node.error = obj.error.trim();
  }
  if (typeof obj.note === 'string' && obj.note.trim()) {
    node.note = obj.note.trim();
  }
  if (typeof obj.screenshotPath === 'string' && obj.screenshotPath.trim()) {
    node.screenshotPath = obj.screenshotPath.trim();
  }
  if (typeof obj.reportPath === 'string' && obj.reportPath.trim()) {
    node.reportPath = obj.reportPath.trim();
  }
  if (typeof obj.logSnippet === 'string' && obj.logSnippet.trim()) {
    node.logSnippet = obj.logSnippet.trim();
  }
  if (obj.meta && typeof obj.meta === 'object' && !Array.isArray(obj.meta)) {
    node.meta = obj.meta as Record<string, unknown>;
  }
  if (children.length > 0) {
    node.children = children;
  }
  return node;
}

export function normalizeTreeViewDocument(raw: unknown): TreeViewDocument | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const rootRaw = obj.root && typeof obj.root === 'object' ? obj.root : null;
  if (!rootRaw) {
    return null;
  }
  const root = normalizeNode(rootRaw, 'root');
  const title =
    typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : root.title;

  return {
    version: 1,
    title,
    ...(typeof obj.subtitle === 'string' && obj.subtitle.trim()
      ? { subtitle: obj.subtitle.trim() }
      : {}),
    ...(typeof obj.updatedAt === 'string' && obj.updatedAt.trim()
      ? { updatedAt: obj.updatedAt.trim() }
      : {}),
    ...(typeof obj.externalUrl === 'string' && obj.externalUrl.trim()
      ? { externalUrl: obj.externalUrl.trim() }
      : {}),
    root,
  };
}

export function computeTreeViewStats(doc: TreeViewDocument): TreeViewStats {
  const stats: TreeViewStats = {
    totalLeaves: 0,
    enabledLeaves: 0,
    passed: 0,
    failed: 0,
    blocked: 0,
    running: 0,
    pending: 0,
    skipped: 0,
  };

  const walk = (node: TreeViewNode, ancestorEnabled: boolean) => {
    const effectiveEnabled = ancestorEnabled && node.enabled !== false;
    const children = node.children || [];
    if (children.length === 0) {
      stats.totalLeaves += 1;
      if (effectiveEnabled) {
        stats.enabledLeaves += 1;
      }
      if (!effectiveEnabled || node.status === 'skipped') {
        stats.skipped += 1;
      } else if (node.status === 'passed') {
        stats.passed += 1;
      } else if (node.status === 'failed') {
        stats.failed += 1;
      } else if (node.status === 'blocked') {
        stats.blocked += 1;
      } else if (node.status === 'running') {
        stats.running += 1;
      } else {
        stats.pending += 1;
      }
      return;
    }
    for (const child of children) {
      walk(child, effectiveEnabled);
    }
  };

  walk(doc.root, true);
  return stats;
}

export function readTreeViewFile(filePath: string): {
  exists: boolean;
  tree: TreeViewDocument | null;
  stats: TreeViewStats | null;
} {
  if (!filePath || !fs.existsSync(filePath)) {
    return { exists: false, tree: null, stats: null };
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    const tree = normalizeTreeViewDocument(parsed);
    if (!tree) {
      return { exists: true, tree: null, stats: null };
    }
    return {
      exists: true,
      tree,
      stats: computeTreeViewStats(tree),
    };
  } catch {
    return { exists: true, tree: null, stats: null };
  }
}

function setSubtreeEnabled(node: TreeViewNode, enabled: boolean): void {
  node.enabled = enabled;
  if (node.children) {
    for (const child of node.children) {
      setSubtreeEnabled(child, enabled);
    }
  }
}

function syncAncestorEnabled(node: TreeViewNode): boolean {
  if (!node.children || node.children.length === 0) {
    return node.enabled !== false;
  }
  let anyEnabled = false;
  for (const child of node.children) {
    if (syncAncestorEnabled(child)) {
      anyEnabled = true;
    }
  }
  node.enabled = anyEnabled;
  return anyEnabled;
}

export function updateTreeViewSelection(
  filePath: string,
  options: {
    nodeId?: string;
    nodeIds?: string[];
    enabled: boolean;
    cascade?: boolean;
  }
): {
  tree: TreeViewDocument;
  stats: TreeViewStats;
} {
  const { exists, tree } = readTreeViewFile(filePath);
  if (!exists || !tree) {
    throw new Error(`Tree view file not found or invalid: ${filePath}`);
  }

  const targetIds = new Set<string>();
  if (typeof options.nodeId === 'string' && options.nodeId.trim()) {
    targetIds.add(options.nodeId.trim());
  }
  if (Array.isArray(options.nodeIds)) {
    for (const id of options.nodeIds) {
      if (typeof id === 'string' && id.trim()) {
        targetIds.add(id.trim());
      }
    }
  }
  if (targetIds.size === 0) {
    throw new Error('At least one nodeId is required.');
  }

  const cascade = options.cascade !== false;
  let matched = 0;

  const visit = (node: TreeViewNode) => {
    if (targetIds.has(node.id)) {
      matched += 1;
      if (cascade) {
        setSubtreeEnabled(node, options.enabled);
      } else {
        node.enabled = options.enabled;
      }
      return;
    }
    if (node.children) {
      for (const child of node.children) {
        visit(child);
      }
    }
  };

  visit(tree.root);
  if (matched === 0) {
    throw new Error('Target tree node not found.');
  }

  // Keep parent enabled flag coherent with children
  if (tree.root.children && tree.root.children.length > 0) {
    syncAncestorEnabled(tree.root);
  }
  tree.updatedAt = new Date().toISOString();

  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(tmpPath, `${JSON.stringify(tree, null, 2)}\n`, 'utf-8');
  fs.renameSync(tmpPath, filePath);

  return {
    tree,
    stats: computeTreeViewStats(tree),
  };
}

export function collectTreeReferencedAssets(tree: TreeViewDocument, baseDir?: string): Set<string> {
  const assets = new Set<string>();
  const walk = (node: TreeViewNode) => {
    if (node.screenshotPath) {
      const resolved = path.isAbsolute(node.screenshotPath)
        ? path.resolve(node.screenshotPath)
        : baseDir
          ? path.resolve(baseDir, node.screenshotPath)
          : path.resolve(node.screenshotPath);
      assets.add(resolved);
    }
    if (node.children) {
      for (const child of node.children) {
        walk(child);
      }
    }
  };
  walk(tree.root);
  return assets;
}

export function collectTreeReferencedReports(tree: TreeViewDocument, baseDir?: string): Set<string> {
  const reports = new Set<string>();
  const walk = (node: TreeViewNode) => {
    if (node.reportPath) {
      const resolved = path.isAbsolute(node.reportPath)
        ? path.resolve(node.reportPath)
        : baseDir
          ? path.resolve(baseDir, node.reportPath)
          : path.resolve(node.reportPath);
      reports.add(resolved);
    }
    if (node.children) {
      for (const child of node.children) {
        walk(child);
      }
    }
  };
  walk(tree.root);
  return reports;
}

function writeTreeViewAtomic(filePath: string, tree: TreeViewDocument): void {
  tree.updatedAt = new Date().toISOString();
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(tmpPath, `${JSON.stringify(tree, null, 2)}\n`, 'utf-8');
  fs.renameSync(tmpPath, filePath);
}

function findTreeNodeAndParent(
  current: TreeViewNode,
  targetId: string,
  parent: TreeViewNode | null = null
): { node: TreeViewNode; parent: TreeViewNode | null } | null {
  if (current.id === targetId) {
    return { node: current, parent };
  }
  if (current.children) {
    for (const child of current.children) {
      const hit = findTreeNodeAndParent(child, targetId, current);
      if (hit) return hit;
    }
  }
  return null;
}

function collectExistingTreeIds(node: TreeViewNode, bucket = new Set<string>()): Set<string> {
  bucket.add(node.id);
  if (node.children) {
    for (const child of node.children) {
      collectExistingTreeIds(child, bucket);
    }
  }
  return bucket;
}

export function mutateTreeViewNode(
  filePath: string,
  mutation:
    | {
        action: 'update';
        nodeId: string;
        title?: string;
        description?: string;
        kind?: string;
      }
    | {
        action: 'addChild';
        parentId: string;
        title: string;
        description?: string;
        kind?: string;
        afterId?: string;
      }
    | {
        action: 'delete';
        nodeId: string;
      }
    | {
        action: 'move';
        nodeId: string;
        direction: 'up' | 'down';
      }
): {
  tree: TreeViewDocument;
  stats: TreeViewStats;
  affectedNodeId?: string;
} {
  const { exists, tree } = readTreeViewFile(filePath);
  if (!exists || !tree) {
    throw new Error(`Tree view file not found or invalid: ${filePath}`);
  }

  let affectedNodeId: string | undefined;

  if (mutation.action === 'update') {
    const hit = findTreeNodeAndParent(tree.root, mutation.nodeId);
    if (!hit) {
      throw new Error(`Tree node not found: ${mutation.nodeId}`);
    }
    if (typeof mutation.title === 'string') {
      const trimmed = mutation.title.trim();
      if (!trimmed) {
        throw new Error('Node title cannot be empty.');
      }
      hit.node.title = trimmed;
      if (hit.node.id === tree.root.id) {
        tree.title = trimmed;
      }
    }
    if (typeof mutation.description === 'string') {
      const trimmedDesc = mutation.description.trim();
      if (trimmedDesc) {
        hit.node.description = trimmedDesc;
      } else {
        delete hit.node.description;
      }
    }
    if (typeof mutation.kind === 'string' && mutation.kind.trim()) {
      hit.node.kind = mutation.kind.trim();
    }
    affectedNodeId = hit.node.id;
  } else if (mutation.action === 'addChild') {
    const hit = findTreeNodeAndParent(tree.root, mutation.parentId);
    if (!hit) {
      throw new Error(`Parent tree node not found: ${mutation.parentId}`);
    }
    const title = typeof mutation.title === 'string' ? mutation.title.trim() : '';
    if (!title) {
      throw new Error('Child node title cannot be empty.');
    }
    const existingIds = collectExistingTreeIds(tree.root);
    const baseKind =
      typeof mutation.kind === 'string' && mutation.kind.trim()
        ? mutation.kind.trim()
        : hit.node.id === tree.root.id
          ? 'entry'
          : hit.node.kind === 'entry'
            ? 'case'
            : 'step';
    let idx = (hit.node.children?.length || 0) + 1;
    let newId = `${hit.node.id}-${baseKind}-${idx}`;
    while (existingIds.has(newId)) {
      idx += 1;
      newId = `${hit.node.id}-${baseKind}-${idx}`;
    }
    const childNode: TreeViewNode = {
      id: newId,
      kind: baseKind,
      title,
      ...(typeof mutation.description === 'string' && mutation.description.trim()
        ? { description: mutation.description.trim() }
        : {}),
      status: 'pending',
      enabled: hit.node.enabled !== false,
    };
    if (!hit.node.children) {
      hit.node.children = [];
    }
    const afterIdx =
      typeof mutation.afterId === 'string' && mutation.afterId
        ? hit.node.children.findIndex((c) => c.id === mutation.afterId)
        : -1;
    if (afterIdx >= 0) {
      hit.node.children.splice(afterIdx + 1, 0, childNode);
    } else {
      hit.node.children.push(childNode);
    }
    affectedNodeId = childNode.id;
  } else if (mutation.action === 'move') {
    const hit = findTreeNodeAndParent(tree.root, mutation.nodeId);
    if (!hit || !hit.parent?.children) {
      throw new Error(`Tree node not found: ${mutation.nodeId}`);
    }
    const siblings = hit.parent.children;
    const from = siblings.findIndex((c) => c.id === mutation.nodeId);
    const to = mutation.direction === 'up' ? from - 1 : from + 1;
    if (from >= 0 && to >= 0 && to < siblings.length) {
      const [moved] = siblings.splice(from, 1);
      siblings.splice(to, 0, moved);
    }
    affectedNodeId = hit.node.id;
  } else if (mutation.action === 'delete') {
    if (mutation.nodeId === tree.root.id) {
      throw new Error('Cannot delete root tree node.');
    }
    const hit = findTreeNodeAndParent(tree.root, mutation.nodeId);
    if (!hit || !hit.parent?.children) {
      throw new Error(`Tree node not found: ${mutation.nodeId}`);
    }
    hit.parent.children = hit.parent.children.filter((c) => c.id !== mutation.nodeId);
    affectedNodeId = hit.parent.id;
  } else {
    throw new Error('Unsupported tree mutation action.');
  }

  if (tree.root.children && tree.root.children.length > 0) {
    syncAncestorEnabled(tree.root);
  }
  writeTreeViewAtomic(filePath, tree);

  return {
    tree,
    stats: computeTreeViewStats(tree),
    affectedNodeId,
  };
}

export function replaceTreeViewDocument(
  filePath: string,
  rawDocument: unknown
): {
  tree: TreeViewDocument;
  stats: TreeViewStats;
} {
  const normalized = normalizeTreeViewDocument(rawDocument);
  if (!normalized) {
    throw new Error('Invalid tree view document.');
  }
  if (normalized.root.children && normalized.root.children.length > 0) {
    syncAncestorEnabled(normalized.root);
  }
  writeTreeViewAtomic(filePath, normalized);
  return {
    tree: normalized,
    stats: computeTreeViewStats(normalized),
  };
}

function computeRollupStatus(
  rawChildren: Record<string, unknown>[],
  childStatuses: TreeViewNodeStatus[],
  effectiveEnabled: boolean
): TreeViewNodeStatus {
  const enabledIndices: number[] = [];
  for (let i = 0; i < rawChildren.length; i += 1) {
    if (rawChildren[i]?.enabled !== false) {
      enabledIndices.push(i);
    }
  }
  if (!effectiveEnabled || enabledIndices.length === 0) {
    return 'skipped';
  }
  if (childStatuses.includes('running')) {
    return 'running';
  }
  if (childStatuses.includes('blocked')) {
    return 'blocked';
  }
  if (childStatuses.includes('failed')) {
    return 'failed';
  }
  const allPassedOrSkipped = enabledIndices.every(
    (idx) => childStatuses[idx] === 'passed' || childStatuses[idx] === 'skipped'
  );
  const hasPassed = enabledIndices.some((idx) => childStatuses[idx] === 'passed');
  if (allPassedOrSkipped && hasPassed) {
    return 'passed';
  }
  return 'pending';
}

/**
 * Settle any stale `running` nodes in a tree view file (e.g. after a process is
 * interrupted or exits unexpectedly) by reverting them back to `pending` (or
 * `skipped` when disabled), clearing `startedAt`, and recomputing ancestor rollups.
 * No-op (does not write to disk) when no node is currently `running`.
 */
export function settleRunningTreeViewNodes(filePath: string): {
  changed: boolean;
  exists: boolean;
  tree: TreeViewDocument | null;
  stats: TreeViewStats | null;
} {
  if (!filePath || !fs.existsSync(filePath)) {
    return { changed: false, exists: false, tree: null, stats: null };
  }
  let rawDoc: Record<string, unknown>;
  try {
    const rawText = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { changed: false, exists: true, tree: null, stats: null };
    }
    rawDoc = parsed as Record<string, unknown>;
  } catch {
    return { changed: false, exists: true, tree: null, stats: null };
  }

  const rootRaw =
    rawDoc.root && typeof rawDoc.root === 'object' && !Array.isArray(rawDoc.root)
      ? (rawDoc.root as Record<string, unknown>)
      : null;
  if (!rootRaw) {
    return { changed: false, exists: true, tree: null, stats: null };
  }

  let changed = false;

  const walk = (
    node: Record<string, unknown>,
    ancestorEnabled: boolean
  ): { status: TreeViewNodeStatus; subtreeChanged: boolean } => {
    const effectiveEnabled = ancestorEnabled && node.enabled !== false;
    const rawChildren = Array.isArray(node.children)
      ? (node.children.filter(
          (c): c is Record<string, unknown> => Boolean(c && typeof c === 'object' && !Array.isArray(c))
        ))
      : [];

    const currentStatus = normalizeStatus(node.status);

    if (rawChildren.length === 0) {
      if (currentStatus === 'running') {
        const nextStatus: TreeViewNodeStatus = effectiveEnabled ? 'pending' : 'skipped';
        node.status = nextStatus;
        if ('startedAt' in node) {
          delete node.startedAt;
        }
        if ('runner' in node) {
          delete node.runner;
        }
        if ('runnerUrl' in node) {
          delete node.runnerUrl;
        }
        changed = true;
        return { status: nextStatus, subtreeChanged: true };
      }
      return {
        status: !effectiveEnabled ? 'skipped' : currentStatus,
        subtreeChanged: false,
      };
    }

    const childStatuses: TreeViewNodeStatus[] = [];
    let anyChildChanged = false;
    for (const child of rawChildren) {
      const res = walk(child, effectiveEnabled);
      childStatuses.push(res.status);
      if (res.subtreeChanged) {
        anyChildChanged = true;
      }
    }

    if (currentStatus === 'running' || anyChildChanged) {
      const nextStatus = computeRollupStatus(rawChildren, childStatuses, effectiveEnabled);
      let nodeChanged = anyChildChanged;
      if (node.status !== nextStatus) {
        node.status = nextStatus;
        nodeChanged = true;
      }
      if (nextStatus !== 'running' && 'startedAt' in node) {
        delete node.startedAt;
        nodeChanged = true;
      }
      if (nextStatus === 'pending' && currentStatus === 'running') {
        const anyExecutedChild = childStatuses.some(
          (st) => st === 'passed' || st === 'failed' || st === 'blocked'
        );
        if (!anyExecutedChild) {
          if ('runner' in node) {
            delete node.runner;
            nodeChanged = true;
          }
          if ('runnerUrl' in node) {
            delete node.runnerUrl;
            nodeChanged = true;
          }
        }
      }
      if (nodeChanged) {
        changed = true;
      }
      return { status: nextStatus, subtreeChanged: nodeChanged };
    }

    return {
      status: !effectiveEnabled ? 'skipped' : currentStatus,
      subtreeChanged: false,
    };
  };

  walk(rootRaw, true);

  if (changed) {
    rawDoc.updatedAt = new Date().toISOString();
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(tmpPath, `${JSON.stringify(rawDoc, null, 2)}\n`, 'utf-8');
    fs.renameSync(tmpPath, filePath);
  }

  const normalized = normalizeTreeViewDocument(rawDoc);
  if (!normalized) {
    return { changed, exists: true, tree: null, stats: null };
  }
  return {
    changed,
    exists: true,
    tree: normalized,
    stats: computeTreeViewStats(normalized),
  };
}
