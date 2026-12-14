import type { GlobalRunItem, RunStatus, ToolRunSummary, WorkflowRunSummary } from './types';
import { STANDALONE_GROUP_NAME, STANDALONE_WORKFLOW_ID } from './standalone-tool';

export const RUNS_SIDEBAR_OPEN_STORAGE_KEY = 'tmind:runs-sidebar:open';
export const RUNS_SIDEBAR_PINNED_STORAGE_KEY = 'tmind:runs-sidebar:pinned';
export const BLUEPRINT_GLOBAL_RUN_ID = '__blueprint__';

export interface GlobalRunsSummary {
  activeCount: number;
  runningCount: number;
  waitingCount: number;
  readyCount: number;
  unarchivedCount: number;
  archivedCount: number;
  finishedCount: number;
  totalCount: number;
}

export interface WorkflowRunGroup {
  workflowId: string;
  workflowName: string;
  runs: GlobalRunItem[];
  runningCount: number;
  waitingCount: number;
  readyCount: number;
  latestTimestamp: string;
}

export function isActiveRunStatus(status: RunStatus): boolean {
  return status === 'running' || status === 'waiting' || status === 'ready';
}

export function isArchivedRun(item: Pick<GlobalRunItem, 'archivedAt'>): boolean {
  return Boolean(item.archivedAt);
}

export function shouldShowRunStatusLabel(status: RunStatus): boolean {
  return (
    status === 'running' ||
    status === 'waiting' ||
    status === 'ready' ||
    status === 'failed'
  );
}

