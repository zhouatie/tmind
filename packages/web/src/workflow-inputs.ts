import { summarizeTextWithImages } from './image-attachments';
import { resolveClientNodeContext } from './layout';
import { resolveNodeDisplay } from './node-display';
import { buildInitialParamValues, isParamFieldVisible } from './param-visibility';
import type {
  NodeRuntimeState,
  ToolManifest,
  ToolParamField,
  WorkflowDocument,
  WorkflowNode,
  WorkflowRun,
} from './types';

export interface WorkflowInputConsumer {
  nodeId: string;
  nodeTitle: string;
  paramKey?: string;
}

export interface WorkflowInputItem {
  field: ToolParamField;
  source: 'declared' | 'inferred';
  usedByNodes: WorkflowInputConsumer[];
}

export interface MissingNodeParamItem {
  nodeId: string;
  nodeTitle: string;
  toolId: string;
  toolName: string;
  field: ToolParamField;
}

export interface WorkflowRequiredInputs {
  inputs: WorkflowInputItem[];
  missingNodeParams: MissingNodeParamItem[];
  totalCount: number;
}

export interface RootDisplayParamConsumer {
  nodeId: string;
  nodeTitle: string;
}

export interface RootDisplayParamItem {
  id: string;
  label: string;
  value?: string;
  required: boolean;
  kind: 'declared' | 'inferred' | 'missing' | 'override';
  nodeId?: string;
  paramKey?: string;
  consumerNodeIds: string[];
  consumers: RootDisplayParamConsumer[];
}

export interface ParamHighlightState {
  mode: 'none' | 'param' | 'node';
  activeParamId: string | null;
  highlightedParamIds: Set<string>;
  targetNodeIds: Set<string>;
  pathNodeIds: Set<string>;
  highlightedEdgeIds: Set<string>;
}

const MUSTACHE_RE = /\{\{\s*([^}]+?)\s*\}\}/g;
const EXACT_INPUT_TOKEN_RE = /^\{\{\s*(?:[a-zA-Z_][a-zA-Z0-9_-]*:)?inputs\.([a-zA-Z_][a-zA-Z0-9_-]*)\s*\}\}$/;
const VALID_INPUT_KEY_RE = /^[a-zA-Z_][a-zA-Z0-9_-]*$/;

function stripFilter(rawCandidate: string): { isLiteral: boolean; literal: string; keyExpr: string } {
  const trimmed = rawCandidate.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return { isLiteral: true, literal: trimmed.slice(1, -1), keyExpr: '' };
  }
  const colonIdx = trimmed.indexOf(':');
  const keyExpr = colonIdx > 0 ? trimmed.slice(colonIdx + 1).trim() : trimmed;
  return { isLiteral: false, literal: '', keyExpr };
}

export function extractReferencedInputKeys(template: string): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  MUSTACHE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MUSTACHE_RE.exec(template)) !== null) {
    const candidates = match[1].split('||');
    for (const candidate of candidates) {
      const { isLiteral, keyExpr } = stripFilter(candidate);
      if (isLiteral) continue;
      if (keyExpr.startsWith('inputs.')) {
        const key = keyExpr.slice('inputs.'.length).trim();
        if (key && VALID_INPUT_KEY_RE.test(key) && !seen.has(key)) {
          seen.add(key);
          keys.push(key);
        }
      }
    }
  }
  return keys;
}

export function isParamSatisfiedByUpstream(
  command: string,
  paramKey: string,
  parentCapabilities: Set<string>,
  hasUpstreamToolParent: boolean
): boolean {
  const targetExpr = `params.${paramKey}`;
  let matchedAny = false;
  MUSTACHE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = MUSTACHE_RE.exec(command)) !== null) {
    const candidates = match[1].split('||').map(stripFilter);
    const refsParam = candidates.some((c) => !c.isLiteral && c.keyExpr === targetExpr);
    if (!refsParam) continue;
    matchedAny = true;

    const hasSatisfiedFallback = candidates.some((c) => {
      if (c.isLiteral) {
        return c.literal.trim().length > 0;
      }
      if (c.keyExpr.startsWith('context.')) {
        const ctxKey = c.keyExpr.slice('context.'.length).trim();
        return Boolean(ctxKey) && parentCapabilities.has(ctxKey);
      }
      if (
        hasUpstreamToolParent &&
        (c.keyExpr === 'parent.output' || c.keyExpr === 'parent.outputFile')
      ) {
        return true;
      }
      return false;
    });

    if (!hasSatisfiedFallback) {
      return false;
    }
  }

  return matchedAny;
}

