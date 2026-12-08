import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  compareVersions,
  parseArgs,
  runDiskCleanup,
  selectDeletableSimRuntimes,
  validateSafeUserSubpath,
} from '../src/core.mjs';

test('parseArgs parses action, categories, flags, and extra paths', () => {
  const opts = parseArgs([
    '--action',
    'clean',
    '--categories',
    'app-caches,dev-caches',
    '--no-keep-latest-ios',
    '--downloads-min-age-days',
    '7',
    '--extra-paths',
    '~/Library/Application Support/Foo,~/Library/Caches/Bar',
  ]);
  assert.equal(opts.action, 'clean');
  assert.deepEqual(opts.categories, ['app-caches', 'dev-caches']);
  assert.equal(opts.keepLatestIos, false);
  assert.equal(opts.downloadsMinAgeDays, 7);
  assert.equal(opts.extraPaths.length, 2);

  const extraOnly = parseArgs(['--extra-paths', '~/Library/Caches/Foo']);
  assert.deepEqual(extraOnly.categories, []);
});

test('validateSafeUserSubpath rejects shallow or protected directories', () => {
  const home = '/Users/tester';
  assert.throws(() => validateSafeUserSubpath('/Users/tester', home));
  assert.throws(() => validateSafeUserSubpath('/Users/tester/Desktop', home));
  assert.throws(() => validateSafeUserSubpath('/Users/tester/Library/Application Support', home));
  assert.throws(() => validateSafeUserSubpath('/Users/tester/.ssh/keys', home));
  assert.throws(() => validateSafeUserSubpath('/tmp/outside', home));

  const valid = validateSafeUserSubpath('/Users/tester/Library/Application Support/Try Omarchy', home);
  assert.equal(valid, '/Users/tester/Library/Application Support/Try Omarchy');
});

test('selectDeletableSimRuntimes keeps only newest iOS runtime when requested', () => {
  assert.ok(compareVersions('27.2', '26.3.1') > 0);
  const runtimes = {
    a: {
      identifier: 'id-ios-18',
      platformIdentifier: 'com.apple.platform.iphonesimulator',
      version: '18.0',
      build: '22A3351',
      deletable: true,
      sizeBytes: 1000,
    },
    b: {
      identifier: 'id-ios-27-2',
      platformIdentifier: 'com.apple.platform.iphonesimulator',
      version: '27.2',
      build: '24B8117',
      deletable: true,
      sizeBytes: 2000,
    },
    c: {
      identifier: 'id-watch-10',
      platformIdentifier: 'com.apple.platform.watchsimulator',
      version: '10.0',
      build: '21R355',
      deletable: true,
      sizeBytes: 500,
    },
  };
  const { latestIosVersion, toDelete, toKeep } = selectDeletableSimRuntimes(runtimes, true);
  assert.equal(latestIosVersion, '27.2');
  assert.deepEqual(
    toKeep.map((x) => x.identifier),
    ['id-ios-27-2']
  );
  assert.deepEqual(
    toDelete.map((x) => x.identifier),
    ['id-ios-18', 'id-watch-10']
  );
});

test('runDiskCleanup scans and cleans caches and installer files safely while keeping personal files', async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'disk-cleanup-test-'));
  try {
    const updaterDir = path.join(tmpHome, 'Library', 'Caches', 'demo-updater');
    const derivedApp = path.join(tmpHome, 'Library', 'Developer', 'Xcode', 'DerivedData', 'DemoApp');
    const downloadsDir = path.join(tmpHome, 'Downloads');

    await fs.mkdir(updaterDir, { recursive: true });
    await fs.mkdir(derivedApp, { recursive: true });
    await fs.mkdir(downloadsDir, { recursive: true });

    await fs.writeFile(path.join(updaterDir, 'update.zip'), 'x'.repeat(2048));
    await fs.writeFile(path.join(derivedApp, 'Build.o'), 'y'.repeat(1024));
    await fs.writeFile(path.join(downloadsDir, 'app.dmg'), 'z'.repeat(4096));
    await fs.writeFile(path.join(downloadsDir, 'notes.md'), 'keep me');

    const scanRes = await runDiskCleanup(
      {
        action: 'scan',
        categories: ['app-caches', 'dev-caches', 'downloads-installers'],
        homeDir: tmpHome,
      },
      {}
    );
    assert.equal(scanRes.exitCode, 0);
    assert.equal(scanRes.result.dryRun, true);
    assert.ok(scanRes.result.estimatedBytes >= 7168);

    // Nothing deleted during scan
    await fs.access(path.join(updaterDir, 'update.zip'));
    await fs.access(path.join(downloadsDir, 'app.dmg'));

    const cleanRes = await runDiskCleanup(
      {
        action: 'clean',
        categories: ['app-caches', 'dev-caches', 'downloads-installers'],
        homeDir: tmpHome,
      },
      {}
    );
    assert.equal(cleanRes.exitCode, 0);
    assert.equal(cleanRes.result.dryRun, false);

    await assert.rejects(() => fs.access(updaterDir));
    await assert.rejects(() => fs.access(derivedApp));
    await fs.access(path.join(tmpHome, 'Library', 'Developer', 'Xcode', 'DerivedData'));
    await assert.rejects(() => fs.access(path.join(downloadsDir, 'app.dmg')));
    assert.equal(await fs.readFile(path.join(downloadsDir, 'notes.md'), 'utf-8'), 'keep me');
  } finally {
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});
