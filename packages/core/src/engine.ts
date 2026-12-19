import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn, type ChildProcess } from 'node:child_process';
import { ensureDir } from './paths.js';
import { parseOutputJson, renderTemplate } from './template.js';
import { ToolRegistry } from './tool-registry.js';
import {
  collectSubtreesIds,
  computeCleanupResourceLabel,
  computeNodeTitle,
  extractExternalLinks,
  extractExternalUrl,
  extractRuntimeProvides,
  extractTreeViewFile,
  isNodeContextCleanable,
  resolveNodeContext,
  resolveWorkflowInputs,
} from './workflow-store.js';
import { computeRunStatus, getRunDir } from './run-store.js';
import {
  normalizeIncludedNodeIds,
  resolveDefaultAutoExecutionScope,
} from './execution-scope.js';
import { readTreeViewFile, settleRunningTreeViewNodes } from './tree-view.js';
import type {
  CleanupBlockedNode,
  CleanupFailedNode,
  CleanupResult,
  NodeIssuesEvent,
  NodeLogEvent,
  NodeRuntimeState,
  NodeStalledEvent,
  RunWorkflowResult,
  ToolManifest,
  TreeFollowUpTarget,
  WorkflowDocument,
  WorkflowNode,
} from './types.js';

const MAX_OUTPUT_CHARS = 200_000;
export const DEFAULT_RUN_ID = 'default';

export interface RunNodeOptions {
  runId?: string;
  inputs?: Record<string, unknown>;
  paramOverrides?: Record<string, unknown>;
  baseContext?: Record<string, string>;
}

export interface FollowUpNodeOptions {
  runId?: string;
  inputs?: Record<string, unknown>;
  paramOverrides?: Record<string, unknown>;
  paramOverridesByNode?: Record<string, Record<string, unknown>>;
  includedNodeIds?: string[];
  baseContext?: Record<string, string>;
  continueOnSuccess?: boolean;
  keepDaemons?: boolean;
  targetTreeNode?: TreeFollowUpTarget;
  resolveDoc?: () => WorkflowDocument | undefined;
  resolveIncludedNodeIds?: () => string[] | undefined;
}

export interface RunWorkflowOptions {
  runId?: string;
  inputs?: Record<string, unknown>;
  baseContext?: Record<string, string>;
  fromNodeId?: string;
  includedNodeIds?: string[];
  reuseCompletedNodeIds?: string[];
  paramOverridesByNode?: Record<string, Record<string, unknown>>;
  keepDaemons?: boolean;
  resolveDoc?: () => WorkflowDocument | undefined;
  resolveIncludedNodeIds?: () => string[] | undefined;
}

export interface ContinueNodeCompletionPayload {
  summary?: string;
  output?: string;
  context?: Record<string, string>;
  externalUrl?: string;
}

export interface ContinueNodeOptions {
  runId?: string;
  inputs?: Record<string, unknown>;
  baseContext?: Record<string, string>;
  includedNodeIds?: string[];
  paramOverridesByNode?: Record<string, Record<string, unknown>>;
  keepDaemons?: boolean;
  completion?: ContinueNodeCompletionPayload;
  resolveDoc?: () => WorkflowDocument | undefined;
  resolveIncludedNodeIds?: () => string[] | undefined;
}

export interface CleanupNodesOptions {
  runId?: string;
  nodeIds?: string[];
  inputs?: Record<string, unknown>;
  paramOverridesByNode?: Record<string, Record<string, unknown>>;
  baseContext?: Record<string, string>;
  force?: boolean;
}

interface ActiveNodeMeta {
  manifest: ToolManifest;
  node: WorkflowNode;
  contextFile: string;
  mergedParams: Record<string, unknown>;
  baseContext: Record<string, string>;
  inputs: Record<string, unknown>;
  previousResolvedContext?: Record<string, string>;
}

function normalizeRunId(runId?: string): string {
  return runId && runId.trim() ? runId.trim() : DEFAULT_RUN_ID;
}

function stateKey(workflowId: string, runId: string, nodeId: string): string {
  return `${workflowId}:${runId}:${nodeId}`;
}

function parseStateKey(key: string): { workflowId: string; runId: string; nodeId: string } {
  const first = key.indexOf(':');
  const second = key.indexOf(':', first + 1);
  return {
    workflowId: key.slice(0, first),
    runId: key.slice(first + 1, second),
    nodeId: key.slice(second + 1),
  };
}

function stripBlueprintResolvedContext(doc: WorkflowDocument, runId: string): WorkflowDocument {
  if (runId === DEFAULT_RUN_ID) {
    return doc;
  }
  return {
    ...doc,
    nodes: doc.nodes.map((n) =>
      n.resolvedContext || n.resolvedTitle
        ? { ...n, resolvedContext: undefined, resolvedTitle: undefined }
        : n
    ),
  };
}

function killProcessGroup(pid: number): Promise<void> {
  return new Promise((resolve) => {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        resolve();
        return;
      }
    }

    const timer = setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // already exited
        }
      }
      resolve();
    }, 1500);

    timer.unref?.();
    setTimeout(() => {
      clearTimeout(timer);
      resolve();
    }, 250);
  });
}

function readContextFile(filePath: string): Record<string, string> | undefined {
  if (!fs.existsSync(filePath)) {
    return undefined;
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf-8').trim();
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return undefined;
    }
    const result: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v === undefined || v === null) continue;
      const str = typeof v === 'string' ? v.trim() : String(v).trim();
      if (str) {
        result[k] = str;
      }
    }
    return Object.keys(result).length > 0 ? result : undefined;
  } catch {
    return undefined;
  }
}

function getNodeDepth(doc: WorkflowDocument, nodeId: string): number {
  const byId = new Map(doc.nodes.map((n) => [n.id, n]));
  let depth = 0;
  let cursor = byId.get(nodeId);
  const seen = new Set<string>();
  while (cursor?.parentId && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    depth += 1;
    cursor = byId.get(cursor.parentId);
  }
  return depth;
}

function extractCleanupMessage(stdoutText: string, stderrText: string, fallback: string): string {
  const parsed = stdoutText ? parseOutputJson(stdoutText) : undefined;
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.reason === 'string' && obj.reason.trim()) {
      return obj.reason.trim();
    }
    if (typeof obj.error === 'string' && obj.error.trim()) {
      return obj.error.trim();
    }
  }
  const errLine = stderrText
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .pop();
  if (errLine) {
    return errLine.slice(0, 300);
  }
  const outLine = stdoutText
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .pop();
  if (outLine && !outLine.startsWith('{')) {
    return outLine.slice(0, 300);
  }
  return fallback;
}

export class ExecutionEngine extends EventEmitter {
  private readonly registry: ToolRegistry;
  private readonly states = new Map<string, NodeRuntimeState>();
  private readonly children = new Map<string, ChildProcess>();
  private readonly activeMeta = new Map<string, ActiveNodeMeta>();
  private readonly runTimeouts = new Map<
    string,
    {
      idleTimeoutMs?: number;
      maxDurationMs?: number;
      byNode?: Record<string, { idleTimeoutMs?: number; maxDurationMs?: number }>;
    }
  >();

  constructor(registry: ToolRegistry) {
    super();
    this.registry = registry;
  }

  setRunTimeouts(
    workflowId: string,
    runId: string,
    timeouts: {
      idleTimeoutMs?: number;
      maxDurationMs?: number;
      byNode?: Record<string, { idleTimeoutMs?: number; maxDurationMs?: number }>;
    }
  ): void {
    const key = `${workflowId}:${normalizeRunId(runId)}`;
    const normalizedByNode: Record<string, { idleTimeoutMs?: number; maxDurationMs?: number }> = {};
    if (timeouts.byNode) {
      for (const [nid, cfg] of Object.entries(timeouts.byNode)) {
        if (!nid || !cfg) continue;
        const entry: { idleTimeoutMs?: number; maxDurationMs?: number } = {};
        if (typeof cfg.idleTimeoutMs === 'number' && Number.isFinite(cfg.idleTimeoutMs) && cfg.idleTimeoutMs >= 0) {
          entry.idleTimeoutMs = Math.floor(cfg.idleTimeoutMs);
        }
        if (typeof cfg.maxDurationMs === 'number' && Number.isFinite(cfg.maxDurationMs) && cfg.maxDurationMs > 0) {
          entry.maxDurationMs = Math.floor(cfg.maxDurationMs);
        }
        if (entry.idleTimeoutMs !== undefined || entry.maxDurationMs !== undefined) {
          normalizedByNode[nid] = entry;
        }
      }
    }
    this.runTimeouts.set(key, {
      ...(typeof timeouts.idleTimeoutMs === 'number' && Number.isFinite(timeouts.idleTimeoutMs) && timeouts.idleTimeoutMs >= 0
        ? { idleTimeoutMs: Math.floor(timeouts.idleTimeoutMs) }
        : {}),
      ...(typeof timeouts.maxDurationMs === 'number' && Number.isFinite(timeouts.maxDurationMs) && timeouts.maxDurationMs > 0
        ? { maxDurationMs: Math.floor(timeouts.maxDurationMs) }
        : {}),
      ...(Object.keys(normalizedByNode).length > 0 ? { byNode: normalizedByNode } : {}),
    });
  }

  clearRunTimeouts(workflowId: string, runId?: string): void {
    this.runTimeouts.delete(`${workflowId}:${normalizeRunId(runId)}`);
  }

  private getEffectiveTimeouts(
    workflowId: string,
    runId: string,
    manifest: ToolManifest,
    nodeId?: string
  ): { idleTimeoutMs?: number; maxDurationMs?: number } {
    const runOverride = this.runTimeouts.get(`${workflowId}:${normalizeRunId(runId)}`);
    const nodeOverride = nodeId ? runOverride?.byNode?.[nodeId] : undefined;
    const rawIdle =
      nodeOverride?.idleTimeoutMs !== undefined
        ? nodeOverride.idleTimeoutMs
        : runOverride?.idleTimeoutMs !== undefined
          ? runOverride.idleTimeoutMs
          : manifest.timeouts?.idleMs;
    const rawMax =
      nodeOverride?.maxDurationMs !== undefined
        ? nodeOverride.maxDurationMs
        : runOverride?.maxDurationMs !== undefined
          ? runOverride.maxDurationMs
          : manifest.timeouts?.maxDurationMs;
    return {
      ...(rawIdle && rawIdle > 0 ? { idleTimeoutMs: rawIdle } : {}),
      ...(rawMax && rawMax > 0 ? { maxDurationMs: rawMax } : {}),
    };
  }

