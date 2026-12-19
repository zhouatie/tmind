import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let cachedNodeSqlite = undefined;

async function getNodeSqlite() {
  if (cachedNodeSqlite !== undefined) return cachedNodeSqlite;
  try {
    const mod = await import('node:sqlite');
    cachedNodeSqlite = mod?.DatabaseSync ? mod : null;
  } catch {
    cachedNodeSqlite = null;
  }
  return cachedNodeSqlite;
}

export function resolveT3StateDbPath({ env = process.env, homeDir = os.homedir(), t3DbPath = '' } = {}) {
  if (typeof t3DbPath === 'string' && t3DbPath.trim()) {
    return path.resolve(t3DbPath.trim());
  }
  const explicitHome = String(env.T3CODE_HOME || env.T3_HOME || '').trim();
  if (explicitHome) {
    const base = path.resolve(explicitHome);
    const direct = path.join(base, 'statev2.sqlite');
    if (fs.existsSync(direct)) return direct;
    return path.join(base, 'userdata', 'statev2.sqlite');
  }
  return path.join(homeDir, '.t3', 'userdata', 'statev2.sqlite');
}

function toNonNegInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function parseTimestampMs(iso) {
  if (!iso || typeof iso !== 'string') return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function extractTurnUsageEntry(row) {
  let payload = null;
  try {
    payload = typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) : row.payload_json;
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;

  const turnUsage =
    payload.turnTokenUsage && typeof payload.turnTokenUsage === 'object'
      ? payload.turnTokenUsage
      : null;
  const ctxUsage =
    payload.tokenUsage && typeof payload.tokenUsage === 'object' ? payload.tokenUsage : null;
  const primary = turnUsage || ctxUsage;
  if (!primary) return null;

  const inputTokens = toNonNegInt(primary.inputTokens);
  const cachedInputTokens = Math.min(inputTokens, toNonNegInt(primary.cachedInputTokens));
  const cacheCreationTokens = toNonNegInt(primary.cacheCreationTokens);
  const outputTokens = toNonNegInt(primary.outputTokens);
  const totalTokens = inputTokens + outputTokens;
  if (totalTokens === 0 && cacheCreationTokens === 0) return null;

  const uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens);
  const peakContextTokens = toNonNegInt(
    ctxUsage?.usedTokens ?? (ctxUsage ? toNonNegInt(ctxUsage.inputTokens) + toNonNegInt(ctxUsage.outputTokens) : 0)
  );
  const maxContextTokens = toNonNegInt(ctxUsage?.maxTokens);

  return {
    ordinal: Number(row.ordinal ?? payload.ordinal ?? 0) || 0,
    startedAt: String(row.started_at || payload.startedAt || ''),
    completedAt: String(row.completed_at || payload.completedAt || ''),
    model: String(payload.model || ''),
    driver: String(payload.nativeTurnRef?.driver || ''),
    usageSource: turnUsage ? 'turnTokenUsage' : 'tokenUsage',
    inputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    uncachedInputTokens,
    outputTokens,
    totalTokens,
    peakContextTokens,
    maxContextTokens,
  };
}

