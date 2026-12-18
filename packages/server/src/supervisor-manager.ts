import { spawn, type ChildProcess } from 'node:child_process';
import {
  DEFAULT_SUPERVISOR_ID,
  SupervisorEventStore,
  createId,
  createInitialSupervisorState,
  getAncestorDistanceMap,
  getRunSupervisors,
  isSupervisorStatusLive,
  normalizeSupervisorConfig,
  normalizeSupervisorScopeNodeIds,
  renderTemplate,
  selectPrimarySupervisor,
  type ExecutionEngine,
  type SupervisorConfig,
  type SupervisorEvent,
  type SupervisorMode,
  type SupervisorPendingToolApproval,
  type SupervisorRuntimeState,
  type SupervisorStatus,
  type SupervisorTriggerKind,
  type ToolManifest,
  type ToolRegistry,
  type WorkflowDocument,
  type WorkflowRun,
} from '@tmind/core';

const DEFAULT_EXTERNAL_WATCHING_LEASE_MS = 90_000;
const DEFAULT_EXTERNAL_ACTIVE_LEASE_MS = 600_000;
const EXTERNAL_LEASE_SWEEP_INTERVAL_MS = 10_000;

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
  supervisorId: string;
  mode: SupervisorMode;
  clientLabel?: string;
  anchorNodeId?: string;
  scopeNodeIds?: Set<string>;
  contextNodeIds?: Set<string>;
  startedSeq: number;
  idleTimeoutMs?: number;
  maxDurationMs?: number;
  child?: ChildProcess;
  manifest?: ToolManifest;
  lastSeenAt: number;
  leaseTtlMs: number;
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
  getWorkflowDoc: (workflowId: string, runId: string) => WorkflowDocument | undefined;
  saveRun: (run: WorkflowRun) => void;
  broadcast: (message: unknown) => void;
}

function keyOf(workflowId: string, runId: string, supervisorId: string): string {
  return `${workflowId}:${runId}:${supervisorId}`;
}

function killProcessGroup(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let forceResolveTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (killTimer) clearTimeout(killTimer);
      if (forceResolveTimer) clearTimeout(forceResolveTimer);
      child.off('exit', done);
      child.off('close', done);
    };

    const done = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    child.once('exit', done);
    child.once('close', done);

    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        done();
        return;
      }
    }

    killTimer = setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // already exited
        }
      }
      forceResolveTimer = setTimeout(done, 300);
      forceResolveTimer.unref?.();
    }, 1500);
    killTimer.unref?.();
  });
}