  private resolveParentScope(
    workflowId: string,
    parentId: string | null,
    runId?: string
  ): { output: string; outputFile: string } {
    if (!parentId) {
      return { output: '', outputFile: '' };
    }
    const parentState = this.getNodeState(workflowId, parentId, runId);
    let outputFile = parentState?.outputFile || '';
    if (!outputFile) {
      const candidate = path.join(getRunDir(workflowId, runId), `${parentId}.out`);
      try {
        const stat = fs.statSync(candidate);
        if (stat.isFile() && stat.size > 0) {
          outputFile = candidate;
        }
      } catch {
        // Ignore missing persisted parent output file
      }
    }
    let output = parentState?.output || '';
    if (!output && outputFile) {
      try {
        const raw = fs.readFileSync(outputFile, 'utf-8');
        output = raw.slice(-MAX_OUTPUT_CHARS);
      } catch {
        // Ignore read error
      }
    }
    return { output, outputFile };
  }

  getNodeState(
    workflowId: string,
    nodeId: string,
    runId?: string
  ): NodeRuntimeState | undefined {
    return this.states.get(stateKey(workflowId, normalizeRunId(runId), nodeId));
  }

  getWorkflowStates(workflowId: string, runId?: string): Record<string, NodeRuntimeState> {
    const targetRunId = normalizeRunId(runId);
    const result: Record<string, NodeRuntimeState> = {};
    const prefix = `${workflowId}:${targetRunId}:`;
    for (const [k, v] of this.states.entries()) {
      if (k.startsWith(prefix)) {
        result[v.nodeId] = v;
      }
    }
    return result;
  }

  getActiveRunIds(workflowId: string): Set<string> {
    const result = new Set<string>();
    const prefix = `${workflowId}:`;
    for (const key of this.children.keys()) {
      if (key.startsWith(prefix)) {
        result.add(parseStateKey(key).runId);
      }
    }
    return result;
  }

  hydrateRunStates(
    workflowId: string,
    runId: string,
    states: Record<string, NodeRuntimeState>
  ): void {
    const normalized = normalizeRunId(runId);
    for (const [nodeId, st] of Object.entries(states)) {
      const key = stateKey(workflowId, normalized, nodeId);
      if (!this.states.has(key)) {
        this.states.set(key, {
          ...st,
          workflowId,
          runId: normalized === DEFAULT_RUN_ID ? undefined : normalized,
          nodeId,
        });
      }
    }
  }

  private emitState(state: NodeRuntimeState): void {
    const runId = normalizeRunId(state.runId);
    this.states.set(stateKey(state.workflowId, runId, state.nodeId), state);
    this.emit('node:state', state);
  }

  private emitLog(event: NodeLogEvent): void {
    this.emit('node:log', event);
  }

  appendNodeLog(
    workflowId: string,
    nodeId: string,
    chunk: string,
    options: { runId?: string; stream?: 'stdout' | 'stderr' | 'system' } = {}
  ): void {
    if (!chunk) return;
    const normalized = normalizeRunId(options.runId);
    const publicRunId = normalized === DEFAULT_RUN_ID ? undefined : normalized;
    const key = stateKey(workflowId, normalized, nodeId);
    const current = this.states.get(key);
    if (!current) return;
    if (current.logFile && fs.existsSync(path.dirname(current.logFile))) {
      try {
        fs.appendFileSync(current.logFile, chunk, 'utf-8');
      } catch {
        // ignore log append error
      }
    }
    const nextState: NodeRuntimeState = {
      ...current,
      output: ((current.output || '') + chunk).slice(-MAX_OUTPUT_CHARS),
    };
    this.emitLog({
      workflowId,
      ...(publicRunId ? { runId: publicRunId } : {}),
      nodeId,
      stream: options.stream || 'system',
      chunk,
      timestamp: new Date().toISOString(),
    });
    this.emitState(nextState);
  }

  private applyCleanupAvailability(
    state: NodeRuntimeState,
    manifest: ToolManifest,
    node: WorkflowNode,
    mergedParams: Record<string, unknown>,
    baseContext: Record<string, string>,
    inputs: Record<string, unknown>
  ): void {
    if (
      state.cleanupStatus !== 'cleaned' &&
      isNodeContextCleanable(manifest, state.resolvedContext)
    ) {
      state.cleanupStatus = 'pending';
      const label = computeCleanupResourceLabel(
        manifest,
        node,
        mergedParams,
        { ...baseContext, ...(state.resolvedContext || {}) },
        inputs
      );
      if (label) {
        state.cleanupResourceLabel = label;
      }
    }
  }

  private captureEarlyContext(meta: ActiveNodeMeta, state: NodeRuntimeState): boolean {
    const fileContext = readContextFile(meta.contextFile);
    if (!fileContext) return false;

    const extracted = extractRuntimeProvides(
      meta.manifest,
      meta.node,
      meta.mergedParams,
      meta.baseContext,
      '',
      fileContext,
      meta.inputs
    );
    const merged = {
      ...(meta.previousResolvedContext || {}),
      ...(state.resolvedContext || {}),
      ...extracted,
    };

    const prevJson = JSON.stringify(state.resolvedContext || {});
    const prevCleanupStatus = state.cleanupStatus;
    const prevExternalUrl = state.externalUrl;
    const prevExternalLinksJson = JSON.stringify(state.externalLinks || []);
    const prevTreeViewFile = state.treeViewFile;

    if (Object.keys(merged).length > 0) {
      state.resolvedContext = merged;
      this.applyCleanupAvailability(
        state,
        meta.manifest,
        meta.node,
        meta.mergedParams,
        meta.baseContext,
        meta.inputs
      );
    }

    const extUrl = extractExternalUrl(
      meta.manifest,
      meta.node,
      meta.mergedParams,
      meta.baseContext,
      '',
      fileContext,
      meta.inputs,
      merged
    );
    if (extUrl) {
      state.externalUrl = extUrl;
    }

    const extLinks = extractExternalLinks(
      meta.manifest,
      meta.node,
      meta.mergedParams,
      meta.baseContext,
      '',
      fileContext,
      meta.inputs,
      merged
    );
    if (extLinks) {
      state.externalLinks = extLinks;
    }

    const treeFile = extractTreeViewFile(
      meta.manifest,
      meta.node,
      meta.mergedParams,
      meta.baseContext,
      '',
      fileContext,
      meta.inputs,
      merged
    );
    if (treeFile) {
      state.treeViewFile = treeFile;
    }

    return (
      JSON.stringify(state.resolvedContext || {}) !== prevJson ||
      state.cleanupStatus !== prevCleanupStatus ||
      state.externalUrl !== prevExternalUrl ||
      JSON.stringify(state.externalLinks || []) !== prevExternalLinksJson ||
      state.treeViewFile !== prevTreeViewFile
    );
  }

  refreshActiveNodeContext(workflowId: string, nodeId: string, runId?: string): boolean {
    const normalized = normalizeRunId(runId);
    const key = stateKey(workflowId, normalized, nodeId);
    const meta = this.activeMeta.get(key);
    const state = this.states.get(key);
    if (!meta || !state) return false;
    const changed = this.captureEarlyContext(meta, state);
    if (changed) {
      this.emitState({ ...state });
    }
    return changed;
  }

