import React, { useEffect, useState } from 'react';
import { api } from '../api';
import type { InstalledTool } from '../types';
import { useModalEscape } from '../use-modal-escape';
import { Icon } from './Icon';
import { ToolConfigModal } from './ToolConfigModal';

export interface ToolsModalProps {
  onClose: () => void;
  onChanged: () => Promise<void>;
}

export const ToolsModal: React.FC<ToolsModalProps> = ({ onClose, onChanged }) => {
  const [tools, setTools] = useState<InstalledTool[]>([]);
  const [installPath, setInstallPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [configuringTool, setConfiguringTool] = useState<InstalledTool | null>(null);
  const [error, setError] = useState<string | null>(null);

  useModalEscape(onClose, { disabled: Boolean(configuringTool) });

  const load = async () => {
    const res = await api.listTools(true);
    setTools(res.tools);
  };

  useEffect(() => {
    void load();
  }, []);

  const handleInstallPath = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!installPath.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await api.installToolsFromPath(installPath.trim());
      setInstallPath('');
      await load();
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handlePickDir = async () => {
    const res = await api.pickDirectory(installPath || undefined);
    if (!res.cancelled && res.path) {
      setInstallPath(res.path);
    }
  };

  const handleRemove = async (id: string) => {
    setError(null);
    try {
      await api.removeTool(id);
      await load();
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleInstallCli = async (id: string) => {
    setInstallingId(id);
    setError(null);
    try {
      const res = await api.installToolCli(id);
      if (!res.ok) {
        setError(res.output || '安装失败');
      }
      await load();
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setInstallingId(null);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal-panel" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 className="modal-title">CLI 工具</h2>
          <button type="button" className="node-action-btn" onClick={onClose}>
            <Icon name="close" />
          </button>
        </div>

        <form onSubmit={handleInstallPath} className="field-row">
          <input
            type="text"
            className="text-input"
            value={installPath}
            placeholder="插件目录或 JSON 路径"
            onChange={(e) => setInstallPath(e.target.value)}
          />
          <button type="button" className="icon-btn icon-btn-square" onClick={handlePickDir} title="选择目录">
            <Icon name="folder" />
          </button>
          <button type="submit" className="primary-btn" disabled={busy || !installPath.trim()}>
            安装
          </button>
        </form>

        {error && <p className="error-text">{error}</p>}

        <div className="tool-list">
          {tools.map((item) => (
            <div key={item.manifest.id} className="tool-row">
              <div className="tool-row-main">
                <Icon name={item.manifest.icon} />
                <span className="tool-row-name">{item.manifest.name}</span>
                <span className="tool-row-category">{item.manifest.category}</span>
              </div>

              <div className="tool-row-actions">
                <span
                  className={`status-dot ${item.available === false ? 'failed' : 'success'}`}
                />
                {item.available === false && item.manifest.installCommand && (
                  <button
                    type="button"
                    className="icon-btn"
                    disabled={installingId === item.manifest.id}
                    onClick={() => handleInstallCli(item.manifest.id)}
                  >
                    安装 CLI
                  </button>
                )}
                {item.available !== false && item.manifest.configure && (
                  <button
                    type="button"
                    className="node-action-btn"
                    title="配置"
                    onClick={() => setConfiguringTool(item)}
                  >
                    <Icon name="settings" />
                  </button>
                )}
                {item.scope === 'global' && (
                  <button
                    type="button"
                    className="node-action-btn danger"
                    title="移除"
                    onClick={() => handleRemove(item.manifest.id)}
                  >
                    <Icon name="trash" />
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>

      {configuringTool && (
        <ToolConfigModal
          tool={configuringTool}
          onCancel={() => setConfiguringTool(null)}
          onSaved={async () => {
            await load();
            await onChanged();
          }}
        />
      )}
    </div>
  );
};
