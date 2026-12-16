import { hierarchy, type HierarchyNode } from 'd3-hierarchy';
import type { Edge, Node } from '@xyflow/react';
import { summarizeHiddenSubtree } from './node-collapse';
import { getManualBlockedNodeIds } from './execution-scope';
import { resolveNodeDisplay } from './node-display';
import { resolveContextCwdClient } from './directory-path';
import {
  collectQuickActionsForParent,
  selectVisibleQuickActions,
  summarizeQuickActionsForParent,
  type ParentQuickActionsSummary,
  type QuickActionEntry,
} from './quick-actions';
import type {
  InstalledTool,
  NodeRunStatus,
  NodeRuntimeState,
  SupervisorRuntimeState,
  WorkflowDocument,
  WorkflowNode,
} from './types';
import type { RootDisplayParamItem } from './workflow-inputs';

export type LayoutDirection = 'horizontal' | 'vertical';

export type NodeParamHighlightRole = 'target' | 'path' | 'dimmed';

export interface MindNodeData extends Record<string, unknown> {
  node: WorkflowNode;
  displayTitle: string;
  displayDetail?: string;
  hasChildren: boolean;
  isCollapsed?: boolean;
  collapsedCount?: number;
  collapsedStatus?: NodeRunStatus;
  quickActionsCount?: number;
  quickActionsStatus?: NodeRunStatus;
  quickActionsExpanded?: boolean;
  quickActionsEntries?: QuickActionEntry[];
  layoutDirection: LayoutDirection;
  estimatedWidth: number;
  estimatedHeight: number;
  tool?: InstalledTool['manifest'];
  runtime?: NodeRuntimeState;
  rootParams?: RootDisplayParamItem[];
  hasWorkflowMemo?: boolean;
  isRunMode?: boolean;
  isSupervisorActive?: boolean;
  anchoredSupervisor?: SupervisorRuntimeState;
  anchoredSupervisorLive?: boolean;
  isMultiSelected?: boolean;
  isManualSubtree?: boolean;
  isExcludedFromRun?: boolean;
  paramHighlightRole?: NodeParamHighlightRole;
  paramHighlightMode?: 'none' | 'param' | 'node';
  highlightedRootParamIds?: Set<string>;
  pinnedRootParamId?: string | null;
  onOpenMenu: (node: WorkflowNode, x: number, y: number) => void;
  onOpenPicker: (
    node: WorkflowNode,
    anchorRect?: { left: number; right: number; top: number; bottom: number }
  ) => void;
  onRun: (nodeId: string) => void;
  onContinue: (nodeId: string) => void;
  onStop: (nodeId: string) => void;
  onEdit?: (node: WorkflowNode) => void;
  onCopy: (nodeId: string) => void;
  onDelete: (nodeId: string) => void;
  onOpenExternal: (url: string) => void;
  onOpenTreeView?: (node: WorkflowNode) => void;
  onClickSupervisor?: (node: WorkflowNode) => void;
  onRenameWorkflow?: () => void;
  onOpenMemo?: () => void;
  onEditInputs: () => void;
  onStartRun: () => void;
  onToggleCollapse?: (nodeId: string) => void;
  onOpenQuickActions?: (
    node: WorkflowNode,
    anchorRect: { left: number; right: number; top: number; bottom: number }
  ) => void;
  onTriggerQuickAction?: (entry: QuickActionEntry) => void;
  onSelectRoot?: () => void;
  onHoverRootParam?: (paramId: string | null, expectedPrevId?: string) => void;
  onClickRootParam?: (item: RootDisplayParamItem) => void;
}

interface TreeItem {
  node: WorkflowNode;
  children: TreeItem[];
}

const HORIZONTAL_GAP = 64;
const HORIZONTAL_SIBLING_GAP = 18;
const HORIZONTAL_BRANCH_GAP = 28;
const VERTICAL_LEVEL_GAP = 44;
const VERTICAL_SIBLING_GAP = 28;
const MIN_NODE_WIDTH = 116;
export const NODE_DETAIL_MAX_WIDTH = 188;
const MAX_NODE_WIDTH_HORIZONTAL = 224;
const MAX_ROOT_WIDTH_HORIZONTAL = 264;
const MAX_NODE_WIDTH_VERTICAL = 304;
const MAX_ROOT_WIDTH_VERTICAL = 320;
const MAX_DETAIL_NODE_WIDTH_HORIZONTAL = 420;
const MAX_DETAIL_NODE_WIDTH_VERTICAL = 500;
const NODE_PILL_HEIGHT = 34;

function snapSymmetricGrid(value: number): number {
  if (value === 0) return 0;
  return Math.sign(value) * Math.round(Math.abs(value) / 4) * 4;
}

let measureCtx: CanvasRenderingContext2D | null | undefined;

function measureTextWidth(text: string, font: string, cjkPx: number, latinPx: number): number {
  if (typeof document !== 'undefined') {
    if (measureCtx === undefined) {
      const canvas = document.createElement('canvas');
      measureCtx = canvas.getContext('2d');
    }
    if (measureCtx) {
      measureCtx.font = font;
      return Math.ceil(measureCtx.measureText(text).width);
    }
  }
  let width = 0;
  for (const ch of text) {
    width += /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/.test(ch) ? cjkPx : latinPx;
  }
  return Math.ceil(width);
}

function measureTitleWidth(title: string, isRoot: boolean): number {
  const font = isRoot
    ? "600 14px 'Geist Variable', 'Geist', -apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif"
    : "500 13px 'Geist Variable', 'Geist', -apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif";
  return measureTextWidth(title, font, 14, 8);
}

function measureDetailWidth(detail: string): number {
  const font =
    "400 13px 'Geist Variable', 'Geist', -apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif";
  return measureTextWidth(detail, font, 13, 7.5);
}

const ROOT_INPUT_MAX_WIDTH = 220;
const ROOT_INPUT_CONNECTOR_WIDTH = 16;
const ROOT_INPUT_ROW_MAX_WIDTH = 520;
const ROOT_INPUT_ROW_GAP = 8;

