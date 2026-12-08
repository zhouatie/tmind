import type { LayoutDirection } from './layout';

export const MIN_READABLE_FIT_ZOOM = 0.8;
export const MAX_AUTO_FIT_ZOOM = 1;
export const MIN_OVERVIEW_ZOOM = 0.3;
export const DEFAULT_CANVAS_PADDING_PX = 48;
export const TOPBAR_SAFE_INSET_PX = 76;
export const BOTTOM_DOCK_SAFE_INSET_PX = 68;

const LAYOUT_PREF_STORAGE_KEY = 'tmind.layoutDirectionByWorkflow';

export interface RectBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ContainerSize {
  width: number;
  height: number;
}

export interface ViewportInsets {
  top?: number;
  right?: number;
  bottom?: number;
  left?: number;
}

export interface SmartViewportOptions {
  direction: LayoutDirection;
  mode?: 'smart' | 'overview';
  focusRect?: RectBox | null;
  minReadableZoom?: number;
  maxZoom?: number;
  minOverviewZoom?: number;
  insets?: ViewportInsets;
}

export interface SmartViewportResult {
  x: number;
  y: number;
  zoom: number;
  isOverflowing: boolean;
  overviewZoom: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * Compute bounding box across positioned nodes (using measured dimensions when available,
 * otherwise falling back to layout-estimated dimensions).
 */
export function computeGraphBounds(
  nodes: Array<{
    id: string;
    position: { x: number; y: number };
    origin?: [number, number];
    measured?: { width?: number; height?: number };
    data?: { estimatedWidth?: number; estimatedHeight?: number };
  }>
): RectBox | null {
  if (nodes.length === 0) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const node of nodes) {
    const w =
      node.measured?.width && node.measured.width > 0
        ? node.measured.width
        : node.data?.estimatedWidth && node.data.estimatedWidth > 0
          ? node.data.estimatedWidth
          : 160;
    const h =
      node.measured?.height && node.measured.height > 0
        ? node.measured.height
        : node.data?.estimatedHeight && node.data.estimatedHeight > 0
          ? node.data.estimatedHeight
          : 42;
    const originX = node.origin?.[0] ?? 0;
    const originY = node.origin?.[1] ?? 0;
    const left = node.position.x - w * originX;
    const top = node.position.y - h * originY;

    minX = Math.min(minX, left);
    minY = Math.min(minY, top);
    maxX = Math.max(maxX, left + w);
    maxY = Math.max(maxY, top + h);
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;

  return {
    x: minX,
    y: minY,
    width: Math.max(1, maxX - minX),
    height: Math.max(1, maxY - minY),
  };
}

/**
 * Compute a readable viewport transform for React Flow:
 * - In 'smart' mode: fits the full graph when zoom >= minReadableZoom; otherwise clamps
 *   zoom at minReadableZoom and anchors cleanly to either the active focus node or the
 *   flow start (left-aligned for horizontal, top-aligned for vertical).
 * - In 'overview' mode: fits the entire graph inside the safe area (down to minOverviewZoom).
 */
export function computeSmartViewport(
  bounds: RectBox,
  container: ContainerSize,
  options: SmartViewportOptions
): SmartViewportResult {
  const {
    direction,
    mode = 'smart',
    focusRect = null,
    minReadableZoom = MIN_READABLE_FIT_ZOOM,
    maxZoom = MAX_AUTO_FIT_ZOOM,
    minOverviewZoom = MIN_OVERVIEW_ZOOM,
    insets = {},
  } = options;

  const padTop = insets.top ?? TOPBAR_SAFE_INSET_PX;
  const padRight = insets.right ?? DEFAULT_CANVAS_PADDING_PX;
  const padBottom = insets.bottom ?? BOTTOM_DOCK_SAFE_INSET_PX;
  const padLeft = insets.left ?? DEFAULT_CANVAS_PADDING_PX;

  const availW = Math.max(120, container.width - padLeft - padRight);
  const availH = Math.max(120, container.height - padTop - padBottom);

  const fitZoomX = availW / Math.max(1, bounds.width);
  const fitZoomY = availH / Math.max(1, bounds.height);
  const rawFitZoom = Math.min(fitZoomX, fitZoomY);

  const overviewZoom = clamp(rawFitZoom, minOverviewZoom, maxZoom);
  const isOverflowing = rawFitZoom < minReadableZoom;

  if (mode === 'overview' || !isOverflowing) {
    const zoom = mode === 'overview' ? overviewZoom : clamp(rawFitZoom, minReadableZoom, maxZoom);
    const scaledW = bounds.width * zoom;
    const scaledH = bounds.height * zoom;
    const x = padLeft + (availW - scaledW) / 2 - bounds.x * zoom;
    const y = padTop + (availH - scaledH) / 2 - bounds.y * zoom;
    return {
      x: Math.round(x),
      y: Math.round(y),
      zoom: Number(zoom.toFixed(3)),
      isOverflowing,
      overviewZoom: Number(overviewZoom.toFixed(3)),
    };
  }

  // Smart mode when overflowing: preserve readable zoom floor
  const zoom = minReadableZoom;
  const scaledW = bounds.width * zoom;
  const scaledH = bounds.height * zoom;

  const minAllowedX = padLeft + availW - (bounds.x + bounds.width) * zoom;
  const maxAllowedX = padLeft - bounds.x * zoom;
  const minAllowedY = padTop + availH - (bounds.y + bounds.height) * zoom;
  const maxAllowedY = padTop - bounds.y * zoom;

  let x: number;
  let y: number;

  if (focusRect) {
    const focusCenterX = focusRect.x + focusRect.width / 2;
    const focusCenterY = focusRect.y + focusRect.height / 2;
    const targetX = padLeft + availW / 2 - focusCenterX * zoom;
    const targetY = padTop + availH / 2 - focusCenterY * zoom;

    x =
      scaledW <= availW
        ? padLeft + (availW - scaledW) / 2 - bounds.x * zoom
        : clamp(targetX, minAllowedX, maxAllowedX);
    y =
      scaledH <= availH
        ? padTop + (availH - scaledH) / 2 - bounds.y * zoom
        : clamp(targetY, minAllowedY, maxAllowedY);
  } else if (direction === 'vertical') {
    // Anchor top-center for vertical pipelines
    x =
      scaledW <= availW
        ? padLeft + (availW - scaledW) / 2 - bounds.x * zoom
        : clamp(
            padLeft + availW / 2 - (bounds.x + bounds.width / 2) * zoom,
            minAllowedX,
            maxAllowedX
          );
    y = scaledH <= availH ? padTop + (availH - scaledH) / 2 - bounds.y * zoom : maxAllowedY;
  } else {
    // Anchor left-center for horizontal pipelines
    x = scaledW <= availW ? padLeft + (availW - scaledW) / 2 - bounds.x * zoom : maxAllowedX;
    y =
      scaledH <= availH
        ? padTop + (availH - scaledH) / 2 - bounds.y * zoom
        : clamp(
            padTop + availH / 2 - (bounds.y + bounds.height / 2) * zoom,
            minAllowedY,
            maxAllowedY
          );
  }

  return {
    x: Math.round(x),
    y: Math.round(y),
    zoom: Number(zoom.toFixed(3)),
    isOverflowing: true,
    overviewZoom: Number(overviewZoom.toFixed(3)),
  };
}

export function shouldAutoFocusActiveNode(params: {
  activeNodeId: string | null;
  lastFocusedNodeId: string | null;
  isOverviewMode: boolean;
  hasPendingSmartViewport: boolean;
  nowMs: number;
  smartViewportBusyUntilMs: number;
}): boolean {
  if (!params.activeNodeId) return false;
  if (params.lastFocusedNodeId === params.activeNodeId) return false;
  if (params.isOverviewMode) return false;
  if (params.hasPendingSmartViewport) return false;
  if (params.nowMs < params.smartViewportBusyUntilMs) return false;
  return true;
}

export function readLayoutDirectionPreference(
  workflowId: string,
  storage?: Pick<Storage, 'getItem'> | null
): LayoutDirection | null {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
    if (!store) return null;
    const raw = store.getItem(LAYOUT_PREF_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const val = parsed?.[workflowId];
    return val === 'horizontal' || val === 'vertical' ? val : null;
  } catch {
    return null;
  }
}

export function writeLayoutDirectionPreference(
  workflowId: string,
  direction: LayoutDirection,
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
): void {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
    if (!store) return;
    let map: Record<string, LayoutDirection> = {};
    const raw = store.getItem(LAYOUT_PREF_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        map = parsed as Record<string, LayoutDirection>;
      }
    }
    map[workflowId] = direction;
    store.setItem(LAYOUT_PREF_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}
