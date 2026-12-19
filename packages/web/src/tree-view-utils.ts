import type { Edge, Node } from '@xyflow/react';
import type { TreeViewDocument, TreeViewNode, TreeViewNodeStatus } from './types';

export type TreeCheckState = 'checked' | 'unchecked' | 'indeterminate';

export type TreeNodeDiffKind = 'added' | 'modified';

export interface TreeViewDiff {
  nodeDiffById: Map<string, TreeNodeDiffKind>;
  ancestorOfDiffIds: Set<string>;
  addedCount: number;
  modifiedCount: number;
  removedCount: number;
  hasChanges: boolean;
}

export interface TreeNodeMeta {
  node: TreeViewNode;
  depth: number;
  parentId: string | null;
  siblingStepIndex?: number;
  effectiveEnabled: boolean;
  checkState: TreeCheckState;
  derivedStatus: TreeViewNodeStatus;
  runner?: string;
  runnerUrl?: string;
  showRunnerBadge: boolean;
  leafCount: number;
  enabledLeafCount: number;
  passedLeafCount: number;
  failedLeafCount: number;
}

export interface TreeActiveRunner {
  runner: string;
  runnerUrl?: string;
  nodeId: string;
  nodeTitle: string;
}

export interface TreeGraphResult {
  nodes: Node<TreeFlowNodeData>[];
  edges: Edge[];
  metaById: Map<string, TreeNodeMeta>;
  runningPathIds: Set<string>;
  problemPathIds: Set<string>;
  focusNodeId: string | null;
}

export interface TreeFlowNodeData extends Record<string, unknown> {
  meta: TreeNodeMeta;
  width: number;
  height: number;
  isSelected: boolean;
  isCollapsed: boolean;
  hasChildren: boolean;
  visibleChildCount: number;
  showCheckbox: boolean;
  isOnRunningPath: boolean;
  isOnProblemPath: boolean;
  diffKind?: TreeNodeDiffKind;
  onSelect: (id: string) => void;
  onToggleEnabled: (id: string, nextEnabled: boolean) => void;
  onToggleCollapse: (id: string) => void;
}

export const TREE_NODE_HEIGHT = 34;
const SIBLING_GAP = 12;
const BRANCH_GAP = 20;
const COLUMN_GAP = 52;

function estimateTextWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    width += ch.charCodeAt(0) > 127 ? 13 : 7.5;
  }
  return width;
}

function computeNodeWidth(
  meta: TreeNodeMeta,
  hasChildren: boolean,
  showCheckbox: boolean
): number {
  const titleW = estimateTextWidth(meta.node.title);
  const runnerW =
    meta.showRunnerBadge && meta.runner
      ? Math.min(164, estimateTextWidth(meta.runner) + 26)
      : 0;
  const chromeW =
    24 + // horizontal padding
    (showCheckbox ? 22 : 0) +
    22 + // status dot / step badge
    runnerW +
    (hasChildren ? 48 : 38); // meta count/duration + optional collapse button
  const minW = meta.depth === 0 ? 156 : 168;
  const maxW = runnerW > 0 ? (hasChildren ? 404 : 424) : hasChildren ? 248 : 300;
  return Math.round(Math.min(maxW, Math.max(minW, titleW + chromeW)));
}

function isCaseLikeBranch(node: TreeViewNode, depth: number): boolean {
  const kind = (node.kind || '').toLowerCase();
  if (kind === 'case' || kind === 'scenario') return true;
  const children = node.children || [];
  return (
    depth >= 2 &&
    children.length > 0 &&
    children.every((c) => !c.children || c.children.length === 0)
  );
}