function measureRootInputPillWidths(
  rootParams?: RootDisplayParamItem[],
  isRunMode = false
): number[] {
  if (!rootParams || rootParams.length === 0) return [];
  const visible = rootParams.slice(0, 5);
  const widths: number[] = [];
  for (const item of visible) {
    const labelFont = isRunMode
      ? "400 12px 'Geist Variable', 'Geist', -apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif"
      : "500 13px 'Geist Variable', 'Geist', -apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif";
    const valueFont = isRunMode
      ? "500 13px 'Geist Variable', 'Geist', -apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif"
      : "400 12px 'Geist Variable', 'Geist', -apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif";
    let w = 26; // horizontal padding (12 + 12) + border (1 + 1)
    if (!isRunMode && item.required) {
      w += 6 + 8; // dot + gap
    }
    w += measureTextWidth(item.label, labelFont, 13, 7.5);
    if (item.value) {
      w += 8 + measureTextWidth(item.value, valueFont, 13, 7.5);
    }
    widths.push(Math.min(ROOT_INPUT_MAX_WIDTH, w));
  }
  if (rootParams.length > 5) {
    widths.push(44);
  }
  return widths;
}

function estimateRootInputsWidth(
  rootParams?: RootDisplayParamItem[],
  isRunMode = false
): number {
  const widths = measureRootInputPillWidths(rootParams, isRunMode);
  if (widths.length === 0) return 0;
  return Math.max(...widths) + ROOT_INPUT_CONNECTOR_WIDTH;
}

function estimateRootInputsVerticalBox(
  rootParams?: RootDisplayParamItem[],
  isRunMode = false
): { width: number; height: number } {
  const widths = measureRootInputPillWidths(rootParams, isRunMode);
  if (widths.length === 0) return { width: 0, height: 0 };

  let rows = 1;
  let currentRowW = 0;
  let maxRowW = 0;
  for (const w of widths) {
    const nextW = currentRowW === 0 ? w : currentRowW + ROOT_INPUT_ROW_GAP + w;
    if (currentRowW > 0 && nextW > ROOT_INPUT_ROW_MAX_WIDTH) {
      maxRowW = Math.max(maxRowW, currentRowW);
      rows += 1;
      currentRowW = w;
    } else {
      currentRowW = nextW;
    }
  }
  maxRowW = Math.max(maxRowW, currentRowW);
  const pillsHeight = rows * 24 + Math.max(0, rows - 1) * ROOT_INPUT_ROW_GAP;
  return {
    width: Math.ceil(maxRowW / 4) * 4,
    height: pillsHeight + ROOT_INPUT_CONNECTOR_WIDTH,
  };
}

export function estimateNodeWidth(
  node: WorkflowNode,
  displayTitle: string,
  displayDetail?: string,
  direction: LayoutDirection = 'horizontal',
  options?: { quickActionsCount?: number; hasQuickActionsDot?: boolean }
): number {
  const isRoot = node.kind === 'root';
  const quickCapsuleWidth =
    options?.quickActionsCount && options.quickActionsCount > 0
      ? 46 + (options.hasQuickActionsDot ? 10 : 0) + (options.quickActionsCount >= 10 ? 6 : 0)
      : 0;
  // padding (24) + border (2) + icon (20) + gap (8) + reserved status-dot space (14 for non-root) + optional pause/manual/once/supervisor/quick-capsule badges
  const chromeWidth = isRoot
    ? 54 + (node.supervisor?.enabled ? 24 : 0) + quickCapsuleWidth
    : 68 +
      (node.pauseAfter ? 28 : 0) +
      (node.manualOnly ? 28 : 0) +
      (node.runOnce && !node.manualOnly ? 28 : 0) +
      (node.supervisor?.enabled ? 24 : 0) +
      quickCapsuleWidth;
  const maxBaseWidth =
    direction === 'vertical'
      ? isRoot
        ? MAX_ROOT_WIDTH_VERTICAL
        : MAX_NODE_WIDTH_VERTICAL
      : isRoot
        ? MAX_ROOT_WIDTH_HORIZONTAL
        : MAX_NODE_WIDTH_HORIZONTAL;
  if (!isRoot && displayDetail) {
    // Matches CSS .mind-node.has-detail (.mind-node-title max-width: 166px / 246px, pill max-width: 448px / 528px)
    const maxTitleWithDetail = maxBaseWidth - 74;
    const maxDetailNodeWidth =
      direction === 'vertical'
        ? MAX_DETAIL_NODE_WIDTH_VERTICAL
        : MAX_DETAIL_NODE_WIDTH_HORIZONTAL;
    const titleWidth = Math.min(maxTitleWithDetail, measureTitleWidth(displayTitle, false));
    const detailWidth = Math.min(NODE_DETAIL_MAX_WIDTH, measureDetailWidth(displayDetail));
    return Math.max(
      MIN_NODE_WIDTH,
      Math.min(maxDetailNodeWidth, chromeWidth + titleWidth + 8 + detailWidth)
    );
  }
  const maxTitleTextWidth = Math.max(0, maxBaseWidth - chromeWidth);
  const textWidth = Math.min(maxTitleTextWidth, measureTitleWidth(displayTitle, isRoot));
  return Math.max(MIN_NODE_WIDTH, chromeWidth + textWidth);
}

/**
 * Recommend the best initial layout direction based on tree topology:
 * long narrow serial pipelines default to 'vertical' so nodes stay crisp at 100% scale;
 * shallow or wide branching trees stay in classic 'horizontal' mindmap mode.
 */
