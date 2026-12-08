import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { tokenizeOutputUrls } from '../output-rich';
import {
  continueChecklistOnEnter,
  hasWorkflowMemo,
  insertChecklistItem,
  normalizeMemoText,
  parseMemoLines,
  toggleMemoChecklistLine,
} from '../workflow-memo';
import { Icon } from './Icon';

export interface MemoContentViewProps {
  note: string;
  maxLines?: number;
  onToggleChecklist?: (lineIndex: number) => void;
  onActivateEdit?: () => void;
  className?: string;
}

function renderInlineLinks(text: string): React.ReactNode {
  if (!text) return null;
  const tokens = tokenizeOutputUrls(text);
  return tokens.map((token, idx) =>
    token.type === 'url' ? (
      <a
        key={idx}
        href={token.value}
        target="_blank"
        rel="noopener noreferrer"
        className="drawer-output-link"
        onClick={(e) => e.stopPropagation()}
      >
        {token.value}
      </a>
    ) : (
      <React.Fragment key={idx}>{token.value}</React.Fragment>
    )
  );
}

export const MemoContentView: React.FC<MemoContentViewProps> = ({
  note,
  maxLines,
  onToggleChecklist,
  onActivateEdit,
  className,
}) => {
  const allLines = useMemo(() => parseMemoLines(note), [note]);
  const { visibleLines, hiddenCount } = useMemo(() => {
    if (typeof maxLines !== 'number' || maxLines <= 0 || allLines.length <= maxLines) {
      return { visibleLines: allLines, hiddenCount: 0 };
    }
    const sliced = allLines.slice(0, maxLines);
    while (
      sliced.length > 0 &&
      sliced[sliced.length - 1].kind === 'text' &&
      sliced[sliced.length - 1].content.trim().length === 0
    ) {
      sliced.pop();
    }
    const remainingNonBlank = allLines
      .slice(maxLines)
      .filter((line) => line.kind === 'checklist' || line.content.trim().length > 0).length;
    return { visibleLines: sliced, hiddenCount: remainingNonBlank };
  }, [allLines, maxLines]);

  const handleContainerClick = () => {
    if (!onActivateEdit) return;
    const selection = window.getSelection?.()?.toString() || '';
    if (selection.trim().length > 0) return;
    onActivateEdit();
  };

  return (
    <div
      className={`memo-view ${onActivateEdit ? 'is-interactive' : ''} ${className || ''}`}
      onClick={handleContainerClick}
    >
      {visibleLines.map((line) => {
        if (line.kind === 'checklist') {
          const indentPx = Math.min(48, Math.floor(line.indent.length / 2) * 16);
          return (
            <div
              key={line.lineIndex}
              className={`memo-check-row ${line.checked ? 'is-checked' : ''}`}
              style={indentPx > 0 ? { paddingLeft: indentPx } : undefined}
            >
              <button
                type="button"
                role="checkbox"
                aria-checked={line.checked}
                aria-label={line.content || '待办项'}
                className={`memo-checkbox ${line.checked ? 'is-checked' : ''}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleChecklist?.(line.lineIndex);
                }}
              >
                {line.checked && (
                  <svg viewBox="0 0 12 12" fill="none" aria-hidden="true">
                    <path
                      d="M2.5 6.2L5 8.7L9.5 3.5"
                      stroke="currentColor"
                      strokeWidth="1.75"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                )}
              </button>
              <span className="memo-check-text">
                {line.content ? renderInlineLinks(line.content) : '\u00A0'}
              </span>
            </div>
          );
        }

        if (line.content.trim().length === 0) {
          return <div key={line.lineIndex} className="memo-blank-line" aria-hidden="true" />;
        }

        return (
          <p key={line.lineIndex} className="memo-text-line">
            {renderInlineLinks(line.content)}
          </p>
        );
      })}
      {hiddenCount > 0 && <div className="memo-more-hint">+{hiddenCount} 行</div>}
    </div>
  );
};

export interface WorkflowMemoDrawerProps {
  workflowId: string;
  note: string;
  onSaveNote: (workflowId: string, note: string) => Promise<void>;
  onClose: () => void;
}

const AUTOSAVE_DELAY_MS = 500;

export const WorkflowMemoDrawer: React.FC<WorkflowMemoDrawerProps> = ({
  workflowId,
  note,
  onSaveNote,
  onClose,
}) => {
  const initialNote = normalizeMemoText(note);
  const [draft, setDraft] = useState(initialNote);
  const [isEditing, setIsEditing] = useState(!hasWorkflowMemo(initialNote));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const debounceRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const workflowIdRef = useRef(workflowId);
  const draftRef = useRef(initialNote);
  const lastSavedRef = useRef(initialNote);
  const pendingCursorRef = useRef<number | null>(null);
  const onSaveNoteRef = useRef(onSaveNote);
  onSaveNoteRef.current = onSaveNote;

  const clearDebounce = useCallback(() => {
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
  }, []);

  const persistNote = useCallback(async (targetWorkflowId: string, rawValue: string) => {
    const normalized = normalizeMemoText(rawValue);
    if (normalized === lastSavedRef.current && targetWorkflowId === workflowIdRef.current) {
      return;
    }
    const prevSaved = lastSavedRef.current;
    if (targetWorkflowId === workflowIdRef.current) {
      lastSavedRef.current = normalized;
    }
    if (mountedRef.current) {
      setSaving(true);
      setError(null);
    }
    try {
      await onSaveNoteRef.current(targetWorkflowId, normalized);
    } catch (err) {
      if (targetWorkflowId === workflowIdRef.current) {
        lastSavedRef.current = prevSaved;
      }
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  }, []);

  const flushSave = useCallback(
    (targetWorkflowId: string = workflowIdRef.current, rawValue: string = draftRef.current) => {
      clearDebounce();
      void persistNote(targetWorkflowId, rawValue);
    },
    [clearDebounce, persistNote]
  );

  // Sync when switching workflows (flush previous workflow's unsaved draft first)
  useEffect(() => {
    if (workflowIdRef.current !== workflowId) {
      const prevId = workflowIdRef.current;
      const prevDraft = draftRef.current;
      if (normalizeMemoText(prevDraft) !== lastSavedRef.current) {
        clearDebounce();
        void persistNote(prevId, prevDraft);
      }
      const nextNote = normalizeMemoText(note);
      workflowIdRef.current = workflowId;
      draftRef.current = nextNote;
      lastSavedRef.current = nextNote;
      setDraft(nextNote);
      setIsEditing(!hasWorkflowMemo(nextNote));
      setError(null);
    }
  }, [workflowId, note, clearDebounce, persistNote]);

  // Sync external updates (e.g., another tab) only when local draft has no unsaved edits
  useEffect(() => {
    if (workflowIdRef.current !== workflowId) return;
    const incoming = normalizeMemoText(note);
    const localNormalized = normalizeMemoText(draftRef.current);
    const isDirty = localNormalized !== lastSavedRef.current;
    if (!isDirty && incoming !== lastSavedRef.current) {
      lastSavedRef.current = incoming;
      draftRef.current = incoming;
      setDraft(incoming);
    }
  }, [workflowId, note]);

  // Flush unsaved edits on unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearDebounce();
      if (normalizeMemoText(draftRef.current) !== lastSavedRef.current) {
        void onSaveNoteRef.current(workflowIdRef.current, normalizeMemoText(draftRef.current));
      }
    };
  }, [clearDebounce]);

  // Focus textarea when entering edit mode
  useLayoutEffect(() => {
    if (!isEditing) return;
    const el = textareaRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    if (pendingCursorRef.current !== null) {
      const pos = Math.min(pendingCursorRef.current, el.value.length);
      el.setSelectionRange(pos, pos);
      pendingCursorRef.current = null;
    } else {
      const end = el.value.length;
      el.setSelectionRange(end, end);
    }
  }, [isEditing, workflowId]);

  const scheduleAutosave = useCallback(
    (nextValue: string) => {
      clearDebounce();
      const targetId = workflowIdRef.current;
      debounceRef.current = window.setTimeout(() => {
        debounceRef.current = null;
        void persistNote(targetId, nextValue);
      }, AUTOSAVE_DELAY_MS);
    },
    [clearDebounce, persistNote]
  );

  const handleDraftChange = (nextValue: string) => {
    draftRef.current = nextValue;
    setDraft(nextValue);
    setError(null);
    scheduleAutosave(nextValue);
  };

  const handleEnterEdit = () => {
    setIsEditing(true);
  };

  const handleFinishEdit = () => {
    flushSave();
    if (hasWorkflowMemo(draftRef.current)) {
      setIsEditing(false);
    }
  };

  const handleClose = () => {
    flushSave();
    onClose();
  };

  const handleInsertChecklist = () => {
    const el = textareaRef.current;
    const start = el ? el.selectionStart : draftRef.current.length;
    const end = el ? el.selectionEnd : draftRef.current.length;
    const next = insertChecklistItem(draftRef.current, start, end);
    pendingCursorRef.current = next.cursor;
    handleDraftChange(next.value);
    if (el) {
      requestAnimationFrame(() => {
        el.focus({ preventScroll: true });
        el.setSelectionRange(next.cursor, next.cursor);
        pendingCursorRef.current = null;
      });
    }
  };

  const handleToggleChecklistInView = (lineIndex: number) => {
    const next = toggleMemoChecklistLine(draftRef.current, lineIndex);
    draftRef.current = next;
    setDraft(next);
    setError(null);
    flushSave(workflowIdRef.current, next);
  };

  const handleTextareaKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      flushSave();
      if (hasWorkflowMemo(draftRef.current)) {
        setIsEditing(false);
      } else {
        onClose();
      }
      return;
    }

    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      handleFinishEdit();
      return;
    }

    if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const el = e.currentTarget;
      const result = continueChecklistOnEnter(el.value, el.selectionStart, el.selectionEnd);
      if (result) {
        e.preventDefault();
        handleDraftChange(result.value);
        requestAnimationFrame(() => {
          el.setSelectionRange(result.cursor, result.cursor);
        });
      }
    }
  };

  const hasContent = hasWorkflowMemo(draft);

  return (
    <aside className="output-drawer memo-drawer" aria-label="流水线备注">
      <div className="drawer-header">
        <h2 className="drawer-title">备注</h2>
        <div className="drawer-actions">
          {saving && <span className="memo-saving-dot" aria-label="正在保存" />}
          {isEditing ? (
            <>
              <button
                type="button"
                className="node-action-btn"
                title="插入待办"
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleInsertChecklist}
              >
                <Icon name="checklist" />
              </button>
              {hasContent && (
                <button
                  type="button"
                  className="node-action-btn accent"
                  title="完成"
                  onClick={handleFinishEdit}
                >
                  <Icon name="check" color="#0071E3" />
                </button>
              )}
            </>
          ) : (
            <button
              type="button"
              className="node-action-btn"
              title="编辑备注"
              onClick={handleEnterEdit}
            >
              <Icon name="edit" />
            </button>
          )}
          <button
            type="button"
            className="node-action-btn"
            title="关闭"
            onClick={handleClose}
          >
            <Icon name="close" />
          </button>
        </div>
      </div>

      <div className="drawer-body memo-drawer-body">
        {isEditing ? (
          <textarea
            ref={textareaRef}
            className="memo-editor"
            value={draft}
            placeholder="输入备注…"
            aria-label="流水线备注内容"
            spellCheck={false}
            onChange={(e) => handleDraftChange(e.target.value)}
            onBlur={() => flushSave()}
            onKeyDown={handleTextareaKeyDown}
          />
        ) : (
          <MemoContentView
            note={draft}
            onToggleChecklist={handleToggleChecklistInView}
            onActivateEdit={handleEnterEdit}
          />
        )}
      </div>

      {error && <div className="error-text">{error}</div>}
    </aside>
  );
};
