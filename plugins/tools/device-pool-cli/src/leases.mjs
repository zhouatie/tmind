import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseDeviceKey } from './discovery.mjs';

const STALE_LOCK_MS = 30_000;
const LOCK_TIMEOUT_MS = 10_000;

export function isProcessAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 1) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    // EPERM means process exists but owned by another user
    return err?.code === 'EPERM';
  }
}

function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  const ia = new Int32Array(sab);
  Atomics.wait(ia, 0, 0, Math.max(1, ms));
}

export function withLeaseLock(leasesPath, fn, { fs: fsImpl = fs } = {}) {
  const lockDir = `${leasesPath}.lock`;
  fsImpl.mkdirSync(path.dirname(leasesPath), { recursive: true });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let acquired = false;

  while (!acquired) {
    try {
      fsImpl.mkdirSync(lockDir);
      acquired = true;
      try {
        fsImpl.writeFileSync(
          path.join(lockDir, 'owner.json'),
          JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
          'utf-8'
        );
      } catch {
        // ignore metadata write failure
      }
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        throw err;
      }
      // Recover stale lock
      try {
        const stat = fsImpl.statSync(lockDir);
        if (Date.now() - stat.mtimeMs > STALE_LOCK_MS) {
          fsImpl.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`等待设备池锁超时（${lockDir}）`);
      }
      sleepSync(15 + Math.floor(Math.random() * 25));
    }
  }

  try {
    return fn();
  } finally {
    try {
      fsImpl.rmSync(lockDir, { recursive: true, force: true });
    } catch {
      // ignore unlock cleanup error
    }
  }
}

export function readLeasesFile(leasesPath, fsImpl = fs) {
  if (!leasesPath || !fsImpl.existsSync(leasesPath)) {
    return { version: 1, leases: [] };
  }
  try {
    const parsed = JSON.parse(fsImpl.readFileSync(leasesPath, 'utf-8'));
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.leases)) {
      return { version: 1, leases: parsed.leases };
    }
  } catch {
    // corrupted file fallback
  }
  return { version: 1, leases: [] };
}

export function writeLeasesFileAtomic(leasesPath, doc, fsImpl = fs) {
  fsImpl.mkdirSync(path.dirname(leasesPath), { recursive: true });
  const payload = {
    version: 1,
    updatedAt: new Date().toISOString(),
    leases: Array.isArray(doc?.leases) ? doc.leases : [],
  };
  const tmp = `${leasesPath}.${process.pid}.${Date.now()}.tmp`;
  fsImpl.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8');
  fsImpl.renameSync(tmp, leasesPath);
  return payload;
}

export function gcLeasesInPlace(
  leases,
  { nowMs = Date.now(), checkPidAlive = isProcessAlive } = {}
) {
  const active = [];
  const expired = [];
  for (const lease of Array.isArray(leases) ? leases : []) {
    if (!lease || typeof lease !== 'object' || !lease.leaseId) continue;
    const expiresAtMs = lease.expiresAt ? Date.parse(lease.expiresAt) : Number.POSITIVE_INFINITY;
    const ttlExpired = Number.isFinite(expiresAtMs) && nowMs > expiresAtMs;
    const pidDead =
      Number.isInteger(Number(lease.ownerPid)) &&
      Number(lease.ownerPid) > 1 &&
      !checkPidAlive(Number(lease.ownerPid));
    if (ttlExpired || pidDead) {
      expired.push({
        leaseId: lease.leaseId,
        reason: pidDead ? 'dead-pid' : 'ttl-expired',
      });
    } else {
      active.push(lease);
    }
  }
  return { active, expired };
}

export function listActiveLeases(
  leasesPath,
  { fs: fsImpl = fs, nowMs = Date.now(), checkPidAlive = isProcessAlive } = {}
) {
  return withLeaseLock(
    leasesPath,
    () => {
      const doc = readLeasesFile(leasesPath, fsImpl);
      const { active, expired } = gcLeasesInPlace(doc.leases, { nowMs, checkPidAlive });
      if (expired.length > 0) {
        writeLeasesFileAtomic(leasesPath, { leases: active }, fsImpl);
      }
      return { leases: active, expired };
    },
    { fs: fsImpl }
  );
}

