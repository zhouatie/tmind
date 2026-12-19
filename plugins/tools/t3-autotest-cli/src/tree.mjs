import fs from 'node:fs';
import path from 'node:path';

export const VALID_TREE_STATUSES = new Set([
  'pending',
  'running',
  'passed',
  'failed',
  'blocked',
  'skipped',
]);

export function readTreeFile(filePath, fsImpl = fs) {
  if (!filePath || !fsImpl.existsSync(filePath)) return null;
  try {
    const raw = fsImpl.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.root) return null;
    return parsed;
  } catch {
    return null;
  }
}

const TREE_LOCK_TIMEOUT_MS = 10_000;
const TREE_STALE_LOCK_MS = 30_000;

function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  const ia = new Int32Array(sab);
  Atomics.wait(ia, 0, 0, Math.max(1, ms));
}

export function withTreeLock(filePath, fn, fsImpl = fs) {
  if (!filePath || fsImpl !== fs) {
    return fn();
  }
  const lockDir = `${filePath}.lock`;
  fsImpl.mkdirSync(path.dirname(filePath), { recursive: true });
  const deadline = Date.now() + TREE_LOCK_TIMEOUT_MS;
  let acquired = false;

  while (!acquired) {
    try {
      fsImpl.mkdirSync(lockDir);
      acquired = true;
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        throw err;
      }
      try {
        const stat = fsImpl.statSync(lockDir);
        if (Date.now() - stat.mtimeMs > TREE_STALE_LOCK_MS) {
          fsImpl.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`等待导图文件锁超时: ${lockDir}`);
      }
      sleepSync(12 + Math.floor(Math.random() * 24));
    }
  }

  try {
    return fn();
  } finally {
    try {
      fsImpl.rmSync(lockDir, { recursive: true, force: true });
    } catch {
      // ignore unlock cleanup failure
    }
  }
}

export function writeTreeFileAtomic(filePath, doc, fsImpl = fs) {
  fsImpl.mkdirSync(path.dirname(filePath), { recursive: true });
  doc.updatedAt = new Date().toISOString();
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fsImpl.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, 'utf-8');
  fsImpl.renameSync(tmp, filePath);
  return doc;
}

function syncNodeRollup(node, ancestorEnabled = true) {
  const effectiveEnabled = ancestorEnabled && node.enabled !== false;
  const children = Array.isArray(node.children) ? node.children : [];
  if (children.length === 0) {
    if (!effectiveEnabled) {
      node.status = 'skipped';
    } else if (!node.status || !VALID_TREE_STATUSES.has(node.status)) {
      node.status = 'pending';
    }
    return node.status;
  }

  const childStatuses = children.map((c) => syncNodeRollup(c, effectiveEnabled));
  const enabledChildren = children.filter((c) => c.enabled !== false);
  if (!effectiveEnabled || enabledChildren.length === 0) {
    node.status = 'skipped';
    return node.status;
  }
  const allCompleted = enabledChildren.every(
    (c) => c.status === 'passed' || c.status === 'skipped'
  );
  const hasPassed = enabledChildren.some((c) => c.status === 'passed');
  const hasPending = enabledChildren.some((c) => c.status === 'pending');

  if (childStatuses.includes('running')) {
    node.status = 'running';
  } else if (childStatuses.includes('blocked')) {
    node.status = 'blocked';
  } else if (childStatuses.includes('failed')) {
    node.status = 'failed';
  } else if (allCompleted && hasPassed) {
    node.status = 'passed';
  } else if (node.status === 'running' && node.runner && hasPending) {
    node.status = 'running';
  } else {
    node.status = 'pending';
  }
  return node.status;
}

function findNodeById(node, targetId) {
  if (!node || typeof node !== 'object') return null;
  if (node.id === targetId) return node;
  if (Array.isArray(node.children)) {
    for (const c of node.children) {
      const hit = findNodeById(c, targetId);
      if (hit) return hit;
    }
  }
  return null;
}

function collectEnabledLeaves(node, ancestorEnabled = true, out = []) {
  if (!node || typeof node !== 'object') return out;
  const effectiveEnabled = ancestorEnabled && node.enabled !== false;
  if (!effectiveEnabled) return out;
  const children = Array.isArray(node.children) ? node.children : [];
  if (children.length === 0) {
    out.push(node);
    return out;
  }
  for (const child of children) {
    collectEnabledLeaves(child, effectiveEnabled, out);
  }
  return out;
}

