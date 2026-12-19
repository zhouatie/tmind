import fs from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';
import {
  getConfigPath,
  getLeasesPath,
  normalizeHost,
  normalizePlatform,
  readConfig,
  readConfigForm,
  resolveDeviceAvailability,
  toBool,
  writeConfig,
  writeConfigForm,
} from './config.mjs';
import {
  discoverAllDevices,
  gcStaleExternalClaims,
  releaseExternalDeviceClaim,
} from './discovery.mjs';
import {
  acquireDevicesAtomic,
  buildBusyMaps,
  forceReleaseDeviceAtomic,
  getLeaseById,
  isProcessAlive,
  listActiveLeases,
  releaseLeaseAtomic,
} from './leases.mjs';

export function formatHelp() {
  return `device-pool — 跨主机多模拟器/真机设备池与原子租约管理 CLI

用法:
  device-pool list [options]                      列出全部宿主机设备及实时占用状态
  device-pool acquire [options]                   原子租借 1~N 台空闲设备（支持跨主机与账号池）
  device-pool release --lease <leaseId>           释放指定租约并归还全部设备
  device-pool force-release --device <key>        强制释放某台设备的租约与外部 agent-device 占用
  device-pool lease show --lease <leaseId>        查看指定租约详情
  device-pool lease list                          列出当前所有活跃租约
  device-pool enable <key> [--alias <name>]       启用指定设备入池
  device-pool pause <key> [--reason <text>]       标记设备暂时不可用（列表中可见但置灰，不参与自动分配）
  device-pool disable <key>                       停用并从设备选择列表中隐藏指定设备
  device-pool gc [--stale-external]               清理僵尸租约（加 --stale-external 同步清理已退出进程的外部 claim）
  device-pool hosts list                          列出已配置的宿主机
  device-pool hosts add --id <id> --ssh <target> [--label <name>] [--t3-host <id>]
  device-pool hosts remove <id>
  device-pool config <path|show|read-form|write-form>

常用选项:
  --platform <auto|ios|android>    过滤或分配目标平台
  --host <hostId>                  限定宿主机
  --devices <k1,k2,...>            手动指定设备复合键（如 local/UDID1,macmini/UDID2）
  --count <N>                      自动分配空闲设备数量（默认 1）
  --allow-physical                 自动分配时允许使用真机
  --account-mode <auto|shared|isolated>  并行账号分配策略（默认 auto）
  --owner-pid <pid>                租约持有进程 PID（进程退出后自动回收锁）
  --owner-label <text>             占用展示标签（如工作流/任务名）
  --ttl-minutes <n>                租约超时分钟数
  --only-free                      list 时仅返回空闲设备
  --format <json|options|text>     输出格式（options 供 tmind 表单 multiselect/select 使用）
  --include-auto                   options 输出首项附带“自动选择”
`;
}

export function defaultExecCmd(cmd, args = [], opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd || process.cwd(),
      env: opts.env || process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let timer = null;

    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }, opts.timeoutMs);
    }

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf-8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf-8');
    });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: err.message, timedOut });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({
        code: timedOut ? 124 : code ?? 1,
        stdout,
        stderr: timedOut ? `${stderr}\nCommand timed out after ${opts.timeoutMs}ms` : stderr,
        timedOut,
      });
    });
  });
}

function readStdinSync() {
  try {
    return fs.readFileSync(0, 'utf-8');
  } catch {
    return '';
  }
}

