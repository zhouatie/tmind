import { hierarchy, tree } from 'd3-hierarchy';
import type { Edge, Node } from '@xyflow/react';
import type { InstalledTool, NodeRuntimeState, WorkflowDocument, WorkflowNode } from './types';

export interface MindNodeData extends Record<string, unknown> {
  node: WorkflowNode;
  tool?: InstalledTool['manifest'];
  runtime?: NodeRuntimeState;
  onOpenMenu: (node: WorkflowNode, x: number, y: number) => void;
  onRun: (nodeId: string) => void;
  onStop: (nodeId: string) => void;
  onDelete: (nodeId: string) => void;
}

interface TreeItem {
  node: WorkflowNode;
  children: TreeItem[];
}

const HORIZONTAL_GAP = 64;
const MIN_NODE_WIDTH = 128;

let measureCtx: CanvasRenderingContext2D | null | undefined;

function measureTitleWidth(title: string, isRoot: boolean): number {
  if (typeof document !== 'undefined') {
    if (measureCtx === undefined) {
      const canvas = document.createElement('canvas');
      measureCtx = canvas.getContext('2d');
    }
    if (measureCtx) {
      measureCtx.font = isRoot
        ? "600 15px 'Geist Variable', 'Geist', -apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif"
        : "500 14px 'Geist Variable', 'Geist', -apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif";
      return Math.ceil(measureCtx.measureText(title).width);
    }
  }
  let width = 0;
  for (const ch of title) {
    width += /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/.test(ch) ? 15 : 8.5;
  }
  return Math.ceil(width);
}

function estimateNodeWidth(node: WorkflowNode): number {
  const isRoot = node.kind === 'root';
  const textWidth = measureTitleWidth(node.title, isRoot);
  // padding (24) + border (2) + icon (24) + gap (8) + reserved status-dot space (16 for non-root)
  const chromeWidth = isRoot ? 58 : 74;
  return Math.max(MIN_NODE_WIDTH, chromeWidth + textWidth);
}

export function buildMindmapGraph(
  doc: WorkflowDocument,
  toolsById: Map<string, InstalledTool['manifest']>,
  states: Record<string, NodeRuntimeState>,
  callbacks: {
    onOpenMenu: (node: WorkflowNode, x: number, y: number) => void;
    onRun: (nodeId: string) => void;
    onStop: (nodeId: string) => void;
    onDelete: (nodeId: string) => void;
  }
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

  const nodeX = new Map<string, number>();
  laidOut.eachBefore((hNode) => {
    const wfNode = hNode.data.node;
    if (!hNode.parent) {
      nodeX.set(wfNode.id, 0);
      return;
    }
    const parentNode = hNode.parent.data.node;
    const parentX = nodeX.get(parentNode.id) ?? 0;
    const rawX = parentX + estimateNodeWidth(parentNode) + HORIZONTAL_GAP;
    nodeX.set(wfNode.id, Math.ceil(rawX / 4) * 4);
  });

  const flowNodes: Node<MindNodeData>[] = [];
  const flowEdges: Edge[] = [];

  for (const hNode of laidOut.descendants()) {
    const wfNode = hNode.data.node;
    flowNodes.push({
      id: wfNode.id,
      type: 'mindNode',
      position: {
        x: nodeX.get(wfNode.id) ?? 0,
        y: Math.round(hNode.x / 4) * 4,
      },
      data: {
        node: wfNode,
        tool: wfNode.toolId ? toolsById.get(wfNode.toolId) : undefined,
        runtime: states[wfNode.id],
        ...callbacks,
      },
    });
  }

  for (const link of laidOut.links()) {
    const targetRuntime = states[link.target.data.node.id];
    const isActive =
      targetRuntime?.status === 'running' || targetRuntime?.status === 'ready';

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
  states?: Record<string, NodeRuntimeState>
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

    if (node.resolvedContext) {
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
      const rendered = tpl
        .replace(/\{\{\s*params\.([^}]+?)\s*\}\}/g, (_m, pKey: string) => {
          const val = node.params[pKey.trim()];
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
