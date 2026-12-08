import type { InstalledTool } from './types';

export const RECENT_TOOLS_STORAGE_KEY = 'tmind:recent-tools:v1';
const MAX_RECENT_TOOLS = 8;
const MAX_PINNED_RECENT_ON_EMPTY = 3;

export type HighlightRange = [start: number, end: number];

export interface ToolSearchResult {
  tool: InstalledTool;
  score: number;
  nameHighlights: HighlightRange[];
  categoryHighlights: HighlightRange[];
  isRecent: boolean;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // ignore storage access errors
  }
  return null;
}

export function readRecentToolIds(storage: StorageLike | null = getDefaultStorage()): string[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(RECENT_TOOLS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const item of parsed) {
      if (typeof item === 'string' && item.trim() && !seen.has(item)) {
        seen.add(item);
        ids.push(item);
      }
    }
    return ids.slice(0, MAX_RECENT_TOOLS);
  } catch {
    return [];
  }
}

export function recordRecentToolId(
  toolId: string,
  storage: StorageLike | null = getDefaultStorage()
): string[] {
  const id = toolId.trim();
  if (!id) return readRecentToolIds(storage);
  const existing = readRecentToolIds(storage).filter((item) => item !== id);
  const next = [id, ...existing].slice(0, MAX_RECENT_TOOLS);
  if (storage) {
    try {
      storage.setItem(RECENT_TOOLS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore quota / privacy mode errors
    }
  }
  return next;
}

function isWordBoundary(text: string, index: number): boolean {
  if (index <= 0) return true;
  const prev = text[index - 1];
  return /[\s\-_/.:()[\]]/.test(prev);
}

function mergeRanges(ranges: HighlightRange[]): HighlightRange[] {
  if (ranges.length <= 1) return ranges;
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: HighlightRange[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i += 1) {
    const [start, end] = sorted[i];
    const last = merged[merged.length - 1];
    if (start <= last[1]) {
      last[1] = Math.max(last[1], end);
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

interface FieldMatch {
  score: number;
  ranges: HighlightRange[];
}

function matchSubsequence(text: string, token: string): FieldMatch | null {
  if (token.length < 2) return null;
  const lower = text.toLowerCase();
  const indices: number[] = [];
  let cursor = 0;

  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i];
    // Prefer matching on a word boundary when possible
    let found = -1;
    let firstAny = -1;
    for (let j = cursor; j < lower.length; j += 1) {
      if (lower[j] === ch) {
        if (firstAny === -1) firstAny = j;
        if (isWordBoundary(text, j)) {
          found = j;
          break;
        }
      }
    }
    const chosen = found !== -1 ? found : firstAny;
    if (chosen === -1) return null;
    indices.push(chosen);
    cursor = chosen + 1;
  }

  let boundaryHits = 0;
  let consecutiveBonus = 0;
  for (let i = 0; i < indices.length; i += 1) {
    if (isWordBoundary(text, indices[i])) {
      boundaryHits += 1;
    }
    if (i > 0 && indices[i] === indices[i - 1] + 1) {
      consecutiveBonus += 1;
    }
  }

  const span = indices[indices.length - 1] - indices[0] + 1;
  const compactness = token.length / Math.max(span, 1);

  // Reject weak/accidental scattered subsequence matches in long strings
  if (boundaryHits < Math.min(2, token.length) && compactness < 0.45) {
    return null;
  }

  const ranges = mergeRanges(indices.map((idx): HighlightRange => [idx, idx + 1]));
  const score = 38 + boundaryHits * 8 + consecutiveBonus * 4 + Math.round(compactness * 12);
  return { score, ranges };
}

function matchField(text: string, token: string, allowSubsequence: boolean): FieldMatch | null {
  if (!text || !token) return null;
  const lower = text.toLowerCase();
  const idx = lower.indexOf(token);
  if (idx !== -1) {
    if (lower === token) {
      return { score: 120, ranges: [[0, text.length]] };
    }
    if (idx === 0) {
      return { score: 100, ranges: [[0, token.length]] };
    }
    if (isWordBoundary(text, idx)) {
      return { score: 85, ranges: [[idx, idx + token.length]] };
    }
    return { score: 70, ranges: [[idx, idx + token.length]] };
  }
  if (allowSubsequence) {
    return matchSubsequence(text, token);
  }
  return null;
}

export function searchTools(
  tools: InstalledTool[],
  query: string,
  recentToolIds: string[] = []
): ToolSearchResult[] {
  const recentRank = new Map<string, number>();
  recentToolIds.forEach((id, idx) => {
    if (!recentRank.has(id)) {
      recentRank.set(id, idx);
    }
  });

  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) {
    const pinned: ToolSearchResult[] = [];
    const rest: ToolSearchResult[] = [];

    const recentApplicable = tools
      .filter((t) => recentRank.has(t.manifest.id))
      .sort((a, b) => (recentRank.get(a.manifest.id) ?? 999) - (recentRank.get(b.manifest.id) ?? 999))
      .slice(0, MAX_PINNED_RECENT_ON_EMPTY);

    const pinnedIds = new Set(recentApplicable.map((t) => t.manifest.id));

    for (const tool of recentApplicable) {
      pinned.push({
        tool,
        score: 0,
        nameHighlights: [],
        categoryHighlights: [],
        isRecent: true,
      });
    }

    for (const tool of tools) {
      if (pinnedIds.has(tool.manifest.id)) continue;
      rest.push({
        tool,
        score: 0,
        nameHighlights: [],
        categoryHighlights: [],
        isRecent: false,
      });
    }

    return [...pinned, ...rest];
  }

  const tokens = normalizedQuery.split(/\s+/).filter(Boolean);
  const scored: Array<{ result: ToolSearchResult; originalIndex: number; recentIdx: number }> = [];

  tools.forEach((tool, originalIndex) => {
    const { manifest } = tool;
    let totalScore = 0;
    const nameRanges: HighlightRange[] = [];
    const categoryRanges: HighlightRange[] = [];

    for (const token of tokens) {
      const nameMatch = matchField(manifest.name, token, true);
      const idMatch = matchField(manifest.id, token, true);
      const categoryMatch = matchField(manifest.category, token, false);
      const descMatch = manifest.description
        ? matchField(manifest.description, token, false)
        : null;
      const cmdMatch = manifest.command ? matchField(manifest.command, token, false) : null;

      let bestTokenScore = 0;
      if (nameMatch) {
        bestTokenScore = Math.max(bestTokenScore, nameMatch.score * 1.4);
        nameRanges.push(...nameMatch.ranges);
      }
      if (idMatch) {
        bestTokenScore = Math.max(bestTokenScore, idMatch.score * 1.2);
      }
      if (categoryMatch) {
        bestTokenScore = Math.max(bestTokenScore, categoryMatch.score * 0.9);
        categoryRanges.push(...categoryMatch.ranges);
      }
      if (descMatch) {
        bestTokenScore = Math.max(bestTokenScore, descMatch.score * 0.55);
      }
      if (cmdMatch) {
        bestTokenScore = Math.max(bestTokenScore, cmdMatch.score * 0.45);
      }

      if (bestTokenScore === 0) {
        return;
      }

      totalScore += bestTokenScore;
    }

    const rIdx = recentRank.get(manifest.id);
    const recentBoost = rIdx !== undefined ? Math.max(1, MAX_RECENT_TOOLS - rIdx) : 0;

    scored.push({
      result: {
        tool,
        score: totalScore + recentBoost,
        nameHighlights: mergeRanges(nameRanges),
        categoryHighlights: mergeRanges(categoryRanges),
        isRecent: rIdx !== undefined,
      },
      originalIndex,
      recentIdx: rIdx ?? Number.POSITIVE_INFINITY,
    });
  });

  scored.sort((a, b) => {
    if (b.result.score !== a.result.score) {
      return b.result.score - a.result.score;
    }
    if (a.recentIdx !== b.recentIdx) {
      return a.recentIdx - b.recentIdx;
    }
    return a.originalIndex - b.originalIndex;
  });

  return scored.map((entry) => entry.result);
}

export interface TextSegment {
  text: string;
  highlighted: boolean;
}

export function splitHighlightSegments(
  text: string,
  ranges: HighlightRange[]
): TextSegment[] {
  if (!text) return [];
  if (!ranges.length) return [{ text, highlighted: false }];

  const segments: TextSegment[] = [];
  let cursor = 0;
  for (const [rawStart, rawEnd] of ranges) {
    const start = Math.max(0, Math.min(text.length, rawStart));
    const end = Math.max(start, Math.min(text.length, rawEnd));
    if (start > cursor) {
      segments.push({ text: text.slice(cursor, start), highlighted: false });
    }
    if (end > start) {
      segments.push({ text: text.slice(start, end), highlighted: true });
    }
    cursor = Math.max(cursor, end);
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), highlighted: false });
  }
  return segments;
}