export function parseArgs(argv) {
  const args = Array.isArray(argv) ? [...argv] : [];
  if (args.length === 0) {
    return { command: 'help', subcommand: '', positionals: [], flags: {} };
  }

  let idx = 0;
  let command = 'list';
  let subcommand = '';
  const first = args[0].trim().toLowerCase();

  if (!first.startsWith('-')) {
    if (
      [
        'list',
        'devices',
        'acquire',
        'release',
        'force-release',
        'lease',
        'enable',
        'pause',
        'disable',
        'gc',
        'hosts',
        'config',
        'help',
      ].includes(first)
    ) {
      command = first === 'devices' ? 'list' : first;
      idx = 1;
      if (
        ['lease', 'hosts', 'config'].includes(command) &&
        args[idx] &&
        !args[idx].startsWith('-')
      ) {
        subcommand = args[idx].trim().toLowerCase();
        idx += 1;
      }
    }
  }

  const boolFlags = new Set([
    'help',
    'json',
    'only-free',
    'include-auto',
    'include-disabled',
    'allow-physical',
    'no-allow-physical',
    'allow-partial',
    'schema',
    'stdin',
    'if-exists',
    'external-only',
    'lease-only',
    'restart-daemon',
    'stale-external',
  ]);

  const flags = {};
  const positionals = [];

  for (; idx < args.length; idx += 1) {
    const token = args[idx];
    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }
    if (token.startsWith('--')) {
      const body = token.slice(2);
      const eq = body.indexOf('=');
      if (eq > 0) {
        const key = body.slice(0, eq);
        const val = body.slice(eq + 1);
        flags[key] = boolFlags.has(key) ? toBool(val, true) : val;
      } else if (boolFlags.has(body)) {
        flags[body] = true;
      } else {
        flags[body] = args[idx + 1] ?? '';
        idx += 1;
      }
      continue;
    }
    positionals.push(token);
  }

  if (flags.help) command = 'help';
  return { command, subcommand, positionals, flags };
}

export function applyDeviceSettings(devices, config, { includeDisabled = false } = {}) {
  const out = [];
  for (const dev of devices || []) {
    const setting = resolveDeviceAvailability(dev.key, config);
    if (!includeDisabled && setting.status === 'disabled') {
      continue;
    }
    out.push({
      ...dev,
      availability: setting.status,
      alias: setting.alias,
      pauseReason: setting.reason,
    });
  }
  return out;
}

export function enrichDevicesWithLeases(devices, leases) {
  const { busyByDeviceKey } = buildBusyMaps(leases);
  return (devices || []).map((dev) => {
    const lease = busyByDeviceKey.get(dev.key) || null;
    const externalBusy = Boolean(dev.externalBusy);
    return {
      ...dev,
      busy: Boolean(lease || externalBusy),
      externalBusy,
      externalSession: dev.externalSession || '',
      externalStateDir: dev.externalStateDir || '',
      externalPid: dev.externalPid || null,
      externalWorkspace: dev.externalWorkspace || '',
      externalStartTime: dev.externalStartTime || '',
      leaseId: lease?.leaseId || '',
      ownerLabel: lease?.ownerLabel || dev.externalOwnerLabel || '',
      ownerPid: lease?.ownerPid || null,
      leasedSince: lease?.createdAt || '',
    };
  });
}

export function formatDeviceOptions(enrichedDevices, { includeAuto = false } = {}) {
  const availabilityOrder = (d) => {
    if (d.availability === 'disabled') return 3;
    if (d.availability === 'paused') return 2;
    if (d.busy) return 1;
    return 0;
  };
  const sorted = [...(enrichedDevices || [])].sort((a, b) => {
    if (a.hostId !== b.hostId) {
      if (a.hostId === 'local') return -1;
      if (b.hostId === 'local') return 1;
      return a.hostId.localeCompare(b.hostId);
    }
    if (a.platform !== b.platform) return a.platform === 'ios' ? -1 : 1;
    const oa = availabilityOrder(a);
    const ob = availabilityOrder(b);
    if (oa !== ob) return oa - ob;
    if (a.booted !== b.booted) return a.booted ? -1 : 1;
    return String(a.alias || a.name || a.deviceId).localeCompare(
      String(b.alias || b.name || b.deviceId)
    );
  });

  const options = [];
  if (includeAuto) {
    options.push({
      label: '自动选择空闲设备',
      value: '',
      meta: '优先已启动模拟器',
    });
  }

  // Disambiguate duplicate device names within same host
  const nameCountByHost = new Map();
  for (const dev of sorted) {
    const labelBase = dev.alias || dev.name;
    const k = `${dev.hostId}::${labelBase}`;
    nameCountByHost.set(k, (nameCountByHost.get(k) || 0) + 1);
  }

  for (const dev of sorted) {
    const platLabel = dev.platform === 'ios' ? 'iOS' : 'Android';
    const kindLabel = dev.physical ? '真机' : '模拟器';
    const osPart = dev.osVersion ? ` · ${dev.osVersion}` : '';
    const statePart = dev.booted ? '已启动' : '未启动';
    const offlinePhysical = dev.physical && !dev.booted;
    const baseName = dev.alias || dev.name;
    const isDup = (nameCountByHost.get(`${dev.hostId}::${baseName}`) || 0) > 1;
    const shortId = dev.deviceId.length > 6 ? dev.deviceId.slice(0, 4) : dev.deviceId;
    const displayName = isDup ? `${baseName} (${shortId})` : baseName;

    let badge = '空闲';
    let badgeTone = 'success';
    let disabled = false;

    if (dev.availability === 'paused') {
      badge = dev.pauseReason ? `暂不可用 · ${dev.pauseReason}` : '暂不可用';
      badgeTone = 'neutral';
      disabled = true;
    } else if (dev.availability === 'disabled') {
      badge = '已停用';
      badgeTone = 'neutral';
      disabled = true;
    } else if (dev.busy) {
      badge = dev.ownerLabel ? `占用中 · ${dev.ownerLabel}` : '占用中';
      badgeTone = 'warning';
      disabled = true;
    } else if (offlinePhysical) {
      badge = '未连接';
      badgeTone = 'neutral';
      disabled = true;
    }

    const hostGroup = `${dev.hostLabel} (${dev.hostId})`;
    options.push({
      value: dev.key,
      label: `${displayName}${osPart}`,
      group: hostGroup,
      groupPath: [hostGroup, platLabel],
      meta: `${kindLabel} · ${statePart}`,
      badge,
      badgeTone,
      disabled,
    });
  }

  return options;
}

