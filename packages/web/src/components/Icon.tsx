import React from 'react';
import {
  Add,
  ArrowUpRight,
  Box,
  Check,
  ChevronDown,
  ChevronRight,
  Clipboard,
  Code,
  Command,
  Copy,
  Document,
  Download,
  Edit2,
  Folder,
  ForwardStep,
  Hierarchy,
  History,
  Image as ImageIcon,
  Layers,
  Layout,
  Pause,
  PinTack,
  Play,
  Refresh,
  Save,
  Scissors,
  Search,
  Send,
  Server,
  Setting2,
  SidebarLeft,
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
  copy: Copy,
  cut: Scissors,
  document: Document,
  download: Download,
  edit: Edit2,
  external: ArrowUpRight,
  folder: Folder,
  hierarchy: Hierarchy,
  history: History,
  image: ImageIcon,
  layers: Layers,
  layout: Layout,
  paste: Clipboard,
  pause: Pause,
  pin: PinTack,
  play: Play,
  refresh: Refresh,
  save: Save,
  search: Search,
  send: Send,
  server: Server,
  settings: Setting2,
  'sidebar-left': SidebarLeft,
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