export function recommendLayoutDirection(doc: WorkflowDocument | null): LayoutDirection {
  if (!doc || doc.nodes.length === 0) return 'horizontal';

  const byParent = new Map<string | null, WorkflowNode[]>();
  for (const n of doc.nodes) {
    const list = byParent.get(n.parentId) || [];
    list.push(n);
    byParent.set(n.parentId, list);
  }

  const rootNode = doc.nodes.find((n) => n.parentId === null) || doc.nodes[0];
  if (!rootNode) return 'horizontal';

  const levelCounts = new Map<number, number>();
  let longestPathNodes = 1;
  const visited = new Set<string>();
  const queue: Array<{ id: string; depth: number }> = [{ id: rootNode.id, depth: 1 }];
  visited.add(rootNode.id);

  while (queue.length > 0) {
    const current = queue.shift()!;
    longestPathNodes = Math.max(longestPathNodes, current.depth);
    levelCounts.set(current.depth, (levelCounts.get(current.depth) || 0) + 1);
    const children = byParent.get(current.id) || [];
    for (const child of children) {
      if (!visited.has(child.id)) {
        visited.add(child.id);
        queue.push({ id: child.id, depth: current.depth + 1 });
      }
    }
  }

  let maxLevelWidth = 1;
  for (const count of levelCounts.values()) {
    maxLevelWidth = Math.max(maxLevelWidth, count);
  }

  if (longestPathNodes >= 5 && maxLevelWidth <= 2) {
    return 'vertical';
  }
  if (longestPathNodes >= 6 && longestPathNodes >= maxLevelWidth * 2) {
    return 'vertical';
  }
  return 'horizontal';
}

/**
 * Find the highest-priority active node to auto-focus during pipeline execution:
 * waiting nodes (needing user action) take priority over running nodes; within the same
 * status, pick the deepest/latest node in tree order.
 */
export function findPrimaryActiveNodeId(
  doc: WorkflowDocument | null,
  states: Record<string, NodeRuntimeState>
): string | null {
  if (!doc || doc.nodes.length === 0) return null;

  const byParent = new Map<string | null, WorkflowNode[]>();
  for (const n of doc.nodes) {
    const list = byParent.get(n.parentId) || [];
    list.push(n);
    byParent.set(n.parentId, list);
  }

  const rootNode = doc.nodes.find((n) => n.parentId === null) || doc.nodes[0];
  if (!rootNode) return null;

  let bestWaiting: { id: string; depth: number; order: number } | null = null;
  let bestRunning: { id: string; depth: number; order: number } | null = null;

  const visited = new Set<string>();
  const queue: Array<{ node: WorkflowNode; depth: number }> = [{ node: rootNode, depth: 0 }];
  visited.add(rootNode.id);
  let order = 0;

  while (queue.length > 0) {
    const { node, depth } = queue.shift()!;
    const st = states[node.id]?.status;
    if (node.kind === 'tool') {
      if (st === 'waiting') {
        if (!bestWaiting || depth >= bestWaiting.depth) {
          bestWaiting = { id: node.id, depth, order };
        }
      } else if (st === 'running') {
        if (!bestRunning || depth >= bestRunning.depth) {
          bestRunning = { id: node.id, depth, order };
        }
      }
    }
    order += 1;
    for (const child of byParent.get(node.id) || []) {
      if (!visited.has(child.id)) {
        visited.add(child.id);
        queue.push({ node: child, depth: depth + 1 });
      }
    }
  }

  return bestWaiting?.id ?? bestRunning?.id ?? null;
}

