export class TmindControlClient {
  constructor(serverUrl, workflowId, runId, supervisorId = '') {
    this.serverUrl = String(serverUrl || '').replace(/\/+$/, '');
    this.workflowId = workflowId;
    this.runId = runId;
    this.supervisorId = supervisorId ? String(supervisorId).trim() : '';
  }

  get runBase() {
    return `/api/workflows/${encodeURIComponent(this.workflowId)}/runs/${encodeURIComponent(this.runId)}`;
  }

  withSupervisorQuery(reqPath) {
    if (!this.supervisorId) return reqPath;
    const sep = reqPath.includes('?') ? '&' : '?';
    return `${reqPath}${sep}supervisorId=${encodeURIComponent(this.supervisorId)}`;
  }

  async request(reqPath, init = {}) {
    const res = await fetch(`${this.serverUrl}${reqPath}`, {
      headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
      ...init,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data?.error || `HTTP ${res.status}`;
      throw new Error(msg);
    }
    return data;
  }

  inspect() {
    return this.request(this.withSupervisorQuery(`${this.runBase}/inspect`));
  }

  getLogs(nodeId, tail = 180) {
    return this.request(
      `${this.runBase}/nodes/${encodeURIComponent(nodeId)}/logs?tail=${encodeURIComponent(String(tail))}`
    );
  }

  getTree(nodeId) {
    return this.request(
      `/api/workflows/${encodeURIComponent(this.workflowId)}/nodes/${encodeURIComponent(nodeId)}/tree?runId=${encodeURIComponent(this.runId)}`
    );
  }

  updateTreeSelection(nodeId, payload) {
    return this.request(
      `/api/workflows/${encodeURIComponent(this.workflowId)}/nodes/${encodeURIComponent(nodeId)}/tree/selection?runId=${encodeURIComponent(this.runId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    );
  }

  runNode(nodeId, { cascade = false, paramOverrides, includedNodeIds } = {}) {
    return this.request(
      this.withSupervisorQuery(`${this.runBase}/nodes/${encodeURIComponent(nodeId)}/run`),
      {
        method: 'POST',
        body: JSON.stringify({
          cascade: Boolean(cascade),
          ...(paramOverrides && Object.keys(paramOverrides).length > 0 ? { paramOverrides } : {}),
          ...(Array.isArray(includedNodeIds) && includedNodeIds.length > 0
            ? { includedNodeIds }
            : {}),
        }),
      }
    );
  }

  followUpNode(nodeId, input, { continueOnSuccess = false, targetTreeNode, includedNodeIds } = {}) {
    return this.request(
      this.withSupervisorQuery(`${this.runBase}/nodes/${encodeURIComponent(nodeId)}/follow-up`),
      {
        method: 'POST',
        body: JSON.stringify({
          input,
          continueOnSuccess: Boolean(continueOnSuccess),
          ...(targetTreeNode ? { targetTreeNode } : {}),
          ...(Array.isArray(includedNodeIds) && includedNodeIds.length > 0
            ? { includedNodeIds }
            : {}),
        }),
      }
    );
  }

  continueNode(nodeId, { includedNodeIds, summary, output, context, externalUrl } = {}) {
    return this.request(
      this.withSupervisorQuery(`${this.runBase}/nodes/${encodeURIComponent(nodeId)}/continue`),
      {
        method: 'POST',
        body: JSON.stringify({
          ...(Array.isArray(includedNodeIds) && includedNodeIds.length > 0
            ? { includedNodeIds }
            : {}),
          ...(typeof summary === 'string' && summary.trim() ? { summary: summary.trim() } : {}),
          ...(typeof output === 'string' && output.trim() ? { output: output.trim() } : {}),
          ...(context && typeof context === 'object' && !Array.isArray(context) ? { context } : {}),
          ...(typeof externalUrl === 'string' && externalUrl.trim()
            ? { externalUrl: externalUrl.trim() }
            : {}),
        }),
      }
    );
  }

  stopNode(nodeId) {
    return this.request(`${this.runBase}/nodes/${encodeURIComponent(nodeId)}/stop`, {
      method: 'POST',
    });
  }

  nextTrigger(waitMs = 25000) {
    return this.request(
      this.withSupervisorQuery(`${this.runBase}/supervisor/next-trigger?waitMs=${Math.floor(waitMs)}`)
    );
  }

  getSupervisor() {
    return this.request(this.withSupervisorQuery(`${this.runBase}/supervisor`));
  }

  listTools() {
    return this.request(this.withSupervisorQuery(`${this.runBase}/supervisor/tools`));
  }

  invokeTool(payload) {
    return this.request(this.withSupervisorQuery(`${this.runBase}/supervisor/invoke-tool`), {
      method: 'POST',
      body: JSON.stringify({
        ...(this.supervisorId ? { supervisorId: this.supervisorId } : {}),
        ...payload,
      }),
    });
  }

  getToolRun(toolRunId) {
    return this.request(`/api/tool-runs/${encodeURIComponent(toolRunId)}`);
  }

  report(payload) {
    return this.request(this.withSupervisorQuery(`${this.runBase}/supervisor/events`), {
      method: 'POST',
      body: JSON.stringify({
        ...(this.supervisorId ? { supervisorId: this.supervisorId } : {}),
        ...payload,
      }),
    });
  }
}
