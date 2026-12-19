import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ensureDir, getRunsDir, getTemplatesDir, getWorkflowsDir } from './paths.js';
import {
  hasDynamicTemplatePlaceholder,
  hasInputPlaceholder,
  hasOutputPlaceholder,
  parseOutputJson,
  renderTemplate,
  type TemplateOutputScope,
} from './template.js';
import type {
  NodeExternalLink,
  NodeRuntimeState,
  TemplateDocument,
  ToolManifest,
  ToolParamField,
  WorkflowDocument,
  WorkflowNode,
} from './types.js';

export function createId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

export function normalizeWorkflowNote(raw: unknown): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const normalized = raw.replace(/\r\n?/g, '\n');
  return normalized.trim().length > 0 ? normalized : undefined;
}

export function createEmptyWorkflow(name: string, id?: string): WorkflowDocument {
  const now = new Date().toISOString();
  return {
    version: 1,
    id: id || createId('wf'),
    name: name.trim() || 'Untitled',
    updatedAt: now,
    nodes: [
      {
        id: 'root',
        parentId: null,
        kind: 'root',
        title: name.trim() || 'Workflow',
        params: {},
        createdAt: now,
      },
    ],
  };
}

function getRuntimeStateForNode(
  runtimeStates: Record<string, NodeRuntimeState> | Map<string, NodeRuntimeState> | undefined,
  nodeId: string
): NodeRuntimeState | undefined {
  if (!runtimeStates) return undefined;
  if (runtimeStates instanceof Map) {
    return runtimeStates.get(nodeId);
  }
  return runtimeStates[nodeId];
}

export function resolveWorkflowInputs(
  doc: WorkflowDocument,
  provided?: Record<string, unknown>
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const field of doc.inputs || []) {
    if (field.default !== undefined) {
      result[field.key] = field.default;
    } else if (field.type === 'boolean') {
      result[field.key] = false;
    }
  }
  if (provided) {
    for (const [k, v] of Object.entries(provided)) {
      if (v !== undefined) {
        result[k] = v;
      }
    }
  }
  return result;
}

const MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\([^)\r\n]+\)/g;
const SIMPLE_CONTEXT_TOKEN_RE = /\{\{\s*context\.([a-zA-Z_][a-zA-Z0-9_-]*)\s*\}\}/g;
const SIMPLE_INPUT_TOKEN_RE = /\{\{\s*inputs\.([a-zA-Z_][a-zA-Z0-9_-]*)\s*\}\}/g;

function isAbsoluteOrHomePath(p: string): boolean {
  return p.startsWith('/') || p.startsWith('~') || /^[A-Za-z]:[\\/]/.test(p);
}

