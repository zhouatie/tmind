import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { getSupervisorHomeDir } from './config.mjs';

export const DEFAULT_RUNBOOK_MAX_ITEMS = 30;
export const DEFAULT_RUNBOOK_MAX_CHARS = 2200;

export function getSupervisorRunbookPath(env = process.env) {
  const explicit =
    typeof env.TMIND_SUPERVISOR_RUNBOOK === 'string' ? env.TMIND_SUPERVISOR_RUNBOOK.trim() : '';
  if (explicit) return path.resolve(explicit);
  return path.join(getSupervisorHomeDir(env), 'supervisor-runbook.json');
}

export function sanitizeRunbookText(raw) {
  let text = String(raw || '')
    .replace(/\r\n/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, '$1 <REDACTED>');
  text = text.replace(
    /\b(password|passwd|pwd|secret|token|access_token|refresh_token|api_key|apikey|cookie)\b(\s*[:=]\s*)([^\s,;'"`]{4,})/gi,
    '$1$2<REDACTED>'
  );
  text = text.replace(
    /(密码|口令|秘钥|密钥|私钥|验证码)(\s*[:：=]\s*)([^\s，,；;。"'`]{4,})/g,
    '$1$2<REDACTED>'
  );
  text = text.replace(/(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)/g, '$1****$2');
  return text;
}

function buildBigrams(str) {
  const clean = String(str || '')
    .toLowerCase()
    .replace(/[\s，。、；：！？,.!?;:'"`()（）\[\]【】\-_/]+/g, '');
  if (clean.length < 2) return new Set(clean ? [clean] : []);
  const set = new Set();
  for (let i = 0; i < clean.length - 1; i += 1) {
    set.add(clean.slice(i, i + 2));
  }
  return set;
}

function similarity(a, b) {
  const s1 = buildBigrams(a);
  const s2 = buildBigrams(b);
  if (s1.size === 0 || s2.size === 0) return 0;
  let common = 0;
  for (const t of s1) {
    if (s2.has(t)) common += 1;
  }
  return (2 * common) / (s1.size + s2.size);
}

function nextRunbookId(items) {
  let max = 0;
  for (const it of items) {
    const m = String(it.id || '').match(/^R-(\d+)$/i);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > max) max = n;
    }
  }
  return `R-${String(max + 1).padStart(2, '0')}`;
}

export function loadSupervisorRunbook(runbookPath = getSupervisorRunbookPath(), fsImpl = fs) {
  if (!fsImpl.existsSync(runbookPath)) {
    return { version: 1, updatedAt: '', items: [] };
  }
  try {
    const parsed = JSON.parse(fsImpl.readFileSync(runbookPath, 'utf-8'));
    return {
      version: 1,
      updatedAt: String(parsed?.updatedAt || ''),
      items: Array.isArray(parsed?.items) ? parsed.items : [],
    };
  } catch {
    return { version: 1, updatedAt: '', items: [] };
  }
}

export function saveSupervisorRunbook(
  store,
  runbookPath = getSupervisorRunbookPath(),
  fsImpl = fs
) {
  const payload = {
    version: 1,
    updatedAt: new Date().toISOString(),
    items: Array.isArray(store?.items) ? store.items : [],
  };
  fsImpl.mkdirSync(path.dirname(runbookPath), { recursive: true });
  fsImpl.writeFileSync(runbookPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8');
  return payload;
}

export function recordRunbookEntry(
  raw,
  {
    runbookPath = getSupervisorRunbookPath(),
    maxItems = DEFAULT_RUNBOOK_MAX_ITEMS,
    fsImpl = fs,
  } = {}
) {
  const symptom = sanitizeRunbookText(raw?.symptom || raw?.trigger || raw?.scenario || '');
  const solution = sanitizeRunbookText(raw?.solution || raw?.workaround || raw?.fix || '');
  if (symptom.length < 4 || solution.length < 4) {
    return { ok: false, reason: '经验内容过短，已忽略' };
  }
  const scope = String(raw?.scope || 'global').trim() || 'global';
  const category = String(raw?.category || 'env').trim().toLowerCase() || 'env';
  const now = new Date().toISOString();

  const store = loadSupervisorRunbook(runbookPath, fsImpl);
  let matched = null;
  let best = 0;
  for (const it of store.items) {
    if (it.scope !== scope && it.scope !== 'global' && scope !== 'global') continue;
    const score = similarity(it.symptom, symptom) * 0.6 + similarity(it.solution, solution) * 0.4;
    if (score > best) {
      best = score;
      matched = it;
    }
  }

  let action = 'added';
  let entry;
  if (matched && best >= 0.58) {
    matched.hits = Number(matched.hits || 1) + 1;
    matched.lastVerifiedAt = now;
    if (solution.length > matched.solution.length + 12) {
      matched.solution = solution.slice(0, 320);
    }
    if (scope === 'global') matched.scope = 'global';
    action = 'merged';
    entry = matched;
  } else {
    entry = {
      id: nextRunbookId(store.items),
      scope,
      category,
      symptom: symptom.slice(0, 220),
      solution: solution.slice(0, 320),
      hits: 1,
      createdAt: now,
      lastVerifiedAt: now,
    };
    store.items.push(entry);
    if (store.items.length > maxItems) {
      store.items.sort(
        (a, b) =>
          Number(b.hits || 1) - Number(a.hits || 1) ||
          String(b.lastVerifiedAt || '').localeCompare(String(a.lastVerifiedAt || ''))
      );
      store.items = store.items.slice(0, maxItems);
    }
  }

  saveSupervisorRunbook(store, runbookPath, fsImpl);
  return { ok: true, action, entry, total: store.items.length };
}

export function pruneRunbookEntries(
  { id = '', all = false, runbookPath = getSupervisorRunbookPath(), fsImpl = fs } = {}
) {
  const store = loadSupervisorRunbook(runbookPath, fsImpl);
  const targetId = String(id || '').trim().toUpperCase();
  const removedIds = [];
  const kept = [];
  for (const it of store.items) {
    if (all || (targetId && String(it.id || '').toUpperCase() === targetId)) {
      removedIds.push(it.id);
    } else {
      kept.push(it);
    }
  }
  saveSupervisorRunbook({ ...store, items: kept }, runbookPath, fsImpl);
  return { ok: true, removedIds, remaining: kept.length };
}

export function formatRunbookForPrompt({
  workflowId = '',
  runbookPath = getSupervisorRunbookPath(),
  maxChars = DEFAULT_RUNBOOK_MAX_CHARS,
  fsImpl = fs,
} = {}) {
  const store = loadSupervisorRunbook(runbookPath, fsImpl);
  const relevant = store.items
    .filter((it) => it.scope === 'global' || (workflowId && it.scope === workflowId))
    .sort(
      (a, b) =>
        (b.scope === workflowId ? 1 : 0) - (a.scope === workflowId ? 1 : 0) ||
        Number(b.hits || 1) - Number(a.hits || 1)
    );
  if (relevant.length === 0) return '';

  const lines = [];
  let chars = 0;
  for (const it of relevant) {
    const line = `- [${it.id}] (${it.category || 'env'}) ${it.symptom} → ${it.solution}`;
    if (chars + line.length + 2 > maxChars && lines.length > 0) break;
    lines.push(line);
    chars += line.length + 2;
  }
  return lines.join('\n');
}

function defaultRunCli(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      env: opts.env || process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timer = null;
    if (opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }, opts.timeoutMs);
    }
    child.stdout.on('data', (c) => {
      stdout += c.toString('utf-8');
    });
    child.stderr.on('data', (c) => {
      stderr += c.toString('utf-8');
    });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: err.message });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

/**
 * Persist supervisor learnings:
 * - target === 'plugin' (or has playbook/nodeId pointing to t3-autotest): deliver via plugin CLI
 *   (`t3-autotest-cli knowledge record --source supervisor --distill`) without coupling to internal files.
 * - otherwise (or fallback if plugin CLI unavailable): store in supervisor's own pipeline runbook.
 */
export async function persistSupervisorLearnings(
  learnings,
  {
    snapshot = null,
    runbookPath = getSupervisorRunbookPath(),
    env = process.env,
    fsImpl = fs,
    runCli = defaultRunCli,
  } = {}
) {
  const results = [];
  const workflowId = String(snapshot?.workflow?.id || '').trim();
  const nodes = Array.isArray(snapshot?.nodes) ? snapshot.nodes : [];

  for (const raw of Array.isArray(learnings) ? learnings : []) {
    if (!raw || typeof raw !== 'object') continue;
    const symptom = sanitizeRunbookText(raw.symptom || raw.trigger || '');
    const solution = sanitizeRunbookText(raw.solution || raw.workaround || '');
    if (symptom.length < 4 || solution.length < 4) continue;

    const targetType = String(raw.target || raw.type || '').trim().toLowerCase();
    const targetNode = raw.nodeId ? nodes.find((n) => n.id === raw.nodeId) : null;
    const playbook =
      String(
        raw.playbook ||
          targetNode?.context?.t3AutotestPlaybook ||
          targetNode?.params?.playbook ||
          ''
      ).trim();
    const platform =
      String(raw.platform || targetNode?.context?.platform || targetNode?.params?.platform || 'all')
        .trim()
        .toLowerCase();
    const isAutotestTarget =
      targetType === 'plugin' ||
      targetType === 'autotest' ||
      targetType === 't3-autotest' ||
      targetType === '节点经验' ||
      targetType === '测试经验' ||
      targetNode?.toolId === 't3-autotest' ||
      Boolean(playbook);

    if (isAutotestTarget) {
      const cliArgs = [
        'knowledge',
        'record',
        '--trigger',
        symptom,
        '--workaround',
        solution,
        '--category',
        String(raw.category || 'general'),
        '--platform',
        platform || 'all',
        '--source',
        'supervisor',
        '--distill',
      ];
      if (playbook) {
        cliArgs.push('--playbook', playbook);
      } else if (raw.scope && raw.scope !== 'global') {
        cliArgs.push('--scope', String(raw.scope));
      }
      const cliRes = await runCli('t3-autotest-cli', cliArgs, { env, timeoutMs: 25_000 });
      if (cliRes.code === 0) {
        results.push({
          destination: 't3-autotest',
          ok: true,
          playbook: playbook || raw.scope || 'default',
          symptom,
        });
        continue;
      }
    }

    // Store in supervisor's own pipeline runbook
    const saved = recordRunbookEntry(
      {
        scope: raw.scope || (workflowId ? 'global' : 'global'),
        category: raw.category || 'env',
        symptom,
        solution,
      },
      { runbookPath, fsImpl }
    );
    if (saved.ok) {
      results.push({
        destination: 'supervisor-runbook',
        ok: true,
        action: saved.action,
        id: saved.entry.id,
        symptom,
      });
    }
  }

  return results;
}

const RUNBOOK_ACTION_OPTIONS = [
  { label: '生效中', value: 'keep', badgeTone: 'success' },
  { label: '删除', value: 'delete', badgeTone: 'danger' },
];

export function buildRunbookConfigTable({
  runbookPath = getSupervisorRunbookPath(),
  fsImpl = fs,
} = {}) {
  const store = loadSupervisorRunbook(runbookPath, fsImpl);
  const rows = [];
  const tableValues = {};

  for (const item of store.items) {
    const scopeLabel = item.scope === 'global' ? '全局自愈经验' : `工作流：${item.scope}`;
    const badgeText = `命中 ${item.hits || 1} 次`;
    rows.push({
      id: item.id,
      code: item.id,
      label: `[${item.id}] ${badgeText}`,
      badge: badgeText,
      group: scopeLabel,
      meta: `范围: ${scopeLabel} | 分类: ${item.category || 'env'} | 最近验证: ${item.lastVerifiedAt || '-'}\n现象: ${item.symptom}\n方案: ${item.solution}`,
    });
    tableValues[item.id] = {
      symptom: item.symptom || '',
      solution: item.solution || '',
      action: 'keep',
    };
  }

  rows.push({
    id: '__new__',
    kind: 'create',
    label: '手动补充经验',
    badge: '全局自愈经验',
    meta: '填写卡点现象与自愈方案后点击「保存」，即可写入监工自愈经验库',
    allowedOptions: {
      action: ['keep'],
    },
  });
  tableValues.__new__ = {
    symptom: '',
    solution: '',
    action: 'keep',
  };

  const summary = store.items.length > 0 ? `共 ${store.items.length} 条` : '暂无沉淀';

  return {
    totalCount: store.items.length,
    field: {
      key: 'runbookEntries',
      label: '已沉淀监工自愈经验',
      summary,
      type: 'table',
      layout: 'list',
      tab: 'knowledge',
      rowDelete: {
        column: 'action',
        value: 'delete',
        label: '删除经验',
      },
      visibleWhen: {
        field: 'enableRunbook',
        equals: true,
      },
      columns: [
        {
          key: 'symptom',
          label: '卡点现象 / 触发条件',
          type: 'textarea',
          role: 'primary',
          placeholder: '例如：Metro 8081 端口被残留进程占用',
        },
        {
          key: 'solution',
          label: '自愈方案 / 纠偏经验',
          type: 'textarea',
          role: 'secondary',
          placeholder: '例如：先清理占用进程再重启服务节点',
        },
        {
          key: 'action',
          label: '操作',
          type: 'select',
          role: 'meta',
          width: '108px',
          options: RUNBOOK_ACTION_OPTIONS,
        },
      ],
      rows,
    },
    values: tableValues,
  };
}

export function applyRunbookConfigTableEdits(
  tableValues,
  { runbookPath = getSupervisorRunbookPath(), fsImpl = fs } = {}
) {
  if (!tableValues || typeof tableValues !== 'object' || Array.isArray(tableValues)) {
    return { updated: 0, deleted: 0, added: 0 };
  }

  const store = loadSupervisorRunbook(runbookPath, fsImpl);
  const nextItems = [];
  let updated = 0;
  let deleted = 0;
  let dirty = false;

  for (const item of store.items) {
    const edit = tableValues[item.id];
    if (!edit || typeof edit !== 'object') {
      nextItems.push(item);
      continue;
    }
    if (String(edit.action || 'keep').trim().toLowerCase() === 'delete') {
      deleted += 1;
      dirty = true;
      continue;
    }
    const nextSymptom = sanitizeRunbookText(edit.symptom ?? item.symptom).slice(0, 220);
    const nextSolution = sanitizeRunbookText(edit.solution ?? item.solution).slice(0, 320);
    if (
      (nextSymptom.length >= 4 && nextSymptom !== item.symptom) ||
      (nextSolution.length >= 4 && nextSolution !== item.solution)
    ) {
      if (nextSymptom.length >= 4) item.symptom = nextSymptom;
      if (nextSolution.length >= 4) item.solution = nextSolution;
      updated += 1;
      dirty = true;
    }
    nextItems.push(item);
  }

  if (dirty) {
    saveSupervisorRunbook({ ...store, items: nextItems }, runbookPath, fsImpl);
  }

  let added = 0;
  const newRow = tableValues.__new__;
  if (newRow && typeof newRow === 'object') {
    const rec = recordRunbookEntry(
      {
        scope: 'global',
        category: 'env',
        symptom: newRow.symptom,
        solution: newRow.solution,
      },
      { runbookPath, fsImpl }
    );
    if (rec.ok) added += 1;
  }

  return { updated, deleted, added };
}
