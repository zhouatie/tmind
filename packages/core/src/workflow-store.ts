import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ensureDir, getRunsDir, getTemplatesDir, getWorkflowsDir } from './paths.js';
import { hasOutputPlaceholder, parseOutputJson, renderTemplate } from './template.js';
import type {
  NodeRuntimeState,
  TemplateDocument,
  ToolManifest,
  WorkflowDocument,
  WorkflowNode,
} from './types.js';

export function createId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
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

export function resolveNodeContext(
  doc: WorkflowDocument,
  targetNodeId: string,
  toolsById: Map<string, ToolManifest>,
  includeSelf: boolean = true,
  runtimeStates?: Record<string, NodeRuntimeState> | Map<string, NodeRuntimeState>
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

  for (const node of effectiveChain) {
    if (node.kind !== 'tool' || !node.toolId) {
      continue;
    }

    if (node.resolvedContext) {
      for (const [k, v] of Object.entries(node.resolvedContext)) {
        if (typeof v === 'string' && v.trim()) {
          context[k] = v.trim();
        }
      }
    }

    const liveState = getRuntimeStateForNode(runtimeStates, node.id);
    if (liveState?.resolvedContext) {
      for (const [k, v] of Object.entries(liveState.resolvedContext)) {
        if (typeof v === 'string' && v.trim()) {
          context[k] = v.trim();
        }
      }
    }

    const manifest = toolsById.get(node.toolId);
    if (!manifest?.provides) {
      continue;
    }
    for (const [key, tpl] of Object.entries(manifest.provides)) {
      const rendered = renderTemplate(tpl, {
        params: node.params,
        context,
        parent: { output: '', outputFile: '' },
        node: { id: node.id, title: node.title },
      }).trim();
      if (rendered) {
        context[key] = rendered;
      }
    }
  }

  return context;
}

export function resolveNodeCapabilities(
  doc: WorkflowDocument,
  targetNodeId: string,
  toolsById: Map<string, ToolManifest>,
  runtimeStates?: Record<string, NodeRuntimeState> | Map<string, NodeRuntimeState>
): Set<string> {
  const context = resolveNodeContext(doc, targetNodeId, toolsById, true, runtimeStates);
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
          if (hasOutputPlaceholder(tpl)) {
            caps.add(key);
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
  fileContext?: Record<string, string>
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
      context: workingContext,
      parent: { output: '', outputFile: '' },
      node: { id: node.id, title: node.title },
      output: { raw: rawStdout, json: parsedJson, context: fileContext },
    }).trim();

    if (rendered) {
      resolved[key] = rendered;
      workingContext[key] = rendered;
    }
  }

  return resolved;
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
    const updated: WorkflowDocument = {
      ...doc,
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

  clone(source: WorkflowDocument, newName: string): WorkflowDocument {
    const name = newName.trim() || source.name;
    const now = new Date().toISOString();
    const clonedNodes = cloneNodesWithFreshIds(source.nodes, name, false, false);
    return this.save({
      version: 1,
      id: createId('wf'),
      name,
      updatedAt: now,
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
    const template: TemplateDocument = {
      version: 1,
      id: createId('tpl'),
      name,
      updatedAt: now,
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
    return workflowStore.save({
      version: 1,
      id: createId('wf'),
      name,
      updatedAt: now,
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
