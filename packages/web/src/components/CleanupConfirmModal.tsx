import React, { useState } from 'react';
import type { CleanupBlockedNode, CleanupFailedNode } from '../types';
import { useModalEscape } from '../use-modal-escape';
import { Icon } from './Icon';

export interface CleanupConfirmModalProps {
  title: string;
  blockedNodes: CleanupBlockedNode[];
  failedNodes?: CleanupFailedNode[];
  confirmLabel: string;
  skipLabel?: string;
  onConfirmForce?: () => Promise<void>;
  onSkipCleanup?: () => Promise<void>;
  onClose: () => void;
}

export const CleanupConfirmModal: React.FC<CleanupConfirmModalProps> = ({
  title,
  blockedNodes,
  failedNodes = [],
  confirmLabel,
  skipLabel,
  onConfirmForce,
  onSkipCleanup,
  onClose,
}) => {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useModalEscape(onClose, { disabled: submitting });

  const runAction = async (fn: () => Promise<void>) => {
    setSubmitting(true);
    setError(null);
    try {
      await fn();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  };

  const items = [
    ...blockedNodes.map((b) => ({
      key: `b:${b.nodeId}`,
      name: b.resourceLabel || b.nodeTitle,
      detail: b.reason,
    })),
    ...failedNodes.map((f) => ({
      key: `f:${f.nodeId}`,
      name: f.resourceLabel || f.nodeTitle,
      detail: f.error,
    })),
  ];

  return (
    <div className="modal-backdrop" onMouseDown={() => !submitting && onClose()}>
      <div
        className="modal-panel cleanup-confirm-panel"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h2 className="modal-title">{title}</h2>
          <button
            type="button"
            className="node-action-btn"
            disabled={submitting}
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </div>

        <div className="modal-body">
          <div className="cleanup-confirm-list">
            {items.map((item) => (
              <div key={item.key} className="cleanup-confirm-item">
                <div className="cleanup-confirm-name">{item.name}</div>
                <div className="cleanup-confirm-reason">{item.detail}</div>
              </div>
            ))}
          </div>
        </div>

        {error && <p className="modal-error">{error}</p>}

        <div className="modal-footer">
          <button
            type="button"
            className="icon-btn"
            disabled={submitting}
            onClick={onClose}
          >
            取消
          </button>
          {skipLabel && onSkipCleanup && (
            <button
              type="button"
              className="icon-btn"
              disabled={submitting}
              onClick={() => void runAction(onSkipCleanup)}
            >
              {skipLabel}
            </button>
          )}
          {onConfirmForce && (
            <button
              type="button"
              className="danger-btn"
              disabled={submitting}
              onClick={() => void runAction(onConfirmForce)}
            >
              {submitting ? '处理中…' : confirmLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