function resolveContextCwdValue(rendered: string, parentCwd?: string): string {
  const trimmed = rendered.trim();
  if (!trimmed || trimmed.includes('{{')) {
    return '';
  }
  if (isAbsoluteOrHomePath(trimmed)) {
    return trimmed;
  }
  if (parentCwd && parentCwd.startsWith('/')) {
    return path.posix.resolve(parentCwd, trimmed);
  }
  if (parentCwd && (parentCwd === '~' || parentCwd.startsWith('~/'))) {
    const suffix = trimmed.replace(/^\.\//, '');
    return suffix && suffix !== '.' ? `${parentCwd.replace(/\/+$/, '')}/${suffix}` : parentCwd;
  }
  return '';
}

function expandKnownContextInParam(raw: string, context: Record<string, string>): string {
  if (!raw.includes('{{')) return raw;
  return raw.replace(SIMPLE_CONTEXT_TOKEN_RE, (match, key: string) => {
    const val = context[key];
    return val && val.trim() ? val.trim() : match;
  });
}

function renderStaticParamValue(
  raw: string,
  context: Record<string, string>,
  inputs: Record<string, unknown> | undefined,
  node: { id: string; title: string }
): string {
  if (!raw.includes('{{')) return raw;
  let hasUnresolvedSimpleToken = false;
  let expanded = raw.replace(SIMPLE_CONTEXT_TOKEN_RE, (match, key: string) => {
    const val = context[key];
    if (val && val.trim()) {
      return val.trim();
    }
    hasUnresolvedSimpleToken = true;
    return match;
  });
  expanded = expanded.replace(SIMPLE_INPUT_TOKEN_RE, (match, key: string) => {
    const val = inputs?.[key];
    if (val !== undefined && val !== null) {
      const str = String(val).trim();
      if (str) {
        return str;
      }
    }
    hasUnresolvedSimpleToken = true;
    return match;
  });
  if (hasUnresolvedSimpleToken || !expanded.includes('{{')) {
    return expanded;
  }
  return renderTemplate(expanded, {
    params: {},
    inputs,
    context,
    parent: { output: '', outputFile: '' },
    node,
  });
}

export function computeNodeTitle(
  manifest: ToolManifest,
  params: Record<string, unknown>,
  context: Record<string, string>,
  explicitTitle?: string,
  output?: TemplateOutputScope,
  inputs?: Record<string, unknown>
): string {
  if (explicitTitle?.trim()) {
    return explicitTitle.trim();
  }
  if (manifest.titleTemplate) {
    const titleParams: Record<string, unknown> = {};
    for (const [pk, pv] of Object.entries(params)) {
      titleParams[pk] =
        typeof pv === 'string' ? expandKnownContextInParam(pv, context) : pv;
    }
    const rawRendered = renderTemplate(manifest.titleTemplate, {
      params: titleParams,
      inputs,
      context,
      parent: { output: '', outputFile: '' },
      node: { id: '', title: manifest.name },
      output,
    });
    const imageMatches = rawRendered.match(MARKDOWN_IMAGE_RE);
    const cleaned = rawRendered
      .replace(MARKDOWN_IMAGE_RE, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const rendered =
      cleaned ||
      (imageMatches && imageMatches.length > 0
        ? imageMatches.length === 1
          ? '图片'
          : `${imageMatches.length} 张图片`
        : '');
    if (rendered) {
      const maxLen = manifest.titleTemplate.includes('basename:') ? 120 : 42;
      return rendered.length > maxLen ? `${rendered.slice(0, maxLen)}…` : rendered;
    }
  }
  return manifest.name;
}

const LAUNCHABLE_URL_RE = /^(?:https?|t3|vscode|cursor|idea|raycast|slack|linear):\/\/\S+$/i;

export function isLaunchableUrl(value: unknown): value is string {
  return typeof value === 'string' && LAUNCHABLE_URL_RE.test(value.trim());
}

export function extractExternalUrl(
  manifest: ToolManifest,
  node: WorkflowNode,
  params: Record<string, unknown>,
  context: Record<string, string>,
  rawStdout: string = '',
  fileContext?: Record<string, string>,
  inputs?: Record<string, unknown>,
  resolvedContext?: Record<string, string>
): string | undefined {
  const mergedContext = {
    ...context,
    ...(resolvedContext || {}),
    ...(fileContext || {}),
  };

  if (manifest.externalUrl) {
    const parsedJson = rawStdout ? parseOutputJson(rawStdout) : undefined;
    const rendered = renderTemplate(manifest.externalUrl, {
      params,
      inputs,
      context: mergedContext,
      parent: { output: '', outputFile: '' },
      node: { id: node.id, title: node.title },
      output: { raw: rawStdout, json: parsedJson, context: fileContext },
    }).trim();
    if (isLaunchableUrl(rendered)) {
      return rendered;
    }
  }

  // Generic fallback: inspect this node's own resolved/file context for launchable URLs
  const ownContext = { ...(fileContext || {}), ...(resolvedContext || {}) };
  const entries = Object.entries(ownContext);
  for (const [k, v] of entries) {
    if (/(?:url|link)/i.test(k) && isLaunchableUrl(v)) {
      return v.trim();
    }
  }
  for (const [, v] of entries) {
    if (isLaunchableUrl(v)) {
      return v.trim();
    }
  }

  return undefined;
}

function parseExternalLinksArray(raw: unknown): NodeExternalLink[] | undefined {
  let parsed = raw;
  if (typeof parsed === 'string') {
    const trimmed = parsed.trim();
    if (!trimmed || (!trimmed.startsWith('[') && !trimmed.startsWith('{'))) {
      return undefined;
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  if (!Array.isArray(parsed)) return undefined;

  const links: NodeExternalLink[] = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const url = typeof obj.url === 'string' ? obj.url.trim() : '';
    if (!url || !isLaunchableUrl(url) || seen.has(url)) continue;
    seen.add(url);
    const label =
      typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : url;
    const status =
      typeof obj.status === 'string' && obj.status.trim() ? obj.status.trim() : undefined;
    const meta =
      typeof obj.meta === 'string' && obj.meta.trim() ? obj.meta.trim() : undefined;
    links.push({
      label,
      url,
      ...(status ? { status } : {}),
      ...(meta ? { meta } : {}),
    });
  }
  return links.length > 0 ? links : undefined;
}

export function extractExternalLinks(
  manifest: ToolManifest,
  node: WorkflowNode,
  params: Record<string, unknown>,
  context: Record<string, string>,
  rawStdout: string = '',
  fileContext?: Record<string, string>,
  inputs?: Record<string, unknown>,
  resolvedContext?: Record<string, string>
): NodeExternalLink[] | undefined {
  const mergedContext = {
    ...context,
    ...(resolvedContext || {}),
    ...(fileContext || {}),
  };

  if (manifest.externalLinks) {
    const parsedJson = rawStdout ? parseOutputJson(rawStdout) : undefined;
    const rendered = renderTemplate(manifest.externalLinks, {
      params,
      inputs,
      context: mergedContext,
      parent: { output: '', outputFile: '' },
      node: { id: node.id, title: node.title },
      output: { raw: rawStdout, json: parsedJson, context: fileContext },
    }).trim();
    const parsed = parseExternalLinksArray(rendered);
    if (parsed && parsed.length > 0) {
      return parsed;
    }
  }

  const ownContext = { ...(fileContext || {}), ...(resolvedContext || {}) };
  if (ownContext.externalLinks) {
    const parsed = parseExternalLinksArray(ownContext.externalLinks);
    if (parsed && parsed.length > 0) {
      return parsed;
    }
  }

  return undefined;
}

export function extractTreeViewFile(
  manifest: ToolManifest,
  node: WorkflowNode,
  params: Record<string, unknown>,
  context: Record<string, string>,
  rawStdout: string = '',
  fileContext?: Record<string, string>,
  inputs?: Record<string, unknown>,
  resolvedContext?: Record<string, string>
): string | undefined {
  const mergedContext = {
    ...context,
    ...(resolvedContext || {}),
    ...(fileContext || {}),
  };

  if (manifest.treeViewFile) {
    const parsedJson = rawStdout ? parseOutputJson(rawStdout) : undefined;
    const rendered = renderTemplate(manifest.treeViewFile, {
      params,
      inputs,
      context: mergedContext,
      parent: { output: '', outputFile: '' },
      node: { id: node.id, title: node.title },
      output: { raw: rawStdout, json: parsedJson, context: fileContext },
    }).trim();
    if (rendered && !hasDynamicTemplatePlaceholder(rendered)) {
      return rendered;
    }
  }

  const ownContext = { ...(fileContext || {}), ...(resolvedContext || {}) };
  if (typeof ownContext.treeViewFile === 'string' && ownContext.treeViewFile.trim()) {
    return ownContext.treeViewFile.trim();
  }

  return undefined;
}

export function resolveNodeContext(
  doc: WorkflowDocument,
  targetNodeId: string,
  toolsById: Map<string, ToolManifest>,
  includeSelf: boolean = true,
  runtimeStates?: Record<string, NodeRuntimeState> | Map<string, NodeRuntimeState>,
  inputs?: Record<string, unknown>,
  initialContext?: Record<string, string>
): Record<string, string> {
  const byId = new Map(doc.nodes.map((n) => [n.id, n]));
  const chain: WorkflowNode[] = [];

  let cursor = byId.get(targetNodeId);
  while (cursor) {
    chain.unshift(cursor);
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }

  const effectiveChain = includeSelf ? chain : chain.slice(0, -1);
  const context: Record<string, string> = {};
  if (initialContext) {
    for (const [k, v] of Object.entries(initialContext)) {
      if (typeof v === 'string' && v.trim()) {
        context[k] = v.trim();
      }
    }
  }

  for (const node of effectiveChain) {
    if (node.kind !== 'tool' || !node.toolId) {
      continue;
    }

    const parentCwd = context.cwd;
    const parentSnapshot = { ...context };
    const ownResolvedKeys = new Set<string>();

    if (node.resolvedContext) {
      for (const [k, v] of Object.entries(node.resolvedContext)) {
        if (typeof v === 'string' && v.trim()) {
          context[k] = v.trim();
          ownResolvedKeys.add(k);
        }
      }
    }

    const liveState = getRuntimeStateForNode(runtimeStates, node.id);
    if (liveState?.resolvedContext) {
      for (const [k, v] of Object.entries(liveState.resolvedContext)) {
        if (typeof v === 'string' && v.trim()) {
          context[k] = v.trim();
          ownResolvedKeys.add(k);
        }
      }
    }

    const manifest = toolsById.get(node.toolId);
    if (!manifest?.provides) {
      continue;
    }

    const resolvedParams: Record<string, unknown> = {};
    for (const [pk, pv] of Object.entries(node.params)) {
      resolvedParams[pk] =
        typeof pv === 'string'
          ? renderStaticParamValue(pv, parentSnapshot, inputs, {
              id: node.id,
              title: node.title,
            })
          : pv;
    }

    for (const [key, tpl] of Object.entries(manifest.provides)) {
      if (hasOutputPlaceholder(tpl) && ownResolvedKeys.has(key)) {
        continue;
      }
      const rendered = renderTemplate(tpl, {
        params: resolvedParams,
        inputs,
        context,
        parent: { output: '', outputFile: '' },
        node: { id: node.id, title: node.title },
      }).trim();
      if (rendered) {
        const finalValue =
          key === 'cwd' ? resolveContextCwdValue(rendered, parentCwd) : rendered;
        if (finalValue) {
          context[key] = finalValue;
        }
      }
    }
  }

  return context;
}

export function nodeParamsUseInputs(
  params: Record<string, unknown> | undefined
): boolean {
  if (!params) return false;
  return Object.values(params).some(
    (v) => typeof v === 'string' && hasInputPlaceholder(v)
  );
}

export function hasAncestorUsingInputs(
  doc: Pick<WorkflowDocument, 'nodes'>,
  nodeId: string,
  includeSelf: boolean = false
): boolean {
  const byId = new Map(doc.nodes.map((n) => [n.id, n]));
  const start = byId.get(nodeId);
  if (!start) return false;
  let cursor: WorkflowNode | undefined = includeSelf
    ? start
    : start.parentId
      ? byId.get(start.parentId)
      : undefined;
  const visited = new Set<string>();
  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id);
    if (nodeParamsUseInputs(cursor.params)) {
      return true;
    }
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  return false;
}

function hasCleanablePersistedContext(
  manifest: ToolManifest | undefined,
  resolvedContext: Record<string, string> | undefined
): boolean {
  if (!manifest?.cleanup?.requiresContext?.length || !resolvedContext) {
    return false;
  }
  return manifest.cleanup.requiresContext.every((key) => {
    const val = resolvedContext[key];
    return typeof val === 'string' && val.trim().length > 0;
  });
}

/**
 * Strips persisted runtime title/context pollution from nodes inside parameterized
 * blueprint branches (nodes whose ancestor references {{inputs.*}}).
 * Preserves resolvedContext when a node still owns a cleanable resource.
 */
export function sanitizeParameterizedBlueprintNodes(
  doc: WorkflowDocument,
  toolsById: Map<string, ToolManifest>
): { doc: WorkflowDocument; changed: boolean } {
  const inParameterizedBranch = new Set<string>();
  for (const node of doc.nodes) {
    if (node.kind === 'tool' && hasAncestorUsingInputs(doc, node.id)) {
      inParameterizedBranch.add(node.id);
    }
  }
  if (inParameterizedBranch.size === 0) {
    return { doc, changed: false };
  }

  const strippedIds = new Set<string>();
  for (const node of doc.nodes) {
    if (!inParameterizedBranch.has(node.id)) continue;
    const manifest = node.toolId ? toolsById.get(node.toolId) : undefined;
    if (node.resolvedContext && !hasCleanablePersistedContext(manifest, node.resolvedContext)) {
      strippedIds.add(node.id);
    }
  }

  const staticDoc: WorkflowDocument = {
    ...doc,
    nodes: doc.nodes.map((node) =>
      inParameterizedBranch.has(node.id) && (node.resolvedContext || node.resolvedTitle)
        ? { ...node, resolvedContext: undefined, resolvedTitle: undefined }
        : node
    ),
  };

  const byId = new Map(doc.nodes.map((n) => [n.id, n]));
  const hasStrippedAncestor = (nodeId: string): boolean => {
    let cursor = byId.get(nodeId)?.parentId ? byId.get(byId.get(nodeId)!.parentId!) : undefined;
    const visited = new Set<string>();
    while (cursor && !visited.has(cursor.id)) {
      visited.add(cursor.id);
      if (strippedIds.has(cursor.id)) return true;
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
    }
    return false;
  };

  let changed = false;
  const nextNodes = doc.nodes.map((node) => {
    if (!inParameterizedBranch.has(node.id) || node.kind !== 'tool' || !node.toolId) {
      return node;
    }
    const manifest = toolsById.get(node.toolId);
    const keepContext = hasCleanablePersistedContext(manifest, node.resolvedContext);
    const hadStaleRuntime =
      Boolean(node.resolvedTitle) ||
      Boolean(node.resolvedContext && !keepContext) ||
      hasStrippedAncestor(node.id);

    let nextTitle = node.title;
    if (
      hadStaleRuntime &&
      manifest?.titleTemplate &&
      hasDynamicTemplatePlaceholder(manifest.titleTemplate)
    ) {
      const staticParentContext = node.parentId
        ? resolveNodeContext(staticDoc, node.parentId, toolsById, true)
        : {};
      nextTitle = computeNodeTitle(manifest, node.params, staticParentContext);
    }

    const nextResolvedContext = keepContext ? node.resolvedContext : undefined;
    const nextResolvedTitle = undefined;

    if (
      nextTitle === node.title &&
      nextResolvedContext === node.resolvedContext &&
      nextResolvedTitle === node.resolvedTitle
    ) {
      return node;
    }

    changed = true;
    return {
      ...node,
      title: nextTitle,
      resolvedTitle: nextResolvedTitle,
      resolvedContext: nextResolvedContext,
    };
  });

  if (!changed) {
    return { doc, changed: false };
  }
  return {
    doc: { ...doc, nodes: nextNodes },
    changed: true,
  };
}

export function resolveNodeCapabilities(
  doc: WorkflowDocument,
  targetNodeId: string,
  toolsById: Map<string, ToolManifest>,
  runtimeStates?: Record<string, NodeRuntimeState> | Map<string, NodeRuntimeState>,
  inputs?: Record<string, unknown>
): Set<string> {
  const context = resolveNodeContext(doc, targetNodeId, toolsById, true, runtimeStates, inputs);
  const caps = new Set<string>(
    Object.entries(context)
      .filter(([, v]) => Boolean(v))
      .map(([k]) => k)
  );

  const byId = new Map(doc.nodes.map((n) => [n.id, n]));
  let cursor = byId.get(targetNodeId);
  while (cursor) {
    if (cursor.kind === 'tool' && cursor.toolId) {
      const manifest = toolsById.get(cursor.toolId);
      if (manifest?.provides) {
        for (const [key, tpl] of Object.entries(manifest.provides)) {
          if (hasOutputPlaceholder(tpl) || hasInputPlaceholder(tpl)) {
            caps.add(key);
          } else {
            // If provide references a param whose value contains {{inputs.*}}, treat capability as available
            const refsInputParam = Object.entries(cursor.params).some(
              ([pk, pv]) =>
                typeof pv === 'string' &&
                hasInputPlaceholder(pv) &&
                tpl.includes(`params.${pk}`)
            );
            if (refsInputParam) {
              caps.add(key);
            }
          }
        }
      }
    }
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }

  return caps;
}

export function extractRuntimeProvides(
  manifest: ToolManifest,
  node: WorkflowNode,
  params: Record<string, unknown>,
  baseContext: Record<string, string>,
  rawStdout: string,
  fileContext?: Record<string, string>,
  inputs?: Record<string, unknown>
): Record<string, string> {
  const workingContext: Record<string, string> = { ...baseContext };
  const resolved: Record<string, string> = {};

  if (fileContext) {
    for (const [key, value] of Object.entries(fileContext)) {
      const trimmed = value.trim();
      if (trimmed) {
        resolved[key] = trimmed;
        workingContext[key] = trimmed;
      }
    }
  }

  if (!manifest.provides || Object.keys(manifest.provides).length === 0) {
    return resolved;
  }

  const parsedJson = parseOutputJson(rawStdout);

  for (const [key, tpl] of Object.entries(manifest.provides)) {
    const rendered = renderTemplate(tpl, {
      params,
      inputs,
      context: workingContext,
      parent: { output: '', outputFile: '' },
      node: { id: node.id, title: node.title },
      output: { raw: rawStdout, json: parsedJson, context: fileContext },
    }).trim();

    if (rendered) {
      const finalValue =
        key === 'cwd' ? resolveContextCwdValue(rendered, baseContext.cwd) : rendered;
      if (finalValue) {
        resolved[key] = finalValue;
        workingContext[key] = finalValue;
      }
    }
  }

  return resolved;
}

export function isNodeContextCleanable(
  manifest: ToolManifest | undefined,
  ownContext: Record<string, string> | undefined
): boolean {
  if (!manifest?.cleanup?.command || !ownContext) {
    return false;
  }
  const required = manifest.cleanup.requiresContext || [];
  if (required.length === 0) {
    return false;
  }
  return required.every((key) => {
    const val = ownContext[key];
    return typeof val === 'string' && val.trim().length > 0;
  });
}

export function computeCleanupResourceLabel(
  manifest: ToolManifest,
  node: WorkflowNode,
  params: Record<string, unknown>,
  context: Record<string, string>,
  inputs?: Record<string, unknown>
): string | undefined {
  const tpl = manifest.cleanup?.resourceLabel;
  if (!tpl) {
    return undefined;
  }
  const rendered = renderTemplate(tpl, {
    params,
    inputs,
    context,
    parent: { output: '', outputFile: '' },
    node: { id: node.id, title: node.title },
  }).trim();
  return rendered || undefined;
}

export function collectSubtreeIds(doc: WorkflowDocument, rootId: string): Set<string> {
  const result = new Set<string>([rootId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of doc.nodes) {
      if (node.parentId && result.has(node.parentId) && !result.has(node.id)) {
        result.add(node.id);
        changed = true;
      }
    }
  }
  return result;
}

export function collectSubtreesIds(doc: WorkflowDocument, nodeIds: string[]): Set<string> {
  const validNodeById = new Map(doc.nodes.map((n) => [n.id, n]));
  const result = new Set<string>();
  for (const rawId of nodeIds) {
    const node = validNodeById.get(rawId);
    if (!node || node.kind === 'root' || node.id === 'root') {
      continue;
    }
    for (const id of collectSubtreeIds(doc, node.id)) {
      result.add(id);
    }
  }
  return result;
}

export interface ClipboardNodeInput {
  id: string;
  parentId: string | null;
  toolId?: string;
  title?: string;
  params?: Record<string, unknown>;
  pauseAfter?: boolean;
  manualOnly?: boolean;
  runOnce?: boolean;
}

function cloneParamsRecord(params?: Record<string, unknown>): Record<string, unknown> {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return {};
  }
  try {
    return structuredClone(params);
  } catch {
    return JSON.parse(JSON.stringify(params)) as Record<string, unknown>;
  }
}

export function instantiatePastedSubtrees(
  doc: WorkflowDocument,
  targetParentId: string,
  clipboardNodes: ClipboardNodeInput[],
  fallbackTitleByToolId?: Map<string, string>
): { nodes: WorkflowNode[]; pastedRootIds: string[]; pastedNodes: WorkflowNode[] } {
  const validEntries: ClipboardNodeInput[] = [];
  const seenClipIds = new Set<string>();

  for (const item of clipboardNodes) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const toolId = typeof item.toolId === 'string' ? item.toolId.trim() : '';
    if (!id || !toolId || seenClipIds.has(id)) continue;
    seenClipIds.add(id);
    validEntries.push({
      id,
      parentId: typeof item.parentId === 'string' && item.parentId.trim() ? item.parentId.trim() : null,
      toolId,
      title: typeof item.title === 'string' ? item.title : undefined,
      params: item.params,
      pauseAfter: Boolean(item.pauseAfter),
      manualOnly: Boolean(item.manualOnly),
      runOnce: Boolean(item.runOnce) && !item.manualOnly,
    });
  }

  if (validEntries.length === 0) {
    return { nodes: doc.nodes, pastedRootIds: [], pastedNodes: [] };
  }

  const childrenByParent = new Map<string, ClipboardNodeInput[]>();
  const roots: ClipboardNodeInput[] = [];

  for (const entry of validEntries) {
    if (!entry.parentId || !seenClipIds.has(entry.parentId) || entry.parentId === entry.id) {
      roots.push(entry);
    } else {
      const list = childrenByParent.get(entry.parentId) || [];
      list.push(entry);
      childrenByParent.set(entry.parentId, list);
    }
  }

  const now = new Date().toISOString();
  const idMap = new Map<string, string>();
  const visited = new Set<string>();
  const pastedNodes: WorkflowNode[] = [];
  const pastedRootIds: string[] = [];

  const visit = (entry: ClipboardNodeInput, newParentId: string, isRoot: boolean) => {
    if (visited.has(entry.id)) return;
    visited.add(entry.id);
    const newId = createId('n');
    idMap.set(entry.id, newId);
    if (isRoot) {
      pastedRootIds.push(newId);
    }
    const toolId = entry.toolId!;
    const trimmedTitle = entry.title?.trim();
    const title = trimmedTitle || fallbackTitleByToolId?.get(toolId) || toolId;

    pastedNodes.push({
      id: newId,
      parentId: newParentId,
      kind: 'tool',
      toolId,
      title,
      params: cloneParamsRecord(entry.params),
      ...(entry.pauseAfter ? { pauseAfter: true } : {}),
      ...(entry.manualOnly ? { manualOnly: true } : {}),
      ...(entry.runOnce && !entry.manualOnly ? { runOnce: true } : {}),
      createdAt: now,
    });

    const children = childrenByParent.get(entry.id) || [];
    for (const child of children) {
      visit(child, newId, false);
    }
  };

  for (const root of roots) {
    visit(root, targetParentId, true);
  }

  return {
    nodes: [...doc.nodes, ...pastedNodes],
    pastedRootIds,
    pastedNodes,
  };
}

