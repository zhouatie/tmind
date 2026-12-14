import type { WorkflowDocument, WorkflowNode, WorkflowRun } from './types';

const MEMO_SCOPE_SEP = '::run::';

/**
 * Resolve the workflow document currently displayed on the canvas:
 * - Blueprint mode (`!activeRunId`): always returns the workflow blueprint.
 * - Run mode (`activeRunId`): returns the run's isolated snapshot document if present,
 *   falling back to the blueprint only for legacy runs without a persisted snapshot
 *   or while the run detail is still loading.
 */
export function resolveDisplayedWorkflow(
  blueprint: WorkflowDocument | null,
  activeRunId: string | null,
  activeRun: WorkflowRun | null
): WorkflowDocument | null {
  if (!blueprint) return null;
  if (!activeRunId || !activeRun || activeRun.id !== activeRunId) {
    return blueprint;
  }
  if (!activeRun.snapshot || !Array.isArray(activeRun.snapshot.nodes)) {
    return blueprint;
  }
  return {
    version: 1,
    id: blueprint.id,
    name: activeRun.snapshot.name || blueprint.name,
    ...(activeRun.snapshot.note !== undefined ? { note: activeRun.snapshot.note } : {}),
    updatedAt: activeRun.updatedAt,
    ...(activeRun.snapshot.inputs && activeRun.snapshot.inputs.length > 0
      ? { inputs: activeRun.snapshot.inputs }
      : {}),
    nodes: activeRun.snapshot.nodes,
  };
}

/**
 * Compute initial param values for editing a node.
 * In run mode, merges any run-level paramOverridesByNode so the user sees
 * and edits the actual effective parameters for that run.
 */
export function getEffectiveRunNodeParams(
  node: Pick<WorkflowNode, 'id' | 'params'>,
  activeRunId: string | null,
  activeRun: WorkflowRun | null
): Record<string, unknown> {
  if (
    activeRunId &&
    activeRun &&
    activeRun.id === activeRunId &&
    activeRun.paramOverridesByNode?.[node.id]
  ) {
    return {
      ...node.params,
      ...activeRun.paramOverridesByNode[node.id],
    };
  }
  return node.params;
}

/**
 * Scope key for persisted collapsed node IDs so blueprint and each run
 * maintain independent collapse state.
 */
export function getCollapsedScopeKey(workflowId: string, activeRunId: string | null): string {
  return activeRunId ? `${workflowId}:${activeRunId}` : workflowId;
}

export function encodeMemoScopeKey(workflowId: string, activeRunId: string | null): string {
  return activeRunId ? `${workflowId}${MEMO_SCOPE_SEP}${activeRunId}` : workflowId;
}

export function decodeMemoScopeKey(scopeKey: string): {
  workflowId: string;
  runId: string | null;
} {
  const idx = scopeKey.indexOf(MEMO_SCOPE_SEP);
  if (idx < 0) {
    return { workflowId: scopeKey, runId: null };
  }
  const workflowId = scopeKey.slice(0, idx);
  const runId = scopeKey.slice(idx + MEMO_SCOPE_SEP.length) || null;
  return { workflowId, runId };
}
