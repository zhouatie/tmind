import { normalizePlatform } from './config.mjs';

export function makeDeviceKey(hostId, deviceId) {
  const h = String(hostId || 'local').trim() || 'local';
  const d = String(deviceId || '').trim();
  if (!d) return '';
  return `${h}/${d}`;
}

export function parseDeviceKey(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return { hostId: '', deviceId: '' };
  const slashIdx = trimmed.indexOf('/');
  if (slashIdx > 0) {
    return {
      hostId: trimmed.slice(0, slashIdx).trim(),
      deviceId: trimmed.slice(slashIdx + 1).trim(),
    };
  }
  return { hostId: '', deviceId: trimmed };
}

export function parseSimctlDevicesJson(rawOutput) {
  if (typeof rawOutput !== 'string' || !rawOutput.trim()) {
    return [];
  }
  let parsed;
  try {
    parsed = JSON.parse(rawOutput);
  } catch {
    return [];
  }
  const devicesMap = parsed?.devices;
  if (!devicesMap || typeof devicesMap !== 'object') {
    return [];
  }
  const out = [];
  for (const [runtimeKey, list] of Object.entries(devicesMap)) {
    if (!Array.isArray(list)) continue;
    const lowerKey = runtimeKey.toLowerCase();
    if (!lowerKey.includes('ios')) continue;
    const osMatch = runtimeKey.match(/iOS[-.](\d+)[-.](\d+)/i);
    const osVersion = osMatch ? `iOS ${osMatch[1]}.${osMatch[2]}` : '';
    for (const dev of list) {
      if (!dev || typeof dev !== 'object') continue;
      if (dev.isAvailable === false) continue;
      const id = String(dev.udid || '').trim();
      const name = String(dev.name || id).trim();
      if (!id) continue;
      const state = String(dev.state || '').trim();
      out.push({
        deviceId: id,
        name,
        platform: 'ios',
        kind: 'simulator',
        physical: false,
        booted: state.toLowerCase() === 'booted',
        state: state || 'Shutdown',
        osVersion,
      });
    }
  }
  return out;
}

export function parseAdbDevicesOutput(rawOutput) {
  if (typeof rawOutput !== 'string' || !rawOutput.trim()) {
    return [];
  }
  const out = [];
  for (const line of rawOutput.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('List of devices') || trimmed.startsWith('*')) {
      continue;
    }
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) continue;
    const id = parts[0];
    const state = parts[1];
    if (state === 'offline' || state === 'unauthorized') continue;
    const attrs = {};
    for (const token of parts.slice(2)) {
      const idx = token.indexOf(':');
      if (idx > 0) {
        attrs[token.slice(0, idx)] = token.slice(idx + 1);
      }
    }
    const isEmulator = id.startsWith('emulator-');
    const model = attrs.model ? attrs.model.replace(/_/g, ' ') : '';
    out.push({
      deviceId: id,
      name: model || id,
      platform: 'android',
      kind: isEmulator ? 'emulator' : 'device',
      physical: !isEmulator,
      booted: state === 'device',
      state,
      osVersion: '',
    });
  }
  return out;
}

export function parseAndroidAvdsOutput(rawOutput) {
  if (typeof rawOutput !== 'string' || !rawOutput.trim()) {
    return [];
  }
  const out = [];
  for (const line of rawOutput.split(/\r?\n/)) {
    const name = line.trim();
    if (!name || name.startsWith('INFO') || name.startsWith('WARNING')) continue;
    out.push({
      deviceId: name,
      name,
      platform: 'android',
      kind: 'emulator',
      physical: false,
      booted: false,
      state: 'Shutdown',
      osVersion: '',
    });
  }
  return out;
}