function getOrderedToolNodes(doc: WorkflowDocument): WorkflowNode[] {
  const byParent = new Map<string | null, WorkflowNode[]>();
  for (const n of doc.nodes) {
    const list = byParent.get(n.parentId) || [];
    list.push(n);
    byParent.set(n.parentId, list);
  }

  const ordered: WorkflowNode[] = [];
  const visited = new Set<string>();
  const walk = (node: WorkflowNode) => {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    if (node.kind === 'tool') {
      ordered.push(node);
    }
    for (const child of byParent.get(node.id) || []) {
      walk(child);
    }
  };

  const root = doc.nodes.find((n) => n.parentId === null) || doc.nodes[0];
  if (root) {
    walk(root);
  }
  for (const n of doc.nodes) {
    if (!visited.has(n.id)) {
      walk(n);
    }
  }
  return ordered;
}

export function hasNonEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'boolean') return true;
  if (typeof value === 'number') return !Number.isNaN(value);
  return String(value).trim().length > 0;
}

export function formatParamValue(value: unknown, field?: ToolParamField): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'boolean') {
    return value ? '开启' : '关闭';
  }
  const str = String(value).trim();
  if (!str) return '';
  if (field?.type === 'select' && field.options?.length) {
    const matched = field.options.find((opt) => opt.value === str);
    if (matched) return matched.label;
  }
  return summarizeTextWithImages(str);
}

export function suggestInputKey(
  rawKey: string,
  existingKeys: Iterable<string>
): string {
  const taken = new Set(existingKeys);
  let base = rawKey.trim().replace(/[^a-zA-Z0-9_-]+/g, '_');
  if (!base || !/^[a-zA-Z_]/.test(base)) {
    base = `input_${base || 'param'}`;
  }
  if (!taken.has(base)) {
    return base;
  }
  let idx = 2;
  while (taken.has(`${base}_${idx}`)) {
    idx += 1;
  }
  return `${base}_${idx}`;
}

export function hasAncestorInputTemplate(
  nodes: readonly Pick<WorkflowNode, 'id' | 'parentId' | 'params'>[] | undefined,
  startNodeId: string | null | undefined,
  includeStart: boolean = true
): boolean {
  if (!nodes || !startNodeId) return false;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const start = byId.get(startNodeId);
  if (!start) return false;
  let cursor: Pick<WorkflowNode, 'id' | 'parentId' | 'params'> | undefined = includeStart
    ? start
    : start.parentId
      ? byId.get(start.parentId)
      : undefined;
  const visited = new Set<string>();
  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id);
    if (
      Object.values(cursor.params || {}).some(
        (v) => typeof v === 'string' && extractReferencedInputKeys(v).length > 0
      )
    ) {
      return true;
    }
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  return false;
}

