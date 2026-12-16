import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, getRunsDir } from './paths.js';
import {
  normalizeIncludedNodeIds,
  resolveDefaultAutoExecutionScope,
} from './execution-scope.js';
import { createId, normalizeWorkflowNote, resolveWorkflowInputs } from './workflow-store.js';
import {
  getRunSupervisors,
  isSupervisorStatusLive,
  selectPrimarySupervisor,
} from './supervisor-store.js';
import type {
  NodeRuntimeState,
  RunStatus,
  ToolParamField,
  WorkflowDocument,
  WorkflowNode,
  WorkflowRun,
  WorkflowRunSnapshot,
  WorkflowRunSummary,
} from './types.js';

const MAX_LOADED_OUTPUT_CHARS = 200_000;

function isSafeId(id: string): boolean {
  return Boolean(id) && !id.includes('/') && !id.includes('\\') && id !== '.' && id !== '..';
}

export function getWorkflowRunsDir(workflowId: string): string {
  return path.join(getRunsDir(), workflowId);
}

export function getRunDir(workflowId: string, runId?: string): string {
  if (!runId || runId === 'default') {
    return path.join(getRunsDir(), workflowId);
  }
  return path.join(getRunsDir(), workflowId, runId);
}

export function computeRunStatus(
  doc: WorkflowDocument | undefined,
  states: Record<string, NodeRuntimeState>,
  includedNodeIds?: readonly string[]
): RunStatus {
  const allToolNodes = doc ? doc.nodes.filter((n) => n.kind === 'tool') : [];
  let expectedToolNodes = allToolNodes;
  if (doc) {
    if (includedNodeIds !== undefined) {
      const includedSet = new Set(normalizeIncludedNodeIds(doc, includedNodeIds) || []);
      expectedToolNodes = allToolNodes.filter((n) => includedSet.has(n.id));
    } else {
      const autoSet = new Set(resolveDefaultAutoExecutionScope(doc, 'root'));
      expectedToolNodes = allToolNodes.filter((n) => autoSet.has(n.id));
    }
  }

  const relevantStates =
    allToolNodes.length > 0
      ? allToolNodes.map((n) => states[n.id]).filter((s): s is NodeRuntimeState => Boolean(s))
      : Object.values(states);

  if (relevantStates.some((s) => s.status === 'running')) {
    return 'running';
  }
  if (relevantStates.some((s) => s.status === 'waiting')) {
    return 'waiting';
  }
  if (relevantStates.some((s) => s.status === 'failed')) {
    return 'failed';
  }
  if (relevantStates.some((s) => s.status === 'stopped')) {
    return 'stopped';
  }
  if (relevantStates.some((s) => s.status === 'ready')) {
    return 'ready';
  }
  if (expectedToolNodes.length > 0) {
    const allCompleted = expectedToolNodes.every((n) => {
      const st = states[n.id]?.status;
      return st === 'success' || st === 'ready';
    });
    if (allCompleted) {
      return 'success';
    }
    if (relevantStates.length > 0) {
      return 'stopped';
    }
    return 'running';
  }
  return 'success';
}

export function deriveRunName(
  doc: WorkflowDocument,
  inputs: Record<string, unknown>,
  existingCount: number,
  explicitName?: string,
  paramOverridesByNode?: Record<string, Record<string, unknown>>
): string {
  if (explicitName?.trim()) {
    return explicitName.trim();
  }

  for (const field of doc.inputs || []) {
    const val = inputs[field.key];
    if (typeof val === 'string' && val.trim()) {
      const cleaned = val.trim().replace(/\s+/g, ' ');
      return cleaned.length > 36 ? `${cleaned.slice(0, 36)}…` : cleaned;
    }
  }

  for (const val of Object.values(inputs)) {
    if (typeof val === 'string' && val.trim()) {
      const cleaned = val.trim().replace(/\s+/g, ' ');
      return cleaned.length > 36 ? `${cleaned.slice(0, 36)}…` : cleaned;
    }
  }

  if (paramOverridesByNode) {
    for (const node of doc.nodes) {
      const overrides = paramOverridesByNode[node.id];
      if (!overrides) continue;
      for (const val of Object.values(overrides)) {
        if (typeof val === 'string' && val.trim()) {
          const cleaned = val.trim().replace(/\s+/g, ' ');
          return cleaned.length > 36 ? `${cleaned.slice(0, 36)}…` : cleaned;
        }
      }
    }
  }

  return `#${existingCount + 1}`;
}

