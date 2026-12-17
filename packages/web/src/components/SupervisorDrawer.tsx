import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  SupervisorConfig,
  SupervisorEvent,
  SupervisorRuntimeState,
  SupervisorStatus,
} from '../types';
import { Icon } from './Icon';

export interface SupervisorDrawerProps {
  sessions: SupervisorRuntimeState[];
  activeSupervisorIds: string[];
  selectedSessionId: string | null;
  onSelectSession: (supervisorId: string) => void;
  events: SupervisorEvent[];
  selectedScopeNodeIds?: string[];
  selectedScopeTargetIds?: string[];
  selectedScopeLabel?: string;
  onStart: (
    config: Partial<SupervisorConfig> & {
      supervisorId?: string;
      fresh?: boolean;
      resetBudget?: boolean;
      targetNodeIds?: string[];
    }
  ) => Promise<void>;
  onStop: (options?: { supervisorId?: string; all?: boolean }) => Promise<void>;
  onUpdateConfig?: (
    config: Partial<SupervisorConfig> & { supervisorId?: string }
  ) => Promise<void>;
  onSendGuidance: (message: string, supervisorId?: string) => Promise<void>;
  onResolveToolApproval?: (payload: {
    supervisorId?: string;
    approvalId: string;
    decision: 'approve' | 'reject';
  }) => Promise<void>;
  onOpenToolRun?: (toolRunId: string) => void;
  onFocusNode?: (nodeId: string) => void;
  onOpenExternal?: (url: string) => void;
  onClose: () => void;
}

export function formatSupervisorStatusLabel(status?: SupervisorStatus): string {
  switch (status) {
    case 'watching':
      return '巡检中';
    case 'diagnosing':
      return '诊断中';
    case 'acting':
      return '处理中';
    case 'paused':
      return '已暂停';
    case 'escalated':
      return '待介入';
    case 'completed':
      return '已完成';
    case 'stopped':
      return '已停止';
    case 'failed':
      return '异常';
    default:
      return '未启动';
  }
}

function getStatusDotClass(status?: SupervisorStatus, isLive?: boolean): string {
  if (isLive) return 'running';
  if (status === 'completed') return 'success';
  if (status === 'escalated' || status === 'failed') return 'failed';
  if (status === 'paused') return 'waiting';
  return 'stopped';
}

function formatEventTime(iso: string): string {
  try {
    const d = new Date(iso);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  } catch {
    return '';
  }
}

