import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import {
  readRecentToolIds,
  recordRecentToolId,
  searchTools,
  splitHighlightSegments,
  type HighlightRange,
} from '../tool-search';
import type { InstalledTool } from '../types';
import { useModalEscape } from '../use-modal-escape';
import { Icon } from './Icon';
import { ToolConfigModal } from './ToolConfigModal';

export interface ToolsModalProps {
  onClose: () => void;
  onChanged: () => Promise<void>;
  onRunTool?: (tool: InstalledTool) => void;
  onOpenSettings?: (toolId?: string) => void;
}

function renderHighlightedText(text: string, ranges: HighlightRange[]): React.ReactNode {
  if (!ranges.length) return text;
  return splitHighlightSegments(text, ranges).map((seg, idx) =>
    seg.highlighted ? (
      <mark key={idx} className="node-picker-mark">
        {seg.text}
      </mark>
    ) : (
      <React.Fragment key={idx}>{seg.text}</React.Fragment>
    )
  );
}

export const ToolsModal: React.FC<ToolsModalProps> = ({
  onClose,
  onChanged,
  onRunTool,
  onOpenSettings,
}) => {
  const searchInputRef = useRef<HTMLInputElement>(null);
  const installInputRef = useRef<HTMLInputElement>(null);
  const rowRefs = useRef<(HTMLDivElement | null)[]>([]);
  const composingRef = useRef(false);

  const [tools, setTools] = useState<InstalledTool[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [query, setQuery] = useState('');
  const [recentIds] = useState<string[]>(() => readRecentToolIds());
  const [activeIndex, setActiveIndex] = useState(0);
  const [showInstallForm, setShowInstallForm] = useState(false);
  const [installPath, setInstallPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [configuringTool, setConfiguringTool] = useState<InstalledTool | null>(null);
  const [error, setError] = useState<string | null>(null);

  useModalEscape(onClose, { disabled: Boolean(configuringTool) });

  const load = async () => {
    const res = await api.listTools(true);
    setTools(res.tools);
    setLoaded(true);
  };

  useEffect(() => {
    void load();
  }, []);

  useEffect(() => {
    if (loaded && tools.length > 0 && !showInstallForm) {
      searchInputRef.current?.focus({ preventScroll: true });
    }
  }, [loaded, tools.length, showInstallForm]);

  useEffect(() => {
    if (showInstallForm) {
      installInputRef.current?.focus({ preventScroll: true });
    }
  }, [showInstallForm]);

  const results = useMemo(
    () => searchTools(tools, query, recentIds),
    [tools, query, recentIds]
  );

  useEffect(() => {
    setActiveIndex((prev) => {
      if (results.length === 0) return 0;
      return Math.min(prev, results.length - 1);
    });
  }, [results.length]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    rowRefs.current[activeIndex]?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  const handleRun = (item: InstalledTool) => {
    if (item.available === false) return;
    if (item.manifest.mode === 'supervisor') {
      return;
    }
    if (item.manifest.mode === 'config') {
      if (onOpenSettings) {
        onClose();
        onOpenSettings(item.manifest.id);
      } else if (item.manifest.configure) {
        setConfiguringTool(item);
      }
      return;
    }
    if (!onRunTool) return;
    recordRecentToolId(item.manifest.id);
    onRunTool(item);
  };

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (composingRef.current || e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown') {
      if (results.length === 0) return;
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % results.length);
    } else if (e.key === 'ArrowUp') {
      if (results.length === 0) return;
      e.preventDefault();
      setActiveIndex((prev) => (prev - 1 + results.length) % results.length);
    } else if (e.key === 'Enter') {
      const target = results[activeIndex]?.tool;
      if (target && target.available !== false && onRunTool) {
        e.preventDefault();
        handleRun(target);
      }
    }
  };

  const handleInstallPath = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!installPath.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await api.installToolsFromPath(installPath.trim());
      setInstallPath('');
      setShowInstallForm(false);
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

  const installFormVisible = showInstallForm || (loaded && tools.length === 0);

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal-panel"
        role="dialog"
        aria-modal="true"
        aria-label="CLI 工具"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h2 className="modal-title">CLI 工具</h2>
          <div className="modal-header-actions">
            {onOpenSettings && (
              <button
                type="button"
                className="node-action-btn"
                title="设置"
                aria-label="设置"
                onClick={() => {
                  onClose();
                  onOpenSettings();
                }}
              >
                <Icon name="settings" />
              </button>
            )}
            <button
              type="button"
              className={`node-action-btn ${installFormVisible ? 'is-active' : ''}`}
              title="安装工具"
              aria-label="安装工具"
              aria-expanded={installFormVisible}
              onClick={() => setShowInstallForm((prev) => !prev)}
            >
              <Icon name="add" color={installFormVisible ? '#0071E3' : undefined} />
            </button>
            <button type="button" className="node-action-btn" title="关闭" onClick={onClose}>
              <Icon name="close" />
            </button>
          </div>
        </div>

        {(installFormVisible || tools.length > 0) && (
          <div className="tools-modal-controls">
            {installFormVisible && (
              <form onSubmit={handleInstallPath} className="field-row tools-install-row">
                <input
                  ref={installInputRef}
                  type="text"
                  className="text-input"
                  value={installPath}
                  placeholder="插件目录或 JSON 路径"
                  onChange={(e) => setInstallPath(e.target.value)}
                />
                <button
                  type="button"
                  className="icon-btn icon-btn-square"
                  onClick={handlePickDir}
                  title="选择目录"
                >
                  <Icon name="folder" />
                </button>
                <button type="submit" className="primary-btn" disabled={busy || !installPath.trim()}>
                  安装
                </button>
              </form>
            )}

            {tools.length > 0 && (
              <div className="tools-search-bar">
                <Icon name="search" color="#6A6A6A" />
                <input
                  ref={searchInputRef}
                  type="text"
                  className="tools-search-input"
                  value={query}
                  placeholder="搜索并运行工具…"
                  aria-label="搜索工具"
                  onChange={(e) => setQuery(e.target.value)}
                  onCompositionStart={() => {
                    composingRef.current = true;
                  }}
                  onCompositionEnd={() => {
                    composingRef.current = false;
                  }}
                  onKeyDown={handleSearchKeyDown}
                />
                {query && (
                  <button
                    type="button"
                    className="tools-search-clear"
                    aria-label="清空搜索"
                    onClick={() => {
                      setQuery('');
                      searchInputRef.current?.focus();
                    }}
                  >
                    <Icon name="close" color="#6A6A6A" />
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {error && <p className="modal-error">{error}</p>}

        {loaded && results.length === 0 && tools.length > 0 ? (
          <div className="tools-empty">无匹配工具</div>
        ) : (
          <div className="tool-list" role="listbox" aria-label="CLI 工具列表">
            {results.map((entry, idx) => {
              const item = entry.tool;
              const isConfigOnly = item.manifest.mode === 'config';
              const isSupervisor = item.manifest.mode === 'supervisor';
              const isRunnable =
                item.available !== false && !isSupervisor && (isConfigOnly || Boolean(onRunTool));
              const isActive = idx === activeIndex && isRunnable;
              return (
                <div
                  key={item.manifest.id}
                  ref={(el) => {
                    rowRefs.current[idx] = el;
                  }}
                  role="option"
                  aria-selected={isActive}
                  tabIndex={isRunnable ? 0 : -1}
                  className={`tool-row ${isRunnable ? 'is-runnable' : ''} ${
                    isActive ? 'is-active' : ''
                  }`}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => {
                    if (isRunnable) {
                      handleRun(item);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (isRunnable && (e.key === 'Enter' || e.key === ' ')) {
                      e.preventDefault();
                      handleRun(item);
                    }
                  }}
                >
                  <div className="tool-row-main">
                    <Icon name={item.manifest.icon} />
                    <span className="tool-row-name">
                      {renderHighlightedText(item.manifest.name, entry.nameHighlights)}
                    </span>
                    <span className="tool-row-category">
                      {renderHighlightedText(item.manifest.category, entry.categoryHighlights)}
                    </span>
                  </div>

                  <div className="tool-row-actions">
                    {isRunnable && !isConfigOnly && (
                      <button
                        type="button"
                        className="node-action-btn tool-run-btn"
                        title="运行"
                        aria-label={`运行 ${item.manifest.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleRun(item);
                        }}
                      >
                        <Icon name="play" color="#0071E3" />
                      </button>
                    )}
                    {item.available === false && item.manifest.installCommand && (
                      <button
                        type="button"
                        className="icon-btn"
                        disabled={installingId === item.manifest.id}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleInstallCli(item.manifest.id);
                        }}
                      >
                        安装 CLI
                      </button>
                    )}
                    {item.available !== false && item.manifest.configure && (
                      <button
                        type="button"
                        className="node-action-btn"
                        title="配置"
                        aria-label={`配置 ${item.manifest.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setConfiguringTool(item);
                        }}
                      >
                        <Icon name="settings" />
                      </button>
                    )}
                    {item.scope === 'global' && (
                      <button
                        type="button"
                        className="node-action-btn danger"
                        title="移除"
                        aria-label={`移除 ${item.manifest.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleRemove(item.manifest.id);
                        }}
                      >
                        <Icon name="trash" />
                      </button>
                    )}
                    <span
                      className={`status-dot ${item.available === false ? 'failed' : 'success'}`}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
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