export function countCleanableStates(
  states: Record<string, NodeRuntimeState> | undefined
): number {
  if (!states) return 0;
  let count = 0;
  for (const st of Object.values(states)) {
    if (
      st.cleanupStatus === 'pending' ||
      st.cleanupStatus === 'needs_force' ||
      st.cleanupStatus === 'failed'
    ) {
      count += 1;
    }
  }
  return count;
}

function deepClone<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value)) as T;
  }
}

export function createWorkflowRunSnapshot(doc: WorkflowDocument): WorkflowRunSnapshot {
  const normalizedNote = normalizeWorkflowNote(doc.note);
  const clonedNodes: WorkflowNode[] = doc.nodes.map((node) => {
    const clonedParams =
      node.params && typeof node.params === 'object' && !Array.isArray(node.params)
        ? deepClone(node.params)
        : {};
    return {
      id: node.id,
      parentId: node.parentId,
      kind: node.kind,
      ...(node.toolId ? { toolId: node.toolId } : {}),
      title: node.title,
      params: clonedParams,
      ...(node.pauseAfter ? { pauseAfter: true } : {}),
      ...(node.manualOnly ? { manualOnly: true } : {}),
      ...(node.runOnce && !node.manualOnly ? { runOnce: true } : {}),
      ...(node.supervisor ? { supervisor: deepClone(node.supervisor) } : {}),
      createdAt: node.createdAt,
    };
  });
  const clonedInputs: ToolParamField[] | undefined =
    Array.isArray(doc.inputs) && doc.inputs.length > 0 ? deepClone(doc.inputs) : undefined;

  return {
    name: doc.name,
    ...(normalizedNote ? { note: normalizedNote } : {}),
    ...(clonedInputs ? { inputs: clonedInputs } : {}),
    nodes: clonedNodes,
  };
}

export function ensureRunSnapshot(
  run: WorkflowRun,
  blueprintDoc: WorkflowDocument
): WorkflowRunSnapshot {
  if (run.snapshot && Array.isArray(run.snapshot.nodes)) {
    return run.snapshot;
  }
  const snapshot = createWorkflowRunSnapshot(blueprintDoc);
  run.snapshot = snapshot;
  return snapshot;
}

export function resolveRunWorkflowDocument(
  run: WorkflowRun | undefined,
  blueprintDoc?: WorkflowDocument
): WorkflowDocument | undefined {
  if (!run) {
    return blueprintDoc;
  }
  if (run.snapshot && Array.isArray(run.snapshot.nodes)) {
    return {
      version: 1,
      id: run.workflowId,
      name: run.snapshot.name || blueprintDoc?.name || run.name,
      ...(run.snapshot.note !== undefined ? { note: run.snapshot.note } : {}),
      updatedAt: run.updatedAt,
      ...(run.snapshot.inputs && run.snapshot.inputs.length > 0
        ? { inputs: run.snapshot.inputs }
        : {}),
      nodes: run.snapshot.nodes,
    };
  }
  return blueprintDoc;
}

export function toRunSummary(run: WorkflowRun): WorkflowRunSummary {
  const cleanableCount = countCleanableStates(run.states);
  const sessions = getRunSupervisors(run);
  const primarySupervisor = selectPrimarySupervisor(sessions);
  const activeSupervisorCount = sessions.filter((s) => isSupervisorStatusLive(s.status)).length;
  const totalInterventions = sessions.reduce((sum, s) => sum + (s.interventions || 0), 0);
  return {
    id: run.id,
    workflowId: run.workflowId,
    name: run.name,
    status: run.status,
    inputs: run.inputs,
    ...(run.paramOverridesByNode && Object.keys(run.paramOverridesByNode).length > 0
      ? { paramOverridesByNode: run.paramOverridesByNode }
      : {}),
    ...(run.includedNodeIds && run.includedNodeIds.length > 0
      ? { includedNodeIds: run.includedNodeIds }
      : {}),
    ...(cleanableCount > 0 ? { cleanableCount } : {}),
    ...(primarySupervisor?.status ? { supervisorStatus: primarySupervisor.status } : {}),
    ...(totalInterventions > 0 ? { supervisorInterventions: totalInterventions } : {}),
    ...(activeSupervisorCount > 0 ? { activeSupervisorCount } : {}),
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    startedAt: run.startedAt,
    ...(run.endedAt ? { endedAt: run.endedAt } : {}),
    ...(run.archivedAt ? { archivedAt: run.archivedAt } : {}),
  };
}

