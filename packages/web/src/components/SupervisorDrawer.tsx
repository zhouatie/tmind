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
  onStop: (supervisorId?: string) => Promise<void>;
  onSendGuidance: (message: string, supervisorId?: string) => Promise<void>;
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
  onSendGuidance,
  onFocusNode,
  onOpenExternal,
  onClose,
}) => {
  const listRef = useRef<HTMLDivElement>(null);
  const guidanceInputRef = useRef<HTMLTextAreaElement>(null);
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
  const [goalDraft, setGoalDraft] = useState('');
  const [allowShell, setAllowShell] = useState(true);
  const [useSelectedScope, setUseSelectedScope] = useState(true);
  const [guidanceDraft, setGuidanceDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Record<string, true>>({});

  const hasCanvasSelection = Boolean(selectedScopeNodeIds && selectedScopeNodeIds.length > 0);
  const showAttachForm = composingNew || !state;

  useEffect(() => {
    if (hasCanvasSelection) {
      setUseSelectedScope(true);
    }
  }, [hasCanvasSelection]);

  useEffect(() => {
    const el = listRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [events.length, state?.id]);

  useEffect(() => {
    const el = guidanceInputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [guidanceDraft, state?.id]);

  const currentId = state?.id || 'default';
  const status = state?.status;
  const isLive = Boolean(
    state &&
      (activeSet.has(currentId) ||
        status === 'watching' ||
        status === 'diagnosing' ||
        status === 'acting')
  );
  const statusLabel = showAttachForm && composingNew ? '新建线程' : formatSupervisorStatusLabel(status);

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
        allowShell,
        ...(scoped && !singleAnchorId && selectedScopeNodeIds
          ? { scopeNodeIds: selectedScopeNodeIds }
          : {}),
        ...(scoped && selectedScopeTargetIds ? { targetNodeIds: selectedScopeTargetIds } : {}),
      });
      setGoalDraft('');
      setComposingNew(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleResumeCurrent = async () => {
    if (busy || !state) return;
    setBusy(true);
    setError(null);
    try {
      await onStart({
        enabled: true,
        supervisorId: currentId,
        resetBudget: status === 'escalated' || status === 'completed',
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleStop = async () => {
    if (busy || !state) return;
    setBusy(true);
    setError(null);
    try {
      await onStop(currentId);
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
          {!showAttachForm && state && (
            isLive ? (
              <button
                type="button"
                className="node-action-btn"
                title="暂停当前监工"
                disabled={busy}
                onClick={() => void handleStop()}
              >
                <Icon name="pause" />
              </button>
            ) : (
              <button
                type="button"
                className="node-action-btn accent"
                title="继续此监工线程"
                disabled={busy}
                onClick={() => void handleResumeCurrent()}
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
                setError(null);
                setComposingNew((prev) => !prev);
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
        <div className="supervisor-session-tabs" role="tablist" aria-label="监工线程">
          {orderedSessions.map((session, idx) => {
            const sid = session.id || 'default';
            const isSelected = !composingNew && sid === currentId;
            const sessionLive =
              activeSet.has(sid) ||
              session.status === 'watching' ||
              session.status === 'diagnosing' ||
              session.status === 'acting';
            const label =
              session.label ||
              (session.scopeNodeIds?.length ? `${session.scopeNodeIds.length} 节点` : `线程 #${orderedSessions.length - idx}`);
            return (
              <button
                key={sid}
                type="button"
                role="tab"
                aria-selected={isSelected}
                className={`supervisor-session-tab ${isSelected ? 'is-selected' : ''}`}
                title={`${label} · ${formatSupervisorStatusLabel(session.status)}`}
                onClick={() => {
                  setComposingNew(false);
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
      )}

      {showAttachForm ? (
        <div className="supervisor-attach-form">
          {hasCanvasSelection && (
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
            <label className="field-label" htmlFor="drawer-supervisor-goal">
              目标
            </label>
            <textarea
              id="drawer-supervisor-goal"
              className="textarea-input supervisor-goal-input"
              rows={2}
              value={goalDraft}
              placeholder="留空默认：本次涉及节点全部成功且无失败用例"
              onChange={(e) => setGoalDraft(e.target.value)}
            />
          </div>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={allowShell}
              onChange={(e) => setAllowShell(e.target.checked)}
            />
            <span>允许 Shell 修环境</span>
          </label>
          <button
            type="button"
            className="primary-btn supervisor-attach-btn"
            disabled={busy}
            onClick={() => void handleStartFresh()}
          >
            <Icon name="sparkles" color="#FFFFFF" />
            <span>{sessions.length > 0 ? '启动新监工' : '开始接管'}</span>
          </button>
        </div>
      ) : (
        state && (
          <div className="supervisor-meta-bar">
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
            {state.escalationReason && status === 'escalated' && (
              <div className="supervisor-escalation-note">{state.escalationReason}</div>
            )}
          </div>
        )
      )}

      {error && <p className="error-text supervisor-drawer-error">{error}</p>}

      {!showAttachForm && (
        <div className="supervisor-timeline" ref={listRef}>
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
                    {ev.nodeId && onFocusNode && (
                      <button
                        type="button"
                        className="supervisor-node-link"
                        onClick={() => onFocusNode(ev.nodeId!)}
                      >
                        {ev.nodeTitle || ev.nodeId}
                      </button>
                    )}
                  </div>
                  <div className="supervisor-event-summary">{ev.summary}</div>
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
                    <pre className="supervisor-event-detail">{ev.detail}</pre>
                  )}
                </div>
              );
            })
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