function isSafeStoreId(id: string): boolean {
  return Boolean(id) && !id.includes('/') && !id.includes('\\') && id !== '.' && id !== '..';
}

export class WorkflowStore {
  private getFilePath(id: string): string {
    return path.join(getWorkflowsDir(), `${id}.json`);
  }

  list(): WorkflowDocument[] {
    const dir = getWorkflowsDir();
    if (!fs.existsSync(dir)) {
      return [];
    }
    const docs: WorkflowDocument[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) {
        continue;
      }
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(dir, entry.name), 'utf-8')) as WorkflowDocument;
        if (parsed && parsed.id && Array.isArray(parsed.nodes)) {
          docs.push(parsed);
        }
      } catch {
        // ignore invalid workflow files
      }
    }
    return docs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  load(idOrPath: string): WorkflowDocument | undefined {
    const directPath = path.resolve(idOrPath);
    if (fs.existsSync(directPath) && fs.statSync(directPath).isFile()) {
      return JSON.parse(fs.readFileSync(directPath, 'utf-8')) as WorkflowDocument;
    }

    const byIdPath = this.getFilePath(idOrPath);
    if (fs.existsSync(byIdPath)) {
      return JSON.parse(fs.readFileSync(byIdPath, 'utf-8')) as WorkflowDocument;
    }

    // Fallback: match by workflow name
    const all = this.list();
    return all.find((w) => w.name === idOrPath);
  }

  save(doc: WorkflowDocument, customPath?: string): WorkflowDocument {
    const normalizedNote = normalizeWorkflowNote(doc.note);
    const { note: _ignoredNote, ...rest } = doc;
    const updated: WorkflowDocument = {
      ...rest,
      ...(normalizedNote ? { note: normalizedNote } : {}),
      updatedAt: new Date().toISOString(),
    };
    if (customPath) {
      const target = path.resolve(customPath);
      ensureDir(path.dirname(target));
      fs.writeFileSync(target, `${JSON.stringify(updated, null, 2)}\n`, 'utf-8');
      return updated;
    }
    ensureDir(getWorkflowsDir());
    fs.writeFileSync(this.getFilePath(updated.id), `${JSON.stringify(updated, null, 2)}\n`, 'utf-8');
    return updated;
  }

  create(name: string): WorkflowDocument {
    const doc = createEmptyWorkflow(name);
    return this.save(doc);
  }

  rename(id: string, newName: string): WorkflowDocument | undefined {
    if (!isSafeStoreId(id)) {
      return undefined;
    }
    const trimmed = newName.trim();
    if (!trimmed) {
      throw new Error('Workflow name is required');
    }
    const target = this.getFilePath(id);
    if (!fs.existsSync(target)) {
      return undefined;
    }
    const existing = JSON.parse(fs.readFileSync(target, 'utf-8')) as WorkflowDocument;
    const syncedNodes = existing.nodes.map((n) =>
      n.kind === 'root' ? { ...n, title: trimmed } : n
    );
    return this.save({
      ...existing,
      name: trimmed,
      nodes: syncedNodes,
    });
  }

  updateNote(id: string, note: string): WorkflowDocument | undefined {
    if (!isSafeStoreId(id)) {
      return undefined;
    }
    const target = this.getFilePath(id);
    if (!fs.existsSync(target)) {
      return undefined;
    }
    const existing = JSON.parse(fs.readFileSync(target, 'utf-8')) as WorkflowDocument;
    return this.save({
      ...existing,
      note: normalizeWorkflowNote(note),
    });
  }

  clone(source: WorkflowDocument, newName: string): WorkflowDocument {
    const name = newName.trim() || source.name;
    const now = new Date().toISOString();
    const clonedNodes = cloneNodesWithFreshIds(source.nodes, name, false, false);
    const note = normalizeWorkflowNote(source.note);
    return this.save({
      version: 1,
      id: createId('wf'),
      name,
      ...(note ? { note } : {}),
      updatedAt: now,
      ...(source.inputs?.length ? { inputs: cloneInputs(source.inputs) } : {}),
      nodes: clonedNodes,
    });
  }

  delete(id: string): boolean {
    if (!isSafeStoreId(id)) {
      return false;
    }
    const target = this.getFilePath(id);
    if (!fs.existsSync(target)) {
      return false;
    }
    fs.unlinkSync(target);
    const runDir = path.join(getRunsDir(), id);
    if (fs.existsSync(runDir)) {
      fs.rmSync(runDir, { recursive: true, force: true });
    }
    return true;
  }
}

