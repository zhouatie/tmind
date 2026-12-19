import crypto from 'node:crypto';
import fs from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import type { Server } from 'node:http';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { createAdaptorServer } from '@hono/node-server';
import { WebSocketServer, WebSocket } from 'ws';
import {
  DEFAULT_SERVER_PORT,
  ExecutionEngine,
  RunStore,
  STANDALONE_GROUP_NAME,
  STANDALONE_NODE_ID,
  STANDALONE_WORKFLOW_ID,
  TemplateStore,
  ToolRegistry,
  ToolRunStore,
  WorkflowStore,
  buildStandaloneWorkflowDoc,
  collectSubtreeIds,
  collectSubtreesIds,
  collectTreeReferencedAssets,
  collectTreeReferencedReports,
  computeNodeTitle,
  computeRunStatus,
  computeToolRunStatus,
  countCleanableStates,
  createId,
  ensureDir,
  ensureRunSnapshot,
  extractTreeViewFile,
  getAncestorToolIds,
  getServerInfoFile,
  getUploadsDir,
  hasAncestorUsingInputs,
  hasDynamicTemplatePlaceholder,
  instantiatePastedSubtrees,
  isSupervisorToolAutoApproved,
  mutateTreeViewNode,
  normalizeIncludedNodeIds,
  normalizeSupervisorConfig,
  normalizeWorkflowNote,
  parseOutputJson,
  planWorkflowRun,
  readTreeViewFile,
  replaceTreeViewDocument,
  resolveDefaultAutoExecutionScope,
  resolveNodeAnchoredSupervisorScope,
  resolveNodeContext,
  resolveRunWorkflowDocument,
  resolveToolSupervisorInvocation,
  resolveWorkflowInputs,
  sanitizeParameterizedBlueprintNodes,
  settleRunningTreeViewNodes,
  toRunSummary,
  toToolRunSummary,
  updateTreeViewSelection,
  type ClipboardNodeInput,
  type GlobalRunItem,
  type NodeIssuesEvent,
  type NodeLogEvent,
  type NodeRuntimeState,
  type NodeStalledEvent,
  type RunStatus,
  type RunWorkflowResult,
  type SupervisorConfig,
  type SupervisorEvent,
  type SupervisorPendingToolApproval,
  type SupervisorStatus,
  type TemplateOutputScope,
  type ToolManifest,
  type ToolParamField,
  type ToolRun,
  type TreeFollowUpTarget,
  type TreeViewNode,
  type WorkflowCwdMode,
  type WorkflowDocument,
  type WorkflowNode,
  type WorkflowRun,
} from '@tmind/core';
import { listSubdirectories, pickNativeDirectory } from './system.js';
import { SupervisorManager } from './supervisor-manager.js';

export interface StartServerOptions {
  port?: number;
  host?: string;
  webDistDir?: string;
  workspaceCwd?: string;
}

export interface RunningServer {
  url: string;
  port: number;
  close: () => Promise<void>;
  engine: ExecutionEngine;
  registry: ToolRegistry;
  store: WorkflowStore;
  templates: TemplateStore;
  runs: RunStore;
  toolRuns: ToolRunStore;
  supervisors: SupervisorManager;
}

function createPortInUseError(message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = 'EADDRINUSE';
  return err;
}

function formatClientUrl(host: string, port: number): string {
  if (host === '0.0.0.0') return `http://127.0.0.1:${port}`;
  if (host === '::') return `http://[::1]:${port}`;
  if (host.includes(':') && !host.startsWith('[')) return `http://[${host}]:${port}`;
  return `http://${host}:${port}`;
}

function getLoopbackGuardHost(host: string): string | null {
  if (process.platform !== 'darwin') return null;
  if (host === '0.0.0.0') return '127.0.0.1';
  if (host === '::') return '::1';
  return null;
}

function getPreBindProbeHosts(host: string): string[] {
  if (host === '0.0.0.0' || host === '127.0.0.1') return ['127.0.0.1'];
  if (host === 'localhost') return ['127.0.0.1', '::1'];
  if (host === '::') return ['::1', '127.0.0.1'];
  if (host === '::1') return ['::1'];
  return [];
}

function probeTcpPortOpen(hostname: string, port: number, timeoutMs = 200): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = net.createConnection({ host: hostname, port });
    let settled = false;
    const finish = (open: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function listenAdaptorServer(
  fetch: (request: Request, env?: unknown) => Response | Promise<Response>,
  hostname: string,
  port: number
): Promise<{ server: Server; info: AddressInfo }> {
  const server = createAdaptorServer({ fetch, hostname }) as unknown as Server;
  return new Promise((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      reject(err);
    };
    server.once('error', onError);
    server.listen(port, hostname, () => {
      server.off('error', onError);
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        void closeHttpServer(server).finally(() => {
          reject(new Error(`Unexpected server address for ${hostname}:${port}`));
        });
        return;
      }
      resolve({ server, info: addr });
    });
  });
}

function closeHttpServer(server: Server): Promise<void> {
  return new Promise<void>((res) => {
    server.close(() => res());
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
  });
}

function collectFailedTreeLeaves(
  root: TreeViewNode | null | undefined,
  maxItems = 25
): Array<{
  id: string;
  title: string;
  path: string;
  status: string;
  error?: string;
  logSnippet?: string;
  screenshotPath?: string;
  reportPath?: string;
}> {
  if (!root) return [];
  const results: Array<{
    id: string;
    title: string;
    path: string;
    status: string;
    error?: string;
    logSnippet?: string;
    screenshotPath?: string;
    reportPath?: string;
  }> = [];
  const walk = (node: TreeViewNode, prefix: string[]) => {
    if (results.length >= maxItems) return;
    const nextPath = [...prefix, node.title];
    const children = Array.isArray(node.children) ? node.children : [];
    if (children.length === 0) {
      if (node.status === 'failed' || node.status === 'blocked') {
        results.push({
          id: node.id,
          title: node.title,
          path: nextPath.join(' / '),
          status: node.status,
          ...(node.error ? { error: node.error } : {}),
          ...(node.logSnippet ? { logSnippet: node.logSnippet.slice(-1500) } : {}),
          ...(node.screenshotPath ? { screenshotPath: node.screenshotPath } : {}),
          ...(node.reportPath ? { reportPath: node.reportPath } : {}),
        });
      }
      return;
    }
    for (const child of children) {
      walk(child, nextPath);
    }
  };
  walk(root, []);
  return results;
}

function readTailLines(text: string, tailLines: number): string {
  if (!text) return '';
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines.length <= tailLines) return text;
  return lines.slice(-tailLines).join('\n');
}

function normalizeTargetTreeNode(raw: unknown): TreeFollowUpTarget | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const nodeId = typeof obj.nodeId === 'string' ? obj.nodeId.trim() : '';
  if (!nodeId) return undefined;
  const nodeTitle = typeof obj.nodeTitle === 'string' ? obj.nodeTitle.trim() : '';
  const nodePath = typeof obj.nodePath === 'string' ? obj.nodePath.trim() : '';
  return {
    nodeId,
    ...(nodeTitle ? { nodeTitle } : {}),
    ...(nodePath ? { nodePath } : {}),
  };
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

const UPLOAD_IMAGE_EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'image/avif': 'avif',
};

const UPLOAD_IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
};

const SAFE_UPLOAD_FILENAME_RE = /^[a-zA-Z0-9_-]+\.(png|jpe?g|gif|webp|bmp|avif)$/i;
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

function shallowRecordEqual(
  a?: Record<string, string>,
  b?: Record<string, string>
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => a[k] === b[k]);
}

function sanitizeWorkflowInputs(raw: unknown): ToolParamField[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const validTypes = new Set([
    'text',
    'textarea',
    'directory',
    'file',
    'select',
    'boolean',
    'number',
  ]);
  const result: ToolParamField[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const key = typeof obj.key === 'string' ? obj.key.trim() : '';
    if (!key || !/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(key) || seen.has(key)) {
      continue;
    }
    seen.add(key);
    const label =
      typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : key;
    const type =
      typeof obj.type === 'string' && validTypes.has(obj.type)
        ? (obj.type as ToolParamField['type'])
        : 'text';
    const field: ToolParamField = {
      key,
      label,
      type,
      ...(obj.required ? { required: true } : {}),
      ...(obj.default !== undefined && obj.default !== ''
        ? { default: obj.default as string | number | boolean }
        : {}),
      ...(typeof obj.placeholder === 'string' && obj.placeholder.trim()
        ? { placeholder: obj.placeholder.trim() }
        : {}),
      ...(Array.isArray(obj.options)
        ? {
            options: obj.options
              .filter(
                (o): o is { label: string; value: string } =>
                  Boolean(o) &&
                  typeof o === 'object' &&
                  typeof (o as { value?: unknown }).value === 'string'
              )
              .map((o) => ({
                label: typeof o.label === 'string' && o.label.trim() ? o.label.trim() : o.value,
                value: o.value,
              })),
          }
        : {}),
    };
    result.push(field);
  }
  return result;
}

