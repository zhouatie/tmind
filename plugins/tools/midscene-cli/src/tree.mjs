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
  if (!filePath || !fsImpl.existsSync(filePath)) {
    return null;
  }
  const raw = fsImpl.readFileSync(filePath, 'utf-8');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || !parsed.root) {
    return null;
  }
  return parsed;
}

export function writeTreeFileAtomic(filePath, doc, fsImpl = fs) {
  const dir = path.dirname(filePath);
  fsImpl.mkdirSync(dir, { recursive: true });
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
  if (childStatuses.includes('running')) {
    node.status = 'running';
  } else if (childStatuses.includes('blocked')) {
    node.status = 'blocked';
  } else if (childStatuses.includes('failed')) {
    node.status = 'failed';
  } else if (
    enabledChildren.every((c) => c.status === 'passed' || c.status === 'skipped') &&
    enabledChildren.some((c) => c.status === 'passed')
  ) {
    node.status = 'passed';
  } else {
    node.status = 'pending';
  }
  return node.status;
}

export function resetTreeStatuses(filePath, fsImpl = fs) {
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
}

function collectEnabledMap(node, out = new Map()) {
  if (!node || typeof node !== 'object') return out;
  if (typeof node.id === 'string' && typeof node.enabled === 'boolean') {
    out.set(node.id, node.enabled);
  }
  if (Array.isArray(node.children)) {
    for (const c of node.children) collectEnabledMap(c, out);
  }
  return out;
}

function applyEnabledMap(node, enabledMap) {
  if (!node || typeof node !== 'object') return;
  if (typeof node.id === 'string' && enabledMap.has(node.id)) {
    node.enabled = enabledMap.get(node.id);
  }
  if (Array.isArray(node.children)) {
    for (const c of node.children) applyEnabledMap(c, enabledMap);
  }
}

export function writeTmindContextTreeFile(contextFile, treeViewFile, fsImpl = fs) {
  if (!contextFile || !treeViewFile) return;
  let existing = {};
  try {
    if (fsImpl.existsSync(contextFile)) {
      const parsed = JSON.parse(fsImpl.readFileSync(contextFile, 'utf-8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed;
      }
    }
  } catch {
    existing = {};
  }
  const merged = { ...existing, treeViewFile };
  fsImpl.mkdirSync(path.dirname(contextFile), { recursive: true });
  const tmp = `${contextFile}.${process.pid}.${Date.now()}.tmp`;
  fsImpl.writeFileSync(tmp, `${JSON.stringify(merged, null, 2)}\n`, 'utf-8');
  fsImpl.renameSync(tmp, contextFile);
}

export function prepareIsolatedRunTree(
  sourceTreeFile,
  { toolTag = 'midscene', nodeId = '', contextFile = '', fsImpl = fs } = {}
) {
  if (!sourceTreeFile || !fsImpl.existsSync(sourceTreeFile)) {
    return { treeFile: sourceTreeFile || '', isolated: false };
  }
  const sourceDoc = readTreeFile(sourceTreeFile, fsImpl);
  if (!sourceDoc) {
    return { treeFile: sourceTreeFile, isolated: false };
  }

  const safeNode = String(nodeId || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!safeNode && !contextFile) {
    return { treeFile: sourceTreeFile, isolated: false };
  }

  const baseName = path
    .basename(sourceTreeFile)
    .replace(/\.tree\.json$/i, '')
    .replace(/\.json$/i, '');
  const runTreeFile = path.join(
    path.dirname(sourceTreeFile),
    '.runs',
    `${baseName}.${toolTag}-${safeNode || 'node'}.tree.json`
  );

  if (fsImpl.existsSync(runTreeFile)) {
    try {
      const srcMtime = fsImpl.statSync(sourceTreeFile).mtimeMs;
      const runMtime = fsImpl.statSync(runTreeFile).mtimeMs;
      if (runMtime > srcMtime) {
        const prevDoc = readTreeFile(runTreeFile, fsImpl);
        if (prevDoc?.root) {
          applyEnabledMap(sourceDoc.root, collectEnabledMap(prevDoc.root));
        }
      }
    } catch {
      // ignore stat/parse error and fall back to source enabled flags
    }
  }

  writeTreeFileAtomic(runTreeFile, sourceDoc, fsImpl);
  resetTreeStatuses(runTreeFile, fsImpl);

  if (contextFile) {
    writeTmindContextTreeFile(contextFile, runTreeFile, fsImpl);
  }
  return { treeFile: runTreeFile, isolated: true };
}

export function markTreeNode(
  filePath,
  {
    nodeId,
    status,
    durationMs,
    error,
    note,
    screenshotPath,
    reportPath,
    logSnippet,
    cascade = false,
  },
  fsImpl = fs
) {
  if (!nodeId || !String(nodeId).trim()) {
    throw new Error('缺少 --node 参数');
  }
  const normStatus = String(status || '').trim().toLowerCase();
  if (!VALID_TREE_STATUSES.has(normStatus)) {
    throw new Error(
      `不支持的状态: ${status}（可选: pending, running, passed, failed, blocked, skipped）`
    );
  }
  const doc = readTreeFile(filePath, fsImpl);
  if (!doc) {
    throw new Error(`找不到有效的树文件: ${filePath}`);
  }

  let found = false;
  const nowIso = new Date().toISOString();

  const applyToNode = (node) => {
    node.status = normStatus;
    if (normStatus === 'running') {
      node.startedAt = nowIso;
      delete node.finishedAt;
      delete node.error;
    } else if (normStatus === 'passed' || normStatus === 'failed' || normStatus === 'blocked') {
      node.finishedAt = nowIso;
      if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0) {
        node.durationMs = Math.round(durationMs);
      } else if (node.startedAt) {
        const startMs = Date.parse(node.startedAt);
        if (Number.isFinite(startMs)) {
          node.durationMs = Math.max(0, Date.now() - startMs);
        }
      }
    }
    if (typeof error === 'string') {
      if (error.trim()) node.error = error.trim();
      else delete node.error;
    }
    if (typeof note === 'string') {
      if (note.trim()) node.note = note.trim();
      else delete node.note;
    }
    if (typeof screenshotPath === 'string' && screenshotPath.trim()) {
      node.screenshotPath = screenshotPath.trim();
    }
    if (typeof reportPath === 'string' && reportPath.trim()) {
      node.reportPath = reportPath.trim();
    }
    if (typeof logSnippet === 'string' && logSnippet.trim()) {
      node.logSnippet = logSnippet.trim().slice(0, 4000);
    }
  };

  const applyCascade = (node) => {
    if (node.enabled === false) {
      node.status = 'skipped';
      return;
    }
    applyToNode(node);
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        applyCascade(child);
      }
    }
  };

  const visit = (node) => {
    if (node.id === nodeId) {
      found = true;
      if (cascade) {
        applyCascade(node);
      } else {
        applyToNode(node);
      }
      return;
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        visit(child);
      }
    }
  };

  visit(doc.root);
  if (!found) {
    throw new Error(`树文件中不存在节点 ID: ${nodeId}`);
  }

  syncNodeRollup(doc.root, true);
  return writeTreeFileAtomic(filePath, doc, fsImpl);
}