export function buildBusyMaps(leases) {
  const busyByDeviceKey = new Map();
  const busyByAccountId = new Map();
  for (const lease of Array.isArray(leases) ? leases : []) {
    for (const dev of Array.isArray(lease.devices) ? lease.devices : []) {
      const key = typeof dev === 'string' ? dev : dev?.key;
      if (key) {
        busyByDeviceKey.set(key, lease);
      }
      if (dev && typeof dev === 'object' && dev.accountId) {
        busyByAccountId.set(dev.accountId, lease);
      }
    }
    for (const accId of Array.isArray(lease.accountIds) ? lease.accountIds : []) {
      if (accId) busyByAccountId.set(accId, lease);
    }
  }
  return { busyByDeviceKey, busyByAccountId };
}

export function resolveRequestedDevice(rawSpec, discoveredDevices) {
  const trimmed = String(rawSpec || '').trim();
  if (!trimmed) return null;
  // 1. Exact composite key match: hostId/deviceId
  const exactKey = discoveredDevices.find((d) => d.key === trimmed);
  if (exactKey) return exactKey;

  const { hostId, deviceId } = parseDeviceKey(trimmed);
  if (hostId) {
    const hostMatch = discoveredDevices.find(
      (d) =>
        d.hostId === hostId &&
        (d.deviceId === deviceId || d.name.toLowerCase() === deviceId.toLowerCase())
    );
    if (hostMatch) return hostMatch;
    return null;
  }

  // 2. Bare id/name: prefer local host first, then any host
  const localHit = discoveredDevices.find(
    (d) =>
      d.hostId === 'local' &&
      (d.deviceId === trimmed || d.name.toLowerCase() === trimmed.toLowerCase())
  );
  if (localHit) return localHit;
  return (
    discoveredDevices.find(
      (d) => d.deviceId === trimmed || d.name.toLowerCase() === trimmed.toLowerCase()
    ) || null
  );
}

export function selectAutoDevices(
  candidates,
  count,
  { allowPhysical = false } = {}
) {
  const targetCount = Math.max(1, Number(count) || 1);
  const eligible = (candidates || []).filter((d) => {
    if (!d) return false;
    if (d.availability && d.availability !== 'enabled') return false;
    if (d.physical && !allowPhysical) return false;
    // Physical device must be connected/booted
    if (d.physical && !d.booted) return false;
    return true;
  });

  if (eligible.length === 0) return [];

  // Sort within each host: booted > simulator over physical > iOS/Android stable name
  const rank = (d) => {
    let score = 0;
    if (d.booted) score += 1000;
    if (!d.physical) score += 200;
    return score;
  };

  // Group by hostId so we spread selections across hosts (e.g. MBP + Mac mini) for optimal CPU/RAM balance
  const bucketsByHost = new Map();
  for (const dev of eligible) {
    const h = dev.hostId || 'local';
    if (!bucketsByHost.has(h)) bucketsByHost.set(h, []);
    bucketsByHost.get(h).push(dev);
  }
  for (const list of bucketsByHost.values()) {
    list.sort((a, b) => {
      const diff = rank(b) - rank(a);
      if (diff !== 0) return diff;
      return String(a.name || a.deviceId).localeCompare(String(b.name || b.deviceId));
    });
  }

  // Order hosts by best top candidate first, then local first
  const hostOrder = Array.from(bucketsByHost.keys()).sort((ha, hb) => {
    const topA = bucketsByHost.get(ha)[0];
    const topB = bucketsByHost.get(hb)[0];
    const diff = rank(topB) - rank(topA);
    if (diff !== 0) return diff;
    if (ha === 'local') return -1;
    if (hb === 'local') return 1;
    return ha.localeCompare(hb);
  });

  // Round-robin across hosts (preferring booted tier first across all hosts before falling back to unbooted)
  const picked = [];
  const pickedKeys = new Set();

  const runRoundRobin = (predicate) => {
    let progressed = true;
    while (picked.length < targetCount && progressed) {
      progressed = false;
      for (const h of hostOrder) {
        if (picked.length >= targetCount) break;
        const list = bucketsByHost.get(h);
        const idx = list.findIndex((d) => !pickedKeys.has(d.key) && predicate(d));
        if (idx >= 0) {
          const [chosen] = list.splice(idx, 1);
          picked.push(chosen);
          pickedKeys.add(chosen.key);
          progressed = true;
        }
      }
    }
  };

  runRoundRobin((d) => d.booted);
  runRoundRobin(() => true);

  return picked;
}

