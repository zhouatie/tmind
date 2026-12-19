import type {
  CleanupBlockedNode,
  CleanupFailedNode,
  CleanupResult,
  GlobalRunItem,
  InstalledTool,
  NodeRuntimeState,
  SupervisorConfig,
  SupervisorEvent,
  SupervisorRuntimeState,
  TemplateDocument,
  ToolConfigTab,
  ToolParamField,
  ToolParamOption,
  ToolRun,
  ToolRunSummary,
  TreeFollowUpTarget,
  TreeViewDocument,
  TreeViewStats,
  WorkflowDocument,
  WorkflowNode,
  WorkflowRun,
  WorkflowRunSummary,
} from './types';

export class CleanupConflictError extends Error {
  readonly needsForce: boolean;
  readonly blockedNodes: CleanupBlockedNode[];
  readonly failedNodes: CleanupFailedNode[];

  constructor(
    message: string,
    payload: {
      needsForce?: boolean;
      blockedNodes?: CleanupBlockedNode[];
      failedNodes?: CleanupFailedNode[];
    }
  ) {
    super(message);
    this.name = 'CleanupConflictError';
    this.needsForce = Boolean(payload.needsForce);
    this.blockedNodes = payload.blockedNodes || [];
    this.failedNodes = payload.failedNodes || [];
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
    ...init,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const obj = data as {
      error?: string;
      needsForce?: boolean;
      blockedNodes?: CleanupBlockedNode[];
      failedNodes?: CleanupFailedNode[];
    };
    if (
      res.status === 409 &&
      (obj.needsForce || (Array.isArray(obj.blockedNodes) && obj.blockedNodes.length > 0) || (Array.isArray(obj.failedNodes) && obj.failedNodes.length > 0))
    ) {
      throw new CleanupConflictError(obj.error || `Request failed: ${res.status}`, obj);
    }
    throw new Error(obj.error || `Request failed: ${res.status}`);
  }
  return data as T;
}