function cloneInputs(inputs?: ToolParamField[]): ToolParamField[] {
  if (!Array.isArray(inputs)) return [];
  return inputs.map((field) => ({
    ...field,
    ...(field.options ? { options: field.options.map((o) => ({ ...o })) } : {}),
  }));
}

function cloneNodesWithFreshIds(
  nodes: WorkflowNode[],
  rootTitle: string,
  clearParams: boolean,
  clearRuntimeContext: boolean = true
): WorkflowNode[] {
  const now = new Date().toISOString();
  const idMap = new Map<string, string>();
  for (const n of nodes) {
    idMap.set(n.id, n.kind === 'root' ? 'root' : createId('n'));
  }

  return nodes.map((n) => ({
    id: idMap.get(n.id) || n.id,
    parentId: n.parentId ? idMap.get(n.parentId) || n.parentId : null,
    kind: n.kind,
    toolId: n.toolId,
    title: n.kind === 'root' ? rootTitle : n.title,
    params: n.kind === 'root' || clearParams ? {} : { ...n.params },
    ...(n.pauseAfter ? { pauseAfter: true } : {}),
    ...(n.manualOnly ? { manualOnly: true } : {}),
    ...(n.runOnce && !n.manualOnly ? { runOnce: true } : {}),
    ...(n.supervisor ? { supervisor: { ...n.supervisor } } : {}),
    ...(clearRuntimeContext || clearParams || !n.resolvedTitle
      ? {}
      : { resolvedTitle: n.resolvedTitle }),
    ...(clearRuntimeContext || clearParams || !n.resolvedContext
      ? {}
      : { resolvedContext: { ...n.resolvedContext } }),
    createdAt: now,
  }));
}

