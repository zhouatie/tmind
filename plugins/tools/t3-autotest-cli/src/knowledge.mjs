import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  expandHome,
  getConfigPath,
  getPlaybooksDir,
  loadRegisteredPlaybooks,
  normalizePlatform,
} from './config.mjs';

export const VALID_KNOWLEDGE_MODES = new Set(['auto', 'suggest', 'off']);
export const VALID_CATEGORIES = new Set([
  'popup',
  'navigation',
  'locator',
  'timing',
  'env',
  'general',
]);
export const VALID_KNOWLEDGE_PLATFORMS = new Set(['ios', 'android', 'web', 'all']);
export const DEFAULT_MAX_ITEMS = 30;
export const DEFAULT_MAX_INJECT_CHARS = 3500;
export const MAX_FAIL_COUNT_BEFORE_ARCHIVE = 2;

export const CATEGORY_LABELS = {
  popup: '弹窗与权限处理',
  navigation: '页面导航与深链入口',
  locator: '控件定位与交互坑点',
  timing: '等待时机与状态同步',
  env: '环境、账号与调试入口',
  general: '通用操作经验',
};

const CATEGORY_ORDER = ['popup', 'navigation', 'locator', 'timing', 'env', 'general'];

export function normalizeKnowledgeMode(raw, fallback = 'auto') {
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!v) return fallback;
  if (v === 'false' || v === 'none' || v === 'disabled' || v === '0') return 'off';
  if (v === 'true' || v === 'on' || v === '1') return 'auto';
  return VALID_KNOWLEDGE_MODES.has(v) ? v : fallback;
}

export function normalizeCategory(raw) {
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (VALID_CATEGORIES.has(v)) return v;
  if (/popup|modal|dialog|alert|permission|弹窗|权限|浮层|广告/.test(v)) return 'popup';
  if (/nav|route|deeplink|schema|url|entry|导航|深链|路由|入口/.test(v)) return 'navigation';
  if (/locat|selector|element|tap|click|scroll|控件|定位|元素|点击|滚动/.test(v)) return 'locator';
  if (/time|timing|wait|load|anim|sync|等待|耗时|加载|动效|时机/.test(v)) return 'timing';
  if (/env|account|login|debug|metro|proxy|switch|环境|账号|登录|调试|开关/.test(v)) return 'env';
  return 'general';
}

export function normalizeKnowledgePlatform(raw, fallback = 'all') {
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!v || v === 'auto' || v === 'both' || v === 'any' || v === 'common') return fallback;
  if (v === 'all') return 'all';
  const normalized = normalizePlatform(v, '');
  if (normalized && VALID_KNOWLEDGE_PLATFORMS.has(normalized)) return normalized;
  return fallback;
}

export function getKnowledgeBaseDir({
  env = process.env,
  homeDir = os.homedir(),
  configPath = '',
  knowledgeDir = '',
} = {}) {
  if (knowledgeDir && typeof knowledgeDir === 'string' && knowledgeDir.trim()) {
    return expandHome(knowledgeDir.trim(), homeDir);
  }
  const explicit =
    typeof env?.T3_AUTOTEST_KNOWLEDGE_DIR === 'string'
      ? env.T3_AUTOTEST_KNOWLEDGE_DIR.trim()
      : '';
  if (explicit) {
    return expandHome(explicit, homeDir);
  }
  const resolvedConfig = configPath || getConfigPath(env, homeDir);
  return path.join(path.dirname(resolvedConfig), 'knowledge');
}

