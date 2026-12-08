import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  useStoreApi,
  type NodeMouseHandler,
  type OnNodesChange,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { api } from './api';
import {
  buildMindmapGraph,
  findNextMindmapNode,
  isToolApplicableClient,
  resolveClientNodeContext,
  type NavDirection,
} from './layout';
import type {
  InstalledTool,
  NodeRuntimeState,
  TemplateDocument,
  ToolParamField,
  WorkflowDocument,
  WorkflowNode,
  WorkflowRun,
  WorkflowRunSummary,
} from './types';
import { MindNode } from './components/MindNode';
import { ContextMenu } from './components/ContextMenu';
import { ParamModal } from './components/ParamModal';
import { OutputDrawer } from './components/OutputDrawer';
import { WorkflowInputsDrawer } from './components/WorkflowInputsDrawer';
import { ToolsModal } from './components/ToolsModal';
import { SaveModal } from './components/SaveModal';
import { WorkflowInputsModal } from './components/WorkflowInputsModal';
import { StartRunModal } from './components/StartRunModal';
import { Dropdown, type DropdownOption } from './components/Dropdown';
import { Icon } from './components/Icon';
import { Logo } from './components/Logo';
import {
  analyzeWorkflowRequiredInputs,
  buildRootDisplayParams,
  suggestInputKey,
  type MissingNodeParamItem,
} from './workflow-inputs';
import {
  getNewRunShortcutLabel,
  isEditableTarget,
  isTopbarOrPopoverTarget,
  NEW_RUN_ARIA_KEYSHORTCUTS,
  resolveCanvasShortcutAction,
} from './shortcuts';

const nodeTypes = {
  mindNode: MindNode,
};

const FIT_VIEW_OPTIONS = { padding: 0.35, maxZoom: 1 };
const BLUEPRINT_VIEW_VALUE = '__blueprint__';

interface ContextMenuState {
  x: number;
  y: number;
  node: WorkflowNode;
  openedByKeyboard?: boolean;
  openedAt: number;
}

interface PendingToolState {
  parentNode: WorkflowNode;
  tool: InstalledTool;
}

interface EditingNodeState {
  node: WorkflowNode;
  tool: InstalledTool;
}