export function computeTreeNodeMetaMap(root: TreeViewNode): Map<string, TreeNodeMeta> {
  const map = new Map<string, TreeNodeMeta>();

  const walk = (
    node: TreeViewNode,
    depth: number,
    parentId: string | null,
    ancestorEnabled: boolean,
    siblingStepIndex?: number
  ): TreeNodeMeta => {
    const selfEnabled = node.enabled !== false;
    const effectiveEnabled = ancestorEnabled && selfEnabled;
    const children = node.children || [];
    const ownRunner = typeof node.runner === 'string' && node.runner.trim() ? node.runner.trim() : undefined;
    const ownRunnerUrl =
      typeof node.runnerUrl === 'string' && node.runnerUrl.trim() ? node.runnerUrl.trim() : undefined;

    if (children.length === 0) {
      const status: TreeViewNodeStatus = !effectiveEnabled
        ? 'skipped'
        : node.status || 'pending';
      const meta: TreeNodeMeta = {
        node,
        depth,
        parentId,
        siblingStepIndex,
        effectiveEnabled,
        checkState: effectiveEnabled ? 'checked' : 'unchecked',
        derivedStatus: status,
        runner: ownRunner,
        runnerUrl: ownRunnerUrl,
        showRunnerBadge: false,
        leafCount: 1,
        enabledLeafCount: effectiveEnabled ? 1 : 0,
        passedLeafCount: status === 'passed' ? 1 : 0,
        failedLeafCount: status === 'failed' || status === 'blocked' ? 1 : 0,
      };
      map.set(node.id, meta);
      return meta;
    }

    let stepCounter = 0;
    const childMetas = children.map((child) => {
      const isStep = (!child.children || child.children.length === 0) && child.kind !== 'assert';
      if (isStep) stepCounter += 1;
      return walk(child, depth + 1, node.id, effectiveEnabled, isStep ? stepCounter : undefined);
    });

    const leafCount = childMetas.reduce((acc, c) => acc + c.leafCount, 0);
    const enabledLeafCount = childMetas.reduce((acc, c) => acc + c.enabledLeafCount, 0);
    const passedLeafCount = childMetas.reduce((acc, c) => acc + c.passedLeafCount, 0);
    const failedLeafCount = childMetas.reduce((acc, c) => acc + c.failedLeafCount, 0);

    let checkState: TreeCheckState = 'unchecked';
    if (enabledLeafCount === 0) {
      checkState = 'unchecked';
    } else if (enabledLeafCount === leafCount) {
      checkState = 'checked';
    } else {
      checkState = 'indeterminate';
    }

    const activeChildren = childMetas.filter((c) => c.enabledLeafCount > 0);
    let derivedStatus: TreeViewNodeStatus = 'pending';
    if (enabledLeafCount === 0) {
      derivedStatus = 'skipped';
    } else if (activeChildren.some((c) => c.derivedStatus === 'running')) {
      derivedStatus = 'running';
    } else if (activeChildren.some((c) => c.derivedStatus === 'blocked')) {
      derivedStatus = 'blocked';
    } else if (activeChildren.some((c) => c.derivedStatus === 'failed')) {
      derivedStatus = 'failed';
    } else if (
      activeChildren.length > 0 &&
      activeChildren.every((c) => c.derivedStatus === 'passed' || c.derivedStatus === 'skipped') &&
      passedLeafCount > 0
    ) {
      derivedStatus = 'passed';
    } else if (node.status && node.status !== 'pending') {
      derivedStatus = node.status;
    } else {
      derivedStatus = 'pending';
    }

    let runner = ownRunner;
    let runnerUrl = ownRunnerUrl;
    if (runner && !runnerUrl) {
      const matchingChild = activeChildren.find((c) => c.runner === runner && c.runnerUrl);
      if (matchingChild?.runnerUrl) {
        runnerUrl = matchingChild.runnerUrl;
      }
    } else if (!runner && isCaseLikeBranch(node, depth)) {
      const runningWithRunner = activeChildren.filter(
        (c) => c.derivedStatus === 'running' && c.runner
      );
      const candidates =
        runningWithRunner.length > 0
          ? runningWithRunner
          : activeChildren.filter(
              (c) =>
                c.derivedStatus !== 'pending' &&
                c.derivedStatus !== 'skipped' &&
                c.runner
            );
      const uniqueRunners = Array.from(new Set(candidates.map((c) => c.runner!)));
      if (uniqueRunners.length === 1) {
        runner = uniqueRunners[0];
        runnerUrl = candidates.find((c) => c.runnerUrl)?.runnerUrl;
      }
    }

    const meta: TreeNodeMeta = {
      node,
      depth,
      parentId,
      siblingStepIndex,
      effectiveEnabled: enabledLeafCount > 0,
      checkState,
      derivedStatus,
      runner,
      runnerUrl,
      showRunnerBadge: false,
      leafCount,
      enabledLeafCount,
      passedLeafCount,
      failedLeafCount,
    };
    map.set(node.id, meta);
    return meta;
  };

  walk(root, 0, null, true);

  // Top-down pass: show badge at the highest owning node (avoid repeating on every child step)
  // while inheriting runner metadata onto executed child nodes for the detail panel.
  const assignRunnerDisplay = (
    node: TreeViewNode,
    parentShownRunner?: string,
    parentRunner?: string,
    parentRunnerUrl?: string
  ) => {
    const meta = map.get(node.id);
    if (!meta) return;
    const isExecuted = meta.derivedStatus !== 'pending' && meta.derivedStatus !== 'skipped';
    const ownOrRolledRunner = meta.runner;

    if (meta.depth > 0 && isExecuted && ownOrRolledRunner && ownOrRolledRunner !== parentShownRunner) {
      meta.showRunnerBadge = true;
    }

    if (!meta.runner && isExecuted && parentRunner) {
      meta.runner = parentRunner;
      if (!meta.runnerUrl && parentRunnerUrl) {
        meta.runnerUrl = parentRunnerUrl;
      }
    }

    const nextParentShown = meta.showRunnerBadge ? meta.runner : parentShownRunner;
    const nextParentRunner = meta.runner || parentRunner;
    const nextParentRunnerUrl = meta.runnerUrl || parentRunnerUrl;

    for (const child of node.children || []) {
      assignRunnerDisplay(child, nextParentShown, nextParentRunner, nextParentRunnerUrl);
    }
  };

  assignRunnerDisplay(root);
  return map;
}

