import fs from 'node:fs';
import path from 'node:path';
import { ensureDir } from './paths.js';
import { countCleanableStates, getRunDir, getWorkflowRunsDir } from './run-store.js';
import { computeNodeTitle, createId } from './workflow-store.js';
import type {
  NodeRuntimeState,
  RunStatus,
  ToolManifest,
  ToolRun,
  ToolRunOrigin,
  ToolRunSummary,
  WorkflowDocument,
} from './types.js';

export const STANDALONE_WORKFLOW_ID = '__tool_runs__';
export const STANDALONE_NODE_ID = 'tool';
export const STANDALONE_GROUP_NAME = '独立工具';

const MAX_LOADED_OUTPUT_CHARS = 200_000;

function isSafeId(id: string): boolean {
  return Boolean(id) && !id.includes('/') && !id.includes('\\') && id !== '.' && id !== '..';
}

export function computeToolRunStatus(state: NodeRuntimeState | undefined): RunStatus {
  if (!state) return 'running';
  switch (state.status) {
    case 'running':
      return 'running';
    case 'waiting':
      return 'waiting';
    case 'ready':
      return 'ready';
    case 'success':
      return 'success';
    case 'failed':
      return 'failed';
    case 'stopped':
      return 'stopped';
    default:
      return 'running';
  }
}

export function toToolRunSummary(run: ToolRun): ToolRunSummary {
  const cleanableCount = countCleanableStates({ [STANDALONE_NODE_ID]: run.state });
  return {
    id: run.id,
    toolId: run.toolId,
    toolName: run.toolName,
    ...(run.toolIcon ? { toolIcon: run.toolIcon } : {}),
    name: run.name,
    ...(run.cwd ? { cwd: run.cwd } : {}),
    ...(run.origin ? { origin: run.origin } : {}),
    status: run.status,
    ...(cleanableCount > 0 ? { cleanableCount } : {}),
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    startedAt: run.startedAt,
    ...(run.endedAt ? { endedAt: run.endedAt } : {}),
    ...(run.archivedAt ? { archivedAt: run.archivedAt } : {}),
  };
}

