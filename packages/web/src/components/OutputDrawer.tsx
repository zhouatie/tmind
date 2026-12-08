import React, { useEffect, useRef, useState } from 'react';
import type { NodeRuntimeState, ToolFollowUpConfig, WorkflowNode } from '../types';
import { Icon } from './Icon';

export interface OutputDrawerProps {
  node: WorkflowNode;
  runtime?: NodeRuntimeState;
  canEdit?: boolean;
  followUp?: ToolFollowUpConfig;
  canFollowUp?: boolean;
  onEdit?: () => void;
  onRun: () => void;
  onStop: () => void;
  onFollowUp?: (input: string) => Promise<void>;
  onClose: () => void;
}

export const OutputDrawer: React.FC<OutputDrawerProps> = ({
  node,
  runtime,
  canEdit,
  followUp,
  canFollowUp,
  onEdit,
  onRun,
  onStop,
  onFollowUp,
  onClose,
}) => {
  const outputRef = useRef<HTMLPreElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);

  const status = runtime?.status || 'idle';
  const isActive = status === 'running' || status === 'ready';
  const isRunning = status === 'running';
  const showComposer = Boolean(followUp && canFollowUp && onFollowUp);

  useEffect(() => {
    setDraft('');
    setSendError(null);
  }, [node.id]);

  useEffect(() => {
    if (outputRef.current) {
      outputRef.current.scrollTop = outputRef.current.scrollHeight;
    }
  }, [runtime?.output]);

  useEffect(() => {
    if (status === 'waiting' && showComposer) {
      inputRef.current?.focus();
    }
  }, [status, showComposer]);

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
        <h2 className="drawer-title">{node.title}</h2>
        <div className="drawer-actions">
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
