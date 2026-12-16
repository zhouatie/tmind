import React from 'react';
import { BaseEdge, Position, type EdgeProps } from '@xyflow/react';

export function buildManualTreeEdgePath(params: {
  sourceX: number;
  sourceY: number;
  targetX: number;
  targetY: number;
  sourcePosition: Position;
  targetPosition: Position;
}): string {
  const { sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition } = params;

  // Nested outliner child: exits Bottom (near left edge of parent) and enters Left of indented child
  if (sourcePosition === Position.Bottom && targetPosition === Position.Left) {
    const dx = targetX - sourceX;
    const dy = targetY - sourceY;
    const signX = dx >= 0 ? 1 : -1;
    const signY = dy >= 0 ? 1 : -1;
    const r = Math.max(0, Math.min(6, Math.abs(dx), Math.abs(dy) / 2));
    if (r < 0.5) {
      return `M ${sourceX} ${sourceY} L ${sourceX} ${targetY} L ${targetX} ${targetY}`;
    }
    return [
      `M ${sourceX} ${sourceY}`,
      `L ${sourceX} ${targetY - signY * r}`,
      `Q ${sourceX} ${targetY} ${sourceX + signX * r} ${targetY}`,
      `L ${targetX} ${targetY}`,
    ].join(' ');
  }

  // Direct manual branch from auto parent: exits Right and enters Left of side-rail tree
  const dx = targetX - sourceX;
  const dy = targetY - sourceY;
  if (Math.abs(dy) <= 1.5) {
    return `M ${sourceX} ${sourceY} L ${targetX} ${targetY}`;
  }

  const stemX =
    dx <= 18 ? sourceX + dx / 2 : Math.max(sourceX + 8, targetX - 18);
  const signY = dy >= 0 ? 1 : -1;
  const signFirst = stemX >= sourceX ? 1 : -1;
  const signSecond = targetX >= stemX ? 1 : -1;
  const r = Math.max(
    0,
    Math.min(
      7,
      Math.abs(dy) / 2,
      Math.abs(stemX - sourceX),
      Math.abs(targetX - stemX)
    )
  );

  if (r < 0.5) {
    return `M ${sourceX} ${sourceY} L ${stemX} ${sourceY} L ${stemX} ${targetY} L ${targetX} ${targetY}`;
  }

  return [
    `M ${sourceX} ${sourceY}`,
    `L ${stemX - signFirst * r} ${sourceY}`,
    `Q ${stemX} ${sourceY} ${stemX} ${sourceY + signY * r}`,
    `L ${stemX} ${targetY - signY * r}`,
    `Q ${stemX} ${targetY} ${stemX + signSecond * r} ${targetY}`,
    `L ${targetX} ${targetY}`,
  ].join(' ');
}

export const ManualTreeEdge: React.FC<EdgeProps> = ({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  style,
  markerEnd,
}) => {
  const edgePath = buildManualTreeEdgePath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
  });

  return <BaseEdge id={id} path={edgePath} style={style} markerEnd={markerEnd} />;
};
