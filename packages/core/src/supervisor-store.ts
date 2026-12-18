import fs from 'node:fs';
import path from 'node:path';
import { ensureDir } from './paths.js';
import {
  getAncestorToolIds,
  resolveDefaultAutoExecutionScope,
} from './execution-scope.js';
import { getRunDir } from './run-store.js';
import { createId } from './workflow-store.js';
import type {
  SupervisorConfig,
  SupervisorEvent,
  SupervisorRuntimeState,
  SupervisorStatus,
  WorkflowDocument,
  WorkflowRun,
} from './types.js';

export const DEFAULT_SUPERVISOR_ID = 'default';
export const DEFAULT_SUPERVISOR_MAX_INTERVENTIONS = 10;
export const DEFAULT_SUPERVISOR_MAX_NODE_RETRIES = 3;
export const DEFAULT_SUPERVISOR_IDLE_TIMEOUT_MS = 120_000;

export function isSupervisorStatusLive(status?: SupervisorStatus): boolean {
  return status === 'watching' || status === 'diagnosing' || status === 'acting';
}

export function normalizeSupervisorScopeNodeIds(raw?: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.length > 0 ? out : undefined;
}

export function normalizeSupervisorToolIds(raw?: unknown): string[] | undefined {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[,，、\s]+/)
      : [];
  if (list.length === 0) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.length > 0 ? out : undefined;
}

const NEGATED_AUTO_APPROVE_RE =
  /(?:禁止|不要|不得|不可|严禁|不允许|不能|请勿|切勿|do\s+not|don't|never|forbid|disallow)\s*(?:任何|高风险|需确认|所有)?(?:插件|工具)?\s*(?:免确认|无需确认|无需人工确认|免人工确认|自动确认|跳过确认|auto[-_\s]?approve)/i;

const GENERIC_AUTO_APPROVE_RE =
  /(?:@auto-approve(?:\s+(?:all|\*))?(?=\s|$|[，。,.；;])|auto[-_\s]?approve\s*[:=]\s*(?:true|all|\*)(?=\s|$|[，。,.；;])|(?:允许|开启|启用|默认|设为|设置为|配置为)?\s*(?:高风险(?:插件|工具)?|需确认(?:插件|工具)?|所有(?:插件|工具)?)?\s*(?:免确认自动执行|免确认执行|无需确认自动执行|无需人工确认自动执行|无需人工确认直接执行|免人工确认直接执行))/i;

const SCOPED_TOOL_LIST_RE =
  /(?:免确认自动执行|免确认执行|无需确认自动执行|无需人工确认自动执行|无需人工确认直接执行|免人工确认直接执行|@auto-approve|auto[-_\s]?approve\s*[:=])\s*(?:插件|工具)?\s*[:：]?\s*([a-z0-9][a-z0-9-_]*(?:\s*[,，、\s]\s*[a-z0-9][a-z0-9-_]*)*)/i;

function escapeRegexLiteral(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Checks whether user-authored prompt texts (explicitly configured in tmind:
 * supervisor systemPrompt, workflow note, run goal) contain an explicit directive
 * granting auto-approval (no confirmation prompt) for `toolId`.
 * Never pass untrusted node stdout/stderr logs into this helper.
 */
export function hasExplicitAutoApprovePrompt(
  toolId: string,
  texts: readonly (string | undefined | null)[]
): boolean {
  const normalizedId = String(toolId || '').trim();
  if (!normalizedId) return false;
  const lowerId = normalizedId.toLowerCase();
  const escapedId = escapeRegexLiteral(normalizedId);
  const negatedForToolRe = new RegExp(
    `(?:禁止|不要|不得|不可|严禁|不允许|不能|请勿|切勿|do\\s+not|don't|never)[^\\n。.;；]*${escapedId}`,
    'i'
  );
  const positiveForToolRe = new RegExp(
    `(?:@auto-approve\\s+[^\\n。.;；]*\\b${escapedId}\\b|auto[-_\\s]?approve\\s*[:=]\\s*[^\\n。.;；]*\\b${escapedId}\\b|(?:免确认|无需确认|无需人工确认|免人工确认)[^\\n。.;；]{0,32}\\b${escapedId}\\b|\\b${escapedId}\\b[^\\n。.;；]{0,32}(?:免确认|无需确认|无需人工确认|免人工确认))`,
    'i'
  );

  for (const raw of texts) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (NEGATED_AUTO_APPROVE_RE.test(trimmed)) continue;
      if (positiveForToolRe.test(trimmed) && !negatedForToolRe.test(trimmed)) {
        return true;
      }
      if (GENERIC_AUTO_APPROVE_RE.test(trimmed)) {
        // Check if the directive explicitly scopes to specific tool IDs
        const scopedMatch = trimmed.match(SCOPED_TOOL_LIST_RE);
        if (scopedMatch) {
          const targets = scopedMatch[1]
            .split(/[\s,，、]+/)
            .map((t) => t.trim().toLowerCase())
            .filter(Boolean);
          if (
            targets.includes('all') ||
            targets.includes('true') ||
            targets.includes('*') ||
            targets.includes(lowerId)
          ) {
            return true;
          }
          continue;
        }
        // Also guard against "<toolId> 免确认..." scoped to another tool before the phrase
        const leadingToolMatch = trimmed.match(/\b([a-z][a-z0-9]*-[a-z0-9-]+)\b/gi);
        if (leadingToolMatch && leadingToolMatch.length > 0) {
          const lowerMatches = leadingToolMatch.map((t) => t.toLowerCase());
          if (lowerMatches.includes(lowerId)) {
            return true;
          }
          continue;
        }
        return true;
      }
    }
  }
  return false;
}