export async function startServer(options: StartServerOptions = {}): Promise<RunningServer> {
  const host = options.host || '127.0.0.1';
  const port = options.port ?? DEFAULT_SERVER_PORT;
  const workspaceCwd = options.workspaceCwd || process.cwd();
  const registry = new ToolRegistry(workspaceCwd);
  const store = new WorkflowStore();
  const templates = new TemplateStore();
  const runs = new RunStore();
  const toolRuns = new ToolRunStore();
  const engine = new ExecutionEngine(registry);

  const app = new Hono();
  app.use('/api/*', cors());

  const sockets = new Set<WebSocket>();
  const broadcast = (message: unknown) => {
    const raw = JSON.stringify(message);
    for (const ws of sockets) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(raw);
      }
    }
  };

  const activeRuns = new Map<string, WorkflowRun>();
  const activeToolRuns = new Map<string, ToolRun>();
  const runCacheKey = (workflowId: string, runId: string) => `${workflowId}:${runId}`;
  let boundServerUrl = formatClientUrl(host, port);

  const getOrLoadToolRun = (runId: string): ToolRun | undefined => {
    const cached = activeToolRuns.get(runId);
    if (cached) {
      const liveState = engine.getNodeState(STANDALONE_WORKFLOW_ID, STANDALONE_NODE_ID, runId);
      if (liveState) {
        cached.state = liveState;
      }
      return cached;
    }

    const loaded = toolRuns.load(runId, {
      normalizeDeadActive: !engine.getActiveRunIds(STANDALONE_WORKFLOW_ID).has(runId),
    });
    if (!loaded) return undefined;

    engine.hydrateRunStates(STANDALONE_WORKFLOW_ID, runId, {
      [STANDALONE_NODE_ID]: loaded.state,
    });
    activeToolRuns.set(runId, loaded);
    return loaded;
  };

  const persistToolRunStateUpdate = (state: NodeRuntimeState): void => {
    if (!state.runId) return;
    const toolRun = getOrLoadToolRun(state.runId);
    if (!toolRun) return;

    const prevState = toolRun.state;
    const prevStatus = toolRun.status;
    const prevName = toolRun.name;
    const prevCleanableCount = countCleanableStates({ [STANDALONE_NODE_ID]: prevState });

    const metaChanged =
      !prevState ||
      prevState.status !== state.status ||
      prevState.waitingReason !== state.waitingReason ||
      prevState.handoffInstruction !== state.handoffInstruction ||
      prevState.resolvedTitle !== state.resolvedTitle ||
      prevState.externalUrl !== state.externalUrl ||
      prevState.error !== state.error ||
      prevState.cleanupStatus !== state.cleanupStatus ||
      prevState.cleanupReason !== state.cleanupReason ||
      prevState.cleanupResourceLabel !== state.cleanupResourceLabel ||
      prevState.cleanedAt !== state.cleanedAt ||
      !shallowRecordEqual(prevState.resolvedContext, state.resolvedContext);

    toolRun.state = state;
    if (state.resolvedTitle?.trim()) {
      toolRun.name = state.resolvedTitle.trim();
    }

    const nextStatus = computeToolRunStatus(state);
    const nextCleanableCount = countCleanableStates({ [STANDALONE_NODE_ID]: state });
    toolRun.status = nextStatus;
    if (nextStatus === 'success' || nextStatus === 'failed' || nextStatus === 'stopped') {
      toolRun.endedAt = state.endedAt || new Date().toISOString();
    } else {
      toolRun.endedAt = undefined;
    }

    if (metaChanged || nextStatus !== prevStatus || toolRun.name !== prevName) {
      const saved = toolRuns.save(toolRun);
      toolRun.updatedAt = saved.updatedAt;
      if (
        nextStatus !== prevStatus ||
        nextCleanableCount !== prevCleanableCount ||
        toolRun.name !== prevName
      ) {
        broadcast({
          type: 'tool-run:updated',
          payload: { toolRun: toToolRunSummary(toolRun) },
        });
      }
    }
  };

  const getOrLoadRun = (workflowId: string, runId: string): WorkflowRun | undefined => {
    const key = runCacheKey(workflowId, runId);
    const cached = activeRuns.get(key);
    if (cached) {
      const liveStates = engine.getWorkflowStates(workflowId, runId);
      if (Object.keys(liveStates).length > 0) {
        cached.states = { ...cached.states, ...liveStates };
      }
      return cached;
    }

    const doc = store.load(workflowId);
    const loaded = runs.load(workflowId, runId, {
      normalizeDeadActive: !engine.getActiveRunIds(workflowId).has(runId),
      doc,
    });
    if (!loaded) return undefined;

    engine.hydrateRunStates(workflowId, runId, loaded.states);
    activeRuns.set(key, loaded);
    return loaded;
  };

  const getRunDoc = (
    run: WorkflowRun,
    blueprintDoc?: WorkflowDocument
  ): WorkflowDocument | undefined => {
    return resolveRunWorkflowDocument(run, blueprintDoc ?? store.load(run.workflowId));
  };

  const getEditableRun = (
    workflowId: string,
    runId: string
  ): { run: WorkflowRun; runDoc: WorkflowDocument } | { error: string; status: 404 } => {
    const run = getOrLoadRun(workflowId, runId);
    if (!run) {
      return { error: `Run not found: ${runId}`, status: 404 };
    }
    if (!run.snapshot) {
      const blueprint = store.load(workflowId);
      if (!blueprint) {
        return { error: `Workflow not found: ${workflowId}`, status: 404 };
      }
      ensureRunSnapshot(run, blueprint);
    }
    const runDoc = getRunDoc(run);
    if (!runDoc) {
      return { error: `Workflow not found: ${workflowId}`, status: 404 };
    }
    return { run, runDoc };
  };

  const persistRunStateUpdate = (state: NodeRuntimeState): void => {
    if (!state.runId) return;
    const run = getOrLoadRun(state.workflowId, state.runId);
    if (!run) return;

    const prevState = run.states[state.nodeId];
    const prevRunStatus = run.status;
    const prevCleanableCount = countCleanableStates(run.states);

    const metaChanged =
      !prevState ||
      prevState.status !== state.status ||
      prevState.waitingReason !== state.waitingReason ||
      prevState.handoffInstruction !== state.handoffInstruction ||
      prevState.resolvedTitle !== state.resolvedTitle ||
      prevState.externalUrl !== state.externalUrl ||
      prevState.error !== state.error ||
      prevState.cleanupStatus !== state.cleanupStatus ||
      prevState.cleanupReason !== state.cleanupReason ||
      prevState.cleanupResourceLabel !== state.cleanupResourceLabel ||
      prevState.cleanedAt !== state.cleanedAt ||
      !shallowRecordEqual(prevState.resolvedContext, state.resolvedContext);

    run.states = {
      ...run.states,
      [state.nodeId]: state,
    };

    const doc = getRunDoc(run);
    const nextRunStatus = computeRunStatus(doc, run.states, run.includedNodeIds);
    const nextCleanableCount = countCleanableStates(run.states);
    run.status = nextRunStatus;
    if (nextRunStatus === 'success' || nextRunStatus === 'failed' || nextRunStatus === 'stopped') {
      run.endedAt = state.endedAt || new Date().toISOString();
    } else {
      run.endedAt = undefined;
    }

    if (metaChanged || nextRunStatus !== prevRunStatus) {
      const saved = runs.save(run);
      run.updatedAt = saved.updatedAt;
      if (nextRunStatus !== prevRunStatus || nextCleanableCount !== prevCleanableCount) {
        broadcast({
          type: 'run:updated',
          payload: { workflowId: run.workflowId, run: toRunSummary(run) },
        });
      }
    }
  };

  const persistNodeRuntimeContext = async (state: NodeRuntimeState): Promise<void> => {
    const doc = store.load(state.workflowId);
    if (!doc) return;
    const target = doc.nodes.find((n) => n.id === state.nodeId);
    if (!target || target.kind !== 'tool' || !target.toolId) return;

    const allTools = await registry.listTools();
    const toolsById = new Map(allTools.map((t) => [t.manifest.id, t.manifest]));
    const manifest = toolsById.get(target.toolId);

    // Clear persisted cleanup ownership keys once a blueprint node has been cleaned
    if (state.cleanupStatus === 'cleaned' && manifest?.cleanup?.requiresContext?.length) {
      if (target.resolvedContext) {
        const nextCtx = { ...target.resolvedContext };
        let removedAny = false;
        for (const key of manifest.cleanup.requiresContext) {
          if (key in nextCtx) {
            delete nextCtx[key];
            removedAny = true;
          }
        }
        if (removedAny) {
          const updatedNodes = doc.nodes.map((n) =>
            n.id === target.id
              ? {
                  ...n,
                  resolvedContext: Object.keys(nextCtx).length > 0 ? nextCtx : undefined,
                }
              : n
          );
          const saved = store.save({ ...doc, nodes: updatedNodes });
          broadcast({ type: 'workflow:updated', payload: { workflowId: saved.id } });
        }
      }
      return;
    }

    const allowForCleanup =
      state.cleanupStatus === 'pending' || state.cleanupStatus === 'needs_force';

    if (
      state.status !== 'success' &&
      state.status !== 'ready' &&
      state.status !== 'waiting' &&
      !allowForCleanup
    ) {
      return;
    }
    const resolved = state.resolvedContext;
    if (!resolved || Object.keys(resolved).length === 0) {
      return;
    }

    const inParameterizedBranch = hasAncestorUsingInputs(doc, target.id);
    const hasCleanableResource = Boolean(
      manifest?.cleanup?.requiresContext?.length &&
        manifest.cleanup.requiresContext.every((key) => {
          const val = resolved[key];
          return typeof val === 'string' && val.trim().length > 0;
        })
    );
    if (inParameterizedBranch && !hasCleanableResource) {
      return;
    }

    const contextChanged = !shallowRecordEqual(target.resolvedContext, resolved);
    let nextResolvedTitle = target.resolvedTitle;

    if (
      !inParameterizedBranch &&
      manifest?.titleTemplate &&
      hasDynamicTemplatePlaceholder(manifest.titleTemplate)
    ) {
      const parentContext = target.parentId
        ? resolveNodeContext(doc, target.parentId, toolsById, true, engine.getWorkflowStates(doc.id))
        : {};
      let outputScope: TemplateOutputScope | undefined;
      if (state.outputFile && fs.existsSync(state.outputFile)) {
        try {
          const rawStdout = fs.readFileSync(state.outputFile, 'utf-8');
          outputScope = { raw: rawStdout, json: parseOutputJson(rawStdout) };
        } catch {
          // ignore output file read error
        }
      }
      const computed = computeNodeTitle(
        manifest,
        target.params,
        { ...parentContext, ...resolved },
        undefined,
        outputScope
      );
      if (computed) {
        nextResolvedTitle = computed !== target.title ? computed : undefined;
      }
    }

    const titleChanged = nextResolvedTitle !== target.resolvedTitle;
    if (!contextChanged && !titleChanged) {
      return;
    }

    const updatedNodes = doc.nodes.map((n) =>
      n.id === target.id
        ? { ...n, resolvedTitle: nextResolvedTitle, resolvedContext: { ...resolved } }
        : n
    );
    const saved = store.save({ ...doc, nodes: updatedNodes });
    broadcast({ type: 'workflow:updated', payload: { workflowId: saved.id } });
  };

  const treeWatchers = new Map<
    string,
    { watcher: fs.FSWatcher; timer: ReturnType<typeof setTimeout> | null }
  >();

  const broadcastTreeUpdate = (filePath: string) => {
    const resolvedPath = path.resolve(filePath);
    const { exists, tree, stats } = readTreeViewFile(resolvedPath);
    if (!exists || !tree) return;
    broadcast({
      type: 'tree:updated',
      payload: {
        filePath: resolvedPath,
        tree,
        stats,
      },
    });
  };

  const ensureTreeFileWatched = (filePath?: string) => {
    if (!filePath || !filePath.trim()) return;
    const resolvedPath = path.resolve(filePath.trim());
    if (treeWatchers.has(resolvedPath)) return;
    const dir = path.dirname(resolvedPath);
    const base = path.basename(resolvedPath);
    if (!fs.existsSync(dir)) return;
    try {
      const watcher = fs.watch(dir, (_eventType, filename) => {
        if (filename && String(filename) !== base) return;
        const entry = treeWatchers.get(resolvedPath);
        if (!entry) return;
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          entry.timer = null;
          broadcastTreeUpdate(resolvedPath);
        }, 120);
      });
      watcher.on('error', () => {
        const entry = treeWatchers.get(resolvedPath);
        if (entry?.timer) clearTimeout(entry.timer);
        treeWatchers.delete(resolvedPath);
        try {
          watcher.close();
        } catch {
          // Ignore watcher close errors
        }
      });
      treeWatchers.set(resolvedPath, { watcher, timer: null });
    } catch {
      // Ignore watch setup errors on unsupported filesystems
    }
  };

  const closeAllTreeWatchers = () => {
    for (const entry of treeWatchers.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      try {
        entry.watcher.close();
      } catch {
        // Ignore close errors
      }
    }
    treeWatchers.clear();
  };

  interface ResolvedTreeViewMeta {
    filePath: string;
    manifest?: ToolManifest;
    node?: WorkflowNode;
    params: Record<string, unknown>;
    context: Record<string, string>;
    inputs: Record<string, unknown>;
    cwd: string;
  }

  const resolveNodeTreeViewMeta = async (
    workflowId: string,
    nodeId: string,
    runId?: string
  ): Promise<ResolvedTreeViewMeta | undefined> => {
    if (workflowId === STANDALONE_WORKFLOW_ID && runId) {
      engine.refreshActiveNodeContext(STANDALONE_WORKFLOW_ID, STANDALONE_NODE_ID, runId);
      const tr = getOrLoadToolRun(runId);
      const live = engine.getNodeState(STANDALONE_WORKFLOW_ID, STANDALONE_NODE_ID, runId);
      const file =
        live?.treeViewFile ||
        tr?.state?.treeViewFile ||
        live?.resolvedContext?.treeViewFile ||
        tr?.state?.resolvedContext?.treeViewFile;
      if (!file) return undefined;
      const resolvedFile = path.resolve(file);
      const allTools = await registry.listTools({ checkAvailability: false });
      const manifest = tr?.toolId
        ? allTools.find((t) => t.manifest.id === tr.toolId)?.manifest
        : undefined;
      const mergedCtx: Record<string, string> = {
        ...(tr?.cwd ? { cwd: tr.cwd } : {}),
        ...(tr?.state?.resolvedContext || {}),
        ...(live?.resolvedContext || {}),
        treeViewFile: resolvedFile,
      };
      return {
        filePath: resolvedFile,
        manifest,
        params: tr?.params || {},
        context: mergedCtx,
        inputs: {},
        cwd: mergedCtx.cwd || tr?.cwd || workspaceCwd,
      };
    }

    const blueprintDoc = store.load(workflowId);
    const run = runId ? getOrLoadRun(workflowId, runId) : undefined;
    const doc = runId ? resolveRunWorkflowDocument(run, blueprintDoc) : blueprintDoc;
    if (!doc) return undefined;
    const targetNode = doc.nodes.find((n) => n.id === nodeId);
    if (!targetNode || targetNode.kind !== 'tool' || !targetNode.toolId) return undefined;

    engine.refreshActiveNodeContext(workflowId, nodeId, runId);
    const allTools = await registry.listTools({ checkAvailability: false });
    const toolsById = new Map(allTools.map((t) => [t.manifest.id, t.manifest]));
    const manifest = toolsById.get(targetNode.toolId);
    let states: Record<string, NodeRuntimeState> = {};
    let runInputs: Record<string, unknown> = resolveWorkflowInputs(doc);
    let mergedParams: Record<string, unknown> = { ...(targetNode.params || {}) };
    if (runId) {
      states = { ...(run?.states || {}), ...engine.getWorkflowStates(workflowId, runId) };
      if (run?.inputs) {
        runInputs = resolveWorkflowInputs(doc, run.inputs);
      }
      if (run?.paramOverridesByNode?.[nodeId]) {
        mergedParams = { ...mergedParams, ...run.paramOverridesByNode[nodeId] };
      }
    } else {
      states = await engine.getBlueprintStatesWithCleanup(doc);
    }

    const nodeState = states[nodeId];
    const runBaseContext = run?.baseContext;
    const parentCtx = targetNode.parentId
      ? resolveNodeContext(doc, targetNode.parentId, toolsById, true, states, runInputs, runBaseContext)
      : runBaseContext
        ? { ...runBaseContext }
        : {};
    const resolvedCtx = resolveNodeContext(
      doc,
      nodeId,
      toolsById,
      true,
      states,
      runInputs,
      runBaseContext
    );

    let file: string | undefined;
    if (nodeState?.treeViewFile) {
      file = path.resolve(nodeState.treeViewFile);
    } else if (manifest) {
      const extracted = extractTreeViewFile(
        manifest,
        targetNode,
        mergedParams,
        parentCtx,
        '',
        undefined,
        runInputs,
        nodeState?.resolvedContext || targetNode.resolvedContext
      );
      if (extracted) {
        file = path.resolve(extracted);
      }
    }
    if (!file && resolvedCtx.treeViewFile) {
      file = path.resolve(resolvedCtx.treeViewFile);
    }
    if (!file) return undefined;

    const mergedContext: Record<string, string> = {
      ...parentCtx,
      ...resolvedCtx,
      ...(targetNode.resolvedContext || {}),
      ...(nodeState?.resolvedContext || {}),
      treeViewFile: file,
    };

    return {
      filePath: file,
      manifest,
      node: targetNode,
      params: mergedParams,
      context: mergedContext,
      inputs: runInputs,
      cwd: mergedContext.cwd || workspaceCwd,
    };
  };

  const resolveNodeTreeViewFile = async (
    workflowId: string,
    nodeId: string,
    runId?: string
  ): Promise<string | undefined> => {
    const meta = await resolveNodeTreeViewMeta(workflowId, nodeId, runId);
    return meta?.filePath;
  };

  const deriveSupervisorScopeLabel = (
    doc: WorkflowDocument,
    scopeNodeIds?: readonly string[],
    targetNodeIds?: readonly string[],
    explicitLabel?: string
  ): string => {
    if (explicitLabel && explicitLabel.trim()) {
      return explicitLabel.trim();
    }
    const cleanScope = (scopeNodeIds || []).filter((id) =>
      doc.nodes.some((n) => n.id === id && n.kind === 'tool')
    );
    if (cleanScope.length === 0) {
      return '全流程';
    }
    const byId = new Map(doc.nodes.map((n) => [n.id, n]));
    const cleanTargets = (targetNodeIds || []).filter((id) => {
      const n = byId.get(id);
      return Boolean(n && n.kind === 'tool');
    });
    if (cleanTargets.length === 0) {
      const autoIds = resolveDefaultAutoExecutionScope(doc, 'root');
      if (
        autoIds.length > 1 &&
        autoIds.length === cleanScope.length &&
        autoIds.every((id) => cleanScope.includes(id))
      ) {
        return '全流程';
      }
    }
    const truncate = (s: string) => (s.length > 26 ? `${s.slice(0, 25)}…` : s);
    if (cleanTargets.length === 1) {
      const node = byId.get(cleanTargets[0]);
      return truncate((node?.title || cleanTargets[0]).trim());
    }
    if (cleanTargets.length > 1) {
      const first = byId.get(cleanTargets[0]);
      return truncate(`${(first?.title || cleanTargets[0]).trim()} 等 ${cleanTargets.length} 项`);
    }
    if (cleanScope.length === 1) {
      const node = byId.get(cleanScope[0]);
      return truncate((node?.title || cleanScope[0]).trim());
    }
    const scopeSet = new Set(cleanScope);
    const leaves = cleanScope.filter(
      (id) => !doc.nodes.some((n) => n.parentId === id && n.kind === 'tool' && scopeSet.has(n.id))
    );
    if (leaves.length === 1) {
      const leaf = byId.get(leaves[0]);
      return truncate((leaf?.title || leaves[0]).trim());
    }
    const headId = leaves[0] || cleanScope[0];
    const head = byId.get(headId);
    return truncate(`${(head?.title || headId).trim()} 等 ${cleanScope.length} 节点`);
  };

  const supervisors = new SupervisorManager({
    engine,
    registry,
    getServerUrl: () => boundServerUrl,
    getRun: (workflowId, runId) => getOrLoadRun(workflowId, runId),
    getWorkflowDoc: (workflowId, runId) => {
      const run = getOrLoadRun(workflowId, runId);
      return run ? getRunDoc(run) : store.load(workflowId);
    },
    saveRun: (run) => {
      const saved = runs.save(run);
      run.updatedAt = saved.updatedAt;
      broadcast({
        type: 'run:updated',
        payload: { workflowId: run.workflowId, run: toRunSummary(run) },
      });
    },
    broadcast,
  });

  const resolveExecutionAnchor = (
    doc: WorkflowDocument,
    options: {
      fromNodeId?: string;
      targetNodeIds?: readonly string[];
      includedNodeIds?: readonly string[];
    }
  ): string | undefined => {
    if (options.targetNodeIds && options.targetNodeIds.length === 1) {
      const n = doc.nodes.find((node) => node.id === options.targetNodeIds![0]);
      if (n) return n.id;
    }
    if (options.fromNodeId) {
      const n = doc.nodes.find((node) => node.id === options.fromNodeId);
      if (n) return n.id;
    }
    if (!options.includedNodeIds || options.includedNodeIds.length === 0) {
      return 'root';
    }
    const autoIds = resolveDefaultAutoExecutionScope(doc, 'root');
    if (
      autoIds.length > 0 &&
      autoIds.length === options.includedNodeIds.length &&
      autoIds.every((id) => options.includedNodeIds!.includes(id))
    ) {
      return 'root';
    }
    return undefined;
  };

  const spawnPresetNodeSupervisors = async (
    doc: WorkflowDocument,
    run: WorkflowRun,
    options: {
      execScope: readonly string[];
      includedNodeIds?: readonly string[];
      reuseCompletedNodeIds?: readonly string[];
      includeRoot?: boolean;
      skipAnchorIds?: ReadonlySet<string>;
    }
  ) => {
    const byId = new Map(doc.nodes.map((n) => [n.id, n]));
    const reuseSet = new Set(options.reuseCompletedNodeIds || []);
    const activeExecNodeIds = options.execScope.filter((id) => !reuseSet.has(id));
    const anchorCandidates = new Map<string, WorkflowNode>();

    for (const execNodeId of activeExecNodeIds) {
      const seen = new Set<string>();
      const pathFromExec: string[] = [];
      let cursor = byId.get(execNodeId);
      while (cursor && !seen.has(cursor.id)) {
        seen.add(cursor.id);
        if (cursor.kind === 'tool') {
          pathFromExec.push(cursor.id);
        }
        if (options.skipAnchorIds?.has(cursor.id)) {
          break;
        }
        if (supervisors.hasActiveAnchor(run.workflowId, run.id, cursor.id)) {
          supervisors.ensureActiveAnchorScopeIncludes(
            run.workflowId,
            run.id,
            cursor.id,
            pathFromExec
          );
          break;
        }
        if (cursor.supervisor?.enabled) {
          if (cursor.kind === 'root' && options.includeRoot === false) {
            break;
          }
          const latest = supervisors.getLatestSessionByAnchor(run.workflowId, run.id, cursor.id);
          if (latest?.status === 'paused') {
            break;
          }
          if (!anchorCandidates.has(cursor.id)) {
            anchorCandidates.set(cursor.id, cursor);
          }
          break;
        }
        cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
      }
    }

    const spawned = [];
    for (const node of doc.nodes) {
      if (!anchorCandidates.has(node.id) || !node.supervisor?.enabled) continue;
      if (supervisors.hasActiveAnchor(run.workflowId, run.id, node.id)) continue;
      const anchored = resolveNodeAnchoredSupervisorScope(doc, node.id, {
        ...(options.includedNodeIds ? { includedNodeIds: options.includedNodeIds } : {}),
      });
      if (anchored.scopeNodeIds.length === 0) continue;
      const label =
        node.kind === 'root'
          ? deriveSupervisorScopeLabel(doc, anchored.scopeNodeIds, undefined, node.supervisor.label)
          : deriveSupervisorScopeLabel(doc, anchored.scopeNodeIds, [node.id], node.supervisor.label);
      const st = await supervisors.start(run.workflowId, run.id, node.supervisor, {
        fresh: true,
        anchorNodeId: anchored.anchorNodeId,
        scopeNodeIds: anchored.scopeNodeIds,
        contextNodeIds: anchored.contextNodeIds,
        label,
      });
      spawned.push(st);
    }
    return spawned;
  };

  const makeRunDocResolver = (workflowId: string, runId: string) => () => {
    const latestRun = getOrLoadRun(workflowId, runId);
    return latestRun ? getRunDoc(latestRun) : undefined;
  };

  const makeRunIncludedResolver = (
    workflowId: string,
    runId: string,
    options: {
      explicitIncluded?: string[];
      callerSupervisorId?: string;
    } = {}
  ): (() => string[] | undefined) | undefined => {
    if (options.callerSupervisorId) {
      const supId = options.callerSupervisorId;
      const base = options.explicitIncluded;
      return () => {
        const session = supervisors.getSession(workflowId, runId, supId);
        const supScope = session?.scopeNodeIds;
        if (!supScope || supScope.length === 0) {
          return base;
        }
        const supCtx = session?.contextNodeIds || [];
        return Array.from(new Set([...(base || []), ...supCtx, ...supScope]));
      };
    }
    if (options.explicitIncluded !== undefined) {
      return undefined;
    }
    return () => {
      const latestRun = getOrLoadRun(workflowId, runId);
      return latestRun?.includedNodeIds;
    };
  };

  const collectAutoAddedNodes = (
    doc: WorkflowDocument,
    parentId: string,
    addedNodes: readonly WorkflowNode[]
  ): WorkflowNode[] => {
    const byId = new Map(doc.nodes.map((n) => [n.id, n]));
    return addedNodes.filter((node) => {
      if (node.kind !== 'tool' || node.manualOnly) return false;
      const seen = new Set<string>();
      let cursor: WorkflowNode | undefined = node;
      while (cursor && cursor.id !== parentId && !seen.has(cursor.id)) {
        seen.add(cursor.id);
        if (cursor.manualOnly) return false;
        cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
      }
      return true;
    });
  };

  const syncAddedNodesIntoRunIncluded = (
    run: WorkflowRun,
    parentId: string,
    autoNodes: readonly WorkflowNode[]
  ): boolean => {
    if (!autoNodes.length || !run.includedNodeIds || run.includedNodeIds.length === 0) {
      return false;
    }
    if (parentId !== 'root' && !run.includedNodeIds.includes(parentId)) {
      return false;
    }
    const existing = new Set(run.includedNodeIds);
    let changed = false;
    for (const node of autoNodes) {
      if (!existing.has(node.id)) {
        existing.add(node.id);
        changed = true;
      }
    }
    if (changed) {
      run.includedNodeIds = Array.from(existing);
    }
    return changed;
  };

  const syncAddedNodesWithActiveSupervisors = (
    run: WorkflowRun,
    updatedDoc: WorkflowDocument,
    parentId: string,
    autoNodes: readonly WorkflowNode[],
    options: { autoRun?: boolean } = {}
  ): void => {
    if (!autoNodes.length) return;
    const autoIds = autoNodes.map((n) => n.id);
    const coveredSupervisorIds = supervisors.expandActiveScopesForNewNodes(
      run.workflowId,
      run.id,
      updatedDoc,
      parentId,
      autoIds
    );
    if (coveredSupervisorIds.length === 0 || options.autoRun || parentId === 'root') {
      return;
    }
    const parentState =
      engine.getNodeState(run.workflowId, parentId, run.id) || run.states[parentId];
    const parentAlreadyDone =
      parentState?.status === 'success' || parentState?.status === 'ready';
    if (!parentAlreadyDone) {
      return;
    }
    const directNewNodes = autoNodes.filter((n) => n.parentId === parentId);
    const entryNodes = directNewNodes.length > 0 ? directNewNodes : autoNodes;
    const parentNode = updatedDoc.nodes.find((n) => n.id === parentId);
    const parentTitle = parentState?.resolvedTitle || parentNode?.title || parentId;
    const newTitles = entryNodes.map((n) => `「${n.title}」`).join('、');
    const firstNode = entryNodes[0];
    for (const supervisorId of coveredSupervisorIds) {
      supervisors.enqueueTrigger(
        run.workflowId,
        run.id,
        {
          kind: 'node:added',
          nodeId: firstNode.id,
          nodeTitle: firstNode.title,
          summary: `在已完成节点「${parentTitle}」后新增了待执行节点 ${newTitles}`,
          detail: {
            parentId,
            parentTitle,
            addedNodeIds: autoIds,
            entryNodeIds: entryNodes.map((n) => n.id),
          },
        },
        { supervisorId }
      );
    }
  };

  const lastSupervisorObservedNodeStatus = new Map<string, string>();
  const startingHandoffSupervisors = new Set<string>();
  const clearSupervisorObservedStatuses = (workflowId: string, runId: string) => {
    const prefix = `${workflowId}:${runId}:`;
    for (const k of lastSupervisorObservedNodeStatus.keys()) {
      if (k.startsWith(prefix)) {
        lastSupervisorObservedNodeStatus.delete(k);
      }
    }
    for (const k of startingHandoffSupervisors.keys()) {
      if (k.startsWith(prefix)) {
        startingHandoffSupervisors.delete(k);
      }
    }
  };

  engine.on('node:state', (state: NodeRuntimeState) => {
    broadcast({ type: 'node:state', payload: state });
    if (state.treeViewFile) {
      ensureTreeFileWatched(state.treeViewFile);
    }
    if (state.workflowId === STANDALONE_WORKFLOW_ID && state.runId) {
      persistToolRunStateUpdate(state);
    } else if (state.runId) {
      persistRunStateUpdate(state);

      const trackKey = `${state.workflowId}:${state.runId}:${state.nodeId}`;
      const statusToken =
        state.status === 'waiting' && state.waitingReason
          ? `waiting:${state.waitingReason}`
          : state.status;
      const prevStatus = lastSupervisorObservedNodeStatus.get(trackKey);
      lastSupervisorObservedNodeStatus.set(trackKey, statusToken);

      if (prevStatus !== statusToken) {
        const run = getOrLoadRun(state.workflowId, state.runId);
        const doc = run ? getRunDoc(run) : store.load(state.workflowId);
        const node = doc?.nodes.find((n) => n.id === state.nodeId);
        const nodeTitle = state.resolvedTitle || node?.title || state.nodeId;

        if (state.status === 'waiting' && state.waitingReason === 'supervisor') {
          const handoffTrigger = {
            id: createId('trg'),
            timestamp: new Date().toISOString(),
            kind: 'node:handoff' as const,
            nodeId: state.nodeId,
            nodeTitle,
            summary: `节点「${nodeTitle}」已移交监工按指令执行`,
            detail: {
              waitingReason: 'supervisor',
              ...(state.handoffInstruction ? { instruction: state.handoffInstruction } : {}),
              ...(state.cwd ? { cwd: state.cwd } : {}),
              ...(state.resolvedContext && Object.keys(state.resolvedContext).length > 0
                ? { resolvedContext: state.resolvedContext }
                : {}),
            },
          };

          if (supervisors.hasActiveOwnerForNode(state.workflowId, state.runId, state.nodeId)) {
            supervisors.enqueueTrigger(state.workflowId, state.runId, handoffTrigger);
          } else if (node?.toolId && !startingHandoffSupervisors.has(trackKey)) {
            const workflowId = state.workflowId;
            const runId = state.runId;
            const nodeId = state.nodeId;
            const toolId = node.toolId;
            startingHandoffSupervisors.add(trackKey);
            void (async () => {
              try {
                const tool = await registry.getTool(toolId);
                if (tool?.manifest.supervisorHandoff?.autoStart === false) {
                  return;
                }
                const latestState = engine.getNodeState(workflowId, nodeId, runId);
                if (
                  latestState &&
                  (latestState.status !== 'waiting' || latestState.waitingReason !== 'supervisor')
                ) {
                  return;
                }
                if (supervisors.hasActiveOwnerForNode(workflowId, runId, nodeId)) {
                  supervisors.enqueueTrigger(workflowId, runId, handoffTrigger);
                  return;
                }
                const latestRun = getOrLoadRun(workflowId, runId);
                const latestDoc = latestRun ? getRunDoc(latestRun) : doc;
                const contextNodeIds = latestDoc ? getAncestorToolIds(latestDoc, nodeId) : [];
                await supervisors.start(
                  workflowId,
                  runId,
                  {
                    enabled: true,
                    mode: 'managed',
                    allowShell: true,
                    allowToolInvocation: true,
                    goal: '按当前移交节点的指令完成所有操作，完成后调用 continue_node 推进节点并结束',
                  },
                  {
                    fresh: true,
                    anchorNodeId: nodeId,
                    handoffNodeId: nodeId,
                    scopeNodeIds: [nodeId],
                    contextNodeIds,
                    label: nodeTitle,
                    initialTrigger: handoffTrigger,
                  }
                );
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                engine.appendNodeLog(
                  workflowId,
                  nodeId,
                  `\n[supervisor] 自动拉起监工失败：${msg}\n`,
                  { runId }
                );
              } finally {
                startingHandoffSupervisors.delete(trackKey);
              }
            })();
          }
        } else if (supervisors.isRunning(state.workflowId, state.runId)) {
          if (state.status === 'failed') {
            supervisors.enqueueTrigger(state.workflowId, state.runId, {
              kind: 'node:failed',
              nodeId: state.nodeId,
              nodeTitle,
              summary: `节点「${nodeTitle}」执行失败 (exit=${state.exitCode ?? 1})${state.error ? `：${state.error}` : ''}`,
              detail: { exitCode: state.exitCode, error: state.error },
            });
          } else if (state.status === 'waiting' && state.waitingReason !== 'issues') {
            supervisors.enqueueTrigger(state.workflowId, state.runId, {
              kind: 'node:waiting',
              nodeId: state.nodeId,
              nodeTitle,
              summary: `节点「${nodeTitle}」进入等待态 (${state.waitingReason || 'waiting'})`,
              detail: { waitingReason: state.waitingReason },
            });
          }
        }
      }
    } else {
      void persistNodeRuntimeContext(state).catch(() => {});
    }
  });

  engine.on('node:stalled', (ev: NodeStalledEvent) => {
    broadcast({ type: 'node:stalled', payload: ev });
    if (ev.runId && supervisors.isRunning(ev.workflowId, ev.runId)) {
      const run = getOrLoadRun(ev.workflowId, ev.runId);
      const doc = run ? getRunDoc(run) : store.load(ev.workflowId);
      const node = doc?.nodes.find((n) => n.id === ev.nodeId);
      const nodeTitle = ev.state.resolvedTitle || node?.title || ev.nodeId;
      supervisors.enqueueTrigger(ev.workflowId, ev.runId, {
        kind: 'node:stalled',
        nodeId: ev.nodeId,
        nodeTitle,
        summary:
          ev.reason === 'max_duration'
            ? `节点「${nodeTitle}」超过最大运行时长 (${Math.round(ev.elapsedMs / 1000)}s)`
            : `节点「${nodeTitle}」已静默无输出 ${Math.round(ev.idleMs / 1000)}s，疑似卡住`,
        detail: { reason: ev.reason, idleMs: ev.idleMs, elapsedMs: ev.elapsedMs },
      });
    }
  });

  engine.on('node:issues', (ev: NodeIssuesEvent) => {
    broadcast({ type: 'node:issues', payload: ev });
    if (ev.runId && supervisors.isRunning(ev.workflowId, ev.runId)) {
      const run = getOrLoadRun(ev.workflowId, ev.runId);
      const doc = run ? getRunDoc(run) : store.load(ev.workflowId);
      const node = doc?.nodes.find((n) => n.id === ev.nodeId);
      const nodeTitle = ev.state.resolvedTitle || node?.title || ev.nodeId;
      supervisors.enqueueTrigger(ev.workflowId, ev.runId, {
        kind: 'node:issues',
        nodeId: ev.nodeId,
        nodeTitle,
        summary: `节点「${nodeTitle}」执行完成但存在异常用例（失败 ${ev.stats.failed} / 阻塞 ${ev.stats.blocked}）`,
        detail: { issueType: ev.issueType, stats: ev.stats },
      });
    }
  });

  engine.on('node:log', (log: NodeLogEvent) => {
    broadcast({ type: 'node:log', payload: log });
  });

  engine.on('tree:updated', (payload: unknown) => {
    broadcast({ type: 'tree:updated', payload });
  });

  engine.on('workflow:done', (result: RunWorkflowResult) => {
    if (!result.runId) return;
    const run = getOrLoadRun(result.workflowId, result.runId);
    if (!run) return;
    run.states = { ...run.states, ...result.states };
    const runDoc = getRunDoc(run);
    const computedStatus = runDoc
      ? computeRunStatus(runDoc, run.states, run.includedNodeIds)
      : result.status;
    run.status = computedStatus;
    if (
      computedStatus === 'success' ||
      computedStatus === 'failed' ||
      computedStatus === 'stopped'
    ) {
      run.endedAt = new Date().toISOString();
    } else {
      run.endedAt = undefined;
    }
    const saved = runs.save(run);
    run.updatedAt = saved.updatedAt;
    broadcast({
      type: 'run:updated',
      payload: { workflowId: run.workflowId, run: toRunSummary(run) },
    });
    if (supervisors.isRunning(run.workflowId, run.id)) {
      const matchNodeIds =
        result.executedNodeIds && result.executedNodeIds.length > 0
          ? result.executedNodeIds
          : result.scopeNodeIds;
      supervisors.enqueueTrigger(
        run.workflowId,
        run.id,
        {
          kind: 'run:settled',
          summary: `流水线阶段性结束 (status=${result.status}, ok=${result.ok}, paused=${Boolean(result.paused)})`,
          detail: {
            status: result.status,
            ok: result.ok,
            paused: Boolean(result.paused),
            ...(result.scopeNodeIds ? { scopeNodeIds: result.scopeNodeIds } : {}),
            ...(result.executedNodeIds ? { executedNodeIds: result.executedNodeIds } : {}),
          },
        },
        matchNodeIds && matchNodeIds.length > 0 ? { matchNodeIds } : {}
      );
    }
  });

  // Health
  app.get('/api/health', (c) =>
    c.json({
      ok: true,
      service: 'tmind',
      pid: process.pid,
    })
  );

  // Tools API
  app.get('/api/tools', async (c) => {
    const check = c.req.query('check') === '1' || c.req.query('check') === 'true';
    const tools = await registry.listTools({ checkAvailability: check });
    return c.json({ tools, workspaceCwd });
  });

  app.post('/api/tools/install', async (c) => {
    try {
      const body = (await c.req.json()) as { path?: string; manifest?: unknown };
      let installed;
      if (body.path) {
        installed = await registry.installFromPath(body.path);
      } else if (body.manifest) {
        installed = [registry.installManifest(body.manifest)];
      } else {
        return c.json({ error: 'Provide either "path" or "manifest"' }, 400);
      }
      broadcast({ type: 'tools:updated' });
      return c.json({ installed });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        400
      );
    }
  });

  app.post('/api/tools/:id/install-cli', async (c) => {
    const id = c.req.param('id');
    const tool = await registry.getTool(id);
    if (!tool) {
      return c.json({ error: `Tool not found: ${id}` }, 404);
    }
    const result = await registry.installToolCli(tool.manifest);
    broadcast({ type: 'tools:updated' });
    return c.json(result, result.ok ? 200 : 500);
  });

  app.post('/api/tools/:id/options', async (c) => {
    const id = c.req.param('id');
    const tool = await registry.getTool(id);
    if (!tool) {
      return c.json({ error: `Tool not found: ${id}` }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      scope?: 'params' | 'configure';
      context?: Record<string, string>;
    };
    const scope = body.scope === 'configure' ? 'configure' : 'params';
    const context =
      body.context && typeof body.context === 'object' && !Array.isArray(body.context)
        ? Object.fromEntries(
            Object.entries(body.context).map(([k, v]) => [k, String(v ?? '')])
          )
        : {};
    const optionsByKey = await registry.resolveParamOptions(tool.manifest, { scope, context });
    return c.json({ optionsByKey });
  });

  app.get('/api/tools/:id/config', async (c) => {
    const id = c.req.param('id');
    const tool = await registry.getTool(id);
    if (!tool) {
      return c.json({ error: `Tool not found: ${id}` }, 404);
    }
    if (!tool.manifest.configure) {
      return c.json({ error: `Tool "${id}" does not support configuration` }, 400);
    }
    const data = await registry.readToolConfig(tool.manifest);
    return c.json(data);
  });

  app.post('/api/tools/:id/config', async (c) => {
    const id = c.req.param('id');
    const tool = await registry.getTool(id);
    if (!tool) {
      return c.json({ error: `Tool not found: ${id}` }, 404);
    }
    if (!tool.manifest.configure) {
      return c.json({ error: `Tool "${id}" does not support configuration` }, 400);
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      params?: Record<string, unknown>;
    };
    const params =
      body.params && typeof body.params === 'object' && !Array.isArray(body.params)
        ? body.params
        : {};
    const result = await registry.saveToolConfig(tool.manifest, params);
    if (!result.ok) {
      return c.json(
        {
          ok: false,
          error: result.output || `Save config failed (exit code ${result.exitCode})`,
          output: result.output,
        },
        500
      );
    }
    broadcast({ type: 'tools:updated' });
    return c.json({ ok: true, output: result.output });
  });

  app.delete('/api/tools/:id', (c) => {
    const id = c.req.param('id');
    const removed = registry.removeTool(id);
    if (!removed) {
      return c.json({ error: `Tool not found in global registry: ${id}` }, 404);
    }
    broadcast({ type: 'tools:updated' });
    return c.json({ ok: true });
  });

  // Standalone Tool Runs API
  const getToolRunBaseContext = (toolRun: ToolRun): Record<string, string> | undefined => {
    const merged: Record<string, string> = {
      ...(toolRun.baseContext || {}),
      ...(toolRun.cwd ? { cwd: toolRun.cwd } : {}),
    };
    return Object.keys(merged).length > 0 ? merged : undefined;
  };

  const resolveNextExecutionFlags = (
    current: { manualOnly?: boolean; runOnce?: boolean },
    patch: { manualOnly?: boolean; runOnce?: boolean }
  ): { manualOnly: boolean; runOnce: boolean } => {
    let manualOnly =
      patch.manualOnly !== undefined ? Boolean(patch.manualOnly) : Boolean(current.manualOnly);
    let runOnce =
      patch.runOnce !== undefined ? Boolean(patch.runOnce) : Boolean(current.runOnce);
    if (patch.manualOnly === true && patch.runOnce === undefined) {
      runOnce = false;
    } else if (patch.runOnce === true && patch.manualOnly === undefined) {
      manualOnly = false;
    }
    if (manualOnly) {
      runOnce = false;
    }
    return { manualOnly, runOnce };
  };

  const startContextualQuickRun = async (options: {
    toolId: string;
    params?: Record<string, unknown>;
    name?: string;
    baseContext: Record<string, string>;
    inputs?: Record<string, unknown>;
    origin: {
      workflowId: string;
      workflowName?: string;
      runId?: string;
      parentNodeId: string;
      parentNodeTitle?: string;
    };
  }): Promise<{ toolRun: ToolRun } | { error: string; status: 400 | 404 }> => {
    const tool = await registry.getTool(options.toolId);
    if (!tool) {
      return { error: `Tool not found: ${options.toolId}`, status: 404 };
    }
    if (tool.manifest.mode === 'config' || tool.manifest.mode === 'supervisor') {
      return {
        error: `Tool "${tool.manifest.id}" (${tool.manifest.mode}) cannot be run as a quick action`,
        status: 400,
      };
    }

    const params =
      options.params && typeof options.params === 'object' && !Array.isArray(options.params)
        ? options.params
        : {};
    const cwd = options.baseContext.cwd?.trim() || workspaceCwd;
    const effectiveBaseContext: Record<string, string> = {
      ...options.baseContext,
      ...(cwd ? { cwd } : {}),
    };
    const toolRun = toolRuns.create(tool.manifest, {
      params,
      cwd,
      name: options.name,
      baseContext: effectiveBaseContext,
      inputs: options.inputs,
      origin: options.origin,
    });
    activeToolRuns.set(toolRun.id, toolRun);
    broadcast({
      type: 'tool-run:updated',
      payload: { toolRun: toToolRunSummary(toolRun) },
    });

    const doc = buildStandaloneWorkflowDoc(toolRun);
    void engine
      .runNode(doc, STANDALONE_NODE_ID, {
        runId: toolRun.id,
        inputs: toolRun.inputs,
        baseContext: getToolRunBaseContext(toolRun),
      })
      .catch(() => {});

    return { toolRun };
  };

  app.get('/api/tool-runs', (c) => {
    return c.json({
      toolRuns: toolRuns.list(engine.getActiveRunIds(STANDALONE_WORKFLOW_ID)),
    });
  });

  app.post('/api/tools/:id/runs', async (c) => {
    const id = c.req.param('id');
    const tool = await registry.getTool(id);
    if (!tool) {
      return c.json({ error: `Tool not found: ${id}` }, 404);
    }
    if (tool.manifest.mode === 'config' || tool.manifest.mode === 'supervisor') {
      return c.json(
        { error: `Tool "${tool.manifest.id}" (${tool.manifest.mode}) cannot be run as a standalone tool` },
        400
      );
    }

    const body = (await c.req.json().catch(() => ({}))) as {
      params?: Record<string, unknown>;
      cwd?: string;
      name?: string;
      baseContext?: Record<string, unknown>;
    };

    const params =
      body.params && typeof body.params === 'object' && !Array.isArray(body.params)
        ? body.params
        : {};
    const parsedBaseContext: Record<string, string> = {};
    if (
      body.baseContext &&
      typeof body.baseContext === 'object' &&
      !Array.isArray(body.baseContext)
    ) {
      for (const [k, v] of Object.entries(body.baseContext)) {
        if (v === undefined || v === null) continue;
        const trimmed = String(v).trim();
        if (trimmed) {
          parsedBaseContext[k] = trimmed;
        }
      }
    }
    const cwd =
      (typeof body.cwd === 'string' && body.cwd.trim()) ||
      parsedBaseContext.cwd ||
      workspaceCwd;
    const effectiveBaseContext: Record<string, string> = {
      ...parsedBaseContext,
      ...(cwd ? { cwd } : {}),
    };
    const toolRun = toolRuns.create(tool.manifest, {
      params,
      cwd,
      name: typeof body.name === 'string' ? body.name : undefined,
      ...(Object.keys(effectiveBaseContext).length > 0
        ? { baseContext: effectiveBaseContext }
        : {}),
    });
    activeToolRuns.set(toolRun.id, toolRun);
    broadcast({
      type: 'tool-run:updated',
      payload: { toolRun: toToolRunSummary(toolRun) },
    });

    const doc = buildStandaloneWorkflowDoc(toolRun);
    void engine
      .runNode(doc, STANDALONE_NODE_ID, {
        runId: toolRun.id,
        baseContext: getToolRunBaseContext(toolRun),
      })
      .catch(() => {});

    return c.json({ toolRun }, 201);
  });

  app.get('/api/tool-runs/:runId', (c) => {
    const runId = c.req.param('runId');
    const toolRun = getOrLoadToolRun(runId);
    if (!toolRun) {
      return c.json({ error: `Tool run not found: ${runId}` }, 404);
    }
    return c.json({ toolRun });
  });

  app.post('/api/tool-runs/:runId/rerun', async (c) => {
    const runId = c.req.param('runId');
    const toolRun = getOrLoadToolRun(runId);
    if (!toolRun) {
      return c.json({ error: `Tool run not found: ${runId}` }, 404);
    }
    const tool = await registry.getTool(toolRun.toolId);
    if (!tool) {
      return c.json({ error: `Tool not installed: ${toolRun.toolId}` }, 404);
    }

    const body = (await c.req.json().catch(() => ({}))) as {
      params?: Record<string, unknown>;
      cwd?: string;
      name?: string;
    };

    if (body.params && typeof body.params === 'object' && !Array.isArray(body.params)) {
      toolRun.params = { ...body.params };
    }
    if (typeof body.cwd === 'string') {
      toolRun.cwd = body.cwd.trim() || workspaceCwd;
      toolRun.baseContext = {
        ...(toolRun.baseContext || {}),
        ...(toolRun.cwd ? { cwd: toolRun.cwd } : {}),
      };
    }
    const rerunBaseContext = getToolRunBaseContext(toolRun);
    toolRun.toolName = tool.manifest.name;
    toolRun.toolIcon = tool.manifest.icon;
    toolRun.name = computeNodeTitle(
      tool.manifest,
      toolRun.params,
      rerunBaseContext || {},
      typeof body.name === 'string' ? body.name : undefined,
      undefined,
      toolRun.inputs
    );
    toolRun.status = 'running';
    toolRun.startedAt = new Date().toISOString();
    toolRun.endedAt = undefined;
    toolRun.archivedAt = undefined;
    toolRun.state = {
      workflowId: STANDALONE_WORKFLOW_ID,
      runId: toolRun.id,
      nodeId: STANDALONE_NODE_ID,
      status: 'running',
      output: '',
      startedAt: toolRun.startedAt,
      ...(toolRun.cwd ? { cwd: toolRun.cwd } : {}),
    };
    const saved = toolRuns.save(toolRun);
    toolRun.updatedAt = saved.updatedAt;
    broadcast({
      type: 'tool-run:updated',
      payload: { toolRun: toToolRunSummary(toolRun) },
    });

    const doc = buildStandaloneWorkflowDoc(toolRun);
    void engine
      .runNode(doc, STANDALONE_NODE_ID, {
        runId: toolRun.id,
        inputs: toolRun.inputs,
        baseContext: rerunBaseContext,
      })
      .catch(() => {});

    return c.json({ toolRun });
  });

  app.post('/api/tool-runs/:runId/stop', async (c) => {
    const runId = c.req.param('runId');
    const toolRun = getOrLoadToolRun(runId);
    if (!toolRun) {
      return c.json({ error: `Tool run not found: ${runId}` }, 404);
    }
    await engine.stopNode(STANDALONE_WORKFLOW_ID, STANDALONE_NODE_ID, runId);
    const liveState = engine.getNodeState(STANDALONE_WORKFLOW_ID, STANDALONE_NODE_ID, runId);
    if (liveState) {
      toolRun.state = liveState;
    } else if (toolRun.status === 'running' || toolRun.status === 'ready') {
      toolRun.state = {
        ...toolRun.state,
        status: 'stopped',
        endedAt: new Date().toISOString(),
      };
    }
    toolRun.status = computeToolRunStatus(toolRun.state);
    toolRun.endedAt = toolRun.state.endedAt || new Date().toISOString();
    const saved = toolRuns.save(toolRun);
    toolRun.updatedAt = saved.updatedAt;
    broadcast({
      type: 'tool-run:updated',
      payload: { toolRun: toToolRunSummary(toolRun) },
    });
    return c.json({ ok: true, toolRun });
  });

  app.post('/api/tool-runs/:runId/archive', async (c) => {
    const runId = c.req.param('runId');
    const toolRun = getOrLoadToolRun(runId);
    if (!toolRun) {
      return c.json({ error: `Tool run not found: ${runId}` }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as { archived?: boolean };
    const archived = body.archived !== false;

    if (archived) {
      const isLive =
        engine.getActiveRunIds(STANDALONE_WORKFLOW_ID).has(runId) ||
        toolRun.status === 'running' ||
        toolRun.status === 'ready';
      if (isLive) {
        await engine.stopNode(STANDALONE_WORKFLOW_ID, STANDALONE_NODE_ID, runId);
        const liveState = engine.getNodeState(STANDALONE_WORKFLOW_ID, STANDALONE_NODE_ID, runId);
        if (liveState) {
          toolRun.state = liveState;
        } else if (toolRun.status === 'running' || toolRun.status === 'ready') {
          toolRun.state = {
            ...toolRun.state,
            status: 'stopped',
            endedAt: new Date().toISOString(),
          };
        }
        toolRun.status = computeToolRunStatus(toolRun.state);
        toolRun.endedAt = toolRun.state.endedAt || toolRun.endedAt || new Date().toISOString();
      }
      toolRun.archivedAt = toolRun.archivedAt || new Date().toISOString();
    } else {
      toolRun.archivedAt = undefined;
    }

    const saved = toolRuns.save(toolRun);
    toolRun.updatedAt = saved.updatedAt;
    broadcast({
      type: 'tool-run:updated',
      payload: { toolRun: toToolRunSummary(toolRun) },
    });
    return c.json({ ok: true, toolRun });
  });

  app.post('/api/tool-runs/:runId/follow-up', async (c) => {
    const runId = c.req.param('runId');
    const toolRun = getOrLoadToolRun(runId);
    if (!toolRun) {
      return c.json({ error: `Tool run not found: ${runId}` }, 404);
    }

    const body = (await c.req.json().catch(() => ({}))) as {
      input?: string;
      targetTreeNode?: TreeFollowUpTarget;
    };
    const input = typeof body.input === 'string' ? body.input.trim() : '';
    if (!input) {
      return c.json({ error: 'Follow-up input is required' }, 400);
    }
    const targetTreeNode = normalizeTargetTreeNode(body.targetTreeNode);

    const current = engine.getNodeState(STANDALONE_WORKFLOW_ID, STANDALONE_NODE_ID, runId);
    if (current?.status === 'running') {
      return c.json({ error: 'Tool is currently running' }, 409);
    }

    const doc = buildStandaloneWorkflowDoc(toolRun);
    const baseContext = getToolRunBaseContext(toolRun);
    try {
      await engine.assertCanFollowUp(doc, STANDALONE_NODE_ID, {
        runId: toolRun.id,
        inputs: toolRun.inputs,
        baseContext,
      });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        400
      );
    }

    if (toolRun.archivedAt) {
      toolRun.archivedAt = undefined;
      const saved = toolRuns.save(toolRun);
      toolRun.updatedAt = saved.updatedAt;
      broadcast({
        type: 'tool-run:updated',
        payload: { toolRun: toToolRunSummary(toolRun) },
      });
    }

    void engine
      .followUpNode(doc, STANDALONE_NODE_ID, input, {
        runId: toolRun.id,
        inputs: toolRun.inputs,
        baseContext,
        ...(targetTreeNode ? { targetTreeNode } : {}),
      })
      .catch(() => {});
    return c.json({ ok: true });
  });

  app.post('/api/tool-runs/:runId/cleanup', async (c) => {
    const runId = c.req.param('runId');
    const toolRun = getOrLoadToolRun(runId);
    if (!toolRun) {
      return c.json({ error: `Tool run not found: ${runId}` }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as { force?: boolean };
    const doc = buildStandaloneWorkflowDoc(toolRun);
    const baseContext = getToolRunBaseContext(toolRun);
    const result = await engine.cleanupNodes(doc, {
      runId: toolRun.id,
      inputs: toolRun.inputs,
      baseContext,
      force: Boolean(body.force),
    });
    if (result.states[STANDALONE_NODE_ID]) {
      toolRun.state = result.states[STANDALONE_NODE_ID];
      toolRun.status = computeToolRunStatus(toolRun.state);
      const saved = toolRuns.save(toolRun);
      toolRun.updatedAt = saved.updatedAt;
      broadcast({
        type: 'tool-run:updated',
        payload: { toolRun: toToolRunSummary(toolRun) },
      });
    }
    return c.json(result);
  });

  app.delete('/api/tool-runs/:runId', async (c) => {
    const runId = c.req.param('runId');
    const cleanup = c.req.query('cleanup') === '1' || c.req.query('cleanup') === 'true';
    const force = c.req.query('force') === '1' || c.req.query('force') === 'true';

    if (cleanup) {
      const toolRun = getOrLoadToolRun(runId);
      if (toolRun) {
        const doc = buildStandaloneWorkflowDoc(toolRun);
        const baseContext = getToolRunBaseContext(toolRun);
        const cleanupRes = await engine.cleanupNodes(doc, {
          runId: toolRun.id,
          inputs: toolRun.inputs,
          baseContext,
          force,
        });
        if (cleanupRes.states[STANDALONE_NODE_ID]) {
          toolRun.state = cleanupRes.states[STANDALONE_NODE_ID];
          toolRun.status = computeToolRunStatus(toolRun.state);
          toolRuns.save(toolRun);
          broadcast({
            type: 'tool-run:updated',
            payload: { toolRun: toToolRunSummary(toolRun) },
          });
        }
        if (cleanupRes.needsForce && !force) {
          return c.json(
            {
              error: '存在未保存改动，需要确认强制清理',
              needsForce: true,
              blockedNodes: cleanupRes.blockedNodes,
              failedNodes: cleanupRes.failedNodes,
              cleanedNodeIds: cleanupRes.cleanedNodeIds,
            },
            409
          );
        }
        if (!cleanupRes.ok && !force && cleanupRes.failedNodes.length > 0) {
          return c.json(
            {
              error: cleanupRes.failedNodes[0].error || '资源清理失败',
              needsForce: false,
              blockedNodes: cleanupRes.blockedNodes,
              failedNodes: cleanupRes.failedNodes,
              cleanedNodeIds: cleanupRes.cleanedNodeIds,
            },
            409
          );
        }
      }
    }

    await engine.stopNode(STANDALONE_WORKFLOW_ID, STANDALONE_NODE_ID, runId);
    engine.clearRunStates(STANDALONE_WORKFLOW_ID, runId);
    activeToolRuns.delete(runId);
    const removed = toolRuns.delete(runId);
    if (!removed) {
      return c.json({ error: `Tool run not found: ${runId}` }, 404);
    }
    broadcast({
      type: 'tool-runs:updated',
      payload: { deletedRunId: runId },
    });
    return c.json({ ok: true });
  });

  // Workflows API
  app.get('/api/workflows', (c) => {
    let workflows = store.list();
    if (workflows.length === 0) {
      const initial = store.create('工作流');
      workflows = [initial];
    }
    return c.json({ workflows });
  });

  app.post('/api/workflows', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { name?: string };
    const workflow = store.create(body.name?.trim() || '新工作流');
    return c.json({ workflow }, 201);
  });

  app.get('/api/workflows/:id', async (c) => {
    const id = c.req.param('id');
    let workflow = store.load(id);
    if (!workflow) {
      return c.json({ error: `Workflow not found: ${id}` }, 404);
    }
    const allTools = await registry.listTools();
    const toolsById = new Map(allTools.map((t) => [t.manifest.id, t.manifest]));
    const sanitized = sanitizeParameterizedBlueprintNodes(workflow, toolsById);
    if (sanitized.changed) {
      workflow = store.save(sanitized.doc);
    }
    const states = await engine.getBlueprintStatesWithCleanup(workflow);
    return c.json({
      workflow,
      states,
      runs: runs.list(workflow.id, engine.getActiveRunIds(workflow.id)),
    });
  });

  app.post('/api/workflows/:id/plan', async (c) => {
    const id = c.req.param('id');
    const workflow = store.load(id);
    if (!workflow) {
      return c.json({ error: `Workflow not found: ${id}` }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      cwd?: string;
      cwdMode?: WorkflowCwdMode;
      inputs?: Record<string, unknown>;
      paramOverridesByNode?: Record<string, Record<string, unknown>>;
      fromNodeId?: string;
      targetNodeIds?: string[];
      includedNodeIds?: string[];
    };
    const allTools = await registry.listTools({ checkAvailability: false });
    const toolsById = new Map(allTools.map((t) => [t.manifest.id, t.manifest]));
    const plan = planWorkflowRun(workflow, toolsById, {
      ...(typeof body.cwd === 'string' && body.cwd.trim() ? { cwd: body.cwd.trim() } : {}),
      ...(body.cwdMode === 'auto' || body.cwdMode === 'base-only' || body.cwdMode === 'override'
        ? { cwdMode: body.cwdMode }
        : {}),
      ...(body.inputs && typeof body.inputs === 'object' && !Array.isArray(body.inputs)
        ? { inputs: body.inputs }
        : {}),
      ...(body.paramOverridesByNode &&
      typeof body.paramOverridesByNode === 'object' &&
      !Array.isArray(body.paramOverridesByNode)
        ? { paramOverridesByNode: body.paramOverridesByNode }
        : {}),
      ...(typeof body.fromNodeId === 'string' && body.fromNodeId.trim()
        ? { fromNodeId: body.fromNodeId.trim() }
        : {}),
      ...(Array.isArray(body.targetNodeIds)
        ? { targetNodeIds: body.targetNodeIds.filter((x): x is string => typeof x === 'string') }
        : {}),
      ...(Array.isArray(body.includedNodeIds)
        ? { includedNodeIds: body.includedNodeIds.filter((x): x is string => typeof x === 'string') }
        : {}),
    });
    return c.json({ plan });
  });

  app.put('/api/workflows/:id', async (c) => {
    const id = c.req.param('id');
    const existing = store.load(id);
    if (!existing) {
      return c.json({ error: `Workflow not found: ${id}` }, 404);
    }
    const body = (await c.req.json()) as {
      name?: string;
      note?: unknown;
      nodes?: WorkflowNode[];
      inputs?: ToolParamField[];
    };
    if (body.name !== undefined && !body.name.trim()) {
      return c.json({ error: 'Workflow name is required' }, 400);
    }
    if (body.note !== undefined && typeof body.note !== 'string') {
      return c.json({ error: 'Workflow note must be a string' }, 400);
    }
    const nextNodes = Array.isArray(body.nodes) ? body.nodes : existing.nodes;
    const nextName = body.name?.trim() || existing.name;
    const syncedNodes = nextNodes.map((n) =>
      n.kind === 'root' ? { ...n, title: nextName } : n
    );
    const nextInputs =
      body.inputs !== undefined ? sanitizeWorkflowInputs(body.inputs) : existing.inputs;
    const saved = store.save({
      ...existing,
      name: nextName,
      note: body.note !== undefined ? body.note : existing.note,
      inputs: nextInputs && nextInputs.length > 0 ? nextInputs : undefined,
      nodes: syncedNodes,
    });
    broadcast({
      type: 'workflow:updated',
      payload: {
        workflowId: saved.id,
        name: saved.name,
        ...(body.note !== undefined ? { note: saved.note ?? '' } : {}),
      },
    });
    return c.json({ workflow: saved });
  });

  app.patch('/api/workflows/:id', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as {
      name?: unknown;
      note?: unknown;
    };
    const hasName = body.name !== undefined;
    const hasNote = body.note !== undefined;
    if (!hasName && !hasNote) {
      return c.json({ error: 'Workflow name is required' }, 400);
    }
    const nextName = typeof body.name === 'string' ? body.name.trim() : '';
    if (hasName && !nextName) {
      return c.json({ error: 'Workflow name is required' }, 400);
    }
    if (hasNote && typeof body.note !== 'string') {
      return c.json({ error: 'Workflow note must be a string' }, 400);
    }

    let saved;
    if (hasName) {
      saved = store.rename(id, nextName);
      if (!saved) {
        return c.json({ error: `Workflow not found: ${id}` }, 404);
      }
    }
    if (hasNote) {
      saved = store.updateNote(id, body.note as string);
      if (!saved) {
        return c.json({ error: `Workflow not found: ${id}` }, 404);
      }
    }
    if (!saved) {
      return c.json({ error: `Workflow not found: ${id}` }, 404);
    }
    broadcast({
      type: 'workflow:updated',
      payload: {
        workflowId: saved.id,
        ...(hasName ? { name: saved.name } : {}),
        ...(hasNote ? { note: saved.note ?? '' } : {}),
        ...(hasNote && !hasName ? { noteOnly: true } : {}),
      },
    });
    return c.json({ workflow: saved });
  });

  app.delete('/api/workflows/:id', async (c) => {
    const id = c.req.param('id');
    const existing = store.list().find((w) => w.id === id);
    if (!existing) {
      return c.json({ error: `Workflow not found: ${id}` }, 404);
    }
    await engine.stopWorkflow(id);
    engine.clearWorkflowStates(id);
    for (const key of Array.from(activeRuns.keys())) {
      if (key.startsWith(`${id}:`)) {
        activeRuns.delete(key);
      }
    }
    const removed = store.delete(id);
    if (!removed) {
      return c.json({ error: `Workflow not found: ${id}` }, 404);
    }
    broadcast({ type: 'workflows:updated', payload: { deletedId: id } });
    return c.json({ ok: true });
  });

  app.post('/api/workflows/:id/save-as', async (c) => {
    const id = c.req.param('id');
    const existing = store.load(id);
    if (!existing) {
      return c.json({ error: `Workflow not found: ${id}` }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as { name?: string; runId?: string };
    let sourceDoc = existing;
    if (typeof body.runId === 'string' && body.runId.trim()) {
      const run = getOrLoadRun(id, body.runId.trim());
      if (!run) {
        return c.json({ error: `Run not found: ${body.runId}` }, 404);
      }
      sourceDoc = getRunDoc(run, existing) || existing;
    }
    const name = body.name?.trim() || `${sourceDoc.name} 副本`;
    const cloned = store.clone(sourceDoc, name);
    return c.json({ workflow: cloned }, 201);
  });

  // Templates API
  app.get('/api/templates', (c) => {
    return c.json({ templates: templates.list() });
  });

  app.post('/api/templates', async (c) => {
    const body = (await c.req.json()) as {
      fromWorkflowId: string;
      fromRunId?: string;
      name?: string;
      clearParams?: boolean;
    };
    const workflow = store.load(body.fromWorkflowId);
    if (!workflow) {
      return c.json({ error: `Workflow not found: ${body.fromWorkflowId}` }, 404);
    }
    let sourceDoc = workflow;
    if (typeof body.fromRunId === 'string' && body.fromRunId.trim()) {
      const run = getOrLoadRun(body.fromWorkflowId, body.fromRunId.trim());
      if (!run) {
        return c.json({ error: `Run not found: ${body.fromRunId}` }, 404);
      }
      sourceDoc = getRunDoc(run, workflow) || workflow;
    }
    const name = body.name?.trim() || sourceDoc.name;
    const template = templates.saveFromWorkflow(sourceDoc, name, {
      clearParams: Boolean(body.clearParams),
    });
    return c.json({ template }, 201);
  });

  app.post('/api/templates/:id/use', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as { name?: string };
    try {
      const workflow = templates.instantiate(id, body.name, store);
      return c.json({ workflow }, 201);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        404
      );
    }
  });

  app.delete('/api/templates/:id', (c) => {
    const id = c.req.param('id');
    const removed = templates.delete(id);
    if (!removed) {
      return c.json({ error: `Template not found: ${id}` }, 404);
    }
    return c.json({ ok: true });
  });

  // Nodes API
  app.post('/api/workflows/:id/nodes', async (c) => {
    const workflowId = c.req.param('id');
    const doc = store.load(workflowId);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }

    const body = (await c.req.json()) as {
      parentId: string;
      toolId: string;
      title?: string;
      params?: Record<string, unknown>;
      pauseAfter?: boolean;
      manualOnly?: boolean;
      runOnce?: boolean;
      autoRun?: boolean;
    };

    const parent = doc.nodes.find((n) => n.id === body.parentId);
    if (!parent) {
      return c.json({ error: `Parent node not found: ${body.parentId}` }, 404);
    }

    const installed = await registry.getTool(body.toolId);
    if (!installed) {
      return c.json({ error: `Tool not installed: ${body.toolId}` }, 404);
    }
    if (installed.manifest.mode === 'config' || installed.manifest.mode === 'supervisor') {
      return c.json(
        { error: `Tool "${installed.manifest.id}" (${installed.manifest.mode}) cannot be added as a node` },
        400
      );
    }

    const allTools = await registry.listTools();
    const toolsById = new Map(allTools.map((t) => [t.manifest.id, t.manifest]));
    const inParameterizedBranch = hasAncestorUsingInputs(doc, parent.id, true);
    const contextDoc = inParameterizedBranch
      ? {
          ...doc,
          nodes: doc.nodes.map((n) =>
            hasAncestorUsingInputs(doc, n.id) && n.resolvedContext
              ? { ...n, resolvedContext: undefined }
              : n
          ),
        }
      : doc;
    const parentContext = resolveNodeContext(
      contextDoc,
      parent.id,
      toolsById,
      true,
      inParameterizedBranch ? undefined : engine.getWorkflowStates(doc.id)
    );

    const params = body.params || {};
    const title = computeNodeTitle(installed.manifest, params, parentContext, body.title);
    const flags = resolveNextExecutionFlags({}, { manualOnly: body.manualOnly, runOnce: body.runOnce });
    const newNode: WorkflowNode = {
      id: createId('n'),
      parentId: parent.id,
      kind: 'tool',
      toolId: installed.manifest.id,
      title,
      params,
      ...(body.pauseAfter ? { pauseAfter: true } : {}),
      ...(flags.manualOnly ? { manualOnly: true } : {}),
      ...(flags.runOnce ? { runOnce: true } : {}),
      createdAt: new Date().toISOString(),
    };

    const saved = store.save({
      ...doc,
      nodes: [...doc.nodes, newNode],
    });

    broadcast({ type: 'workflow:updated', payload: { workflowId: saved.id } });

    // Auto-execute immediately upon node creation by default
    if (body.autoRun !== false) {
      void engine.runNode(saved, newNode.id).catch(() => {});
    }

    return c.json({ workflow: saved, node: newNode }, 201);
  });

  app.patch('/api/workflows/:id/nodes/:nodeId', async (c) => {
    const workflowId = c.req.param('id');
    const nodeId = c.req.param('nodeId');
    const doc = store.load(workflowId);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }
    const target = doc.nodes.find((n) => n.id === nodeId);
    if (!target) {
      return c.json({ error: `Node not found: ${nodeId}` }, 404);
    }

    const body = (await c.req.json()) as {
      title?: string;
      params?: Record<string, unknown>;
      pauseAfter?: boolean;
      manualOnly?: boolean;
      runOnce?: boolean;
      supervisor?: Partial<SupervisorConfig> | null;
      autoRun?: boolean;
    };

    const nextParams = body.params ? { ...target.params, ...body.params } : target.params;
    let nextTitle = body.title?.trim() || target.title;

    if (!body.title && target.kind === 'tool' && target.toolId && body.params) {
      const installed = await registry.getTool(target.toolId);
      if (installed) {
        const allTools = await registry.listTools();
        const toolsById = new Map(allTools.map((t) => [t.manifest.id, t.manifest]));
        const inParameterizedBranch = hasAncestorUsingInputs(doc, target.id);
        const contextDoc = inParameterizedBranch
          ? {
              ...doc,
              nodes: doc.nodes.map((n) =>
                hasAncestorUsingInputs(doc, n.id) && n.resolvedContext
                  ? { ...n, resolvedContext: undefined }
                  : n
              ),
            }
          : doc;
        const parentContext = target.parentId
          ? resolveNodeContext(contextDoc, target.parentId, toolsById, true)
          : {};
        nextTitle = computeNodeTitle(installed.manifest, nextParams, parentContext);
      }
    }

    const nextPauseAfter =
      body.pauseAfter !== undefined ? Boolean(body.pauseAfter) : target.pauseAfter;
    const nextFlags = resolveNextExecutionFlags(target, {
      manualOnly: body.manualOnly,
      runOnce: body.runOnce,
    });
    const hasSupervisorUpdate = body.supervisor !== undefined;
    const nextSupervisor = hasSupervisorUpdate
      ? body.supervisor && body.supervisor.enabled !== false
        ? normalizeSupervisorConfig({
            ...body.supervisor,
            anchorNodeId: nodeId,
            enabled: true,
          })
        : undefined
      : target.supervisor;

    const updatedNodes = doc.nodes.map((n) =>
      n.id === nodeId
        ? {
            ...n,
            title: nextTitle,
            params: nextParams,
            ...(nextPauseAfter ? { pauseAfter: true } : { pauseAfter: undefined }),
            ...(nextFlags.manualOnly ? { manualOnly: true } : { manualOnly: undefined }),
            ...(nextFlags.runOnce ? { runOnce: true } : { runOnce: undefined }),
            ...(nextSupervisor ? { supervisor: nextSupervisor } : { supervisor: undefined }),
            ...(body.params ? { resolvedTitle: undefined, resolvedContext: undefined } : {}),
          }
        : n
    );

    const saved = store.save({
      ...doc,
      name: target.kind === 'root' ? nextTitle : doc.name,
      nodes: updatedNodes,
    });

    broadcast({ type: 'workflow:updated', payload: { workflowId: saved.id, name: saved.name } });

    if (body.autoRun && target.kind === 'tool') {
      void engine.runNode(saved, nodeId).catch(() => {});
    }

    return c.json({ workflow: saved });
  });

  app.post('/api/workflows/:id/nodes/batch-update', async (c) => {
    const workflowId = c.req.param('id');
    const doc = store.load(workflowId);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }

    const body = (await c.req.json().catch(() => ({}))) as {
      nodeIds?: unknown;
      manualOnly?: boolean;
      runOnce?: boolean;
      pauseAfter?: boolean;
    };
    const rawIds = Array.isArray(body.nodeIds)
      ? body.nodeIds.filter((id): id is string => typeof id === 'string')
      : [];
    const targetIds = new Set(rawIds);
    if (targetIds.size === 0) {
      return c.json({ error: 'No nodes specified' }, 400);
    }

    const updatedNodes = doc.nodes.map((n) => {
      if (n.kind !== 'tool' || !targetIds.has(n.id)) return n;
      const nextPauseAfter =
        body.pauseAfter !== undefined ? Boolean(body.pauseAfter) : n.pauseAfter;
      const nextFlags = resolveNextExecutionFlags(n, {
        manualOnly: body.manualOnly,
        runOnce: body.runOnce,
      });
      return {
        ...n,
        ...(nextPauseAfter ? { pauseAfter: true } : { pauseAfter: undefined }),
        ...(nextFlags.manualOnly ? { manualOnly: true } : { manualOnly: undefined }),
        ...(nextFlags.runOnce ? { runOnce: true } : { runOnce: undefined }),
      };
    });

    const saved = store.save({ ...doc, nodes: updatedNodes });
    broadcast({ type: 'workflow:updated', payload: { workflowId: saved.id, name: saved.name } });
    return c.json({ workflow: saved });
  });

  app.post('/api/workflows/:id/nodes/batch-delete', async (c) => {
    const workflowId = c.req.param('id');
    const doc = store.load(workflowId);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }

    const body = (await c.req.json().catch(() => ({}))) as {
      nodeIds?: unknown;
      cleanup?: boolean;
      force?: boolean;
    };
    const rawIds = Array.isArray(body.nodeIds)
      ? body.nodeIds.filter((id): id is string => typeof id === 'string')
      : [];

    const toRemove = collectSubtreesIds(doc, rawIds);
    if (toRemove.size === 0) {
      return c.json({ workflow: doc, deletedIds: [] });
    }

    if (body.cleanup) {
      const cleanupRes = await engine.cleanupNodes(doc, {
        nodeIds: Array.from(toRemove),
        force: Boolean(body.force),
      });
      if (cleanupRes.needsForce && !body.force) {
        return c.json(
          {
            error: '存在未保存改动，需要确认强制清理',
            needsForce: true,
            blockedNodes: cleanupRes.blockedNodes,
            failedNodes: cleanupRes.failedNodes,
            cleanedNodeIds: cleanupRes.cleanedNodeIds,
          },
          409
        );
      }
      if (!cleanupRes.ok && !body.force && cleanupRes.failedNodes.length > 0) {
        return c.json(
          {
            error: cleanupRes.failedNodes[0].error || '资源清理失败',
            needsForce: false,
            blockedNodes: cleanupRes.blockedNodes,
            failedNodes: cleanupRes.failedNodes,
            cleanedNodeIds: cleanupRes.cleanedNodeIds,
          },
          409
        );
      }
    }

    await Promise.all(
      Array.from(toRemove).map((id) => engine.stopNode(workflowId, id))
    );
    for (const id of toRemove) {
      engine.clearNodeState(workflowId, id);
    }

    const saved = store.save({
      ...doc,
      nodes: doc.nodes.filter((n) => !toRemove.has(n.id)),
    });
    broadcast({ type: 'workflow:updated', payload: { workflowId: saved.id } });
    return c.json({ workflow: saved, deletedIds: Array.from(toRemove) });
  });

  app.post('/api/workflows/:id/nodes/paste', async (c) => {
    const workflowId = c.req.param('id');
    const doc = store.load(workflowId);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }

    const body = (await c.req.json().catch(() => ({}))) as {
      parentId?: string;
      nodes?: ClipboardNodeInput[];
    };

    const parentId = typeof body.parentId === 'string' ? body.parentId : '';
    const parent = doc.nodes.find((n) => n.id === parentId);
    if (!parent) {
      return c.json({ error: `Parent node not found: ${parentId}` }, 404);
    }

    if (!Array.isArray(body.nodes) || body.nodes.length === 0) {
      return c.json({ error: 'No nodes provided to paste' }, 400);
    }

    const allTools = await registry.listTools();
    const fallbackTitleByToolId = new Map(
      allTools.map((t) => [t.manifest.id, t.manifest.name])
    );

    const { nodes, pastedRootIds, pastedNodes } = instantiatePastedSubtrees(
      doc,
      parent.id,
      body.nodes,
      fallbackTitleByToolId
    );

    if (pastedNodes.length === 0) {
      return c.json({ error: 'No valid tool nodes to paste' }, 400);
    }

    const saved = store.save({
      ...doc,
      nodes,
    });
    broadcast({ type: 'workflow:updated', payload: { workflowId: saved.id } });
    return c.json({ workflow: saved, pastedRootIds, pastedNodes }, 201);
  });

  app.delete('/api/workflows/:id/nodes/:nodeId', async (c) => {
    const workflowId = c.req.param('id');
    const nodeId = c.req.param('nodeId');
    if (nodeId === 'root') {
      return c.json({ error: 'Cannot delete root node' }, 400);
    }
    const doc = store.load(workflowId);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }

    const cleanup = c.req.query('cleanup') === '1' || c.req.query('cleanup') === 'true';
    const force = c.req.query('force') === '1' || c.req.query('force') === 'true';

    const toRemove = collectSubtreeIds(doc, nodeId);

    if (cleanup) {
      const cleanupRes = await engine.cleanupNodes(doc, {
        nodeIds: Array.from(toRemove),
        force,
      });
      if (cleanupRes.needsForce && !force) {
        return c.json(
          {
            error: '存在未保存改动，需要确认强制清理',
            needsForce: true,
            blockedNodes: cleanupRes.blockedNodes,
            failedNodes: cleanupRes.failedNodes,
            cleanedNodeIds: cleanupRes.cleanedNodeIds,
          },
          409
        );
      }
      if (!cleanupRes.ok && !force && cleanupRes.failedNodes.length > 0) {
        return c.json(
          {
            error: cleanupRes.failedNodes[0].error || '资源清理失败',
            needsForce: false,
            blockedNodes: cleanupRes.blockedNodes,
            failedNodes: cleanupRes.failedNodes,
            cleanedNodeIds: cleanupRes.cleanedNodeIds,
          },
          409
        );
      }
    }

    await Promise.all(
      Array.from(toRemove).map((id) => engine.stopNode(workflowId, id))
    );
    for (const id of toRemove) {
      engine.clearNodeState(workflowId, id);
    }

    const saved = store.save({
      ...doc,
      nodes: doc.nodes.filter((n) => !toRemove.has(n.id)),
    });
    broadcast({ type: 'workflow:updated', payload: { workflowId: saved.id } });
    return c.json({ workflow: saved });
  });

  // Execution API
  app.post('/api/workflows/:id/nodes/:nodeId/quick-run', async (c) => {
    const workflowId = c.req.param('id');
    const parentNodeId = c.req.param('nodeId');
    const doc = store.load(workflowId);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }
    const parent = doc.nodes.find((n) => n.id === parentNodeId);
    if (!parent) {
      return c.json({ error: `Parent node not found: ${parentNodeId}` }, 404);
    }

    const body = (await c.req.json().catch(() => ({}))) as {
      toolId?: string;
      params?: Record<string, unknown>;
      name?: string;
    };
    if (!body.toolId || typeof body.toolId !== 'string') {
      return c.json({ error: 'toolId is required' }, 400);
    }

    const allTools = await registry.listTools();
    const toolsById = new Map(allTools.map((t) => [t.manifest.id, t.manifest]));
    const liveStates = engine.getWorkflowStates(doc.id);
    const effectiveInputs = resolveWorkflowInputs(doc);
    const parentContext = resolveNodeContext(
      doc,
      parent.id,
      toolsById,
      true,
      liveStates,
      effectiveInputs
    );

    const res = await startContextualQuickRun({
      toolId: body.toolId,
      params: body.params,
      name: typeof body.name === 'string' ? body.name : undefined,
      baseContext: parentContext,
      inputs: effectiveInputs,
      origin: {
        workflowId: doc.id,
        workflowName: doc.name,
        parentNodeId: parent.id,
        parentNodeTitle: liveStates[parent.id]?.resolvedTitle || parent.resolvedTitle || parent.title,
      },
    });
    if ('error' in res) {
      return c.json({ error: res.error }, res.status);
    }
    return c.json({ toolRun: res.toolRun }, 201);
  });

  app.post('/api/workflows/:id/nodes/:nodeId/run', (c) => {
    const workflowId = c.req.param('id');
    const nodeId = c.req.param('nodeId');
    const doc = store.load(workflowId);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }
    void engine.runNode(doc, nodeId).catch(() => {});
    return c.json({ ok: true });
  });

  app.post('/api/workflows/:id/nodes/:nodeId/stop', async (c) => {
    const workflowId = c.req.param('id');
    const nodeId = c.req.param('nodeId');
    await engine.stopNode(workflowId, nodeId);
    return c.json({ ok: true });
  });

  app.post('/api/workflows/:id/nodes/:nodeId/follow-up', async (c) => {
    const workflowId = c.req.param('id');
    const nodeId = c.req.param('nodeId');
    const doc = store.load(workflowId);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }

    const body = (await c.req.json().catch(() => ({}))) as {
      input?: string;
      targetTreeNode?: TreeFollowUpTarget;
      continueOnSuccess?: boolean;
    };
    const input = typeof body.input === 'string' ? body.input.trim() : '';
    if (!input) {
      return c.json({ error: 'Follow-up input is required' }, 400);
    }
    const targetTreeNode = normalizeTargetTreeNode(body.targetTreeNode);

    const current = engine.getNodeState(workflowId, nodeId);
    if (current?.status === 'running') {
      return c.json({ error: 'Node is currently running' }, 409);
    }

    try {
      await engine.assertCanFollowUp(doc, nodeId);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        400
      );
    }

    void engine
      .followUpNode(doc, nodeId, input, {
        ...(targetTreeNode ? { targetTreeNode } : {}),
        ...(typeof body.continueOnSuccess === 'boolean'
          ? { continueOnSuccess: body.continueOnSuccess }
          : {}),
      })
      .catch(() => {});
    return c.json({ ok: true });
  });

  app.post('/api/workflows/:id/nodes/:nodeId/continue', (c) => {
    const workflowId = c.req.param('id');
    const nodeId = c.req.param('nodeId');
    const doc = store.load(workflowId);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }
    void engine.continueFromNode(doc, nodeId, { keepDaemons: true }).catch(() => {});
    return c.json({ ok: true });
  });

  app.post('/api/workflows/:id/run', async (c) => {
    const workflowId = c.req.param('id');
    const doc = store.load(workflowId);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      fromNodeId?: string;
      inputs?: Record<string, unknown>;
      includedNodeIds?: string[];
      reuseCompletedNodeIds?: string[];
    };
    const includedNodeIds = Array.isArray(body.includedNodeIds)
      ? body.includedNodeIds.filter((id): id is string => typeof id === 'string')
      : undefined;
    const reuseCompletedNodeIds = Array.isArray(body.reuseCompletedNodeIds)
      ? body.reuseCompletedNodeIds.filter((id): id is string => typeof id === 'string')
      : undefined;
    void engine
      .runWorkflow(doc, {
        fromNodeId: body.fromNodeId,
        inputs: body.inputs,
        ...(includedNodeIds !== undefined ? { includedNodeIds } : {}),
        ...(reuseCompletedNodeIds !== undefined ? { reuseCompletedNodeIds } : {}),
        keepDaemons: true,
      })
      .catch(() => {});
    return c.json({ ok: true });
  });

  app.post('/api/workflows/:id/stop', async (c) => {
    const workflowId = c.req.param('id');
    await engine.stopWorkflow(workflowId);
    return c.json({ ok: true });
  });

  app.post('/api/workflows/:id/cleanup', async (c) => {
    const workflowId = c.req.param('id');
    const doc = store.load(workflowId);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      force?: boolean;
      nodeIds?: string[];
    };
    const result = await engine.cleanupNodes(doc, {
      nodeIds: Array.isArray(body.nodeIds) ? body.nodeIds : undefined,
      force: Boolean(body.force),
    });
    return c.json(result);
  });

  // Global Runs Summary API (across all workflows)
  app.get('/api/runs', (c) => {
    const allWorkflows = store.list();
    const items: GlobalRunItem[] = [];

    for (const wf of allWorkflows) {
      const wfRuns = runs.list(wf.id, engine.getActiveRunIds(wf.id));
      for (const r of wfRuns) {
        items.push({
          id: r.id,
          workflowId: wf.id,
          workflowName: wf.name,
          name: r.name,
          status: r.status,
          ...(r.cleanableCount ? { cleanableCount: r.cleanableCount } : {}),
          ...(r.supervisorStatus ? { supervisorStatus: r.supervisorStatus } : {}),
          ...(r.supervisorInterventions
            ? { supervisorInterventions: r.supervisorInterventions }
            : {}),
          ...(r.activeSupervisorCount
            ? { activeSupervisorCount: r.activeSupervisorCount }
            : {}),
          createdAt: r.createdAt,
          updatedAt: r.updatedAt,
          startedAt: r.startedAt,
          ...(r.endedAt ? { endedAt: r.endedAt } : {}),
          ...(r.archivedAt ? { archivedAt: r.archivedAt } : {}),
        });
      }

      // Include live blueprint (default) execution if any node is currently active
      const bpStatesMap = engine.getWorkflowStates(wf.id);
      const bpStates = Object.values(bpStatesMap);
      const bpCleanableCount = countCleanableStates(bpStatesMap);
      const activeBp = bpStates.filter(
        (s) => s.status === 'running' || s.status === 'waiting' || s.status === 'ready'
      );
      if (activeBp.length > 0) {
        const bpStatus: RunStatus = activeBp.some((s) => s.status === 'running')
          ? 'running'
          : activeBp.some((s) => s.status === 'waiting')
            ? 'waiting'
            : 'ready';
        const timestamps = activeBp
          .map((s) => s.startedAt)
          .filter((t): t is string => Boolean(t))
          .sort();
        const startedAt = timestamps[0] || wf.updatedAt;
        const updatedAt = timestamps[timestamps.length - 1] || wf.updatedAt;
        items.push({
          id: '__blueprint__',
          workflowId: wf.id,
          workflowName: wf.name,
          name: '编排',
          status: bpStatus,
          isBlueprint: true,
          ...(bpCleanableCount > 0 ? { cleanableCount: bpCleanableCount } : {}),
          createdAt: startedAt,
          updatedAt,
          startedAt,
        });
      }
    }

    // Include standalone CLI tool runs
    const standaloneRuns = toolRuns.list(engine.getActiveRunIds(STANDALONE_WORKFLOW_ID));
    for (const tr of standaloneRuns) {
      items.push({
        id: tr.id,
        workflowId: STANDALONE_WORKFLOW_ID,
        workflowName: STANDALONE_GROUP_NAME,
        name: tr.name,
        status: tr.status,
        isStandaloneTool: true,
        toolId: tr.toolId,
        toolName: tr.toolName,
        ...(tr.toolIcon ? { toolIcon: tr.toolIcon } : {}),
        ...(tr.cleanableCount ? { cleanableCount: tr.cleanableCount } : {}),
        createdAt: tr.createdAt,
        updatedAt: tr.updatedAt,
        startedAt: tr.startedAt,
        ...(tr.endedAt ? { endedAt: tr.endedAt } : {}),
        ...(tr.archivedAt ? { archivedAt: tr.archivedAt } : {}),
      });
    }

    items.sort((a, b) => {
      const byUpdated = b.updatedAt.localeCompare(a.updatedAt);
      return byUpdated !== 0 ? byUpdated : b.createdAt.localeCompare(a.createdAt);
    });

    const unarchivedItems = items.filter((i) => !i.archivedAt);
    const archivedCount = items.filter((i) => Boolean(i.archivedAt) && !i.isBlueprint).length;
    const runningCount = unarchivedItems.filter((i) => i.status === 'running').length;
    const waitingCount = unarchivedItems.filter((i) => i.status === 'waiting').length;
    const readyCount = unarchivedItems.filter((i) => i.status === 'ready').length;

    return c.json({
      runs: items,
      counts: {
        active: runningCount + waitingCount + readyCount,
        running: runningCount,
        waiting: waitingCount,
        ready: readyCount,
        unarchived: unarchivedItems.length,
        archived: archivedCount,
        total: items.length,
      },
    });
  });

  // Multi-round Runs API
  app.get('/api/workflows/:id/runs', (c) => {
    const workflowId = c.req.param('id');
    const doc = store.load(workflowId);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }
    return c.json({
      runs: runs.list(workflowId, engine.getActiveRunIds(workflowId)),
    });
  });

  app.post('/api/workflows/:id/runs', async (c) => {
    const workflowId = c.req.param('id');
    const doc = store.load(workflowId);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      name?: string;
      inputs?: Record<string, unknown>;
      baseContext?: Record<string, string>;
      cwd?: string;
      cwdMode?: WorkflowCwdMode;
      paramOverridesByNode?: Record<string, Record<string, unknown>>;
      includedNodeIds?: string[];
      targetNodeIds?: string[];
      fromNodeId?: string;
      start?: boolean;
      supervisor?: Partial<SupervisorConfig>;
    };

    let includedNodeIds = Array.isArray(body.includedNodeIds)
      ? body.includedNodeIds.filter((id): id is string => typeof id === 'string')
      : undefined;
    const targetNodeIds = Array.isArray(body.targetNodeIds)
      ? body.targetNodeIds.filter((id): id is string => typeof id === 'string')
      : undefined;

    let effectiveInputs = body.inputs;
    let effectiveOverrides = body.paramOverridesByNode;
    let effectiveBaseContext: Record<string, string> | undefined =
      body.baseContext && typeof body.baseContext === 'object' && !Array.isArray(body.baseContext)
        ? { ...body.baseContext }
        : undefined;

    if (typeof body.cwd === 'string' && body.cwd.trim()) {
      const allTools = await registry.listTools({ checkAvailability: false });
      const toolsById = new Map(allTools.map((t) => [t.manifest.id, t.manifest]));
      const plan = planWorkflowRun(doc, toolsById, {
        cwd: body.cwd.trim(),
        cwdMode: body.cwdMode || 'auto',
        inputs: body.inputs,
        paramOverridesByNode: body.paramOverridesByNode,
        fromNodeId: body.fromNodeId,
        targetNodeIds,
        includedNodeIds,
      });
      effectiveInputs = plan.inputs;
      effectiveOverrides =
        Object.keys(plan.paramOverridesByNode).length > 0 ? plan.paramOverridesByNode : undefined;
      effectiveBaseContext = {
        ...plan.baseContext,
        ...(effectiveBaseContext || {}),
      };
      if (!includedNodeIds && plan.includedNodeIds) {
        includedNodeIds = plan.includedNodeIds;
      }
    }

    const run = runs.create(doc, {
      name: body.name,
      inputs: effectiveInputs,
      baseContext: effectiveBaseContext,
      paramOverridesByNode: effectiveOverrides,
      ...(includedNodeIds !== undefined ? { includedNodeIds } : {}),
    });
    activeRuns.set(runCacheKey(doc.id, run.id), run);
    broadcast({
      type: 'run:updated',
      payload: { workflowId: doc.id, run: toRunSummary(run) },
    });

    const runDoc = getRunDoc(run, doc) || doc;
    const execScope =
      run.includedNodeIds ?? resolveDefaultAutoExecutionScope(runDoc, body.fromNodeId || 'root');
    const skipAnchorIds = new Set<string>();
    let startedSupervisor;
    const disablePresetSupervisors =
      body.supervisor?.disablePresetSupervisors === true ||
      (body.supervisor?.mode === 'external' && body.supervisor?.disablePresetSupervisors !== false);
    if (body.supervisor?.enabled) {
      try {
        const anchorNodeId =
          body.supervisor.anchorNodeId ||
          resolveExecutionAnchor(runDoc, {
            fromNodeId: body.fromNodeId,
            targetNodeIds,
            includedNodeIds: run.includedNodeIds,
          });
        let scopeNodeIds = execScope;
        let contextNodeIds: string[] | undefined;
        if (anchorNodeId) {
          const anchored = resolveNodeAnchoredSupervisorScope(runDoc, anchorNodeId, {
            ...(run.includedNodeIds ? { includedNodeIds: run.includedNodeIds } : {}),
          });
          if (anchored.scopeNodeIds.length > 0) {
            scopeNodeIds = anchored.scopeNodeIds;
          }
          if (anchored.contextNodeIds.length > 0) {
            contextNodeIds = anchored.contextNodeIds;
          }
          skipAnchorIds.add(anchorNodeId);
        }
        const label = deriveSupervisorScopeLabel(
          runDoc,
          scopeNodeIds,
          targetNodeIds,
          body.supervisor.label
        );
        startedSupervisor = await supervisors.start(doc.id, run.id, body.supervisor, {
          fresh: true,
          ...(anchorNodeId ? { anchorNodeId } : {}),
          scopeNodeIds,
          ...(contextNodeIds ? { contextNodeIds } : {}),
          label,
        });
      } catch (err) {
        return c.json(
          { error: err instanceof Error ? err.message : String(err), run },
          400
        );
      }
    }

    // Also auto-spawn fresh supervisor threads for any preset node-level supervisors in this execution
    if (!disablePresetSupervisors) {
      try {
        const presetSpawned = await spawnPresetNodeSupervisors(runDoc, run, {
          execScope,
          includedNodeIds: run.includedNodeIds,
          skipAnchorIds,
        });
        if (!startedSupervisor && presetSpawned.length > 0) {
          startedSupervisor = presetSpawned[presetSpawned.length - 1];
        }
      } catch (err) {
        return c.json(
          { error: err instanceof Error ? err.message : String(err), run },
          400
        );
      }
    }

    if (body.start !== false) {
      void engine
        .runWorkflow(runDoc, {
          runId: run.id,
          inputs: run.inputs,
          baseContext: run.baseContext,
          paramOverridesByNode: run.paramOverridesByNode,
          ...(run.includedNodeIds ? { includedNodeIds: run.includedNodeIds } : {}),
          fromNodeId: body.fromNodeId,
          keepDaemons: true,
          resolveDoc: makeRunDocResolver(doc.id, run.id),
          resolveIncludedNodeIds: makeRunIncludedResolver(doc.id, run.id),
        })
        .catch(() => {});
    }

    return c.json({ run, ...(startedSupervisor ? { supervisor: startedSupervisor } : {}) }, 201);
  });

  app.get('/api/workflows/:id/runs/:runId', (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const run = getOrLoadRun(workflowId, runId);
    if (!run) {
      return c.json({ error: `Run not found: ${runId}` }, 404);
    }
    supervisors.reconcileStaleSessions(workflowId, runId);
    return c.json({ run });
  });

  app.patch('/api/workflows/:id/runs/:runId', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const editable = getEditableRun(workflowId, runId);
    if ('error' in editable) {
      return c.json({ error: editable.error }, editable.status);
    }
    const { run } = editable;
    const body = (await c.req.json().catch(() => ({}))) as {
      name?: unknown;
      note?: unknown;
      snapshotInputs?: unknown;
    };
    const hasName = body.name !== undefined;
    const hasNote = body.note !== undefined;
    const hasInputs = body.snapshotInputs !== undefined;
    if (!hasName && !hasNote && !hasInputs) {
      return c.json({ error: 'No fields provided to update' }, 400);
    }
    if (hasName && (typeof body.name !== 'string' || !body.name.trim())) {
      return c.json({ error: 'Run name must be a non-empty string' }, 400);
    }
    if (hasNote && typeof body.note !== 'string') {
      return c.json({ error: 'Run note must be a string' }, 400);
    }

    const snapshot = run.snapshot!;
    if (hasName) {
      run.name = (body.name as string).trim();
    }
    if (hasNote) {
      const normalized = normalizeWorkflowNote(body.note);
      if (normalized) {
        snapshot.note = normalized;
      } else {
        delete snapshot.note;
      }
    }
    if (hasInputs) {
      const nextInputs = sanitizeWorkflowInputs(body.snapshotInputs);
      if (nextInputs.length > 0) {
        snapshot.inputs = nextInputs;
      } else {
        delete snapshot.inputs;
      }
    }

    const saved = runs.save(run);
    run.updatedAt = saved.updatedAt;
    broadcast({
      type: 'run:updated',
      payload: {
        workflowId,
        run: toRunSummary(run),
        snapshotUpdated: true,
        ...(hasNote && !hasName && !hasInputs ? { noteOnly: true, note: snapshot.note ?? '' } : {}),
      },
    });
    return c.json({ run });
  });

  app.post('/api/workflows/:id/runs/:runId/nodes', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const editable = getEditableRun(workflowId, runId);
    if ('error' in editable) {
      return c.json({ error: editable.error }, editable.status);
    }
    const { run, runDoc } = editable;

    const body = (await c.req.json()) as {
      parentId: string;
      toolId: string;
      title?: string;
      params?: Record<string, unknown>;
      pauseAfter?: boolean;
      manualOnly?: boolean;
      runOnce?: boolean;
      autoRun?: boolean;
    };

    const parent = runDoc.nodes.find((n) => n.id === body.parentId);
    if (!parent) {
      return c.json({ error: `Parent node not found: ${body.parentId}` }, 404);
    }

    const installed = await registry.getTool(body.toolId);
    if (!installed) {
      return c.json({ error: `Tool not installed: ${body.toolId}` }, 404);
    }
    if (installed.manifest.mode === 'config' || installed.manifest.mode === 'supervisor') {
      return c.json(
        {
          error: `Tool "${installed.manifest.id}" (${installed.manifest.mode}) cannot be added as a node`,
        },
        400
      );
    }

    const allTools = await registry.listTools();
    const toolsById = new Map(allTools.map((t) => [t.manifest.id, t.manifest]));
    const liveStates = { ...run.states, ...engine.getWorkflowStates(workflowId, run.id) };
    const effectiveInputs = resolveWorkflowInputs(runDoc, run.inputs);
    const parentContext = resolveNodeContext(
      runDoc,
      parent.id,
      toolsById,
      true,
      liveStates,
      effectiveInputs
    );

    const params = body.params || {};
    const title = computeNodeTitle(
      installed.manifest,
      params,
      parentContext,
      body.title,
      undefined,
      effectiveInputs
    );
    const flags = resolveNextExecutionFlags({}, { manualOnly: body.manualOnly, runOnce: body.runOnce });
    const newNode: WorkflowNode = {
      id: createId('n'),
      parentId: parent.id,
      kind: 'tool',
      toolId: installed.manifest.id,
      title,
      params,
      ...(body.pauseAfter ? { pauseAfter: true } : {}),
      ...(flags.manualOnly ? { manualOnly: true } : {}),
      ...(flags.runOnce ? { runOnce: true } : {}),
      createdAt: new Date().toISOString(),
    };

    run.snapshot!.nodes = [...run.snapshot!.nodes, newNode];
    const updatedDoc = getRunDoc(run)!;
    const autoNodes = collectAutoAddedNodes(updatedDoc, parent.id, [newNode]);
    syncAddedNodesIntoRunIncluded(run, parent.id, autoNodes);
    const saved = runs.save(run);
    run.updatedAt = saved.updatedAt;
    broadcast({
      type: 'run:updated',
      payload: { workflowId, run: toRunSummary(run), snapshotUpdated: true },
    });
    syncAddedNodesWithActiveSupervisors(run, updatedDoc, parent.id, autoNodes, {
      autoRun: body.autoRun === true,
    });

    if (body.autoRun === true) {
      void engine
        .runNode(updatedDoc, newNode.id, {
          runId: run.id,
          inputs: run.inputs,
        })
        .catch(() => {});
    }

    return c.json({ run, node: newNode }, 201);
  });

  app.patch('/api/workflows/:id/runs/:runId/nodes/:nodeId', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const nodeId = c.req.param('nodeId');
    const editable = getEditableRun(workflowId, runId);
    if ('error' in editable) {
      return c.json({ error: editable.error }, editable.status);
    }
    const { run, runDoc } = editable;
    const target = runDoc.nodes.find((n) => n.id === nodeId);
    if (!target) {
      return c.json({ error: `Node not found: ${nodeId}` }, 404);
    }

    const body = (await c.req.json()) as {
      title?: string;
      params?: Record<string, unknown>;
      pauseAfter?: boolean;
      manualOnly?: boolean;
      runOnce?: boolean;
      supervisor?: Partial<SupervisorConfig> | null;
      startSupervisor?: boolean;
      autoRun?: boolean;
    };

    const existingOverrides = run.paramOverridesByNode?.[nodeId];
    const nextParams = body.params
      ? { ...target.params, ...(existingOverrides || {}), ...body.params }
      : target.params;
    let nextTitle = body.title?.trim() || target.title;

    if (!body.title && target.kind === 'tool' && target.toolId && body.params) {
      const installed = await registry.getTool(target.toolId);
      if (installed) {
        const allTools = await registry.listTools();
        const toolsById = new Map(allTools.map((t) => [t.manifest.id, t.manifest]));
        const liveStates = { ...run.states, ...engine.getWorkflowStates(workflowId, run.id) };
        const effectiveInputs = resolveWorkflowInputs(runDoc, run.inputs);
        const parentContext = target.parentId
          ? resolveNodeContext(runDoc, target.parentId, toolsById, true, liveStates, effectiveInputs)
          : {};
        nextTitle = computeNodeTitle(
          installed.manifest,
          nextParams,
          parentContext,
          undefined,
          undefined,
          effectiveInputs
        );
      }
    }

    const nextPauseAfter =
      body.pauseAfter !== undefined ? Boolean(body.pauseAfter) : target.pauseAfter;
    const nextFlags = resolveNextExecutionFlags(target, {
      manualOnly: body.manualOnly,
      runOnce: body.runOnce,
    });
    const hasSupervisorUpdate = body.supervisor !== undefined;
    const nextSupervisor = hasSupervisorUpdate
      ? body.supervisor && body.supervisor.enabled !== false
        ? normalizeSupervisorConfig({
            ...body.supervisor,
            anchorNodeId: nodeId,
            enabled: true,
          })
        : undefined
      : target.supervisor;

    run.snapshot!.nodes = run.snapshot!.nodes.map((n) =>
      n.id === nodeId
        ? {
            ...n,
            title: nextTitle,
            params: nextParams,
            ...(nextPauseAfter ? { pauseAfter: true } : { pauseAfter: undefined }),
            ...(nextFlags.manualOnly ? { manualOnly: true } : { manualOnly: undefined }),
            ...(nextFlags.runOnce ? { runOnce: true } : { runOnce: undefined }),
            ...(nextSupervisor ? { supervisor: nextSupervisor } : { supervisor: undefined }),
          }
        : n
    );

    if (body.params && run.paramOverridesByNode && nodeId in run.paramOverridesByNode) {
      const nextOverrides = { ...run.paramOverridesByNode };
      delete nextOverrides[nodeId];
      run.paramOverridesByNode =
        Object.keys(nextOverrides).length > 0 ? nextOverrides : undefined;
    }

    const saved = runs.save(run);
    run.updatedAt = saved.updatedAt;
    broadcast({
      type: 'run:updated',
      payload: { workflowId, run: toRunSummary(run), snapshotUpdated: true },
    });

    let startedSupervisor;
    if (hasSupervisorUpdate) {
      if (nextSupervisor && body.startSupervisor !== false) {
        const updatedDoc = getRunDoc(run)!;
        const liveStates = { ...run.states, ...engine.getWorkflowStates(workflowId, run.id) };
        const activeNodeIds = new Set(
          Object.entries(liveStates)
            .filter(([, st]) => st && st.status !== 'idle')
            .map(([nid]) => nid)
        );
        const anchored = resolveNodeAnchoredSupervisorScope(updatedDoc, nodeId, {
          activeNodeIds,
        });
        const label =
          target.kind === 'root'
            ? deriveSupervisorScopeLabel(updatedDoc, anchored.scopeNodeIds, undefined, nextSupervisor.label)
            : deriveSupervisorScopeLabel(updatedDoc, anchored.scopeNodeIds, [nodeId], nextSupervisor.label);
        try {
          if (supervisors.hasActiveAnchor(workflowId, runId, nodeId)) {
            startedSupervisor = supervisors.updateActiveAnchorConfig(
              workflowId,
              runId,
              nodeId,
              nextSupervisor,
              {
                scopeNodeIds: anchored.scopeNodeIds,
                contextNodeIds: anchored.contextNodeIds,
                label,
              }
            );
          } else {
            startedSupervisor = await supervisors.start(workflowId, runId, nextSupervisor, {
              fresh: true,
              anchorNodeId: anchored.anchorNodeId,
              scopeNodeIds: anchored.scopeNodeIds,
              contextNodeIds: anchored.contextNodeIds,
              label,
              initialTrigger: {
                id: createId('trg'),
                kind: 'manual_attach',
                timestamp: new Date().toISOString(),
                nodeId: target.kind === 'tool' ? nodeId : undefined,
                nodeTitle: target.kind === 'tool' ? nextTitle : undefined,
                summary: nextSupervisor.goal
                  ? `节点「${nextTitle}」挂载监工 · 目标：${nextSupervisor.goal}`
                  : `节点「${nextTitle}」挂载监工，接管后续子节点`,
              },
            });
          }
        } catch (err) {
          return c.json(
            { error: err instanceof Error ? err.message : String(err), run },
            400
          );
        }
      } else if (!nextSupervisor) {
        await supervisors.stopByAnchor(workflowId, runId, nodeId, { nextStatus: 'stopped' });
      }
    }

    if (body.autoRun && target.kind === 'tool') {
      const updatedDoc = getRunDoc(run)!;
      void engine
        .runNode(updatedDoc, nodeId, {
          runId: run.id,
          inputs: run.inputs,
        })
        .catch(() => {});
    }

    return c.json({
      run,
      ...(startedSupervisor ? { supervisor: startedSupervisor } : {}),
      sessions: supervisors.listSessions(workflowId, runId),
      activeSupervisorIds: supervisors.getActiveSupervisorIds(workflowId, runId),
    });
  });

  app.post('/api/workflows/:id/runs/:runId/nodes/batch-update', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const editable = getEditableRun(workflowId, runId);
    if ('error' in editable) {
      return c.json({ error: editable.error }, editable.status);
    }
    const { run } = editable;
    const body = (await c.req.json().catch(() => ({}))) as {
      nodeIds?: unknown;
      manualOnly?: boolean;
      runOnce?: boolean;
      pauseAfter?: boolean;
    };
    const rawIds = Array.isArray(body.nodeIds)
      ? body.nodeIds.filter((id): id is string => typeof id === 'string')
      : [];
    const targetIds = new Set(rawIds);
    if (targetIds.size === 0) {
      return c.json({ error: 'No nodes specified' }, 400);
    }

    run.snapshot!.nodes = run.snapshot!.nodes.map((n) => {
      if (n.kind !== 'tool' || !targetIds.has(n.id)) return n;
      const nextPauseAfter =
        body.pauseAfter !== undefined ? Boolean(body.pauseAfter) : n.pauseAfter;
      const nextFlags = resolveNextExecutionFlags(n, {
        manualOnly: body.manualOnly,
        runOnce: body.runOnce,
      });
      return {
        ...n,
        ...(nextPauseAfter ? { pauseAfter: true } : { pauseAfter: undefined }),
        ...(nextFlags.manualOnly ? { manualOnly: true } : { manualOnly: undefined }),
        ...(nextFlags.runOnce ? { runOnce: true } : { runOnce: undefined }),
      };
    });

    const updatedDoc = getRunDoc(run);
    run.status = computeRunStatus(updatedDoc, run.states, run.includedNodeIds);
    const saved = runs.save(run);
    run.updatedAt = saved.updatedAt;
    broadcast({
      type: 'run:updated',
      payload: { workflowId, run: toRunSummary(run), snapshotUpdated: true },
    });
    return c.json({ run });
  });

  app.post('/api/workflows/:id/runs/:runId/nodes/batch-delete', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const editable = getEditableRun(workflowId, runId);
    if ('error' in editable) {
      return c.json({ error: editable.error }, editable.status);
    }
    const { run, runDoc } = editable;

    const body = (await c.req.json().catch(() => ({}))) as {
      nodeIds?: unknown;
      cleanup?: boolean;
      force?: boolean;
    };
    const rawIds = Array.isArray(body.nodeIds)
      ? body.nodeIds.filter((id): id is string => typeof id === 'string')
      : [];

    const toRemove = collectSubtreesIds(runDoc, rawIds);
    if (toRemove.size === 0) {
      return c.json({ run, deletedIds: [] });
    }

    if (body.cleanup) {
      const cleanupRes = await engine.cleanupNodes(runDoc, {
        runId: run.id,
        inputs: run.inputs,
        paramOverridesByNode: run.paramOverridesByNode,
        nodeIds: Array.from(toRemove),
        force: Boolean(body.force),
      });
      run.states = { ...run.states, ...cleanupRes.states };
      runs.save(run);
      broadcast({
        type: 'run:updated',
        payload: { workflowId, run: toRunSummary(run) },
      });
      if (cleanupRes.needsForce && !body.force) {
        return c.json(
          {
            error: '存在未保存改动，需要确认强制清理',
            needsForce: true,
            blockedNodes: cleanupRes.blockedNodes,
            failedNodes: cleanupRes.failedNodes,
            cleanedNodeIds: cleanupRes.cleanedNodeIds,
          },
          409
        );
      }
      if (!cleanupRes.ok && !body.force && cleanupRes.failedNodes.length > 0) {
        return c.json(
          {
            error: cleanupRes.failedNodes[0].error || '资源清理失败',
            needsForce: false,
            blockedNodes: cleanupRes.blockedNodes,
            failedNodes: cleanupRes.failedNodes,
            cleanedNodeIds: cleanupRes.cleanedNodeIds,
          },
          409
        );
      }
    }

    await Promise.all(
      Array.from(toRemove).map((id) => engine.stopNode(workflowId, id, run.id))
    );
    for (const id of toRemove) {
      engine.clearNodeState(workflowId, id, run.id);
      delete run.states[id];
      if (run.paramOverridesByNode && id in run.paramOverridesByNode) {
        delete run.paramOverridesByNode[id];
      }
    }
    if (run.paramOverridesByNode && Object.keys(run.paramOverridesByNode).length === 0) {
      run.paramOverridesByNode = undefined;
    }

    run.snapshot!.nodes = run.snapshot!.nodes.filter((n) => !toRemove.has(n.id));
    if (run.includedNodeIds) {
      const nextIncluded = run.includedNodeIds.filter((id) => !toRemove.has(id));
      run.includedNodeIds = nextIncluded.length > 0 ? nextIncluded : undefined;
    }
    const updatedDoc = getRunDoc(run);
    run.status = computeRunStatus(updatedDoc, run.states, run.includedNodeIds);
    if (run.status === 'success' || run.status === 'failed' || run.status === 'stopped') {
      run.endedAt = run.endedAt || new Date().toISOString();
    } else {
      run.endedAt = undefined;
    }
    const saved = runs.save(run);
    run.updatedAt = saved.updatedAt;
    broadcast({
      type: 'run:updated',
      payload: { workflowId, run: toRunSummary(run), snapshotUpdated: true },
    });
    return c.json({ run, deletedIds: Array.from(toRemove) });
  });

  app.post('/api/workflows/:id/runs/:runId/nodes/paste', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const editable = getEditableRun(workflowId, runId);
    if ('error' in editable) {
      return c.json({ error: editable.error }, editable.status);
    }
    const { run, runDoc } = editable;

    const body = (await c.req.json().catch(() => ({}))) as {
      parentId?: string;
      nodes?: ClipboardNodeInput[];
    };

    const parentId = typeof body.parentId === 'string' ? body.parentId : '';
    const parent = runDoc.nodes.find((n) => n.id === parentId);
    if (!parent) {
      return c.json({ error: `Parent node not found: ${parentId}` }, 404);
    }

    if (!Array.isArray(body.nodes) || body.nodes.length === 0) {
      return c.json({ error: 'No nodes provided to paste' }, 400);
    }

    const allTools = await registry.listTools();
    const fallbackTitleByToolId = new Map(
      allTools.map((t) => [t.manifest.id, t.manifest.name])
    );

    const { nodes, pastedRootIds, pastedNodes } = instantiatePastedSubtrees(
      runDoc,
      parent.id,
      body.nodes,
      fallbackTitleByToolId
    );

    if (pastedNodes.length === 0) {
      return c.json({ error: 'No valid tool nodes to paste' }, 400);
    }

    run.snapshot!.nodes = nodes;
    const updatedDoc = getRunDoc(run)!;
    const autoNodes = collectAutoAddedNodes(updatedDoc, parent.id, pastedNodes);
    syncAddedNodesIntoRunIncluded(run, parent.id, autoNodes);
    const saved = runs.save(run);
    run.updatedAt = saved.updatedAt;
    broadcast({
      type: 'run:updated',
      payload: { workflowId, run: toRunSummary(run), snapshotUpdated: true },
    });
    syncAddedNodesWithActiveSupervisors(run, updatedDoc, parent.id, autoNodes);
    return c.json({ run, pastedRootIds, pastedNodes }, 201);
  });

  app.delete('/api/workflows/:id/runs/:runId/nodes/:nodeId', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const nodeId = c.req.param('nodeId');
    if (nodeId === 'root') {
      return c.json({ error: 'Cannot delete root node' }, 400);
    }
    const editable = getEditableRun(workflowId, runId);
    if ('error' in editable) {
      return c.json({ error: editable.error }, editable.status);
    }
    const { run, runDoc } = editable;

    const cleanup = c.req.query('cleanup') === '1' || c.req.query('cleanup') === 'true';
    const force = c.req.query('force') === '1' || c.req.query('force') === 'true';

    const toRemove = collectSubtreeIds(runDoc, nodeId);

    if (cleanup) {
      const cleanupRes = await engine.cleanupNodes(runDoc, {
        runId: run.id,
        inputs: run.inputs,
        paramOverridesByNode: run.paramOverridesByNode,
        nodeIds: Array.from(toRemove),
        force,
      });
      run.states = { ...run.states, ...cleanupRes.states };
      runs.save(run);
      broadcast({
        type: 'run:updated',
        payload: { workflowId, run: toRunSummary(run) },
      });
      if (cleanupRes.needsForce && !force) {
        return c.json(
          {
            error: '存在未保存改动，需要确认强制清理',
            needsForce: true,
            blockedNodes: cleanupRes.blockedNodes,
            failedNodes: cleanupRes.failedNodes,
            cleanedNodeIds: cleanupRes.cleanedNodeIds,
          },
          409
        );
      }
      if (!cleanupRes.ok && !force && cleanupRes.failedNodes.length > 0) {
        return c.json(
          {
            error: cleanupRes.failedNodes[0].error || '资源清理失败',
            needsForce: false,
            blockedNodes: cleanupRes.blockedNodes,
            failedNodes: cleanupRes.failedNodes,
            cleanedNodeIds: cleanupRes.cleanedNodeIds,
          },
          409
        );
      }
    }

    await Promise.all(
      Array.from(toRemove).map((id) => engine.stopNode(workflowId, id, run.id))
    );
    for (const id of toRemove) {
      engine.clearNodeState(workflowId, id, run.id);
      delete run.states[id];
      if (run.paramOverridesByNode && id in run.paramOverridesByNode) {
        delete run.paramOverridesByNode[id];
      }
    }
    if (run.paramOverridesByNode && Object.keys(run.paramOverridesByNode).length === 0) {
      run.paramOverridesByNode = undefined;
    }

    run.snapshot!.nodes = run.snapshot!.nodes.filter((n) => !toRemove.has(n.id));
    if (run.includedNodeIds) {
      const nextIncluded = run.includedNodeIds.filter((id) => !toRemove.has(id));
      run.includedNodeIds = nextIncluded.length > 0 ? nextIncluded : undefined;
    }
    const updatedDoc = getRunDoc(run);
    run.status = computeRunStatus(updatedDoc, run.states, run.includedNodeIds);
    if (run.status === 'success' || run.status === 'failed' || run.status === 'stopped') {
      run.endedAt = run.endedAt || new Date().toISOString();
    } else {
      run.endedAt = undefined;
    }
    const saved = runs.save(run);
    run.updatedAt = saved.updatedAt;
    broadcast({
      type: 'run:updated',
      payload: { workflowId, run: toRunSummary(run), snapshotUpdated: true },
    });
    return c.json({ run, deletedIds: Array.from(toRemove) });
  });

  app.delete('/api/workflows/:id/runs/:runId', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const cleanup = c.req.query('cleanup') === '1' || c.req.query('cleanup') === 'true';
    const force = c.req.query('force') === '1' || c.req.query('force') === 'true';

    if (cleanup) {
      const blueprintDoc = store.load(workflowId);
      const run = getOrLoadRun(workflowId, runId);
      const doc = run ? getRunDoc(run, blueprintDoc) : undefined;
      if (doc && run) {
        const cleanupRes = await engine.cleanupRun(doc, runId, {
          inputs: run.inputs,
          paramOverridesByNode: run.paramOverridesByNode,
          force,
        });
        run.states = { ...run.states, ...cleanupRes.states };
        run.status = computeRunStatus(doc, run.states, run.includedNodeIds);
        runs.save(run);
        broadcast({
          type: 'run:updated',
          payload: { workflowId, run: toRunSummary(run) },
        });
        if (cleanupRes.needsForce && !force) {
          return c.json(
            {
              error: '存在未保存改动，需要确认强制清理',
              needsForce: true,
              blockedNodes: cleanupRes.blockedNodes,
              failedNodes: cleanupRes.failedNodes,
              cleanedNodeIds: cleanupRes.cleanedNodeIds,
            },
            409
          );
        }
        if (!cleanupRes.ok && !force && cleanupRes.failedNodes.length > 0) {
          return c.json(
            {
              error: cleanupRes.failedNodes[0].error || '资源清理失败',
              needsForce: false,
              blockedNodes: cleanupRes.blockedNodes,
              failedNodes: cleanupRes.failedNodes,
              cleanedNodeIds: cleanupRes.cleanedNodeIds,
            },
            409
          );
        }
      }
    }

    await supervisors.stop(workflowId, runId, { all: true, nextStatus: 'stopped', silent: true });
    clearSupervisorObservedStatuses(workflowId, runId);
    await engine.stopRun(workflowId, runId);
    engine.clearRunStates(workflowId, runId);
    activeRuns.delete(runCacheKey(workflowId, runId));
    const removed = runs.delete(workflowId, runId);
    if (!removed) {
      return c.json({ error: `Run not found: ${runId}` }, 404);
    }
    broadcast({
      type: 'runs:updated',
      payload: { workflowId, deletedRunId: runId },
    });
    return c.json({ ok: true });
  });

  app.post('/api/workflows/:id/runs/:runId/cleanup', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const run = getOrLoadRun(workflowId, runId);
    if (!run) {
      return c.json({ error: `Run not found: ${runId}` }, 404);
    }
    const doc = getRunDoc(run);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      force?: boolean;
      nodeIds?: string[];
    };
    const result = await engine.cleanupNodes(doc, {
      runId: run.id,
      inputs: run.inputs,
      baseContext: run.baseContext,
      paramOverridesByNode: run.paramOverridesByNode,
      nodeIds: Array.isArray(body.nodeIds) ? body.nodeIds : undefined,
      force: Boolean(body.force),
    });
    run.states = { ...run.states, ...result.states };
    run.status = computeRunStatus(doc, run.states, run.includedNodeIds);
    if (run.status === 'success' || run.status === 'failed' || run.status === 'stopped') {
      run.endedAt = run.endedAt || new Date().toISOString();
    }
    runs.save(run);
    broadcast({
      type: 'run:updated',
      payload: { workflowId, run: toRunSummary(run) },
    });
    return c.json(result);
  });

  app.post('/api/workflows/:id/runs/:runId/stop', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const run = getOrLoadRun(workflowId, runId);
    if (!run) {
      return c.json({ error: `Run not found: ${runId}` }, 404);
    }
    await supervisors.stop(workflowId, runId, { all: true, nextStatus: 'stopped' });
    clearSupervisorObservedStatuses(workflowId, runId);
    await engine.stopRun(workflowId, runId);
    const liveStates = engine.getWorkflowStates(workflowId, runId);
    run.states = { ...run.states, ...liveStates };
    run.status = computeRunStatus(getRunDoc(run), run.states, run.includedNodeIds);
    run.endedAt = new Date().toISOString();
    runs.save(run);
    broadcast({
      type: 'run:updated',
      payload: { workflowId, run: toRunSummary(run) },
    });
    return c.json({ ok: true });
  });

  app.post('/api/workflows/:id/runs/:runId/archive', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const run = getOrLoadRun(workflowId, runId);
    if (!run) {
      return c.json({ error: `Run not found: ${runId}` }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as { archived?: boolean };
    const archived = body.archived !== false;

    if (archived) {
      const isLive =
        engine.getActiveRunIds(workflowId).has(runId) ||
        run.status === 'running' ||
        run.status === 'ready';
      if (isLive || supervisors.isRunning(workflowId, runId)) {
        await supervisors.stop(workflowId, runId, { all: true, nextStatus: 'stopped' });
        await engine.stopRun(workflowId, runId);
        const liveStates = engine.getWorkflowStates(workflowId, runId);
        run.states = { ...run.states, ...liveStates };
        run.status = computeRunStatus(getRunDoc(run), run.states, run.includedNodeIds);
        run.endedAt = run.endedAt || new Date().toISOString();
      }
      run.archivedAt = run.archivedAt || new Date().toISOString();
    } else {
      run.archivedAt = undefined;
    }

    const saved = runs.save(run);
    run.updatedAt = saved.updatedAt;
    broadcast({
      type: 'run:updated',
      payload: { workflowId, run: toRunSummary(run) },
    });
    return c.json({ ok: true, run });
  });

  app.post('/api/workflows/:id/runs/:runId/run', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const run = getOrLoadRun(workflowId, runId);
    if (!run) {
      return c.json({ error: `Run not found: ${runId}` }, 404);
    }
    const doc = getRunDoc(run);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      fromNodeId?: string;
      includedNodeIds?: string[];
      reuseCompletedNodeIds?: string[];
      targetNodeIds?: string[];
      supervisor?: Partial<SupervisorConfig>;
    };
    const rawIncluded = Array.isArray(body.includedNodeIds)
      ? body.includedNodeIds.filter((id): id is string => typeof id === 'string')
      : undefined;
    const normalizedIncluded =
      rawIncluded !== undefined ? normalizeIncludedNodeIds(doc, rawIncluded) : undefined;
    const reuseCompletedNodeIds = Array.isArray(body.reuseCompletedNodeIds)
      ? body.reuseCompletedNodeIds.filter((id): id is string => typeof id === 'string')
      : undefined;
    const targetNodeIds = Array.isArray(body.targetNodeIds)
      ? body.targetNodeIds.filter((id): id is string => typeof id === 'string')
      : undefined;

    let runMetaChanged = false;
    if (run.archivedAt) {
      run.archivedAt = undefined;
      runMetaChanged = true;
    }
    if (run.includedNodeIds && normalizedIncluded && normalizedIncluded.length > 0) {
      const merged = normalizeIncludedNodeIds(doc, [...run.includedNodeIds, ...normalizedIncluded]);
      if (merged && merged.length !== run.includedNodeIds.length) {
        run.includedNodeIds = merged;
        runMetaChanged = true;
      }
    }
    if (runMetaChanged) {
      const saved = runs.save(run);
      run.updatedAt = saved.updatedAt;
      broadcast({
        type: 'run:updated',
        payload: { workflowId, run: toRunSummary(run) },
      });
    }

    const effectiveIncluded =
      normalizedIncluded !== undefined
        ? normalizedIncluded
        : run.includedNodeIds
          ? run.includedNodeIds
          : undefined;

    const execScope =
      effectiveIncluded ?? resolveDefaultAutoExecutionScope(doc, body.fromNodeId || 'root');
    const skipAnchorIds = new Set<string>();
    let startedSupervisor;
    if (body.supervisor?.enabled) {
      try {
        const anchorNodeId =
          body.supervisor.anchorNodeId ||
          resolveExecutionAnchor(doc, {
            fromNodeId: body.fromNodeId,
            targetNodeIds,
            includedNodeIds: effectiveIncluded,
          });
        let scopeNodeIds = execScope;
        let contextNodeIds: string[] | undefined;
        if (anchorNodeId) {
          const anchored = resolveNodeAnchoredSupervisorScope(doc, anchorNodeId, {
            ...(effectiveIncluded ? { includedNodeIds: effectiveIncluded } : {}),
          });
          if (anchored.scopeNodeIds.length > 0) {
            scopeNodeIds = anchored.scopeNodeIds;
          }
          if (anchored.contextNodeIds.length > 0) {
            contextNodeIds = anchored.contextNodeIds;
          }
          skipAnchorIds.add(anchorNodeId);
        }
        const label = deriveSupervisorScopeLabel(
          doc,
          scopeNodeIds,
          targetNodeIds,
          body.supervisor.label
        );
        startedSupervisor = await supervisors.start(workflowId, runId, body.supervisor, {
          fresh: true,
          ...(anchorNodeId ? { anchorNodeId } : {}),
          scopeNodeIds,
          ...(contextNodeIds ? { contextNodeIds } : {}),
          label,
        });
      } catch (err) {
        return c.json(
          { error: err instanceof Error ? err.message : String(err) },
          400
        );
      }
    }

    const disablePresetSupervisors =
      body.supervisor?.disablePresetSupervisors === true ||
      (body.supervisor?.mode === 'external' && body.supervisor?.disablePresetSupervisors !== false);
    if (!disablePresetSupervisors) {
      try {
        const presetSpawned = await spawnPresetNodeSupervisors(doc, run, {
          execScope,
          includedNodeIds: effectiveIncluded,
          reuseCompletedNodeIds,
          skipAnchorIds,
        });
        if (!startedSupervisor && presetSpawned.length > 0) {
          startedSupervisor = presetSpawned[presetSpawned.length - 1];
        }
      } catch (err) {
        return c.json(
          { error: err instanceof Error ? err.message : String(err) },
          400
        );
      }
    }

    void engine
      .runWorkflow(doc, {
        runId: run.id,
        inputs: run.inputs,
        baseContext: run.baseContext,
        paramOverridesByNode: run.paramOverridesByNode,
        fromNodeId: body.fromNodeId,
        ...(effectiveIncluded ? { includedNodeIds: effectiveIncluded } : {}),
        ...(reuseCompletedNodeIds?.length ? { reuseCompletedNodeIds } : {}),
        keepDaemons: true,
        resolveDoc: makeRunDocResolver(workflowId, run.id),
        resolveIncludedNodeIds: makeRunIncludedResolver(workflowId, run.id, {
          explicitIncluded: normalizedIncluded,
        }),
      })
      .catch(() => {});

    return c.json({ ok: true, ...(startedSupervisor ? { supervisor: startedSupervisor } : {}) });
  });

  app.post('/api/workflows/:id/runs/:runId/nodes/:nodeId/quick-run', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const parentNodeId = c.req.param('nodeId');
    const run = getOrLoadRun(workflowId, runId);
    if (!run) {
      return c.json({ error: `Run not found: ${runId}` }, 404);
    }
    const doc = getRunDoc(run);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }
    const parent = doc.nodes.find((n) => n.id === parentNodeId);
    if (!parent) {
      return c.json({ error: `Parent node not found: ${parentNodeId}` }, 404);
    }

    const body = (await c.req.json().catch(() => ({}))) as {
      toolId?: string;
      params?: Record<string, unknown>;
      name?: string;
    };
    if (!body.toolId || typeof body.toolId !== 'string') {
      return c.json({ error: 'toolId is required' }, 400);
    }

    const allTools = await registry.listTools();
    const toolsById = new Map(allTools.map((t) => [t.manifest.id, t.manifest]));
    const liveStates = { ...run.states, ...engine.getWorkflowStates(workflowId, run.id) };
    const effectiveInputs = resolveWorkflowInputs(doc, run.inputs);
    const parentContext = resolveNodeContext(
      doc,
      parent.id,
      toolsById,
      true,
      liveStates,
      effectiveInputs,
      run.baseContext
    );

    const res = await startContextualQuickRun({
      toolId: body.toolId,
      params: body.params,
      name: typeof body.name === 'string' ? body.name : undefined,
      baseContext: parentContext,
      inputs: effectiveInputs,
      origin: {
        workflowId,
        workflowName: doc.name,
        runId: run.id,
        parentNodeId: parent.id,
        parentNodeTitle: liveStates[parent.id]?.resolvedTitle || parent.resolvedTitle || parent.title,
      },
    });
    if ('error' in res) {
      return c.json({ error: res.error }, res.status);
    }
    return c.json({ toolRun: res.toolRun }, 201);
  });

  app.post('/api/workflows/:id/runs/:runId/nodes/:nodeId/run', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const nodeId = c.req.param('nodeId');
    const run = getOrLoadRun(workflowId, runId);
    if (!run) {
      return c.json({ error: `Run not found: ${runId}` }, 404);
    }
    const doc = getRunDoc(run);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      paramOverrides?: Record<string, unknown>;
      cascade?: boolean;
      includedNodeIds?: string[];
      supervisor?: Partial<SupervisorConfig>;
    };
    const rawIncluded = Array.isArray(body.includedNodeIds)
      ? body.includedNodeIds.filter((id): id is string => typeof id === 'string')
      : undefined;
    const explicitIncluded =
      rawIncluded !== undefined ? normalizeIncludedNodeIds(doc, rawIncluded) : undefined;
    const mergedNodeOverrides =
      body.paramOverrides && typeof body.paramOverrides === 'object' && !Array.isArray(body.paramOverrides)
        ? {
            ...(run.paramOverridesByNode?.[nodeId] || {}),
            ...body.paramOverrides,
          }
        : run.paramOverridesByNode?.[nodeId];
    const mergedOverridesByNode = mergedNodeOverrides
      ? {
          ...(run.paramOverridesByNode || {}),
          [nodeId]: mergedNodeOverrides,
        }
      : run.paramOverridesByNode;
    if (run.archivedAt) {
      run.archivedAt = undefined;
      const saved = runs.save(run);
      run.updatedAt = saved.updatedAt;
      broadcast({
        type: 'run:updated',
        payload: { workflowId, run: toRunSummary(run) },
      });
    }
    const nodeExecScope = body.cascade
      ? resolveNodeAnchoredSupervisorScope(doc, nodeId, {
          ...(explicitIncluded ? { includedNodeIds: explicitIncluded } : {}),
        }).scopeNodeIds
      : [nodeId];
    const skipAnchorIds = new Set<string>();
    let startedSupervisor;
    if (body.supervisor?.enabled) {
      try {
        const anchorNodeId = body.supervisor.anchorNodeId || nodeId;
        const contextNodeIds = getAncestorToolIds(doc, anchorNodeId).filter(
          (id) => !nodeExecScope.includes(id)
        );
        const label = deriveSupervisorScopeLabel(
          doc,
          nodeExecScope,
          [nodeId],
          body.supervisor.label
        );
        skipAnchorIds.add(anchorNodeId);
        startedSupervisor = await supervisors.start(workflowId, runId, body.supervisor, {
          fresh: true,
          anchorNodeId,
          scopeNodeIds: nodeExecScope,
          ...(contextNodeIds.length > 0 ? { contextNodeIds } : {}),
          label,
        });
      } catch (err) {
        return c.json(
          { error: err instanceof Error ? err.message : String(err) },
          400
        );
      }
    }
    const callerSupervisorId =
      c.req.query('supervisorId')?.trim() ||
      c.req.header('x-tmind-supervisor-id')?.trim() ||
      undefined;
    const isCallerActiveSupervisor = Boolean(
      callerSupervisorId && supervisors.isRunning(workflowId, runId, callerSupervisorId)
    );
    if (isCallerActiveSupervisor && callerSupervisorId) {
      supervisors.touchHeartbeat(workflowId, runId, callerSupervisorId);
    }
    const presetIncludedForNode = body.cascade
      ? (explicitIncluded ?? normalizeIncludedNodeIds(doc, nodeExecScope))
      : normalizeIncludedNodeIds(doc, nodeExecScope);
    if (!isCallerActiveSupervisor) {
      try {
        const presetSpawned = await spawnPresetNodeSupervisors(doc, run, {
          execScope: nodeExecScope,
          includedNodeIds: presetIncludedForNode,
          skipAnchorIds,
        });
        if (!startedSupervisor && presetSpawned.length > 0) {
          startedSupervisor = presetSpawned[presetSpawned.length - 1];
        }
      } catch (err) {
        return c.json(
          { error: err instanceof Error ? err.message : String(err) },
          400
        );
      }
    }
    if (body.cascade) {
      const scopedIncluded =
        explicitIncluded ??
        (run.includedNodeIds && run.includedNodeIds.includes(nodeId)
          ? run.includedNodeIds
          : undefined);
      void engine
        .runWorkflow(doc, {
          runId: run.id,
          inputs: run.inputs,
          baseContext: run.baseContext,
          fromNodeId: nodeId,
          ...(scopedIncluded ? { includedNodeIds: scopedIncluded } : {}),
          paramOverridesByNode: mergedOverridesByNode,
          keepDaemons: true,
          resolveDoc: makeRunDocResolver(workflowId, run.id),
          resolveIncludedNodeIds: makeRunIncludedResolver(workflowId, run.id, {
            explicitIncluded,
            ...(isCallerActiveSupervisor ? { callerSupervisorId } : {}),
          }),
        })
        .catch(() => {});
    } else {
      void engine
        .runNode(doc, nodeId, {
          runId: run.id,
          inputs: run.inputs,
          baseContext: run.baseContext,
          paramOverrides: mergedNodeOverrides,
        })
        .then((outcome) => {
          if (supervisors.isRunning(workflowId, run.id)) {
            supervisors.enqueueTrigger(
              workflowId,
              run.id,
              {
                kind: 'run:settled',
                nodeId,
                summary: `节点执行阶段性结束 (status=${outcome.status})`,
                detail: { status: outcome.status, executedNodeIds: [nodeId] },
              },
              { matchNodeIds: [nodeId] }
            );
          }
        })
        .catch(() => {});
    }
    return c.json({ ok: true, ...(startedSupervisor ? { supervisor: startedSupervisor } : {}) });
  });

  app.post('/api/workflows/:id/runs/:runId/nodes/:nodeId/continue', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const nodeId = c.req.param('nodeId');
    const run = getOrLoadRun(workflowId, runId);
    if (!run) {
      return c.json({ error: `Run not found: ${runId}` }, 404);
    }
    const doc = getRunDoc(run);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      includedNodeIds?: string[];
      summary?: string;
      output?: string;
      context?: Record<string, string>;
      externalUrl?: string;
    };
    const rawIncluded = Array.isArray(body.includedNodeIds)
      ? body.includedNodeIds.filter((id): id is string => typeof id === 'string')
      : undefined;
    const explicitIncluded =
      rawIncluded !== undefined ? normalizeIncludedNodeIds(doc, rawIncluded) : undefined;
    const completion =
      body.summary || body.output || body.context || body.externalUrl
        ? {
            ...(typeof body.summary === 'string' && body.summary.trim()
              ? { summary: body.summary.trim() }
              : {}),
            ...(typeof body.output === 'string' && body.output.trim()
              ? { output: body.output.trim() }
              : {}),
            ...(body.context && typeof body.context === 'object' && !Array.isArray(body.context)
              ? { context: body.context }
              : {}),
            ...(typeof body.externalUrl === 'string' && body.externalUrl.trim()
              ? { externalUrl: body.externalUrl.trim() }
              : {}),
          }
        : undefined;
    const current = engine.getNodeState(workflowId, nodeId, run.id);
    if (current?.status === 'running') {
      return c.json({ error: 'Node is currently running' }, 409);
    }
    if (run.archivedAt) {
      run.archivedAt = undefined;
      const saved = runs.save(run);
      run.updatedAt = saved.updatedAt;
      broadcast({
        type: 'run:updated',
        payload: { workflowId, run: toRunSummary(run) },
      });
    }
    const callerSupervisorId =
      c.req.query('supervisorId')?.trim() ||
      c.req.header('x-tmind-supervisor-id')?.trim() ||
      undefined;
    const isCallerActiveSupervisor = Boolean(
      callerSupervisorId && supervisors.isRunning(workflowId, runId, callerSupervisorId)
    );
    const callerSession = callerSupervisorId
      ? supervisors.getSession(workflowId, runId, callerSupervisorId)
      : undefined;
    const isHandoffSupervisorFinishing = Boolean(
      isCallerActiveSupervisor && callerSession?.handoffNodeId === nodeId
    );
    const scopedIncluded =
      (isHandoffSupervisorFinishing ? undefined : explicitIncluded) ??
      (run.includedNodeIds && run.includedNodeIds.includes(nodeId)
        ? run.includedNodeIds
        : undefined);
    if (isCallerActiveSupervisor && callerSupervisorId) {
      supervisors.touchHeartbeat(workflowId, runId, callerSupervisorId);
    }
    let startedSupervisor;
    if (!isCallerActiveSupervisor || isHandoffSupervisorFinishing) {
      const continueDownstream = resolveNodeAnchoredSupervisorScope(doc, nodeId, {
        ...(scopedIncluded ? { includedNodeIds: scopedIncluded } : {}),
      }).scopeNodeIds.filter((id) => id !== nodeId);
      if (continueDownstream.length > 0) {
        try {
          const presetSpawned = await spawnPresetNodeSupervisors(doc, run, {
            execScope: continueDownstream,
            includedNodeIds:
              scopedIncluded ?? normalizeIncludedNodeIds(doc, [nodeId, ...continueDownstream]),
          });
          if (presetSpawned.length > 0) {
            startedSupervisor = presetSpawned[presetSpawned.length - 1];
          }
        } catch (err) {
          return c.json(
            { error: err instanceof Error ? err.message : String(err) },
            400
          );
        }
      }
    }
    void engine
      .continueFromNode(doc, nodeId, {
        runId: run.id,
        inputs: run.inputs,
        baseContext: run.baseContext,
        ...(scopedIncluded ? { includedNodeIds: scopedIncluded } : {}),
        paramOverridesByNode: run.paramOverridesByNode,
        keepDaemons: true,
        ...(completion ? { completion } : {}),
        resolveDoc: makeRunDocResolver(workflowId, run.id),
        resolveIncludedNodeIds: makeRunIncludedResolver(workflowId, run.id, {
          explicitIncluded: isHandoffSupervisorFinishing ? undefined : explicitIncluded,
          ...(isCallerActiveSupervisor && !isHandoffSupervisorFinishing
            ? { callerSupervisorId }
            : {}),
        }),
      })
      .catch(() => {});
    return c.json({ ok: true, ...(startedSupervisor ? { supervisor: startedSupervisor } : {}) });
  });

  app.post('/api/workflows/:id/runs/:runId/nodes/:nodeId/stop', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const nodeId = c.req.param('nodeId');
    await engine.stopNode(workflowId, nodeId, runId);
    return c.json({ ok: true });
  });

  app.post('/api/workflows/:id/runs/:runId/nodes/:nodeId/follow-up', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const nodeId = c.req.param('nodeId');
    const run = getOrLoadRun(workflowId, runId);
    if (!run) {
      return c.json({ error: `Run not found: ${runId}` }, 404);
    }
    const doc = getRunDoc(run);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }

    const body = (await c.req.json().catch(() => ({}))) as {
      input?: string;
      targetTreeNode?: TreeFollowUpTarget;
      continueOnSuccess?: boolean;
      includedNodeIds?: string[];
    };
    const rawIncluded = Array.isArray(body.includedNodeIds)
      ? body.includedNodeIds.filter((id): id is string => typeof id === 'string')
      : undefined;
    const explicitIncluded =
      rawIncluded !== undefined ? normalizeIncludedNodeIds(doc, rawIncluded) : undefined;
    const input = typeof body.input === 'string' ? body.input.trim() : '';
    if (!input) {
      return c.json({ error: 'Follow-up input is required' }, 400);
    }
    const targetTreeNode = normalizeTargetTreeNode(body.targetTreeNode);

    const current = engine.getNodeState(workflowId, nodeId, run.id);
    if (current?.status === 'running') {
      return c.json({ error: 'Node is currently running' }, 409);
    }

    try {
      await engine.assertCanFollowUp(doc, nodeId, {
        runId: run.id,
        inputs: run.inputs,
        baseContext: run.baseContext,
      });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        400
      );
    }

    if (run.archivedAt) {
      run.archivedAt = undefined;
      const saved = runs.save(run);
      run.updatedAt = saved.updatedAt;
      broadcast({
        type: 'run:updated',
        payload: { workflowId, run: toRunSummary(run) },
      });
    }

    const scopedIncluded =
      explicitIncluded ??
      (run.includedNodeIds && run.includedNodeIds.includes(nodeId)
        ? run.includedNodeIds
        : undefined);
    const continueOnSuccess =
      typeof body.continueOnSuccess === 'boolean' ? body.continueOnSuccess : true;
    const callerSupervisorId =
      c.req.query('supervisorId')?.trim() ||
      c.req.header('x-tmind-supervisor-id')?.trim() ||
      undefined;
    const isCallerActiveSupervisor = Boolean(
      callerSupervisorId && supervisors.isRunning(workflowId, runId, callerSupervisorId)
    );
    if (isCallerActiveSupervisor && callerSupervisorId) {
      supervisors.touchHeartbeat(workflowId, runId, callerSupervisorId);
    }
    const followUpExecScope = continueOnSuccess
      ? resolveNodeAnchoredSupervisorScope(doc, nodeId, {
          ...(scopedIncluded ? { includedNodeIds: scopedIncluded } : {}),
        }).scopeNodeIds
      : [nodeId];
    const isActiveContextOnlyCall =
      !continueOnSuccess && supervisors.isContextNodeOfActiveSupervisor(workflowId, runId, nodeId);
    let startedSupervisor;
    if (!isCallerActiveSupervisor && !isActiveContextOnlyCall) {
      try {
        const presetSpawned = await spawnPresetNodeSupervisors(doc, run, {
          execScope: followUpExecScope,
          includedNodeIds: scopedIncluded ?? normalizeIncludedNodeIds(doc, followUpExecScope),
        });
        if (presetSpawned.length > 0) {
          startedSupervisor = presetSpawned[presetSpawned.length - 1];
        }
      } catch (err) {
        return c.json(
          { error: err instanceof Error ? err.message : String(err) },
          400
        );
      }
    }
    void engine
      .followUpNode(doc, nodeId, input, {
        runId: run.id,
        inputs: run.inputs,
        baseContext: run.baseContext,
        paramOverrides: run.paramOverridesByNode?.[nodeId],
        paramOverridesByNode: run.paramOverridesByNode,
        ...(scopedIncluded ? { includedNodeIds: scopedIncluded } : {}),
        continueOnSuccess,
        keepDaemons: true,
        ...(targetTreeNode ? { targetTreeNode } : {}),
        resolveDoc: makeRunDocResolver(workflowId, run.id),
        resolveIncludedNodeIds: makeRunIncludedResolver(workflowId, run.id, {
          explicitIncluded,
          ...(isCallerActiveSupervisor ? { callerSupervisorId } : {}),
        }),
      })
      .then((outcome) => {
        if (
          supervisors.isRunning(workflowId, run.id) &&
          (continueOnSuccess || (!isCallerActiveSupervisor && !isActiveContextOnlyCall))
        ) {
          supervisors.enqueueTrigger(
            workflowId,
            run.id,
            {
              kind: 'run:settled',
              nodeId,
              summary: `追问执行阶段性结束 (status=${outcome.status})`,
              detail: { status: outcome.status, executedNodeIds: followUpExecScope },
            },
            { matchNodeIds: followUpExecScope }
          );
        }
      })
      .catch(() => {});
    return c.json({ ok: true, ...(startedSupervisor ? { supervisor: startedSupervisor } : {}) });
  });

  // Control Plane & Supervisor APIs
  app.get('/api/workflows/:id/runs/:runId/inspect', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const supervisorId = c.req.query('supervisorId')?.trim() || undefined;
    const run = getOrLoadRun(workflowId, runId);
    if (!run) {
      return c.json({ error: `Run not found: ${runId}` }, 404);
    }
    const blueprintDoc = store.load(workflowId);
    const doc = getRunDoc(run, blueprintDoc);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }
    const allTools = await registry.listTools({ checkAvailability: false });
    const toolsById = new Map(allTools.map((t) => [t.manifest.id, t.manifest]));
    const liveStates = { ...run.states, ...engine.getWorkflowStates(workflowId, runId) };
    const effectiveInputs = resolveWorkflowInputs(doc, run.inputs);
    const selectedSupervisor = supervisors.getSession(workflowId, runId, supervisorId);
    const allSupervisorSessions = supervisors.listSessions(workflowId, runId);
    const scopeNodeIds =
      supervisorId && selectedSupervisor?.scopeNodeIds?.length
        ? supervisors.getEffectiveScopeNodeIds(workflowId, runId, selectedSupervisor.id) ??
          selectedSupervisor.scopeNodeIds
        : undefined;
    const scopeSet = scopeNodeIds ? new Set(scopeNodeIds) : undefined;
    const contextNodeIds =
      supervisorId && selectedSupervisor?.contextNodeIds?.length
        ? selectedSupervisor.contextNodeIds.filter((id) => !scopeSet?.has(id))
        : undefined;
    const contextSet = contextNodeIds ? new Set(contextNodeIds) : undefined;
    const visibleDocNodes = scopeSet
      ? doc.nodes.filter(
          (n) => n.kind === 'root' || scopeSet.has(n.id) || Boolean(contextSet?.has(n.id))
        )
      : doc.nodes;

    const nodes = visibleDocNodes.map((node) => {
      const manifest = node.toolId ? toolsById.get(node.toolId) : undefined;
      const st = liveStates[node.id];
      const resolvedContext =
        node.kind === 'tool'
          ? resolveNodeContext(
              doc,
              node.id,
              toolsById,
              true,
              liveStates,
              effectiveInputs,
              run.baseContext
            )
          : run.baseContext
            ? { ...run.baseContext }
            : {};
      const supportsFollowUp = Boolean(manifest?.followUp?.command);
      const requiredKeys = manifest?.followUp?.requiresContext || [];
      const canFollowUpNow =
        supportsFollowUp &&
        st?.status !== 'running' &&
        (requiredKeys.length > 0
          ? requiredKeys.every((k) => Boolean(resolvedContext[k]))
          : Boolean(st));

      let treeViewSummary:
        | {
            filePath: string;
            stats: ReturnType<typeof readTreeViewFile>['stats'];
            selectable: boolean;
            failedItems: ReturnType<typeof collectFailedTreeLeaves>;
          }
        | undefined;
      const treeFile =
        st?.treeViewFile ||
        st?.resolvedContext?.treeViewFile ||
        (manifest?.treeViewFile ? resolvedContext.treeViewFile : undefined);
      if (treeFile) {
        const readRes = readTreeViewFile(treeFile);
        if (readRes.exists && readRes.tree) {
          treeViewSummary = {
            filePath: treeFile,
            stats: readRes.stats,
            selectable: Boolean(manifest?.treeViewSelectable),
            failedItems: collectFailedTreeLeaves(readRes.tree.root),
          };
        }
      }

      const rawOutput = st?.output || '';
      return {
        id: node.id,
        parentId: node.parentId,
        kind: node.kind,
        toolId: node.toolId,
        title: node.title,
        resolvedTitle: st?.resolvedTitle,
        pauseAfter: Boolean(node.pauseAfter),
        manualOnly: Boolean(node.manualOnly),
        runOnce: Boolean(node.runOnce && !node.manualOnly),
        ...(scopeSet
          ? {
              supervisorRole:
                node.kind === 'root'
                  ? 'root'
                  : scopeSet.has(node.id)
                    ? 'scope'
                    : contextSet?.has(node.id)
                      ? 'context'
                      : undefined,
            }
          : {}),
        ...(manifest
          ? {
              toolName: manifest.name,
              description: manifest.description,
              mode: manifest.mode,
              capabilities: manifest.capabilities || [],
              allowSupervisorContinue: manifest.allowSupervisorContinue !== false,
            }
          : {}),
        supportsFollowUp,
        ...(manifest?.followUp?.placeholder
          ? { followUpHint: manifest.followUp.placeholder }
          : {}),
        canFollowUpNow,
        status: st?.status || (node.kind === 'root' ? 'success' : 'idle'),
        ...(st?.waitingReason ? { waitingReason: st.waitingReason } : {}),
        ...(st?.handoffInstruction ? { handoffInstruction: st.handoffInstruction } : {}),
        ...(st?.attemptCount ? { attemptCount: st.attemptCount } : {}),
        ...(st?.stalledAt ? { stalledAt: st.stalledAt } : {}),
        ...(st?.exitCode !== undefined ? { exitCode: st.exitCode } : {}),
        ...(st?.error ? { error: st.error } : {}),
        ...(st?.cwd ? { cwd: st.cwd } : resolvedContext.cwd ? { cwd: resolvedContext.cwd } : {}),
        ...(st?.externalUrl ? { externalUrl: st.externalUrl } : {}),
        ...(st?.startedAt ? { startedAt: st.startedAt } : {}),
        ...(st?.endedAt ? { endedAt: st.endedAt } : {}),
        resolvedContext,
        ...(treeViewSummary ? { treeViewSummary } : {}),
        ...(rawOutput ? { outputTail: readTailLines(rawOutput, 40).slice(-2500) } : {}),
      };
    });

    return c.json({
      workflow: {
        id: doc.id,
        name: doc.name,
        ...(doc.note ? { note: doc.note } : {}),
      },
      run: {
        id: run.id,
        name: run.name,
        status: computeRunStatus(doc, liveStates, scopeNodeIds ?? run.includedNodeIds),
        inputs: run.inputs,
        ...(run.baseContext && Object.keys(run.baseContext).length > 0
          ? { baseContext: run.baseContext }
          : {}),
        ...(run.includedNodeIds?.length ? { includedNodeIds: run.includedNodeIds } : {}),
        ...(selectedSupervisor?.anchorNodeId
          ? { anchorNodeId: selectedSupervisor.anchorNodeId }
          : {}),
        ...(selectedSupervisor?.handoffNodeId
          ? { handoffNodeId: selectedSupervisor.handoffNodeId }
          : {}),
        ...(scopeNodeIds?.length ? { scopeNodeIds } : {}),
        ...(contextNodeIds?.length ? { contextNodeIds } : {}),
        startedAt: run.startedAt,
        updatedAt: run.updatedAt,
        ...(run.endedAt ? { endedAt: run.endedAt } : {}),
        supervisor: selectedSupervisor || null,
        ...(allSupervisorSessions.length > 0 ? { supervisors: allSupervisorSessions } : {}),
      },
      nodes,
    });
  });

  app.get('/api/workflows/:id/runs/:runId/nodes/:nodeId/logs', (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const nodeId = c.req.param('nodeId');
    const run = getOrLoadRun(workflowId, runId);
    if (!run) {
      return c.json({ error: `Run not found: ${runId}` }, 404);
    }
    const tailParam = Number.parseInt(c.req.query('tail') || '200', 10);
    const tail = Number.isFinite(tailParam) && tailParam > 0 ? Math.min(2000, tailParam) : 200;
    const state = engine.getNodeState(workflowId, nodeId, runId) || run.states[nodeId];
    if (!state) {
      return c.json({ nodeId, status: 'idle', logs: '' });
    }
    let content = state.output || '';
    const sourceFile =
      state.logFile && fs.existsSync(state.logFile)
        ? state.logFile
        : state.outputFile && fs.existsSync(state.outputFile)
          ? state.outputFile
          : undefined;
    if (sourceFile) {
      try {
        content = fs.readFileSync(sourceFile, 'utf-8');
      } catch {
        // fallback to in-memory output
      }
    }
    return c.json({
      nodeId,
      status: state.status,
      ...(state.exitCode !== undefined ? { exitCode: state.exitCode } : {}),
      ...(state.error ? { error: state.error } : {}),
      ...(state.logFile ? { logFile: state.logFile } : {}),
      ...(state.outputFile ? { outputFile: state.outputFile } : {}),
      logs: readTailLines(content, tail),
    });
  });

  app.get('/api/workflows/:id/runs/:runId/supervisor', (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const supervisorId = c.req.query('supervisorId')?.trim() || undefined;
    const run = getOrLoadRun(workflowId, runId);
    if (!run) {
      return c.json({ error: `Run not found: ${runId}` }, 404);
    }
    supervisors.reconcileStaleSessions(workflowId, runId);
    const limitParam = Number.parseInt(c.req.query('limit') || '500', 10);
    const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(2000, limitParam) : 500;
    const state = supervisors.getSession(workflowId, runId, supervisorId) || null;
    const resolvedId = state?.id || supervisorId;
    const sessions = supervisors.listSessions(workflowId, runId);
    const activeSupervisorIds = supervisors.getActiveSupervisorIds(workflowId, runId);
    const effectiveScopesById: Record<string, string[]> = {};
    for (const s of sessions) {
      const sid = s.id || 'default';
      const eff = supervisors.getEffectiveScopeNodeIds(workflowId, runId, sid);
      if (eff && eff.length > 0) {
        effectiveScopesById[sid] = eff;
      }
    }
    return c.json({
      state,
      active: resolvedId
        ? supervisors.isRunning(workflowId, runId, resolvedId)
        : activeSupervisorIds.length > 0,
      events: supervisors.listEvents(workflowId, runId, limit, resolvedId),
      sessions,
      activeSupervisorIds,
      effectiveScopesById,
    });
  });

  app.patch('/api/workflows/:id/runs/:runId/supervisor/config', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const run = getOrLoadRun(workflowId, runId);
    if (!run) {
      return c.json({ error: `Run not found: ${runId}` }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as Partial<SupervisorConfig> & {
      supervisorId?: string;
    };
    const supervisorId =
      body.supervisorId ||
      c.req.query('supervisorId')?.trim() ||
      supervisors.getSession(workflowId, runId)?.id;
    if (!supervisorId) {
      return c.json({ error: 'Supervisor session not found' }, 404);
    }
    try {
      const state = supervisors.updateSessionConfig(workflowId, runId, supervisorId, body);
      // Keep anchored node snapshot supervisor preset in sync if present
      if (state.anchorNodeId && run.snapshot) {
        let snapshotChanged = false;
        run.snapshot.nodes = run.snapshot.nodes.map((n) => {
          if (n.id === state.anchorNodeId && n.supervisor?.enabled) {
            snapshotChanged = true;
            return { ...n, supervisor: state.config };
          }
          return n;
        });
        if (snapshotChanged) {
          const saved = runs.save(run);
          run.updatedAt = saved.updatedAt;
          broadcast({
            type: 'run:updated',
            payload: { workflowId, run: toRunSummary(run), snapshotUpdated: true },
          });
        }
      }
      return c.json({
        ok: true,
        state,
        sessions: supervisors.listSessions(workflowId, runId),
        activeSupervisorIds: supervisors.getActiveSupervisorIds(workflowId, runId),
      });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        400
      );
    }
  });

  app.post('/api/workflows/:id/runs/:runId/supervisor/start', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const doc = store.load(workflowId);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }
    const run = getOrLoadRun(workflowId, runId);
    if (!run) {
      return c.json({ error: `Run not found: ${runId}` }, 404);
    }
    const runDoc = getRunDoc(run, doc) || doc;
    const body = (await c.req.json().catch(() => ({}))) as Partial<SupervisorConfig> & {
      supervisorId?: string;
      fresh?: boolean;
      resetBudget?: boolean;
      targetNodeIds?: string[];
    };
    const validToolIds = new Set(
      runDoc.nodes.filter((n) => n.kind === 'tool').map((n) => n.id)
    );
    const anchorNodeId =
      typeof body.anchorNodeId === 'string' &&
      runDoc.nodes.some((n) => n.id === body.anchorNodeId)
        ? body.anchorNodeId
        : undefined;
    const explicitScope = Array.isArray(body.scopeNodeIds)
      ? body.scopeNodeIds.filter((id): id is string => typeof id === 'string' && validToolIds.has(id))
      : undefined;
    const targetNodeIds = Array.isArray(body.targetNodeIds)
      ? body.targetNodeIds.filter((id): id is string => typeof id === 'string' && validToolIds.has(id))
      : undefined;

    let effectiveScope: string[] | undefined;
    let effectiveContext: string[] | undefined;
    if (anchorNodeId) {
      const liveStates = { ...run.states, ...engine.getWorkflowStates(workflowId, run.id) };
      const activeNodeIds = new Set(
        Object.entries(liveStates)
          .filter(([, st]) => st && st.status !== 'idle')
          .map(([nid]) => nid)
      );
      const anchored = resolveNodeAnchoredSupervisorScope(runDoc, anchorNodeId, {
        ...(explicitScope && explicitScope.length > 0
          ? { includedNodeIds: explicitScope }
          : { activeNodeIds }),
      });
      effectiveScope = anchored.scopeNodeIds;
      effectiveContext = anchored.contextNodeIds.length > 0 ? anchored.contextNodeIds : undefined;
    } else if (explicitScope && explicitScope.length > 0) {
      effectiveScope = explicitScope;
    } else if (body.fresh) {
      effectiveScope = run.includedNodeIds ?? resolveDefaultAutoExecutionScope(runDoc, 'root');
    }

    const label =
      effectiveScope || body.label || anchorNodeId
        ? deriveSupervisorScopeLabel(
            runDoc,
            effectiveScope,
            targetNodeIds || (anchorNodeId && anchorNodeId !== 'root' ? [anchorNodeId] : undefined),
            body.label
          )
        : undefined;
    try {
      const state = await supervisors.start(workflowId, runId, body, {
        ...(body.supervisorId ? { supervisorId: body.supervisorId } : {}),
        ...(body.fresh ? { fresh: true } : {}),
        ...(anchorNodeId ? { anchorNodeId } : {}),
        ...(effectiveScope ? { scopeNodeIds: effectiveScope } : {}),
        ...(effectiveContext ? { contextNodeIds: effectiveContext } : {}),
        ...(label ? { label } : {}),
        resetBudget: Boolean(body.resetBudget),
        initialTrigger: {
          id: createId('trg'),
          kind: 'manual_attach',
          timestamp: new Date().toISOString(),
          summary: body.goal?.trim()
            ? `人工派驻监工接管 · 目标：${body.goal.trim()}`
            : label && label !== '全流程'
              ? `人工派驻监工接管「${label}」`
              : '人工派驻监工接管当前轮次',
        },
      });
      return c.json({
        ok: true,
        state,
        sessions: supervisors.listSessions(workflowId, runId),
        activeSupervisorIds: supervisors.getActiveSupervisorIds(workflowId, runId),
      });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        400
      );
    }
  });

  app.post('/api/workflows/:id/runs/:runId/supervisor/stop', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const run = getOrLoadRun(workflowId, runId);
    if (!run) {
      return c.json({ error: `Run not found: ${runId}` }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      supervisorId?: string;
      all?: boolean;
    };
    const supervisorId = body.supervisorId || c.req.query('supervisorId')?.trim() || undefined;
    await supervisors.stop(workflowId, runId, {
      ...(supervisorId ? { supervisorId } : {}),
      ...(body.all ? { all: true } : {}),
      nextStatus: 'paused',
    });
    const state = supervisors.getSession(workflowId, runId, supervisorId) || null;
    return c.json({
      ok: true,
      state,
      sessions: supervisors.listSessions(workflowId, runId),
      activeSupervisorIds: supervisors.getActiveSupervisorIds(workflowId, runId),
    });
  });

  app.post('/api/workflows/:id/runs/:runId/supervisor/guidance', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const run = getOrLoadRun(workflowId, runId);
    if (!run) {
      return c.json({ error: `Run not found: ${runId}` }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      message?: string;
      supervisorId?: string;
    };
    try {
      const result = await supervisors.sendGuidance(
        workflowId,
        runId,
        body.message || '',
        body.supervisorId
      );
      return c.json({
        ok: true,
        ...result,
        sessions: supervisors.listSessions(workflowId, runId),
        activeSupervisorIds: supervisors.getActiveSupervisorIds(workflowId, runId),
      });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        400
      );
    }
  });

  app.get('/api/workflows/:id/runs/:runId/supervisor/next-trigger', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const supervisorId = c.req.query('supervisorId')?.trim() || undefined;
    const waitMsParam = Number.parseInt(c.req.query('waitMs') || '25000', 10);
    const waitMs = Number.isFinite(waitMsParam) ? waitMsParam : 25000;
    const res = await supervisors.waitForNextTriggers(workflowId, runId, waitMs, supervisorId);
    return c.json(res);
  });

  app.post('/api/workflows/:id/runs/:runId/supervisor/heartbeat', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const body = (await c.req.json().catch(() => ({}))) as { supervisorId?: string };
    const supervisorId = body.supervisorId || c.req.query('supervisorId')?.trim() || undefined;
    const active = supervisors.touchHeartbeat(workflowId, runId, supervisorId);
    return c.json({ ok: true, active });
  });

  app.post('/api/workflows/:id/runs/:runId/supervisor/events', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const querySupId = c.req.query('supervisorId')?.trim() || undefined;
    const body = (await c.req.json().catch(() => ({}))) as {
      supervisorId?: string;
      status?: SupervisorStatus;
      interventions?: number;
      incrementInterventions?: boolean;
      nodeRetries?: Record<string, number>;
      incrementNodeRetry?: string;
      activeNodeId?: string | null;
      summary?: string;
      escalationReason?: string | null;
      pendingToolApproval?: SupervisorPendingToolApproval | null;
      context?: Record<string, string | null>;
      externalUrl?: string | null;
      event?: Omit<SupervisorEvent, 'id' | 'timestamp' | 'round'> & {
        id?: string;
        timestamp?: string;
        round?: number;
      };
    };
    try {
      const result = supervisors.applyReport(workflowId, runId, body, querySupId || body.supervisorId);
      return c.json({ ok: true, ...result });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        404
      );
    }
  });

  const resolveSupervisorDefaultCwd = (
    doc: WorkflowDocument,
    run: WorkflowRun,
    liveStates: Record<string, NodeRuntimeState>,
    anchorNodeId?: string
  ): string => {
    if (anchorNodeId) {
      const anchorSt = liveStates[anchorNodeId];
      if (anchorSt?.cwd?.trim()) return anchorSt.cwd.trim();
      if (anchorSt?.resolvedContext?.cwd?.trim()) return anchorSt.resolvedContext.cwd.trim();
    }
    for (const node of doc.nodes) {
      if (node.kind !== 'tool') continue;
      const st = liveStates[node.id];
      if (st?.cwd?.trim()) return st.cwd.trim();
      if (st?.resolvedContext?.cwd?.trim()) return st.resolvedContext.cwd.trim();
    }
    if (run.baseContext?.cwd?.trim()) {
      return run.baseContext.cwd.trim();
    }
    return workspaceCwd;
  };

  const launchSupervisorToolRun = async (options: {
    workflowId: string;
    run: WorkflowRun;
    doc: WorkflowDocument;
    supervisorId: string;
    supervisorLabel?: string;
    anchorNodeId?: string;
    manifest: ToolManifest;
    cwd?: string;
    inheritedContext?: Record<string, string>;
    params?: Record<string, unknown>;
    name?: string;
    onSettled?: (toolRun: ToolRun) => Promise<void> | void;
  }): Promise<ToolRun> => {
    const liveStates = {
      ...options.run.states,
      ...engine.getWorkflowStates(options.workflowId, options.run.id),
    };
    const effectiveInputs = resolveWorkflowInputs(options.doc, options.run.inputs);
    const resolvedCwd =
      options.cwd?.trim() ||
      options.inheritedContext?.cwd?.trim() ||
      resolveSupervisorDefaultCwd(options.doc, options.run, liveStates, options.anchorNodeId);
    const baseContext: Record<string, string> = {
      ...(options.run.baseContext || {}),
      ...(options.inheritedContext || {}),
      ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
    };
    const params =
      options.params && typeof options.params === 'object' && !Array.isArray(options.params)
        ? options.params
        : {};
    const parentNodeId = options.anchorNodeId || 'root';
    const parentNode = options.doc.nodes.find((n) => n.id === parentNodeId);
    const parentNodeTitle =
      liveStates[parentNodeId]?.resolvedTitle || parentNode?.resolvedTitle || parentNode?.title;

    const toolRun = toolRuns.create(options.manifest, {
      params,
      cwd: resolvedCwd,
      name: options.name,
      baseContext,
      inputs: effectiveInputs,
      origin: {
        workflowId: options.workflowId,
        workflowName: options.doc.name,
        runId: options.run.id,
        parentNodeId,
        ...(parentNodeTitle ? { parentNodeTitle } : {}),
        supervisorId: options.supervisorId,
        ...(options.supervisorLabel ? { supervisorLabel: options.supervisorLabel } : {}),
      },
    });
    activeToolRuns.set(toolRun.id, toolRun);
    broadcast({
      type: 'tool-run:updated',
      payload: { toolRun: toToolRunSummary(toolRun) },
    });

    const standaloneDoc = buildStandaloneWorkflowDoc(toolRun);
    const runPromise = engine.runNode(standaloneDoc, STANDALONE_NODE_ID, {
      runId: toolRun.id,
      inputs: effectiveInputs,
      baseContext,
    });

    if (options.onSettled) {
      void runPromise
        .catch(() => {})
        .finally(() => {
          const latest = getOrLoadToolRun(toolRun.id) || toolRun;
          const liveState = engine.getNodeState(STANDALONE_WORKFLOW_ID, STANDALONE_NODE_ID, toolRun.id);
          const settledRun = liveState ? { ...latest, state: liveState } : latest;
          void Promise.resolve(options.onSettled!(settledRun)).catch(() => {});
        });
    } else {
      void runPromise.catch(() => {});
    }

    return toolRun;
  };

  app.get('/api/workflows/:id/runs/:runId/supervisor/tools', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const supervisorId = c.req.query('supervisorId')?.trim() || undefined;
    const requestedToolId = c.req.query('toolId')?.trim() || undefined;
    const run = getOrLoadRun(workflowId, runId);
    if (!run) {
      return c.json({ error: `Run not found: ${runId}` }, 404);
    }
    const doc = getRunDoc(run);
    const session = supervisors.getSession(workflowId, runId, supervisorId);
    const installed = await registry.listTools({ checkAvailability: true });
    const promptTexts = [doc?.note, session?.config?.systemPrompt, session?.config?.goal];

    const catalog = installed
      .filter((item) => {
        if (item.available === false) return false;
        if (requestedToolId && item.manifest.id !== requestedToolId) return false;
        return resolveToolSupervisorInvocation(item.manifest) !== 'disabled';
      })
      .map((item) => {
        const m = item.manifest;
        const policy = resolveToolSupervisorInvocation(m) as 'auto' | 'confirm';
        const autoApproved =
          policy === 'auto'
            ? true
            : isSupervisorToolAutoApproved(m.id, session?.config, { promptTexts });
        return {
          id: m.id,
          name: m.name,
          ...(m.description ? { description: m.description } : {}),
          category: m.category,
          ...(m.icon ? { icon: m.icon } : {}),
          capabilities: m.capabilities || [],
          policy,
          autoApproved,
          params: (m.params || [])
            .filter((p) => p.type !== 'table')
            .map((p) => ({
              key: p.key,
              label: p.label,
              type: p.type,
              ...(p.required ? { required: true } : {}),
              ...(p.default !== undefined ? { default: p.default } : {}),
              ...(p.advanced ? { advanced: true } : {}),
              ...(Array.isArray(p.options) && p.options.length > 0
                ? { options: p.options.map((o) => o.value) }
                : {}),
              ...(p.placeholder ? { placeholder: p.placeholder } : {}),
            })),
        };
      });

    return c.json({
      allowToolInvocation: session?.config?.allowToolInvocation !== false,
      tools: catalog,
    });
  });

  app.post('/api/workflows/:id/runs/:runId/supervisor/invoke-tool', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const run = getOrLoadRun(workflowId, runId);
    if (!run) {
      return c.json({ error: `Run not found: ${runId}` }, 404);
    }
    const doc = getRunDoc(run);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }

    const body = (await c.req.json().catch(() => ({}))) as {
      supervisorId?: string;
      toolId?: string;
      nodeId?: string;
      cwd?: string;
      params?: Record<string, unknown>;
      name?: string;
      reason?: string;
      autoApprove?: boolean;
    };
    const supervisorId =
      body.supervisorId?.trim() ||
      c.req.query('supervisorId')?.trim() ||
      supervisors.getSession(workflowId, runId)?.id ||
      'default';
    const session = supervisors.getSession(workflowId, runId, supervisorId);
    if (session?.config?.allowToolInvocation === false) {
      return c.json({ error: '当前监工配置已禁用按需调用插件' }, 403);
    }

    const toolId = typeof body.toolId === 'string' ? body.toolId.trim() : '';
    if (!toolId) {
      return c.json({ error: 'toolId is required' }, 400);
    }
    const tool = await registry.getTool(toolId);
    if (!tool) {
      return c.json({ error: `Tool not found: ${toolId}` }, 404);
    }
    const policy = resolveToolSupervisorInvocation(tool.manifest);
    if (policy === 'disabled') {
      return c.json(
        { error: `Tool "${tool.manifest.id}" (${tool.manifest.mode}) cannot be invoked by supervisor` },
        400
      );
    }

    const params =
      body.params && typeof body.params === 'object' && !Array.isArray(body.params)
        ? body.params
        : {};
    const liveStates = {
      ...run.states,
      ...engine.getWorkflowStates(workflowId, run.id),
    };
    const contextNodeId =
      (typeof body.nodeId === 'string' && body.nodeId.trim() ? body.nodeId.trim() : undefined) ||
      session?.handoffNodeId ||
      (session?.anchorNodeId && session.anchorNodeId !== 'root' ? session.anchorNodeId : undefined);
    const contextNode = contextNodeId ? doc.nodes.find((n) => n.id === contextNodeId) : undefined;
    let inheritedContext: Record<string, string> | undefined;
    if (contextNode && contextNode.kind === 'tool') {
      const allInstalledTools = await registry.listTools({ checkAvailability: false });
      const toolsById = new Map(allInstalledTools.map((t) => [t.manifest.id, t.manifest]));
      const effectiveInputs = resolveWorkflowInputs(doc, run.inputs);
      inheritedContext = resolveNodeContext(
        doc,
        contextNode.id,
        toolsById,
        true,
        liveStates,
        effectiveInputs,
        run.baseContext
      );
    }
    const isHandoffTargetNode = Boolean(
      contextNode &&
        liveStates[contextNode.id]?.status === 'waiting' &&
        liveStates[contextNode.id]?.waitingReason === 'supervisor'
    );
    const resolvedCwd =
      typeof body.cwd === 'string' && body.cwd.trim()
        ? body.cwd.trim()
        : inheritedContext?.cwd?.trim() ||
          resolveSupervisorDefaultCwd(doc, run, liveStates, contextNode?.id || session?.anchorNodeId);
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : undefined;

    if (policy === 'confirm') {
      const autoApproved = isSupervisorToolAutoApproved(tool.manifest.id, session?.config, {
        promptTexts: [doc.note, session?.config?.systemPrompt, session?.config?.goal],
        globalAutoApprove: body.autoApprove === true,
      });
      if (!autoApproved) {
        const approval: SupervisorPendingToolApproval = {
          id: createId('apr'),
          toolId: tool.manifest.id,
          toolName: tool.manifest.name,
          ...(tool.manifest.icon ? { toolIcon: tool.manifest.icon } : {}),
          ...(contextNode?.id ? { nodeId: contextNode.id } : {}),
          cwd: resolvedCwd,
          params,
          ...(reason ? { reason } : {}),
          createdAt: new Date().toISOString(),
        };
        if (isHandoffTargetNode && contextNode) {
          engine.appendNodeLog(
            workflowId,
            contextNode.id,
            `\n[supervisor] 待人工确认执行插件「${tool.manifest.name}」(${tool.manifest.id})\n`,
            { runId }
          );
        }
        const reported = supervisors.setPendingToolApproval(workflowId, runId, approval, supervisorId);
        return c.json(
          {
            ok: true,
            status: 'approval_required',
            approval,
            state: reported.state,
            sessions: supervisors.listSessions(workflowId, runId),
            activeSupervisorIds: supervisors.getActiveSupervisorIds(workflowId, runId),
          },
          202
        );
      }
    }

    const toolRun = await launchSupervisorToolRun({
      workflowId,
      run,
      doc,
      supervisorId,
      supervisorLabel: session?.label,
      anchorNodeId: contextNode?.id || session?.anchorNodeId,
      manifest: tool.manifest,
      cwd: resolvedCwd,
      inheritedContext,
      params,
      name: typeof body.name === 'string' ? body.name : undefined,
      ...(isHandoffTargetNode && contextNode
        ? {
            onSettled: (settledRun) => {
              const st = settledRun.state;
              const ok = st.status === 'success' || st.status === 'ready';
              const msg = ok
                ? `插件「${tool.manifest.name}」执行成功`
                : `插件「${tool.manifest.name}」执行失败 (exit=${st.exitCode ?? 1})${st.error ? `：${st.error}` : ''}`;
              engine.appendNodeLog(workflowId, contextNode.id, `[supervisor] ${msg}\n`, { runId });
            },
          }
        : {}),
    });

    if (isHandoffTargetNode && contextNode) {
      engine.appendNodeLog(
        workflowId,
        contextNode.id,
        `\n[supervisor] 调用插件「${tool.manifest.name}」(${tool.manifest.id}) · cwd=${resolvedCwd}\n`,
        { runId }
      );
    }

    const paramSummary = Object.entries(params)
      .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '')
      .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
    const detailLines = [
      `插件: ${tool.manifest.name} (${tool.manifest.id})`,
      `工作目录: ${resolvedCwd}`,
      ...(reason ? [`原因: ${reason}`] : []),
      ...(paramSummary.length > 0 ? ['参数:', ...paramSummary.map((l) => `  ${l}`)] : []),
    ];

    const reported = supervisors.applyReport(
      workflowId,
      runId,
      {
        status: 'acting',
        incrementInterventions: !isHandoffTargetNode,
        activeNodeId: isHandoffTargetNode && contextNode ? contextNode.id : null,
        pendingToolApproval: null,
        summary: `调用插件「${tool.manifest.name}」`,
        event: {
          kind: 'action',
          action: 'invoke_tool',
          ...(isHandoffTargetNode && contextNode ? { nodeId: contextNode.id } : {}),
          toolId: tool.manifest.id,
          toolName: tool.manifest.name,
          toolRunId: toolRun.id,
          summary: `按需调用插件「${tool.manifest.name}」`,
          detail: detailLines.join('\n'),
        },
      },
      supervisorId
    );

    return c.json(
      {
        ok: true,
        status: 'started',
        toolRun,
        state: reported.state,
      },
      201
    );
  });

  app.post('/api/workflows/:id/runs/:runId/supervisor/tool-approval', async (c) => {
    const workflowId = c.req.param('id');
    const runId = c.req.param('runId');
    const run = getOrLoadRun(workflowId, runId);
    if (!run) {
      return c.json({ error: `Run not found: ${runId}` }, 404);
    }
    const doc = getRunDoc(run);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      supervisorId?: string;
      approvalId?: string;
      decision?: 'approve' | 'reject';
      note?: string;
    };
    const supervisorId =
      body.supervisorId?.trim() ||
      c.req.query('supervisorId')?.trim() ||
      supervisors.getSession(workflowId, runId)?.id;
    if (!supervisorId) {
      return c.json({ error: 'Supervisor session not found' }, 404);
    }
    const session = supervisors.getSession(workflowId, runId, supervisorId);
    const approval = session?.pendingToolApproval;
    if (!session || !approval) {
      return c.json({ error: '当前没有待确认的插件调用请求' }, 400);
    }
    if (body.approvalId && body.approvalId !== approval.id) {
      return c.json({ error: '待确认请求已过期或已处理' }, 409);
    }
    if (body.decision !== 'approve' && body.decision !== 'reject') {
      return c.json({ error: 'decision must be "approve" or "reject"' }, 400);
    }

    const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim() : undefined;

    if (body.decision === 'reject') {
      const summary = `已拒绝执行插件「${approval.toolName}」${note ? `：${note}` : ''}`;
      const reported = supervisors.applyReport(
        workflowId,
        runId,
        {
          status: 'paused',
          pendingToolApproval: null,
          escalationReason: null,
          summary,
          event: {
            kind: 'user',
            action: 'tool_approval',
            toolId: approval.toolId,
            toolName: approval.toolName,
            summary,
            ok: false,
          },
        },
        supervisorId
      );
      return c.json({
        ok: true,
        status: 'rejected',
        state: reported.state,
        sessions: supervisors.listSessions(workflowId, runId),
        activeSupervisorIds: supervisors.getActiveSupervisorIds(workflowId, runId),
      });
    }

    const tool = await registry.getTool(approval.toolId);
    if (!tool) {
      supervisors.clearPendingToolApproval(workflowId, runId, supervisorId);
      return c.json({ error: `Tool not installed: ${approval.toolId}` }, 404);
    }

    const approvalNodeId = approval.nodeId || session.handoffNodeId || session.anchorNodeId;
    const approvalNode = approvalNodeId
      ? doc.nodes.find((n) => n.id === approvalNodeId && n.kind === 'tool')
      : undefined;
    let approvalInheritedContext: Record<string, string> | undefined;
    if (approvalNode) {
      const liveStatesForApproval = {
        ...run.states,
        ...engine.getWorkflowStates(workflowId, run.id),
      };
      const allInstalledTools = await registry.listTools({ checkAvailability: false });
      const toolsById = new Map(allInstalledTools.map((t) => [t.manifest.id, t.manifest]));
      const effectiveInputs = resolveWorkflowInputs(doc, run.inputs);
      approvalInheritedContext = resolveNodeContext(
        doc,
        approvalNode.id,
        toolsById,
        true,
        liveStatesForApproval,
        effectiveInputs,
        run.baseContext
      );
    }
    const isApprovalHandoffNode = Boolean(
      approvalNode &&
        (engine.getNodeState(workflowId, approvalNode.id, run.id) || run.states[approvalNode.id])
          ?.waitingReason === 'supervisor'
    );
    if (isApprovalHandoffNode && approvalNode) {
      engine.appendNodeLog(
        workflowId,
        approvalNode.id,
        `[supervisor] 已人工确认，执行插件「${approval.toolName}」(${approval.toolId})\n`,
        { runId }
      );
    }

    const toolRun = await launchSupervisorToolRun({
      workflowId,
      run,
      doc,
      supervisorId,
      supervisorLabel: session.label,
      anchorNodeId: approvalNode?.id || session.anchorNodeId,
      manifest: tool.manifest,
      cwd: approval.cwd,
      inheritedContext: approvalInheritedContext,
      params: approval.params,
      onSettled: async (settledRun) => {
        const st = settledRun.state;
        const ok = st.status === 'success' || st.status === 'ready';
        const outputTail = readTailLines(st.output || '', 50).slice(-2500);
        const resultSummary = ok
          ? `插件「${approval.toolName}」执行成功`
          : `插件「${approval.toolName}」执行失败 (exit=${st.exitCode ?? 1})${st.error ? `：${st.error}` : ''}`;
        if (isApprovalHandoffNode && approvalNode) {
          engine.appendNodeLog(workflowId, approvalNode.id, `[supervisor] ${resultSummary}\n`, {
            runId,
          });
        }
        const detailParts = [
          ...(approval.cwd ? [`cwd: ${approval.cwd}`] : []),
          ...(st.resolvedContext && Object.keys(st.resolvedContext).length > 0
            ? [`context: ${JSON.stringify(st.resolvedContext)}`]
            : []),
          ...(st.externalUrl ? [`url: ${st.externalUrl}`] : []),
          ...(outputTail ? [outputTail] : []),
        ];

        supervisors.applyReport(
          workflowId,
          runId,
          {
            status: ok ? 'watching' : 'watching',
            summary: resultSummary,
            event: {
              kind: 'result',
              action: 'invoke_tool',
              toolId: approval.toolId,
              toolName: approval.toolName,
              toolRunId: settledRun.id,
              ...(st.externalUrl ? { externalUrl: st.externalUrl } : {}),
              summary: resultSummary,
              ...(detailParts.length > 0 ? { detail: detailParts.join('\n') } : {}),
              ok,
            },
          },
          supervisorId
        );

        const completionTrigger = {
          id: createId('trg'),
          kind: 'tool_run:completed' as const,
          timestamp: new Date().toISOString(),
          summary: `人工确认的插件「${approval.toolName}」(${approval.toolId}) 已${ok ? '成功完成' : '执行失败'}`,
          detail: {
            toolId: approval.toolId,
            toolName: approval.toolName,
            toolRunId: settledRun.id,
            cwd: approval.cwd,
            status: st.status,
            ok,
            ...(st.exitCode !== undefined ? { exitCode: st.exitCode } : {}),
            ...(st.error ? { error: st.error } : {}),
            ...(st.externalUrl ? { externalUrl: st.externalUrl } : {}),
            ...(st.resolvedContext ? { resolvedContext: st.resolvedContext } : {}),
            ...(outputTail ? { outputTail } : {}),
          },
        };

        if (supervisors.isRunning(workflowId, runId, supervisorId)) {
          supervisors.enqueueTrigger(workflowId, runId, completionTrigger, { supervisorId });
        } else {
          const latestSession = supervisors.getSession(workflowId, runId, supervisorId);
          if (latestSession && latestSession.mode !== 'external') {
            await supervisors
              .start(
                workflowId,
                runId,
                { ...latestSession.config, mode: 'managed' },
                {
                  supervisorId,
                  initialTrigger: completionTrigger,
                }
              )
              .catch(() => {});
          }
        }
      },
    });

    const approvedSummary = `已确认执行插件「${approval.toolName}」`;
    const reported = supervisors.applyReport(
      workflowId,
      runId,
      {
        status: 'acting',
        incrementInterventions: true,
        pendingToolApproval: null,
        escalationReason: null,
        summary: `已确认，正在执行「${approval.toolName}」`,
        event: {
          kind: 'user',
          action: 'tool_approval',
          toolId: approval.toolId,
          toolName: approval.toolName,
          toolRunId: toolRun.id,
          summary: approvedSummary,
          ...(note ? { detail: note } : {}),
          ok: true,
        },
      },
      supervisorId
    );

    return c.json({
      ok: true,
      status: 'approved',
      toolRun,
      state: reported.state,
      sessions: supervisors.listSessions(workflowId, runId),
      activeSupervisorIds: supervisors.getActiveSupervisorIds(workflowId, runId),
    });
  });

  // System utilities (native folder picker & fs browse)
  app.post('/api/system/pick-directory', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { initialPath?: string };
    const result = await pickNativeDirectory(body.initialPath);
    return c.json(result);
  });

  app.get('/api/system/fs-list', (c) => {
    const p = c.req.query('path');
    return c.json(listSubdirectories(p));
  });

  // Generic local image uploads (persisted under ~/.tmind/uploads)
  app.get('/api/workflows/:id/nodes/:nodeId/tree', async (c) => {
    const workflowId = c.req.param('id');
    const nodeId = c.req.param('nodeId');
    const runId = c.req.query('runId')?.trim() || undefined;
    const meta = await resolveNodeTreeViewMeta(workflowId, nodeId, runId);
    if (!meta) {
      return c.json({ error: 'No tree view file bound to this node' }, 404);
    }
    ensureTreeFileWatched(meta.filePath);
    let { exists, tree, stats } = readTreeViewFile(meta.filePath);
    if (
      exists &&
      tree &&
      stats &&
      stats.running > 0 &&
      !engine.hasRunningNodeForTreeFile(meta.filePath)
    ) {
      const settled = settleRunningTreeViewNodes(meta.filePath);
      if (settled.changed && settled.tree && settled.stats) {
        tree = settled.tree;
        stats = settled.stats;
        broadcast({
          type: 'tree:updated',
          payload: {
            filePath: meta.filePath,
            tree,
            stats,
          },
        });
      }
    }
    const syncSupported = Boolean(meta.manifest?.treeViewSyncCommand?.trim());
    return c.json({
      filePath: meta.filePath,
      exists,
      tree,
      stats,
      syncSupported,
      syncLabel: meta.manifest?.treeViewSyncLabel,
    });
  });

  app.patch('/api/workflows/:id/nodes/:nodeId/tree/selection', async (c) => {
    const workflowId = c.req.param('id');
    const nodeId = c.req.param('nodeId');
    const runId = c.req.query('runId')?.trim() || undefined;
    const filePath = await resolveNodeTreeViewFile(workflowId, nodeId, runId);
    if (!filePath) {
      return c.json({ error: 'No tree view file bound to this node' }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      nodeId?: string;
      nodeIds?: string[];
      enabled?: boolean;
      cascade?: boolean;
    };
    if (typeof body.enabled !== 'boolean') {
      return c.json({ error: 'Missing boolean "enabled" field' }, 400);
    }
    try {
      const updated = updateTreeViewSelection(filePath, {
        nodeId: body.nodeId,
        nodeIds: body.nodeIds,
        enabled: body.enabled,
        cascade: body.cascade,
      });
      ensureTreeFileWatched(filePath);
      broadcast({
        type: 'tree:updated',
        payload: {
          filePath,
          tree: updated.tree,
          stats: updated.stats,
        },
      });
      return c.json({
        filePath,
        tree: updated.tree,
        stats: updated.stats,
      });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        400
      );
    }
  });

  app.patch('/api/workflows/:id/nodes/:nodeId/tree/node', async (c) => {
    const workflowId = c.req.param('id');
    const nodeId = c.req.param('nodeId');
    const runId = c.req.query('runId')?.trim() || undefined;
    const filePath = await resolveNodeTreeViewFile(workflowId, nodeId, runId);
    if (!filePath) {
      return c.json({ error: 'No tree view file bound to this node' }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const action = typeof body.action === 'string' ? body.action.trim() : '';
    try {
      let updated: ReturnType<typeof mutateTreeViewNode>;
      if (action === 'update') {
        updated = mutateTreeViewNode(filePath, {
          action: 'update',
          nodeId: String(body.nodeId || ''),
          title: typeof body.title === 'string' ? body.title : undefined,
          description: typeof body.description === 'string' ? body.description : undefined,
          kind: typeof body.kind === 'string' ? body.kind : undefined,
        });
      } else if (action === 'addChild') {
        updated = mutateTreeViewNode(filePath, {
          action: 'addChild',
          parentId: String(body.parentId || ''),
          title: String(body.title || ''),
          description: typeof body.description === 'string' ? body.description : undefined,
          kind: typeof body.kind === 'string' ? body.kind : undefined,
          afterId: typeof body.afterId === 'string' ? body.afterId : undefined,
        });
      } else if (action === 'move') {
        const direction = body.direction === 'up' ? 'up' : body.direction === 'down' ? 'down' : null;
        if (!direction) {
          return c.json({ error: 'Missing "direction" (expected up | down)' }, 400);
        }
        updated = mutateTreeViewNode(filePath, {
          action: 'move',
          nodeId: String(body.nodeId || ''),
          direction,
        });
      } else if (action === 'delete') {
        updated = mutateTreeViewNode(filePath, {
          action: 'delete',
          nodeId: String(body.nodeId || ''),
        });
      } else {
        return c.json({ error: 'Unsupported action (expected update | addChild | move | delete)' }, 400);
      }

      ensureTreeFileWatched(filePath);
      broadcast({
        type: 'tree:updated',
        payload: {
          filePath,
          tree: updated.tree,
          stats: updated.stats,
        },
      });
      return c.json({
        filePath,
        tree: updated.tree,
        stats: updated.stats,
        affectedNodeId: updated.affectedNodeId,
      });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        400
      );
    }
  });

  app.put('/api/workflows/:id/nodes/:nodeId/tree', async (c) => {
    const workflowId = c.req.param('id');
    const nodeId = c.req.param('nodeId');
    const runId = c.req.query('runId')?.trim() || undefined;
    const filePath = await resolveNodeTreeViewFile(workflowId, nodeId, runId);
    if (!filePath) {
      return c.json({ error: 'No tree view file bound to this node' }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as { tree?: unknown };
    if (!body.tree) {
      return c.json({ error: 'Missing "tree" document' }, 400);
    }
    try {
      const updated = replaceTreeViewDocument(filePath, body.tree);
      ensureTreeFileWatched(filePath);
      broadcast({
        type: 'tree:updated',
        payload: {
          filePath,
          tree: updated.tree,
          stats: updated.stats,
        },
      });
      return c.json({
        filePath,
        tree: updated.tree,
        stats: updated.stats,
      });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        400
      );
    }
  });

  app.post('/api/workflows/:id/nodes/:nodeId/tree/sync', async (c) => {
    const workflowId = c.req.param('id');
    const nodeId = c.req.param('nodeId');
    const runId = c.req.query('runId')?.trim() || undefined;
    const meta = await resolveNodeTreeViewMeta(workflowId, nodeId, runId);
    if (!meta) {
      return c.json({ error: 'No tree view file bound to this node' }, 404);
    }
    if (!meta.manifest?.treeViewSyncCommand?.trim()) {
      return c.json({ error: 'This tool does not support tree view sync' }, 400);
    }

    const result = await registry.runTreeViewSync(meta.manifest, {
      params: meta.params,
      context: meta.context,
      inputs: meta.inputs,
      node: {
        id: meta.node?.id || nodeId,
        title: meta.node?.title || meta.manifest.name,
      },
      cwd: meta.cwd,
    });

    if (!result.ok) {
      const parsed = parseOutputJson(result.output);
      const parsedError =
        parsed && typeof parsed === 'object' && typeof (parsed as { error?: unknown }).error === 'string'
          ? String((parsed as { error: string }).error).trim()
          : '';
      const fallbackLine = result.output
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(-1)[0];
      return c.json(
        {
          ok: false,
          error: parsedError || fallbackLine || `Sync failed (exit code ${result.exitCode ?? 1})`,
          output: result.output,
        },
        500
      );
    }

    ensureTreeFileWatched(meta.filePath);
    const { exists, tree, stats } = readTreeViewFile(meta.filePath);
    if (exists && tree) {
      broadcast({
        type: 'tree:updated',
        payload: {
          filePath: meta.filePath,
          tree,
          stats,
        },
      });
    }
    return c.json({
      ok: true,
      filePath: meta.filePath,
      tree,
      stats,
      output: result.output,
    });
  });

  app.get('/api/tree-asset', async (c) => {
    const workflowId = c.req.query('workflowId')?.trim() || '';
    const nodeId = c.req.query('nodeId')?.trim() || '';
    const runId = c.req.query('runId')?.trim() || undefined;
    const rawPath = c.req.query('path')?.trim() || '';
    if (!workflowId || !nodeId || !rawPath) {
      return c.text('Bad Request', 400);
    }
    const filePath = await resolveNodeTreeViewFile(workflowId, nodeId, runId);
    if (!filePath) {
      return c.text('Not Found', 404);
    }
    const { tree } = readTreeViewFile(filePath);
    if (!tree) {
      return c.text('Not Found', 404);
    }
    const baseDir = path.dirname(filePath);
    const allowed = collectTreeReferencedAssets(tree, baseDir);
    const resolved = path.isAbsolute(rawPath)
      ? path.resolve(rawPath)
      : path.resolve(baseDir, rawPath);
    if (!allowed.has(resolved) || !fs.existsSync(resolved)) {
      return c.text('Not Found', 404);
    }
    const ext = path.extname(resolved).toLowerCase();
    const contentType = UPLOAD_IMAGE_MIME_BY_EXT[ext];
    if (!contentType) {
      return c.text('Unsupported Media Type', 415);
    }
    try {
      const stat = fs.statSync(resolved);
      if (!stat.isFile() || stat.size > MAX_UPLOAD_BYTES) {
        return c.text('Not Found', 404);
      }
      const content = fs.readFileSync(resolved);
      return new Response(content, {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Cache-Control': 'no-cache',
        },
      });
    } catch {
      return c.text('Not Found', 404);
    }
  });

  app.get('/api/tree-report', async (c) => {
    const workflowId = c.req.query('workflowId')?.trim() || '';
    const nodeId = c.req.query('nodeId')?.trim() || '';
    const runId = c.req.query('runId')?.trim() || undefined;
    const rawPath = c.req.query('path')?.trim() || '';
    if (!workflowId || !nodeId || !rawPath) {
      return c.text('Bad Request', 400);
    }
    const filePath = await resolveNodeTreeViewFile(workflowId, nodeId, runId);
    if (!filePath) {
      return c.text('Not Found', 404);
    }
    const { tree } = readTreeViewFile(filePath);
    if (!tree) {
      return c.text('Not Found', 404);
    }
    const baseDir = path.dirname(filePath);
    const allowed = collectTreeReferencedReports(tree, baseDir);
    const resolved = path.isAbsolute(rawPath)
      ? path.resolve(rawPath)
      : path.resolve(baseDir, rawPath);
    if (!allowed.has(resolved) || !fs.existsSync(resolved)) {
      return c.text('Not Found', 404);
    }
    if (path.extname(resolved).toLowerCase() !== '.html') {
      return c.text('Unsupported Media Type', 415);
    }
    try {
      const content = fs.readFileSync(resolved);
      return new Response(content, {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
        },
      });
    } catch {
      return c.text('Not Found', 404);
    }
  });

  app.post('/api/uploads', async (c) => {
    const formData = await c.req.formData().catch(() => null);
    if (!formData) {
      return c.json({ error: 'Multipart form data is required' }, 400);
    }

    const entry = formData.get('file');
    if (
      !entry ||
      typeof entry !== 'object' ||
      typeof (entry as Blob).arrayBuffer !== 'function'
    ) {
      return c.json({ error: 'Image file is required' }, 400);
    }

    const blob = entry as Blob & { name?: unknown };
    if (blob.size <= 0) {
      return c.json({ error: 'Image file is empty' }, 400);
    }
    if (blob.size > MAX_UPLOAD_BYTES) {
      return c.json({ error: '图片大小不能超过 20MB' }, 413);
    }

    const rawMime = (blob.type || '').toLowerCase().split(';')[0].trim();
    const rawName = typeof blob.name === 'string' ? path.basename(blob.name).trim() : '';
    const rawExt = path.extname(rawName).toLowerCase();

    let ext = UPLOAD_IMAGE_EXT_BY_MIME[rawMime];
    if (!ext && rawExt && UPLOAD_IMAGE_MIME_BY_EXT[rawExt]) {
      ext = rawExt === '.jpeg' ? 'jpg' : rawExt.slice(1);
    }
    if (!ext) {
      return c.json({ error: '仅支持 PNG、JPG、GIF、WebP、BMP、AVIF 图片' }, 400);
    }

    const mimeType = UPLOAD_IMAGE_MIME_BY_EXT[`.${ext}`] || 'image/png';
    const displayName = rawName || `image.${ext}`;
    const buf = Buffer.from(await blob.arrayBuffer());
    if (buf.length === 0) {
      return c.json({ error: 'Image file is empty' }, 400);
    }
    if (buf.length > MAX_UPLOAD_BYTES) {
      return c.json({ error: '图片大小不能超过 20MB' }, 413);
    }

    const uploadsDir = getUploadsDir();
    ensureDir(uploadsDir);
    const id = `img_${crypto.randomBytes(6).toString('hex')}.${ext}`;
    const targetPath = path.join(uploadsDir, id);
    fs.writeFileSync(targetPath, buf);

    return c.json(
      {
        upload: {
          id,
          name: displayName,
          path: targetPath,
          url: `/api/uploads/${encodeURIComponent(id)}`,
          mimeType,
          size: buf.length,
        },
      },
      201
    );
  });

  app.get('/api/uploads/:filename', (c) => {
    const filename = c.req.param('filename');
    if (!SAFE_UPLOAD_FILENAME_RE.test(filename)) {
      return c.json({ error: 'Invalid upload filename' }, 400);
    }
    const target = path.join(getUploadsDir(), filename);
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      return c.json({ error: 'Upload not found' }, 404);
    }
    const ext = path.extname(target).toLowerCase();
    const contentType = UPLOAD_IMAGE_MIME_BY_EXT[ext] || 'application/octet-stream';
    const content = fs.readFileSync(target);
    return new Response(content, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });

  // Static Web UI serving
  const webDistDir = options.webDistDir;
  if (webDistDir && fs.existsSync(webDistDir)) {
    app.get('*', (c) => {
      const reqPath = c.req.path === '/' ? '/index.html' : c.req.path;
      const safePath = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, '');
      let target = path.join(webDistDir, safePath);

      if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
        target = path.join(webDistDir, 'index.html');
      }
      if (!fs.existsSync(target)) {
        return c.text('Not Found', 404);
      }

      const ext = path.extname(target).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      const content = fs.readFileSync(target);
      return new Response(content, {
        status: 200,
        headers: { 'Content-Type': contentType },
      });
    });
  }

  if (port > 0) {
    for (const probeHost of getPreBindProbeHosts(host)) {
      if (await probeTcpPortOpen(probeHost, port)) {
        throw createPortInUseError(
          `端口 ${port} 已被 ${probeHost}:${port} 上的现有服务占用（即使改绑 ${host} 也会导致本地请求冲突或被劫持）。请先停止占用该端口的服务，或通过 --port 指定其他端口。`
        );
      }
    }
  }

  let primary: { server: Server; info: AddressInfo };
  try {
    primary = await listenAdaptorServer(app.fetch, host, port);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e?.code === 'EADDRINUSE') {
      throw createPortInUseError(
        `端口 ${port} 已被占用（${host}:${port}）。请检查是否已有 tmind 或其他服务正在运行，或通过 --port 指定其他端口。`
      );
    }
    throw err;
  }

  const httpServers: Server[] = [primary.server];
  const actualPort = primary.info.port;
  const loopbackGuardHost = getLoopbackGuardHost(host);
  if (loopbackGuardHost) {
    try {
      const companion = await listenAdaptorServer(app.fetch, loopbackGuardHost, actualPort);
      httpServers.push(companion.server);
    } catch (err) {
      await closeHttpServer(primary.server);
      const e = err as NodeJS.ErrnoException;
      if (e?.code === 'EADDRINUSE') {
        throw createPortInUseError(
          `端口 ${actualPort} 已被 ${loopbackGuardHost}:${actualPort} 上的其他服务占用（在 macOS 上即使绑定 ${host}，localhost 请求也会被该服务劫持）。请先停止占用进程，或通过 --port 指定其他端口。`
        );
      }
      throw err;
    }
  }

  const wss = new WebSocketServer({ noServer: true });
  wss.on('connection', (ws) => {
    sockets.add(ws);
    ws.on('close', () => sockets.delete(ws));
  });

  for (const srv of httpServers) {
    srv.on('upgrade', (req, socket, head) => {
      const reqPath = (req.url || '').split('?')[0];
      if (reqPath !== '/ws') {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    });
  }

  const url = formatClientUrl(host, actualPort);
  boundServerUrl = url;
  const serverInfoPath = getServerInfoFile();
  try {
    ensureDir(path.dirname(serverInfoPath));
    fs.writeFileSync(
      serverInfoPath,
      `${JSON.stringify({ url, host, port: actualPort, pid: process.pid, startedAt: new Date().toISOString() }, null, 2)}\n`,
      'utf-8'
    );
  } catch {
    // ignore server info write failure
  }

  let closingPromise: Promise<void> | null = null;
  return {
    url,
    port: actualPort,
    engine,
    registry,
    store,
    templates,
    runs,
    toolRuns,
    supervisors,
    close: () => {
      if (closingPromise) return closingPromise;
      closingPromise = (async () => {
        closeAllTreeWatchers();
        await supervisors.stopAll();
        await engine.stopAll();
        try {
          if (fs.existsSync(serverInfoPath)) {
            const raw = JSON.parse(fs.readFileSync(serverInfoPath, 'utf-8')) as {
              pid?: number;
              url?: string;
            };
            if (raw.pid === process.pid && raw.url === url) {
              fs.unlinkSync(serverInfoPath);
            }
          }
        } catch {
          // ignore server info cleanup failure
        }
        for (const ws of sockets) {
          ws.terminate();
        }
        sockets.clear();
        for (const client of wss.clients) {
          client.terminate();
        }
        wss.close();
        await Promise.all(httpServers.map((srv) => closeHttpServer(srv)));
      })();
      return closingPromise;
    },
  };
}
