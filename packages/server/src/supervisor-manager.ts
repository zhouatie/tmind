import { spawn, type ChildProcess } from 'node:child_process';
import {
  SupervisorEventStore,
  createId,
  createInitialSupervisorState,
  normalizeSupervisorConfig,
  renderTemplate,
  type ExecutionEngine,
  type SupervisorConfig,
  type SupervisorEvent,
  type SupervisorRuntimeState,
  type SupervisorStatus,
  type SupervisorTriggerKind,
  type ToolManifest,
  type ToolRegistry,
  type WorkflowRun,
} from '@tmind/core';

export interface SupervisorTrigger {
  id: string;
  kind: SupervisorTriggerKind;
  timestamp: string;
  nodeId?: string;
  nodeTitle?: string;
  summary: string;
  detail?: Record<string, unknown>;
}

interface ActiveSupervisorEntry {
  workflowId: string;
  runId: string;
  child: ChildProcess;
  manifest: ToolManifest;
  queue: SupervisorTrigger[];
  waiters: Array<(triggers: SupervisorTrigger[]) => void>;
  stderrTail: string;
  stopping: boolean;
}

export interface SupervisorManagerDeps {
  engine: ExecutionEngine;
  registry: ToolRegistry;
  getServerUrl: () => string;
  getRun: (workflowId: string, runId: string) => WorkflowRun | undefined;
  saveRun: (run: WorkflowRun) => void;
  broadcast: (message: unknown) => void;
}