export function isSupervisorToolAutoApproved(
  toolId: string,
  config?: Partial<SupervisorConfig> | null,
  options: {
    promptTexts?: readonly (string | undefined | null)[];
    globalAutoApprove?: boolean;
  } = {}
): boolean {
  const id = String(toolId || '').trim();
  if (!id) return false;
  if (config?.autoApproveTools === false) {
    return false;
  }
  if (config?.autoApproveTools === true) {
    return true;
  }
  if (Array.isArray(config?.autoApproveToolIds) && config.autoApproveToolIds.includes(id)) {
    return true;
  }
  if (options.globalAutoApprove === true) {
    return true;
  }
  const promptTexts = [
    config?.systemPrompt,
    config?.goal,
    ...(options.promptTexts || []),
  ];
  return hasExplicitAutoApprovePrompt(id, promptTexts);
}

export function normalizeSupervisorConfig(
  raw?: Partial<SupervisorConfig> | null
): SupervisorConfig {
  const mode = raw?.mode === 'external' ? 'external' : raw?.mode === 'managed' ? 'managed' : undefined;
  const goal = typeof raw?.goal === 'string' && raw.goal.trim() ? raw.goal.trim() : undefined;
  const systemPrompt =
    typeof raw?.systemPrompt === 'string' && raw.systemPrompt.trim()
      ? raw.systemPrompt.trim()
      : undefined;
  const anchorNodeId =
    typeof raw?.anchorNodeId === 'string' && raw.anchorNodeId.trim()
      ? raw.anchorNodeId.trim()
      : undefined;
  const handoffNodeId =
    typeof raw?.handoffNodeId === 'string' && raw.handoffNodeId.trim()
      ? raw.handoffNodeId.trim()
      : undefined;
  const scopeNodeIds = normalizeSupervisorScopeNodeIds(raw?.scopeNodeIds);
  const contextNodeIds = normalizeSupervisorScopeNodeIds(raw?.contextNodeIds);
  const label = typeof raw?.label === 'string' && raw.label.trim() ? raw.label.trim() : undefined;
  const clientLabel =
    typeof raw?.clientLabel === 'string' && raw.clientLabel.trim()
      ? raw.clientLabel.trim()
      : undefined;
  const externalUrl =
    typeof raw?.externalUrl === 'string' && raw.externalUrl.trim()
      ? raw.externalUrl.trim()
      : undefined;
  const leaseTtlMs =
    typeof raw?.leaseTtlMs === 'number' &&
    Number.isFinite(raw.leaseTtlMs) &&
    raw.leaseTtlMs >= 5_000
      ? Math.min(3_600_000, Math.floor(raw.leaseTtlMs))
      : undefined;
  const disablePresetSupervisors =
    typeof raw?.disablePresetSupervisors === 'boolean'
      ? raw.disablePresetSupervisors
      : undefined;
  const maxInterventions =
    typeof raw?.maxInterventions === 'number' &&
    Number.isFinite(raw.maxInterventions) &&
    raw.maxInterventions >= 1
      ? Math.min(50, Math.floor(raw.maxInterventions))
      : DEFAULT_SUPERVISOR_MAX_INTERVENTIONS;
  const maxNodeRetries =
    typeof raw?.maxNodeRetries === 'number' &&
    Number.isFinite(raw.maxNodeRetries) &&
    raw.maxNodeRetries >= 1
      ? Math.min(20, Math.floor(raw.maxNodeRetries))
      : DEFAULT_SUPERVISOR_MAX_NODE_RETRIES;
  const idleTimeoutMs =
    typeof raw?.idleTimeoutMs === 'number' &&
    Number.isFinite(raw.idleTimeoutMs) &&
    raw.idleTimeoutMs >= 0
      ? Math.floor(raw.idleTimeoutMs)
      : DEFAULT_SUPERVISOR_IDLE_TIMEOUT_MS;
  const maxDurationMs =
    typeof raw?.maxDurationMs === 'number' &&
    Number.isFinite(raw.maxDurationMs) &&
    raw.maxDurationMs > 0
      ? Math.floor(raw.maxDurationMs)
      : undefined;
  const allowShell = raw?.allowShell !== false;
  const allowToolInvocation = raw?.allowToolInvocation !== false;
  const autoApproveTools =
    typeof raw?.autoApproveTools === 'boolean' ? raw.autoApproveTools : undefined;
  const autoApproveToolIds = normalizeSupervisorToolIds(raw?.autoApproveToolIds);
  const supervisorToolId =
    typeof raw?.supervisorToolId === 'string' && raw.supervisorToolId.trim()
      ? raw.supervisorToolId.trim()
      : undefined;
  const profile =
    typeof raw?.profile === 'string' && raw.profile.trim() ? raw.profile.trim() : undefined;
  const model =
    typeof raw?.model === 'string' && raw.model.trim() ? raw.model.trim() : undefined;

  return {
    enabled: raw?.enabled !== false,
    ...(mode ? { mode } : {}),
    ...(goal ? { goal } : {}),
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(anchorNodeId ? { anchorNodeId } : {}),
    ...(handoffNodeId ? { handoffNodeId } : {}),
    ...(scopeNodeIds ? { scopeNodeIds } : {}),
    ...(contextNodeIds ? { contextNodeIds } : {}),
    ...(label ? { label } : {}),
    ...(clientLabel ? { clientLabel } : {}),
    ...(externalUrl ? { externalUrl } : {}),
    ...(leaseTtlMs ? { leaseTtlMs } : {}),
    ...(disablePresetSupervisors !== undefined ? { disablePresetSupervisors } : {}),
    maxInterventions,
    maxNodeRetries,
    idleTimeoutMs,
    ...(maxDurationMs ? { maxDurationMs } : {}),
    allowShell,
    allowToolInvocation,
    ...(autoApproveTools !== undefined ? { autoApproveTools } : {}),
    ...(autoApproveToolIds ? { autoApproveToolIds } : {}),
    ...(supervisorToolId ? { supervisorToolId } : {}),
    ...(profile ? { profile } : {}),
    ...(model ? { model } : {}),
  };
}

