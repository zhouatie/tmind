import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const EXIT_CODES = {
  OK: 0,
  ERROR: 1,
  INVALID_INPUT: 2,
};

export const VALID_ACTIONS = new Set(['scan', 'clean']);

export const VALID_CATEGORIES = new Set([
  'app-caches',
  'dev-caches',
  'xcode-simulators',
  'downloads-installers',
]);

export const INSTALLER_EXTENSIONS = new Set([
  '.dmg',
  '.iso',
  '.pkg',
  '.apk',
  '.exe',
  '.msi',
  '.appimage',
]);

const PROTECTED_TOP_DIRS = new Set([
  'Desktop',
  'Documents',
  'Downloads',
  'Movies',
  'Music',
  'Pictures',
  'Public',
  'Applications',
  'Library',
  '.ssh',
  '.gnupg',
  '.tmind',
]);

const PROTECTED_SUBTREES = new Set([
  'Library/Application Support',
  'Library/Keychains',
  'Library/Preferences',
  'Library/Mail',
  'Library/Messages',
]);

export function formatHelp() {
  return `disk-cleanup-cli - 扫描并按分类安全清理本机缓存与安装包

用法:
  disk-cleanup-cli [选项]

选项:
  --action <scan|clean>            操作模式: scan 仅扫描预览(默认), clean 执行清理
  --categories <list>              逗号分隔分类: app-caches,dev-caches,xcode-simulators,downloads-installers
  --keep-latest-ios [true|false]   清理模拟器时保留最新 iOS 运行时 (默认 true)
  --no-keep-latest-ios             不保留任何可删除的 iOS 模拟器运行时
  --downloads-min-age-days <n>     仅匹配超过 N 天的 Downloads 安装包 (默认 0)
  --extra-paths <list>             额外清理路径 (逗号分隔，限用户目录下深度 >= 2 的安全路径)
  --home <dir>                     覆盖主目录路径 (默认 os.homedir())
  -h, --help                       显示帮助信息
`;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  const fixed = val >= 10 || idx === 0 ? val.toFixed(1) : val.toFixed(2);
  return `${fixed.replace(/\.0+$/, '')} ${units[idx]}`;
}

function parseBoolFlag(raw, defaultValue = true) {
  if (raw === undefined || raw === null || raw === '') return defaultValue;
  const norm = String(raw).trim().toLowerCase();
  if (norm === 'true' || norm === '1' || norm === 'yes') return true;
  if (norm === 'false' || norm === '0' || norm === 'no') return false;
  throw new Error(`无效的布尔参数值: ${raw}`);
}

function splitCsv(raw) {
  if (!raw) return [];
  return String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseArgs(argv) {
  const opts = {
    help: false,
    action: 'scan',
    categories: null,
    keepLatestIos: true,
    downloadsMinAgeDays: 0,
    extraPaths: [],
    homeDir: os.homedir(),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }
    if (arg === '--no-keep-latest-ios') {
      opts.keepLatestIos = false;
      continue;
    }

    const eqIdx = arg.indexOf('=');
    const key = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    const nextVal = () => {
      if (eqIdx >= 0) return arg.slice(eqIdx + 1);
      if (i + 1 >= argv.length) {
        throw new Error(`参数 ${key} 缺少值`);
      }
      i += 1;
      return argv[i];
    };

    switch (key) {
      case '--action': {
        const val = nextVal().trim().toLowerCase();
        if (!VALID_ACTIONS.has(val)) {
          throw new Error(`不支持的 --action: ${val}（可选 scan / clean）`);
        }
        opts.action = val;
        break;
      }
      case '--categories': {
        const cats = splitCsv(nextVal());
        if (cats.length === 0) {
          throw new Error('--categories 不能为空');
        }
        for (const cat of cats) {
          if (!VALID_CATEGORIES.has(cat)) {
            throw new Error(`未知清理分类: ${cat}`);
          }
        }
        opts.categories = [...new Set(cats)];
        break;
      }
      case '--keep-latest-ios': {
        opts.keepLatestIos = parseBoolFlag(nextVal(), true);
        break;
      }
      case '--downloads-min-age-days': {
        const n = Number(nextVal());
        if (!Number.isFinite(n) || n < 0) {
          throw new Error('--downloads-min-age-days 必须为非负数字');
        }
        opts.downloadsMinAgeDays = n;
        break;
      }
      case '--extra-paths': {
        opts.extraPaths = splitCsv(nextVal());
        break;
      }
      case '--home': {
        opts.homeDir = path.resolve(nextVal());
        break;
      }
      default:
        throw new Error(`未知参数: ${arg}`);
    }
  }

  if (opts.categories === null) {
    opts.categories = opts.extraPaths.length > 0 ? [] : ['app-caches'];
  }

  return opts;
}

