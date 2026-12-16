import path from 'node:path';
import {
  normalizeIncludedNodeIds,
  resolveDefaultAutoExecutionScope,
  resolveSelectionExecutionScope,
} from './execution-scope.js';
import { hasDynamicTemplatePlaceholder, hasInputPlaceholder } from './template.js';
import { resolveNodeCapabilities, resolveWorkflowInputs } from './workflow-store.js';
import type {
  ToolManifest,
  ToolParamField,
  ToolParamVisibilityCondition,
  WorkflowDocument,
  WorkflowNode,
} from './types.js';

export type WorkflowCwdMode = 'auto' | 'base-only' | 'override';

export interface WorkflowReferenceResolution {
  workflow?: WorkflowDocument;
  ambiguous?: Array<{ id: string; name: string }>;
  notFound?: boolean;
}

export interface AutoCwdBinding {
  kind: 'input' | 'node_param';
  key: string;
  nodeId?: string;
  nodeTitle?: string;
  previousValue?: string;
  appliedValue: string;
}

export interface PlanMissingInput {
  key: string;
  label: string;
  type: ToolParamField['type'];
  placeholder?: string;
  options?: ToolParamField['options'];
  usedByNodes: Array<{ nodeId: string; nodeTitle: string }>;
}

export interface PlanMissingNodeParam {
  nodeId: string;
  nodeTitle: string;
  toolId: string;
  toolName: string;
  key: string;
  label: string;
  type: ToolParamField['type'];
  placeholder?: string;
  options?: ToolParamField['options'];
}

export interface PlanNodeSummary {
  id: string;
  parentId: string | null;
  title: string;
  toolId?: string;
  toolName?: string;
  mode?: ToolManifest['mode'];
  capabilities: string[];
  supportsFollowUp: boolean;
  pauseAfter?: boolean;
}

export interface WorkflowRunPlan {
  ready: boolean;
  workflowId: string;
  workflowName: string;
  note?: string;
  cwd?: string;
  cwdMode: WorkflowCwdMode;
  baseContext: Record<string, string>;
  inputs: Record<string, unknown>;
  paramOverridesByNode: Record<string, Record<string, unknown>>;
  includedNodeIds?: string[];
  scopeNodeIds: string[];
  autoAppliedCwdBindings: AutoCwdBinding[];
  missingInputs: PlanMissingInput[];
  missingNodeParams: PlanMissingNodeParam[];
  nodes: PlanNodeSummary[];
}

const MUSTACHE_RE = /\{\{\s*([^}]+?)\s*\}\}/g;
const VALID_INPUT_KEY_RE = /^[a-zA-Z_][a-zA-Z0-9_-]*$/;

function hasNonEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  return String(value).trim().length > 0;
}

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

function extractReferencedInputKeys(template: string): string[] {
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

function matchesVisibilityCondition(
  cond: ToolParamVisibilityCondition,
  values: Record<string, unknown>
): boolean {
  const actual = values[cond.field];
  if (cond.equals !== undefined && actual !== cond.equals) return false;
  if (cond.notEquals !== undefined && actual === cond.notEquals) return false;
  if (Array.isArray(cond.in) && !cond.in.includes(actual as string | number | boolean)) {
    return false;
  }
  if (Array.isArray(cond.notIn) && cond.notIn.includes(actual as string | number | boolean)) {
    return false;
  }
  return true;
}

function isParamFieldVisible(
  field: ToolParamField,
  values: Record<string, unknown>
): boolean {
  if (!field.visibleWhen) return true;
  const list = Array.isArray(field.visibleWhen) ? field.visibleWhen : [field.visibleWhen];
  return list.every((cond) => matchesVisibilityCondition(cond, values));
}

function isParamSatisfiedByUpstream(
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
      if (c.isLiteral) return c.literal.trim().length > 0;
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

    if (!hasSatisfiedFallback) return false;
  }

  return matchedAny;
}

