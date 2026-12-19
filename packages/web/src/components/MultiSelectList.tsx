import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { ToolParamOption } from '../types';
import { Icon } from './Icon';

export interface MultiSelectListProps {
  id?: string;
  value: string;
  options: ToolParamOption[];
  onChange: (value: string) => void;
  loading?: boolean;
  emptyText?: string;
}

export function parseMultiSelectValue(raw: string): string[] {
  if (!raw || typeof raw !== 'string') return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，\n]+/)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

interface OptionTreeNode {
  key: string;
  label: string;
  depth: number;
  children: OptionTreeNode[];
  items: ToolParamOption[];
  allItems: ToolParamOption[];
}

function buildOptionTree(options: ToolParamOption[]): OptionTreeNode[] {
  const roots: OptionTreeNode[] = [];
  const rootMap = new Map<string, OptionTreeNode>();

  for (const opt of options) {
    if (!opt.value) continue;
    const path =
      Array.isArray(opt.groupPath) && opt.groupPath.length > 0
        ? opt.groupPath
        : opt.group
          ? [opt.group]
          : [];
    if (path.length === 0) {
      const key = '__ungrouped__';
      let bucket = rootMap.get(key);
      if (!bucket) {
        bucket = { key, label: '', depth: 0, children: [], items: [], allItems: [] };
        rootMap.set(key, bucket);
        roots.push(bucket);
      }
      bucket.items.push(opt);
      bucket.allItems.push(opt);
      continue;
    }

    let siblings = roots;
    let map = rootMap;
    let prefix = '';
    let current: OptionTreeNode | null = null;
    for (let depth = 0; depth < path.length; depth += 1) {
      const segment = path[depth];
      prefix = prefix ? `${prefix}/${segment}` : segment;
      let node = map.get(prefix);
      if (!node) {
        node = { key: prefix, label: segment, depth, children: [], items: [], allItems: [] };
        map.set(prefix, node);
        siblings.push(node);
      }
      node.allItems.push(opt);
      current = node;
      siblings = node.children;
      // Rebuild lookup map for next level
      const nextMap = new Map<string, OptionTreeNode>();
      for (const child of node.children) {
        nextMap.set(child.key, child);
      }
      map = nextMap;
    }
    if (current) {
      current.items.push(opt);
    }
  }

  return roots;
}

const TriStateCheckbox: React.FC<{
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  onChange: () => void;
}> = ({ checked, indeterminate = false, disabled = false, ariaLabel, onChange }) => {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) {
      ref.current.indeterminate = indeterminate && !checked;
    }
  }, [indeterminate, checked]);

  return (
    <input
      ref={ref}
      type="checkbox"
      className="multiselect-checkbox"
      checked={checked}
      disabled={disabled}
      aria-label={ariaLabel}
      onChange={onChange}
    />
  );
};

