import React, { useEffect, useRef, useState } from 'react';
import type {
  SupervisorConfig,
  SupervisorEvent,
  SupervisorRuntimeState,
  SupervisorStatus,
} from '../types';
import { Icon } from './Icon';

export interface SupervisorDrawerProps {
  state: SupervisorRuntimeState | null;
  active: boolean;
  events: SupervisorEvent[];
  onStart: (config: Partial<SupervisorConfig> & { resetBudget?: boolean }) => Promise<void>;
  onStop: () => Promise<void>;
  onSendGuidance: (message: string) => Promise<void>;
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
  state,
  active,
  events,
  onStart,
  onStop,
  onSendGuidance,
  onFocusNode,
  onOpenExternal,
  onClose,
}) => {
  const listRef = useRef<HTMLDivElement>(null);
  const guidanceInputRef = useRef<HTMLTextAreaElement>(null);
  const [goalDraft, setGoalDraft] = useState(state?.config?.goal || '');
  const [allowShell, setAllowShell] = useState(state?.config?.allowShell !== false);
  const [guidanceDraft, setGuidanceDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Record<string, true>>({});

  useEffect(() => {
    if (state?.config?.goal !== undefined) {
      setGoalDraft(state.config.goal);
    }
    if (state?.config?.allowShell !== undefined) {
      setAllowShell(state.config.allowShell !== false);
    }
  }, [state?.config?.goal, state?.config?.allowShell]);

  useEffect(() => {
    const el = listRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [events.length]);

  useEffect(() => {
    const el = guidanceInputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [guidanceDraft, state]);

  const status = state?.status;
  const isLive =
    active || status === 'watching' || status === 'diagnosing' || status === 'acting';
  const statusLabel = formatSupervisorStatusLabel(status);

  const handleStart = async (resetBudget = false) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onStart({
        enabled: true,
        ...(goalDraft.trim() ? { goal: goalDraft.trim() } : {}),
        allowShell,
        ...(resetBudget ? { resetBudget: true } : {}),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleStop = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onStop();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleGuidanceSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const text = guidanceDraft.trim();
    if (!text || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSendGuidance(text);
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
              isLive
                ? 'running'
                : status === 'completed'
                  ? 'success'
                  : status === 'escalated' || status === 'failed'
                    ? 'failed'
                    : status === 'paused'
                      ? 'waiting'
                      : 'stopped'
            }`}
          />
          <h2 className="drawer-title">
            <span>监工</span>
            <span className="drawer-title-detail">{statusLabel}</span>
          </h2>
        </div>
        <div className="drawer-actions">
          {state?.externalUrl && onOpenExternal && (
            <button
              type="button"
              className="node-action-btn"
              title="外部打开"
              onClick={() => onOpenExternal(state.externalUrl!)}
            >
              <Icon name="external" />
            </button>
          )}
          {isLive ? (
            <button
              type="button"
              className="node-action-btn"
              title="暂停监工"
              disabled={busy}
              onClick={() => void handleStop()}
            >
              <Icon name="pause" />
            </button>
          ) : (
            <button
              type="button"
              className="node-action-btn accent"
              title={state ? '继续接管' : '启动监工'}
              disabled={busy}
              onClick={() => void handleStart(status === 'escalated' || status === 'completed')}
            >
              <Icon name="play" color="#0071E3" />
            </button>
          )}
          <button type="button" className="node-action-btn" title="关闭" onClick={onClose}>
            <Icon name="close" />
          </button>
        </div>
      </div>

      {state ? (
        <div className="supervisor-meta-bar">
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
      ) : (
        <div className="supervisor-attach-form">
          <div className="field-group">
            <label className="field-label" htmlFor="drawer-supervisor-goal">
              目标
            </label>
            <textarea
              id="drawer-supervisor-goal"
              className="text-area supervisor-goal-input"
              rows={2}
              value={goalDraft}
              placeholder="留空默认：全部节点成功且无失败用例"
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
            onClick={() => void handleStart(false)}
          >
            <Icon name="sparkles" color="#FFFFFF" />
            <span>开始接管</span>
          </button>
        </div>
      )}

      {error && <p className="error-text supervisor-drawer-error">{error}</p>}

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

      {state && (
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
              placeholder="向监工发指令…"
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