export function expandHomePath(rawPath, homeDir) {
  if (rawPath === '~') return path.resolve(homeDir);
  if (rawPath.startsWith('~/')) {
    return path.resolve(homeDir, rawPath.slice(2));
  }
  return path.resolve(rawPath);
}

export function validateSafeUserSubpath(targetPath, homeDir) {
  const resolvedHome = path.resolve(homeDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedHome, resolvedTarget);

  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`路径必须位于用户主目录内: ${targetPath}`);
  }

  const normalizedRel = rel.split(path.sep).join('/');
  const parts = normalizedRel.split('/').filter(Boolean);
  if (parts.length < 2) {
    throw new Error(`拒绝直接操作一级主目录 (${normalizedRel}): ${targetPath}`);
  }
  if (PROTECTED_TOP_DIRS.has(parts[0]) && parts[0] !== 'Library' && parts[0] !== 'Downloads') {
    throw new Error(`受保护目录不可作为自定义清理目标: ${targetPath}`);
  }
  if (PROTECTED_SUBTREES.has(`${parts[0]}/${parts[1]}`) && parts.length < 3) {
    throw new Error(`受保护目录不可整体清理，请指定具体子目录: ${targetPath}`);
  }
  return resolvedTarget;
}

export function compareVersions(a, b) {
  const pa = String(a || '')
    .split(/[^0-9]+/)
    .filter(Boolean)
    .map(Number);
  const pb = String(b || '')
    .split(/[^0-9]+/)
    .filter(Boolean)
    .map(Number);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va !== vb) return va - vb;
  }
  return 0;
}