export const api = {
  listTools(check = false): Promise<{ tools: InstalledTool[]; workspaceCwd?: string }> {
    return request(`/api/tools${check ? '?check=1' : ''}`);
  },
  installToolsFromPath(path: string): Promise<{ installed: InstalledTool[] }> {
    return request('/api/tools/install', {
      method: 'POST',
      body: JSON.stringify({ path }),
    });
  },
  installToolCli(id: string): Promise<{ ok: boolean; output: string }> {
    return request(`/api/tools/${encodeURIComponent(id)}/install-cli`, {
      method: 'POST',
    });
  },
  getToolParamOptions(
    id: string,
    payload: { scope?: 'params' | 'configure'; context?: Record<string, string> } = {}
  ): Promise<{ optionsByKey: Record<string, ToolParamOption[]> }> {
    return request(`/api/tools/${encodeURIComponent(id)}/options`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  getToolConfig(id: string): Promise<{
    values: Record<string, unknown>;
    optionsByKey: Record<string, ToolParamOption[]>;
    params?: ToolParamField[];
    tabs?: ToolConfigTab[];
  }> {
    return request(`/api/tools/${encodeURIComponent(id)}/config`);
  },
  saveToolConfig(
    id: string,
    params: Record<string, unknown>
  ): Promise<{ ok: boolean; output?: string }> {
    return request(`/api/tools/${encodeURIComponent(id)}/config`, {
      method: 'POST',
      body: JSON.stringify({ params }),
    });
  },
  removeTool(id: string): Promise<{ ok: boolean }> {
    return request(`/api/tools/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  // Standalone Tool Runs API
  listToolRuns(): Promise<{ toolRuns: ToolRunSummary[] }> {
    return request('/api/tool-runs');
  },
  runToolStandalone(
    toolId: string,
    payload: {
      params?: Record<string, unknown>;
      cwd?: string;
      name?: string;
    } = {}
  ): Promise<{ toolRun: ToolRun }> {
    return request(`/api/tools/${encodeURIComponent(toolId)}/runs`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  getToolRun(runId: string): Promise<{ toolRun: ToolRun }> {
    return request(`/api/tool-runs/${encodeURIComponent(runId)}`);
  },
  rerunToolRun(
    runId: string,
    payload: {
      params?: Record<string, unknown>;
      cwd?: string;
      name?: string;
    } = {}
  ): Promise<{ toolRun: ToolRun }> {
    return request(`/api/tool-runs/${encodeURIComponent(runId)}/rerun`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  stopToolRun(runId: string): Promise<{ ok: boolean; toolRun: ToolRun }> {
    return request(`/api/tool-runs/${encodeURIComponent(runId)}/stop`, {
      method: 'POST',
    });
  },
  archiveToolRun(
    runId: string,
    archived = true
  ): Promise<{ ok: boolean; toolRun: ToolRun }> {
    return request(`/api/tool-runs/${encodeURIComponent(runId)}/archive`, {
      method: 'POST',
      body: JSON.stringify({ archived }),
    });
  },
  followUpToolRun(
    runId: string,
    input: string,
    options?: { targetTreeNode?: TreeFollowUpTarget }
  ): Promise<{ ok: boolean }> {
    return request(`/api/tool-runs/${encodeURIComponent(runId)}/follow-up`, {
      method: 'POST',
      body: JSON.stringify({
        input,
        ...(options?.targetTreeNode ? { targetTreeNode: options.targetTreeNode } : {}),
      }),
    });
  },
  cleanupToolRun(
    runId: string,
    payload: { force?: boolean } = {}
  ): Promise<CleanupResult> {
    return request(`/api/tool-runs/${encodeURIComponent(runId)}/cleanup`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  deleteToolRun(
    runId: string,
    options?: { cleanup?: boolean; force?: boolean }
  ): Promise<{ ok: boolean }> {
    const params = new URLSearchParams();
    if (options?.cleanup) params.set('cleanup', '1');
    if (options?.force) params.set('force', '1');
    const qs = params.toString() ? `?${params.toString()}` : '';
    return request(`/api/tool-runs/${encodeURIComponent(runId)}${qs}`, {
      method: 'DELETE',
    });
  },

  listWorkflows(): Promise<{ workflows: WorkflowDocument[] }> {
    return request('/api/workflows');
  },
  createWorkflow(name: string): Promise<{ workflow: WorkflowDocument }> {
    return request('/api/workflows', {
      method: 'POST',
      body: JSON.stringify({ name }),
    });
  },
  getWorkflow(id: string): Promise<{
    workflow: WorkflowDocument;
    states: Record<string, NodeRuntimeState>;
    runs: WorkflowRunSummary[];
  }> {
    return request(`/api/workflows/${encodeURIComponent(id)}`);
  },
  updateWorkflow(
    id: string,
    payload: { name?: string; note?: string; nodes?: WorkflowNode[]; inputs?: ToolParamField[] }
  ): Promise<{ workflow: WorkflowDocument }> {
    return request(`/api/workflows/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },
  renameWorkflow(id: string, name: string): Promise<{ workflow: WorkflowDocument }> {
    return request(`/api/workflows/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    });
  },
  updateWorkflowNote(id: string, note: string): Promise<{ workflow: WorkflowDocument }> {
    return request(`/api/workflows/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ note }),
    });
  },
  deleteWorkflow(id: string): Promise<{ ok: boolean }> {
    return request(`/api/workflows/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },
  saveWorkflowAs(
    id: string,
    name: string,
    options?: { runId?: string }
  ): Promise<{ workflow: WorkflowDocument }> {
    return request(`/api/workflows/${encodeURIComponent(id)}/save-as`, {
      method: 'POST',
      body: JSON.stringify({
        name,
        ...(options?.runId ? { runId: options.runId } : {}),
      }),
    });
  },

  listTemplates(): Promise<{ templates: TemplateDocument[] }> {
    return request('/api/templates');
  },
  saveAsTemplate(payload: {
    fromWorkflowId: string;
    fromRunId?: string;
    name: string;
    clearParams?: boolean;
  }): Promise<{ template: TemplateDocument }> {
    return request('/api/templates', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  useTemplate(id: string, name?: string): Promise<{ workflow: WorkflowDocument }> {
    return request(`/api/templates/${encodeURIComponent(id)}/use`, {
      method: 'POST',
      body: JSON.stringify({ name }),
    });
  },
  deleteTemplate(id: string): Promise<{ ok: boolean }> {
    return request(`/api/templates/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  createNode(
    workflowId: string,
    payload: {
      parentId: string;
      toolId: string;
      title?: string;
      params?: Record<string, unknown>;
      pauseAfter?: boolean;
      manualOnly?: boolean;
      runOnce?: boolean;
      autoRun?: boolean;
    }
  ): Promise<{ workflow: WorkflowDocument; node: WorkflowNode }> {
    return request(`/api/workflows/${encodeURIComponent(workflowId)}/nodes`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  updateNode(
    workflowId: string,
    nodeId: string,
    payload: {
      title?: string;
      params?: Record<string, unknown>;
      pauseAfter?: boolean;
      manualOnly?: boolean;
      runOnce?: boolean;
      supervisor?: Partial<SupervisorConfig> | null;
      autoRun?: boolean;
    }
  ): Promise<{ workflow: WorkflowDocument }> {
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/nodes/${encodeURIComponent(nodeId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    );
  },
  batchUpdateNodes(
    workflowId: string,
    payload: {
      nodeIds: string[];
      manualOnly?: boolean;
      runOnce?: boolean;
      pauseAfter?: boolean;
    }
  ): Promise<{ workflow: WorkflowDocument }> {
    return request(`/api/workflows/${encodeURIComponent(workflowId)}/nodes/batch-update`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  deleteNode(
    workflowId: string,
    nodeId: string,
    options?: { cleanup?: boolean; force?: boolean }
  ): Promise<{ workflow: WorkflowDocument }> {
    const params = new URLSearchParams();
    if (options?.cleanup) params.set('cleanup', '1');
    if (options?.force) params.set('force', '1');
    const qs = params.toString() ? `?${params.toString()}` : '';
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/nodes/${encodeURIComponent(nodeId)}${qs}`,
      { method: 'DELETE' }
    );
  },
  batchDeleteNodes(
    workflowId: string,
    nodeIds: string[],
    options?: { cleanup?: boolean; force?: boolean }
  ): Promise<{ workflow: WorkflowDocument; deletedIds: string[] }> {
    return request(`/api/workflows/${encodeURIComponent(workflowId)}/nodes/batch-delete`, {
      method: 'POST',
      body: JSON.stringify({
        nodeIds,
        ...(options?.cleanup ? { cleanup: true } : {}),
        ...(options?.force ? { force: true } : {}),
      }),
    });
  },
  pasteNodes(
    workflowId: string,
    payload: {
      parentId: string;
      nodes: Array<{
        id: string;
        parentId: string | null;
        toolId: string;
        title: string;
        params: Record<string, unknown>;
        pauseAfter?: boolean;
        manualOnly?: boolean;
        runOnce?: boolean;
      }>;
    }
  ): Promise<{
    workflow: WorkflowDocument;
    pastedRootIds: string[];
    pastedNodes: WorkflowNode[];
  }> {
    return request(`/api/workflows/${encodeURIComponent(workflowId)}/nodes/paste`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  quickRunNode(
    workflowId: string,
    parentNodeId: string,
    payload: {
      toolId: string;
      params?: Record<string, unknown>;
      name?: string;
    }
  ): Promise<{ toolRun: ToolRun }> {
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/nodes/${encodeURIComponent(parentNodeId)}/quick-run`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
  },
  runNode(workflowId: string, nodeId: string): Promise<{ ok: boolean }> {
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/nodes/${encodeURIComponent(nodeId)}/run`,
      { method: 'POST' }
    );
  },
  continueNode(workflowId: string, nodeId: string): Promise<{ ok: boolean }> {
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/nodes/${encodeURIComponent(nodeId)}/continue`,
      { method: 'POST' }
    );
  },
  stopNode(workflowId: string, nodeId: string): Promise<{ ok: boolean }> {
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/nodes/${encodeURIComponent(nodeId)}/stop`,
      { method: 'POST' }
    );
  },
  followUpNode(
    workflowId: string,
    nodeId: string,
    input: string,
    options?: { targetTreeNode?: TreeFollowUpTarget; continueOnSuccess?: boolean }
  ): Promise<{ ok: boolean }> {
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/nodes/${encodeURIComponent(nodeId)}/follow-up`,
      {
        method: 'POST',
        body: JSON.stringify({
          input,
          ...(options?.targetTreeNode ? { targetTreeNode: options.targetTreeNode } : {}),
          ...(typeof options?.continueOnSuccess === 'boolean'
            ? { continueOnSuccess: options.continueOnSuccess }
            : {}),
        }),
      }
    );
  },
  runWorkflow(
    workflowId: string,
    fromNodeId?: string,
    options?: { includedNodeIds?: string[]; reuseCompletedNodeIds?: string[] }
  ): Promise<{ ok: boolean }> {
    return request(`/api/workflows/${encodeURIComponent(workflowId)}/run`, {
      method: 'POST',
      body: JSON.stringify({
        fromNodeId,
        ...(options?.includedNodeIds !== undefined
          ? { includedNodeIds: options.includedNodeIds }
          : {}),
        ...(options?.reuseCompletedNodeIds !== undefined
          ? { reuseCompletedNodeIds: options.reuseCompletedNodeIds }
          : {}),
      }),
    });
  },
  stopWorkflow(workflowId: string): Promise<{ ok: boolean }> {
    return request(`/api/workflows/${encodeURIComponent(workflowId)}/stop`, {
      method: 'POST',
    });
  },
  cleanupWorkflow(
    workflowId: string,
    payload: { force?: boolean; nodeIds?: string[] } = {}
  ): Promise<CleanupResult> {
    return request(`/api/workflows/${encodeURIComponent(workflowId)}/cleanup`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  // Global Runs Summary API
  listAllRuns(): Promise<{
    runs: GlobalRunItem[];
    counts: {
      active: number;
      running: number;
      waiting: number;
      ready: number;
      unarchived?: number;
      archived?: number;
      total: number;
    };
  }> {
    return request('/api/runs');
  },

  // Multi-round Runs API
  listRuns(workflowId: string): Promise<{ runs: WorkflowRunSummary[] }> {
    return request(`/api/workflows/${encodeURIComponent(workflowId)}/runs`);
  },
  createRun(
    workflowId: string,
    payload: {
      name?: string;
      inputs?: Record<string, unknown>;
      paramOverridesByNode?: Record<string, Record<string, unknown>>;
      includedNodeIds?: string[];
      targetNodeIds?: string[];
      fromNodeId?: string;
      start?: boolean;
      supervisor?: Partial<SupervisorConfig>;
    } = {}
  ): Promise<{ run: WorkflowRun; supervisor?: SupervisorRuntimeState }> {
    return request(`/api/workflows/${encodeURIComponent(workflowId)}/runs`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  getRunSupervisor(
    workflowId: string,
    runId: string,
    supervisorId?: string
  ): Promise<{
    state: SupervisorRuntimeState | null;
    active: boolean;
    events: SupervisorEvent[];
    sessions?: SupervisorRuntimeState[];
    activeSupervisorIds?: string[];
    effectiveScopesById?: Record<string, string[]>;
  }> {
    const qs = supervisorId ? `?supervisorId=${encodeURIComponent(supervisorId)}` : '';
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/supervisor${qs}`
    );
  },
  updateRunSupervisorConfig(
    workflowId: string,
    runId: string,
    payload: Partial<SupervisorConfig> & { supervisorId?: string }
  ): Promise<{
    ok: boolean;
    state: SupervisorRuntimeState;
    sessions?: SupervisorRuntimeState[];
    activeSupervisorIds?: string[];
  }> {
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/supervisor/config`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    );
  },
  startRunSupervisor(
    workflowId: string,
    runId: string,
    payload: Partial<SupervisorConfig> & {
      supervisorId?: string;
      fresh?: boolean;
      resetBudget?: boolean;
      targetNodeIds?: string[];
    } = {}
  ): Promise<{
    ok: boolean;
    state: SupervisorRuntimeState;
    sessions?: SupervisorRuntimeState[];
    activeSupervisorIds?: string[];
  }> {
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/supervisor/start`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
  },
  stopRunSupervisor(
    workflowId: string,
    runId: string,
    options: { supervisorId?: string; all?: boolean } = {}
  ): Promise<{
    ok: boolean;
    state: SupervisorRuntimeState | null;
    sessions?: SupervisorRuntimeState[];
    activeSupervisorIds?: string[];
  }> {
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/supervisor/stop`,
      {
        method: 'POST',
        body: JSON.stringify(options),
      }
    );
  },
  sendRunSupervisorGuidance(
    workflowId: string,
    runId: string,
    message: string,
    supervisorId?: string
  ): Promise<{
    ok: boolean;
    state: SupervisorRuntimeState;
    event: SupervisorEvent;
    sessions?: SupervisorRuntimeState[];
    activeSupervisorIds?: string[];
  }> {
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/supervisor/guidance`,
      {
        method: 'POST',
        body: JSON.stringify({
          message,
          ...(supervisorId ? { supervisorId } : {}),
        }),
      }
    );
  },
  resolveRunSupervisorToolApproval(
    workflowId: string,
    runId: string,
    payload: {
      supervisorId?: string;
      approvalId: string;
      decision: 'approve' | 'reject';
      note?: string;
    }
  ): Promise<{
    ok: boolean;
    status: 'approved' | 'rejected';
    toolRun?: ToolRun;
    state?: SupervisorRuntimeState;
    sessions?: SupervisorRuntimeState[];
    activeSupervisorIds?: string[];
  }> {
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/supervisor/tool-approval`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
  },
  getRun(workflowId: string, runId: string): Promise<{ run: WorkflowRun }> {
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}`
    );
  },
  updateRunSnapshot(
    workflowId: string,
    runId: string,
    payload: {
      name?: string;
      note?: string;
      snapshotInputs?: ToolParamField[];
    }
  ): Promise<{ run: WorkflowRun }> {
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    );
  },
  createRunNode(
    workflowId: string,
    runId: string,
    payload: {
      parentId: string;
      toolId: string;
      title?: string;
      params?: Record<string, unknown>;
      pauseAfter?: boolean;
      manualOnly?: boolean;
      runOnce?: boolean;
      autoRun?: boolean;
    }
  ): Promise<{ run: WorkflowRun; node: WorkflowNode }> {
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/nodes`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
  },
  updateRunNode(
    workflowId: string,
    runId: string,
    nodeId: string,
    payload: {
      title?: string;
      params?: Record<string, unknown>;
      pauseAfter?: boolean;
      manualOnly?: boolean;
      runOnce?: boolean;
      supervisor?: Partial<SupervisorConfig> | null;
      startSupervisor?: boolean;
      autoRun?: boolean;
    }
  ): Promise<{
    run: WorkflowRun;
    supervisor?: SupervisorRuntimeState;
    sessions?: SupervisorRuntimeState[];
    activeSupervisorIds?: string[];
  }> {
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    );
  },
  batchUpdateRunNodes(
    workflowId: string,
    runId: string,
    payload: {
      nodeIds: string[];
      manualOnly?: boolean;
      runOnce?: boolean;
      pauseAfter?: boolean;
    }
  ): Promise<{ run: WorkflowRun }> {
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/nodes/batch-update`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
  },
  deleteRunNode(
    workflowId: string,
    runId: string,
    nodeId: string,
    options?: { cleanup?: boolean; force?: boolean }
  ): Promise<{ run: WorkflowRun; deletedIds: string[] }> {
    const params = new URLSearchParams();
    if (options?.cleanup) params.set('cleanup', '1');
    if (options?.force) params.set('force', '1');
    const qs = params.toString() ? `?${params.toString()}` : '';
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}${qs}`,
      { method: 'DELETE' }
    );
  },
  batchDeleteRunNodes(
    workflowId: string,
    runId: string,
    nodeIds: string[],
    options?: { cleanup?: boolean; force?: boolean }
  ): Promise<{ run: WorkflowRun; deletedIds: string[] }> {
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/nodes/batch-delete`,
      {
        method: 'POST',
        body: JSON.stringify({
          nodeIds,
          ...(options?.cleanup ? { cleanup: true } : {}),
          ...(options?.force ? { force: true } : {}),
        }),
      }
    );
  },
  pasteRunNodes(
    workflowId: string,
    runId: string,
    payload: {
      parentId: string;
      nodes: Array<{
        id: string;
        parentId: string | null;
        toolId: string;
        title: string;
        params: Record<string, unknown>;
        pauseAfter?: boolean;
        manualOnly?: boolean;
        runOnce?: boolean;
      }>;
    }
  ): Promise<{
    run: WorkflowRun;
    pastedRootIds: string[];
    pastedNodes: WorkflowNode[];
  }> {
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/nodes/paste`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
  },
  deleteRun(
    workflowId: string,
    runId: string,
    options?: { cleanup?: boolean; force?: boolean }
  ): Promise<{ ok: boolean }> {
    const params = new URLSearchParams();
    if (options?.cleanup) params.set('cleanup', '1');
    if (options?.force) params.set('force', '1');
    const qs = params.toString() ? `?${params.toString()}` : '';
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}${qs}`,
      { method: 'DELETE' }
    );
  },
  stopRun(workflowId: string, runId: string): Promise<{ ok: boolean }> {
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/stop`,
      { method: 'POST' }
    );
  },
  archiveRun(
    workflowId: string,
    runId: string,
    archived = true
  ): Promise<{ ok: boolean; run: WorkflowRun }> {
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/archive`,
      {
        method: 'POST',
        body: JSON.stringify({ archived }),
      }
    );
  },
  cleanupRun(
    workflowId: string,
    runId: string,
    payload: { force?: boolean; nodeIds?: string[] } = {}
  ): Promise<CleanupResult> {
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/cleanup`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
  },
  runRun(
    workflowId: string,
    runId: string,
    payload: {
      fromNodeId?: string;
      includedNodeIds?: string[];
      reuseCompletedNodeIds?: string[];
      targetNodeIds?: string[];
      supervisor?: Partial<SupervisorConfig>;
    } = {}
  ): Promise<{ ok: boolean; supervisor?: SupervisorRuntimeState }> {
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/run`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
  },
  quickRunRunNode(
    workflowId: string,
    runId: string,
    parentNodeId: string,
    payload: {
      toolId: string;
      params?: Record<string, unknown>;
      name?: string;
    }
  ): Promise<{ toolRun: ToolRun }> {
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(parentNodeId)}/quick-run`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
  },
  runRunNode(workflowId: string, runId: string, nodeId: string): Promise<{ ok: boolean }> {
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/run`,
      { method: 'POST' }
    );
  },
  continueRunNode(workflowId: string, runId: string, nodeId: string): Promise<{ ok: boolean }> {
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/continue`,
      { method: 'POST' }
    );
  },
  stopRunNode(workflowId: string, runId: string, nodeId: string): Promise<{ ok: boolean }> {
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/stop`,
      { method: 'POST' }
    );
  },
  followUpRunNode(
    workflowId: string,
    runId: string,
    nodeId: string,
    input: string,
    options?: { targetTreeNode?: TreeFollowUpTarget; continueOnSuccess?: boolean }
  ): Promise<{ ok: boolean }> {
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/follow-up`,
      {
        method: 'POST',
        body: JSON.stringify({
          input,
          ...(options?.targetTreeNode ? { targetTreeNode: options.targetTreeNode } : {}),
          ...(typeof options?.continueOnSuccess === 'boolean'
            ? { continueOnSuccess: options.continueOnSuccess }
            : {}),
        }),
      }
    );
  },

  getNodeTree(
    workflowId: string,
    nodeId: string,
    runId?: string
  ): Promise<{
    filePath: string;
    exists: boolean;
    tree: TreeViewDocument | null;
    stats: TreeViewStats | null;
    syncSupported?: boolean;
    syncLabel?: string;
  }> {
    const query = runId ? `?runId=${encodeURIComponent(runId)}` : '';
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/nodes/${encodeURIComponent(nodeId)}/tree${query}`
    );
  },
  updateNodeTreeSelection(
    workflowId: string,
    nodeId: string,
    payload: {
      nodeId?: string;
      nodeIds?: string[];
      enabled: boolean;
      cascade?: boolean;
    },
    runId?: string
  ): Promise<{
    filePath: string;
    tree: TreeViewDocument;
    stats: TreeViewStats;
  }> {
    const query = runId ? `?runId=${encodeURIComponent(runId)}` : '';
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/nodes/${encodeURIComponent(nodeId)}/tree/selection${query}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    );
  },
  mutateNodeTreeNode(
    workflowId: string,
    nodeId: string,
    payload:
      | { action: 'update'; nodeId: string; title?: string; description?: string; kind?: string }
      | {
          action: 'addChild';
          parentId: string;
          title: string;
          description?: string;
          kind?: string;
          afterId?: string;
        }
      | { action: 'move'; nodeId: string; direction: 'up' | 'down' }
      | { action: 'delete'; nodeId: string },
    runId?: string
  ): Promise<{
    filePath: string;
    tree: TreeViewDocument;
    stats: TreeViewStats;
    affectedNodeId?: string;
  }> {
    const query = runId ? `?runId=${encodeURIComponent(runId)}` : '';
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/nodes/${encodeURIComponent(nodeId)}/tree/node${query}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    );
  },
  restoreNodeTree(
    workflowId: string,
    nodeId: string,
    tree: TreeViewDocument,
    runId?: string
  ): Promise<{
    filePath: string;
    tree: TreeViewDocument;
    stats: TreeViewStats;
  }> {
    const query = runId ? `?runId=${encodeURIComponent(runId)}` : '';
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/nodes/${encodeURIComponent(nodeId)}/tree${query}`,
      {
        method: 'PUT',
        body: JSON.stringify({ tree }),
      }
    );
  },
  syncNodeTree(
    workflowId: string,
    nodeId: string,
    runId?: string
  ): Promise<{
    ok: boolean;
    filePath: string;
    tree: TreeViewDocument | null;
    stats: TreeViewStats | null;
    output?: string;
  }> {
    const query = runId ? `?runId=${encodeURIComponent(runId)}` : '';
    return request(
      `/api/workflows/${encodeURIComponent(workflowId)}/nodes/${encodeURIComponent(nodeId)}/tree/sync${query}`,
      {
        method: 'POST',
      }
    );
  },
  getTreeAssetUrl(
    workflowId: string,
    nodeId: string,
    assetPath: string,
    runId?: string
  ): string {
    const params = new URLSearchParams({
      workflowId,
      nodeId,
      path: assetPath,
    });
    if (runId) params.set('runId', runId);
    return `/api/tree-asset?${params.toString()}`;
  },
  getTreeReportUrl(
    workflowId: string,
    nodeId: string,
    reportPath: string,
    runId?: string
  ): string {
    const params = new URLSearchParams({
      workflowId,
      nodeId,
      path: reportPath,
    });
    if (runId) params.set('runId', runId);
    return `/api/tree-report?${params.toString()}`;
  },
  pickDirectory(initialPath?: string): Promise<{
    cancelled: boolean;
    path?: string;
    unsupported?: boolean;
  }> {
    return request('/api/system/pick-directory', {
      method: 'POST',
      body: JSON.stringify({ initialPath }),
    });
  },
  listDirs(path?: string): Promise<{
    currentPath: string;
    parentPath: string | null;
    entries: Array<{ name: string; path: string }>;
  }> {
    const query = path ? `?path=${encodeURIComponent(path)}` : '';
    return request(`/api/system/fs-list${query}`);
  },
  async uploadImage(file: File): Promise<{
    upload: {
      id: string;
      name: string;
      path: string;
      url: string;
      mimeType: string;
      size: number;
    };
  }> {
    const formData = new FormData();
    formData.append('file', file, file.name || 'image.png');
    const res = await fetch('/api/uploads', {
      method: 'POST',
      body: formData,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error((data as { error?: string }).error || `Upload failed: ${res.status}`);
    }
    return data as {
      upload: {
        id: string;
        name: string;
        path: string;
        url: string;
        mimeType: string;
        size: number;
      };
    };
  },
};