export function extractSelectedExecutionUnits(doc) {
  if (!doc?.root) return [];
  const units = [];

  const collectLeaves = (node, ancestorEnabled = true) => {
    const effective = ancestorEnabled && node.enabled !== false;
    if (!effective) return [];
    const children = Array.isArray(node.children) ? node.children : [];
    if (children.length === 0) {
      return [node];
    }
    const out = [];
    for (const c of children) {
      out.push(...collectLeaves(c, effective));
    }
    return out;
  };

  const walk = (node, ancestors, ancestorEnabled = true) => {
    const effective = ancestorEnabled && node.enabled !== false;
    if (!effective) return;
    const children = Array.isArray(node.children) ? node.children : [];
    const kind = String(node.kind || '').toLowerCase();

    // A "case" node or a branch whose children are all leaves becomes an execution unit
    const allChildrenAreLeaves =
      children.length > 0 &&
      children.every((c) => !Array.isArray(c.children) || c.children.length === 0);

    if (kind === 'case' || (node !== doc.root && allChildrenAreLeaves)) {
      const leafSteps = collectLeaves(node, effective);
      if (leafSteps.length > 0) {
        const entryTitles = ancestors
          .filter((a) => a !== doc.root)
          .map((a) => a.title)
          .filter(Boolean);
        units.push({
          id: node.id,
          title: node.title,
          entryPath: entryTitles.join(' → '),
          fullTitle: [...entryTitles, node.title].filter(Boolean).join(' / '),
          description: node.description || '',
          steps: leafSteps.map((leaf) => ({
            id: leaf.id,
            kind: String(leaf.kind || 'step').toLowerCase(),
            title: leaf.title,
            description: leaf.description || '',
          })),
        });
      }
      return;
    }

    if (children.length === 0 && node !== doc.root) {
      const entryTitles = ancestors
        .filter((a) => a !== doc.root)
        .map((a) => a.title)
        .filter(Boolean);
      units.push({
        id: node.id,
        title: node.title,
        entryPath: entryTitles.join(' → '),
        fullTitle: [...entryTitles, node.title].filter(Boolean).join(' / '),
        description: node.description || '',
        steps: [
          {
            id: node.id,
            kind: String(node.kind || 'step').toLowerCase(),
            title: node.title,
            description: node.description || '',
          },
        ],
      });
      return;
    }

    for (const child of children) {
      walk(child, [...ancestors, node], effective);
    }
  };

  walk(doc.root, [], true);
  return units;
}

export function summarizeTree(doc) {
  const counts = {
    totalLeaves: 0,
    enabledLeaves: 0,
    passed: 0,
    failed: 0,
    blocked: 0,
    running: 0,
    pending: 0,
    skipped: 0,
  };
  const walk = (node, ancestorEnabled = true) => {
    const effective = ancestorEnabled && node.enabled !== false;
    const children = Array.isArray(node.children) ? node.children : [];
    if (children.length === 0) {
      counts.totalLeaves += 1;
      if (effective) counts.enabledLeaves += 1;
      if (!effective || node.status === 'skipped') counts.skipped += 1;
      else if (node.status === 'passed') counts.passed += 1;
      else if (node.status === 'failed') counts.failed += 1;
      else if (node.status === 'blocked') counts.blocked += 1;
      else if (node.status === 'running') counts.running += 1;
      else counts.pending += 1;
      return;
    }
    for (const c of children) walk(c, effective);
  };
  if (doc?.root) walk(doc.root, true);
  return counts;
}
