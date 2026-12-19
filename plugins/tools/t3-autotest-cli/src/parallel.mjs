import {
  applyCaseResultFallback,
  finalizeCaseTreeState,
  markTreeCaseStarted,
  readTreeFile,
} from './tree.mjs';
import {
  buildCaseContinuePrompt,
  buildInitialTestPrompt,
  buildWorkerFinalizePrompt,
} from './prompt.mjs';

export function parseLeasedDevicesJson(raw) {
  if (!raw) return [];
  let parsed = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((d) => d && typeof d === 'object' && (d.deviceId || d.id || d.key))
    .map((d) => {
      const hostId = String(d.hostId || 'local').trim() || 'local';
      const deviceId = String(d.deviceId || d.id || '').trim();
      const key = String(d.key || `${hostId}/${deviceId}`).trim();
      return {
        key,
        hostId,
        t3HostId: String(d.t3HostId || hostId).trim(),
        hostLabel: String(d.hostLabel || (hostId === 'local' ? '本机' : hostId)).trim(),
        hostKind: String(d.hostKind || (hostId === 'local' ? 'local' : 'ssh')).trim(),
        sshTarget: String(d.sshTarget || '').trim(),
        deviceId,
        name: String(d.name || deviceId).trim(),
        platform: String(d.platform || '').trim().toLowerCase(),
        kind: String(d.kind || 'simulator').trim(),
        physical: Boolean(d.physical),
        booted: Boolean(d.booted),
        osVersion: String(d.osVersion || '').trim(),
        accountId: String(d.accountId || '').trim(),
        accountLabel: String(d.accountLabel || '').trim(),
        accountEnvNotes: String(d.accountEnvNotes || '').trim(),
        accountPolicy: String(d.accountPolicy || '').trim().toLowerCase(),
        appTarget: String(d.appTarget || d.bundleId || '').trim(),
        deviceEnvNotes: String(d.deviceEnvNotes || '').trim(),
        precheckStatus: String(d.precheckStatus || '').trim().toLowerCase(),
      };
    })
    .filter((d) => d.deviceId);
}