function keyOf(workflowId: string, runId: string): string {
  return `${workflowId}:${runId}`;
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

export class SupervisorManager {
  private readonly deps: SupervisorManagerDeps;
  private readonly eventStore = new SupervisorEventStore();
  private readonly active = new Map<string, ActiveSupervisorEntry>();

  constructor(deps: SupervisorManagerDeps) {
    this.deps = deps;
  }

  isRunning(workflowId: string, runId: string): boolean {
    return this.active.has(keyOf(workflowId, runId));
  }

  listEvents(workflowId: string, runId: string, limit = 500): SupervisorEvent[] {
    return this.eventStore.list(workflowId, runId, limit);
  }

  private async resolveSupervisorTool(preferredId?: string): Promise<ToolManifest | undefined> {
    const tools = await this.deps.registry.listTools();
    if (preferredId) {
      const exact = tools.find((t) => t.manifest.id === preferredId && t.manifest.mode === 'supervisor');
      if (exact) return exact.manifest;
    }
    const defaultMatch = tools.find((t) => t.manifest.id === 'supervisor' && t.manifest.mode === 'supervisor');
    if (defaultMatch) return defaultMatch.manifest;
    return tools.find((t) => t.manifest.mode === 'supervisor')?.manifest;
  }

  private emitSupervisorState(run: WorkflowRun): void {
    if (!run.supervisor) return;
    this.deps.saveRun(run);
    this.deps.broadcast({
      type: 'supervisor:state',
      payload: {
        workflowId: run.workflowId,
        runId: run.id,
        state: run.supervisor,
      },
    });
  }

  appendEvent(
    workflowId: string,
    runId: string,
    input: Omit<SupervisorEvent, 'id' | 'timestamp' | 'round'> & {
      id?: string;
      timestamp?: string;
      round?: number;
    }
  ): SupervisorEvent {
    const run = this.deps.getRun(workflowId, runId);
    const round = input.round ?? run?.supervisor?.interventions ?? 0;
    const event: SupervisorEvent = {
      id: input.id || createId('sup'),
      timestamp: input.timestamp || new Date().toISOString(),
      round,
      kind: input.kind,
      ...(input.trigger ? { trigger: input.trigger } : {}),
      ...(input.nodeId ? { nodeId: input.nodeId } : {}),
      ...(input.nodeTitle ? { nodeTitle: input.nodeTitle } : {}),
      ...(input.action ? { action: input.action } : {}),
      summary: input.summary,
      ...(input.detail ? { detail: input.detail } : {}),
      ...(typeof input.ok === 'boolean' ? { ok: input.ok } : {}),
    };
    this.eventStore.append(workflowId, runId, event);
    this.deps.broadcast({
      type: 'supervisor:event',
      payload: {
        workflowId,
        runId,
        event,
      },
    });
    return event;
  }

  async start(
    workflowId: string,
    runId: string,
    rawConfig?: Partial<SupervisorConfig>,
    options: { initialTrigger?: SupervisorTrigger; resetBudget?: boolean } = {}
  ): Promise<SupervisorRuntimeState> {
    const run = this.deps.getRun(workflowId, runId);
    if (!run) {
      throw new Error(`Run not found: ${runId}`);
    }

    const mergedConfig = normalizeSupervisorConfig({
      ...(run.supervisor?.config || {}),
      ...(rawConfig || {}),
      enabled: true,
    });

    const manifest = await this.resolveSupervisorTool(mergedConfig.supervisorToolId);
    if (!manifest) {
      throw new Error(
        '未安装监工插件（mode: "supervisor"）。请先在工具管理中安装 plugins/supervisor.json。'
      );
    }

    // Stop any previous supervisor instance for this run cleanly
    await this.stop(workflowId, runId, { nextStatus: 'watching', silent: true });

    const prevState = options.resetBudget ? undefined : run.supervisor;
    const state = createInitialSupervisorState(
      {
        ...mergedConfig,
        supervisorToolId: manifest.id,
      },
      prevState
    );
    // Preserve plugin-owned session context & externalUrl for this run even when resetting intervention budgets
    if (options.resetBudget && run.supervisor) {
      if (run.supervisor.context && Object.keys(run.supervisor.context).length > 0) {
        state.context = { ...run.supervisor.context };
      }
      if (run.supervisor.externalUrl) {
        state.externalUrl = run.supervisor.externalUrl;
      }
    }
    state.status = 'watching';
    state.endedAt = undefined;
    state.escalationReason = undefined;
    state.summary = options.initialTrigger?.summary || '监工已启动，持续巡检流水线';

    run.supervisor = state;
    this.deps.engine.setRunTimeouts(workflowId, runId, {
      idleTimeoutMs: mergedConfig.idleTimeoutMs,
      maxDurationMs: mergedConfig.maxDurationMs,
    });

    const serverUrl = this.deps.getServerUrl();
    const renderedCommand = renderTemplate(manifest.command, {
      params: {
        goal: mergedConfig.goal || '',
        profile: mergedConfig.profile || '',
        model: mergedConfig.model || '',
        allowShell: mergedConfig.allowShell !== false ? 'true' : 'false',
        maxInterventions: mergedConfig.maxInterventions ?? 10,
        maxNodeRetries: mergedConfig.maxNodeRetries ?? 3,
      },
      context: {
        serverUrl,
        workflowId,
        runId,
        goal: mergedConfig.goal || '',
      },
      parent: { output: '', outputFile: '' },
      node: { id: manifest.id, title: manifest.name },
    });

    const shell = process.env.SHELL || '/bin/zsh';
    const child = spawn(shell, ['-c', renderedCommand], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        TMIND_SERVER_URL: serverUrl,
        TMIND_WORKFLOW_ID: workflowId,
        TMIND_RUN_ID: runId,
        TMIND_SUPERVISOR_GOAL: mergedConfig.goal || '',
        TMIND_SUPERVISOR_MAX_INTERVENTIONS: String(mergedConfig.maxInterventions ?? 10),
        TMIND_SUPERVISOR_MAX_NODE_RETRIES: String(mergedConfig.maxNodeRetries ?? 3),
        TMIND_SUPERVISOR_IDLE_TIMEOUT_MS: String(mergedConfig.idleTimeoutMs ?? 120_000),
        TMIND_SUPERVISOR_ALLOW_SHELL: mergedConfig.allowShell !== false ? '1' : '0',
        ...(mergedConfig.profile ? { TMIND_SUPERVISOR_PROFILE: mergedConfig.profile } : {}),
        ...(mergedConfig.model ? { TMIND_SUPERVISOR_MODEL: mergedConfig.model } : {}),
      },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const k = keyOf(workflowId, runId);
    const entry: ActiveSupervisorEntry = {
      workflowId,
      runId,
      child,
      manifest,
      queue: [],
      waiters: [],
      stderrTail: '',
      stopping: false,
    };
    this.active.set(k, entry);

    state.pid = child.pid;
    this.emitSupervisorState(run);

    this.appendEvent(workflowId, runId, {
      kind: 'system',
      trigger: options.initialTrigger?.kind,
      summary: mergedConfig.goal
        ? `监工启动 · 目标：${mergedConfig.goal}`
        : '监工启动 · 监督流水线执行并处理卡点',
    });

    if (options.initialTrigger) {
      this.enqueueTrigger(workflowId, runId, options.initialTrigger);
    }

    child.stderr?.on('data', (buf: Buffer) => {
      entry.stderrTail = (entry.stderrTail + buf.toString('utf-8')).slice(-4000);
    });
    child.stdout?.on('data', () => {
      // Supervisor communicates structured updates via HTTP API
    });

    child.on('error', (err) => {
      if (this.active.get(k) !== entry) return;
      this.active.delete(k);
      this.flushWaiters(entry, []);
      const latestRun = this.deps.getRun(workflowId, runId);
      if (latestRun?.supervisor && !entry.stopping) {
        latestRun.supervisor = {
          ...latestRun.supervisor,
          status: 'failed',
          pid: undefined,
          activeNodeId: undefined,
          summary: `监工启动失败：${err.message}`,
          endedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        this.emitSupervisorState(latestRun);
        this.appendEvent(workflowId, runId, {
          kind: 'system',
          ok: false,
          summary: `监工进程异常：${err.message}`,
        });
      }
    });

    child.on('close', (code) => {
      if (this.active.get(k) !== entry) return;
      this.active.delete(k);
      this.flushWaiters(entry, []);
      const latestRun = this.deps.getRun(workflowId, runId);
      if (!latestRun?.supervisor || entry.stopping) return;

      const currStatus = latestRun.supervisor.status;
      if (
        currStatus === 'completed' ||
        currStatus === 'escalated' ||
        currStatus === 'paused' ||
        currStatus === 'stopped'
      ) {
        latestRun.supervisor = {
          ...latestRun.supervisor,
          pid: undefined,
          activeNodeId: undefined,
          updatedAt: new Date().toISOString(),
        };
        this.emitSupervisorState(latestRun);
        return;
      }

      const nextStatus: SupervisorStatus = code === 0 ? 'stopped' : 'failed';
      const detail = entry.stderrTail.trim();
      latestRun.supervisor = {
        ...latestRun.supervisor,
        status: nextStatus,
        pid: undefined,
        activeNodeId: undefined,
        summary:
          code === 0
            ? latestRun.supervisor.summary || '监工已退出'
            : `监工异常退出 (code=${code ?? 1})${detail ? `：${detail.split('\n').pop()}` : ''}`,
        endedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      this.emitSupervisorState(latestRun);
      if (code !== 0) {
        this.appendEvent(workflowId, runId, {
          kind: 'system',
          ok: false,
          summary: `监工进程退出 (code=${code ?? 1})`,
          ...(detail ? { detail } : {}),
        });
      }
    });

    return state;
  }

  private flushWaiters(entry: ActiveSupervisorEntry, triggers: SupervisorTrigger[]): void {
    const waiters = entry.waiters.splice(0, entry.waiters.length);
    for (const resolve of waiters) {
      resolve(triggers);
    }
  }

  enqueueTrigger(
    workflowId: string,
    runId: string,
    trigger: Omit<SupervisorTrigger, 'id' | 'timestamp'> & { id?: string; timestamp?: string }
  ): boolean {
    const entry = this.active.get(keyOf(workflowId, runId));
    if (!entry || entry.stopping) {
      return false;
    }
    const item: SupervisorTrigger = {
      id: trigger.id || createId('trg'),
      timestamp: trigger.timestamp || new Date().toISOString(),
      kind: trigger.kind,
      ...(trigger.nodeId ? { nodeId: trigger.nodeId } : {}),
      ...(trigger.nodeTitle ? { nodeTitle: trigger.nodeTitle } : {}),
      summary: trigger.summary,
      ...(trigger.detail ? { detail: trigger.detail } : {}),
    };

    // Deduplicate consecutive identical trigger kind+nodeId already in queue
    const alreadyQueued = entry.queue.some(
      (q) => q.kind === item.kind && q.nodeId === item.nodeId && q.summary === item.summary
    );
    if (!alreadyQueued) {
      entry.queue.push(item);
    }

    const run = this.deps.getRun(workflowId, runId);
    if (run?.supervisor) {
      run.supervisor = {
        ...run.supervisor,
        lastTrigger: item.kind,
        updatedAt: new Date().toISOString(),
      };
      this.emitSupervisorState(run);
    }

    if (entry.waiters.length > 0 && entry.queue.length > 0) {
      const drained = entry.queue.splice(0, entry.queue.length);
      const firstWaiter = entry.waiters.shift();
      firstWaiter?.(drained);
    }
    return true;
  }

  async waitForNextTriggers(
    workflowId: string,
    runId: string,
    waitMs = 25_000
  ): Promise<{ active: boolean; triggers: SupervisorTrigger[] }> {
    const entry = this.active.get(keyOf(workflowId, runId));
    if (!entry || entry.stopping) {
      return { active: false, triggers: [] };
    }
    if (entry.queue.length > 0) {
      return { active: true, triggers: entry.queue.splice(0, entry.queue.length) };
    }
    const clampedWait = Math.max(200, Math.min(60_000, Math.floor(waitMs || 25_000)));
    return new Promise((resolve) => {
      let settled = false;
      const done = (triggers: SupervisorTrigger[]) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const current = this.active.get(keyOf(workflowId, runId));
        resolve({ active: Boolean(current && !current.stopping), triggers });
      };
      const timer = setTimeout(() => {
        const idx = entry.waiters.indexOf(done);
        if (idx >= 0) entry.waiters.splice(idx, 1);
        done([]);
      }, clampedWait);
      timer.unref?.();
      entry.waiters.push(done);
    });
  }

  applyReport(
    workflowId: string,
    runId: string,
    payload: {
      status?: SupervisorStatus;
      interventions?: number;
      incrementInterventions?: boolean;
      nodeRetries?: Record<string, number>;
      incrementNodeRetry?: string;
      activeNodeId?: string | null;
      summary?: string;
      escalationReason?: string | null;
      context?: Record<string, string | null>;
      externalUrl?: string | null;
      event?: Omit<SupervisorEvent, 'id' | 'timestamp' | 'round'> & {
        id?: string;
        timestamp?: string;
        round?: number;
      };
    }
  ): { state?: SupervisorRuntimeState; event?: SupervisorEvent } {
    const run = this.deps.getRun(workflowId, runId);
    if (!run) {
      throw new Error(`Run not found: ${runId}`);
    }

    const base =
      run.supervisor ||
      createInitialSupervisorState(normalizeSupervisorConfig({ enabled: true }));
    const nextRetries = payload.nodeRetries
      ? { ...payload.nodeRetries }
      : { ...(base.nodeRetries || {}) };
    if (payload.incrementNodeRetry) {
      nextRetries[payload.incrementNodeRetry] =
        (nextRetries[payload.incrementNodeRetry] || 0) + 1;
    }

    let nextContext = base.context ? { ...base.context } : undefined;
    if (payload.context && typeof payload.context === 'object') {
      const merged: Record<string, string> = { ...(nextContext || {}) };
      for (const [k, v] of Object.entries(payload.context)) {
        if (!k) continue;
        if (v === null || v === undefined || String(v).trim() === '') {
          delete merged[k];
        } else {
          merged[k] = String(v).trim();
        }
      }
      nextContext = Object.keys(merged).length > 0 ? merged : undefined;
    }

    const nextExternalUrl =
      payload.externalUrl === null || payload.externalUrl === ''
        ? undefined
        : typeof payload.externalUrl === 'string' && payload.externalUrl.trim()
          ? payload.externalUrl.trim()
          : base.externalUrl;

    const nextInterventions =
      typeof payload.interventions === 'number'
        ? payload.interventions
        : payload.incrementInterventions
          ? base.interventions + 1
          : base.interventions;

    const nextStatus = payload.status || base.status;
    const now = new Date().toISOString();
    const isTerminal =
      nextStatus === 'completed' ||
      nextStatus === 'stopped' ||
      nextStatus === 'failed' ||
      nextStatus === 'paused';

    const nextState: SupervisorRuntimeState = {
      ...base,
      status: nextStatus,
      interventions: nextInterventions,
      nodeRetries: nextRetries,
      activeNodeId:
        payload.activeNodeId === null
          ? undefined
          : payload.activeNodeId !== undefined
            ? payload.activeNodeId
            : base.activeNodeId,
      summary: payload.summary !== undefined ? payload.summary : base.summary,
      escalationReason:
        payload.escalationReason === null
          ? undefined
          : payload.escalationReason !== undefined
            ? payload.escalationReason
            : base.escalationReason,
      context: nextContext,
      externalUrl: nextExternalUrl,
      updatedAt: now,
      ...(isTerminal ? { endedAt: base.endedAt || now } : { endedAt: undefined }),
    };

    run.supervisor = nextState;
    this.emitSupervisorState(run);

    let appendedEvent: SupervisorEvent | undefined;
    if (payload.event) {
      appendedEvent = this.appendEvent(workflowId, runId, {
        ...payload.event,
        round: payload.event.round ?? nextInterventions,
      });
    }

    return { state: nextState, event: appendedEvent };
  }

  async sendGuidance(
    workflowId: string,
    runId: string,
    rawMessage: string
  ): Promise<{ state: SupervisorRuntimeState; event: SupervisorEvent }> {
    const message = rawMessage.trim();
    if (!message) {
      throw new Error('指导内容不能为空');
    }
    const run = this.deps.getRun(workflowId, runId);
    if (!run) {
      throw new Error(`Run not found: ${runId}`);
    }

    const trigger: SupervisorTrigger = {
      id: createId('trg'),
      kind: 'user_guidance',
      timestamp: new Date().toISOString(),
      summary: `用户指导：${message}`,
      detail: { message },
    };

    // If supervisor is not actively running, start/resume it first
    if (!this.isRunning(workflowId, runId)) {
      const state = await this.start(workflowId, runId, run.supervisor?.config, {
        initialTrigger: trigger,
      });
      const event = this.appendEvent(workflowId, runId, {
        kind: 'user',
        trigger: 'user_guidance',
        action: 'user_guidance',
        summary: message,
      });
      return { state, event };
    }

    const event = this.appendEvent(workflowId, runId, {
      kind: 'user',
      trigger: 'user_guidance',
      action: 'user_guidance',
      summary: message,
    });
    this.enqueueTrigger(workflowId, runId, trigger);
    return {
      state: run.supervisor!,
      event,
    };
  }

  async stop(
    workflowId: string,
    runId: string,
    options: { nextStatus?: SupervisorStatus; silent?: boolean } = {}
  ): Promise<void> {
    const k = keyOf(workflowId, runId);
    const entry = this.active.get(k);
    if (entry) {
      entry.stopping = true;
      this.active.delete(k);
      this.flushWaiters(entry, []);
      if (entry.child.pid) {
        await killProcessGroup(entry.child.pid);
      }
    }

    this.deps.engine.clearRunTimeouts(workflowId, runId);

    const run = this.deps.getRun(workflowId, runId);
    if (run?.supervisor && !options.silent) {
      const nextStatus =
        options.nextStatus ||
        (run.supervisor.status === 'completed' || run.supervisor.status === 'escalated'
          ? run.supervisor.status
          : 'paused');
      run.supervisor = {
        ...run.supervisor,
        status: nextStatus,
        pid: undefined,
        activeNodeId: undefined,
        endedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      this.emitSupervisorState(run);
      this.appendEvent(workflowId, runId, {
        kind: 'system',
        summary: nextStatus === 'paused' ? '监工已暂停，已交由人工接管' : '监工已停止',
      });
    }
  }

  async stopAll(): Promise<void> {
    const keys = Array.from(this.active.keys());
    await Promise.all(
      keys.map((k) => {
        const entry = this.active.get(k);
        if (!entry) return Promise.resolve();
        return this.stop(entry.workflowId, entry.runId, { nextStatus: 'stopped', silent: true });
      })
    );
  }
}