export function analyzeWorkflowRequiredInputs(
  doc: WorkflowDocument | null,
  toolsById: Map<string, ToolManifest>,
  states?: Record<string, NodeRuntimeState>,
  isRunMode: boolean = false,
  options?: { includedNodeIds?: ReadonlySet<string> }
): WorkflowRequiredInputs {
  if (!doc) {
    return { inputs: [], missingNodeParams: [], totalCount: 0 };
  }

  const allOrderedToolNodes = getOrderedToolNodes(doc);
  const includedSet = options?.includedNodeIds;
  const isScoped = Boolean(includedSet && includedSet.size < allOrderedToolNodes.length);
  const orderedToolNodes = includedSet
    ? allOrderedToolNodes.filter((n) => includedSet.has(n.id))
    : allOrderedToolNodes;
  const consumedOutsideScopeKeys = new Set<string>();
  if (isScoped && includedSet) {
    for (const node of allOrderedToolNodes) {
      if (includedSet.has(node.id)) continue;
      for (const rawVal of Object.values(node.params || {})) {
        if (typeof rawVal !== 'string' || !rawVal) continue;
        for (const key of extractReferencedInputKeys(rawVal)) {
          consumedOutsideScopeKeys.add(key);
        }
      }
      const manifest = node.toolId ? toolsById.get(node.toolId) : undefined;
      if (manifest) {
        const tpls = [manifest.command];
        if (manifest.titleTemplate) tpls.push(manifest.titleTemplate);
        if (manifest.externalUrl) tpls.push(manifest.externalUrl);
        if (manifest.provides) tpls.push(...Object.values(manifest.provides));
        for (const tpl of tpls) {
          for (const key of extractReferencedInputKeys(tpl)) {
            consumedOutsideScopeKeys.add(key);
          }
        }
      }
    }
  }
  const byId = new Map(doc.nodes.map((n) => [n.id, n]));

  const inputItemsByKey = new Map<string, WorkflowInputItem>();
  const orderedInputKeys: string[] = [];

  for (const field of doc.inputs || []) {
    if (!field.key || inputItemsByKey.has(field.key)) continue;
    inputItemsByKey.set(field.key, {
      field,
      source: 'declared',
      usedByNodes: [],
    });
    orderedInputKeys.push(field.key);
  }

  const recordInputRef = (
    inputKey: string,
    consumer: WorkflowInputConsumer,
    inferredFrom?: ToolParamField
  ) => {
    let item = inputItemsByKey.get(inputKey);
    if (!item) {
      const synthesized: ToolParamField = inferredFrom
        ? {
            key: inputKey,
            label: inferredFrom.label || inputKey,
            type: inferredFrom.type,
            required: inferredFrom.required ?? true,
            ...(inferredFrom.placeholder ? { placeholder: inferredFrom.placeholder } : {}),
            ...(inferredFrom.options ? { options: inferredFrom.options } : {}),
            ...(inferredFrom.default !== undefined ? { default: inferredFrom.default } : {}),
          }
        : {
            key: inputKey,
            label: inputKey,
            type: 'text',
            required: true,
          };
      item = {
        field: synthesized,
        source: 'inferred',
        usedByNodes: [],
      };
      inputItemsByKey.set(inputKey, item);
      orderedInputKeys.push(inputKey);
    }

    const alreadyRecorded = item.usedByNodes.some(
      (c) => c.nodeId === consumer.nodeId && c.paramKey === consumer.paramKey
    );
    if (!alreadyRecorded) {
      item.usedByNodes.push(consumer);
    }
  };

  const missingNodeParams: MissingNodeParamItem[] = [];

  for (const node of orderedToolNodes) {
    const manifest = node.toolId ? toolsById.get(node.toolId) : undefined;
    const nodeTitle = resolveNodeDisplay(
      node,
      manifest,
      states?.[node.id],
      doc.inputs,
      { isRunMode }
    ).fullText;
    const manifestParamsByKey = new Map(
      (manifest?.params || []).map((f) => [f.key, f])
    );

    // 1. Scan node params for {{inputs.*}} references
    for (const [paramKey, rawVal] of Object.entries(node.params || {})) {
      if (typeof rawVal !== 'string' || !rawVal) continue;
      const refs = extractReferencedInputKeys(rawVal);
      if (refs.length === 0) continue;
      const exactMatch = EXACT_INPUT_TOKEN_RE.exec(rawVal.trim());
      const sourceField = manifestParamsByKey.get(paramKey);

      for (const inputKey of refs) {
        const borrowField =
          exactMatch && exactMatch[1] === inputKey ? sourceField : undefined;
        recordInputRef(
          inputKey,
          { nodeId: node.id, nodeTitle, paramKey },
          borrowField
        );
      }
    }

    // 2. Scan manifest templates for direct {{inputs.*}} references
    if (manifest) {
      const manifestTemplates: string[] = [manifest.command];
      if (manifest.titleTemplate) manifestTemplates.push(manifest.titleTemplate);
      if (manifest.externalUrl) manifestTemplates.push(manifest.externalUrl);
      if (manifest.provides) {
        manifestTemplates.push(...Object.values(manifest.provides));
      }
      for (const tpl of manifestTemplates) {
        for (const inputKey of extractReferencedInputKeys(tpl)) {
          recordInputRef(inputKey, { nodeId: node.id, nodeTitle });
        }
      }
    }

    // 3. Detect unfilled required node parameters (excluding upstream-readable ones)
    if (!manifest?.params?.length) continue;

    const parentNode = node.parentId ? byId.get(node.parentId) : undefined;
    const parentCapabilities = node.parentId
      ? resolveClientNodeContext(doc, node.parentId, toolsById, states).capabilities
      : new Set<string>();
    const hasUpstreamToolParent = parentNode?.kind === 'tool';
    const effectiveNodeParams = buildInitialParamValues(manifest.params, node.params);

    for (const field of manifest.params) {
      if (!field.required) continue;
      if (field.type === 'boolean') continue;
      if (!isParamFieldVisible(field, effectiveNodeParams, manifest.params)) continue;

      const rawVal = node.params?.[field.key];
      if (hasNonEmptyValue(rawVal)) continue;

      if (
        isParamSatisfiedByUpstream(
          manifest.command,
          field.key,
          parentCapabilities,
          hasUpstreamToolParent
        )
      ) {
        continue;
      }

      missingNodeParams.push({
        nodeId: node.id,
        nodeTitle,
        toolId: manifest.id,
        toolName: manifest.name,
        field,
      });
    }
  }

  const inputs = orderedInputKeys
    .map((k) => inputItemsByKey.get(k))
    .filter((item): item is WorkflowInputItem => {
      if (!item) return false;
      if (
        isScoped &&
        item.source === 'declared' &&
        item.usedByNodes.length === 0 &&
        consumedOutsideScopeKeys.has(item.field.key)
      ) {
        return false;
      }
      return true;
    });

  return {
    inputs,
    missingNodeParams,
    totalCount: inputs.length + missingNodeParams.length,
  };
}