function formatElapsedSec(sinceIso?: string, nowMs = Date.now()): string {
  if (!sinceIso) return '';
  const ts = Date.parse(sinceIso);
  if (!Number.isFinite(ts)) return '';
  const sec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m${String(s).padStart(2, '0')}s`;
}

function formatEventTag(event: SupervisorEvent): string {
  if (event.kind === 'user') return '人工指令';
  if (event.kind === 'trigger') return '卡点';
  if (event.kind === 'diagnosis') return '诊断';
  if (event.kind === 'complete') return '验收通过';
  if (event.kind === 'escalate') return '请求介入';
  if (event.kind === 'system') return '状态';
  if (event.kind === 'result') return event.ok === false ? '执行失败' : '结果';
  switch (event.action) {
    case 'follow_up':
      return '派发修复';
    case 'run_node':
      return '重跑节点';
    case 'continue_node':
      return '推进节点';
    case 'stop_node':
      return '终止节点';
    case 'tree_select':
      return '定向重跑';
    case 'invoke_tool':
      return '调用插件';
    case 'tool_approval':
      return '工具审批';
    case 'shell':
      return '环境修复';
    case 'wait':
      return '等待观察';
    default:
      return '动作';
  }
}

export const SupervisorDrawer: React.FC<SupervisorDrawerProps> = ({
  sessions,
  activeSupervisorIds,
  selectedSessionId,
  onSelectSession,
  events,
  selectedScopeNodeIds,
  selectedScopeTargetIds,
  selectedScopeLabel,
  onStart,
  onStop,
  onUpdateConfig,
  onSendGuidance,
  onResolveToolApproval,
  onOpenToolRun,
  onFocusNode,
  onOpenExternal,
  onClose,
}) => {
  const listRef = useRef<HTMLDivElement>(null);
  const guidanceInputRef = useRef<HTMLTextAreaElement>(null);
  const isNearBottomRef = useRef(true);
  const prevSessionIdRef = useRef<string | null>(null);
  const activeSet = useMemo(() => new Set(activeSupervisorIds), [activeSupervisorIds]);

  const orderedSessions = useMemo(() => [...sessions].reverse(), [sessions]);
  const state = useMemo(() => {
    if (sessions.length === 0) return null;
    if (selectedSessionId) {
      const exact = sessions.find((s) => (s.id || 'default') === selectedSessionId);
      if (exact) return exact;
    }
    return orderedSessions[0] || null;
  }, [sessions, orderedSessions, selectedSessionId]);

  const [composingNew, setComposingNew] = useState(false);
  const [editingConfig, setEditingConfig] = useState(false);
  const [goalDraft, setGoalDraft] = useState('');
  const [systemPromptDraft, setSystemPromptDraft] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [maxInterventionsDraft, setMaxInterventionsDraft] = useState('10');
  const [maxNodeRetriesDraft, setMaxNodeRetriesDraft] = useState('3');
  const [idleSecondsDraft, setIdleSecondsDraft] = useState('120');
  const [allowShell, setAllowShell] = useState(true);
  const [allowToolInvocation, setAllowToolInvocation] = useState(true);
  const [autoApproveTools, setAutoApproveTools] = useState(false);
  const [useSelectedScope, setUseSelectedScope] = useState(true);
  const [guidanceDraft, setGuidanceDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Record<string, true>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [hasUnseenEvents, setHasUnseenEvents] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const hasCanvasSelection = Boolean(selectedScopeNodeIds && selectedScopeNodeIds.length > 0);
  const showAttachForm = composingNew || !state;

  const currentId = state?.id || 'default';
  const status = state?.status;
  const isLive = Boolean(state && activeSet.has(currentId));
  const isBusyThinking = isLive && (status === 'diagnosing' || status === 'acting');
  const statusLabel = showAttachForm && composingNew
    ? '新建线程'
    : editingConfig
      ? '调整配置'
      : isLive
        ? formatSupervisorStatusLabel(status)
        : status === 'watching' || status === 'diagnosing' || status === 'acting'
          ? '已停止'
          : formatSupervisorStatusLabel(status);

  useEffect(() => {
    if (hasCanvasSelection) {
      setUseSelectedScope(true);
    }
  }, [hasCanvasSelection]);

  // Reset edit mode when switching sessions
  useEffect(() => {
    setEditingConfig(false);
    setError(null);
  }, [state?.id]);

  // Live elapsed timer during diagnosing / acting
  useEffect(() => {
    if (!isBusyThinking) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isBusyThinking, state?.updatedAt]);

  // Smart auto-scroll: follow bottom unless user scrolled up to read history
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const switchedSession = prevSessionIdRef.current !== (state?.id ?? null);
    prevSessionIdRef.current = state?.id ?? null;

    if (switchedSession || isNearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      isNearBottomRef.current = true;
      setHasUnseenEvents(false);
    } else if (events.length > 0) {
      setHasUnseenEvents(true);
    }
  }, [events.length, state?.id]);

  useEffect(() => {
    const el = guidanceInputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [guidanceDraft, state?.id]);

  const handleTimelineScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceToBottom <= 48;
    isNearBottomRef.current = nearBottom;
    if (nearBottom) {
      setHasUnseenEvents(false);
    }
  };

  const scrollToBottom = () => {
    const el = listRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    isNearBottomRef.current = true;
    setHasUnseenEvents(false);
  };

  const openComposeNew = () => {
    setError(null);
    setEditingConfig(false);
    setGoalDraft('');
    setSystemPromptDraft('');
    setMaxInterventionsDraft('10');
    setMaxNodeRetriesDraft('3');
    setIdleSecondsDraft('120');
    setAllowShell(true);
    setAllowToolInvocation(true);
    setAutoApproveTools(false);
    setShowAdvanced(false);
    setComposingNew(true);
  };

  const openEditConfig = () => {
    if (!state) return;
    setError(null);
    setComposingNew(false);
    setGoalDraft(state.config.goal || '');
    setSystemPromptDraft(state.config.systemPrompt || '');
    setMaxInterventionsDraft(String(state.config.maxInterventions ?? state.maxInterventions ?? 10));
    setMaxNodeRetriesDraft(String(state.config.maxNodeRetries ?? 3));
    setIdleSecondsDraft(String(Math.round((state.config.idleTimeoutMs ?? 120_000) / 1000)));
    setAllowShell(state.config.allowShell !== false);
    setAllowToolInvocation(state.config.allowToolInvocation !== false);
    setAutoApproveTools(state.config.autoApproveTools === true);
    setShowAdvanced(
      Boolean(
        state.config.systemPrompt ||
          state.config.autoApproveTools === true ||
          state.config.allowToolInvocation === false
      )
    );
    setEditingConfig(true);
  };

  const parseAdvancedConfig = (prevAutoApprove?: boolean): Partial<SupervisorConfig> => {
    const parsedMaxInterventions = Number.parseInt(maxInterventionsDraft, 10);
    const parsedMaxRetries = Number.parseInt(maxNodeRetriesDraft, 10);
    const parsedIdleSec = Number.parseInt(idleSecondsDraft, 10);
    return {
      ...(Number.isFinite(parsedMaxInterventions) && parsedMaxInterventions > 0
        ? { maxInterventions: parsedMaxInterventions }
        : {}),
      ...(Number.isFinite(parsedMaxRetries) && parsedMaxRetries > 0
        ? { maxNodeRetries: parsedMaxRetries }
        : {}),
      ...(Number.isFinite(parsedIdleSec) && parsedIdleSec >= 0
        ? { idleTimeoutMs: parsedIdleSec * 1000 }
        : {}),
      allowShell,
      allowToolInvocation,
      ...(autoApproveTools
        ? { autoApproveTools: true }
        : prevAutoApprove === true
          ? { autoApproveTools: false }
          : {}),
    };
  };

  const handleStartFresh = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const scoped = hasCanvasSelection && useSelectedScope;
      const singleAnchorId =
        scoped && selectedScopeTargetIds && selectedScopeTargetIds.length === 1
          ? selectedScopeTargetIds[0]
          : undefined;
      await onStart({
        enabled: true,
        fresh: true,
        ...(singleAnchorId ? { anchorNodeId: singleAnchorId } : {}),
        ...(goalDraft.trim() ? { goal: goalDraft.trim() } : {}),
        ...(systemPromptDraft.trim() ? { systemPrompt: systemPromptDraft.trim() } : {}),
        ...parseAdvancedConfig(),
        ...(scoped && !singleAnchorId && selectedScopeNodeIds
          ? { scopeNodeIds: selectedScopeNodeIds }
          : {}),
        ...(scoped && selectedScopeTargetIds ? { targetNodeIds: selectedScopeTargetIds } : {}),
      });
      setGoalDraft('');
      setSystemPromptDraft('');
      setShowAdvanced(false);
      setComposingNew(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveEditConfig = async () => {
    if (busy || !state || !onUpdateConfig) return;
    setBusy(true);
    setError(null);
    try {
      await onUpdateConfig({
        supervisorId: currentId,
        goal: goalDraft.trim(),
        systemPrompt: systemPromptDraft.trim(),
        ...parseAdvancedConfig(state.config.autoApproveTools),
      });
      setEditingConfig(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleResumeCurrent = async (forceResetBudget = false) => {
    if (busy || !state) return;
    setBusy(true);
    setError(null);
    try {
      await onStart({
        enabled: true,
        supervisorId: currentId,
        resetBudget: forceResetBudget || status === 'escalated' || status === 'completed',
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleStop = async (stopAll = false) => {
    if (busy || !state) return;
    setBusy(true);
    setError(null);
    try {
      await onStop(stopAll ? { all: true } : { supervisorId: currentId });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleGuidanceSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const text = guidanceDraft.trim();
    if (!text || busy || !state) return;
    setBusy(true);
    setError(null);
    try {
      await onSendGuidance(text, currentId);
      setGuidanceDraft('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleResolveApproval = async (decision: 'approve' | 'reject') => {
    if (busy || !state?.pendingToolApproval || !onResolveToolApproval) return;
    setBusy(true);
    setError(null);
    try {
      await onResolveToolApproval({
        supervisorId: currentId,
        approvalId: state.pendingToolApproval.id,
        decision,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      if (prev[id]) {
        const next = { ...prev };
        delete next[id];
        return next;
      }
      return { ...prev, [id]: true };
    });
  };

  const handleCopyDetail = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => {
        setCopiedId((prev) => (prev === id ? null : prev));
      }, 1500);
    } catch {
      // ignore clipboard denial
    }
  };

  const liveElapsedText = isBusyThinking ? formatElapsedSec(state?.updatedAt, nowMs) : '';

  return (
    <aside className="output-drawer supervisor-drawer" aria-label="流水线监工">
      <div className="drawer-header">
        <div className="supervisor-title-wrap">
          <span
            className={`status-dot ${
              showAttachForm && composingNew ? 'stopped' : getStatusDotClass(status, isLive)
            }`}
          />
          <h2 className="drawer-title">
            <span>监工</span>
            <span className="drawer-title-detail">{statusLabel}</span>
          </h2>
        </div>
        <div className="drawer-actions">
          {!showAttachForm && state?.externalUrl && onOpenExternal && (
            <button
              type="button"
              className="node-action-btn"
              title="外部打开"
              onClick={() => onOpenExternal(state.externalUrl!)}
            >
              <Icon name="external" />
            </button>
          )}
          {!showAttachForm && state && onUpdateConfig && (
            <button
              type="button"
              className={`node-action-btn ${editingConfig ? 'accent' : ''}`}
              title={editingConfig ? '关闭配置' : '监工配置'}
              disabled={busy}
              onClick={() => {
                if (editingConfig) {
                  setEditingConfig(false);
                  setError(null);
                } else {
                  openEditConfig();
                }
              }}
            >
              <Icon name="settings" color={editingConfig ? '#0071E3' : undefined} />
            </button>
          )}
          {!showAttachForm && state && (
            isLive ? (
              <button
                type="button"
                className="node-action-btn"
                title="暂停当前监工"
                disabled={busy}
                onClick={() => void handleStop(false)}
              >
                <Icon name="pause" />
              </button>
            ) : (
              <button
                type="button"
                className="node-action-btn accent"
                title={
                  state.mode === 'external' ? '由内置监工继续接管' : '继续此监工线程'
                }
                disabled={busy}
                onClick={() => void handleResumeCurrent(false)}
              >
                <Icon name="play" color="#0071E3" />
              </button>
            )
          )}
          {sessions.length > 0 && (
            <button
              type="button"
              className={`node-action-btn ${composingNew ? 'accent' : ''}`}
              title={composingNew ? '返回线程列表' : '新建监工线程'}
              onClick={() => {
                if (composingNew) {
                  setError(null);
                  setComposingNew(false);
                } else {
                  openComposeNew();
                }
              }}
            >
              <Icon name="add" color={composingNew ? '#0071E3' : undefined} />
            </button>
          )}
          <button type="button" className="node-action-btn" title="关闭" onClick={onClose}>
            <Icon name="close" />
          </button>
        </div>
      </div>

      {orderedSessions.length > 1 && (
        <div className="supervisor-session-bar">
          <div className="supervisor-session-tabs" role="tablist" aria-label="监工线程">
            {orderedSessions.map((session, idx) => {
              const sid = session.id || 'default';
              const isSelected = !composingNew && sid === currentId;
              const sessionLive = activeSet.has(sid);
              const label =
                session.label ||
                (session.scopeNodeIds?.length
                  ? `${session.scopeNodeIds.length} 节点`
                  : `线程 #${orderedSessions.length - idx}`);
              return (
                <button
                  key={sid}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  className={`supervisor-session-tab ${isSelected ? 'is-selected' : ''}`}
                  title={`${label} · ${
                    sessionLive
                      ? formatSupervisorStatusLabel(session.status)
                      : session.status === 'watching' ||
                          session.status === 'diagnosing' ||
                          session.status === 'acting'
                        ? '已停止'
                        : formatSupervisorStatusLabel(session.status)
                  }`}
                  onClick={() => {
                    setComposingNew(false);
                    setEditingConfig(false);
                    setError(null);
                    onSelectSession(sid);
                  }}
                >
                  <span className={`status-dot ${getStatusDotClass(session.status, sessionLive)}`} />
                  <span className="supervisor-session-tab-label">{label}</span>
                </button>
              );
            })}
          </div>
          {activeSupervisorIds.length > 1 && (
            <button
              type="button"
              className="node-action-btn supervisor-stop-all-btn"
              title="暂停全部监工"
              disabled={busy}
              onClick={() => void handleStop(true)}
            >
              <Icon name="stop" />
            </button>
          )}
        </div>
      )}

      {showAttachForm || editingConfig ? (
        <div className="supervisor-attach-form">
          {showAttachForm && hasCanvasSelection && (
            <div className="supervisor-scope-toggle" role="radiogroup" aria-label="监听范围">
              <button
                type="button"
                role="radio"
                aria-checked={useSelectedScope}
                className={`supervisor-scope-chip ${useSelectedScope ? 'is-selected' : ''}`}
                onClick={() => setUseSelectedScope(true)}
              >
                {selectedScopeLabel || `选中分支 (${selectedScopeNodeIds!.length})`}
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={!useSelectedScope}
                className={`supervisor-scope-chip ${!useSelectedScope ? 'is-selected' : ''}`}
                onClick={() => setUseSelectedScope(false)}
              >
                全流程
              </button>
            </div>
          )}
          <div className="field-group">
            <div className="field-label-row">
              <label className="field-label" htmlFor="drawer-supervisor-goal">
                目标
              </label>
              <button
                type="button"
                className="link-inline-btn"
                onClick={() => setShowAdvanced((v) => !v)}
              >
                {showAdvanced ? '收起选项' : '更多选项'}
              </button>
            </div>
            <textarea
              id="drawer-supervisor-goal"
              className="textarea-input supervisor-goal-input"
              rows={2}
              value={goalDraft}
              placeholder="留空默认：本次涉及节点全部成功且无失败用例"
              onChange={(e) => setGoalDraft(e.target.value)}
            />
          </div>

          {showAdvanced && (
            <div className="supervisor-advanced-grid">
              <div className="field-group">
                <label className="field-label" htmlFor="drawer-sup-max-interventions">
                  最大介入次数
                </label>
                <input
                  id="drawer-sup-max-interventions"
                  type="number"
                  min={1}
                  max={50}
                  className="text-input"
                  value={maxInterventionsDraft}
                  onChange={(e) => setMaxInterventionsDraft(e.target.value)}
                />
              </div>
              <div className="field-group">
                <label className="field-label" htmlFor="drawer-sup-max-retries">
                  单节点最大重试
                </label>
                <input
                  id="drawer-sup-max-retries"
                  type="number"
                  min={1}
                  max={20}
                  className="text-input"
                  value={maxNodeRetriesDraft}
                  onChange={(e) => setMaxNodeRetriesDraft(e.target.value)}
                />
              </div>
              <div className="field-group">
                <label className="field-label" htmlFor="drawer-sup-idle-sec">
                  卡住判定（秒）
                </label>
                <input
                  id="drawer-sup-idle-sec"
                  type="number"
                  min={0}
                  max={3600}
                  className="text-input"
                  value={idleSecondsDraft}
                  onChange={(e) => setIdleSecondsDraft(e.target.value)}
                />
              </div>
              <div className="field-group supervisor-advanced-check">
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={allowShell}
                    onChange={(e) => setAllowShell(e.target.checked)}
                  />
                  <span>允许 Shell 修环境</span>
                </label>
              </div>
              <div className="field-group supervisor-advanced-check">
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={allowToolInvocation}
                    onChange={(e) => setAllowToolInvocation(e.target.checked)}
                  />
                  <span>允许按需调用插件</span>
                </label>
              </div>
              <div className="field-group supervisor-advanced-check">
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={autoApproveTools}
                    disabled={!allowToolInvocation}
                    onChange={(e) => setAutoApproveTools(e.target.checked)}
                  />
                  <span>高风险插件免确认</span>
                </label>
              </div>
              <div className="field-group supervisor-advanced-full">
                <label className="field-label" htmlFor="drawer-sup-system-prompt">
                  系统提示词
                </label>
                <textarea
                  id="drawer-sup-system-prompt"
                  className="textarea-input supervisor-goal-input"
                  rows={2}
                  value={systemPromptDraft}
                  placeholder="可选，当前监工规则或子仓库约定"
                  onChange={(e) => setSystemPromptDraft(e.target.value)}
                />
              </div>
            </div>
          )}

          {!showAdvanced && (
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={allowShell}
                onChange={(e) => setAllowShell(e.target.checked)}
              />
              <span>允许 Shell 修环境</span>
            </label>
          )}

          <div className="supervisor-form-actions">
            {(editingConfig || (composingNew && sessions.length > 0)) && (
              <button
                type="button"
                className="icon-btn"
                disabled={busy}
                onClick={() => {
                  setError(null);
                  setEditingConfig(false);
                  setComposingNew(false);
                }}
              >
                取消
              </button>
            )}
            <button
              type="button"
              className="primary-btn supervisor-attach-btn"
              disabled={busy}
              onClick={() =>
                void (editingConfig ? handleSaveEditConfig() : handleStartFresh())
              }
            >
              <Icon name={editingConfig ? 'check' : 'sparkles'} color="#FFFFFF" />
              <span>
                {editingConfig
                  ? '保存配置'
                  : sessions.length > 0
                    ? '启动新监工'
                    : '开始接管'}
              </span>
            </button>
          </div>
        </div>
      ) : (
        state && (
          <div className="supervisor-meta-bar">
            {state.mode === 'external' && (
              <>
                <span className="supervisor-meta-item">
                  {state.clientLabel ? `外部 · ${state.clientLabel}` : '外部监工'}
                </span>
                <span className="supervisor-meta-sep">·</span>
              </>
            )}
            {state.label && (
              <>
                {state.anchorNodeId && onFocusNode ? (
                  <button
                    type="button"
                    className="supervisor-meta-scope-btn"
                    title={`定位到节点 · ${state.label}`}
                    onClick={() => onFocusNode(state.anchorNodeId!)}
                  >
                    {state.label}
                    {state.scopeNodeIds?.length ? ` (${state.scopeNodeIds.length})` : ''}
                  </button>
                ) : (
                  <span className="supervisor-meta-item supervisor-meta-scope" title={state.label}>
                    {state.label}
                    {state.scopeNodeIds?.length ? ` (${state.scopeNodeIds.length})` : ''}
                  </span>
                )}
                <span className="supervisor-meta-sep">·</span>
              </>
            )}
            <span className="supervisor-meta-item">
              介入 {state.interventions}/{state.maxInterventions}
            </span>
            <span className="supervisor-meta-sep">·</span>
            <span className="supervisor-meta-item">
              {state.config.allowShell !== false ? 'Shell 开' : 'Shell 关'}
            </span>
            {state.config.goal && (
              <div className="supervisor-goal-row" title={state.config.goal}>
                {state.config.goal}
              </div>
            )}
            {state.pendingToolApproval && onResolveToolApproval ? (
              <div className="supervisor-escalation-block">
                <div className="supervisor-approval-title">
                  待确认 · {state.pendingToolApproval.toolName}
                </div>
                {(state.pendingToolApproval.cwd ||
                  Object.keys(state.pendingToolApproval.params || {}).length > 0) && (
                  <div className="supervisor-approval-meta">
                    {state.pendingToolApproval.cwd && <div>{state.pendingToolApproval.cwd}</div>}
                    {Object.entries(state.pendingToolApproval.params || {})
                      .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '')
                      .slice(0, 6)
                      .map(([k, v]) => (
                        <div key={k}>
                          {k}: {typeof v === 'string' ? v : JSON.stringify(v)}
                        </div>
                      ))}
                  </div>
                )}
                <div className="supervisor-escalation-actions">
                  <button
                    type="button"
                    className="supervisor-quick-btn is-primary"
                    disabled={busy}
                    onClick={() => void handleResolveApproval('approve')}
                  >
                    <Icon name="check" color="#0071E3" />
                    <span>确认执行</span>
                  </button>
                  <button
                    type="button"
                    className="supervisor-quick-btn"
                    disabled={busy}
                    onClick={() => void handleResolveApproval('reject')}
                  >
                    <Icon name="close" />
                    <span>拒绝</span>
                  </button>
                </div>
              </div>
            ) : (
              status === 'escalated' && (
                <div className="supervisor-escalation-block">
                  {state.escalationReason && (
                    <div className="supervisor-escalation-note">{state.escalationReason}</div>
                  )}
                  <div className="supervisor-escalation-actions">
                    <button
                      type="button"
                      className="supervisor-quick-btn is-primary"
                      disabled={busy}
                      onClick={() => void handleResumeCurrent(true)}
                    >
                      <Icon name="play" color="#0071E3" />
                      <span>重置额度并继续</span>
                    </button>
                    {state.activeNodeId && onFocusNode && (
                      <button
                        type="button"
                        className="supervisor-quick-btn"
                        onClick={() => onFocusNode(state.activeNodeId!)}
                      >
                        <Icon name="focus-target" />
                        <span>定位节点</span>
                      </button>
                    )}
                  </div>
                </div>
              )
            )}
          </div>
        )
      )}

      {error && <p className="error-text supervisor-drawer-error">{error}</p>}

      {!showAttachForm && (
        <div className="supervisor-timeline-wrap">
          <div className="supervisor-timeline" ref={listRef} onScroll={handleTimelineScroll}>
            {events.length === 0 ? (
              <div className="supervisor-empty">暂无监工记录</div>
            ) : (
              events.map((ev) => {
                const expanded = Boolean(expandedIds[ev.id]);
                const hasDetail = Boolean(ev.detail && ev.detail.trim());
                return (
                  <div
                    key={ev.id}
                    className={`supervisor-event-item is-${ev.kind} ${ev.ok === false ? 'is-error' : ''}`}
                  >
                    <div className="supervisor-event-head">
                      <span className="supervisor-event-time">{formatEventTime(ev.timestamp)}</span>
                      <span className="supervisor-event-tag">{formatEventTag(ev)}</span>
                      {ev.nodeId && onFocusNode ? (
                        <button
                          type="button"
                          className="supervisor-node-link"
                          title={`定位节点 · ${ev.nodeTitle || ev.nodeId}`}
                          onClick={() => onFocusNode(ev.nodeId!)}
                        >
                          {ev.nodeTitle || ev.nodeId}
                        </button>
                      ) : ev.toolRunId && onOpenToolRun ? (
                        <button
                          type="button"
                          className="supervisor-node-link"
                          title={`查看插件执行 · ${ev.toolName || ev.toolId || ev.toolRunId}`}
                          onClick={() => onOpenToolRun(ev.toolRunId!)}
                        >
                          {ev.toolName || ev.toolId || '查看执行'}
                        </button>
                      ) : null}
                    </div>
                    <div className="supervisor-event-summary">{ev.summary}</div>
                    {(hasDetail || (ev.externalUrl && onOpenExternal)) && (
                      <div className="supervisor-detail-bar">
                        {hasDetail && (
                          <button
                            type="button"
                            className="supervisor-detail-toggle"
                            onClick={() => toggleExpand(ev.id)}
                          >
                            {expanded ? '收起详情' : '查看详情'}
                          </button>
                        )}
                        {hasDetail && expanded && (
                          <button
                            type="button"
                            className="supervisor-detail-copy"
                            onClick={() => void handleCopyDetail(ev.id, ev.detail!)}
                          >
                            {copiedId === ev.id ? '已复制' : '复制'}
                          </button>
                        )}
                        {ev.externalUrl && onOpenExternal && (
                          <button
                            type="button"
                            className="supervisor-detail-toggle"
                            onClick={() => onOpenExternal(ev.externalUrl!)}
                          >
                            外部打开
                          </button>
                        )}
                      </div>
                    )}
                    {hasDetail && expanded && (
                      <pre className="supervisor-event-detail">{ev.detail}</pre>
                    )}
                  </div>
                );
              })
            )}
            {isBusyThinking && (
              <div className="supervisor-live-indicator">
                <span className="status-dot running" />
                <span>
                  {status === 'diagnosing' ? '正在分析状态与日志' : '正在执行恢复动作'}
                  {liveElapsedText ? ` · ${liveElapsedText}` : ''}
                </span>
              </div>
            )}
          </div>
          {hasUnseenEvents && (
            <button
              type="button"
              className="supervisor-scroll-bottom-btn"
              onClick={scrollToBottom}
            >
              <Icon name="chevron-down" color="#0071E3" />
              <span>回到底部</span>
            </button>
          )}
        </div>
      )}

      {!showAttachForm && state && (
        <form
          className="drawer-composer supervisor-composer"
          onSubmit={(e) => void handleGuidanceSubmit(e)}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) {
              e.preventDefault();
              guidanceInputRef.current?.focus();
            }
          }}
        >
          <div className="drawer-composer-row">
            <textarea
              ref={guidanceInputRef}
              className="drawer-composer-input supervisor-composer-input"
              rows={1}
              value={guidanceDraft}
              placeholder="向当前监工发指令…"
              disabled={busy}
              onChange={(e) => setGuidanceDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleGuidanceSubmit();
                }
              }}
            />
            <button
              type="submit"
              className="drawer-send-btn"
              title="发送指令"
              aria-label="发送指令"
              disabled={busy || !guidanceDraft.trim()}
            >
              <Icon name="send" color="#FFFFFF" />
            </button>
          </div>
        </form>
      )}
    </aside>
  );
};