export function buildMindmapGraph(
  doc: WorkflowDocument,
  toolsById: Map<string, InstalledTool['manifest']>,
  states: Record<string, NodeRuntimeState>,
  callbacks: {
    onOpenMenu: (node: WorkflowNode, x: number, y: number) => void;
    onOpenPicker: (
      node: WorkflowNode,
      anchorRect?: { left: number; right: number; top: number; bottom: number }
    ) => void;
    onRun: (nodeId: string) => void;
    onContinue: (nodeId: string) => void;
    onStop: (nodeId: string) => void;
    onEdit?: (node: WorkflowNode) => void;
    onCopy: (nodeId: string) => void;
    onDelete: (nodeId: string) => void;
    onOpenExternal: (url: string) => void;
    onOpenTreeView?: (node: WorkflowNode) => void;
    onClickSupervisor?: (node: WorkflowNode) => void;
    onRenameWorkflow?: () => void;
    onOpenMemo?: () => void;
    onEditInputs: () => void;
    onStartRun: () => void;
    onToggleCollapse?: (nodeId: string) => void;
    onOpenQuickActions?: (
      node: WorkflowNode,
      anchorRect: { left: number; right: number; top: number; bottom: number }
    ) => void;
    onTriggerQuickAction?: (entry: QuickActionEntry) => void;
    onSelectRoot?: () => void;
    onHoverRootParam?: (paramId: string | null, expectedPrevId?: string) => void;
    onClickRootParam?: (item: RootDisplayParamItem) => void;
  },
  options: {
    rootParams?: RootDisplayParamItem[];
    isRunMode?: boolean;
    direction?: LayoutDirection;
    collapsedNodeIds?: ReadonlySet<string>;
    showManualBranches?: boolean;
    expandedManualParentIds?: ReadonlySet<string>;
  } = {}
): { nodes: Node<MindNodeData>[]; edges: Edge[] } {
  const direction: LayoutDirection = options.direction ?? 'horizontal';
  const collapsedNodeIds = options.collapsedNodeIds;
  const showManualBranches = options.showManualBranches ?? true;
  const expandedManualParentIds = options.expandedManualParentIds;
  const byParent = new Map<string | null, WorkflowNode[]>();
  for (const n of doc.nodes) {
    const list = byParent.get(n.parentId) || [];
    list.push(n);
    byParent.set(n.parentId, list);
  }

  const rootNode = doc.nodes.find((n) => n.parentId === null) || doc.nodes[0];
  if (!rootNode) {
    return { nodes: [], edges: [] };
  }

  const displayById = new Map(
    doc.nodes.map((node) => [
      node.id,
      resolveNodeDisplay(
        node,
        node.toolId ? toolsById.get(node.toolId) : undefined,
        states[node.id],
        doc.inputs,
        { isRunMode: options.isRunMode }
      ),
    ])
  );

  const quickActionsByParent = new Map<string, ParentQuickActionsSummary>();
  const quickActionsEntriesByParent = new Map<string, QuickActionEntry[]>();
  for (const node of doc.nodes) {
    const entries = collectQuickActionsForParent(doc, node.id, toolsById, states, {
      isRunMode: options.isRunMode,
    });
    if (entries.length > 0) {
      quickActionsEntriesByParent.set(node.id, entries);
      const summary = summarizeQuickActionsForParent(doc, node.id, toolsById, states, {
        isRunMode: options.isRunMode,
      });
      if (summary) {
        quickActionsByParent.set(node.id, summary);
      }
    }
  }

  const SATELLITE_TOP_RESERVE = 40;
  const SATELLITE_STEM_HORIZONTAL = 12;

  const estimateSatelliteStripWidth = (entries: QuickActionEntry[]): number => {
    const { visible, overflowCount } = selectVisibleQuickActions(entries);
    const titleFont =
      "500 12px 'Geist Variable', 'Geist', -apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif";
    const metaFont =
      "400 11px 'Geist Variable', 'Geist', -apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif";
    let total = 0;
    for (let i = 0; i < visible.length; i++) {
      if (i > 0) total += 6;
      const entry = visible[i];
      const hasDot = entry.status !== 'idle';
      const titleW = Math.min(124, measureTextWidth(entry.title, titleFont, 12, 7));
      const metaText = entry.contextLabel || entry.detail;
      const metaW = metaText
        ? 5 + Math.min(72, measureTextWidth(metaText, metaFont, 11, 6.2))
        : 0;
      total += 18 + (hasDot ? 12 : 0) + titleW + metaW;
    }
    if (overflowCount > 0) {
      total += 6 + 34;
    } else if (visible.length > 0) {
      total += 6 + 26;
    }
    return Math.ceil(total / 4) * 4;
  };

  const isParentManualExpanded = (parentId: string): boolean =>
    showManualBranches || Boolean(expandedManualParentIds?.has(parentId));

  const getVisibleDirectChildren = (parentId: string): WorkflowNode[] => {
    const directChildren = byParent.get(parentId) || [];
    if (isParentManualExpanded(parentId)) {
      return directChildren;
    }
    return directChildren.filter((child) => !(child.kind === 'tool' && child.manualOnly));
  };

  const buildItem = (node: WorkflowNode): TreeItem => {
    const visibleChildren = getVisibleDirectChildren(node.id);
    const isCollapsed = visibleChildren.length > 0 && Boolean(collapsedNodeIds?.has(node.id));
    return {
      node,
      children: isCollapsed ? [] : visibleChildren.map(buildItem),
    };
  };

  const getVisibleCollapsedSummary = (parentId: string) => {
    if (showManualBranches) {
      return summarizeHiddenSubtree(doc, parentId, states);
    }
    const visibleChildren = getVisibleDirectChildren(parentId);
    if (visibleChildren.length === 0) return { count: 0 };
    const statusPriority: Record<NodeRunStatus, number> = {
      waiting: 6,
      running: 5,
      failed: 4,
      ready: 3,
      success: 2,
      stopped: 1,
      idle: 0,
    };
    const seen = new Set<string>();
    const stack = [...visibleChildren];
    let bestStatus: NodeRunStatus | undefined;
    let bestPriority = 0;
    while (stack.length > 0) {
      const curr = stack.pop()!;
      if (seen.has(curr.id)) continue;
      seen.add(curr.id);
      const st = states[curr.id]?.status;
      if (st) {
        const p = statusPriority[st] ?? 0;
        if (p > bestPriority) {
          bestPriority = p;
          bestStatus = st;
        }
      }
      for (const child of getVisibleDirectChildren(curr.id)) {
        if (!seen.has(child.id)) {
          stack.push(child);
        }
      }
    }
    return {
      count: seen.size,
      ...(bestStatus ? { status: bestStatus } : {}),
    };
  };

  const hasFoldedSatellites = (nodeId: string): boolean =>
    Boolean(quickActionsEntriesByParent.get(nodeId)?.length) && !isParentManualExpanded(nodeId);

  const getSatelliteWidth = (nodeId: string): number => {
    if (!hasFoldedSatellites(nodeId)) return 0;
    const entries = quickActionsEntriesByParent.get(nodeId);
    return entries && entries.length > 0 ? estimateSatelliteStripWidth(entries) : 0;
  };

  const getQuickActionsOptions = (nodeId: string) => {
    const qa = quickActionsByParent.get(nodeId);
    // In Plan A, folded quick actions render as external satellites above/beside the node,
    // so the inline pill capsule is only shown when expanded on canvas as a collapse-back handle.
    if (!qa || !isParentManualExpanded(nodeId)) return undefined;
    const hasDot =
      qa.status === 'running' ||
      qa.status === 'waiting' ||
      qa.status === 'ready' ||
      qa.status === 'failed';
    return { quickActionsCount: qa.actionCount, hasQuickActionsDot: hasDot };
  };

  const manualBlockedIds = getManualBlockedNodeIds(doc);
  const rootHierarchy = hierarchy<TreeItem>(buildItem(rootNode), (d) => d.children);
  const flowNodes: Node<MindNodeData>[] = [];
  const flowEdges: Edge[] = [];

  if (direction === 'vertical') {
    const rootInputsBox = estimateRootInputsVerticalBox(options.rootParams, options.isRunMode);
    const visualWidthById = new Map<string, number>();
    const visualHeightById = new Map<string, number>();
    const subtreeWidthById = new Map<string, number>();

    rootHierarchy.eachAfter((hNode) => {
      const wfNode = hNode.data.node;
      const display = displayById.get(wfNode.id);
      const pillW = estimateNodeWidth(
        wfNode,
        display?.primary ?? wfNode.title,
        display?.detail,
        'vertical',
        getQuickActionsOptions(wfNode.id)
      );
      const satRightOverhang = hasFoldedSatellites(wfNode.id)
        ? SATELLITE_STEM_HORIZONTAL + getSatelliteWidth(wfNode.id)
        : 0;
      const baseVisualW =
        wfNode.kind === 'root' && rootInputsBox.width > 0
          ? Math.max(pillW, rootInputsBox.width)
          : pillW;
      const visualW = satRightOverhang > 0 ? baseVisualW + satRightOverhang * 2 : baseVisualW;
      const visualH =
        wfNode.kind === 'root' && rootInputsBox.height > 0
          ? NODE_PILL_HEIGHT + rootInputsBox.height
          : NODE_PILL_HEIGHT;

      visualWidthById.set(wfNode.id, baseVisualW);
      visualHeightById.set(wfNode.id, visualH);

      const children = hNode.children || [];
      if (children.length === 0) {
        subtreeWidthById.set(wfNode.id, visualW);
      } else {
        const childrenSpan =
          children.reduce((sum, c) => sum + (subtreeWidthById.get(c.data.node.id) ?? MIN_NODE_WIDTH), 0) +
          (children.length - 1) * VERTICAL_SIBLING_GAP;
        subtreeWidthById.set(wfNode.id, Math.max(visualW, childrenSpan));
      }
    });

    const centerXById = new Map<string, number>();
    const nodeYById = new Map<string, number>();

    rootHierarchy.eachBefore((hNode) => {
      const wfNode = hNode.data.node;
      if (!hNode.parent) {
        centerXById.set(wfNode.id, 0);
        nodeYById.set(wfNode.id, 0);
      }
      const centerX = centerXById.get(wfNode.id) ?? 0;
      const currentY = nodeYById.get(wfNode.id) ?? 0;
      const currentH = visualHeightById.get(wfNode.id) ?? NODE_PILL_HEIGHT;
      const children = hNode.children || [];
      if (children.length === 0) return;

      const childrenSpan =
        children.reduce((sum, c) => sum + (subtreeWidthById.get(c.data.node.id) ?? MIN_NODE_WIDTH), 0) +
        (children.length - 1) * VERTICAL_SIBLING_GAP;
      const childY = Math.ceil((currentY + currentH + VERTICAL_LEVEL_GAP) / 4) * 4;
      let cursorX = centerX - childrenSpan / 2;

      for (const child of children) {
        const cId = child.data.node.id;
        const cSubW = subtreeWidthById.get(cId) ?? MIN_NODE_WIDTH;
        centerXById.set(cId, cursorX + cSubW / 2);
        nodeYById.set(cId, childY);
        cursorX += cSubW + VERTICAL_SIBLING_GAP;
      }
    });

    for (const hNode of rootHierarchy.descendants()) {
      const wfNode = hNode.data.node;
      const hasChildren = getVisibleDirectChildren(wfNode.id).length > 0;
      const isCollapsed = hasChildren && Boolean(collapsedNodeIds?.has(wfNode.id));
      const collapsedSummary = isCollapsed ? getVisibleCollapsedSummary(wfNode.id) : null;
      const quickSummary = quickActionsByParent.get(wfNode.id);
      const visualW = visualWidthById.get(wfNode.id) ?? MIN_NODE_WIDTH;
      const visualH = visualHeightById.get(wfNode.id) ?? NODE_PILL_HEIGHT;
      const centerX = centerXById.get(wfNode.id) ?? 0;
      const posX = snapSymmetricGrid(centerX);
      const posY = nodeYById.get(wfNode.id) ?? 0;

      const display = displayById.get(wfNode.id);
      flowNodes.push({
        id: wfNode.id,
        type: 'mindNode',
        origin: [0.5, 0],
        position: { x: posX, y: posY },
        data: {
          node: wfNode,
          displayTitle: display?.primary ?? wfNode.title,
          ...(display?.detail ? { displayDetail: display.detail } : {}),
          hasChildren,
          isCollapsed,
          collapsedCount: collapsedSummary?.count ?? 0,
          ...(collapsedSummary?.status ? { collapsedStatus: collapsedSummary.status } : {}),
          ...(quickSummary
            ? {
                quickActionsCount: quickSummary.actionCount,
                ...(quickSummary.status ? { quickActionsStatus: quickSummary.status } : {}),
                quickActionsExpanded: isParentManualExpanded(wfNode.id),
                quickActionsEntries: quickActionsEntriesByParent.get(wfNode.id),
              }
            : {}),
          layoutDirection: 'vertical',
          estimatedWidth: visualW,
          estimatedHeight: visualH,
          tool: wfNode.toolId ? toolsById.get(wfNode.toolId) : undefined,
          runtime: states[wfNode.id],
          isManualSubtree: manualBlockedIds.has(wfNode.id),
          ...(wfNode.kind === 'root'
            ? {
                rootParams: options.rootParams,
                hasWorkflowMemo: Boolean(doc.note && doc.note.trim().length > 0),
                isRunMode: options.isRunMode,
              }
            : {}),
          ...callbacks,
        },
      });
    }

    for (const link of rootHierarchy.links()) {
      const targetId = link.target.data.node.id;
      const targetRuntime = states[targetId];
      const isManualEdge = manualBlockedIds.has(targetId);
      const isActive =
        targetRuntime?.status === 'running' ||
        targetRuntime?.status === 'ready' ||
        targetRuntime?.status === 'waiting';

      flowEdges.push({
        id: `${link.source.data.node.id}->${targetId}`,
        source: link.source.data.node.id,
        target: targetId,
        type: 'default',
        animated: targetRuntime?.status === 'running',
        style: {
          stroke: isActive ? '#0071E3' : '#D2D2D7',
          strokeWidth: 1.5,
          ...(isManualEdge ? { strokeDasharray: '4 4' } : {}),
        },
      });
    }

    return { nodes: flowNodes, edges: flowEdges };
  }

  // Horizontal mindmap layout:
  // Each subtree owns an exclusive vertical band (mirroring vertical layout) so variable-width
  // nodes at shallower depths never collide horizontally with descendants of narrower sibling branches.
  const horizontalSiblingGap = (
    prev: HierarchyNode<TreeItem>,
    next: HierarchyNode<TreeItem>
  ): number =>
    (prev.children?.length || 0) > 0 || (next.children?.length || 0) > 0
      ? HORIZONTAL_BRANCH_GAP
      : HORIZONTAL_SIBLING_GAP;

  const subtreeHeightById = new Map<string, number>();
  const centerRelById = new Map<string, number>();
  const childTopExtraById = new Map<string, number>();
  rootHierarchy.eachAfter((hNode) => {
    const wfNode = hNode.data.node;
    const topPad = hasFoldedSatellites(wfNode.id) ? SATELLITE_TOP_RESERVE : 0;
    const children = hNode.children || [];
    if (children.length === 0) {
      subtreeHeightById.set(wfNode.id, NODE_PILL_HEIGHT + topPad);
      centerRelById.set(wfNode.id, topPad + NODE_PILL_HEIGHT / 2);
      childTopExtraById.set(wfNode.id, 0);
      return;
    }
    let span = 0;
    let firstChildCenter = 0;
    let lastChildCenter = 0;
    for (let i = 0; i < children.length; i++) {
      if (i > 0) {
        span += horizontalSiblingGap(children[i - 1], children[i]);
      }
      const cId = children[i].data.node.id;
      const cCenter = span + (centerRelById.get(cId) ?? NODE_PILL_HEIGHT / 2);
      if (i === 0) firstChildCenter = cCenter;
      lastChildCenter = cCenter;
      span += subtreeHeightById.get(cId) ?? NODE_PILL_HEIGHT;
    }
    const naturalCenter = (firstChildCenter + lastChildCenter) / 2;
    const naturalPillTop = naturalCenter - NODE_PILL_HEIGHT / 2;
    const extraTop = Math.max(0, topPad - naturalPillTop);
    childTopExtraById.set(wfNode.id, extraTop);
    centerRelById.set(wfNode.id, naturalCenter + extraTop);
    subtreeHeightById.set(wfNode.id, Math.max(NODE_PILL_HEIGHT + topPad, span + extraTop));
  });

  const rootInputsWidth = estimateRootInputsWidth(options.rootParams, options.isRunMode);
  const roundedRootInputsWidth = Math.ceil(rootInputsWidth / 4) * 4;
  const nodeX = new Map<string, number>();
  const nodeWidthById = new Map<string, number>();
  const bandTopById = new Map<string, number>();

  rootHierarchy.eachBefore((hNode) => {
    const wfNode = hNode.data.node;
    const display = displayById.get(wfNode.id);
    const width =
      estimateNodeWidth(
        wfNode,
        display?.primary ?? wfNode.title,
        display?.detail,
        'horizontal',
        getQuickActionsOptions(wfNode.id)
      ) + (wfNode.kind === 'root' ? roundedRootInputsWidth : 0);
    nodeWidthById.set(wfNode.id, width);

    if (!hNode.parent) {
      nodeX.set(wfNode.id, -roundedRootInputsWidth);
      bandTopById.set(wfNode.id, 0);
    } else {
      const parentNode = hNode.parent.data.node;
      const parentX = nodeX.get(parentNode.id) ?? 0;
      const parentWidth = nodeWidthById.get(parentNode.id) ?? MIN_NODE_WIDTH;
      // Only push child horizontally past parent's satellite strip when the child itself
      // also carries a satellite strip on the same top track.
      const parentEffectiveW =
        hasFoldedSatellites(parentNode.id) && hasFoldedSatellites(wfNode.id)
          ? Math.max(parentWidth, getSatelliteWidth(parentNode.id))
          : parentWidth;
      const rawX = parentX + parentEffectiveW + HORIZONTAL_GAP;
      nodeX.set(wfNode.id, Math.ceil(rawX / 4) * 4);
    }

    const children = hNode.children || [];
    if (children.length === 0) return;

    let cursorY = (bandTopById.get(wfNode.id) ?? 0) + (childTopExtraById.get(wfNode.id) ?? 0);
    for (let i = 0; i < children.length; i++) {
      if (i > 0) {
        cursorY += horizontalSiblingGap(children[i - 1], children[i]);
      }
      const childId = children[i].data.node.id;
      bandTopById.set(childId, cursorY);
      cursorY += subtreeHeightById.get(childId) ?? NODE_PILL_HEIGHT;
    }
  });

  const rawCenterYById = new Map<string, number>();
  rootHierarchy.eachAfter((hNode) => {
    const wfNode = hNode.data.node;
    const children = hNode.children || [];
    if (children.length === 0) {
      const topPad = hasFoldedSatellites(wfNode.id) ? SATELLITE_TOP_RESERVE : 0;
      rawCenterYById.set(
        wfNode.id,
        (bandTopById.get(wfNode.id) ?? 0) + topPad + NODE_PILL_HEIGHT / 2
      );
      return;
    }
    const firstY = rawCenterYById.get(children[0].data.node.id) ?? 0;
    const lastY = rawCenterYById.get(children[children.length - 1].data.node.id) ?? firstY;
    rawCenterYById.set(wfNode.id, (firstY + lastY) / 2);
  });
  const rootRawY = rawCenterYById.get(rootNode.id) ?? 0;

  const visibleRootParamCount =
    options.rootParams && options.rootParams.length > 0
      ? Math.min(options.rootParams.length, 5) + (options.rootParams.length > 5 ? 1 : 0)
      : 0;
  const rootListHeight =
    visibleRootParamCount > 0
      ? visibleRootParamCount * 28 + Math.max(0, visibleRootParamCount - 1) * 4
      : 0;

  for (const hNode of rootHierarchy.descendants()) {
    const wfNode = hNode.data.node;
    const hasChildren = getVisibleDirectChildren(wfNode.id).length > 0;
    const isCollapsed = hasChildren && Boolean(collapsedNodeIds?.has(wfNode.id));
    const collapsedSummary = isCollapsed ? getVisibleCollapsedSummary(wfNode.id) : null;
    const quickSummary = quickActionsByParent.get(wfNode.id);
    const baseY = snapSymmetricGrid((rawCenterYById.get(wfNode.id) ?? 0) - rootRawY);
    const display = displayById.get(wfNode.id);
    const estimatedW = nodeWidthById.get(wfNode.id) ?? MIN_NODE_WIDTH;
    const estimatedH =
      wfNode.kind === 'root' ? Math.max(NODE_PILL_HEIGHT, rootListHeight) : NODE_PILL_HEIGHT;

    flowNodes.push({
      id: wfNode.id,
      type: 'mindNode',
      origin: [0, 0.5],
      position: {
        x: nodeX.get(wfNode.id) ?? 0,
        y: baseY,
      },
      data: {
        node: wfNode,
        displayTitle: display?.primary ?? wfNode.title,
        ...(display?.detail ? { displayDetail: display.detail } : {}),
        hasChildren,
        isCollapsed,
        collapsedCount: collapsedSummary?.count ?? 0,
        ...(collapsedSummary?.status ? { collapsedStatus: collapsedSummary.status } : {}),
        ...(quickSummary
          ? {
              quickActionsCount: quickSummary.actionCount,
              ...(quickSummary.status ? { quickActionsStatus: quickSummary.status } : {}),
              quickActionsExpanded: isParentManualExpanded(wfNode.id),
              quickActionsEntries: quickActionsEntriesByParent.get(wfNode.id),
            }
          : {}),
        layoutDirection: 'horizontal',
        estimatedWidth: estimatedW,
        estimatedHeight: estimatedH,
        tool: wfNode.toolId ? toolsById.get(wfNode.toolId) : undefined,
        runtime: states[wfNode.id],
        isManualSubtree: manualBlockedIds.has(wfNode.id),
        ...(wfNode.kind === 'root'
          ? {
              rootParams: options.rootParams,
              hasWorkflowMemo: Boolean(doc.note && doc.note.trim().length > 0),
              isRunMode: options.isRunMode,
            }
          : {}),
        ...callbacks,
      },
    });
  }

  for (const link of rootHierarchy.links()) {
    const targetId = link.target.data.node.id;
    const targetRuntime = states[targetId];
    const isManualEdge = manualBlockedIds.has(targetId);
    const isActive =
      targetRuntime?.status === 'running' ||
      targetRuntime?.status === 'ready' ||
      targetRuntime?.status === 'waiting';

    flowEdges.push({
      id: `${link.source.data.node.id}->${targetId}`,
      source: link.source.data.node.id,
      target: targetId,
      type: 'default',
      animated: targetRuntime?.status === 'running',
      style: {
        stroke: isActive ? '#0071E3' : '#D2D2D7',
        strokeWidth: 1.5,
        ...(isManualEdge ? { strokeDasharray: '4 4' } : {}),
      },
    });
  }

  return { nodes: flowNodes, edges: flowEdges };
}