export function aggregateTokenUsageEntries(entries = []) {
  const valid = Array.isArray(entries) ? entries.filter(Boolean) : [];
  if (valid.length === 0) return null;

  let inputTokens = 0;
  let cachedInputTokens = 0;
  let cacheCreationTokens = 0;
  let uncachedInputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let peakContextTokens = 0;
  let maxContextTokens = 0;
  let turns = 0;
  const modelsSet = new Set();

  for (const e of valid) {
    inputTokens += toNonNegInt(e.inputTokens);
    cachedInputTokens += toNonNegInt(e.cachedInputTokens);
    cacheCreationTokens += toNonNegInt(e.cacheCreationTokens);
    uncachedInputTokens +=
      typeof e.uncachedInputTokens === 'number'
        ? toNonNegInt(e.uncachedInputTokens)
        : Math.max(0, toNonNegInt(e.inputTokens) - toNonNegInt(e.cachedInputTokens));
    outputTokens += toNonNegInt(e.outputTokens);
    totalTokens +=
      typeof e.totalTokens === 'number'
        ? toNonNegInt(e.totalTokens)
        : toNonNegInt(e.inputTokens) + toNonNegInt(e.outputTokens);
    peakContextTokens = Math.max(peakContextTokens, toNonNegInt(e.peakContextTokens));
    maxContextTokens = Math.max(maxContextTokens, toNonNegInt(e.maxContextTokens));
    turns += typeof e.turns === 'number' ? toNonNegInt(e.turns) : 1;
    if (e.model) modelsSet.add(String(e.model));
    if (Array.isArray(e.models)) {
      for (const m of e.models) {
        if (m) modelsSet.add(String(m));
      }
    }
  }

  if (totalTokens === 0 && cacheCreationTokens === 0) return null;

  const models = [...modelsSet];
  const cacheHitRate =
    inputTokens > 0 ? Number(((cachedInputTokens / inputTokens) * 100).toFixed(1)) : 0;

  return {
    turns,
    model: models[0] || '',
    models,
    inputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    uncachedInputTokens,
    outputTokens,
    totalTokens,
    cacheHitRate,
    peakContextTokens,
    maxContextTokens,
  };
}