function hydrateStateOutput(state: NodeRuntimeState): NodeRuntimeState {
  const candidates = [state.logFile, state.outputFile].filter(
    (p): p is string => Boolean(p && fs.existsSync(p))
  );
  for (const filePath of candidates) {
    try {
      const raw = fs.readFileSync(filePath, 'utf-8');
      if (raw) {
        return {
          ...state,
          output: raw.slice(-MAX_LOADED_OUTPUT_CHARS),
        };
      }
    } catch {
      // ignore unreadable log file
    }
  }
  return state;
}

export class RunStore {
  private getRunFilePath(workflowId: string, runId: string): string {
    return path.join(getRunDir(workflowId, runId), 'run.json');
  }

  list(workflowId: string, activeRunIds?: Set<string>): WorkflowRunSummary[] {
    if (!isSafeId(workflowId)) return [];
    const dir = getWorkflowRunsDir(workflowId);
    if (!fs.existsSync(dir)) {
      return [];
    }

    const runs: WorkflowRunSummary[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const runFile = path.join(dir, entry.name, 'run.json');
      if (!fs.existsSync(runFile)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(runFile, 'utf-8')) as WorkflowRun;
        if (!parsed || !parsed.id || parsed.workflowId !== workflowId) continue;
        let status = parsed.status;
        if (
          activeRunIds &&
          !activeRunIds.has(parsed.id) &&
          (status === 'running' || status === 'ready')
        ) {
          status = 'stopped';
        }
        runs.push({
          ...toRunSummary(parsed),
          status,
        });
      } catch {
        // ignore corrupted run files
      }
    }

