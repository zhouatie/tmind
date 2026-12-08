import React from 'react';
import { Handle, Position, type NodeProps, type Node } from '@xyflow/react';
import type { MindNodeData } from '../layout';
import { Icon } from './Icon';

export const MindNode: React.FC<NodeProps<Node<MindNodeData>>> = ({ data, selected }) => {
  const { node, tool, runtime, onOpenMenu, onRun, onStop, onDelete } = data;
  const isRoot = node.kind === 'root';
  const status = runtime?.status || 'idle';
  const isActive = status === 'running' || status === 'ready';

  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    onOpenMenu(node, e.clientX, e.clientY);
  };

  const handleAddClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    onOpenMenu(node, rect.right + 8, rect.top);
  };

  return (
    <div
      className={`mind-node ${isRoot ? 'is-root' : ''} ${selected ? 'is-selected' : ''}`}
      data-node-id={node.id}
      onContextMenu={handleContextMenu}
    >
      {!isRoot && <Handle type="target" position={Position.Left} />}

      <Icon
        name={isRoot ? 'hierarchy' : tool?.icon || 'command'}
        color={isRoot ? '#FFFFFF' : '#181818'}
      />

      <span className="mind-node-title">{node.title}</span>

      {!isRoot && status !== 'idle' && <span className={`status-dot ${status}`} />}

      <div className="mind-node-actions">
        <button
          type="button"
          className="node-action-btn"
          title="添加子节点"
          onClick={handleAddClick}
        >
          <Icon name="add" />
        </button>

        {!isRoot && !isActive && (
          <button
            type="button"
            className="node-action-btn"
            title="执行"
            onClick={(e) => {
              e.stopPropagation();
              onRun(node.id);
            }}
          >
            <Icon name="play" />
          </button>
        )}

        {!isRoot && isActive && (
          <button
            type="button"
            className="node-action-btn"
            title="停止"
            onClick={(e) => {
              e.stopPropagation();
              onStop(node.id);
            }}
          >
            <Icon name="stop" />
          </button>
        )}

        {!isRoot && (
          <button
            type="button"
            className="node-action-btn danger"
            title="删除"
            onClick={(e) => {
              e.stopPropagation();
              onDelete(node.id);
            }}
          >
            <Icon name="trash" />
          </button>
        )}
      </div>

      <Handle type="source" position={Position.Right} />
    </div>
  );
};
