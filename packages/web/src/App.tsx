import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type NodeMouseHandler,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { api } from './api';
import {
  buildMindmapGraph,
  isToolApplicableClient,
  resolveClientNodeContext,
} from './layout';
import type {
  InstalledTool,
  NodeRuntimeState,
  TemplateDocument,
  WorkflowDocument,
  WorkflowNode,
} from './types';
import { MindNode } from './components/MindNode';
import { ContextMenu } from './components/ContextMenu';
import { ParamModal } from './components/ParamModal';
import { OutputDrawer } from './components/OutputDrawer';
import { ToolsModal } from './components/ToolsModal';
import { SaveModal } from './components/SaveModal';
import { Icon } from './components/Icon';

const nodeTypes = {
  mindNode: MindNode,
};

interface ContextMenuState {
  x: number;
  y: number;
  node: WorkflowNode;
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
  const { fitView } = useReactFlow();

  const [workflows, setWorkflows] = useState<WorkflowDocument[]>([]);
  const [templates, setTemplates] = useState<TemplateDocument[]>([]);
  const [activeWorkflow, setActiveWorkflow] = useState<WorkflowDocument | null>(null);
  const [tools, setTools] = useState<InstalledTool[]>([]);
  const [states, setStates] = useState<Record<string, NodeRuntimeState>>({});

  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [pendingTool, setPendingTool] = useState<PendingToolState | null>(null);
  const [editingNode, setEditingNode] = useState<EditingNodeState | null>(null);
  const [showToolsModal, setShowToolsModal] = useState(false);
  const [showSaveModal, setShowSaveModal] = useState(false);
  const [showNewWorkflowModal, setShowNewWorkflowModal] = useState(false);
  const [newWorkflowName, setNewWorkflowName] = useState('');
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>('');
  const [fontsReady, setFontsReady] = useState(false);

  const activeWorkflowIdRef = useRef<string | null>(null);
  activeWorkflowIdRef.current = activeWorkflow?.id ?? null;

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