export const MultiSelectList: React.FC<MultiSelectListProps> = ({
  id,
  value,
  options,
  onChange,
  loading = false,
  emptyText = '暂无可选项',
}) => {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const selectedSet = useMemo(() => new Set(parseMultiSelectValue(value)), [value]);
  const tree = useMemo(() => buildOptionTree(options), [options]);

  const toggleValue = (opt: ToolParamOption) => {
    if (opt.disabled && !selectedSet.has(opt.value)) return;
    const current = parseMultiSelectValue(value);
    const next = selectedSet.has(opt.value)
      ? current.filter((v) => v !== opt.value)
      : [...current, opt.value];
    onChange(next.join(','));
  };

  const toggleSubtree = (node: OptionTreeNode) => {
    const selectable = node.allItems.filter((item) => !item.disabled || selectedSet.has(item.value));
    if (selectable.length === 0) return;
    const allSelected = selectable.every((item) => selectedSet.has(item.value));
    const selectableVals = new Set(selectable.map((item) => item.value));
    const current = parseMultiSelectValue(value);
    if (allSelected) {
      onChange(current.filter((v) => !selectableVals.has(v)).join(','));
    } else {
      const next = [...current];
      for (const item of selectable) {
        if (!selectedSet.has(item.value) && !item.disabled) {
          next.push(item.value);
        }
      }
      onChange(next.join(','));
    }
  };

  const renderLeaf = (opt: ToolParamOption, depth: number) => {
    const checked = selectedSet.has(opt.value);
    const disabled = Boolean(opt.disabled) && !checked;
    const tone = opt.badgeTone || 'neutral';
    return (
      <label
        key={opt.value}
        className={`multiselect-row${checked ? ' is-selected' : ''}${disabled ? ' is-disabled' : ''}`}
        style={{ paddingLeft: `${12 + depth * 16}px` }}
        title={opt.badge ? `${opt.label} · ${opt.badge}` : opt.label}
      >
        <input
          type="checkbox"
          className="multiselect-checkbox"
          checked={checked}
          disabled={disabled}
          onChange={() => toggleValue(opt)}
        />
        <span className="multiselect-row-main">
          <span className="multiselect-row-label">{opt.label}</span>
          {opt.meta && <span className="multiselect-row-meta">{opt.meta}</span>}
        </span>
        {opt.badge && (
          <span className={`multiselect-badge is-${tone}`}>
            <span className={`multiselect-badge-dot is-${tone}`} aria-hidden="true" />
            <span>{opt.badge}</span>
          </span>
        )}
      </label>
    );
  };

  const renderNode = (node: OptionTreeNode): React.ReactNode => {
    if (!node.label) {
      return node.items.map((opt) => renderLeaf(opt, 0));
    }
    const isCollapsed = Boolean(collapsed[node.key]);
    const selectable = node.allItems.filter((item) => !item.disabled);
    const selectedCount = node.allItems.filter((item) => selectedSet.has(item.value)).length;
    const allSelected = selectable.length > 0 && selectable.every((item) => selectedSet.has(item.value));
    const someSelected = selectedCount > 0 && !allSelected;

    return (
      <div key={node.key} className={`multiselect-tree-group depth-${node.depth}`}>
        <div
          className={`multiselect-tree-header depth-${node.depth}`}
          style={{ paddingLeft: `${8 + node.depth * 16}px` }}
        >
          <button
            type="button"
            className="multiselect-tree-toggle"
            aria-expanded={!isCollapsed}
            aria-label={isCollapsed ? `展开 ${node.label}` : `收起 ${node.label}`}
            onClick={() =>
              setCollapsed((prev) => ({
                ...prev,
                [node.key]: !prev[node.key],
              }))
            }
          >
            <Icon name={isCollapsed ? 'chevron-right' : 'chevron-down'} color="#6A6A6A" />
          </button>
          <TriStateCheckbox
            checked={allSelected}
            indeterminate={someSelected}
            disabled={selectable.length === 0 && selectedCount === 0}
            ariaLabel={`全选 ${node.label}`}
            onChange={() => toggleSubtree(node)}
          />
          <button
            type="button"
            className="multiselect-tree-title"
            onClick={() =>
              setCollapsed((prev) => ({
                ...prev,
                [node.key]: !prev[node.key],
              }))
            }
          >
            {node.label}
          </button>
          <span className="multiselect-group-count">
            {selectedCount > 0 ? `${selectedCount} 已选 · ` : ''}
            {selectable.length}/{node.allItems.length} 可用
          </span>
        </div>
        {!isCollapsed && (
          <div className="multiselect-tree-children">
            {node.children.map((child) => renderNode(child))}
            {node.items.map((opt) => renderLeaf(opt, node.depth + 1))}
          </div>
        )}
      </div>
    );
  };

  const hasVisibleOptions = tree.some((n) => n.allItems.length > 0);

  return (
    <div id={id} className="multiselect-list" role="listbox" aria-multiselectable="true">
      {loading && !hasVisibleOptions ? (
        <div className="multiselect-empty">加载中…</div>
      ) : !hasVisibleOptions ? (
        <div className="multiselect-empty">{emptyText}</div>
      ) : (
        tree.map((node) => renderNode(node))
      )}
    </div>
  );
};