export function buildStandaloneWorkflowDoc(
  run: Pick<ToolRun, 'toolId' | 'toolName' | 'name' | 'params' | 'createdAt'>
): WorkflowDocument {
  return {
    version: 1,
    id: STANDALONE_WORKFLOW_ID,
    name: run.toolName,
    updatedAt: run.createdAt,
    nodes: [
      {
        id: 'root',
        parentId: null,
        kind: 'root',
        title: run.toolName,
        params: {},
        createdAt: run.createdAt,
      },
      {
        id: STANDALONE_NODE_ID,
        parentId: 'root',
        kind: 'tool',
        toolId: run.toolId,
        title: run.name,
        params: run.params,
        createdAt: run.createdAt,
      },
    ],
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

export class ToolRunStore {
  private getRunFilePath(runId: string): string {
    return path.join(getRunDir(STANDALONE_WORKFLOW_ID, runId), 'tool-run.json');
  }

  list(activeRunIds?: Set<string>): ToolRunSummary[] {
    const dir = getWorkflowRunsDir(STANDALONE_WORKFLOW_ID);
    if (!fs.existsSync(dir)) {
      return [];
    }

    const runs: ToolRunSummary[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const runFile = path.join(dir, entry.name, 'tool-run.json');
      if (!fs.existsSync(runFile)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(runFile, 'utf-8')) as ToolRun;
        if (!parsed || !parsed.id || !parsed.toolId) continue;
        let status = parsed.status;
        if (
          activeRunIds &&
          !activeRunIds.has(parsed.id) &&
          (status === 'running' || status === 'ready')
        ) {
          status = 'stopped';
        }
        runs.push({
          ...toToolRunSummary(parsed),
          status,
        });
      } catch {
        // ignore corrupted run files
      }
    }

    return runs.sort((a, b) => {
      const byUpdated = b.updatedAt.localeCompare(a.updatedAt);
      return byUpdated !== 0 ? byUpdated : b.createdAt.localeCompare(a.createdAt);
    });
  }

  load(
    runId: string,
    options: { normalizeDeadActive?: boolean } = {}
  ): ToolRun | undefined {
    if (!isSafeId(runId)) return undefined;
    const runFile = this.getRunFilePath(runId);
    if (!fs.existsSync(runFile)) {
      return undefined;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(runFile, 'utf-8')) as ToolRun;
      if (!parsed || !parsed.id || !parsed.toolId) return undefined;

      let state: NodeRuntimeState = parsed.state
        ? hydrateStateOutput(parsed.state)
        : {
            workflowId: STANDALONE_WORKFLOW_ID,
            runId: parsed.id,
            nodeId: STANDALONE_NODE_ID,
            status: 'stopped',
            output: '',
          };

      let mutated = false;
      if (
        options.normalizeDeadActive &&
        (state.status === 'running' || state.status === 'ready')
      ) {
        state = {
          ...state,
          status: 'stopped',
          endedAt: state.endedAt || new Date().toISOString(),
        };
        mutated = true;
      } else if (
        options.normalizeDeadActive &&
        state.status === 'waiting' &&
        !state.endedAt &&
        state.pid
      ) {
        state = {
          ...state,
          endedAt: new Date().toISOString(),
        };
      }

      const nextStatus = mutated
        ? computeToolRunStatus(state)
        : options.normalizeDeadActive &&
            (parsed.status === 'running' || parsed.status === 'ready')
          ? 'stopped'
          : parsed.status;

      return {
        ...parsed,
        status: nextStatus,
        state,
      };
    } catch {
      return undefined;
    }
  }

  create(
    manifest: ToolManifest,
    options: {
      params?: Record<string, unknown>;
      cwd?: string;
      name?: string;
      baseContext?: Record<string, string>;
      inputs?: Record<string, unknown>;
      origin?: ToolRunOrigin;
    } = {}
  ): ToolRun {
    const now = new Date().toISOString();
    const id = createId('trun');
    const baseContext: Record<string, string> | undefined =
      options.baseContext && Object.keys(options.baseContext).length > 0
        ? { ...options.baseContext }
        : undefined;
    const cwd = options.cwd?.trim() || baseContext?.cwd?.trim() || undefined;
    const effectiveContext: Record<string, string> = {
      ...(baseContext || {}),
      ...(cwd ? { cwd } : {}),
    };
    const inputs =
      options.inputs && typeof options.inputs === 'object' && !Array.isArray(options.inputs)
        ? { ...options.inputs }
        : undefined;
    const params =
      options.params && typeof options.params === 'object' && !Array.isArray(options.params)
        ? { ...options.params }
        : {};
    const name = computeNodeTitle(
      manifest,
      params,
      effectiveContext,
      options.name,
      undefined,
      inputs
    );

    const run: ToolRun = {
      version: 1,
      id,
      toolId: manifest.id,
      toolName: manifest.name,
      ...(manifest.icon ? { toolIcon: manifest.icon } : {}),
      name,
      ...(cwd ? { cwd } : {}),
      params,
      ...(Object.keys(effectiveContext).length > 0 ? { baseContext: effectiveContext } : {}),
      ...(inputs && Object.keys(inputs).length > 0 ? { inputs } : {}),
      ...(options.origin ? { origin: { ...options.origin } } : {}),
      status: 'running',
      createdAt: now,
      updatedAt: now,
      startedAt: now,
      state: {
        workflowId: STANDALONE_WORKFLOW_ID,
        runId: id,
        nodeId: STANDALONE_NODE_ID,
        status: 'running',
        output: '',
        startedAt: now,
        ...(cwd ? { cwd } : {}),
      },
    };
    return this.save(run);
  }

  save(run: ToolRun): ToolRun {
    const dir = getRunDir(STANDALONE_WORKFLOW_ID, run.id);
    ensureDir(dir);
    const updated: ToolRun = {
      ...run,
      updatedAt: new Date().toISOString(),
    };

    const hasLogOnDisk = Boolean(
      (updated.state.logFile && fs.existsSync(updated.state.logFile)) ||
        (updated.state.outputFile && fs.existsSync(updated.state.outputFile))
    );
    const compactState: NodeRuntimeState = hasLogOnDisk
      ? { ...updated.state, output: '' }
      : updated.state;

    const toDisk: ToolRun = {
      ...updated,
      state: compactState,
    };
    fs.writeFileSync(
      this.getRunFilePath(updated.id),
      `${JSON.stringify(toDisk, null, 2)}\n`,
      'utf-8'
    );
    return updated;
  }

  setArchived(runId: string, archived: boolean): ToolRun | undefined {
    const loaded = this.load(runId);
    if (!loaded) return undefined;
    const next: ToolRun = {
      ...loaded,
      archivedAt: archived ? loaded.archivedAt || new Date().toISOString() : undefined,
    };
    return this.save(next);
  }

  delete(runId: string): boolean {
    if (!isSafeId(runId) || runId === 'default') {
      return false;
    }
    const dir = getRunDir(STANDALONE_WORKFLOW_ID, runId);
    if (!fs.existsSync(dir)) {
      return false;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  }
}
