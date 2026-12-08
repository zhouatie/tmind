export type ToolParamType =
  | 'text'
  | 'textarea'
  | 'directory'
  | 'file'
  | 'select'
  | 'boolean'
  | 'number';

export interface ToolParamOption {
  label: string;
  value: string;
}

export interface ToolParamField {
  key: string;
  label: string;
  type: ToolParamType;
  required?: boolean;
  default?: string | number | boolean;
  placeholder?: string;
  options?: ToolParamOption[];
}

export type ToolExecutionMode = 'oneshot' | 'daemon';

export interface ToolFollowUpConfig {
  command: string;
  placeholder?: string;
  requiresContext?: string[];
}

export interface ToolManifest {
  id: string;
  name: string;
  description?: string;
  category: string;
  icon?: string;
  mode: ToolExecutionMode;
  applicableParents?: string[];
  provides?: Record<string, string>;
  titleTemplate?: string;
  params?: ToolParamField[];
  command: string;
  awaitInputExitCodes?: number[];
  followUp?: ToolFollowUpConfig;
  readyPattern?: string;
  readyTimeoutMs?: number;
  checkCommand?: string;
  installCommand?: string;
}

export interface InstalledTool {
  manifest: ToolManifest;
  sourcePath: string;
  scope: 'global' | 'local';
  available?: boolean;
}

export type WorkflowNodeKind = 'root' | 'tool';

export interface WorkflowNode {
  id: string;
  parentId: string | null;
  kind: WorkflowNodeKind;
  toolId?: string;
  title: string;
  params: Record<string, unknown>;
  resolvedContext?: Record<string, string>;
  createdAt: string;
}

export interface WorkflowDocument {
  version: 1;
  id: string;
  name: string;
  updatedAt: string;
  nodes: WorkflowNode[];
}

export interface TemplateDocument {
  version: 1;
  id: string;
  name: string;
  updatedAt: string;
  nodes: WorkflowNode[];
}

export type NodeRunStatus =
  | 'idle'
  | 'running'
  | 'ready'
  | 'waiting'
  | 'success'
  | 'failed'
  | 'stopped';

export interface NodeRuntimeState {
  workflowId: string;
  nodeId: string;
  status: NodeRunStatus;
  pid?: number;
  command?: string;
  cwd?: string;
  startedAt?: string;
  endedAt?: string;
  exitCode?: number | null;
  output: string;
  outputFile?: string;
  resolvedContext?: Record<string, string>;
  error?: string;
}

export interface NodeLogEvent {
  workflowId: string;
  nodeId: string;
  stream: 'stdout' | 'stderr' | 'system';
  chunk: string;
  timestamp: string;
}

export interface RunWorkflowResult {
  workflowId: string;
  ok: boolean;
  states: Record<string, NodeRuntimeState>;
}