export function getUniqueConsumerNodes(
  consumers: WorkflowInputConsumer[]
): RootDisplayParamConsumer[] {
  const seen = new Set<string>();
  const unique: RootDisplayParamConsumer[] = [];
  for (const c of consumers) {
    if (!c.nodeId || seen.has(c.nodeId)) continue;
    seen.add(c.nodeId);
    unique.push({ nodeId: c.nodeId, nodeTitle: c.nodeTitle });
  }
  return unique;
}

export function formatConsumerSummary(
  consumers: RootDisplayParamConsumer[]
): string | undefined {
  if (consumers.length === 0) return undefined;
  if (consumers.length === 1) return consumers[0].nodeTitle;
  return `${consumers[0].nodeTitle} 等 ${consumers.length} 个节点`;
}

export function buildRootDisplayParams(
  doc: WorkflowDocument | null,
  toolsById: Map<string, ToolManifest>,
  requiredInputs: WorkflowRequiredInputs,
  activeRun: WorkflowRun | null
): RootDisplayParamItem[] {
  if (!doc) return [];

  if (activeRun) {
    const items: RootDisplayParamItem[] = [];
    const seenInputKeys = new Set<string>();
    const fieldByKey = new Map(
      requiredInputs.inputs.map((item) => [item.field.key, item.field])
    );

    // 1. Declared / inferred workflow inputs with values in this run
    for (const item of requiredInputs.inputs) {
      const key = item.field.key;
      seenInputKeys.add(key);
      const val = activeRun.inputs?.[key];
      if (val === undefined || val === null) continue;
      if (typeof val === 'boolean' && !val && item.field.default === undefined) continue;
      const formatted = formatParamValue(val, item.field);
      if (!formatted) continue;
      const consumers = getUniqueConsumerNodes(item.usedByNodes);
      items.push({
        id: `run-input:${key}`,
        label: item.field.label || key,
        value: formatted,
        required: false,
        kind: item.source,
        paramKey: key,
        consumerNodeIds: consumers.map((c) => c.nodeId),
        consumers,
      });
    }

    // 2. Extra ad-hoc run inputs (e.g. CLI --input)
    for (const [key, val] of Object.entries(activeRun.inputs || {})) {
      if (seenInputKeys.has(key)) continue;
      const formatted = formatParamValue(val, fieldByKey.get(key));
      if (!formatted) continue;
      items.push({
        id: `run-input:${key}`,
        label: key,
        value: formatted,
        required: false,
        kind: 'inferred',
        paramKey: key,
        consumerNodeIds: [],
        consumers: [],
      });
    }

    // 3. Per-node param overrides injected when launching this run
    if (activeRun.paramOverridesByNode) {
      const nodeById = new Map(doc.nodes.map((n) => [n.id, n]));
      for (const [nodeId, overrides] of Object.entries(activeRun.paramOverridesByNode)) {
        const node = nodeById.get(nodeId);
        const manifest = node?.toolId ? toolsById.get(node.toolId) : undefined;
        const paramByKey = new Map((manifest?.params || []).map((f) => [f.key, f]));
        const nodeTitle = node
          ? resolveNodeDisplay(node, manifest, activeRun.states?.[nodeId], doc.inputs, {
              isRunMode: true,
            }).fullText
          : activeRun.states?.[nodeId]?.resolvedTitle || manifest?.name || nodeId;
        const consumers = node ? [{ nodeId, nodeTitle }] : [];
        for (const [paramKey, val] of Object.entries(overrides || {})) {
          const field = paramByKey.get(paramKey);
          const formatted = formatParamValue(val, field);
          if (!formatted) continue;
          items.push({
            id: `run-override:${nodeId}:${paramKey}`,
            label: field?.label || paramKey,
            value: formatted,
            required: false,
            kind: 'override',
            nodeId,
            paramKey,
            consumerNodeIds: consumers.map((c) => c.nodeId),
            consumers,
          });
        }
      }
    }

    return items;
  }

  // Blueprint mode: show required/declared inputs and missing required node params
  const items: RootDisplayParamItem[] = [];
  for (const item of requiredInputs.inputs) {
    const hasDefault =
      item.field.default !== undefined &&
      item.field.type !== 'boolean' &&
      String(item.field.default).trim().length > 0;
    const consumers = getUniqueConsumerNodes(item.usedByNodes);
    items.push({
      id: `input:${item.field.key}`,
      label: item.field.label || item.field.key,
      value: hasDefault ? formatParamValue(item.field.default, item.field) : undefined,
      required: Boolean(item.field.required) && !hasDefault,
      kind: item.source,
      paramKey: item.field.key,
      consumerNodeIds: consumers.map((c) => c.nodeId),
      consumers,
    });
  }

  const labelCounts = new Map<string, number>();
  for (const m of requiredInputs.missingNodeParams) {
    const lbl = m.field.label || m.field.key;
    labelCounts.set(lbl, (labelCounts.get(lbl) || 0) + 1);
  }

  for (const m of requiredInputs.missingNodeParams) {
    const baseLabel = m.field.label || m.field.key;
    const needsPrefix = (labelCounts.get(baseLabel) || 0) > 1;
    const consumers = [{ nodeId: m.nodeId, nodeTitle: m.nodeTitle }];
    items.push({
      id: `missing:${m.nodeId}:${m.field.key}`,
      label: needsPrefix ? `${m.nodeTitle} · ${baseLabel}` : baseLabel,
      required: true,
      kind: 'missing',
      nodeId: m.nodeId,
      paramKey: m.field.key,
      consumerNodeIds: [m.nodeId],
      consumers,
    });
  }

  return items;
}

