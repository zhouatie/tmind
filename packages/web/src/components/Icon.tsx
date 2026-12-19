import React from 'react';
import {
  Add,
  ArrowLeft,
  ArrowUpRight,
  Bolt,
  BookmarkAdd,
  Box,
  Broom,
  Chat,
  Check,
  CheckListNotes,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clipboard,
  Code,
  Command,
  Copy,
  Document,
  Download,
  Edit2,
  Folder,
  ForwardStep,
  Fullscreen,
  Hand,
  Hierarchy,
  History,
  Image as ImageIcon,
  Layers,
  Layout,
  Minus,
  NoteText,
  Pause,
  PinTack,
  Play,
  Refresh,
  RepeatOne,
  Route,
  RowHorizontal,
  RowVertical,
  Save,
  Scissors,
  Search,
  Send,
  Server,
  Setting2,
  SidebarLeft,
  SidebarLeft2,
  Sparkles,
  Stop,
  Target,
  TerminalSquare,
  Trash,
  Undo,
  Upload,
  Xmark,
  type IconComponent,
} from 'reicon-react';

const ICON_MAP: Record<string, IconComponent> = {
  add: Add,
  'arrow-left': ArrowLeft,
  bolt: Bolt,
  'bookmark-add': BookmarkAdd,
  box: Box,
  chat: Chat,
  cleanup: Broom,
  check: Check,
  checklist: CheckListNotes,
  'chevron-down': ChevronDown,
  'chevron-left': ChevronLeft,
  'chevron-right': ChevronRight,
  'chevron-up': ChevronUp,
  code: Code,
  command: Command,
  continue: ForwardStep,
  copy: Copy,
  cut: Scissors,
  document: Document,
  download: Download,
  edit: Edit2,
  external: ArrowUpRight,
  'fit-overview': Fullscreen,
  'focus-target': Target,
  folder: Folder,
  hand: Hand,
  hierarchy: Hierarchy,
  history: History,
  image: ImageIcon,
  layers: Layers,
  layout: Layout,
  'layout-horizontal': RowHorizontal,
  'layout-vertical': RowVertical,
  minus: Minus,
  note: NoteText,
  paste: Clipboard,
  pause: Pause,
  pin: PinTack,
  play: Play,
  refresh: Refresh,
  'repeat-once': RepeatOne,
  route: Route,
  save: Save,
  search: Search,
  send: Send,
  server: Server,
  settings: Setting2,
  'sidebar-collapse': SidebarLeft2,
  'sidebar-left': SidebarLeft,
  sparkles: Sparkles,
  stop: Stop,
  terminal: TerminalSquare,
  trash: Trash,
  undo: Undo,
  upload: Upload,
  close: Xmark,
};

export interface IconProps {
  name?: string;
  color?: string;
}

export const Icon: React.FC<IconProps> = ({ name = 'command', color }) => {
  const key = name.toLowerCase();
  if (key === 'sidebar-expand') {
    return (
      <span className="reicon-box" aria-hidden="true">
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width={16}
          height={16}
          viewBox="0 0 24 24"
          fill="none"
          stroke={color || 'currentColor'}
          strokeWidth={1.5}
          strokeLinecap="round"
          strokeLinejoin="round"
          className="reicon"
        >
          <path d="M21.97 15V9C21.97 4 19.97 2 14.97 2H8.97C3.97 2 1.97 4 1.97 9V15C1.97 20 3.97 22 8.97 22H14.97C19.97 22 21.97 20 21.97 15Z" />
          <path d="M7.97 2V22" />
          <path d="M12.41 9.44L14.97 12L12.41 14.56" />
        </svg>
      </span>
    );
  }
  const Component = ICON_MAP[key] || Command;
  return (
    <span className="reicon-box" aria-hidden="true">
      <Component size={16} weight="Outline" strokeWidth={1.5} color={color} />
    </span>
  );
};
