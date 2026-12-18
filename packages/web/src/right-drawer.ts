import type {
  NodeRunStatus,
  NodeRuntimeState,
  SupervisorEvent,
  SupervisorRuntimeState,
  WorkflowDocument,
  WorkflowNode,
} from './types';

export type RightDrawerTab = 'node' | 'supervisor';

export type DrawerStatusDot = 'running' | 'waiting' | 'ready' | 'success' | 'failed' | 'stopped';

export interface ResolveNodeLogTabTargetInput {
  workflow: WorkflowDocument | null;
  hasActiveToolRun: boolean;
  selectedNode: WorkflowNode | null;
  states: Record<string, NodeRuntimeState>;
  activeSupervisorSession: SupervisorRuntimeState | null;
  activeSupervisorEvents: SupervisorEvent[];
}

/**
 * Resolves which node ID should be selected when switching to the "节点日志" tab.
 * Returns `null` when the existing selection (or standalone tool run) should be kept as-is.
 */
export function resolveNodeLogTabTarget(input: ResolveNodeLogTabTargetInput): string | null {
  const {
    workflow,
    hasActiveToolRun,
    selectedNode,
    states,
    activeSupervisorSession,
    activeSupervisorEvents,
  } = input;

  if (hasActiveToolRun) return null;
  if (selectedNode && selectedNode.kind === 'tool') return null;
  if (!workflow || workflow.nodes.length === 0) return null;

  const toolNodes = workflow.nodes.filter((n) => n.kind === 'tool');
  const toolNodeIds = new Set(toolNodes.map((n) => n.id));

  if (toolNodes.length === 0) {
    if (selectedNode) return null;
    const rootNode = workflow.nodes.find((n) => n.kind === 'root') || workflow.nodes[0];
    return rootNode ? rootNode.id : null;
  }

  // 1. Currently active node in supervisor state
  if (
    activeSupervisorSession?.activeNodeId &&
    toolNodeIds.has(activeSupervisorSession.activeNodeId)
  ) {
    return activeSupervisorSession.activeNodeId;
  }

  // 2. Most recent node referenced in supervisor timeline events
  for (let i = activeSupervisorEvents.length - 1; i >= 0; i -= 1) {
    const nodeId = activeSupervisorEvents[i]?.nodeId;
    if (nodeId && toolNodeIds.has(nodeId)) {
      return nodeId;
    }
  }

  // 3. Supervisor anchor node
  if (
    activeSupervisorSession?.anchorNodeId &&
    toolNodeIds.has(activeSupervisorSession.anchorNodeId)
  ) {
    return activeSupervisorSession.anchorNodeId;
  }

  // 4. Highest-priority runtime status on the canvas
  const priorityStatuses: NodeRunStatus[] = ['running', 'waiting', 'failed', 'ready'];
  for (const status of priorityStatuses) {
    const match = toolNodes.find((n) => states[n.id]?.status === status);
    if (match) return match.id;
  }

  // 5. Most recently executed tool node
  let latestNodeId: string | null = null;
  let latestTs = -1;
  for (const node of toolNodes) {
    const rt = states[node.id];
    const iso = rt?.endedAt || rt?.startedAt;
    if (!iso) continue;
    const ts = Date.parse(iso);
    if (Number.isFinite(ts) && ts > latestTs) {
      latestTs = ts;
      latestNodeId = node.id;
    }
  }
  if (latestNodeId) return latestNodeId;

  // 6. First tool node
  return toolNodes[0].id;
}

export function isSupervisorBudgetExhausted(state: SupervisorRuntimeState | null): boolean {
  if (!state) return false;
  const maxInterventions = state.maxInterventions ?? state.config.maxInterventions ?? 10;
  if (state.interventions >= maxInterventions) return true;
  const maxNodeRetries = state.config.maxNodeRetries ?? 3;
  const retries = state.nodeRetries || {};
  return Object.values(retries).some((count) => count >= maxNodeRetries);
}

export function getSupervisorTabDot(
  sessions: SupervisorRuntimeState[],
  activeSupervisorIds: string[]
): DrawerStatusDot | null {
  if (sessions.length === 0) return null;

  const activeSet = new Set(activeSupervisorIds);
  const needsAttention = sessions.some(
    (s) => Boolean(s.pendingToolApproval) || s.status === 'escalated' || s.status === 'failed'
  );
  if (needsAttention) return 'failed';

  const hasLive = sessions.some((s) => activeSet.has(s.id || 'default'));
  if (hasLive) return 'running';

  const hasPaused = sessions.some((s) => s.status === 'paused');
  if (hasPaused) return 'waiting';

  const hasCompleted = sessions.some((s) => s.status === 'completed');
  if (hasCompleted) return 'success';

  return null;
}

export function getNodeTabDot(status?: NodeRunStatus | null): DrawerStatusDot | null {
  if (!status || status === 'idle') return null;
  return status;
}

export function formatNodeStatusLabel(
  status?: NodeRunStatus,
  waitingReason?: NodeRuntimeState['waitingReason']
): string {
  switch (status) {
    case 'running':
      return '执行中';
    case 'ready':
      return '运行中';
    case 'waiting':
      if (waitingReason === 'issues') return '发现异常';
      if (waitingReason === 'pause') return '已暂停';
      if (waitingReason === 'supervisor') return '待监工执行';
      return '等待继续';
    case 'success':
      return '已完成';
    case 'failed':
      return '执行失败';
    case 'stopped':
      return '已停止';
    default:
      return '未执行';
  }
}

export function formatDurationText(
  startedAt?: string,
  endedAt?: string,
  nowMs = Date.now()
): string {
  if (!startedAt) return '';
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return '';
  const endMs = endedAt ? Date.parse(endedAt) : nowMs;
  if (!Number.isFinite(endMs)) return '';
  const totalSec = Math.max(0, Math.floor((endMs - startMs) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${hours}h${String(mins).padStart(2, '0')}m`;
  }
  return `${mins}m${String(secs).padStart(2, '0')}s`;
}