export function createInitialSupervisorState(
  config: SupervisorConfig,
  previous?: SupervisorRuntimeState,
  options: {
    id?: string;
    anchorNodeId?: string;
    handoffNodeId?: string;
    scopeNodeIds?: string[];
    contextNodeIds?: string[];
    label?: string;
  } = {}
): SupervisorRuntimeState {
  const now = new Date().toISOString();
  const maxInterventions = config.maxInterventions ?? DEFAULT_SUPERVISOR_MAX_INTERVENTIONS;
  const prevContext =
    previous?.context && Object.keys(previous.context).length > 0
      ? { ...previous.context }
      : undefined;
  const id = options.id || previous?.id || createId('sup');
  const anchorNodeId =
    (typeof options.anchorNodeId === 'string' && options.anchorNodeId.trim()
      ? options.anchorNodeId.trim()
      : undefined) ??
    (typeof config.anchorNodeId === 'string' && config.anchorNodeId.trim()
      ? config.anchorNodeId.trim()
      : undefined) ??
    (typeof previous?.anchorNodeId === 'string' && previous.anchorNodeId.trim()
      ? previous.anchorNodeId.trim()
      : undefined);
  const handoffNodeId =
    (typeof options.handoffNodeId === 'string' && options.handoffNodeId.trim()
      ? options.handoffNodeId.trim()
      : undefined) ??
    (typeof config.handoffNodeId === 'string' && config.handoffNodeId.trim()
      ? config.handoffNodeId.trim()
      : undefined) ??
    (typeof previous?.handoffNodeId === 'string' && previous.handoffNodeId.trim()
      ? previous.handoffNodeId.trim()
      : undefined);
  const scopeNodeIds =
    normalizeSupervisorScopeNodeIds(options.scopeNodeIds) ??
    normalizeSupervisorScopeNodeIds(config.scopeNodeIds) ??
    normalizeSupervisorScopeNodeIds(previous?.scopeNodeIds);
  const contextNodeIds =
    normalizeSupervisorScopeNodeIds(options.contextNodeIds) ??
    normalizeSupervisorScopeNodeIds(config.contextNodeIds) ??
    normalizeSupervisorScopeNodeIds(previous?.contextNodeIds);
  const label =
    (typeof options.label === 'string' && options.label.trim() ? options.label.trim() : undefined) ??
    (typeof config.label === 'string' && config.label.trim() ? config.label.trim() : undefined) ??
    (typeof previous?.label === 'string' && previous.label.trim() ? previous.label.trim() : undefined);
  const mode = config.mode ?? previous?.mode ?? 'managed';
  const clientLabel =
    (typeof config.clientLabel === 'string' && config.clientLabel.trim()
      ? config.clientLabel.trim()
      : undefined) ??
    (typeof previous?.clientLabel === 'string' && previous.clientLabel.trim()
      ? previous.clientLabel.trim()
      : undefined);
  const externalUrl =
    (typeof config.externalUrl === 'string' && config.externalUrl.trim()
      ? config.externalUrl.trim()
      : undefined) ??
    (typeof previous?.externalUrl === 'string' && previous.externalUrl.trim()
      ? previous.externalUrl.trim()
      : undefined);

  return {
    id,
    mode,
    ...(clientLabel ? { clientLabel } : {}),
    ...(anchorNodeId ? { anchorNodeId } : {}),
    ...(handoffNodeId ? { handoffNodeId } : {}),
    ...(label ? { label } : {}),
    ...(scopeNodeIds ? { scopeNodeIds } : {}),
    ...(contextNodeIds ? { contextNodeIds } : {}),
    status: 'watching',
    config,
    interventions: previous?.interventions ?? 0,
    maxInterventions,
    nodeRetries: previous?.nodeRetries ? { ...previous.nodeRetries } : {},
    ...(prevContext ? { context: prevContext } : {}),
    ...(externalUrl ? { externalUrl } : {}),
    ...(mode === 'external' ? { lastHeartbeatAt: now } : {}),
    startedAt: previous?.startedAt || now,
    updatedAt: now,
  };
}

