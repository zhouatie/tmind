import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import type { InstalledTool } from '../types';
import { useModalEscape } from '../use-modal-escape';
import { Icon } from './Icon';
import { ToolConfigForm } from './ToolConfigForm';

export interface SettingsModalProps {
  initialToolId?: string;
  onClose: () => void;
  onChanged?: () => Promise<void> | void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  initialToolId,
  onClose,
  onChanged,
}) => {
  const [tools, setTools] = useState<InstalledTool[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [selectedId, setSelectedId] = useState<string>(initialToolId || '');
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useModalEscape(onClose, { disabled: saving });

  const load = async () => {
    try {
      const res = await api.listTools(true);
      setTools(res.tools);
      setLoaded(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setLoaded(true);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const configurableTools = useMemo(
    () => tools.filter((t) => Boolean(t.manifest.configure)),
    [tools]
  );

  const globalTools = useMemo(
    () => configurableTools.filter((t) => t.manifest.mode === 'config'),
    [configurableTools]
  );

  const pluginTools = useMemo(
    () => configurableTools.filter((t) => t.manifest.mode !== 'config'),
    [configurableTools]
  );

  const orderedTools = useMemo(
    () => [...globalTools, ...pluginTools],
    [globalTools, pluginTools]
  );

  useEffect(() => {
    if (!loaded || orderedTools.length === 0) return;
    if (selectedId && orderedTools.some((t) => t.manifest.id === selectedId)) {
      return;
    }
    if (initialToolId && orderedTools.some((t) => t.manifest.id === initialToolId)) {
      setSelectedId(initialToolId);
      return;
    }
    setSelectedId(orderedTools[0].manifest.id);
  }, [loaded, orderedTools, selectedId, initialToolId]);

  const activeTool = useMemo(
    () => orderedTools.find((t) => t.manifest.id === selectedId) || null,
    [orderedTools, selectedId]
  );

  const handleInstallCli = async (tool: InstalledTool) => {
    setInstallingId(tool.manifest.id);
    setError(null);
    try {
      const res = await api.installToolCli(tool.manifest.id);
      if (!res.ok) {
        setError(res.output || '安装失败');
      }
      await load();
      await onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setInstallingId(null);
    }
  };

  const renderNavItem = (item: InstalledTool) => {
    const isActive = activeTool?.manifest.id === item.manifest.id;
    return (
      <button
        key={item.manifest.id}
        type="button"
        className={`settings-nav-item ${isActive ? 'is-active' : ''}`}
        onClick={() => {
          setError(null);
          setSelectedId(item.manifest.id);
        }}
      >
        <Icon
          name={item.manifest.icon}
          color={isActive ? '#0071E3' : '#6A6A6A'}
        />
        <span className="settings-nav-label">
          {item.manifest.configure?.title || item.manifest.name}
        </span>
        {item.available === false && (
          <span className="status-dot failed" aria-hidden="true" />
        )}
      </button>
    );
  };

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal-panel settings-modal"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="settings-header">
          <h2 className="modal-title">设置</h2>
          <button
            type="button"
            className="node-action-btn"
            aria-label="关闭设置"
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </div>

        <div className="settings-body">
          {loaded && orderedTools.length === 0 ? (
            <div className="settings-empty">暂无可配置项</div>
          ) : (
            <>
              <nav className="settings-nav" aria-label="设置分类">
                {globalTools.length > 0 && (
                  <div className="settings-nav-group">
                    <div className="settings-nav-heading">全局</div>
                    {globalTools.map(renderNavItem)}
                  </div>
                )}
                {pluginTools.length > 0 && (
                  <div className="settings-nav-group">
                    <div className="settings-nav-heading">工具</div>
                    {pluginTools.map(renderNavItem)}
                  </div>
                )}
              </nav>

              <div className="settings-content">
                {activeTool && (
                  <>
                    <div className="settings-content-header">
                      <h3 className="settings-content-title">
                        {activeTool.manifest.configure?.title || activeTool.manifest.name}
                      </h3>
                    </div>

                    {error && <p className="error-text">{error}</p>}

                    {activeTool.available === false ? (
                      <div className="settings-unavailable">
                        <span className="settings-unavailable-text">CLI 未安装</span>
                        {activeTool.manifest.installCommand && (
                          <button
                            type="button"
                            className="primary-btn"
                            disabled={installingId === activeTool.manifest.id}
                            onClick={() => void handleInstallCli(activeTool)}
                          >
                            {installingId === activeTool.manifest.id ? '安装中…' : '安装 CLI'}
                          </button>
                        )}
                      </div>
                    ) : (
                      <ToolConfigForm
                        key={activeTool.manifest.id}
                        tool={activeTool}
                        embedded
                        onSavingChange={setSaving}
                        onSaved={async () => {
                          await onChanged?.();
                        }}
                      />
                    )}
                  </>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