export function resolveWorkflowReference(
  workflows: readonly WorkflowDocument[],
  rawRef: string
): WorkflowReferenceResolution {
  const ref = String(rawRef || '').trim();
  if (!ref) {
    return { notFound: true };
  }

  const exactId = workflows.find((w) => w.id === ref);
  if (exactId) return { workflow: exactId };

  const exactNames = workflows.filter((w) => w.name === ref);
  if (exactNames.length === 1) return { workflow: exactNames[0] };
  if (exactNames.length > 1) {
    return { ambiguous: exactNames.map((w) => ({ id: w.id, name: w.name })) };
  }

  const lower = ref.toLowerCase();
  const ciExact = workflows.filter((w) => w.name.toLowerCase() === lower);
  if (ciExact.length === 1) return { workflow: ciExact[0] };
  if (ciExact.length > 1) {
    return { ambiguous: ciExact.map((w) => ({ id: w.id, name: w.name })) };
  }

  const partial = workflows.filter(
    (w) => w.name.toLowerCase().includes(lower) || w.id.toLowerCase().includes(lower)
  );
  if (partial.length === 1) return { workflow: partial[0] };
  if (partial.length > 1) {
    return { ambiguous: partial.map((w) => ({ id: w.id, name: w.name })) };
  }

  return { notFound: true };
}

