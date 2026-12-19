import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import {
  ACCEPTED_IMAGE_INPUT,
  composeTextWithImages,
  extractImageFilesFromDataTransfer,
  isSupportedImageFile,
  parseTextWithImages,
  type ImageAttachment,
} from '../image-attachments';
import { Icon } from './Icon';

export interface ImageTextareaProps {
  id?: string;
  value: string;
  placeholder?: string;
  autoFocus?: boolean;
  disabled?: boolean;
  onChange: (nextValue: string) => void;
  onError?: (message: string | null) => void;
  onUploadingChange?: (uploading: boolean) => void;
}

export const ImageTextarea: React.FC<ImageTextareaProps> = ({
  id,
  value,
  placeholder,
  autoFocus,
  disabled = false,
  onChange,
  onError,
  onUploadingChange,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const latestValueRef = useRef(value);
  const mountedRef = useRef(true);
  const dragDepthRef = useRef(0);

  latestValueRef.current = value;

  const [uploadingCount, setUploadingCount] = useState(0);
  const [dragOver, setDragOver] = useState(false);

  const { text, images } = useMemo(() => parseTextWithImages(value), [value]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    onUploadingChange?.(uploadingCount > 0);
  }, [uploadingCount, onUploadingChange]);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const nextHeight = Math.min(Math.max(el.scrollHeight, 68), 220);
    el.style.height = `${nextHeight}px`;
  }, [text]);

  const emitChange = (nextText: string, nextImages: ImageAttachment[]) => {
    const composed = composeTextWithImages(nextText, nextImages);
    latestValueRef.current = composed;
    onChange(composed);
  };

  const handleUploadFiles = async (rawFiles: File[]) => {
    if (disabled || rawFiles.length === 0) return;

    const validFiles = rawFiles.filter(isSupportedImageFile);
    if (validFiles.length === 0) {
      onError?.('仅支持 PNG、JPG、GIF、WebP、BMP、AVIF 图片');
      return;
    }

    onError?.(null);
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
        const latest = parseTextWithImages(latestValueRef.current);
        emitChange(latest.text, [...latest.images, ...uploaded]);
      }
      if (firstError) {
        onError?.(firstError);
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

  const handleDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    if (disabled) return;
    if (!Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDragOver(true);
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (disabled) return;
    if (!Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (disabled) return;
    if (!Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDragOver(false);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    if (disabled) return;
    dragDepthRef.current = 0;
    setDragOver(false);
    const files = extractImageFilesFromDataTransfer(e.dataTransfer);
    if (files.length === 0) {
      if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        e.preventDefault();
        onError?.('仅支持 PNG、JPG、GIF、WebP、BMP、AVIF 图片');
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

  const handleRemoveImage = (index: number) => {
    const next = images.filter((_, idx) => idx !== index);
    emitChange(text, next);
  };

  const hasAttachments = images.length > 0 || uploadingCount > 0;

  return (
    <div
      className={`rich-textarea ${dragOver ? 'is-drag-over' : ''}`}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <textarea
        ref={textareaRef}
        id={id}
        className="rich-textarea-input"
        value={text}
        placeholder={placeholder || ''}
        disabled={disabled}
        autoFocus={autoFocus}
        onChange={(e) => emitChange(e.target.value, images)}
        onPaste={handlePaste}
      />

      <div className={`rich-textarea-footer ${hasAttachments ? 'has-attachments' : ''}`}>
        {hasAttachments ? (
          <div className="attachment-strip">
            {images.map((img, idx) => (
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
                {!disabled && (
                  <button
                    type="button"
                    className="attachment-remove-btn"
                    title="移除图片"
                    aria-label={`移除 ${img.name}`}
                    onClick={() => handleRemoveImage(idx)}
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
        ) : (
          <span />
        )}

        <input
          ref={fileInputRef}
          type="file"
          accept={ACCEPTED_IMAGE_INPUT}
          multiple
          hidden
          disabled={disabled}
          onChange={handleFileInputChange}
        />
        <button
          type="button"
          className="attachment-trigger-btn"
          title="上传图片（支持粘贴或拖拽）"
          aria-label="上传图片"
          disabled={disabled}
          onClick={() => fileInputRef.current?.click()}
        >
          <Icon name="image" />
        </button>
      </div>
    </div>
  );
};
