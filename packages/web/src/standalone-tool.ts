import type { ToolFollowUpConfig, ToolManifest, ToolRun, WorkflowNode } from './types';

export const STANDALONE_WORKFLOW_ID = '__tool_runs__';
export const STANDALONE_NODE_ID = 'tool';
export const STANDALONE_GROUP_NAME = '独立工具';
export const STANDALONE_CWD_STORAGE_KEY = 'tmind:standalone-tool:cwd';

/**
 * Determine whether standalone execution should render a generic working directory field.
 * Purely manifest-driven to keep zero coupling with any specific CLI plugin.
 */
export function shouldShowStandaloneCwd(manifest: ToolManifest): boolean {
  const parents = manifest.applicableParents || [];
  if (parents.includes('capability:cwd')) {
    return true;
  }
  const hasPrimaryDirectoryParam = (manifest.params || []).some(
    (field) => field.type === 'directory' && !field.advanced
  );
  return !hasPrimaryDirectoryParam;
}

/**
 * Determine whether launching a tool standalone should open the parameter modal first.
 */
export function shouldPromptBeforeStandaloneRun(manifest: ToolManifest): boolean {
  return (manifest.params || []).length > 0 || shouldShowStandaloneCwd(manifest);
}

export function readStandaloneCwdPreference(fallback = ''): string {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return fallback;
    }
    const saved = window.localStorage.getItem(STANDALONE_CWD_STORAGE_KEY)?.trim();
    return saved || fallback;
  } catch {
    return fallback;
  }
}

export function writeStandaloneCwdPreference(cwd: string): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return;
    }
    const trimmed = cwd.trim();
    if (trimmed) {
      window.localStorage.setItem(STANDALONE_CWD_STORAGE_KEY, trimmed);
    }
  } catch {
    // ignore storage errors
  }
}

export function buildStandaloneDrawerNode(run: ToolRun): WorkflowNode {
  return {
    id: STANDALONE_NODE_ID,
    parentId: 'root',
    kind: 'tool',
    toolId: run.toolId,
    title: run.name,
    params: run.params,
    resolvedContext: run.state.resolvedContext,
    createdAt: run.createdAt,
  };
}

export function resolveStandaloneFollowUp(
  run: ToolRun,
  manifest?: ToolManifest
): { config?: ToolFollowUpConfig; canFollowUp: boolean } {
  if (!manifest?.followUp?.command) {
    return { canFollowUp: false };
  }
  const context: Record<string, string> = {
    ...(run.baseContext || {}),
    ...(run.cwd ? { cwd: run.cwd } : {}),
    ...(run.state.resolvedContext || {}),
  };
  const required = manifest.followUp.requiresContext || [];
  const hasAllRequired = required.every((key) => Boolean(context[key]));
  return {
    config: manifest.followUp,
    canFollowUp: hasAllRequired,
  };
}