export function resolveClientNodeContext(
  doc: WorkflowDocument,
  targetNodeId: string,
  toolsById: Map<string, InstalledTool['manifest']>,
  states?: Record<string, NodeRuntimeState>,
  inputs?: Record<string, unknown>,
  isRunMode = false,
  initialContext?: Record<string, string>
): { context: Record<string, string>; capabilities: Set<string> } {
  const byId = new Map(doc.nodes.map((n) => [n.id, n]));
  const chain: WorkflowNode[] = [];
  let cursor = byId.get(targetNodeId);
  while (cursor) {
    chain.unshift(cursor);
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }

  const context: Record<string, string> = {};
  const capabilities = new Set<string>();
  if (initialContext) {
    for (const [k, v] of Object.entries(initialContext)) {
      if (typeof v === 'string' && v.trim()) {
        context[k] = v.trim();
        capabilities.add(k);
      }
    }
  }

  for (const node of chain) {
    if (node.kind !== 'tool' || !node.toolId) continue;

    const parentCwd = context.cwd;
    const parentSnapshot = { ...context };
    const ownResolvedKeys = new Set<string>();

    if (!isRunMode && node.resolvedContext) {
      for (const [k, v] of Object.entries(node.resolvedContext)) {
        if (typeof v === 'string' && v.trim()) {
          context[k] = v.trim();
          capabilities.add(k);
          ownResolvedKeys.add(k);
        }
      }
    }

    const liveResolved = states?.[node.id]?.resolvedContext;
    if (liveResolved) {
      for (const [k, v] of Object.entries(liveResolved)) {
        if (typeof v === 'string' && v.trim()) {
          context[k] = v.trim();
          capabilities.add(k);
          ownResolvedKeys.add(k);
        }
      }
    }

    const manifest = toolsById.get(node.toolId);
    if (!manifest?.provides) continue;

    const resolveStaticParam = (pKey: string): string => {
      const val = node.params[pKey];
      if (val === undefined || val === null) return '';
      if (typeof val !== 'string') return String(val);
      let out = val;
      if (/\{\{[^}]*inputs\./.test(out)) {
        out = out.replace(/\{\{\s*inputs\.([^}]+?)\s*\}\}/g, (match, iKey: string) => {
          const iv = inputs?.[iKey.trim()];
          if (iv !== undefined && iv !== null) {
            const s = String(iv).trim();
            if (s) return s;
          }
          return match;
        });
      }
      if (/\{\{[^}]*context\./.test(out)) {
        out = out.replace(/\{\{\s*context\.([^}]+?)\s*\}\}/g, (match, cKey: string) => {
          const cv = parentSnapshot[cKey.trim()];
          return cv && cv.trim() ? cv.trim() : match;
        });
      }
      return out;
    };

    const evalProvideCandidate = (rawCandidate: string, key: string): string => {
      const trimmed = rawCandidate.trim();
      if (
        (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
        (trimmed.startsWith('"') && trimmed.endsWith('"'))
      ) {
        return trimmed.slice(1, -1);
      }
      const colonIdx = trimmed.indexOf(':');
      const keyExpr = colonIdx > 0 ? trimmed.slice(colonIdx + 1).trim() : trimmed;
      if (keyExpr.startsWith('output.')) {
        return '';
      }
      if (keyExpr.startsWith('params.')) {
        const pKey = keyExpr.slice('params.'.length).trim();
        const rawVal = node.params[pKey];
        if (typeof rawVal === 'string' && /\{\{[^}]*inputs\./.test(rawVal)) {
          capabilities.add(key);
        }
        return resolveStaticParam(pKey);
      }
      if (keyExpr.startsWith('inputs.')) {
        capabilities.add(key);
        const iv = inputs?.[keyExpr.slice('inputs.'.length).trim()];
        return iv === undefined || iv === null ? '' : String(iv);
      }
      if (keyExpr.startsWith('context.')) {
        const cKey = keyExpr.slice('context.'.length).trim();
        return context[cKey] ?? '';
      }
      return '';
    };

    for (const [key, tpl] of Object.entries(manifest.provides)) {
      const hasOutput = /\{\{(?:[^}]*[\s:|])?output\./.test(tpl);
      if (hasOutput) {
        capabilities.add(key);
        if (ownResolvedKeys.has(key)) {
          continue;
        }
      }
      if (/\{\{(?:[^}]*[\s:|])?inputs\./.test(tpl)) {
        capabilities.add(key);
      }
      const rendered = tpl
        .replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_m, rawExpr: string) => {
          const candidates = rawExpr.split('||');
          for (const candidate of candidates) {
            const val = evalProvideCandidate(candidate, key);
            if (val.trim()) {
              return val;
            }
          }
          return '';
        })
        .trim();
      if (rendered) {
        const finalValue =
          key === 'cwd' ? resolveContextCwdClient(rendered, parentCwd) : rendered;
        if (finalValue) {
          context[key] = finalValue;
          capabilities.add(key);
        }
      }
    }
  }
  return { context, capabilities };
}

export function isToolApplicableClient(
  manifest: InstalledTool['manifest'],
  parentNode: WorkflowNode,
  parentContext: Record<string, string>,
  parentCapabilities?: Set<string>
): boolean {
  if (manifest.mode === 'config' || manifest.mode === 'supervisor') return false;
  const rules = manifest.applicableParents;
  if (!rules || rules.length === 0) return true;
  for (const rule of rules) {
    if (rule === '*') return true;
    if (rule === 'root' && parentNode.kind === 'root') return true;
    if (rule.startsWith('tool:') && parentNode.kind === 'tool') {
      if (parentNode.toolId === rule.slice('tool:'.length)) return true;
    }
    if (rule.startsWith('capability:')) {
      const cap = rule.slice('capability:'.length);
      if (Boolean(parentContext[cap]) || Boolean(parentCapabilities?.has(cap))) return true;
    }
  }
  return false;
}

export type NavDirection = 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight';

export function findNextMindmapNode(
  doc: WorkflowDocument,
  flowNodes: Node<MindNodeData>[],
  currentNodeId: string | null,
  direction: NavDirection,
  lastVisitedChildByParent: Map<string, string>,
  layoutDirection: LayoutDirection = 'horizontal'
): string | null {
  if (doc.nodes.length === 0) return null;

  const visibleIds = flowNodes.length > 0 ? new Set(flowNodes.map((n) => n.id)) : null;
  const visibleNodes = visibleIds ? doc.nodes.filter((n) => visibleIds.has(n.id)) : doc.nodes;
  if (visibleNodes.length === 0) return null;

  const byId = new Map(visibleNodes.map((n) => [n.id, n]));
  const rootNode = visibleNodes.find((n) => n.parentId === null) || visibleNodes[0];
  if (!rootNode) return null;

  // When no visible node is selected yet, any arrow key selects the root node
  if (!currentNodeId || !byId.has(currentNodeId)) {
    return rootNode.id;
  }

  const nodeById = new Map(flowNodes.map((n) => [n.id, n]));
  const crossAxisOf = (id: string) => {
    const n = nodeById.get(id);
    if (!n) return 0;
    if (layoutDirection === 'vertical') {
      const w = n.data?.estimatedWidth ?? 0;
      const originX = n.origin?.[0] ?? 0;
      return n.position.x + w * (0.5 - originX);
    }
    const h = n.data?.estimatedHeight ?? 0;
    const originY = n.origin?.[1] ?? 0;
    return n.position.y + h * (0.5 - originY);
  };

  const depthById = new Map<string, number>();
  const getDepth = (id: string): number => {
    const cached = depthById.get(id);
    if (cached !== undefined) return cached;
    const node = byId.get(id);
    if (!node || !node.parentId || !byId.has(node.parentId)) {
      depthById.set(id, 0);
      return 0;
    }
    const d = getDepth(node.parentId) + 1;
    depthById.set(id, d);
    return d;
  };
  for (const n of visibleNodes) {
    getDepth(n.id);
  }

  const current = byId.get(currentNodeId)!;
  const parentKey: NavDirection = layoutDirection === 'vertical' ? 'ArrowUp' : 'ArrowLeft';
  const childKey: NavDirection = layoutDirection === 'vertical' ? 'ArrowDown' : 'ArrowRight';
  const prevSiblingKey: NavDirection = layoutDirection === 'vertical' ? 'ArrowLeft' : 'ArrowUp';

  if (direction === parentKey) {
    if (current.parentId && byId.has(current.parentId)) {
      lastVisitedChildByParent.set(current.parentId, current.id);
      return current.parentId;
    }
    return current.id;
  }

  if (direction === childKey) {
    const children = visibleNodes
      .filter((n) => n.parentId === current.id)
      .sort((a, b) => crossAxisOf(a.id) - crossAxisOf(b.id));
    if (children.length === 0) return current.id;

    const rememberedId = lastVisitedChildByParent.get(current.id);
    if (rememberedId && children.some((c) => c.id === rememberedId)) {
      return rememberedId;
    }

    const currentAxis = crossAxisOf(current.id);
    let best = children[0];
    let bestDist = Math.abs(crossAxisOf(best.id) - currentAxis);
    for (let i = 1; i < children.length; i++) {
      const dist = Math.abs(crossAxisOf(children[i].id) - currentAxis);
      if (dist < bestDist) {
        best = children[i];
        bestDist = dist;
      }
    }
    return best.id;
  }

  // Cross-axis keys: navigate siblings and same-depth cousins in visual order
  const currentDepth = getDepth(current.id);
  const sameDepth = visibleNodes
    .filter((n) => getDepth(n.id) === currentDepth)
    .sort((a, b) => crossAxisOf(a.id) - crossAxisOf(b.id));

  const idx = sameDepth.findIndex((n) => n.id === current.id);
  if (idx === -1) return current.id;

  const nextIdx = direction === prevSiblingKey ? idx - 1 : idx + 1;
  if (nextIdx < 0 || nextIdx >= sameDepth.length) return current.id;

  const nextNode = sameDepth[nextIdx];
  if (nextNode.parentId) {
    lastVisitedChildByParent.set(nextNode.parentId, nextNode.id);
  }
  return nextNode.id;
}
