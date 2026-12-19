import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { copyTextToClipboard } from '../clipboard';
import {
  ACCEPTED_IMAGE_INPUT,
  composeTextWithImages,
  extractImageFilesFromDataTransfer,
  isSupportedImageFile,
  type ImageAttachment,
} from '../image-attachments';
import { extractOutputImages, tokenizeOutputUrls } from '../output-rich';
import { formatDurationText, formatNodeStatusLabel } from '../right-drawer';
import type { NodeRuntimeState, ToolFollowUpConfig, WorkflowNode } from '../types';
import { Icon } from './Icon';

export interface OutputDrawerProps {
  node: WorkflowNode;
  displayTitle: string;
  displayDetail?: string;
  hasChildren: boolean;
  runtime?: NodeRuntimeState;
  canEdit?: boolean;
  followUp?: ToolFollowUpConfig;
  canFollowUp?: boolean;
  drawerModeBar?: React.ReactNode;
  onEdit?: () => void;
  onRun: () => void;
  onContinue?: () => void;
  onStop: () => void;
  onCleanup?: () => void;
  onOpenExternal?: (url: string) => void;
  onOpenTreeView?: () => void;
  onPromoteToQuickNode?: () => void;
  promoteTargetLabel?: string;
  isPromoted?: boolean;
  onFollowUp?: (input: string) => Promise<void>;
  onClose: () => void;
}

