import {
  applyCaseResultFallback,
  markTreeNode,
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
    .map((w) => ({
      label: w.deviceLabel || w.deviceName || w.slotKey,
      url: w.t3ThreadLink,
      status: w.status,
      meta: `${w.casesPassed}/${w.casesRun} 场景`,
    }));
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
  activeTreeFile,
  retryFlaky = true,
  finalizeCloseDevice = true,
  knowledgeEnabled = true,
  onWorkersUpdated,
  stderrWrite,
  fsImpl,
}) {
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
    startedAtMs: Date.now(),
    endedAtMs: 0,
    durationMs: 0,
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
  const runWorker = async (slot, workerState) => {
    const workerTag = `[worker ${workerState.workerIndex + 1} · ${workerState.deviceLabel}]`;
    stderrWrite(`[t3-autotest] ${workerTag} 启动并行执行槽位 (${slot.t3HostId}/${slot.deviceId})\n`);

    while (true) {
      const task = claimNextTask(slot.key, workerState.platform);
      if (!task) {
        // Check if compatible excluded tasks still wait for another worker
        const waitingCompatible = queue.some((item) =>
          isPlatformCompatible(item, workerState.platform)
        );
        if (waitingCompatible) {
          const anyOtherCompatibleRunning = workerStates.some(
            (w) =>
              w.slotKey !== slot.key &&
              w.status === 'running' &&
              queue.some((item) => isPlatformCompatible(item, w.platform))
          );
          if (anyOtherCompatibleRunning) {
            await new Promise((r) => setTimeout(r, 50));
            continue;
          }
        }
        break;
      }

      task.attempts += 1;
      const activeCase = task.caseItem;
      const caseNo = task.originalIndex + 1;
      stderrWrite(
        `[t3-autotest] ${workerTag} 执行场景 ${caseNo}/${cases.length}${
          task.attempts > 1 ? ' (换设备重试)' : ''
        }: ${activeCase.title}\n`
      );

      if (activeTreeFile && task.attempts > 1) {
        try {
          markTreeNode(
            activeTreeFile,
            activeCase.id,
            { status: 'running', note: `[${workerState.deviceLabel}] 换设备重试中` },
            fsImpl
          );
        } catch {
          // ignore
        }
      }

      let res;
      if (!workerState.t3ThreadId) {
        const workerTitle = `${title} · ${workerState.deviceLabel}`;
        const prompt = buildInitialTestPrompt(
          {
            ...basePromptCtx,
            platform: workerState.platform,
            hostId: slot.t3HostId || slot.hostId,
            device: slot.deviceId,
            deviceLabel: workerState.deviceLabel,
            accountEnvNotes: slot.accountEnvNotes || '',
            parallelWorker: true,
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
          timeoutMs,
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
        });
        res = await invokeT3({
          action: 'send',
          cwd,
          threadId: workerState.t3ThreadId,
          prompt,
          timeoutMs,
        });
        if (res.threadLink) workerState.t3ThreadLink = res.threadLink;
      }

      workerState.casesRun += 1;
      if (res.reply) {
        workerState.lastReply = res.reply;
        collectedReplies.push({ text: res.reply, platform: workerState.platform });
      }
      if (res.error) workerState.lastError = res.error;

      if (activeTreeFile) {
        applyCaseResultFallback(activeTreeFile, res.reply, activeCase, fsImpl);
      }

      const treeCaseStatus = activeTreeFile
        ? getCaseNodeStatus(activeTreeFile, activeCase, fsImpl)
        : '';
      const caseFailed = !res.ok || treeCaseStatus === 'failed' || treeCaseStatus === 'blocked';
      const isInfraError = !res.ok && !res.reply;

      if (caseFailed) {
        workerState.casesFailed += 1;
        if (isInfraError) {
          workerState.consecutiveInfraErrors += 1;
        } else {
          workerState.consecutiveInfraErrors = 0;
        }

        // Cross-slot flaky retry (max 1 retry on a different platform-compatible device)
        if (retryFlaky && task.attempts < 2 && hasAliveCompatibleSlot(task, slot.key)) {
          task.excludeSlotKeys.add(slot.key);
          queue.push(task);
          stderrWrite(
            `[t3-autotest] ${workerTag} 场景 "${activeCase.title}" 首次失败，已重新入队等待换设备复跑\n`
          );
        }

        // Circuit breaker: trip worker after 2 consecutive infra failures
        if (workerState.consecutiveInfraErrors >= 2) {
          workerState.status = 'failed';
          stderrWrite(
            `[t3-autotest] ${workerTag} 连续基础设施异常，已熔断该设备槽位，剩余场景由其他设备接管\n`
          );
          emitWorkers();
          break;
        }
      } else {
        workerState.casesPassed += 1;
        workerState.consecutiveInfraErrors = 0;
      }

      emitWorkers();
    }

    // Release T3 device session cleanly (shutdown: false keeps simulator warm)
    if (finalizeCloseDevice && workerState.t3ThreadId && workerState.status !== 'failed') {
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
        // best-effort finalize
      }
    }

    workerState.endedAtMs = Date.now();
    workerState.durationMs = Math.max(0, workerState.endedAtMs - workerState.startedAtMs);
    if (workerState.status === 'running') {
      workerState.status = workerState.casesFailed > 0 ? 'failed' : 'passed';
    }
    emitWorkers();
  };

  await Promise.all(activeSlots.map((slot, idx) => runWorker(slot, workerStates[idx])));

  const externalLinks = buildWorkerExternalLinks(workerStates);
  const firstWithThread = workerStates.find((w) => w.t3ThreadId) || workerStates[0];
  const anyHardError = workerStates.every((w) => w.casesRun === 0 || (w.casesPassed === 0 && w.lastError));

  return {
    workers: workerStates,
    externalLinks,
    collectedReplies,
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