  const loadWorkflowById = useCallback(async (id: string) => {
    const res = await api.getWorkflow(id);
    setActiveWorkflow(res.workflow);
    setStates(res.states);
  }, []);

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
      const detail = await api.getWorkflow(first.id);
      setActiveWorkflow(detail.workflow);
      setStates(detail.states);
      window.setTimeout(() => void fitView({ padding: 0.35, maxZoom: 1, duration: 200 }), 40);
    }
  }, [fitView]);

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
            if (st.workflowId === activeWorkflowIdRef.current) {
              setStates((prev) => ({ ...prev, [st.nodeId]: st }));
            }
          } else if (msg.type === 'tools:updated') {
            void loadTools();
          } else if (msg.type === 'workflow:updated') {
            const payload = msg.payload as { workflowId: string };
            if (payload.workflowId === activeWorkflowIdRef.current) {
              void loadWorkflowById(payload.workflowId);
            }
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
  }, [loadTools, loadWorkflowById]);

  const handleOpenMenu = useCallback((node: WorkflowNode, x: number, y: number) => {
    setContextMenu({ node, x, y });
  }, []);

  const handleRunNode = useCallback(async (nodeId: string) => {
    if (!activeWorkflowIdRef.current) return;
    setSelectedNodeId(nodeId);
    await api.runNode(activeWorkflowIdRef.current, nodeId);
  }, []);

  const handleStopNode = useCallback(async (nodeId: string) => {
    if (!activeWorkflowIdRef.current) return;
    await api.stopNode(activeWorkflowIdRef.current, nodeId);
  }, []);

  const handleDeleteNode = useCallback(async (nodeId: string) => {
    if (!activeWorkflowIdRef.current) return;
    const res = await api.deleteNode(activeWorkflowIdRef.current, nodeId);
    setActiveWorkflow(res.workflow);
    setSelectedNodeId((prev) => (prev === nodeId ? null : prev));
  }, []);

  const handleStartEditNode = useCallback(
    (node: WorkflowNode) => {
      if (node.kind !== 'tool' || !node.toolId) return;
      const tool = installedById.get(node.toolId);
      if (!tool || !(tool.manifest.params?.length)) return;
      setEditingNode({ node, tool });
    },
    [installedById]
  );

  const graph = useMemo(() => {
    if (!activeWorkflow) return { nodes: [], edges: [] };
    void fontsReady;
    return buildMindmapGraph(activeWorkflow, toolsById, states, {
      onOpenMenu: handleOpenMenu,
      onRun: (id) => void handleRunNode(id),
      onStop: (id) => void handleStopNode(id),
      onDelete: (id) => void handleDeleteNode(id),
    });
  }, [activeWorkflow, toolsById, states, fontsReady, handleOpenMenu, handleRunNode, handleStopNode, handleDeleteNode]);

  const flowNodes = useMemo(
    () =>
      graph.nodes.map((n) => ({
        ...n,
        selected: n.id === selectedNodeId,
      })),
    [graph.nodes, selectedNodeId]
  );

  const handleNodeClick: NodeMouseHandler = (_e, node) => {
    setContextMenu(null);
    setSelectedNodeId(node.id);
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

    const res = await api.createNode(activeWorkflow.id, {
      parentId: parentNode.id,
      toolId: tool.manifest.id,
      params: {},
      autoRun: true,
    });
    setActiveWorkflow(res.workflow);
    setSelectedNodeId(res.node.id);
  };

  const handleSubmitParams = async (params: Record<string, unknown>) => {
    if (!pendingTool || !activeWorkflow) return;
    const res = await api.createNode(activeWorkflow.id, {
      parentId: pendingTool.parentNode.id,
      toolId: pendingTool.tool.manifest.id,
      params,
      autoRun: true,
    });
    setActiveWorkflow(res.workflow);
    setPendingTool(null);
    setSelectedNodeId(res.node.id);
  };

  const handleSubmitEditParams = async (params: Record<string, unknown>) => {
    if (!editingNode || !activeWorkflow) return;
    const res = await api.updateNode(activeWorkflow.id, editingNode.node.id, {
      params,
      autoRun: true,
    });
    setActiveWorkflow(res.workflow);
    setSelectedNodeId(editingNode.node.id);
    setEditingNode(null);
  };

  const handleSwitchWorkflow = async (id: string) => {
    setSelectedNodeId(null);
    setContextMenu(null);
    await loadWorkflowById(id);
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
    setStates({});
    setSelectedNodeId(null);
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
    setStates({});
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

  const anyRunning = useMemo(
    () =>
      Object.values(states).some(
        (s) => s.status === 'running' || s.status === 'ready'
      ),
    [states]
  );

  const selectedNode = useMemo(
    () => activeWorkflow?.nodes.find((n) => n.id === selectedNodeId) || null,
    [activeWorkflow, selectedNodeId]
  );

  const canEditNode = useCallback(
    (node: WorkflowNode | null): boolean => {
      if (!node || node.kind !== 'tool' || !node.toolId) return false;
      const manifest = toolsById.get(node.toolId);
      return Boolean(manifest?.params && manifest.params.length > 0);
    },
    [toolsById]
  );

  const applicableToolsForMenu = useMemo(() => {
    if (!contextMenu || !activeWorkflow) return [];
    const { context: parentCtx, capabilities } = resolveClientNodeContext(
      activeWorkflow,
      contextMenu.node.id,
      toolsById,
      states
    );
    return tools.filter((t) =>
      isToolApplicableClient(t.manifest, contextMenu.node, parentCtx, capabilities)
    );
  }, [contextMenu, activeWorkflow, tools, toolsById, states]);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-group">
          {activeWorkflow && (
            <div className="workflow-select-wrap">
              <select
                className="workflow-select"
                value={activeWorkflow.id}
                onChange={(e) => void handleSwitchWorkflow(e.target.value)}
                aria-label="选择工作流"
              >
                {workflows.map((wf) => (
                  <option key={wf.id} value={wf.id}>
                    {wf.name}
                  </option>
                ))}
              </select>
              <Icon name="chevron-down" color="#6A6A6A" />
            </div>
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
              onClick={() => void api.stopWorkflow(activeWorkflow.id)}
            >
              <Icon name="stop" />
              <span>停止</span>
            </button>
          )}

          {activeWorkflow && (
            <button
              type="button"
              className="primary-btn"
              onClick={() => void api.runWorkflow(activeWorkflow.id)}
            >
              <Icon name="play" color="#FFFFFF" />
              <span>执行</span>
            </button>
          )}
        </div>
      </header>

      <ReactFlow
        nodes={flowNodes}
        edges={graph.edges}
        nodeTypes={nodeTypes}
        onNodeClick={handleNodeClick}
        onPaneClick={handlePaneClick}
        fitView
        fitViewOptions={{ padding: 0.35, maxZoom: 1 }}
        minZoom={0.3}
        maxZoom={1.4}
        nodesDraggable={false}
        nodesConnectable={false}
        proOptions={{ hideAttribution: true }}
      />

      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          targetNode={contextMenu.node}
          tools={applicableToolsForMenu}
          isRunning={
            states[contextMenu.node.id]?.status === 'running' ||
            states[contextMenu.node.id]?.status === 'ready'
          }
          canEditNode={canEditNode(contextMenu.node)}
          onSelectTool={(t) => void handleSelectToolFromMenu(t)}
          onEditNode={handleStartEditNode}
          onRunNode={(id) => void handleRunNode(id)}
          onStopNode={(id) => void handleStopNode(id)}
          onDeleteNode={(id) => void handleDeleteNode(id)}
          onOpenToolsModal={() => setShowToolsModal(true)}
          onClose={() => setContextMenu(null)}
        />
      )}

      {pendingTool && (
        <ParamModal
          tool={pendingTool.tool}
          onCancel={() => setPendingTool(null)}
          onSubmit={handleSubmitParams}
        />
      )}

      {editingNode && (
        <ParamModal
          tool={editingNode.tool}
          initialValues={editingNode.node.params}
          submitLabel="更新并执行"
          onCancel={() => setEditingNode(null)}
          onSubmit={handleSubmitEditParams}
        />
      )}

      {selectedNode && selectedNode.kind === 'tool' && (
        <OutputDrawer
          node={selectedNode}
          runtime={states[selectedNode.id]}
          canEdit={canEditNode(selectedNode)}
          onEdit={() => handleStartEditNode(selectedNode)}
          onRun={() => void handleRunNode(selectedNode.id)}
          onStop={() => void handleStopNode(selectedNode.id)}
          onClose={() => setSelectedNodeId(null)}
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
    </div>
  );
};

export const App: React.FC = () => (
  <ReactFlowProvider>
    <WorkspaceCanvas />
  </ReactFlowProvider>
);