export function parseIosPhysicalDevicesOutput(rawOutput) {
  if (typeof rawOutput !== 'string' || !rawOutput.trim()) {
    return [];
  }
  const out = [];
  const seen = new Set();
  for (const line of rawOutput.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Match lines from `xcrun xctrace list devices` like:
    // "iPhone 16 Pro (18.2) (00008130-001234567890001E)"
    // Exclude simulators and Macs
    if (/simulator/i.test(trimmed)) continue;
    const m = trimmed.match(/^(.+?)\s+\(([\d.]+)\)\s+\(([0-9A-Fa-f-]{20,})\)$/);
    if (!m) continue;
    const name = m[1].trim();
    const version = m[2].trim();
    const udid = m[3].trim();
    // Skip Mac entries (UUIDs with standard 8-4-4-4-12 format on Mac host line)
    if (/macbook|imac|mac mini|mac studio|mac pro/i.test(name)) continue;
    if (seen.has(udid)) continue;
    seen.add(udid);
    out.push({
      deviceId: udid,
      name,
      platform: 'ios',
      kind: 'device',
      physical: true,
      booted: true,
      state: 'Connected',
      osVersion: `iOS ${version}`,
    });
  }
  return out;
}

export function parseExternalDeviceClaimsJson(rawOutput) {
  const claimsByDeviceId = new Map();
  if (typeof rawOutput !== 'string' || !rawOutput.trim()) {
    return claimsByDeviceId;
  }
  const trimmed = rawOutput.trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start < 0 || end <= start) return claimsByDeviceId;

  let parsed;
  try {
    parsed = JSON.parse(trimmed.slice(start, end + 1));
  } catch {
    return claimsByDeviceId;
  }

  const data = parsed?.data && typeof parsed.data === 'object' ? parsed.data : parsed;
  const claims = Array.isArray(data?.claims) ? data.claims : [];
  for (const claim of claims) {
    if (!claim || typeof claim !== 'object') continue;
    if (claim.classification && claim.classification !== 'live') continue;
    const deviceId = String(claim.device?.id || '').trim();
    if (!deviceId) continue;
    const session = String(claim.owner?.session || '').trim();
    const workspace = String(claim.owner?.workspace || '').trim();
    const wsName = workspace ? workspace.split('/').filter(Boolean).pop() || '' : '';
    const ownerLabel = session
      ? `外部会话 ${session}${wsName ? ` (${wsName})` : ''}`
      : '外部会话占用';
    claimsByDeviceId.set(deviceId, {
      session,
      workspace,
      pid: claim.owner?.pid || null,
      ownerLabel,
    });
  }

  const devices = Array.isArray(data?.devices) ? data.devices : [];
  for (const dev of devices) {
    if (!dev || typeof dev !== 'object') continue;
    if (dev.acquirable !== false) continue;
    const deviceId = String(dev.device?.id || '').trim();
    if (!deviceId || claimsByDeviceId.has(deviceId)) continue;
    const session = String(dev.owner?.session || '').trim();
    const workspace = String(dev.owner?.workspace || '').trim();
    const wsName = workspace ? workspace.split('/').filter(Boolean).pop() || '' : '';
    const ownerLabel = session
      ? `外部会话 ${session}${wsName ? ` (${wsName})` : ''}`
      : dev.blockedBy || '外部会话占用';
    claimsByDeviceId.set(deviceId, {
      session,
      workspace,
      pid: dev.owner?.pid || null,
      ownerLabel,
    });
  }

  return claimsByDeviceId;
}

function mergeHostDevices(
  host,
  { simctlRaw = '', xctraceRaw = '', adbRaw = '', avdRaw = '', claimsRaw = '' }
) {
  const list = [];
  const seenIds = new Set();
  const externalClaims = parseExternalDeviceClaimsJson(claimsRaw);

  const pushDev = (dev) => {
    if (!dev || !dev.deviceId || seenIds.has(dev.deviceId)) return;
    seenIds.add(dev.deviceId);
    const ext = externalClaims.get(dev.deviceId) || null;
    list.push({
      ...dev,
      key: makeDeviceKey(host.id, dev.deviceId),
      hostId: host.id,
      t3HostId: host.t3HostId || host.id,
      hostLabel: host.label || host.id,
      hostKind: host.kind || 'local',
      sshTarget: host.sshTarget || '',
      ...(ext
        ? {
            externalBusy: true,
            externalSession: ext.session,
            externalOwnerLabel: ext.ownerLabel,
          }
        : {}),
    });
  };

  for (const dev of parseSimctlDevicesJson(simctlRaw)) {
    pushDev(dev);
  }
  for (const dev of parseIosPhysicalDevicesOutput(xctraceRaw)) {
    // Only include connected physical iOS devices not already listed as simulator
    pushDev(dev);
  }
  const runningAndroid = parseAdbDevicesOutput(adbRaw);
  for (const dev of runningAndroid) {
    pushDev(dev);
  }
  for (const avd of parseAndroidAvdsOutput(avdRaw)) {
    pushDev(avd);
  }

  return list;
}

