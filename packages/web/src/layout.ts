import { hierarchy, tree } from 'd3-hierarchy';
import type { Edge, Node } from '@xyflow/react';
import { resolveNodeDisplay } from './node-display';
import type { InstalledTool, NodeRuntimeState, WorkflowDocument, WorkflowNode } from './types';
import type { RootDisplayParamItem } from './workflow-inputs';

export type NodeParamHighlightRole = 'target' | 'path' | 'dimmed';

export interface MindNodeData extends Record<string, unknown> {
  node: WorkflowNode;
  displayTitle: string;
  displayDetail?: string;
  hasChildren: boolean;
  tool?: InstalledTool['manifest'];
  runtime?: NodeRuntimeState;
  rootParams?: RootDisplayParamItem[];
  isRunMode?: boolean;
  isMultiSelected?: boolean;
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
  onCopy: (nodeId: string) => void;
  onDelete: (nodeId: string) => void;
  onOpenExternal: (url: string) => void;
  onEditInputs: () => void;
  onStartRun: () => void;
  onSelectRoot?: () => void;
  onHoverRootParam?: (paramId: string | null, expectedPrevId?: string) => void;
  onClickRootParam?: (item: RootDisplayParamItem) => void;
}

interface TreeItem {
  node: WorkflowNode;
  children: TreeItem[];
}

const HORIZONTAL_GAP = 64;
const MIN_NODE_WIDTH = 128;
export const NODE_DETAIL_MAX_WIDTH = 200;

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
    ? "600 15px 'Geist Variable', 'Geist', -apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif"
    : "500 14px 'Geist Variable', 'Geist', -apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif";
  return measureTextWidth(title, font, 15, 8.5);
}

function measureDetailWidth(detail: string): number {
  const font =
    "400 14px 'Geist Variable', 'Geist', -apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif";
  return measureTextWidth(detail, font, 14, 8);
}

const ROOT_INPUT_MAX_WIDTH = 220;
const ROOT_INPUT_CONNECTOR_WIDTH = 16;

function estimateRootInputsWidth(
  rootParams?: RootDisplayParamItem[],
  isRunMode = false
): number {
  if (!rootParams || rootParams.length === 0) return 0;
  const visible = rootParams.slice(0, 5);
  let maxPillWidth = 0;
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
    maxPillWidth = Math.max(maxPillWidth, Math.min(ROOT_INPUT_MAX_WIDTH, w));
  }
  if (rootParams.length > 5) {
    maxPillWidth = Math.max(maxPillWidth, 44);
  }
  return maxPillWidth + ROOT_INPUT_CONNECTOR_WIDTH;
}