const WorkspaceCanvas: React.FC = () => {
  const { fitView, getViewport, setViewport } = useReactFlow();
  const store = useStoreApi();

  const [workflows, setWorkflows] = useState<WorkflowDocument[]>([]);
  const [templates, setTemplates] = useState<TemplateDocument[]>([]);
  const [activeWorkflow, setActiveWorkflow] = useState<WorkflowDocument | null>(null);
  const [tools, setTools] = useState<InstalledTool[]>([]);
  const [blueprintStates, setBlueprintStates] = useState<Record<string, NodeRuntimeState>>({});
  const [runs, setRuns] = useState<WorkflowRunSummary[]>([]);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [activeRun, setActiveRun] = useState<WorkflowRun | null>(null);

  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [pendingTool, setPendingTool] = useState<PendingToolState | null>(null);
  const [editingNode, setEditingNode] = useState<EditingNodeState | null>(null);
  const [showToolsModal, setShowToolsModal] = useState(false);
  const [showSaveModal, setShowSaveModal] = useState(false);
  const [showInputsModal, setShowInputsModal] = useState(false);
  const [showStartRunModal, setShowStartRunModal] = useState(false);
  const [showNewWorkflowModal, setShowNewWorkflowModal] = useState(false);
  const [newWorkflowName, setNewWorkflowName] = useState('');
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>('');
  const [deletingWorkflow, setDeletingWorkflow] = useState<{ id: string; name: string } | null>(
    null
  );
  const [deletingWorkflowBusy, setDeletingWorkflowBusy] = useState(false);
  const [deleteWorkflowError, setDeleteWorkflowError] = useState<string | null>(null);
  const [fontsReady, setFontsReady] = useState(false);

  const activeWorkflowIdRef = useRef<string | null>(null);
  activeWorkflowIdRef.current = activeWorkflow?.id ?? null;
  const activeRunIdRef = useRef<string | null>(null);
  activeRunIdRef.current = activeRunId;
  const deletingWorkflowIdRef = useRef<string | null>(null);
  const startingRunRef = useRef(false);
  const hoveredNodeIdRef = useRef<string | null>(null);
  const lastVisitedChildByParentRef = useRef<Map<string, string>>(new Map());
  const measuredByIdRef = useRef<Map<string, { width: number; height: number }>>(new Map());

  const newRunShortcutLabel = useMemo(() => getNewRunShortcutLabel(), []);

  const states = useMemo<Record<string, NodeRuntimeState>>(
    () => (activeRunId ? activeRun?.states || {} : blueprintStates),
    [activeRunId, activeRun, blueprintStates]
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
  }, []);

  const loadTemplates = useCallback(async () => {
    const res = await api.listTemplates();
    setTemplates(res.templates);
  }, []);

  const loadRunDetail = useCallback(async (workflowId: string, runId: string) => {
    try {
      const res = await api.getRun(workflowId, runId);
      if (activeWorkflowIdRef.current === workflowId && activeRunIdRef.current === runId) {
        setActiveRun(res.run);
      }
    } catch {
      if (activeWorkflowIdRef.current === workflowId && activeRunIdRef.current === runId) {
        setActiveRunId(null);
        setActiveRun(null);
      }
    }
  }, []);

  const loadWorkflowById = useCallback(
    async (id: string, options: { autoSelectActiveRun?: boolean } = {}) => {
      const res = await api.getWorkflow(id);
      setActiveWorkflow(res.workflow);
      setBlueprintStates(res.states);
      setRuns(res.runs);

      if (options.autoSelectActiveRun) {
        const inProgress = res.runs.find(
          (r) => r.status === 'waiting' || r.status === 'running'
        );
        if (inProgress) {
          setActiveRunId(inProgress.id);
          activeRunIdRef.current = inProgress.id;
          const runDetail = await api.getRun(id, inProgress.id).catch(() => null);
          if (runDetail && activeWorkflowIdRef.current === id) {
            setActiveRun(runDetail.run);
          }
        } else {
          setActiveRunId(null);
          activeRunIdRef.current = null;
          setActiveRun(null);
        }
      }
    },
    []
  );

  const syncWorkflowsAfterChange = useCallback(async () => {
    const listRes = await api.listWorkflows();
    setWorkflows(listRes.workflows);

    const currentId = activeWorkflowIdRef.current;
    if (!currentId || !listRes.workflows.some((w) => w.id === currentId)) {
      setSelectedNodeId(null);
      setContextMenu(null);
      setPendingTool(null);
      setEditingNode(null);
      setShowSaveModal(false);
      setShowInputsModal(false);
      setShowStartRunModal(false);
      lastVisitedChildByParentRef.current.clear();
      measuredByIdRef.current.clear();

      const next = listRes.workflows[0];
      if (next) {
        activeWorkflowIdRef.current = next.id;
        await loadWorkflowById(next.id, { autoSelectActiveRun: true });
        window.setTimeout(
          () => void fitView({ padding: 0.35, maxZoom: 1, duration: 200 }),
          40
        );
      } else {
        setActiveWorkflow(null);
        setBlueprintStates({});
        setRuns([]);
        setActiveRunId(null);
        setActiveRun(null);
      }
    }
  }, [fitView, loadWorkflowById]);

  const loadInitial = useCallback(async () => {
    const [wfRes, toolRes, tplRes] = await Promise.all([
      api.listWorkflows(),
      api.listTools(false),
      api.listTemplates(),
    ]);
    setWorkflows(wfRes.workflows);
    setTools(toolRes.tools);
    setTemplates(tplRes.templates);
    if (wfRes.workflows.length > 0) {
      const first = wfRes.workflows[0];
      activeWorkflowIdRef.current = first.id;
      await loadWorkflowById(first.id, { autoSelectActiveRun: true });
      window.setTimeout(() => void fitView({ padding: 0.35, maxZoom: 1, duration: 200 }), 40);
    }
  }, [fitView, loadWorkflowById]);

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

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data as string) as {
            type: string;
            payload?: unknown;
          };

          if (msg.type === 'node:state') {
            const st = msg.payload as NodeRuntimeState;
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
          } else if (msg.type === 'run:updated') {
            const payload = msg.payload as {
              workflowId: string;
              run: WorkflowRunSummary;
            };
            if (payload.workflowId !== activeWorkflowIdRef.current) return;
            setRuns((prev) => {
              const filtered = prev.filter((r) => r.id !== payload.run.id);
              return [payload.run, ...filtered].sort((a, b) =>
                b.createdAt.localeCompare(a.createdAt)
              );
            });
            if (payload.run.id === activeRunIdRef.current) {
              setActiveRun((prev) =>
                prev && prev.id === payload.run.id
                  ? {
                      ...prev,
                      status: payload.run.status,
                      name: payload.run.name,
                      updatedAt: payload.run.updatedAt,
                      endedAt: payload.run.endedAt,
                    }
                  : prev
              );
            }
          } else if (msg.type === 'runs:updated') {
            const payload = msg.payload as {
              workflowId: string;
              deletedRunId?: string;
            };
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
          } else if (msg.type === 'tools:updated') {
            void loadTools();
          } else if (msg.type === 'workflow:updated') {
            const payload = msg.payload as { workflowId: string };
            if (payload.workflowId === activeWorkflowIdRef.current) {
              void loadWorkflowById(payload.workflowId);
            }
          } else if (msg.type === 'workflows:updated') {
            const payload = msg.payload as { deletedId?: string } | undefined;
            if (payload?.deletedId && deletingWorkflowIdRef.current === payload.deletedId) {
              return;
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
  }, [loadTools, loadWorkflowById, syncWorkflowsAfterChange]);

  const handleOpenMenu = useCallback(
    (node: WorkflowNode, x: number, y: number, openedByKeyboard = false) => {
      setContextMenu({ node, x, y, openedByKeyboard, openedAt: Date.now() });
    },
    []
  );

  const handleOpenExternal = useCallback((url: string) => {
    window.open(url, '_blank', 'noopener,noreferrer');
  }, []);

  const handleCreateAndStartRun = useCallback(
    async (
      payload: {
        name?: string;
        inputs?: Record<string, unknown>;
        paramOverridesByNode?: Record<string, Record<string, unknown>>;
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
          start: true,
        });
        setRuns((prev) => {
          const filtered = prev.filter((r) => r.id !== res.run.id);
          return [
            {
              id: res.run.id,
              workflowId: res.run.workflowId,
              name: res.run.name,
              status: res.run.status,
              inputs: res.run.inputs,
              ...(res.run.paramOverridesByNode
                ? { paramOverridesByNode: res.run.paramOverridesByNode }
                : {}),
              createdAt: res.run.createdAt,
              updatedAt: res.run.updatedAt,
              startedAt: res.run.startedAt,
              endedAt: res.run.endedAt,
            },
            ...filtered,
          ];
        });
        setActiveRunId(res.run.id);
        activeRunIdRef.current = res.run.id;
        setActiveRun(res.run);
      } finally {
        startingRunRef.current = false;
      }
    },
    []
  );

  const requiredInputs = useMemo(
    () => analyzeWorkflowRequiredInputs(activeWorkflow, toolsById, states),
    [activeWorkflow, toolsById, states]
  );

  const rootDisplayParams = useMemo(
    () =>
      buildRootDisplayParams(
        activeWorkflow,
        toolsById,
        requiredInputs,
        activeRunId ? activeRun : null
      ),
    [activeWorkflow, toolsById, requiredInputs, activeRunId, activeRun]
  );

  const handleTriggerNewRun = useCallback(() => {
    if (!activeWorkflow) return;
    if (requiredInputs.totalCount > 0) {
      setShowStartRunModal(true);
      return;
    }
    void handleCreateAndStartRun();
  }, [activeWorkflow, requiredInputs.totalCount, handleCreateAndStartRun]);

  const handleRunNode = useCallback(async (nodeId: string) => {
    const wfId = activeWorkflowIdRef.current;
    if (!wfId) return;
    setSelectedNodeId(nodeId);
    const runId = activeRunIdRef.current;
    if (runId) {
      await api.runRunNode(wfId, runId, nodeId);
    } else {
      await api.runNode(wfId, nodeId);
    }
  }, []);

  const handleContinueNode = useCallback(async (nodeId: string) => {
    const wfId = activeWorkflowIdRef.current;
    if (!wfId) return;
    setSelectedNodeId(nodeId);
    const runId = activeRunIdRef.current;
    if (runId) {
      await api.continueRunNode(wfId, runId, nodeId);
    } else {
      await api.continueNode(wfId, nodeId);
    }
  }, []);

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

  const handleFollowUpNode = useCallback(async (nodeId: string, input: string) => {
    const wfId = activeWorkflowIdRef.current;
    if (!wfId) return;
    const runId = activeRunIdRef.current;
    if (runId) {
      await api.followUpRunNode(wfId, runId, nodeId, input);
    } else {
      await api.followUpNode(wfId, nodeId, input);
    }
  }, []);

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

  const handleDeleteNode = useCallback(async (nodeId: string) => {
    if (!activeWorkflowIdRef.current) return;
    const res = await api.deleteNode(activeWorkflowIdRef.current, nodeId);
    setActiveWorkflow(res.workflow);
    setSelectedNodeId((prev) => (prev === nodeId ? null : prev));
  }, []);

  const handleTogglePauseAfter = useCallback(async (node: WorkflowNode) => {
    if (!activeWorkflowIdRef.current || node.kind !== 'tool') return;
    const res = await api.updateNode(activeWorkflowIdRef.current, node.id, {
      pauseAfter: !node.pauseAfter,
    });
    setActiveWorkflow(res.workflow);
  }, []);

  const handleStartEditNode = useCallback(
    (node: WorkflowNode) => {
      if (node.kind !== 'tool' || !node.toolId) return;
      const tool = installedById.get(node.toolId);
      if (!tool) return;
      setEditingNode({ node, tool });
    },
    [installedById]
  );

  const handleSaveWorkflowInputs = useCallback(async (inputs: ToolParamField[]) => {
    if (!activeWorkflowIdRef.current) return;
    const res = await api.updateWorkflow(activeWorkflowIdRef.current, { inputs });
    setActiveWorkflow(res.workflow);
    setWorkflows((prev) =>
      prev.map((w) => (w.id === res.workflow.id ? res.workflow : w))
    );
  }, []);

  const appendWorkflowInputs = useCallback(
    async (additions: ToolParamField[]) => {
      if (!activeWorkflow || additions.length === 0) return;
      const existing = activeWorkflow.inputs || [];
      const existingKeys = new Set(existing.map((f) => f.key));
      const toAdd = additions.filter((f) => f.key && !existingKeys.has(f.key));
      if (toAdd.length === 0) return;
      await handleSaveWorkflowInputs([...existing, ...toAdd]);
    },
    [activeWorkflow, handleSaveWorkflowInputs]
  );

  const handleDeclareInferredInput = useCallback(
    async (field: ToolParamField) => {
      await appendWorkflowInputs([field]);
    },
    [appendWorkflowInputs]
  );

  const handlePromoteMissingParam = useCallback(
    async (item: MissingNodeParamItem) => {
      if (!activeWorkflow) return;
      const existingInputs = activeWorkflow.inputs || [];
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
      const nodeRes = await api.updateNode(activeWorkflow.id, item.nodeId, {
        params: { [item.field.key]: `{{inputs.${key}}}` },
        autoRun: false,
      });
      setActiveWorkflow(nodeRes.workflow);
    },
    [activeWorkflow, handleSaveWorkflowInputs]
  );

  const handleSwitchRunView = useCallback(
    async (value: string) => {
      const wfId = activeWorkflowIdRef.current;
      if (!wfId) return;
      if (value === BLUEPRINT_VIEW_VALUE) {
        setActiveRunId(null);
        activeRunIdRef.current = null;
        setActiveRun(null);
        return;
      }
      if (value === activeRunIdRef.current) return;
      setActiveRunId(value);
      activeRunIdRef.current = value;
      setActiveRun(null);
      await loadRunDetail(wfId, value);
    },
    [loadRunDetail]
  );

  const handleDeleteRunOption = useCallback(async (opt: DropdownOption) => {
    const wfId = activeWorkflowIdRef.current;
    if (!wfId || opt.value === BLUEPRINT_VIEW_VALUE) return;
    await api.deleteRun(wfId, opt.value);
    setRuns((prev) => prev.filter((r) => r.id !== opt.value));
    if (activeRunIdRef.current === opt.value) {
      setActiveRunId(null);
      activeRunIdRef.current = null;
      setActiveRun(null);
    }
  }, []);

  const handleSelectRoot = useCallback(() => {
    setContextMenu(null);
    setSelectedNodeId('root');
  }, []);

  const graph = useMemo(() => {
    if (!activeWorkflow) return { nodes: [], edges: [] };
    void fontsReady;
    return buildMindmapGraph(
      activeWorkflow,
      toolsById,
      states,
      {
        onOpenMenu: handleOpenMenu,
        onRun: (id) => void handleRunNode(id),
        onContinue: (id) => void handleContinueNode(id),
        onStop: (id) => void handleStopNode(id),
        onDelete: (id) => void handleDeleteNode(id),
        onOpenExternal: handleOpenExternal,
        onEditInputs: () => setShowInputsModal(true),
        onStartRun: handleTriggerNewRun,
        onSelectRoot: handleSelectRoot,
      },
      {
        rootParams: rootDisplayParams,
        isRunMode: Boolean(activeRunId),
      }
    );
  }, [
    activeWorkflow,
    toolsById,
    states,
    fontsReady,
    rootDisplayParams,
    activeRunId,
    handleOpenMenu,
    handleRunNode,
    handleContinueNode,
    handleStopNode,
    handleDeleteNode,
    handleOpenExternal,
    handleTriggerNewRun,
    handleSelectRoot,
  ]);

  const handleNodesChange: OnNodesChange = useCallback((changes) => {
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
      }
    }
  }, []);

  const flowNodes = useMemo(() => {
    const activeIds = new Set(graph.nodes.map((n) => n.id));
    for (const id of measuredByIdRef.current.keys()) {
      if (!activeIds.has(id)) {
        measuredByIdRef.current.delete(id);
      }
    }
    const nodeLookup = store.getState().nodeLookup;

    return graph.nodes.map((n) => {
      let measured = measuredByIdRef.current.get(n.id);
      if (!measured) {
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
      return {
        ...n,
        selected: n.id === selectedNodeId,
        ...(measured ? { measured } : {}),
      };
    });
  }, [graph.nodes, selectedNodeId, store]);

  const handleNodeClick: NodeMouseHandler = (_e, node) => {
    setContextMenu(null);
    setSelectedNodeId(node.id);
    const wfNode = activeWorkflow?.nodes.find((n) => n.id === node.id);
    if (wfNode?.parentId) {
      lastVisitedChildByParentRef.current.set(wfNode.parentId, wfNode.id);
    }
  };

  const handleNodeMouseEnter: NodeMouseHandler = (_e, node) => {
    hoveredNodeIdRef.current = node.id;
  };

  const handleNodeMouseLeave: NodeMouseHandler = (_e, node) => {
    if (hoveredNodeIdRef.current === node.id) {
      hoveredNodeIdRef.current = null;
    }
  };

  const handlePaneClick = () => {
    setContextMenu(null);
    setSelectedNodeId(null);
  };

  const handleSelectToolFromMenu = async (tool: InstalledTool) => {
    if (!contextMenu || !activeWorkflow) return;
    const parentNode = contextMenu.node;
    const hasParams = (tool.manifest.params?.length || 0) > 0;

    if (hasParams) {
      setPendingTool({ parentNode, tool });
      return;
    }

    const shouldAutoRun =
      !activeRunId && (activeWorkflow.inputs?.length || 0) === 0;
    const res = await api.createNode(activeWorkflow.id, {
      parentId: parentNode.id,
      toolId: tool.manifest.id,
      params: {},
      autoRun: shouldAutoRun,
    });
    setActiveWorkflow(res.workflow);
    setSelectedNodeId(res.node.id);
  };

  const handleSaveNewNode = async (
    params: Record<string, unknown>,
    pauseAfter: boolean,
    autoRun: boolean,
    newWorkflowInputs?: ToolParamField[]
  ) => {
    if (!pendingTool || !activeWorkflow) return;
    if (newWorkflowInputs?.length) {
      await appendWorkflowInputs(newWorkflowInputs);
    }
    const inRunMode = Boolean(activeRunId);
    const res = await api.createNode(activeWorkflow.id, {
      parentId: pendingTool.parentNode.id,
      toolId: pendingTool.tool.manifest.id,
      params,
      pauseAfter,
      autoRun: autoRun && !inRunMode,
    });
    setActiveWorkflow(res.workflow);
    setPendingTool(null);
    setSelectedNodeId(res.node.id);
    if (autoRun && activeRunId) {
      await api.runRunNode(activeWorkflow.id, activeRunId, res.node.id);
    }
  };

  const handleSaveEditNode = async (
    params: Record<string, unknown>,
    pauseAfter: boolean,
    autoRun: boolean,
    newWorkflowInputs?: ToolParamField[]
  ) => {
    if (!editingNode || !activeWorkflow) return;
    if (newWorkflowInputs?.length) {
      await appendWorkflowInputs(newWorkflowInputs);
    }
    const inRunMode = Boolean(activeRunId);
    const res = await api.updateNode(activeWorkflow.id, editingNode.node.id, {
      params,
      pauseAfter,
      autoRun: autoRun && !inRunMode,
    });
    setActiveWorkflow(res.workflow);
    setSelectedNodeId(editingNode.node.id);
    const targetId = editingNode.node.id;
    setEditingNode(null);
    if (autoRun && activeRunId) {
      await api.runRunNode(activeWorkflow.id, activeRunId, targetId);
    }
  };

  const handleSwitchWorkflow = async (id: string) => {
    if (id === activeWorkflow?.id) return;
    setSelectedNodeId(null);
    setContextMenu(null);
    lastVisitedChildByParentRef.current.clear();
    activeWorkflowIdRef.current = id;
    await loadWorkflowById(id, { autoSelectActiveRun: true });
    window.setTimeout(() => void fitView({ padding: 0.35, maxZoom: 1, duration: 200 }), 40);
  };

  const handleCreateWorkflow = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newWorkflowName.trim();
    if (!name) return;

    const res = selectedTemplateId
      ? await api.useTemplate(selectedTemplateId, name)
      : await api.createWorkflow(name);

    setWorkflows((prev) => [res.workflow, ...prev]);
    setActiveWorkflow(res.workflow);
    activeWorkflowIdRef.current = res.workflow.id;
    setBlueprintStates({});
    setRuns([]);
    setActiveRunId(null);
    activeRunIdRef.current = null;
    setActiveRun(null);
    setSelectedNodeId(null);
    lastVisitedChildByParentRef.current.clear();
    setNewWorkflowName('');
    setSelectedTemplateId('');
    setShowNewWorkflowModal(false);
    window.setTimeout(() => void fitView({ padding: 0.35, maxZoom: 1, duration: 200 }), 40);
  };

  const handleSaveCurrentWorkflow = async (name: string) => {
    if (!activeWorkflow) return;
    const res = await api.updateWorkflow(activeWorkflow.id, {
      name,
      nodes: activeWorkflow.nodes,
    });
    setActiveWorkflow(res.workflow);
    setWorkflows((prev) =>
      prev.map((w) => (w.id === res.workflow.id ? res.workflow : w))
    );
  };

  const handleSaveAsNewWorkflow = async (name: string) => {
    if (!activeWorkflow) return;
    const res = await api.saveWorkflowAs(activeWorkflow.id, name);
    setWorkflows((prev) => [res.workflow, ...prev]);
    setActiveWorkflow(res.workflow);
    activeWorkflowIdRef.current = res.workflow.id;
    setBlueprintStates({});
    setRuns([]);
    setActiveRunId(null);
    activeRunIdRef.current = null;
    setActiveRun(null);
    setSelectedNodeId(null);
    window.setTimeout(() => void fitView({ padding: 0.35, maxZoom: 1, duration: 200 }), 40);
  };

  const handleSaveAsTemplate = async (name: string, clearParams: boolean) => {
    if (!activeWorkflow) return;
    await api.saveAsTemplate({
      fromWorkflowId: activeWorkflow.id,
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

  useEffect(() => {
    if (!deletingWorkflow) return;
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !deletingWorkflowBusy) {
        e.preventDefault();
        e.stopPropagation();
        setDeletingWorkflow(null);
      }
    };
    window.addEventListener('keydown', handleEscape, true);
    return () => window.removeEventListener('keydown', handleEscape, true);
  }, [deletingWorkflow, deletingWorkflowBusy]);

  const anyRunning = useMemo(
    () =>
      Object.values(states).some(
        (s) => s.status === 'running' || s.status === 'ready'
      ),
    [states]
  );

  const waitingNodeIds = useMemo(() => {
    if (!activeWorkflow) return [] as string[];
    return activeWorkflow.nodes
      .filter((n) => n.kind === 'tool' && states[n.id]?.status === 'waiting')
      .map((n) => n.id);
  }, [activeWorkflow, states]);

  const handleContinueWaiting = useCallback(async () => {
    if (waitingNodeIds.length === 0) return;
    for (const nodeId of waitingNodeIds) {
      await handleContinueNode(nodeId);
    }
  }, [waitingNodeIds, handleContinueNode]);

  const selectedNode = useMemo(
    () => activeWorkflow?.nodes.find((n) => n.id === selectedNodeId) || null,
    [activeWorkflow, selectedNodeId]
  );

  const hasChildrenById = useMemo(() => {
    const map = new Set<string>();
    if (!activeWorkflow) return map;
    for (const n of activeWorkflow.nodes) {
      if (n.parentId) map.add(n.parentId);
    }
    return map;
  }, [activeWorkflow]);

  const ensureNodeVisible = useCallback(
    (nodeId: string, willShowDrawer: boolean) => {
      const nodeEl = document.querySelector<HTMLElement>(
        `.mind-node[data-node-id="${CSS.escape(nodeId)}"]`
      );
      if (!nodeEl) return;
      const rect = nodeEl.getBoundingClientRect();
      const padLeft = 24;
      const padTop = 72;
      const padRight = willShowDrawer ? 412 : 24;
      const padBottom = 24;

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
        void setViewport({ x: vp.x + dx, y: vp.y + dy, zoom: vp.zoom }, { duration: 150 });
      }
    },
    [getViewport, setViewport]
  );

  // Canvas keyboard controls
  useEffect(() => {
    const handleCanvasKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) {
        return;
      }
      const hasBlockingOverlay = Boolean(
        contextMenu ||
          pendingTool ||
          editingNode ||
          showToolsModal ||
          showSaveModal ||
          showInputsModal ||
          showStartRunModal ||
          showNewWorkflowModal ||
          deletingWorkflow
      );
      if (!activeWorkflow || hasBlockingOverlay) {
        return;
      }

      const targetEl = e.target as HTMLElement | null;
      const hasOpenDropdown = Boolean(document.querySelector('.dropdown-menu'));
      const isEditable = isEditableTarget(targetEl);

      const shortcutAction = resolveCanvasShortcutAction(e, {
        hasActiveWorkflow: Boolean(activeWorkflow),
        hasBlockingOverlay,
        hasOpenDropdown,
        isEditable,
        selectedNodeKind: selectedNode?.kind ?? null,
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

      if (hasOpenDropdown || isEditable || isTopbarOrPopoverTarget(targetEl)) {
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
        const nextId = findNextMindmapNode(
          activeWorkflow,
          graph.nodes,
          selectedNodeId,
          e.key as NavDirection,
          lastVisitedChildByParentRef.current
        );
        if (!nextId) return;

        e.preventDefault();
        e.stopPropagation();

        setSelectedNodeId(nextId);
        ensureNodeVisible(nextId, true);
        const flowNodeEl = document.querySelector<HTMLElement>(
          `.react-flow__node[data-id="${CSS.escape(nextId)}"]`
        );
        flowNodeEl?.focus({ preventScroll: true });
        return;
      }

      if (e.key === 'Escape' && selectedNodeId) {
        e.preventDefault();
        e.stopPropagation();
        setSelectedNodeId(null);
        return;
      }

      if (e.key !== 'Tab') {
        return;
      }

      let targetNode: WorkflowNode | null = selectedNode;
      if (!targetNode) {
        const activeFlowNode = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>(
          '.react-flow__node[data-id]'
        );
        const focusedId = activeFlowNode?.getAttribute('data-id');
        if (focusedId) {
          targetNode = activeWorkflow.nodes.find((n) => n.id === focusedId) || null;
        }
      }
      if (!targetNode && hoveredNodeIdRef.current) {
        targetNode =
          activeWorkflow.nodes.find((n) => n.id === hoveredNodeIdRef.current) || null;
      }
      if (!targetNode) return;

      e.preventDefault();
      e.stopPropagation();

      const nodeEl = document.querySelector<HTMLElement>(
        `.mind-node[data-node-id="${CSS.escape(targetNode.id)}"]`
      );
      let x = window.innerWidth / 2;
      let y = window.innerHeight / 2;
      if (nodeEl) {
        const rect = nodeEl.getBoundingClientRect();
        const menuWidth = 176;
        const rightX = rect.right + 8;
        const leftX = rect.left - menuWidth - 8;
        x = rightX + menuWidth <= window.innerWidth - 16 || leftX < 16 ? rightX : leftX;
        y = rect.top;
      }
      handleOpenMenu(targetNode, x, y, true);
    };

    window.addEventListener('keydown', handleCanvasKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleCanvasKeyDown, true);
    };
  }, [
    activeWorkflow,
    graph.nodes,
    states,
    selectedNodeId,
    selectedNode,
    contextMenu,
    pendingTool,
    editingNode,
    showToolsModal,
    showSaveModal,
    showInputsModal,
    showStartRunModal,
    showNewWorkflowModal,
    deletingWorkflow,
    handleOpenMenu,
    handleRunNode,
    handleContinueNode,
    handleTriggerNewRun,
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

  const menuContextInfo = useMemo(() => {
    if (!contextMenu || !activeWorkflow) {
      return { context: {} as Record<string, string>, tools: [] as InstalledTool[] };
    }
    const { context: parentCtx, capabilities } = resolveClientNodeContext(
      activeWorkflow,
      contextMenu.node.id,
      toolsById,
      states,
      activeInputValues,
      Boolean(activeRunId)
    );
    return {
      context: parentCtx,
      tools: tools.filter((t) =>
        isToolApplicableClient(t.manifest, contextMenu.node, parentCtx, capabilities)
      ),
    };
  }, [contextMenu, activeWorkflow, tools, toolsById, states, activeInputValues, activeRunId]);

  const selectedNodeFollowUp = useMemo(() => {
    if (!selectedNode || selectedNode.kind !== 'tool' || !selectedNode.toolId || !activeWorkflow) {
      return { config: undefined, canFollowUp: false };
    }
    const manifest = toolsById.get(selectedNode.toolId);
    const config = manifest?.followUp;
    if (!config) {
      return { config: undefined, canFollowUp: false };
    }
    const { context } = resolveClientNodeContext(
      activeWorkflow,
      selectedNode.id,
      toolsById,
      states,
      activeInputValues,
      Boolean(activeRunId)
    );
    const requiredKeys = config.requiresContext || [];
    const hasRequiredContext =
      requiredKeys.length > 0
        ? requiredKeys.every((k) => Boolean(context[k]))
        : Boolean(states[selectedNode.id] || (!activeRunId && selectedNode.resolvedContext));
    return { config, canFollowUp: hasRequiredContext };
  }, [selectedNode, activeWorkflow, toolsById, states, activeInputValues, activeRunId]);

  const pendingParentContext = useMemo(() => {
    if (!pendingTool || !activeWorkflow) return {};
    return resolveClientNodeContext(
      activeWorkflow,
      pendingTool.parentNode.id,
      toolsById,
      states,
      activeInputValues,
      Boolean(activeRunId)
    ).context;
  }, [pendingTool, activeWorkflow, toolsById, states, activeInputValues, activeRunId]);

  const editingParentContext = useMemo(() => {
    if (!editingNode || !activeWorkflow || !editingNode.node.parentId) return {};
    return resolveClientNodeContext(
      activeWorkflow,
      editingNode.node.parentId,
      toolsById,
      states,
      activeInputValues,
      Boolean(activeRunId)
    ).context;
  }, [editingNode, activeWorkflow, toolsById, states, activeInputValues, activeRunId]);

  const workflowOptions = useMemo(
    () => workflows.map((wf) => ({ value: wf.id, label: wf.name })),
    [workflows]
  );

  const runOptions = useMemo<DropdownOption[]>(() => {
    const opts: DropdownOption[] = [
      { value: BLUEPRINT_VIEW_VALUE, label: '编排', deletable: false },
    ];
    for (const r of runs) {
      opts.push({
        value: r.id,
        label: r.name,
        statusDot: r.status,
        deletable: true,
      });
    }
    return opts;
  }, [runs]);

  const hasWaiting = waitingNodeIds.length > 0;
  const runActionLabel =
    runs.length > 0 || requiredInputs.totalCount > 0 ? '新一轮' : '执行';

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-group">
          <button
            type="button"
            className="brand-mark-btn"
            title="tmind"
            aria-label="tmind"
            onClick={() => void fitView({ ...FIT_VIEW_OPTIONS, duration: 200 })}
          >
            <Logo size={36} />
          </button>

          {activeWorkflow && (
            <Dropdown
              value={activeWorkflow.id}
              options={workflowOptions}
              placeholder={activeWorkflow.name}
              onChange={(id) => void handleSwitchWorkflow(id)}
              onDeleteOption={(opt) => {
                setDeleteWorkflowError(null);
                setDeletingWorkflow({ id: opt.value, name: opt.label });
              }}
              deleteOptionTitle="删除工作流"
              ariaLabel="选择工作流"
              variant="topbar"
            />
          )}

          <button
            type="button"
            className="icon-btn icon-btn-square"
            title="新建工作流"
            onClick={() => {
              setSelectedTemplateId('');
              setNewWorkflowName('');
              setShowNewWorkflowModal(true);
            }}
          >
            <Icon name="add" />
          </button>

          {activeWorkflow && runs.length > 0 && (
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
          )}

          {activeWorkflow && (
            <button
              type="button"
              className="icon-btn"
              onClick={() => setShowSaveModal(true)}
            >
              <Icon name="save" />
              <span>保存</span>
            </button>
          )}
        </div>

        <div className="topbar-group">
          {activeWorkflow && (
            <button
              type="button"
              className="icon-btn"
              onClick={() => setShowInputsModal(true)}
            >
              <Icon name="settings" />
              <span>输入</span>
              {requiredInputs.totalCount > 0 && (
                <span className="topbar-count">{requiredInputs.totalCount}</span>
              )}
            </button>
          )}

          <button
            type="button"
            className="icon-btn"
            onClick={() => setShowToolsModal(true)}
          >
            <Icon name="box" />
            <span>工具</span>
          </button>

          {anyRunning && activeWorkflow && (
            <button
              type="button"
              className="icon-btn"
              onClick={() => void handleStopActive()}
            >
              <Icon name="stop" />
              <span>停止</span>
            </button>
          )}

          {activeWorkflow && hasWaiting && (
            <button
              type="button"
              className="icon-btn"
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

      <ReactFlow
        nodes={flowNodes}
        edges={graph.edges}
        nodeTypes={nodeTypes}
        onNodesChange={handleNodesChange}
        onNodeClick={handleNodeClick}
        onNodeMouseEnter={handleNodeMouseEnter}
        onNodeMouseLeave={handleNodeMouseLeave}
        onPaneClick={handlePaneClick}
        fitView
        fitViewOptions={FIT_VIEW_OPTIONS}
        minZoom={0.3}
        maxZoom={1.4}
        nodesDraggable={false}
        nodesConnectable={false}
        deleteKeyCode={null}
        proOptions={{ hideAttribution: true }}
      />

      {contextMenu && (
        <ContextMenu
          key={`${contextMenu.node.id}-${contextMenu.openedAt}`}
          x={contextMenu.x}
          y={contextMenu.y}
          targetNode={contextMenu.node}
          parentContext={menuContextInfo.context}
          workflowInputs={activeWorkflow?.inputs}
          inputValues={activeInputValues}
          tools={menuContextInfo.tools}
          nodeStatus={states[contextMenu.node.id]?.status || 'idle'}
          hasChildren={hasChildrenById.has(contextMenu.node.id)}
          externalUrl={states[contextMenu.node.id]?.externalUrl}
          isRunning={
            states[contextMenu.node.id]?.status === 'running' ||
            states[contextMenu.node.id]?.status === 'ready'
          }
          canEditNode={canEditNode(contextMenu.node)}
          openedByKeyboard={contextMenu.openedByKeyboard}
          onSelectTool={(t) => void handleSelectToolFromMenu(t)}
          onEditNode={handleStartEditNode}
          onEditInputs={() => setShowInputsModal(true)}
          onStartRun={handleTriggerNewRun}
          onRunNode={(id) => void handleRunNode(id)}
          onContinueNode={(id) => void handleContinueNode(id)}
          onStopNode={(id) => void handleStopNode(id)}
          onTogglePauseAfter={(node) => void handleTogglePauseAfter(node)}
          onOpenExternal={handleOpenExternal}
          onDeleteNode={(id) => void handleDeleteNode(id)}
          onOpenToolsModal={() => setShowToolsModal(true)}
          onClose={() => setContextMenu(null)}
        />
      )}

      {pendingTool && (
        <ParamModal
          tool={pendingTool.tool}
          parentContext={pendingParentContext}
          workflowInputs={activeWorkflow?.inputs}
          inputValues={activeInputValues}
          mode="create"
          onCancel={() => setPendingTool(null)}
          onSave={handleSaveNewNode}
        />
      )}

      {editingNode && (
        <ParamModal
          tool={editingNode.tool}
          parentContext={editingParentContext}
          workflowInputs={activeWorkflow?.inputs}
          inputValues={activeInputValues}
          initialValues={editingNode.node.params}
          initialPauseAfter={Boolean(editingNode.node.pauseAfter)}
          mode="edit"
          onCancel={() => setEditingNode(null)}
          onSave={handleSaveEditNode}
        />
      )}

      {selectedNode && selectedNode.kind === 'root' && activeWorkflow && (
        <WorkflowInputsDrawer
          workflow={activeWorkflow}
          toolsById={toolsById}
          requiredInputs={requiredInputs}
          activeRun={activeRunId ? activeRun : null}
          runActionLabel={runActionLabel}
          onEditInputs={() => setShowInputsModal(true)}
          onStartRun={handleTriggerNewRun}
          onEditNode={handleStartEditNode}
          onPromoteMissingParam={handlePromoteMissingParam}
          onDeclareInferredInput={handleDeclareInferredInput}
          onClose={() => setSelectedNodeId(null)}
        />
      )}

      {selectedNode && selectedNode.kind === 'tool' && (
        <OutputDrawer
          node={selectedNode}
          displayTitle={states[selectedNode.id]?.resolvedTitle || selectedNode.title}
          hasChildren={hasChildrenById.has(selectedNode.id)}
          runtime={states[selectedNode.id]}
          canEdit={canEditNode(selectedNode)}
          followUp={selectedNodeFollowUp.config}
          canFollowUp={selectedNodeFollowUp.canFollowUp}
          onEdit={() => handleStartEditNode(selectedNode)}
          onRun={() => void handleRunNode(selectedNode.id)}
          onContinue={() => void handleContinueNode(selectedNode.id)}
          onStop={() => void handleStopNode(selectedNode.id)}
          onOpenExternal={handleOpenExternal}
          onFollowUp={(input) => handleFollowUpNode(selectedNode.id, input)}
          onClose={() => setSelectedNodeId(null)}
        />
      )}

      {showInputsModal && activeWorkflow && (
        <WorkflowInputsModal
          initialInputs={activeWorkflow.inputs || []}
          onCancel={() => setShowInputsModal(false)}
          onSave={handleSaveWorkflowInputs}
        />
      )}

      {showStartRunModal && activeWorkflow && (
        <StartRunModal
          workflowName={activeWorkflow.name}
          inputs={requiredInputs.inputs.map((i) => i.field)}
          missingNodeParams={requiredInputs.missingNodeParams}
          nextRunIndex={runs.length + 1}
          onCancel={() => setShowStartRunModal(false)}
          onOpenInputsConfig={() => setShowInputsModal(true)}
          onSubmit={handleCreateAndStartRun}
        />
      )}

      {showSaveModal && activeWorkflow && (
        <SaveModal
          workflow={activeWorkflow}
          onSaveCurrent={handleSaveCurrentWorkflow}
          onSaveAsWorkflow={handleSaveAsNewWorkflow}
          onSaveAsTemplate={handleSaveAsTemplate}
          onClose={() => setShowSaveModal(false)}
        />
      )}

      {showToolsModal && (
        <ToolsModal
          onClose={() => setShowToolsModal(false)}
          onChanged={loadTools}
        />
      )}

      {showNewWorkflowModal && (
        <div className="modal-backdrop" onMouseDown={() => setShowNewWorkflowModal(false)}>
          <div className="modal-panel" onMouseDown={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2 className="modal-title">新建工作流</h2>
              <button
                type="button"
                className="node-action-btn"
                onClick={() => setShowNewWorkflowModal(false)}
              >
                <Icon name="close" />
              </button>
            </div>
            <form onSubmit={handleCreateWorkflow} className="form-stack">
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
                disabled={deletingWorkflowBusy}
                onClick={() => setDeletingWorkflow(null)}
              >
                <Icon name="close" />
              </button>
            </div>

            <p className="confirm-target">{deletingWorkflow.name}</p>

            {deleteWorkflowError && <p className="error-text">{deleteWorkflowError}</p>}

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