export class SupervisorManager {
  private readonly deps: SupervisorManagerDeps;
  private readonly eventStore = new SupervisorEventStore();
  private readonly active = new Map<string, ActiveSupervisorEntry>();
  private seqCounter = 0;
  private leaseSweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: SupervisorManagerDeps) {
    this.deps = deps;
  }

  private ensureLeaseSweepRunning(): void {
    if (this.leaseSweepTimer) return;
    this.leaseSweepTimer = setInterval(() => {
      this.sweepExpiredExternalSessions();
    }, EXTERNAL_LEASE_SWEEP_INTERVAL_MS);
    this.leaseSweepTimer.unref?.();
  }

  private stopLeaseSweepIfIdle(): void {
    if (!this.leaseSweepTimer) return;
    for (const entry of this.active.values()) {
      if (entry.mode === 'external' && !entry.stopping) {
        return;
      }
    }
    clearInterval(this.leaseSweepTimer);
    this.leaseSweepTimer = null;
  }

  private sweepExpiredExternalSessions(): void {
    const nowMs = Date.now();
    const expired: ActiveSupervisorEntry[] = [];
    for (const entry of this.active.values()) {
      if (entry.mode !== 'external' || entry.stopping) continue;
      if (entry.waiters.length > 0) {
        entry.lastSeenAt = nowMs;
        continue;
      }
      const session = this.getSession(entry.workflowId, entry.runId, entry.supervisorId);
      const status = session?.status;
      const effectiveTtl =
        status === 'diagnosing' || status === 'acting'
          ? Math.max(entry.leaseTtlMs, DEFAULT_EXTERNAL_ACTIVE_LEASE_MS)
          : entry.leaseTtlMs;
      if (nowMs - entry.lastSeenAt > effectiveTtl) {
        expired.push(entry);
      }
    }

    for (const entry of expired) {
      const k = keyOf(entry.workflowId, entry.runId, entry.supervisorId);
      if (this.active.get(k) !== entry) continue;
      entry.stopping = true;
      this.active.delete(k);
      this.flushWaiters(entry, []);
      this.syncRunTimeouts(entry.workflowId, entry.runId);
      const run = this.deps.getRun(entry.workflowId, entry.runId);
      const session = this.getSession(entry.workflowId, entry.runId, entry.supervisorId);
      if (run && session && isSupervisorStatusLive(session.status)) {
        const nowIso = new Date().toISOString();
        const reason = '外部监工连接已超时断开，可在 Web 端继续恢复或重新附着';
        this.emitSupervisorState(run, {
          ...session,
          status: 'paused',
          activeNodeId: undefined,
          summary: reason,
          endedAt: nowIso,
          updatedAt: nowIso,
        });
        this.appendEvent(
          entry.workflowId,
          entry.runId,
          {
            kind: 'system',
            ok: false,
            summary: reason,
          },
          entry.supervisorId
        );
      }
    }

    this.stopLeaseSweepIfIdle();
  }

  touchHeartbeat(workflowId: string, runId: string, supervisorId?: string): boolean {
    const entry = this.resolveActiveEntry(workflowId, runId, supervisorId);
    if (!entry || entry.stopping) return false;
    entry.lastSeenAt = Date.now();
    return true;
  }

  private getActiveEntriesForRun(workflowId: string, runId: string): ActiveSupervisorEntry[] {
    const out: ActiveSupervisorEntry[] = [];
    for (const entry of this.active.values()) {
      if (entry.workflowId === workflowId && entry.runId === runId && !entry.stopping) {
        out.push(entry);
      }
    }
    return out;
  }

  getActiveSupervisorIds(workflowId: string, runId: string): string[] {
    return this.getActiveEntriesForRun(workflowId, runId).map((e) => e.supervisorId);
  }

  hasActiveAnchor(workflowId: string, runId: string, anchorNodeId: string): boolean {
    return this.getActiveEntriesForRun(workflowId, runId).some(
      (e) => e.anchorNodeId === anchorNodeId
    );
  }

  hasActiveOwnerForNode(workflowId: string, runId: string, nodeId: string): boolean {
    return this.resolveOwnersForNode(workflowId, runId, nodeId).length > 0;
  }

  getLatestSessionByAnchor(
    workflowId: string,
    runId: string,
    anchorNodeId: string
  ): SupervisorRuntimeState | undefined {
    const matches = this.listSessions(workflowId, runId).filter(
      (s) => s.anchorNodeId === anchorNodeId
    );
    if (matches.length === 0) return undefined;
    return matches[matches.length - 1];
  }

  isContextNodeOfActiveSupervisor(workflowId: string, runId: string, nodeId: string): boolean {
    return this.getActiveEntriesForRun(workflowId, runId).some((e) =>
      Boolean(e.contextNodeIds?.has(nodeId))
    );
  }

  /**
   * Ensures any active supervisor anchored on `anchorNodeId` covers `nodeIds`
   * in its monitored scope (e.g., when a user manually runs a manualOnly or newly
   * added descendant node beneath an already-active supervisor anchor).
   */
  ensureActiveAnchorScopeIncludes(
    workflowId: string,
    runId: string,
    anchorNodeId: string,
    nodeIds: readonly string[]
  ): void {
    if (!nodeIds.length) return;
    const entries = this.getActiveEntriesForRun(workflowId, runId).filter(
      (e) => e.anchorNodeId === anchorNodeId
    );
    if (entries.length === 0) return;

    this.addNodesToEntriesScope(workflowId, runId, entries, nodeIds);
  }

  private addNodesToEntriesScope(
    workflowId: string,
    runId: string,
    entries: readonly ActiveSupervisorEntry[],
    nodeIds: readonly string[]
  ): string[] {
    if (!nodeIds.length || entries.length === 0) return [];
    const run = this.deps.getRun(workflowId, runId);
    const affectedIds: string[] = [];
    let timeoutsDirty = false;

    for (const entry of entries) {
      if (!entry.scopeNodeIds || entry.scopeNodeIds.size === 0) {
        // Global / unscoped active supervisor already covers all nodes
        affectedIds.push(entry.supervisorId);
        continue;
      }
      let changed = false;
      for (const nid of nodeIds) {
        if (nid && !entry.scopeNodeIds.has(nid)) {
          entry.scopeNodeIds.add(nid);
          changed = true;
        }
      }
      affectedIds.push(entry.supervisorId);
      if (!changed || !run) continue;
      timeoutsDirty = true;
      const session = this.getSession(workflowId, runId, entry.supervisorId);
      if (!session) continue;
      const nextScope = Array.from(entry.scopeNodeIds);
      const nextContext = session.contextNodeIds?.filter((id) => !entry.scopeNodeIds!.has(id));
      if (entry.contextNodeIds) {
        for (const nid of nodeIds) {
          entry.contextNodeIds.delete(nid);
        }
      }
      this.emitSupervisorState(run, {
        ...session,
        scopeNodeIds: nextScope,
        ...(nextContext && nextContext.length > 0
          ? { contextNodeIds: nextContext }
          : { contextNodeIds: undefined }),
        config: {
          ...session.config,
          scopeNodeIds: nextScope,
          ...(nextContext && nextContext.length > 0
            ? { contextNodeIds: nextContext }
            : { contextNodeIds: undefined }),
        },
        updatedAt: new Date().toISOString(),
      });
    }

    if (timeoutsDirty) {
      this.syncRunTimeouts(workflowId, runId);
    }
    return affectedIds;
  }

  /**
   * Expands the monitored scope of active supervisors covering `parentId` so
   * newly appended/pasted non-manual nodes in a live run are automatically
   * visible to and tracked by the owning supervisor(s).
   */
  expandActiveScopesForNewNodes(
    workflowId: string,
    runId: string,
    doc: WorkflowDocument,
    parentId: string,
    newNodeIds: readonly string[]
  ): string[] {
    if (!newNodeIds.length) return [];
    const activeEntries = this.getActiveEntriesForRun(workflowId, runId);
    if (activeEntries.length === 0) return [];

    let owners: ActiveSupervisorEntry[] = [];
    if (parentId === 'root') {
      owners = activeEntries.filter(
        (e) =>
          e.anchorNodeId === 'root' ||
          !e.scopeNodeIds ||
          e.scopeNodeIds.size === 0
      );
    } else {
      owners = this.resolveOwnersForNode(workflowId, runId, parentId);
      if (owners.length === 0) {
        // Fallback: walk up from parentId to find nearest active anchor
        const byId = new Map(doc.nodes.map((n) => [n.id, n]));
        const seen = new Set<string>();
        let cursor = byId.get(parentId);
        while (cursor && !seen.has(cursor.id)) {
          seen.add(cursor.id);
          const matched = activeEntries.filter((e) => e.anchorNodeId === cursor!.id);
          if (matched.length > 0) {
            owners = matched;
            break;
          }
          cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
        }
      }
    }

    if (owners.length === 0) return [];
    return this.addNodesToEntriesScope(workflowId, runId, owners, newNodeIds);
  }

  /**
   * Nearest-ancestor ownership arbitration:
   * When multiple active supervisors cover `nodeId`, only the supervisor(s) whose
   * `anchorNodeId` is closest to `nodeId` in the workflow tree own that node.
   * This prevents a parent/root supervisor from fighting with a child branch supervisor.
   */
  resolveOwnersForNode(
    workflowId: string,
    runId: string,
    nodeId: string
  ): ActiveSupervisorEntry[] {
    const entries = this.getActiveEntriesForRun(workflowId, runId).filter(
      (entry) => !entry.scopeNodeIds || entry.scopeNodeIds.size === 0 || entry.scopeNodeIds.has(nodeId)
    );
    if (entries.length <= 1) {
      return entries;
    }

    const doc = this.deps.getWorkflowDoc(workflowId, runId);
    if (!doc) {
      return entries;
    }

    const distances = getAncestorDistanceMap(doc, nodeId);
    let minDist = Number.POSITIVE_INFINITY;
    for (const entry of entries) {
      if (entry.anchorNodeId && distances.has(entry.anchorNodeId)) {
        const d = distances.get(entry.anchorNodeId)!;
        if (d < minDist) {
          minDist = d;
        }
      }
    }

    if (!Number.isFinite(minDist)) {
      return entries;
    }

    const closest = entries.filter(
      (entry) => entry.anchorNodeId && distances.get(entry.anchorNodeId) === minDist
    );
    if (closest.length <= 1) {
      return closest;
    }
    // If multiple active sessions share the exact same anchor node, prefer the newest one
    const newest = closest.reduce((best, curr) =>
      curr.startedSeq >= best.startedSeq ? curr : best
    );
    return [newest];
  }

  /**
   * Computes the effective monitored scope for a supervisor session, excluding any
   * descendant nodes currently delegated to a closer active child supervisor.
   */
  getEffectiveScopeNodeIds(
    workflowId: string,
    runId: string,
    supervisorId?: string
  ): string[] | undefined {
    const session = this.getSession(workflowId, runId, supervisorId);
    if (!session) return undefined;
    const sid = session.id || DEFAULT_SUPERVISOR_ID;
    const baseScope = session.scopeNodeIds;
    if (!baseScope || baseScope.length === 0) {
      return undefined;
    }

    const activeEntries = this.getActiveEntriesForRun(workflowId, runId);
    const hasOtherActive = activeEntries.some((e) => e.supervisorId !== sid);
    if (!hasOtherActive) {
      return baseScope;
    }

    const filtered = baseScope.filter((nid) => {
      const owners = this.resolveOwnersForNode(workflowId, runId, nid);
      if (owners.length === 0) return true;
      return owners.some((o) => o.supervisorId === sid);
    });
    return filtered;
  }

  isRunning(workflowId: string, runId: string, supervisorId?: string): boolean {
    if (supervisorId) {
      const entry = this.active.get(keyOf(workflowId, runId, supervisorId));
      return Boolean(entry && !entry.stopping);
    }
    return this.getActiveEntriesForRun(workflowId, runId).length > 0;
  }

  listSessions(workflowId: string, runId: string): SupervisorRuntimeState[] {
    const run = this.deps.getRun(workflowId, runId);
    return getRunSupervisors(run);
  }

  /**
   * Reconciles persisted sessions whose status is still marked live (e.g. after a
   * server restart or crash) even though no active supervisor child process exists
   * in memory. Transitions those orphaned sessions to `paused` so the UI never
   * displays ghost "watching/acting" supervisors.
   */
  reconcileStaleSessions(workflowId: string, runId: string): boolean {
    const run = this.deps.getRun(workflowId, runId);
    if (!run) return false;
    const sessions = getRunSupervisors(run);
    if (sessions.length === 0) return false;

    const now = new Date().toISOString();
    let changed = false;
    const nextList = sessions.map((session) => {
      const sid = session.id || DEFAULT_SUPERVISOR_ID;
      if (!isSupervisorStatusLive(session.status)) return session;
      if (this.active.has(keyOf(workflowId, runId, sid))) return session;
      changed = true;
      return {
        ...session,
        id: sid,
        status: 'stopped' as SupervisorStatus,
        pid: undefined,
        activeNodeId: undefined,
        endedAt: session.endedAt || now,
        updatedAt: now,
        summary: '监工进程已停止，可点击继续恢复',
      };
    });

    if (!changed) return false;
    run.supervisors = nextList;
    run.supervisor = selectPrimarySupervisor(nextList);
    this.deps.saveRun(run);
    return true;
  }

  updateSessionConfig(
    workflowId: string,
    runId: string,
    supervisorId: string,
    patch: Partial<SupervisorConfig>,
    options: {
      scopeNodeIds?: string[];
      contextNodeIds?: string[];
      label?: string;
    } = {}
  ): SupervisorRuntimeState {
    const run = this.deps.getRun(workflowId, runId);
    if (!run) {
      throw new Error(`Run not found: ${runId}`);
    }
    const existing = this.getSession(workflowId, runId, supervisorId);
    if (!existing) {
      throw new Error(`Supervisor session not found: ${supervisorId}`);
    }

    const sid = existing.id || supervisorId;
    const prevGoal = (existing.config.goal || '').trim();
    const prevSystemPrompt = (existing.config.systemPrompt || '').trim();
    const mergedRaw: Partial<SupervisorConfig> = {
      ...existing.config,
      ...patch,
      enabled: true,
      ...(options.scopeNodeIds ? { scopeNodeIds: options.scopeNodeIds } : {}),
      ...(options.contextNodeIds ? { contextNodeIds: options.contextNodeIds } : {}),
      ...(options.label ? { label: options.label } : {}),
    };
    if (patch.goal !== undefined && !patch.goal.trim()) {
      delete mergedRaw.goal;
    }
    if (patch.systemPrompt !== undefined && !patch.systemPrompt.trim()) {
      delete mergedRaw.systemPrompt;
    }
    const nextConfig = normalizeSupervisorConfig(mergedRaw);
    const nextGoal = (nextConfig.goal || '').trim();
    const nextSystemPrompt = (nextConfig.systemPrompt || '').trim();
    const nextScope =
      normalizeSupervisorScopeNodeIds(options.scopeNodeIds) ?? existing.scopeNodeIds;
    const nextContext =
      normalizeSupervisorScopeNodeIds(options.contextNodeIds) ?? existing.contextNodeIds;
    const nextLabel =
      (typeof options.label === 'string' && options.label.trim()
        ? options.label.trim()
        : undefined) ??
      nextConfig.label ??
      existing.label;

    const now = new Date().toISOString();
    const updatedSession: SupervisorRuntimeState = {
      ...existing,
      id: sid,
      ...(nextLabel ? { label: nextLabel } : {}),
      ...(nextScope ? { scopeNodeIds: nextScope } : {}),
      ...(nextContext ? { contextNodeIds: nextContext } : { contextNodeIds: undefined }),
      config: nextConfig,
      maxInterventions: nextConfig.maxInterventions ?? existing.maxInterventions,
      updatedAt: now,
    };

    const entry = this.active.get(keyOf(workflowId, runId, sid));
    if (entry && !entry.stopping) {
      entry.idleTimeoutMs = nextConfig.idleTimeoutMs;
      entry.maxDurationMs = nextConfig.maxDurationMs;
      if (nextScope) {
        entry.scopeNodeIds = new Set(nextScope);
      }
      if (nextContext) {
        entry.contextNodeIds = new Set(nextContext);
      } else if (options.contextNodeIds) {
        entry.contextNodeIds = undefined;
      }
      this.syncRunTimeouts(workflowId, runId);
    }

    this.emitSupervisorState(run, updatedSession);

    const changes: string[] = [];
    if (nextGoal !== prevGoal) {
      changes.push(nextGoal ? `目标：${nextGoal}` : '目标已重置为默认');
    }
    if (nextSystemPrompt !== prevSystemPrompt) {
      changes.push(nextSystemPrompt ? '系统提示词已更新' : '系统提示词已清空');
    }
    if (nextConfig.maxInterventions !== existing.config.maxInterventions) {
      changes.push(`最大介入 ${nextConfig.maxInterventions}`);
    }
    if (nextConfig.maxNodeRetries !== existing.config.maxNodeRetries) {
      changes.push(`单节点重试 ${nextConfig.maxNodeRetries}`);
    }
    if (nextConfig.idleTimeoutMs !== existing.config.idleTimeoutMs) {
      changes.push(`卡住判定 ${Math.round((nextConfig.idleTimeoutMs ?? 0) / 1000)}s`);
    }
    if (nextConfig.allowShell !== existing.config.allowShell) {
      changes.push(nextConfig.allowShell ? '允许 Shell' : '禁用 Shell');
    }
    if (nextConfig.allowToolInvocation !== existing.config.allowToolInvocation) {
      changes.push(nextConfig.allowToolInvocation !== false ? '允许按需调插件' : '禁用按需调插件');
    }
    if (nextConfig.autoApproveTools !== existing.config.autoApproveTools) {
      changes.push(
        nextConfig.autoApproveTools === true
          ? '高风险插件免确认'
          : nextConfig.autoApproveTools === false
            ? '高风险插件需确认'
            : '高风险插件遵循全局策略'
      );
    }

    if (changes.length > 0) {
      this.appendEvent(
        workflowId,
        runId,
        {
          kind: 'system',
          summary: `监工配置已更新（${changes.join(' · ')}）`,
        },
        sid
      );
    }

    if (entry && !entry.stopping && (nextGoal !== prevGoal || nextSystemPrompt !== prevSystemPrompt)) {
      this.deliverTriggerToEntry(entry, {
        kind: 'user_guidance',
        summary:
          nextGoal !== prevGoal
            ? nextGoal
              ? `监工目标已更新为：${nextGoal}`
              : '监工目标已恢复为默认验收准则'
            : '监工系统提示词已更新，请按最新规则继续',
        detail: {
          goalUpdated: nextGoal !== prevGoal,
          goal: nextGoal,
          systemPromptUpdated: nextSystemPrompt !== prevSystemPrompt,
        },
      });
    }

    return updatedSession;
  }

  updateActiveAnchorConfig(
    workflowId: string,
    runId: string,
    anchorNodeId: string,
    patch: Partial<SupervisorConfig>,
    options: {
      scopeNodeIds?: string[];
      contextNodeIds?: string[];
      label?: string;
    } = {}
  ): SupervisorRuntimeState | undefined {
    const entries = this.getActiveEntriesForRun(workflowId, runId).filter(
      (e) => e.anchorNodeId === anchorNodeId
    );
    if (entries.length === 0) return undefined;
    // Update the newest active entry anchored on this node
    const newest = entries.reduce((best, curr) =>
      curr.startedSeq >= best.startedSeq ? curr : best
    );
    return this.updateSessionConfig(workflowId, runId, newest.supervisorId, patch, options);
  }

  getSession(
    workflowId: string,
    runId: string,
    supervisorId?: string
  ): SupervisorRuntimeState | undefined {
    const sessions = this.listSessions(workflowId, runId);
    if (sessions.length === 0) return undefined;
    if (supervisorId) {
      return sessions.find((s) => (s.id || DEFAULT_SUPERVISOR_ID) === supervisorId);
    }
    return selectPrimarySupervisor(sessions);
  }

  listEvents(
    workflowId: string,
    runId: string,
    limit = 500,
    supervisorId?: string
  ): SupervisorEvent[] {
    const resolvedId =
      supervisorId || this.getSession(workflowId, runId)?.id || DEFAULT_SUPERVISOR_ID;
    return this.eventStore.list(workflowId, runId, limit, resolvedId);
  }

  private upsertSession(run: WorkflowRun, nextState: SupervisorRuntimeState): SupervisorRuntimeState[] {
    const id = nextState.id || DEFAULT_SUPERVISOR_ID;
    const normalized: SupervisorRuntimeState = { ...nextState, id };
    const existing = getRunSupervisors(run);
    const idx = existing.findIndex((s) => (s.id || DEFAULT_SUPERVISOR_ID) === id);
    const nextList =
      idx >= 0
        ? existing.map((s, i) => (i === idx ? normalized : s))
        : [...existing, normalized];
    run.supervisors = nextList;
    run.supervisor = selectPrimarySupervisor(nextList);
    return nextList;
  }

  private syncRunTimeouts(workflowId: string, runId: string): void {
    const entries = this.getActiveEntriesForRun(workflowId, runId);
    if (entries.length === 0) {
      this.deps.engine.clearRunTimeouts(workflowId, runId);
      return;
    }

    const globalEntries = entries.filter((e) => !e.scopeNodeIds || e.scopeNodeIds.size === 0);
    const scopedEntries = entries.filter((e) => e.scopeNodeIds && e.scopeNodeIds.size > 0);

    const pickTimeout = (
      list: ActiveSupervisorEntry[]
    ): { idleTimeoutMs?: number; maxDurationMs?: number } => {
      const idles = list
        .map((e) => e.idleTimeoutMs)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0);
      const positiveIdles = idles.filter((v) => v > 0);
      const positiveMax = list
        .map((e) => e.maxDurationMs)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
      return {
        ...(positiveIdles.length > 0
          ? { idleTimeoutMs: Math.min(...positiveIdles) }
          : idles.includes(0)
            ? { idleTimeoutMs: 0 }
            : {}),
        ...(positiveMax.length > 0 ? { maxDurationMs: Math.min(...positiveMax) } : {}),
      };
    };

    const globalPolicy = globalEntries.length > 0 ? pickTimeout(globalEntries) : {};

    const byNode: Record<string, { idleTimeoutMs?: number; maxDurationMs?: number }> = {};
    if (scopedEntries.length > 0) {
      const coveredNodes = new Set<string>();
      for (const entry of scopedEntries) {
        for (const nid of entry.scopeNodeIds!) {
          coveredNodes.add(nid);
        }
      }
      for (const nid of coveredNodes) {
        const owners = this.resolveOwnersForNode(workflowId, runId, nid);
        if (owners.length === 0) continue;
        const policy = pickTimeout(owners);
        if (policy.idleTimeoutMs !== undefined || policy.maxDurationMs !== undefined) {
          byNode[nid] = policy;
        }
      }
    }

    this.deps.engine.setRunTimeouts(workflowId, runId, {
      ...globalPolicy,
      ...(Object.keys(byNode).length > 0 ? { byNode } : {}),
    });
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

  private emitSupervisorState(run: WorkflowRun, changedSession: SupervisorRuntimeState): void {
    const sessions = this.upsertSession(run, changedSession);
    this.deps.saveRun(run);
    this.deps.broadcast({
      type: 'supervisor:state',
      payload: {
        workflowId: run.workflowId,
        runId: run.id,
        supervisorId: changedSession.id || DEFAULT_SUPERVISOR_ID,
        state: changedSession,
        sessions,
        activeSupervisorIds: this.getActiveSupervisorIds(run.workflowId, run.id),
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
    },
    supervisorId?: string
  ): SupervisorEvent {
    const session = this.getSession(workflowId, runId, supervisorId);
    const resolvedId = supervisorId || session?.id || DEFAULT_SUPERVISOR_ID;
    const round = input.round ?? session?.interventions ?? 0;
    const event: SupervisorEvent = {
      id: input.id || createId('sup'),
      timestamp: input.timestamp || new Date().toISOString(),
      round,
      kind: input.kind,
      ...(input.trigger ? { trigger: input.trigger } : {}),
      ...(input.nodeId ? { nodeId: input.nodeId } : {}),
      ...(input.nodeTitle ? { nodeTitle: input.nodeTitle } : {}),
      ...(input.toolId ? { toolId: input.toolId } : {}),
      ...(input.toolName ? { toolName: input.toolName } : {}),
      ...(input.toolRunId ? { toolRunId: input.toolRunId } : {}),
      ...(input.externalUrl ? { externalUrl: input.externalUrl } : {}),
      ...(input.action ? { action: input.action } : {}),
      summary: input.summary,
      ...(input.detail ? { detail: input.detail } : {}),
      ...(typeof input.ok === 'boolean' ? { ok: input.ok } : {}),
    };
    this.eventStore.append(workflowId, runId, event, resolvedId);
    this.deps.broadcast({
      type: 'supervisor:event',
      payload: {
        workflowId,
        runId,
        supervisorId: resolvedId,
        event,
      },
    });
    return event;
  }

  async start(
    workflowId: string,
    runId: string,
    rawConfig?: Partial<SupervisorConfig>,
    options: {
      supervisorId?: string;
      fresh?: boolean;
      anchorNodeId?: string;
      handoffNodeId?: string;
      scopeNodeIds?: string[];
      contextNodeIds?: string[];
      label?: string;
      initialTrigger?: SupervisorTrigger;
      resetBudget?: boolean;
    } = {}
  ): Promise<SupervisorRuntimeState> {
    const run = this.deps.getRun(workflowId, runId);
    if (!run) {
      throw new Error(`Run not found: ${runId}`);
    }

    const explicitAnchor =
      (typeof options.anchorNodeId === 'string' && options.anchorNodeId.trim()
        ? options.anchorNodeId.trim()
        : undefined) ??
      (typeof rawConfig?.anchorNodeId === 'string' && rawConfig.anchorNodeId.trim()
        ? rawConfig.anchorNodeId.trim()
        : undefined);
    const explicitHandoffNode =
      (typeof options.handoffNodeId === 'string' && options.handoffNodeId.trim()
        ? options.handoffNodeId.trim()
        : undefined) ??
      (typeof rawConfig?.handoffNodeId === 'string' && rawConfig.handoffNodeId.trim()
        ? rawConfig.handoffNodeId.trim()
        : undefined);
    const explicitScope =
      normalizeSupervisorScopeNodeIds(options.scopeNodeIds) ??
      normalizeSupervisorScopeNodeIds(rawConfig?.scopeNodeIds);
    const explicitContext =
      normalizeSupervisorScopeNodeIds(options.contextNodeIds) ??
      normalizeSupervisorScopeNodeIds(rawConfig?.contextNodeIds);
    const sessions = getRunSupervisors(run);

    let existingSession: SupervisorRuntimeState | undefined;
    if (options.supervisorId) {
      existingSession = sessions.find(
        (s) => (s.id || DEFAULT_SUPERVISOR_ID) === options.supervisorId
      );
    } else if (!options.fresh && !explicitScope && !explicitAnchor) {
      // Legacy resume path: no supervisorId, no fresh flag, no new scope/anchor -> resume primary session if present
      existingSession = selectPrimarySupervisor(sessions);
    }

    const isFreshSession = !existingSession || Boolean(options.fresh);
    const supervisorId = isFreshSession
      ? createId('sup')
      : existingSession!.id || DEFAULT_SUPERVISOR_ID;

    const requestedMode: SupervisorMode =
      rawConfig?.mode === 'external' ? 'external' : 'managed';

    const mergedConfig = normalizeSupervisorConfig({
      ...(!isFreshSession && existingSession?.config ? existingSession.config : {}),
      ...(rawConfig || {}),
      mode: requestedMode,
      ...(explicitAnchor ? { anchorNodeId: explicitAnchor } : {}),
      ...(explicitHandoffNode ? { handoffNodeId: explicitHandoffNode } : {}),
      ...(explicitScope ? { scopeNodeIds: explicitScope } : {}),
      ...(explicitContext ? { contextNodeIds: explicitContext } : {}),
      ...(options.label ? { label: options.label } : {}),
      enabled: true,
    });

    const manifest =
      requestedMode === 'managed'
        ? await this.resolveSupervisorTool(mergedConfig.supervisorToolId)
        : undefined;
    if (requestedMode === 'managed' && !manifest) {
      throw new Error(
        '未安装监工插件（mode: "supervisor"）。请先在工具管理中安装 plugins/supervisor.json。'
      );
    }

    // Stop only this specific supervisor session if we are restarting/resuming it;
    // never disturb sibling supervisor sessions watching other branches of the same run.
    if (!isFreshSession) {
      await this.stop(workflowId, runId, {
        supervisorId,
        nextStatus: 'watching',
        silent: true,
      });
    }

    const prevState = isFreshSession || options.resetBudget ? undefined : existingSession;
    const resolvedAnchorNodeId =
      explicitAnchor ??
      mergedConfig.anchorNodeId ??
      (!isFreshSession ? existingSession?.anchorNodeId : undefined);
    const resolvedHandoffNodeId =
      explicitHandoffNode ??
      mergedConfig.handoffNodeId ??
      (!isFreshSession ? existingSession?.handoffNodeId : undefined);
    const resolvedScopeNodeIds =
      explicitScope ??
      mergedConfig.scopeNodeIds ??
      (!isFreshSession ? existingSession?.scopeNodeIds : undefined);
    const resolvedContextNodeIds =
      explicitContext ??
      mergedConfig.contextNodeIds ??
      (!isFreshSession ? existingSession?.contextNodeIds : undefined);
    const resolvedLabel =
      options.label ??
      mergedConfig.label ??
      (!isFreshSession ? existingSession?.label : undefined);

    const state = createInitialSupervisorState(
      {
        ...mergedConfig,
        mode: requestedMode,
        ...(manifest ? { supervisorToolId: manifest.id } : {}),
        ...(resolvedAnchorNodeId ? { anchorNodeId: resolvedAnchorNodeId } : {}),
        ...(resolvedHandoffNodeId ? { handoffNodeId: resolvedHandoffNodeId } : {}),
        ...(resolvedScopeNodeIds ? { scopeNodeIds: resolvedScopeNodeIds } : {}),
        ...(resolvedContextNodeIds ? { contextNodeIds: resolvedContextNodeIds } : {}),
        ...(resolvedLabel ? { label: resolvedLabel } : {}),
      },
      prevState,
      {
        id: supervisorId,
        anchorNodeId: resolvedAnchorNodeId,
        handoffNodeId: resolvedHandoffNodeId,
        scopeNodeIds: resolvedScopeNodeIds,
        contextNodeIds: resolvedContextNodeIds,
        label: resolvedLabel,
      }
    );

    // Preserve plugin-owned session context & externalUrl when resuming the same session with resetBudget
    if (!isFreshSession && options.resetBudget && existingSession) {
      if (existingSession.context && Object.keys(existingSession.context).length > 0) {
        state.context = { ...existingSession.context };
      }
      if (!state.externalUrl && existingSession.externalUrl) {
        state.externalUrl = existingSession.externalUrl;
      }
    }

    const k = keyOf(workflowId, runId, supervisorId);
    const scopeNote =
      resolvedLabel && resolvedLabel !== '全流程' ? ` · 范围：${resolvedLabel}` : '';

    if (requestedMode === 'external') {
      const clientLabel = mergedConfig.clientLabel;
      const clientTag = clientLabel ? ` (${clientLabel})` : '';
      state.mode = 'external';
      if (clientLabel) state.clientLabel = clientLabel;
      state.status = 'watching';
      state.pid = undefined;
      state.endedAt = undefined;
      state.escalationReason = undefined;
      state.pendingToolApproval = undefined;
      state.lastHeartbeatAt = new Date().toISOString();
      state.summary =
        options.initialTrigger?.summary || `外部监工${clientTag}已附着，持续巡检流水线`;

      this.seqCounter += 1;
      const entry: ActiveSupervisorEntry = {
        workflowId,
        runId,
        supervisorId,
        mode: 'external',
        ...(clientLabel ? { clientLabel } : {}),
        ...(resolvedAnchorNodeId ? { anchorNodeId: resolvedAnchorNodeId } : {}),
        ...(resolvedScopeNodeIds ? { scopeNodeIds: new Set(resolvedScopeNodeIds) } : {}),
        ...(resolvedContextNodeIds ? { contextNodeIds: new Set(resolvedContextNodeIds) } : {}),
        startedSeq: this.seqCounter,
        idleTimeoutMs: mergedConfig.idleTimeoutMs,
        maxDurationMs: mergedConfig.maxDurationMs,
        lastSeenAt: Date.now(),
        leaseTtlMs: mergedConfig.leaseTtlMs ?? DEFAULT_EXTERNAL_WATCHING_LEASE_MS,
        queue: [],
        waiters: [],
        stderrTail: '',
        stopping: false,
      };
      this.active.set(k, entry);
      this.ensureLeaseSweepRunning();
      this.syncRunTimeouts(workflowId, runId);
      this.emitSupervisorState(run, state);

      this.appendEvent(
        workflowId,
        runId,
        {
          kind: 'system',
          trigger: options.initialTrigger?.kind,
          summary: mergedConfig.goal
            ? `外部监工${clientTag}已附着${scopeNote} · 目标：${mergedConfig.goal}`
            : `外部监工${clientTag}已附着${scopeNote} · 监督本次流水线执行并处理卡点`,
        },
        supervisorId
      );

      if (options.initialTrigger) {
        this.enqueueTrigger(workflowId, runId, options.initialTrigger, { supervisorId });
      }

      return state;
    }

    state.mode = 'managed';
    state.status = 'watching';
    state.endedAt = undefined;
    state.escalationReason = undefined;
    state.pendingToolApproval = undefined;
    state.summary = options.initialTrigger?.summary || '监工已启动，持续巡检流水线';

    const serverUrl = this.deps.getServerUrl();
    const renderedCommand = renderTemplate(manifest!.command, {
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
        supervisorId,
        goal: mergedConfig.goal || '',
        ...(resolvedScopeNodeIds ? { scopeNodeIds: resolvedScopeNodeIds.join(',') } : {}),
      },
      parent: { output: '', outputFile: '' },
      node: { id: manifest!.id, title: manifest!.name },
    });

    const shell = process.env.SHELL || '/bin/zsh';
    const child = spawn(shell, ['-c', renderedCommand], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        TMIND_SERVER_URL: serverUrl,
        TMIND_WORKFLOW_ID: workflowId,
        TMIND_RUN_ID: runId,
        TMIND_SUPERVISOR_ID: supervisorId,
        ...(resolvedAnchorNodeId ? { TMIND_SUPERVISOR_ANCHOR_NODE: resolvedAnchorNodeId } : {}),
        ...(resolvedHandoffNodeId ? { TMIND_SUPERVISOR_HANDOFF_NODE: resolvedHandoffNodeId } : {}),
        ...(resolvedScopeNodeIds
          ? { TMIND_SUPERVISOR_SCOPE_NODES: resolvedScopeNodeIds.join(',') }
          : {}),
        TMIND_SUPERVISOR_GOAL: mergedConfig.goal || '',
        ...(mergedConfig.systemPrompt
          ? { TMIND_SUPERVISOR_SYSTEM_PROMPT: mergedConfig.systemPrompt }
          : {}),
        TMIND_SUPERVISOR_MAX_INTERVENTIONS: String(mergedConfig.maxInterventions ?? 10),
        TMIND_SUPERVISOR_MAX_NODE_RETRIES: String(mergedConfig.maxNodeRetries ?? 3),
        TMIND_SUPERVISOR_IDLE_TIMEOUT_MS: String(mergedConfig.idleTimeoutMs ?? 120_000),
        TMIND_SUPERVISOR_ALLOW_SHELL: mergedConfig.allowShell !== false ? '1' : '0',
        TMIND_SUPERVISOR_ALLOW_TOOL_INVOCATION:
          mergedConfig.allowToolInvocation !== false ? '1' : '0',
        ...(typeof mergedConfig.autoApproveTools === 'boolean'
          ? { TMIND_SUPERVISOR_AUTO_APPROVE_TOOLS: mergedConfig.autoApproveTools ? '1' : '0' }
          : {}),
        ...(mergedConfig.autoApproveToolIds?.length
          ? { TMIND_SUPERVISOR_AUTO_APPROVE_TOOL_IDS: mergedConfig.autoApproveToolIds.join(',') }
          : {}),
        ...(mergedConfig.profile ? { TMIND_SUPERVISOR_PROFILE: mergedConfig.profile } : {}),
        ...(mergedConfig.model ? { TMIND_SUPERVISOR_MODEL: mergedConfig.model } : {}),
      },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    this.seqCounter += 1;
    const entry: ActiveSupervisorEntry = {
      workflowId,
      runId,
      supervisorId,
      mode: 'managed',
      ...(resolvedAnchorNodeId ? { anchorNodeId: resolvedAnchorNodeId } : {}),
      ...(resolvedScopeNodeIds ? { scopeNodeIds: new Set(resolvedScopeNodeIds) } : {}),
      ...(resolvedContextNodeIds ? { contextNodeIds: new Set(resolvedContextNodeIds) } : {}),
      startedSeq: this.seqCounter,
      idleTimeoutMs: mergedConfig.idleTimeoutMs,
      maxDurationMs: mergedConfig.maxDurationMs,
      child,
      manifest,
      lastSeenAt: Date.now(),
      leaseTtlMs: 0,
      queue: [],
      waiters: [],
      stderrTail: '',
      stopping: false,
    };
    this.active.set(k, entry);
    this.syncRunTimeouts(workflowId, runId);

    state.pid = child.pid;
    this.emitSupervisorState(run, state);

    this.appendEvent(
      workflowId,
      runId,
      {
        kind: 'system',
        trigger: options.initialTrigger?.kind,
        summary: mergedConfig.goal
          ? `监工启动${scopeNote} · 目标：${mergedConfig.goal}`
          : `监工启动${scopeNote} · 监督本次流水线执行并处理卡点`,
      },
      supervisorId
    );

    if (options.initialTrigger) {
      this.enqueueTrigger(workflowId, runId, options.initialTrigger, { supervisorId });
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
      this.syncRunTimeouts(workflowId, runId);
      const latestRun = this.deps.getRun(workflowId, runId);
      const latestSession = this.getSession(workflowId, runId, supervisorId);
      if (latestRun && latestSession && !entry.stopping) {
        const failedSession: SupervisorRuntimeState = {
          ...latestSession,
          status: 'failed',
          pid: undefined,
          activeNodeId: undefined,
          summary: `监工启动失败：${err.message}`,
          endedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        this.emitSupervisorState(latestRun, failedSession);
        this.appendEvent(
          workflowId,
          runId,
          {
            kind: 'system',
            ok: false,
            summary: `监工进程异常：${err.message}`,
          },
          supervisorId
        );
      }
    });

    child.on('close', (code) => {
      if (this.active.get(k) !== entry) return;
      this.active.delete(k);
      this.flushWaiters(entry, []);
      this.syncRunTimeouts(workflowId, runId);
      const latestRun = this.deps.getRun(workflowId, runId);
      const latestSession = this.getSession(workflowId, runId, supervisorId);
      if (!latestRun || !latestSession || entry.stopping) return;

      const currStatus = latestSession.status;
      if (
        currStatus === 'completed' ||
        currStatus === 'escalated' ||
        currStatus === 'paused' ||
        currStatus === 'stopped'
      ) {
        const settledSession: SupervisorRuntimeState = {
          ...latestSession,
          pid: undefined,
          activeNodeId: undefined,
          updatedAt: new Date().toISOString(),
        };
        this.emitSupervisorState(latestRun, settledSession);
        return;
      }

      const nextStatus: SupervisorStatus = code === 0 ? 'stopped' : 'failed';
      const detail = entry.stderrTail.trim();
      const closedSession: SupervisorRuntimeState = {
        ...latestSession,
        status: nextStatus,
        pid: undefined,
        activeNodeId: undefined,
        summary:
          code === 0
            ? latestSession.summary || '监工已退出'
            : `监工异常退出 (code=${code ?? 1})${detail ? `：${detail.split('\n').pop()}` : ''}`,
        endedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      this.emitSupervisorState(latestRun, closedSession);
      if (code !== 0) {
        this.appendEvent(
          workflowId,
          runId,
          {
            kind: 'system',
            ok: false,
            summary: `监工进程退出 (code=${code ?? 1})`,
            ...(detail ? { detail } : {}),
          },
          supervisorId
        );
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

  private deliverTriggerToEntry(
    entry: ActiveSupervisorEntry,
    trigger: Omit<SupervisorTrigger, 'id' | 'timestamp'> & { id?: string; timestamp?: string }
  ): void {
    const item: SupervisorTrigger = {
      id: trigger.id || createId('trg'),
      timestamp: trigger.timestamp || new Date().toISOString(),
      kind: trigger.kind,
      ...(trigger.nodeId ? { nodeId: trigger.nodeId } : {}),
      ...(trigger.nodeTitle ? { nodeTitle: trigger.nodeTitle } : {}),
      summary: trigger.summary,
      ...(trigger.detail ? { detail: trigger.detail } : {}),
    };

    const alreadyQueued = entry.queue.some(
      (q) => q.kind === item.kind && q.nodeId === item.nodeId && q.summary === item.summary
    );
    if (!alreadyQueued) {
      entry.queue.push(item);
    }

    const run = this.deps.getRun(entry.workflowId, entry.runId);
    const session = this.getSession(entry.workflowId, entry.runId, entry.supervisorId);
    if (run && session) {
      this.emitSupervisorState(run, {
        ...session,
        lastTrigger: item.kind,
        updatedAt: new Date().toISOString(),
      });
    }

    if (entry.waiters.length > 0 && entry.queue.length > 0) {
      const drained = entry.queue.splice(0, entry.queue.length);
      const firstWaiter = entry.waiters.shift();
      firstWaiter?.(drained);
    }
  }

  enqueueTrigger(
    workflowId: string,
    runId: string,
    trigger: Omit<SupervisorTrigger, 'id' | 'timestamp'> & { id?: string; timestamp?: string },
    options: { supervisorId?: string; matchNodeIds?: readonly string[] } = {}
  ): boolean {
    if (options.supervisorId) {
      const entry = this.active.get(keyOf(workflowId, runId, options.supervisorId));
      if (!entry || entry.stopping) return false;
      this.deliverTriggerToEntry(entry, trigger);
      return true;
    }

    const entries = this.getActiveEntriesForRun(workflowId, runId);
    if (entries.length === 0) return false;

    const matchIds =
      options.matchNodeIds && options.matchNodeIds.length > 0
        ? options.matchNodeIds
        : trigger.nodeId
          ? [trigger.nodeId]
          : undefined;

    if (!matchIds || matchIds.length === 0) {
      for (const entry of entries) {
        this.deliverTriggerToEntry(entry, trigger);
      }
      return true;
    }

    const recipients = new Map<string, ActiveSupervisorEntry>();
    for (const nid of matchIds) {
      const owners = this.resolveOwnersForNode(workflowId, runId, nid);
      for (const owner of owners) {
        recipients.set(owner.supervisorId, owner);
      }
    }

    if (recipients.size === 0) {
      return false;
    }

    for (const entry of recipients.values()) {
      this.deliverTriggerToEntry(entry, trigger);
    }
    return true;
  }

  private resolveActiveEntry(
    workflowId: string,
    runId: string,
    supervisorId?: string
  ): ActiveSupervisorEntry | undefined {
    if (supervisorId) {
      const exact = this.active.get(keyOf(workflowId, runId, supervisorId));
      return exact && !exact.stopping ? exact : undefined;
    }
    const entries = this.getActiveEntriesForRun(workflowId, runId);
    return entries.length > 0 ? entries[entries.length - 1] : undefined;
  }

  async waitForNextTriggers(
    workflowId: string,
    runId: string,
    waitMs = 25_000,
    supervisorId?: string
  ): Promise<{ active: boolean; triggers: SupervisorTrigger[] }> {
    const entry = this.resolveActiveEntry(workflowId, runId, supervisorId);
    if (!entry || entry.stopping) {
      return { active: false, triggers: [] };
    }
    entry.lastSeenAt = Date.now();
    if (entry.queue.length > 0) {
      return { active: true, triggers: entry.queue.splice(0, entry.queue.length) };
    }
    const clampedWait = Math.max(200, Math.min(60_000, Math.floor(waitMs || 25_000)));
    const entryKey = keyOf(workflowId, runId, entry.supervisorId);
    return new Promise((resolve) => {
      let settled = false;
      const done = (triggers: SupervisorTrigger[]) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const current = this.active.get(entryKey);
        if (current && !current.stopping) {
          current.lastSeenAt = Date.now();
        }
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
    },
    supervisorIdParam?: string
  ): { state?: SupervisorRuntimeState; event?: SupervisorEvent } {
    const run = this.deps.getRun(workflowId, runId);
    if (!run) {
      throw new Error(`Run not found: ${runId}`);
    }

    const targetId =
      supervisorIdParam ||
      payload.supervisorId ||
      this.getSession(workflowId, runId)?.id ||
      DEFAULT_SUPERVISOR_ID;
    const base =
      this.getSession(workflowId, runId, targetId) ||
      createInitialSupervisorState(normalizeSupervisorConfig({ enabled: true }), undefined, {
        id: targetId,
      });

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
    const isDetachingExternal = isTerminal || nextStatus === 'escalated';

    const activeKey = keyOf(workflowId, runId, targetId);
    const activeEntry = this.active.get(activeKey);
    if (activeEntry && !activeEntry.stopping) {
      activeEntry.lastSeenAt = Date.now();
      if (activeEntry.mode === 'external' && isDetachingExternal) {
        activeEntry.stopping = true;
        this.active.delete(activeKey);
        this.flushWaiters(activeEntry, []);
        this.syncRunTimeouts(workflowId, runId);
        this.stopLeaseSweepIfIdle();
      }
    }

    const nextState: SupervisorRuntimeState = {
      ...base,
      id: targetId,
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
      pendingToolApproval:
        payload.pendingToolApproval === null
          ? undefined
          : payload.pendingToolApproval !== undefined
            ? payload.pendingToolApproval
            : base.pendingToolApproval,
      context: nextContext,
      externalUrl: nextExternalUrl,
      ...(base.mode === 'external' ? { lastHeartbeatAt: now } : {}),
      updatedAt: now,
      ...(isTerminal ? { endedAt: base.endedAt || now } : { endedAt: undefined }),
    };

    this.emitSupervisorState(run, nextState);

    let appendedEvent: SupervisorEvent | undefined;
    if (payload.event) {
      appendedEvent = this.appendEvent(
        workflowId,
        runId,
        {
          ...payload.event,
          round: payload.event.round ?? nextInterventions,
        },
        targetId
      );
    }

    return { state: nextState, event: appendedEvent };
  }

  setPendingToolApproval(
    workflowId: string,
    runId: string,
    approval: SupervisorPendingToolApproval,
    supervisorId?: string
  ): { state?: SupervisorRuntimeState; event?: SupervisorEvent } {
    const paramLines = Object.entries(approval.params || {})
      .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '')
      .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
    const detailLines = [
      `插件: ${approval.toolName} (${approval.toolId})`,
      ...(approval.cwd ? [`工作目录: ${approval.cwd}`] : []),
      ...(approval.reason ? [`说明: ${approval.reason}`] : []),
      ...(paramLines.length > 0 ? ['参数:', ...paramLines.map((l) => `  ${l}`)] : []),
    ];
    const headline = `待人工确认执行插件「${approval.toolName}」${approval.cwd ? ` (${approval.cwd})` : ''}`;
    return this.applyReport(
      workflowId,
      runId,
      {
        status: 'escalated',
        activeNodeId: null,
        summary: headline,
        escalationReason: approval.reason || headline,
        pendingToolApproval: approval,
        event: {
          kind: 'escalate',
          action: 'tool_approval',
          toolId: approval.toolId,
          toolName: approval.toolName,
          summary: headline,
          detail: detailLines.join('\n'),
          ok: false,
        },
      },
      supervisorId
    );
  }

  clearPendingToolApproval(
    workflowId: string,
    runId: string,
    supervisorId?: string
  ): SupervisorRuntimeState | undefined {
    const res = this.applyReport(
      workflowId,
      runId,
      {
        pendingToolApproval: null,
        escalationReason: null,
      },
      supervisorId
    );
    return res.state;
  }

  async sendGuidance(
    workflowId: string,
    runId: string,
    rawMessage: string,
    supervisorId?: string
  ): Promise<{ state: SupervisorRuntimeState; event: SupervisorEvent }> {
    const message = rawMessage.trim();
    if (!message) {
      throw new Error('指导内容不能为空');
    }
    const run = this.deps.getRun(workflowId, runId);
    if (!run) {
      throw new Error(`Run not found: ${runId}`);
    }

    const targetSession = this.getSession(workflowId, runId, supervisorId);
    const targetId = supervisorId || targetSession?.id;

    const trigger: SupervisorTrigger = {
      id: createId('trg'),
      kind: 'user_guidance',
      timestamp: new Date().toISOString(),
      summary: `用户指导：${message}`,
      detail: { message },
    };

    // If target supervisor is not actively running, start/resume it first (as managed supervisor)
    if (!targetId || !this.isRunning(workflowId, runId, targetId)) {
      const resumeConfig = targetSession?.config
        ? { ...targetSession.config, mode: 'managed' as const }
        : undefined;
      const state = await this.start(workflowId, runId, resumeConfig, {
        ...(targetId ? { supervisorId: targetId } : {}),
        initialTrigger: trigger,
      });
      const resolvedId = state.id || targetId || DEFAULT_SUPERVISOR_ID;
      const event = this.appendEvent(
        workflowId,
        runId,
        {
          kind: 'user',
          trigger: 'user_guidance',
          action: 'user_guidance',
          summary: message,
        },
        resolvedId
      );
      return { state, event };
    }

    const event = this.appendEvent(
      workflowId,
      runId,
      {
        kind: 'user',
        trigger: 'user_guidance',
        action: 'user_guidance',
        summary: message,
      },
      targetId
    );
    this.enqueueTrigger(workflowId, runId, trigger, { supervisorId: targetId });
    return {
      state: this.getSession(workflowId, runId, targetId)!,
      event,
    };
  }

  private async stopSingleEntry(
    workflowId: string,
    runId: string,
    supervisorId: string,
    options: { nextStatus?: SupervisorStatus; silent?: boolean } = {}
  ): Promise<void> {
    const k = keyOf(workflowId, runId, supervisorId);
    const entry = this.active.get(k);
    if (entry) {
      entry.stopping = true;
      this.active.delete(k);
      this.flushWaiters(entry, []);
      if (entry.child) {
        await killProcessGroup(entry.child);
      }
      this.stopLeaseSweepIfIdle();
    }

    const run = this.deps.getRun(workflowId, runId);
    const session = this.getSession(workflowId, runId, supervisorId);
    if (run && session && !options.silent) {
      const nextStatus =
        options.nextStatus ||
        (session.status === 'completed' || session.status === 'escalated'
          ? session.status
          : 'paused');
      const updatedSession: SupervisorRuntimeState = {
        ...session,
        status: nextStatus,
        pid: undefined,
        activeNodeId: undefined,
        endedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      this.emitSupervisorState(run, updatedSession);
      this.appendEvent(
        workflowId,
        runId,
        {
          kind: 'system',
          summary: nextStatus === 'paused' ? '监工已暂停，已交由人工接管' : '监工已停止',
        },
        supervisorId
      );
    }
  }

  async stop(
    workflowId: string,
    runId: string,
    options: {
      supervisorId?: string;
      all?: boolean;
      nextStatus?: SupervisorStatus;
      silent?: boolean;
    } = {}
  ): Promise<void> {
    if (options.supervisorId && !options.all) {
      await this.stopSingleEntry(workflowId, runId, options.supervisorId, options);
      this.syncRunTimeouts(workflowId, runId);
      return;
    }

    const activeIds = this.getActiveSupervisorIds(workflowId, runId);
    const sessions = this.listSessions(workflowId, runId);
    const targetIds = new Set<string>(activeIds);
    if (options.all) {
      for (const s of sessions) {
        if (isSupervisorStatusLive(s.status)) {
          targetIds.add(s.id || DEFAULT_SUPERVISOR_ID);
        }
      }
    } else if (targetIds.size === 0 && sessions.length > 0) {
      const primary = selectPrimarySupervisor(sessions);
      if (primary) targetIds.add(primary.id || DEFAULT_SUPERVISOR_ID);
    }

    await Promise.all(
      Array.from(targetIds).map((supId) =>
        this.stopSingleEntry(workflowId, runId, supId, options)
      )
    );
    this.syncRunTimeouts(workflowId, runId);
  }

  async stopByAnchor(
    workflowId: string,
    runId: string,
    anchorNodeId: string,
    options: { nextStatus?: SupervisorStatus; silent?: boolean } = {}
  ): Promise<void> {
    const entries = this.getActiveEntriesForRun(workflowId, runId).filter(
      (e) => e.anchorNodeId === anchorNodeId
    );
    await Promise.all(
      entries.map((e) =>
        this.stopSingleEntry(workflowId, runId, e.supervisorId, options)
      )
    );
    this.syncRunTimeouts(workflowId, runId);
  }

  async stopAll(): Promise<void> {
    if (this.leaseSweepTimer) {
      clearInterval(this.leaseSweepTimer);
      this.leaseSweepTimer = null;
    }
    const entries = Array.from(this.active.values());
    await Promise.all(
      entries.map((entry) =>
        this.stopSingleEntry(entry.workflowId, entry.runId, entry.supervisorId, {
          nextStatus: 'stopped',
          silent: true,
        })
      )
    );
  }
}
