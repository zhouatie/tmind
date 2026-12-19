import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ReactFlow,
  ReactFlowProvider,
  SelectionMode,
  useReactFlow,
  useStoreApi,
  useUpdateNodeInternals,
  type NodeMouseHandler,
  type OnNodesChange,
  type Viewport,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { api, CleanupConflictError } from './api';
import {
  buildMindmapGraph,
  findNextMindmapNode,
  findPrimaryActiveNodeId,
  isToolApplicableClient,
  recommendLayoutDirection,
  resolveClientNodeContext,
  type LayoutDirection,
  type MindNodeData,
  type NavDirection,
  type NodeParamHighlightRole,
} from './layout';
import { resolveNodeDisplay } from './node-display';
import {
  computeAnchoredViewportForNode,
  expandAncestorsOfNode,
  expandNodeAndAncestors,
  getDescendantNodeIds,
  pruneCollapsedNodeIds,
  readCollapsedNodesPreference,
  summarizeHiddenSubtree,
  toggleNodeCollapsed,
  writeCollapsedNodesPreference,
} from './node-collapse';
import {
  computeGraphBounds,
  computeSmartViewport,
  MIN_OVERVIEW_ZOOM,
  readLayoutDirectionPreference,
  shouldAutoFocusActiveNode,
  writeLayoutDirectionPreference,
} from './canvas-viewport';
import type {
  CleanupBlockedNode,
  CleanupFailedNode,
  GlobalRunItem,
  InstalledTool,
  NodeRuntimeState,
  SupervisorConfig,
  SupervisorEvent,
  SupervisorRuntimeState,
  TemplateDocument,
  ToolParamField,
  ToolRun,
  ToolRunSummary,
  TreeFollowUpTarget,
  TreeViewDocument,
  TreeViewStats,
  WorkflowDocument,
  WorkflowNode,
  WorkflowRun,
  WorkflowRunSummary,
} from './types';
import { MindNode } from './components/MindNode';
import { ManualTreeEdge } from './components/ManualTreeEdge';
import { ContextMenu } from './components/ContextMenu';
import { NodePicker, type PickerAnchorRect } from './components/NodePicker';
import { ParamModal } from './components/ParamModal';
import { OutputDrawer } from './components/OutputDrawer';
import { WorkflowInputsDrawer } from './components/WorkflowInputsDrawer';
import { WorkflowMemoDrawer } from './components/WorkflowMemoDrawer';
import { SupervisorDrawer, formatSupervisorStatusLabel } from './components/SupervisorDrawer';
import { DrawerModeBar } from './components/DrawerModeBar';
import {
  getNodeTabDot,
  getSupervisorTabDot,
  resolveNodeLogTabTarget,
  type RightDrawerTab,
} from './right-drawer';
import { NodeSupervisorModal } from './components/NodeSupervisorModal';
import { RunsSidebar } from './components/RunsSidebar';
import { ToolsModal } from './components/ToolsModal';
import { SettingsPage } from './components/SettingsPage';
import { SaveModal } from './components/SaveModal';
import { CleanupConfirmModal } from './components/CleanupConfirmModal';
import { TreeViewModal } from './components/TreeViewModal';
import { extractLatestProgressLine } from './tree-view-utils';
import { WorkflowInputsModal } from './components/WorkflowInputsModal';
import { StartRunModal } from './components/StartRunModal';
import { Dropdown, type DropdownOption } from './components/Dropdown';
import { Icon } from './components/Icon';
import { Logo } from './components/Logo';
import {
  getGlobalRunsTooltip,
  getGlobalRunsTriggerLabel,
  readSidebarOpenPreference,
  removeGlobalRun,
  removeStandaloneToolRun,
  removeWorkflowGlobalRuns,
  renameWorkflowInGlobalRuns,
  summarizeGlobalRuns,
  upsertGlobalRun,
  upsertStandaloneToolRun,
  writeSidebarOpenPreference,
} from './runs-sidebar';
import {
  buildStandaloneDrawerNode,
  readStandaloneCwdPreference,
  resolveStandaloneFollowUp,
  shouldPromptBeforeStandaloneRun,
  shouldShowStandaloneCwd,
  STANDALONE_WORKFLOW_ID,
  writeStandaloneCwdPreference,
} from './standalone-tool';
import {
  analyzeWorkflowRequiredInputs,
  buildRootDisplayParams,
  computeParamHighlightState,
  getUniqueConsumerNodes,
  hasAncestorInputTemplate,
  suggestInputKey,
  type MissingNodeParamItem,
  type RootDisplayParamConsumer,
  type RootDisplayParamItem,
} from './workflow-inputs';
import {
  resolveContextMenuSelection,
  shouldClearSelectionOnOpenPicker,
} from './selection';
import {
  buildExecutionPreviewHighlight,
  resolveDefaultAutoExecutionScope,
  resolveSelectionExecutionScope,
} from './execution-scope';
import {
  getCopyShortcutLabel,
  getCutShortcutLabel,
  getDeleteShortcutLabel,
  getExecuteShortcutLabel,
  getNewRunShortcutLabel,
  getOpenToolsShortcutLabel,
  getToggleSidebarShortcutLabel,
  isDrawerTarget,
  isEditableTarget,
  isOpenToolsShortcut,
  isToggleSidebarShortcut,
  isTopbarOrPopoverTarget,
  NEW_RUN_ARIA_KEYSHORTCUTS,
  resolveCanvasShortcutAction,
} from './shortcuts';
import { useModalEscape } from './use-modal-escape';
import {
  hasWorkflowMemo,
  normalizeMemoText,
  toggleMemoChecklistLine,
} from './workflow-memo';
import {
  buildClipboardEnvelope,
  copyTextToClipboard,
  parseClipboardEnvelope,
  readClipboardStorage,
  resolvePasteTargetParentId,
  TMIND_CLIPBOARD_STORAGE_KEY,
  writeClipboardStorage,
  writeSystemClipboard,
  type NodeClipboardEnvelope,
} from './clipboard';
import { formatWorkflowRunReference } from './run-reference';
import {
  decodeMemoScopeKey,
  encodeMemoScopeKey,
  getCollapsedScopeKey,
  getEffectiveRunNodeParams,
  resolveDisplayedWorkflow,
} from './run-snapshot';
import { createViewSwitchGuard, shouldSkipRunSwitch } from './view-switch';

const nodeTypes = {
  mindNode: MindNode,
};

const edgeTypes = {
  manualTree: ManualTreeEdge,
};

const BLUEPRINT_VIEW_VALUE = '__blueprint__';

function resolveWorkflowLayoutDirection(doc: WorkflowDocument): LayoutDirection {
  return readLayoutDirectionPreference(doc.id) ?? recommendLayoutDirection(doc);
}

interface ContextMenuState {
  x: number;
  y: number;
  node: WorkflowNode;
  isMultiSelect?: boolean;
  openedAt: number;
}

interface NodePickerState {
  x: number;
  y: number;
  anchorRect?: PickerAnchorRect;
  node: WorkflowNode;
  mode?: 'add' | 'quick-run';
  openedAt: number;
}

interface PendingToolState {
  parentNode: WorkflowNode;
  tool: InstalledTool;
  mode?: 'create' | 'quick-run';
}

interface EditingNodeState {
  node: WorkflowNode;
  tool: InstalledTool;
}

type StandaloneModalState =
  | { mode: 'create'; tool: InstalledTool; initialCwd: string }
  | { mode: 'edit'; tool: InstalledTool; run: ToolRun };