function applyStatusToNode(
  target,
  { status, error, screenshotPath, reportPath, note, durationMs, runner, runnerUrl } = {},
  nowIso = new Date().toISOString()
) {
  target.status = status;
  if (status === 'running') {
    target.startedAt = nowIso;
    delete target.finishedAt;
    delete target.error;
  } else if (status === 'passed' || status === 'failed' || status === 'blocked') {
    target.finishedAt = nowIso;
    if (typeof durationMs === 'number' && Number.isFinite(durationMs)) {
      target.durationMs = Math.max(0, Math.round(durationMs));
    } else if (target.startedAt) {
      const elapsed = Date.now() - Date.parse(target.startedAt);
      if (Number.isFinite(elapsed) && elapsed >= 0) {
        target.durationMs = elapsed;
      }
    }
    if (status === 'passed') {
      delete target.error;
    }
  } else if (status === 'pending') {
    delete target.startedAt;
    delete target.finishedAt;
    delete target.durationMs;
    delete target.error;
    delete target.runner;
    delete target.runnerUrl;
  }

  if (typeof error === 'string') {
    if (error.trim()) target.error = error.trim();
    else delete target.error;
  }
  if (typeof screenshotPath === 'string' && screenshotPath.trim()) {
    target.screenshotPath = screenshotPath.trim();
  }
  if (typeof reportPath === 'string' && reportPath.trim()) {
    target.reportPath = reportPath.trim();
  }
  if (typeof note === 'string' && note.trim()) {
    target.note = note.trim();
  }
  if (typeof runner === 'string' && runner.trim()) {
    target.runner = runner.trim();
  }
  if (typeof runnerUrl === 'string' && runnerUrl.trim()) {
    target.runnerUrl = runnerUrl.trim();
  }
}

export function resetTreeStatuses(filePath, fsImpl = fs) {
  return withTreeLock(
    filePath,
    () => {
      const doc = readTreeFile(filePath, fsImpl);
      if (!doc) {
        throw new Error(`找不到有效的树文件: ${filePath}`);
      }
      const walk = (node, ancestorEnabled = true) => {
        const effectiveEnabled = ancestorEnabled && node.enabled !== false;
        delete node.error;
        delete node.durationMs;
        delete node.startedAt;
        delete node.finishedAt;
        delete node.logSnippet;
        delete node.screenshotPath;
        delete node.reportPath;
        delete node.note;
        delete node.runner;
        delete node.runnerUrl;
        node.status = effectiveEnabled ? 'pending' : 'skipped';
        if (Array.isArray(node.children)) {
          for (const child of node.children) {
            walk(child, effectiveEnabled);
          }
        }
      };
      walk(doc.root, true);
      syncNodeRollup(doc.root, true);
      return writeTreeFileAtomic(filePath, doc, fsImpl);
    },
    fsImpl
  );
}

export function prepareIsolatedRunTree(sourceTreeFile, runDir, fsImpl = fs) {
  const doc = readTreeFile(sourceTreeFile, fsImpl);
  if (!doc) return '';
  const targetPath = path.join(runDir, 'progress.tree.json');
  const cloned = JSON.parse(JSON.stringify(doc));
  const walk = (node, ancestorEnabled = true) => {
    const effectiveEnabled = ancestorEnabled && node.enabled !== false;
    delete node.error;
    delete node.durationMs;
    delete node.startedAt;
    delete node.finishedAt;
    delete node.logSnippet;
    delete node.screenshotPath;
    delete node.reportPath;
    delete node.note;
    delete node.runner;
    delete node.runnerUrl;
    node.status = effectiveEnabled ? 'pending' : 'skipped';
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        walk(child, effectiveEnabled);
      }
    }
  };
  walk(cloned.root, true);
  syncNodeRollup(cloned.root, true);
  writeTreeFileAtomic(targetPath, cloned, fsImpl);
  return targetPath;
}

