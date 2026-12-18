import React from 'react';
import type { DrawerStatusDot, RightDrawerTab } from '../right-drawer';
import { Icon } from './Icon';

export interface DrawerModeBarProps {
  activeTab: RightDrawerTab;
  onSelectTab: (tab: RightDrawerTab) => void;
  nodeDot?: DrawerStatusDot | null;
  supervisorDot?: DrawerStatusDot | null;
  onClose: () => void;
}

export const DrawerModeBar: React.FC<DrawerModeBarProps> = ({
  activeTab,
  onSelectTab,
  nodeDot,
  supervisorDot,
  onClose,
}) => {
  return (
    <div className="drawer-mode-bar">
      <div className="drawer-mode-tabs" role="tablist" aria-label="右侧日志视图">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'node'}
          className={`drawer-mode-tab ${activeTab === 'node' ? 'is-active' : ''}`}
          onClick={() => onSelectTab('node')}
        >
          {nodeDot && <span className={`status-dot ${nodeDot}`} aria-hidden="true" />}
          <span>节点日志</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'supervisor'}
          className={`drawer-mode-tab ${activeTab === 'supervisor' ? 'is-active' : ''}`}
          onClick={() => onSelectTab('supervisor')}
        >
          {supervisorDot && <span className={`status-dot ${supervisorDot}`} aria-hidden="true" />}
          <span>监工日志</span>
        </button>
      </div>
      <button
        type="button"
        className="node-action-btn drawer-close-btn"
        title="关闭 (Esc)"
        aria-label="关闭侧边栏"
        onClick={onClose}
      >
        <Icon name="close" />
      </button>
    </div>
  );
};