    return runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  load(
    workflowId: string,
    runId: string,
    options: { normalizeDeadActive?: boolean; doc?: WorkflowDocument } = {}
  ): WorkflowRun | undefined {
    if (!isSafeId(workflowId) || !isSafeId(runId)) return undefined;
    const runFile = this.getRunFilePath(workflowId, runId);
    if (!fs.existsSync(runFile)) {
      return undefined;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(runFile, 'utf-8')) as WorkflowRun;
      if (!parsed || !parsed.id) return undefined;

      const hydratedStates: Record<string, NodeRuntimeState> = {};
      let mutated = false;
      for (const [nodeId, rawState] of Object.entries(parsed.states || {})) {
        let next = hydrateStateOutput(rawState);
        if (
          options.normalizeDeadActive &&
          (next.status === 'running' || next.status === 'ready')
        ) {
          next = {
            ...next,
            status: 'stopped',
            endedAt: next.endedAt || new Date().toISOString(),
          };
          mutated = true;
        } else if (
          options.normalizeDeadActive &&
          next.status === 'waiting' &&
          !next.endedAt &&
          next.pid
        ) {
          next = {
            ...next,
            endedAt: new Date().toISOString(),
          };
        }
        hydratedStates[nodeId] = next;
      }

      const effectiveDoc = resolveRunWorkflowDocument(parsed, options.doc);
      const nextStatus = mutated
        ? computeRunStatus(effectiveDoc, hydratedStates, parsed.includedNodeIds)
        : options.normalizeDeadActive &&
            (parsed.status === 'running' || parsed.status === 'ready')
          ? 'stopped'
          : parsed.status;

      const rawSupervisors = getRunSupervisors(parsed);
      const nextSupervisors =
        rawSupervisors.length > 0
          ? rawSupervisors.map((sup) => {
              if (options.normalizeDeadActive && isSupervisorStatusLive(sup.status)) {
                return {
                  ...sup,
                  status: 'stopped' as const,
                  pid: undefined,
                  activeNodeId: undefined,
                  endedAt: sup.endedAt || new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                };
              }
              return sup;
            })
          : undefined;
      const nextSupervisor = nextSupervisors ? selectPrimarySupervisor(nextSupervisors) : undefined;

      return {
        ...parsed,
        ...(nextSupervisor ? { supervisor: nextSupervisor } : {}),
        ...(nextSupervisors ? { supervisors: nextSupervisors } : {}),
        status: nextStatus,
        states: hydratedStates,
      };
    } catch {
      return undefined;
    }
  }

  create(
    doc: WorkflowDocument,
    options: {
      name?: string;
      inputs?: Record<string, unknown>;
      baseContext?: Record<string, string>;
      paramOverridesByNode?: Record<string, Record<string, unknown>>;
      includedNodeIds?: string[];
    } = {}
  ): WorkflowRun {
    const now = new Date().toISOString();
    const resolvedInputs = resolveWorkflowInputs(doc, options.inputs);
    const cleanedBaseContext: Record<string, string> = {};
    if (options.baseContext && typeof options.baseContext === 'object' && !Array.isArray(options.baseContext)) {
      for (const [k, v] of Object.entries(options.baseContext)) {
        if (typeof v === 'string' && v.trim()) {
          cleanedBaseContext[k] = v.trim();
        }
      }
    }
    const cleanedOverrides: Record<string, Record<string, unknown>> = {};
    if (options.paramOverridesByNode && typeof options.paramOverridesByNode === 'object') {
      for (const [nodeId, params] of Object.entries(options.paramOverridesByNode)) {
        if (!params || typeof params !== 'object' || Array.isArray(params)) continue;
        const nextParams: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(params)) {
          if (v !== undefined) {
            nextParams[k] = v;
          }
        }
        if (Object.keys(nextParams).length > 0) {
          cleanedOverrides[nodeId] = nextParams;
        }
      }
    }
    const normalizedIncluded =
      options.includedNodeIds !== undefined
        ? normalizeIncludedNodeIds(doc, options.includedNodeIds)
        : undefined;
    const existing = this.list(doc.id);
    const run: WorkflowRun = {
      version: 1,
      id: createId('run'),
      workflowId: doc.id,
      name: deriveRunName(doc, resolvedInputs, existing.length, options.name, cleanedOverrides),
      status: 'running',
      inputs: resolvedInputs,
      ...(Object.keys(cleanedBaseContext).length > 0 ? { baseContext: cleanedBaseContext } : {}),
      ...(Object.keys(cleanedOverrides).length > 0
        ? { paramOverridesByNode: cleanedOverrides }
        : {}),
      ...(normalizedIncluded && normalizedIncluded.length > 0
        ? { includedNodeIds: normalizedIncluded }
        : {}),
      snapshot: createWorkflowRunSnapshot(doc),
      createdAt: now,
      updatedAt: now,
      startedAt: now,
      states: {},
    };
    return this.save(run);
  }

  save(run: WorkflowRun): WorkflowRun {
    const dir = getRunDir(run.workflowId, run.id);
    ensureDir(dir);
    const updated: WorkflowRun = {
      ...run,
      updatedAt: new Date().toISOString(),
    };

    // Strip bulky output when persisted in logFile so run.json stays small and fast
    const compactStates: Record<string, NodeRuntimeState> = {};
    for (const [nodeId, st] of Object.entries(updated.states || {})) {
      const hasLogOnDisk = Boolean(
        (st.logFile && fs.existsSync(st.logFile)) ||
          (st.outputFile && fs.existsSync(st.outputFile))
      );
      compactStates[nodeId] = hasLogOnDisk ? { ...st, output: '' } : st;
    }

    const toDisk: WorkflowRun = {
      ...updated,
      states: compactStates,
    };
    fs.writeFileSync(
      this.getRunFilePath(updated.workflowId, updated.id),
      `${JSON.stringify(toDisk, null, 2)}\n`,
      'utf-8'
    );
    return updated;
  }

  setArchived(
    workflowId: string,
    runId: string,
    archived: boolean,
    options?: { doc?: WorkflowDocument }
  ): WorkflowRun | undefined {
    const loaded = this.load(workflowId, runId, { doc: options?.doc });
    if (!loaded) return undefined;
    const next: WorkflowRun = {
      ...loaded,
      archivedAt: archived ? loaded.archivedAt || new Date().toISOString() : undefined,
    };
    return this.save(next);
  }

  delete(workflowId: string, runId: string): boolean {
    if (!isSafeId(workflowId) || !isSafeId(runId) || runId === 'default') {
      return false;
    }
    const dir = getRunDir(workflowId, runId);
    if (!fs.existsSync(dir)) {
      return false;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  }
}