export function acquireDevicesAtomic(
  leasesPath,
  discoveredDevices,
  config,
  {
    requestedDevices = [],
    count = 1,
    platform = 'auto',
    allowPhysical = undefined,
    ownerPid = process.pid,
    ownerLabel = '',
    ttlMinutes = 0,
    accountMode = 'auto', // 'auto' | 'fallback' | 'shared' | 'isolated'
    allowPartial = false,
    nowMs = Date.now(),
    checkPidAlive = isProcessAlive,
    fs: fsImpl = fs,
  } = {}
) {
  return withLeaseLock(
    leasesPath,
    () => {
      const doc = readLeasesFile(leasesPath, fsImpl);
      const { active } = gcLeasesInPlace(doc.leases, { nowMs, checkPidAlive });
      const { busyByDeviceKey, busyByAccountId } = buildBusyMaps(active);

      const effectiveAllowPhysical =
        allowPhysical !== undefined ? Boolean(allowPhysical) : Boolean(config.allowPhysicalInAuto);

      let chosen = [];

      if (requestedDevices.length > 0) {
        const missing = [];
        const unavailable = [];
        const conflicts = [];
        const seenKeys = new Set();

        for (const rawSpec of requestedDevices) {
          const hit = resolveRequestedDevice(rawSpec, discoveredDevices);
          if (!hit) {
            missing.push(rawSpec);
            continue;
          }
          if (seenKeys.has(hit.key)) continue;
          seenKeys.add(hit.key);

          if (hit.availability && hit.availability !== 'enabled') {
            unavailable.push({
              key: hit.key,
              name: hit.alias || hit.name,
              hostLabel: hit.hostLabel,
              availability: hit.availability,
              reason: hit.pauseReason || '',
            });
            continue;
          }

          const busyLease = busyByDeviceKey.get(hit.key);
          if (busyLease) {
            conflicts.push({
              key: hit.key,
              name: hit.alias || hit.name,
              hostLabel: hit.hostLabel,
              ownerLabel: busyLease.ownerLabel || `PID ${busyLease.ownerPid}`,
              leaseId: busyLease.leaseId,
            });
            continue;
          }
          if (hit.externalBusy) {
            conflicts.push({
              key: hit.key,
              name: hit.alias || hit.name,
              hostLabel: hit.hostLabel,
              ownerLabel: hit.externalOwnerLabel || '外部会话占用',
              leaseId: '',
              externalSession: hit.externalSession || '',
            });
            continue;
          }
          chosen.push(hit);
        }

        if (missing.length > 0) {
          return {
            ok: false,
            error: `未找到指定设备：${missing.join(', ')}`,
            missing,
          };
        }
        if (unavailable.length > 0) {
          const detail = unavailable
            .map((u) => {
              const label = u.availability === 'paused' ? '暂不可用' : '已停用';
              return `${u.hostLabel}/${u.name}（${label}${u.reason ? `：${u.reason}` : ''}）`;
            })
            .join('；');
          return {
            ok: false,
            error: `所选设备当前不可分配：${detail}`,
            unavailable,
          };
        }
        if (conflicts.length > 0) {
          const detail = conflicts
            .map((c) => `${c.hostLabel}/${c.name}（被 ${c.ownerLabel} 占用）`)
            .join('；');
          return {
            ok: false,
            error: `所选设备已被占用，无法分配：${detail}`,
            conflicts,
          };
        }
      } else {
        const freeCandidates = discoveredDevices.filter((d) => {
          if (d.availability && d.availability !== 'enabled') return false;
          if (platform && platform !== 'auto' && d.platform !== platform) return false;
          if (d.externalBusy) return false;
          return !busyByDeviceKey.has(d.key);
        });
        chosen = selectAutoDevices(freeCandidates, count, {
          allowPhysical: effectiveAllowPhysical,
        });
        if (chosen.length === 0) {
          const matchingEnabled = discoveredDevices.filter((d) => {
            if (d.availability && d.availability !== 'enabled') return false;
            if (platform && platform !== 'auto' && d.platform !== platform) return false;
            return true;
          });
          const busyDevices = matchingEnabled
            .filter((d) => d.externalBusy || busyByDeviceKey.has(d.key))
            .map((d) => {
              const lease = busyByDeviceKey.get(d.key) || null;
              return {
                key: d.key,
                name: d.alias || d.name || d.deviceId,
                hostLabel: d.hostLabel || d.hostId || '',
                platform: d.platform || '',
                ownerLabel: lease
                  ? lease.ownerLabel || `PID ${lease.ownerPid}`
                  : d.externalOwnerLabel || '外部会话占用',
                externalBusy: Boolean(d.externalBusy),
                externalSession: d.externalSession || '',
                leaseId: lease?.leaseId || '',
              };
            });

          const baseMsg =
            platform && platform !== 'auto'
              ? `当前没有空闲的 ${platform} 设备可分配`
              : '当前没有空闲设备可分配';

          let detailSuffix = '（所有设备正被占用或未连接）';
          if (busyDevices.length > 0) {
            const preview = busyDevices
              .slice(0, 4)
              .map((b) => `${b.hostLabel}/${b.name} [${b.ownerLabel}]`)
              .join('；');
            const more = busyDevices.length > 4 ? ` 等共 ${busyDevices.length} 台` : '';
            const hasExternal = busyDevices.some((b) => b.externalBusy);
            const hint = hasExternal
              ? '；若为已停止任务的遗留占用，可执行 device-pool force-release --device <key> 释放'
              : '';
            detailSuffix = `（正被占用：${preview}${more}${hint}）`;
          } else {
            const pausedOrDisabled = discoveredDevices.filter(
              (d) =>
                (!platform || platform === 'auto' || d.platform === platform) &&
                d.availability &&
                d.availability !== 'enabled'
            ).length;
            if (pausedOrDisabled > 0) {
              detailSuffix = `（发现 ${pausedOrDisabled} 台设备，但均处于暂不可用或已停用状态）`;
            }
          }

          return {
            ok: false,
            error: `${baseMsg}${detailSuffix}`,
            busyDevices,
          };
        }
        if (!allowPartial && chosen.length < count) {
          // Still return available free devices if allowPartial is true; otherwise inform clearly
          // Wait: in batch testing, using whatever free devices remain (up to requested count) is usually desirable when allowPartial=true
        }
      }

      // Account slot allocation:
      // - 'isolated': strict per-device account isolation (must use assigned account)
      // - 'auto' / 'fallback': allocate exclusive backup accounts when available, with reuse-first policy
      //   so already-logged-in devices reuse their existing session instead of triggering unnecessary re-logins
      // - 'shared': do not allocate per-device accounts
      const enabledAccounts = (config.accounts || []).filter((a) => a && a.enabled !== false);
      const freeAccounts = enabledAccounts.filter((a) => !busyByAccountId.has(a.id));
      const mode = String(accountMode || 'auto').trim().toLowerCase();
      const shouldAllocateAccounts =
        mode === 'isolated' ||
        ((mode === 'auto' || mode === 'fallback') &&
          freeAccounts.length >= chosen.length &&
          chosen.length > 0);
      const accountPolicy = !shouldAllocateAccounts
        ? 'shared'
        : mode === 'isolated'
          ? 'strict'
          : 'reuse-first';

      // Prefer accounts explicitly pinned to a deviceKey first, then assign remaining free accounts
      const remainingAccounts = [...freeAccounts];
      const assignedByDeviceIndex = new Array(chosen.length).fill(null);
      if (shouldAllocateAccounts) {
        chosen.forEach((dev, idx) => {
          const pinnedIdx = remainingAccounts.findIndex(
            (a) => a.deviceKey && a.deviceKey === dev.key
          );
          if (pinnedIdx >= 0) {
            assignedByDeviceIndex[idx] = remainingAccounts.splice(pinnedIdx, 1)[0];
          }
        });
        chosen.forEach((_dev, idx) => {
          if (!assignedByDeviceIndex[idx] && remainingAccounts.length > 0) {
            assignedByDeviceIndex[idx] = remainingAccounts.shift();
          }
        });
      }

      const assignedAccountIds = [];
      const leasedDevices = chosen.map((dev, idx) => {
        const account = shouldAllocateAccounts ? assignedByDeviceIndex[idx] || null : null;
        if (account) assignedAccountIds.push(account.id);
        return {
          key: dev.key,
          hostId: dev.hostId,
          t3HostId: dev.t3HostId || dev.hostId,
          hostLabel: dev.hostLabel,
          hostKind: dev.hostKind,
          sshTarget: dev.sshTarget || '',
          deviceId: dev.deviceId,
          name: dev.alias || dev.name,
          platform: dev.platform,
          kind: dev.kind,
          physical: Boolean(dev.physical),
          booted: Boolean(dev.booted),
          osVersion: dev.osVersion || '',
          ...(account
            ? {
                accountId: account.id,
                accountLabel: account.label,
                accountEnvNotes: account.envNotes,
                accountPolicy,
                ...(account.username ? { accountUsername: account.username } : {}),
                ...(account.password ? { accountPassword: account.password } : {}),
                ...(account.loginType ? { accountLoginType: account.loginType } : {}),
                ...(account.env ? { accountEnv: account.env } : {}),
                ...(account.role ? { accountRole: account.role } : {}),
              }
            : {}),
        };
      });

      const effectiveTtlMinutes =
        Number(ttlMinutes) > 0 ? Number(ttlMinutes) : Number(config.leaseTtlMinutes) || 180;
      const leaseId = `lease-${new Date(nowMs).toISOString().replace(/[:.]/g, '-')}-${crypto
        .randomBytes(3)
        .toString('hex')}`;

      const lease = {
        leaseId,
        ownerPid: Number.isInteger(Number(ownerPid)) ? Number(ownerPid) : process.pid,
        ownerLabel: String(ownerLabel || '').trim() || `PID ${ownerPid || process.pid}`,
        createdAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + effectiveTtlMinutes * 60_000).toISOString(),
        accountMode: shouldAllocateAccounts ? 'isolated' : 'shared',
        accountPolicy,
        accountIds: assignedAccountIds,
        devices: leasedDevices,
      };

      active.push(lease);
      writeLeasesFileAtomic(leasesPath, { leases: active }, fsImpl);

      return {
        ok: true,
        leaseId,
        lease,
        devices: leasedDevices,
        requestedCount: requestedDevices.length > 0 ? requestedDevices.length : count,
        allocatedCount: leasedDevices.length,
        partial:
          requestedDevices.length === 0 && leasedDevices.length < Math.max(1, Number(count) || 1),
      };
    },
    { fs: fsImpl }
  );
}

