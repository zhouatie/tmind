import { buildUploadPreviewUrl, extractUploadFilename } from './image-attachments';

export interface OutputImageItem {
  url: string;
  label?: string;
}

export type OutputTextToken =
  | { type: 'text'; value: string }
  | { type: 'url'; value: string };

const MAX_OUTPUT_IMAGES = 12;

const MARKDOWN_IMAGE_RE = /!\[([^\]]*)\]\(([^)\r\n]+)\)/g;
const HTTP_URL_RE = /https?:\/\/[^\s"'<>`]+/gi;
const IMAGE_URL_PATH_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp|avif)(?:[?#][^\s"'<>`]*)?$/i;

function trimTrailingUrlPunctuation(raw: string): string {
  let url = raw;
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (last === ')' || last === ']' || last === '}') {
      const open = last === ')' ? '(' : last === ']' ? '[' : '{';
      let opens = 0;
      let closes = 0;
      for (const ch of url) {
        if (ch === open) opens += 1;
        else if (ch === last) closes += 1;
      }
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
      break;
    }
    if (/[.,;:!?'"`]/.test(last)) {
      url = url.slice(0, -1);
      continue;
    }
    break;
  }
  return url;
}

function normalizeImageUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    return trimTrailingUrlPunctuation(trimmed);
  }
  if (trimmed.startsWith('/api/uploads/')) {
    return trimmed;
  }
  const uploadFilename = extractUploadFilename(trimmed);
  if (uploadFilename) {
    return buildUploadPreviewUrl(uploadFilename);
  }
  return null;
}

export function extractOutputImages(output: string): OutputImageItem[] {
  if (!output) return [];

  const byUrl = new Map<string, OutputImageItem>();

  // Pass 1: Markdown images ![label](url) — preferred because they carry explicit labels
  MARKDOWN_IMAGE_RE.lastIndex = 0;
  let mdMatch: RegExpExecArray | null;
  while ((mdMatch = MARKDOWN_IMAGE_RE.exec(output)) !== null) {
    const label = mdMatch[1].trim();
    const url = normalizeImageUrl(mdMatch[2]);
    if (!url) continue;
    const existing = byUrl.get(url);
    if (!existing) {
      if (byUrl.size >= MAX_OUTPUT_IMAGES) continue;
      byUrl.set(url, label ? { url, label } : { url });
    } else if (!existing.label && label) {
      existing.label = label;
    }
  }

  // Pass 2: Plain HTTP(S) image URLs in text or JSON output
  HTTP_URL_RE.lastIndex = 0;
  let urlMatch: RegExpExecArray | null;
  while ((urlMatch = HTTP_URL_RE.exec(output)) !== null) {
    const url = trimTrailingUrlPunctuation(urlMatch[0]);
    if (!url || !IMAGE_URL_PATH_RE.test(url)) continue;
    if (byUrl.has(url)) continue;
    if (byUrl.size >= MAX_OUTPUT_IMAGES) break;
    byUrl.set(url, { url });
  }

  return Array.from(byUrl.values());
}

export function tokenizeOutputUrls(text: string): OutputTextToken[] {
  if (!text) return [];

  const tokens: OutputTextToken[] = [];
  HTTP_URL_RE.lastIndex = 0;
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = HTTP_URL_RE.exec(text)) !== null) {
    const start = match.index;
    const raw = match[0];
    const cleanUrl = trimTrailingUrlPunctuation(raw);
    if (!cleanUrl || !/^https?:\/\/[^/\s]+/i.test(cleanUrl)) {
      continue;
    }

    if (start > cursor) {
      tokens.push({ type: 'text', value: text.slice(cursor, start) });
    }
    tokens.push({ type: 'url', value: cleanUrl });
    cursor = start + cleanUrl.length;
  }

  if (cursor < text.length) {
    tokens.push({ type: 'text', value: text.slice(cursor) });
  }

  return tokens;
}