const EXTRA_PATH_PREFIX =
  'export PATH="$HOME/.local/bin:$HOME/Library/Android/sdk/platform-tools:$HOME/Library/Android/sdk/emulator:$HOME/Android/Sdk/platform-tools:$HOME/Android/Sdk/emulator:/opt/homebrew/bin:/usr/local/bin:$PATH"';

const REMOTE_SCAN_SCRIPT = [
  EXTRA_PATH_PREFIX,
  'printf "___SIMCTL___\\n"',
  '(xcrun simctl list devices available --json 2>/dev/null || true)',
  'printf "\\n___XCTRACE___\\n"',
  '(xcrun xctrace list devices 2>/dev/null | sed -n "/== Devices ==/,/== Simulators ==/p" || true)',
  'printf "\\n___ADB___\\n"',
  '(adb devices -l 2>/dev/null || true)',
  'printf "\\n___AVD___\\n"',
  '(emulator -list-avds 2>/dev/null || true)',
  'printf "\\n___CLAIMS___\\n"',
  '((raven device device status --json 2>/dev/null || agent-device device status --json 2>/dev/null) || true)',
  'printf "\\n___END___\\n"',
].join('; ');

export function parseBatchedScanOutput(rawOutput) {
  const text = String(rawOutput || '');
  const extract = (startMarker, endMarkers) => {
    const startIdx = text.indexOf(startMarker);
    if (startIdx < 0) return '';
    const from = startIdx + startMarker.length;
    const markers = Array.isArray(endMarkers) ? endMarkers : endMarkers ? [endMarkers] : [];
    let endIdx = text.length;
    for (const marker of markers) {
      const idx = text.indexOf(marker, from);
      if (idx >= 0 && idx < endIdx) endIdx = idx;
    }
    return text.slice(from, endIdx).trim();
  };
  return {
    simctlRaw: extract('___SIMCTL___', '___XCTRACE___'),
    xctraceRaw: extract('___XCTRACE___', '___ADB___'),
    adbRaw: extract('___ADB___', '___AVD___'),
    avdRaw: extract('___AVD___', ['___CLAIMS___', '___END___']),
    claimsRaw: extract('___CLAIMS___', '___END___'),
  };
}

function buildLocalEnvWithSdk(baseEnv = process.env) {
  const home = baseEnv.HOME || process.env.HOME || '';
  const extras = [
    home ? `${home}/.local/bin` : '',
    home ? `${home}/Library/Android/sdk/platform-tools` : '',
    home ? `${home}/Library/Android/sdk/emulator` : '',
    home ? `${home}/Android/Sdk/platform-tools` : '',
    home ? `${home}/Android/Sdk/emulator` : '',
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ].filter(Boolean);
  const current = baseEnv.PATH || '';
  return {
    ...baseEnv,
    PATH: [...extras, current].filter(Boolean).join(':'),
  };
}