export function collectActiveRunners(
  metaById: Map<string, TreeNodeMeta>,
  onlyEnabled = false
): TreeActiveRunner[] {
  const result: TreeActiveRunner[] = [];
  const seen = new Set<string>();
  for (const meta of metaById.values()) {
    if (!meta.showRunnerBadge || !meta.runner) continue;
    if (meta.derivedStatus !== 'running') continue;
    if (onlyEnabled && !meta.effectiveEnabled) continue;
    const key = `${meta.runner}::${meta.node.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      runner: meta.runner,
      ...(meta.runnerUrl ? { runnerUrl: meta.runnerUrl } : {}),
      nodeId: meta.node.id,
      nodeTitle: meta.node.title,
    });
  }
  return result;
}

function collectAncestorChain(
  targetId: string,
  metaById: Map<string, TreeNodeMeta>,
  bucket: Set<string>
): void {
  let cur: string | null = targetId;
  while (cur) {
    bucket.add(cur);
    cur = metaById.get(cur)?.parentId ?? null;
  }
}

interface VisibleTreeItem {
  node: TreeViewNode;
  meta: TreeNodeMeta;
  depth: number;
  width: number;
  height: number;
  hasChildren: boolean;
  visibleChildCount: number;
  isCollapsed: boolean;
  children: VisibleTreeItem[];
  subtreeHeight: number;
  x: number;
  y: number;
}

export function buildTreeViewGraph(
  doc: TreeViewDocument,
  options: {
    selectedId: string | null;
    collapsedIds: Set<string>;
    onlyEnabled?: boolean;
    showCheckboxes?: boolean;
    nodeDiffById?: Map<string, TreeNodeDiffKind>;
    onSelect: (id: string) => void;
    onToggleEnabled: (id: string, nextEnabled: boolean) => void;
    onToggleCollapse: (id: string) => void;
  }
): TreeGraphResult {
  const metaById = computeTreeNodeMetaMap(doc.root);
  const runningPathIds = new Set<string>();
  const problemPathIds = new Set<string>();
  let firstRunningId: string | null = null;
  let firstProblemId: string | null = null;

  for (const [id, meta] of metaById.entries()) {
    const isLeaf = !meta.node.children || meta.node.children.length === 0;
    if (options.onlyEnabled && !meta.effectiveEnabled) continue;
    if (isLeaf) {
      if (meta.derivedStatus === 'running') {
        if (!firstRunningId) firstRunningId = id;
        collectAncestorChain(id, metaById, runningPathIds);
      } else if (meta.derivedStatus === 'blocked' || meta.derivedStatus === 'failed') {
        if (!firstProblemId) firstProblemId = id;
        collectAncestorChain(id, metaById, problemPathIds);
      }
    } else if (meta.derivedStatus === 'running' && meta.showRunnerBadge) {
      if (!firstRunningId) firstRunningId = id;
      collectAncestorChain(id, metaById, runningPathIds);
    }
  }

  const showCheckbox = options.showCheckboxes !== false;

  const getVisibleChildren = (node: TreeViewNode): TreeViewNode[] => {
    const children = node.children || [];
    if (!options.onlyEnabled) return children;
    return children.filter((child) => {
      const childMeta = metaById.get(child.id);
      return childMeta ? childMeta.enabledLeafCount > 0 : child.enabled !== false;
    });
  };

  // Pass 1: Build visible tree + measure per-column max width and exact subtree heights
  const maxWidthByDepth = new Map<number, number>();

  const buildItem = (node: TreeViewNode, depth: number): VisibleTreeItem => {
    const meta = metaById.get(node.id)!;
    const rawVisibleChildren = getVisibleChildren(node);
    const hasChildren = rawVisibleChildren.length > 0;
    const isCollapsed = options.collapsedIds.has(node.id);
    const width = computeNodeWidth(meta, hasChildren, showCheckbox);
    const height = TREE_NODE_HEIGHT;

    const prevMax = maxWidthByDepth.get(depth) || 0;
    if (width > prevMax) {
      maxWidthByDepth.set(depth, width);
    }

    const children =
      hasChildren && !isCollapsed
        ? rawVisibleChildren.map((child) => buildItem(child, depth + 1))
        : [];

    let subtreeHeight = height;
    if (children.length > 0) {
      let total = 0;
      for (let i = 0; i < children.length; i += 1) {
        total += children[i].subtreeHeight;
        if (i < children.length - 1) {
          const isBranchBreak =
            children[i].children.length > 0 || children[i + 1].children.length > 0;
          total += isBranchBreak ? BRANCH_GAP : SIBLING_GAP;
        }
      }
      subtreeHeight = Math.max(height, total);
    }

    return {
      node,
      meta,
      depth,
      width,
      height,
      hasChildren,
      visibleChildCount: rawVisibleChildren.length,
      isCollapsed,
      children,
      subtreeHeight,
      x: 0,
      y: 0,
    };
  };

  const rootItem = buildItem(doc.root, 0);

  // Compute exact column X offsets so columns never overlap regardless of node width
  const colXByDepth = new Map<number, number>();
  let curX = 0;
  const maxDepth = Math.max(0, ...Array.from(maxWidthByDepth.keys()));
  for (let d = 0; d <= maxDepth; d += 1) {
    colXByDepth.set(d, curX);
    curX += (maxWidthByDepth.get(d) || 220) + COLUMN_GAP;
  }

  // Pass 2: Assign exact top-left (x, y) centered vertically against children
  const assignPositions = (item: VisibleTreeItem, topY: number): void => {
    item.x = colXByDepth.get(item.depth) || 0;
    if (item.children.length === 0) {
      item.y = topY + (item.subtreeHeight - item.height) / 2;
      return;
    }

    let childTop = topY;
    for (let i = 0; i < item.children.length; i += 1) {
      const child = item.children[i];
      assignPositions(child, childTop);
      childTop += child.subtreeHeight;
      if (i < item.children.length - 1) {
        const isBranchBreak =
          child.children.length > 0 || item.children[i + 1].children.length > 0;
        childTop += isBranchBreak ? BRANCH_GAP : SIBLING_GAP;
      }
    }

    const firstChild = item.children[0];
    const lastChild = item.children[item.children.length - 1];
    const firstCenter = firstChild.y + firstChild.height / 2;
    const lastCenter = lastChild.y + lastChild.height / 2;
    item.y = (firstCenter + lastCenter) / 2 - item.height / 2;
  };

  assignPositions(rootItem, 0);

  // Pass 3: Emit ReactFlow nodes & smooth edges
  const nodes: Node<TreeFlowNodeData>[] = [];
  const edges: Edge[] = [];

  const emit = (item: VisibleTreeItem) => {
    const id = item.node.id;
    nodes.push({
      id,
      type: 'treeStepNode',
      position: { x: item.x, y: item.y },
      draggable: false,
      selectable: false,
      data: {
        meta: item.meta,
        width: item.width,
        height: item.height,
        isSelected: options.selectedId === id,
        isCollapsed: item.isCollapsed,
        hasChildren: item.hasChildren,
        visibleChildCount: item.visibleChildCount,
        showCheckbox,
        isOnRunningPath: runningPathIds.has(id),
        isOnProblemPath: problemPathIds.has(id),
        diffKind: options.nodeDiffById?.get(id),
        onSelect: options.onSelect,
        onToggleEnabled: options.onToggleEnabled,
        onToggleCollapse: options.onToggleCollapse,
      },
    });

    for (const child of item.children) {
      const targetId = child.node.id;
      const isRunningEdge = runningPathIds.has(id) && runningPathIds.has(targetId);
      const isSkippedEdge = child.meta.derivedStatus === 'skipped';

      const stroke = isRunningEdge
        ? '#0071E3'
        : isSkippedEdge
          ? '#E5E5EA'
          : '#D2D2D7';

      edges.push({
        id: `${id}->${targetId}`,
        source: id,
        target: targetId,
        type: 'default',
        animated: isRunningEdge,
        style: {
          stroke,
          strokeWidth: 1.5,
        },
      });
      emit(child);
    }
  };

  emit(rootItem);

  return {
    nodes,
    edges,
    metaById,
    runningPathIds,
    problemPathIds,
    focusNodeId: firstRunningId || firstProblemId || null,
  };
}

export function formatStepDuration(durationMs?: number, startedAt?: string, nowMs?: number): string {
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0) {
    if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
    const secs = durationMs / 1000;
    if (secs < 60) return `${secs.toFixed(1)}s`;
    const mins = Math.floor(secs / 60);
    const rem = Math.round(secs % 60);
    return `${mins}m${rem}s`;
  }
  if (startedAt && nowMs) {
    const parsed = Date.parse(startedAt);
    if (Number.isFinite(parsed) && nowMs >= parsed) {
      const secs = Math.floor((nowMs - parsed) / 1000);
      if (secs < 60) return `${secs}s`;
      return `${Math.floor(secs / 60)}m${secs % 60}s`;
    }
  }
  return '';
}

export interface OutlineChildLayout {
  nestedUnderStep: boolean;
  isFirstNestedAssert: boolean;
  isLastNestedAssert: boolean;
  isStepGroupStart: boolean;
  isAssertBlockStart: boolean;
}

export function computeOutlineChildLayout(children: TreeViewNode[]): OutlineChildLayout[] {
  let leafStepCount = 0;
  let leafAssertCount = 0;
  let seenAnyAssert = false;
  let hasInterleaved = false;

  for (const child of children) {
    const isLeaf = !child.children || child.children.length === 0;
    if (!isLeaf) continue;
    if (child.kind === 'assert') {
      leafAssertCount += 1;
      seenAnyAssert = true;
    } else {
      leafStepCount += 1;
      if (seenAnyAssert) hasInterleaved = true;
    }
  }

  // Only nest asserts under the preceding step when interleaved, single-step,
  // or single concluding assert; avoid mis-attributing legacy batch asserts to the final step.
  const shouldNestAsserts = hasInterleaved || leafStepCount === 1 || leafAssertCount === 1;

  let seenStep = false;
  let prevKind: 'step' | 'assert' | 'other' | null = null;

  const layouts: OutlineChildLayout[] = children.map((child) => {
    const isLeaf = !child.children || child.children.length === 0;
    const isAssert = isLeaf && child.kind === 'assert';
    const isStep = isLeaf && !isAssert;
    const nestedUnderStep = isAssert && seenStep && shouldNestAsserts;
    const isFirstNestedAssert = nestedUnderStep && prevKind !== 'assert';
    const isStepGroupStart = isStep && prevKind === 'assert';
    const isAssertBlockStart = isAssert && !nestedUnderStep && prevKind === 'step';

    if (isStep) {
      seenStep = true;
      prevKind = 'step';
    } else if (isAssert) {
      prevKind = 'assert';
    } else {
      prevKind = 'other';
    }

    return {
      nestedUnderStep,
      isFirstNestedAssert,
      isLastNestedAssert: false,
      isStepGroupStart,
      isAssertBlockStart,
    };
  });

  for (let i = 0; i < layouts.length; i += 1) {
    if (layouts[i].nestedUnderStep) {
      layouts[i].isLastNestedAssert = !layouts[i + 1]?.nestedUnderStep;
    }
  }

  return layouts;
}

export function computeTreeViewDiff(
  prev: TreeViewDocument,
  next: TreeViewDocument
): TreeViewDiff {
  const prevById = new Map<string, TreeViewNode>();
  const indexPrev = (node: TreeViewNode) => {
    prevById.set(node.id, node);
    if (node.children) {
      for (const child of node.children) {
        indexPrev(child);
      }
    }
  };
  indexPrev(prev.root);

  const nodeDiffById = new Map<string, TreeNodeDiffKind>();
  const ancestorOfDiffIds = new Set<string>();
  const nextIds = new Set<string>();
  let addedCount = 0;
  let modifiedCount = 0;

  const walkNext = (node: TreeViewNode, ancestors: string[]) => {
    nextIds.add(node.id);
    const oldNode = prevById.get(node.id);
    let diff: TreeNodeDiffKind | null = null;
    if (!oldNode) {
      diff = 'added';
      addedCount += 1;
    } else if (
      oldNode.title !== node.title ||
      (oldNode.description || '') !== (node.description || '') ||
      (oldNode.kind || '') !== (node.kind || '')
    ) {
      diff = 'modified';
      modifiedCount += 1;
    }
    if (diff) {
      nodeDiffById.set(node.id, diff);
      for (const ancId of ancestors) {
        ancestorOfDiffIds.add(ancId);
      }
    }
    if (node.children && node.children.length > 0) {
      const nextAncestors = [...ancestors, node.id];
      for (const child of node.children) {
        walkNext(child, nextAncestors);
      }
    }
  };
  walkNext(next.root, []);

  let removedCount = 0;
  for (const id of prevById.keys()) {
    if (!nextIds.has(id)) {
      removedCount += 1;
    }
  }

  return {
    nodeDiffById,
    ancestorOfDiffIds,
    addedCount,
    modifiedCount,
    removedCount,
    hasChanges: addedCount > 0 || modifiedCount > 0 || removedCount > 0,
  };
}

export function buildTreeNodePath(
  nodeId: string,
  metaById: Map<string, TreeNodeMeta>
): string {
  const titles: string[] = [];
  let cur: string | null = nodeId;
  while (cur) {
    const meta = metaById.get(cur);
    if (!meta) break;
    if (meta.depth > 0 && meta.node.title) {
      titles.push(meta.node.title);
    }
    cur = meta.parentId;
  }
  return titles.reverse().join(' / ');
}

export function extractLatestProgressLine(output?: string): string {
  if (!output) return '';
  const lines = output.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    // Skip raw JSON result lines / braces / turn markers
    if (
      trimmed === '{' ||
      trimmed === '}' ||
      trimmed === '[' ||
      trimmed === ']' ||
      trimmed.startsWith('"') ||
      trimmed.startsWith('› ')
    ) {
      continue;
    }
    return trimmed.slice(0, 120);
  }
  return '';
}
