export type ToolParamType =
  | 'text'
  | 'textarea'
  | 'directory'
  | 'file'
  | 'select'
  | 'multiselect'
  | 'boolean'
  | 'number'
  | 'table';

export type ToolParamOptionBadgeTone =
  | 'neutral'
  | 'accent'
  | 'success'
  | 'warning'
  | 'danger';

export interface ToolParamOption {
  label: string;
  value: string;
  group?: string;
  groupPath?: string[];
  meta?: string;
  badge?: string;
  badgeTone?: ToolParamOptionBadgeTone;
  disabled?: boolean;
}

export interface NodeExternalLink {
  label: string;
  url: string;
  status?: string;
  meta?: string;
}

export interface ToolConfigTableInheritDisplay {
  tableKey: string;
  rowField: string;
  sourceColumnKey?: string;
  emptyLabel?: string;
}

export interface ToolConfigTableColumn {
  key: string;
  label: string;
  type: 'text' | 'textarea' | 'select' | 'boolean' | 'readonly';
  role?: 'primary' | 'secondary' | 'meta';
  width?: string;
  placeholder?: string;
  options?: ToolParamOption[];
  dependsOn?: string;
  optionsByDependsOn?: Record<string, ToolParamOption[]>;
  editableWhen?: ToolParamVisibilityCondition | ToolParamVisibilityCondition[];
  inheritDisplay?: ToolConfigTableInheritDisplay;
  seedFromInheritOnEnable?: boolean;
}

export interface ToolConfigTableRowDelete {
  column: string;
  value: string;
  label?: string;
}

export interface ToolConfigTableRowMeta {
  id: string;
  label: string;
  code?: string;
  kind?: 'item' | 'create';
  deletable?: boolean;
  group?: string;
  groupPath?: string[];
  meta?: string;
  badge?: string;
  badgeTone?: ToolParamOptionBadgeTone;
  lockedColumns?: Record<string, string | boolean>;
  allowedOptions?: Record<string, string[]>;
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
  optionsCommand?: string;
  advanced?: boolean;
  tab?: string;
  visibleWhen?: ToolParamVisibilityCondition | ToolParamVisibilityCondition[];
  columns?: ToolConfigTableColumn[];
  rows?: ToolConfigTableRowMeta[];
  layout?: 'grid' | 'list';
  summary?: string;
  treeCheckColumn?: string;
  rowDelete?: ToolConfigTableRowDelete;
}

export interface ToolConfigTab {
  id: string;
  label: string;
  badge?: string;
}

export type ToolExecutionMode = 'oneshot' | 'daemon' | 'config' | 'supervisor';

export type ToolSupervisorInvocationPolicy = 'auto' | 'confirm' | 'disabled';

export interface ToolTimeoutsConfig {
  idleMs?: number;
  maxDurationMs?: number;
}

export interface ToolSupervisorHandoffConfig {
  exitCodes: number[];
  instruction?: string;
  autoStart?: boolean;
}

export interface ToolFollowUpConfig {
  command: string;
  placeholder?: string;
  requiresContext?: string[];
}

export interface TreeFollowUpTarget {
  nodeId: string;
  nodeTitle?: string;
  nodePath?: string;
}

export interface ToolCleanupConfig {
  command: string;
  forceCommand?: string;
  requiresContext: string[];
  cwd?: string;
  resourceLabel?: string;
  confirmForceExitCodes?: number[];
}

export interface ToolConfigureConfig {
  title?: string;
  order?: number;
  tabs?: ToolConfigTab[];
  params?: ToolParamField[];
  readCommand?: string;
  saveCommand: string;
  saveInput?: 'template' | 'json-stdin';
}