export const OutputDrawer: React.FC<OutputDrawerProps> = ({
  node,
  displayTitle,
  displayDetail,
  hasChildren,
  runtime,
  canEdit,
  followUp,
  canFollowUp,
  drawerModeBar,
  onEdit,
  onRun,
  onContinue,
  onStop,
  onCleanup,
  onOpenExternal,
  onOpenTreeView,
  onPromoteToQuickNode,
  promoteTargetLabel,
  isPromoted = false,
  onFollowUp,
  onClose,
}) => {
  const outputRef = useRef<HTMLPreElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const mountedRef = useRef(true);
  const isNearBottomRef = useRef(true);
  const prevTargetKeyRef = useRef<string>('');
  const copyTimerRef = useRef<number | null>(null);
  const cmdCopyTimerRef = useRef<number | null>(null);

  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<ImageAttachment[]>([]);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [brokenImages, setBrokenImages] = useState<Record<string, true>>({});
  const [copied, setCopied] = useState(false);
  const [commandExpanded, setCommandExpanded] = useState(false);
  const [commandCopied, setCommandCopied] = useState(false);
  const [hasUnseenOutput, setHasUnseenOutput] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const outputText = runtime?.output || '';
  const outputImages = useMemo(() => extractOutputImages(outputText), [outputText]);
  const visibleImages = useMemo(
    () => outputImages.filter((img) => !brokenImages[img.url]),
    [outputImages, brokenImages]
  );
  const outputTokens = useMemo(() => tokenizeOutputUrls(outputText), [outputText]);

  const status = runtime?.status || 'idle';
  const isLiveWaiting = status === 'waiting' && !runtime?.endedAt && Boolean(runtime?.pid);
  const isActive = status === 'running' || status === 'ready' || isLiveWaiting;
  const isRunning = status === 'running';
  const isWaiting = status === 'waiting';
  const externalUrl = runtime?.externalUrl;
  const externalLinks = runtime?.externalLinks || [];
  const treeViewFile = runtime?.treeViewFile;
  const showComposer = Boolean(followUp && canFollowUp && onFollowUp);
  const showHeaderCleanup =
    node.kind === 'tool' &&
    Boolean(onCleanup) &&
    (runtime?.cleanupStatus === 'pending' ||
      runtime?.cleanupStatus === 'needs_force' ||
      runtime?.cleanupStatus === 'failed');
  const isCleaning = runtime?.cleanupStatus === 'cleaning';
  const showHeaderContinue =
    Boolean(onContinue) &&
    node.kind === 'tool' &&
    !isRunning &&
    !isWaiting &&
    (((status === 'success' || status === 'ready') && hasChildren) ||
      status === 'failed' ||
      status === 'stopped');

  const statusLabel = formatNodeStatusLabel(status, runtime?.waitingReason);
  const durationText = formatDurationText(runtime?.startedAt, runtime?.endedAt, nowMs);
  const showExitCode =
    typeof runtime?.exitCode === 'number' &&
    runtime.exitCode !== 0 &&
    (status === 'failed' || status === 'stopped');

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (cmdCopyTimerRef.current !== null) {
        window.clearTimeout(cmdCopyTimerRef.current);
        cmdCopyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    setDraft('');
    setAttachments([]);
    setUploadingCount(0);
    setDragOver(false);
    dragDepthRef.current = 0;
    setSendError(null);
    setBrokenImages({});
    setCopied(false);
    setCommandExpanded(false);
    setCommandCopied(false);
    setHasUnseenOutput(false);
    isNearBottomRef.current = true;
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    if (cmdCopyTimerRef.current !== null) {
      window.clearTimeout(cmdCopyTimerRef.current);
      cmdCopyTimerRef.current = null;
    }
  }, [node.id, runtime?.runId]);

  useEffect(() => {
    if (!isActive || !runtime?.startedAt || runtime?.endedAt) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isActive, runtime?.startedAt, runtime?.endedAt]);

  useEffect(() => {
    const el = outputRef.current;
    if (!el) return;
    const targetKey = `${node.id}:${runtime?.runId ?? ''}`;
    const switchedTarget = prevTargetKeyRef.current !== targetKey;
    prevTargetKeyRef.current = targetKey;

    if (switchedTarget || isNearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      isNearBottomRef.current = true;
      setHasUnseenOutput(false);
    } else if (outputText) {
      setHasUnseenOutput(true);
    }
  }, [outputText, node.id, runtime?.runId]);

  useEffect(() => {
    if (
      status === 'waiting' &&
      runtime?.waitingReason !== 'pause' &&
      runtime?.waitingReason !== 'issues' &&
      runtime?.waitingReason !== 'supervisor' &&
      showComposer
    ) {
      inputRef.current?.focus();
    }
  }, [status, runtime?.waitingReason, showComposer]);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [draft]);

  const handleOutputScroll = () => {
    const el = outputRef.current;
    if (!el) return;
    const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceToBottom <= 48;
    isNearBottomRef.current = nearBottom;
    if (nearBottom) {
      setHasUnseenOutput(false);
    }
  };

  const scrollToBottom = () => {
    const el = outputRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    isNearBottomRef.current = true;
    setHasUnseenOutput(false);
  };

  const handleUploadFiles = async (rawFiles: File[]) => {
    if (isRunning || sending || rawFiles.length === 0) return;

    const validFiles = rawFiles.filter(isSupportedImageFile);
    if (validFiles.length === 0) {
      setSendError('仅支持 PNG、JPG、GIF、WebP、BMP、AVIF 图片');
      return;
    }

    setSendError(null);
    setUploadingCount((c) => c + validFiles.length);

    try {
      const results = await Promise.allSettled(
        validFiles.map((file) => api.uploadImage(file))
      );
      if (!mountedRef.current) return;

      const uploaded: ImageAttachment[] = [];
      let firstError: string | null = null;
      for (const res of results) {
        if (res.status === 'fulfilled') {
          const item = res.value.upload;
          uploaded.push({
            id: item.id,
            name: item.name,
            path: item.path,
            url: item.url,
          });
        } else if (!firstError) {
          firstError =
            res.reason instanceof Error ? res.reason.message : String(res.reason);
        }
      }

      if (uploaded.length > 0) {
        setAttachments((prev) => [...prev, ...uploaded]);
      }
      if (firstError) {
        setSendError(firstError);
      }
    } finally {
      if (mountedRef.current) {
        setUploadingCount((c) => Math.max(0, c - validFiles.length));
      }
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = extractImageFilesFromDataTransfer(e.clipboardData);
    if (files.length === 0) return;
    e.preventDefault();
    void handleUploadFiles(files);
  };

  const handleDragEnter = (e: React.DragEvent<HTMLFormElement>) => {
    if (isRunning || sending) return;
    if (!Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDragOver(true);
  };

  const handleDragOver = (e: React.DragEvent<HTMLFormElement>) => {
    if (isRunning || sending) return;
    if (!Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };

  const handleDragLeave = (e: React.DragEvent<HTMLFormElement>) => {
    if (isRunning || sending) return;
    if (!Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDragOver(false);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLFormElement>) => {
    if (isRunning || sending) return;
    dragDepthRef.current = 0;
    setDragOver(false);
    const files = extractImageFilesFromDataTransfer(e.dataTransfer);
    if (files.length === 0) {
      if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        e.preventDefault();
        setSendError('仅支持 PNG、JPG、GIF、WebP、BMP、AVIF 图片');
      }
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    void handleUploadFiles(files);
  };

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    if (files.length > 0) {
      void handleUploadFiles(files);
    }
  };

  const canSend =
    Boolean(draft.trim() || attachments.length > 0) &&
    !isRunning &&
    !sending &&
    uploadingCount === 0;

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!onFollowUp || isRunning || sending || uploadingCount > 0) return;
    const payload = composeTextWithImages(draft.trim(), attachments);
    if (!payload) return;
    setSending(true);
    setSendError(null);
    try {
      await onFollowUp(payload);
      setDraft('');
      setAttachments([]);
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

  const handleCopyOutput = async () => {
    if (!outputText) return;
    const ok = await copyTextToClipboard(outputText);
    if (!mountedRef.current || !ok) return;
    setCopied(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      if (mountedRef.current) {
        setCopied(false);
      }
    }, 1800);
  };

  const handleCopyCommand = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!runtime?.command) return;
    const ok = await copyTextToClipboard(runtime.command);
    if (!mountedRef.current || !ok) return;
    setCommandCopied(true);
    if (cmdCopyTimerRef.current !== null) {
      window.clearTimeout(cmdCopyTimerRef.current);
    }
    cmdCopyTimerRef.current = window.setTimeout(() => {
      cmdCopyTimerRef.current = null;
      if (mountedRef.current) {
        setCommandCopied(false);
      }
    }, 1800);
  };

  return (
    <aside className="output-drawer" aria-label="节点日志">
      {drawerModeBar}

      <div className="drawer-header drawer-header--stacked">
        <div className="drawer-header-main">
          <div className="drawer-title-row">
            <span className={`status-dot ${status}`} aria-hidden="true" />
            <h2
              className="drawer-title"
              title={displayDetail ? `${displayTitle} · ${displayDetail}` : displayTitle}
            >
              {displayTitle}
            </h2>
          </div>
          <div className="drawer-actions">
            {treeViewFile && onOpenTreeView && (
              <button
                type="button"
                className="node-action-btn accent"
                title="打开导图视图"
                onClick={onOpenTreeView}
              >
                <Icon name="hierarchy" color="#0071E3" />
              </button>
            )}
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
            {showHeaderCleanup && onCleanup && (
              <button
                type="button"
                className="node-action-btn"
                title="清理资源"
                disabled={isCleaning}
                onClick={onCleanup}
              >
                <Icon name="cleanup" />
              </button>
            )}
            {onPromoteToQuickNode && (
              <button
                type="button"
                className={`node-action-btn ${isPromoted ? '' : 'accent'}`}
                title={
                  isPromoted
                    ? '已转为手动节点'
                    : promoteTargetLabel
                      ? `转为「${promoteTargetLabel}」下的手动节点`
                      : '转为手动节点'
                }
                aria-label={isPromoted ? '已转为手动节点' : '转为手动节点'}
                disabled={isPromoted}
                onClick={onPromoteToQuickNode}
              >
                <Icon
                  name={isPromoted ? 'check' : 'bookmark-add'}
                  color={isPromoted ? '#248A3D' : '#0071E3'}
                />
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
            {!drawerModeBar && (
              <button type="button" className="node-action-btn" title="关闭" onClick={onClose}>
                <Icon name="close" />
              </button>
            )}
          </div>
        </div>

        <div className="drawer-meta-line">
          <span className={`drawer-meta-status is-${status}`}>{statusLabel}</span>
          {durationText && (
            <>
              <span className="drawer-meta-sep" aria-hidden="true">·</span>
              <span className="drawer-meta-num">{durationText}</span>
            </>
          )}
          {showExitCode && (
            <>
              <span className="drawer-meta-sep" aria-hidden="true">·</span>
              <span className="drawer-meta-danger">exit {runtime.exitCode}</span>
            </>
          )}
          {displayDetail && (
            <>
              <span className="drawer-meta-sep" aria-hidden="true">·</span>
              <span className="drawer-meta-detail" title={displayDetail}>
                {displayDetail}
              </span>
            </>
          )}
        </div>
      </div>

      {runtime?.command && (
        <div
          className={`drawer-command-bar ${commandExpanded ? 'is-expanded' : ''}`}
          role="button"
          tabIndex={0}
          aria-expanded={commandExpanded}
          title={commandExpanded ? '点击收起命令' : '点击展开完整命令'}
          onClick={() => setCommandExpanded((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setCommandExpanded((v) => !v);
            }
          }}
        >
          <code className="drawer-command-text">$ {runtime.command}</code>
          <button
            type="button"
            className={`node-action-btn drawer-command-copy${commandCopied ? ' is-copied' : ''}`}
            title={commandCopied ? '已复制命令' : '复制命令'}
            aria-label={commandCopied ? '已复制命令' : '复制命令'}
            onClick={(e) => void handleCopyCommand(e)}
          >
            <Icon name={commandCopied ? 'check' : 'copy'} color={commandCopied ? '#248A3D' : undefined} />
          </button>
        </div>
      )}

      {externalLinks.length > 0 && (
        <div className="drawer-links-bar" aria-label="关联会话链接">
          {externalLinks.map((item) => {
            const dotClass =
              item.status === 'running'
                ? 'running'
                : item.status === 'failed'
                  ? 'failed'
                  : item.status === 'passed' || item.status === 'success'
                    ? 'success'
                    : 'idle';
            return (
              <button
                key={item.url}
                type="button"
                className="drawer-link-pill"
                title={item.meta ? `${item.label} · ${item.meta}` : item.label}
                onClick={() => {
                  if (onOpenExternal) {
                    onOpenExternal(item.url);
                  } else {
                    window.open(item.url, '_blank', 'noopener,noreferrer');
                  }
                }}
              >
                <span className={`status-dot ${dotClass}`} aria-hidden="true" />
                <span className="drawer-link-pill-label">{item.label}</span>
                {item.meta && <span className="drawer-link-pill-meta">{item.meta}</span>}
                <Icon name="external" color="#6A6A6A" />
              </button>
            );
          })}
        </div>
      )}

      {visibleImages.length > 0 && (
        <div
          className={`drawer-media-grid ${visibleImages.length === 1 ? 'is-single' : ''}`}
        >
          {visibleImages.map((img) => (
            <a
              key={img.url}
              href={img.url}
              target="_blank"
              rel="noopener noreferrer"
              className="drawer-media-item"
              title={img.label || img.url}
            >
              <img
                src={img.url}
                alt={img.label || 'output image'}
                className="drawer-media-img"
                loading="lazy"
                onError={() =>
                  setBrokenImages((prev) =>
                    prev[img.url] ? prev : { ...prev, [img.url]: true }
                  )
                }
              />
              {img.label && <span className="drawer-media-caption">{img.label}</span>}
            </a>
          ))}
        </div>
      )}

      {outputText ? (
        <div className="drawer-output-wrap">
          <pre ref={outputRef} className="drawer-output" onScroll={handleOutputScroll}>
            {outputTokens.map((token, idx) =>
              token.type === 'url' ? (
                <a
                  key={idx}
                  href={token.value}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="drawer-output-link"
                >
                  {token.value}
                </a>
              ) : (
                <React.Fragment key={idx}>{token.value}</React.Fragment>
              )
            )}
          </pre>
          <button
            type="button"
            className={`node-action-btn drawer-output-copy-btn${copied ? ' is-copied' : ''}`}
            title={copied ? '已复制' : '复制日志'}
            aria-label={copied ? '已复制' : '复制日志'}
            onClick={() => void handleCopyOutput()}
          >
            <Icon name={copied ? 'check' : 'copy'} color={copied ? '#248A3D' : undefined} />
          </button>
          {hasUnseenOutput && (
            <button
              type="button"
              className="drawer-scroll-bottom-btn"
              onClick={scrollToBottom}
            >
              <Icon name="chevron-down" color="#0071E3" />
              <span>回到底部</span>
            </button>
          )}
        </div>
      ) : runtime?.error ? (
        <div className="drawer-body">
          <div className="drawer-error-block">{runtime.error}</div>
        </div>
      ) : (
        <div className="drawer-empty">
          {isRunning ? '执行中，等待输出…' : '暂无日志输出'}
        </div>
      )}

      {sendError && <div className="error-text drawer-send-error">{sendError}</div>}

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
            <span>
              {hasChildren
                ? runtime?.waitingReason === 'issues'
                  ? '跳过异常并继续下游'
                  : '继续下游'
                : '标记完成'}
            </span>
          </button>
        </div>
      )}

      {showComposer && (
        <form
          className={`drawer-composer ${dragOver ? 'is-drag-over' : ''}`}
          onSubmit={(e) => void handleSubmit(e)}
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          {(attachments.length > 0 || uploadingCount > 0) && (
            <div className="attachment-strip attachment-strip--compact">
              {attachments.map((img, idx) => (
                <div key={`${img.id}-${idx}`} className="attachment-thumb">
                  <a
                    href={img.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="attachment-thumb-link"
                    title={img.name}
                  >
                    <img src={img.url} alt={img.name} className="attachment-thumb-img" />
                  </a>
                  {!isRunning && !sending && (
                    <button
                      type="button"
                      className="attachment-remove-btn"
                      title="移除图片"
                      aria-label={`移除 ${img.name}`}
                      onClick={() =>
                        setAttachments((prev) => prev.filter((_, i) => i !== idx))
                      }
                    >
                      <Icon name="close" color="#FFFFFF" />
                    </button>
                  )}
                </div>
              ))}
              {Array.from({ length: uploadingCount }).map((_, idx) => (
                <div
                  key={`uploading-${idx}`}
                  className="attachment-thumb attachment-thumb--loading"
                  aria-label="正在上传图片"
                />
              ))}
            </div>
          )}

          <div className="drawer-composer-row">
            <input
              ref={fileInputRef}
              type="file"
              accept={ACCEPTED_IMAGE_INPUT}
              multiple
              hidden
              disabled={isRunning || sending}
              onChange={handleFileInputChange}
            />
            <button
              type="button"
              className="drawer-attach-btn"
              title="上传图片（支持粘贴或拖拽）"
              aria-label="上传图片"
              disabled={isRunning || sending}
              onClick={() => fileInputRef.current?.click()}
            >
              <Icon name="image" />
            </button>
            <textarea
              ref={inputRef}
              className="drawer-composer-input"
              rows={1}
              value={draft}
              disabled={isRunning || sending}
              placeholder={followUp?.placeholder || '继续输入…'}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
            />
            <button
              type="submit"
              className="drawer-send-btn"
              title="发送"
              disabled={!canSend}
            >
              <Icon name="send" color="#FFFFFF" />
            </button>
          </div>
        </form>
      )}
    </aside>
  );
};