export function splitDeviceSpecs(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((s) => String(s || '').trim()).filter(Boolean);
  }
  return String(raw)
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseJsonSafe(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const idx = trimmed.lastIndexOf('\n{');
    if (idx >= 0) {
      try {
        return JSON.parse(trimmed.slice(idx + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

export function formatSlotLabel(slot) {
  if (!slot) return '';
  const hostPart = slot.hostLabel || slot.hostId || 'local';
  const namePart = slot.name || slot.deviceId;
  return `${hostPart} · ${namePart}`;
}

export async function acquireFromDevicePool(
  {
    requestedDevices = [],
    count = 1,
    platform = 'auto',
    allowPhysical = false,
    accountMode = 'auto',
    ownerPid = process.pid,
    ownerLabel = 'T3 自动化测试',
    allowPartial = true,
  },
  { execCmd, env }
) {
  const args = ['acquire', '--owner-pid', String(ownerPid), '--owner-label', ownerLabel];
  if (requestedDevices.length > 0) {
    args.push('--devices', requestedDevices.join(','));
  } else {
    args.push('--count', String(Math.max(1, Number(count) || 1)));
    if (platform && platform !== 'auto') {
      args.push('--platform', platform);
    }
    if (allowPhysical) args.push('--allow-physical');
    if (allowPartial) args.push('--allow-partial');
  }
  if (accountMode) {
    args.push('--account-mode', accountMode);
  }

  const res = await execCmd('device-pool', args, {
    env,
    timeoutMs: 20_000,
    forwardStderr: false,
  });

  if (res.code === 127) {
    return { available: false, ok: false, error: 'device-pool CLI 未安装' };
  }
  const parsed = parseJsonSafe(res.stdout);
  if (res.code !== 0 || !parsed?.ok) {
    return {
      available: true,
      ok: false,
      error: parsed?.error || (res.stderr || res.stdout || `device-pool exit ${res.code}`).trim(),
    };
  }
  return {
    available: true,
    ok: true,
    leaseId: parsed.leaseId || '',
    devices: parseLeasedDevicesJson(parsed.devices),
    partial: Boolean(parsed.partial),
  };
}

export async function releaseDevicePoolLease(leaseId, { execCmd, env }) {
  if (!leaseId) return;
  try {
    await execCmd('device-pool', ['release', '--lease', leaseId], {
      env,
      timeoutMs: 10_000,
      forwardStderr: false,
    });
  } catch {
    // ignore cleanup error
  }
}

export async function releaseExternalDeviceSessions(
  deviceKeys,
  { execCmd, env, stderrWrite } = {}
) {
  const uniqueKeys = Array.from(
    new Set((deviceKeys || []).map((k) => String(k || '').trim()).filter(Boolean))
  );
  if (uniqueKeys.length === 0 || typeof execCmd !== 'function') return [];

  const results = await Promise.allSettled(
    uniqueKeys.map(async (key) => {
      const res = await execCmd(
        'device-pool',
        ['force-release', '--device', key, '--external-only'],
        {
          env,
          timeoutMs: 12_000,
          forwardStderr: false,
        }
      );
      if (res.code === 127) {
        return { key, ok: true, released: false, skipped: true };
      }
      const parsed = parseJsonSafe(res.stdout);
      const ext = parsed?.externalRelease || null;
      if (ext?.released && typeof stderrWrite === 'function') {
        stderrWrite(
          `[t3-autotest] 已自动释放设备外部会话占用：${key}${
            ext.session ? ` (${ext.session})` : ''
          }\n`
        );
      }
      return {
        key,
        ok: Boolean(res.code === 0 && parsed?.ok),
        released: Boolean(ext?.released),
        session: ext?.session || '',
      };
    })
  );

  return results.map((r, idx) =>
    r.status === 'fulfilled'
      ? r.value
      : { key: uniqueKeys[idx], ok: false, released: false }
  );
}

function getCaseNodeStatus(filePath, activeCase, fsImpl) {
  if (!filePath || !activeCase?.id) return '';
  const doc = readTreeFile(filePath, fsImpl);
  if (!doc?.root) return '';
  const find = (node) => {
    if (!node) return null;
    if (node.id === activeCase.id) return node;
    for (const c of Array.isArray(node.children) ? node.children : []) {
      const hit = find(c);
      if (hit) return hit;
    }
    return null;
  };
  const hit = find(doc.root);
  return hit?.status || '';
}

export function buildWorkerExternalLinks(workers) {
  return (workers || [])
    .filter((w) => w.t3ThreadLink)
    .map((w) => {
      const activeTitle = w.status === 'running' ? String(w.inFlightTask?.caseItem?.title || '').trim() : '';
      const shortActiveTitle = activeTitle
        ? activeTitle.split(' / ').pop().trim()
        : '';
      return {
        label: w.deviceLabel || w.deviceName || w.slotKey,
        url: w.t3ThreadLink,
        status: w.status,
        meta: shortActiveTitle || `${w.casesPassed}/${w.casesRun} 场景`,
      };
    });
}

export function inferCasePlatform(caseItem) {
  const explicit = String(caseItem?.platform || '').trim().toLowerCase();
  if (explicit === 'ios' || explicit === 'android') return explicit;
  const text = String(caseItem?.title || '').trim();
  if (!text) return '';
  const hasIos = /(?:^|[\s（(\[/【·-])(?:ios|iphone|ipad)(?:$|[\s）)\]/】·-])/i.test(text);
  const hasAndroid = /(?:^|[\s（(\[/【·-])(?:android|安卓)(?:$|[\s）)\]/】·-])/i.test(text);
  if (hasIos && !hasAndroid) return 'ios';
  if (hasAndroid && !hasIos) return 'android';
  return '';
}

function takeRoundRobinByPlatform(slots, limit) {
  if (!Array.isArray(slots) || slots.length <= limit) return slots || [];
  const buckets = new Map();
  for (const s of slots) {
    const plat = String(s?.platform || '').trim().toLowerCase() || 'other';
    if (!buckets.has(plat)) buckets.set(plat, []);
    buckets.get(plat).push(s);
  }
  const picked = [];
  const keys = Array.from(buckets.keys());
  let idx = 0;
  while (picked.length < limit) {
    let progressed = false;
    for (const k of keys) {
      const list = buckets.get(k);
      if (idx < list.length && picked.length < limit) {
        picked.push(list[idx]);
        progressed = true;
      }
    }
    if (!progressed) break;
    idx += 1;
  }
  return picked;
}

/**
 * Filter & prune inherited upstream leased devices according to:
 * 1. Explicit `--platform` (ios | android)
 * 2. Inferred platforms & counts of `selectedCases` (avoid spawning idle devices for platforms with 0 selected cases)
 * 3. Explicit `--concurrency` cap (preserving platform diversity via round-robin)
 */
export function selectInheritedDeviceSlots(
  upstreamDevices,
  {
    explicitPlatform = '',
    concurrency = 0,
    hasExplicitConcurrency = false,
    selectedCases = [],
  } = {}
) {
  const input = Array.isArray(upstreamDevices) ? [...upstreamDevices] : [];
  if (input.length === 0) {
    return { slots: [], filteredOutCount: 0, noMatchingPlatform: false };
  }

  let candidates = input;
  const normalizedExplicit = String(explicitPlatform || '').trim().toLowerCase();
  if (normalizedExplicit === 'ios' || normalizedExplicit === 'android') {
    const matched = candidates.filter(
      (s) => String(s?.platform || '').trim().toLowerCase() === normalizedExplicit
    );
    if (matched.length === 0) {
      return { slots: [], filteredOutCount: input.length, noMatchingPlatform: true };
    }
    candidates = matched;
  }

  if (Array.isArray(selectedCases) && selectedCases.length > 0) {
    const neededByPlatform = new Map();
    let genericCount = 0;
    for (const c of selectedCases) {
      const p = inferCasePlatform(c);
      if (p) {
        neededByPlatform.set(p, (neededByPlatform.get(p) || 0) + 1);
      } else {
        genericCount += 1;
      }
    }

    if (genericCount === 0 && neededByPlatform.size > 0) {
      const hasAnyMatchingSlot = candidates.some((s) =>
        neededByPlatform.has(String(s?.platform || '').trim().toLowerCase())
      );
      if (hasAnyMatchingSlot) {
        const keptCountByPlatform = new Map();
        const pruned = [];
        for (const s of candidates) {
          const p = String(s?.platform || '').trim().toLowerCase();
          const needed = neededByPlatform.get(p) || 0;
          if (needed <= 0) continue;
          const kept = keptCountByPlatform.get(p) || 0;
          if (kept >= needed) continue;
          keptCountByPlatform.set(p, kept + 1);
          pruned.push(s);
        }
        if (pruned.length > 0) {
          candidates = pruned;
        }
      }
    } else if (candidates.length > selectedCases.length) {
      candidates = takeRoundRobinByPlatform(candidates, selectedCases.length);
    }
  }

  const parsedConcurrency = Number(concurrency);
  if (
    hasExplicitConcurrency &&
    Number.isFinite(parsedConcurrency) &&
    parsedConcurrency >= 1 &&
    candidates.length > Math.floor(parsedConcurrency)
  ) {
    candidates = takeRoundRobinByPlatform(candidates, Math.floor(parsedConcurrency));
  }

  return {
    slots: candidates,
    filteredOutCount: Math.max(0, input.length - candidates.length),
    noMatchingPlatform: false,
  };
}

const ENV_OR_LOGIN_BLOCKER_RE =
  /登录|账号|验证码|滑块|拼图|短信验证|安全验证|风控|原设备|门禁|人机|桥连接|bridge|captcha|sms|mfa|2fa|login|auth.*block|account.*block|device.*unavailable/i;

function isPreconditionBlocker(reply, treeError = '') {
  const combined = `${String(treeError || '')}\n${String(reply || '')}`;
  return ENV_OR_LOGIN_BLOCKER_RE.test(combined);
}

function getCaseNodeError(treeFile, activeCase, fsImpl) {
  if (!treeFile || !activeCase) return '';
  try {
    const doc = readTreeFile(treeFile, fsImpl);
    if (!doc?.root) return '';
    const errors = [];
    const visit = (node) => {
      if (!node || typeof node !== 'object') return;
      if (node.id === activeCase.id || (activeCase.leafIds || []).includes(node.id)) {
        if (node.error) errors.push(String(node.error));
        if (node.status === 'blocked' && node.note) errors.push(String(node.note));
      }
      if (Array.isArray(node.children)) {
        for (const child of node.children) visit(child);
      }
    };
    visit(doc.root);
    return errors.join(' ; ');
  } catch {
    return '';
  }
}

export async function runParallelCasePool({
  slots,
  cases,
  basePromptCtx,
  invokeT3,
  cwd,
  title,
  profile,
  model,
  timeoutMs,
  caseTimeoutMs = 0,
  activeTreeFile,
  retryFlaky = true,
  finalizeCloseDevice = true,
  knowledgeEnabled = true,
  isAborted = () => false,
  onReleaseDevice = null,
  onWorkersUpdated,
  stderrWrite,
  fsImpl,
}) {
  const effectiveCaseTimeoutMs =
    Number(caseTimeoutMs) > 0 && Number(timeoutMs) > 0
      ? Math.min(Number(timeoutMs), Number(caseTimeoutMs))
      : Number(caseTimeoutMs) > 0
        ? Number(caseTimeoutMs)
        : timeoutMs;
  // LPT scheduling: longest case groups (most leaf steps) first to minimize tail latency
  const queue = cases
    .map((c, originalIndex) => ({
      caseItem: c,
      originalIndex,
      casePlatform: inferCasePlatform(c),
      attempts: 0,
      excludeSlotKeys: new Set(),
    }))
    .sort((a, b) => (b.caseItem.leafIds?.length || 0) - (a.caseItem.leafIds?.length || 0));

  const activeSlots = slots.slice(0, Math.max(1, Math.min(slots.length, queue.length)));
  const allCaseTitles = cases.map((c) => c.title);

  const poolStartedAtMs = Date.now();
  const workerStates = activeSlots.map((slot, idx) => ({
    workerIndex: idx,
    slotKey: slot.key,
    hostId: slot.t3HostId || slot.hostId,
    hostLabel: slot.hostLabel,
    deviceId: slot.deviceId,
    deviceName: slot.name,
    deviceLabel: formatSlotLabel(slot),
    platform: slot.platform || basePromptCtx.platform || 'auto',
    accountId: slot.accountId || '',
    status: 'running',
    t3ThreadId: '',
    t3ThreadLink: '',
    t3ThreadTitle: '',
    casesRun: 0,
    casesPassed: 0,
    casesFailed: 0,
    consecutiveInfraErrors: 0,
    consecutiveBlocked: 0,
    inFlightTask: null,
    startedAtMs: poolStartedAtMs,
    endedAtMs: 0,
    lastCaseEndedAtMs: 0,
    durationMs: 0,
    activeDurationMs: 0,
    idleWaitMs: 0,
    finalizeDurationMs: 0,
    lastReply: '',
    lastError: '',
  }));

  const emitWorkers = () => {
    if (typeof onWorkersUpdated === 'function') {
      onWorkersUpdated(workerStates.map((w) => ({ ...w })));
    }
  };

  function isPlatformCompatible(task, slotPlatform) {
    if (!task.casePlatform || !slotPlatform || slotPlatform === 'auto') return true;
    return task.casePlatform === slotPlatform;
  }

  function hasAliveCompatibleSlot(task, excludeSlotKey = '') {
    return workerStates.some(
      (w) =>
        w.slotKey !== excludeSlotKey &&
        w.status === 'running' &&
        isPlatformCompatible(task, w.platform)
    );
  }

  function claimNextTask(slotKey, slotPlatform) {
    // 1. Prefer platform-compatible task that does not exclude this slot
    const preferredIdx = queue.findIndex(
      (item) => isPlatformCompatible(item, slotPlatform) && !item.excludeSlotKeys.has(slotKey)
    );
    if (preferredIdx >= 0) {
      const [task] = queue.splice(preferredIdx, 1);
      return task;
    }
    // 2. If only excluded platform-compatible tasks remain and no other compatible healthy worker is alive, allow fallback
    const compatibleExcludedIdx = queue.findIndex(
      (item) => isPlatformCompatible(item, slotPlatform) && !hasAliveCompatibleSlot(item, slotKey)
    );
    if (compatibleExcludedIdx >= 0) {
      const [task] = queue.splice(compatibleExcludedIdx, 1);
      return task;
    }
    // 3. Only fall back to cross-platform task if NO compatible worker exists at all in the pool
    const anyPoolHasPlatform = (plat) =>
      workerStates.some((w) => w.status === 'running' && w.platform === plat);
    const orphanIdx = queue.findIndex(
      (item) =>
        item.casePlatform &&
        !anyPoolHasPlatform(item.casePlatform) &&
        !item.excludeSlotKeys.has(slotKey)
    );
    if (orphanIdx >= 0) {
      const [task] = queue.splice(orphanIdx, 1);
      return task;
    }
    return null;
  }

  const collectedReplies = [];
  const caseTimings = [];
  const runWorker = async (slot, workerState) => {
    const workerTag = `[worker ${workerState.workerIndex + 1} · ${workerState.deviceLabel}]`;
    stderrWrite(`[t3-autotest] ${workerTag} 启动并行执行槽位 (${slot.t3HostId}/${slot.deviceId})\n`);
    let idleStartedAtMs = 0;
    const flushIdleWait = () => {
      if (idleStartedAtMs > 0) {
        workerState.idleWaitMs += Math.max(0, Date.now() - idleStartedAtMs);
        idleStartedAtMs = 0;
      }
    };

    while (true) {
      if (isAborted()) {
        workerState.status = 'stopped';
        flushIdleWait();
        break;
      }
      const task = claimNextTask(slot.key, workerState.platform);
      if (!task) {
        // Check if compatible excluded tasks wait in queue, OR another worker is still running a retryable task
        const waitingCompatible = queue.some((item) =>
          isPlatformCompatible(item, workerState.platform)
        );
        const otherCompatibleInFlightRetryable =
          retryFlaky &&
          workerStates.some(
            (w) =>
              w.slotKey !== slot.key &&
              w.status === 'running' &&
              w.inFlightTask &&
              w.inFlightTask.attempts < 2 &&
              isPlatformCompatible(w.inFlightTask, workerState.platform) &&
              !w.inFlightTask.excludeSlotKeys.has(slot.key)
          );
        if (waitingCompatible || otherCompatibleInFlightRetryable) {
          const anyOtherRunning = workerStates.some(
            (w) => w.slotKey !== slot.key && w.status === 'running'
          );
          if (anyOtherRunning && !isAborted()) {
            if (!idleStartedAtMs) idleStartedAtMs = Date.now();
            await new Promise((r) => setTimeout(r, 50));
            continue;
          }
        }
        flushIdleWait();
        break;
      }

      flushIdleWait();
      task.attempts += 1;
      workerState.inFlightTask = task;
      const activeCase = task.caseItem;
      const caseNo = task.originalIndex + 1;
      const caseStartedAtMs = Date.now();
      stderrWrite(
        `[t3-autotest] ${workerTag} 执行场景 ${caseNo}/${cases.length}${
          task.attempts > 1 ? ' (换设备重试)' : ''
        }: ${activeCase.title}\n`
      );

      if (activeTreeFile) {
        try {
          markTreeCaseStarted(
            activeTreeFile,
            activeCase.id,
            {
              runner: workerState.deviceLabel,
              runnerUrl: workerState.t3ThreadLink,
              note: task.attempts > 1 ? `[${workerState.deviceLabel}] 换设备重试中` : '',
              resetLeaves: task.attempts > 1,
            },
            fsImpl
          );
        } catch {
          // ignore
        }
      }
      if (workerState.t3ThreadLink) {
        emitWorkers();
      }

      let res;
      const remainingCompatible = queue.filter((item) =>
        isPlatformCompatible(item, workerState.platform)
      ).length;
      const otherIdleCompatibleWorkers = workerStates.filter(
        (w) =>
          w.slotKey !== slot.key &&
          w.status === 'running' &&
          !w.inFlightTask &&
          (!workerState.platform || !w.platform || w.platform === workerState.platform)
      ).length;
      const willCloseInline = Boolean(
        finalizeCloseDevice && remainingCompatible <= otherIdleCompatibleWorkers
      );
      workerState.closedInline = false;
      if (!workerState.t3ThreadId) {
        const workerTitle = `${title} · ${workerState.deviceLabel}`;
        const slotTarget =
          slot.appTarget ||
          (workerState.platform &&
          workerState.platform !== basePromptCtx.platform &&
          basePromptCtx.playbook?.defaultTargets?.[workerState.platform]
            ? basePromptCtx.playbook.defaultTargets[workerState.platform]
            : basePromptCtx.target);
        const prompt = buildInitialTestPrompt(
          {
            ...basePromptCtx,
            platform: workerState.platform,
            hostId: slot.t3HostId || slot.hostId,
            device: slot.deviceId,
            deviceLabel: workerState.deviceLabel,
            target: slotTarget,
            deviceEnvNotes: slot.deviceEnvNotes || '',
            accountEnvNotes: slot.accountEnvNotes || '',
            accountPolicy: slot.accountPolicy || basePromptCtx.accountPolicy || '',
            parallelWorker: true,
            closeDeviceOnFinish: willCloseInline,
            knowledgeEnabled,
            activeCase,
            caseIndex: task.originalIndex,
            totalCases: cases.length,
            allCaseTitles,
          },
          { fs: fsImpl }
        );
        res = await invokeT3({
          action: 'start',
          cwd,
          prompt,
          title: workerTitle,
          profile,
          model,
          timeoutMs: effectiveCaseTimeoutMs,
        });
        workerState.t3ThreadId = res.threadId || workerState.t3ThreadId;
        workerState.t3ThreadLink = res.threadLink || workerState.t3ThreadLink;
        workerState.t3ThreadTitle = res.threadTitle || workerTitle;
        emitWorkers();
      } else {
        const prompt = buildCaseContinuePrompt({
          activeCase,
          caseIndex: task.originalIndex,
          totalCases: cases.length,
          treeViewFile: activeTreeFile,
          platform: workerState.platform,
          device: slot.deviceId,
          hostId: slot.t3HostId || slot.hostId,
          deviceLabel: workerState.deviceLabel,
          parallelWorker: true,
          closeDeviceOnFinish: willCloseInline,
          knowledgeEnabled,
        });
        res = await invokeT3({
          action: 'send',
          cwd,
          threadId: workerState.t3ThreadId,
          prompt,
          timeoutMs: effectiveCaseTimeoutMs,
        });
        if (res.threadLink) workerState.t3ThreadLink = res.threadLink;
      }

      workerState.inFlightTask = null;
      if (isAborted() || res?.aborted) {
        workerState.status = 'stopped';
        emitWorkers();
        break;
      }
      workerState.casesRun += 1;
      if (res.reply) {
        workerState.lastReply = res.reply;
        collectedReplies.push({ text: res.reply, platform: workerState.platform });
      }
      if (res.error) workerState.lastError = res.error;

      if (activeTreeFile) {
        applyCaseResultFallback(activeTreeFile, res.reply, activeCase, fsImpl, {
          runner: workerState.deviceLabel,
          runnerUrl: workerState.t3ThreadLink,
        });
        try {
          finalizeCaseTreeState(
            activeTreeFile,
            activeCase.id,
            {
              runner: workerState.deviceLabel,
              runnerUrl: workerState.t3ThreadLink,
            },
            fsImpl
          );
        } catch {
          // ignore
        }
      }

      const treeCaseStatus = activeTreeFile
        ? getCaseNodeStatus(activeTreeFile, activeCase, fsImpl)
        : '';
      const treeCaseError = activeTreeFile
        ? getCaseNodeError(activeTreeFile, activeCase, fsImpl)
        : '';
      const isTimeoutError =
        !res.ok && /timed out|timeout|超时/i.test(String(res.error || ''));
      const isBlockedCase = treeCaseStatus === 'blocked';
      const isEnvBlocked =
        isBlockedCase && isPreconditionBlocker(res.reply, treeCaseError);
      const caseFailed = !res.ok || treeCaseStatus === 'failed' || isBlockedCase;
      const isInfraError = (!res.ok && !res.reply) || isTimeoutError;

      const caseEndedAtMs = Date.now();
      const caseDurationMs = Math.max(0, caseEndedAtMs - caseStartedAtMs);
      workerState.activeDurationMs += caseDurationMs;
      workerState.lastCaseEndedAtMs = caseEndedAtMs;
      caseTimings.push({
        caseId: activeCase.id,
        title: activeCase.title,
        runner: workerState.deviceLabel,
        slotKey: slot.key,
        platform: workerState.platform,
        t3ThreadId: workerState.t3ThreadId || '',
        attempt: task.attempts,
        status: isBlockedCase ? 'blocked' : caseFailed ? 'failed' : 'passed',
        startedAt: new Date(caseStartedAtMs).toISOString(),
        endedAt: new Date(caseEndedAtMs).toISOString(),
        durationMs: caseDurationMs,
      });

      if (caseFailed) {
        workerState.casesFailed += 1;
        if (isInfraError) {
          workerState.consecutiveInfraErrors += 1;
        } else {
          workerState.consecutiveInfraErrors = 0;
        }
        if (isBlockedCase) {
          workerState.consecutiveBlocked += 1;
        } else {
          workerState.consecutiveBlocked = 0;
        }

        const shouldTripForEnvBlock =
          isEnvBlocked || workerState.consecutiveBlocked >= 2;
        const shouldTripForTimeoutOnColdSlot =
          isTimeoutError &&
          workerState.casesPassed === 0 &&
          hasAliveCompatibleSlot(task, slot.key);
        const shouldTripWorker =
          workerState.consecutiveInfraErrors >= 2 ||
          shouldTripForEnvBlock ||
          shouldTripForTimeoutOnColdSlot;

        // Cross-slot flaky / blocked retry (max 1 retry on a different platform-compatible device)
        if (retryFlaky && task.attempts < 2 && hasAliveCompatibleSlot(task, slot.key)) {
          task.excludeSlotKeys.add(slot.key);
          queue.push(task);
          stderrWrite(
            `[t3-autotest] ${workerTag} 场景 "${activeCase.title}" ${
              isEnvBlocked ? '命中登录/环境前置阻塞' : '首次失败'
            }，已重新入队等待换设备复跑\n`
          );
        }

        // Circuit breaker: trip worker immediately on login/env blocker, cold-slot timeout, or 2 consecutive infra failures
        if (shouldTripWorker) {
          workerState.status = 'failed';
          if (isEnvBlocked && !workerState.lastError) {
            workerState.lastError = treeCaseError || '登录/环境前置阻塞（已熔断槽位）';
          }
          const tripReason = isEnvBlocked
            ? '命中登录/环境前置阻塞'
            : shouldTripForTimeoutOnColdSlot
              ? '首场景执行超时'
              : '连续基础设施异常';
          stderrWrite(
            `[t3-autotest] ${workerTag} ${tripReason}，已熔断该设备槽位，剩余场景由其他设备接管\n`
          );
          emitWorkers();
          break;
        }
      } else {
        workerState.casesPassed += 1;
        workerState.consecutiveInfraErrors = 0;
        workerState.consecutiveBlocked = 0;
        if (willCloseInline) {
          workerState.closedInline = true;
        }
      }

      emitWorkers();
    }

    // Release T3 device session cleanly (shutdown: false keeps simulator warm)
    const finalizeStartedAtMs = Date.now();
    try {
      if (
        !isAborted() &&
        finalizeCloseDevice &&
        workerState.t3ThreadId &&
        workerState.status !== 'failed' &&
        workerState.status !== 'stopped' &&
        !workerState.closedInline
      ) {
        try {
          const finalRes = await invokeT3({
            action: 'send',
            cwd,
            threadId: workerState.t3ThreadId,
            prompt: buildWorkerFinalizePrompt({
              hostId: slot.t3HostId || slot.hostId,
              device: slot.deviceId,
              deviceLabel: workerState.deviceLabel,
              platform: workerState.platform,
              knowledgeEnabled,
            }),
            timeoutMs: Math.min(timeoutMs || 120_000, 120_000),
          });
          if (finalRes?.reply) {
            collectedReplies.push({ text: finalRes.reply, platform: workerState.platform });
          }
        } catch {
          // best-effort LLM finalize; deterministic external claim release runs below
        }
      }
    } finally {
      if (finalizeCloseDevice && typeof onReleaseDevice === 'function' && (slot.key || slot.deviceId)) {
        try {
          await onReleaseDevice(slot.key || slot.deviceId);
        } catch {
          // ignore deterministic release failure
        }
      }
    }

    workerState.inFlightTask = null;
    workerState.endedAtMs = Date.now();
    workerState.finalizeDurationMs = Math.max(0, workerState.endedAtMs - finalizeStartedAtMs);
    workerState.durationMs = Math.max(0, workerState.endedAtMs - workerState.startedAtMs);
    if (workerState.status === 'running') {
      workerState.status = workerState.casesFailed > 0 ? 'failed' : 'passed';
    }
    emitWorkers();
  };

  await Promise.all(activeSlots.map((slot, idx) => runWorker(slot, workerStates[idx])));

  const poolEndedAtMs = Date.now();
  const poolTotalMs = Math.max(0, poolEndedAtMs - poolStartedAtMs);
  const latestCaseEndedAtMs = workerStates.reduce(
    (mx, w) => Math.max(mx, w.lastCaseEndedAtMs || 0),
    0
  );
  const casesWallMs =
    latestCaseEndedAtMs > poolStartedAtMs
      ? Math.max(0, latestCaseEndedAtMs - poolStartedAtMs)
      : poolTotalMs;
  const finalizeWallMs =
    latestCaseEndedAtMs > poolStartedAtMs
      ? Math.max(0, poolEndedAtMs - latestCaseEndedAtMs)
      : 0;

  const externalLinks = buildWorkerExternalLinks(workerStates);
  const firstWithThread = workerStates.find((w) => w.t3ThreadId) || workerStates[0];
  const anyHardError = workerStates.every((w) => w.casesRun === 0 || (w.casesPassed === 0 && w.lastError));

  return {
    workers: workerStates,
    externalLinks,
    collectedReplies,
    timing: {
      startedAt: new Date(poolStartedAtMs).toISOString(),
      endedAt: new Date(poolEndedAtMs).toISOString(),
      totalMs: poolTotalMs,
      casesWallMs,
      finalizeWallMs,
      cases: caseTimings,
    },
    primaryThreadId: firstWithThread?.t3ThreadId || '',
    primaryThreadLink: firstWithThread?.t3ThreadLink || '',
    primaryThreadTitle: firstWithThread?.t3ThreadTitle || title,
    anyHardError,
    lastError: workerStates.map((w) => w.lastError).filter(Boolean).join('；'),
    reply: workerStates
      .map(
        (w) =>
          `### ${w.deviceLabel} (${w.casesPassed}/${w.casesRun} 通过)\n${
            w.t3ThreadLink ? `- 会话: ${w.t3ThreadLink}\n` : ''
          }${w.lastReply || w.lastError || '已完成'}`
      )
      .join('\n\n'),
  };
}
