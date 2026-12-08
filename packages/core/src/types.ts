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

export type ToolParamScalar = string | number | boolean;

export interface ToolParamVisibilityCondition {
  field: string;
  equals?: ToolParamScalar;
  notEquals?: ToolParamScalar;
  in?: ToolParamScalar[];
  notIn?: ToolParamScalar[];
}

export interface ToolParamField {
  key: string;
  label: string;
  type: ToolParamType;
  required?: boolean;
  default?: ToolParamScalar;
  placeholder?: string;
  options?: ToolParamOption[];
  advanced?: boolean;
  visibleWhen?: ToolParamVisibilityCondition | ToolParamVisibilityCondition[];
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
  externalUrl?: string;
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
  pauseAfter?: boolean;
  resolvedContext?: Record<string, string>;
  createdAt: string;
}

export interface WorkflowDocument {
  version: 1;
  id: string;
  name: string;
  note?: string;
  updatedAt: string;
  inputs?: ToolParamField[];
  nodes: WorkflowNode[];
}

export interface TemplateDocument {
  version: 1;
  id: string;
  name: string;
  note?: string;
  updatedAt: string;
  inputs?: ToolParamField[];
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

export type RunStatus =
  | 'running'
  | 'waiting'
  | 'ready'
  | 'success'
  | 'failed'
  | 'stopped';

export interface NodeRuntimeState {
  workflowId: string;
  runId?: string;
  nodeId: string;
  status: NodeRunStatus;
  waitingReason?: 'input' | 'pause';
  pid?: number;
  command?: string;
  cwd?: string;
  startedAt?: string;
  endedAt?: string;
  exitCode?: number | null;
  output: string;
  outputFile?: string;
  logFile?: string;
  resolvedTitle?: string;
  externalUrl?: string;
  resolvedContext?: Record<string, string>;
  error?: string;
}

export interface NodeLogEvent {
  workflowId: string;
  runId?: string;
  nodeId: string;
  stream: 'stdout' | 'stderr' | 'system';
  chunk: string;
  timestamp: string;
}

export interface WorkflowRun {
  version: 1;
  id: string;
  workflowId: string;
  name: string;
  status: RunStatus;
  inputs: Record<string, unknown>;
  paramOverridesByNode?: Record<string, Record<string, unknown>>;
  createdAt: string;
  updatedAt: string;
  startedAt: string;
  endedAt?: string;
  states: Record<string, NodeRuntimeState>;
}

export interface WorkflowRunSummary {
  id: string;
  workflowId: string;
  name: string;
  status: RunStatus;
  inputs: Record<string, unknown>;
  paramOverridesByNode?: Record<string, Record<string, unknown>>;
  createdAt: string;
  updatedAt: string;
  startedAt: string;
  endedAt?: string;
}

export interface GlobalRunItem {
  id: string;
  workflowId: string;
  workflowName: string;
  name: string;
  status: RunStatus;
  isBlueprint?: boolean;
  createdAt: string;
  updatedAt: string;
  startedAt: string;
  endedAt?: string;
}

export interface RunWorkflowResult {
  workflowId: string;
  runId?: string;
  ok: boolean;
  paused?: boolean;
  status: RunStatus;
  states: Record<string, NodeRuntimeState>;
}
