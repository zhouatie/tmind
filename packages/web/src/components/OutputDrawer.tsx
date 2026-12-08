import React, { useEffect, useRef, useState } from 'react';
import type { NodeRuntimeState, ToolFollowUpConfig, WorkflowNode } from '../types';
import { Icon } from './Icon';

export interface OutputDrawerProps {
  node: WorkflowNode;
  displayTitle: string;
  hasChildren: boolean;
  runtime?: NodeRuntimeState;
  canEdit?: boolean;
  followUp?: ToolFollowUpConfig;
  canFollowUp?: boolean;
  onEdit?: () => void;
  onRun: () => void;
  onContinue: () => void;
  onStop: () => void;
  onOpenExternal?: (url: string) => void;
  onFollowUp?: (input: string) => Promise<void>;
  onClose: () => void;
}

export const OutputDrawer: React.FC<OutputDrawerProps> = ({
  node,
  displayTitle,
  hasChildren,
  runtime,
  canEdit,
  followUp,
  canFollowUp,
  onEdit,
  onRun,
  onContinue,
  onStop,
  onOpenExternal,
  onFollowUp,
  onClose,
}) => {
  const outputRef = useRef<HTMLPreElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);

  const status = runtime?.status || 'idle';
  const isLiveWaiting = status === 'waiting' && !runtime?.endedAt && Boolean(runtime?.pid);
  const isActive = status === 'running' || status === 'ready' || isLiveWaiting;
  const isRunning = status === 'running';
  const isWaiting = status === 'waiting';
  const externalUrl = runtime?.externalUrl;
  const showComposer = Boolean(followUp && canFollowUp && onFollowUp);
  const showHeaderContinue =
    node.kind === 'tool' &&
    !isRunning &&
    !isWaiting &&
    (((status === 'success' || status === 'ready') && hasChildren) ||
      status === 'failed' ||
      status === 'stopped');

  useEffect(() => {
    setDraft('');
    setSendError(null);
  }, [node.id, runtime?.runId]);

  useEffect(() => {
    if (outputRef.current) {
      outputRef.current.scrollTop = outputRef.current.scrollHeight;
    }
  }, [runtime?.output]);

  useEffect(() => {
    if (status === 'waiting' && runtime?.waitingReason !== 'pause' && showComposer) {
      inputRef.current?.focus();
    }
  }, [status, runtime?.waitingReason, showComposer]);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [draft]);

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!onFollowUp || isRunning || sending) return;
    const text = draft.trim();
    if (!text) return;
    setSending(true);
    setSendError(null);
    try {
      await onFollowUp(text);
      setDraft('');
    } catch (err) {
      setSendError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSubmit();
    }
  };

  return (
    <aside className="output-drawer">
      <div className="drawer-header">
        <h2 className="drawer-title">{displayTitle}</h2>
        <div className="drawer-actions">
          {externalUrl && onOpenExternal && !isWaiting && (
            <button
              type="button"
              className="node-action-btn"
              title="外部打开"
              onClick={() => onOpenExternal(externalUrl)}
            >
              <Icon name="external" />
            </button>
          )}
          {showHeaderContinue && (
            <button
              type="button"
              className="node-action-btn"
              title={status === 'success' || status === 'ready' ? '继续下游' : '从此继续'}
              onClick={onContinue}
            >
              <Icon name="continue" />
            </button>
          )}
          {canEdit && onEdit && (
            <button type="button" className="node-action-btn" title="编辑参数" onClick={onEdit}>
              <Icon name="edit" />
            </button>
          )}
          {node.kind === 'tool' &&
            (isActive ? (
              <button type="button" className="node-action-btn" title="停止" onClick={onStop}>
                <Icon name="stop" />
              </button>
            ) : (
              <button type="button" className="node-action-btn" title="重新执行" onClick={onRun}>
                <Icon name="play" />
              </button>
            ))}
          <button type="button" className="node-action-btn" title="关闭" onClick={onClose}>
            <Icon name="close" />
          </button>
        </div>
      </div>

      {runtime?.command && <div className="drawer-command">$ {runtime.command}</div>}

      {runtime?.output ? (
        <pre ref={outputRef} className="drawer-output">
          {runtime.output}
        </pre>
      ) : runtime?.error ? (
        <div className="drawer-body">
          <div className="error-text">{runtime.error}</div>
        </div>
      ) : (
        <div className="drawer-empty">无输出</div>
      )}

      {sendError && <div className="error-text">{sendError}</div>}

      {isWaiting && (
        <div className="drawer-continue-bar">
          {externalUrl && onOpenExternal && (
            <button
              type="button"
              className="icon-btn"
              onClick={() => onOpenExternal(externalUrl)}
            >
              <Icon name="external" />
              <span>外部打开</span>
            </button>
          )}
          <button type="button" className="primary-btn" onClick={onContinue}>
            <Icon name="continue" color="#FFFFFF" />
            <span>{hasChildren ? '继续下游' : '标记完成'}</span>
          </button>
        </div>
      )}

      {showComposer && (
        <form className="drawer-composer" onSubmit={(e) => void handleSubmit(e)}>
          <textarea
            ref={inputRef}
            className="drawer-composer-input"
            rows={1}
            value={draft}
            disabled={isRunning || sending}
            placeholder={followUp?.placeholder || '继续输入…'}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={handleKeyDown}
          />
          <button
            type="submit"
            className="drawer-send-btn"
            title="发送"
            disabled={isRunning || sending || !draft.trim()}
          >
            <Icon name="send" color="#FFFFFF" />
          </button>
        </form>
      )}
    </aside>
  );
};