async function exists(p) {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

async function listDirSafe(dir) {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function measureJsFallback(targetPath) {
  let stat;
  try {
    stat = await fs.lstat(targetPath);
  } catch {
    return 0;
  }
  if (!stat.isDirectory()) return stat.size;
  let total = 0;
  const entries = await listDirSafe(targetPath);
  for (const entry of entries) {
    const full = path.join(targetPath, entry.name);
    if (entry.isDirectory()) {
      total += await measureJsFallback(full);
    } else if (!entry.isSymbolicLink()) {
      try {
        const s = await fs.lstat(full);
        total += s.size;
      } catch {
        // ignore unreadable entries
      }
    }
  }
  return total;
}

export async function measurePathBytes(targetPath, deps = {}) {
  if (!(await exists(targetPath))) return 0;
  if (deps.execCmd) {
    try {
      const res = await deps.execCmd('du', ['-sk', targetPath], { allowNonZero: true });
      const firstLine = (res.stdout || '').trim().split('\n')[0] || '';
      const kb = Number.parseInt(firstLine.split(/\s+/)[0], 10);
      if (Number.isFinite(kb) && kb >= 0) {
        return kb * 1024;
      }
    } catch {
      // fall back to JS traversal
    }
  }
  return measureJsFallback(targetPath);
}

export async function getDiskAvailableBytes(targetDir, deps = {}) {
  if (!deps.execCmd) return null;
  try {
    const res = await deps.execCmd('df', ['-k', targetDir], { allowNonZero: true });
    const lines = (res.stdout || '').trim().split('\n');
    if (lines.length < 2) return null;
    const cols = lines[lines.length - 1].trim().split(/\s+/);
    const availKb = Number.parseInt(cols[3], 10);
    return Number.isFinite(availKb) ? availKb * 1024 : null;
  } catch {
    return null;
  }
}

async function discoverAppCacheTargets(homeDir) {
  const libCaches = path.join(homeDir, 'Library', 'Caches');
  const dotCache = path.join(homeDir, '.cache');
  const targets = [];

  const exactLibCaches = [
    'Google',
    'Arc',
    'ms-playwright',
    'electron',
    'pip',
    'go-build',
    'typescript',
    'Homebrew',
    'com.figma.Desktop.ShipIt',
  ];
  for (const name of exactLibCaches) {
    targets.push({
      path: path.join(libCaches, name),
      label: `Library/Caches/${name}`,
      mode: 'remove',
    });
  }

  for (const entry of await listDirSafe(libCaches)) {
    if (entry.name.endsWith('-updater') || entry.name.endsWith('.ShipIt')) {
      const full = path.join(libCaches, entry.name);
      if (!targets.some((t) => t.path === full)) {
        targets.push({
          path: full,
          label: `Library/Caches/${entry.name}`,
          mode: 'remove',
        });
      }
    }
  }

  for (const name of ['uv', 'puppeteer', 'pip']) {
    targets.push({
      path: path.join(dotCache, name),
      label: `.cache/${name}`,
      mode: 'remove',
    });
  }

  return targets;
}

function discoverDevCacheTargets(homeDir) {
  return [
    {
      path: path.join(homeDir, 'Library', 'Caches', 'CocoaPods', 'Pods'),
      label: 'CocoaPods/Pods',
      mode: 'remove',
    },
    {
      path: path.join(homeDir, 'Library', 'Developer', 'Xcode', 'DerivedData'),
      label: 'Xcode/DerivedData',
      mode: 'emptyChildren',
    },
    {
      path: path.join(homeDir, '.gradle', 'caches'),
      label: '.gradle/caches',
      mode: 'remove',
    },
    {
      path: path.join(homeDir, '.npm', '_cacache'),
      label: '.npm/_cacache',
      mode: 'remove',
    },
    {
      path: path.join(homeDir, '.npm', '_npx'),
      label: '.npm/_npx',
      mode: 'remove',
    },
    {
      path: path.join(homeDir, '.npm', '_logs'),
      label: '.npm/_logs',
      mode: 'remove',
    },
    {
      path: path.join(homeDir, '.npm', '_prebuilds'),
      label: '.npm/_prebuilds',
      mode: 'remove',
    },
    {
      path: path.join(homeDir, '.pnpm-store'),
      label: '.pnpm-store',
      mode: 'remove',
    },
    {
      path: path.join(homeDir, 'Library', 'Caches', 'pnpm'),
      label: 'Library/Caches/pnpm',
      mode: 'remove',
    },
  ];
}

async function discoverDownloadInstallerTargets(homeDir, minAgeDays, nowMs = Date.now()) {
  const downloadsDir = path.join(homeDir, 'Downloads');
  const entries = await listDirSafe(downloadsDir);
  const cutoffMs = minAgeDays > 0 ? minAgeDays * 24 * 60 * 60 * 1000 : 0;
  const targets = [];

  for (const entry of entries) {
    const ext = path.extname(entry.name).toLowerCase();
    if (!INSTALLER_EXTENSIONS.has(ext)) continue;
    const full = path.join(downloadsDir, entry.name);
    if (cutoffMs > 0) {
      try {
        const stat = await fs.lstat(full);
        if (nowMs - stat.mtimeMs < cutoffMs) continue;
      } catch {
        continue;
      }
    }
    targets.push({
      path: full,
      label: `Downloads/${entry.name}`,
      mode: 'remove',
    });
  }
  return targets;
}

export function selectDeletableSimRuntimes(runtimesMap, keepLatestIos = true) {
  const entries = Object.values(runtimesMap || {}).filter((rt) => rt && rt.deletable !== false);
  let latestIosVersion = null;

  if (keepLatestIos) {
    for (const rt of entries) {
      if (rt.platformIdentifier === 'com.apple.platform.iphonesimulator') {
        if (!latestIosVersion || compareVersions(rt.version, latestIosVersion) > 0) {
          latestIosVersion = rt.version;
        }
      }
    }
  }

  const toDelete = [];
  const toKeep = [];
  for (const rt of entries) {
    const isLatestIos =
      keepLatestIos &&
      rt.platformIdentifier === 'com.apple.platform.iphonesimulator' &&
      rt.version === latestIosVersion;
    if (isLatestIos) {
      toKeep.push(rt);
    } else {
      toDelete.push(rt);
    }
  }
  return { latestIosVersion, toDelete, toKeep };
}

async function inspectSimulators(keepLatestIos, deps) {
  if (!deps.execCmd) {
    return { runtimesToDelete: [], runtimesKept: [], totalBytes: 0, available: false };
  }
  try {
    const res = await deps.execCmd('xcrun', ['simctl', 'runtime', 'list', '-j'], {
      allowNonZero: true,
    });
    if (res.exitCode !== 0 || !res.stdout.trim()) {
      return { runtimesToDelete: [], runtimesKept: [], totalBytes: 0, available: false };
    }
    const parsed = JSON.parse(res.stdout);
    const { toDelete, toKeep } = selectDeletableSimRuntimes(parsed, keepLatestIos);
    const totalBytes = toDelete.reduce((sum, rt) => sum + (Number(rt.sizeBytes) || 0), 0);
    return { runtimesToDelete: toDelete, runtimesKept: toKeep, totalBytes, available: true };
  } catch {
    return { runtimesToDelete: [], runtimesKept: [], totalBytes: 0, available: false };
  }
}

async function removeTarget(target, skipped, deleted) {
  if (!(await exists(target.path))) return 0;

  if (target.mode === 'emptyChildren') {
    const entries = await listDirSafe(target.path);
    let freed = 0;
    for (const entry of entries) {
      const child = path.join(target.path, entry.name);
      try {
        await fs.rm(child, { recursive: true, force: true });
        deleted.push(child);
        freed += 1;
      } catch (err) {
        skipped.push({ path: child, reason: err?.code || err?.message || 'permission denied' });
      }
    }
    return freed;
  }

  try {
    await fs.rm(target.path, { recursive: true, force: true });
    deleted.push(target.path);
    return 1;
  } catch (err) {
    skipped.push({
      path: target.path,
      reason: err?.code || err?.message || 'permission denied',
    });
    return 0;
  }
}

export async function runDiskCleanup(opts, deps = {}) {
  const log = deps.log || (() => {});
  const homeDir = path.resolve(opts.homeDir || os.homedir());
  const dryRun = opts.action !== 'clean';
  const categoriesSet = new Set(
    opts.categories ?? (opts.extraPaths?.length ? [] : ['app-caches'])
  );

  const availableBeforeBytes = await getDiskAvailableBytes(homeDir, deps);
  const categoryResults = [];
  const deleted = [];
  const skipped = [];
  const errors = [];

  const handleFileCategory = async (id, title, targets) => {
    const items = [];
    let categoryBytes = 0;

    for (const target of targets) {
      const sizeBytes = await measurePathBytes(target.path, deps);
      if (sizeBytes <= 0) continue;
      categoryBytes += sizeBytes;
      items.push({
        label: target.label,
        path: target.path,
        bytes: sizeBytes,
        human: formatBytes(sizeBytes),
      });

      if (!dryRun) {
        log(`[${id}] 清理 ${target.label} (${formatBytes(sizeBytes)})`);
        await removeTarget(target, skipped, deleted);
      }
    }

    categoryResults.push({
      id,
      title,
      bytes: categoryBytes,
      human: formatBytes(categoryBytes),
      itemCount: items.length,
      items,
    });
  };

  if (categoriesSet.has('app-caches')) {
    log('扫描应用更新器与通用工具缓存...');
    const targets = await discoverAppCacheTargets(homeDir);
    await handleFileCategory('app-caches', '应用更新器与通用缓存', targets);
    if (!dryRun && deps.execCmd) {
      try {
        await deps.execCmd('brew', ['cleanup', '--prune=all', '-s'], { allowNonZero: true });
      } catch {
        // brew optional
      }
    }
  }

  if (categoriesSet.has('dev-caches')) {
    log('扫描开发构建与包管理缓存...');
    const targets = discoverDevCacheTargets(homeDir);
    await handleFileCategory('dev-caches', '开发构建与包管理缓存', targets);
  }

  if (categoriesSet.has('xcode-simulators')) {
    log('扫描 Xcode DeviceSupport 与旧版模拟器运行时...');
    const deviceSupportPath = path.join(
      homeDir,
      'Library',
      'Developer',
      'Xcode',
      'iOS DeviceSupport'
    );
    const devSupportBytes = await measurePathBytes(deviceSupportPath, deps);
    const simInfo = await inspectSimulators(opts.keepLatestIos, deps);

    const items = [];
    if (devSupportBytes > 0) {
      items.push({
        label: 'Xcode/iOS DeviceSupport',
        path: deviceSupportPath,
        bytes: devSupportBytes,
        human: formatBytes(devSupportBytes),
      });
    }
    for (const rt of simInfo.runtimesToDelete) {
      const rtBytes = Number(rt.sizeBytes) || 0;
      items.push({
        label: `SimRuntime ${rt.runtimeIdentifier || rt.version} (${rt.build || rt.identifier})`,
        path: rt.identifier,
        bytes: rtBytes,
        human: formatBytes(rtBytes),
      });
    }

    const totalSimBytes = devSupportBytes + simInfo.totalBytes;
    if (!dryRun) {
      if (devSupportBytes > 0) {
        log(`[xcode-simulators] 清理 Xcode/iOS DeviceSupport (${formatBytes(devSupportBytes)})`);
        await removeTarget(
          { path: deviceSupportPath, label: 'Xcode/iOS DeviceSupport', mode: 'emptyChildren' },
          skipped,
          deleted
        );
      }
      if (deps.execCmd && simInfo.available) {
        for (const rt of simInfo.runtimesToDelete) {
          log(`[xcode-simulators] 删除模拟器运行时 ${rt.version} (${rt.identifier})`);
          const res = await deps.execCmd('xcrun', ['simctl', 'runtime', 'delete', rt.identifier], {
            allowNonZero: true,
          });
          if (res.exitCode === 0) {
            deleted.push(`simruntime:${rt.identifier}`);
          } else {
            errors.push(`删除模拟器运行时 ${rt.identifier} 失败: ${(res.stderr || res.stdout).trim()}`);
          }
        }
        await deps.execCmd('xcrun', ['simctl', 'delete', 'unavailable'], { allowNonZero: true });
      }
    }

    categoryResults.push({
      id: 'xcode-simulators',
      title: '旧版模拟器与真机支持文件',
      bytes: totalSimBytes,
      human: formatBytes(totalSimBytes),
      itemCount: items.length,
      items,
      keptRuntimes: simInfo.runtimesKept.map((rt) => `${rt.version} (${rt.build})`),
    });
  }

  if (categoriesSet.has('downloads-installers')) {
    log('扫描 Downloads 安装包与磁盘镜像...');
    const targets = await discoverDownloadInstallerTargets(
      homeDir,
      opts.downloadsMinAgeDays || 0,
      deps.nowMs
    );
    await handleFileCategory('downloads-installers', 'Downloads 安装包与镜像', targets);
  }

  if (opts.extraPaths && opts.extraPaths.length > 0) {
    const safeTargets = [];
    for (const raw of opts.extraPaths) {
      const expanded = expandHomePath(raw, homeDir);
      const safe = validateSafeUserSubpath(expanded, homeDir);
      safeTargets.push({
        path: safe,
        label: path.relative(homeDir, safe),
        mode: 'remove',
      });
    }
    await handleFileCategory('custom-paths', '自定义路径', safeTargets);
  }

  const estimatedBytes = categoryResults.reduce((sum, c) => sum + c.bytes, 0);
  const availableAfterBytes = await getDiskAvailableBytes(homeDir, deps);
  const actualFreedBytes =
    !dryRun && availableBeforeBytes !== null && availableAfterBytes !== null
      ? Math.max(0, availableAfterBytes - availableBeforeBytes)
      : estimatedBytes;

  const freedHuman = formatBytes(dryRun ? estimatedBytes : actualFreedBytes);
  const summary = dryRun
    ? `可清理 ${formatBytes(estimatedBytes)}`
    : `已清理 ${freedHuman}（当前可用 ${availableAfterBytes !== null ? formatBytes(availableAfterBytes) : '未知'}）`;

  return {
    exitCode: errors.length > 0 ? EXIT_CODES.ERROR : EXIT_CODES.OK,
    result: {
      ok: errors.length === 0,
      action: opts.action,
      dryRun,
      summary,
      estimatedBytes,
      estimatedHuman: formatBytes(estimatedBytes),
      freedBytes: dryRun ? 0 : actualFreedBytes,
      freedHuman: dryRun ? '0 B' : freedHuman,
      availableBefore: availableBeforeBytes !== null ? formatBytes(availableBeforeBytes) : null,
      availableAfter: availableAfterBytes !== null ? formatBytes(availableAfterBytes) : null,
      categories: categoryResults,
      deletedCount: deleted.length,
      deleted,
      skipped,
      errors,
    },
  };
}