export function resolveNodeAnchoredSupervisorScope(
  doc: WorkflowDocument,
  anchorNodeId: string,
  options: { includedNodeIds?: readonly string[]; activeNodeIds?: ReadonlySet<string> } = {}
): {
  anchorNodeId: string;
  scopeNodeIds: string[];
  contextNodeIds: string[];
} {
  const byId = new Map(doc.nodes.map((n) => [n.id, n]));
  const anchor = byId.get(anchorNodeId);
  if (!anchor) {
    return { anchorNodeId, scopeNodeIds: [], contextNodeIds: [] };
  }

  const childrenByParent = new Map<string | null, string[]>();
  for (const n of doc.nodes) {
    const list = childrenByParent.get(n.parentId) || [];
    list.push(n.id);
    childrenByParent.set(n.parentId, list);
  }

  const includedSet =
    options.includedNodeIds && options.includedNodeIds.length > 0
      ? new Set(options.includedNodeIds)
      : undefined;

  let scopeNodeIds: string[];
  if (includedSet) {
    // Collect tool nodes in anchor's subtree that belong to includedSet (in tree order)
    const result: string[] = [];
    const visited = new Set<string>();
    const walk = (nid: string) => {
      if (visited.has(nid)) return;
      visited.add(nid);
      const node = byId.get(nid);
      if (!node) return;
      if (node.kind === 'tool' && includedSet.has(node.id)) {
        result.push(node.id);
      }
      for (const childId of childrenByParent.get(nid) || []) {
        walk(childId);
      }
    };
    walk(anchor.id);
    scopeNodeIds = result;
  } else {
    // Default subtree: anchor (even if manualOnly) + non-manualOnly descendants,
    // plus any manualOnly descendants that are already active/executed in this run
    const baseAuto = new Set(resolveDefaultAutoExecutionScope(doc, anchor.id));
    if (options.activeNodeIds && options.activeNodeIds.size > 0) {
      const visited = new Set<string>();
      const walkAll = (nid: string) => {
        if (visited.has(nid)) return;
        visited.add(nid);
        const node = byId.get(nid);
        if (!node) return;
        if (node.kind === 'tool' && options.activeNodeIds!.has(node.id)) {
          baseAuto.add(node.id);
        }
        for (const childId of childrenByParent.get(nid) || []) {
          walkAll(childId);
        }
      };
      walkAll(anchor.id);
    }
    const ordered: string[] = [];
    const visited = new Set<string>();
    const walkOrder = (nid: string) => {
      if (visited.has(nid)) return;
      visited.add(nid);
      const node = byId.get(nid);
      if (!node) return;
      if (node.kind === 'tool' && baseAuto.has(node.id)) {
        ordered.push(node.id);
      }
      for (const childId of childrenByParent.get(nid) || []) {
        walkOrder(childId);
      }
    };
    walkOrder(anchor.id);
    scopeNodeIds = ordered;
  }

  const scopeSet = new Set(scopeNodeIds);
  const contextNodeIds = getAncestorToolIds(doc, anchor.id).filter((id) => !scopeSet.has(id));

  return {
    anchorNodeId: anchor.id,
    scopeNodeIds,
    contextNodeIds,
  };
}

