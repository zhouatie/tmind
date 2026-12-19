import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import type { InstalledTool } from '../types';
import { useModalEscape } from '../use-modal-escape';
import { Icon } from './Icon';
import { ToolConfigForm } from './ToolConfigForm';

export interface SettingsPageProps {
  initialToolId?: string;
  onSelectTool?: (toolId: string) => void;
  onClose: () => void;
  onChanged?: () => Promise<void> | void;
}

export const SettingsPage: React.FC<SettingsPageProps> = ({
  initialToolId,
  onSelectTool,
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

  useEffect(() => {
    if (initialToolId) {
      setSelectedId(initialToolId);
    }
  }, [initialToolId]);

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
    const fallbackId = orderedTools[0].manifest.id;
    setSelectedId(fallbackId);
    onSelectTool?.(fallbackId);
  }, [loaded, orderedTools, selectedId, initialToolId, onSelectTool]);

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

  const handleSelectNav = (toolId: string) => {
    setError(null);
    setSelectedId(toolId);
    onSelectTool?.(toolId);
  };

  const renderNavItem = (item: InstalledTool) => {
    const isActive = activeTool?.manifest.id === item.manifest.id;
    const title = item.manifest.configure?.title || item.manifest.name;
    return (
      <button
        key={item.manifest.id}
        type="button"
        className={`settings-nav-item ${isActive ? 'is-active' : ''}`}
        title={title}
        onClick={() => handleSelectNav(item.manifest.id)}
      >
        <Icon
          name={item.manifest.icon}
          color={isActive ? '#0071E3' : '#6A6A6A'}
        />
        <span className="settings-nav-label">{title}</span>
        {item.available === false && (
          <span className="status-dot failed" aria-hidden="true" />
        )}
      </button>
    );
  };

  return (
    <div className="settings-page" role="region" aria-label="设置">
      <aside className="settings-page-sidebar">
        <div className="settings-page-sidebar-top">
          <button
            type="button"
            className="settings-back-btn"
            disabled={saving}
            onClick={onClose}
          >
            <Icon name="arrow-left" color="currentColor" />
            <span>返回工作区</span>
          </button>
        </div>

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
      </aside>

      <main className="settings-page-main">
        {loaded && orderedTools.length === 0 ? (
          <div className="settings-empty">暂无可配置项</div>
        ) : (
          activeTool &&
          (activeTool.available === false ? (
            <div className="settings-form-scroll">
              <div className="settings-page-container">
                <div className="settings-content-header">
                  <h1 className="settings-content-title">
                    {activeTool.manifest.configure?.title || activeTool.manifest.name}
                  </h1>
                </div>

                {error && <p className="error-text">{error}</p>}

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
              </div>
            </div>
          ) : (
            <ToolConfigForm
              key={activeTool.manifest.id}
              tool={activeTool}
              embedded
              heading={activeTool.manifest.configure?.title || activeTool.manifest.name}
              externalError={error}
              onSavingChange={setSaving}
              onSaved={async () => {
                await onChanged?.();
              }}
            />
          ))
        )}
      </main>
    </div>
  );
};