async function queryTurnsFromSqlite(dbPath, threadIds) {
  const uniqueIds = Array.from(new Set(threadIds.filter((id) => typeof id === 'string' && id.trim())));
  if (uniqueIds.length === 0) return new Map();

  const byThread = new Map();
  const placeholders = uniqueIds.map(() => '?').join(', ');
  const sql = `SELECT thread_id, ordinal, started_at, completed_at, payload_json
    FROM orchestration_v2_projection_provider_turns
    WHERE thread_id IN (${placeholders})
    ORDER BY thread_id ASC, ordinal ASC`;

  const sqliteMod = await getNodeSqlite();
  if (sqliteMod?.DatabaseSync) {
    let db = null;
    try {
      db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
      const stmt = db.prepare(sql);
      const rows = stmt.all(...uniqueIds);
      for (const row of rows) {
        const tid = String(row.thread_id || '');
        if (!tid) continue;
        if (!byThread.has(tid)) byThread.set(tid, []);
        byThread.get(tid).push(row);
      }
      return byThread;
    } catch {
      // fall through to sqlite3 CLI fallback
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  // Fallback to sqlite3 CLI in strict read-only mode
  try {
    const escaped = uniqueIds.map((id) => `'${id.replace(/'/g, "''")}'`).join(', ');
    const cliSql = `SELECT thread_id, ordinal, started_at, completed_at, payload_json
      FROM orchestration_v2_projection_provider_turns
      WHERE thread_id IN (${escaped})
      ORDER BY thread_id ASC, ordinal ASC;`;
    const out = execFileSync('sqlite3', ['-readonly', '-json', dbPath, cliSql], {
      encoding: 'utf-8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!out) return byThread;
    const rows = JSON.parse(out);
    for (const row of Array.isArray(rows) ? rows : []) {
      const tid = String(row.thread_id || '');
      if (!tid) continue;
      if (!byThread.has(tid)) byThread.set(tid, []);
      byThread.get(tid).push(row);
    }
    return byThread;
  } catch {
    return new Map();
  }
}

export async function readT3ThreadsTokenUsage(
  threadIds,
  {
    sinceMs = 0,
    env = process.env,
    homeDir = os.homedir(),
    t3DbPath = '',
    fs: fsImpl = fs,
  } = {}
) {
  const uniqueIds = Array.from(
    new Set((Array.isArray(threadIds) ? threadIds : []).filter((id) => typeof id === 'string' && id.trim()))
  );
  if (uniqueIds.length === 0) return new Map();

  const dbPath = resolveT3StateDbPath({ env, homeDir, t3DbPath });
  if (!dbPath || !fsImpl.existsSync(dbPath)) {
    return new Map();
  }

  const rawByThread = await queryTurnsFromSqlite(dbPath, uniqueIds);
  const cutoffMs = sinceMs > 0 ? sinceMs - 5_000 : 0;
  const result = new Map();

  for (const tid of uniqueIds) {
    const rawRows = rawByThread.get(tid) || [];
    const turnEntries = [];
    for (const row of rawRows) {
      const entry = extractTurnUsageEntry(row);
      if (!entry) continue;
      if (cutoffMs > 0) {
        const endMs = parseTimestampMs(entry.completedAt);
        const startMs = parseTimestampMs(entry.startedAt);
        const refMs = endMs || startMs;
        if (refMs > 0 && refMs < cutoffMs) {
          continue;
        }
      }
      turnEntries.push(entry);
    }
    const agg = aggregateTokenUsageEntries(turnEntries);
    if (agg) {
      result.set(tid, {
        ...agg,
        threadId: tid,
        turnDetails: turnEntries,
      });
    }
  }

  return result;
}

export function matchTurnUsageToCases(caseTimings, usageByThreadId, { defaultThreadId = '' } = {}) {
  if (!Array.isArray(caseTimings) || caseTimings.length === 0 || !(usageByThreadId instanceof Map)) {
    return;
  }
  const usedTurnsByThread = new Map();

  for (const c of caseTimings) {
    if (!c || c.tokenUsage) continue;
    const tid = c.t3ThreadId || defaultThreadId;
    if (!tid) continue;
    const threadUsage = usageByThreadId.get(tid);
    const turns = Array.isArray(threadUsage?.turnDetails) ? threadUsage.turnDetails : [];
    if (turns.length === 0) continue;

    if (!usedTurnsByThread.has(tid)) usedTurnsByThread.set(tid, new Set());
    const usedSet = usedTurnsByThread.get(tid);

    const cStart = parseTimestampMs(c.startedAt);
    const cEnd = parseTimestampMs(c.endedAt);

    let bestTurn = null;
    if (cStart > 0 && cEnd >= cStart) {
      let bestOverlap = -1;
      let bestDist = Infinity;
      for (const t of turns) {
        if (usedSet.has(t.ordinal)) continue;
        const tStart = parseTimestampMs(t.startedAt);
        const tEnd = parseTimestampMs(t.completedAt) || tStart;
        if (tStart > 0 && tEnd >= tStart) {
          const overlap = Math.min(cEnd + 3_000, tEnd) - Math.max(cStart - 3_000, tStart);
          const dist = Math.abs(tStart - cStart);
          if (overlap > 0 && (overlap > bestOverlap || (overlap === bestOverlap && dist < bestDist))) {
            bestOverlap = overlap;
            bestDist = dist;
            bestTurn = t;
          }
        }
      }
    }

    if (!bestTurn) {
      bestTurn = turns.find((t) => !usedSet.has(t.ordinal)) || null;
    }

    if (bestTurn) {
      usedSet.add(bestTurn.ordinal);
      const agg = aggregateTokenUsageEntries([bestTurn]);
      if (agg) {
        c.tokenUsage = agg;
      }
    }
  }
}

export function formatTokenCount(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '-';
  const rounded = Math.round(n);
  if (rounded < 1000) return String(rounded);
  if (rounded < 1_000_000) {
    const k = rounded / 1000;
    return `${k >= 100 ? k.toFixed(1) : k.toFixed(1)}k`;
  }
  return `${(rounded / 1_000_000).toFixed(2)}M`;
}

export function formatShortModelName(model) {
  const s = String(model || '').trim();
  if (!s) return '-';
  const parts = s.split('/');
  return parts[parts.length - 1] || s;
}