const WorkspaceCanvas: React.FC = () => {
  const { getViewport, setViewport } = useReactFlow();
  const updateNodeInternals = useUpdateNodeInternals();
  const store = useStoreApi();

  const [workflows, setWorkflows] = useState<WorkflowDocument[]>([]);
  const [templates, setTemplates] = useState<TemplateDocument[]>([]);
  const [activeWorkflow, setActiveWorkflow] = useState<WorkflowDocument | null>(null);
  const [tools, setTools] = useState<InstalledTool[]>([]);
  const [workspaceCwd, setWorkspaceCwd] = useState<string>('');
  const [blueprintStates, setBlueprintStates] = useState<Record<string, NodeRuntimeState>>({});
  const [runs, setRuns] = useState<WorkflowRunSummary[]>([]);
  const [globalRuns, setGlobalRuns] = useState<GlobalRunItem[]>([]);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [activeRun, setActiveRun] = useState<WorkflowRun | null>(null);
  const [activeToolRun, setActiveToolRun] = useState<ToolRun | null>(null);
  const [standaloneModal, setStandaloneModal] = useState<StandaloneModalState | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => readSidebarOpenPreference());

  const [selectedNodeIds, setSelectedNodeIds] = useState<Set<string>>(() => new Set());
  const [collapsedNodeIds, setCollapsedNodeIds] = useState<Set<string>>(() => new Set());
  const [promotedToolRunIds, setPromotedToolRunIds] = useState<Set<string>>(() => new Set());
  const [hoveredParamId, setHoveredParamId] = useState<string | null>(null);
  const [pinnedParamId, setPinnedParamId] = useState<string | null>(null);
  const [hoveredToolNodeId, setHoveredToolNodeId] = useState<string | null>(null);
  const [clipboard, setClipboard] = useState<NodeClipboardEnvelope | null>(() =>
    readClipboardStorage()
  );
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [copiedRunRef, setCopiedRunRef] = useState(false);
  const copiedRunRefTimerRef = useRef<number | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [nodePicker, setNodePicker] = useState<NodePickerState | null>(null);
  const [pendingTool, setPendingTool] = useState<PendingToolState | null>(null);
  const [editingNode, setEditingNode] = useState<EditingNodeState | null>(null);
  const [showToolsModal, setShowToolsModal] = useState(false);
  const [settingsModalState, setSettingsModalState] = useState<{
    open: boolean;
    toolId?: string;
  }>(() => {
    if (typeof window === 'undefined') return { open: false };
    const hash = window.location.hash || '';
    if (hash === '#settings') return { open: true };
    if (hash.startsWith('#settings/')) {
      const toolId = decodeURIComponent(hash.slice('#settings/'.length)).trim();
      return { open: true, toolId: toolId || undefined };
    }
    return { open: false };
  });

  const openSettingsPage = useCallback((toolId?: string) => {
    setShowToolsModal(false);
    setSettingsModalState({ open: true, toolId });
    if (typeof window !== 'undefined') {
      const nextHash = toolId ? `#settings/${encodeURIComponent(toolId)}` : '#settings';
      if (window.location.hash !== nextHash) {
        window.history.pushState(null, '', `${window.location.pathname}${window.location.search}${nextHash}`);
      }
    }
  }, []);

  const selectSettingsTool = useCallback((toolId: string) => {
    setSettingsModalState((prev) => (prev.open ? { open: true, toolId } : prev));
    if (typeof window !== 'undefined' && window.location.hash.startsWith('#settings')) {
      const nextHash = `#settings/${encodeURIComponent(toolId)}`;
      if (window.location.hash !== nextHash) {
        window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${nextHash}`);
      }
    }
  }, []);

  const closeSettingsPage = useCallback(() => {
    setSettingsModalState({ open: false });
    if (typeof window !== 'undefined' && window.location.hash.startsWith('#settings')) {
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    }
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncFromHash = () => {
      const hash = window.location.hash || '';
      if (hash === '#settings') {
        setSettingsModalState({ open: true });
      } else if (hash.startsWith('#settings/')) {
        const toolId = decodeURIComponent(hash.slice('#settings/'.length)).trim();
        setSettingsModalState({ open: true, toolId: toolId || undefined });
      } else {
        setSettingsModalState({ open: false });
      }
    };
    window.addEventListener('hashchange', syncFromHash);
    window.addEventListener('popstate', syncFromHash);
    return () => {
      window.removeEventListener('hashchange', syncFromHash);
      window.removeEventListener('popstate', syncFromHash);
    };
  }, []);
  const [showSaveModal, setShowSaveModal] = useState(false);
  const [treeModalTarget, setTreeModalTarget] = useState<{
    workflowId: string;
    nodeId: string;
    runId?: string;
    title: string;
    selectable: boolean;
    editable: boolean;
  } | null>(null);
  const [treeLiveUpdate, setTreeLiveUpdate] = useState<{
    filePath: string;
    tree: TreeViewDocument;
    stats: TreeViewStats | null;
  } | null>(null);

  const [cleanupConfirm, setCleanupConfirm] = useState<{
    title: string;
    blockedNodes: CleanupBlockedNode[];
    failedNodes: CleanupFailedNode[];
    confirmLabel: string;
    skipLabel?: string;
    onConfirmForce?: () => Promise<void>;
    onSkipCleanup?: () => Promise<void>;
  } | null>(null);
  const [inputsModalScope, setInputsModalScope] = useState<'current' | 'blueprint' | null>(null);
  const showInputsModal = inputsModalScope !== null;
  const [showMemoDrawer, setShowMemoDrawer] = useState(false);
  const [showSupervisorDrawer, setShowSupervisorDrawer] = useState(false);
  const [nodeSupervisorTarget, setNodeSupervisorTarget] = useState<WorkflowNode | null>(null);
  const [supervisorSessions, setSupervisorSessions] = useState<SupervisorRuntimeState[]>([]);
  const [activeSupervisorIds, setActiveSupervisorIds] = useState<string[]>([]);
  const [selectedSupervisorId, setSelectedSupervisorId] = useState<string | null>(null);
  const [supervisorEventsById, setSupervisorEventsById] = useState<
    Record<string, SupervisorEvent[]>
  >({});
  const [supervisorEffectiveScopesById, setSupervisorEffectiveScopesById] = useState<
    Record<string, string[]>
  >({});
  const [showStartRunModal, setShowStartRunModal] = useState(false);
  const [pendingRunIncludedNodeIds, setPendingRunIncludedNodeIds] = useState<string[] | null>(null);
  const [pendingRunTargetNodeIds, setPendingRunTargetNodeIds] = useState<string[] | null>(null);
  const [pendingRunSupervise, setPendingRunSupervise] = useState(false);
  const [previewScopeTargetIds, setPreviewScopeTargetIds] = useState<string[] | null>(null);
  const [showNewWorkflowModal, setShowNewWorkflowModal] = useState(false);
  const [newWorkflowName, setNewWorkflowName] = useState('');
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>('');
  const [deletingWorkflow, setDeletingWorkflow] = useState<{ id: string; name: string } | null>(
    null
  );
  const [deletingWorkflowBusy, setDeletingWorkflowBusy] = useState(false);
  const [deleteWorkflowError, setDeleteWorkflowError] = useState<string | null>(null);
  const [renamingWorkflow, setRenamingWorkflow] = useState<{ id: string; name: string } | null>(
    null
  );
  const [renameWorkflowValue, setRenameWorkflowValue] = useState('');
  const [renamingWorkflowBusy, setRenamingWorkflowBusy] = useState(false);
  const [renameWorkflowError, setRenameWorkflowError] = useState<string | null>(null);
  const [fontsReady, setFontsReady] = useState(false);
  const [layoutDirection, setLayoutDirection] = useState<LayoutDirection>('horizontal');
  const [currentZoom, setCurrentZoom] = useState<number>(1);
  const [isOverviewMode, setIsOverviewMode] = useState<boolean>(false);
  const [isViewportInteracting, setIsViewportInteracting] = useState<boolean>(false);

  const canvasStageRef = useRef<HTMLDivElement>(null);
  const renameWorkflowInputRef = useRef<HTMLInputElement>(null);
  const layoutDirectionRef = useRef<LayoutDirection>(layoutDirection);
  layoutDirectionRef.current = layoutDirection;
  const isOverviewModeRef = useRef<boolean>(isOverviewMode);
  isOverviewModeRef.current = isOverviewMode;
  const viewportTimerRef = useRef<number | null>(null);
  const autoFocusTimerRef = useRef<number | null>(null);
  const smartViewportBusyUntilRef = useRef<number>(0);
  const pendingDeepLinkSupervisorRef = useRef<{
    runId: string;
    supervisorId?: string;
    openDrawer: boolean;
  } | null>(null);
  const dockActiveTimerRef = useRef<number | null>(null);
  const lastAutoFocusedActiveNodeIdRef = useRef<string | null>(null);
  const measureContextKeyRef = useRef<string>('');
  const graphNodesRef = useRef<
    Array<{ id: string; position: { x: number; y: number }; origin?: [number, number]; data: MindNodeData }>
  >([]);
  const primaryActiveNodeIdRef = useRef<string | null>(null);
  const selectedNodeRef = useRef<WorkflowNode | null>(null);

  const activeWorkflowIdRef = useRef<string | null>(null);
  activeWorkflowIdRef.current = activeWorkflow?.id ?? null;
  const workflowsRef = useRef<WorkflowDocument[]>(workflows);
  workflowsRef.current = workflows;
  const activeRunIdRef = useRef<string | null>(null);
  activeRunIdRef.current = activeRunId;
  const activeRunLoadedIdRef = useRef<string | null>(null);
  activeRunLoadedIdRef.current = activeRun?.id ?? null;
  const viewSwitchGuardRef = useRef(createViewSwitchGuard());
  const sidebarOpenRef = useRef<boolean>(sidebarOpen);
  sidebarOpenRef.current = sidebarOpen;
  const selectedNodeIdsRef = useRef<Set<string>>(selectedNodeIds);
  selectedNodeIdsRef.current = selectedNodeIds;
  const collapsedNodeIdsRef = useRef<Set<string>>(collapsedNodeIds);
  collapsedNodeIdsRef.current = collapsedNodeIds;
  const collapsedWorkflowIdRef = useRef<string | null>(null);
  const pendingCollapseAnchorRef = useRef<{ nodeId: string; x: number; y: number } | null>(null);
  const clipboardRef = useRef<NodeClipboardEnvelope | null>(clipboard);
  clipboardRef.current = clipboard;
  const toastTimerRef = useRef<number | null>(null);
  const deletingWorkflowIdRef = useRef<string | null>(null);
  const startingRunRef = useRef(false);
  const hoveredNodeIdRef = useRef<string | null>(null);
  const lastVisitedChildByParentRef = useRef<Map<string, string>>(new Map());
  const measuredByIdRef = useRef<Map<string, { width: number; height: number }>>(new Map());

  const newRunShortcutLabel = useMemo(() => getNewRunShortcutLabel(), []);
  const copyShortcutLabel = useMemo(() => getCopyShortcutLabel(), []);
  const cutShortcutLabel = useMemo(() => getCutShortcutLabel(), []);
  const deleteShortcutLabel = useMemo(() => getDeleteShortcutLabel(), []);
  const executeShortcutLabel = useMemo(() => getExecuteShortcutLabel(), []);
  const toggleSidebarShortcutLabel = useMemo(() => getToggleSidebarShortcutLabel(), []);

  const showToast = useCallback((message: string) => {
    setToastMessage(message);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToastMessage(null);
    }, 1800);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      if (viewportTimerRef.current !== null) {
        window.clearTimeout(viewportTimerRef.current);
      }
      if (autoFocusTimerRef.current !== null) {
        window.clearTimeout(autoFocusTimerRef.current);
      }
      if (dockActiveTimerRef.current !== null) {
        window.clearTimeout(dockActiveTimerRef.current);
      }
    };
  }, []);

  // Sync clipboard across tabs via storage event
  useEffect(() => {
    const handleStorage = (e: StorageEvent) => {
      if (e.key === TMIND_CLIPBOARD_STORAGE_KEY) {
        setClipboard(parseClipboardEnvelope(e.newValue));
      }
    };
    window.addEventListener('storage', handleStorage);
    return () => window.removeEventListener('storage', handleStorage);
  }, []);

  const activeToolRunIdRef = useRef<string | null>(null);
  activeToolRunIdRef.current = activeToolRun?.id ?? null;

  const clearSelection = useCallback(() => {
    setSelectedNodeIds((prev) => (prev.size === 0 ? prev : new Set()));
  }, []);

  const selectSingleNode = useCallback((nodeId: string | null) => {
    if (!nodeId) {
      setSelectedNodeIds((prev) => (prev.size === 0 ? prev : new Set()));
      return;
    }
    setShowMemoDrawer(false);
    setShowSupervisorDrawer(false);
    setActiveToolRun(null);
    activeToolRunIdRef.current = null;
    setSelectedNodeIds((prev) =>
      prev.size === 1 && prev.has(nodeId) ? prev : new Set([nodeId])
    );
  }, []);

  const displayWorkflow = useMemo(
    () => resolveDisplayedWorkflow(activeWorkflow, activeRunId, activeRun),
    [activeWorkflow, activeRunId, activeRun]
  );

  const states = useMemo<Record<string, NodeRuntimeState>>(
    () => (activeRunId ? activeRun?.states || {} : blueprintStates),
    [activeRunId, activeRun, blueprintStates]
  );

  const primaryActiveNodeId = useMemo(
    () => findPrimaryActiveNodeId(displayWorkflow, states),
    [displayWorkflow, states]
  );
  primaryActiveNodeIdRef.current = primaryActiveNodeId;

  const applySmartViewport = useCallback(
    (
      mode: 'smart' | 'overview' = 'smart',
      options: { duration?: number; focusNodeId?: string | null } = {}
    ) => {
      const stageEl = canvasStageRef.current;
      if (!stageEl) return;
      const rect = stageEl.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const rawNodes = graphNodesRef.current;
      if (rawNodes.length === 0) return;

      const nodeLookup = store.getState().nodeLookup;
      const enriched = rawNodes.map((n) => {
        const existing = nodeLookup.get(n.id)?.measured ?? measuredByIdRef.current.get(n.id);
        return {
          ...n,
          measured:
            existing && existing.width && existing.height
              ? { width: existing.width, height: existing.height }
              : undefined,
        };
      });

      const bounds = computeGraphBounds(enriched);
      if (!bounds) return;

      const targetFocusId =
        options.focusNodeId !== undefined
          ? options.focusNodeId
          : mode === 'smart'
            ? primaryActiveNodeIdRef.current
            : null;

      let focusRect: { x: number; y: number; width: number; height: number } | null = null;
      if (targetFocusId) {
        const targetNode = enriched.find((n) => n.id === targetFocusId);
        if (targetNode) {
          const w = targetNode.measured?.width ?? targetNode.data.estimatedWidth ?? 160;
          const h = targetNode.measured?.height ?? targetNode.data.estimatedHeight ?? 42;
          const originX = targetNode.origin?.[0] ?? 0;
          const originY = targetNode.origin?.[1] ?? 0;
          focusRect = {
            x: targetNode.position.x - w * originX,
            y: targetNode.position.y - h * originY,
            width: w,
            height: h,
          };
        }
      }

      const result = computeSmartViewport(
        bounds,
        { width: rect.width, height: rect.height },
        {
          direction: layoutDirectionRef.current,
          mode,
          focusRect,
        }
      );

      const duration = options.duration ?? 200;
      if (autoFocusTimerRef.current !== null) {
        window.clearTimeout(autoFocusTimerRef.current);
        autoFocusTimerRef.current = null;
      }
      smartViewportBusyUntilRef.current = Math.max(
        smartViewportBusyUntilRef.current,
        Date.now() + duration + 120
      );
      if (primaryActiveNodeIdRef.current) {
        lastAutoFocusedActiveNodeIdRef.current = primaryActiveNodeIdRef.current;
      }

      setCurrentZoom(result.zoom);
      setIsOverviewMode(mode === 'overview' && result.isOverflowing);
      void setViewport(
        { x: result.x, y: result.y, zoom: result.zoom },
        { duration }
      );
    },
    [setViewport, store]
  );

  const scheduleSmartViewport = useCallback(
    (
      mode: 'smart' | 'overview' = 'smart',
      options: { duration?: number; focusNodeId?: string | null; delayMs?: number } = {}
    ) => {
      const delayMs = options.delayMs ?? 50;
      const duration = options.duration ?? 200;
      if (viewportTimerRef.current !== null) {
        window.clearTimeout(viewportTimerRef.current);
      }
      if (autoFocusTimerRef.current !== null) {
        window.clearTimeout(autoFocusTimerRef.current);
        autoFocusTimerRef.current = null;
      }
      smartViewportBusyUntilRef.current = Date.now() + delayMs + duration + 120;
      viewportTimerRef.current = window.setTimeout(() => {
        viewportTimerRef.current = null;
        applySmartViewport(mode, {
          duration,
          focusNodeId: options.focusNodeId,
        });
      }, delayMs);
    },
    [applySmartViewport]
  );

  const syncWorkflowCollapsedState = useCallback(
    (doc: WorkflowDocument | null, runId: string | null = activeRunIdRef.current) => {
      if (!doc) {
        collapsedWorkflowIdRef.current = null;
        collapsedNodeIdsRef.current = new Set();
        setCollapsedNodeIds((prev) => (prev.size === 0 ? prev : new Set()));
        return;
      }
      const scopeKey = getCollapsedScopeKey(doc.id, runId);
      const isScopeSwitch = collapsedWorkflowIdRef.current !== scopeKey;
      collapsedWorkflowIdRef.current = scopeKey;
      const base = isScopeSwitch
        ? readCollapsedNodesPreference(scopeKey)
        : collapsedNodeIdsRef.current;
      const { next, changed } = pruneCollapsedNodeIds(doc, base);
      if (isScopeSwitch || changed) {
        collapsedNodeIdsRef.current = next;
        setCollapsedNodeIds(next);
        if (changed) {
          writeCollapsedNodesPreference(scopeKey, next);
        }
      }
    },
    []
  );

  const applyWorkflowLayoutDirection = useCallback(
    (doc: WorkflowDocument, runId: string | null = null) => {
      const nextDir = resolveWorkflowLayoutDirection(doc);
      measuredByIdRef.current.clear();
      layoutDirectionRef.current = nextDir;
      setLayoutDirection(nextDir);
      syncWorkflowCollapsedState(doc, runId);
    },
    [syncWorkflowCollapsedState]
  );

  const toolsById = useMemo(
    () => new Map(tools.map((t) => [t.manifest.id, t.manifest])),
    [tools]
  );

  const installedById = useMemo(
    () => new Map(tools.map((t) => [t.manifest.id, t])),
    [tools]
  );

  const loadTools = useCallback(async () => {
    const res = await api.listTools(false);
    setTools(res.tools);
    if (res.workspaceCwd) {
      setWorkspaceCwd(res.workspaceCwd);
    }
  }, []);

  const loadTemplates = useCallback(async () => {
    const res = await api.listTemplates();
    setTemplates(res.templates);
  }, []);

  const loadGlobalRuns = useCallback(async () => {
    try {
      const res = await api.listAllRuns();
      setGlobalRuns(res.runs);
    } catch {
      // ignore transient errors; WS reconnect will resync
    }
  }, []);

  const loadRunDetail = useCallback(
    async (workflowId: string, runId: string, options: { switchToken?: number } = {}) => {
      const isStillTarget = () =>
        options.switchToken !== undefined
          ? viewSwitchGuardRef.current.isCurrent(options.switchToken)
          : activeWorkflowIdRef.current === workflowId && activeRunIdRef.current === runId;
      try {
        const res = await api.getRun(workflowId, runId);
        if (isStillTarget()) {
          setActiveRun(res.run);
        }
      } catch {
        if (isStillTarget()) {
          setActiveRunId(null);
          activeRunIdRef.current = null;
          setActiveRun(null);
        }
      }
    },
    []
  );

  const activeSupervisorSession = useMemo(() => {
    if (supervisorSessions.length === 0) return null;
    if (selectedSupervisorId) {
      const exact = supervisorSessions.find(
        (s) => (s.id || 'default') === selectedSupervisorId
      );
      if (exact) return exact;
    }
    const live = supervisorSessions.filter((s) =>
      activeSupervisorIds.includes(s.id || 'default')
    );
    if (live.length > 0) return live[live.length - 1];
    const escalated = supervisorSessions.filter((s) => s.status === 'escalated');
    if (escalated.length > 0) return escalated[escalated.length - 1];
    return supervisorSessions[supervisorSessions.length - 1];
  }, [supervisorSessions, selectedSupervisorId, activeSupervisorIds]);

  const activeSupervisorEvents = useMemo(() => {
    const sid = activeSupervisorSession?.id || selectedSupervisorId || 'default';
    return supervisorEventsById[sid] || [];
  }, [activeSupervisorSession?.id, selectedSupervisorId, supervisorEventsById]);

  const hasSupervisorTool = useMemo(
    () => tools.some((t) => t.manifest.mode === 'supervisor'),
    [tools]
  );

  useEffect(() => {
    const wfId = activeWorkflow?.id;
    const runId = activeRunId;
    if (!wfId || !runId) {
      setSupervisorSessions([]);
      setActiveSupervisorIds([]);
      setSelectedSupervisorId(null);
      setSupervisorEventsById({});
      setSupervisorEffectiveScopesById({});
      setShowSupervisorDrawer(false);
      return;
    }
    let cancelled = false;
    const pendingDeepLink =
      pendingDeepLinkSupervisorRef.current?.runId === runId
        ? pendingDeepLinkSupervisorRef.current
        : null;
    if (pendingDeepLink) {
      pendingDeepLinkSupervisorRef.current = null;
    }
    const requestedSupId = pendingDeepLink?.supervisorId;
    void api
      .getRunSupervisor(wfId, runId, requestedSupId)
      .then((res) => {
        if (cancelled) return;
        const sessions =
          res.sessions && res.sessions.length > 0
            ? res.sessions
            : res.state
              ? [res.state]
              : [];
        const activeIds =
          res.activeSupervisorIds ||
          (res.active && res.state ? [res.state.id || 'default'] : []);
        const chosenId =
          (requestedSupId && sessions.some((s) => (s.id || 'default') === requestedSupId)
            ? requestedSupId
            : undefined) ||
          res.state?.id ||
          sessions[sessions.length - 1]?.id ||
          null;
        setSupervisorSessions(sessions);
        setActiveSupervisorIds(activeIds);
        setSelectedSupervisorId(chosenId);
        setSupervisorEventsById(chosenId ? { [chosenId]: res.events } : {});
        setSupervisorEffectiveScopesById(res.effectiveScopesById || {});
        if (pendingDeepLink?.openDrawer && (sessions.length > 0 || Boolean(requestedSupId))) {
          setShowSupervisorDrawer(true);
        }
      })
      .catch(() => {
        if (cancelled) return;
        setSupervisorSessions([]);
        setActiveSupervisorIds([]);
        setSelectedSupervisorId(null);
        setSupervisorEventsById({});
        setSupervisorEffectiveScopesById({});
      });
    return () => {
      cancelled = true;
    };
  }, [activeWorkflow?.id, activeRunId]);

  const handleSelectSupervisorSession = useCallback(
    (supervisorId: string) => {
      setSelectedSupervisorId(supervisorId);
      const wfId = activeWorkflowIdRef.current;
      const runId = activeRunIdRef.current;
      if (!wfId || !runId) return;
      void api
        .getRunSupervisor(wfId, runId, supervisorId)
        .then((res) => {
          if (
            activeWorkflowIdRef.current !== wfId ||
            activeRunIdRef.current !== runId
          ) {
            return;
          }
          setSupervisorEventsById((prev) => ({
            ...prev,
            [supervisorId]: res.events,
          }));
          if (res.sessions) setSupervisorSessions(res.sessions);
          if (res.activeSupervisorIds) setActiveSupervisorIds(res.activeSupervisorIds);
          if (res.effectiveScopesById) {
            setSupervisorEffectiveScopesById(res.effectiveScopesById);
          }
        })
        .catch(() => {});
    },
    []
  );

  const loadWorkflowById = useCallback(
    async (
      id: string,
      options: {
        autoSelectActiveRun?: boolean;
        initialRunId?: string;
        switchToken?: number;
      } = {}
    ): Promise<boolean> => {
      const baseToken = options.switchToken ?? viewSwitchGuardRef.current.current();
      const isStillValid = () =>
        options.switchToken !== undefined
          ? viewSwitchGuardRef.current.isCurrent(options.switchToken)
          : viewSwitchGuardRef.current.isBackgroundCurrent(
              baseToken,
              id,
              activeWorkflowIdRef.current
            );

      const res = await api.getWorkflow(id);
      setWorkflows((prev) =>
        prev.map((w) => (w.id === res.workflow.id ? res.workflow : w))
      );
      if (!isStillValid()) return false;

      const isBackgroundRefreshWhileInRun =
        !options.autoSelectActiveRun &&
        !options.initialRunId &&
        activeWorkflowIdRef.current === res.workflow.id &&
        Boolean(activeRunIdRef.current);
      if (!isBackgroundRefreshWhileInRun) {
        applyWorkflowLayoutDirection(
          res.workflow,
          options.initialRunId ?? (options.autoSelectActiveRun ? null : activeRunIdRef.current)
        );
      }
      setActiveWorkflow(res.workflow);
      activeWorkflowIdRef.current = res.workflow.id;
      setBlueprintStates(res.states);
      setRuns(res.runs);

      if (options.initialRunId) {
        const targetRun = res.runs.find((r) => r.id === options.initialRunId);
        const runDetail = await api.getRun(id, options.initialRunId).catch(() => null);
        if (runDetail && isStillValid()) {
          setActiveRunId(runDetail.run.id);
          activeRunIdRef.current = runDetail.run.id;
          setActiveRun(runDetail.run);
          return isStillValid();
        }
        if (targetRun && isStillValid()) {
          setActiveRunId(targetRun.id);
          activeRunIdRef.current = targetRun.id;
          setActiveRun(null);
          return isStillValid();
        }
      }

      if (options.autoSelectActiveRun) {
        const inProgress = res.runs.find(
          (r) => !r.archivedAt && (r.status === 'waiting' || r.status === 'running')
        );
        if (inProgress) {
          setActiveRunId(inProgress.id);
          activeRunIdRef.current = inProgress.id;
          setActiveRun(null);
          const runDetail = await api.getRun(id, inProgress.id).catch(() => null);
          if (runDetail && isStillValid()) {
            setActiveRun(runDetail.run);
          }
        } else {
          setActiveRunId(null);
          activeRunIdRef.current = null;
          setActiveRun(null);
        }
      }
      return isStillValid();
    },
    [applyWorkflowLayoutDirection]
  );

  const syncWorkflowsAfterChange = useCallback(async () => {
    const [listRes] = await Promise.all([api.listWorkflows(), loadGlobalRuns()]);
    setWorkflows(listRes.workflows);
    setRenamingWorkflow((prev) =>
      prev && listRes.workflows.some((w) => w.id === prev.id) ? prev : null
    );

    const currentId = activeWorkflowIdRef.current;
    if (!currentId || !listRes.workflows.some((w) => w.id === currentId)) {
      clearSelection();
      setPinnedParamId(null);
      setHoveredParamId(null);
      setHoveredToolNodeId(null);
      setContextMenu(null);
      setNodePicker(null);
      setPendingTool(null);
      setEditingNode(null);
      setShowSaveModal(false);
      setInputsModalScope(null);
      setShowStartRunModal(false);
      setPendingRunIncludedNodeIds(null);
      setPreviewScopeTargetIds(null);
      lastVisitedChildByParentRef.current.clear();
      measuredByIdRef.current.clear();

      const next = listRes.workflows[0];
      const switchToken = viewSwitchGuardRef.current.begin();
      if (next) {
        const committed = await loadWorkflowById(next.id, {
          autoSelectActiveRun: true,
          switchToken,
        });
        if (committed) {
          scheduleSmartViewport('smart', { duration: 200 });
        }
      } else {
        setActiveWorkflow(null);
        activeWorkflowIdRef.current = null;
        setBlueprintStates({});
        setRuns([]);
        setActiveRunId(null);
        activeRunIdRef.current = null;
        setActiveRun(null);
      }
    }
  }, [clearSelection, loadGlobalRuns, loadWorkflowById, scheduleSmartViewport]);

  const loadInitial = useCallback(async () => {
    const [wfRes, toolRes, tplRes, allRunsRes] = await Promise.all([
      api.listWorkflows(),
      api.listTools(false),
      api.listTemplates(),
      api.listAllRuns().catch(() => ({ runs: [] as GlobalRunItem[] })),
    ]);
    setWorkflows(wfRes.workflows);
    setTools(toolRes.tools);
    setTemplates(tplRes.templates);
    setGlobalRuns(allRunsRes.runs);
    const searchParams =
      typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
    const toolRunParam = searchParams?.get('toolRun')?.trim() || '';
    if (wfRes.workflows.length > 0) {
      const wfParam = searchParams?.get('workflow')?.trim() || '';
      const runParam = searchParams?.get('run')?.trim() || '';
      const supParam = searchParams?.get('supervisor')?.trim() || '';
      const targetWf =
        (wfParam ? wfRes.workflows.find((w) => w.id === wfParam) : undefined) ||
        wfRes.workflows[0];
      if (runParam && targetWf.id === (wfParam || targetWf.id)) {
        pendingDeepLinkSupervisorRef.current = {
          runId: runParam,
          ...(supParam ? { supervisorId: supParam } : {}),
          openDrawer: Boolean(supParam),
        };
      }
      const switchToken = viewSwitchGuardRef.current.begin();
      const committed = await loadWorkflowById(targetWf.id, {
        autoSelectActiveRun: true,
        ...(runParam ? { initialRunId: runParam } : {}),
        switchToken,
      });
      if (committed) {
        scheduleSmartViewport('smart', { duration: 0, delayMs: 60 });
      }
    }
    if (toolRunParam) {
      try {
        const trRes = await api.getToolRun(toolRunParam);
        viewSwitchGuardRef.current.begin();
        setShowMemoDrawer(false);
        setShowSupervisorDrawer(false);
        clearSelection();
        setActiveToolRun(trRes.toolRun);
        activeToolRunIdRef.current = trRes.toolRun.id;
      } catch {
        // ignore missing deep-linked standalone tool run
      }
    }
  }, [clearSelection, loadWorkflowById, scheduleSmartViewport]);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  useEffect(() => {
    if (typeof document === 'undefined' || !document.fonts) return;
    let cancelled = false;
    void document.fonts.ready.then(() => {
      if (!cancelled) setFontsReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // WebSocket live updates
  useEffect(() => {
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let closed = false;

    const connect = () => {
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${protocol}//${window.location.host}/ws`);

      ws.onopen = () => {
        void loadGlobalRuns();
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data as string) as {
            type: string;
            payload?: unknown;
          };

          if (msg.type === 'tree:updated') {
            const payload = msg.payload as {
              filePath: string;
              tree: TreeViewDocument;
              stats: TreeViewStats | null;
            };
            if (payload?.filePath && payload?.tree) {
              setTreeLiveUpdate(payload);
            }
            return;
          }

          if (msg.type === 'node:state') {
            const st = msg.payload as NodeRuntimeState;
            if (st.workflowId === STANDALONE_WORKFLOW_ID && st.runId) {
              if (st.runId === activeToolRunIdRef.current) {
                setActiveToolRun((prev) => {
                  if (!prev || prev.id !== st.runId) return prev;
                  const nextStatus = st.status === 'idle' ? prev.status : st.status;
                  return {
                    ...prev,
                    name: st.resolvedTitle?.trim() || prev.name,
                    status: nextStatus,
                    endedAt:
                      nextStatus === 'success' ||
                      nextStatus === 'failed' ||
                      nextStatus === 'stopped'
                        ? st.endedAt || prev.endedAt
                        : undefined,
                    state: st,
                  };
                });
              }
              return;
            }
            if (!st.runId) {
              // Blueprint execution state changed across any workflow: refresh global list
              void loadGlobalRuns();
            }
            if (st.workflowId !== activeWorkflowIdRef.current) return;
            if (st.runId) {
              if (st.runId === activeRunIdRef.current) {
                setActiveRun((prev) =>
                  prev && prev.id === st.runId
                    ? { ...prev, states: { ...prev.states, [st.nodeId]: st } }
                    : prev
                );
              }
            } else {
              setBlueprintStates((prev) => ({ ...prev, [st.nodeId]: st }));
            }
          } else if (msg.type === 'tool-run:updated') {
            const payload = msg.payload as { toolRun: ToolRunSummary };
            setGlobalRuns((prev) => upsertStandaloneToolRun(prev, payload.toolRun));
            if (payload.toolRun.id === activeToolRunIdRef.current) {
              setActiveToolRun((prev) =>
                prev && prev.id === payload.toolRun.id
                  ? {
                      ...prev,
                      name: payload.toolRun.name,
                      status: payload.toolRun.status,
                      updatedAt: payload.toolRun.updatedAt,
                      endedAt: payload.toolRun.endedAt,
                      archivedAt: payload.toolRun.archivedAt,
                    }
                  : prev
              );
            }
          } else if (msg.type === 'tool-runs:updated') {
            const payload = msg.payload as { deletedRunId?: string } | undefined;
            if (payload?.deletedRunId) {
              setGlobalRuns((prev) => removeStandaloneToolRun(prev, payload.deletedRunId!));
              if (payload.deletedRunId === activeToolRunIdRef.current) {
                setActiveToolRun(null);
                activeToolRunIdRef.current = null;
              }
            } else {
              void loadGlobalRuns();
            }
          } else if (msg.type === 'run:updated') {
            const payload = msg.payload as {
              workflowId: string;
              run: WorkflowRunSummary;
              snapshotUpdated?: boolean;
              noteOnly?: boolean;
              note?: string;
            };
            const wf = workflowsRef.current.find((w) => w.id === payload.workflowId);
            if (wf) {
              setGlobalRuns((prev) =>
                upsertGlobalRun(prev, payload.workflowId, wf.name, payload.run)
              );
            } else {
              void loadGlobalRuns();
            }
            if (payload.workflowId !== activeWorkflowIdRef.current) return;
            setRuns((prev) => {
              const filtered = prev.filter((r) => r.id !== payload.run.id);
              return [payload.run, ...filtered].sort((a, b) =>
                b.createdAt.localeCompare(a.createdAt)
              );
            });
            if (payload.run.id === activeRunIdRef.current) {
              if (payload.snapshotUpdated && !payload.noteOnly) {
                void loadRunDetail(payload.workflowId, payload.run.id);
              } else {
                const normalizedIncomingNote =
                  payload.note !== undefined
                    ? normalizeMemoText(payload.note) || undefined
                    : undefined;
                setActiveRun((prev) =>
                  prev && prev.id === payload.run.id
                    ? {
                        ...prev,
                        status: payload.run.status,
                        name: payload.run.name,
                        updatedAt: payload.run.updatedAt,
                        endedAt: payload.run.endedAt,
                        archivedAt: payload.run.archivedAt,
                        paramOverridesByNode: payload.run.paramOverridesByNode,
                        ...(payload.noteOnly && prev.snapshot
                          ? {
                              snapshot: {
                                ...prev.snapshot,
                                ...(normalizedIncomingNote
                                  ? { note: normalizedIncomingNote }
                                  : { note: undefined }),
                              },
                            }
                          : {}),
                      }
                    : prev
                );
              }
            }
          } else if (msg.type === 'runs:updated') {
            const payload = msg.payload as {
              workflowId: string;
              deletedRunId?: string;
            };
            if (payload.deletedRunId) {
              setGlobalRuns((prev) =>
                removeGlobalRun(prev, payload.workflowId, payload.deletedRunId!)
              );
            } else {
              void loadGlobalRuns();
            }
            if (payload.workflowId !== activeWorkflowIdRef.current) return;
            if (payload.deletedRunId && payload.deletedRunId === activeRunIdRef.current) {
              setActiveRunId(null);
              setActiveRun(null);
            }
            void api.listRuns(payload.workflowId).then((res) => {
              if (activeWorkflowIdRef.current === payload.workflowId) {
                setRuns(res.runs);
              }
            });
          } else if (msg.type === 'supervisor:state') {
            const payload = msg.payload as {
              workflowId: string;
              runId: string;
              supervisorId?: string;
              state: SupervisorRuntimeState;
              sessions?: SupervisorRuntimeState[];
              activeSupervisorIds?: string[];
            };
            if (
              payload.workflowId === activeWorkflowIdRef.current &&
              payload.runId === activeRunIdRef.current
            ) {
              const sid = payload.supervisorId || payload.state.id || 'default';
              setSupervisorSessions((prev) => {
                if (payload.sessions && payload.sessions.length > 0) {
                  return payload.sessions;
                }
                const idx = prev.findIndex((s) => (s.id || 'default') === sid);
                if (idx >= 0) {
                  return prev.map((s, i) => (i === idx ? payload.state : s));
                }
                return [...prev, payload.state];
              });
              if (Array.isArray(payload.activeSupervisorIds)) {
                setActiveSupervisorIds(payload.activeSupervisorIds);
              } else {
                const isLive =
                  payload.state.status === 'watching' ||
                  payload.state.status === 'diagnosing' ||
                  payload.state.status === 'acting';
                setActiveSupervisorIds((prev) =>
                  isLive
                    ? prev.includes(sid)
                      ? prev
                      : [...prev, sid]
                    : prev.filter((id) => id !== sid)
                );
              }
              setSelectedSupervisorId((prev) => prev || sid);
              setActiveRun((prev) =>
                prev && prev.id === payload.runId
                  ? {
                      ...prev,
                      supervisor: payload.state,
                      ...(payload.sessions ? { supervisors: payload.sessions } : {}),
                    }
                  : prev
              );
            }
          } else if (msg.type === 'supervisor:event') {
            const payload = msg.payload as {
              workflowId: string;
              runId: string;
              supervisorId?: string;
              event: SupervisorEvent;
            };
            if (
              payload.workflowId === activeWorkflowIdRef.current &&
              payload.runId === activeRunIdRef.current
            ) {
              const sid = payload.supervisorId || 'default';
              setSupervisorEventsById((prev) => {
                const existing = prev[sid] || [];
                if (existing.some((e) => e.id === payload.event.id)) return prev;
                return {
                  ...prev,
                  [sid]: [...existing, payload.event],
                };
              });
            }
          } else if (msg.type === 'tools:updated') {
            void loadTools();
          } else if (msg.type === 'workflow:updated') {
            const payload = msg.payload as {
              workflowId: string;
              name?: string;
              note?: string;
              noteOnly?: boolean;
            };
            if (payload.name !== undefined || payload.note !== undefined) {
              const normalizedNote =
                payload.note !== undefined
                  ? normalizeMemoText(payload.note) || undefined
                  : undefined;
              setWorkflows((prev) =>
                prev.map((w) =>
                  w.id === payload.workflowId
                    ? {
                        ...w,
                        ...(payload.name !== undefined ? { name: payload.name } : {}),
                        ...(payload.note !== undefined ? { note: normalizedNote } : {}),
                      }
                    : w
                )
              );
              if (payload.name !== undefined) {
                setGlobalRuns((prev) =>
                  renameWorkflowInGlobalRuns(prev, payload.workflowId, payload.name!)
                );
              }
              if (payload.noteOnly) {
                setActiveWorkflow((prev) =>
                  prev && prev.id === payload.workflowId
                    ? { ...prev, note: normalizedNote }
                    : prev
                );
                return;
              }
            }
            if (payload.workflowId === activeWorkflowIdRef.current) {
              void loadWorkflowById(payload.workflowId);
            }
            void loadGlobalRuns();
          } else if (msg.type === 'workflows:updated') {
            const payload = msg.payload as { deletedId?: string } | undefined;
            if (payload?.deletedId) {
              setGlobalRuns((prev) => removeWorkflowGlobalRuns(prev, payload.deletedId!));
              if (deletingWorkflowIdRef.current === payload.deletedId) {
                return;
              }
            }
            void syncWorkflowsAfterChange();
          }
        } catch {
          // ignore malformed messages
        }
      };

      ws.onclose = () => {
        if (!closed) {
          reconnectTimer = window.setTimeout(connect, 1500);
        }
      };
    };

    connect();

    return () => {
      closed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [loadGlobalRuns, loadRunDetail, loadTools, loadWorkflowById, syncWorkflowsAfterChange]);

  // Prune stale selected & collapsed node IDs whenever the displayed workflow node list updates
  useEffect(() => {
    syncWorkflowCollapsedState(displayWorkflow, activeRunId);
    if (!displayWorkflow) {
      setSelectedNodeIds((prev) => (prev.size === 0 ? prev : new Set()));
      return;
    }
    const existingIds = new Set(displayWorkflow.nodes.map((n) => n.id));
    setSelectedNodeIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (existingIds.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [displayWorkflow, activeRunId, syncWorkflowCollapsedState]);

  const handleToggleCollapseNode = useCallback(
    (nodeId: string) => {
      if (!displayWorkflow) return;
      const hasChild = displayWorkflow.nodes.some((n) => n.parentId === nodeId);
      if (!hasChild) return;

      const currentFlowNode = graphNodesRef.current.find((n) => n.id === nodeId);
      if (currentFlowNode) {
        pendingCollapseAnchorRef.current = {
          nodeId,
          x: currentFlowNode.position.x,
          y: currentFlowNode.position.y,
        };
      }

      const wasCollapsed = collapsedNodeIdsRef.current.has(nodeId);
      const nextCollapsed = toggleNodeCollapsed(collapsedNodeIdsRef.current, nodeId);
      collapsedNodeIdsRef.current = nextCollapsed;
      setCollapsedNodeIds(nextCollapsed);
      writeCollapsedNodesPreference(
        getCollapsedScopeKey(displayWorkflow.id, activeRunIdRef.current),
        nextCollapsed
      );

      if (!wasCollapsed) {
        const hiddenIds = getDescendantNodeIds(displayWorkflow, nodeId);
        if (hiddenIds.size > 0) {
          setSelectedNodeIds((prev) => {
            let changed = false;
            const next = new Set<string>();
            for (const id of prev) {
              if (hiddenIds.has(id)) {
                changed = true;
              } else {
                next.add(id);
              }
            }
            return changed ? next : prev;
          });
          setHoveredToolNodeId((prev) => (prev && hiddenIds.has(prev) ? null : prev));
          if (hoveredNodeIdRef.current && hiddenIds.has(hoveredNodeIdRef.current)) {
            hoveredNodeIdRef.current = null;
          }
          setContextMenu((prev) => (prev && hiddenIds.has(prev.node.id) ? null : prev));
          setNodePicker((prev) => (prev && hiddenIds.has(prev.node.id) ? null : prev));
        }
      }
    },
    [displayWorkflow]
  );

  const expandParentBranch = useCallback((doc: WorkflowDocument, parentId: string) => {
    const { next, changed } = expandNodeAndAncestors(doc, collapsedNodeIdsRef.current, parentId);
    if (!changed) return;
    collapsedNodeIdsRef.current = next;
    setCollapsedNodeIds(next);
    writeCollapsedNodesPreference(
      getCollapsedScopeKey(doc.id, activeRunIdRef.current),
      next
    );
  }, []);

  const expandAncestorsForNode = useCallback(
    (nodeId: string): boolean => {
      if (!displayWorkflow) return false;
      const { next, changed } = expandAncestorsOfNode(
        displayWorkflow,
        collapsedNodeIdsRef.current,
        nodeId
      );
      if (!changed) return false;
      collapsedNodeIdsRef.current = next;
      setCollapsedNodeIds(next);
      writeCollapsedNodesPreference(
        getCollapsedScopeKey(displayWorkflow.id, activeRunIdRef.current),
        next
      );
      return true;
    },
    [displayWorkflow]
  );

  const handleOpenMenu = useCallback(
    (node: WorkflowNode, x: number, y: number) => {
      const { isMultiSelect, shouldClearSelection } = resolveContextMenuSelection(
        selectedNodeIdsRef.current,
        node.id
      );
      if (shouldClearSelection) {
        clearSelection();
      }
      setNodePicker(null);
      setContextMenu({
        node,
        x,
        y,
        isMultiSelect,
        openedAt: Date.now(),
      });
    },
    [clearSelection]
  );

  const handleOpenPicker = useCallback(
    (
      node: WorkflowNode,
      explicitAnchorRect?: PickerAnchorRect,
      mode: 'add' | 'quick-run' = 'add'
    ) => {
      if (shouldClearSelectionOnOpenPicker(selectedNodeIdsRef.current)) {
        clearSelection();
      }
      setContextMenu(null);

      let anchorRect = explicitAnchorRect;
      if (!anchorRect) {
        const nodeEl = document.querySelector<HTMLElement>(
          `.mind-node[data-node-id="${CSS.escape(node.id)}"]`
        );
        if (nodeEl) {
          const rect = nodeEl.getBoundingClientRect();
          anchorRect = {
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
          };
        }
      }

      const x = anchorRect ? anchorRect.right + 12 : window.innerWidth / 2 - 140;
      const y = anchorRect ? anchorRect.top : window.innerHeight / 2 - 160;
      setNodePicker({
        node,
        x,
        y,
        anchorRect,
        mode,
        openedAt: Date.now(),
      });
    },
    [clearSelection]
  );

  const handleOpenExternal = useCallback((url: string) => {
    window.open(url, '_blank', 'noopener,noreferrer');
  }, []);

  const handleOpenTreeView = useCallback(
    (node: WorkflowNode) => {
      const wfId = activeWorkflowIdRef.current;
      if (!wfId) return;
      const runtime = states[node.id];
      const manifest = node.toolId ? toolsById.get(node.toolId) : undefined;
      const title = runtime?.resolvedTitle || node.resolvedTitle || node.title || '导图视图';
      setTreeModalTarget({
        workflowId: wfId,
        nodeId: node.id,
        runId: activeRunIdRef.current || undefined,
        title,
        selectable: Boolean(manifest?.treeViewSelectable),
        editable: Boolean(manifest?.treeViewEditable),
      });
    },
    [states, toolsById]
  );

  const handleCreateAndStartRun = useCallback(
    async (
      payload: {
        name?: string;
        inputs?: Record<string, unknown>;
        paramOverridesByNode?: Record<string, Record<string, unknown>>;
        includedNodeIds?: string[];
        targetNodeIds?: string[];
        supervisor?: Partial<SupervisorConfig>;
      } = {}
    ) => {
      const wfId = activeWorkflowIdRef.current;
      if (!wfId || startingRunRef.current) return;
      startingRunRef.current = true;
      try {
        const res = await api.createRun(wfId, {
          name: payload.name,
          inputs: payload.inputs,
          paramOverridesByNode: payload.paramOverridesByNode,
          ...(payload.includedNodeIds && payload.includedNodeIds.length > 0
            ? { includedNodeIds: payload.includedNodeIds }
            : {}),
          ...(payload.targetNodeIds && payload.targetNodeIds.length > 0
            ? { targetNodeIds: payload.targetNodeIds }
            : {}),
          ...(payload.supervisor ? { supervisor: payload.supervisor } : {}),
          start: true,
        });
        const createdSummary: WorkflowRunSummary = {
          id: res.run.id,
          workflowId: res.run.workflowId,
          name: res.run.name,
          status: res.run.status,
          inputs: res.run.inputs,
          ...(res.run.paramOverridesByNode
            ? { paramOverridesByNode: res.run.paramOverridesByNode }
            : {}),
          ...(res.run.includedNodeIds?.length
            ? { includedNodeIds: res.run.includedNodeIds }
            : {}),
          createdAt: res.run.createdAt,
          updatedAt: res.run.updatedAt,
          startedAt: res.run.startedAt,
          endedAt: res.run.endedAt,
        };
        const wfName =
          workflowsRef.current.find((w) => w.id === wfId)?.name || '';
        if (wfName) {
          setGlobalRuns((prev) => upsertGlobalRun(prev, wfId, wfName, createdSummary));
        } else {
          void loadGlobalRuns();
        }
        setPendingRunIncludedNodeIds(null);
        setPendingRunTargetNodeIds(null);
        setPendingRunSupervise(false);
        setPreviewScopeTargetIds(null);
        if (activeWorkflowIdRef.current === wfId) {
          viewSwitchGuardRef.current.begin();
          setRuns((prev) => {
            const filtered = prev.filter((r) => r.id !== res.run.id);
            return [createdSummary, ...filtered];
          });
          setActiveRunId(res.run.id);
          activeRunIdRef.current = res.run.id;
          setActiveRun(res.run);
          const startedSup = res.supervisor || res.run.supervisor;
          if (startedSup) {
            const sid = startedSup.id || 'default';
            setSupervisorSessions(res.run.supervisors || [startedSup]);
            setActiveSupervisorIds([sid]);
            setSelectedSupervisorId(sid);
            setShowSupervisorDrawer(true);
          }
        }
      } finally {
        startingRunRef.current = false;
      }
    },
    [loadGlobalRuns]
  );

  const blueprintAutoNodeIds = useMemo(
    () => new Set(resolveDefaultAutoExecutionScope(activeWorkflow, 'root')),
    [activeWorkflow]
  );

  const blueprintRequiredInputs = useMemo(
    () =>
      analyzeWorkflowRequiredInputs(activeWorkflow, toolsById, blueprintStates, false, {
        includedNodeIds: blueprintAutoNodeIds,
      }),
    [activeWorkflow, toolsById, blueprintStates, blueprintAutoNodeIds]
  );

  const startRunScopeSet = useMemo(
    () =>
      pendingRunIncludedNodeIds
        ? new Set(pendingRunIncludedNodeIds)
        : blueprintAutoNodeIds,
    [pendingRunIncludedNodeIds, blueprintAutoNodeIds]
  );

  const startRunRequiredInputs = useMemo(
    () =>
      analyzeWorkflowRequiredInputs(activeWorkflow, toolsById, blueprintStates, false, {
        includedNodeIds: startRunScopeSet,
      }),
    [activeWorkflow, toolsById, blueprintStates, startRunScopeSet]
  );

  const requiredInputs = useMemo(
    () => analyzeWorkflowRequiredInputs(displayWorkflow, toolsById, states, Boolean(activeRunId)),
    [displayWorkflow, toolsById, states, activeRunId]
  );

  const rootDisplayParams = useMemo(
    () =>
      buildRootDisplayParams(
        displayWorkflow,
        toolsById,
        requiredInputs,
        activeRunId ? activeRun : null
      ),
    [displayWorkflow, toolsById, requiredInputs, activeRunId, activeRun]
  );

  useEffect(() => {
    const validIds = new Set(rootDisplayParams.map((p) => p.id));
    setPinnedParamId((prev) => (prev && validIds.has(prev) ? prev : null));
    setHoveredParamId((prev) => (prev && validIds.has(prev) ? prev : null));
  }, [rootDisplayParams]);

  const inputConsumersByKey = useMemo(() => {
    const map: Record<string, RootDisplayParamConsumer[]> = {};
    for (const item of startRunRequiredInputs.inputs) {
      map[item.field.key] = getUniqueConsumerNodes(item.usedByNodes);
    }
    return map;
  }, [startRunRequiredInputs.inputs]);

  const handleTriggerNewRun = useCallback(() => {
    if (!activeWorkflow) return;
    const hasToolNodes = activeWorkflow.nodes.some((n) => n.kind === 'tool');
    if (hasToolNodes && blueprintAutoNodeIds.size === 0) {
      showToast('全部节点均为手动节点，可右键节点选择“仅执行此链路”');
      return;
    }
    setPendingRunIncludedNodeIds(null);
    setPendingRunTargetNodeIds(null);
    setPendingRunSupervise(false);
    if (blueprintRequiredInputs.totalCount > 0) {
      setShowStartRunModal(true);
      return;
    }
    void handleCreateAndStartRun();
  }, [
    activeWorkflow,
    blueprintAutoNodeIds.size,
    blueprintRequiredInputs.totalCount,
    handleCreateAndStartRun,
    showToast,
  ]);

  const handleStartScopedRun = useCallback(
    (targetNodeIds?: string[]) => {
      if (!activeWorkflow) return;
      const rawIds =
        targetNodeIds && targetNodeIds.length > 0
          ? targetNodeIds
          : Array.from(selectedNodeIdsRef.current);
      const scope = resolveSelectionExecutionScope(activeWorkflow, rawIds);
      if (scope.includedNodeIds.length === 0) {
        showToast('所选节点仅存在于当前轮次快照中');
        return;
      }
      const scopedRequired = analyzeWorkflowRequiredInputs(
        activeWorkflow,
        toolsById,
        blueprintStates,
        false,
        { includedNodeIds: new Set(scope.includedNodeIds) }
      );
      setPreviewScopeTargetIds(null);
      if (scopedRequired.totalCount > 0) {
        setPendingRunIncludedNodeIds(scope.includedNodeIds);
        setPendingRunTargetNodeIds(rawIds);
        setPendingRunSupervise(false);
        setShowStartRunModal(true);
        return;
      }
      clearSelection();
      void handleCreateAndStartRun({
        includedNodeIds: scope.includedNodeIds,
        targetNodeIds: rawIds,
      });
    },
    [
      activeWorkflow,
      toolsById,
      blueprintStates,
      clearSelection,
      handleCreateAndStartRun,
      showToast,
    ]
  );

  const handleRunScope = useCallback(
    async (targetNodeIds?: string[]) => {
      const wfId = activeWorkflowIdRef.current;
      if (!wfId || !displayWorkflow) return;
      const rawIds =
        targetNodeIds && targetNodeIds.length > 0
          ? targetNodeIds
          : Array.from(selectedNodeIdsRef.current);
      const runId = activeRunIdRef.current;
      setPreviewScopeTargetIds(null);

      if (!runId) {
        handleStartScopedRun(rawIds);
        return;
      }

      const scope = resolveSelectionExecutionScope(displayWorkflow, rawIds);
      if (scope.includedNodeIds.length === 0) return;

      clearSelection();
      await api.runRun(wfId, runId, {
        includedNodeIds: scope.includedNodeIds,
        reuseCompletedNodeIds: scope.autoAncestorIds,
      });
    },
    [displayWorkflow, handleStartScopedRun, clearSelection]
  );

  const handleSuperviseScope = useCallback(
    async (targetNodeIds?: string[]) => {
      const wfId = activeWorkflowIdRef.current;
      if (!wfId || !displayWorkflow || !activeWorkflow) return;
      const rawIds =
        targetNodeIds && targetNodeIds.length > 0
          ? targetNodeIds
          : Array.from(selectedNodeIdsRef.current).filter((id) => {
              const n = displayWorkflow.nodes.find((node) => node.id === id);
              return Boolean(n && n.kind === 'tool');
            });
      const runId = activeRunIdRef.current;
      setPreviewScopeTargetIds(null);

      try {
        if (!runId) {
          if (rawIds.length === 0) {
            if (blueprintRequiredInputs.totalCount > 0) {
              setPendingRunIncludedNodeIds(null);
              setPendingRunTargetNodeIds(null);
              setPendingRunSupervise(true);
              setShowStartRunModal(true);
              return;
            }
            await handleCreateAndStartRun({ supervisor: { enabled: true } });
            return;
          }
          const scope = resolveSelectionExecutionScope(activeWorkflow, rawIds);
          if (scope.includedNodeIds.length === 0) {
            showToast('所选节点仅存在于当前轮次快照中');
            return;
          }
          const scopedRequired = analyzeWorkflowRequiredInputs(
            activeWorkflow,
            toolsById,
            blueprintStates,
            false,
            { includedNodeIds: new Set(scope.includedNodeIds) }
          );
          if (scopedRequired.totalCount > 0) {
            setPendingRunIncludedNodeIds(scope.includedNodeIds);
            setPendingRunTargetNodeIds(rawIds);
            setPendingRunSupervise(true);
            setShowStartRunModal(true);
            return;
          }
          clearSelection();
          await handleCreateAndStartRun({
            includedNodeIds: scope.includedNodeIds,
            targetNodeIds: rawIds,
            supervisor: { enabled: true },
          });
          return;
        }

        const scope =
          rawIds.length > 0
            ? resolveSelectionExecutionScope(displayWorkflow, rawIds)
            : {
                includedNodeIds: resolveDefaultAutoExecutionScope(displayWorkflow, 'root'),
                explicitNodeIds: [],
                autoAncestorIds: [],
              };
        if (scope.includedNodeIds.length === 0) return;

        clearSelection();
        const res = await api.runRun(wfId, runId, {
          includedNodeIds: scope.includedNodeIds,
          reuseCompletedNodeIds: scope.autoAncestorIds,
          ...(rawIds.length > 0 ? { targetNodeIds: rawIds } : {}),
          supervisor: { enabled: true },
        });
        if (res.supervisor) {
          const sid = res.supervisor.id || 'default';
          setSupervisorSessions((prev) =>
            prev.some((s) => (s.id || 'default') === sid) ? prev : [...prev, res.supervisor!]
          );
          setActiveSupervisorIds((prev) => (prev.includes(sid) ? prev : [...prev, sid]));
          setSelectedSupervisorId(sid);
          setShowMemoDrawer(false);
          setShowSupervisorDrawer(true);
          void api
            .getRunSupervisor(wfId, runId, sid)
            .then((loaded) => {
              if (loaded.sessions) setSupervisorSessions(loaded.sessions);
              if (loaded.activeSupervisorIds) setActiveSupervisorIds(loaded.activeSupervisorIds);
              setSupervisorEventsById((prev) => ({ ...prev, [sid]: loaded.events }));
            })
            .catch(() => {});
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    },
    [
      activeWorkflow,
      displayWorkflow,
      blueprintRequiredInputs.totalCount,
      blueprintStates,
      toolsById,
      clearSelection,
      handleCreateAndStartRun,
      showToast,
    ]
  );

  const handleRunNode = useCallback(
    async (nodeId: string) => {
      const wfId = activeWorkflowIdRef.current;
      if (!wfId) return;
      selectSingleNode(nodeId);
      const runId = activeRunIdRef.current;
      if (runId) {
        await api.runRunNode(wfId, runId, nodeId);
      } else {
        await api.runNode(wfId, nodeId);
      }
    },
    [selectSingleNode]
  );

  const handleContinueNode = useCallback(
    async (nodeId: string) => {
      const wfId = activeWorkflowIdRef.current;
      if (!wfId) return;
      selectSingleNode(nodeId);
      const runId = activeRunIdRef.current;
      if (runId) {
        await api.continueRunNode(wfId, runId, nodeId);
      } else {
        await api.continueNode(wfId, nodeId);
      }
    },
    [selectSingleNode]
  );

  const handleStopNode = useCallback(async (nodeId: string) => {
    const wfId = activeWorkflowIdRef.current;
    if (!wfId) return;
    const runId = activeRunIdRef.current;
    if (runId) {
      await api.stopRunNode(wfId, runId, nodeId);
    } else {
      await api.stopNode(wfId, nodeId);
    }
  }, []);

  const handleFollowUpNode = useCallback(
    async (
      nodeId: string,
      input: string,
      options?: { targetTreeNode?: TreeFollowUpTarget; continueOnSuccess?: boolean }
    ) => {
      const wfId = activeWorkflowIdRef.current;
      if (!wfId) return;
      const runId = activeRunIdRef.current;
      if (runId) {
        await api.followUpRunNode(wfId, runId, nodeId, input, options);
      } else {
        await api.followUpNode(wfId, nodeId, input, options);
      }
    },
    []
  );

  const handleStopActive = useCallback(async () => {
    const wfId = activeWorkflowIdRef.current;
    if (!wfId) return;
    const runId = activeRunIdRef.current;
    if (runId) {
      await api.stopRun(wfId, runId);
    } else {
      await api.stopWorkflow(wfId);
    }
  }, []);

  const executeCleanup = useCallback(
    async (
      wfId: string,
      runId: string | null,
      options: { nodeIds?: string[]; force?: boolean } = {}
    ) => {
      const res = runId
        ? await api.cleanupRun(wfId, runId, options)
        : await api.cleanupWorkflow(wfId, options);

      if (wfId === activeWorkflowIdRef.current) {
        if (runId && activeRunIdRef.current === runId) {
          setActiveRun((prev) =>
            prev ? { ...prev, states: { ...prev.states, ...res.states } } : prev
          );
        } else if (!runId) {
          setBlueprintStates((prev) => ({ ...prev, ...res.states }));
        }
      }
      void loadGlobalRuns();

      if (res.needsForce && !options.force) {
        setCleanupConfirm({
          title: '确认强制清理',
          blockedNodes: res.blockedNodes,
          failedNodes: res.failedNodes,
          confirmLabel: '强制清理',
          onConfirmForce: () => executeCleanup(wfId, runId, { ...options, force: true }),
        });
        return;
      }

      if (res.failedNodes.length > 0) {
        showToast(res.failedNodes[0].error || '清理失败');
        return;
      }

      if (res.cleanedNodeIds.length > 0) {
        showToast(`已清理 ${res.cleanedNodeIds.length} 项`);
      } else {
        showToast('已清理');
      }
    },
    [loadGlobalRuns, showToast]
  );

  const handleCleanupActive = useCallback(async () => {
    const wfId = activeWorkflowIdRef.current;
    if (!wfId) return;
    await executeCleanup(wfId, activeRunIdRef.current);
  }, [executeCleanup]);

  const handleCleanupNode = useCallback(
    async (nodeId: string) => {
      const wfId = activeWorkflowIdRef.current;
      if (!wfId) return;
      await executeCleanup(wfId, activeRunIdRef.current, { nodeIds: [nodeId] });
    },
    [executeCleanup]
  );

  const applyUpdatedRun = useCallback((updatedRun: WorkflowRun) => {
    if (
      activeWorkflowIdRef.current === updatedRun.workflowId &&
      activeRunIdRef.current === updatedRun.id
    ) {
      setActiveRun(updatedRun);
    }
    if (activeWorkflowIdRef.current === updatedRun.workflowId) {
      setRuns((prev) =>
        prev.map((r) =>
          r.id === updatedRun.id
            ? {
                ...r,
                name: updatedRun.name,
                status: updatedRun.status,
                inputs: updatedRun.inputs,
                paramOverridesByNode: updatedRun.paramOverridesByNode,
                updatedAt: updatedRun.updatedAt,
                endedAt: updatedRun.endedAt,
                archivedAt: updatedRun.archivedAt,
              }
            : r
        )
      );
    }
  }, []);

  const handleOpenNodeSupervisor = useCallback((node: WorkflowNode) => {
    setNodeSupervisorTarget(node);
  }, []);

  const handleClickNodeSupervisorBadge = useCallback(
    (node: WorkflowNode) => {
      const runId = activeRunIdRef.current;
      if (runId) {
        const matching = supervisorSessions.filter((s) => s.anchorNodeId === node.id);
        if (matching.length > 0) {
          const live = matching.filter((s) =>
            activeSupervisorIds.includes(s.id || 'default')
          );
          const chosen = live[live.length - 1] || matching[matching.length - 1];
          const sid = chosen.id || 'default';
          handleSelectSupervisorSession(sid);
          setShowMemoDrawer(false);
          setShowSupervisorDrawer(true);
          return;
        }
      }
      setNodeSupervisorTarget(node);
    },
    [supervisorSessions, activeSupervisorIds, handleSelectSupervisorSession]
  );

  const handleSaveNodeSupervisor = useCallback(
    async (node: WorkflowNode, config: Partial<SupervisorConfig>) => {
      const wfId = activeWorkflowIdRef.current;
      if (!wfId) return;
      const runId = activeRunIdRef.current;
      if (runId) {
        const res = await api.updateRunNode(wfId, runId, node.id, {
          supervisor: config,
          startSupervisor: true,
        });
        applyUpdatedRun(res.run);
        if (res.sessions) {
          setSupervisorSessions(res.sessions);
        } else if (res.supervisor) {
          const sid = res.supervisor.id || 'default';
          setSupervisorSessions((prev) =>
            prev.some((s) => (s.id || 'default') === sid) ? prev : [...prev, res.supervisor!]
          );
        }
        if (res.activeSupervisorIds) {
          setActiveSupervisorIds(res.activeSupervisorIds);
        } else if (res.supervisor) {
          const sid = res.supervisor.id || 'default';
          setActiveSupervisorIds((prev) => (prev.includes(sid) ? prev : [...prev, sid]));
        }
        if (res.supervisor) {
          const sid = res.supervisor.id || 'default';
          setSelectedSupervisorId(sid);
          setShowMemoDrawer(false);
          setShowSupervisorDrawer(true);
          void api
            .getRunSupervisor(wfId, runId, sid)
            .then((loaded) => {
              setSupervisorEventsById((prev) => ({ ...prev, [sid]: loaded.events }));
            })
            .catch(() => {});
        }
      } else {
        const res = await api.updateNode(wfId, node.id, { supervisor: config });
        setActiveWorkflow(res.workflow);
      }
    },
    [applyUpdatedRun]
  );

  const handleRemoveNodeSupervisor = useCallback(
    async (node: WorkflowNode) => {
      const wfId = activeWorkflowIdRef.current;
      if (!wfId) return;
      const runId = activeRunIdRef.current;
      if (runId) {
        const res = await api.updateRunNode(wfId, runId, node.id, { supervisor: null });
        applyUpdatedRun(res.run);
        if (res.sessions) setSupervisorSessions(res.sessions);
        if (res.activeSupervisorIds) setActiveSupervisorIds(res.activeSupervisorIds);
      } else {
        const res = await api.updateNode(wfId, node.id, { supervisor: null });
        setActiveWorkflow(res.workflow);
      }
    },
    [applyUpdatedRun]
  );

  const applyDeletedWorkflow = useCallback((workflow: WorkflowDocument) => {
    setActiveWorkflow(workflow);
    const remainingIds = new Set(workflow.nodes.map((n) => n.id));
    setSelectedNodeIds((prev) => {
      const next = new Set<string>();
      for (const id of prev) {
        if (remainingIds.has(id)) next.add(id);
      }
      return next;
    });
  }, []);

  const applyDeletedRun = useCallback(
    (updatedRun: WorkflowRun) => {
      applyUpdatedRun(updatedRun);
      const remainingIds = new Set((updatedRun.snapshot?.nodes || []).map((n) => n.id));
      if (remainingIds.size > 0) {
        setSelectedNodeIds((prev) => {
          const next = new Set<string>();
          for (const id of prev) {
            if (remainingIds.has(id)) next.add(id);
          }
          return next;
        });
      }
    },
    [applyUpdatedRun]
  );

  const handleDeleteNode = useCallback(
    async (nodeId: string) => {
      const wfId = activeWorkflowIdRef.current;
      if (!wfId) return;
      const runId = activeRunIdRef.current;
      try {
        if (runId) {
          const res = await api.deleteRunNode(wfId, runId, nodeId, { cleanup: true, force: false });
          applyDeletedRun(res.run);
        } else {
          const res = await api.deleteNode(wfId, nodeId, { cleanup: true, force: false });
          applyDeletedWorkflow(res.workflow);
        }
      } catch (err) {
        if (err instanceof CleanupConflictError) {
          setCleanupConfirm({
            title: err.needsForce ? '确认强制清理' : '清理失败',
            blockedNodes: err.blockedNodes,
            failedNodes: err.failedNodes,
            confirmLabel: '强制清理并删除',
            skipLabel: '仅删除节点',
            onConfirmForce: err.needsForce
              ? async () => {
                  if (runId) {
                    const res = await api.deleteRunNode(wfId, runId, nodeId, {
                      cleanup: true,
                      force: true,
                    });
                    applyDeletedRun(res.run);
                  } else {
                    const res = await api.deleteNode(wfId, nodeId, { cleanup: true, force: true });
                    applyDeletedWorkflow(res.workflow);
                  }
                }
              : undefined,
            onSkipCleanup: async () => {
              if (runId) {
                const res = await api.deleteRunNode(wfId, runId, nodeId, { cleanup: false });
                applyDeletedRun(res.run);
              } else {
                const res = await api.deleteNode(wfId, nodeId, { cleanup: false });
                applyDeletedWorkflow(res.workflow);
              }
            },
          });
          return;
        }
        showToast(err instanceof Error ? err.message : String(err));
      }
    },
    [applyDeletedRun, applyDeletedWorkflow, showToast]
  );

  const handleBatchDeleteNodes = useCallback(
    async (nodeIds: Iterable<string>) => {
      const wfId = activeWorkflowIdRef.current;
      if (!wfId) return;
      const runId = activeRunIdRef.current;
      const ids = Array.from(nodeIds).filter((id) => id !== 'root');
      if (ids.length === 0) return;

      const applyBatchDeletedIds = (deletedIds: string[]) => {
        const deletedSet = new Set(deletedIds);
        setSelectedNodeIds((prev) => {
          const next = new Set<string>();
          for (const id of prev) {
            if (!deletedSet.has(id)) next.add(id);
          }
          return next;
        });
        if (deletedIds.length > 0) {
          showToast(`已删除 ${deletedIds.length} 个节点`);
        }
      };

      try {
        if (runId) {
          const res = await api.batchDeleteRunNodes(wfId, runId, ids, {
            cleanup: true,
            force: false,
          });
          applyUpdatedRun(res.run);
          applyBatchDeletedIds(res.deletedIds);
        } else {
          const res = await api.batchDeleteNodes(wfId, ids, { cleanup: true, force: false });
          setActiveWorkflow(res.workflow);
          applyBatchDeletedIds(res.deletedIds);
        }
      } catch (err) {
        if (err instanceof CleanupConflictError) {
          setCleanupConfirm({
            title: err.needsForce ? '确认强制清理' : '清理失败',
            blockedNodes: err.blockedNodes,
            failedNodes: err.failedNodes,
            confirmLabel: '强制清理并删除',
            skipLabel: '仅删除节点',
            onConfirmForce: err.needsForce
              ? async () => {
                  if (runId) {
                    const res = await api.batchDeleteRunNodes(wfId, runId, ids, {
                      cleanup: true,
                      force: true,
                    });
                    applyUpdatedRun(res.run);
                    applyBatchDeletedIds(res.deletedIds);
                  } else {
                    const res = await api.batchDeleteNodes(wfId, ids, {
                      cleanup: true,
                      force: true,
                    });
                    setActiveWorkflow(res.workflow);
                    applyBatchDeletedIds(res.deletedIds);
                  }
                }
              : undefined,
            onSkipCleanup: async () => {
              if (runId) {
                const res = await api.batchDeleteRunNodes(wfId, runId, ids, { cleanup: false });
                applyUpdatedRun(res.run);
                applyBatchDeletedIds(res.deletedIds);
              } else {
                const res = await api.batchDeleteNodes(wfId, ids, { cleanup: false });
                setActiveWorkflow(res.workflow);
                applyBatchDeletedIds(res.deletedIds);
              }
            },
          });
          return;
        }
        showToast(err instanceof Error ? err.message : String(err));
      }
    },
    [applyUpdatedRun, showToast]
  );

  const handleCopyNodes = useCallback(
    (nodeIds?: Iterable<string>) => {
      if (!displayWorkflow) return false;
      const targetIds = nodeIds ? Array.from(nodeIds) : Array.from(selectedNodeIdsRef.current);
      const envelope = buildClipboardEnvelope(displayWorkflow, targetIds);
      if (!envelope) return false;
      setClipboard(envelope);
      clipboardRef.current = envelope;
      writeClipboardStorage(envelope);
      writeSystemClipboard(envelope);
      showToast(`已复制 ${envelope.nodes.length} 个节点`);
      return true;
    },
    [displayWorkflow, showToast]
  );

  const handleCutNodes = useCallback(
    async (nodeIds?: Iterable<string>) => {
      if (!displayWorkflow) return;
      const targetIds = nodeIds ? Array.from(nodeIds) : Array.from(selectedNodeIdsRef.current);
      const envelope = buildClipboardEnvelope(displayWorkflow, targetIds);
      if (!envelope) return;
      setClipboard(envelope);
      clipboardRef.current = envelope;
      writeClipboardStorage(envelope);
      writeSystemClipboard(envelope);

      const runId = activeRunIdRef.current;
      if (runId) {
        const res = await api.batchDeleteRunNodes(
          displayWorkflow.id,
          runId,
          envelope.nodes.map((n) => n.id)
        );
        applyUpdatedRun(res.run);
      } else {
        const res = await api.batchDeleteNodes(
          displayWorkflow.id,
          envelope.nodes.map((n) => n.id)
        );
        setActiveWorkflow(res.workflow);
      }
      clearSelection();
      showToast(`已剪切 ${envelope.nodes.length} 个节点`);
    },
    [applyUpdatedRun, displayWorkflow, clearSelection, showToast]
  );

  const handlePasteNodes = useCallback(
    async (explicitTargetParentId?: string, overrideEnvelope?: NodeClipboardEnvelope | null) => {
      if (!displayWorkflow) return;
      const envelope = overrideEnvelope || clipboardRef.current || readClipboardStorage();
      if (!envelope || envelope.nodes.length === 0) return;

      const targetParentId =
        explicitTargetParentId ||
        resolvePasteTargetParentId(displayWorkflow, selectedNodeIdsRef.current);
      if (!targetParentId) return;

      const runId = activeRunIdRef.current;
      if (runId) {
        const res = await api.pasteRunNodes(displayWorkflow.id, runId, {
          parentId: targetParentId,
          nodes: envelope.nodes,
        });
        const nextDoc = resolveDisplayedWorkflow(activeWorkflow, runId, res.run);
        if (nextDoc) {
          expandParentBranch(nextDoc, targetParentId);
        }
        applyUpdatedRun(res.run);
        if (res.pastedRootIds.length > 0) {
          setSelectedNodeIds(new Set(res.pastedRootIds));
        }
        showToast(`已粘贴 ${res.pastedNodes.length} 个节点`);
      } else {
        const res = await api.pasteNodes(displayWorkflow.id, {
          parentId: targetParentId,
          nodes: envelope.nodes,
        });
        expandParentBranch(res.workflow, targetParentId);
        setActiveWorkflow(res.workflow);
        if (res.pastedRootIds.length > 0) {
          setSelectedNodeIds(new Set(res.pastedRootIds));
        }
        showToast(`已粘贴 ${res.pastedNodes.length} 个节点`);
      }
    },
    [activeWorkflow, applyUpdatedRun, displayWorkflow, expandParentBranch, showToast]
  );

  const handleTogglePauseAfter = useCallback(
    async (node: WorkflowNode) => {
      const wfId = activeWorkflowIdRef.current;
      if (!wfId || node.kind !== 'tool') return;
      const runId = activeRunIdRef.current;
      if (runId) {
        const res = await api.updateRunNode(wfId, runId, node.id, {
          pauseAfter: !node.pauseAfter,
        });
        applyUpdatedRun(res.run);
      } else {
        const res = await api.updateNode(wfId, node.id, {
          pauseAfter: !node.pauseAfter,
        });
        setActiveWorkflow(res.workflow);
      }
    },
    [applyUpdatedRun]
  );

  const handleToggleManualOnly = useCallback(
    async (node?: WorkflowNode) => {
      const wfId = activeWorkflowIdRef.current;
      if (!wfId || !displayWorkflow) return;
      const runId = activeRunIdRef.current;
      if (node) {
        if (node.kind !== 'tool') return;
        const nextManual = !node.manualOnly;
        if (runId) {
          const res = await api.updateRunNode(wfId, runId, node.id, {
            manualOnly: nextManual,
          });
          applyUpdatedRun(res.run);
        } else {
          const res = await api.updateNode(wfId, node.id, {
            manualOnly: nextManual,
          });
          setActiveWorkflow(res.workflow);
        }
        return;
      }

      const targetNodes = displayWorkflow.nodes.filter(
        (n) => n.kind === 'tool' && selectedNodeIdsRef.current.has(n.id)
      );
      if (targetNodes.length === 0) return;
      const allManual = targetNodes.every((n) => Boolean(n.manualOnly));
      const nextManual = !allManual;
      const targetIds = targetNodes.map((n) => n.id);
      if (runId) {
        const res = await api.batchUpdateRunNodes(wfId, runId, {
          nodeIds: targetIds,
          manualOnly: nextManual,
        });
        applyUpdatedRun(res.run);
      } else {
        const res = await api.batchUpdateNodes(wfId, {
          nodeIds: targetIds,
          manualOnly: nextManual,
        });
        setActiveWorkflow(res.workflow);
      }
    },
    [displayWorkflow, applyUpdatedRun]
  );

  const handleToggleRunOnce = useCallback(
    async (node?: WorkflowNode) => {
      const wfId = activeWorkflowIdRef.current;
      if (!wfId || !displayWorkflow) return;
      const runId = activeRunIdRef.current;
      if (node) {
        if (node.kind !== 'tool') return;
        const nextRunOnce = !(node.runOnce && !node.manualOnly);
        if (runId) {
          const res = await api.updateRunNode(wfId, runId, node.id, {
            runOnce: nextRunOnce,
            ...(nextRunOnce ? { manualOnly: false } : {}),
          });
          applyUpdatedRun(res.run);
        } else {
          const res = await api.updateNode(wfId, node.id, {
            runOnce: nextRunOnce,
            ...(nextRunOnce ? { manualOnly: false } : {}),
          });
          setActiveWorkflow(res.workflow);
        }
        return;
      }

      const targetNodes = displayWorkflow.nodes.filter(
        (n) => n.kind === 'tool' && selectedNodeIdsRef.current.has(n.id)
      );
      if (targetNodes.length === 0) return;
      const allRunOnce = targetNodes.every((n) => Boolean(n.runOnce && !n.manualOnly));
      const nextRunOnce = !allRunOnce;
      const targetIds = targetNodes.map((n) => n.id);
      if (runId) {
        const res = await api.batchUpdateRunNodes(wfId, runId, {
          nodeIds: targetIds,
          runOnce: nextRunOnce,
          ...(nextRunOnce ? { manualOnly: false } : {}),
        });
        applyUpdatedRun(res.run);
      } else {
        const res = await api.batchUpdateNodes(wfId, {
          nodeIds: targetIds,
          runOnce: nextRunOnce,
          ...(nextRunOnce ? { manualOnly: false } : {}),
        });
        setActiveWorkflow(res.workflow);
      }
    },
    [displayWorkflow, applyUpdatedRun]
  );

  const handleStartEditNode = useCallback(
    (node: WorkflowNode) => {
      if (node.kind !== 'tool' || !node.toolId) return;
      const tool = installedById.get(node.toolId);
      if (!tool) return;
      setContextMenu(null);
      setNodePicker(null);
      setEditingNode({ node, tool });
    },
    [installedById]
  );

  const handleSaveWorkflowInputs = useCallback(
    async (inputs: ToolParamField[], forceBlueprint = false) => {
      const wfId = activeWorkflowIdRef.current;
      if (!wfId) return;
      const runId = forceBlueprint ? null : activeRunIdRef.current;
      if (runId) {
        const res = await api.updateRunSnapshot(wfId, runId, { snapshotInputs: inputs });
        applyUpdatedRun(res.run);
      } else {
        const res = await api.updateWorkflow(wfId, { inputs });
        setActiveWorkflow(res.workflow);
        setWorkflows((prev) =>
          prev.map((w) => (w.id === res.workflow.id ? res.workflow : w))
        );
      }
    },
    [applyUpdatedRun]
  );

  const appendWorkflowInputs = useCallback(
    async (additions: ToolParamField[]) => {
      if (!displayWorkflow || additions.length === 0) return;
      const existing = displayWorkflow.inputs || [];
      const existingKeys = new Set(existing.map((f) => f.key));
      const toAdd = additions.filter((f) => f.key && !existingKeys.has(f.key));
      if (toAdd.length === 0) return;
      await handleSaveWorkflowInputs([...existing, ...toAdd]);
    },
    [displayWorkflow, handleSaveWorkflowInputs]
  );

  const handleDeclareInferredInput = useCallback(
    async (field: ToolParamField) => {
      await appendWorkflowInputs([field]);
    },
    [appendWorkflowInputs]
  );

  const handlePromoteMissingParam = useCallback(
    async (item: MissingNodeParamItem) => {
      if (!displayWorkflow) return;
      const existingInputs = displayWorkflow.inputs || [];
      const key = suggestInputKey(
        item.field.key,
        existingInputs.map((f) => f.key)
      );
      const nextField: ToolParamField = {
        key,
        label: item.field.label || key,
        type: item.field.type,
        required: true,
        ...(item.field.placeholder ? { placeholder: item.field.placeholder } : {}),
        ...(item.field.options ? { options: item.field.options } : {}),
        ...(item.field.default !== undefined ? { default: item.field.default } : {}),
      };
      await handleSaveWorkflowInputs([...existingInputs, nextField]);
      const runId = activeRunIdRef.current;
      if (runId) {
        const nodeRes = await api.updateRunNode(displayWorkflow.id, runId, item.nodeId, {
          params: { [item.field.key]: `{{inputs.${key}}}` },
          autoRun: false,
        });
        applyUpdatedRun(nodeRes.run);
      } else {
        const nodeRes = await api.updateNode(displayWorkflow.id, item.nodeId, {
          params: { [item.field.key]: `{{inputs.${key}}}` },
          autoRun: false,
        });
        setActiveWorkflow(nodeRes.workflow);
      }
    },
    [applyUpdatedRun, displayWorkflow, handleSaveWorkflowInputs]
  );

  const handleSwitchRunView = useCallback(
    async (value: string, existingSwitchToken?: number) => {
      const switchToken = existingSwitchToken ?? viewSwitchGuardRef.current.begin();
      const wfId = activeWorkflowIdRef.current;
      if (!wfId) return;
      setPinnedParamId(null);
      setHoveredParamId(null);
      setHoveredToolNodeId(null);
      if (value === BLUEPRINT_VIEW_VALUE) {
        setActiveRunId(null);
        activeRunIdRef.current = null;
        setActiveRun(null);
        return;
      }
      if (shouldSkipRunSwitch(value, activeRunIdRef.current, activeRunLoadedIdRef.current)) {
        return;
      }
      setActiveRunId(value);
      activeRunIdRef.current = value;
      setActiveRun(null);
      await loadRunDetail(wfId, value, { switchToken });
    },
    [loadRunDetail]
  );

  const performDeleteRun = useCallback(
    async (wfId: string, runId: string, options: { cleanup?: boolean; force?: boolean }) => {
      await api.deleteRun(wfId, runId, options);
      setGlobalRuns((prev) => removeGlobalRun(prev, wfId, runId));
      if (wfId === activeWorkflowIdRef.current) {
        setRuns((prev) => prev.filter((r) => r.id !== runId));
        if (activeRunIdRef.current === runId) {
          setActiveRunId(null);
          activeRunIdRef.current = null;
          setActiveRun(null);
        }
      }
    },
    []
  );

  const deleteRunWithCleanup = useCallback(
    async (wfId: string, runId: string) => {
      try {
        await performDeleteRun(wfId, runId, { cleanup: true, force: false });
      } catch (err) {
        if (err instanceof CleanupConflictError) {
          void loadGlobalRuns();
          setCleanupConfirm({
            title: err.needsForce ? '确认强制清理' : '清理失败',
            blockedNodes: err.blockedNodes,
            failedNodes: err.failedNodes,
            confirmLabel: '强制清理并删除',
            skipLabel: '仅删除轮次',
            onConfirmForce: err.needsForce
              ? () => performDeleteRun(wfId, runId, { cleanup: true, force: true })
              : undefined,
            onSkipCleanup: () => performDeleteRun(wfId, runId, { cleanup: false }),
          });
          return;
        }
        showToast(err instanceof Error ? err.message : String(err));
      }
    },
    [loadGlobalRuns, performDeleteRun, showToast]
  );

  const handleDeleteRunOption = useCallback(
    async (opt: DropdownOption) => {
      const wfId = activeWorkflowIdRef.current;
      if (!wfId || opt.value === BLUEPRINT_VIEW_VALUE) return;
      await deleteRunWithCleanup(wfId, opt.value);
    },
    [deleteRunWithCleanup]
  );

  const handleToggleSidebar = useCallback(() => {
    setSidebarOpen((prev) => {
      const next = !prev;
      writeSidebarOpenPreference(next);
      return next;
    });
  }, []);

  const handleCloseSidebar = useCallback(() => {
    setSidebarOpen(false);
    writeSidebarOpenPreference(false);
  }, []);

  const executeStandaloneCleanup = useCallback(
    async (runId: string, force = false) => {
      try {
        const res = await api.cleanupToolRun(runId, { force });
        if (activeToolRunIdRef.current === runId) {
          const latest = res.states.tool;
          if (latest) {
            setActiveToolRun((prev) =>
              prev && prev.id === runId ? { ...prev, state: latest } : prev
            );
          }
        }
        void loadGlobalRuns();
        if (res.needsForce && !force) {
          setCleanupConfirm({
            title: '确认强制清理',
            blockedNodes: res.blockedNodes,
            failedNodes: res.failedNodes,
            confirmLabel: '强制清理',
            onConfirmForce: async () => {
              await executeStandaloneCleanup(runId, true);
            },
          });
          return;
        }
        if (res.failedNodes.length > 0 && !force) {
          showToast(res.failedNodes[0].error || '资源清理失败');
          return;
        }
        if (res.cleanedNodeIds.length > 0) {
          showToast('已清理资源');
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    },
    [loadGlobalRuns, showToast]
  );

  const performDeleteStandaloneToolRun = useCallback(
    async (runId: string, options: { cleanup?: boolean; force?: boolean }) => {
      await api.deleteToolRun(runId, options);
      setGlobalRuns((prev) => removeStandaloneToolRun(prev, runId));
      if (activeToolRunIdRef.current === runId) {
        setActiveToolRun(null);
        activeToolRunIdRef.current = null;
      }
    },
    []
  );

  const deleteStandaloneToolRunWithCleanup = useCallback(
    async (runId: string) => {
      try {
        await performDeleteStandaloneToolRun(runId, { cleanup: true, force: false });
      } catch (err) {
        if (err instanceof CleanupConflictError) {
          void loadGlobalRuns();
          setCleanupConfirm({
            title: err.needsForce ? '确认强制清理' : '清理失败',
            blockedNodes: err.blockedNodes,
            failedNodes: err.failedNodes,
            confirmLabel: '强制清理并删除',
            skipLabel: '仅删除记录',
            onConfirmForce: err.needsForce
              ? () => performDeleteStandaloneToolRun(runId, { cleanup: true, force: true })
              : undefined,
            onSkipCleanup: () => performDeleteStandaloneToolRun(runId, { cleanup: false }),
          });
          return;
        }
        showToast(err instanceof Error ? err.message : String(err));
      }
    },
    [loadGlobalRuns, performDeleteStandaloneToolRun, showToast]
  );

  const handleOpenStandaloneToolRun = useCallback(
    (run: ToolRun) => {
      viewSwitchGuardRef.current.begin();
      setShowMemoDrawer(false);
      setShowSupervisorDrawer(false);
      setContextMenu(null);
      setNodePicker(null);
      setPinnedParamId(null);
      setHoveredParamId(null);
      clearSelection();
      setActiveToolRun(run);
      activeToolRunIdRef.current = run.id;
    },
    [clearSelection]
  );

  const handleStartStandaloneToolRun = useCallback(
    async (tool: InstalledTool, params: Record<string, unknown>, cwd: string) => {
      const effectiveCwd = cwd.trim();
      if (effectiveCwd) {
        writeStandaloneCwdPreference(effectiveCwd);
      }
      const res = await api.runToolStandalone(tool.manifest.id, {
        params,
        cwd: effectiveCwd || undefined,
      });
      setStandaloneModal(null);
      setGlobalRuns((prev) =>
        upsertStandaloneToolRun(prev, {
          id: res.toolRun.id,
          toolId: res.toolRun.toolId,
          toolName: res.toolRun.toolName,
          toolIcon: res.toolRun.toolIcon,
          name: res.toolRun.name,
          cwd: res.toolRun.cwd,
          status: res.toolRun.status,
          createdAt: res.toolRun.createdAt,
          updatedAt: res.toolRun.updatedAt,
          startedAt: res.toolRun.startedAt,
          endedAt: res.toolRun.endedAt,
        })
      );
      handleOpenStandaloneToolRun(res.toolRun);
    },
    [handleOpenStandaloneToolRun]
  );

  const handleRerunEditedStandaloneToolRun = useCallback(
    async (runId: string, params: Record<string, unknown>, cwd: string) => {
      const effectiveCwd = cwd.trim();
      if (effectiveCwd) {
        writeStandaloneCwdPreference(effectiveCwd);
      }
      const res = await api.rerunToolRun(runId, {
        params,
        cwd: effectiveCwd || undefined,
      });
      setStandaloneModal(null);
      setGlobalRuns((prev) =>
        upsertStandaloneToolRun(prev, {
          id: res.toolRun.id,
          toolId: res.toolRun.toolId,
          toolName: res.toolRun.toolName,
          toolIcon: res.toolRun.toolIcon,
          name: res.toolRun.name,
          cwd: res.toolRun.cwd,
          status: res.toolRun.status,
          createdAt: res.toolRun.createdAt,
          updatedAt: res.toolRun.updatedAt,
          startedAt: res.toolRun.startedAt,
          endedAt: res.toolRun.endedAt,
        })
      );
      handleOpenStandaloneToolRun(res.toolRun);
    },
    [handleOpenStandaloneToolRun]
  );

  const handleTriggerStandaloneTool = useCallback(
    (tool: InstalledTool) => {
      setShowToolsModal(false);
      if (tool.manifest.mode === 'config') {
        openSettingsPage(tool.manifest.id);
        return;
      }
      const defaultCwd = readStandaloneCwdPreference(workspaceCwd);
      if (!shouldPromptBeforeStandaloneRun(tool.manifest)) {
        void handleStartStandaloneToolRun(tool, {}, defaultCwd).catch((err) => {
          showToast(err instanceof Error ? err.message : String(err));
        });
        return;
      }
      setStandaloneModal({
        mode: 'create',
        tool,
        initialCwd: defaultCwd,
      });
    },
    [workspaceCwd, handleStartStandaloneToolRun, showToast]
  );

  const handleSelectGlobalRun = useCallback(
    async (item: GlobalRunItem) => {
      const switchToken = viewSwitchGuardRef.current.begin();

      if (item.isStandaloneTool) {
        try {
          const res = await api.getToolRun(item.id);
          if (!viewSwitchGuardRef.current.isCurrent(switchToken)) return;
          handleOpenStandaloneToolRun(res.toolRun);
        } catch (err) {
          if (viewSwitchGuardRef.current.isCurrent(switchToken)) {
            showToast(err instanceof Error ? err.message : String(err));
          }
        }
        return;
      }

      setActiveToolRun(null);
      activeToolRunIdRef.current = null;

      if (item.workflowId === activeWorkflowIdRef.current) {
        await handleSwitchRunView(
          item.isBlueprint ? BLUEPRINT_VIEW_VALUE : item.id,
          switchToken
        );
      } else {
        clearSelection();
        setPinnedParamId(null);
        setHoveredParamId(null);
        setHoveredToolNodeId(null);
        setContextMenu(null);
        setNodePicker(null);
        lastVisitedChildByParentRef.current.clear();

        try {
          const res = await api.getWorkflow(item.workflowId);
          if (!viewSwitchGuardRef.current.isCurrent(switchToken)) return;
          applyWorkflowLayoutDirection(res.workflow);
          setActiveWorkflow(res.workflow);
          activeWorkflowIdRef.current = res.workflow.id;
          setBlueprintStates(res.states);
          setRuns(res.runs);

          if (item.isBlueprint) {
            setActiveRunId(null);
            activeRunIdRef.current = null;
            setActiveRun(null);
          } else {
            setActiveRunId(item.id);
            activeRunIdRef.current = item.id;
            setActiveRun(null);
            await loadRunDetail(item.workflowId, item.id, { switchToken });
            if (!viewSwitchGuardRef.current.isCurrent(switchToken)) return;
          }
          scheduleSmartViewport('smart', { duration: 200 });
        } catch (err) {
          if (viewSwitchGuardRef.current.isCurrent(switchToken)) {
            showToast(err instanceof Error ? err.message : String(err));
          }
        }
      }
    },
    [
      applyWorkflowLayoutDirection,
      clearSelection,
      handleOpenStandaloneToolRun,
      handleSwitchRunView,
      loadRunDetail,
      scheduleSmartViewport,
      showToast,
    ]
  );

  const handleStopGlobalRun = useCallback(
    async (item: GlobalRunItem) => {
      if (item.isStandaloneTool) {
        const res = await api.stopToolRun(item.id);
        if (activeToolRunIdRef.current === item.id) {
          setActiveToolRun(res.toolRun);
        }
      } else if (item.isBlueprint) {
        await api.stopWorkflow(item.workflowId);
      } else {
        await api.stopRun(item.workflowId, item.id);
      }
      void loadGlobalRuns();
    },
    [loadGlobalRuns]
  );

  const handleCleanupGlobalRun = useCallback(
    async (item: GlobalRunItem) => {
      if (item.isStandaloneTool) {
        await executeStandaloneCleanup(item.id);
        return;
      }
      await executeCleanup(item.workflowId, item.isBlueprint ? null : item.id);
    },
    [executeCleanup, executeStandaloneCleanup]
  );

  const handleSetGlobalRunArchived = useCallback(
    async (item: GlobalRunItem, archived: boolean) => {
      try {
        if (item.isStandaloneTool) {
          const res = await api.archiveToolRun(item.id, archived);
          if (activeToolRunIdRef.current === item.id) {
            setActiveToolRun(res.toolRun);
          }
        } else if (!item.isBlueprint) {
          const res = await api.archiveRun(item.workflowId, item.id, archived);
          if (
            activeWorkflowIdRef.current === item.workflowId &&
            activeRunIdRef.current === item.id
          ) {
            setActiveRun(res.run);
          }
          if (activeWorkflowIdRef.current === item.workflowId) {
            setRuns((prev) =>
              prev.map((r) =>
                r.id === item.id
                  ? {
                      ...r,
                      status: res.run.status,
                      updatedAt: res.run.updatedAt,
                      endedAt: res.run.endedAt,
                      archivedAt: res.run.archivedAt,
                    }
                  : r
              )
            );
          }
        }
        void loadGlobalRuns();
        showToast(archived ? '已归档' : '已取消归档');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '操作失败');
      }
    },
    [loadGlobalRuns, showToast]
  );

  const handleToggleActiveRunArchive = useCallback(async () => {
    const workflowId = activeWorkflowIdRef.current;
    const runId = activeRunIdRef.current;
    if (!workflowId || !runId) return;
    const currentRunSummary = runs.find((r) => r.id === runId);
    const archived = !Boolean(activeRun?.archivedAt || currentRunSummary?.archivedAt);
    try {
      const res = await api.archiveRun(workflowId, runId, archived);
      if (activeWorkflowIdRef.current === workflowId && activeRunIdRef.current === runId) {
        setActiveRun(res.run);
      }
      if (activeWorkflowIdRef.current === workflowId) {
        setRuns((prev) =>
          prev.map((r) =>
            r.id === runId
              ? {
                  ...r,
                  status: res.run.status,
                  updatedAt: res.run.updatedAt,
                  endedAt: res.run.endedAt,
                  archivedAt: res.run.archivedAt,
                }
              : r
          )
        );
      }
      void loadGlobalRuns();
      showToast(archived ? '已归档' : '已取消归档');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '操作失败');
    }
  }, [activeRun?.archivedAt, loadGlobalRuns, runs, showToast]);

  const handleDeleteGlobalRun = useCallback(
    async (item: GlobalRunItem) => {
      if (item.isStandaloneTool) {
        await deleteStandaloneToolRunWithCleanup(item.id);
        return;
      }
      if (item.isBlueprint) return;
      await deleteRunWithCleanup(item.workflowId, item.id);
    },
    [deleteRunWithCleanup, deleteStandaloneToolRunWithCleanup]
  );

  const ensureNodeVisible = useCallback(
    (nodeId: string, willShowDrawer: boolean, duration = 180) => {
      const nodeEl = document.querySelector<HTMLElement>(
        `.mind-node[data-node-id="${CSS.escape(nodeId)}"]`
      );
      if (!nodeEl) return;
      const rect = nodeEl.getBoundingClientRect();
      const padLeft = sidebarOpenRef.current ? 256 : 20;
      const padTop = 56;
      const padRight = willShowDrawer ? 364 : 20;
      const padBottom = 56;

      let dx = 0;
      let dy = 0;
      if (rect.left < padLeft) {
        dx = padLeft - rect.left;
      } else if (rect.right > window.innerWidth - padRight) {
        dx = window.innerWidth - padRight - rect.right;
      }
      if (rect.top < padTop) {
        dy = padTop - rect.top;
      } else if (rect.bottom > window.innerHeight - padBottom) {
        dy = window.innerHeight - padBottom - rect.bottom;
      }

      if (dx !== 0 || dy !== 0) {
        const vp = getViewport();
        void setViewport({ x: vp.x + dx, y: vp.y + dy, zoom: vp.zoom }, { duration });
      }
    },
    [getViewport, setViewport]
  );

  const handleOpenRenameWorkflow = useCallback((target: { id: string; name: string }) => {
    setContextMenu(null);
    setNodePicker(null);
    setRenameWorkflowError(null);
    setRenameWorkflowValue(target.name);
    setRenamingWorkflow(target);
  }, []);

  const handleOpenRenameActiveWorkflow = useCallback(() => {
    if (!activeWorkflow) return;
    handleOpenRenameWorkflow({ id: activeWorkflow.id, name: activeWorkflow.name });
  }, [activeWorkflow, handleOpenRenameWorkflow]);

  const handleOpenMemoDrawer = useCallback(() => {
    if (!activeWorkflow) return;
    setContextMenu(null);
    setNodePicker(null);
    setPinnedParamId(null);
    setHoveredParamId(null);
    setShowSupervisorDrawer(false);
    setActiveToolRun(null);
    activeToolRunIdRef.current = null;
    clearSelection();
    setShowMemoDrawer(true);
  }, [activeWorkflow, clearSelection]);

  const handleToggleMemoDrawer = useCallback(() => {
    if (!activeWorkflow) return;
    if (showMemoDrawer) {
      setShowMemoDrawer(false);
      return;
    }
    handleOpenMemoDrawer();
  }, [activeWorkflow, showMemoDrawer, handleOpenMemoDrawer]);

  const handleSaveWorkflowNote = useCallback(
    async (scopeKey: string, note: string) => {
      const { workflowId, runId } = decodeMemoScopeKey(scopeKey);
      if (runId) {
        const res = await api.updateRunSnapshot(workflowId, runId, { note });
        applyUpdatedRun(res.run);
        return;
      }
      const res = await api.updateWorkflowNote(workflowId, note);
      setActiveWorkflow((prev) =>
        prev && prev.id === res.workflow.id ? { ...prev, note: res.workflow.note } : prev
      );
      setWorkflows((prev) =>
        prev.map((w) =>
          w.id === res.workflow.id
            ? { ...w, note: res.workflow.note, updatedAt: res.workflow.updatedAt }
            : w
        )
      );
    },
    [applyUpdatedRun]
  );

  const handleToggleRootMemoChecklist = useCallback(
    (lineIndex: number) => {
      if (!displayWorkflow) return;
      const nextNote = toggleMemoChecklistLine(displayWorkflow.note || '', lineIndex);
      const scopeKey = encodeMemoScopeKey(displayWorkflow.id, activeRunIdRef.current);
      void handleSaveWorkflowNote(scopeKey, nextNote);
    },
    [displayWorkflow, handleSaveWorkflowNote]
  );

  const handleSelectRoot = useCallback(() => {
    setContextMenu(null);
    setNodePicker(null);
    setPinnedParamId(null);
    const rootNode =
      displayWorkflow?.nodes.find((n) => n.parentId === null) || displayWorkflow?.nodes[0];
    selectSingleNode(rootNode?.id ?? 'root');
  }, [displayWorkflow, selectSingleNode]);

  const handleHoverRootParam = useCallback(
    (paramId: string | null, expectedPrevId?: string) => {
      setHoveredParamId((prev) => {
        if (paramId === null && expectedPrevId !== undefined && prev !== expectedPrevId) {
          return prev;
        }
        return prev === paramId ? prev : paramId;
      });
    },
    []
  );

  const handleFocusNode = useCallback(
    (nodeId: string) => {
      setContextMenu(null);
      setNodePicker(null);
      setPinnedParamId(null);
      setHoveredParamId(null);
      const expanded = expandAncestorsForNode(nodeId);
      selectSingleNode(nodeId);
      if (expanded) {
        window.requestAnimationFrame(() => {
          ensureNodeVisible(nodeId, true);
        });
      } else {
        ensureNodeVisible(nodeId, true);
      }
    },
    [expandAncestorsForNode, selectSingleNode, ensureNodeVisible]
  );

  const handleClickRootParam = useCallback(
    (item: RootDisplayParamItem) => {
      setContextMenu(null);
      setNodePicker(null);
      if (item.consumerNodeIds.length === 1) {
        handleFocusNode(item.consumerNodeIds[0]);
        return;
      }
      const rootNode =
        displayWorkflow?.nodes.find((n) => n.parentId === null) || displayWorkflow?.nodes[0];
      if (rootNode) {
        selectSingleNode(rootNode.id);
      }
      setPinnedParamId((prev) => (prev === item.id ? null : item.id));
    },
    [displayWorkflow, handleFocusNode, selectSingleNode]
  );

  const graph = useMemo(() => {
    if (!displayWorkflow) return { nodes: [], edges: [] };
    void fontsReady;
    return buildMindmapGraph(
      displayWorkflow,
      toolsById,
      states,
      {
        onOpenMenu: handleOpenMenu,
        onOpenPicker: handleOpenPicker,
        onRun: (id) => void handleRunNode(id),
        onContinue: (id) => void handleContinueNode(id),
        onStop: (id) => void handleStopNode(id),
        onEdit: handleStartEditNode,
        onCopy: (id) => {
          handleCopyNodes([id]);
        },
        onDelete: (id) => void handleDeleteNode(id),
        onOpenExternal: handleOpenExternal,
        onOpenTreeView: handleOpenTreeView,
        onClickSupervisor: handleClickNodeSupervisorBadge,
        onRenameWorkflow: activeRunId ? undefined : handleOpenRenameActiveWorkflow,
        onOpenMemo: handleOpenMemoDrawer,
        onEditInputs: () => setInputsModalScope('current'),
        onStartRun: handleTriggerNewRun,
        onToggleCollapse: handleToggleCollapseNode,
        onSelectRoot: handleSelectRoot,
        onHoverRootParam: handleHoverRootParam,
        onClickRootParam: handleClickRootParam,
      },
      {
        rootParams: rootDisplayParams,
        isRunMode: Boolean(activeRunId),
        direction: layoutDirection,
        collapsedNodeIds,
      }
    );
  }, [
    displayWorkflow,
    toolsById,
    states,
    fontsReady,
    rootDisplayParams,
    activeRunId,
    layoutDirection,
    collapsedNodeIds,
    handleOpenMenu,
    handleOpenPicker,
    handleRunNode,
    handleRunScope,
    handleContinueNode,
    handleStopNode,
    handleStartEditNode,
    handleCopyNodes,
    handleDeleteNode,
    handleOpenExternal,
    handleOpenTreeView,
    handleClickNodeSupervisorBadge,
    handleOpenRenameActiveWorkflow,
    handleOpenMemoDrawer,
    handleTriggerNewRun,
    handleToggleCollapseNode,
    handleSelectRoot,
    handleHoverRootParam,
    handleClickRootParam,
  ]);
  graphNodesRef.current = graph.nodes;

  useLayoutEffect(() => {
    const anchor = pendingCollapseAnchorRef.current;
    if (!anchor) return;
    pendingCollapseAnchorRef.current = null;
    const nextNode = graph.nodes.find((n) => n.id === anchor.nodeId);
    if (!nextNode) return;
    if (nextNode.position.x === anchor.x && nextNode.position.y === anchor.y) return;
    const vp = getViewport();
    const anchored = computeAnchoredViewportForNode(vp, anchor, nextNode.position);
    void setViewport(anchored, { duration: 0 });
  }, [graph.nodes, getViewport, setViewport]);

  const sideRailTopologyKey = useMemo(
    () =>
      graph.nodes
        .map(
          (n) =>
            `${n.id}:${n.data.isSideRailManual ? '1' : '0'}:${n.data.hasSideRailManualChildren ? '1' : '0'}`
        )
        .join('|'),
    [graph.nodes]
  );

  useEffect(() => {
    const ids = graph.nodes.map((n) => n.id);
    if (ids.length > 0) {
      updateNodeInternals(ids);
    }
  }, [layoutDirection, activeWorkflow?.id, sideRailTopologyKey, updateNodeInternals]);

  useEffect(() => {
    lastAutoFocusedActiveNodeIdRef.current = null;
  }, [activeWorkflow?.id, activeRunId]);

  useEffect(() => {
    if (!primaryActiveNodeId) return;
    const canAutoFocus = shouldAutoFocusActiveNode({
      activeNodeId: primaryActiveNodeId,
      lastFocusedNodeId: lastAutoFocusedActiveNodeIdRef.current,
      isOverviewMode: isOverviewModeRef.current,
      hasPendingSmartViewport: viewportTimerRef.current !== null,
      nowMs: Date.now(),
      smartViewportBusyUntilMs: smartViewportBusyUntilRef.current,
    });
    lastAutoFocusedActiveNodeIdRef.current = primaryActiveNodeId;
    if (!canAutoFocus) return;
    if (autoFocusTimerRef.current !== null) {
      window.clearTimeout(autoFocusTimerRef.current);
    }
    autoFocusTimerRef.current = window.setTimeout(() => {
      autoFocusTimerRef.current = null;
      if (
        viewportTimerRef.current !== null ||
        Date.now() < smartViewportBusyUntilRef.current ||
        isOverviewModeRef.current
      ) {
        return;
      }
      ensureNodeVisible(primaryActiveNodeId, Boolean(selectedNodeRef.current), 240);
    }, 80);
    return () => {
      if (autoFocusTimerRef.current !== null) {
        window.clearTimeout(autoFocusTimerRef.current);
        autoFocusTimerRef.current = null;
      }
    };
  }, [primaryActiveNodeId, ensureNodeVisible]);

  const handleToggleLayoutDirection = useCallback(() => {
    if (!activeWorkflow) return;
    const next: LayoutDirection =
      layoutDirectionRef.current === 'vertical' ? 'horizontal' : 'vertical';
    writeLayoutDirectionPreference(activeWorkflow.id, next);
    measuredByIdRef.current.clear();
    layoutDirectionRef.current = next;
    setLayoutDirection(next);
    scheduleSmartViewport('smart', { duration: 220, delayMs: 60 });
  }, [activeWorkflow, scheduleSmartViewport]);

  const handleViewportMove = useCallback((_event: unknown, viewport: Viewport) => {
    setCurrentZoom(viewport.zoom);
    setIsViewportInteracting(true);
    if (dockActiveTimerRef.current !== null) {
      window.clearTimeout(dockActiveTimerRef.current);
      dockActiveTimerRef.current = null;
    }
  }, []);

  const handleViewportMoveEnd = useCallback((_event: unknown, viewport: Viewport) => {
    setCurrentZoom(viewport.zoom);
    if (viewport.zoom >= 0.78) {
      setIsOverviewMode(false);
    }
    if (dockActiveTimerRef.current !== null) {
      window.clearTimeout(dockActiveTimerRef.current);
    }
    dockActiveTimerRef.current = window.setTimeout(() => {
      dockActiveTimerRef.current = null;
      setIsViewportInteracting(false);
    }, 1200);
  }, []);

  const handleNodesChange: OnNodesChange = useCallback((changes) => {
    const selectChanges: Array<{ id: string; selected: boolean }> = [];
    for (const change of changes) {
      if (
        change.type === 'dimensions' &&
        change.dimensions &&
        change.dimensions.width > 0 &&
        change.dimensions.height > 0
      ) {
        measuredByIdRef.current.set(change.id, {
          width: change.dimensions.width,
          height: change.dimensions.height,
        });
      } else if (change.type === 'select') {
        selectChanges.push({ id: change.id, selected: change.selected });
      }
    }

    if (selectChanges.length > 0) {
      setSelectedNodeIds((prev) => {
        const next = new Set(prev);
        let changed = false;
        for (const sc of selectChanges) {
          if (sc.selected) {
            if (!next.has(sc.id)) {
              next.add(sc.id);
              changed = true;
            }
          } else if (next.has(sc.id)) {
            next.delete(sc.id);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
  }, []);

  const singleSelectedToolNodeId = useMemo(() => {
    if (selectedNodeIds.size !== 1 || !displayWorkflow) return null;
    const id = Array.from(selectedNodeIds)[0];
    const node = displayWorkflow.nodes.find((n) => n.id === id);
    return node?.kind === 'tool' ? node.id : null;
  }, [displayWorkflow, selectedNodeIds]);

  const paramHighlight = useMemo(
    () =>
      computeParamHighlightState(
        displayWorkflow,
        rootDisplayParams,
        hoveredParamId ?? pinnedParamId,
        hoveredToolNodeId ?? singleSelectedToolNodeId
      ),
    [
      displayWorkflow,
      rootDisplayParams,
      hoveredParamId,
      pinnedParamId,
      hoveredToolNodeId,
      singleSelectedToolNodeId,
    ]
  );

  const executionPreview = useMemo(() => {
    if (!previewScopeTargetIds || previewScopeTargetIds.length === 0 || !displayWorkflow) {
      return null;
    }
    const scope = resolveSelectionExecutionScope(displayWorkflow, previewScopeTargetIds);
    return buildExecutionPreviewHighlight(displayWorkflow, scope);
  }, [displayWorkflow, previewScopeTargetIds]);

  const activeRunIncludedSet = useMemo(() => {
    if (!activeRunId || !activeRun?.includedNodeIds?.length) {
      return null;
    }
    return new Set(activeRun.includedNodeIds);
  }, [activeRunId, activeRun?.includedNodeIds]);

  useEffect(() => {
    if (selectedNodeIds.size === 0 && !contextMenu) {
      setPreviewScopeTargetIds(null);
    }
  }, [selectedNodeIds.size, contextMenu]);

  const flowNodes = useMemo(() => {
    const contextKey = `${activeWorkflow?.id ?? ''}:${activeRunId ?? 'blueprint'}:${layoutDirection}`;
    const isSameMeasureContext = measureContextKeyRef.current === contextKey;
    if (!isSameMeasureContext) {
      measuredByIdRef.current.clear();
      measureContextKeyRef.current = contextKey;
    }
    const activeIds = new Set(graph.nodes.map((n) => n.id));
    for (const id of measuredByIdRef.current.keys()) {
      if (!activeIds.has(id)) {
        measuredByIdRef.current.delete(id);
      }
    }
    const nodeLookup = store.getState().nodeLookup;
    const isMultiSelection = selectedNodeIds.size > 1;
    const isParamFocus = paramHighlight.mode === 'param';
    const isPreviewActive = Boolean(executionPreview);
    const supervisorTargetNodeIds = new Set<string>();
    const anchoredSupervisorByNode = new Map<
      string,
      { session: SupervisorRuntimeState; live: boolean }
    >();
    if (activeRunId) {
      for (const session of supervisorSessions) {
        const sid = session.id || 'default';
        const isLive = activeSupervisorIds.includes(sid);
        if (session.activeNodeId && isLive) {
          supervisorTargetNodeIds.add(session.activeNodeId);
        }
        if (session.anchorNodeId) {
          const prev = anchoredSupervisorByNode.get(session.anchorNodeId);
          if (!prev || (!prev.live && isLive) || prev.live === isLive) {
            anchoredSupervisorByNode.set(session.anchorNodeId, { session, live: isLive });
          }
        }
      }
    }

    const supervisorScopeHighlight = (() => {
      if (!showSupervisorDrawer || !activeRunId || !activeSupervisorSession) return null;
      const sid = activeSupervisorSession.id || 'default';
      const effScope =
        supervisorEffectiveScopesById[sid] || activeSupervisorSession.scopeNodeIds;
      if (!effScope || effScope.length === 0) return null;
      const scopeSet = new Set(effScope);
      const contextSet = new Set(
        (activeSupervisorSession.contextNodeIds || []).filter((id) => !scopeSet.has(id))
      );
      return { scopeSet, contextSet };
    })();

    return graph.nodes.map((n) => {
      let measured = measuredByIdRef.current.get(n.id);
      if (!measured && isSameMeasureContext) {
        const existing = nodeLookup.get(n.id)?.measured;
        if (
          existing &&
          typeof existing.width === 'number' &&
          existing.width > 0 &&
          typeof existing.height === 'number' &&
          existing.height > 0
        ) {
          measured = { width: existing.width, height: existing.height };
          measuredByIdRef.current.set(n.id, measured);
        }
      }
      const isSelected = selectedNodeIds.has(n.id);
      const isRootNode = n.data.node.kind === 'root';
      let paramHighlightRole: NodeParamHighlightRole | undefined;
      if (isPreviewActive && !isRootNode && executionPreview) {
        if (executionPreview.includedNodeIds.has(n.id)) {
          paramHighlightRole = 'target';
        } else {
          paramHighlightRole = 'dimmed';
        }
      } else if (isParamFocus && !isRootNode) {
        if (paramHighlight.targetNodeIds.has(n.id)) {
          paramHighlightRole = 'target';
        } else if (paramHighlight.pathNodeIds.has(n.id)) {
          paramHighlightRole = 'path';
        } else {
          paramHighlightRole = 'dimmed';
        }
      } else if (supervisorScopeHighlight && !isRootNode) {
        if (supervisorScopeHighlight.scopeSet.has(n.id)) {
          paramHighlightRole = 'target';
        } else if (supervisorScopeHighlight.contextSet.has(n.id)) {
          paramHighlightRole = 'path';
        } else {
          paramHighlightRole = 'dimmed';
        }
      }
      const runtimeStatus = n.data.runtime?.status || 'idle';
      const isExcludedFromRun = Boolean(
        !isRootNode &&
          activeRunIncludedSet &&
          !activeRunIncludedSet.has(n.id) &&
          runtimeStatus === 'idle'
      );
      return {
        ...n,
        selected: isSelected,
        data: {
          ...n.data,
          isMultiSelected: isSelected && isMultiSelection,
          isExcludedFromRun,
          isSupervisorActive: supervisorTargetNodeIds.has(n.id),
          anchoredSupervisor: anchoredSupervisorByNode.get(n.id)?.session,
          anchoredSupervisorLive: anchoredSupervisorByNode.get(n.id)?.live,
          ...(isRootNode
            ? {
                paramHighlightMode: paramHighlight.mode,
                highlightedRootParamIds: paramHighlight.highlightedParamIds,
                pinnedRootParamId: pinnedParamId,
              }
            : {
                paramHighlightRole,
              }),
        },
        ...(measured ? { measured } : {}),
      };
    });
  }, [
    activeWorkflow?.id,
    activeRunId,
    activeRunIncludedSet,
    supervisorSessions,
    activeSupervisorIds,
    showSupervisorDrawer,
    activeSupervisorSession,
    supervisorEffectiveScopesById,
    layoutDirection,
    graph.nodes,
    selectedNodeIds,
    store,
    executionPreview,
    paramHighlight,
    pinnedParamId,
  ]);

  const flowEdges = useMemo(() => {
    if (executionPreview) {
      return graph.edges.map((edge) => {
        const isHighlighted = executionPreview.highlightedEdgeIds.has(edge.id);
        if (isHighlighted) {
          return {
            ...edge,
            zIndex: 2,
            style: {
              ...edge.style,
              stroke: '#0071E3',
              strokeWidth: 2,
              strokeDasharray: undefined,
              opacity: 1,
            },
          };
        }
        return {
          ...edge,
          zIndex: 0,
          style: {
            ...edge.style,
            strokeWidth: 1.5,
            opacity: 0.22,
          },
        };
      });
    }
    if (paramHighlight.mode === 'param') {
      return graph.edges.map((edge) => {
        const isHighlighted = paramHighlight.highlightedEdgeIds.has(edge.id);
        if (isHighlighted) {
          return {
            ...edge,
            zIndex: 2,
            style: {
              ...edge.style,
              stroke: '#0071E3',
              strokeWidth: 2,
              opacity: 1,
            },
          };
        }
        return {
          ...edge,
          zIndex: 0,
          style: {
            ...edge.style,
            strokeWidth: 1.5,
            opacity: 0.25,
          },
        };
      });
    }
    if (activeRunIncludedSet) {
      return graph.edges.map((edge) => {
        const targetStatus = states[edge.target]?.status || 'idle';
        if (!activeRunIncludedSet.has(edge.target) && targetStatus === 'idle') {
          return {
            ...edge,
            style: {
              ...edge.style,
              strokeDasharray: '4 4',
              opacity: 0.72,
            },
          };
        }
        return edge;
      });
    }
    return graph.edges;
  }, [graph.edges, executionPreview, paramHighlight, activeRunIncludedSet, states]);

  const handleNodeClick: NodeMouseHandler = (e, node) => {
    setContextMenu(null);
    setNodePicker(null);
    setPinnedParamId(null);
    const isAdditive = e.metaKey || e.ctrlKey || e.shiftKey;
    if (!isAdditive) {
      selectSingleNode(node.id);
      const wfNode = displayWorkflow?.nodes.find((n) => n.id === node.id);
      if (wfNode?.parentId) {
        lastVisitedChildByParentRef.current.set(wfNode.parentId, wfNode.id);
      }
    }
  };

  const handleNodeMouseEnter: NodeMouseHandler = (_e, node) => {
    hoveredNodeIdRef.current = node.id;
    const wfNode = displayWorkflow?.nodes.find((n) => n.id === node.id);
    if (wfNode?.kind === 'tool') {
      setHoveredToolNodeId(node.id);
    }
  };

  const handleNodeMouseLeave: NodeMouseHandler = (_e, node) => {
    if (hoveredNodeIdRef.current === node.id) {
      hoveredNodeIdRef.current = null;
    }
    setHoveredToolNodeId((prev) => (prev === node.id ? null : prev));
  };

  const handlePaneClick = () => {
    setContextMenu(null);
    setNodePicker(null);
    setPinnedParamId(null);
    setShowMemoDrawer(false);
    clearSelection();
  };

  const handleSelectionStart = useCallback(() => {
    setContextMenu(null);
    setNodePicker(null);
  }, []);

  const handleSelectionEnd = useCallback(() => {
    queueMicrotask(() => {
      store.setState({ nodesSelectionActive: false });
    });
  }, [store]);

  const handleStartContextualQuickRun = useCallback(
    async (parentNode: WorkflowNode, tool: InstalledTool, params: Record<string, unknown>) => {
      if (!displayWorkflow) return;
      const runId = activeRunIdRef.current;
      const res = runId
        ? await api.quickRunRunNode(displayWorkflow.id, runId, parentNode.id, {
            toolId: tool.manifest.id,
            params,
          })
        : await api.quickRunNode(displayWorkflow.id, parentNode.id, {
            toolId: tool.manifest.id,
            params,
          });
      setPendingTool(null);
      setGlobalRuns((prev) =>
        upsertStandaloneToolRun(prev, {
          id: res.toolRun.id,
          toolId: res.toolRun.toolId,
          toolName: res.toolRun.toolName,
          toolIcon: res.toolRun.toolIcon,
          name: res.toolRun.name,
          cwd: res.toolRun.cwd,
          origin: res.toolRun.origin,
          status: res.toolRun.status,
          createdAt: res.toolRun.createdAt,
          updatedAt: res.toolRun.updatedAt,
          startedAt: res.toolRun.startedAt,
          endedAt: res.toolRun.endedAt,
        })
      );
      handleOpenStandaloneToolRun(res.toolRun);
    },
    [displayWorkflow, handleOpenStandaloneToolRun]
  );

  const handleQuickRunToolFromPicker = async (tool: InstalledTool) => {
    if (!nodePicker || !displayWorkflow) return;
    const parentNode = nodePicker.node;
    const hasParams = (tool.manifest.params?.length || 0) > 0;
    if (hasParams) {
      setPendingTool({ parentNode, tool, mode: 'quick-run' });
      return;
    }
    try {
      await handleStartContextualQuickRun(parentNode, tool, {});
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePromoteToolRunToQuickNode = useCallback(
    async (toolRun: ToolRun) => {
      if (!displayWorkflow || !toolRun.origin) return;
      const parent = displayWorkflow.nodes.find((n) => n.id === toolRun.origin!.parentNodeId);
      if (!parent) {
        showToast('原父节点已不存在');
        return;
      }
      const runId = activeRunIdRef.current;
      try {
        if (runId) {
          const res = await api.createRunNode(displayWorkflow.id, runId, {
            parentId: parent.id,
            toolId: toolRun.toolId,
            params: toolRun.params || {},
            manualOnly: true,
            autoRun: false,
          });
          const nextDoc = resolveDisplayedWorkflow(activeWorkflow, runId, res.run);
          if (nextDoc) {
            expandParentBranch(nextDoc, parent.id);
          }
          applyUpdatedRun(res.run);
        } else {
          const res = await api.createNode(displayWorkflow.id, {
            parentId: parent.id,
            toolId: toolRun.toolId,
            params: toolRun.params || {},
            manualOnly: true,
            autoRun: false,
          });
          expandParentBranch(res.workflow, parent.id);
          setActiveWorkflow(res.workflow);
        }
        setPromotedToolRunIds((prev) => {
          const next = new Set(prev);
          next.add(toolRun.id);
          return next;
        });
        const parentLabel =
          states[parent.id]?.resolvedTitle || parent.resolvedTitle || parent.title;
        showToast(`已转为「${parentLabel}」下的手动节点`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    },
    [displayWorkflow, activeWorkflow, applyUpdatedRun, expandParentBranch, states, showToast]
  );

  const handleSelectToolFromPicker = async (tool: InstalledTool) => {
    if (!nodePicker || !displayWorkflow) return;
    if (nodePicker.mode === 'quick-run') {
      await handleQuickRunToolFromPicker(tool);
      return;
    }
    const parentNode = nodePicker.node;
    const hasParams = (tool.manifest.params?.length || 0) > 0;

    if (hasParams) {
      setPendingTool({ parentNode, tool, mode: 'create' });
      return;
    }

    const runId = activeRunIdRef.current;
    if (runId) {
      const res = await api.createRunNode(displayWorkflow.id, runId, {
        parentId: parentNode.id,
        toolId: tool.manifest.id,
        params: {},
        autoRun: false,
      });
      const nextDoc = resolveDisplayedWorkflow(activeWorkflow, runId, res.run);
      if (nextDoc) {
        expandParentBranch(nextDoc, parentNode.id);
      }
      applyUpdatedRun(res.run);
      selectSingleNode(res.node.id);
      return;
    }

    const shouldAutoRun = (displayWorkflow.inputs?.length || 0) === 0;
    const res = await api.createNode(displayWorkflow.id, {
      parentId: parentNode.id,
      toolId: tool.manifest.id,
      params: {},
      autoRun: shouldAutoRun,
    });
    expandParentBranch(res.workflow, parentNode.id);
    setActiveWorkflow(res.workflow);
    selectSingleNode(res.node.id);
  };

  const handleSaveNewNode = async (
    params: Record<string, unknown>,
    pauseAfter: boolean,
    autoRun: boolean,
    newWorkflowInputs?: ToolParamField[],
    manualOnly?: boolean,
    runOnce?: boolean
  ) => {
    if (!pendingTool || !displayWorkflow) return;
    if (newWorkflowInputs?.length) {
      await appendWorkflowInputs(newWorkflowInputs);
    }
    const runId = activeRunIdRef.current;
    if (runId) {
      const res = await api.createRunNode(displayWorkflow.id, runId, {
        parentId: pendingTool.parentNode.id,
        toolId: pendingTool.tool.manifest.id,
        params,
        pauseAfter,
        ...(manualOnly ? { manualOnly: true } : {}),
        ...(runOnce && !manualOnly ? { runOnce: true } : {}),
        autoRun,
      });
      const nextDoc = resolveDisplayedWorkflow(activeWorkflow, runId, res.run);
      if (nextDoc) {
        expandParentBranch(nextDoc, pendingTool.parentNode.id);
      }
      applyUpdatedRun(res.run);
      setPendingTool(null);
      selectSingleNode(res.node.id);
      return;
    }

    const res = await api.createNode(displayWorkflow.id, {
      parentId: pendingTool.parentNode.id,
      toolId: pendingTool.tool.manifest.id,
      params,
      pauseAfter,
      ...(manualOnly ? { manualOnly: true } : {}),
      ...(runOnce && !manualOnly ? { runOnce: true } : {}),
      autoRun,
    });
    expandParentBranch(res.workflow, pendingTool.parentNode.id);
    setActiveWorkflow(res.workflow);
    setPendingTool(null);
    selectSingleNode(res.node.id);
  };

  const handleSaveEditNode = async (
    params: Record<string, unknown>,
    pauseAfter: boolean,
    autoRun: boolean,
    newWorkflowInputs?: ToolParamField[],
    manualOnly?: boolean,
    runOnce?: boolean
  ) => {
    if (!editingNode || !displayWorkflow) return;
    if (newWorkflowInputs?.length) {
      await appendWorkflowInputs(newWorkflowInputs);
    }
    const targetId = editingNode.node.id;
    const runId = activeRunIdRef.current;
    if (runId) {
      const res = await api.updateRunNode(displayWorkflow.id, runId, targetId, {
        params,
        pauseAfter,
        ...(manualOnly !== undefined ? { manualOnly } : {}),
        ...(runOnce !== undefined ? { runOnce } : {}),
        autoRun,
      });
      applyUpdatedRun(res.run);
      selectSingleNode(targetId);
      setEditingNode(null);
      return;
    }

    const res = await api.updateNode(displayWorkflow.id, targetId, {
      params,
      pauseAfter,
      ...(manualOnly !== undefined ? { manualOnly } : {}),
      ...(runOnce !== undefined ? { runOnce } : {}),
      autoRun,
    });
    setActiveWorkflow(res.workflow);
    selectSingleNode(targetId);
    setEditingNode(null);
  };

  const handleSwitchWorkflow = async (id: string) => {
    const switchToken = viewSwitchGuardRef.current.begin();
    if (id === activeWorkflow?.id) return;
    clearSelection();
    setPinnedParamId(null);
    setHoveredParamId(null);
    setHoveredToolNodeId(null);
    setPreviewScopeTargetIds(null);
    setPendingRunIncludedNodeIds(null);
    setContextMenu(null);
    setNodePicker(null);
    lastVisitedChildByParentRef.current.clear();
    try {
      const committed = await loadWorkflowById(id, {
        autoSelectActiveRun: true,
        switchToken,
      });
      if (committed) {
        scheduleSmartViewport('smart', { duration: 200 });
      }
    } catch (err) {
      if (viewSwitchGuardRef.current.isCurrent(switchToken)) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const handleCreateWorkflow = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newWorkflowName.trim();
    if (!name) return;

    const res = selectedTemplateId
      ? await api.useTemplate(selectedTemplateId, name)
      : await api.createWorkflow(name);

    viewSwitchGuardRef.current.begin();
    setWorkflows((prev) => [res.workflow, ...prev]);
    applyWorkflowLayoutDirection(res.workflow);
    setActiveWorkflow(res.workflow);
    activeWorkflowIdRef.current = res.workflow.id;
    setBlueprintStates({});
    setRuns([]);
    setActiveRunId(null);
    activeRunIdRef.current = null;
    setActiveRun(null);
    clearSelection();
    setPinnedParamId(null);
    setHoveredParamId(null);
    setHoveredToolNodeId(null);
    setPreviewScopeTargetIds(null);
    setPendingRunIncludedNodeIds(null);
    lastVisitedChildByParentRef.current.clear();
    setNewWorkflowName('');
    setSelectedTemplateId('');
    setShowNewWorkflowModal(false);
    scheduleSmartViewport('smart', { duration: 200 });
  };

  const handleSaveCurrentWorkflow = async (name: string) => {
    if (!activeWorkflow) return;
    const res = await api.updateWorkflow(activeWorkflow.id, {
      name,
      nodes: activeWorkflow.nodes,
    });
    const rootNode = res.workflow.nodes.find((n) => n.kind === 'root');
    if (rootNode) {
      measuredByIdRef.current.delete(rootNode.id);
    }
    setActiveWorkflow(res.workflow);
    setWorkflows((prev) =>
      prev.map((w) => (w.id === res.workflow.id ? res.workflow : w))
    );
    setGlobalRuns((prev) =>
      renameWorkflowInGlobalRuns(prev, res.workflow.id, res.workflow.name)
    );
  };

  const handleSaveAsNewWorkflow = async (name: string) => {
    if (!activeWorkflow) return;
    const runId = activeRunIdRef.current || undefined;
    const res = await api.saveWorkflowAs(activeWorkflow.id, name, { runId });
    viewSwitchGuardRef.current.begin();
    setWorkflows((prev) => [res.workflow, ...prev]);
    applyWorkflowLayoutDirection(res.workflow);
    setActiveWorkflow(res.workflow);
    activeWorkflowIdRef.current = res.workflow.id;
    setBlueprintStates({});
    setRuns([]);
    setActiveRunId(null);
    activeRunIdRef.current = null;
    setActiveRun(null);
    clearSelection();
    scheduleSmartViewport('smart', { duration: 200 });
  };

  const handleSaveAsTemplate = async (name: string, clearParams: boolean) => {
    if (!activeWorkflow) return;
    const fromRunId = activeRunIdRef.current || undefined;
    await api.saveAsTemplate({
      fromWorkflowId: activeWorkflow.id,
      ...(fromRunId ? { fromRunId } : {}),
      name,
      clearParams,
    });
    await loadTemplates();
  };

  const handleDeleteTemplate = async (id: string) => {
    await api.deleteTemplate(id);
    setTemplates((prev) => prev.filter((t) => t.id !== id));
    if (selectedTemplateId === id) {
      setSelectedTemplateId('');
    }
  };

  const handleConfirmRenameWorkflow = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renamingWorkflow || renamingWorkflowBusy) return;
    const trimmed = renameWorkflowValue.trim();
    if (!trimmed) {
      setRenameWorkflowError('请填写名称');
      return;
    }
    if (trimmed === renamingWorkflow.name) {
      setRenamingWorkflow(null);
      return;
    }

    setRenamingWorkflowBusy(true);
    setRenameWorkflowError(null);
    try {
      const res = await api.renameWorkflow(renamingWorkflow.id, trimmed);
      setWorkflows((prev) =>
        prev.map((w) => (w.id === res.workflow.id ? res.workflow : w))
      );
      if (activeWorkflowIdRef.current === res.workflow.id) {
        const rootNode = res.workflow.nodes.find((n) => n.kind === 'root');
        if (rootNode) {
          measuredByIdRef.current.delete(rootNode.id);
        }
        setActiveWorkflow(res.workflow);
      }
      setGlobalRuns((prev) =>
        renameWorkflowInGlobalRuns(prev, res.workflow.id, res.workflow.name)
      );
      setRenamingWorkflow(null);
      showToast('已重命名');
    } catch (err) {
      setRenameWorkflowError(err instanceof Error ? err.message : String(err));
    } finally {
      setRenamingWorkflowBusy(false);
    }
  };

  useEffect(() => {
    if (!renamingWorkflow) return;
    const input = renameWorkflowInputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, [renamingWorkflow]);

  useEffect(() => {
    if (!renamingWorkflow) return;
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !renamingWorkflowBusy) {
        e.preventDefault();
        e.stopPropagation();
        setRenamingWorkflow(null);
      }
    };
    window.addEventListener('keydown', handleEscape, true);
    return () => window.removeEventListener('keydown', handleEscape, true);
  }, [renamingWorkflow, renamingWorkflowBusy]);

  const handleConfirmDeleteWorkflow = async () => {
    if (!deletingWorkflow || deletingWorkflowBusy) return;
    const targetId = deletingWorkflow.id;
    deletingWorkflowIdRef.current = targetId;
    setDeletingWorkflowBusy(true);
    setDeleteWorkflowError(null);
    try {
      await api.deleteWorkflow(targetId);
      await syncWorkflowsAfterChange();
      setDeletingWorkflow(null);
    } catch (err) {
      setDeleteWorkflowError(err instanceof Error ? err.message : String(err));
    } finally {
      deletingWorkflowIdRef.current = null;
      setDeletingWorkflowBusy(false);
    }
  };

  useModalEscape(() => setShowNewWorkflowModal(false), {
    enabled: showNewWorkflowModal,
  });

  useModalEscape(() => setDeletingWorkflow(null), {
    enabled: Boolean(deletingWorkflow),
    disabled: deletingWorkflowBusy,
  });

  const anyRunning = useMemo(
    () =>
      Object.values(states).some(
        (s) =>
          s.status === 'running' ||
          s.status === 'ready' ||
          (s.status === 'waiting' && !s.endedAt && Boolean(s.pid))
      ),
    [states]
  );

  const cleanableCount = useMemo(
    () =>
      Object.values(states).filter(
        (s) =>
          s.cleanupStatus === 'pending' ||
          s.cleanupStatus === 'needs_force' ||
          s.cleanupStatus === 'failed'
      ).length,
    [states]
  );

  const anyCleaning = useMemo(
    () => Object.values(states).some((s) => s.cleanupStatus === 'cleaning'),
    [states]
  );

  const waitingNodeIds = useMemo(() => {
    if (!displayWorkflow) return [] as string[];
    return displayWorkflow.nodes
      .filter((n) => n.kind === 'tool' && states[n.id]?.status === 'waiting')
      .map((n) => n.id);
  }, [displayWorkflow, states]);

  const handleContinueWaiting = useCallback(async () => {
    if (waitingNodeIds.length === 0) return;
    for (const nodeId of waitingNodeIds) {
      await handleContinueNode(nodeId);
    }
  }, [waitingNodeIds, handleContinueNode]);

  const singleSelectedNodeId = useMemo(
    () => (selectedNodeIds.size === 1 ? Array.from(selectedNodeIds)[0] : null),
    [selectedNodeIds]
  );

  const selectedNode = useMemo(
    () =>
      singleSelectedNodeId
        ? displayWorkflow?.nodes.find((n) => n.id === singleSelectedNodeId) || null
        : null,
    [displayWorkflow, singleSelectedNodeId]
  );
  selectedNodeRef.current = selectedNode;

  const selectedToolNodeIds = useMemo(() => {
    if (!displayWorkflow || selectedNodeIds.size === 0) return [] as string[];
    return displayWorkflow.nodes
      .filter((n) => n.kind === 'tool' && selectedNodeIds.has(n.id))
      .map((n) => n.id);
  }, [displayWorkflow, selectedNodeIds]);

  const multiSelectAllManual = useMemo(() => {
    if (!displayWorkflow || selectedToolNodeIds.length === 0) return false;
    const byId = new Map(displayWorkflow.nodes.map((n) => [n.id, n]));
    return selectedToolNodeIds.every((id) => Boolean(byId.get(id)?.manualOnly));
  }, [displayWorkflow, selectedToolNodeIds]);

  const multiSelectAllRunOnce = useMemo(() => {
    if (!displayWorkflow || selectedToolNodeIds.length === 0) return false;
    const byId = new Map(displayWorkflow.nodes.map((n) => [n.id, n]));
    return selectedToolNodeIds.every((id) => {
      const n = byId.get(id);
      return Boolean(n?.runOnce && !n?.manualOnly);
    });
  }, [displayWorkflow, selectedToolNodeIds]);

  const visibleFlowNodeIdSet = useMemo(
    () => new Set(graph.nodes.map((n) => n.id)),
    [graph.nodes]
  );

  const visibleSelectedToolNodeIds = useMemo(
    () => selectedToolNodeIds.filter((id) => visibleFlowNodeIdSet.has(id)),
    [selectedToolNodeIds, visibleFlowNodeIdSet]
  );

  const hasClipboardNodes = Boolean(clipboard && clipboard.nodes.length > 0);

  const hasChildrenById = useMemo(() => {
    const map = new Set<string>();
    if (!displayWorkflow) return map;
    for (const n of displayWorkflow.nodes) {
      if (n.parentId) map.add(n.parentId);
    }
    return map;
  }, [displayWorkflow]);

  // Canvas keyboard controls
  useEffect(() => {
    const handleCanvasKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) {
        return;
      }
      const hasBlockingOverlay = Boolean(
        contextMenu ||
          nodePicker ||
          pendingTool ||
          editingNode ||
          standaloneModal ||
          showToolsModal ||
          settingsModalState.open ||
          showSaveModal ||
          cleanupConfirm ||
          showInputsModal ||
          showStartRunModal ||
          showNewWorkflowModal ||
          deletingWorkflow ||
          renamingWorkflow
      );
      if (!displayWorkflow || hasBlockingOverlay) {
        return;
      }

      const targetEl = e.target as HTMLElement | null;
      const hasOpenDropdown = Boolean(document.querySelector('.dropdown-menu'));
      const isEditable = isEditableTarget(targetEl);

      if (!isEditable && !hasOpenDropdown && isOpenToolsShortcut(e)) {
        e.preventDefault();
        e.stopPropagation();
        setShowToolsModal(true);
        return;
      }

      if (!isEditable && !hasOpenDropdown && isToggleSidebarShortcut(e)) {
        e.preventDefault();
        e.stopPropagation();
        handleToggleSidebar();
        return;
      }

      if (e.key === 'Escape' && !isEditable && !hasOpenDropdown && showMemoDrawer) {
        e.preventDefault();
        e.stopPropagation();
        setShowMemoDrawer(false);
        return;
      }

      if (e.key === 'Escape' && !isEditable && !hasOpenDropdown && showSupervisorDrawer) {
        e.preventDefault();
        e.stopPropagation();
        setShowSupervisorDrawer(false);
        return;
      }

      if (e.key === 'Escape' && !isEditable && !hasOpenDropdown && activeToolRun) {
        e.preventDefault();
        e.stopPropagation();
        setActiveToolRun(null);
        activeToolRunIdRef.current = null;
        return;
      }

      const hasTextSelection = Boolean(window.getSelection?.()?.toString().trim());
      const effectiveClipboard = clipboardRef.current || readClipboardStorage();

      const shortcutAction = resolveCanvasShortcutAction(e, {
        hasActiveWorkflow: Boolean(displayWorkflow),
        hasBlockingOverlay,
        hasOpenDropdown,
        isEditable,
        selectedNodeKind: selectedNode?.kind ?? null,
        selectedCount: selectedNodeIds.size,
        selectedHasChildren: Boolean(selectedNode && hasChildrenById.has(selectedNode.id)),
        hasSelectedToolNodes: selectedToolNodeIds.length > 0,
        hasClipboardNodes: Boolean(effectiveClipboard && effectiveClipboard.nodes.length > 0),
        hasTextSelection,
        isTopbarOrPopover: isTopbarOrPopoverTarget(targetEl),
        isDrawerTarget: isDrawerTarget(targetEl),
      });

      if (shortcutAction === 'new-run') {
        e.preventDefault();
        e.stopPropagation();
        handleTriggerNewRun();
        return;
      }

      if (shortcutAction === 'execute-selected' && selectedNode) {
        e.preventDefault();
        e.stopPropagation();
        const st = states[selectedNode.id]?.status;
        if (st === 'waiting') {
          void handleContinueNode(selectedNode.id);
        } else if (st !== 'running' && st !== 'ready') {
          void handleRunNode(selectedNode.id);
        }
        return;
      }

      if (shortcutAction === 'execute-multi-selected') {
        e.preventDefault();
        e.stopPropagation();
        void handleRunScope();
        return;
      }

      if (shortcutAction === 'toggle-collapse' && selectedNode) {
        e.preventDefault();
        e.stopPropagation();
        handleToggleCollapseNode(selectedNode.id);
        return;
      }

      if (shortcutAction === 'copy') {
        e.preventDefault();
        e.stopPropagation();
        handleCopyNodes();
        return;
      }

      if (shortcutAction === 'cut') {
        e.preventDefault();
        e.stopPropagation();
        void handleCutNodes();
        return;
      }

      if (shortcutAction === 'paste') {
        e.preventDefault();
        e.stopPropagation();
        void handlePasteNodes();
        return;
      }

      if (shortcutAction === 'select-all') {
        e.preventDefault();
        e.stopPropagation();
        const visibleToolIds = graph.nodes
          .filter((n) => n.data.node.kind === 'tool')
          .map((n) => n.id);
        if (visibleToolIds.length > 0) {
          setSelectedNodeIds(new Set(visibleToolIds));
        } else if (graph.nodes.length > 0) {
          setSelectedNodeIds(new Set([graph.nodes[0].id]));
        }
        return;
      }

      if (shortcutAction === 'delete') {
        e.preventDefault();
        e.stopPropagation();
        void handleBatchDeleteNodes(selectedToolNodeIds);
        return;
      }

      if (
        hasOpenDropdown ||
        isEditable ||
        isTopbarOrPopoverTarget(targetEl) ||
        isDrawerTarget(targetEl)
      ) {
        return;
      }

      if (e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) {
        return;
      }

      if (
        e.key === 'ArrowUp' ||
        e.key === 'ArrowDown' ||
        e.key === 'ArrowLeft' ||
        e.key === 'ArrowRight'
      ) {
        const navAnchorId =
          singleSelectedNodeId || (selectedNodeIds.size > 0 ? Array.from(selectedNodeIds)[0] : null);
        const nextId = findNextMindmapNode(
          displayWorkflow,
          graph.nodes,
          navAnchorId,
          e.key as NavDirection,
          lastVisitedChildByParentRef.current,
          layoutDirectionRef.current
        );
        if (!nextId) return;

        e.preventDefault();
        e.stopPropagation();

        selectSingleNode(nextId);
        ensureNodeVisible(nextId, true);
        const flowNodeEl = document.querySelector<HTMLElement>(
          `.react-flow__node[data-id="${CSS.escape(nextId)}"]`
        );
        flowNodeEl?.focus({ preventScroll: true });
        return;
      }

      if (
        e.key === 'Escape' &&
        (selectedNodeIds.size > 0 || pinnedParamId || showMemoDrawer || showSupervisorDrawer)
      ) {
        e.preventDefault();
        e.stopPropagation();
        setPinnedParamId(null);
        setShowMemoDrawer(false);
        setShowSupervisorDrawer(false);
        clearSelection();
        return;
      }

      if (e.key !== 'Tab' || selectedNodeIds.size > 1) {
        return;
      }

      let targetNode: WorkflowNode | null = selectedNode;
      if (!targetNode) {
        const activeFlowNode = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>(
          '.react-flow__node[data-id]'
        );
        const focusedId = activeFlowNode?.getAttribute('data-id');
        if (focusedId) {
          targetNode = displayWorkflow.nodes.find((n) => n.id === focusedId) || null;
        }
      }
      if (!targetNode && hoveredNodeIdRef.current) {
        targetNode =
          displayWorkflow.nodes.find((n) => n.id === hoveredNodeIdRef.current) || null;
      }
      if (!targetNode) return;

      e.preventDefault();
      e.stopPropagation();

      handleOpenPicker(targetNode);
    };

    const handleWindowPaste = (e: ClipboardEvent) => {
      const hasBlockingOverlay = Boolean(
        contextMenu ||
          nodePicker ||
          pendingTool ||
          editingNode ||
          standaloneModal ||
          showToolsModal ||
          settingsModalState.open ||
          showSaveModal ||
          cleanupConfirm ||
          showInputsModal ||
          showStartRunModal ||
          showNewWorkflowModal ||
          deletingWorkflow ||
          renamingWorkflow
      );
      if (!displayWorkflow || hasBlockingOverlay) return;
      const targetEl = e.target as HTMLElement | null;
      if (
        isEditableTarget(targetEl) ||
        isTopbarOrPopoverTarget(targetEl) ||
        Boolean(document.querySelector('.dropdown-menu'))
      ) {
        return;
      }
      const parsed = parseClipboardEnvelope(e.clipboardData?.getData('text/plain'));
      if (!parsed) return;
      e.preventDefault();
      setClipboard(parsed);
      clipboardRef.current = parsed;
      writeClipboardStorage(parsed);
      void handlePasteNodes(undefined, parsed);
    };

    window.addEventListener('keydown', handleCanvasKeyDown, true);
    window.addEventListener('paste', handleWindowPaste);
    return () => {
      window.removeEventListener('keydown', handleCanvasKeyDown, true);
      window.removeEventListener('paste', handleWindowPaste);
    };
  }, [
    displayWorkflow,
    graph.nodes,
    states,
    selectedNodeIds,
    pinnedParamId,
    singleSelectedNodeId,
    selectedNode,
    selectedToolNodeIds,
    contextMenu,
    nodePicker,
    pendingTool,
    editingNode,
    standaloneModal,
    activeToolRun,
    showToolsModal,
    settingsModalState.open,
    showSaveModal,
    cleanupConfirm,
    showInputsModal,
    showMemoDrawer,
    showSupervisorDrawer,
    showStartRunModal,
    showNewWorkflowModal,
    deletingWorkflow,
    renamingWorkflow,
    selectSingleNode,
    clearSelection,
    handleOpenPicker,
    handleRunNode,
    handleRunScope,
    handleContinueNode,
    handleTriggerNewRun,
    handleCopyNodes,
    handleCutNodes,
    handlePasteNodes,
    handleBatchDeleteNodes,
    handleToggleCollapseNode,
    handleToggleSidebar,
    hasChildrenById,
    ensureNodeVisible,
  ]);

  const canEditNode = useCallback(
    (node: WorkflowNode | null): boolean => {
      if (!node || node.kind !== 'tool' || !node.toolId) return false;
      return Boolean(toolsById.get(node.toolId));
    },
    [toolsById]
  );

  const activeInputValues = activeRunId ? activeRun?.inputs : undefined;

  const pickerContextInfo = useMemo(() => {
    if (!nodePicker || !displayWorkflow) {
      return { context: {} as Record<string, string>, tools: [] as InstalledTool[] };
    }
    const { context: parentCtx, capabilities } = resolveClientNodeContext(
      displayWorkflow,
      nodePicker.node.id,
      toolsById,
      states,
      activeInputValues,
      Boolean(activeRunId),
      activeRun?.baseContext
    );
    return {
      context: parentCtx,
      tools: tools.filter((t) =>
        isToolApplicableClient(t.manifest, nodePicker.node, parentCtx, capabilities)
      ),
    };
  }, [nodePicker, displayWorkflow, tools, toolsById, states, activeInputValues, activeRunId, activeRun?.baseContext]);

  const selectedNodeFollowUp = useMemo(() => {
    if (!selectedNode || selectedNode.kind !== 'tool' || !selectedNode.toolId || !displayWorkflow) {
      return { config: undefined, canFollowUp: false };
    }
    const manifest = toolsById.get(selectedNode.toolId);
    const config = manifest?.followUp;
    if (!config) {
      return { config: undefined, canFollowUp: false };
    }
    const { context } = resolveClientNodeContext(
      displayWorkflow,
      selectedNode.id,
      toolsById,
      states,
      activeInputValues,
      Boolean(activeRunId),
      activeRun?.baseContext
    );
    const requiredKeys = config.requiresContext || [];
    const hasRequiredContext =
      requiredKeys.length > 0
        ? requiredKeys.every((k) => Boolean(context[k]))
        : Boolean(states[selectedNode.id] || (!activeRunId && selectedNode.resolvedContext));
    return { config, canFollowUp: hasRequiredContext };
  }, [selectedNode, displayWorkflow, toolsById, states, activeInputValues, activeRunId, activeRun?.baseContext]);

  const pendingParentInfo = useMemo(() => {
    if (!pendingTool || !displayWorkflow) {
      return { context: {} as Record<string, string>, capabilities: new Set<string>() };
    }
    return resolveClientNodeContext(
      displayWorkflow,
      pendingTool.parentNode.id,
      toolsById,
      states,
      activeInputValues,
      Boolean(activeRunId),
      activeRun?.baseContext
    );
  }, [pendingTool, displayWorkflow, toolsById, states, activeInputValues, activeRunId, activeRun?.baseContext]);

  const editingParentInfo = useMemo(() => {
    if (!editingNode || !displayWorkflow || !editingNode.node.parentId) {
      return { context: {} as Record<string, string>, capabilities: new Set<string>() };
    }
    return resolveClientNodeContext(
      displayWorkflow,
      editingNode.node.parentId,
      toolsById,
      states,
      activeInputValues,
      Boolean(activeRunId),
      activeRun?.baseContext
    );
  }, [editingNode, displayWorkflow, toolsById, states, activeInputValues, activeRunId, activeRun?.baseContext]);

  const workflowOptions = useMemo(
    () => workflows.map((wf) => ({ value: wf.id, label: wf.name })),
    [workflows]
  );

  const runOptions = useMemo<DropdownOption[]>(() => {
    const opts: DropdownOption[] = [
      { value: BLUEPRINT_VIEW_VALUE, label: '编排', deletable: false },
    ];
    for (const r of runs) {
      if (r.archivedAt && r.id !== activeRunId) continue;
      opts.push({
        value: r.id,
        label: r.name,
        statusDot: r.status,
        deletable: true,
      });
    }
    return opts;
  }, [runs, activeRunId]);

  const isActiveRunArchived = useMemo(() => {
    if (!activeRunId) return false;
    if (activeRun && activeRun.id === activeRunId) {
      return Boolean(activeRun.archivedAt);
    }
    return Boolean(runs.find((r) => r.id === activeRunId)?.archivedAt);
  }, [activeRun, activeRunId, runs]);

  const activeRunName = useMemo(() => {
    if (!activeRunId) return null;
    if (activeRun && activeRun.id === activeRunId) {
      return activeRun.name;
    }
    return runs.find((r) => r.id === activeRunId)?.name ?? null;
  }, [activeRun, activeRunId, runs]);

  const activeRunReferenceText = useMemo(() => {
    if (!activeWorkflow) return '';
    return formatWorkflowRunReference({
      workflowId: activeWorkflow.id,
      workflowName: activeWorkflow.name,
      runId: activeRunId,
      runName: activeRunName,
    });
  }, [activeWorkflow, activeRunId, activeRunName]);

  useEffect(() => {
    setCopiedRunRef(false);
    if (copiedRunRefTimerRef.current !== null) {
      window.clearTimeout(copiedRunRefTimerRef.current);
      copiedRunRefTimerRef.current = null;
    }
  }, [activeWorkflow?.id, activeRunId]);

  useEffect(
    () => () => {
      if (copiedRunRefTimerRef.current !== null) {
        window.clearTimeout(copiedRunRefTimerRef.current);
        copiedRunRefTimerRef.current = null;
      }
    },
    []
  );

  const handleCopyActiveRunReference = useCallback(async () => {
    if (!activeRunReferenceText) return;
    const ok = await copyTextToClipboard(activeRunReferenceText);
    if (!ok) {
      showToast('复制失败');
      return;
    }
    setCopiedRunRef(true);
    if (copiedRunRefTimerRef.current !== null) {
      window.clearTimeout(copiedRunRefTimerRef.current);
    }
    copiedRunRefTimerRef.current = window.setTimeout(() => {
      copiedRunRefTimerRef.current = null;
      setCopiedRunRef(false);
    }, 1800);
  }, [activeRunReferenceText, showToast]);

  const globalSummary = useMemo(() => summarizeGlobalRuns(globalRuns), [globalRuns]);
  const openToolsShortcutLabel = useMemo(() => getOpenToolsShortcutLabel(), []);
  const globalRunsTooltip = useMemo(
    () => getGlobalRunsTooltip(globalSummary, toggleSidebarShortcutLabel),
    [globalSummary, toggleSidebarShortcutLabel]
  );

  const hasRightDrawer = Boolean(
    showMemoDrawer ||
      (showSupervisorDrawer && activeWorkflow && activeRunId) ||
      activeToolRun ||
      (selectedNode && displayWorkflow)
  );
  const canShowRunDrawerTabs = Boolean(activeWorkflow && activeRunId);
  const supervisorTabDot = useMemo(
    () => getSupervisorTabDot(supervisorSessions, activeSupervisorIds),
    [supervisorSessions, activeSupervisorIds]
  );
  const nodeTabDot = useMemo(() => {
    if (activeToolRun) return getNodeTabDot(activeToolRun.state.status);
    if (selectedNode?.kind === 'tool') return getNodeTabDot(states[selectedNode.id]?.status);
    return null;
  }, [activeToolRun, selectedNode, states]);

  const handleCloseRightDrawer = useCallback(() => {
    setShowSupervisorDrawer(false);
    setShowMemoDrawer(false);
    setActiveToolRun(null);
    activeToolRunIdRef.current = null;
    setPinnedParamId(null);
    setHoveredParamId(null);
    clearSelection();
  }, [clearSelection]);

  const handleSelectRightDrawerTab = useCallback(
    (tab: RightDrawerTab) => {
      setShowMemoDrawer(false);
      if (tab === 'supervisor') {
        setShowSupervisorDrawer(true);
        return;
      }
      setShowSupervisorDrawer(false);
      const fallbackNodeId = resolveNodeLogTabTarget({
        workflow: displayWorkflow,
        hasActiveToolRun: Boolean(activeToolRun),
        selectedNode,
        states,
        activeSupervisorSession,
        activeSupervisorEvents,
      });
      if (fallbackNodeId) {
        selectSingleNode(fallbackNodeId);
        ensureNodeVisible(fallbackNodeId, true);
      }
    },
    [
      activeSupervisorEvents,
      activeSupervisorSession,
      activeToolRun,
      displayWorkflow,
      ensureNodeVisible,
      selectSingleNode,
      selectedNode,
      states,
    ]
  );

  const renderRunDrawerModeBar = (activeTab: RightDrawerTab) =>
    canShowRunDrawerTabs ? (
      <DrawerModeBar
        activeTab={activeTab}
        onSelectTab={handleSelectRightDrawerTab}
        nodeDot={nodeTabDot}
        supervisorDot={supervisorTabDot}
        onClose={handleCloseRightDrawer}
      />
    ) : undefined;

  const isSingleToolSelection = selectedNodeIds.size === 1 && selectedToolNodeIds.length === 1;

  const hasWaiting = waitingNodeIds.length > 0;
  const runActionLabel =
    runs.length > 0 || blueprintRequiredInputs.totalCount > 0 ? '新一轮' : '执行';

  return (
    <div className={`app-shell ${sidebarOpen ? 'is-sidebar-docked' : ''}`}>
      <RunsSidebar
        open={sidebarOpen}
        items={globalRuns}
        activeWorkflowId={activeWorkflow?.id ?? null}
        activeRunId={activeRunId}
        activeToolRunId={activeToolRun?.id ?? null}
        openToolsShortcutLabel={openToolsShortcutLabel}
        onBrandClick={() => applySmartViewport('smart', { duration: 200 })}
        onCreateWorkflow={() => {
          setSelectedTemplateId('');
          setNewWorkflowName('');
          setShowNewWorkflowModal(true);
        }}
        onOpenTools={() => setShowToolsModal(true)}
        onOpenSettings={() => openSettingsPage()}
        onSelectRun={(item) => void handleSelectGlobalRun(item)}
        onStopRun={(item) => void handleStopGlobalRun(item)}
        onCleanupRun={(item) => void handleCleanupGlobalRun(item)}
        onArchiveRun={(item) => void handleSetGlobalRunArchived(item, true)}
        onUnarchiveRun={(item) => void handleSetGlobalRunArchived(item, false)}
        onDeleteRun={(item) => void handleDeleteGlobalRun(item)}
        onClose={handleCloseSidebar}
      />

      <header className="topbar">
        <div className="topbar-group">
          {!sidebarOpen && (
            <>
              <button
                type="button"
                className={`icon-btn icon-btn--ghost runs-trigger-btn ${
                  globalSummary.activeCount > 0 ? 'has-active' : 'icon-btn-square'
                }`}
                title={globalRunsTooltip}
                aria-label={globalRunsTooltip}
                aria-expanded={false}
                onClick={handleToggleSidebar}
              >
                <Icon name="sidebar-expand" />
                {globalSummary.activeCount > 0 && (
                  <>
                    <span
                      className={`status-dot ${
                        globalSummary.runningCount > 0
                          ? 'running'
                          : globalSummary.waitingCount > 0
                            ? 'waiting'
                            : 'ready'
                      }`}
                    />
                    <span className="runs-trigger-label">
                      {getGlobalRunsTriggerLabel(globalSummary)}
                    </span>
                  </>
                )}
              </button>

              <button
                type="button"
                className="brand-mark-btn"
                title="tmind"
                aria-label="tmind"
                onClick={() => applySmartViewport('smart', { duration: 200 })}
              >
                <Logo size={18} />
              </button>
            </>
          )}

          {activeWorkflow && (
            <Dropdown
              value={activeWorkflow.id}
              options={workflowOptions}
              placeholder={activeWorkflow.name}
              onChange={(id) => void handleSwitchWorkflow(id)}
              onRenameOption={(opt) =>
                handleOpenRenameWorkflow({ id: opt.value, name: opt.label })
              }
              renameOptionTitle="重命名工作流"
              onDeleteOption={(opt) => {
                setDeleteWorkflowError(null);
                setDeletingWorkflow({ id: opt.value, name: opt.label });
              }}
              deleteOptionTitle="删除工作流"
              ariaLabel="选择工作流"
              variant="topbar"
            />
          )}

          {activeWorkflow && runOptions.length > 1 && (
            <>
              <span className="topbar-breadcrumb-sep" aria-hidden="true">
                /
              </span>
              <Dropdown
                value={activeRunId || BLUEPRINT_VIEW_VALUE}
                options={runOptions}
                placeholder="编排"
                onChange={(val) => void handleSwitchRunView(val)}
                onDeleteOption={(opt) => void handleDeleteRunOption(opt)}
                deleteOptionTitle="删除轮次"
                ariaLabel="切换执行轮次"
                variant="topbar"
              />
            </>
          )}

          {activeWorkflow && activeRunReferenceText && (
            <button
              type="button"
              className={`icon-btn icon-btn--ghost icon-btn-square topbar-copy-ref-btn${
                copiedRunRef ? ' is-copied' : ''
              }`}
              title={
                copiedRunRef
                  ? '已复制'
                  : activeRunId
                    ? '复制当前流水线与运行时信息'
                    : '复制当前流水线信息'
              }
              aria-label={
                copiedRunRef
                  ? '已复制'
                  : activeRunId
                    ? '复制当前流水线与运行时信息'
                    : '复制当前流水线信息'
              }
              onClick={() => void handleCopyActiveRunReference()}
            >
              <Icon
                name={copiedRunRef ? 'check' : 'copy'}
                color={copiedRunRef ? '#248A3D' : undefined}
              />
            </button>
          )}
        </div>

        <div className="topbar-group">
          {!sidebarOpen && (
            <>
              <button
                type="button"
                className="icon-btn icon-btn--ghost icon-btn-square"
                title="新建工作流"
                aria-label="新建工作流"
                onClick={() => {
                  setSelectedTemplateId('');
                  setNewWorkflowName('');
                  setShowNewWorkflowModal(true);
                }}
              >
                <Icon name="add" />
              </button>

              <button
                type="button"
                className="icon-btn icon-btn--ghost icon-btn-square"
                title={`CLI 工具 (${openToolsShortcutLabel})`}
                aria-label="CLI 工具"
                onClick={() => setShowToolsModal(true)}
              >
                <Icon name="box" />
              </button>

              <button
                type="button"
                className="icon-btn icon-btn--ghost icon-btn-square"
                title="设置"
                aria-label="设置"
                onClick={() => openSettingsPage()}
              >
                <Icon name="settings" />
              </button>
            </>
          )}

          {displayWorkflow && (
            <button
              type="button"
              className={`icon-btn icon-btn--ghost ${
                hasWorkflowMemo(displayWorkflow.note) ? '' : 'icon-btn-square'
              } ${showMemoDrawer ? 'is-active' : ''}`}
              title="流水线备注"
              aria-label="流水线备注"
              aria-pressed={showMemoDrawer}
              onClick={handleToggleMemoDrawer}
            >
              <Icon name="note" color={showMemoDrawer ? '#0071E3' : undefined} />
              {hasWorkflowMemo(displayWorkflow.note) && (
                <span className="topbar-note-dot" aria-hidden="true" />
              )}
            </button>
          )}

          {activeWorkflow && (
            <button
              type="button"
              className={`icon-btn icon-btn--ghost ${
                requiredInputs.totalCount > 0 ? '' : 'icon-btn-square'
              }`}
              title="流水线输入"
              aria-label="流水线输入"
              onClick={() => setInputsModalScope('current')}
            >
              <Icon name="settings" />
              {requiredInputs.totalCount > 0 && (
                <span className="topbar-count">{requiredInputs.totalCount}</span>
              )}
            </button>
          )}

          {activeWorkflow && (
            <button
              type="button"
              className="icon-btn icon-btn--ghost icon-btn-square"
              title="另存为 / 存为模板"
              aria-label="另存为或存为模板"
              onClick={() => setShowSaveModal(true)}
            >
              <Icon name="save" />
            </button>
          )}

          {anyRunning && activeWorkflow && (
            <button
              type="button"
              className="icon-btn icon-btn--ghost"
              onClick={() => void handleStopActive()}
            >
              <Icon name="stop" />
              <span>停止</span>
            </button>
          )}

          {(cleanableCount > 0 || anyCleaning) && activeWorkflow && (
            <button
              type="button"
              className="icon-btn icon-btn--ghost"
              disabled={anyCleaning}
              onClick={() => void handleCleanupActive()}
            >
              <Icon name="cleanup" />
              <span>{anyCleaning ? '清理中…' : '清理'}</span>
            </button>
          )}

          {activeWorkflow && activeRunId && (() => {
            const liveCount = supervisorSessions.filter((s) =>
              activeSupervisorIds.includes(s.id || 'default')
            ).length;
            const anyEscalated = supervisorSessions.some((s) => s.status === 'escalated');
            const isActive = liveCount > 0;
            const primaryLive =
              activeSupervisorSession &&
              activeSupervisorIds.includes(activeSupervisorSession.id || 'default');
            const primaryStatusLabel = activeSupervisorSession
              ? primaryLive
                ? formatSupervisorStatusLabel(activeSupervisorSession.status)
                : activeSupervisorSession.status === 'watching' ||
                    activeSupervisorSession.status === 'diagnosing' ||
                    activeSupervisorSession.status === 'acting'
                  ? '已停止'
                  : formatSupervisorStatusLabel(activeSupervisorSession.status)
              : '';
            const label =
              liveCount > 1
                ? `监工 · ${liveCount} 运行中`
                : activeSupervisorSession
                  ? `监工 · ${primaryStatusLabel}${
                      activeSupervisorSession.interventions > 0
                        ? ` ${activeSupervisorSession.interventions}/${activeSupervisorSession.maxInterventions}`
                        : ''
                    }`
                  : '派监工';
            return (
              <button
                type="button"
                className={`icon-btn icon-btn--ghost supervisor-topbar-btn ${
                  isActive ? 'is-active' : anyEscalated ? 'is-escalated' : ''
                } ${showSupervisorDrawer ? 'is-open' : ''}`}
                title={label}
                aria-pressed={showSupervisorDrawer}
                onClick={() => {
                  setShowMemoDrawer(false);
                  setShowSupervisorDrawer((prev) => !prev);
                }}
              >
                <Icon name="sparkles" color={isActive ? '#0071E3' : undefined} />
                <span>{label}</span>
              </button>
            );
          })()}

          {activeWorkflow && activeRunId && (
            <button
              type="button"
              className="icon-btn icon-btn--ghost"
              title={isActiveRunArchived ? '取消归档' : '归档此轮'}
              onClick={() => void handleToggleActiveRunArchive()}
            >
              <Icon name={isActiveRunArchived ? 'undo' : 'check'} />
              <span>{isActiveRunArchived ? '取消归档' : '归档'}</span>
            </button>
          )}

          {activeWorkflow && hasWaiting && (
            <button
              type="button"
              className="icon-btn icon-btn--ghost"
              title={`${runActionLabel} (${newRunShortcutLabel})`}
              aria-keyshortcuts={NEW_RUN_ARIA_KEYSHORTCUTS}
              onClick={handleTriggerNewRun}
            >
              <Icon name="play" />
              <span>{runActionLabel}</span>
            </button>
          )}

          {activeWorkflow && hasWaiting ? (
            <button
              type="button"
              className="primary-btn"
              onClick={() => void handleContinueWaiting()}
            >
              <Icon name="continue" color="#FFFFFF" />
              <span>继续</span>
            </button>
          ) : (
            activeWorkflow && (
              <button
                type="button"
                className="primary-btn"
                title={`${runActionLabel} (${newRunShortcutLabel})`}
                aria-keyshortcuts={NEW_RUN_ARIA_KEYSHORTCUTS}
                onClick={handleTriggerNewRun}
              >
                <Icon name="play" color="#FFFFFF" />
                <span>{runActionLabel}</span>
              </button>
            )
          )}
        </div>
      </header>

      <div className="canvas-stage" ref={canvasStageRef}>
        <ReactFlow
          nodes={flowNodes}
          edges={flowEdges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          onNodesChange={handleNodesChange}
          onNodeClick={handleNodeClick}
          onNodeMouseEnter={handleNodeMouseEnter}
          onNodeMouseLeave={handleNodeMouseLeave}
          onPaneClick={handlePaneClick}
          onPaneContextMenu={(e) => e.preventDefault()}
          onSelectionStart={handleSelectionStart}
          onSelectionEnd={handleSelectionEnd}
          onMove={handleViewportMove}
          onMoveEnd={handleViewportMoveEnd}
          selectionOnDrag
          selectionMode={SelectionMode.Partial}
          panOnScroll
          panOnDrag={[1, 2]}
          multiSelectionKeyCode={['Meta', 'Control', 'Shift']}
          minZoom={MIN_OVERVIEW_ZOOM}
          maxZoom={1.4}
          nodesDraggable={false}
          nodesConnectable={false}
          deleteKeyCode={null}
          proOptions={{ hideAttribution: true }}
        />

        {activeWorkflow && (
          <div
            className={`canvas-view-dock ${isViewportInteracting || isOverviewMode ? 'is-active' : ''}`}
            role="toolbar"
            aria-label="画布视图控制"
          >
            <button
              type="button"
              className="canvas-dock-btn"
              title={layoutDirection === 'vertical' ? '切换为横向布局' : '切换为纵向布局'}
              aria-label={layoutDirection === 'vertical' ? '切换为横向布局' : '切换为纵向布局'}
              onClick={handleToggleLayoutDirection}
            >
              <Icon
                name={layoutDirection === 'vertical' ? 'layout-vertical' : 'layout-horizontal'}
              />
            </button>

            <button
              type="button"
              className="canvas-dock-btn canvas-dock-zoom"
              title="恢复默认可读视角"
              aria-label="恢复默认可读视角"
              onClick={() => applySmartViewport('smart', { duration: 200 })}
            >
              {Math.round(currentZoom * 100)}%
            </button>

            <button
              type="button"
              className={`canvas-dock-btn ${isOverviewMode ? 'is-accent' : ''}`}
              title="总览全图"
              aria-label="总览全图"
              onClick={() => applySmartViewport('overview', { duration: 200 })}
            >
              <Icon name="fit-overview" color={isOverviewMode ? '#0071E3' : undefined} />
            </button>

            {primaryActiveNodeId && (
              <button
                type="button"
                className="canvas-dock-btn is-accent"
                title="定位当前执行节点"
                aria-label="定位当前执行节点"
                onClick={() => {
                  const expanded = expandAncestorsForNode(primaryActiveNodeId);
                  if (expanded) {
                    scheduleSmartViewport('smart', {
                      focusNodeId: primaryActiveNodeId,
                      duration: 220,
                      delayMs: 40,
                    });
                  } else {
                    applySmartViewport('smart', {
                      focusNodeId: primaryActiveNodeId,
                      duration: 220,
                    });
                  }
                }}
              >
                <Icon name="focus-target" color="#0071E3" />
              </button>
            )}
          </div>
        )}
      </div>

      {!activeToolRun && visibleSelectedToolNodeIds.length > 0 && (
        <div
          className={`selection-toolbar ${hasRightDrawer ? 'is-drawer-offset' : ''}`}
          role="toolbar"
          aria-label="节点操作"
        >
          <span className="selection-toolbar-count">已选 {selectedNodeIds.size}</span>
          <button
            type="button"
            className="primary-btn"
            title={
              isSingleToolSelection
                ? '仅执行此链路'
                : `执行选中 (${executeShortcutLabel})`
            }
            onMouseEnter={() => setPreviewScopeTargetIds(selectedToolNodeIds)}
            onMouseLeave={() => setPreviewScopeTargetIds(null)}
            onClick={() => void handleRunScope()}
          >
            <Icon name="route" color="#FFFFFF" />
            <span>{isSingleToolSelection ? '仅执行此链路' : '执行选中'}</span>
          </button>
          {hasSupervisorTool && isSingleToolSelection && displayWorkflow && (() => {
            const targetNode = displayWorkflow.nodes.find((n) => n.id === selectedToolNodeIds[0]);
            if (!targetNode) return null;
            return (
              <button
                type="button"
                className="icon-btn"
                title={targetNode.supervisor?.enabled ? '编辑节点监工' : '给此节点添加监工'}
                onClick={() => handleOpenNodeSupervisor(targetNode)}
              >
                <Icon name="sparkles" color="#0071E3" />
                <span>{targetNode.supervisor?.enabled ? '监工设置' : '添加监工'}</span>
              </button>
            );
          })()}
          {hasSupervisorTool && !isSingleToolSelection && (
            <button
              type="button"
              className="icon-btn"
              title="新开监工线程执行选中节点"
              onMouseEnter={() => setPreviewScopeTargetIds(selectedToolNodeIds)}
              onMouseLeave={() => setPreviewScopeTargetIds(null)}
              onClick={() => void handleSuperviseScope()}
            >
              <Icon name="sparkles" color="#0071E3" />
              <span>监工执行</span>
            </button>
          )}
          {activeRunId && (
            <button
              type="button"
              className="icon-btn"
              title={
                isSingleToolSelection
                  ? '基于此链路新开一轮'
                  : '基于选中节点新开一轮'
              }
              onMouseEnter={() => setPreviewScopeTargetIds(selectedToolNodeIds)}
              onMouseLeave={() => setPreviewScopeTargetIds(null)}
              onClick={() => handleStartScopedRun()}
            >
              <Icon name="play" />
              <span>新一轮</span>
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            title={multiSelectAllRunOnce ? '恢复自动执行' : '设为仅执行一次'}
            onClick={() => void handleToggleRunOnce()}
          >
            <Icon name="repeat-once" />
            <span>{multiSelectAllRunOnce ? '恢复自动' : '仅一次'}</span>
          </button>
          <button
            type="button"
            className="icon-btn"
            title={multiSelectAllManual ? '恢复自动执行' : '设为手动节点'}
            onClick={() => void handleToggleManualOnly()}
          >
            <Icon name="hand" />
            <span>{multiSelectAllManual ? '恢复自动' : '设为手动'}</span>
          </button>
          <button
            type="button"
            className="icon-btn"
            title={`复制 (${copyShortcutLabel})`}
            onClick={() => handleCopyNodes()}
          >
            <Icon name="copy" />
            <span>复制</span>
          </button>
          <button
            type="button"
            className="icon-btn"
            title={`剪切 (${cutShortcutLabel})`}
            onClick={() => void handleCutNodes()}
          >
            <Icon name="cut" />
            <span>剪切</span>
          </button>
          <button
            type="button"
            className="icon-btn selection-toolbar-danger"
            title={`删除 (${deleteShortcutLabel})`}
            onClick={() => void handleBatchDeleteNodes(selectedToolNodeIds)}
          >
            <Icon name="trash" color="#D70015" />
            <span>删除</span>
          </button>
          <button
            type="button"
            className="node-action-btn"
            title="取消选择 (Esc)"
            onClick={clearSelection}
          >
            <Icon name="close" />
          </button>
        </div>
      )}

      {toastMessage && (
        <div className="canvas-toast" role="status" aria-live="polite">
          {toastMessage}
        </div>
      )}

      {nodePicker && (
        <NodePicker
          key={`${nodePicker.node.id}-${nodePicker.mode || 'add'}-${nodePicker.openedAt}`}
          x={nodePicker.x}
          y={nodePicker.y}
          anchorRect={nodePicker.anchorRect}
          mode={nodePicker.mode || 'add'}
          tools={pickerContextInfo.tools}
          parentContext={pickerContextInfo.context}
          workflowInputs={displayWorkflow?.inputs}
          inputValues={activeInputValues}
          onSelectTool={(t) => void handleSelectToolFromPicker(t)}
          onQuickRunTool={(t) => void handleQuickRunToolFromPicker(t)}
          onOpenToolsModal={() => setShowToolsModal(true)}
          onClose={(options) => {
            const targetId = nodePicker.node.id;
            setNodePicker(null);
            if (options?.restoreFocus) {
              const flowNodeEl = document.querySelector<HTMLElement>(
                `.react-flow__node[data-id="${CSS.escape(targetId)}"]`
              );
              flowNodeEl?.focus({ preventScroll: true });
            }
          }}
        />
      )}

      {contextMenu && (
        <ContextMenu
          key={`${contextMenu.node.id}-${contextMenu.isMultiSelect ? 'multi' : 'single'}-${contextMenu.openedAt}`}
          x={contextMenu.x}
          y={contextMenu.y}
          targetNode={contextMenu.node}
          nodeStatus={states[contextMenu.node.id]?.status || 'idle'}
          hasChildren={hasChildrenById.has(contextMenu.node.id)}
          isCollapsed={collapsedNodeIds.has(contextMenu.node.id)}
          collapsedCount={
            displayWorkflow && collapsedNodeIds.has(contextMenu.node.id)
              ? summarizeHiddenSubtree(displayWorkflow, contextMenu.node.id, states).count
              : 0
          }
          externalUrl={states[contextMenu.node.id]?.externalUrl}
          isRunning={
            states[contextMenu.node.id]?.status === 'running' ||
            states[contextMenu.node.id]?.status === 'ready' ||
            (states[contextMenu.node.id]?.status === 'waiting' &&
              !states[contextMenu.node.id]?.endedAt &&
              Boolean(states[contextMenu.node.id]?.pid))
          }
          canEditNode={canEditNode(contextMenu.node)}
          canPaste={hasClipboardNodes}
          isMultiSelect={Boolean(contextMenu.isMultiSelect)}
          multiSelectToolCount={selectedToolNodeIds.length}
          multiSelectAllManual={multiSelectAllManual}
          multiSelectAllRunOnce={multiSelectAllRunOnce}
          isRunMode={Boolean(activeRunId)}
          onAddChild={(node) => handleOpenPicker(node, undefined, 'add')}
          onQuickRunChild={(node) => handleOpenPicker(node, undefined, 'quick-run')}
          onToggleCollapse={handleToggleCollapseNode}
          onRenameWorkflow={activeRunId ? undefined : handleOpenRenameActiveWorkflow}
          onOpenMemo={handleOpenMemoDrawer}
          onEditNode={handleStartEditNode}
          onEditInputs={() => setInputsModalScope('current')}
          onStartRun={handleTriggerNewRun}
          onRunScope={(nodeId) => void handleRunScope(nodeId ? [nodeId] : undefined)}
          onAttachSupervisor={hasSupervisorTool ? handleOpenNodeSupervisor : undefined}
          onSuperviseScope={
            hasSupervisorTool
              ? (nodeId) => void handleSuperviseScope(nodeId ? [nodeId] : undefined)
              : undefined
          }
          onStartScopedRun={(nodeId) => handleStartScopedRun(nodeId ? [nodeId] : undefined)}
          onPreviewScope={(nodeId) => {
            if (nodeId === null) {
              setPreviewScopeTargetIds(null);
            } else if (nodeId) {
              setPreviewScopeTargetIds([nodeId]);
            } else {
              setPreviewScopeTargetIds(selectedToolNodeIds);
            }
          }}
          onRunNode={(id) => void handleRunNode(id)}
          onContinueNode={(id) => void handleContinueNode(id)}
          onStopNode={(id) => void handleStopNode(id)}
          onTogglePauseAfter={(node) => void handleTogglePauseAfter(node)}
          onToggleRunOnce={(node) => void handleToggleRunOnce(node)}
          onToggleManualOnly={(node) => void handleToggleManualOnly(node)}
          onOpenExternal={handleOpenExternal}
          onCopyNodes={() => {
            if (contextMenu.isMultiSelect) {
              handleCopyNodes();
            } else {
              handleCopyNodes([contextMenu.node.id]);
            }
          }}
          onCutNodes={() => {
            if (contextMenu.isMultiSelect) {
              void handleCutNodes();
            } else {
              void handleCutNodes([contextMenu.node.id]);
            }
          }}
          onPasteNodes={(parentId) => void handlePasteNodes(parentId)}
          onDeleteNode={(id) => void handleDeleteNode(id)}
          onDeleteSelectedNodes={() => void handleBatchDeleteNodes(selectedToolNodeIds)}
          onClose={() => setContextMenu(null)}
        />
      )}

      {pendingTool && (
        <ParamModal
          tool={pendingTool.tool}
          parentContext={pendingParentInfo.context}
          parentCapabilities={pendingParentInfo.capabilities}
          workflowInputs={displayWorkflow?.inputs}
          inputValues={activeInputValues}
          ancestorUsesInputs={hasAncestorInputTemplate(
            displayWorkflow?.nodes,
            pendingTool.parentNode.id,
            true
          )}
          mode={pendingTool.mode === 'quick-run' ? 'quick-run' : 'create'}
          onCancel={() => setPendingTool(null)}
          onSave={handleSaveNewNode}
          onQuickRun={(params) =>
            handleStartContextualQuickRun(pendingTool.parentNode, pendingTool.tool, params)
          }
        />
      )}

      {editingNode && (
        <ParamModal
          tool={editingNode.tool}
          parentContext={editingParentInfo.context}
          parentCapabilities={editingParentInfo.capabilities}
          workflowInputs={displayWorkflow?.inputs}
          inputValues={activeInputValues}
          ancestorUsesInputs={hasAncestorInputTemplate(
            displayWorkflow?.nodes,
            editingNode.node.parentId,
            true
          )}
          initialValues={getEffectiveRunNodeParams(editingNode.node, activeRunId, activeRun)}
          initialPauseAfter={Boolean(editingNode.node.pauseAfter)}
          initialManualOnly={Boolean(editingNode.node.manualOnly)}
          initialRunOnce={Boolean(editingNode.node.runOnce && !editingNode.node.manualOnly)}
          mode="edit"
          onCancel={() => setEditingNode(null)}
          onSave={handleSaveEditNode}
        />
      )}

      {standaloneModal && (
        <ParamModal
          tool={standaloneModal.tool}
          initialValues={standaloneModal.mode === 'edit' ? standaloneModal.run.params : undefined}
          initialCwd={
            standaloneModal.mode === 'edit'
              ? standaloneModal.run.cwd || workspaceCwd
              : standaloneModal.initialCwd
          }
          showStandaloneCwd={shouldShowStandaloneCwd(standaloneModal.tool.manifest)}
          mode={standaloneModal.mode === 'edit' ? 'standalone-edit' : 'standalone'}
          onCancel={() => setStandaloneModal(null)}
          onRunStandalone={(params, cwd) =>
            standaloneModal.mode === 'edit'
              ? handleRerunEditedStandaloneToolRun(standaloneModal.run.id, params, cwd)
              : handleStartStandaloneToolRun(standaloneModal.tool, params, cwd)
          }
        />
      )}

      {showMemoDrawer && displayWorkflow && (
        <WorkflowMemoDrawer
          workflowId={encodeMemoScopeKey(displayWorkflow.id, activeRunId)}
          note={displayWorkflow.note || ''}
          onSaveNote={handleSaveWorkflowNote}
          onClose={() => setShowMemoDrawer(false)}
        />
      )}

      {showSupervisorDrawer && activeWorkflow && activeRunId && (() => {
        const canvasSelectionScope =
          displayWorkflow && selectedToolNodeIds.length > 0
            ? resolveSelectionExecutionScope(displayWorkflow, selectedToolNodeIds)
            : null;
        const firstSelectedNode =
          selectedToolNodeIds.length > 0 && displayWorkflow
            ? displayWorkflow.nodes.find((n) => n.id === selectedToolNodeIds[0])
            : undefined;
        const selectedScopeLabel =
          canvasSelectionScope && canvasSelectionScope.includedNodeIds.length > 0
            ? selectedToolNodeIds.length === 1
              ? `${firstSelectedNode?.title || '选中分支'} (${canvasSelectionScope.includedNodeIds.length})`
              : `选中 ${selectedToolNodeIds.length} 项 (${canvasSelectionScope.includedNodeIds.length})`
            : undefined;
        const nodeTitleById = new Map<string, string>(
          (displayWorkflow?.nodes || []).map((n) => [
            n.id,
            n.title || states[n.id]?.resolvedTitle || n.resolvedTitle || n.id,
          ])
        );
        return (
          <SupervisorDrawer
            sessions={supervisorSessions}
            activeSupervisorIds={activeSupervisorIds}
            selectedSessionId={activeSupervisorSession?.id || selectedSupervisorId}
            onSelectSession={handleSelectSupervisorSession}
            events={activeSupervisorEvents}
            selectedScopeNodeIds={canvasSelectionScope?.includedNodeIds}
            selectedScopeTargetIds={selectedToolNodeIds.length > 0 ? selectedToolNodeIds : undefined}
            selectedScopeLabel={selectedScopeLabel}
            nodeTitleById={nodeTitleById}
            drawerModeBar={renderRunDrawerModeBar('supervisor')}
            onStart={async (cfg) => {
              const res = await api.startRunSupervisor(activeWorkflow.id, activeRunId, cfg);
              const sid = res.state.id || 'default';
              setSupervisorSessions((prev) => {
                if (res.sessions && res.sessions.length > 0) return res.sessions;
                const idx = prev.findIndex((s) => (s.id || 'default') === sid);
                return idx >= 0
                  ? prev.map((s, i) => (i === idx ? res.state : s))
                  : [...prev, res.state];
              });
              setActiveSupervisorIds((prev) =>
                res.activeSupervisorIds || (prev.includes(sid) ? prev : [...prev, sid])
              );
              setSelectedSupervisorId(sid);
              const loaded = await api.getRunSupervisor(activeWorkflow.id, activeRunId, sid);
              setSupervisorEventsById((prev) => ({ ...prev, [sid]: loaded.events }));
              if (loaded.effectiveScopesById) {
                setSupervisorEffectiveScopesById(loaded.effectiveScopesById);
              }
            }}
            onStop={async (opts) => {
              const res = await api.stopRunSupervisor(
                activeWorkflow.id,
                activeRunId,
                opts || {}
              );
              if (res.sessions) {
                setSupervisorSessions(res.sessions);
              } else if (res.state) {
                const sid = res.state.id || opts?.supervisorId || 'default';
                setSupervisorSessions((prev) =>
                  prev.map((s) => ((s.id || 'default') === sid ? res.state! : s))
                );
              }
              if (res.activeSupervisorIds) {
                setActiveSupervisorIds(res.activeSupervisorIds);
              } else if (opts?.all) {
                setActiveSupervisorIds([]);
              } else if (opts?.supervisorId) {
                setActiveSupervisorIds((prev) => prev.filter((id) => id !== opts.supervisorId));
              }
            }}
            onUpdateConfig={async (cfg) => {
              const res = await api.updateRunSupervisorConfig(
                activeWorkflow.id,
                activeRunId,
                cfg
              );
              const sid = res.state.id || cfg.supervisorId || 'default';
              if (res.sessions) {
                setSupervisorSessions(res.sessions);
              } else {
                setSupervisorSessions((prev) =>
                  prev.map((s) => ((s.id || 'default') === sid ? res.state : s))
                );
              }
              if (res.activeSupervisorIds) {
                setActiveSupervisorIds(res.activeSupervisorIds);
              }
            }}
            onSendGuidance={async (message, supervisorId) => {
              const res = await api.sendRunSupervisorGuidance(
                activeWorkflow.id,
                activeRunId,
                message,
                supervisorId
              );
              const sid = res.state.id || supervisorId || 'default';
              if (res.sessions) {
                setSupervisorSessions(res.sessions);
              } else {
                setSupervisorSessions((prev) =>
                  prev.map((s) => ((s.id || 'default') === sid ? res.state : s))
                );
              }
              setActiveSupervisorIds((prev) =>
                res.activeSupervisorIds || (prev.includes(sid) ? prev : [...prev, sid])
              );
              setSelectedSupervisorId(sid);
              setSupervisorEventsById((prev) => {
                const existing = prev[sid] || [];
                if (existing.some((e) => e.id === res.event.id)) return prev;
                return { ...prev, [sid]: [...existing, res.event] };
              });
            }}
            onResolveToolApproval={async (payload) => {
              const res = await api.resolveRunSupervisorToolApproval(
                activeWorkflow.id,
                activeRunId,
                payload
              );
              const sid = res.state?.id || payload.supervisorId || 'default';
              if (res.sessions) {
                setSupervisorSessions(res.sessions);
              } else if (res.state) {
                setSupervisorSessions((prev) =>
                  prev.map((s) => ((s.id || 'default') === sid ? res.state! : s))
                );
              }
              if (res.activeSupervisorIds) {
                setActiveSupervisorIds(res.activeSupervisorIds);
              }
              const loaded = await api.getRunSupervisor(activeWorkflow.id, activeRunId, sid);
              setSupervisorEventsById((prev) => ({ ...prev, [sid]: loaded.events }));
            }}
            onOpenToolRun={(toolRunId) => {
              void api
                .getToolRun(toolRunId)
                .then((res) => {
                  handleOpenStandaloneToolRun(res.toolRun);
                })
                .catch((err) => {
                  showToast(err instanceof Error ? err.message : String(err));
                });
            }}
            onFocusNode={(nodeId) => {
              handleFocusNode(nodeId);
            }}
            onOpenExternal={handleOpenExternal}
            onClose={handleCloseRightDrawer}
          />
        );
      })()}

      {!showSupervisorDrawer && !showMemoDrawer &&
        activeToolRun &&
        (() => {
          const standaloneNode = buildStandaloneDrawerNode(activeToolRun);
          const standaloneManifest = toolsById.get(activeToolRun.toolId);
          const standaloneInstalled = installedById.get(activeToolRun.toolId);
          const standaloneDisplay = resolveNodeDisplay(
            standaloneNode,
            standaloneManifest || { name: activeToolRun.toolName },
            activeToolRun.state
          );
          const standaloneFollowUp = resolveStandaloneFollowUp(activeToolRun, standaloneManifest);
          const promoteOriginParent =
            activeToolRun.origin &&
            displayWorkflow &&
            activeToolRun.origin.workflowId === displayWorkflow.id
              ? displayWorkflow.nodes.find((n) => n.id === activeToolRun.origin!.parentNodeId)
              : undefined;
          const promoteTargetLabel = promoteOriginParent
            ? states[promoteOriginParent.id]?.resolvedTitle ||
              promoteOriginParent.resolvedTitle ||
              promoteOriginParent.title
            : undefined;
          return (
            <OutputDrawer
              node={standaloneNode}
              displayTitle={standaloneDisplay.primary}
              displayDetail={standaloneDisplay.detail}
              hasChildren={false}
              runtime={activeToolRun.state}
              canEdit={Boolean(standaloneInstalled)}
              followUp={standaloneFollowUp.config}
              canFollowUp={standaloneFollowUp.canFollowUp}
              drawerModeBar={renderRunDrawerModeBar('node')}
              onPromoteToQuickNode={
                promoteOriginParent
                  ? () => void handlePromoteToolRunToQuickNode(activeToolRun)
                  : undefined
              }
              promoteTargetLabel={promoteTargetLabel}
              isPromoted={promotedToolRunIds.has(activeToolRun.id)}
              onEdit={
                standaloneInstalled
                  ? () =>
                      setStandaloneModal({
                        mode: 'edit',
                        tool: standaloneInstalled,
                        run: activeToolRun,
                      })
                  : undefined
              }
              onRun={() => {
                void api
                  .rerunToolRun(activeToolRun.id)
                  .then((res) => {
                    if (activeToolRunIdRef.current === res.toolRun.id) {
                      setActiveToolRun(res.toolRun);
                    }
                  })
                  .catch((err) => {
                    showToast(err instanceof Error ? err.message : String(err));
                  });
              }}
              onStop={() => {
                void api
                  .stopToolRun(activeToolRun.id)
                  .then((res) => {
                    if (activeToolRunIdRef.current === res.toolRun.id) {
                      setActiveToolRun(res.toolRun);
                    }
                    void loadGlobalRuns();
                  })
                  .catch((err) => {
                    showToast(err instanceof Error ? err.message : String(err));
                  });
              }}
              onCleanup={() => void executeStandaloneCleanup(activeToolRun.id)}
              onOpenExternal={handleOpenExternal}
              onOpenTreeView={() =>
                setTreeModalTarget({
                  workflowId: STANDALONE_WORKFLOW_ID,
                  nodeId: standaloneNode.id,
                  runId: activeToolRun.id,
                  title: activeToolRun.name,
                  selectable: Boolean(toolsById.get(activeToolRun.toolId)?.treeViewSelectable),
                  editable: Boolean(toolsById.get(activeToolRun.toolId)?.treeViewEditable),
                })
              }
              onFollowUp={async (input) => {
                await api.followUpToolRun(activeToolRun.id, input);
              }}
              onClose={() => {
                setActiveToolRun(null);
                activeToolRunIdRef.current = null;
              }}
            />
          );
        })()}

      {!showSupervisorDrawer && !showMemoDrawer && !activeToolRun && selectedNode && selectedNode.kind === 'root' && displayWorkflow && (
        <WorkflowInputsDrawer
          workflow={displayWorkflow}
          toolsById={toolsById}
          requiredInputs={requiredInputs}
          activeRun={activeRunId ? activeRun : null}
          runActionLabel={runActionLabel}
          pinnedParamId={pinnedParamId}
          drawerModeBar={renderRunDrawerModeBar('node')}
          onHoverParam={handleHoverRootParam}
          onFocusNode={handleFocusNode}
          onRenameWorkflow={activeRunId ? undefined : handleOpenRenameActiveWorkflow}
          onOpenMemo={handleOpenMemoDrawer}
          onToggleMemoChecklist={handleToggleRootMemoChecklist}
          onEditInputs={() => setInputsModalScope('current')}
          onStartRun={handleTriggerNewRun}
          onEditNode={handleStartEditNode}
          onPromoteMissingParam={handlePromoteMissingParam}
          onDeclareInferredInput={handleDeclareInferredInput}
          onClose={() => {
            setPinnedParamId(null);
            setHoveredParamId(null);
            clearSelection();
          }}
        />
      )}

      {!showSupervisorDrawer && !showMemoDrawer && !activeToolRun && selectedNode &&
        selectedNode.kind === 'tool' &&
        (() => {
          const selectedDisplay = resolveNodeDisplay(
            selectedNode,
            selectedNode.toolId ? toolsById.get(selectedNode.toolId) : undefined,
            states[selectedNode.id],
            displayWorkflow?.inputs,
            { isRunMode: Boolean(activeRunId) }
          );
          return (
            <OutputDrawer
              node={selectedNode}
              displayTitle={selectedDisplay.primary}
              displayDetail={selectedDisplay.detail}
              hasChildren={hasChildrenById.has(selectedNode.id)}
              runtime={states[selectedNode.id]}
              canEdit={canEditNode(selectedNode)}
              followUp={selectedNodeFollowUp.config}
              canFollowUp={selectedNodeFollowUp.canFollowUp}
              drawerModeBar={renderRunDrawerModeBar('node')}
              onEdit={() => handleStartEditNode(selectedNode)}
              onRun={() => void handleRunNode(selectedNode.id)}
              onContinue={() => void handleContinueNode(selectedNode.id)}
              onStop={() => void handleStopNode(selectedNode.id)}
              onCleanup={() => void handleCleanupNode(selectedNode.id)}
              onOpenExternal={handleOpenExternal}
              onOpenTreeView={() => handleOpenTreeView(selectedNode)}
              onFollowUp={(input) => handleFollowUpNode(selectedNode.id, input)}
              onClose={clearSelection}
            />
          );
        })()}

      {treeModalTarget &&
        (() => {
          const isStandalone = treeModalTarget.workflowId === STANDALONE_WORKFLOW_ID;
          const standaloneMatch =
            isStandalone && activeToolRun?.id === treeModalTarget.runId ? activeToolRun : null;
          const targetWorkflowNode =
            !isStandalone && displayWorkflow
              ? displayWorkflow.nodes.find((n) => n.id === treeModalTarget.nodeId) || null
              : null;
          const targetRuntime = isStandalone
            ? standaloneMatch?.state
            : states[treeModalTarget.nodeId];

          let treeFollowUp = undefined as
            | { config?: ReturnType<typeof resolveStandaloneFollowUp>['config']; canFollowUp: boolean }
            | undefined;
          if (isStandalone && standaloneMatch) {
            treeFollowUp = resolveStandaloneFollowUp(
              standaloneMatch,
              toolsById.get(standaloneMatch.toolId)
            );
          } else if (targetWorkflowNode && targetWorkflowNode.kind === 'tool' && targetWorkflowNode.toolId && displayWorkflow) {
            const manifest = toolsById.get(targetWorkflowNode.toolId);
            const config = manifest?.followUp;
            if (config) {
              const { context } = resolveClientNodeContext(
                displayWorkflow,
                targetWorkflowNode.id,
                toolsById,
                states,
                activeInputValues,
                Boolean(treeModalTarget.runId),
                activeRun?.baseContext
              );
              const requiredKeys = config.requiresContext || [];
              const hasRequiredContext =
                requiredKeys.length > 0
                  ? requiredKeys.every((k) => Boolean(context[k]))
                  : Boolean(
                      states[targetWorkflowNode.id] ||
                        (!treeModalTarget.runId && targetWorkflowNode.resolvedContext)
                    );
              treeFollowUp = { config, canFollowUp: hasRequiredContext };
            }
          }

          return (
            <TreeViewModal
              workflowId={treeModalTarget.workflowId}
              nodeId={treeModalTarget.nodeId}
              runId={treeModalTarget.runId}
              nodeTitle={treeModalTarget.title}
              selectable={treeModalTarget.selectable}
              editable={treeModalTarget.editable}
              isNodeRunning={targetRuntime?.status === 'running'}
              activeTreeFilePath={targetRuntime?.treeViewFile}
              followUp={treeFollowUp?.config}
              canFollowUp={treeFollowUp?.canFollowUp}
              liveStatusText={
                targetRuntime?.status === 'running'
                  ? extractLatestProgressLine(targetRuntime.output)
                  : undefined
              }
              liveUpdate={treeLiveUpdate}
              onFollowUp={
                treeFollowUp?.config
                  ? async (input, targetTreeNode) => {
                      if (isStandalone && treeModalTarget.runId) {
                        await api.followUpToolRun(treeModalTarget.runId, input, {
                          targetTreeNode,
                        });
                      } else if (treeModalTarget.runId) {
                        await api.followUpRunNode(
                          treeModalTarget.workflowId,
                          treeModalTarget.runId,
                          treeModalTarget.nodeId,
                          input,
                          { targetTreeNode, continueOnSuccess: false }
                        );
                      } else {
                        await api.followUpNode(
                          treeModalTarget.workflowId,
                          treeModalTarget.nodeId,
                          input,
                          { targetTreeNode, continueOnSuccess: false }
                        );
                      }
                    }
                  : undefined
              }
              onStop={
                isStandalone && standaloneMatch
                  ? () => {
                      void api
                        .stopToolRun(standaloneMatch.id)
                        .then((res) => {
                          if (activeToolRunIdRef.current === res.toolRun.id) {
                            setActiveToolRun(res.toolRun);
                          }
                          void loadGlobalRuns();
                        })
                        .catch((err) => {
                          showToast(err instanceof Error ? err.message : String(err));
                        });
                    }
                  : !isStandalone
                    ? () => void handleStopNode(treeModalTarget.nodeId)
                    : undefined
              }
              onOpenExternal={handleOpenExternal}
              onClose={() => setTreeModalTarget(null)}
            />
          );
        })()}

      {inputsModalScope && (inputsModalScope === 'blueprint' ? activeWorkflow : displayWorkflow) && (
        <WorkflowInputsModal
          initialInputs={
            (inputsModalScope === 'blueprint' ? activeWorkflow : displayWorkflow)?.inputs || []
          }
          onCancel={() => setInputsModalScope(null)}
          onSave={(inputs) => handleSaveWorkflowInputs(inputs, inputsModalScope === 'blueprint')}
        />
      )}

      {nodeSupervisorTarget && (
        <NodeSupervisorModal
          node={nodeSupervisorTarget}
          isRunMode={Boolean(activeRunId)}
          onCancel={() => setNodeSupervisorTarget(null)}
          onSave={(cfg) => handleSaveNodeSupervisor(nodeSupervisorTarget, cfg)}
          onRemove={
            nodeSupervisorTarget.supervisor?.enabled
              ? () => handleRemoveNodeSupervisor(nodeSupervisorTarget)
              : undefined
          }
        />
      )}

      {showStartRunModal && activeWorkflow && (
        <StartRunModal
          workflowName={activeWorkflow.name}
          inputs={startRunRequiredInputs.inputs.map((i) => i.field)}
          inputConsumersByKey={inputConsumersByKey}
          missingNodeParams={startRunRequiredInputs.missingNodeParams}
          scopedNodeCount={pendingRunIncludedNodeIds?.length}
          initialSuperviseEnabled={pendingRunSupervise}
          nextRunIndex={runs.length + 1}
          onCancel={() => {
            setShowStartRunModal(false);
            setPendingRunIncludedNodeIds(null);
            setPendingRunTargetNodeIds(null);
            setPendingRunSupervise(false);
            setPreviewScopeTargetIds(null);
          }}
          onOpenInputsConfig={() => setInputsModalScope('blueprint')}
          onSubmit={(payload) =>
            handleCreateAndStartRun({
              ...payload,
              ...(pendingRunIncludedNodeIds?.length
                ? { includedNodeIds: pendingRunIncludedNodeIds }
                : {}),
              ...(pendingRunTargetNodeIds?.length
                ? { targetNodeIds: pendingRunTargetNodeIds }
                : {}),
            })
          }
        />
      )}

      {showSaveModal && displayWorkflow && (
        <SaveModal
          workflow={displayWorkflow}
          isRunMode={Boolean(activeRunId)}
          onSaveCurrent={handleSaveCurrentWorkflow}
          onSaveAsWorkflow={handleSaveAsNewWorkflow}
          onSaveAsTemplate={handleSaveAsTemplate}
          onClose={() => setShowSaveModal(false)}
        />
      )}

      {cleanupConfirm && (
        <CleanupConfirmModal
          title={cleanupConfirm.title}
          blockedNodes={cleanupConfirm.blockedNodes}
          failedNodes={cleanupConfirm.failedNodes}
          confirmLabel={cleanupConfirm.confirmLabel}
          skipLabel={cleanupConfirm.skipLabel}
          onConfirmForce={cleanupConfirm.onConfirmForce}
          onSkipCleanup={cleanupConfirm.onSkipCleanup}
          onClose={() => setCleanupConfirm(null)}
        />
      )}

      {showToolsModal && (
        <ToolsModal
          onClose={() => setShowToolsModal(false)}
          onChanged={loadTools}
          onRunTool={handleTriggerStandaloneTool}
          onOpenSettings={(toolId) => openSettingsPage(toolId)}
        />
      )}

      {settingsModalState.open && (
        <SettingsPage
          initialToolId={settingsModalState.toolId}
          onSelectTool={selectSettingsTool}
          onClose={closeSettingsPage}
          onChanged={loadTools}
        />
      )}

      {showNewWorkflowModal && (
        <div className="modal-backdrop" onMouseDown={() => setShowNewWorkflowModal(false)}>
          <div
            className="modal-panel modal-panel--narrow"
            role="dialog"
            aria-modal="true"
            aria-label="新建工作流"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <h2 className="modal-title">新建工作流</h2>
              <button
                type="button"
                className="node-action-btn"
                title="关闭"
                onClick={() => setShowNewWorkflowModal(false)}
              >
                <Icon name="close" />
              </button>
            </div>
            <form onSubmit={handleCreateWorkflow} className="modal-form">
              <div className="modal-body">
                <div className="form-stack">
                  <div className="field-group">
                    <label className="field-label" htmlFor="new-workflow-name">
                      名称
                    </label>
                    <input
                      id="new-workflow-name"
                      type="text"
                      className="text-input"
                      value={newWorkflowName}
                      onChange={(e) => setNewWorkflowName(e.target.value)}
                      autoFocus
                    />
                  </div>

                  {templates.length > 0 && (
                    <div className="field-group">
                      <span className="field-label">模板</span>
                      <div className="template-list">
                        <div
                          className={`template-item ${selectedTemplateId === '' ? 'is-selected' : ''}`}
                          onClick={() => setSelectedTemplateId('')}
                        >
                          <span className="template-item-main">
                            <Icon
                              name="hierarchy"
                              color={selectedTemplateId === '' ? '#0071E3' : '#181818'}
                            />
                            <span>空白</span>
                          </span>
                        </div>

                        {templates.map((tpl) => {
                          const active = selectedTemplateId === tpl.id;
                          return (
                            <div
                              key={tpl.id}
                              className={`template-item ${active ? 'is-selected' : ''}`}
                              onClick={() => {
                                setSelectedTemplateId(tpl.id);
                                if (!newWorkflowName.trim()) {
                                  setNewWorkflowName(tpl.name);
                                }
                              }}
                            >
                              <span className="template-item-main">
                                <Icon
                                  name="layout"
                                  color={active ? '#0071E3' : '#181818'}
                                />
                                <span>{tpl.name}</span>
                              </span>
                              <button
                                type="button"
                                className="node-action-btn danger"
                                title="删除模板"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleDeleteTemplate(tpl.id);
                                }}
                              >
                                <Icon name="trash" />
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              <div className="modal-footer">
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => setShowNewWorkflowModal(false)}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="primary-btn"
                  disabled={!newWorkflowName.trim()}
                >
                  创建
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {renamingWorkflow && (
        <div
          className="modal-backdrop"
          onMouseDown={() => {
            if (!renamingWorkflowBusy) setRenamingWorkflow(null);
          }}
        >
          <div
            className="modal-panel modal-panel--compact"
            role="dialog"
            aria-modal="true"
            aria-labelledby="rename-workflow-title"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <h2 id="rename-workflow-title" className="modal-title">
                重命名工作流
              </h2>
              <button
                type="button"
                className="node-action-btn"
                title="关闭"
                disabled={renamingWorkflowBusy}
                onClick={() => setRenamingWorkflow(null)}
              >
                <Icon name="close" />
              </button>
            </div>

            <form onSubmit={(e) => void handleConfirmRenameWorkflow(e)} className="modal-form">
              <div className="modal-body">
                <div className="form-stack">
                  <div className="field-group">
                    <label className="field-label" htmlFor="rename-workflow-name">
                      名称
                    </label>
                    <input
                      ref={renameWorkflowInputRef}
                      id="rename-workflow-name"
                      type="text"
                      className="text-input"
                      value={renameWorkflowValue}
                      disabled={renamingWorkflowBusy}
                      onChange={(e) => {
                        setRenameWorkflowValue(e.target.value);
                        if (renameWorkflowError) setRenameWorkflowError(null);
                      }}
                    />
                  </div>
                </div>
              </div>

              {renameWorkflowError && <p className="modal-error">{renameWorkflowError}</p>}

              <div className="modal-footer">
                <button
                  type="button"
                  className="icon-btn"
                  disabled={renamingWorkflowBusy}
                  onClick={() => setRenamingWorkflow(null)}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="primary-btn"
                  disabled={renamingWorkflowBusy || !renameWorkflowValue.trim()}
                >
                  保存
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {deletingWorkflow && (
        <div
          className="modal-backdrop"
          onMouseDown={() => {
            if (!deletingWorkflowBusy) setDeletingWorkflow(null);
          }}
        >
          <div
            className="modal-panel modal-panel--compact"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="delete-workflow-title"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <h2 id="delete-workflow-title" className="modal-title">
                删除工作流
              </h2>
              <button
                type="button"
                className="node-action-btn"
                title="关闭"
                disabled={deletingWorkflowBusy}
                onClick={() => setDeletingWorkflow(null)}
              >
                <Icon name="close" />
              </button>
            </div>

            <div className="modal-body">
              <p className="confirm-target">{deletingWorkflow.name}</p>
            </div>

            {deleteWorkflowError && <p className="modal-error">{deleteWorkflowError}</p>}

            <div className="modal-footer">
              <button
                type="button"
                className="icon-btn"
                disabled={deletingWorkflowBusy}
                onClick={() => setDeletingWorkflow(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="danger-btn"
                disabled={deletingWorkflowBusy}
                onClick={() => void handleConfirmDeleteWorkflow()}
              >
                删除
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export const App: React.FC = () => (
  <ReactFlowProvider>
    <WorkspaceCanvas />
  </ReactFlowProvider>
);