function splitDeviceList(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((s) => String(s || '').trim()).filter(Boolean);
  }
  return String(raw)
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export async function main(argv, deps = {}) {
  const fsImpl = deps.fs || fs;
  const env = deps.env || process.env;
  const homeDir = deps.homeDir || os.homedir();
  const configPath = deps.configPath || getConfigPath(env, homeDir);
  const leasesPath = deps.leasesPath || getLeasesPath(env, homeDir, configPath);
  const execCmd = deps.execCmd || defaultExecCmd;
  const checkPidAlive = deps.checkPidAlive || isProcessAlive;
  const nowMs = typeof deps.nowMs === 'function' ? deps.nowMs() : deps.nowMs ?? Date.now();
  const stdoutWrite = deps.stdoutWrite || ((s) => process.stdout.write(s));
  const stderrWrite = deps.stderrWrite || ((s) => process.stderr.write(s));
  const commonOpts = { env, homeDir, configPath, fs: fsImpl };

  const parsed = parseArgs(argv);

  if (parsed.command === 'help') {
    stdoutWrite(formatHelp());
    return 0;
  }

  if (parsed.command === 'config') {
    const sub = parsed.subcommand || 'show';
    if (sub === 'path') {
      stdoutWrite(`${configPath}\n`);
      return 0;
    }
    if (sub === 'show') {
      const loaded = readConfig(commonOpts);
      stdoutWrite(`${JSON.stringify({ ...loaded, leasesPath }, null, 2)}\n`);
      return 0;
    }
    if (sub === 'read-form') {
      const includeSchema = Boolean(parsed.flags.schema);
      let discoveredDevices = [];
      if (includeSchema && !deps.skipDiscoveryInConfigForm) {
        try {
          const { config } = readConfig(commonOpts);
          const scan = await discoverAllDevices(config, { platform: 'auto', execCmd });
          discoveredDevices = scan.devices || [];
        } catch {
          discoveredDevices = [];
        }
      }
      const form = readConfigForm({
        ...commonOpts,
        includeSchema,
        discoveredDevices,
      });
      stdoutWrite(`${JSON.stringify(form, null, 2)}\n`);
      return 0;
    }
    if (sub === 'write-form') {
      let payload = {};
      if (parsed.flags.stdin) {
        const raw = typeof deps.stdinText === 'string' ? deps.stdinText : readStdinSync();
        try {
          payload = raw.trim() ? JSON.parse(raw) : {};
        } catch (err) {
          stderrWrite(`解析配置 JSON 失败: ${err instanceof Error ? err.message : String(err)}\n`);
          return 1;
        }
      }
      const saved = writeConfigForm(payload, commonOpts);
      stdoutWrite(`${JSON.stringify({ ok: true, path: saved.path, config: saved.config }, null, 2)}\n`);
      return 0;
    }
    stderrWrite(`未知的 config 子命令: "${sub}"\n`);
    return 1;
  }

  if (parsed.command === 'hosts') {
    const sub = parsed.subcommand || 'list';
    const { config } = readConfig(commonOpts);
    if (sub === 'list') {
      stdoutWrite(`${JSON.stringify({ hosts: config.hosts }, null, 2)}\n`);
      return 0;
    }
    if (sub === 'add') {
      const id = String(parsed.flags.id || parsed.positionals[0] || '').trim();
      const sshTarget = String(parsed.flags.ssh || parsed.flags['ssh-target'] || '').trim();
      const label = String(parsed.flags.label || id).trim();
      const t3HostId = String(parsed.flags['t3-host'] || id).trim();
      const norm = normalizeHost({ id, kind: 'ssh', sshTarget, label, t3HostId, enabled: true });
      if (!norm) {
        stderrWrite('需要有效的 --id <hostId> 与 --ssh <user@host>\n');
        return 1;
      }
      const nextHosts = [...config.hosts.filter((h) => h.id !== norm.id), norm];
      const saved = writeConfig({ ...config, hosts: nextHosts }, commonOpts);
      stdoutWrite(`${JSON.stringify({ ok: true, host: norm, hosts: saved.config.hosts }, null, 2)}\n`);
      return 0;
    }
    if (sub === 'remove' || sub === 'rm') {
      const id = String(parsed.flags.id || parsed.positionals[0] || '').trim();
      if (!id || id === 'local') {
        stderrWrite('请提供非 local 的 hostId\n');
        return 1;
      }
      const nextHosts = config.hosts.filter((h) => h.id !== id);
      const saved = writeConfig({ ...config, hosts: nextHosts }, commonOpts);
      stdoutWrite(`${JSON.stringify({ ok: true, removed: id, hosts: saved.config.hosts }, null, 2)}\n`);
      return 0;
    }
    stderrWrite(`未知的 hosts 子命令: "${sub}"\n`);
    return 1;
  }

  if (parsed.command === 'enable' || parsed.command === 'pause' || parsed.command === 'disable') {
    const targetKey = String(parsed.flags.device || parsed.positionals[0] || '').trim();
    if (!targetKey) {
      stderrWrite(`缺少设备标识（如 local/UDID 或 macmini/UDID）\n`);
      return 1;
    }
    const { config } = readConfig(commonOpts);
    const nextStatus =
      parsed.command === 'enable'
        ? 'enabled'
        : parsed.command === 'pause'
          ? 'paused'
          : 'disabled';
    const prev = config.deviceSettings?.[targetKey] || {};
    const alias =
      parsed.flags.alias !== undefined ? String(parsed.flags.alias).trim() : prev.alias || '';
    const reason =
      nextStatus === 'paused'
        ? String(parsed.flags.reason ?? prev.reason ?? '').trim()
        : '';
    const nextDeviceSettings = {
      ...(config.deviceSettings || {}),
      [targetKey]: {
        status: nextStatus,
        ...(alias ? { alias } : {}),
        ...(reason ? { reason } : {}),
      },
    };
    const saved = writeConfig({ ...config, deviceSettings: nextDeviceSettings }, commonOpts);
    stdoutWrite(
      `${JSON.stringify(
        {
          ok: true,
          device: targetKey,
          setting: saved.config.deviceSettings[targetKey],
        },
        null,
        2
      )}\n`
    );
    return 0;
  }

  if (parsed.command === 'gc') {
    const res = listActiveLeases(leasesPath, { fs: fsImpl, nowMs, checkPidAlive });
    const out = { ok: true, activeCount: res.leases.length, expired: res.expired };
    if (parsed.flags['stale-external']) {
      const { config } = readConfig(commonOpts);
      const hostId = String(parsed.flags.host || '').trim();
      out.externalGc = await gcStaleExternalClaims(config, {
        hostId,
        execCmd,
        sshTimeoutSec: config.sshTimeoutSec || 5,
      });
    }
    stdoutWrite(`${JSON.stringify(out, null, 2)}\n`);
    return 0;
  }

  if (parsed.command === 'lease') {
    const sub = parsed.subcommand || 'list';
    if (sub === 'show') {
      const leaseId = String(parsed.flags.lease || parsed.positionals[0] || '').trim();
      if (!leaseId) {
        stderrWrite('缺少 --lease <leaseId>\n');
        return 1;
      }
      const lease = getLeaseById(leasesPath, leaseId, { fs: fsImpl, nowMs, checkPidAlive });
      if (!lease) {
        stdoutWrite(`${JSON.stringify({ ok: false, found: false, leaseId }, null, 2)}\n`);
        return 1;
      }
      stdoutWrite(`${JSON.stringify({ ok: true, found: true, lease }, null, 2)}\n`);
      return 0;
    }
    const res = listActiveLeases(leasesPath, { fs: fsImpl, nowMs, checkPidAlive });
    stdoutWrite(`${JSON.stringify({ ok: true, leases: res.leases, expired: res.expired }, null, 2)}\n`);
    return 0;
  }

  if (parsed.command === 'release') {
    const leaseId = String(parsed.flags.lease || parsed.positionals[0] || '').trim();
    const res = releaseLeaseAtomic(leasesPath, leaseId, { fs: fsImpl, nowMs, checkPidAlive });
    stdoutWrite(`${JSON.stringify(res, null, 2)}\n`);
    return res.ok ? 0 : 1;
  }

  if (parsed.command === 'force-release') {
    const target = String(parsed.flags.device || parsed.positionals[0] || '').trim();
    if (!target) {
      const errRes = { ok: false, error: '缺少 --device <hostId/deviceId>' };
      stdoutWrite(`${JSON.stringify(errRes, null, 2)}\n`);
      return 1;
    }

    const externalOnly = Boolean(parsed.flags['external-only']);
    const leaseOnly = Boolean(parsed.flags['lease-only']);
    const allowRestartDaemon = Boolean(parsed.flags['restart-daemon']);

    const leaseRes = externalOnly
      ? { ok: true, target, releasedCount: 0, affectedLeases: [], skipped: true }
      : forceReleaseDeviceAtomic(leasesPath, target, { fs: fsImpl, nowMs, checkPidAlive });

    let externalRelease = null;
    if (!leaseOnly) {
      const { config } = readConfig(commonOpts);
      const slashIdx = target.indexOf('/');
      const targetHostId = slashIdx > 0 ? target.slice(0, slashIdx) : '';
      const targetDeviceId = slashIdx > 0 ? target.slice(slashIdx + 1) : target;
      const { devices } = await discoverAllDevices(config, {
        platform: 'auto',
        hostId: targetHostId,
        execCmd,
      });
      const hit = devices.find(
        (d) => d.key === target || d.deviceId === targetDeviceId || d.deviceId === target
      );
      if (hit?.externalBusy) {
        const host = (config.hosts || []).find((h) => h.id === hit.hostId) || {
          id: hit.hostId || 'local',
          kind: hit.hostKind || 'local',
          sshTarget: hit.sshTarget || '',
        };
        externalRelease = await releaseExternalDeviceClaim(
          host,
          {
            deviceId: hit.deviceId,
            session: hit.externalSession || '',
            stateDir: hit.externalStateDir || '',
            pid: hit.externalPid || null,
          },
          {
            execCmd,
            sshTimeoutSec: config.sshTimeoutSec || 5,
            allowRestartDaemon,
          }
        );
      } else {
        externalRelease = { ok: true, released: false, found: false, reason: 'no-external-claim' };
      }
    }

    const overallOk = Boolean(leaseRes.ok && (!externalRelease || externalRelease.ok));
    const combined = {
      ...leaseRes,
      ok: overallOk,
      ...(externalRelease ? { externalRelease } : {}),
      ...(!overallOk && externalRelease?.error && !leaseRes.error
        ? { error: externalRelease.error }
        : {}),
    };
    stdoutWrite(`${JSON.stringify(combined, null, 2)}\n`);
    return overallOk ? 0 : 1;
  }

  if (parsed.command === 'list') {
    const { config } = readConfig(commonOpts);
    const platform = normalizePlatform(parsed.flags.platform, 'auto');
    const hostId = String(parsed.flags.host || '').trim();
    const format = String(parsed.flags.format || 'json').trim().toLowerCase();
    const onlyFree = Boolean(parsed.flags['only-free']);
    const includeAuto = Boolean(parsed.flags['include-auto']);

    const [{ hosts, devices }, { leases }] = await Promise.all([
      discoverAllDevices(config, { platform, hostId, execCmd }),
      Promise.resolve(listActiveLeases(leasesPath, { fs: fsImpl, nowMs, checkPidAlive })),
    ]);

    const includeDisabled = Boolean(parsed.flags['include-disabled']);
    const withSettings = applyDeviceSettings(devices, config, { includeDisabled });
    let enriched = enrichDevicesWithLeases(withSettings, leases);
    if (onlyFree) {
      enriched = enriched.filter(
        (d) => d.availability === 'enabled' && !d.busy && (!d.physical || d.booted)
      );
    }

    if (format === 'options') {
      const options = formatDeviceOptions(enriched, { includeAuto });
      stdoutWrite(`${JSON.stringify(options)}\n`);
      return 0;
    }

    if (format === 'text') {
      for (const d of enriched) {
        const status =
          d.availability === 'paused'
            ? `PAUSED(${d.pauseReason || '暂不可用'})`
            : d.availability === 'disabled'
              ? 'DISABLED'
              : d.busy
                ? `BUSY(${d.ownerLabel})`
                : 'FREE';
        stdoutWrite(
          `${d.key}\t${d.platform}\t${d.physical ? 'physical' : 'sim'}\t${
            d.booted ? 'booted' : 'shutdown'
          }\t${status}\t${d.alias || d.name}\n`
        );
      }
      return 0;
    }

    stdoutWrite(
      `${JSON.stringify(
        {
          ok: true,
          platform,
          hosts,
          defaultDevicePolicy: config.defaultDevicePolicy,
          totalCount: enriched.length,
          enabledCount: enriched.filter((d) => d.availability === 'enabled').length,
          pausedCount: enriched.filter((d) => d.availability === 'paused').length,
          freeCount: enriched.filter((d) => d.availability === 'enabled' && !d.busy).length,
          busyCount: enriched.filter((d) => d.busy).length,
          devices: enriched,
        },
        null,
        2
      )}\n`
    );
    return 0;
  }

  if (parsed.command === 'acquire') {
    const { config } = readConfig(commonOpts);
    const platform = normalizePlatform(parsed.flags.platform, 'auto');
    const hostId = String(parsed.flags.host || '').trim();
    const requestedDevices = splitDeviceList(parsed.flags.devices || parsed.flags.device);
    const countRaw = Number(parsed.flags.count);
    const count = Number.isFinite(countRaw) && countRaw >= 1 ? Math.floor(countRaw) : 1;
    const allowPhysical = parsed.flags['no-allow-physical']
      ? false
      : parsed.flags['allow-physical']
        ? true
        : undefined;
    const ownerPidRaw = Number(parsed.flags['owner-pid']);
    const ownerPid = Number.isInteger(ownerPidRaw) && ownerPidRaw > 1 ? ownerPidRaw : process.ppid || process.pid;
    const ownerLabel = String(parsed.flags['owner-label'] || '').trim();
    const ttlMinutes = Number(parsed.flags['ttl-minutes']) || 0;
    const accountMode = String(parsed.flags['account-mode'] || 'auto').trim().toLowerCase();

    const { devices } = await discoverAllDevices(config, {
      platform: requestedDevices.length > 0 ? 'auto' : platform,
      hostId,
      execCmd,
    });
    const devicesWithSettings = applyDeviceSettings(devices, config, { includeDisabled: true });

    const res = acquireDevicesAtomic(leasesPath, devicesWithSettings, config, {
      requestedDevices,
      count,
      platform,
      allowPhysical,
      ownerPid,
      ownerLabel,
      ttlMinutes,
      accountMode,
      allowPartial: Boolean(parsed.flags['allow-partial']),
      nowMs,
      checkPidAlive,
      fs: fsImpl,
    });

    stdoutWrite(`${JSON.stringify(res, null, 2)}\n`);
    if (!res.ok) {
      stderrWrite(`[device-pool] ${res.error}\n`);
      return 1;
    }
    return 0;
  }

  stderrWrite(`未知命令: "${parsed.command}"\n\n${formatHelp()}`);
  return 1;
}