export function markTreeNode(
  filePath,
  nodeId,
  { status, error, screenshotPath, reportPath, note, durationMs, runner, runnerUrl, cascade = true } = {},
  fsImpl = fs
) {
  if (!VALID_TREE_STATUSES.has(status)) {
    throw new Error(
      `无效状态 "${status}"，允许值：${Array.from(VALID_TREE_STATUSES).join(', ')}`
    );
  }
  return withTreeLock(
    filePath,
    () => {
      const doc = readTreeFile(filePath, fsImpl);
      if (!doc) {
        throw new Error(`找不到有效的树文件: ${filePath}`);
      }
      const target = findNodeById(doc.root, nodeId);
      if (!target) {
        throw new Error(`树文件中未找到节点 "${nodeId}"`);
      }
      const nowIso = new Date().toISOString();
      const children = Array.isArray(target.children) ? target.children : [];
      if (children.length > 0 && cascade) {
        const leaves = collectEnabledLeaves(target, true, []);
        for (const leaf of leaves) {
          applyStatusToNode(
            leaf,
            { status, error, screenshotPath, reportPath, note, durationMs, runner, runnerUrl },
            nowIso
          );
        }
        if (note && note.trim()) target.note = note.trim();
        if (screenshotPath && screenshotPath.trim()) target.screenshotPath = screenshotPath.trim();
        if (reportPath && reportPath.trim()) target.reportPath = reportPath.trim();
        if (typeof runner === 'string' && runner.trim()) target.runner = runner.trim();
        if (typeof runnerUrl === 'string' && runnerUrl.trim()) target.runnerUrl = runnerUrl.trim();
      } else {
        applyStatusToNode(
          target,
          { status, error, screenshotPath, reportPath, note, durationMs, runner, runnerUrl },
          nowIso
        );
      }
      syncNodeRollup(doc.root, true);
      return writeTreeFileAtomic(filePath, doc, fsImpl);
    },
    fsImpl
  );
}

export function markTreeCaseStarted(
  filePath,
  caseId,
  { runner = '', runnerUrl = '', note = '', resetLeaves = false } = {},
  fsImpl = fs
) {
  if (!filePath || !caseId) return null;
  return withTreeLock(
    filePath,
    () => {
      const doc = readTreeFile(filePath, fsImpl);
      if (!doc) return null;
      const target = findNodeById(doc.root, caseId);
      if (!target) return null;
      const nowIso = new Date().toISOString();
      const children = Array.isArray(target.children) ? target.children : [];

      if (resetLeaves && children.length > 0) {
        for (const leaf of collectEnabledLeaves(target, true, [])) {
          delete leaf.error;
          delete leaf.durationMs;
          delete leaf.startedAt;
          delete leaf.finishedAt;
          delete leaf.screenshotPath;
          delete leaf.reportPath;
          delete leaf.note;
          delete leaf.runner;
          delete leaf.runnerUrl;
          leaf.status = 'pending';
        }
      }

      target.status = 'running';
      target.startedAt = nowIso;
      delete target.finishedAt;
      delete target.durationMs;
      delete target.error;

      if (typeof runner === 'string' && runner.trim()) {
        target.runner = runner.trim();
      }
      if (typeof runnerUrl === 'string' && runnerUrl.trim()) {
        target.runnerUrl = runnerUrl.trim();
      } else if (resetLeaves) {
        delete target.runnerUrl;
      }
      if (typeof note === 'string' && note.trim()) {
        target.note = note.trim();
      } else if (resetLeaves) {
        delete target.note;
      }

      syncNodeRollup(doc.root, true);
      return writeTreeFileAtomic(filePath, doc, fsImpl);
    },
    fsImpl
  );
}

export function finalizeCaseTreeState(
  filePath,
  caseId,
  { runner = '', runnerUrl = '' } = {},
  fsImpl = fs
) {
  if (!filePath || !caseId) return null;
  return withTreeLock(
    filePath,
    () => {
      const doc = readTreeFile(filePath, fsImpl);
      if (!doc) return null;
      const target = findNodeById(doc.root, caseId);
      if (!target) return null;
      const nowIso = new Date().toISOString();
      const children = Array.isArray(target.children) ? target.children : [];

      if (typeof runner === 'string' && runner.trim()) {
        target.runner = runner.trim();
      }
      if (typeof runnerUrl === 'string' && runnerUrl.trim()) {
        target.runnerUrl = runnerUrl.trim();
      }

      if (children.length > 0) {
        for (const leaf of collectEnabledLeaves(target, true, [])) {
          if (leaf.status === 'running') {
            leaf.status = 'pending';
            delete leaf.startedAt;
          }
        }
        if (target.status === 'running') {
          target.status = 'pending';
        }
      } else if (target.status === 'running') {
        target.status = 'pending';
        delete target.startedAt;
      }

      syncNodeRollup(doc.root, true);

      if (target.status === 'passed' || target.status === 'failed' || target.status === 'blocked') {
        if (!target.finishedAt) {
          target.finishedAt = nowIso;
        }
        if (target.durationMs === undefined && target.startedAt) {
          const elapsed = Date.now() - Date.parse(target.startedAt);
          if (Number.isFinite(elapsed) && elapsed >= 0) {
            target.durationMs = elapsed;
          }
        }
      } else if (target.status === 'pending') {
        delete target.startedAt;
      }

      return writeTreeFileAtomic(filePath, doc, fsImpl);
    },
    fsImpl
  );
}

