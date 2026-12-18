import type { GlobalRunItem } from './types';

export interface WorkflowRunReferenceInput {
  workflowId?: string | null;
  workflowName?: string | null;
  runId?: string | null;
  runName?: string | null;
  isStandaloneTool?: boolean;
  toolId?: string | null;
  toolName?: string | null;
}

function formatNamedId(name: string | null | undefined, id: string | null | undefined): string {
  const cleanName = typeof name === 'string' ? name.trim() : '';
  const cleanId = typeof id === 'string' ? id.trim() : '';
  if (cleanName && cleanId) {
    return `${cleanName} (${cleanId})`;
  }
  return cleanId || cleanName;
}

/**
 * Formats a concise, agent-friendly reference block for the active workflow / run
 * (or standalone tool run) so it can be pasted directly when asking an agent to
 * inspect run status or logs.
 */
export function formatWorkflowRunReference(input: WorkflowRunReferenceInput): string {
  const lines: string[] = [];

  if (input.isStandaloneTool) {
    const toolRef = formatNamedId(input.toolName, input.toolId);
    if (toolRef) {
      lines.push(`tool: ${toolRef}`);
    }
    const runRef = formatNamedId(input.runName, input.runId);
    if (runRef) {
      lines.push(`run: ${runRef}`);
    }
    return lines.join('\n');
  }

  const workflowRef = formatNamedId(input.workflowName, input.workflowId);
  if (workflowRef) {
    lines.push(`workflow: ${workflowRef}`);
  }

  const cleanRunId = typeof input.runId === 'string' ? input.runId.trim() : '';
  if (cleanRunId) {
    const runRef = formatNamedId(input.runName, cleanRunId);
    if (runRef) {
      lines.push(`run: ${runRef}`);
    }
  }

  return lines.join('\n');
}

export function formatGlobalRunItemReference(
  item: Pick<
    GlobalRunItem,
    'id' | 'workflowId' | 'workflowName' | 'name' | 'isBlueprint' | 'isStandaloneTool' | 'toolId' | 'toolName'
  >
): string {
  if (item.isStandaloneTool) {
    return formatWorkflowRunReference({
      isStandaloneTool: true,
      toolId: item.toolId,
      toolName: item.toolName || item.workflowName,
      runId: item.id,
      runName: item.name,
    });
  }

  if (item.isBlueprint) {
    return formatWorkflowRunReference({
      workflowId: item.workflowId,
      workflowName: item.workflowName,
    });
  }

  return formatWorkflowRunReference({
    workflowId: item.workflowId,
    workflowName: item.workflowName,
    runId: item.id,
    runName: item.name,
  });
}