  hasRunningNodeForTreeFile(filePath: string): boolean {
    if (!filePath || !filePath.trim()) return false;
    const target = path.resolve(filePath.trim());
    for (const key of this.children.keys()) {
      const st = this.states.get(key);
      if (st && st.status !== 'running' && st.status !== 'ready') {
        continue;
      }
      const meta = this.activeMeta.get(key);
      const candidates: Array<string | undefined> = [
        st?.treeViewFile,
        st?.resolvedContext?.treeViewFile,
        meta?.baseContext?.treeViewFile,
      ];
      if (meta) {
        const fileCtx = meta.contextFile ? readContextFile(meta.contextFile) : undefined;
        if (fileCtx?.treeViewFile) {
          candidates.push(fileCtx.treeViewFile);
        }
        const extracted = extractTreeViewFile(
          meta.manifest,
          meta.node,
          meta.mergedParams,
          meta.baseContext,
          '',
          fileCtx,
          meta.inputs,
          st?.resolvedContext
        );
        if (extracted) {
          candidates.push(extracted);
        }
      }
      for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate.trim() && path.resolve(candidate.trim()) === target) {
          return true;
        }
      }
    }
    return false;
  }

  private settleTreeViewIfIdle(...candidates: Array<string | undefined>): void {
    const seen = new Set<string>();
    for (const raw of candidates) {
      if (typeof raw !== 'string' || !raw.trim()) continue;
      const resolved = path.resolve(raw.trim());
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      if (this.hasRunningNodeForTreeFile(resolved)) continue;
      try {
        const res = settleRunningTreeViewNodes(resolved);
        if (res.changed && res.tree && res.stats) {
          this.emit('tree:updated', {
            filePath: resolved,
            tree: res.tree,
            stats: res.stats,
          });
        }
      } catch {
        // Ignore tree settle errors during shutdown/exit
      }
    }
  }

  async stopNode(workflowId: string, nodeId: string, runId?: string): Promise<void> {
    const normalized = normalizeRunId(runId);
    const key = stateKey(workflowId, normalized, nodeId);
    const child = this.children.get(key);
    const meta = this.activeMeta.get(key);
    const current = this.states.get(key);
    const hadChild = Boolean(child);

    if (child) {
      this.children.delete(key);
    }
    if (meta) {
      this.activeMeta.delete(key);
    }

    if (
      current &&
      (current.status === 'running' ||
        current.status === 'ready' ||
        (hadChild && current.status === 'waiting'))
    ) {
      const stoppedState: NodeRuntimeState = {
        ...current,
        status: 'stopped',
        waitingReason: undefined,
        endedAt: new Date().toISOString(),
      };
      if (meta) {
        this.captureEarlyContext(meta, stoppedState);
      }
      this.emitState(stoppedState);
    }

    if (child && child.pid) {
      await killProcessGroup(child.pid);
    }

    // Re-check contextFile after process exits in case resource creation flushed just before termination
    let settledTreeFile: string | undefined;
    if (meta) {
      const latest = this.states.get(key);
      if (latest && latest.status === 'stopped') {
        const nextState: NodeRuntimeState = { ...latest };
        if (this.captureEarlyContext(meta, nextState)) {
          this.emitState(nextState);
        }
        settledTreeFile = nextState.treeViewFile || nextState.resolvedContext?.treeViewFile;
      }
    }

    this.settleTreeViewIfIdle(
      settledTreeFile,
      current?.treeViewFile,
      current?.resolvedContext?.treeViewFile,
      meta?.baseContext?.treeViewFile
    );
  }

  async stopRun(workflowId: string, runId?: string): Promise<void> {
    const normalized = normalizeRunId(runId);
    const prefix = `${workflowId}:${normalized}:`;
    const nodeIds: string[] = [];
    for (const key of this.children.keys()) {
      if (key.startsWith(prefix)) {
        nodeIds.push(key.slice(prefix.length));
      }
    }
    await Promise.all(nodeIds.map((nodeId) => this.stopNode(workflowId, nodeId, normalized)));
  }

  async stopWorkflow(workflowId: string): Promise<void> {
    const prefix = `${workflowId}:`;
    const targets: Array<{ runId: string; nodeId: string }> = [];
    for (const key of this.children.keys()) {
      if (key.startsWith(prefix)) {
        const parsed = parseStateKey(key);
        targets.push({ runId: parsed.runId, nodeId: parsed.nodeId });
      }
    }
    await Promise.all(
      targets.map(({ runId, nodeId }) => this.stopNode(workflowId, nodeId, runId))
    );
  }

  clearNodeState(workflowId: string, nodeId: string, runId?: string): void {
    const normalized = normalizeRunId(runId);
    this.states.delete(stateKey(workflowId, normalized, nodeId));
  }

  clearRunStates(workflowId: string, runId?: string): void {
    const normalized = normalizeRunId(runId);
    const prefix = `${workflowId}:${normalized}:`;
    for (const key of Array.from(this.states.keys())) {
      if (key.startsWith(prefix)) {
        this.states.delete(key);
      }
    }
  }

  clearWorkflowStates(workflowId: string): void {
    const prefix = `${workflowId}:`;
    for (const key of Array.from(this.states.keys())) {
      if (key.startsWith(prefix)) {
        this.states.delete(key);
      }
    }
  }

  async stopAll(): Promise<void> {
    const keys = Array.from(this.children.keys());
    await Promise.all(
      keys.map((key) => {
        const { workflowId, runId, nodeId } = parseStateKey(key);
        return this.stopNode(workflowId, nodeId, runId);
      })
    );
  }

  async runNode(
    doc: WorkflowDocument,
    nodeId: string,
    options: RunNodeOptions = {}
  ): Promise<NodeRuntimeState> {
    const runId = normalizeRunId(options.runId);
    const publicRunId = runId === DEFAULT_RUN_ID ? undefined : runId;
    const effectiveInputs = resolveWorkflowInputs(doc, options.inputs);

    const node = doc.nodes.find((n) => n.id === nodeId);
    if (!node) {
      throw new Error(`Node not found: ${nodeId}`);
    }

    if (node.kind === 'root') {
      const rootState: NodeRuntimeState = {
        workflowId: doc.id,
        ...(publicRunId ? { runId: publicRunId } : {}),
        nodeId: node.id,
        status: 'success',
        output: '',
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        exitCode: 0,
      };
      this.emitState(rootState);
      return rootState;
    }

    const installedTools = await this.registry.listTools();
    const toolsById = new Map<string, ToolManifest>(
      installedTools.map((t) => [t.manifest.id, t.manifest])
    );

    const manifest = node.toolId ? toolsById.get(node.toolId) : undefined;
    if (!manifest) {
      const missingState: NodeRuntimeState = {
        workflowId: doc.id,
        ...(publicRunId ? { runId: publicRunId } : {}),
        nodeId: node.id,
        status: 'failed',
        output: '',
        error: `Tool "${node.toolId}" is not installed.`,
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        exitCode: 1,
      };
      this.emitState(missingState);
      return missingState;
    }

    if (manifest.mode === 'config' || manifest.mode === 'supervisor') {
      const nonExecutableState: NodeRuntimeState = {
        workflowId: doc.id,
        ...(publicRunId ? { runId: publicRunId } : {}),
        nodeId: node.id,
        status: 'failed',
        output: '',
        error: `Tool "${manifest.id}" (${manifest.mode}) cannot run as a workflow node.`,
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        exitCode: 1,
      };
      this.emitState(nonExecutableState);
      return nonExecutableState;
    }

    const prevAttemptCount = this.getNodeState(doc.id, node.id, runId)?.attemptCount ?? 0;

    // Stop any previous active run on this node in this run scope
    await this.stopNode(doc.id, node.id, runId);

    const prevTreeViewFile = this.getNodeState(doc.id, node.id, runId)?.treeViewFile;

    const rawMergedParams: Record<string, unknown> = {
      ...node.params,
      ...(options.paramOverrides || {}),
    };

    const scopedDoc = stripBlueprintResolvedContext(doc, runId);
    const effectiveDoc: WorkflowDocument = {
      ...scopedDoc,
      nodes: scopedDoc.nodes.map((n) =>
        n.id === node.id
          ? { ...n, params: rawMergedParams, resolvedContext: undefined }
          : n
      ),
    };

    const liveStates = this.getWorkflowStates(doc.id, runId);
    delete liveStates[node.id];
    const parentContext = resolveNodeContext(
      effectiveDoc,
      node.id,
      toolsById,
      false,
      liveStates,
      effectiveInputs,
      options.baseContext
    );
    const commandContext: Record<string, string> = { ...parentContext };
    if (
      manifest.treeViewSelectable &&
      prevTreeViewFile &&
      fs.existsSync(prevTreeViewFile)
    ) {
      const upstreamTreeFile = parentContext.treeViewFile;
      let preferPrevTree = !upstreamTreeFile || !fs.existsSync(upstreamTreeFile);
      if (!preferPrevTree && upstreamTreeFile) {
        if (path.resolve(prevTreeViewFile) === path.resolve(upstreamTreeFile)) {
          preferPrevTree = true;
        } else {
          try {
            const prevMtime = fs.statSync(prevTreeViewFile).mtimeMs;
            const upstreamMtime = fs.statSync(upstreamTreeFile).mtimeMs;
            preferPrevTree = prevMtime >= upstreamMtime;
          } catch {
            preferPrevTree = true;
          }
        }
      }
      if (preferPrevTree) {
        commandContext.treeViewFile = prevTreeViewFile;
      }
    }
    const context = resolveNodeContext(
      effectiveDoc,
      node.id,
      toolsById,
      true,
      liveStates,
      effectiveInputs,
      options.baseContext
    );
    const parentScope = this.resolveParentScope(doc.id, node.parentId, runId);
    const nodeScope = {
      id: node.id,
      title: node.title,
    };

    const mergedParams: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rawMergedParams)) {
      mergedParams[k] =
        typeof v === 'string'
          ? renderTemplate(v, {
              params: {},
              inputs: effectiveInputs,
              context: commandContext,
              parent: parentScope,
              node: nodeScope,
            })
          : v;
    }

    const runDir = getRunDir(doc.id, runId);
    ensureDir(runDir);
    const outputFile = path.join(runDir, `${node.id}.out`);
    const logFile = path.join(runDir, `${node.id}.log`);
    const contextFile = path.join(runDir, `${node.id}.context.json`);
    fs.writeFileSync(outputFile, '', 'utf-8');
    fs.writeFileSync(logFile, '', 'utf-8');
    fs.rmSync(contextFile, { force: true });

    const command = renderTemplate(manifest.command, {
      params: mergedParams,
      inputs: effectiveInputs,
      context: commandContext,
      parent: parentScope,
      node: nodeScope,
    });

    const cwd =
      commandContext.cwd && fs.existsSync(commandContext.cwd)
        ? commandContext.cwd
        : context.cwd && fs.existsSync(context.cwd)
          ? context.cwd
          : process.cwd();
    const initialResolvedTitle = computeNodeTitle(
      manifest,
      mergedParams,
      context,
      undefined,
      undefined,
      effectiveInputs
    );

    const initialTreeViewFile = extractTreeViewFile(
      manifest,
      node,
      mergedParams,
      commandContext,
      '',
      undefined,
      effectiveInputs,
      node.resolvedContext
    );

    return this.executeNodeCommand({
      doc,
      runId,
      node,
      manifest,
      command,
      cwd,
      outputFile,
      logFile,
      contextFile,
      mergedParams,
      inputs: effectiveInputs,
      baseContext: commandContext,
      parentOutputFile: parentScope.outputFile,
      initialOutput: '',
      initialResolvedTitle,
      initialTreeViewFile,
      attemptCount: prevAttemptCount + 1,
    });
  }

  async assertCanFollowUp(
    doc: WorkflowDocument,
    nodeId: string,
    options: {
      runId?: string;
      inputs?: Record<string, unknown>;
      baseContext?: Record<string, string>;
    } = {}
  ): Promise<{
    node: WorkflowNode;
    manifest: ToolManifest;
    toolsById: Map<string, ToolManifest>;
    context: Record<string, string>;
  }> {
    const runId = normalizeRunId(options.runId);
    const effectiveInputs = resolveWorkflowInputs(doc, options.inputs);
    const node = doc.nodes.find((n) => n.id === nodeId);
    if (!node) {
      throw new Error(`Node not found: ${nodeId}`);
    }
    if (node.kind !== 'tool' || !node.toolId) {
      throw new Error('Only tool nodes support follow-up input');
    }

    const installedTools = await this.registry.listTools();
    const toolsById = new Map<string, ToolManifest>(
      installedTools.map((t) => [t.manifest.id, t.manifest])
    );
    const manifest = toolsById.get(node.toolId);
    if (!manifest) {
      throw new Error(`Tool "${node.toolId}" is not installed.`);
    }
    if (!manifest.followUp?.command) {
      throw new Error(`Tool "${manifest.id}" does not support follow-up input.`);
    }

    const scopedDoc = stripBlueprintResolvedContext(doc, runId);
    const liveStates = this.getWorkflowStates(doc.id, runId);
    const context = resolveNodeContext(
      scopedDoc,
      node.id,
      toolsById,
      true,
      liveStates,
      effectiveInputs,
      options.baseContext
    );

    const requiredKeys = manifest.followUp.requiresContext || [];
    const missing = requiredKeys.filter((k) => !context[k]);
    if (missing.length > 0) {
      throw new Error(`Missing required context for follow-up: ${missing.join(', ')}`);
    }

    return { node, manifest, toolsById, context };
  }

  async followUpNode(
    doc: WorkflowDocument,
    nodeId: string,
    rawInput: string,
    options: FollowUpNodeOptions = {}
  ): Promise<NodeRuntimeState> {
    const runId = normalizeRunId(options.runId);
    const publicRunId = runId === DEFAULT_RUN_ID ? undefined : runId;
    const effectiveInputs = resolveWorkflowInputs(doc, options.inputs);

    const input = rawInput.trim();
    if (!input) {
      throw new Error('Follow-up input cannot be empty.');
    }

    const { node, manifest, context } = await this.assertCanFollowUp(doc, nodeId, {
      runId,
      inputs: effectiveInputs,
      baseContext: options.baseContext,
    });

    const prevState = this.getNodeState(doc.id, node.id, runId);
    if (prevState?.status === 'running') {
      throw new Error('Node is currently running.');
    }

    const parentScope = this.resolveParentScope(doc.id, node.parentId, runId);
    const nodeScope = {
      id: node.id,
      title: node.title,
    };

    const rawMergedParams: Record<string, unknown> = {
      ...node.params,
      ...(options.paramOverrides || options.paramOverridesByNode?.[node.id] || {}),
    };
    const mergedParams: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rawMergedParams)) {
      mergedParams[k] =
        typeof v === 'string'
          ? renderTemplate(v, {
              params: {},
              inputs: effectiveInputs,
              context,
              parent: parentScope,
              node: nodeScope,
            })
          : v;
    }

    const runDir = getRunDir(doc.id, runId);
    ensureDir(runDir);
    const outputFile = path.join(runDir, `${node.id}.out`);
    const logFile = path.join(runDir, `${node.id}.log`);
    const contextFile = path.join(runDir, `${node.id}.context.json`);
    fs.writeFileSync(outputFile, '', 'utf-8');
    fs.rmSync(contextFile, { force: true });

    const targetTreeNode =
      options.targetTreeNode?.nodeId?.trim()
        ? {
            nodeId: options.targetTreeNode.nodeId.trim(),
            ...(options.targetTreeNode.nodeTitle?.trim()
              ? { nodeTitle: options.targetTreeNode.nodeTitle.trim() }
              : {}),
            ...(options.targetTreeNode.nodePath?.trim()
              ? { nodePath: options.targetTreeNode.nodePath.trim() }
              : {}),
          }
        : undefined;

    const command = renderTemplate(manifest.followUp!.command, {
      params: mergedParams,
      inputs: effectiveInputs,
      context,
      parent: parentScope,
      node: nodeScope,
      ...(targetTreeNode ? { tree: targetTreeNode } : {}),
      input,
    });

    const cwd = context.cwd && fs.existsSync(context.cwd) ? context.cwd : process.cwd();
    const prevOutput = prevState?.output || '';
    const scopePrefix = targetTreeNode?.nodeTitle ? `[${targetTreeNode.nodeTitle}] ` : '';
    const turnMarker = `${prevOutput ? (prevOutput.endsWith('\n') ? '\n' : '\n\n') : ''}› ${scopePrefix}${input}\n\n`;
    const initialOutput = (prevOutput + turnMarker).slice(-MAX_OUTPUT_CHARS);

    if (!fs.existsSync(logFile) && prevOutput) {
      fs.writeFileSync(logFile, prevOutput, 'utf-8');
    }
    fs.appendFileSync(logFile, turnMarker, 'utf-8');

    this.emitLog({
      workflowId: doc.id,
      ...(publicRunId ? { runId: publicRunId } : {}),
      nodeId: node.id,
      stream: 'system',
      chunk: turnMarker,
      timestamp: new Date().toISOString(),
    });

    const previousResolvedContext = {
      ...(runId === DEFAULT_RUN_ID ? node.resolvedContext || {} : {}),
      ...(prevState?.resolvedContext || {}),
    };

    const outcome = await this.executeNodeCommand({
      doc,
      runId,
      node,
      manifest,
      command,
      cwd,
      outputFile,
      logFile,
      contextFile,
      mergedParams,
      inputs: effectiveInputs,
      baseContext: context,
      parentOutputFile: parentScope.outputFile,
      initialOutput,
      initialResolvedTitle: prevState?.resolvedTitle,
      initialExternalUrl: prevState?.externalUrl,
      initialTreeViewFile: prevState?.treeViewFile,
      previousResolvedContext:
        Object.keys(previousResolvedContext).length > 0 ? previousResolvedContext : undefined,
      preservedCleanup: prevState?.cleanupStatus
        ? {
            cleanupStatus: prevState.cleanupStatus,
            cleanupReason: prevState.cleanupReason,
            cleanupResourceLabel: prevState.cleanupResourceLabel,
            cleanedAt: prevState.cleanedAt,
          }
        : undefined,
      inputEnv: input,
      targetTreeNode,
      isFollowUp: true,
      attemptCount: (prevState?.attemptCount ?? 0) + 1,
    });

    if (outcome.status === 'success') {
      if (node.pauseAfter) {
        const pausedState: NodeRuntimeState = {
          ...outcome,
          status: 'waiting',
          waitingReason: 'pause',
        };
        this.emitState(pausedState);
        return pausedState;
      }
      if (options.continueOnSuccess !== false) {
        const latestDoc = options.resolveDoc?.() ?? doc;
        const dynamicIncluded = options.resolveIncludedNodeIds?.();
        const effectiveIncluded =
          dynamicIncluded !== undefined ? dynamicIncluded : options.includedNodeIds;
        const normalizedIncluded =
          effectiveIncluded !== undefined
            ? normalizeIncludedNodeIds(latestDoc, effectiveIncluded)
            : undefined;
        const includedSet = normalizedIncluded ? new Set(normalizedIncluded) : undefined;
        const children = latestDoc.nodes.filter((n) => n.parentId === node.id);
        if (children.length > 0) {
          await this.runChildren(latestDoc, node.id, {
            runId,
            inputs: effectiveInputs,
            baseContext: options.baseContext,
            paramOverridesByNode: options.paramOverridesByNode,
            includedSet,
            keepDaemons: options.keepDaemons ?? true,
            resolveDoc: options.resolveDoc,
            resolveIncludedNodeIds: options.resolveIncludedNodeIds,
          });
        }
      }
    }

    return outcome;
  }

  private executeNodeCommand(opts: {
    doc: WorkflowDocument;
    runId: string;
    node: WorkflowNode;
    manifest: ToolManifest;
    command: string;
    cwd: string;
    outputFile: string;
    logFile: string;
    contextFile: string;
    mergedParams: Record<string, unknown>;
    inputs: Record<string, unknown>;
    baseContext: Record<string, string>;
    parentOutputFile: string;
    initialOutput: string;
    initialResolvedTitle?: string;
    initialExternalUrl?: string;
    initialTreeViewFile?: string;
    previousResolvedContext?: Record<string, string>;
    preservedCleanup?: Pick<
      NodeRuntimeState,
      'cleanupStatus' | 'cleanupReason' | 'cleanupResourceLabel' | 'cleanedAt'
    >;
    inputEnv?: string;
    targetTreeNode?: TreeFollowUpTarget;
    isFollowUp?: boolean;
    attemptCount?: number;
  }): Promise<NodeRuntimeState> {
    const {
      doc,
      runId,
      node,
      manifest,
      command,
      cwd,
      outputFile,
      logFile,
      contextFile,
      mergedParams,
      inputs,
      baseContext,
      parentOutputFile,
      initialOutput,
      initialResolvedTitle,
      initialExternalUrl,
      initialTreeViewFile,
      previousResolvedContext,
      preservedCleanup,
      inputEnv,
      targetTreeNode,
      isFollowUp,
      attemptCount,
    } = opts;

    const publicRunId = runId === DEFAULT_RUN_ID ? undefined : runId;
    const shell = process.env.SHELL || '/bin/zsh';
    const awaitInputCodes = new Set(manifest.awaitInputExitCodes || []);
    const handoffCodes = new Set(manifest.supervisorHandoff?.exitCodes || []);

    const state: NodeRuntimeState = {
      workflowId: doc.id,
      ...(publicRunId ? { runId: publicRunId } : {}),
      nodeId: node.id,
      status: 'running',
      command,
      cwd,
      startedAt: new Date().toISOString(),
      ...(attemptCount && attemptCount > 0 ? { attemptCount } : {}),
      output: initialOutput,
      outputFile,
      logFile,
      ...(initialResolvedTitle ? { resolvedTitle: initialResolvedTitle } : {}),
      ...(initialExternalUrl ? { externalUrl: initialExternalUrl } : {}),
      ...(initialTreeViewFile ? { treeViewFile: initialTreeViewFile } : {}),
      ...(previousResolvedContext ? { resolvedContext: { ...previousResolvedContext } } : {}),
      ...(preservedCleanup?.cleanupStatus ? { cleanupStatus: preservedCleanup.cleanupStatus } : {}),
      ...(preservedCleanup?.cleanupReason ? { cleanupReason: preservedCleanup.cleanupReason } : {}),
      ...(preservedCleanup?.cleanupResourceLabel
        ? { cleanupResourceLabel: preservedCleanup.cleanupResourceLabel }
        : {}),
      ...(preservedCleanup?.cleanedAt ? { cleanedAt: preservedCleanup.cleanedAt } : {}),
    };
    this.emitState({ ...state });

    return new Promise<NodeRuntimeState>((resolve) => {
      const child = spawn(shell, ['-c', command], {
        cwd,
        env: {
          ...process.env,
          TMIND_WORKFLOW_ID: doc.id,
          ...(publicRunId ? { TMIND_RUN_ID: publicRunId } : {}),
          TMIND_NODE_ID: node.id,
          TMIND_PARENT_OUTPUT_FILE: parentOutputFile,
          TMIND_CONTEXT_FILE: contextFile,
          ...(inputEnv !== undefined ? { TMIND_INPUT: inputEnv } : {}),
          ...(targetTreeNode?.nodeId ? { TMIND_TREE_NODE_ID: targetTreeNode.nodeId } : {}),
          ...(targetTreeNode?.nodeTitle ? { TMIND_TREE_NODE_TITLE: targetTreeNode.nodeTitle } : {}),
          ...(targetTreeNode?.nodePath ? { TMIND_TREE_NODE_PATH: targetTreeNode.nodePath } : {}),
        },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const key = stateKey(doc.id, runId, node.id);
      this.children.set(key, child);
      const nodeMeta: ActiveNodeMeta = {
        manifest,
        node,
        contextFile,
        mergedParams,
        baseContext,
        inputs,
        previousResolvedContext,
      };
      this.activeMeta.set(key, nodeMeta);
      state.pid = child.pid;
      this.emitState({ ...state });

      const isDaemon = !isFollowUp && manifest.mode === 'daemon';
      let settled = false;
      let daemonReady = false;
      let readyBuffer = '';
      let readyTimer: NodeJS.Timeout | undefined;
      let contextPollTimer: NodeJS.Timeout | undefined;
      let stallCheckTimer: NodeJS.Timeout | undefined;
      let lastContextMtimeMs = 0;
      let lastTreeMtimeMs = 0;
      const startedAtMs = Date.now();
      let lastActivityAtMs = startedAtMs;
      let stallNotified = false;
      let stdoutText = '';
      const MAX_STDOUT_CHARS = 512_000;
      const MAX_READY_BUFFER_CHARS = 4096;
      const readyRegex =
        isDaemon && manifest.readyPattern ? new RegExp(manifest.readyPattern, 'i') : null;

      const clearReadyTimer = () => {
        if (readyTimer) {
          clearTimeout(readyTimer);
          readyTimer = undefined;
        }
      };

      const clearContextPollTimer = () => {
        if (contextPollTimer) {
          clearInterval(contextPollTimer);
          contextPollTimer = undefined;
        }
      };

      const clearStallCheckTimer = () => {
        if (stallCheckTimer) {
          clearInterval(stallCheckTimer);
          stallCheckTimer = undefined;
        }
      };

      const markActivity = () => {
        lastActivityAtMs = Date.now();
        if (stallNotified || state.stalledAt) {
          stallNotified = false;
          state.stalledAt = undefined;
        }
      };

      const syncLiveContextIfChanged = (): boolean => {
        if (this.children.get(key) !== child) return false;
        let changed = false;
        try {
          if (fs.existsSync(contextFile)) {
            const mtimeMs = fs.statSync(contextFile).mtimeMs;
            if (mtimeMs !== lastContextMtimeMs) {
              lastContextMtimeMs = mtimeMs;
              markActivity();
              changed = this.captureEarlyContext(nodeMeta, state);
            }
          }
        } catch {
          // ignore
        }
        const treeFileCandidate =
          state.treeViewFile || state.resolvedContext?.treeViewFile || baseContext.treeViewFile;
        if (treeFileCandidate) {
          try {
            if (fs.existsSync(treeFileCandidate)) {
              const mtimeMs = fs.statSync(treeFileCandidate).mtimeMs;
              if (lastTreeMtimeMs > 0 && mtimeMs !== lastTreeMtimeMs) {
                markActivity();
              }
              lastTreeMtimeMs = mtimeMs;
            }
          } catch {
            // ignore
          }
        }
        return changed;
      };

      contextPollTimer = setInterval(() => {
        if (syncLiveContextIfChanged()) {
          this.emitState({ ...state });
        }
      }, 500);
      contextPollTimer.unref?.();

      stallCheckTimer = setInterval(() => {
        if (this.children.get(key) !== child) {
          clearStallCheckTimer();
          return;
        }
        if (state.status !== 'running' || (isDaemon && daemonReady)) {
          return;
        }
        const { idleTimeoutMs, maxDurationMs } = this.getEffectiveTimeouts(
          doc.id,
          runId,
          manifest,
          node.id
        );
        if (!idleTimeoutMs && !maxDurationMs) {
          return;
        }
        const nowMs = Date.now();
        const idleMs = nowMs - lastActivityAtMs;
        const elapsedMs = nowMs - startedAtMs;
        let reason: 'idle' | 'max_duration' | null = null;
        if (maxDurationMs && elapsedMs >= maxDurationMs) {
          reason = 'max_duration';
        } else if (idleTimeoutMs && idleMs >= idleTimeoutMs) {
          reason = 'idle';
        }
        if (reason && !stallNotified) {
          stallNotified = true;
          state.stalledAt = new Date(nowMs).toISOString();
          this.emitState({ ...state });
          const stalledEvent: NodeStalledEvent = {
            workflowId: doc.id,
            ...(publicRunId ? { runId: publicRunId } : {}),
            nodeId: node.id,
            reason,
            idleMs,
            elapsedMs,
            state: { ...state },
          };
          this.emit('node:stalled', stalledEvent);
        }
      }, 1000);
      stallCheckTimer.unref?.();

      const resolveHandoffInstruction = (): string | undefined => {
        const fileContext = readContextFile(contextFile);
        if (fileContext?.supervisorInstruction && fileContext.supervisorInstruction.trim()) {
          return fileContext.supervisorInstruction.trim();
        }
        if (manifest.supervisorHandoff?.instruction) {
          const parsedJson = stdoutText ? parseOutputJson(stdoutText) : undefined;
          const rendered = renderTemplate(manifest.supervisorHandoff.instruction, {
            params: mergedParams,
            inputs,
            context: { ...baseContext, ...(state.resolvedContext || {}) },
            parent: { output: '', outputFile: parentOutputFile },
            node: { id: node.id, title: node.title },
            output: { raw: stdoutText, json: parsedJson, context: fileContext },
          }).trim();
          if (rendered) {
            return rendered;
          }
        }
        const trimmedStdout = stdoutText.trim();
        return trimmedStdout || undefined;
      };

      const applyRuntimeProvides = () => {
        const fileContext = readContextFile(contextFile);
        const resolved = extractRuntimeProvides(
          manifest,
          node,
          mergedParams,
          baseContext,
          stdoutText,
          fileContext,
          inputs
        );
        const merged = {
          ...(previousResolvedContext || {}),
          ...resolved,
        };
        if (Object.keys(merged).length > 0) {
          state.resolvedContext = merged;
        }
        this.applyCleanupAvailability(state, manifest, node, mergedParams, baseContext, inputs);

        const parsedJson = stdoutText ? parseOutputJson(stdoutText) : undefined;
        const computedTitle = computeNodeTitle(
          manifest,
          mergedParams,
          { ...baseContext, ...merged },
          undefined,
          { raw: stdoutText, json: parsedJson, context: fileContext },
          inputs
        );
        if (computedTitle) {
          state.resolvedTitle = computedTitle;
        }

        const extUrl = extractExternalUrl(
          manifest,
          node,
          mergedParams,
          baseContext,
          stdoutText,
          fileContext,
          inputs,
          merged
        );
        if (extUrl) {
          state.externalUrl = extUrl;
        }

        const extLinks = extractExternalLinks(
          manifest,
          node,
          mergedParams,
          baseContext,
          stdoutText,
          fileContext,
          inputs,
          merged
        );
        if (extLinks) {
          state.externalLinks = extLinks;
        }

        const treeFile = extractTreeViewFile(
          manifest,
          node,
          mergedParams,
          baseContext,
          stdoutText,
          fileContext,
          inputs,
          merged
        );
        if (treeFile) {
          state.treeViewFile = treeFile;
        }
      };

      const settle = (finalState: NodeRuntimeState) => {
        if (settled) return;
        settled = true;
        clearReadyTimer();
        resolve(finalState);
      };

      const markDaemonReady = () => {
        if (this.children.get(key) !== child || state.status !== 'running') return;
        daemonReady = true;
        clearReadyTimer();
        clearStallCheckTimer();
        state.stalledAt = undefined;
        applyRuntimeProvides();
        state.status = 'ready';
        this.emitState({ ...state });
        settle({ ...state });
      };

      if (isDaemon) {
        const delay = manifest.readyTimeoutMs ?? 1500;
        readyTimer = setTimeout(() => {
          if (this.children.get(key) === child && state.status === 'running') {
            markDaemonReady();
          }
        }, delay);
      }

      const appendOutput = (stream: 'stdout' | 'stderr', buf: Buffer) => {
        if (this.children.get(key) !== child) return;
        markActivity();
        const chunk = buf.toString('utf-8');
        if (stream === 'stdout') {
          fs.appendFileSync(outputFile, chunk, 'utf-8');
          stdoutText = (stdoutText + chunk).slice(-MAX_STDOUT_CHARS);
        }
        fs.appendFileSync(logFile, chunk, 'utf-8');
        const live = this.states.get(key);
        if (live) {
          state.status = live.status;
          state.waitingReason = live.waitingReason;
        }
        state.output = (state.output + chunk).slice(-MAX_OUTPUT_CHARS);
        syncLiveContextIfChanged();
        this.emitLog({
          workflowId: doc.id,
          ...(publicRunId ? { runId: publicRunId } : {}),
          nodeId: node.id,
          stream,
          chunk,
          timestamp: new Date().toISOString(),
        });
        this.emitState({ ...state });

        if (isDaemon && !daemonReady && readyRegex) {
          readyBuffer = (readyBuffer + chunk).slice(-MAX_READY_BUFFER_CHARS);
          if (readyRegex.test(readyBuffer)) {
            markDaemonReady();
          }
        }
      };

      child.stdout?.on('data', (buf: Buffer) => appendOutput('stdout', buf));
      child.stderr?.on('data', (buf: Buffer) => appendOutput('stderr', buf));

      child.on('error', (err) => {
        clearReadyTimer();
        clearContextPollTimer();
        clearStallCheckTimer();
        state.stalledAt = undefined;
        const isCurrentChild = this.children.get(key) === child;
        if (isCurrentChild) {
          this.children.delete(key);
          this.activeMeta.delete(key);
        } else {
          const latest = this.states.get(key);
          this.settleTreeViewIfIdle(
            latest?.treeViewFile,
            latest?.resolvedContext?.treeViewFile,
            state.treeViewFile,
            state.resolvedContext?.treeViewFile,
            baseContext.treeViewFile
          );
          settle(
            latest && latest.status === 'stopped'
              ? latest
              : {
                  ...state,
                  status: 'stopped',
                  waitingReason: undefined,
                  endedAt: new Date().toISOString(),
                }
          );
          return;
        }
        state.status = 'failed';
        state.waitingReason = undefined;
        state.error = err.message;
        state.endedAt = new Date().toISOString();
        state.exitCode = 1;
        this.emitState({ ...state });
        this.settleTreeViewIfIdle(
          state.treeViewFile,
          state.resolvedContext?.treeViewFile,
          baseContext.treeViewFile
        );
        settle({ ...state });
      });

      child.on('close', (code) => {
        clearReadyTimer();
        clearContextPollTimer();
        clearStallCheckTimer();
        state.stalledAt = undefined;
        const isCurrentChild = this.children.get(key) === child;
        if (isCurrentChild) {
          this.children.delete(key);
          this.activeMeta.delete(key);
        } else {
          const latest = this.states.get(key);
          this.settleTreeViewIfIdle(
            latest?.treeViewFile,
            latest?.resolvedContext?.treeViewFile,
            state.treeViewFile,
            state.resolvedContext?.treeViewFile,
            baseContext.treeViewFile
          );
          settle(
            latest && latest.status === 'stopped'
              ? latest
              : {
                  ...state,
                  status: 'stopped',
                  waitingReason: undefined,
                  endedAt: new Date().toISOString(),
                  exitCode: code,
                }
          );
          return;
        }

        const live = this.states.get(key);
        if (live) {
          state.status = live.status;
          state.waitingReason = live.waitingReason;
        }
        state.endedAt = new Date().toISOString();
        state.exitCode = code;

        if (state.status !== 'stopped') {
          if (isDaemon && !daemonReady) {
            if (code !== null && code !== 0 && handoffCodes.has(code)) {
              state.status = 'waiting';
              state.waitingReason = 'supervisor';
              applyRuntimeProvides();
              state.handoffInstruction = resolveHandoffInstruction();
            } else if (code !== null && code !== 0 && awaitInputCodes.has(code)) {
              state.status = 'waiting';
              state.waitingReason = 'input';
              applyRuntimeProvides();
            } else {
              state.status = 'failed';
              state.waitingReason = undefined;
              if (code === 0 && !state.error) {
                state.error = 'Daemon exited before becoming ready (exit code 0).';
              }
              this.captureEarlyContext(nodeMeta, state);
            }
          } else if (code === 0) {
            if (state.status === 'waiting' && state.waitingReason === 'pause') {
              applyRuntimeProvides();
            } else {
              state.status = 'success';
              state.waitingReason = undefined;
              state.handoffInstruction = undefined;
              applyRuntimeProvides();
            }
          } else if (code !== null && handoffCodes.has(code)) {
            state.status = 'waiting';
            state.waitingReason = 'supervisor';
            applyRuntimeProvides();
            state.handoffInstruction = resolveHandoffInstruction();
          } else if (code !== null && awaitInputCodes.has(code)) {
            state.status = 'waiting';
            state.waitingReason = 'input';
            applyRuntimeProvides();
          } else {
            state.status = 'failed';
            state.waitingReason = undefined;
            this.captureEarlyContext(nodeMeta, state);
          }
        }
        this.settleTreeViewIfIdle(
          state.treeViewFile,
          state.resolvedContext?.treeViewFile,
          baseContext.treeViewFile
        );
        let detectedTreeIssues: NodeIssuesEvent['stats'] | undefined;
        if (state.status === 'success') {
          const resolvedTreeFile =
            state.treeViewFile ||
            state.resolvedContext?.treeViewFile ||
            (manifest.treeViewFile ? baseContext.treeViewFile : undefined);
          if (resolvedTreeFile) {
            try {
              const treeRead = readTreeViewFile(resolvedTreeFile);
              if (
                treeRead.exists &&
                treeRead.stats &&
                (treeRead.stats.failed > 0 || treeRead.stats.blocked > 0)
              ) {
                detectedTreeIssues = treeRead.stats;
                state.status = 'waiting';
                state.waitingReason = 'issues';
              }
            } catch {
              // ignore unreadable tree file
            }
          }
        }
        this.emitState({ ...state });
        if (detectedTreeIssues) {
          const issuesEvent: NodeIssuesEvent = {
            workflowId: doc.id,
            ...(publicRunId ? { runId: publicRunId } : {}),
            nodeId: node.id,
            issueType: 'tree_failures',
            stats: detectedTreeIssues,
            state: { ...state },
          };
          this.emit('node:issues', issuesEvent);
        }
        settle({ ...state });
      });
    });
  }

  private async runChildren(
    doc: WorkflowDocument,
    parentId: string,
    options: {
      runId: string;
      inputs: Record<string, unknown>;
      baseContext?: Record<string, string>;
      paramOverridesByNode?: Record<string, Record<string, unknown>>;
      includedSet?: ReadonlySet<string>;
      reuseCompletedSet?: ReadonlySet<string>;
      executedNodeIds?: Set<string>;
      keepDaemons?: boolean;
      resolveDoc?: () => WorkflowDocument | undefined;
      resolveIncludedNodeIds?: () => string[] | undefined;
    }
  ): Promise<{ allOk: boolean; paused: boolean }> {
    let allOk = true;
    let paused = false;

    const getLatestDoc = () => options.resolveDoc?.() ?? doc;
    const getLatestIncludedSet = (latestDoc: WorkflowDocument): ReadonlySet<string> | undefined => {
      if (options.resolveIncludedNodeIds) {
        const dynamicIncluded = options.resolveIncludedNodeIds();
        if (dynamicIncluded !== undefined) {
          const normalized = normalizeIncludedNodeIds(latestDoc, dynamicIncluded);
          return normalized ? new Set(normalized) : undefined;
        }
      }
      return options.includedSet;
    };

    const runSubtree = async (currParentId: string): Promise<void> => {
      const latestDoc = getLatestDoc();
      const latestIncludedSet = getLatestIncludedSet(latestDoc);
      const children = latestDoc.nodes.filter((n) => {
        if (n.parentId !== currParentId || n.kind !== 'tool') {
          return false;
        }
        if (latestIncludedSet) {
          return latestIncludedSet.has(n.id);
        }
        return !n.manualOnly;
      });
      if (children.length === 0) {
        return;
      }

      // Sibling nodes execute in parallel
      await Promise.all(
        children.map(async (child) => {
          const existing = this.getNodeState(latestDoc.id, child.id, options.runId);
          const alreadyCompleted =
            existing?.status === 'success' || existing?.status === 'ready';
          if (
            alreadyCompleted &&
            (options.reuseCompletedSet?.has(child.id) ||
              (Boolean(child.runOnce) && !child.manualOnly))
          ) {
            await runSubtree(child.id);
            return;
          }

          options.executedNodeIds?.add(child.id);
          const docForRun = getLatestDoc();
          const outcome = await this.runNode(docForRun, child.id, {
            runId: options.runId,
            inputs: options.inputs,
            baseContext: options.baseContext,
            paramOverrides: options.paramOverridesByNode?.[child.id],
          });

          const latest = this.getNodeState(docForRun.id, child.id, options.runId) || outcome;
          const refreshedChild =
            getLatestDoc().nodes.find((n) => n.id === child.id) ?? child;

          if (latest.status === 'waiting') {
            paused = true;
            return;
          }

          if ((latest.status === 'success' || latest.status === 'ready') && refreshedChild.pauseAfter) {
            const pausedState: NodeRuntimeState = {
              ...latest,
              status: 'waiting',
              waitingReason: 'pause',
            };
            this.emitState(pausedState);
            paused = true;
            return;
          }

          const canContinue = latest.status === 'success' || latest.status === 'ready';
          if (!canContinue) {
            allOk = false;
            return;
          }
          await runSubtree(child.id);
        })
      );
    };

    await runSubtree(parentId);
    return { allOk, paused };
  }

  async runWorkflow(
    doc: WorkflowDocument,
    options: RunWorkflowOptions = {}
  ): Promise<RunWorkflowResult> {
    const runId = normalizeRunId(options.runId);
    const publicRunId = runId === DEFAULT_RUN_ID ? undefined : runId;
    const initialDoc = options.resolveDoc?.() ?? doc;
    const effectiveInputs = resolveWorkflowInputs(initialDoc, options.inputs);
    const startId = options.fromNodeId || 'root';
    const initialRawIncluded =
      options.resolveIncludedNodeIds?.() ?? options.includedNodeIds;
    const normalizedIncluded =
      initialRawIncluded !== undefined
        ? normalizeIncludedNodeIds(initialDoc, initialRawIncluded)
        : undefined;
    const includedSet = normalizedIncluded ? new Set(normalizedIncluded) : undefined;
    const reuseCompletedSet =
      options.reuseCompletedNodeIds && options.reuseCompletedNodeIds.length > 0
        ? new Set(options.reuseCompletedNodeIds)
        : undefined;
    let allOk = true;
    let paused = false;
    const executedNodeIds = new Set<string>();

    const startNode = initialDoc.nodes.find((n) => n.id === startId);
    if (!startNode) {
      throw new Error(`Start node not found: ${startId}`);
    }

    if (startNode.kind === 'tool') {
      const existing = this.getNodeState(initialDoc.id, startNode.id, runId);
      if (
        reuseCompletedSet?.has(startNode.id) &&
        (existing?.status === 'success' || existing?.status === 'ready')
      ) {
        const sub = await this.runChildren(initialDoc, startNode.id, {
          runId,
          inputs: effectiveInputs,
          baseContext: options.baseContext,
          paramOverridesByNode: options.paramOverridesByNode,
          includedSet,
          reuseCompletedSet,
          executedNodeIds,
          keepDaemons: options.keepDaemons,
          resolveDoc: options.resolveDoc,
          resolveIncludedNodeIds: options.resolveIncludedNodeIds,
        });
        allOk = allOk && sub.allOk;
        paused = paused || sub.paused;
      } else {
        executedNodeIds.add(startNode.id);
        const outcome = await this.runNode(initialDoc, startNode.id, {
          runId,
          inputs: effectiveInputs,
          baseContext: options.baseContext,
          paramOverrides: options.paramOverridesByNode?.[startNode.id],
        });
        const latest = this.getNodeState(initialDoc.id, startNode.id, runId) || outcome;
        const refreshedStartNode =
          (options.resolveDoc?.() ?? initialDoc).nodes.find((n) => n.id === startNode.id) ??
          startNode;
        if (latest.status === 'waiting') {
          paused = true;
        } else if (
          (latest.status === 'success' || latest.status === 'ready') &&
          refreshedStartNode.pauseAfter
        ) {
          this.emitState({
            ...latest,
            status: 'waiting',
            waitingReason: 'pause',
          });
          paused = true;
        } else if (latest.status === 'success' || latest.status === 'ready') {
          const sub = await this.runChildren(initialDoc, startNode.id, {
            runId,
            inputs: effectiveInputs,
            baseContext: options.baseContext,
            paramOverridesByNode: options.paramOverridesByNode,
            includedSet,
            reuseCompletedSet,
            executedNodeIds,
            keepDaemons: options.keepDaemons,
            resolveDoc: options.resolveDoc,
            resolveIncludedNodeIds: options.resolveIncludedNodeIds,
          });
          allOk = allOk && sub.allOk;
          paused = paused || sub.paused;
        } else {
          allOk = false;
        }
      }
    } else {
      const sub = await this.runChildren(initialDoc, startNode.id, {
        runId,
        inputs: effectiveInputs,
        baseContext: options.baseContext,
        paramOverridesByNode: options.paramOverridesByNode,
        includedSet,
        reuseCompletedSet,
        executedNodeIds,
        keepDaemons: options.keepDaemons,
        resolveDoc: options.resolveDoc,
        resolveIncludedNodeIds: options.resolveIncludedNodeIds,
      });
      allOk = allOk && sub.allOk;
      paused = paused || sub.paused;
    }

    const finalDoc = options.resolveDoc?.() ?? initialDoc;
    const finalRawIncluded =
      options.resolveIncludedNodeIds?.() ?? options.includedNodeIds;
    const finalNormalizedIncluded =
      finalRawIncluded !== undefined
        ? normalizeIncludedNodeIds(finalDoc, finalRawIncluded)
        : undefined;
    const effectiveScopeNodeIds =
      finalNormalizedIncluded ?? resolveDefaultAutoExecutionScope(finalDoc, startId);

    if (!options.keepDaemons) {
      await this.stopRun(finalDoc.id, runId);
    }

    const states = this.getWorkflowStates(finalDoc.id, runId);
    const status = computeRunStatus(finalDoc, states, finalNormalizedIncluded);
    const result: RunWorkflowResult = {
      workflowId: finalDoc.id,
      ...(publicRunId ? { runId: publicRunId } : {}),
      ok: allOk,
      paused,
      status,
      states,
      ...(effectiveScopeNodeIds.length > 0 ? { scopeNodeIds: effectiveScopeNodeIds } : {}),
      ...(executedNodeIds.size > 0 ? { executedNodeIds: Array.from(executedNodeIds) } : {}),
    };
    this.emit('workflow:done', result);
    return result;
  }

  async continueFromNode(
    doc: WorkflowDocument,
    nodeId: string,
    options: ContinueNodeOptions = {}
  ): Promise<RunWorkflowResult> {
    const runId = normalizeRunId(options.runId);
    const publicRunId = runId === DEFAULT_RUN_ID ? undefined : runId;
    const initialDoc = options.resolveDoc?.() ?? doc;
    const effectiveInputs = resolveWorkflowInputs(initialDoc, options.inputs);
    const initialRawIncluded =
      options.resolveIncludedNodeIds?.() ?? options.includedNodeIds;
    const normalizedIncluded =
      initialRawIncluded !== undefined
        ? normalizeIncludedNodeIds(initialDoc, initialRawIncluded)
        : undefined;
    const includedSet = normalizedIncluded ? new Set(normalizedIncluded) : undefined;

    const node = initialDoc.nodes.find((n) => n.id === nodeId);
    if (!node) {
      throw new Error(`Node not found: ${nodeId}`);
    }

    if (node.kind === 'root') {
      return this.runWorkflow(initialDoc, {
        runId,
        inputs: effectiveInputs,
        baseContext: options.baseContext,
        fromNodeId: 'root',
        includedNodeIds: normalizedIncluded,
        paramOverridesByNode: options.paramOverridesByNode,
        keepDaemons: options.keepDaemons ?? true,
        resolveDoc: options.resolveDoc,
        resolveIncludedNodeIds: options.resolveIncludedNodeIds,
      });
    }

    const current = this.getNodeState(initialDoc.id, node.id, runId);

    // If node hasn't succeeded/waited yet (idle/failed/stopped), run it first and continue downstream
    if (
      !current ||
      current.status === 'idle' ||
      current.status === 'failed' ||
      current.status === 'stopped'
    ) {
      return this.runWorkflow(initialDoc, {
        runId,
        inputs: effectiveInputs,
        baseContext: options.baseContext,
        fromNodeId: node.id,
        includedNodeIds: normalizedIncluded,
        paramOverridesByNode: options.paramOverridesByNode,
        keepDaemons: options.keepDaemons ?? true,
        resolveDoc: options.resolveDoc,
        resolveIncludedNodeIds: options.resolveIncludedNodeIds,
      });
    }

    if (current.status === 'running') {
      throw new Error('Node is currently running.');
    }

    const executedNodeIds = new Set<string>();

    // Waiting node: confirm completion (e.g. user finished conversation externally or supervisor finished handoff) and run children
    if (current.status === 'waiting') {
      executedNodeIds.add(node.id);
      const isLiveChild = this.children.has(stateKey(initialDoc.id, runId, node.id));
      const completion = options.completion;
      const cleanedContext: Record<string, string> = {};
      if (completion?.context && typeof completion.context === 'object') {
        for (const [k, v] of Object.entries(completion.context)) {
          if (!k || v === undefined || v === null) continue;
          const str = typeof v === 'string' ? v.trim() : String(v).trim();
          if (str) cleanedContext[k] = str;
        }
      }
      const mergedContext =
        Object.keys(cleanedContext).length > 0
          ? { ...(current.resolvedContext || {}), ...cleanedContext }
          : current.resolvedContext;

      const completionText =
        (typeof completion?.output === 'string' && completion.output.trim()
          ? completion.output.trim()
          : '') ||
        (typeof completion?.summary === 'string' && completion.summary.trim()
          ? completion.summary.trim()
          : '');

      let nextOutput = current.output || '';
      if (completionText) {
        const prefix = nextOutput && !nextOutput.endsWith('\n') ? '\n\n' : nextOutput ? '\n' : '';
        const block = `${prefix}[supervisor] ${completionText}\n`;
        nextOutput = (nextOutput + block).slice(-MAX_OUTPUT_CHARS);

        const runDir = getRunDir(initialDoc.id, runId);
        ensureDir(runDir);
        const outputFile = current.outputFile || path.join(runDir, `${node.id}.out`);
        const logFile = current.logFile || path.join(runDir, `${node.id}.log`);
        try {
          fs.writeFileSync(outputFile, `${completionText}\n`, 'utf-8');
        } catch {
          // ignore write error
        }
        try {
          fs.appendFileSync(logFile, block, 'utf-8');
        } catch {
          // ignore log append error
        }
        this.emitLog({
          workflowId: initialDoc.id,
          ...(publicRunId ? { runId: publicRunId } : {}),
          nodeId: node.id,
          stream: 'system',
          chunk: block,
          timestamp: new Date().toISOString(),
        });
      }

      const nextExternalUrl =
        typeof completion?.externalUrl === 'string' && completion.externalUrl.trim()
          ? completion.externalUrl.trim()
          : current.externalUrl;

      this.emitState({
        ...current,
        status: isLiveChild ? 'ready' : 'success',
        waitingReason: undefined,
        output: nextOutput,
        ...(mergedContext ? { resolvedContext: mergedContext } : {}),
        ...(nextExternalUrl ? { externalUrl: nextExternalUrl } : {}),
        ...(isLiveChild ? {} : { endedAt: new Date().toISOString() }),
      });
    }

    const sub = await this.runChildren(initialDoc, node.id, {
      runId,
      inputs: effectiveInputs,
      baseContext: options.baseContext,
      paramOverridesByNode: options.paramOverridesByNode,
      includedSet,
      executedNodeIds,
      keepDaemons: options.keepDaemons ?? true,
      resolveDoc: options.resolveDoc,
      resolveIncludedNodeIds: options.resolveIncludedNodeIds,
    });

    const finalDoc = options.resolveDoc?.() ?? initialDoc;
    const finalRawIncluded =
      options.resolveIncludedNodeIds?.() ?? options.includedNodeIds;
    const finalNormalizedIncluded =
      finalRawIncluded !== undefined
        ? normalizeIncludedNodeIds(finalDoc, finalRawIncluded)
        : undefined;
    const effectiveScopeNodeIds =
      finalNormalizedIncluded ?? resolveDefaultAutoExecutionScope(finalDoc, node.id);

    if (options.keepDaemons === false) {
      await this.stopRun(finalDoc.id, runId);
    }

    const states = this.getWorkflowStates(finalDoc.id, runId);
    const status = computeRunStatus(finalDoc, states, finalNormalizedIncluded);
    const result: RunWorkflowResult = {
      workflowId: finalDoc.id,
      ...(publicRunId ? { runId: publicRunId } : {}),
      ok: sub.allOk,
      paused: sub.paused,
      status,
      states,
      ...(effectiveScopeNodeIds.length > 0 ? { scopeNodeIds: effectiveScopeNodeIds } : {}),
      ...(executedNodeIds.size > 0 ? { executedNodeIds: Array.from(executedNodeIds) } : {}),
    };
    this.emit('workflow:done', result);
    return result;
  }

  async getBlueprintStatesWithCleanup(
    doc: WorkflowDocument
  ): Promise<Record<string, NodeRuntimeState>> {
    const states = this.getWorkflowStates(doc.id);
    const installedTools = await this.registry.listTools();
    const toolsById = new Map<string, ToolManifest>(
      installedTools.map((t) => [t.manifest.id, t.manifest])
    );

    for (const node of doc.nodes) {
      if (node.kind !== 'tool' || !node.toolId) continue;
      const manifest = toolsById.get(node.toolId);
      if (!manifest) continue;

      const existing = states[node.id];
      const effectiveResolvedContext = existing?.resolvedContext || node.resolvedContext;
      const isCleanable =
        Boolean(manifest.cleanup?.command) &&
        isNodeContextCleanable(manifest, effectiveResolvedContext);

      let parentContext: Record<string, string> | undefined;
      const getParentContext = () => {
        if (!parentContext) {
          parentContext = node.parentId
            ? resolveNodeContext(doc, node.parentId, toolsById, true, states)
            : {};
        }
        return parentContext;
      };

      const persistedExternalUrl =
        !existing?.externalUrl && effectiveResolvedContext
          ? extractExternalUrl(
              manifest,
              node,
              node.params,
              getParentContext(),
              '',
              undefined,
              undefined,
              effectiveResolvedContext
            )
          : undefined;

      const persistedExternalLinks =
        !existing?.externalLinks && effectiveResolvedContext
          ? extractExternalLinks(
              manifest,
              node,
              node.params,
              getParentContext(),
              '',
              undefined,
              undefined,
              effectiveResolvedContext
            )
          : undefined;

      const persistedTreeViewFile = !existing?.treeViewFile
        ? extractTreeViewFile(
            manifest,
            node,
            node.params,
            getParentContext(),
            '',
            undefined,
            undefined,
            effectiveResolvedContext
          )
        : undefined;

      if (existing) {
        let next = existing;
        if (!existing.cleanupStatus && isCleanable) {
          const label = computeCleanupResourceLabel(
            manifest,
            node,
            node.params,
            { ...getParentContext(), ...(existing.resolvedContext || {}) }
          );
          next = {
            ...next,
            cleanupStatus: 'pending',
            ...(label ? { cleanupResourceLabel: label } : {}),
          };
        }
        if (persistedExternalUrl && !next.externalUrl) {
          next = {
            ...next,
            externalUrl: persistedExternalUrl,
          };
        }
        if (persistedExternalLinks && !next.externalLinks) {
          next = {
            ...next,
            externalLinks: persistedExternalLinks,
          };
        }
        if (persistedTreeViewFile && !next.treeViewFile) {
          next = {
            ...next,
            treeViewFile: persistedTreeViewFile,
          };
        }
        if (next !== existing) {
          states[node.id] = next;
        }
        continue;
      }

      if (isCleanable || persistedExternalUrl || persistedExternalLinks || persistedTreeViewFile) {
        const label = isCleanable
          ? computeCleanupResourceLabel(
              manifest,
              node,
              node.params,
              { ...getParentContext(), ...(node.resolvedContext || {}) }
            )
          : undefined;
        states[node.id] = {
          workflowId: doc.id,
          nodeId: node.id,
          status: isCleanable ? 'success' : 'idle',
          output: '',
          resolvedContext: { ...(node.resolvedContext || {}) },
          ...(persistedExternalUrl ? { externalUrl: persistedExternalUrl } : {}),
          ...(persistedExternalLinks ? { externalLinks: persistedExternalLinks } : {}),
          ...(persistedTreeViewFile ? { treeViewFile: persistedTreeViewFile } : {}),
          ...(isCleanable
            ? {
                cleanupStatus: 'pending',
                ...(label ? { cleanupResourceLabel: label } : {}),
              }
            : {}),
        };
      }
    }

    return states;
  }

  async cleanupRun(
    doc: WorkflowDocument,
    runId?: string,
    options: Omit<CleanupNodesOptions, 'runId'> = {}
  ): Promise<CleanupResult> {
    return this.cleanupNodes(doc, { ...options, runId });
  }

  async cleanupNodes(
    doc: WorkflowDocument,
    options: CleanupNodesOptions = {}
  ): Promise<CleanupResult> {
    const runId = normalizeRunId(options.runId);
    const publicRunId = runId === DEFAULT_RUN_ID ? undefined : runId;
    const effectiveInputs = resolveWorkflowInputs(doc, options.inputs);
    const force = Boolean(options.force);

    // 1. Stop any running processes in scope (including descendants) so file handles are released
    if (options.nodeIds && options.nodeIds.length > 0) {
      const stopIds = collectSubtreesIds(doc, options.nodeIds);
      await Promise.all(
        Array.from(stopIds).map((id) => this.stopNode(doc.id, id, runId))
      );
    } else {
      await this.stopRun(doc.id, runId);
    }

    const installedTools = await this.registry.listTools();
    const toolsById = new Map<string, ToolManifest>(
      installedTools.map((t) => [t.manifest.id, t.manifest])
    );

    const targetIds =
      options.nodeIds && options.nodeIds.length > 0
        ? new Set(options.nodeIds)
        : new Set(doc.nodes.filter((n) => n.kind === 'tool').map((n) => n.id));

    const scopedDoc = stripBlueprintResolvedContext(doc, runId);
    const liveStates = this.getWorkflowStates(doc.id, runId);

    interface CleanupCandidate {
      node: WorkflowNode;
      manifest: ToolManifest;
      ownContext: Record<string, string>;
      existingState?: NodeRuntimeState;
      depth: number;
      startedAt: string;
    }

    const candidates: CleanupCandidate[] = [];
    for (const node of doc.nodes) {
      if (node.kind !== 'tool' || !node.toolId || !targetIds.has(node.id)) {
        continue;
      }
      const manifest = toolsById.get(node.toolId);
      if (!manifest?.cleanup?.command) {
        continue;
      }

      const existingState = liveStates[node.id];
      if (existingState?.cleanupStatus === 'cleaned') {
        continue;
      }

      const ownContext =
        existingState?.resolvedContext ||
        (runId === DEFAULT_RUN_ID ? node.resolvedContext : undefined);

      if (!isNodeContextCleanable(manifest, ownContext)) {
        continue;
      }

      candidates.push({
        node,
        manifest,
        ownContext: { ...ownContext! },
        existingState,
        depth: getNodeDepth(doc, node.id),
        startedAt: existingState?.startedAt || '',
      });
    }

    // Reverse topological order: deepest child nodes first, then most recently started
    candidates.sort((a, b) => {
      if (b.depth !== a.depth) return b.depth - a.depth;
      return b.startedAt.localeCompare(a.startedAt);
    });

    const cleanedNodeIds: string[] = [];
    const blockedNodes: CleanupBlockedNode[] = [];
    const failedNodes: CleanupFailedNode[] = [];
    const shell = process.env.SHELL || '/bin/zsh';

    for (const item of candidates) {
      const { node, manifest, ownContext } = item;
      const cleanupCfg = manifest.cleanup!;
      const latestLiveStates = this.getWorkflowStates(doc.id, runId);
      const parentContext = node.parentId
        ? resolveNodeContext(
            scopedDoc,
            node.parentId,
            toolsById,
            true,
            latestLiveStates,
            effectiveInputs,
            options.baseContext
          )
        : options.baseContext
          ? { ...options.baseContext }
          : {};
      const mergedContext: Record<string, string> = {
        ...parentContext,
        ...ownContext,
      };

      const rawMergedParams: Record<string, unknown> = {
        ...node.params,
        ...(options.paramOverridesByNode?.[node.id] || {}),
      };
      const mergedParams: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rawMergedParams)) {
        mergedParams[k] =
          typeof v === 'string'
            ? renderTemplate(v, {
                params: {},
                inputs: effectiveInputs,
                context: mergedContext,
                parent: { output: '', outputFile: '' },
                node: { id: node.id, title: node.title },
              })
            : v;
      }

      const resourceLabel =
        item.existingState?.cleanupResourceLabel ||
        computeCleanupResourceLabel(manifest, node, mergedParams, mergedContext, effectiveInputs);

      const templateCmd =
        force && cleanupCfg.forceCommand ? cleanupCfg.forceCommand : cleanupCfg.command;
      const renderedCommand = renderTemplate(templateCmd, {
        params: mergedParams,
        inputs: effectiveInputs,
        context: mergedContext,
        parent: { output: '', outputFile: '' },
        node: { id: node.id, title: node.title },
      });

      let cleanupCwd = process.cwd();
      if (cleanupCfg.cwd) {
        const renderedCwd = renderTemplate(cleanupCfg.cwd, {
          params: mergedParams,
          inputs: effectiveInputs,
          context: mergedContext,
          parent: { output: '', outputFile: '' },
          node: { id: node.id, title: node.title },
        }).trim();
        if (renderedCwd && fs.existsSync(renderedCwd)) {
          cleanupCwd = renderedCwd;
        }
      } else if (parentContext.cwd && fs.existsSync(parentContext.cwd)) {
        cleanupCwd = parentContext.cwd;
      }

      const baseState: NodeRuntimeState = item.existingState
        ? { ...item.existingState }
        : {
            workflowId: doc.id,
            ...(publicRunId ? { runId: publicRunId } : {}),
            nodeId: node.id,
            status: 'stopped',
            output: '',
            resolvedContext: ownContext,
          };

      const cleaningState: NodeRuntimeState = {
        ...baseState,
        resolvedContext: baseState.resolvedContext || ownContext,
        cleanupStatus: 'cleaning',
        cleanupReason: undefined,
        ...(resourceLabel ? { cleanupResourceLabel: resourceLabel } : {}),
      };
      this.emitState(cleaningState);

      const headerLine = `${cleaningState.output && !cleaningState.output.endsWith('\n') ? '\n' : ''}\n[cleanup${force ? ':force' : ''}] ${resourceLabel || node.title}\n`;
      if (cleaningState.logFile && fs.existsSync(path.dirname(cleaningState.logFile))) {
        try {
          fs.appendFileSync(cleaningState.logFile, headerLine, 'utf-8');
        } catch {
          // ignore log append error
        }
      }
      cleaningState.output = (cleaningState.output + headerLine).slice(-MAX_OUTPUT_CHARS);
      this.emitLog({
        workflowId: doc.id,
        ...(publicRunId ? { runId: publicRunId } : {}),
        nodeId: node.id,
        stream: 'system',
        chunk: headerLine,
        timestamp: new Date().toISOString(),
      });
      this.emitState({ ...cleaningState });

      const execResult = await new Promise<{
        exitCode: number | null;
        stdout: string;
        stderr: string;
        error?: string;
      }>((resolve) => {
        const child = spawn(shell, ['-c', renderedCommand], {
          cwd: cleanupCwd,
          env: {
            ...process.env,
            TMIND_WORKFLOW_ID: doc.id,
            ...(publicRunId ? { TMIND_RUN_ID: publicRunId } : {}),
            TMIND_NODE_ID: node.id,
            TMIND_CLEANUP_FORCE: force ? '1' : '0',
          },
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });

        let stdout = '';
        let stderr = '';

        const onChunk = (stream: 'stdout' | 'stderr', buf: Buffer) => {
          const chunk = buf.toString('utf-8');
          if (stream === 'stdout') {
            stdout = (stdout + chunk).slice(-MAX_OUTPUT_CHARS);
          } else {
            stderr = (stderr + chunk).slice(-MAX_OUTPUT_CHARS);
          }
          if (cleaningState.logFile && fs.existsSync(path.dirname(cleaningState.logFile))) {
            try {
              fs.appendFileSync(cleaningState.logFile, chunk, 'utf-8');
            } catch {
              // ignore log append error
            }
          }
          cleaningState.output = (cleaningState.output + chunk).slice(-MAX_OUTPUT_CHARS);
          this.emitLog({
            workflowId: doc.id,
            ...(publicRunId ? { runId: publicRunId } : {}),
            nodeId: node.id,
            stream,
            chunk,
            timestamp: new Date().toISOString(),
          });
          this.emitState({ ...cleaningState });
        };

        child.stdout?.on('data', (buf: Buffer) => onChunk('stdout', buf));
        child.stderr?.on('data', (buf: Buffer) => onChunk('stderr', buf));
        child.on('error', (err) => {
          resolve({ exitCode: 1, stdout, stderr, error: err.message });
        });
        child.on('close', (code) => {
          resolve({ exitCode: code, stdout, stderr });
        });
      });

      const confirmForceCodes = new Set(cleanupCfg.confirmForceExitCodes || []);
      const nodeTitle = cleaningState.resolvedTitle || node.title;

      if (execResult.exitCode === 0) {
        const cleanedState: NodeRuntimeState = {
          ...cleaningState,
          cleanupStatus: 'cleaned',
          cleanupReason: undefined,
          cleanedAt: new Date().toISOString(),
        };
        this.emitState(cleanedState);
        cleanedNodeIds.push(node.id);
      } else if (
        !force &&
        execResult.exitCode !== null &&
        confirmForceCodes.has(execResult.exitCode) &&
        cleanupCfg.forceCommand
      ) {
        const reason = extractCleanupMessage(
          execResult.stdout,
          execResult.stderr,
          '资源存在未保存改动，需要确认强制清理'
        );
        const blockedState: NodeRuntimeState = {
          ...cleaningState,
          cleanupStatus: 'needs_force',
          cleanupReason: reason,
        };
        this.emitState(blockedState);
        blockedNodes.push({
          nodeId: node.id,
          nodeTitle,
          ...(resourceLabel ? { resourceLabel } : {}),
          reason,
        });
      } else {
        const errMsg =
          execResult.error ||
          extractCleanupMessage(
            execResult.stdout,
            execResult.stderr,
            `清理失败 (退出码 ${execResult.exitCode ?? 1})`
          );
        const failedState: NodeRuntimeState = {
          ...cleaningState,
          cleanupStatus: 'failed',
          cleanupReason: errMsg,
        };
        this.emitState(failedState);
        failedNodes.push({
          nodeId: node.id,
          nodeTitle,
          ...(resourceLabel ? { resourceLabel } : {}),
          error: errMsg,
        });
      }
    }

    const states = this.getWorkflowStates(doc.id, runId);
    return {
      workflowId: doc.id,
      ...(publicRunId ? { runId: publicRunId } : {}),
      ok: blockedNodes.length === 0 && failedNodes.length === 0,
      needsForce: blockedNodes.length > 0,
      cleanedNodeIds,
      blockedNodes,
      failedNodes,
      states,
    };
  }
}