export function markTreeNodesBatch(
  filePath,
  nodeIds,
  opts = {},
  fsImpl = fs
) {
  const ids = Array.isArray(nodeIds)
    ? nodeIds.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  if (ids.length === 0) {
    throw new Error('请至少提供一个节点 ID');
  }
  if (!VALID_TREE_STATUSES.has(opts.status)) {
    throw new Error(
      `无效状态 "${opts.status}"，允许值：${Array.from(VALID_TREE_STATUSES).join(', ')}`
    );
  }
  return withTreeLock(
    filePath,
    () => {
      const doc = readTreeFile(filePath, fsImpl);
      if (!doc) {
        throw new Error(`找不到有效的树文件: ${filePath}`);
      }
      const nowIso = new Date().toISOString();
      const missing = [];
      for (const nodeId of ids) {
        const target = findNodeById(doc.root, nodeId);
        if (!target) {
          missing.push(nodeId);
          continue;
        }
        const children = Array.isArray(target.children) ? target.children : [];
        if (children.length > 0 && opts.cascade !== false) {
          for (const leaf of collectEnabledLeaves(target, true, [])) {
            applyStatusToNode(leaf, opts, nowIso);
          }
          if (typeof opts.runner === 'string' && opts.runner.trim()) {
            target.runner = opts.runner.trim();
          }
          if (typeof opts.runnerUrl === 'string' && opts.runnerUrl.trim()) {
            target.runnerUrl = opts.runnerUrl.trim();
          }
        } else {
          applyStatusToNode(target, opts, nowIso);
        }
      }
      syncNodeRollup(doc.root, true);
      writeTreeFileAtomic(filePath, doc, fsImpl);
      return { doc, missing };
    },
    fsImpl
  );
}

export function summarizeTree(filePath, fsImpl = fs) {
  const doc = readTreeFile(filePath, fsImpl);
  if (!doc) {
    return {
      found: false,
      total: 0,
      passed: 0,
      failed: 0,
      blocked: 0,
      running: 0,
      pending: 0,
      skipped: 0,
    };
  }
  const stats = {
    found: true,
    title: doc.root?.title || '',
    total: 0,
    passed: 0,
    failed: 0,
    blocked: 0,
    running: 0,
    pending: 0,
    skipped: 0,
  };
  const walk = (node, ancestorEnabled = true) => {
    const effectiveEnabled = ancestorEnabled && node.enabled !== false;
    const children = Array.isArray(node.children) ? node.children : [];
    if (children.length === 0) {
      if (!effectiveEnabled || node.status === 'skipped') {
        stats.skipped += 1;
        return;
      }
      stats.total += 1;
      const st = VALID_TREE_STATUSES.has(node.status) ? node.status : 'pending';
      if (st in stats) stats[st] += 1;
      return;
    }
    for (const child of children) {
      walk(child, effectiveEnabled);
    }
  };
  walk(doc.root, true);
  return stats;
}

