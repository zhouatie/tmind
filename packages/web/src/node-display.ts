import type { NodeRuntimeState, ToolManifest, ToolParamField, WorkflowNode } from './types';

export interface NodeDisplayParts {
  /** Primary node label: always preserves tool identity for tool nodes */
  primary: string;
  /** Optional parameter / runtime summary when distinct from primary */
  detail?: string;
  /** Combined plain-text label for tooltips, consumer lists, and titles */
  fullText: string;
}

const INPUT_TOKEN_RE = /\{\{\s*inputs\.([^}]+?)\s*\}\}/g;
const CONTEXT_TOKEN_RE = /\{\{\s*context\.([^}]+?)\s*\}\}/g;
const PREFIX_SEPARATOR_RE = /^[\s:：·\-—/|]+/;

function formatTemplateInputs(
  raw: string,
  workflowInputs?: ToolParamField[]
): string {
  if (!raw.includes('{{')) return raw;
  const labelByKey = new Map<string, string>();
  for (const field of workflowInputs || []) {
    if (field.key) {
      labelByKey.set(field.key, (field.label || field.key).trim());
    }
  }
  return raw
    .replace(INPUT_TOKEN_RE, (_match, rawKey: string) => {
      const key = rawKey.trim();
      return labelByKey.get(key) || key;
    })
    .replace(CONTEXT_TOKEN_RE, (_match, rawKey: string) => {
      const key = rawKey.trim();
      return key === 'cwd' ? '上游目录' : key;
    });
}

function normalizeDetailAgainstPrimary(primary: string, rawDetail: string): string | undefined {
  const cleaned = rawDetail.replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;

  const lowerPrimary = primary.toLowerCase();
  const lowerCleaned = cleaned.toLowerCase();
  if (lowerCleaned === lowerPrimary) {
    return undefined;
  }

  // Avoid duplicating the tool name if a plugin's titleTemplate already prefixed it
  if (lowerCleaned.startsWith(lowerPrimary)) {
    const remainder = cleaned.slice(primary.length);
    if (PREFIX_SEPARATOR_RE.test(remainder)) {
      const stripped = remainder.replace(PREFIX_SEPARATOR_RE, '').trim();
      if (!stripped || stripped.toLowerCase() === lowerPrimary) {
        return undefined;
      }
      return stripped;
    }
  }

  return cleaned;
}

export function resolveNodeDisplay(
  node: Pick<WorkflowNode, 'id' | 'kind' | 'toolId' | 'title' | 'resolvedTitle'>,
  tool?: Pick<ToolManifest, 'name'>,
  runtime?: Pick<NodeRuntimeState, 'resolvedTitle'>,
  workflowInputs?: ToolParamField[],
  options?: { isRunMode?: boolean }
): NodeDisplayParts {
  if (node.kind === 'root') {
    const primary = (node.title || '').trim() || 'Workflow';
    return { primary, fullText: primary };
  }

  const toolName = tool?.name?.trim();
  const blueprintResolvedTitle = options?.isRunMode ? undefined : node.resolvedTitle;
  const rawSummary = (runtime?.resolvedTitle || blueprintResolvedTitle || node.title || '').trim();
  const formattedSummary = formatTemplateInputs(rawSummary, workflowInputs);

  if (toolName) {
    const detail = normalizeDetailAgainstPrimary(toolName, formattedSummary);
    return {
      primary: toolName,
      ...(detail ? { detail } : {}),
      fullText: detail ? `${toolName} · ${detail}` : toolName,
    };
  }

  const fallback =
    formattedSummary.replace(/\s+/g, ' ').trim() || node.toolId || node.id;
  return {
    primary: fallback,
    fullText: fallback,
  };
}