export function releaseLeaseAtomic(
  leasesPath,
  leaseId,
  { fs: fsImpl = fs, nowMs = Date.now(), checkPidAlive = isProcessAlive } = {}
) {
  const id = String(leaseId || '').trim();
  if (!id) return { ok: false, error: '缺少 --lease <leaseId>' };

  return withLeaseLock(
    leasesPath,
    () => {
      const doc = readLeasesFile(leasesPath, fsImpl);
      const { active } = gcLeasesInPlace(doc.leases, { nowMs, checkPidAlive });
      const idx = active.findIndex((l) => l.leaseId === id);
      if (idx < 0) {
        writeLeasesFileAtomic(leasesPath, { leases: active }, fsImpl);
        return { ok: true, released: false, leaseId: id };
      }
      const [removed] = active.splice(idx, 1);
      writeLeasesFileAtomic(leasesPath, { leases: active }, fsImpl);
      return {
        ok: true,
        released: true,
        leaseId: id,
        releasedDevices: (removed.devices || []).map((d) => d.key),
      };
    },
    { fs: fsImpl }
  );
}

export function forceReleaseDeviceAtomic(
  leasesPath,
  deviceKeyOrId,
  { fs: fsImpl = fs, nowMs = Date.now(), checkPidAlive = isProcessAlive } = {}
) {
  const target = String(deviceKeyOrId || '').trim();
  if (!target) return { ok: false, error: '缺少 --device <hostId/deviceId>' };

  return withLeaseLock(
    leasesPath,
    () => {
      const doc = readLeasesFile(leasesPath, fsImpl);
      const { active } = gcLeasesInPlace(doc.leases, { nowMs, checkPidAlive });
      const affectedLeases = [];
      const nextLeases = [];

      for (const lease of active) {
        const beforeLen = (lease.devices || []).length;
        const remaining = (lease.devices || []).filter(
          (d) => d.key !== target && d.deviceId !== target
        );
        if (remaining.length !== beforeLen) {
          affectedLeases.push(lease.leaseId);
        }
        if (remaining.length > 0) {
          nextLeases.push({
            ...lease,
            devices: remaining,
            accountIds: remaining.map((d) => d.accountId).filter(Boolean),
          });
        }
      }

      writeLeasesFileAtomic(leasesPath, { leases: nextLeases }, fsImpl);
      return {
        ok: true,
        target,
        releasedCount: affectedLeases.length,
        affectedLeases,
      };
    },
    { fs: fsImpl }
  );
}

export function getLeaseById(
  leasesPath,
  leaseId,
  { fs: fsImpl = fs, nowMs = Date.now(), checkPidAlive = isProcessAlive } = {}
) {
  const { leases } = listActiveLeases(leasesPath, { fs: fsImpl, nowMs, checkPidAlive });
  return leases.find((l) => l.leaseId === leaseId) || null;
}