export function getWorkflowMonogram(name: string): string {
  const cleaned = name.trim();
  if (!cleaned) return 'T';
  const firstChar = Array.from(cleaned)[0] || 'T';
  if (/[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/.test(firstChar)) {
    return firstChar;
  }
  const words = cleaned
    .split(/[\s/_-]+/)
    .map((w) => w.replace(/^[^A-Za-z0-9]+/, ''))
    .filter(Boolean);
  if (words.length >= 2) {
    return `${words[0][0]}${words[1][0]}`.toUpperCase();
  }
  const alnum = cleaned.replace(/[^A-Za-z0-9]/g, '');
  if (alnum.length >= 2) {
    return alnum.slice(0, 2).toUpperCase();
  }
  return firstChar.toUpperCase();
}

export function filterGlobalRuns(items: GlobalRunItem[], query: string): GlobalRunItem[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return items;
  return items.filter((item) => {
    if (item.name.toLowerCase().includes(normalized)) return true;
    if (item.workflowName.toLowerCase().includes(normalized)) return true;
    if (item.toolName && item.toolName.toLowerCase().includes(normalized)) return true;
    return false;
  });
}

function getActiveStatusRank(status: RunStatus): number {
  if (status === 'running') return 0;
  if (status === 'waiting') return 1;
  if (status === 'ready') return 2;
  return 3;
}

export function summarizeGlobalRuns(items: GlobalRunItem[]): GlobalRunsSummary {
  let runningCount = 0;
  let waitingCount = 0;
  let readyCount = 0;
  let unarchivedCount = 0;
  let archivedCount = 0;

  for (const item of items) {
    if (isArchivedRun(item)) {
      if (!item.isBlueprint) {
        archivedCount += 1;
      }
      continue;
    }

    unarchivedCount += 1;
    if (item.status === 'running') {
      runningCount += 1;
    } else if (item.status === 'waiting') {
      waitingCount += 1;
    } else if (item.status === 'ready') {
      readyCount += 1;
    }
  }

  return {
    activeCount: runningCount + waitingCount + readyCount,
    runningCount,
    waitingCount,
    readyCount,
    unarchivedCount,
    archivedCount,
    finishedCount: archivedCount,
    totalCount: items.length,
  };
}

export function groupActiveRunsByWorkflow(items: GlobalRunItem[]): WorkflowRunGroup[] {
  const byWorkflow = new Map<string, WorkflowRunGroup>();

  for (const item of items) {
    if (isArchivedRun(item)) continue;
    let group = byWorkflow.get(item.workflowId);
    if (!group) {
      group = {
        workflowId: item.workflowId,
        workflowName: item.workflowName,
        runs: [],
        runningCount: 0,
        waitingCount: 0,
        readyCount: 0,
        latestTimestamp: item.updatedAt || item.createdAt,
      };
      byWorkflow.set(item.workflowId, group);
    }

    group.runs.push(item);
    if (item.status === 'running') group.runningCount += 1;
    else if (item.status === 'waiting') group.waitingCount += 1;
    else if (item.status === 'ready') group.readyCount += 1;

    const ts = item.updatedAt || item.createdAt;
    if (ts.localeCompare(group.latestTimestamp) > 0) {
      group.latestTimestamp = ts;
    }
  }

  const groups = Array.from(byWorkflow.values());

  for (const group of groups) {
    group.runs.sort((a, b) => {
      const rankDiff = getActiveStatusRank(a.status) - getActiveStatusRank(b.status);
      if (rankDiff !== 0) return rankDiff;
      const byUpdated = (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt);
      if (byUpdated !== 0) return byUpdated;
      return b.createdAt.localeCompare(a.createdAt);
    });
  }

  groups.sort((a, b) => {
    const rankA = a.runs.length > 0 ? getActiveStatusRank(a.runs[0].status) : 3;
    const rankB = b.runs.length > 0 ? getActiveStatusRank(b.runs[0].status) : 3;
    if (rankA !== rankB) return rankA - rankB;
    return b.latestTimestamp.localeCompare(a.latestTimestamp);
  });

  return groups;
}

export function getArchivedRuns(items: GlobalRunItem[]): GlobalRunItem[] {
  return items
    .filter((item) => isArchivedRun(item) && !item.isBlueprint)
    .sort((a, b) => {
      const tsA = a.archivedAt || a.endedAt || a.updatedAt || a.createdAt;
      const tsB = b.archivedAt || b.endedAt || b.updatedAt || b.createdAt;
      return tsB.localeCompare(tsA);
    });
}

export const getFinishedRuns = getArchivedRuns;

export function upsertGlobalRun(
  items: GlobalRunItem[],
  workflowId: string,
  workflowName: string,
  run: WorkflowRunSummary
): GlobalRunItem[] {
  const nextItem: GlobalRunItem = {
    id: run.id,
    workflowId,
    workflowName,
    name: run.name,
    status: run.status,
    ...(run.cleanableCount ? { cleanableCount: run.cleanableCount } : {}),
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    startedAt: run.startedAt,
    ...(run.endedAt ? { endedAt: run.endedAt } : {}),
    ...(run.archivedAt ? { archivedAt: run.archivedAt } : {}),
  };
  const filtered = items.filter(
    (item) => !(item.workflowId === workflowId && item.id === run.id && !item.isBlueprint)
  );
  return [nextItem, ...filtered].sort((a, b) => {
    const byUpdated = b.updatedAt.localeCompare(a.updatedAt);
    return byUpdated !== 0 ? byUpdated : b.createdAt.localeCompare(a.createdAt);
  });
}

export function removeGlobalRun(
  items: GlobalRunItem[],
  workflowId: string,
  runId: string
): GlobalRunItem[] {
  return items.filter(
    (item) => !(item.workflowId === workflowId && item.id === runId && !item.isBlueprint)
  );
}

export function upsertStandaloneToolRun(
  items: GlobalRunItem[],
  toolRun: ToolRunSummary
): GlobalRunItem[] {
  const nextItem: GlobalRunItem = {
    id: toolRun.id,
    workflowId: STANDALONE_WORKFLOW_ID,
    workflowName: STANDALONE_GROUP_NAME,
    name: toolRun.name,
    status: toolRun.status,
    isStandaloneTool: true,
    toolId: toolRun.toolId,
    toolName: toolRun.toolName,
    ...(toolRun.toolIcon ? { toolIcon: toolRun.toolIcon } : {}),
    ...(toolRun.cleanableCount ? { cleanableCount: toolRun.cleanableCount } : {}),
    createdAt: toolRun.createdAt,
    updatedAt: toolRun.updatedAt,
    startedAt: toolRun.startedAt,
    ...(toolRun.endedAt ? { endedAt: toolRun.endedAt } : {}),
    ...(toolRun.archivedAt ? { archivedAt: toolRun.archivedAt } : {}),
  };
  const filtered = items.filter(
    (item) => !(item.isStandaloneTool && item.id === toolRun.id)
  );
  return [nextItem, ...filtered].sort((a, b) => {
    const byUpdated = b.updatedAt.localeCompare(a.updatedAt);
    return byUpdated !== 0 ? byUpdated : b.createdAt.localeCompare(a.createdAt);
  });
}

export function removeStandaloneToolRun(
  items: GlobalRunItem[],
  runId: string
): GlobalRunItem[] {
  return items.filter((item) => !(item.isStandaloneTool && item.id === runId));
}

export function removeWorkflowGlobalRuns(
  items: GlobalRunItem[],
  workflowId: string
): GlobalRunItem[] {
  return items.filter((item) => item.workflowId !== workflowId);
}

export function renameWorkflowInGlobalRuns(
  items: GlobalRunItem[],
  workflowId: string,
  workflowName: string
): GlobalRunItem[] {
  let changed = false;
  const next = items.map((item) => {
    if (item.workflowId === workflowId && item.workflowName !== workflowName) {
      changed = true;
      return { ...item, workflowName };
    }
    return item;
  });
  return changed ? next : items;
}

export function getRunStatusLabel(status: RunStatus): string {
  switch (status) {
    case 'running':
      return '运行中';
    case 'waiting':
      return '待继续';
    case 'ready':
      return '就绪';
    case 'success':
      return '已完成';
    case 'failed':
      return '失败';
    case 'stopped':
      return '已停止';
    default:
      return '';
  }
}

export function getGlobalRunsTriggerLabel(summary: GlobalRunsSummary): string {
  if (summary.runningCount > 0) return `${summary.activeCount} 执行中`;
  if (summary.waitingCount > 0) return `${summary.waitingCount} 待继续`;
  if (summary.readyCount > 0) return `${summary.readyCount} 就绪`;
  return '';
}

export function getGlobalRunsTooltip(summary: GlobalRunsSummary, shortcutLabel: string): string {
  const parts: string[] = [];
  if (summary.runningCount > 0) parts.push(`${summary.runningCount} 运行中`);
  if (summary.waitingCount > 0) parts.push(`${summary.waitingCount} 待继续`);
  if (summary.readyCount > 0) parts.push(`${summary.readyCount} 就绪`);
  const detail = parts.length > 0 ? parts.join(' · ') : '执行列表';
  return `${detail} (${shortcutLabel})`;
}

export function formatRelativeTime(iso?: string, nowMs: number = Date.now()): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay} 天`;
  const diffMonth = Math.floor(diffDay / 30);
  return `${diffMonth} 个月`;
}

export function readSidebarOpenPreference(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return true;
    const saved = window.localStorage.getItem(RUNS_SIDEBAR_OPEN_STORAGE_KEY);
    if (saved === '0') return false;
    if (saved === '1') return true;
    return window.localStorage.getItem(RUNS_SIDEBAR_PINNED_STORAGE_KEY) !== '0';
  } catch {
    return true;
  }
}

export function writeSidebarOpenPreference(open: boolean): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(RUNS_SIDEBAR_OPEN_STORAGE_KEY, open ? '1' : '0');
  } catch {
    // ignore storage errors
  }
}

export function readSidebarPinnedPreference(): boolean {
  return readSidebarOpenPreference();
}

export function writeSidebarPinnedPreference(pinned: boolean): void {
  writeSidebarOpenPreference(pinned);
}
