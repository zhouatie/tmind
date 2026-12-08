import React from 'react';
import {
  Add,
  ArrowUpRight,
  Box,
  Check,
  ChevronDown,
  ChevronRight,
  Code,
  Command,
  Document,
  Download,
  Edit2,
  Folder,
  ForwardStep,
  Hierarchy,
  History,
  Layers,
  Layout,
  Pause,
  Play,
  Refresh,
  Save,
  Send,
  Server,
  Setting2,
  Sparkles,
  Stop,
  TerminalSquare,
  Trash,
  Xmark,
  type IconComponent,
} from 'reicon-react';

const ICON_MAP: Record<string, IconComponent> = {
  add: Add,
  box: Box,
  check: Check,
  'chevron-down': ChevronDown,
  'chevron-right': ChevronRight,
  code: Code,
  command: Command,
  continue: ForwardStep,
  document: Document,
  download: Download,
  edit: Edit2,
  external: ArrowUpRight,
  folder: Folder,
  hierarchy: Hierarchy,
  history: History,
  layers: Layers,
  layout: Layout,
  pause: Pause,
  play: Play,
  refresh: Refresh,
  save: Save,
  send: Send,
  server: Server,
  settings: Setting2,
  sparkles: Sparkles,
  stop: Stop,
  terminal: TerminalSquare,
  trash: Trash,
  close: Xmark,
};

export interface IconProps {
  name?: string;
  color?: string;
}

export const Icon: React.FC<IconProps> = ({ name = 'command', color }) => {
  const Component = ICON_MAP[name.toLowerCase()] || Command;
  return (
    <span className="reicon-box" aria-hidden="true">
      <Component size={18} weight="Outline" strokeWidth={1.5} color={color} />
    </span>
  );
};