function sanitizeScopeToken(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

export function resolveKnowledgeScope({ scope = '', playbookId = '', target = '' } = {}) {
  const explicitScope = sanitizeScopeToken(scope);
  if (explicitScope && explicitScope !== 'none' && explicitScope !== 'auto') {
    return explicitScope;
  }
  const pb = sanitizeScopeToken(playbookId);
  if (pb && pb !== 'none' && pb !== 'default') {
    return pb;
  }
  const rawTarget = String(target || '').trim();
  if (rawTarget) {
    if (/^https?:\/\//i.test(rawTarget)) {
      try {
        const u = new URL(rawTarget);
        const hostPart = sanitizeScopeToken(u.host);
        if (hostPart) return `web--${hostPart}`;
      } catch {
        // fall through
      }
    }
    const targetToken = sanitizeScopeToken(rawTarget.replace(/^[a-z0-9+.-]+:\/\//i, ''));
    if (targetToken) {
      return `target--${targetToken}`;
    }
  }
  return 'default';
}

export function getScopeFiles(scope, opts = {}) {
  const safeScope = resolveKnowledgeScope({ scope });
  const baseDir = getKnowledgeBaseDir(opts);
  const dir = path.join(baseDir, safeScope);
  return {
    scope: safeScope,
    dir,
    inboxPath: path.join(dir, 'inbox.jsonl'),
    learnedJsonPath: path.join(dir, 'learned.json'),
    learnedMdPath: path.join(dir, 'learned.md'),
  };
}

export function sanitizeSensitiveText(raw) {
  let text = String(raw || '')
    .replace(/\r\n/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';

  // Mask Authorization Bearer / Basic tokens
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, '$1 <REDACTED>');
  // Mask key=value or key: value secrets
  text = text.replace(
    /\b(password|passwd|pwd|secret|token|access_token|refresh_token|api_key|apikey|cookie|session_id)\b(\s*[:=]\s*)([^\s,;'"`]{4,})/gi,
    '$1$2<REDACTED>'
  );
  // Mask Chinese labels like 密码：xxx / 验证码: 123456
  text = text.replace(
    /(密码|口令|秘钥|密钥|私钥|验证码)(\s*[:：=]\s*)([^\s，,；;。"'`]{4,})/g,
    '$1$2<REDACTED>'
  );
  // Mask JWTs
  text = text.replace(
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    '<REDACTED_JWT>'
  );
  // Mask raw 11-digit China mobile numbers (keep already masked 138****1234 untouched)
  text = text.replace(/(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)/g, '$1****$2');

  return text;
}

export function normalizeLearningInput(raw, defaults = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }

  // Hard gate 1: never store unverified guesses
  if (raw.verified === false || String(raw.verified).toLowerCase() === 'false') {
    return null;
  }

  // Hard gate 2: never store one-off business bugs
  if (raw.isOneOffBug === true || String(raw.isOneOffBug).toLowerCase() === 'true') {
    return null;
  }
  const rawScopeHint = String(raw.scope || raw.kind || '').trim().toLowerCase();
  if (
    rawScopeHint === 'current_bug' ||
    rawScopeHint === 'one_off' ||
    rawScopeHint === 'one-off' ||
    rawScopeHint === 'business_bug' ||
    rawScopeHint === 'bug'
  ) {
    return null;
  }

  const trigger = sanitizeSensitiveText(
    raw.trigger || raw.symptom || raw.scenario || raw.when || raw.problem || ''
  );
  const workaround = sanitizeSensitiveText(
    raw.workaround || raw.solution || raw.fix || raw.action || raw.advice || ''
  );

  if (trigger.length < 4 || workaround.length < 4) {
    return null;
  }

  const category = normalizeCategory(raw.category || defaults.category || 'general');
  const platform = normalizeKnowledgePlatform(
    raw.platform || defaults.platform || 'all',
    'all'
  );
  const source = String(raw.source || defaults.source || 'autotest').trim().toLowerCase() || 'autotest';
  const confidenceRaw = Number(raw.confidence);
  const confidence = Number.isFinite(confidenceRaw)
    ? Math.max(0.2, Math.min(1, Number(confidenceRaw.toFixed(2))))
    : source === 'manual'
      ? 0.95
      : source === 'supervisor' || source === 'follow-up'
        ? 0.85
        : 0.75;

  return {
    category,
    platform,
    trigger: trigger.slice(0, 240),
    workaround: workaround.slice(0, 360),
    verified: true,
    confidence,
    source,
    recordedAt: raw.recordedAt || defaults.recordedAt || new Date().toISOString(),
  };
}

function normalizeIdList(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[,，\s]+/)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const id = String(item || '')
      .trim()
      .toUpperCase()
      .replace(/^\[|\]$/g, '');
    if (!id || !/^K-\d+$/i.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function extractLearningsFromReply(replyText, defaults = {}) {
  const text = String(replyText || '');
  const learnings = [];
  const usedIds = new Set();
  const invalidatedIds = new Set();

  if (!text) {
    return { learnings, usedIds: [], invalidatedIds: [] };
  }

  const tagRegex = /<!--\s*T3_AUTOTEST_LEARNINGS\s+([\s\S]*?)\s*-->/g;
  let match;
  while ((match = tagRegex.exec(text)) !== null) {
    const rawJson = match[1].trim();
    if (!rawJson) continue;
    try {
      const parsed = JSON.parse(rawJson);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const norm = normalizeLearningInput(item, defaults);
          if (norm) learnings.push(norm);
        }
      } else if (parsed && typeof parsed === 'object') {
        const items = Array.isArray(parsed.learnings)
          ? parsed.learnings
          : Array.isArray(parsed.items)
            ? parsed.items
            : [];
        for (const item of items) {
          const norm = normalizeLearningInput(item, defaults);
          if (norm) learnings.push(norm);
        }
        for (const id of normalizeIdList(parsed.usedIds || parsed.used)) {
          usedIds.add(id);
        }
        for (const id of normalizeIdList(parsed.invalidatedIds || parsed.invalidated)) {
          invalidatedIds.add(id);
        }
      }
    } catch {
      // ignore malformed tag
    }
  }

  return {
    learnings,
    usedIds: Array.from(usedIds),
    invalidatedIds: Array.from(invalidatedIds),
  };
}

export function extractLearningsFromReplies(replies, defaults = {}) {
  const allLearnings = [];
  const usedIds = new Set();
  const invalidatedIds = new Set();

  for (const entry of Array.isArray(replies) ? replies : []) {
    const text = typeof entry === 'string' ? entry : entry?.text || entry?.reply || '';
    const entryDefaults =
      typeof entry === 'object' && entry !== null
        ? { ...defaults, ...(entry.platform ? { platform: entry.platform } : {}), ...(entry.source ? { source: entry.source } : {}) }
        : defaults;
    const parsed = extractLearningsFromReply(text, entryDefaults);
    allLearnings.push(...parsed.learnings);
    for (const id of parsed.usedIds) usedIds.add(id);
    for (const id of parsed.invalidatedIds) invalidatedIds.add(id);
  }

  // If the same ID was marked invalidated, don't also count it as used in the same run
  for (const id of invalidatedIds) {
    usedIds.delete(id);
  }

  return {
    learnings: allLearnings,
    usedIds: Array.from(usedIds),
    invalidatedIds: Array.from(invalidatedIds),
  };
}

export function readLearnedStore(scope, opts = {}) {
  const fsImpl = opts.fs || fs;
  const files = getScopeFiles(scope, opts);
  if (!fsImpl.existsSync(files.learnedJsonPath)) {
    return {
      version: 1,
      scope: files.scope,
      updatedAt: '',
      items: [],
      paths: files,
    };
  }
  try {
    const parsed = JSON.parse(fsImpl.readFileSync(files.learnedJsonPath, 'utf-8'));
    const items = Array.isArray(parsed?.items) ? parsed.items : [];
    return {
      version: 1,
      scope: files.scope,
      updatedAt: String(parsed?.updatedAt || ''),
      items,
      paths: files,
    };
  } catch {
    return {
      version: 1,
      scope: files.scope,
      updatedAt: '',
      items: [],
      paths: files,
    };
  }
}

export function renderLearnedMarkdown(store) {
  const items = Array.isArray(store?.items) ? store.items : [];
  const active = items.filter((it) => it.status === 'active');
  const pending = items.filter((it) => it.status === 'pending');

  const lines = [
    `# 自动沉淀测试操作经验（${store.scope || 'default'}）`,
    '',
    `> 更新时间: ${store.updatedAt || new Date().toISOString()} · 生效 ${active.length} 条 · 待审核 ${pending.length} 条`,
    '',
  ];

  if (active.length === 0) {
    lines.push('（当前暂无生效的自动沉淀经验）', '');
    return `${lines.join('\n')}\n`;
  }

  const byCategory = new Map();
  for (const item of active) {
    const cat = normalizeCategory(item.category);
    if (!byCategory.has(cat)) byCategory.set(cat, []);
    byCategory.get(cat).push(item);
  }

  for (const cat of CATEGORY_ORDER) {
    const group = byCategory.get(cat);
    if (!group || group.length === 0) continue;
    lines.push(`## ${CATEGORY_LABELS[cat] || cat}`, '');
    for (const it of group) {
      const platTag = it.platform && it.platform !== 'all' ? `[${it.platform}] ` : '';
      lines.push(
        `- **[${it.id}]** ${platTag}**场景**：${it.trigger} → **解法**：${it.workaround} *(命中 ${it.hits || 1} 次)*`
      );
    }
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

export function writeLearnedStore(scope, store, opts = {}) {
  const fsImpl = opts.fs || fs;
  const files = getScopeFiles(scope, opts);
  const now = new Date().toISOString();
  const payload = {
    version: 1,
    scope: files.scope,
    updatedAt: now,
    items: Array.isArray(store?.items) ? store.items : [],
  };
  fsImpl.mkdirSync(files.dir, { recursive: true });
  fsImpl.writeFileSync(files.learnedJsonPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8');
  fsImpl.writeFileSync(files.learnedMdPath, renderLearnedMarkdown(payload), 'utf-8');
  return { ...payload, paths: files };
}

export function readInboxRecords(scope, opts = {}) {
  const fsImpl = opts.fs || fs;
  const files = getScopeFiles(scope, opts);
  if (!fsImpl.existsSync(files.inboxPath)) {
    return [];
  }
  try {
    const raw = fsImpl.readFileSync(files.inboxPath, 'utf-8');
    const out = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        const norm = normalizeLearningInput(parsed);
        if (norm) out.push(norm);
      } catch {
        // ignore malformed jsonl line
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function appendInboxRecords(scope, records, opts = {}) {
  const fsImpl = opts.fs || fs;
  const files = getScopeFiles(scope, opts);
  const normalized = (Array.isArray(records) ? records : [])
    .map((r) => normalizeLearningInput(r))
    .filter(Boolean);
  if (normalized.length === 0) {
    return { appended: 0, paths: files };
  }
  fsImpl.mkdirSync(files.dir, { recursive: true });
  const chunk = `${normalized.map((r) => JSON.stringify(r)).join('\n')}\n`;
  fsImpl.appendFileSync(files.inboxPath, chunk, 'utf-8');
  return { appended: normalized.length, records: normalized, paths: files };
}

export function clearInboxRecords(scope, opts = {}) {
  const fsImpl = opts.fs || fs;
  const files = getScopeFiles(scope, opts);
  if (fsImpl.existsSync(files.inboxPath)) {
    fsImpl.writeFileSync(files.inboxPath, '', 'utf-8');
  }
}

function snapshotKnowledgeItem(item, extra = {}) {
  return {
    id: item.id,
    status: item.status,
    category: item.category,
    platform: item.platform,
    trigger: item.trigger,
    workaround: item.workaround,
    confidence: item.confidence,
    hits: Number(item.hits || 1),
    failCount: Number(item.failCount || 0),
    ...extra,
  };
}

export function applyKnowledgeFeedback(
  scope,
  { usedIds = [], invalidatedIds = [] } = {},
  opts = {}
) {
  const usedSet = new Set(normalizeIdList(usedIds));
  const invalidSet = new Set(normalizeIdList(invalidatedIds));
  if (usedSet.size === 0 && invalidSet.size === 0) {
    return {
      updated: false,
      usedCount: 0,
      invalidatedCount: 0,
      archivedIds: [],
      usedItems: [],
      invalidatedItems: [],
      archivedItems: [],
    };
  }

  const store = readLearnedStore(scope, opts);
  if (store.items.length === 0) {
    return {
      updated: false,
      usedCount: 0,
      invalidatedCount: 0,
      archivedIds: [],
      usedItems: [],
      invalidatedItems: [],
      archivedItems: [],
    };
  }

  const now = new Date().toISOString();
  let usedCount = 0;
  let invalidatedCount = 0;
  const archivedIds = [];
  const usedItems = [];
  const invalidatedItems = [];
  const archivedItems = [];

  for (const item of store.items) {
    if (invalidSet.has(item.id)) {
      item.failCount = Number(item.failCount || 0) + 1;
      item.confidence = Number(Math.max(0.1, Number(item.confidence || 0.75) - 0.25).toFixed(2));
      item.lastFailedAt = now;
      invalidatedCount += 1;
      let archivedNow = false;
      if (item.failCount >= MAX_FAIL_COUNT_BEFORE_ARCHIVE && item.status !== 'archived') {
        item.status = 'archived';
        archivedIds.push(item.id);
        archivedNow = true;
        archivedItems.push(snapshotKnowledgeItem(item, { reason: 'fail_threshold' }));
      }
      invalidatedItems.push(snapshotKnowledgeItem(item, { archived: archivedNow }));
    } else if (usedSet.has(item.id) && item.status === 'active') {
      item.hits = Number(item.hits || 1) + 1;
      item.confidence = Number(Math.min(1, Number(item.confidence || 0.75) + 0.05).toFixed(2));
      item.lastVerifiedAt = now;
      usedCount += 1;
      usedItems.push(snapshotKnowledgeItem(item));
    }
  }

  if (usedCount > 0 || invalidatedCount > 0) {
    writeLearnedStore(scope, store, opts);
  }
  return {
    updated: usedCount > 0 || invalidatedCount > 0,
    usedCount,
    invalidatedCount,
    archivedIds,
    usedItems,
    invalidatedItems,
    archivedItems,
  };
}

function buildBigrams(str) {
  const clean = String(str || '')
    .toLowerCase()
    .replace(/[\s，。、；：！？,.!?;:'"`()（）\[\]【】\-_/]+/g, '');
  if (clean.length < 2) return new Set(clean ? [clean] : []);
  const set = new Set();
  for (let i = 0; i < clean.length - 1; i++) {
    set.add(clean.slice(i, i + 2));
  }
  return set;
}

export function textSimilarity(a, b) {
  const s1 = buildBigrams(a);
  const s2 = buildBigrams(b);
  if (s1.size === 0 || s2.size === 0) return 0;
  let intersection = 0;
  for (const token of s1) {
    if (s2.has(token)) intersection += 1;
  }
  return (2 * intersection) / (s1.size + s2.size);
}

function nextKnowledgeId(items) {
  let maxNum = 0;
  for (const item of items) {
    const m = String(item.id || '').match(/^K-(\d+)$/i);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  }
  return `K-${String(maxNum + 1).padStart(2, '0')}`;
}

function scoreItem(item) {
  const conf = Number(item.confidence || 0.7);
  const hits = Number(item.hits || 1);
  const fails = Number(item.failCount || 0);
  const promotedBonus = item.promotedAt ? 0.3 : 0;
  return conf * 2 + Math.log2(hits + 1) + promotedBonus - fails * 1.5;
}

function platformsCompatible(a, b) {
  const pa = normalizeKnowledgePlatform(a, 'all');
  const pb = normalizeKnowledgePlatform(b, 'all');
  return pa === pb || pa === 'all' || pb === 'all';
}

export function deterministicDistill(
  existingItems = [],
  inboxRecords = [],
  { mode = 'auto', maxItems = DEFAULT_MAX_ITEMS, now = new Date().toISOString() } = {}
) {
  const items = existingItems.map((it) => ({ ...it }));
  const targetStatus = mode === 'suggest' ? 'pending' : 'active';
  let addedCount = 0;
  let mergedCount = 0;
  const addedMap = new Map();
  const mergedMap = new Map();
  const archivedItems = [];

  for (const raw of inboxRecords) {
    const rec = normalizeLearningInput(raw);
    if (!rec) continue;

    // Find best duplicate match among non-archived items
    let bestMatch = null;
    let bestScore = 0;
    for (const existing of items) {
      if (existing.status === 'archived') continue;
      if (existing.category !== rec.category) continue;
      if (!platformsCompatible(existing.platform, rec.platform)) continue;
      const trigSim = textSimilarity(existing.trigger, rec.trigger);
      const workSim = textSimilarity(existing.workaround, rec.workaround);
      const combined = trigSim * 0.6 + workSim * 0.4;
      if (combined > bestScore) {
        bestScore = combined;
        bestMatch = existing;
      }
    }

    if (bestMatch && bestScore >= 0.58) {
      const prevEntry = mergedMap.get(bestMatch.id);
      const prevTrigger = prevEntry ? prevEntry.prevTrigger : bestMatch.trigger;
      const prevWorkaround = prevEntry ? prevEntry.prevWorkaround : bestMatch.workaround;
      const prevStatus = prevEntry ? prevEntry.prevStatus : bestMatch.status;
      bestMatch.hits = Number(bestMatch.hits || 1) + 1;
      bestMatch.confidence = Number(
        Math.min(1, Math.max(Number(bestMatch.confidence || 0.75), rec.confidence) + 0.08).toFixed(2)
      );
      bestMatch.lastVerifiedAt = rec.recordedAt || now;
      if (bestMatch.platform !== rec.platform && (bestMatch.platform === 'all' || rec.platform === 'all')) {
        bestMatch.platform = 'all';
      }
      // Keep the more detailed workaround if significantly richer
      if (rec.workaround.length > bestMatch.workaround.length + 12) {
        bestMatch.workaround = rec.workaround;
      }
      if (mode === 'auto' && bestMatch.status === 'pending') {
        bestMatch.status = 'active';
      }
      mergedCount += 1;
      if (addedMap.has(bestMatch.id)) {
        addedMap.set(bestMatch.id, snapshotKnowledgeItem(bestMatch));
      } else {
        mergedMap.set(
          bestMatch.id,
          snapshotKnowledgeItem(bestMatch, { prevTrigger, prevWorkaround, prevStatus })
        );
      }
    } else {
      const id = nextKnowledgeId(items);
      const newItem = {
        id,
        status: targetStatus,
        category: rec.category,
        platform: rec.platform,
        trigger: rec.trigger,
        workaround: rec.workaround,
        confidence: rec.confidence,
        hits: 1,
        failCount: 0,
        source: rec.source,
        createdAt: rec.recordedAt || now,
        lastVerifiedAt: rec.recordedAt || now,
      };
      items.push(newItem);
      addedMap.set(id, snapshotKnowledgeItem(newItem));
      addedCount += 1;
    }
  }

  // Enforce maxItems budget on active items by archiving lowest-scoring entries
  const activeItems = items.filter((it) => it.status === 'active');
  let archivedOverflow = 0;
  if (activeItems.length > maxItems) {
    const sorted = [...activeItems].sort((a, b) => scoreItem(b) - scoreItem(a));
    const toArchive = new Set(sorted.slice(maxItems).map((it) => it.id));
    for (const it of items) {
      if (toArchive.has(it.id)) {
        it.status = 'archived';
        archivedOverflow += 1;
        archivedItems.push(snapshotKnowledgeItem(it, { reason: 'budget_overflow' }));
      }
    }
  }

  return {
    items,
    addedCount,
    mergedCount,
    archivedOverflow,
    addedItems: [...addedMap.values()],
    mergedItems: [...mergedMap.values()],
    archivedItems,
    activeTotal: items.filter((it) => it.status === 'active').length,
    pendingTotal: items.filter((it) => it.status === 'pending').length,
  };
}

export function buildDistillPrompt(scope, existingItems, inboxRecords, { maxItems = DEFAULT_MAX_ITEMS } = {}) {
  const existingSummary = existingItems
    .filter((it) => it.status !== 'archived')
    .map((it) => ({
      id: it.id,
      status: it.status,
      category: it.category,
      platform: it.platform,
      trigger: it.trigger,
      workaround: it.workaround,
      hits: it.hits || 1,
      failCount: it.failCount || 0,
    }));

  return `你是 UI 自动化测试知识库精炼器（Distiller），正在维护领域 "${scope}" 的操作经验库。

## 你的任务
审核「新增候选经验」，与「已有经验」去重合并，过滤垃圾数据，输出严格 JSON。

## 严禁入库（必须丢弃）
1. **一次性业务 Bug**（例如某次需求的按钮崩溃、接口报错、文案错误——这是缺陷不是操作规律）。
2. **未经验证的猜测**或与 App 通用操作无关的一次性测试数据。
3. **敏感凭证**（密码、Token、Cookie、具体手机号等）。

## 允许保留与合并
- 高频可复用的 App 操作壁垒：弹窗/权限处理、深链/入口路径、控件定位坑点、动效/加载等待时机、调试/账号/环境切换技巧。
- 与已有经验语义重复时，返回 \`mergeInto: "K-xx"\` 并给出更精炼的 \`trigger\` / \`workaround\`。
- 若已有条目已明显过时或重复，可在 \`archiveIds\` 中列出其 ID。
- 生效条目总数不超过 ${maxItems} 条。

## 已有经验
${JSON.stringify(existingSummary, null, 2)}

## 新增候选经验
${JSON.stringify(inboxRecords, null, 2)}

## 严格输出格式（仅输出一个 JSON 对象，不要输出其他解释）
\`\`\`json
{
  "decisions": [
    {
      "action": "add",
      "category": "popup|navigation|locator|timing|env|general",
      "platform": "ios|android|web|all",
      "trigger": "精炼后的触发场景（<=120字）",
      "workaround": "精炼后的已验证解法（<=180字）",
      "confidence": 0.85
    },
    {
      "action": "merge",
      "mergeInto": "K-01",
      "trigger": "合并优化后的场景",
      "workaround": "合并优化后的解法"
    }
  ],
  "archiveIds": []
}
\`\`\``;
}

function extractJsonObjectSafe(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;
  const tryParse = (s) => {
    try {
      const obj = JSON.parse(s);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
    } catch {
      // ignore
    }
    return null;
  };
  const direct = tryParse(text);
  if (direct) {
    if (typeof direct.reply === 'string' && !direct.decisions) {
      return extractJsonObjectSafe(direct.reply);
    }
    if (typeof direct.text === 'string' && !direct.decisions) {
      return extractJsonObjectSafe(direct.text);
    }
    return direct;
  }
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    const inside = tryParse(fence[1].trim());
    if (inside) return inside;
  }
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) {
    return tryParse(text.slice(first, last + 1));
  }
  return null;
}

export async function distillKnowledge(
  scope,
  {
    mode = 'auto',
    maxItems = DEFAULT_MAX_ITEMS,
    useAi = true,
    aiProfile = 'fast',
    cwd = process.cwd(),
    execCmd = null,
    env = process.env,
    homeDir = os.homedir(),
    configPath = '',
    knowledgeDir = '',
    fs: fsImpl = fs,
  } = {}
) {
  const normalizedMode = normalizeKnowledgeMode(mode, 'auto');
  const storeOpts = { env, homeDir, configPath, knowledgeDir, fs: fsImpl };
  const store = readLearnedStore(scope, storeOpts);

  if (normalizedMode === 'off') {
    return {
      ok: true,
      skipped: true,
      scope: store.scope,
      mode: 'off',
      processedInbox: 0,
      addedCount: 0,
      mergedCount: 0,
      addedItems: [],
      mergedItems: [],
      archivedItems: [],
      activeTotal: store.items.filter((i) => i.status === 'active').length,
      pendingTotal: store.items.filter((i) => i.status === 'pending').length,
    };
  }

  const inboxRecords = readInboxRecords(scope, storeOpts);
  if (inboxRecords.length === 0) {
    return {
      ok: true,
      skipped: true,
      scope: store.scope,
      mode: normalizedMode,
      processedInbox: 0,
      addedCount: 0,
      mergedCount: 0,
      addedItems: [],
      mergedItems: [],
      archivedItems: [],
      activeTotal: store.items.filter((i) => i.status === 'active').length,
      pendingTotal: store.items.filter((i) => i.status === 'pending').length,
    };
  }

  let usedAiDistill = false;
  let distillThreadId = '';
  let distilled = null;

  if (useAi && typeof execCmd === 'function') {
    try {
      const prompt = buildDistillPrompt(store.scope, store.items, inboxRecords, { maxItems });
      const childEnv = { ...env };
      delete childEnv.CLAUDECODE;
      const res = await execCmd(
        'agent-cli',
        [
          'run',
          '--caller',
          't3-autotest-distill',
          '--mode',
          'text',
          '--profile',
          aiProfile || 'fast',
          '--json',
          '--prompt',
          '-',
        ],
        {
          cwd,
          env: childEnv,
          stdinText: prompt,
          timeoutMs: 60_000,
          forwardStderr: false,
        }
      );

      if (res.code === 0) {
        try {
          const outer = JSON.parse(String(res.stdout || '').trim());
          if (outer && typeof outer === 'object') {
            distillThreadId = String(outer.threadId || outer.t3ThreadId || '').trim();
          }
        } catch {
          // ignore
        }
        const parsed = extractJsonObjectSafe(res.stdout);
        if (parsed && Array.isArray(parsed.decisions)) {
          const now = new Date().toISOString();
          const items = store.items.map((it) => ({ ...it }));
          const targetStatus = normalizedMode === 'suggest' ? 'pending' : 'active';
          let addedCount = 0;
          let mergedCount = 0;
          const addedMap = new Map();
          const mergedMap = new Map();
          const archivedMap = new Map();

          for (const dec of parsed.decisions) {
            if (!dec || typeof dec !== 'object') continue;
            const action = String(dec.action || '').trim().toLowerCase();
            if (action === 'merge') {
              const mergeId = String(dec.mergeInto || '').trim().toUpperCase();
              const hit = items.find((it) => it.id === mergeId && it.status !== 'archived');
              if (hit) {
                const prevEntry = mergedMap.get(hit.id);
                const prevTrigger = prevEntry ? prevEntry.prevTrigger : hit.trigger;
                const prevWorkaround = prevEntry ? prevEntry.prevWorkaround : hit.workaround;
                const prevStatus = prevEntry ? prevEntry.prevStatus : hit.status;
                const trigger = sanitizeSensitiveText(dec.trigger || hit.trigger);
                const workaround = sanitizeSensitiveText(dec.workaround || hit.workaround);
                if (trigger.length >= 4) hit.trigger = trigger.slice(0, 240);
                if (workaround.length >= 4) hit.workaround = workaround.slice(0, 360);
                hit.hits = Number(hit.hits || 1) + 1;
                hit.confidence = Number(Math.min(1, Number(hit.confidence || 0.75) + 0.08).toFixed(2));
                hit.lastVerifiedAt = now;
                if (normalizedMode === 'auto' && hit.status === 'pending') {
                  hit.status = 'active';
                }
                mergedCount += 1;
                if (addedMap.has(hit.id)) {
                  addedMap.set(hit.id, snapshotKnowledgeItem(hit));
                } else {
                  mergedMap.set(
                    hit.id,
                    snapshotKnowledgeItem(hit, { prevTrigger, prevWorkaround, prevStatus })
                  );
                }
              }
            } else if (action === 'add') {
              const norm = normalizeLearningInput({ ...dec, verified: true });
              if (!norm) continue;
              const newItem = {
                id: nextKnowledgeId(items),
                status: targetStatus,
                category: norm.category,
                platform: norm.platform,
                trigger: norm.trigger,
                workaround: norm.workaround,
                confidence: norm.confidence,
                hits: 1,
                failCount: 0,
                source: inboxRecords[0]?.source || 'autotest',
                createdAt: now,
                lastVerifiedAt: now,
              };
              items.push(newItem);
              addedMap.set(newItem.id, snapshotKnowledgeItem(newItem));
              addedCount += 1;
            }
          }

          const archiveSet = new Set(normalizeIdList(parsed.archiveIds));
          for (const it of items) {
            if (archiveSet.has(it.id) && it.status !== 'archived') {
              it.status = 'archived';
              archivedMap.set(it.id, snapshotKnowledgeItem(it, { reason: 'ai_archive' }));
            }
          }

          // Enforce budget cap
          const activeItems = items.filter((it) => it.status === 'active');
          if (activeItems.length > maxItems) {
            const sorted = [...activeItems].sort((a, b) => scoreItem(b) - scoreItem(a));
            const overflow = new Set(sorted.slice(maxItems).map((it) => it.id));
            for (const it of items) {
              if (overflow.has(it.id)) {
                it.status = 'archived';
                if (!archivedMap.has(it.id)) {
                  archivedMap.set(it.id, snapshotKnowledgeItem(it, { reason: 'budget_overflow' }));
                }
              }
            }
          }

          usedAiDistill = true;
          distilled = {
            items,
            addedCount,
            mergedCount,
            addedItems: [...addedMap.values()],
            mergedItems: [...mergedMap.values()],
            archivedItems: [...archivedMap.values()],
            activeTotal: items.filter((i) => i.status === 'active').length,
            pendingTotal: items.filter((i) => i.status === 'pending').length,
          };
        }
      }
    } catch {
      // fallback to deterministic distill
    }
  }

  if (!distilled) {
    distilled = deterministicDistill(store.items, inboxRecords, {
      mode: normalizedMode,
      maxItems,
    });
  }

  const saved = writeLearnedStore(scope, { ...store, items: distilled.items }, storeOpts);
  clearInboxRecords(scope, storeOpts);

  return {
    ok: true,
    skipped: false,
    usedAiDistill,
    ...(distillThreadId ? { distillThreadId } : {}),
    scope: saved.scope,
    mode: normalizedMode,
    processedInbox: inboxRecords.length,
    addedCount: distilled.addedCount,
    mergedCount: distilled.mergedCount,
    addedItems: distilled.addedItems || [],
    mergedItems: distilled.mergedItems || [],
    archivedItems: distilled.archivedItems || [],
    activeTotal: distilled.activeTotal,
    pendingTotal: distilled.pendingTotal,
    learnedMdPath: saved.paths.learnedMdPath,
  };
}

export function formatKnowledgeForPrompt(
  scope,
  {
    platform = 'auto',
    maxChars = DEFAULT_MAX_INJECT_CHARS,
    ...storeOpts
  } = {}
) {
  const store = readLearnedStore(scope, storeOpts);
  const reqPlatform = normalizePlatform(platform, 'auto');
  const active = store.items
    .filter((it) => it.status === 'active')
    .filter((it) => {
      if (!reqPlatform || reqPlatform === 'auto') return true;
      const p = normalizeKnowledgePlatform(it.platform, 'all');
      return p === 'all' || p === reqPlatform;
    })
    .sort((a, b) => scoreItem(b) - scoreItem(a));

  if (active.length === 0) {
    return { text: '', count: 0, totalActive: 0, scope: store.scope };
  }

  const selected = [];
  let currentChars = 0;
  for (const item of active) {
    const platTag = item.platform && item.platform !== 'all' ? `[${item.platform}] ` : '';
    const line = `- **[${item.id}]** ${platTag}${item.trigger} → ${item.workaround}`;
    if (currentChars + line.length + 2 > maxChars && selected.length > 0) {
      break;
    }
    selected.push({ item, line });
    currentChars += line.length + 2;
  }

  const byCategory = new Map();
  for (const entry of selected) {
    const cat = normalizeCategory(entry.item.category);
    if (!byCategory.has(cat)) byCategory.set(cat, []);
    byCategory.get(cat).push(entry.line);
  }

  const blocks = [];
  for (const cat of CATEGORY_ORDER) {
    const lines = byCategory.get(cat);
    if (!lines || lines.length === 0) continue;
    blocks.push(`#### ${CATEGORY_LABELS[cat] || cat}\n${lines.join('\n')}`);
  }

  return {
    text: blocks.join('\n\n'),
    count: selected.length,
    totalActive: active.length,
    scope: store.scope,
  };
}

export function listKnowledgeScopes(opts = {}) {
  const fsImpl = opts.fs || fs;
  const baseDir = getKnowledgeBaseDir(opts);
  if (!fsImpl.existsSync(baseDir)) return [];
  try {
    return fsImpl
      .readdirSync(baseDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

export function listKnowledge(scope, { status = 'all', ...storeOpts } = {}) {
  const store = readLearnedStore(scope, storeOpts);
  const inbox = readInboxRecords(scope, storeOpts);
  const filterStatus = String(status || 'all').trim().toLowerCase();
  const items =
    filterStatus === 'all'
      ? store.items
      : store.items.filter((it) => it.status === filterStatus);
  return {
    scope: store.scope,
    updatedAt: store.updatedAt,
    inboxCount: inbox.length,
    counts: {
      active: store.items.filter((i) => i.status === 'active').length,
      pending: store.items.filter((i) => i.status === 'pending').length,
      archived: store.items.filter((i) => i.status === 'archived').length,
    },
    items,
    paths: store.paths,
  };
}

export function approveKnowledge(scope, { ids = [], all = false, ...storeOpts } = {}) {
  const store = readLearnedStore(scope, storeOpts);
  const idSet = new Set(normalizeIdList(ids));
  const now = new Date().toISOString();
  const approvedIds = [];

  for (const item of store.items) {
    if (item.status !== 'pending') continue;
    if (all || idSet.has(item.id)) {
      item.status = 'active';
      item.lastVerifiedAt = now;
      approvedIds.push(item.id);
    }
  }

  if (approvedIds.length > 0) {
    writeLearnedStore(scope, store, storeOpts);
  }
  return { ok: true, scope: store.scope, approvedIds, count: approvedIds.length };
}

export function rejectKnowledge(scope, { ids = [], all = false, ...storeOpts } = {}) {
  const store = readLearnedStore(scope, storeOpts);
  const idSet = new Set(normalizeIdList(ids));
  const rejectedIds = [];

  const remaining = [];
  for (const item of store.items) {
    if (item.status === 'pending' && (all || idSet.has(item.id))) {
      rejectedIds.push(item.id);
      continue;
    }
    remaining.push(item);
  }

  if (rejectedIds.length > 0) {
    writeLearnedStore(scope, { ...store, items: remaining }, storeOpts);
  }
  return { ok: true, scope: store.scope, rejectedIds, count: rejectedIds.length };
}

export function pruneKnowledge(
  scope,
  { ids = [], archivedOnly = false, all = false, ...storeOpts } = {}
) {
  const store = readLearnedStore(scope, storeOpts);
  const idSet = new Set(normalizeIdList(ids));
  const removedIds = [];

  const remaining = [];
  for (const item of store.items) {
    const shouldRemove = all
      ? true
      : archivedOnly
        ? item.status === 'archived'
        : idSet.has(item.id);
    if (shouldRemove) {
      removedIds.push(item.id);
    } else {
      remaining.push(item);
    }
  }

  if (removedIds.length > 0 || all) {
    writeLearnedStore(scope, { ...store, items: remaining }, storeOpts);
    if (all) {
      clearInboxRecords(scope, storeOpts);
    }
  }
  return { ok: true, scope: store.scope, removedIds, count: removedIds.length };
}

export function promoteKnowledge(
  scope,
  { ids = [], all = false, playbookId = '', ...storeOpts } = {}
) {
  const fsImpl = storeOpts.fs || fs;
  const store = readLearnedStore(scope, storeOpts);
  const idSet = new Set(normalizeIdList(ids));
  const targetPlaybookId = String(playbookId || store.scope || '').trim().toLowerCase();

  const candidates = store.items.filter(
    (it) => it.status === 'active' && (all || idSet.has(it.id))
  );
  if (candidates.length === 0) {
    return {
      ok: false,
      scope: store.scope,
      error: '未找到可晋升的生效经验（请确认 ID 存在且状态为 active）',
    };
  }

  const snippetLines = candidates.map((it) => {
    const platTag = it.platform && it.platform !== 'all' ? `[${it.platform}] ` : '';
    return `- ${platTag}**${it.trigger}** → ${it.workaround}`;
  });
  const snippet = snippetLines.join('\n');

  const playbooks = loadRegisteredPlaybooks(storeOpts);
  const pb = playbooks[targetPlaybookId];
  if (!pb) {
    return {
      ok: true,
      scope: store.scope,
      playbookUpdated: false,
      message: `未找到已注册的领域提示词包 "${targetPlaybookId}"，已生成可直接粘贴到静态 Playbook 的 Markdown 片段`,
      promotedIds: candidates.map((c) => c.id),
      snippet,
    };
  }

  const playbooksDir = storeOpts.playbooksDir || getPlaybooksDir(storeOpts.env, storeOpts.homeDir, storeOpts.configPath);
  const destPath =
    pb.sourcePath && pb.sourcePath.endsWith('.json')
      ? pb.sourcePath
      : path.join(playbooksDir, `${pb.id}.json`);

  const sectionHeader = '## 沉淀操作经验（Promoted）';
  const existingPrompt = String(pb.prompt || '').trim();
  const nextPrompt = existingPrompt.includes(sectionHeader)
    ? `${existingPrompt}\n${snippet}`
    : `${existingPrompt}${existingPrompt ? '\n\n' : ''}${sectionHeader}\n${snippet}`;

  const toSave = {
    id: pb.id,
    name: pb.name,
    description: pb.description,
    platforms: pb.platforms,
    ...(Object.keys(pb.defaultTargets || {}).length > 0 ? { defaultTargets: pb.defaultTargets } : {}),
    prompt: nextPrompt,
    ...(pb.promptFiles && pb.promptFiles.length > 0 ? { promptFiles: pb.promptFiles } : {}),
  };
  fsImpl.mkdirSync(path.dirname(destPath), { recursive: true });
  fsImpl.writeFileSync(destPath, `${JSON.stringify(toSave, null, 2)}\n`, 'utf-8');

  const now = new Date().toISOString();
  for (const c of candidates) {
    c.promotedAt = now;
  }
  writeLearnedStore(scope, store, storeOpts);

  return {
    ok: true,
    scope: store.scope,
    playbookId: pb.id,
    playbookPath: destPath,
    playbookUpdated: true,
    promotedIds: candidates.map((c) => c.id),
    snippet,
  };
}

const KNOWLEDGE_PLATFORM_OPTIONS = [
  { label: '全平台', value: 'all' },
  { label: 'iOS', value: 'ios' },
  { label: 'Android', value: 'android' },
  { label: 'Web', value: 'web' },
];

const KNOWLEDGE_STATUS_OPTIONS = [
  { label: '生效中', value: 'active', badgeTone: 'success' },
  { label: '待审核', value: 'pending', badgeTone: 'warning' },
  { label: '已归档', value: 'archived', badgeTone: 'neutral' },
  { label: '晋升到静态包', value: 'promote', badgeTone: 'accent' },
  { label: '删除', value: 'delete', badgeTone: 'danger' },
];

export function buildKnowledgeConfigTable({
  defaultScope = 'default',
  defaultPlatform = 'all',
  ...storeOpts
} = {}) {
  const scopes = listKnowledgeScopes(storeOpts);
  const rows = [];
  const tableValues = {};
  let activeCount = 0;
  let pendingCount = 0;
  let totalCount = 0;

  for (const scope of scopes) {
    const store = readLearnedStore(scope, storeOpts);
    for (const item of store.items) {
      totalCount += 1;
      if (item.status === 'active') activeCount += 1;
      else if (item.status === 'pending') pendingCount += 1;

      const rowId = `${scope}::${item.id}`;
      const catLabel = CATEGORY_LABELS[normalizeCategory(item.category)] || item.category;
      const badges = [`命中 ${item.hits || 1} 次`];
      if (item.failCount > 0) badges.push(`失效 ${item.failCount}`);
      if (item.promotedAt) badges.push('已晋升');
      const badgeText = badges.join(' · ');
      rows.push({
        id: rowId,
        code: item.id,
        label: `[${item.id}] ${badgeText}`,
        badge: badgeText,
        group: `${scope} · ${catLabel}`,
        meta: `领域: ${scope} | 分类: ${catLabel} | 来源: ${item.source || 'autotest'} | 最近验证: ${item.lastVerifiedAt || '-'}\n场景: ${item.trigger}\n解法: ${item.workaround}`,
      });
      tableValues[rowId] = {
        platform: normalizeKnowledgePlatform(item.platform, 'all'),
        trigger: item.trigger || '',
        workaround: item.workaround || '',
        status: item.status || 'active',
      };
    }
  }

  const resolvedDefaultScope = resolveKnowledgeScope({ scope: defaultScope });
  const resolvedDefaultPlatform = normalizeKnowledgePlatform(defaultPlatform, 'all');
  rows.push({
    id: '__new__',
    kind: 'create',
    label: '手动补充经验',
    badge: `归属 ${resolvedDefaultScope}`,
    meta: `填写触发场景与已验证解法后点击「保存」，即可直接写入 ${resolvedDefaultScope} 知识库`,
    allowedOptions: {
      status: ['active', 'pending'],
    },
  });
  tableValues.__new__ = {
    platform: resolvedDefaultPlatform,
    trigger: '',
    workaround: '',
    status: 'active',
  };

  const summary =
    totalCount > 0
      ? `生效 ${activeCount}${pendingCount > 0 ? ` · 待审核 ${pendingCount}` : ''} · 共 ${totalCount}`
      : '暂无沉淀';

  return {
    totalCount,
    field: {
      key: 'learnedKnowledge',
      label: '已沉淀实操经验',
      summary,
      type: 'table',
      layout: 'list',
      tab: 'knowledge',
      rowDelete: {
        column: 'status',
        value: 'delete',
        label: '删除经验',
      },
      visibleWhen: {
        field: 'knowledgeMode',
        notEquals: 'off',
      },
      columns: [
        {
          key: 'platform',
          label: '平台',
          type: 'select',
          role: 'meta',
          width: '92px',
          options: KNOWLEDGE_PLATFORM_OPTIONS,
        },
        {
          key: 'trigger',
          label: '触发场景 / 坑点',
          type: 'textarea',
          role: 'primary',
          placeholder: '遇到什么页面/弹窗/现象',
        },
        {
          key: 'workaround',
          label: '已验证解法',
          type: 'textarea',
          role: 'secondary',
          placeholder: '已验证有效的操作步骤或深链',
        },
        {
          key: 'status',
          label: '状态 / 操作',
          type: 'select',
          role: 'meta',
          width: '126px',
          options: KNOWLEDGE_STATUS_OPTIONS,
        },
      ],
      rows,
    },
    values: tableValues,
  };
}

export function applyKnowledgeConfigTableEdits(
  tableValues,
  { defaultScope = 'default', maxItems = DEFAULT_MAX_ITEMS, ...storeOpts } = {}
) {
  if (!tableValues || typeof tableValues !== 'object' || Array.isArray(tableValues)) {
    return { updatedScopes: [], added: 0, deleted: 0, promoted: 0 };
  }

  const editsByScope = new Map();
  for (const [rowId, rowVal] of Object.entries(tableValues)) {
    if (rowId === '__new__' || !rowVal || typeof rowVal !== 'object') continue;
    const sepIdx = rowId.indexOf('::');
    if (sepIdx <= 0) continue;
    const scope = rowId.slice(0, sepIdx);
    const itemId = rowId.slice(sepIdx + 2);
    if (!editsByScope.has(scope)) editsByScope.set(scope, new Map());
    editsByScope.get(scope).set(itemId, rowVal);
  }

  const updatedScopes = new Set();
  let deleted = 0;
  let promoted = 0;
  let added = 0;

  for (const [scope, idMap] of editsByScope.entries()) {
    const store = readLearnedStore(scope, storeOpts);
    const toPromote = [];
    const nextItems = [];
    let dirty = false;

    for (const item of store.items) {
      const edit = idMap.get(item.id);
      if (!edit) {
        nextItems.push(item);
        continue;
      }

      const nextStatus = String(edit.status || item.status || 'active').trim().toLowerCase();
      if (nextStatus === 'delete') {
        deleted += 1;
        dirty = true;
        continue;
      }

      const nextPlatform = normalizeKnowledgePlatform(edit.platform, item.platform || 'all');
      const nextTrigger = sanitizeSensitiveText(edit.trigger ?? item.trigger).slice(0, 240);
      const nextWorkaround = sanitizeSensitiveText(edit.workaround ?? item.workaround).slice(0, 360);
      const effectiveStatus =
        nextStatus === 'promote'
          ? 'active'
          : ['active', 'pending', 'archived'].includes(nextStatus)
            ? nextStatus
            : item.status;

      if (
        nextPlatform !== item.platform ||
        (nextTrigger.length >= 4 && nextTrigger !== item.trigger) ||
        (nextWorkaround.length >= 4 && nextWorkaround !== item.workaround) ||
        effectiveStatus !== item.status
      ) {
        item.platform = nextPlatform;
        if (nextTrigger.length >= 4) item.trigger = nextTrigger;
        if (nextWorkaround.length >= 4) item.workaround = nextWorkaround;
        item.status = effectiveStatus;
        dirty = true;
      }

      if (nextStatus === 'promote') {
        toPromote.push(item.id);
        dirty = true;
      }

      nextItems.push(item);
    }

    if (dirty) {
      writeLearnedStore(scope, { ...store, items: nextItems }, storeOpts);
      updatedScopes.add(scope);
    }

    if (toPromote.length > 0) {
      const promRes = promoteKnowledge(scope, {
        ids: toPromote,
        playbookId: scope,
        ...storeOpts,
      });
      if (promRes.ok) {
        promoted += promRes.promotedIds?.length || 0;
      }
    }
  }

  const newRow = tableValues.__new__;
  if (newRow && typeof newRow === 'object') {
    const rec = normalizeLearningInput({
      trigger: newRow.trigger,
      workaround: newRow.workaround,
      platform: newRow.platform || 'all',
      category: 'general',
      source: 'manual',
      verified: true,
    });
    if (rec) {
      const scope = resolveKnowledgeScope({ scope: defaultScope });
      const store = readLearnedStore(scope, storeOpts);
      const mode = String(newRow.status || 'active').trim().toLowerCase() === 'pending' ? 'suggest' : 'auto';
      const distilled = deterministicDistill(store.items, [rec], { mode, maxItems });
      writeLearnedStore(scope, { ...store, items: distilled.items }, storeOpts);
      updatedScopes.add(scope);
      added += distilled.addedCount + distilled.mergedCount;
    }
  }

  return {
    updatedScopes: Array.from(updatedScopes),
    added,
    deleted,
    promoted,
  };
}