export interface ToolConfigData {
  values: Record<string, unknown>;
  optionsByKey: Record<string, ToolParamOption[]>;
  params?: ToolParamField[];
  tabs?: ToolConfigTab[];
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
  consumes?: string[];
  configMeta?: Record<string, unknown>;
  externalUrl?: string;
  externalLinks?: string;
  treeViewFile?: string;
  treeViewSelectable?: boolean;
  treeViewEditable?: boolean;
  treeViewSyncCommand?: string;
  treeViewSyncLabel?: string;
  titleTemplate?: string;
  params?: ToolParamField[];
  command: string;
  awaitInputExitCodes?: number[];
  supervisorHandoff?: ToolSupervisorHandoffConfig;
  followUp?: ToolFollowUpConfig;
  cleanup?: ToolCleanupConfig;
  readyPattern?: string;
  readyTimeoutMs?: number;
  timeouts?: ToolTimeoutsConfig;
  capabilities?: string[];
  allowSupervisorContinue?: boolean;
  supervisorInvocation?: ToolSupervisorInvocationPolicy;
  checkCommand?: string;
  installCommand?: string;
  configure?: ToolConfigureConfig;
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
  manualOnly?: boolean;
  runOnce?: boolean;
  supervisor?: SupervisorConfig;
  resolvedTitle?: string;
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

export type NodeCleanupStatus =
  | 'pending'
  | 'cleaning'
  | 'needs_force'
  | 'cleaned'
  | 'failed';

export interface NodeRuntimeState {
  workflowId: string;
  runId?: string;
  nodeId: string;
  status: NodeRunStatus;
  waitingReason?: 'input' | 'pause' | 'issues' | 'supervisor';
  handoffInstruction?: string;
  pid?: number;
  command?: string;
  cwd?: string;
  startedAt?: string;
  endedAt?: string;
  stalledAt?: string;
  attemptCount?: number;
  exitCode?: number | null;
  output: string;
  outputFile?: string;
  logFile?: string;
  resolvedTitle?: string;
  externalUrl?: string;
  externalLinks?: NodeExternalLink[];
  treeViewFile?: string;
  resolvedContext?: Record<string, string>;
  error?: string;
  cleanupStatus?: NodeCleanupStatus;
  cleanupReason?: string;
  cleanupResourceLabel?: string;
  cleanedAt?: string;
}

export interface NodeLogEvent {
  workflowId: string;
  runId?: string;
  nodeId: string;
  stream: 'stdout' | 'stderr' | 'system';
  chunk: string;
  timestamp: string;
}

export type TreeViewNodeStatus =
  | 'pending'
  | 'running'
  | 'passed'
  | 'failed'
  | 'blocked'
  | 'skipped';

export interface TreeViewNode {
  id: string;
  title: string;
  kind?: string;
  description?: string;
  status?: TreeViewNodeStatus;
  enabled?: boolean;
  runner?: string;
  runnerUrl?: string;
  durationMs?: number;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  note?: string;
  screenshotPath?: string;
  reportPath?: string;
  logSnippet?: string;
  meta?: Record<string, unknown>;
  children?: TreeViewNode[];
}

export interface TreeViewDocument {
  version: 1;
  title: string;
  subtitle?: string;
  updatedAt?: string;
  externalUrl?: string;
  root: TreeViewNode;
}

export interface TreeViewStats {
  totalLeaves: number;
  enabledLeaves: number;
  passed: number;
  failed: number;
  blocked: number;
  running: number;
  pending: number;
  skipped: number;
}

export type SupervisorMode = 'managed' | 'external';

export type SupervisorStatus =
  | 'idle'
  | 'watching'
  | 'diagnosing'
  | 'acting'
  | 'paused'
  | 'escalated'
  | 'completed'
  | 'stopped'
  | 'failed';

export type SupervisorTriggerKind =
  | 'node:failed'
  | 'node:stalled'
  | 'node:issues'
  | 'node:waiting'
  | 'node:handoff'
  | 'node:added'
  | 'run:settled'
  | 'tool_run:completed'
  | 'manual_attach'
  | 'user_guidance';

export type SupervisorActionType =
  | 'inspect'
  | 'follow_up'
  | 'run_node'
  | 'continue_node'
  | 'stop_node'
  | 'tree_select'
  | 'invoke_tool'
  | 'tool_approval'
  | 'shell'
  | 'wait'
  | 'complete'
  | 'escalate'
  | 'note'
  | 'user_guidance';

export interface SupervisorPendingToolApproval {
  id: string;
  toolId: string;
  toolName: string;
  toolIcon?: string;
  nodeId?: string;
  cwd?: string;
  params: Record<string, unknown>;
  reason?: string;
  createdAt: string;
}

export interface SupervisorConfig {
  enabled: boolean;
  mode?: SupervisorMode;
  goal?: string;
  systemPrompt?: string;
  anchorNodeId?: string;
  handoffNodeId?: string;
  scopeNodeIds?: string[];
  contextNodeIds?: string[];
  label?: string;
  clientLabel?: string;
  externalUrl?: string;
  leaseTtlMs?: number;
  disablePresetSupervisors?: boolean;
  maxInterventions?: number;
  maxNodeRetries?: number;
  idleTimeoutMs?: number;
  maxDurationMs?: number;
  allowShell?: boolean;
  allowToolInvocation?: boolean;
  autoApproveTools?: boolean;
  autoApproveToolIds?: string[];
  supervisorToolId?: string;
  profile?: string;
  model?: string;
}

export interface SupervisorEvent {
  id: string;
  timestamp: string;
  round: number;
  kind:
    | 'trigger'
    | 'diagnosis'
    | 'action'
    | 'result'
    | 'user'
    | 'escalate'
    | 'complete'
    | 'system';
  trigger?: SupervisorTriggerKind | string;
  nodeId?: string;
  nodeTitle?: string;
  toolId?: string;
  toolName?: string;
  toolRunId?: string;
  externalUrl?: string;
  action?: SupervisorActionType;
  summary: string;
  detail?: string;
  ok?: boolean;
}

export interface SupervisorRuntimeState {
  id?: string;
  mode?: SupervisorMode;
  clientLabel?: string;
  anchorNodeId?: string;
  handoffNodeId?: string;
  label?: string;
  scopeNodeIds?: string[];
  contextNodeIds?: string[];
  status: SupervisorStatus;
  config: SupervisorConfig;
  interventions: number;
  maxInterventions: number;
  nodeRetries: Record<string, number>;
  activeNodeId?: string;
  lastTrigger?: string;
  summary?: string;
  escalationReason?: string;
  pendingToolApproval?: SupervisorPendingToolApproval;
  /** Generic plugin-owned runtime key-value context persisted per run (e.g., session/thread IDs) */
  context?: Record<string, string>;
  /** Optional external URL reported by the supervisor plugin for opening its session */
  externalUrl?: string;
  lastHeartbeatAt?: string;
  startedAt?: string;
  updatedAt: string;
  endedAt?: string;
  pid?: number;
}

export interface NodeStalledEvent {
  workflowId: string;
  runId?: string;
  nodeId: string;
  reason: 'idle' | 'max_duration';
  idleMs: number;
  elapsedMs: number;
  state: NodeRuntimeState;
}

export interface NodeIssuesEvent {
  workflowId: string;
  runId?: string;
  nodeId: string;
  issueType: 'tree_failures';
  stats: TreeViewStats;
  state: NodeRuntimeState;
}

export interface WorkflowRunSnapshot {
  name?: string;
  note?: string;
  inputs?: ToolParamField[];
  nodes: WorkflowNode[];
}

export interface WorkflowRun {
  version: 1;
  id: string;
  workflowId: string;
  name: string;
  status: RunStatus;
  inputs: Record<string, unknown>;
  baseContext?: Record<string, string>;
  paramOverridesByNode?: Record<string, Record<string, unknown>>;
  includedNodeIds?: string[];
  snapshot?: WorkflowRunSnapshot;
  supervisor?: SupervisorRuntimeState;
  supervisors?: SupervisorRuntimeState[];
  createdAt: string;
  updatedAt: string;
  startedAt: string;
  endedAt?: string;
  archivedAt?: string;
  states: Record<string, NodeRuntimeState>;
}

export interface WorkflowRunSummary {
  id: string;
  workflowId: string;
  name: string;
  status: RunStatus;
  inputs: Record<string, unknown>;
  paramOverridesByNode?: Record<string, Record<string, unknown>>;
  includedNodeIds?: string[];
  cleanableCount?: number;
  supervisorStatus?: SupervisorStatus;
  supervisorInterventions?: number;
  activeSupervisorCount?: number;
  createdAt: string;
  updatedAt: string;
  startedAt: string;
  endedAt?: string;
  archivedAt?: string;
}

export interface GlobalRunItem {
  id: string;
  workflowId: string;
  workflowName: string;
  name: string;
  status: RunStatus;
  isBlueprint?: boolean;
  isStandaloneTool?: boolean;
  toolId?: string;
  toolName?: string;
  toolIcon?: string;
  cleanableCount?: number;
  supervisorStatus?: SupervisorStatus;
  supervisorInterventions?: number;
  activeSupervisorCount?: number;
  createdAt: string;
  updatedAt: string;
  startedAt: string;
  endedAt?: string;
  archivedAt?: string;
}

export interface ToolRunOrigin {
  workflowId: string;
  workflowName?: string;
  runId?: string;
  parentNodeId: string;
  parentNodeTitle?: string;
  supervisorId?: string;
  supervisorLabel?: string;
}

export interface ToolRun {
  version: 1;
  id: string;
  toolId: string;
  toolName: string;
  toolIcon?: string;
  name: string;
  cwd?: string;
  params: Record<string, unknown>;
  baseContext?: Record<string, string>;
  inputs?: Record<string, unknown>;
  origin?: ToolRunOrigin;
  status: RunStatus;
  createdAt: string;
  updatedAt: string;
  startedAt: string;
  endedAt?: string;
  archivedAt?: string;
  state: NodeRuntimeState;
}

export interface ToolRunSummary {
  id: string;
  toolId: string;
  toolName: string;
  toolIcon?: string;
  name: string;
  cwd?: string;
  origin?: ToolRunOrigin;
  status: RunStatus;
  cleanableCount?: number;
  createdAt: string;
  updatedAt: string;
  startedAt: string;
  endedAt?: string;
  archivedAt?: string;
}

export interface CleanupBlockedNode {
  nodeId: string;
  nodeTitle: string;
  resourceLabel?: string;
  reason: string;
}

export interface CleanupFailedNode {
  nodeId: string;
  nodeTitle: string;
  resourceLabel?: string;
  error: string;
}

export interface CleanupResult {
  workflowId: string;
  runId?: string;
  ok: boolean;
  needsForce: boolean;
  cleanedNodeIds: string[];
  blockedNodes: CleanupBlockedNode[];
  failedNodes: CleanupFailedNode[];
  states: Record<string, NodeRuntimeState>;
}

export interface RunWorkflowResult {
  workflowId: string;
  runId?: string;
  ok: boolean;
  paused?: boolean;
  status: RunStatus;
  states: Record<string, NodeRuntimeState>;
  scopeNodeIds?: string[];
  executedNodeIds?: string[];
}