export function planWorkflowRun(
  doc: WorkflowDocument,
  toolsById: Map<string, ToolManifest>,
  options: {
    cwd?: string;
    cwdMode?: WorkflowCwdMode;
    inputs?: Record<string, unknown>;
    paramOverridesByNode?: Record<string, Record<string, unknown>>;
    fromNodeId?: string;
    targetNodeIds?: string[];
    includedNodeIds?: string[];
  } = {}
): WorkflowRunPlan {
  const cwdMode: WorkflowCwdMode = options.cwdMode || 'auto';
  const resolvedCwd =
    typeof options.cwd === 'string' && options.cwd.trim()
      ? path.resolve(options.cwd.trim())
      : undefined;

  const baseContext: Record<string, string> = {};
  if (resolvedCwd) {
    baseContext.cwd = resolvedCwd;
  }

  let includedNodeIds: string[] | undefined;
  if (options.includedNodeIds && options.includedNodeIds.length > 0) {
    includedNodeIds = normalizeIncludedNodeIds(doc, options.includedNodeIds);
  } else if (options.targetNodeIds && options.targetNodeIds.length > 0) {
    const sel = resolveSelectionExecutionScope(doc, options.targetNodeIds);
    if (sel.includedNodeIds.length > 0) {
      includedNodeIds = sel.includedNodeIds;
    }
  }
  const scopeNodeIds =
    includedNodeIds && includedNodeIds.length > 0
      ? includedNodeIds
      : resolveDefaultAutoExecutionScope(doc, options.fromNodeId || 'root');
  const scopeSet = new Set(scopeNodeIds);

  // Merge declared inputs + caller inputs + defaults
  const mergedInputs: Record<string, unknown> = resolveWorkflowInputs(doc, options.inputs);
  const autoAppliedCwdBindings: AutoCwdBinding[] = [];

  // Clone caller overrides
  const paramOverridesByNode: Record<string, Record<string, unknown>> = {};
  if (options.paramOverridesByNode) {
    for (const [nid, params] of Object.entries(options.paramOverridesByNode)) {
      if (params && typeof params === 'object' && !Array.isArray(params)) {
        paramOverridesByNode[nid] = { ...params };
      }
    }
  }

  // Track which inputs are referenced by scoped nodes
  const scopedNodes: WorkflowNode[] = doc.nodes.filter(
    (n) => n.kind === 'tool' && scopeSet.has(n.id)
  );
  const consumersByInputKey = new Map<string, Array<{ nodeId: string; nodeTitle: string }>>();
  const inferredFieldMeta = new Map<string, ToolParamField>();

  for (const node of scopedNodes) {
    const manifest = node.toolId ? toolsById.get(node.toolId) : undefined;
    const fieldsByKey = new Map((manifest?.params || []).map((f) => [f.key, f]));
    const effectiveParams = { ...(node.params || {}), ...(paramOverridesByNode[node.id] || {}) };
    for (const [paramKey, paramVal] of Object.entries(effectiveParams)) {
      if (typeof paramVal !== 'string' || !hasInputPlaceholder(paramVal)) continue;
      for (const inputKey of extractReferencedInputKeys(paramVal)) {
        const list = consumersByInputKey.get(inputKey) || [];
        if (!list.some((item) => item.nodeId === node.id)) {
          list.push({ nodeId: node.id, nodeTitle: node.title });
        }
        consumersByInputKey.set(inputKey, list);
        if (!inferredFieldMeta.has(inputKey)) {
          const sourceField = fieldsByKey.get(paramKey);
          inferredFieldMeta.set(inputKey, {
            key: inputKey,
            label: sourceField?.label || inputKey,
            type: sourceField?.type === 'directory' ? 'directory' : sourceField?.type || 'text',
            required: true,
            ...(sourceField?.placeholder ? { placeholder: sourceField.placeholder } : {}),
            ...(sourceField?.options ? { options: sourceField.options } : {}),
          });
        }
      }
    }
  }

  // Build ordered input field list (declared + inferred)
  const declaredByKey = new Map((doc.inputs || []).map((f) => [f.key, f]));
  const allInputFields: ToolParamField[] = [...(doc.inputs || [])];
  for (const [key, field] of inferredFieldMeta.entries()) {
    if (!declaredByKey.has(key)) {
      allInputFields.push(field);
    }
  }

  // Auto-fill directory-typed inputs from cwd when not explicitly provided by caller
  if (resolvedCwd && cwdMode !== 'base-only') {
    for (const field of allInputFields) {
      if (field.type !== 'directory') continue;
      const explicitCallerVal = options.inputs?.[field.key];
      if (hasNonEmptyValue(explicitCallerVal)) continue;
      const currentVal = mergedInputs[field.key];
      if (cwdMode === 'override' || !hasNonEmptyValue(currentVal)) {
        const prevStr = hasNonEmptyValue(currentVal) ? String(currentVal) : undefined;
        mergedInputs[field.key] = resolvedCwd;
        autoAppliedCwdBindings.push({
          kind: 'input',
          key: field.key,
          ...(prevStr ? { previousValue: prevStr } : {}),
          appliedValue: resolvedCwd,
        });
      }
    }
  }

  // Auto-bind direct root workspace directory nodes (declarative: provides.cwd + directory param)
  if (resolvedCwd && cwdMode !== 'base-only') {
    for (const node of scopedNodes) {
      if (node.parentId !== 'root' || !node.toolId) continue;
      const manifest = toolsById.get(node.toolId);
      if (!manifest?.provides || !('cwd' in manifest.provides)) continue;
      const dirField = (manifest.params || []).find((f) => f.type === 'directory');
      if (!dirField) continue;

      const explicitOverride = options.paramOverridesByNode?.[node.id]?.[dirField.key];
      if (hasNonEmptyValue(explicitOverride)) continue;

      const rawNodeVal = node.params?.[dirField.key];
      const rawStr = typeof rawNodeVal === 'string' ? rawNodeVal.trim() : '';
      const usesDynamicTemplate = Boolean(rawStr && hasDynamicTemplatePlaceholder(rawStr));

      if (cwdMode === 'override' || (!usesDynamicTemplate && rawStr !== resolvedCwd)) {
        if (!paramOverridesByNode[node.id]) {
          paramOverridesByNode[node.id] = {};
        }
        paramOverridesByNode[node.id][dirField.key] = resolvedCwd;
        autoAppliedCwdBindings.push({
          kind: 'node_param',
          key: dirField.key,
          nodeId: node.id,
          nodeTitle: node.title,
          ...(rawStr ? { previousValue: rawStr } : {}),
          appliedValue: resolvedCwd,
        });
      }
    }
  }

  // Collect missing required workflow inputs
  const missingInputs: PlanMissingInput[] = [];
  for (const field of allInputFields) {
    const usedBy = consumersByInputKey.get(field.key) || [];
    const isRequired = Boolean(field.required) || (!declaredByKey.has(field.key) && usedBy.length > 0);
    if (!isRequired) continue;
    if (!hasNonEmptyValue(mergedInputs[field.key])) {
      missingInputs.push({
        key: field.key,
        label: field.label || field.key,
        type: field.type,
        ...(field.placeholder ? { placeholder: field.placeholder } : {}),
        ...(field.options ? { options: field.options } : {}),
        usedByNodes: usedBy,
      });
    }
  }

  // Collect missing required node params on scoped nodes
  const missingNodeParams: PlanMissingNodeParam[] = [];
  const docWithOverrides: WorkflowDocument = {
    ...doc,
    nodes: doc.nodes.map((n) =>
      paramOverridesByNode[n.id]
        ? { ...n, params: { ...(n.params || {}), ...paramOverridesByNode[n.id] } }
        : n
    ),
  };
  const byId = new Map(docWithOverrides.nodes.map((n) => [n.id, n]));

  for (const node of scopedNodes) {
    if (!node.toolId) continue;
    const manifest = toolsById.get(node.toolId);
    if (!manifest?.params?.length) continue;

    const parentNode = node.parentId ? byId.get(node.parentId) : undefined;
    const parentCaps = parentNode
      ? resolveNodeCapabilities(docWithOverrides, parentNode.id, toolsById, undefined, mergedInputs)
      : new Set<string>();
    for (const [k, v] of Object.entries(baseContext)) {
      if (v) parentCaps.add(k);
    }
    const hasUpstreamToolParent = Boolean(parentNode && parentNode.kind === 'tool');

    const effectiveValues: Record<string, unknown> = {};
    for (const f of manifest.params) {
      if (f.default !== undefined) effectiveValues[f.key] = f.default;
    }
    Object.assign(effectiveValues, node.params || {}, paramOverridesByNode[node.id] || {});

    for (const field of manifest.params) {
      if (!field.required) continue;
      if (!isParamFieldVisible(field, effectiveValues)) continue;
      const val = effectiveValues[field.key];
      if (hasNonEmptyValue(val)) continue;
      if (isParamSatisfiedByUpstream(manifest.command, field.key, parentCaps, hasUpstreamToolParent)) {
        continue;
      }
      missingNodeParams.push({
        nodeId: node.id,
        nodeTitle: node.title,
        toolId: manifest.id,
        toolName: manifest.name,
        key: field.key,
        label: field.label || field.key,
        type: field.type,
        ...(field.placeholder ? { placeholder: field.placeholder } : {}),
        ...(field.options ? { options: field.options } : {}),
      });
    }
  }

  const nodes: PlanNodeSummary[] = scopedNodes.map((node) => {
    const manifest = node.toolId ? toolsById.get(node.toolId) : undefined;
    return {
      id: node.id,
      parentId: node.parentId,
      title: node.title,
      ...(node.toolId ? { toolId: node.toolId } : {}),
      ...(manifest?.name ? { toolName: manifest.name } : {}),
      ...(manifest?.mode ? { mode: manifest.mode } : {}),
      capabilities: manifest?.capabilities || [],
      supportsFollowUp: Boolean(manifest?.followUp?.command),
      ...(node.pauseAfter ? { pauseAfter: true } : {}),
    };
  });

  return {
    ready: missingInputs.length === 0 && missingNodeParams.length === 0,
    workflowId: doc.id,
    workflowName: doc.name,
    ...(doc.note ? { note: doc.note } : {}),
    ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
    cwdMode,
    baseContext,
    inputs: mergedInputs,
    paramOverridesByNode,
    ...(includedNodeIds ? { includedNodeIds } : {}),
    scopeNodeIds,
    autoAppliedCwdBindings,
    missingInputs,
    missingNodeParams,
    nodes,
  };
}
