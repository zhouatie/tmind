export function parseAdbDevices(rawOutput) {
  if (typeof rawOutput !== 'string' || !rawOutput.trim()) {
    return [];
  }
  const devices = [];
  const lines = rawOutput.split(/\r?\n/);
  for (const line of lines) {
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
      const colonIdx = token.indexOf(':');
      if (colonIdx > 0) {
        attrs[token.slice(0, colonIdx)] = token.slice(colonIdx + 1);
      }
    }
    const isEmulator = id.startsWith('emulator-');
    devices.push({
      id,
      platform: 'android',
      state,
      online: state === 'device',
      kind: isEmulator ? 'emulator' : 'device',
      model: attrs.model ? attrs.model.replace(/_/g, ' ') : '',
      product: attrs.product || '',
      device: attrs.device || '',
    });
  }
  return devices;
}

export async function listAndroidDevices(deps = {}) {
  const execCmd = deps.execCmd;
  if (!execCmd) return [];
  try {
    const res = await execCmd('adb', ['devices', '-l'], {
      allowNonZero: true,
      timeoutMs: 8000,
    });
    if (res.exitCode !== 0) {
      return [];
    }
    return parseAdbDevices(res.stdout);
  } catch {
    return [];
  }
}

export function formatDeviceOptions(devices, { includeAuto = true } = {}) {
  const options = [];
  if (includeAuto) {
    options.push({
      label: '自动选择（首个在线设备）',
      value: '',
    });
  }
  const sorted = [...(devices || [])].sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    if (a.kind !== b.kind) return a.kind === 'device' ? -1 : 1;
    return a.id.localeCompare(b.id);
  });

  for (const dev of sorted) {
    const kindLabel = dev.kind === 'emulator' ? '模拟器' : '真机';
    const modelPart = dev.model ? ` · ${dev.model}` : '';
    const statePart = dev.online ? '' : ` [${dev.state}]`;
    options.push({
      label: `${dev.id}（${kindLabel}${modelPart}）${statePart}`,
      value: dev.id,
    });
  }
  return options;
}