async function discoverLocalHost(host, { platform = 'auto', execCmd }) {
  const norm = normalizePlatform(platform, 'auto');
  const localEnv = buildLocalEnvWithSdk(process.env);
  let simctlRaw = '';
  let xctraceRaw = '';
  let adbRaw = '';
  let avdRaw = '';
  let claimsRaw = '';

  const tasks = [];
  if (norm === 'auto' || norm === 'ios') {
    tasks.push(
      execCmd('xcrun', ['simctl', 'list', 'devices', 'available', '--json'], {
        env: localEnv,
        timeoutMs: 8000,
      })
        .then((r) => {
          if (r.code === 0) simctlRaw = r.stdout;
        })
        .catch(() => {})
    );
    tasks.push(
      execCmd('xcrun', ['xctrace', 'list', 'devices'], {
        env: localEnv,
        timeoutMs: 6000,
      })
        .then((r) => {
          if (r.code === 0) {
            const idx = r.stdout.indexOf('== Simulators ==');
            xctraceRaw = idx >= 0 ? r.stdout.slice(0, idx) : r.stdout;
          }
        })
        .catch(() => {})
    );
  }
  if (norm === 'auto' || norm === 'android') {
    tasks.push(
      execCmd('adb', ['devices', '-l'], { env: localEnv, timeoutMs: 6000 })
        .then((r) => {
          if (r.code === 0) adbRaw = r.stdout;
        })
        .catch(() => {})
    );
    tasks.push(
      execCmd('emulator', ['-list-avds'], { env: localEnv, timeoutMs: 6000 })
        .then((r) => {
          if (r.code === 0) avdRaw = r.stdout;
        })
        .catch(() => {})
    );
  }
  tasks.push(
    execCmd('raven', ['device', 'device', 'status', '--json'], {
      env: localEnv,
      timeoutMs: 4000,
    })
      .then(async (r) => {
        if (r.code === 0 && r.stdout.trim()) {
          claimsRaw = r.stdout;
          return;
        }
        const fallback = await execCmd('agent-device', ['device', 'status', '--json'], {
          env: localEnv,
          timeoutMs: 4000,
        });
        if (fallback.code === 0 && fallback.stdout.trim()) {
          claimsRaw = fallback.stdout;
        }
      })
      .catch(() => {})
  );
  await Promise.all(tasks);

  return {
    host: { ...host, status: 'ready' },
    devices: mergeHostDevices(host, { simctlRaw, xctraceRaw, adbRaw, avdRaw, claimsRaw }),
  };
}

async function discoverSshHost(host, { sshTimeoutSec = 5, execCmd }) {
  try {
    const res = await execCmd(
      'ssh',
      [
        '-o',
        'BatchMode=yes',
        '-o',
        `ConnectTimeout=${Math.max(2, Number(sshTimeoutSec) || 5)}`,
        '-o',
        'StrictHostKeyChecking=accept-new',
        host.sshTarget,
        `sh -lc '${REMOTE_SCAN_SCRIPT.replace(/'/g, "'\\''")}'`,
      ],
      { timeoutMs: (Math.max(2, Number(sshTimeoutSec) || 5) + 5) * 1000 }
    );
    if (res.code !== 0) {
      return {
        host: {
          ...host,
          status: 'offline',
          error: (res.stderr || res.stdout || `ssh exit ${res.code}`).trim().slice(0, 200),
        },
        devices: [],
      };
    }
    const sections = parseBatchedScanOutput(res.stdout);
    return {
      host: { ...host, status: 'ready' },
      devices: mergeHostDevices(host, sections),
    };
  } catch (err) {
    return {
      host: {
        ...host,
        status: 'offline',
        error: err instanceof Error ? err.message : String(err),
      },
      devices: [],
    };
  }
}

export async function discoverAllDevices(
  config,
  { platform = 'auto', hostId = '', execCmd } = {}
) {
  const normPlatform = normalizePlatform(platform, 'auto');
  const enabledHosts = (config.hosts || []).filter((h) => {
    if (!h || h.enabled === false) return false;
    if (hostId && h.id !== hostId) return false;
    return true;
  });

  const results = await Promise.all(
    enabledHosts.map((host) =>
      host.kind === 'local'
        ? discoverLocalHost(host, { platform: normPlatform, execCmd })
        : discoverSshHost(host, {
            sshTimeoutSec: config.sshTimeoutSec || 5,
            execCmd,
          })
    )
  );

  const hosts = results.map((r) => r.host);
  const devices = [];
  for (const r of results) {
    for (const d of r.devices) {
      if (normPlatform !== 'auto' && d.platform !== normPlatform) continue;
      devices.push(d);
    }
  }

  return { hosts, devices };
}