export class TemplateStore {
  private getFilePath(id: string): string {
    return path.join(getTemplatesDir(), `${id}.json`);
  }

  list(): TemplateDocument[] {
    const dir = getTemplatesDir();
    if (!fs.existsSync(dir)) {
      return [];
    }
    const docs: TemplateDocument[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) {
        continue;
      }
      try {
        const parsed = JSON.parse(
          fs.readFileSync(path.join(dir, entry.name), 'utf-8')
        ) as TemplateDocument;
        if (parsed && parsed.id && Array.isArray(parsed.nodes)) {
          docs.push(parsed);
        }
      } catch {
        // ignore invalid template files
      }
    }
    return docs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  load(idOrName: string): TemplateDocument | undefined {
    const byIdPath = this.getFilePath(idOrName);
    if (fs.existsSync(byIdPath)) {
      return JSON.parse(fs.readFileSync(byIdPath, 'utf-8')) as TemplateDocument;
    }
    return this.list().find((t) => t.name === idOrName);
  }

  saveFromWorkflow(
    workflow: WorkflowDocument,
    templateName: string,
    options: { clearParams?: boolean } = {}
  ): TemplateDocument {
    const name = templateName.trim() || workflow.name;
    const now = new Date().toISOString();
    const note = normalizeWorkflowNote(workflow.note);
    const template: TemplateDocument = {
      version: 1,
      id: createId('tpl'),
      name,
      ...(note ? { note } : {}),
      updatedAt: now,
      ...(workflow.inputs?.length ? { inputs: cloneInputs(workflow.inputs) } : {}),
      nodes: cloneNodesWithFreshIds(workflow.nodes, name, Boolean(options.clearParams)),
    };
    ensureDir(getTemplatesDir());
    fs.writeFileSync(
      this.getFilePath(template.id),
      `${JSON.stringify(template, null, 2)}\n`,
      'utf-8'
    );
    return template;
  }

  instantiate(
    templateIdOrName: string,
    workflowName: string | undefined,
    workflowStore: WorkflowStore
  ): WorkflowDocument {
    const tpl = this.load(templateIdOrName);
    if (!tpl) {
      throw new Error(`Template not found: ${templateIdOrName}`);
    }
    const name = workflowName?.trim() || tpl.name;
    const now = new Date().toISOString();
    const note = normalizeWorkflowNote(tpl.note);
    return workflowStore.save({
      version: 1,
      id: createId('wf'),
      name,
      ...(note ? { note } : {}),
      updatedAt: now,
      ...(tpl.inputs?.length ? { inputs: cloneInputs(tpl.inputs) } : {}),
      nodes: cloneNodesWithFreshIds(tpl.nodes, name, false),
    });
  }

  delete(id: string): boolean {
    if (!isSafeStoreId(id)) {
      return false;
    }
    const target = this.getFilePath(id);
    if (fs.existsSync(target)) {
      fs.unlinkSync(target);
      return true;
    }
    return false;
  }
}
