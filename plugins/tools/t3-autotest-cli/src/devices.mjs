import { normalizePlatform } from './config.mjs';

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
    // Focus on iOS simulators (skip watchOS / tvOS / visionOS unless iOS)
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
        id,
        name,
        platform: 'ios',
        kind: 'simulator',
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
      id,
      name: model || id,
      platform: 'android',
      kind: isEmulator ? 'emulator' : 'device',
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
      id: name,
      name,
      platform: 'android',
      kind: 'emulator',
      booted: false,
      state: 'Shutdown',
      osVersion: '',
    });
  }
  return out;
}

export async function listAvailableDevices({ platform = 'auto' } = {}, deps = {}) {
  const execCmd = deps.execCmd;
  if (typeof execCmd !== 'function') {
    return [];
  }
  const norm = normalizePlatform(platform, 'auto');
  const devices = [];

  if (norm === 'auto' || norm === 'ios') {
    try {
      const res = await execCmd('xcrun', ['simctl', 'list', 'devices', 'available', '--json'], {
        timeoutMs: 8000,
        forwardStderr: false,
      });
      if (res.code === 0) {
        devices.push(...parseSimctlDevicesJson(res.stdout));
      }
    } catch {
      // xcrun unavailable on non-macOS hosts
    }
  }

  if (norm === 'auto' || norm === 'android') {
    const runningAndroid = [];
    try {
      const res = await execCmd('adb', ['devices', '-l'], {
        timeoutMs: 8000,
        forwardStderr: false,
      });
      if (res.code === 0) {
        runningAndroid.push(...parseAdbDevicesOutput(res.stdout));
      }
    } catch {
      // adb unavailable
    }
    devices.push(...runningAndroid);

    try {
      const res = await execCmd('emulator', ['-list-avds'], {
        timeoutMs: 6000,
        forwardStderr: false,
      });
      if (res.code === 0) {
        const avds = parseAndroidAvdsOutput(res.stdout);
        const existingIds = new Set(runningAndroid.map((d) => d.id));
        for (const avd of avds) {
          if (!existingIds.has(avd.id)) {
            devices.push(avd);
          }
        }
      }
    } catch {
      // emulator binary unavailable
    }
  }

  return devices;
}

export function formatDeviceOptions(devices, { includeAuto = true, platform = 'auto' } = {}) {
  const norm = normalizePlatform(platform, 'auto');
  const filtered = (devices || []).filter((d) => {
    if (!d || typeof d !== 'object') return false;
    if (norm !== 'auto' && norm !== 'web' && d.platform !== norm) return false;
    return d.platform === 'ios' || d.platform === 'android';
  });

  const sorted = [...filtered].sort((a, b) => {
    if (a.booted !== b.booted) return a.booted ? -1 : 1;
    if (a.platform !== b.platform) return a.platform === 'ios' ? -1 : 1;
    return String(a.name || a.id).localeCompare(String(b.name || b.id));
  });

  const options = [];
  if (includeAuto) {
    options.push({
      label: '自动选择（优先已启动设备 / 由 T3 device_list 选取）',
      value: '',
    });
  }

  for (const dev of sorted) {
    const platLabel = dev.platform === 'ios' ? 'iOS' : 'Android';
    const kindLabel = dev.kind === 'device' ? '真机' : '模拟器';
    const statusLabel = dev.booted ? '已启动' : '未启动';
    const osPart = dev.osVersion ? ` · ${dev.osVersion}` : '';
    const shortId = dev.id.length > 12 ? dev.id.slice(0, 8) : dev.id;
    const idPart = dev.name && dev.name !== dev.id ? ` [${shortId}]` : '';
    options.push({
      label: `[${platLabel}] ${dev.name}${idPart}（${kindLabel}${osPart} · ${statusLabel}）`,
      value: dev.id,
    });
  }

  return options;
}

export function inferPlatformFromDeviceId(deviceId, devices = []) {
  const trimmed = String(deviceId || '').trim();
  if (!trimmed) return '';
  const hit = (devices || []).find((d) => d.id === trimmed || d.name === trimmed);
  if (hit?.platform) return hit.platform;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) {
    return 'ios';
  }
  if (/^emulator-\d+$/i.test(trimmed)) {
    return 'android';
  }
  return '';
}
