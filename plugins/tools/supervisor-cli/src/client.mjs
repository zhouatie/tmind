export class TmindControlClient {
  constructor(serverUrl, workflowId, runId) {
    this.serverUrl = String(serverUrl || '').replace(/\/+$/, '');
    this.workflowId = workflowId;
    this.runId = runId;
  }

  get runBase() {
    return `/api/workflows/${encodeURIComponent(this.workflowId)}/runs/${encodeURIComponent(this.runId)}`;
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
    return this.request(`${this.runBase}/inspect`);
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

  runNode(nodeId, { cascade = false, paramOverrides } = {}) {
    return this.request(`${this.runBase}/nodes/${encodeURIComponent(nodeId)}/run`, {
      method: 'POST',
      body: JSON.stringify({
        cascade: Boolean(cascade),
        ...(paramOverrides && Object.keys(paramOverrides).length > 0 ? { paramOverrides } : {}),
      }),
    });
  }

  followUpNode(nodeId, input, { continueOnSuccess = false, targetTreeNode } = {}) {
    return this.request(`${this.runBase}/nodes/${encodeURIComponent(nodeId)}/follow-up`, {
      method: 'POST',
      body: JSON.stringify({
        input,
        continueOnSuccess: Boolean(continueOnSuccess),
        ...(targetTreeNode ? { targetTreeNode } : {}),
      }),
    });
  }

  continueNode(nodeId) {
    return this.request(`${this.runBase}/nodes/${encodeURIComponent(nodeId)}/continue`, {
      method: 'POST',
    });
  }

  stopNode(nodeId) {
    return this.request(`${this.runBase}/nodes/${encodeURIComponent(nodeId)}/stop`, {
      method: 'POST',
    });
  }

  nextTrigger(waitMs = 25000) {
    return this.request(`${this.runBase}/supervisor/next-trigger?waitMs=${Math.floor(waitMs)}`);
  }

  getSupervisor() {
    return this.request(`${this.runBase}/supervisor`);
  }

  report(payload) {
    return this.request(`${this.runBase}/supervisor/events`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }
}
