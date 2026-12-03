import React, { useEffect, useRef } from 'react';
import type { NodeRuntimeState, WorkflowNode } from '../types';
import { Icon } from './Icon';

export interface OutputDrawerProps {
  node: WorkflowNode;
  runtime?: NodeRuntimeState;
  canEdit?: boolean;
  onEdit?: () => void;
  onRun: () => void;
  onStop: () => void;
  onClose: () => void;
}

export const OutputDrawer: React.FC<OutputDrawerProps> = ({
  node,
  runtime,
  canEdit,
  onEdit,
  onRun,
  onStop,
  onClose,
}) => {
  const outputRef = useRef<HTMLPreElement>(null);
  const status = runtime?.status || 'idle';
  const isActive = status === 'running' || status === 'ready';

  useEffect(() => {
    if (outputRef.current) {
      outputRef.current.scrollTop = outputRef.current.scrollHeight;
    }
  }, [runtime?.output]);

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
        <div className="error-text">{runtime.error}</div>
      ) : (
        <div className="drawer-empty">无输出</div>
      )}
    </aside>
  );
};