export function summarizeCaseScope(filePath, nodeIdOrIds, fsImpl = fs) {
  const doc = readTreeFile(filePath, fsImpl);
  if (!doc?.root) return null;
  const targets = (Array.isArray(nodeIdOrIds) ? nodeIdOrIds : [nodeIdOrIds])
    .map((id) => String(id || '').trim())
    .filter(Boolean);
  if (targets.length === 0) return null;

  const findPath = (node, targetId, chain = []) => {
    if (!node || typeof node !== 'object') return null;
    const nextChain = [...chain, node];
    if (node.id === targetId) return nextChain;
    for (const child of Array.isArray(node.children) ? node.children : []) {
      const hit = findPath(child, targetId, nextChain);
      if (hit) return hit;
    }
    return null;
  };

  let chain = null;
  for (const tid of targets) {
    chain = findPath(doc.root, tid, []);
    if (chain) break;
  }
  if (!chain || chain.length === 0) return null;

  let caseNode = null;
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const kind = String(chain[i].kind || '').toLowerCase();
    if (kind === 'case' || kind === 'scenario') {
      caseNode = chain[i];
      break;
    }
  }
  if (!caseNode) {
    // Fallback: if a leaf was marked under a non-labeled parent, use its parent container
    caseNode = chain.length >= 2 ? chain[chain.length - 2] : chain[chain.length - 1];
  }
  if (!caseNode || caseNode === doc.root) return null;

  const caseStats = {
    caseId: caseNode.id,
    caseTitle: caseNode.title || caseNode.id,
    status: VALID_TREE_STATUSES.has(caseNode.status) ? caseNode.status : 'pending',
    total: 0,
    passed: 0,
    failed: 0,
    blocked: 0,
    running: 0,
    pending: 0,
    skipped: 0,
    remainingIds: [],
  };
  const walkCase = (node, ancestorEnabled = true) => {
    const effectiveEnabled = ancestorEnabled && node.enabled !== false;
    const children = Array.isArray(node.children) ? node.children : [];
    if (children.length === 0) {
      if (!effectiveEnabled || node.status === 'skipped') {
        caseStats.skipped += 1;
        return;
      }
      caseStats.total += 1;
      const st = VALID_TREE_STATUSES.has(node.status) ? node.status : 'pending';
      if (st in caseStats) caseStats[st] += 1;
      if (st === 'pending' || st === 'running') {
        caseStats.remainingIds.push(node.id);
      }
      return;
    }
    for (const child of children) {
      walkCase(child, effectiveEnabled);
    }
  };
  walkCase(caseNode, caseNode.enabled !== false);
  return caseStats;
}

export function summarizeSelectedTree(filePath, fsImpl = fs) {
  const doc = readTreeFile(filePath, fsImpl);
  if (!doc) {
    return {
      found: false,
      title: '',
      enabledLeafCount: 0,
      enabledCaseCount: 0,
      lines: [],
      cases: [],
    };
  }

  const lines = [];
  let enabledLeafCount = 0;

  const formatNodeLines = (node, depth = 0, ancestorEnabled = true) => {
    const effectiveEnabled = ancestorEnabled && node.enabled !== false;
    if (!effectiveEnabled) return;
    const children = Array.isArray(node.children) ? node.children : [];
    const indent = '  '.repeat(depth);
    const kindTag = node.kind ? `[${node.kind}] ` : '';
    const detailPart = node.detail ? ` — ${String(node.detail).trim()}` : '';
    if (depth > 0) {
      lines.push(`${indent}- (${node.id}) ${kindTag}${node.title || node.id}${detailPart}`);
    }
    if (children.length === 0) {
      enabledLeafCount += 1;
      return;
    }
    for (const child of children) {
      formatNodeLines(child, depth + 1, effectiveEnabled);
    }
  };

  formatNodeLines(doc.root, 0, true);
  const cases = extractSelectedCaseGroups(doc);

  return {
    found: true,
    title: doc.root?.title || '',
    enabledLeafCount,
    enabledCaseCount: cases.length,
    lines,
    cases,
  };
}

export function extractSelectedCaseGroups(doc) {
  if (!doc?.root) return [];
  const groups = [];

  const renderSubtree = (node, depth = 0, out = []) => {
    if (node.enabled === false) return out;
    const indent = '  '.repeat(depth);
    const kindTag = node.kind ? `[${node.kind}] ` : '';
    const detailPart = node.detail ? ` — ${String(node.detail).trim()}` : '';
    out.push(`${indent}- (${node.id}) ${kindTag}${node.title || node.id}${detailPart}`);
    for (const child of Array.isArray(node.children) ? node.children : []) {
      renderSubtree(child, depth + 1, out);
    }
    return out;
  };

  const walk = (node, ancestorPath = [], ancestorEnabled = true) => {
    const effectiveEnabled = ancestorEnabled && node.enabled !== false;
    if (!effectiveEnabled) return;
    const children = Array.isArray(node.children) ? node.children : [];
    const kind = String(node.kind || '').toLowerCase();

    const isCaseGroup =
      kind === 'case' ||
      kind === 'scenario' ||
      (children.length > 0 &&
        children.every(
          (c) =>
            !Array.isArray(c.children) ||
            c.children.length === 0 ||
            ['step', 'assert', 'assertion', 'check'].includes(String(c.kind || '').toLowerCase())
        ) &&
        ancestorPath.length >= 1);

    if (isCaseGroup) {
      const leaves = collectEnabledLeaves(node, true, []);
      if (leaves.length > 0) {
        const prefix = ancestorPath.length > 0 ? `${ancestorPath.join(' / ')} / ` : '';
        groups.push({
          id: node.id,
          title: `${prefix}${node.title || node.id}`,
          leafIds: leaves.map((l) => l.id),
          lines: renderSubtree(node, 0, []),
        });
      }
      return;
    }

    if (children.length === 0) {
      if (ancestorPath.length > 0) {
        groups.push({
          id: node.id,
          title: `${ancestorPath.join(' / ')} / ${node.title || node.id}`,
          leafIds: [node.id],
          lines: renderSubtree(node, 0, []),
        });
      }
      return;
    }

    const nextPath =
      node === doc.root ? ancestorPath : [...ancestorPath, node.title || node.id];
    for (const child of children) {
      walk(child, nextPath, effectiveEnabled);
    }
  };

  walk(doc.root, [], true);
  return groups;
}