export function computeParamHighlightState(
  doc: WorkflowDocument | null,
  rootParams: RootDisplayParamItem[],
  activeParamId: string | null,
  activeNodeId: string | null
): ParamHighlightState {
  const empty: ParamHighlightState = {
    mode: 'none',
    activeParamId: null,
    highlightedParamIds: new Set<string>(),
    targetNodeIds: new Set<string>(),
    pathNodeIds: new Set<string>(),
    highlightedEdgeIds: new Set<string>(),
  };
  if (!doc || rootParams.length === 0) {
    return empty;
  }

  if (activeParamId) {
    const param = rootParams.find((p) => p.id === activeParamId);
    if (param) {
      const highlightedParamIds = new Set<string>([param.id]);
      const targetNodeIds = new Set<string>(param.consumerNodeIds);
      const pathNodeIds = new Set<string>();
      const highlightedEdgeIds = new Set<string>();
      const byId = new Map(doc.nodes.map((n) => [n.id, n]));
      const rootNode = doc.nodes.find((n) => n.parentId === null) || doc.nodes[0];
      if (rootNode) {
        pathNodeIds.add(rootNode.id);
      }

      for (const consumerId of param.consumerNodeIds) {
        let cursor = byId.get(consumerId);
        const visited = new Set<string>();
        while (cursor && !visited.has(cursor.id)) {
          visited.add(cursor.id);
          pathNodeIds.add(cursor.id);
          if (cursor.parentId && byId.has(cursor.parentId)) {
            highlightedEdgeIds.add(`${cursor.parentId}->${cursor.id}`);
            cursor = byId.get(cursor.parentId);
          } else {
            break;
          }
        }
      }

      return {
        mode: 'param',
        activeParamId: param.id,
        highlightedParamIds,
        targetNodeIds,
        pathNodeIds,
        highlightedEdgeIds,
      };
    }
  }

  if (activeNodeId) {
    const highlightedParamIds = new Set<string>();
    for (const param of rootParams) {
      if (param.consumerNodeIds.includes(activeNodeId)) {
        highlightedParamIds.add(param.id);
      }
    }
    if (highlightedParamIds.size > 0) {
      return {
        mode: 'node',
        activeParamId: null,
        highlightedParamIds,
        targetNodeIds: new Set<string>(),
        pathNodeIds: new Set<string>(),
        highlightedEdgeIds: new Set<string>(),
      };
    }
  }

  return empty;
}