export function estimateNodeWidth(
  node: WorkflowNode,
  displayTitle: string,
  displayDetail?: string
): number {
  const isRoot = node.kind === 'root';
  let textWidth = measureTitleWidth(displayTitle, isRoot);
  if (!isRoot && displayDetail) {
    textWidth += 8 + Math.min(NODE_DETAIL_MAX_WIDTH, measureDetailWidth(displayDetail));
  }
  // padding (24) + border (2) + icon (24) + gap (8) + reserved status-dot space (16 for non-root) + optional pause icon (32)
  const chromeWidth = isRoot ? 58 : 74 + (node.pauseAfter ? 32 : 0);
  return Math.max(MIN_NODE_WIDTH, chromeWidth + textWidth);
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
    onCopy: (nodeId: string) => void;
    onDelete: (nodeId: string) => void;
    onOpenExternal: (url: string) => void;
    onEditInputs: () => void;
    onStartRun: () => void;
    onSelectRoot?: () => void;
    onHoverRootParam?: (paramId: string | null, expectedPrevId?: string) => void;
    onClickRootParam?: (item: RootDisplayParamItem) => void;
  },
  options: {
    rootParams?: RootDisplayParamItem[];
    isRunMode?: boolean;
  } = {}
): { nodes: Node<MindNodeData>[]; edges: Edge[] } {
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
        doc.inputs
      ),
    ])
  );

  const buildItem = (node: WorkflowNode): TreeItem => ({
    node,
    children: (byParent.get(node.id) || []).map(buildItem),
  });

  const rootHierarchy = hierarchy<TreeItem>(buildItem(rootNode), (d) => d.children);

  // Horizontal mindmap layout: x = vertical slot; horizontal x is computed from measured node widths
  const layout = tree<TreeItem>()
    .nodeSize([64, 240])
    .separation((a, b) => (a.parent === b.parent ? 1 : 1.2));

  const laidOut = layout(rootHierarchy);

  const rootInputsWidth = estimateRootInputsWidth(options.rootParams, options.isRunMode);
  const nodeX = new Map<string, number>();
  laidOut.eachBefore((hNode) => {
    const wfNode = hNode.data.node;
    if (!hNode.parent) {
      nodeX.set(wfNode.id, -Math.ceil(rootInputsWidth / 4) * 4);
      return;
    }
    const parentNode = hNode.parent.data.node;
    const parentX = nodeX.get(parentNode.id) ?? 0;
    const parentDisplay = displayById.get(parentNode.id);
    const parentWidth =
      estimateNodeWidth(
        parentNode,
        parentDisplay?.primary ?? parentNode.title,
        parentDisplay?.detail
      ) + (parentNode.kind === 'root' ? Math.ceil(rootInputsWidth / 4) * 4 : 0);
    const rawX = parentX + parentWidth + HORIZONTAL_GAP;
    nodeX.set(wfNode.id, Math.ceil(rawX / 4) * 4);
  });

  const flowNodes: Node<MindNodeData>[] = [];
  const flowEdges: Edge[] = [];

  const visibleRootParamCount =
    options.rootParams && options.rootParams.length > 0
      ? Math.min(options.rootParams.length, 5) + (options.rootParams.length > 5 ? 1 : 0)
      : 0;
  const rootListHeight =
    visibleRootParamCount > 0
      ? visibleRootParamCount * 28 + Math.max(0, visibleRootParamCount - 1) * 4
      : 0;
  const rootYOffset = rootListHeight > 42 ? -Math.round((rootListHeight - 42) / 2) : 0;

  for (const hNode of laidOut.descendants()) {
    const wfNode = hNode.data.node;
    const hasChildren = (byParent.get(wfNode.id)?.length || 0) > 0;
    const baseY = Math.round(hNode.x / 4) * 4;
    const display = displayById.get(wfNode.id);
    flowNodes.push({
      id: wfNode.id,
      type: 'mindNode',
      position: {
        x: nodeX.get(wfNode.id) ?? 0,
        y: wfNode.kind === 'root' ? baseY + rootYOffset : baseY,
      },
      data: {
        node: wfNode,
        displayTitle: display?.primary ?? wfNode.title,
        ...(display?.detail ? { displayDetail: display.detail } : {}),
        hasChildren,
        tool: wfNode.toolId ? toolsById.get(wfNode.toolId) : undefined,
        runtime: states[wfNode.id],
        ...(wfNode.kind === 'root'
          ? {
              rootParams: options.rootParams,
              isRunMode: options.isRunMode,
            }
          : {}),
        ...callbacks,
      },
    });
  }

  for (const link of laidOut.links()) {
    const targetRuntime = states[link.target.data.node.id];
    const isActive =
      targetRuntime?.status === 'running' ||
      targetRuntime?.status === 'ready' ||
      targetRuntime?.status === 'waiting';

    flowEdges.push({
      id: `${link.source.data.node.id}->${link.target.data.node.id}`,
      source: link.source.data.node.id,
      target: link.target.data.node.id,
      type: 'default',
      animated: targetRuntime?.status === 'running',
      style: {
        stroke: isActive ? '#0071E3' : '#D2D2D7',
        strokeWidth: 1.5,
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
  isRunMode = false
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

  for (const node of chain) {
    if (node.kind !== 'tool' || !node.toolId) continue;

    if (!isRunMode && node.resolvedContext) {
      for (const [k, v] of Object.entries(node.resolvedContext)) {
        if (typeof v === 'string' && v.trim()) {
          context[k] = v.trim();
          capabilities.add(k);
        }
      }
    }

    const liveResolved = states?.[node.id]?.resolvedContext;
    if (liveResolved) {
      for (const [k, v] of Object.entries(liveResolved)) {
        if (typeof v === 'string' && v.trim()) {
          context[k] = v.trim();
          capabilities.add(k);
        }
      }
    }

    const manifest = toolsById.get(node.toolId);
    if (!manifest?.provides) continue;
    for (const [key, tpl] of Object.entries(manifest.provides)) {
      if (/\{\{[^}]*(?:^|[\s:|])output\./.test(tpl)) {
        capabilities.add(key);
        continue;
      }
      if (/\{\{[^}]*(?:^|[\s:|])inputs\./.test(tpl)) {
        capabilities.add(key);
      }
      const rendered = tpl
        .replace(/\{\{\s*(params|inputs)\.([^}]+?)\s*\}\}/g, (_m, root: string, pKey: string) => {
          const val = root === 'inputs' ? inputs?.[pKey.trim()] : node.params[pKey.trim()];
          if (typeof val === 'string' && /\{\{[^}]*inputs\./.test(val)) {
            capabilities.add(key);
            return val.replace(/\{\{\s*inputs\.([^}]+?)\s*\}\}/g, (_im, iKey: string) => {
              const iv = inputs?.[iKey.trim()];
              return iv === undefined || iv === null ? '' : String(iv);
            });
          }
          return val === undefined || val === null ? '' : String(val);
        })
        .trim();
      if (rendered) {
        context[key] = rendered;
        capabilities.add(key);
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
  lastVisitedChildByParent: Map<string, string>
): string | null {
  if (doc.nodes.length === 0) return null;

  const byId = new Map(doc.nodes.map((n) => [n.id, n]));
  const rootNode = doc.nodes.find((n) => n.parentId === null) || doc.nodes[0];
  if (!rootNode) return null;

  // When no node is selected yet, any arrow key selects the root node
  if (!currentNodeId || !byId.has(currentNodeId)) {
    return rootNode.id;
  }

  const posById = new Map(flowNodes.map((n) => [n.id, n.position]));
  const yOf = (id: string) => posById.get(id)?.y ?? 0;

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
  for (const n of doc.nodes) {
    getDepth(n.id);
  }

  const current = byId.get(currentNodeId)!;

  if (direction === 'ArrowLeft') {
    if (current.parentId && byId.has(current.parentId)) {
      lastVisitedChildByParent.set(current.parentId, current.id);
      return current.parentId;
    }
    return current.id;
  }

  if (direction === 'ArrowRight') {
    const children = doc.nodes
      .filter((n) => n.parentId === current.id)
      .sort((a, b) => yOf(a.id) - yOf(b.id));
    if (children.length === 0) return current.id;

    const rememberedId = lastVisitedChildByParent.get(current.id);
    if (rememberedId && children.some((c) => c.id === rememberedId)) {
      return rememberedId;
    }

    const currentY = yOf(current.id);
    let best = children[0];
    let bestDist = Math.abs(yOf(best.id) - currentY);
    for (let i = 1; i < children.length; i++) {
      const dist = Math.abs(yOf(children[i].id) - currentY);
      if (dist < bestDist) {
        best = children[i];
        bestDist = dist;
      }
    }
    return best.id;
  }

  // ArrowUp / ArrowDown: navigate siblings and same-depth cousins in visual vertical order
  const currentDepth = getDepth(current.id);
  const sameDepth = doc.nodes
    .filter((n) => getDepth(n.id) === currentDepth)
    .sort((a, b) => yOf(a.id) - yOf(b.id));

  const idx = sameDepth.findIndex((n) => n.id === current.id);
  if (idx === -1) return current.id;

  const nextIdx = direction === 'ArrowUp' ? idx - 1 : idx + 1;
  if (nextIdx < 0 || nextIdx >= sameDepth.length) return current.id;

  const nextNode = sameDepth[nextIdx];
  if (nextNode.parentId) {
    lastVisitedChildByParent.set(nextNode.parentId, nextNode.id);
  }
  return nextNode.id;
}