export function parseCaseResultMarkers(replyText) {
  if (typeof replyText !== 'string' || !replyText.trim()) return [];
  const results = [];
  const regex = /<!--\s*T3_AUTOTEST_CASE_RESULT\s+(\{[\s\S]*?\})\s*-->/g;
  let match;
  while ((match = regex.exec(replyText)) !== null) {
    try {
      const parsed = JSON.parse(match[1]);
      if (parsed && typeof parsed === 'object') {
        results.push(parsed);
      }
    } catch {
      // ignore malformed JSON marker
    }
  }
  return results;
}

export function applyCaseResultFallback(
  filePath,
  replyText,
  activeCase = null,
  fsImpl = fs,
  runnerMeta = {}
) {
  if (!filePath || !fsImpl.existsSync(filePath)) return { updated: 0 };
  const markers = parseCaseResultMarkers(replyText);
  if (markers.length === 0) return { updated: 0 };
  const { runner = '', runnerUrl = '' } = runnerMeta || {};
  return withTreeLock(
    filePath,
    () => {
      const doc = readTreeFile(filePath, fsImpl);
      if (!doc) return { updated: 0 };

      let updated = 0;
      const nowIso = new Date().toISOString();

      for (const marker of markers) {
        const nodesMap =
          marker.nodes && typeof marker.nodes === 'object' && !Array.isArray(marker.nodes)
            ? marker.nodes
            : null;
        if (nodesMap) {
          for (const [nodeId, rawStatus] of Object.entries(nodesMap)) {
            const st =
              typeof rawStatus === 'string'
                ? rawStatus.trim().toLowerCase()
                : typeof rawStatus?.status === 'string'
                  ? rawStatus.status.trim().toLowerCase()
                  : '';
            if (!VALID_TREE_STATUSES.has(st)) continue;
            const target = findNodeById(doc.root, nodeId);
            if (!target) continue;
            if (target.status === 'pending' || target.status === 'running' || !target.status) {
              applyStatusToNode(
                target,
                {
                  status: st,
                  error: typeof rawStatus === 'object' ? rawStatus.error : marker.error,
                  note: typeof rawStatus === 'object' ? rawStatus.note : marker.note,
                  screenshotPath:
                    typeof rawStatus === 'object' ? rawStatus.screenshot : marker.screenshot,
                  runner,
                  runnerUrl,
                },
                nowIso
              );
              updated += 1;
            }
          }
        }

        const fallbackCaseId = marker.caseId || activeCase?.id;
        const caseStatus = typeof marker.status === 'string' ? marker.status.trim().toLowerCase() : '';
        if (fallbackCaseId && VALID_TREE_STATUSES.has(caseStatus)) {
          const caseNode = findNodeById(doc.root, fallbackCaseId);
          if (caseNode) {
            if (typeof runner === 'string' && runner.trim()) {
              caseNode.runner = runner.trim();
            }
            if (typeof runnerUrl === 'string' && runnerUrl.trim()) {
              caseNode.runnerUrl = runnerUrl.trim();
            }
            for (const leaf of collectEnabledLeaves(caseNode, true, [])) {
              if (leaf.status === 'pending' || leaf.status === 'running' || !leaf.status) {
                applyStatusToNode(
                  leaf,
                  {
                    status: caseStatus,
                    error: marker.error,
                    note: marker.note,
                    screenshotPath: marker.screenshot,
                    runner,
                    runnerUrl,
                  },
                  nowIso
                );
                updated += 1;
              }
            }
          }
        }
      }

      if (updated > 0) {
        syncNodeRollup(doc.root, true);
        writeTreeFileAtomic(filePath, doc, fsImpl);
      }
      return { updated };
    },
    fsImpl
  );
}