export function getAncestorDistanceMap(
  doc: WorkflowDocument,
  nodeId: string
): Map<string, number> {
  const byId = new Map(doc.nodes.map((n) => [n.id, n]));
  const distances = new Map<string, number>();
  let cursor = byId.get(nodeId);
  let dist = 0;
  while (cursor && !distances.has(cursor.id)) {
    distances.set(cursor.id, dist);
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
    dist += 1;
  }
  return distances;
}

export function getRunSupervisors(
  run?: Pick<WorkflowRun, 'supervisor' | 'supervisors'> | null
): SupervisorRuntimeState[] {
  if (!run) return [];
  if (Array.isArray(run.supervisors) && run.supervisors.length > 0) {
    return run.supervisors.map((item) => ({
      ...item,
      id: item.id || DEFAULT_SUPERVISOR_ID,
    }));
  }
  if (run.supervisor) {
    return [
      {
        ...run.supervisor,
        id: run.supervisor.id || DEFAULT_SUPERVISOR_ID,
      },
    ];
  }
  return [];
}

export function selectPrimarySupervisor(
  sessions: readonly SupervisorRuntimeState[]
): SupervisorRuntimeState | undefined {
  if (!sessions || sessions.length === 0) return undefined;
  // Prefer most recently updated live session
  const live = sessions.filter((s) => isSupervisorStatusLive(s.status));
  if (live.length > 0) {
    return live.reduce((best, curr) =>
      (curr.updatedAt || '').localeCompare(best.updatedAt || '') >= 0 ? curr : best
    );
  }
  // Then escalated sessions needing attention
  const escalated = sessions.filter((s) => s.status === 'escalated');
  if (escalated.length > 0) {
    return escalated.reduce((best, curr) =>
      (curr.updatedAt || '').localeCompare(best.updatedAt || '') >= 0 ? curr : best
    );
  }
  // Otherwise latest session
  return sessions[sessions.length - 1];
}

function isSafeSupervisorId(id?: string): boolean {
  return Boolean(id) && !id!.includes('/') && !id!.includes('\\') && id !== '.' && id !== '..';
}

export function getSupervisorEventsFile(
  workflowId: string,
  runId?: string,
  supervisorId?: string
): string {
  const runDir = getRunDir(workflowId, runId);
  if (supervisorId && supervisorId !== DEFAULT_SUPERVISOR_ID && isSafeSupervisorId(supervisorId)) {
    return path.join(runDir, 'supervisors', `${supervisorId}.jsonl`);
  }
  return path.join(runDir, 'supervisor.jsonl');
}

export class SupervisorEventStore {
  append(
    workflowId: string,
    runId: string,
    event: SupervisorEvent,
    supervisorId?: string
  ): SupervisorEvent {
    const filePath = getSupervisorEventsFile(workflowId, runId, supervisorId);
    ensureDir(path.dirname(filePath));
    fs.appendFileSync(filePath, `${JSON.stringify(event)}\n`, 'utf-8');
    return event;
  }

  list(
    workflowId: string,
    runId: string,
    limit = 500,
    supervisorId?: string
  ): SupervisorEvent[] {
    const filePath = getSupervisorEventsFile(workflowId, runId, supervisorId);
    if (!fs.existsSync(filePath)) {
      return [];
    }
    try {
      const lines = fs
        .readFileSync(filePath, 'utf-8')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      const events: SupervisorEvent[] = [];
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line) as SupervisorEvent;
          if (parsed && typeof parsed.id === 'string' && typeof parsed.summary === 'string') {
            events.push(parsed);
          }
        } catch {
          // skip corrupted line
        }
      }
      return limit > 0 && events.length > limit ? events.slice(-limit) : events;
    } catch {
      return [];
    }
  }
}
